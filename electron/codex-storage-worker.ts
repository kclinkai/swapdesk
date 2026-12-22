import { once } from 'node:events';
import { parentPort, workerData, type MessagePort } from 'node:worker_threads';
import { scanStorageAges } from './codex-storage-age';
import { scanCodexDisk } from './codex-disk';
import { serveStorageGuard } from './codex-storage-guard-io';
import type { DirectoryIdentity } from './file-publication';
import { safeError } from './runtime';

// A single large structured clone blocks the main thread even when the
// caller has already cancelled. Allow at most one bounded batch in flight.
async function inventory(port: MessagePort, signal: AbortSignal) {
  const disk = await scanCodexDisk(workerData as DirectoryIdentity, signal);
  if (signal.aborted) return null;
  const { files, folders } = disk;
  const pageSize = 512;
  let offset = 0;
  while (offset + pageSize < Math.max(files.length, folders.length)) {
    if (signal.aborted) return null;
    const end = offset + pageSize;
    port.postMessage({ batch: { files: files.slice(offset, end), folders: folders.slice(offset, end) } });
    if (signal.aborted) return null;
    try {
      if ((await once(port, 'message', { signal }))[0] !== 'next') return null;
    } catch {
      if (signal.aborted) return null;
      throw new Error('Storage inventory stream interrupted');
    }
    offset = end;
  }
  if (signal.aborted) return null;
  return offset ? { ...disk, files: files.slice(offset), folders: folders.slice(offset) } : disk;
}

if (!serveStorageGuard()) {
  const cancelled = new AbortController();
  parentPort!.on('message', message => { if (message === 'cancel') cancelled.abort(); });
  const scan = workerData.task === 'age' ? scanStorageAges(workerData, cancelled.signal, batch => parentPort!.postMessage({ batch }))
    : inventory(parentPort!, cancelled.signal);
  scan.then(result => parentPort!.postMessage(result), error => parentPort!.postMessage({ failure: safeError(error) }))
    .finally(() => parentPort!.close());
}
