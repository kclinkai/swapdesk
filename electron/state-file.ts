import { constants, linkSync, lstatSync, statSync, realpathSync, fstatSync, openSync, readSync, writeSync, ftruncateSync, fchmodSync, fsync, fsyncSync, closeSync, readdirSync, renameSync, unlinkSync } from 'node:fs';
import type { BigIntStats, Stats } from 'node:fs';
import { dirname, basename, join, parse } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { volumeAddon } from './native-volume';
import { systemErrorMessage } from './system-error';

function cloneStateTemporary(source: number, parent: number, name: string) {
  try { return volumeAddon()?.cloneStateTemporary?.(source, parent, name) ?? -1; }
  catch { throw changed(); }
}

type WriteRange = [start: number, end: number];

function cloneWrites(bytes: Buffer, expected: Buffer): WriteRange[] | undefined {
  const block = 16 * 1024;
  const minimum = 256 * 1024;
  const limit = Math.min(bytes.length, expected.length);
  if (limit < minimum) return;
  // The common case is a metadata change in the last block of a long history.
  const whole = Math.floor(limit / block) * block;
  if (bytes.compare(expected, 0, whole, 0, whole) === 0) return [[whole, bytes.length]];
  // Coalesce small gaps. Only matching bytes at the same offsets can stay shared.
  const writes: WriteRange[] = [];
  let start = 0, offset = 0;
  while (offset < limit) {
    const equalStart = offset;
    while (offset < limit) {
      const end = Math.min(offset + block, limit);
      if (bytes.compare(expected, offset, end, offset, end) !== 0) break;
      offset = end;
    }
    if (offset - equalStart >= minimum) {
      if (start < equalStart) writes.push([start, equalStart]);
      start = offset;
    }
    offset += block;
  }
  if (start === 0) return;
  if (start < bytes.length) writes.push([start, bytes.length]);
  return writes;
}

const operations = { cloneStateTemporary, lstatSync, statSync, realpathSync, fstatSync, openSync, readSync, writeSync, ftruncateSync, fchmodSync, fsync: promisify(fsync), fsyncSync, closeSync, renameSync, unlinkSync };
export type StateFileOperations = typeof operations;
const operationNames = Object.keys(operations) as (keyof StateFileOperations)[];
export type PublicationHooks = {
  beforeReplace: () => void;
  verified?: () => void;
  // Retain the identity of the descriptor checked on the last readback,
  // including a verified rename whose directory sync reported an error.
  readback?: (entry: BigIntStats) => void;
  // The name was checked after rename but could not be checked again.
  // This stamp can only identify a candidate for a later full readback.
  unconfirmed?: (entry: BigIntStats) => void;
};
export type PublicationStatus = 'not-published' | 'published-verified' | 'publication-unknown';
export class StatePublicationError extends Error {
  constructor(readonly publication: PublicationStatus, cause: unknown) {
    const detail = systemErrorMessage(cause instanceof AggregateError ? cause.errors[0] : cause) ?? (cause instanceof Error ? cause.message : '파일을 저장하지 못했습니다.');
    super(publication === 'not-published' ? detail : publication === 'published-verified'
      ? `파일은 저장됐지만 후속 처리를 완료하지 못했습니다. ${detail}`
      : '파일을 교체한 뒤 저장 결과를 확인하지 못했습니다. 원본을 보존하고 앱을 다시 시작하세요.', { cause });
  }
}
const same = (a: Stats, b: Stats) => a.dev === b.dev && a.ino === b.ino;
const sameRevision = (a: Stats, b?: Stats) => !!b && same(a, b) && a.size === b.size &&
  a.ctimeMs === b.ctimeMs && a.mtimeMs === b.mtimeMs && a.mode === b.mode && a.nlink === b.nlink;
