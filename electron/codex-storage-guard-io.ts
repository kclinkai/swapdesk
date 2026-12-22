import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { parentPort, workerData, Worker } from 'node:worker_threads';
import { codexStorageGuard, type StorageProtection } from './codex-storage-guard';
import { sameCodexFiles, sameCodexFolders, scanCodexDisk, type CodexDiskFile, type CodexDiskInventory } from './codex-disk';
import { assertResumeFiles, readFileReference, type DirectoryIdentity, type FileReference } from './file-publication';
import { nativeDirectory } from './native-volume';
import { explained } from './operation-error';
import { safeError } from './runtime';

type File = { id?: string | null; relative: string };
type Request = { id: number; rows: [string, string][]; after?: 'snapshot' | 'peers' | 'all' };
type Protection = StorageProtection | undefined;
const entry = join(nativeDirectory, '..', 'codex-storage-worker.cjs');
const unavailable = (cause?: unknown) => explained('Codex 대화 보존 기록을 확인하지 못했습니다. 원본을 보존했습니다.', cause);
const scanBudget = () => ({ entries: 100_000, bytes: 1024 ** 3 });

// Resume can resolve a physical history_base in a different account. Keep
// other profiles' metadata inside this worker, scoped to this one pass.
async function dependencies(target: DirectoryIdentity, peers: DirectoryIdentity[]) {
  const copies = new Map<string, { root: DirectoryIdentity; file: CodexDiskFile }[]>();
  const equal = new Map<string, FileReference[]>();
  const parents = new Set<string>();
  const sources: { root: DirectoryIdentity; disk: CodexDiskInventory }[] = [];
  const budget = scanBudget();
  for (const root of peers) {
    const disk = await scanCodexDisk(root, undefined, budget).catch(error => { throw new Error(`${safeError(error)} (${root.path})`); });
    const unknown = disk.files.find(file => !file.referencesKnown);
    if (!disk.complete || unknown) throw new Error(`다른 계정의 대화 파일을 모두 확인하지 못했습니다. (${unknown ? join(root.path, unknown.relative) : root.path})`);
    for (const file of disk.files) {
      for (const id of file.parents) parents.add(id);
      if (parents.size > 100_000) throw unavailable();
      const add = (id: string) => {
        const matches = copies.get(id);
        if (matches) matches.push({ root, file }); else copies.set(id, [{ root, file }]);
      };
      if (file.id) add(file.id);
      if (file.physicalId && file.physicalId !== file.id) add(file.physicalId);
      file.parents = [];
      delete file.cwd;
    }
    sources.push({ root, disk });
  }
  // Resume selects the longest prefix or an explicitly chosen branch across
  // accounts. A matching UUID alone cannot prove the other copy is equivalent.
  function compare(thread: string, relative: string): Protection {
    if (parents.has(thread)) return 'dependent';
    const others = copies.get(thread);
    if (!others) return;
    try {
      const prior = equal.get(relative);
      if (prior) { assertResumeFiles(prior); return; }
      const path = join(target.path, relative), stat = lstatSync(path, { bigint: true });
      if (!stat.isFile() || stat.nlink !== 1n) return 'incomplete';
      const size = Number(stat.size);
      if (others.some(({ file }) => file.issue || file.bytes !== size ||
          file.archived !== relative.startsWith('archived_sessions/'))) return 'duplicate';
      if (size * (1 + others.length) > budget.bytes) return 'incomplete';
      const read = (root: DirectoryIdentity, file: string) =>
        readFileReference(root.path, file, false, { push(chunk, length) {
          if (length !== size) throw unavailable();
          budget.bytes -= chunk.length;
        } })!;
      const original = read(target, path), refs = [original];
      for (const { root, file } of others) {
        const copy = read(root, join(root.path, file.relative));
        if (copy.dev !== file.dev || copy.ino !== file.ino || copy.stamp !== file.stamp) return 'changed';
        if (copy.digest !== original.digest) return 'duplicate';
        refs.push(copy);
      }
      assertResumeFiles(refs);
      equal.set(relative, refs);
    } catch { return 'incomplete'; }
  }
  return async () => {
    for (const { root, disk } of sources) {
      if (!await sameCodexFiles(root, disk.files) || !await sameCodexFolders(root, disk)) throw new Error(`검사 중 다른 계정의 대화 파일이 변경되었습니다. (${root.path})`);
    }
    return compare;
  };
}

