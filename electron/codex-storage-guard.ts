import { lstatSync, opendirSync, type BigIntStats } from 'node:fs';
import { join } from 'node:path';
import { isUuid } from './codex-binding';
import { parseCodex, settingsTable } from './codex-config';
import { physicalRolloutId } from './codex-rollout';
import { recordSchema } from './conversation-job-records';
import { safeError } from './runtime';
import { isFinderMetadata, matchesFileStat, readFileSnapshot, receiptSchema, rebindSchema, verifyDirectory, type DirectoryIdentity } from './file-publication';

export type StorageProtection = 'recovery' | 'dependent' | 'duplicate' | 'incomplete' | 'changed';
type Guard = (thread: string, relative: string) => StorageProtection | undefined;
const incomplete = () => new Error('대화 보존 기록을 확인하지 못했습니다.');
const untrusted = () => new Error('대화 보존 기록의 소유자, 권한 또는 파일 종류가 올바르지 않습니다.');
const validPath = (path: string) => path.length <= 4096 && !path.includes('\0') && !path.split('/').some(part => !part || part === '.' || part === '..');
const key = (path: string) => path.normalize('NFC').toLowerCase();

// Shared profiles have distinct protection records but inspect the same rollout.
function referenceMatcher(thread: string, relative: string) {
  if (!isUuid(thread) || !validPath(relative)) return;
  const path = key(relative);
  if (!/^(?:archived_)?sessions\/.+\.jsonl$/.test(path)) return;
  const id = thread.toLowerCase(), physical = physicalRolloutId(path);
  return (index: ReadonlySet<string>) => index.size > 0 &&
    (index.has(id) || index.has(path) || !!physical && physical !== id && index.has(physical));
}

function automationThreads(text: string, ids: Set<string>) {
  let config: ReturnType<typeof parseCodex>;
  // A TOML error quotes the line, which can be the prompt.
  try { config = parseCodex(text); } catch { throw incomplete(); }
  if (!Object.keys(config).length) throw incomplete();
  let found = false;
  const add = (value: unknown) => {
    if (!isUuid(value)) throw incomplete();
    ids.add(value.toLowerCase());
    found = true;
  };
  const target = settingsTable(config.target) ? config.target : undefined;
  for (const table of target ? [config, target] : [config]) {
    for (const [name, value] of Object.entries(table)) {
      if (/^(?:target_?)?(?:thread|conversation)_?id$/i.test(name)) add(value);
    }
  }
  if (target?.type === 'thread' && 'id' in target) add(target.id);
  if (!found && (config.kind === 'heartbeat' || target?.type === 'thread')) throw incomplete();
}

