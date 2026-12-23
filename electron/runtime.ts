import { spawn, spawnSync, type ChildProcess, type ChildProcessByStdio, type ChildProcessWithoutNullStreams, type SpawnOptionsWithoutStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { readdirSync, readFileSync, realpathSync, accessSync, statSync, lstatSync, constants, openSync, fstatSync, closeSync, readSync, type BigIntStats } from 'node:fs';
import { dirname, delimiter, join, isAbsolute, resolve } from 'node:path';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { setMaxListeners } from 'node:events';
import type { Account, Settings, Provider } from '../shared/types';
import { isCmuxClaudeLauncher, isCmuxCodexLauncher } from './cmux';
import { errorMessage } from './system-error';

const MANAGED_LAUNCHER_MARKER = '# SwapDesk managed CLI launcher';
const managedBinCache = new Map<string, { stamp: string; path: string | null; dev?: bigint; ino?: bigint }>();
function managedBinIdentity(home: string) {
  const parent = join(home, '.swapdesk'), directory = join(parent, 'bin');
  const parentStat = lstatSync(parent, { bigint: true, throwIfNoEntry: false });
  const binStat = lstatSync(directory, { bigint: true, throwIfNoEntry: false });
  const stamp = `${parentStat ? `${parentStat.dev}:${parentStat.ino}:${parentStat.mtimeNs}:${parentStat.ctimeNs}` : 'missing'}|${binStat ? `${binStat.dev}:${binStat.ino}:${binStat.mtimeNs}:${binStat.ctimeNs}` : 'missing'}`;
  const cached = managedBinCache.get(home);
  if (cached?.stamp === stamp) return cached;
  let resolved: { stamp: string; path: string | null; dev?: bigint; ino?: bigint } = { stamp, path: null };
  if (binStat) {
    try {
      const canonical = realpathSync(directory);
      const target = statSync(canonical, { bigint: true });
      resolved = { stamp, path: canonical, dev: target.dev, ino: target.ino };
    } catch { /* Missing or broken symlink cannot match any realpath. */ }
  }
  if (managedBinCache.size >= 32) managedBinCache.clear();
  managedBinCache.set(home, resolved);
  return resolved;
}
function isManagedLauncherDirectory(path: string, home: string) {
  const directory = join(home, '.swapdesk/bin');
  if (resolve(path) === resolve(directory)) return true;
  const managed = managedBinIdentity(home);
  if (!managed.path) return false;
  if (resolve(path) === managed.path) return true;
  try {
    const stat = statSync(path, { bigint: true });
    return stat.dev === managed.dev && stat.ino === managed.ino;
  } catch { return false; }
}
export function isManagedLauncher(path: string, home: string) {
  if (isManagedLauncherDirectory(dirname(path), home)) return true;
  let fd: number | undefined;
  try {
    const canonical = realpathSync(path);
    if (isManagedLauncherDirectory(dirname(canonical), home)) return true;
    const initial = lstatSync(canonical); if (!initial.isFile()) return false;
    fd = openSync(canonical, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const current = fstatSync(fd); if (!current.isFile() || current.dev !== initial.dev || current.ino !== initial.ino) return false;
    const magic = Buffer.allocUnsafe(2);
    if (readSync(fd, magic, 0, 2, 0) < 2 || magic[0] !== 0x23 || magic[1] !== 0x21) return false;
    const header = Buffer.allocUnsafe(4096), size = readSync(fd, header, 0, header.length, 0);
    return header.toString('utf8', 0, size).split(/\r?\n/).some(line => line.trim() === MANAGED_LAUNCHER_MARKER);
  } catch { return false; }
  finally { if (fd !== undefined) closeSync(fd); }
}

type OwnedChild = { exited: boolean; done: Promise<void>; finish: () => void; cleanup?: Promise<void>; reply?: Promise<void> };
export class ChildScope {
  private children = new Map<ChildProcess, OwnedChild>();
  private draining = new Map<ChildProcess, Promise<void>>();
  private probes = new Set<Promise<unknown>>();
  private closing = false;
  private abort = new AbortController();
  private drain?: Promise<void>;
  constructor() { setMaxListeners(0, this.abort.signal); }
  get size() { return this.children.size; }
  get signal() { return this.abort.signal; }
  assertOpen() { if (this.closing) throw new Error('앱이 종료 중입니다. 새 CLI 작업을 시작할 수 없습니다.'); }
  beginClosing() { this.closing = true; this.abort.abort(new Error('앱이 종료 중입니다.')); }
  spawn(command: string, args: string[], options?: SpawnOptionsWithoutStdio): ChildProcessWithoutNullStreams;
  spawn(command: string, args: string[], options?: SpawnOptionsWithoutStdio & { stdin?: 'pipe' | 'ignore' }): ChildProcessByStdio<Writable | null, Readable, Readable>;
  spawn(command: string, args: string[], { stdin = 'pipe', ...options }: SpawnOptionsWithoutStdio & { stdin?: 'pipe' | 'ignore' } = {}) {
    this.assertOpen();
    return this.track(spawn(command, args, { ...options, stdio: [stdin, 'pipe', 'pipe'] }));
  }
  track<T extends ChildProcess>(child: T): T {
    const existing = this.children.get(child); if (existing) return child;
    let finish!: () => void;
    const done = new Promise<void>(resolve => { finish = resolve; });
    const record: OwnedChild = { exited: child.exitCode !== null || child.signalCode !== null, done, finish };
    this.children.set(child, record);
    const exited = () => { if (record.exited) return; record.exited = true; record.finish(); this.children.delete(child); };
    child.once('exit', exited); child.on('error', () => { if (child.pid === undefined) exited(); });
    if (record.exited) { record.finish(); this.children.delete(child); }
    if (this.closing) { void this.terminate(child).catch(() => {}); throw new Error('앱이 종료 중입니다. 새 CLI 작업을 시작할 수 없습니다.'); }
    return child;
  }
  // A cancelled caller can leave the shared check creating or removing
  // its empty provider directory, with no child process left to drain.
  trackProbe(probe: Promise<unknown>) {
    this.probes.add(probe);
    const release = () => this.probes.delete(probe);
    void probe.then(release, release);
  }
  hasPendingReply(child: ChildProcess) { return !!this.children.get(child)?.reply; }
  holdForReply(child: ChildProcess) {
    this.assertOpen();
    const record = this.children.get(child);
    if (!record || record.reply) throw new Error('CLI 응답을 기다릴 수 없습니다.');
    let release!: () => void;
    record.reply = new Promise<void>(resolve => { release = resolve; });
    return () => { record.reply = undefined; release(); };
  }
  terminate(child: ChildProcess): Promise<void> {
    const draining = this.draining.get(child);
    if (draining) return draining;
    const record = this.children.get(child);
    if (!record || record.exited) return Promise.resolve();
    if (record.cleanup) return record.cleanup;
    record.cleanup = new Promise<void>((resolve, reject) => {
      // After a sleep, two absolute timers could both run before the exit event.
      // Start the confirmation window when escalation actually runs.
      let timer = setTimeout(() => {
        if (record.exited) return;
        try {
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code !== 'ESRCH') { reject(error); return; }
        }
        timer = setTimeout(() => {
          if (!record.exited) reject(new Error('소유 CLI 프로세스의 종료를 확인하지 못했습니다.'));
        }, 1000);
        timer.unref();
      }, 1000);
      timer.unref();
      record.done.then(() => { clearTimeout(timer); resolve(); });
      try {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== 'ESRCH') {
          clearTimeout(timer);
          reject(error);
        }
      }
    });
    return record.cleanup;
  }
  /** Start SIGTERM->SIGKILL termination without blocking the caller, while shutdown() still drains it. */
  detachTerminate(child: ChildProcess): Promise<void> {
    const cleanup = this.terminate(child);
    if (this.children.delete(child)) {
      this.draining.set(child, cleanup);
      const release = () => { if (this.draining.get(child) === cleanup) this.draining.delete(child); };
      void cleanup.then(release, release);
    }
    return cleanup;
  }
  shutdown(): Promise<void> {
    if (this.drain) return this.drain;
    this.beginClosing();
    const children = [...this.children].map(async ([child, record]) => {
      // Only a submitted write may finish. Leave time for termination and state
      // publication within the controller's ten-second shutdown deadline.
      if (record.reply) {
        let timer: NodeJS.Timeout | undefined;
        try {
          await Promise.race([
            record.reply,
            new Promise<void>(resolve => { timer = setTimeout(resolve, 3000); timer.unref(); }),
          ]);
        }
        finally { clearTimeout(timer); }
      }
      await this.terminate(child);
    });
    const draining = [...this.draining.values()];
    this.drain = Promise.allSettled([...children, ...draining, ...this.probes]).then(results => {
      for (const result of results.slice(children.length + draining.length)) if (result.status === 'rejected') throw result.reason;
      if (results.some(result => result.status === 'rejected')) throw new Error('일부 소유 CLI 프로세스의 종료를 확인하지 못했습니다.');
    });
    return this.drain;
  }
}
const standaloneChildren = new ChildScope();
export function shutdownChildren(scope = standaloneChildren) { return scope.shutdown(); }
export class CliRunError extends Error {
  constructor(cause: Error, readonly cleanup: Promise<void>, readonly timedOut = false) { super(cause.message, { cause }); }
}