// After unlink, an incomplete sibling prevents confirmation but cannot
// disprove a reference from another complete, unchanged file.
async function recheckRemoved(roots: DirectoryIdentity[], inspect: DirectoryIdentity[], thread: string, relative: string): Promise<Protection> {
  let uncertain: Protection;
  for (const root of roots) {
    const reason = codexStorageGuard([root])(thread, relative);
    if (reason === 'recovery' || reason === 'dependent') return reason;
    uncertain ??= reason;
  }
  const budget = scanBudget();
  for (const root of inspect) {
    const disk = await scanCodexDisk(root, undefined, budget).catch(() => undefined);
    if (!disk) { uncertain = 'incomplete'; continue; }
    for (const file of disk.files) {
      if (file.referencesKnown && file.parents.includes(thread) && await sameCodexFiles(root, [file])) return 'dependent';
      // A new copy cannot be compared with a file that has already disappeared.
      if (!file.referencesKnown || file.id === thread || file.physicalId === thread) uncertain = 'incomplete';
    }
    if (!uncertain && (!await sameCodexFiles(root, disk.files) || !await sameCodexFolders(root, disk))) uncertain = 'incomplete';
  }
  return uncertain;
}

// The disk scanner and the reference reader share an entry, never a live worker.
export function serveStorageGuard() {
  if (!parentPort || workerData?.task !== 'references') return false;
  const port = parentPort, roots: DirectoryIdentity[] = workerData.roots;
  let guard: ReturnType<typeof codexStorageGuard> | undefined;
  let check: Awaited<ReturnType<typeof dependencies>> | undefined, failed = false, failure: string | undefined;
  port.on('message', async ({ id, rows, after }: Request) => {
    if (after === 'peers' || after === 'all') {
      const inspect = after === 'all' ? [roots[0], ...workerData.peers] : workerData.peers;
      const reason = await recheckRemoved(roots, inspect, ...rows[0]);
      port.postMessage({ id, reasons: [reason], failed: false });
      return;
    }
    let compare: ((thread: string, relative: string) => Protection) | undefined;
    if (workerData.peers?.length && !failed) {
      try {
        check ??= await dependencies(roots[0], workerData.peers);
        compare = await check();
      } catch (error) { failed = true; failure = safeError(error); check = undefined; }
    }
    guard?.refresh();
    const protect = guard ??= codexStorageGuard(roots);
    const reasons = rows.map(([thread, relative]) => {
      if (failed) return 'incomplete';
      // The peer snapshot was just checked. Its matching copies can no
      // longer be compared to a path the CLI has already removed.
      return protect(thread, relative) ?? (after ? undefined : compare?.(thread, relative));
    });
    port.postMessage({ id, reasons, failed, detail: failure ?? protect.detail() });
  });
  return true;
}

