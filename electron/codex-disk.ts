import { constants, closeSync, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync, type BigIntStats } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { HEADER_CHUNK, isUuid } from './codex-binding';
import { CodexJsonlScanner, codexEventTime, codexRelationName } from './codex-jsonl';
import { physicalRolloutId } from './codex-rollout';
import { verifyDirectory, type DirectoryIdentity } from './file-publication';
import { volumeAddon } from './native-volume';

export type CodexDiskFile = {
  relative: string; dev: string; ino: string; stamp: string;
  bytes: number; allocatedBytes: number; modifiedAt: number; createdAt?: number;
  id?: string; physicalId?: string; cwd?: string; parents: string[]; archived: boolean;
  // A protected copy can still identify the conversation and its dependencies.
  referencesKnown?: boolean;
  issue?: 'unrecognized' | 'incomplete' | 'linked' | 'changed' | 'unreadable';
};
type DiskFolder = { relative: string; stamp: string | null };
export type CodexDiskInventory = { files: CodexDiskFile[]; folders: DiskFolder[]; unreadable: number; complete: boolean };

const stamp = (s: BigIntStats) => `${s.mode}:${s.mtimeNs}:${s.ctimeNs}`;
// Retention cutoffs are whole milliseconds. Never round an edit back across a cutoff.
const modifiedAt = (s: BigIntStats) => Number(s.mtimeMs) + (s.mtimeNs % 1_000_000n > 0n ? 1 : 0);
const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const preserved = /(?:^|\/)(?:\.discard-[a-f0-9-]{36}-)?\.swapdesk-(?:draft|preserved)-/i;
const candidate = (name: string) => /\.jsonl$|^rollout-/i.test(name) || preserved.test(name);
const directoryStamp = (s: BigIntStats) => `${s.dev}:${s.ino}:${stamp(s)}`;
const rolloutName = /^rollout-(?:\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d(?:\.\d+)?Z?-)?[a-fA-F0-9-]{36}\.jsonl$/;

function metadata(file: CodexDiskFile, row: unknown) {
  if (!object(row) || row.type !== 'session_meta' || !object(row.payload)) {
    file.issue = 'unrecognized'; return;
  }
  const payload = row.payload;
  // A restored rollout can have a newer creation time than Codex's cached listing.
  const createdAt = codexEventTime(payload.timestamp);
  if (createdAt !== undefined) file.createdAt = createdAt;
  if (isUuid(payload.id)) file.id = payload.id.toLowerCase();
  if (!file.id || file.id !== file.physicalId || !rolloutName.test(basename(file.relative)) || preserved.test(file.relative)) file.issue = 'unrecognized';
  if (typeof payload.cwd === 'string' && payload.cwd.length <= 4096 && isAbsolute(payload.cwd) && !payload.cwd.includes('\0')) file.cwd = payload.cwd;
  else file.issue = 'unrecognized';

  const parents = new Set<string>();
  let known = !!file.id, references = 0;
  function uncertain() { known = false; file.issue = 'unrecognized'; }
  function reference(value: unknown, physical = false) {
    if (!isUuid(value) || parents.size >= 64) { uncertain(); return; }
    references++;
    if (physical || value.toLowerCase() !== file.id) parents.add(value.toLowerCase());
  }
  const base = payload.history_base;
  if (base != null) {
    if (!object(base) || payload.history_mode !== 'paginated' ||
        !Number.isSafeInteger(base.end_byte_offset) || Number(base.end_byte_offset) < 0 ||
        !Number.isSafeInteger(base.end_ordinal_exclusive) || Number(base.end_ordinal_exclusive) < 1) file.issue = 'unrecognized';
    // A physical base can have the same UUID as this file's logical thread.
    if (object(base)) reference(base.thread_id, true); else uncertain();
  }
  // These describe a fork whose source is in forked_from_id. They are not IDs.
  const forked = Number.isSafeInteger(payload.forked_from_ordinal_exclusive), attached = payload.attached_thread === true;
  // Only descend into relationship descriptors, never tool or instruction fields.
  function relationships(record: Record<string, unknown>, depth: number) {
    if (depth > 6) { uncertain(); return; }
    for (const [key, value] of Object.entries(record)) {
      if (value == null || !depth && key === 'history_base') continue;
      const name = codexRelationName(key);
      if (!name || !depth && (name === 'id' || forked && key === 'forked_from_ordinal_exclusive' || attached && key === 'attached_thread')) continue;
      if (name === 'source' || name === 'subagent') {
        if (object(value)) relationships(value, depth + 1);
        else if (typeof value !== 'string') uncertain();
        continue;
      }
      const before = references;
      if (object(value)) relationships(value, depth + 1);
      else reference(value);
      if (references === before) uncertain();
    }
  }
  relationships(payload, 0);
  if ((payload.subagent_history_start_ordinal != null || forked || attached) && !parents.size) uncertain();
  if (known) file.referencesKnown = true;
  file.parents = [...parents];
}

