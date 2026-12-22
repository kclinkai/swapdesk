import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { DirectoryIdentity } from './file-publication';
import type { AgeRequest, AgeResult } from './codex-storage-age';
import type { CodexDiskFile, CodexDiskInventory } from './codex-disk';
import { nativeDirectory } from './native-volume';
import { explained } from './operation-error';

const STORAGE_SCAN_TIMEOUT_MS = 25_000;
const STORAGE_SCAN_MAX_ENTRIES = 200_000;

const unread = (cause: unknown) => explained('Codex 대화 파일을 확인하지 못했습니다.', cause);
class ScanTimeout extends Error {}
const tooMany = () => unread(new Error('대화 파일이 너무 많습니다.'));

// Scanning is opt-in. Keep cold disk reads and JSONL decoding off the UI
// process, and release the worker and its scratch buffer after each pass.
function readStorage<T, B = never>(workerData: DirectoryIdentity | AgeRequest, signal: AbortSignal,
  collect?: (batch: B) => boolean,
  timeoutMs = STORAGE_SCAN_TIMEOUT_MS) {
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const worker = new Worker(join(nativeDirectory, '..', 'codex-storage-worker.cjs'), {
      workerData, resourceLimits: { maxOldGenerationSizeMb: 256 },
    });
    let forceTimer: NodeJS.Timeout | undefined;
    let timedOut = false;
    let exceeded = false;
    const cancel = () => {
      try { worker.postMessage('cancel'); }
      catch { void worker.terminate().catch(() => {}); }
      if (!forceTimer) {
        forceTimer = setTimeout(() => { forceTimer = undefined; void worker.terminate().catch(() => {}); }, 1500);
        forceTimer.unref();
      }
    };
    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      cancel();
    }, timeoutMs);
    timeoutTimer.unref();
    signal.addEventListener('abort', cancel, { once: true });
    let result: T | null = null, failure: unknown;
    worker.on('message', message => {
      if (signal.aborted || timedOut || exceeded) return;
      if (collect && message?.batch) {
        if (!collect(message.batch)) {
          exceeded = true;
          cancel();
          return;
        }
        worker.postMessage('next');
      } else if (typeof message?.failure === 'string') failure = new Error(message.failure);
      else result = message;
    });
    worker.once('messageerror', cancel);
    worker.once('error', error => { result = null; failure = error; });
    worker.once('exit', code => {
      clearTimeout(timeoutTimer);
      signal.removeEventListener('abort', cancel);
      if (forceTimer) { clearTimeout(forceTimer); forceTimer = undefined; }
      if (signal.aborted) reject(signal.reason);
      else if (timedOut) reject(unread(new ScanTimeout('검사 시간이 초과됐습니다.')));
      else if (exceeded) reject(tooMany());
      else if (failure !== undefined || code || !result) reject(unread(failure));
      else resolve(result);
    });
  });
}

export async function readStorageDisk(
  root: DirectoryIdentity,
  signal: AbortSignal,
  options?: { timeoutMs?: number; maxEntries?: number },
) {
  const maxEntries = options?.maxEntries ?? STORAGE_SCAN_MAX_ENTRIES;
  const files: CodexDiskFile[] = [], folders: CodexDiskInventory['folders'] = [];
  let totalEntries = 0;
  const collect = (batch: Pick<CodexDiskInventory, 'files' | 'folders'>) => {
    totalEntries += batch.files.length + batch.folders.length;
    if (totalEntries > maxEntries) return false;
    files.push(...batch.files);
    folders.push(...batch.folders);
    return true;
  };
  const disk = await readStorage<CodexDiskInventory, Parameters<typeof collect>[0]>(root, signal, collect, options?.timeoutMs);
  if (!files.length && !folders.length) {
    if (disk.files.length + disk.folders.length > maxEntries) throw tooMany();
    return disk;
  }
  if (!collect(disk)) throw tooMany();
  return { ...disk, files, folders };
}

export async function readStorageAges(
  root: DirectoryIdentity,
  files: CodexDiskFile[],
  cutoff: number,
  signal: AbortSignal,
  options?: { timeoutMs?: number },
) {
  const held = new Map<CodexDiskFile, Exclude<AgeResult, 'old'>>();
  let checked = 0;
  const record = (result: AgeResult) => {
    if (result !== 'old') held.set(files[checked], result);
    checked++;
    return true;
  };
  // Reading every candidate can take minutes. After each time limit another worker
  // continues with the files that are left, so only a file that needs the whole limit stays unverified.
  while (checked < files.length) {
    const start = checked;
    try {
      await readStorage<true, AgeResult>({ task: 'age', root, files: files.slice(start), cutoff }, signal, record, options?.timeoutMs);
    } catch (error) {
      if (!((error as Error).cause instanceof ScanTimeout)) throw error;
      if (checked === start) record('incomplete');
    }
  }
  return held;
}
