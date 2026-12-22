import { closeSync, constants, fstatSync, lstatSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { exclusiveStagingLock, sharedStagingLock } from './staging-files';

// Admission is published before the launcher checks this file. Either the
// final launch snapshot sees the admission or the launcher waits for the
// single removal already committed to transport. Never lock the data folder:
// an unrelated state file's first publication locks that same directory.
function openGate(directory: string, deleting: boolean) {
  const path = join(directory, 'codex-cleanup.lock');
  const prior = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!deleting && !prior) return;
  const invalid = () => new Error('대화 정리 잠금을 확인하지 못했습니다. 상태 폴더의 codex-cleanup.lock을 그대로 두고 파일 종류, 소유자, 링크 수를 확인하세요.');
  if (prior && !prior.isFile()) throw invalid();
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK |
    (deleting ? exclusiveStagingLock : sharedStagingLock) | (prior ? 0 : constants.O_CREAT | constants.O_EXCL), 0o600);
  try {
    const held = fstatSync(fd, { bigint: true });
    const current = lstatSync(path, { bigint: true });
    if (!held.isFile() || held.nlink !== 1n || held.uid !== BigInt(process.getuid!()) ||
        current.dev !== held.dev || current.ino !== held.ino ||
        prior && (prior.dev !== held.dev || prior.ino !== held.ino)) throw invalid();
    // The shared lock already excludes a pending deletion. Only cleanup
    // requires the app's empty, private file. Never repair it here.
    if (deleting && (held.size !== 0n || (held.mode & 0o7777n) !== 0o600n)) throw invalid();
    return fd;
  } catch (error) { closeSync(fd); throw error; }
}

const busy = (error: unknown) => ['EAGAIN', 'EWOULDBLOCK'].includes((error as NodeJS.ErrnoException).code ?? '');
const refused = (error: unknown) => ['EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')
  ? new Error('대화 정리 잠금에 접근할 수 없습니다. 상태 폴더와 codex-cleanup.lock의 접근 권한을 확인한 뒤 다시 시도하세요.') : error;

export function beginCodexRemoval(directory: string) {
  try {
    const fd = openGate(directory, true);
    if (fd !== undefined) return () => closeSync(fd);
  } catch (error) {
    // A launch holding the gate only postpones cleanup.
    if (!busy(error)) throw refused(error);
  }
}

export async function waitForCodexRemoval(directory: string) {
  const deadline = performance.now() + 3000;
  for (let ms = 8; ; ms = Math.min(ms * 2, 100)) {
    try {
      const fd = openGate(directory, false);
      if (fd !== undefined) closeSync(fd);
      return;
    } catch (error) {
      if (!busy(error)) throw refused(error);
      const left = deadline - performance.now();
      if (left <= 0) throw new Error('대화 파일을 정리하고 있습니다. 완료 후 다시 시도하세요.');
      await delay(Math.min(ms, left));
    }
  }
}
