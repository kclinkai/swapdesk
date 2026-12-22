import { dirname } from 'node:path';

/** Chooses a sentence by error code. The error itself keeps the original text for activity details. */
export function systemErrorMessage(error: unknown): string | undefined {
  if (!(error instanceof Error)) return;
  const { code, path, errcode } = error as NodeJS.ErrnoException & { errcode?: number };
  const sqlite = code === 'ERR_SQLITE_ERROR' ? (errcode ?? 0) & 0xff : undefined;
  if ((code === 'EACCES' || code === 'EPERM') && typeof path === 'string')
    return `파일이나 폴더를 열 권한이 없습니다. 권한을 확인한 뒤 다시 시도하세요. 위치: ${path}`;
  // A failed write can name a temporary file with a random name. Its folder is what the user can check.
  if (code === 'ENOSPC') return typeof path === 'string'
    ? `디스크에 남은 공간이 없습니다. 공간을 확보한 뒤 다시 시도하세요. 위치: ${dirname(path)}`
    : '디스크에 남은 공간이 없습니다. 공간을 확보한 뒤 다시 시도하세요.';
  if (sqlite === 10) return '기록 파일을 읽거나 쓰지 못했습니다. 디스크에 남은 공간과 연결을 확인한 뒤 다시 시도하세요.';
  if (sqlite === 13) return '디스크에 남은 공간이 없습니다. 공간을 확보한 뒤 다시 시도하세요.';
  if (sqlite === 14) return '저장된 기록 파일을 열지 못했습니다. 디스크에 남은 공간과 폴더 권한을 확인한 뒤 다시 시도하세요.';
}
export function errorMessage(error: unknown): string {
  return systemErrorMessage(error) ?? (error instanceof Error ? error.message : String(error));
}