function executable(path: string) {
  try { accessSync(path, constants.X_OK); return statSync(path).isFile(); } catch { return false; }
}
function subdirectories(root: string, include?: RegExp) {
  try {
    const names = readdirSync(root);
    const selected = include ? names.filter(name => include.test(name)) : names;
    return selected.sort((a, b) => b.localeCompare(a, undefined, { numeric: true })).map(name => join(root, name));
  } catch { return []; }
}
const searchDirectoryCache = new Map<string, { stamp: string; expiresAt: number; directories: readonly string[] }>();
function directoryStamp(roots: readonly string[]) {
  return roots.map(root => {
    try {
      const st = statSync(root, { bigint: true });
      return `${st.dev}:${st.ino}:${st.mtimeNs}:${st.ctimeNs}`;
    } catch { return ''; }
  }).join('|');
}
const searchVariables = ['PATH', 'NVM_DIR', 'NVM_BIN', 'FNM_DIR', 'VOLTA_HOME', 'ASDF_DATA_DIR', 'MISE_DATA_DIR', 'BUN_INSTALL', 'PNPM_HOME'] as const;
export const cliSearchKey = (env: NodeJS.ProcessEnv) => JSON.stringify(searchVariables.map(name => env[name] ?? ''));
function searchDirectories(home: string, env: NodeJS.ProcessEnv = process.env): readonly string[] {
  const nvm = env.NVM_DIR && isAbsolute(env.NVM_DIR) ? env.NVM_DIR : join(home, '.nvm');
  const fnm = env.FNM_DIR && isAbsolute(env.FNM_DIR) ? [env.FNM_DIR] : [join(home, '.local/share/fnm'), join(home, 'Library/Application Support/fnm')];
  const nvmRoot = join(nvm, 'versions/node');
  const fnmRoots = fnm.map(root => join(root, 'node-versions'));
  const homebrewRoots = ['/opt/homebrew/opt', '/usr/local/opt'];
  const pnpm = env.PNPM_HOME || join(home, 'Library/pnpm');
  const key = home + cliSearchKey(env);
  const stamp = directoryStamp([nvmRoot, ...fnmRoots, ...homebrewRoots]), now = Date.now();
  const cached = searchDirectoryCache.get(key);
  if (cached && cached.expiresAt > now && cached.stamp === stamp) return cached.directories;
  const directories = [...new Set([
    ...(env.PATH ?? '').split(delimiter),
    env.NVM_BIN ?? '', join(home, '.local/bin'), join(home, '.npm-global/bin'),
    '/opt/homebrew/bin', '/usr/local/bin',
    ...subdirectories(nvmRoot).map(path => join(path, 'bin')),
    ...fnmRoots.flatMap(root => subdirectories(root).map(path => join(path, 'installation/bin'))),
    join(env.VOLTA_HOME || join(home, '.volta'), 'bin'),
    join(env.ASDF_DATA_DIR || join(home, '.asdf'), 'shims'),
    join(env.MISE_DATA_DIR || join(home, '.local/share/mise'), 'shims'),
    ...homebrewRoots.flatMap(root => subdirectories(root, /^node(?:@\d+)?$/).map(path => join(path, 'bin'))),
    // pnpm 11 keeps global commands in bin, earlier versions in the folder itself.
    join(env.BUN_INSTALL || join(home, '.bun'), 'bin'), join(pnpm, 'bin'), pnpm,
    join(home, '.yarn/bin'), join(home, '.config/yarn/global/node_modules/.bin'),
    join(home, '.claude/local'),
    '/usr/bin', '/bin', '/usr/sbin', '/sbin',
  ].filter(path => isAbsolute(path)))];
  if (searchDirectoryCache.size >= 16) searchDirectoryCache.clear();
  searchDirectoryCache.set(key, { stamp, expiresAt: now + 5_000, directories });
  return directories;
}
function linkedRuntimeDirectories(cli: string) {
  try {
    let directory = dirname(realpathSync(cli));
    const directories = [directory];
    for (let depth = 0; depth < 8; depth++) {
      const bin = join(directory, 'bin');
      if (executable(join(bin, 'node'))) directories.push(bin);
      const parent = dirname(directory); if (parent === directory) break;
      directory = parent;
    }
    return directories;
  } catch { return []; }
}
export function cliEnv(cli: string, home: string, sourceEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const paths = [dirname(cli), ...linkedRuntimeDirectories(cli), ...searchDirectories(home, sourceEnv)];
  const env = { ...sourceEnv };
  for (const key of Object.keys(env)) if (/^(ANTHROPIC_|CLAUDE_|CLAUDECODE$|CODEX_|OPENAI_|ELECTRON_|VITE_|SWAPDESK_)/.test(key)) delete env[key];
  env.PATH = [...new Set(paths.filter(path => isAbsolute(path) && !isManagedLauncherDirectory(path, home)))].join(delimiter);
  env.TERM = 'xterm-256color';
  return env;
}
/** Pin the Node found by the capability probe for a command copied into another shell. */
export function cliNodeDirectory(cli: string, home: string) {
  const fd = openSync(realpathSync(cli), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) return;
    const header = Buffer.alloc(128);
    const bytes = readSync(fd, header, 0, header.length, 0);
    if (!/^#![ \t]*\/usr\/bin\/env[ \t]+(?:-S[ \t]+)?node(?:[ \t\r\n]|$)/.test(header.toString('utf8', 0, bytes))) return;
    return cliEnv(cli, home).PATH?.split(delimiter).find(path => executable(join(path, 'node')));
  } finally { closeSync(fd); }
}
const machOMagic = new Set(['cffaedfe', 'feedfacf', 'cefaedfe', 'feedface', 'cafebabe', 'bebafeca']);
export const CAPABILITY_DISK_CACHE_FILE = 'cli-capabilities.json';
export const CAPABILITY_DISK_CACHE_MAX_BYTES = 64 * 1024;
export type DiskCapabilityRecord = { stamp: string; version?: string; checkedAt: number; expiresAt: number };
export function isNativeBinary(canonical: string) {
  let fd: number | undefined;
  try {
    fd = openSync(canonical, constants.O_RDONLY | constants.O_NONBLOCK);
    const header = Buffer.allocUnsafe(4);
    return readSync(fd, header, 0, 4, 0) === 4 && machOMagic.has(header.toString('hex'));
  } catch { return false; }
  finally { if (fd !== undefined) closeSync(fd); }
}
export function codexNpmNativePayloadStamp(canonical: string): string | undefined {
  if (process.platform !== 'darwin') return undefined;
  const arch = process.arch === 'arm64' ? { triple: 'aarch64-apple-darwin', pkg: 'codex-darwin-arm64' }
    : process.arch === 'x64' ? { triple: 'x86_64-apple-darwin', pkg: 'codex-darwin-x64' } : undefined;
  if (!arch) return undefined;
  const packageRoot = dirname(dirname(canonical));
  const candidates = [
    join(packageRoot, 'vendor', arch.triple, 'codex', 'codex'),
    join(packageRoot, 'node_modules', '@openai', arch.pkg, 'vendor', arch.triple, 'codex', 'codex'),
    join(dirname(packageRoot), arch.pkg, 'vendor', arch.triple, 'codex', 'codex'),
  ];
  for (const candidate of candidates) {
    try {
      const payload = realpathSync(candidate);
      const stat = statSync(payload, { bigint: true });
      if (stat.isFile() && isNativeBinary(payload)) {
        return `${payload}:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
      }
    } catch { /* Try next package layout. */ }
  }
  return undefined;
}
export function resolveCapabilityCacheDirectory(home: string, cacheDirectory?: string): { path: string; dev: bigint; ino: bigint } | undefined {
  const target = cacheDirectory ?? (home ? join(home, '.swapdesk') : undefined);
  if (!target) return undefined;
  try {
    const stat = lstatSync(target, { bigint: true });
    const uid = process.getuid?.();
    if (!stat.isDirectory() || stat.isSymbolicLink() || (uid !== undefined && Number(stat.uid) !== uid)) return undefined;
    const canonical = realpathSync(target);
    const verified = lstatSync(canonical, { bigint: true });
    if (!verified.isDirectory() || verified.dev !== stat.dev || verified.ino !== stat.ino) return undefined;
    return { path: canonical, dev: stat.dev, ino: stat.ino };
  } catch { return undefined; }
}
function validDiskCapabilityRecord(value: unknown): value is DiskCapabilityRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return typeof record.stamp === 'string' && record.stamp.length > 0 && record.stamp.length <= 16_384
    && (record.version === undefined || (typeof record.version === 'string' && record.version.length <= 80))
    && typeof record.checkedAt === 'number' && Number.isFinite(record.checkedAt) && record.checkedAt > 0
    && typeof record.expiresAt === 'number' && Number.isFinite(record.expiresAt) && record.expiresAt > record.checkedAt;
}
export function readCapabilityDiskEntries(dir: { path: string; dev: bigint; ino: bigint }): Record<string, DiskCapabilityRecord> | undefined {
  const file = join(dir.path, CAPABILITY_DISK_CACHE_FILE);
  let fd: number | undefined;
  try {
    const before = lstatSync(file, { bigint: true, throwIfNoEntry: false });
    const uid = process.getuid?.();
    if (!before || !before.isFile() || before.isSymbolicLink() || before.nlink !== 1n
      || (uid !== undefined && Number(before.uid) !== uid) || before.size <= 0n || before.size > BigInt(CAPABILITY_DISK_CACHE_MAX_BYTES)) return undefined;
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino || opened.size !== before.size) return undefined;
    const bytes = Buffer.allocUnsafe(Number(opened.size));
    for (let offset = 0; offset < bytes.length;) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!count) return undefined;
      offset += count;
    }
    const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const root = parsed as Record<string, unknown>;
    if (root.version !== 1 || !root.entries || typeof root.entries !== 'object' || Array.isArray(root.entries)) return undefined;
    const result: Record<string, DiskCapabilityRecord> = Object.create(null);
    for (const [key, value] of Object.entries(root.entries as Record<string, unknown>)) {
      if (validDiskCapabilityRecord(value)) result[key] = { stamp: value.stamp, ...(value.version !== undefined ? { version: value.version } : {}), checkedAt: value.checkedAt, expiresAt: value.expiresAt };
    }
    return result;
  } catch { return undefined; }
  finally { if (fd !== undefined) closeSync(fd); }
}
const codexInstallChecks = new Map<string, number>();
export function codexNpmMetadata(cli: string): string | undefined {
  try {
    const entry = realpathSync(cli);
    const root = dirname(dirname(entry));
    const metadata = readFileSync(join(root, 'package.json'), 'utf8');
    const pkg = JSON.parse(metadata), bin = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.codex;
    return pkg.name === '@openai/codex' && typeof bin === 'string' && realpathSync(resolve(root, bin)) === entry ? metadata : undefined;
  } catch { return undefined; }
}
function hasCachedCodexCapability(home: string, entry: string, big: BigIntStats, metadata: string, payloadStamp: string | undefined, now: number) {
  const dir = resolveCapabilityCacheDirectory(home);
  if (!dir) return false;
  const entries = readCapabilityDiskEntries(dir);
  if (!entries) return false;
  const fileStamp = `${entry}:${big.dev}:${big.ino}:${big.size}:${big.mtimeNs}:${big.ctimeNs}`;
  const stamp = payloadStamp !== undefined ? JSON.stringify([fileStamp, metadata, payloadStamp]) : JSON.stringify([fileStamp, metadata]);
  const ttl = payloadStamp !== undefined ? 300_000 : 10_000;
  for (const capability of ['full', 'interactive', 'codex-rpc', 'native']) {
    const key = JSON.stringify(['codex', capability, stamp]);
    const record = Object.hasOwn(entries, key) ? entries[key] : undefined;
    if (!record || record.stamp !== stamp) continue;
    if (record.checkedAt > now || record.expiresAt <= now) continue;
    if (record.expiresAt - record.checkedAt > ttl || now - record.checkedAt >= ttl) continue;
    return true;
  }
  return false;
}
// Used by independent command-line processes that select a binary synchronously.
function codexInstallFailure(cli: string, home: string, sourceEnv: NodeJS.ProcessEnv = process.env): string | undefined {
  const metadata = codexNpmMetadata(cli); if (metadata === undefined) return;
  const entry = realpathSync(cli);
  const env = cliEnv(cli, home, sourceEnv), stat = statSync(entry, { bigint: true });
  const payloadStamp = codexNpmNativePayloadStamp(entry);
  const now = Date.now();
  const key = JSON.stringify([entry, String(stat.mtimeNs), String(stat.size), metadata, payloadStamp ?? '', env.PATH]);
  if ((codexInstallChecks.get(key) ?? 0) > now) return;
  if (hasCachedCodexCapability(home, entry, stat, metadata, payloadStamp, now)) {
    if (codexInstallChecks.size >= 32) codexInstallChecks.clear();
    codexInstallChecks.set(key, now + (payloadStamp !== undefined ? 60_000 : 10_000));
    return;
  }
  // The npm entry can exist after its native payload has been removed.
  const result = spawnSync(cli, ['--version'], { stdio: ['ignore', 'pipe', 'pipe'], env, cwd: home, timeout: 3000, killSignal: 'SIGKILL', encoding: 'utf8', maxBuffer: 64000 });
  if (result.status !== 0 || result.error) {
    const reason = (result.error as NodeJS.ErrnoException | undefined)?.code ?? result.signal ?? `exit ${result.status}`;
    return `Codex CLI 실행을 확인하지 못했습니다 (${reason}). 실행 파일: ${cli}. CLI를 다시 설치하거나 설정에서 원본 실행 파일을 지정하세요.`;
  }
  if (codexInstallChecks.size >= 32) codexInstallChecks.clear();
  codexInstallChecks.set(key, now + 10000);
}
export function* cliCandidates(provider: Provider, home: string, settings: Settings, skip: (path: string) => boolean = () => false, options: { includeCmux?: boolean; env?: NodeJS.ProcessEnv } = {}) {
  const override = settings[`${provider}Path`];
  if (override) {
    if (isAbsolute(override) && executable(override) && !isManagedLauncher(override, home) && !skip(override)) yield override;
    return;
  }
  const seen = new Set<string>();
  const isCmuxLauncher = provider === 'claude' ? isCmuxClaudeLauncher : isCmuxCodexLauncher;
  for (const directory of searchDirectories(home, options.env)) {
    const path = join(directory, provider);
    if (!executable(path) || isManagedLauncher(path, home) || !options.includeCmux && isCmuxLauncher(path) || skip(path)) continue;
    try { const canonical = realpathSync(path); if (seen.has(canonical)) continue; seen.add(canonical); } catch { continue; }
    yield path;
  }
}
/** Says why no candidate was found: a chosen path that is gone, a file that cannot run, or no file at all. */
export function missingCliReason(provider: Provider, home: string, settings: Settings, env?: NodeJS.ProcessEnv) {
  const override = settings[`${provider}Path`];
  for (const path of override ? [override] : searchDirectories(home, env).map(directory => join(directory, provider))) {
    let file: boolean;
    try { file = statSync(path).isFile(); } catch (error) {
      if (override && ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return `지정한 위치에 CLI 실행 파일이 없습니다. 실행 파일을 다시 선택하거나 경로를 비우고 저장하세요. 경로: ${path}`;
      continue;
    }
    if (file && !executable(path)) return `CLI 파일에 실행 권한이 없습니다. 파일 권한을 확인하거나 CLI를 다시 설치하세요. 경로: ${path}`;
  }
  return override ? 'CLI 실행 파일을 읽을 수 없습니다. 실행 경로를 다시 확인하세요.' : 'CLI를 찾지 못했습니다. 설치한 뒤 다시 찾거나 실행 파일을 선택하세요.';
}
export function findCli(provider: Provider, home: string, settings: Settings, skip: (path: string) => boolean = () => false, options: { includeCmux?: boolean; env?: NodeJS.ProcessEnv; failures?: string[] } = {}) {
  for (const path of cliCandidates(provider, home, settings, skip, options)) {
    const failure = provider === 'codex' ? codexInstallFailure(path, home, options.env) : undefined;
    if (!failure) return path;
    options.failures?.push(failure);
  }
  return '';
}
// Claude changes the Keychain namespace whenever CLAUDE_CONFIG_DIR is present,
// even when its value equals ~/.claude. The imported default must remain implicit.
export function usesDefaultClaudeProfile(account: Pick<Account, 'provider' | 'directory'>) { return account.provider === 'claude' && resolve(account.directory) === join(homedir(), '.claude'); }
export function claudeKeychainService(account: Pick<Account, 'provider' | 'directory'>): string {
  const suffix = usesDefaultClaudeProfile(account) ? '' : `-${createHash('sha256').update(resolve(account.directory).normalize('NFC')).digest('hex').slice(0, 8)}`;
  return `Claude Code-credentials${suffix}`;
}
export function accountEnv(account: Account, cli: string, home = homedir(), sourceEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = cliEnv(cli, home, sourceEnv);
  if (!usesDefaultClaudeProfile(account)) env[account.provider === 'claude' ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME'] = account.directory;
  return env;
}
export function execCli(binary: string, args: string[], env: Record<string, string>, entry: string) {
  if (!process.execve) throw new Error('이 앱의 실행 환경에서 터미널 연동을 지원하지 않습니다.');
  const helper = join(dirname(entry.replace(/\/app\.asar\//, '/app.asar.unpacked/')), 'native/cli-exec');
  if (!isAbsolute(binary) || !executable(helper)) throw new Error('CLI 실행기를 확인할 수 없습니다. SwapDesk 앱을 다시 설치해 주세요.');
  // Node aborts on execve errors; the native owner reports them without changing PID.
  process.execve(helper, [helper, binary, ...args], env);
}
/** `lastInput` sees the output so far. The input stays open until it returns the text that ends it. */
export function run(command: string, args: string[], env: NodeJS.ProcessEnv, options: { cwd?: string; timeout?: number; input?: string; lastInput?: (stdout: string) => string | undefined; completeStdoutBytes?: number; scope?: ChildScope; signal?: AbortSignal } = {}): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((resolve, reject) => {
    if (!command) return reject(new Error('CLI를 찾을 수 없습니다. 설정에서 실행 파일을 지정하세요.'));
    if (options.completeStdoutBytes !== undefined && (!Number.isSafeInteger(options.completeStdoutBytes) || options.completeStdoutBytes < 1)) return reject(new Error('잘못된 CLI 출력 상한입니다.'));
    if (options.timeout !== undefined && (!Number.isFinite(options.timeout) || options.timeout < 1 || options.timeout > 2_147_483_647)) return reject(new Error('잘못된 CLI 응답 시간 상한입니다.'));
    const scope = options.scope ?? standaloneChildren;
    const signal = options.signal ? AbortSignal.any([scope.signal, options.signal]) : scope.signal;
    signal.throwIfAborted();
    let child: ChildProcessByStdio<Writable | null, Readable, Readable>;
    // Codex waits for the end of its input before it sends a message, and macOS can lose that end on Node's pipe.
    try { child = scope.spawn(command, args, { env, cwd: options.cwd, stdin: options.input === undefined ? 'ignore' : 'pipe' }); } catch (error) { reject(error); return; }
    let stdout = '', stderr = '', capturedBytes = 0, settled = false;
    const stdoutDecoder = new StringDecoder('utf8'), stderrDecoder = new StringDecoder('utf8');
    const chunks: Buffer[] = [];
    const fail = (error: Error, timedOut = false) => {
      if (settled) return;
      settled = true; clearTimeout(timer); signal.removeEventListener('abort', closing);
      child.stdin?.destroy(); child.stdout.destroy(); child.stderr.destroy();
      const cleanup = scope.terminate(child); void cleanup.catch(() => {});
      reject(new CliRunError(error, cleanup, timedOut));
    };
    const timer = setTimeout(() => fail(new Error('CLI 응답 시간이 초과되었습니다. 다시 연결해 주세요.'), true), options.timeout ?? 30000);
    const closing = () => fail(scope.signal.aborted
      ? new Error('앱이 종료 중입니다. CLI 작업을 중단했습니다.') : new Error('CLI 작업을 중단했습니다.'));
    signal.addEventListener('abort', closing, { once: true });
    child.stdin?.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'EPIPE' || error.code === 'ERR_STREAM_DESTROYED') return;
      fail(error);
    });
    child.stdout.on('error', fail); child.stderr.on('error', fail);
    child.stdout.on('data', (data: Buffer) => {
      if (options.completeStdoutBytes === undefined) {
        stdout = (stdout + stdoutDecoder.write(data)).slice(-2_000_000);
        const last = child.stdin?.writable ? options.lastInput?.(stdout) : undefined;
        if (last !== undefined) child.stdin!.end(last);
        return;
      }
      if (settled) return;
      capturedBytes += data.length;
      if (capturedBytes > options.completeStdoutBytes) {
        fail(new Error('CLI 출력이 허용된 byte 상한을 초과했습니다.'));
      } else chunks.push(data);
    });
    child.stderr.on('data', d => { stderr = (stderr + stderrDecoder.write(d)).slice(-20000); });
    child.on('error', fail);
    child.on('close', code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', closing);
      if (options.completeStdoutBytes === undefined) stdout = (stdout + stdoutDecoder.end()).slice(-2_000_000);
      stderr = (stderr + stderrDecoder.end()).slice(-20000);
      if (options.completeStdoutBytes !== undefined) {
        try { stdout = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks, capturedBytes)); }
        catch { return reject(new Error('CLI 출력이 유효한 UTF-8이 아닙니다.')); }
      }
      resolve({ stdout, stderr, code: code ?? -1 });
    });
    if (signal.aborted) closing();
    else if (options.lastInput) child.stdin?.write(options.input);
    else child.stdin?.end(options.input);
  });
}
export function safeError(error: unknown) { return redacted(errorMessage(error)); }
/** The original text, for activity details. Screens use safeError. */
export function originalError(error: unknown) { return redacted(error instanceof Error ? error.message : String(error)); }
function redacted(message: string) {
  return message
    .replace(/("(?:access_?token|refresh_?token|id_?token|api_?key|authorization)"\s*:\s*")([^"\\]*(?:\\.[^"\\]*)*)(")/gi, '$1[숨김]$3')
    .replace(/(\\"(?:access_?token|refresh_?token|id_?token|api_?key|authorization)\\"\s*:\s*\\")((?:[^\\"]|\\[^"])*)(\\")/gi, '$1[숨김]$3')
    .replace(/\b(?:sk-|sk-ant-|eyJ)[A-Za-z0-9._-]{16,}/g, '[숨김]')
    .replace(/(Bearer\s+)\S+/gi, '$1[숨김]')
    .slice(0, 1000);
}