type ScanBudget = { entries: number; bytes: number };

async function readHeader(fd: number, file: CodexDiskFile, scratch: Buffer, signal?: AbortSignal, budget?: ScanBudget) {
  const scanner = new CodexJsonlScanner('inventory');
  for (let offset = 0, chunks = 0; offset < file.bytes;) {
    const size = Math.min(offset ? scratch.length : 4096, file.bytes - offset, budget?.bytes ?? Infinity);
    if (!size) break;
    const count = readSync(fd, scratch, 0, size, offset);
    if (budget) budget.bytes -= count;
    if (!count) break;
    const bytes = scratch.subarray(0, count), newline = bytes.indexOf(10);
    try {
      if (newline >= 0) {
        // The final read can straddle LF. Do not decode or retain the suffix.
        bytes.fill(0, newline + 1);
        scanner.push(bytes.subarray(0, newline + 1));
        scanner.finish();
        metadata(file, scanner.firstRow);
        return;
      }
      scanner.push(bytes);
    } catch { file.issue = 'unrecognized'; return; }
    offset += count;
    if (++chunks % 16 === 0) await setImmediate(undefined, { signal });
  }
  file.issue = 'incomplete';
}

export function matches(file: CodexDiskFile, stat: BigIntStats) {
  return stat.isFile() && stat.nlink === 1n && file.dev === String(stat.dev) && file.ino === String(stat.ino) &&
    file.stamp === stamp(stat) && file.bytes === Number(stat.size) && file.allocatedBytes === Number(stat.blocks) * 512 &&
    file.modifiedAt === modifiedAt(stat);
}

async function inspect(path: string, relative: string, stat: BigIntStats, scratch: Buffer, signal?: AbortSignal, budget?: ScanBudget): Promise<CodexDiskFile> {
  const file: CodexDiskFile = {
    relative, dev: String(stat.dev), ino: String(stat.ino), stamp: stamp(stat),
    bytes: Number(stat.size), allocatedBytes: Number(stat.blocks) * 512, modifiedAt: modifiedAt(stat),
    archived: relative.startsWith('archived_sessions/'), physicalId: preserved.test(relative) ? undefined : physicalRolloutId(relative), parents: [],
  };
  if (stat.isSymbolicLink() || stat.nlink !== 1n) return { ...file, issue: 'linked' };
  if (!stat.isFile() || (!/\.jsonl$/i.test(relative) && !preserved.test(relative)) || !Number.isSafeInteger(file.bytes) ||
      !Number.isSafeInteger(file.allocatedBytes) || !Number.isSafeInteger(file.modifiedAt)) return { ...file, issue: 'unrecognized' };
  try {
    if (realpathSync.native(path) !== path) return { ...file, issue: 'linked' };
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!matches(file, fstatSync(fd, { bigint: true }))) return { ...file, issue: 'changed' };
      await readHeader(fd, file, scratch, signal, budget);
      if (!matches(file, fstatSync(fd, { bigint: true })) || !matches(file, lstatSync(path, { bigint: true })) ||
          realpathSync.native(path) !== path) file.issue = 'changed';
    } finally { closeSync(fd); }
  } catch (error) {
    signal?.throwIfAborted();
    file.issue = (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'changed' : 'unreadable';
  }
  if (file.issue === 'unreadable' || file.issue === 'changed') delete file.referencesKnown;
  return file;
}