// Build once per scan or confirmation, never reuse a review for deletion.
// Recovery readers can repair volume bindings. This index only reads their schemas.
function protectionIndex(root: DirectoryIdentity) {
  const blocked = (reason: StorageProtection, detail?: string) => ({ reason, detail, current: () => true });
  let inspecting = root.path;
  const automated = new Set<string>(), recovery = new Set<string>(), damaged = new Set<string>();
  const jobs = new Set<string>(), payloads = new Set<string>(), markers = new Set<string>();
  const watched = new Map<string, BigIntStats>();
  const uid = BigInt(process.getuid?.() ?? -1);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let entries = 20_000, bytes = 16 * 1024 * 1024;
  const markerName = (name: string) => /^(?:automations$|\.swapdesk-)/i.test(name);
  const check = (path: string, directory: boolean) => {
    inspecting = path;
    const stat = lstatSync(path, { bigint: true });
    if (stat.uid !== uid || (stat.mode & 0o022n) !== 0n ||
        !(directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1n)) throw untrusted();
    watched.set(path, stat);
    return stat;
  };
  const each = (path: string, visit: (name: string, regular: boolean) => void) => {
    check(path, true);
    const dir = opendirSync(path);
    try {
      for (let item; (item = dir.readSync());) {
        if (--entries < 0) throw incomplete();
        if (isFinderMetadata(item.name, item)) continue;
        visit(item.name, item.isFile());
      }
    } finally { dir.closeSync(); }
  };
  const read = (path: string) => {
    const before = check(path, false);
    const snapshot = readFileSnapshot(root.path, path, false, Math.min(bytes, 512 * 1024))!;
    if (!matchesFileStat(snapshot, before)) throw incomplete();
    bytes -= snapshot.size;
    return decoder.decode(snapshot.bytes);
  };
  const protect = (index: Set<string>, path: unknown) => {
    if (typeof path !== 'string' || !validPath(path)) throw incomplete();
    const normalized = key(path);
    if (normalized === 'sessions' || normalized === 'archived_sessions') throw incomplete();
    if (!/^(?:archived_)?sessions\//.test(normalized)) return;
    index.add(normalized);
    const id = physicalRolloutId(normalized);
    if (id) index.add(id);
  };
  const receipt = (path: string, pin: boolean) => {
    const raw = JSON.parse(read(path));
    const parsed = pin ? rebindSchema.safeParse(raw) : receiptSchema.safeParse(raw);
    // A damaged digest still identifies the affected paths in a known format.
    if (!parsed.success) {
      const fields = pin ? rebindSchema.shape : receiptSchema.options[0].shape;
      const knownVersion = raw?.version === 1 || !pin && raw?.version === 2;
      if (!knownVersion || Object.keys(raw).some(name => !Object.hasOwn(fields, name))) throw incomplete();
    }
    const index = parsed.success ? recovery : damaged;
    protect(index, raw.destination);
    if (!pin || raw.retained !== null) protect(index, pin ? raw.retained?.path : raw.retained);
  };
  const journal = (path: string, name: string) => {
    const raw = JSON.parse(read(path));
    const parsed = recordSchema.safeParse(raw);
    if (!parsed.success && parsed.error.issues.some(issue => !['phase', 'owner', 'source'].includes(String(issue.path[0])))) throw incomplete();
    if (name !== raw.id + '.json' || raw.root.path !== root.path || raw.root.ino !== root.ino || raw.provider !== 'codex') throw incomplete();
    if (parsed.success && raw.phase === 'complete') return;
    if (!raw.nativeId && !raw.transactions.length) throw incomplete();
    jobs.add(raw.id);
    const index = parsed.success ? recovery : damaged;
    if (raw.nativeId) index.add(raw.nativeId.toLowerCase());
    for (const transaction of raw.transactions) protect(index, transaction.destination);
  };
  try { verifyDirectory(root); } catch { return blocked('changed'); }
  try {
    each(root.path, name => {
      if (!markerName(name)) return;
      markers.add(name);
      const path = join(root.path, name), marker = name.toLowerCase();
      if (marker === '.swapdesk-publications') {
        each(path, file => {
          if (!/^[a-f0-9-]{36}(?:\.rebind)?\.json$/.test(file)) throw incomplete();
          receipt(join(path, file), file.endsWith('.rebind.json'));
        });
      } else if (marker.startsWith('.swapdesk-receipt-') || marker.startsWith('.swapdesk-pin-')) {
        receipt(path, marker.startsWith('.swapdesk-pin-'));
      } else if (marker === '.swapdesk-conversation-jobs') {
        each(path, file => journal(join(path, file), file));
      } else if (marker === '.swapdesk-conversation-payloads') {
        each(path, (file, regular) => {
          const match = /^([a-f0-9-]{36})-[a-f0-9-]{36}\.bin(?:\.\d+\.owned)?$/.exec(file);
          if (!regular || !match) throw incomplete();
          payloads.add(match[1]);
        });
      } else if (marker.startsWith('.swapdesk-workspace-link-')) throw incomplete();
      else if (marker === 'automations') {
        each(path, item => {
          const directory = join(path, item);
          check(directory, true);
          const config = join(directory, 'automation.toml');
          if (lstatSync(config, { throwIfNoEntry: false })) automationThreads(read(config), automated);
        });
      }
    });
    for (const id of payloads) if (!jobs.has(id)) throw incomplete();
  } catch (error) { return blocked('incomplete', `${safeError(error)} (${inspecting})`); }
  const current = (initial = false) => {
    try {
      const changed = (a: BigIntStats, b: BigIntStats) => a.ctimeNs !== b.ctimeNs || a.mtimeNs !== b.mtimeNs;
      for (const [path, before] of watched) {
        const after = lstatSync(path, { bigint: true });
        if (before.ino !== after.ino || before.dev !== after.dev) return false;
        if (!changed(before, after)) continue;
        if (initial || path !== root.path) return false;
        // Codex can replace session_index.jsonl after every deletion. New reference
        // names invalidate the index. Existing references are checked individually.
        entries = 20_000;
        each(path, name => { if (markerName(name) && !markers.has(name)) throw incomplete(); });
        if (changed(after, lstatSync(path, { bigint: true }))) return false;
      }
      verifyDirectory(root);
      return true;
    } catch { return false; }
  };
  if (!current(true)) return blocked('changed');
  return { current, damaged, recovery, automated };
}

export function codexStorageGuard(roots: readonly DirectoryIdentity[]) {
  const indices = roots.map(protectionIndex);
  const refresh = () => {
    for (const [i, root] of roots.entries()) if (!indices[i].current()) indices[i] = protectionIndex(root);
  };
  const lookup: Guard = (thread, relative) => {
    let has: ReturnType<typeof referenceMatcher>;
    for (const index of indices) {
      if ('reason' in index) return index.reason;
      has ??= referenceMatcher(thread, relative);
      if (!has || has(index.damaged)) return 'incomplete';
      if (has(index.recovery)) return 'recovery';
      if (has(index.automated)) return 'dependent';
    }
  };
  const detail = () => indices.map(index => 'detail' in index ? index.detail : undefined).find(Boolean);
  return Object.assign(lookup, { refresh, detail });
}
