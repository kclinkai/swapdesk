import { constants, closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { HEADER_CHUNK } from './codex-binding';
import { matches, sameCodexFile, type CodexDiskFile } from './codex-disk';
import { CodexJsonlScanner } from './codex-jsonl';
import type { DirectoryIdentity } from './file-publication';

export type AgeRequest = { task: 'age'; root: DirectoryIdentity; files: CodexDiskFile[]; cutoff: number };
export type AgeResult = 'old' | 'recent' | 'incomplete' | 'changed';

export async function scanStorageAges({ root, files, cutoff }: AgeRequest, signal: AbortSignal) {
  const scratch = Buffer.allocUnsafe(HEADER_CHUNK);
  const result: AgeResult[] = [];
  let chunks = 0;
  for (const file of files) {
    signal.throwIfAborted();
    if (!await sameCodexFile(root, file)) { result.push('changed'); continue; }
    let reason: AgeResult = 'incomplete';
    try {
      const fd = openSync(join(root.path, file.relative), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        if (!matches(file, fstatSync(fd, { bigint: true }))) { result.push('changed'); continue; }
        const scanner = new CodexJsonlScanner('age');
        for (let offset = 0; offset < file.bytes;) {
          if (++chunks % 16 === 0) await setImmediate(undefined, { signal });
          const size = readSync(fd, scratch, 0, Math.min(scratch.length, file.bytes - offset), offset);
          if (!size) break;
          offset += size;
          scanner.push(scratch.subarray(0, size));
          if (scanner.latestEventAt > cutoff) { reason = 'recent'; break; }
          if (offset === file.bytes) {
            scanner.finish();
            if (scanner.latestEventAt > 0) reason = 'old';
          }
        }
        if (!matches(file, fstatSync(fd, { bigint: true }))) reason = 'changed';
      } finally { closeSync(fd); }
    } catch {
      signal.throwIfAborted();
      reason = 'incomplete';
    }
    result.push(await sameCodexFile(root, file) ? reason : 'changed');
  }
  return result;
}