// The worker owns a single scan. Stream each directory once and yield between
// batches so a cancellation can reach it even on a large, warm filesystem.
export async function scanCodexDisk(root: DirectoryIdentity, signal?: AbortSignal, budget?: ScanBudget): Promise<CodexDiskInventory> {
  signal?.throwIfAborted();
  verifyDirectory(root);
  const files: CodexDiskFile[] = [], folders: DiskFolder[] = [];
  let scratch: Buffer | undefined;
  const pending: { relative: string; seen?: BigIntStats }[] = [{ relative: 'archived_sessions' }, { relative: 'sessions' }];
  let unreadable = 0, visited = 0;
  while (pending.length) {
    signal?.throwIfAborted();
    const { relative, seen } = pending.pop()!, path = join(root.path, relative);
    try {
      const before = lstatSync(path, { bigint: true, throwIfNoEntry: false });
      if (!before && !seen) { folders.push({ relative, stamp: null }); continue; }
      if (!before?.isDirectory() || realpathSync.native(path) !== path ||
          seen && (before.dev !== seen.dev || before.ino !== seen.ino)) { unreadable++; continue; }
      folders.push({ relative, stamp: directoryStamp(before) });
      const dir = opendirSync(path);
      try {
        for (let entry; (entry = dir.readSync());) {
          if (budget && (--budget.entries < 0 || !budget.bytes)) return { files: [], folders: [], unreadable: 1, complete: false };
          if (++visited % 64 === 0) {
            await setImmediate(undefined, { signal });
            verifyDirectory(root);
          }
          if (entry.name.includes('\uFFFD')) { unreadable++; continue; }
          if (!entry.isDirectory() && !entry.isSymbolicLink() && !candidate(entry.name)) continue;
          const child = join(path, entry.name), rel = relative + '/' + entry.name;
          try {
            const stat = lstatSync(child, { bigint: true });
            if (stat.isDirectory()) pending.push({ relative: rel, seen: stat });
            else if (candidate(entry.name)) files.push(await inspect(child, rel, stat, scratch ??= Buffer.allocUnsafe(HEADER_CHUNK), signal, budget));
            else if (stat.isSymbolicLink()) unreadable++;
          } catch { signal?.throwIfAborted(); unreadable++; }
        }
      } finally { dir.closeSync(); }
      const after = lstatSync(path, { bigint: true });
      if (directoryStamp(before) !== directoryStamp(after) || realpathSync.native(path) !== path) unreadable++;
    } catch {
      signal?.throwIfAborted();
      unreadable++;
    }
  }
  signal?.throwIfAborted();
  verifyDirectory(root);
  return { files, folders, unreadable, complete: unreadable === 0 };
}

export async function sameCodexFile(root: DirectoryIdentity, file: CodexDiskFile): Promise<boolean> {
  const [folder, ...parts] = file.relative.split('/');
  if (file.issue || !file.referencesKnown || preserved.test(file.relative) || folder !== (file.archived ? 'archived_sessions' : 'sessions') ||
      !parts.length || parts.some(name => !name || name === '.' || name === '..') ||
      !rolloutName.test(parts.at(-1)!) || !file.id || file.physicalId !== file.id || physicalRolloutId(file.relative) !== file.id) return false;
  try {
    verifyDirectory(root);
    const path = join(root.path, file.relative);
    return realpathSync.native(path) === path && matches(file, lstatSync(path, { bigint: true }));
  } catch { return false; }
}