export class StateFileBusyError extends Error {
  constructor(cause?: unknown) { super('다른 프로세스가 상태를 저장하고 있습니다. 최신 내용을 확인하고 다시 시도하세요.', { cause }); }
}
const changed = () => new Error('상태 저장 폴더 또는 임시 파일이 변경되었습니다. 저장 결과를 확인하세요.');
// Darwin sys/fcntl.h. Node accepts numeric open flags but does not export O_EXLOCK.
const DARWIN_O_EXLOCK = 0x20;
// Joining a long history can take several seconds. A stopped process can hold a lock forever.
const LOCK_WAIT_MS = 30_000, LOCK_POLL_MS = 10;
const validLock = (entry?: Stats): entry is Stats => !!entry?.isFile() && entry.size === 0 && entry.nlink === 1 &&
  entry.uid === process.getuid?.() && (entry.mode & 0o7777) === 0o600;
const invalidLock = () => new Error('저장 잠금 파일을 확인할 수 없습니다. 기존 파일을 보존하고 상태 폴더를 확인하세요.');
export const STATE_FILE_MAX_BYTES = 2 * 1024 * 1024;
/** Earlier states that opened normally, newest first. */
export const stateCopyNames = ['state-copy.json', 'state-copy-previous.json'] as const;

export function readStateJson(file: string, maxBytes = STATE_FILE_MAX_BYTES): unknown {
  const bytes = new StateFileWriter(file).read(maxBytes);
  return bytes === null ? null : JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
}

