import { randomUUID } from 'node:crypto';
import { basename, join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import type { StorageEntry, StorageReason, StorageScan } from '../shared/codex-storage';
import { switchReferences } from '../shared/switch-operation';
import type { AppState, ManagedSession } from '../shared/types';
import type { CodexDiskFile, CodexDiskInventory } from './codex-disk';
import type { TerminalHold } from './codex-storage-external';
import type { CodexStorageIndex, StorageThread } from './codex-storage-index';
import type { openStorageGuard } from './codex-storage-guard-io';
import type { ExternalSessions } from './external-sessions';
import { directoryIdentity } from './file-publication';
import { type CodexRoot, projectHoldPath, storageKey } from './codex-storage-roots';

export const day = 86_400_000;
export type StorageAccounts = {
  state: AppState; epoch: number;
  inactive: (session: ManagedSession) => boolean;
  external: Readonly<Pick<ExternalSessions, 'work' | 'incomplete'>>;
};
export type Candidate = {
  row: StorageEntry; file: CodexDiskFile; thread?: StorageThread;
  sessions: string[]; stamp: string;
};
export type Catalogue = {
  source: CodexRoot; scan: StorageScan; items: Map<string, Candidate>; disk: CodexDiskInventory; epoch: number;
};

function externalIndex(profiles: CodexRoot['profiles'], external: StorageAccounts['external']) {
  const projects = new Set<string>();
  let observed: typeof external.work | undefined, unknown = false;
  return (cwd: string) => {
    if (!profiles.size) return false;
    if (external.incomplete) return true;
    // A poll replaces the work array and can finish while the catalogue yields.
    if (observed !== external.work) {
      observed = external.work;
      projects.clear();
      unknown = false;
      for (const work of observed) {
        if (work.provider !== 'codex' || !profiles.has(work.accountId)) continue;
        if (work.state === 'unknown') { unknown = true; break; }
        projects.add(work.project.normalize());
      }
    }
    if (unknown || !projects.size) return unknown;
    const path = projectHoldPath(cwd);
    return projects.has((basename(path) || path).normalize());
  };
}

function managedIndex(source: CodexRoot, context: StorageAccounts) {
  const { profiles } = source;
  const { state } = context;
  const external = externalIndex(profiles, context.external);
  const { referenced } = switchReferences(state.switchOperations);
  const recovery = new Set<string>(), sessions = new Map<string, ManagedSession[]>();
  const pending = new Set<string>();
  for (const operation of state.switchOperations ?? []) {
    if (operation.provider !== 'codex' || operation.status === 'complete') continue;
    for (const entry of operation.entries) {
      if (entry.source.nativeId) recovery.add(entry.source.nativeId.toLowerCase());
      if (entry.target?.nativeId) recovery.add(entry.target.nativeId.toLowerCase());
    }
  }
  for (const session of state.sessions) {
    if (session.kind !== 'work' || session.provider !== 'codex') continue;
    if (!session.nativeId) {
      if (profiles.has(session.accountId) && (!context.inactive(session) || session.hasInput))
        pending.add(projectHoldPath(session.cwd).normalize());
      continue;
    }
    const id = session.nativeId.toLowerCase();
    if (referenced.has(session.id)) recovery.add(id);
    const list = sessions.get(id);
    if (list) list.push(session); else sessions.set(id, [session]);
  }
  // Work continued after its project moved keeps the first folder in its file, while Codex lists the current one.
  return (file: CodexDiskFile, current?: string) => {
    const id = file.id!, matches = sessions.get(id) ?? [];
    let reason: StorageReason | undefined;
    if (recovery.has(id)) reason = 'recovery';
    else if ([...new Set([file.cwd, current])].some(cwd => cwd && (pending.size > 0 && pending.has(projectHoldPath(cwd).normalize()) || external(cwd)))) reason = 'active';
    for (const session of matches) {
      const profile = profiles.get(session.accountId);
      if (!context.inactive(session)) { reason = 'active'; break; }
      if (!profile || session.codexBinding?.status !== 'verified' ||
          session.transcript !== join(source.location.path, file.relative) && session.transcript !== join(profile, file.relative))
        reason = 'recovery';
    }
    return { reason, matches };
  };
}

function increment(counts: Map<string, number>, id?: string) {
  if (id) counts.set(id, (counts.get(id) ?? 0) + 1);
}

export function incomplete(disk: CodexDiskInventory) {
  return !disk.complete || disk.files.some(file => !file.referencesKnown);
}

export function storageDirectories(source: CodexRoot) {
  const paths = new Set([source.location.path, ...source.profiles.values()]);
  return [...paths].map(path => directoryIdentity(path));
}

// A physical rollout, a provider thread, and an optional SwapDesk session
// are different records. Never join them by title or by project directory.
export async function catalogue(source: CodexRoot, disk: CodexDiskInventory, index: CodexStorageIndex | undefined,
  issue: StorageScan['issue'], context: StorageAccounts, signal: AbortSignal,
  terminal?: (thread: string, cwd: string) => TerminalHold | undefined,
  protect?: Pick<ReturnType<typeof openStorageGuard>, 'list'>): Promise<Catalogue> {
  signal.throwIfAborted();
  const { location } = source;
  const files = new Map<string, number>(), duplicates = new Set<string>(), family = new Set<string>();
  const byId = new Map<string, StorageThread>(), managed = managedIndex(source, context);
  const links = new Set<string>();
  let indexed = 0, totalAllocatedBytes = 0;
  for (const file of disk.files) {
    if (++indexed % 512 === 0) await setImmediate(undefined, { signal });
    increment(files, file.id);
    if (file.physicalId !== file.id) increment(files, file.physicalId);
    for (const parent of file.parents) family.add(parent);
    // A draft and its ownership link share disk blocks. Keep both rows for inspection.
    const link = file.issue === 'linked' ? `${file.dev}:${file.ino}` : undefined;
    if (!link || !links.has(link)) totalAllocatedBytes += file.allocatedBytes;
    if (link) links.add(link);
  }
  for (const item of index?.threads ?? []) {
    if (++indexed % 512 === 0) await setImmediate(undefined, { signal });
    if (byId.has(item.id)) duplicates.add(item.id);
    byId.set(item.id, item);
    for (const parent of item.parents) family.add(parent);
    if (item.sessionId && item.sessionId !== item.id) family.add(item.sessionId);
  }
  const items = new Map<string, Candidate>();
  const guard = protect && disk.files.length ? await protect.list(disk.files) : undefined;
  const scan: StorageScan = { location, scan: randomUUID(), rows: [], totalAllocatedBytes, checkedAt: Date.now(), unreadable: disk.unreadable, issue };
  for (const file of disk.files) {
    if (items.size % 128 === 0) await setImmediate(undefined, { signal });
    const id = file.id, thread = id && byId.get(id) || undefined;
    const multiple = !!id && (files.get(id)! > 1 || duplicates.has(id));
    const threadKey = id && storageKey('codex-thread', id);
    const key = threadKey && !multiple ? threadKey : storageKey(location.id, 'file', file.relative);
    // A file path disambiguates rows, but cannot carry a durable choice when
    // an archive moves or another copy is removed.
    const pinLocked = multiple || !id || file.physicalId !== id || !!file.issue;
    const kept = !!threadKey && source.pins.has(threadKey);
    const { reason: held, matches } = managed(file, thread?.cwd);
    const path = join(location.path, file.relative);
    const modifiedAt = Math.max(file.createdAt ?? 0, file.modifiedAt, thread?.updatedAt ?? 0);
    let reason: StorageReason | undefined;
    if (multiple) reason = 'duplicate';
    else if (file.issue || !id || id !== file.physicalId)
      reason = file.issue === 'changed' ? 'changed' : file.issue === 'incomplete' ? 'incomplete' : 'unrecognized';
    else if (family.has(id) || file.parents.length || thread?.parents.length || thread?.sessionId && thread.sessionId !== id) reason = 'dependent';
    else if (held) reason = held;
    else if (issue) reason = issue === 'incomplete' ? 'incomplete' : 'unavailable';
    else if (!thread || thread.ephemeral || thread.archived !== file.archived || thread.path !== path) reason = 'unrecognized';
    else if (thread.active || index?.loaded.has(id)) reason = 'active';
    else if (modifiedAt <= 0 || modifiedAt > scan.checkedAt) reason = 'recent';
    else reason = terminal?.(id, thread.cwd) ?? guard?.get(file.relative);
    const name = (matches[0]?.name || thread?.name)?.slice(0, 512);
    const row: StorageEntry = {
      key, thread: id, name, project: thread?.cwd ?? file.cwd, archived: file.archived, reason, kept,
      ...(pinLocked && { pinLocked: true }),
      modifiedAt: Math.min(modifiedAt, 8_640_000_000_000_000),
      bytes: file.bytes, allocatedBytes: file.allocatedBytes,
    };
    // Bind later approval to content metadata, ownership and the shown title.
    const stamp = storageKey(file.relative, file.dev, file.ino, file.stamp, String(modifiedAt),
      name ?? '', ...matches.map(session => JSON.stringify([session.id, session.accountId, session.startedAt, session.archivedAt])));
    items.set(key, { row, file, thread, sessions: matches.map(session => session.id), stamp });
    scan.rows.push(row);
  }
  return { source, scan, items, disk, epoch: context.epoch };
}

export function excluded(item: Candidate | undefined, cutoff: number, stamp?: string): StorageReason | undefined {
  if (!item || stamp !== undefined && stamp !== item.stamp) return 'changed';
  if (item.row.kept) return 'kept';
  if (item.row.reason) return item.row.reason;
  if (item.row.modifiedAt > cutoff) return 'recent';
}
