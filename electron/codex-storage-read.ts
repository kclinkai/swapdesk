import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { DirectoryIdentity } from './file-publication';
import type { AgeRequest, AgeResult } from './codex-storage-age';
import type { CodexDiskFile, CodexDiskInventory } from './codex-disk';
import { nativeDirectory } from './native-volume';

const STORAGE_SCAN_TIMEOUT_MS = 25_000;
const STORAGE_SCAN_MAX_ENTRIES = 200_000;

// Scanning is opt-in. Keep cold disk reads and JSONL decoding off the UI
// process, and release the worker and its scratch buffer after each pass.
function readStorage<T>(workerData: DirectoryIdentity | AgeRequest, signal: AbortSignal,
  collect?: (batch: Pick<CodexDiskInventory, 'files' | 'folders'>) => boolean,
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
    let result: T | null = null;
    worker.on('message', message => {
      if (signal.aborted || timedOut || exceeded) return;
      if (collect && message?.batch) {
        if (!collect(message.batch)) {
          exceeded = true;
          cancel();
          return;
        }
        worker.postMessage('next');
      } else result = message;
    });
    worker.once('messageerror', cancel);
    worker.once('error', () => { result = null; });
    worker.once('exit', code => {
      clearTimeout(timeoutTimer);
      signal.removeEventListener('abort', cancel);
      if (forceTimer) { clearTimeout(forceTimer); forceTimer = undefined; }
      if (signal.aborted) reject(signal.reason);
      else if (timedOut || exceeded || code || !result) reject(new Error('Codex 대화 파일을 확인하지 못했습니다.'));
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
  const disk = await readStorage<CodexDiskInventory>(root, signal, collect, options?.timeoutMs);
  if (!files.length && !folders.length) {
    if (disk.files.length + disk.folders.length > maxEntries) {
      throw new Error('Codex 대화 파일을 확인하지 못했습니다.');
    }
    return disk;
  }
  if (!collect(disk)) throw new Error('Codex 대화 파일을 확인하지 못했습니다.');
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
  if (files.length) {
    const results = await readStorage<AgeResult[]>({ task: 'age', root, files, cutoff }, signal, undefined, options?.timeoutMs);
    for (const [i, file] of files.entries()) {
      const reason = results[i];
      if (reason !== 'old') held.set(file, reason === 'recent' || reason === 'changed' ? reason : 'incomplete');
    }
  }
  return held;
}