export class StateFileWriter {
  private readonly io: StateFileOperations;
  private readonly root: string;
  private readonly identity: Stats;
  private syncedState?: Stats;
  // A file that is run needs its mode before it takes its name.
  constructor(readonly file: string, overrides: Partial<StateFileOperations> = {}, private readonly mode: 0o600 | 0o700 = 0o600) {
    this.io = { ...operations, ...overrides };
    this.root = this.io.realpathSync(dirname(file));
    this.identity = this.io.statSync(this.root);
  }
  private guard() {
    if (this.io.realpathSync(dirname(this.file)) !== this.root || !same(this.identity, this.io.statSync(this.root))) throw changed();
  }
  assertRoot() { this.guard(); }
  assertTarget() {
    this.guard();
    const entry = this.entry(join(this.root, basename(this.file)));
    if (entry && !entry.isFile()) throw changed();
    this.guard();
  }
  read(maxBytes = STATE_FILE_MAX_BYTES): Buffer | null {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new Error('잘못된 상태 파일 읽기 상한입니다.');
    const target = join(this.root, basename(this.file));
    // Every save puts a new file in place. If one finishes during a read, the new file is read instead.
    for (let overtaken = 0; ; overtaken++) {
      this.guard();
      const entry = this.entry(target);
      if (!entry) { this.guard(); return null; }
      if (!entry.isFile() || entry.size > maxBytes) throw changed();
      let fd: number | undefined;
      try {
        fd = this.io.openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        const before = this.io.fstatSync(fd);
        if (!before.isFile() || before.size > maxBytes) throw changed();
        const bytes = Buffer.alloc(before.size);
        for (let offset = 0; offset < bytes.length;) {
          const count = this.io.readSync(fd, bytes, offset, bytes.length - offset, offset);
          if (!count) throw changed();
          offset += count;
        }
        const after = this.io.fstatSync(fd), current = this.entry(target);
        this.guard();
        // While the name moves to the new file, macOS can still report the old one, which no longer has a name.
        if (overtaken < 10 && current?.isFile() && (!same(after, current) || !current.nlink)) continue;
        if (!current?.isFile() || !sameRevision(before, after) || !sameRevision(after, current)) throw changed();
        return bytes;
      } finally { if (fd !== undefined) this.io.closeSync(fd); }
    }
  }
  private entry(path: string) {
    try { return this.io.lstatSync(path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
  }
  private openLocked(path: string, flags: number, mode?: number) {
    if (process.platform !== 'darwin') throw new Error('상태 파일 잠금에 macOS가 필요합니다.');
    try { return this.io.openSync(path, flags | DARWIN_O_EXLOCK | constants.O_NONBLOCK | constants.O_NOFOLLOW, mode); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EAGAIN' || code === 'EWOULDBLOCK') throw new StateFileBusyError(error);
      throw error;
    }
  }
  // Tries again only while another process holds the lock. The caller pauses between the values.
  private *lockWhenFree(path: string): Generator<undefined, number> {
    const deadline = performance.now() + LOCK_WAIT_MS;
    for (;;) {
      try { return this.openLocked(path, constants.O_RDONLY | constants.O_CREAT, 0o600); }
      catch (error) { if (!(error instanceof StateFileBusyError) || performance.now() >= deadline) throw error; }
      yield;
    }
  }
  // Terminal commands and the app take turns with work that each of them can start. Waiting keeps the window responsive.
  // `run` can wait too. The system ends the turn of a process that stops, and `current` can stop waiting early.
  async inTurn<T>(run: () => T | Promise<T>, current?: () => void): Promise<T> {
    const path = join(this.root, basename(this.file) + '.lock');
    this.guard();
    const previous = this.entry(path);
    if (previous && !validLock(previous)) throw invalidLock();
    const attempts = this.lockWhenFree(path);
    let attempt = attempts.next();
    while (!attempt.done) { await delay(LOCK_POLL_MS); current?.(); attempt = attempts.next(); }
    const descriptor = attempt.value;
    try {
      const held = this.io.fstatSync(descriptor), entry = this.entry(path);
      if (!validLock(held) || !entry || !same(held, entry)) throw invalidLock();
      this.guard();
      return await run();
    } finally { this.io.closeSync(descriptor); }
  }
  private waitForLock(path: string) {
    const attempts = this.lockWhenFree(path), pause = new Int32Array(new SharedArrayBuffer(4));
    let attempt = attempts.next();
    while (!attempt.done) { Atomics.wait(pause, 0, 0, LOCK_POLL_MS); attempt = attempts.next(); }
    return attempt.value;
  }
  // Keep one inode across write() replacements. Call claim before every
  // mutation so a fresh installation can still perform reads without creating
  // files. The descriptor stays open until the synchronous operation ends.
  // A terminal launch can wait here. The app must not, because that would stop its window.
  withFileLockSync<T>(run: (claim: () => void) => T, wait = false): T {
    const path = join(this.root, basename(this.file) + '.lock');
    this.guard();
    const previous = this.entry(path);
    if (previous && !validLock(previous)) throw invalidLock();
    let active = true, descriptor: number | undefined, held: Stats | undefined;
    const claim = () => {
      if (!active) throw invalidLock();
      this.guard();
      if (descriptor === undefined) {
        // A competing first writer may have finished since our initial read.
        // Require exclusive creation in that case, even if the file is now idle.
        try { descriptor = wait ? this.waitForLock(path) : this.openLocked(path, constants.O_RDONLY | (previous ? 0 : constants.O_CREAT | constants.O_EXCL), 0o600); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new StateFileBusyError(error);
          throw error;
        }
        held = this.io.fstatSync(descriptor);
        if (!validLock(held) || previous && (!same(previous, held) || previous.ctimeMs !== held.ctimeMs)) throw invalidLock();
      }
      const current = this.entry(path);
      if (!held || !validLock(current) || !same(held, current) || current.ctimeMs !== held.ctimeMs) throw invalidLock();
      this.guard();
    };
    try {
      if (previous || wait) claim();
      const result = run(claim);
      if (descriptor !== undefined) claim();
      else if (this.entry(path)) throw new StateFileBusyError();
      return result;
    } finally {
      active = false;
      if (descriptor !== undefined) this.io.closeSync(descriptor);
    }
  }
  private compareBytes(fd: number, expected: Buffer, scratch: Buffer) {
    for (let offset = 0; offset < expected.length;) {
      const count = this.io.readSync(fd, scratch, 0, Math.min(scratch.length, expected.length - offset), offset);
      if (!count || scratch.compare(expected, offset, offset + count, 0, count) !== 0) throw changed();
      offset += count;
    }
  }
  private verifyBytes(fd: number, expected: Buffer, scratch: Buffer) {
    const before = this.io.fstatSync(fd);
    if (!before.isFile() || before.size !== expected.length || (before.mode & 0o777) !== this.mode) throw changed();
    this.compareBytes(fd, expected, scratch);
    const after = this.io.fstatSync(fd);
    if (!same(before, after) || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) throw changed();
  }
  // A repeated state save can reuse our own completed sync. Keep the same
  // exclusive lock and verify every byte, even when the timestamps match.
  private confirmState(target: string, prior: Stats, buffer: Buffer, scratch: Buffer) {
    this.guard();
    if (!sameRevision(prior, this.entry(target))) return false;
    const fd = this.openLocked(target, constants.O_RDONLY);
    try {
      if (!sameRevision(prior, this.io.fstatSync(fd))) throw changed();
      this.verifyBytes(fd, buffer, scratch);
      this.guard();
      if (!sameRevision(prior, this.entry(target))) throw changed();
      return true;
    } finally { this.io.closeSync(fd); }
  }
  // A superseded save may confirm a newer sync, but must never replace it.
  confirmSyncedState(expected: Buffer) {
    const prior = this.syncedState;
    try {
      if (!prior || !this.confirmState(join(this.root, basename(this.file)), prior, expected,
        Buffer.allocUnsafe(Math.min(128 * 1024, expected.length)))) throw changed();
    } catch (cause) {
      this.syncedState = undefined;
      throw new StatePublicationError('not-published', cause);
    }
  }
  write(bytes: string | Buffer, expected?: Buffer | null, hooks?: PublicationHooks) {
    // The synchronous state writer can borrow a regular Buffer until it returns.
    // A callback, injected I/O or another thread could change the caller's bytes.
    const borrow = !hooks && Buffer.isBuffer(bytes) && bytes.buffer instanceof ArrayBuffer && basename(this.file) === 'state.json'
      && operationNames.every(key => this.io[key] === operations[key]);
    const buffer = borrow ? Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength) : Buffer.from(bytes);
    this.flush(this.publish(buffer, expected, hooks));
  }
  // A crash before the rename leaves a complete private copy. Only the exclusive owner of this file may remove it.
  removeAbandoned() {
    const name = basename(this.file);
    this.guard();
    for (const entry of readdirSync(this.root)) {
      if (!entry.startsWith(`${name}.`) || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.tmp$/.test(entry.slice(name.length + 1))) continue;
      const path = join(this.root, entry), current = this.entry(path);
      if (current?.isFile() && current.uid === process.getuid!() && current.nlink === 1) this.io.unlinkSync(path);
    }
  }
  // A clone shares the blocks that the save already synced, so it writes no data
  // and needs no sync of its own. It also keeps the time of that save.
  keepCopy(published: Buffer) {
    const [newest, previous] = stateCopyNames.map(name => join(this.root, name)), copy = new StateFileWriter(newest, this.io);
    if (copy.read(Number.MAX_SAFE_INTEGER)?.equals(published)) return;
    const name = `${basename(this.file)}.${randomUUID()}.tmp`, temp = join(this.root, name), opened: number[] = [];
    const open = (path: string, flags = 0) => { const fd = this.io.openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | flags); opened.push(fd); return fd; };
    let cloned = false;
    try {
      const fd = this.io.cloneStateTemporary(open(join(this.root, basename(this.file))), open(this.root, constants.O_DIRECTORY), name);
      if (fd >= 0) {
        opened.push(fd); cloned = true;
        this.verifyBytes(fd, published, Buffer.allocUnsafe(Math.min(128 * 1024, published.length)));
      }
      this.guard();
      if (this.entry(newest)) this.io.renameSync(newest, previous);
      if (cloned) { this.io.renameSync(temp, newest); cloned = false; }
      else copy.write(published, null);
    } finally {
      if (cloned) this.io.unlinkSync(temp);
      for (const fd of opened) this.io.closeSync(fd);
    }
  }
  private flush(job: Generator<number, void>) {
    for (const fd of job) {
      try { this.io.fsyncSync(fd); }
      catch (error) { job.throw(error); }
    }
  }
  // The owner must hold its reservation through completion. A synchronous
  // withFileLockSync callback cannot hold a lock across these waits.
  async writeAsync(bytes: string | Buffer, expected?: Buffer | null, hooks?: PublicationHooks & { afterFileSync?: () => Promise<void> }) {
    const original = expected && Buffer.from(expected);
    const guards = hooks && { beforeReplace: hooks.beforeReplace.bind(hooks), verified: hooks.verified?.bind(hooks), readback: hooks.readback?.bind(hooks), unconfirmed: hooks.unconfirmed?.bind(hooks) };
    const job = this.publish(Buffer.from(bytes), original, guards);
    let verify = hooks?.afterFileSync;
    for (const fd of job) {
      try {
        await this.io.fsync(fd);
        // Only the private file can wait for another source check. The
        // generator then revalidates the original and acquires its lock.
        if (verify) { await verify(); verify = undefined; }
      }
      catch (error) { job.throw(error); }
    }
  }
  // Other Store writers must see the replacement and its in-memory revision
  // together. Only the private file is synced outside this turn.
  async writeAfterFileSync(bytes: Buffer, expected: Buffer | null, resume: () => void, complete: (failure?: { error: unknown }) => void, signal?: AbortSignal) {
    try {
      const job = this.publish(Buffer.from(bytes), expected, undefined, signal);
      const first = job.next();
      if (!first.done) {
        try { await this.io.fsync(first.value); resume(); }
        catch (error) { job.throw(error); }
        this.flush(job);
      }
    } catch (error) { complete({ error }); return; }
    complete();
  }
  // Both syncs wait outside this turn. `resume` can still refuse the replacement after the first one. `installed` runs
  // in the turn of the rename, so the file and the memory of its owner change together. A newer save can replace the
  // file during the second wait. `latest` is then false, and that save has synced the folder itself.
  async writeBehind(bytes: Buffer, expected: Buffer | null, { resume, installed, latest }: { resume: () => void; installed: () => void; latest: () => boolean }) {
    const job = this.publish(Buffer.from(bytes), expected, undefined, undefined, latest), file = job.next();
    if (file.done) return installed();
    try { await this.io.fsync(file.value); resume(); }
    catch (error) { job.throw(error); }
    const folder = job.next();
    installed();
    if (folder.done) return;
    try { await this.io.fsync(folder.value); }
    catch (error) { job.throw(error); return; }
    job.next();
  }
  // The drivers return sync failures at the yield point so the same locks,
  // cleanup and publication readback cover success and failure.
  private *publish(buffer: Buffer, expected?: Buffer | null, hooks?: PublicationHooks, signal?: AbortSignal, latest?: () => boolean): Generator<number, void> {
    const compareExpected = expected !== undefined;
    const temp = join(this.root, basename(this.file) + '.' + randomUUID() + '.tmp');
    const target = join(this.root, basename(this.file));
    // One bounded buffer covers all pre- and post-rename readbacks, including recovery.
    const scratch = Buffer.allocUnsafe(Math.min(128 * 1024, Math.max(buffer.length, expected?.length ?? 0)));
    const prior = this.syncedState;
    this.syncedState = undefined;
    if (prior && !hooks && Buffer.isBuffer(expected) && buffer.equals(expected)) {
      try {
        if (this.confirmState(target, prior, buffer, scratch)) {
          this.syncedState = prior;
          return;
        }
      } catch (cause) { throw new StatePublicationError('not-published', cause); }
    }
    let verified: Stats | undefined;
    let directoryFd: number | undefined, fd: number | undefined, previousLockFd: number | undefined, identity: Stats | undefined;
    let published = false, renameAttempted = false, ambiguous = false, failed = false, failure: unknown;
    let installed: BigIntStats | undefined;
    const cleanup: unknown[] = [];
    const discard = () => {
      if (published || ambiguous || !identity) return;
      try {
        this.guard();
        const current = this.entry(temp);
        if (current && same(identity, current)) this.io.unlinkSync(temp);
      } catch (error) { cleanup.push(error); }
    };
    const verifyTarget = (descriptor: number, final = false) => {
      this.guard();
      if (!identity || !same(identity, this.io.fstatSync(descriptor))) throw changed();
      const current = this.entry(target);
      if (!current?.isFile() || !same(identity, current)) throw changed();
      this.verifyBytes(descriptor, buffer, scratch);
      this.guard();
      const after = this.entry(target);
      if (!after || !same(identity, after)) throw changed();
      if (final && hooks?.readback) hooks.readback(this.io.fstatSync(descriptor, { bigint: true }));
      return after;
    };
    try {
      this.guard();
      directoryFd = this.io.openSync(this.root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      if (!same(this.identity, this.io.fstatSync(directoryFd))) throw changed();
      this.guard();
      const original = this.entry(target);
      if (original && !original.isFile()) throw changed();
      let staged: WriteRange[] | undefined;
      const verifyOriginal = (stage = false) => {
        if (!compareExpected) return;
        if (expected === null) { if (this.entry(target)) throw changed(); return; }
        if (!Buffer.isBuffer(expected) || !original || original.size !== expected.length) throw changed();
        const originalFd = this.io.openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const before = this.io.fstatSync(originalFd);
          if (!before.isFile() || !same(original, before) || before.size !== expected.length) throw changed();
          this.compareBytes(originalFd, expected, scratch);
          const after = this.io.fstatSync(originalFd), current = this.entry(target);
          this.guard();
          if (!current?.isFile() || !same(before, after) || !same(after, current)
            || before.size !== after.size || after.size !== current.size
            || original.mtimeMs !== after.mtimeMs || after.mtimeMs !== current.mtimeMs
            || original.ctimeMs !== after.ctimeMs || after.ctimeMs !== current.ctimeMs
            || original.mode !== after.mode || after.mode !== current.mode) throw changed();
          const writes = stage && basename(target) === 'state.json' ? cloneWrites(buffer, expected) : undefined;
          if (writes) {
            const cloned = this.io.cloneStateTemporary(originalFd, directoryFd!, basename(temp));
            if (cloned >= 0) {
              fd = cloned;
              identity = this.io.fstatSync(fd);
              staged = writes;
            }
          }
        } finally { this.io.closeSync(originalFd); }
      };
      verifyOriginal(true);
      // Both paths carry the replacement lock through rename and readback.
      fd ??= this.openLocked(temp, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL, this.mode);
      identity ??= this.io.fstatSync(fd);
      const verify = () => {
        this.guard();
        const current = this.entry(temp);
        if (!identity!.isFile() || !current || !same(identity!, current)) throw changed();
        return current;
      };
      verify();
      for (const [start, end] of staged ?? [[0, buffer.length]]) {
        for (let offset = start; offset < end;) {
          const written = this.io.writeSync(fd, buffer, offset, end - offset, offset);
          if (!written) throw new Error('상태 파일을 저장하지 못했습니다.');
          offset += written;
        }
      }
      if (staged && identity.size > buffer.length) this.io.ftruncateSync(fd, buffer.length);
      this.io.fchmodSync(fd, this.mode);
      // Quit can reach its deadline before fsync returns. Remove only our
      // private name and keep the descriptor open until the callback runs.
      signal?.addEventListener('abort', discard);
      try { yield fd; }
      finally { signal?.removeEventListener('abort', discard); }
      this.verifyBytes(fd, buffer, scratch);
      const ready = verify();
      // An absent target has no inode to lock. Its creators serialize on the pinned parent instead.
      previousLockFd = original ? this.openLocked(target, constants.O_RDONLY) : this.openLocked(this.root, constants.O_RDONLY | constants.O_DIRECTORY);
      if (!same(original ?? this.identity, this.io.fstatSync(previousLockFd))) throw changed();
      const current = this.entry(target);
      if (original ? !current || !same(original, current) || original.size !== current.size || original.mtimeMs !== current.mtimeMs || original.ctimeMs !== current.ctimeMs || original.mode !== current.mode : !!current) throw changed();
      verifyOriginal();
      if (hooks) {
        hooks.beforeReplace();
        // A guard can itself read multiple profiles. Recheck both names
        // after it returns, still under the original publication lock.
        if (!sameRevision(ready, verify())) throw changed();
        if (original ? !sameRevision(original, this.entry(target)) : this.entry(target)) throw changed();
      }
      renameAttempted = true; this.io.renameSync(temp, target); published = true;
      verifyTarget(fd);
      if (hooks?.unconfirmed) installed = this.io.fstatSync(fd, { bigint: true });
      // Another save must be able to lock the new file during this wait.
      if (latest) {
        const held = [previousLockFd, fd];
        previousLockFd = fd = undefined;
        for (const descriptor of held) this.io.closeSync(descriptor);
      }
      try { yield directoryFd; }
      catch (cause) {
        if (!latest || latest()) throw new Error('파일을 교체했지만 디렉터리 저장 동기화를 완료하지 못했습니다. 저장 결과를 다시 확인하세요.', { cause });
      }
      if (!latest || latest()) {
        fd ??= this.io.openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        verified = verifyTarget(fd, true);
        hooks?.verified?.();
      }
    } catch (error) {
      failed = true; failure = error;
      if (renameAttempted && !published) {
        try {
          this.guard();
          const current = this.entry(target), temporary = this.entry(temp);
          if (current && same(identity!, current)) published = true;
          else if (!temporary || !same(identity!, temporary)) ambiguous = true;
        } catch { ambiguous = true; }
      }
    }
    finally {
      discard();
      for (const descriptor of [previousLockFd, fd, directoryFd]) if (descriptor !== undefined) {
        try { this.io.closeSync(descriptor); } catch (error) { cleanup.push(error); }
      }
    }
    if (failed || cleanup.length) {
      let publication: PublicationStatus = 'not-published';
      if (published || ambiguous) {
        publication = 'publication-unknown';
        let readback: number | undefined;
        try {
          this.guard();
          readback = this.io.openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
          verifyTarget(readback, true); publication = 'published-verified';
        } catch {
          if (installed) try { hooks?.unconfirmed?.(installed); } catch (error) { cleanup.push(error); }
        }
        finally { if (readback !== undefined) try { this.io.closeSync(readback); } catch (error) { cleanup.push(error); } }
      }
      const errors = [...(failed ? [failure] : []), ...cleanup];
      const cause = errors.length === 1 ? errors[0] : new AggregateError(errors, failed && failure instanceof Error ? failure.message : '저장한 파일의 후속 정리를 완료하지 못했습니다.');
      throw new StatePublicationError(publication, cause);
    }
    if (!hooks && basename(target) === 'state.json' && verified?.nlink === 1 && (verified.mode & 0o7777) === 0o600) this.syncedState = verified;
  }
}

/** Where damaged bytes stay. The name comes from the bytes, so another try finds the same file. */
export function damagedCopy(file: string, contents: Buffer) {
  const { name, ext } = parse(file);
  return join(dirname(file), `${name}-damaged-${createHash('sha256').update(contents).digest('hex').slice(0, 12)}${ext}`);
}
/** Keeps the damaged file under another name, then puts a new one in its place. The original name never disappears. */
export function replaceDamaged(file: string, contents: Buffer, next: Buffer | string, hooks?: PublicationHooks) {
  const kept = damagedCopy(file, contents), writer = new StateFileWriter(file);
  if (!writer.read(Number.MAX_SAFE_INTEGER)?.equals(contents)) throw new Error('확인하는 동안 파일이 바뀌어 다시 만들지 않았습니다. 바뀐 파일은 그대로 두었습니다. 다시 시도하세요.');
  try { linkSync(file, kept); }
  catch (error) {
    // The same file can already have this name from a try that stopped here.
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || !new StateFileWriter(kept).read(Number.MAX_SAFE_INTEGER)?.equals(contents)) throw error;
  }
  writer.write(next, contents, hooks);
  return kept;
}