// Keep one open file through the CLI reply. A normal removal needs no
// copy, even for a multi-gigabyte rollout. Unlink changes ctime itself.
export function openCodexRemoval(root: DirectoryIdentity, parent: DirectoryIdentity, file: CodexDiskFile) {
  const path = join(root.path, file.relative);
  const flags = constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW;
  let fd: number | undefined, queue: number | undefined, retained = false;
  function close() {
    try { if (queue !== undefined) closeSync(queue); }
    finally { if (fd !== undefined) closeSync(fd); }
  }
  try {
    verifyDirectory(parent);
    if (dirname(path) !== parent.path) return;
    fd = openSync(path, flags);
    const source = fd;
    // Record writes that restore the original timestamp and length. The
    // metadata check also covers volumes without local APFS notifications.
    const native = volumeAddon();
    const registration = native?.watchRolloutWrites?.(source);
    if (registration === 'hold') return;
    const watch = registration;
    queue = watch?.fd;
    const before = fstatSync(source, { bigint: true });
    if (!matches(file, before) || Number(before.uid) !== process.geteuid?.()) return;
    function finish(referenced: boolean) {
      const now = fstatSync(source, { bigint: true });
      if (now.nlink || now.dev !== before.dev || now.ino !== before.ino || now.uid !== before.uid) return 'changed';
      if (!referenced && now.size === before.size && now.mtimeNs === before.mtimeNs && now.mode === before.mode) {
        if (!watch) return 'removed';
        const changed = native?.rolloutMayHaveChanged?.(source, watch);
        if (changed !== true) return changed === false ? 'removed' : 'changed';
      }
      verifyDirectory(root);
      verifyDirectory(parent);
      const folder = openSync(parent.path, flags | constants.O_DIRECTORY);
      try {
        const dir = fstatSync(folder, { bigint: true });
        if (String(dir.dev) !== parent.dev || String(dir.ino) !== parent.ino ||
            !native?.restoreRemovedRollout?.(source, folder, basename(path))) return 'changed';
        verifyDirectory(root);
        verifyDirectory(parent);
        return 'restored';
      } finally { closeSync(folder); }
    }
    retained = true;
    return { finish, close };
  } catch { return; }
  finally { if (!retained) close(); }
}

function scopedFolder(relative: string) {
  const parts = relative.split('/');
  return ['sessions', 'archived_sessions'].includes(parts[0]) && parts.every(part => part && part !== '.' && part !== '..');
}

// This detects changes to directory membership, not changes to file contents.
// Recheck each selected file separately immediately before use.
export async function sameCodexFolders(root: DirectoryIdentity, inventory: CodexDiskInventory, signal?: AbortSignal): Promise<boolean> {
  signal?.throwIfAborted();
  if (!inventory.complete || inventory.unreadable) return false;
  const required = new Set(['sessions', 'archived_sessions']);
  try {
    verifyDirectory(root);
    let visited = 0;
    for (const { relative, stamp } of inventory.folders) {
      if (++visited % 128 === 0) await setImmediate(undefined, { signal });
      if (!scopedFolder(relative)) return false;
      required.delete(relative);
      const path = join(root.path, relative);
      const current = lstatSync(path, { bigint: true, throwIfNoEntry: false });
      if (stamp === null) {
        if (current || relative.includes('/')) return false;
      } else if (!current?.isDirectory() || directoryStamp(current) !== stamp || realpathSync.native(path) !== path) return false;
    }
    verifyDirectory(root);
    return !required.size;
  } catch {
    signal?.throwIfAborted();
    return false;
  }
}

