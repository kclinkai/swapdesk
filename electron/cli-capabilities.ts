import { statSync, lstatSync, realpathSync, openSync, writeSync, fchmodSync, closeSync, renameSync, unlinkSync, constants } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import type { Provider, Settings } from '../shared/types';
import { CAPABILITY_DISK_CACHE_FILE, CAPABILITY_DISK_CACHE_MAX_BYTES, cliCandidates, cliEnv, codexNpmMetadata, codexNpmNativePayloadStamp, isNativeBinary, missingCliReason, readCapabilityDiskEntries, resolveCapabilityCacheDirectory, run, safeError, type ChildScope, type DiskCapabilityRecord } from './runtime';
export type CliStatus = { available: boolean; path: string; version?: string; reason?: string; unsupported?: boolean };
export type CliCapability = 'full' | 'interactive' | 'codex-rpc' | 'claude-identity' | 'claude-usage' | 'native';
type Runner = typeof run;
const codexRpcRequirements = [{ args: ['--help'], tokens: ['app-server'] }];
const claudeIdentityRequirements = [{ args: ['auth', 'status', '--help'], tokens: ['--json'] }];
const claudeUsageRequirements = [{ args: ['--help'], tokens: ['--print', '--model', '--input-format', '--output-format', '--verbose', '--no-session-persistence', '--strict-mcp-config', '--mcp-config', '--tools', '--safe-mode', '--setting-sources', '--settings'] }];
// The first version that reports limits in a structured form. An older one could send `/usage` to the model as a message.
const claudeUsageVersion = [2, 1, 273];
function reportsClaudeUsage(version = '') {
  const parts = /(?<![\d.])(\d+)\.(\d+)\.(\d+)/.exec(version)?.slice(1).map(Number);
  const differs = parts?.findIndex((part, index) => part !== claudeUsageVersion[index]) ?? -1;
  return !!parts && (differs < 0 || parts[differs] > claudeUsageVersion[differs]);
}
const requirements: Record<Provider, Array<{ args: string[]; tokens: string[] }>> = {
  codex: [
    { args: ['--help'], tokens: ['app-server', 'resume', 'login', '--no-daemon', '--no-alt-screen'] },
    { args: ['app-server', '--help'], tokens: ['generate-json-schema'] },
    { args: ['exec', '--help'], tokens: ['--ephemeral', '--json', '--skip-git-repo-check', '--ignore-user-config', '--model', '--sandbox', '--disable'] },
  ],
  claude: [
    { args: ['--help'], tokens: ['--resume', '--session-id', '--print', '--model', '--tools', '--strict-mcp-config', '--mcp-config', '--no-session-persistence', '--output-format', '--settings'] },
    { args: ['auth', 'login', '--help'], tokens: ['--claudeai'] },
    ...claudeIdentityRequirements,
  ],
};
const interactiveRequirements: Record<Provider, Array<{ args: string[]; tokens: string[] }>> = {
  codex: [requirements.codex[0]],
  claude: [requirements.claude[0]],
};
type Probe = { stamp: string; expiresAt: number; result: Promise<CliStatus> };
const caches = new WeakMap<ChildScope, Map<string, Probe>>();
const receipts = new WeakMap<CliStatus, { stamp: string; expiresAt: number }>();
const DISK_CACHE_FILE = CAPABILITY_DISK_CACHE_FILE;
const DISK_CACHE_MAX_BYTES = CAPABILITY_DISK_CACHE_MAX_BYTES;
const DISK_CACHE_MAX_ENTRIES = 32;
type DiskCacheRecord = DiskCapabilityRecord;
function probeStamp(provider: Provider, path: string) {
  const canonical = realpathSync(path), stat = statSync(canonical, { bigint: true });
  const metadata = provider === 'codex' ? codexNpmMetadata(path) : undefined;
  const payloadStamp = metadata !== undefined ? codexNpmNativePayloadStamp(canonical) : undefined;
  const fileStamp = `${canonical}:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  const stamp = payloadStamp !== undefined ? JSON.stringify([fileStamp, metadata, payloadStamp]) : JSON.stringify([fileStamp, metadata]);
  const nativeBinary = metadata === undefined ? isNativeBinary(canonical) : payloadStamp !== undefined;
  return { stamp, delegated: metadata !== undefined, nativeBinary };
}
const fullSatisfies = (capability: CliCapability) => capability === 'interactive' || capability === 'claude-identity' || capability === 'codex-rpc' || capability === 'native';
const resolveCacheDirectory = resolveCapabilityCacheDirectory;
const readDiskEntries = readCapabilityDiskEntries;
function diskCacheKey(provider: Provider, capability: CliCapability, stamp: string) {
  return JSON.stringify([provider, capability, stamp]);
}
function lookupDiskCache(home: string, cacheDirectory: string | undefined, provider: Provider, capability: CliCapability, stamp: string, ttl: number, now: number): { version?: string; expiresAt: number } | undefined {
  const dir = resolveCacheDirectory(home, cacheDirectory);
  if (!dir) return undefined;
  const entries = readDiskEntries(dir);
  if (!entries) return undefined;
  const keys = fullSatisfies(capability) ? [diskCacheKey(provider, capability, stamp), diskCacheKey(provider, 'full', stamp)] : [diskCacheKey(provider, capability, stamp)];
  for (const key of keys) {
    const record = Object.hasOwn(entries, key) ? entries[key] : undefined;
    if (!record || record.stamp !== stamp) continue;
    if (record.checkedAt > now || record.expiresAt <= now) continue;
    if (record.expiresAt - record.checkedAt > ttl || now - record.checkedAt >= ttl) continue;
    return { version: record.version, expiresAt: Math.min(record.expiresAt, now + ttl) };
  }
  return undefined;
}
function writeDiskCache(home: string, cacheDirectory: string | undefined, provider: Provider, capability: CliCapability, stamp: string, version: string | undefined, checkedAt: number, expiresAt: number) {
  const dir = resolveCacheDirectory(home, cacheDirectory);
  if (!dir) return;
  let fd: number | undefined, temp: string | undefined, renamed = false;
  try {
    const existing = readDiskEntries(dir) ?? Object.create(null) as Record<string, DiskCacheRecord>;
    const live: Array<[string, DiskCacheRecord]> = [];
    for (const [key, record] of Object.entries(existing)) {
      if (record.expiresAt > checkedAt && record.checkedAt <= checkedAt) live.push([key, record]);
    }
    const key = diskCacheKey(provider, capability, stamp);
    const filtered = live.filter(([existingKey]) => existingKey !== key);
    filtered.push([key, { stamp, ...(version !== undefined ? { version } : {}), checkedAt, expiresAt }]);
    filtered.sort((a, b) => b[1].checkedAt - a[1].checkedAt);
    const entries: Record<string, DiskCacheRecord> = {};
    for (const [entryKey, record] of filtered.slice(0, DISK_CACHE_MAX_ENTRIES)) entries[entryKey] = record;
    const payload = Buffer.from(JSON.stringify({ version: 1, entries }));
    if (payload.length > DISK_CACHE_MAX_BYTES) return;
    temp = join(dir.path, `.${DISK_CACHE_FILE}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
    fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    for (let offset = 0; offset < payload.length;) {
      const written = writeSync(fd, payload, offset, payload.length - offset, offset);
      if (!written) return;
      offset += written;
    }
    fchmodSync(fd, 0o600);
    closeSync(fd); fd = undefined;
    const currentDir = lstatSync(dir.path, { bigint: true });
    if (!currentDir.isDirectory() || currentDir.dev !== dir.dev || currentDir.ino !== dir.ino) return;
    renameSync(temp, join(dir.path, DISK_CACHE_FILE));
    renamed = true;
  } catch { /* Disk capability cache is advisory only. */ }
  finally {
    if (fd !== undefined) { try { closeSync(fd); } catch {} }
    if (temp && !renamed) { try { unlinkSync(temp); } catch {} }
  }
}
export function currentCliStatus(provider: Provider, status: CliStatus, checkExpiry = false) {
  const receipt = receipts.get(status);
  try { return !!receipt && (!checkExpiry || receipt.expiresAt > Date.now()) && receipt.stamp === probeStamp(provider, status.path).stamp; } catch { return false; }
}
function advertises(text: string, token: string) {
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^\\w-])${escaped}(?=$|[^\\w-])`, 'm').test(text);
}
// An active capability probe may also be serving a quota refresh or login.
// A cancelled caller leaves that probe alone and skips all further candidates.
async function waitForProbe(probe: Promise<CliStatus>, signal: AbortSignal) {
  let stop!: () => void;
  const cancelled = new Promise<never>((_, reject) => { stop = () => reject(signal.reason); });
  signal.addEventListener('abort', stop, { once: true });
  if (signal.aborted) stop();
  try { return await Promise.race([probe, cancelled]); }
  finally { signal.removeEventListener('abort', stop); }
}
export async function resolveCliCapabilities(provider: Provider, home: string, settings: Settings, scope: ChildScope, options: { force?: boolean; capability?: CliCapability; skip?: (path: string) => boolean; preferredPath?: string; fallbackPath?: string; includeCmux?: boolean; signal?: AbortSignal; cacheDirectory?: string } = {}): Promise<CliStatus> {
  scope.assertOpen();
  options.signal?.throwIfAborted();
  const candidates = [...cliCandidates(provider, home, settings, options.skip, options)];
  if (!settings[`${provider}Path`] && options.preferredPath) {
    const preferred = candidates.indexOf(options.preferredPath);
    if (preferred > 0) candidates.unshift(...candidates.splice(preferred, 1));
  }
  if (!settings[`${provider}Path`] && options.fallbackPath && !candidates.includes(options.fallbackPath)) {
    candidates.push(...cliCandidates(provider, home, { ...settings, [`${provider}Path`]: options.fallbackPath }, options.skip, options));
  }
  let firstFailure: CliStatus | undefined;
  for (const path of candidates) {
    const probe = probeCliCapabilities(provider, path, home, scope, options.force, undefined, options.capability, options.cacheDirectory);
    const status = await (options.signal ? waitForProbe(probe, options.signal) : probe);
    options.signal?.throwIfAborted();
    scope.assertOpen();
    if (status.available) return status;
    firstFailure ??= status;
  }
  return firstFailure ?? { available: false, path: '', reason: missingCliReason(provider, home, settings) };
}
/** Only help/version commands run, in an owned empty provider directory; real HOME is never changed. */
export function probeCliCapabilities(provider: Provider, path: string, home: string, scope: ChildScope, force = false, runner: Runner = run, capability: CliCapability = 'full', cacheDirectory?: string): Promise<CliStatus> {
  if (!path) return Promise.resolve({ available: false, path, reason: 'CLI를 찾지 못했습니다. 설치한 뒤 다시 찾거나 실행 파일을 선택하세요.' });
  let identity: ReturnType<typeof probeStamp>;
  try { identity = probeStamp(provider, path); } catch { return Promise.resolve({ available: false, path, reason: 'CLI 실행 파일을 읽을 수 없습니다. 실행 경로를 다시 확인하세요.' }); }
  let cache = caches.get(scope); if (!cache) caches.set(scope, cache = new Map());
  const key = JSON.stringify([home, process.env.PATH, provider, capability, path]), prior = cache.get(key), now = Date.now();
  if (!force && runner === run && prior?.stamp === identity.stamp && prior.expiresAt > now) return prior.result;
  if (!force && runner === run && fullSatisfies(capability)) {
    const fullPrior = cache.get(JSON.stringify([home, process.env.PATH, provider, 'full', path]));
    if (fullPrior?.stamp === identity.stamp && Number.isFinite(fullPrior.expiresAt) && fullPrior.expiresAt > now) return fullPrior.result;
  }
  // Native Mach-O binaries (and npm @openai/codex wrappers pinned to a verified
  // Mach-O payload) are pinned by probeStamp; unpinned script entry points keep
  // a short health window in case their target changes.
  const ttl = identity.nativeBinary ? 300_000 : 10_000;
  const verified = (version?: string, expiresAt = Date.now() + ttl): CliStatus => {
    const status = { available: true, path, ...(version ? { version } : {}) };
    receipts.set(status, { stamp: identity.stamp, expiresAt });
    return status;
  };
  const direct = capability === 'native' && !identity.delegated;
  if (!force && runner === run && !direct) {
    const diskHit = lookupDiskCache(home, cacheDirectory, provider, capability, identity.stamp, ttl, now);
    if (diskHit) {
      const status = verified(diskHit.version, diskHit.expiresAt);
      const cachedResult = Promise.resolve(status);
      cache.set(key, { stamp: identity.stamp, expiresAt: diskHit.expiresAt, result: cachedResult });
      while (cache.size > 32) cache.delete(cache.keys().next().value!);
      return cachedResult;
    }
  }
  const result = (async (): Promise<CliStatus> => {
    if (direct) return verified();
    let directory: string | undefined, version: string | undefined, status: CliStatus;
    const changed = () => ({ available: false, path, version, reason: '확인 중 CLI 실행 파일이 변경됐습니다. CLI를 다시 찾으세요.' });
    try {
      scope.assertOpen();
      const env = cliEnv(path, home);
      directory = await mkdtemp(join(tmpdir(), 'swapdesk-cli-capability-'));
      scope.assertOpen();
      if (probeStamp(provider, path).stamp !== identity.stamp) return changed();
      env[provider === 'codex' ? 'CODEX_HOME' : 'CLAUDE_CONFIG_DIR'] = directory;
      const read = (args: string[]) => runner(path, args, env, { cwd: directory, timeout: capability === 'native' ? 3000 : 10_000, completeStdoutBytes: capability === 'native' ? 64000 : 512 * 1024, scope });
      const checks = capability === 'native' ? []
        : capability === 'interactive' ? interactiveRequirements[provider]
        : capability === 'codex-rpc' && provider === 'codex' ? codexRpcRequirements
        : capability === 'claude-identity' && provider === 'claude' ? claudeIdentityRequirements
        : capability === 'claude-usage' && provider === 'claude' ? claudeUsageRequirements
        : requirements[provider];
      const [versionOutcome, ...helpOutcomes] = await Promise.allSettled([
        read(['--version']),
        ...checks.map(async requirement => {
          const help = await read(requirement.args);
          const text = stripVTControlCharacters(`${help.stdout}\n${help.stderr}`);
          let missing = requirement.tokens.filter(token => !advertises(text, token));
          if (provider === 'codex' && help.code === 0 && missing.length === 1 && missing[0] === '--no-daemon') {
            const parsed = await read(['--no-daemon', '--help']);
            const parsedText = stripVTControlCharacters(`${parsed.stdout}\n${parsed.stderr}`);
            if (parsed.code === 0 && requirement.tokens.filter(token => token !== '--no-daemon').every(token => advertises(parsedText, token))) missing = [];
          }
          if (help.code !== 0 || missing.length) return help.code !== 0 ? requirement.args.join(' ') : missing.join(', ');
          return null;
        }),
      ]);
      if (versionOutcome.status === 'rejected') throw versionOutcome.reason;
      const versionRead = versionOutcome.value;
      version = (stripVTControlCharacters(versionRead.stdout).trim() || stripVTControlCharacters(versionRead.stderr).trim()).slice(0, 80) || undefined;
      if (versionRead.code !== 0 || !version && capability !== 'native') return { available: false, path, reason: 'CLI 버전을 확인하지 못했습니다. 원본 실행 파일을 지정하거나 CLI를 다시 설치하세요.' };
      for (const outcome of helpOutcomes) {
        if (outcome.status === 'rejected') throw outcome.reason;
        if (outcome.value) return { available: false, path, version, unsupported: true, reason: `${provider === 'codex' ? 'Codex' : 'Claude Code'} CLI가 필요한 기능을 지원하지 않습니다 (${outcome.value}). 감지한 버전: ${version}. 실행 파일: ${path}. 설정에서 터미널과 같은 실행 파일을 선택하거나 공식 CLI를 업데이트한 뒤 다시 찾으세요.` };
      }
      if (capability === 'claude-usage' && !reportsClaudeUsage(version)) return { available: false, path, version, unsupported: true, reason: `Claude 한도 확인에는 Claude Code ${claudeUsageVersion.join('.')} 이상이 필요합니다. 감지한 버전: ${version}. Claude Code를 업데이트한 뒤 다시 조회하세요.` };
      if (probeStamp(provider, path).stamp !== identity.stamp) return changed();
      status = verified(version);
    } catch (error) { return { available: false, path, version, reason: `CLI 실행을 확인하지 못했습니다. 원인을 해결한 뒤 ‘CLI 다시 찾기’를 누르세요. (${safeError(error)})` }; }
    finally { if (directory) await rm(directory, { recursive: true, force: true }); }
    if (!currentCliStatus(provider, status)) return changed();
    if (runner === run) {
      const receipt = receipts.get(status);
      if (receipt) writeDiskCache(home, cacheDirectory, provider, capability, identity.stamp, status.version, receipt.expiresAt - ttl, receipt.expiresAt);
    }
    return status;
  })();
  if (runner === run) {
    if (!direct) scope.trackProbe(result);
    const flight: Probe = { stamp: identity.stamp, result, expiresAt: Infinity };
    cache.set(key, flight);
    void result.then(status => {
      if (status.available) flight.expiresAt = receipts.get(status)!.expiresAt;
      else if (cache.get(key) === flight) cache.delete(key);
    }, () => { if (cache.get(key) === flight) cache.delete(key); });
    while (cache.size > 32) cache.delete(cache.keys().next().value!);
  }
  return result;
}
