import { DatabaseSync } from 'node:sqlite';
import { chmodSync, closeSync, fsyncSync, lstatSync, mkdtempSync, openSync, readdirSync, realpathSync, rmdirSync, unlinkSync, writeSync, type BigIntStats } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { directoryIdentity, readFileReference, streamFileReference, verifyDirectory, type DirectoryIdentity } from './file-publication';

const suffixes = ['', '-wal', '-journal'] as const;
const changed = () => new Error('읽기 전용 SQLite 원본이 변경되었거나 안전하게 읽을 수 없습니다. 기존 상태는 변경하지 않았습니다.');
const stampKeys = ['dev', 'ino', 'mode', 'size', 'mtimeNs', 'ctimeNs'] as const;
type Tuple = (BigIntStats | null)[];
export type ReadonlySqliteSnapshot = { db: DatabaseSync; close(cause?: unknown): void };

function inside(root: string, path: string) {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('../');
}
function entry(root: DirectoryIdentity, path: string): BigIntStats | null {
  let stat;
  try { stat = lstatSync(path, { bigint: true }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
  if (!stat.isFile() || realpathSync(path) !== join(root.path, basename(path))) throw changed();
  return stat;
}
function same(a: BigIntStats | null, b: BigIntStats | null) {
  return a === null || b === null ? a === b : stampKeys.every(key => a[key] === b[key]);
}
function throwFailures(errors: unknown[]) {
  if (errors.length === 1) throw errors[0];
  if (errors.length) throw new AggregateError(errors, '읽기 전용 SQLite 작업과 원본 변경 확인 또는 임시 파일 정리를 완료하지 못했습니다.');
}
function cleanup(root: DirectoryIdentity) {
  verifyDirectory(root);
  const names = readdirSync(root.path);
  for (const name of names) {
    if (!['database.sqlite', 'database.sqlite-wal', 'database.sqlite-shm', 'database.sqlite-journal'].includes(name)) throw changed();
    verifyDirectory(root);
    if (!entry(root, join(root.path, name))) throw changed();
    unlinkSync(join(root.path, name));
  }
  verifyDirectory(root); rmdirSync(root.path);
}
function scratchDirectory(forbidden: string[]): DirectoryIdentity {
  const candidates = [...new Set([tmpdir(), process.platform === 'darwin' ? '/private/tmp' : '/tmp'])];
  for (const candidate of candidates) {
    let parent;
    try {
      if (!lstatSync(candidate).isDirectory()) continue;
      parent = directoryIdentity(candidate);
    }
    catch (error) {
      if (['ENOENT', 'EACCES', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) continue;
      throw error;
    }
    if (forbidden.some(root => inside(root, parent.path))) continue;
    verifyDirectory(parent);
    const path = mkdtempSync(join(parent.path, 'swapdesk-sqlite-read-'));
    const root = directoryIdentity(path);
    try {
      verifyDirectory(parent); verifyDirectory(root);
      if (forbidden.some(value => inside(value, root.path))) throw changed();
      chmodSync(root.path, 0o700); verifyDirectory(root);
      return root;
    } catch (error) {
      const failures = [error]; try { cleanup(root); } catch (failure) { failures.push(failure); }
      throwFailures(failures);
    }
  }
  throw new Error('원본 계정과 분리된 SQLite 임시 폴더를 만들 수 없습니다. 기존 상태는 변경하지 않았습니다.');
}

/** SQLite could read the file and found it broken. A lock, a full disk, a missing permission or a newer format is not damage. */
export function sqliteDamaged(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = ((error as { errcode?: number }).errcode ?? 0) & 0xff;
  return code === 11 || code === 26 || sqliteDamaged(error.cause);
}

// A SQLite readOnly connection can still create or mmap-write a source SHM.
// Replay a stable main/WAL pair in an owned private directory instead. Never
// copy/open/delete the original SHM, and never accept a hot rollback journal.
export function openReadonlySqliteSnapshot(path: string, forbiddenRoots: readonly string[] = []): ReadonlySqliteSnapshot {
  path = resolve(path);
  const root = directoryIdentity(dirname(path));
  const forbidden = [...new Set([root.path, ...forbiddenRoots.map(value => directoryIdentity(value).path)])];
  const captured: Tuple = suffixes.map(suffix => entry(root, path + suffix));
  entry(root, path + '-shm');
  if (!captured[0]) throw changed();
  const verifyTuple = () => {
    verifyDirectory(root);
    if (suffixes.some((suffix, i) => !same(captured[i], entry(root, path + suffix)))) throw changed();
    // Other readers can legitimately change read-index bytes or create SHM.
    // Its regular/missing state is checked, but it is not a data fingerprint.
    entry(root, path + '-shm'); verifyDirectory(root);
  };
  const snapshots = suffixes.map((suffix, i) => readFileReference(root.requested, path + suffix, i !== 0));
  verifyTuple();
  if (snapshots.some((snapshot, i) => snapshot === null ? captured[i] !== null : captured[i] === null
    || snapshot.dev !== String(captured[i]!.dev) || snapshot.ino !== String(captured[i]!.ino) || BigInt(snapshot.size) !== captured[i]!.size
    || snapshot.root.path !== root.path || snapshot.root.dev !== root.dev || snapshot.root.ino !== root.ino)) throw changed();
  const verify = () => {
    verifyTuple();
    for (const [i, suffix] of suffixes.entries()) {
      const current = readFileReference(root.requested, path + suffix, i !== 0), previous = snapshots[i];
      if (current === null || previous === null ? current !== previous : current.dev !== previous.dev || current.ino !== previous.ino || current.digest !== previous.digest) throw changed();
    }
    verifyTuple();
  };
  // streamFileReference rechecks each captured digest while copying. Validate
  // the whole pair after the copy and again after the reader has closed.
  const journal = snapshots[2], journalHeader = Buffer.alloc(28); let journalOffset = 0;
  if (journal) streamFileReference(journal, { push(bytes) {
    if (journalOffset < 28) journalOffset += bytes.copy(journalHeader, journalOffset, 0, 28 - journalOffset);
  } });
  if (journal && (journal.size > 0 && journal.size < 28 || journalHeader.some(byte => byte !== 0))) throw new Error('SQLite rollback journal이 활성 상태이거나 복구가 필요합니다. 원본 CLI를 종료하거나 저장소를 복구한 뒤 다시 실행하세요. 기존 상태는 변경하지 않았습니다.');
  const scratch = scratchDirectory(forbidden), shadow = join(scratch.path, 'database.sqlite');
  let db: DatabaseSync | undefined, cleanupStarted = false;
  try {
    for (const [i, suffix] of ['', '-wal'].entries()) {
      if (!snapshots[i]) continue;
      verifyDirectory(scratch);
      const fd = openSync(shadow + suffix, 'wx', 0o600);
      try {
        streamFileReference(snapshots[i]!, { push(bytes) {
          for (let offset = 0; offset < bytes.length;) {
            const written = writeSync(fd, bytes, offset, bytes.length - offset);
            if (!written) throw new Error('SQLite 임시 사본을 저장하지 못했습니다.');
            offset += written;
          }
        } });
        fsyncSync(fd);
      } finally { closeSync(fd); }
      verifyDirectory(scratch);
    }
    verify(); verifyDirectory(scratch);
    db = new DatabaseSync(shadow, { readOnly: true });
    // BEGIN is deferred. Pin the read transaction and open WAL/SHM before
    // unlinking the private copy so a stopped reader leaves no named files.
    db.exec('PRAGMA busy_timeout=2000; PRAGMA trusted_schema=OFF; BEGIN; SELECT rootpage FROM sqlite_schema LIMIT 1');
    cleanupStarted = true;
    cleanup(scratch);
    let closed = false;
    const reader = db;
    return {
      db: reader,
      close(...causes: unknown[]) {
        if (closed) { throwFailures(causes); return; }
        closed = true;
        const failures = [...causes];
        try { reader.close(); } catch (error) { failures.push(error); }
        try { verify(); } catch (error) { failures.push(error); }
        throwFailures(failures);
      },
    };
  } catch (error) {
    const failures = [error];
    try { db?.close(); } catch (failure) { failures.push(failure); }
    try { verify(); } catch (failure) { failures.push(failure); }
    if (!cleanupStarted) try { cleanup(scratch); } catch (failure) { failures.push(failure); }
    throwFailures(failures); throw error;
  }
}

export function readReadonlySqlite<T>(path: string, forbiddenRoots: readonly string[], read: (db: DatabaseSync) => T): T {
  const reader = openReadonlySqliteSnapshot(path, forbiddenRoots);
  let result: T;
  try { result = read(reader.db); }
  catch (error) { reader.close(error); throw error; }
  reader.close(); return result;
}