// Metadata from the header scan must still describe every possible child.
// A directory timestamp alone cannot detect an in-place history_base edit.
export async function sameCodexFiles(root: DirectoryIdentity, files: Iterable<CodexDiskFile>, signal?: AbortSignal) {
  signal?.throwIfAborted();
  try {
    const prefix = root.path + '/';
    const compare = volumeAddon()?.sameRollouts;
    let batch = '', count = 0;
    for (const file of files) {
      const path = prefix + file.relative;
      if (!compare) {
        if (++count % 64 === 0) await setImmediate(undefined, { signal });
        if (!matches(file, lstatSync(path, { bigint: true }))) return false;
        continue;
      }
      if (path.includes('\0')) return false;
      batch += `${path}\0${file.dev}:${file.ino}:${file.stamp}:${file.bytes}:${file.allocatedBytes}:${file.modifiedAt}\0`;
      if (++count === 256) {
        const same = await compare(batch);
        signal?.throwIfAborted();
        if (!same) return false;
        count = 0;
        batch = '';
      }
    }
    if (batch && compare) {
      const same = await compare(batch);
      signal?.throwIfAborted();
      return same;
    }
    return true;
  } catch {
    signal?.throwIfAborted();
    return false;
  }
}

// A batch owns its advancing directory stamps. A successful removal can
// legitimately change its parent, but must not hide another membership change.
export function codexRemovalGuard(inventory: CodexDiskInventory) {
  const folders = inventory.folders.map(folder => ({ ...folder }));
  const current = { ...inventory, folders };
  const byDirectory = new Map(folders.map(folder => [folder.relative, folder]));
  const members = new Map<string, Map<string, CodexDiskFile>>();
  for (const file of inventory.files) {
    const parent = dirname(file.relative);
    let group = members.get(parent);
    if (!group) members.set(parent, group = new Map());
    group.set(basename(file.relative), file);
  }
  function* remaining(except?: string) {
    for (const [owner, peers] of members) {
      if (owner !== except) yield* peers.values();
    }
  }
  let valid = inventory.complete && !inventory.unreadable && [...members.keys()].every(owner => byDirectory.has(owner));
  const sameFolders = async (root: DirectoryIdentity, signal?: AbortSignal) =>
    valid && await sameCodexFolders(root, current, signal);

  const sameFiles = async (root: DirectoryIdentity, signal: AbortSignal) =>
    valid && await sameCodexFiles(root, remaining(), signal);

  async function changedAfterRemoval(root: DirectoryIdentity, file: CodexDiskFile, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (!valid) return true;
    valid = false;
    const parent = dirname(file.relative), name = basename(file.relative);
    const folder = byDirectory.get(parent), expected = members.get(parent);
    const saved = expected?.get(name);
    if (!folder?.stamp || !expected || !saved || saved.issue || !saved.referencesKnown ||
        saved.id !== file.id || saved.dev !== file.dev || saved.ino !== file.ino || saved.stamp !== file.stamp ||
        !scopedFolder(parent)) return true;
    try {
      verifyDirectory(root);
      const path = join(root.path, parent);
      const before = lstatSync(path, { bigint: true });
      if (!before.isDirectory() || realpathSync.native(path) !== path ||
          !folder.stamp.startsWith(`${before.dev}:${before.ino}:${before.mode}:`)) return true;
      const dir = opendirSync(path, { bufferSize: 256 });
      let visited = 0, found = 0;
      try {
        for (let entry; (entry = dir.readSync());) {
          if (++visited % 64 === 0) await setImmediate(undefined, { signal });
          if (entry.name.includes('\uFFFD') || entry.isSymbolicLink() || entry.name === name) return true;
          if (entry.isDirectory()) {
            if (!byDirectory.has(parent + '/' + entry.name)) return true;
          } else if (candidate(entry.name)) {
            if (!entry.isFile() || !expected.has(entry.name)) return true;
            found++;
          }
        }
      } finally { dir.closeSync(); }
      if (found !== expected.size - 1) return true;
      expected.delete(name);
      if (!await sameCodexFiles(root, expected.values(), signal)) return true;
      folder.stamp = directoryStamp(before);
      if (!await sameCodexFolders(root, current, signal)) return true;
      if (!await sameCodexFiles(root, remaining(parent), signal)) return true;
      valid = true;
      return false;
    } catch {
      signal?.throwIfAborted();
      return true;
    }
  }
  return { sameFiles, sameFolders, changedAfterRemoval };
}
