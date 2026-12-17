import { randomUUID } from 'node:crypto';
import { constants, lstatSync, renameSync } from 'node:fs';
import { open, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export async function saveUsageCsv(path: string, text: string, verify: () => void) {
  const current = () => lstatSync(path, { bigint: true, throwIfNoEntry: false });
  const original = current();
  if (original && !original.isFile()) throw new Error('일반 파일에만 사용량 CSV를 저장할 수 있습니다.');
  const directory = dirname(path);
  const temporary = join(directory, `.swapdesk-csv-${randomUUID()}.tmp`);
  const file = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  let primaryError: unknown;
  let renamed = false;
  try {
    try {
      await file.writeFile(text, 'utf8');
      if (original) await file.chmod(Number(original.mode & 0o777n));
      await file.sync();
    } finally {
      await file.close();
    }
    const latest = current();
    if (latest?.dev !== original?.dev || latest?.ino !== original?.ino || latest?.ctimeNs !== original?.ctimeNs) {
      throw new Error('선택한 CSV 파일이 변경되었습니다. 다시 저장하세요.');
    }
    verify();
    renameSync(temporary, path);
    renamed = true;
    const parent = await open(directory, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0));
    try {
      await parent.sync();
    } finally {
      await parent.close();
    }
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    if (!renamed) {
      try {
        await unlink(temporary);
      } catch (error) {
        if (primaryError === undefined && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
  }
  return path;
}