function channel(roots: readonly DirectoryIdentity[], signal: AbortSignal, script: string, peers: readonly DirectoryIdentity[]) {
  signal.throwIfAborted();
  if (!roots.length) throw unavailable();
  const worker = new Worker(script, {
    workerData: { task: 'references', roots, peers }, resourceLimits: { maxOldGenerationSizeMb: 256 },
  });
  let id = 0, ended = false, failed = false, stopped: unknown, detail: string | undefined;
  let pending: { signal: AbortSignal; size: number; resolve: (reasons: Protection[]) => void; reject: (error: unknown) => void } | undefined;
  const finish = () => {
    ended = true;
    pending?.signal.removeEventListener('abort', close);
    pending?.reject(pending.signal.aborted ? pending.signal.reason : unavailable(stopped));
    pending = undefined;
  };
  const closed = new Promise<void>(resolve => worker.once('exit', () => { finish(); resolve(); }));
  const close = () => {
    if (!ended) {
      finish();
      void worker.terminate().catch(() => {});
    }
    return closed;
  };
  worker.on('error', error => { stopped = error; void close(); });
  worker.on('message', response => {
    const values = response?.reasons;
    if (!pending || response?.id !== id || typeof response.failed !== 'boolean' ||
        !Array.isArray(values) || values.length !== pending.size || response.failed && values.some(value => value !== 'incomplete') ||
        !values.every(reason => reason === undefined || ['recovery', 'dependent', 'duplicate', 'changed', 'incomplete'].includes(reason))) {
      void close();
      return;
    }
    failed ||= response.failed;
    if (typeof response.detail === 'string') detail ??= response.detail;
    pending.signal.removeEventListener('abort', close);
    pending.resolve(values);
    pending = undefined;
  });
  // Abort the outstanding query, but keep the idle snapshot through an
  // in-flight CLI deletion. The owner closes the channel at the end of the pass.
  const query = (rows: Request['rows'], request = signal, after?: Request['after']) => new Promise<Protection[]>((resolve, reject) => {
    request.throwIfAborted();
    if (ended || pending) throw unavailable(stopped);
    pending = { signal: request, size: rows.length, resolve, reject };
    request.addEventListener('abort', close, { once: true });
    try { worker.postMessage({ id: ++id, rows, after }); }
    catch { void close(); }
  });
  return { query, close, invalidated: () => failed, detail: () => detail };
}

export async function readStorageGuards(roots: readonly DirectoryIdentity[], files: readonly File[], signal: AbortSignal,
  script = entry, peers: readonly DirectoryIdentity[] = []) {
  const source = openStorageGuard(roots, signal, script, peers);
  try { return await source.list(files); }
  finally { await source.close(); }
}

// Keep the catalogue's worker until the end of the pass. Recheck its
// snapshot immediately before each individual CLI handoff.
export function openStorageGuard(roots: readonly DirectoryIdentity[], signal: AbortSignal,
  script = entry, peers: readonly DirectoryIdentity[] = []) {
  const source = channel(roots, signal, script, peers);
  return {
    async list(files: readonly File[]) {
      const rows: Request['rows'] = files.map(file => [file.id ?? '', file.relative]);
      const values = await source.query(rows);
      signal.throwIfAborted();
      const byPath = new Map<string, StorageProtection>();
      values.forEach((reason, index) => { if (reason) byPath.set(rows[index][1], reason); });
      return byPath;
    },
    check: async (thread: string, relative: string) => (await source.query([[thread, relative]]))[0],
    async afterRemoval(file: File, localChanges: Promise<boolean>): Promise<Protection> {
      // Only the submitted removal can finish after cancellation. Give the
      // snapshot check and any fresh comparison one shared shutdown deadline.
      const confirmation = new AbortController();
      let timer: NodeJS.Timeout | undefined;
      const stop = () => { timer = setTimeout(() => confirmation.abort(), 3000); };
      if (signal.aborted) stop();
      else signal.addEventListener('abort', stop, { once: true });
      try {
        const rows: Request['rows'] = [[file.id ?? '', file.relative]];
        const [changed, [reason]] = await Promise.all([localChanges, source.query(rows, confirmation.signal, 'snapshot')]);
        if (reason === 'dependent' || reason === 'recovery') return reason;
        if (!changed && !reason && !source.invalidated()) return;
        // A new reference can arrive in either the current folder or a
        // peer. A different file changing is not evidence to restore this one.
        const [fresh] = await source.query(rows, confirmation.signal, changed ? 'all' : 'peers');
        return fresh ?? (changed ? 'changed' : source.invalidated() ? undefined : reason);
      } finally {
        clearTimeout(timer);
        signal.removeEventListener('abort', stop);
      }
    },
    invalidated: source.invalidated,
    detail: source.detail,
    close: source.close,
  };
}
