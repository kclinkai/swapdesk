import { constants, closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, realpathSync, unlinkSync, writeSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import * as z from 'zod';
import { claudeSettingsArgument } from './claude-arguments';
import { directoryIdentity, isFinderMetadata, verifyDirectory, type DirectoryIdentity } from './file-publication';
import { processBirth } from './external-sessions';
import { StateFileWriter } from './state-file';
import { PROFILE_SETTINGS_BYTES } from './profile-settings';

const absolute = z.string().refine(isAbsolute), identityNumber = z.string().regex(/^\d+$/);
const identitySchema = z.object({ requested: absolute, path: absolute, dev: identityNumber, ino: identityNumber }).strict();
const recordSchema = z.object({ version: z.literal(1), id: z.string().uuid(), parent: identitySchema, source: absolute, sourceDev: identityNumber, sourceIno: identityNumber, sourceDigest: z.string().regex(/^[a-f0-9]{64}$/), path: absolute, digest: z.string().regex(/^[a-f0-9]{64}$/), pid: z.number().int().positive(), birth: z.string().min(1).max(100), execution: z.enum(['same-pid', 'managed-prepared', 'managed-starting', 'managed-running']), file: z.object({ dev: identityNumber, ino: identityNumber }).strict().nullable() }).strict();
type Record = z.infer<typeof recordSchema>;
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const changed = () => new Error('Claude 설정 원본 또는 보존 폴더가 변경되었습니다. 원본 설정으로 다시 실행하세요.');
const same = (a: { dev: number; ino: number }, b: { dev: number; ino: number }) => a.dev === b.dev && a.ino === b.ino;
// A second augmentation (resume after status line) reads the first generated file.
const maxOverlayBytes = 2 * PROFILE_SETTINGS_BYTES;

function stableSettingsFile(path: string, limit = PROFILE_SETTINGS_BYTES) {
  const parent = directoryIdentity(dirname(resolve(path))), canonical = join(parent.path, basename(path));
  const entry = lstatSync(path);
  if (!entry.isFile() || realpathSync(path) !== canonical || entry.size > limit) throw changed();
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd);
    if (!before.isFile() || !same(entry, before) || before.size > limit) throw changed();
    const bytes = Buffer.alloc(before.size);
    for (let offset = 0; offset < bytes.length;) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!count) throw changed(); offset += count;
    }
    const after = fstatSync(fd), current = lstatSync(path);
    verifyDirectory(parent);
    if (!same(before, after) || !current.isFile() || !same(after, current) || before.size !== after.size || after.size !== current.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || after.mtimeMs !== current.mtimeMs || after.ctimeMs !== current.ctimeMs || realpathSync(path) !== canonical) throw changed();
    return { parent, bytes, stat: after, path: canonical };
  } finally { closeSync(fd); }
}

// Claude reports a missing file or invalid JSON itself. Only the caller can report a file SwapDesk refused.
export function readClaudeSettings(value: string, overlays?: ClaudeSettingsOverlays, refused?: () => void): { value: { [key: string]: unknown }; file: ReturnType<typeof stableSettingsFile> | null } | null {
  try {
    const file = value.trim().startsWith('{') ? null : overlays ? overlays.readSource(value) : stableSettingsFile(value);
    const parsed: unknown = JSON.parse(file ? new TextDecoder('utf-8', { fatal: true }).decode(file.bytes) : value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? { value: parsed as { [key: string]: unknown }, file } : null;
  } catch (error) {
    if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== 'ENOENT') refused?.();
    return null;
  }
}

export const statuslineOmitted = 'Claude 설정 파일의 권한과 원본을 보존하기 위해 계정 상태줄을 추가하지 않았습니다.';
export class ClaudeSettingsOverlays {
  readonly warnings: string[] = [];
  private readonly root: DirectoryIdentity;
  private readonly registry: DirectoryIdentity;
  private readonly created: Record[] = [];
  private tracked = false;
  constructor(readonly directory: string, private readonly managed = false) {
    this.root = directoryIdentity(directory);
    const path = join(this.root.path, 'claude-settings-overlays');
    try { mkdirSync(path, { mode: 0o700 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    verifyDirectory(this.root); this.registry = directoryIdentity(path);
  }
  private guard() { verifyDirectory(this.root); verifyDirectory(this.registry); }
  readSource(path: string) {
    const generated = this.created.find(record => join(record.parent.requested, basename(record.path)) === path);
    const source = stableSettingsFile(path, generated ? maxOverlayBytes : PROFILE_SETTINGS_BYTES);
    if (generated && (String(source.stat.dev) !== generated.file?.dev || String(source.stat.ino) !== generated.file.ino || hash(source.bytes) !== generated.digest)) throw changed();
    return source;
  }
  private recordFile(id: string) { return join(this.registry.path, `${id}.json`); }
  private save(record: Record) {
    this.guard(); new StateFileWriter(this.recordFile(record.id)).write(JSON.stringify(record) + '\n'); this.guard();
  }
  private remove(record: Record) {
    this.guard(); verifyDirectory(record.parent);
    if (record.path !== join(record.parent.path, `.swapdesk-claude-settings-${record.id}.json`) || !record.file) throw changed();
    const current = stableSettingsFile(record.path, maxOverlayBytes);
    if (String(current.stat.dev) !== record.file.dev || String(current.stat.ino) !== record.file.ino || hash(current.bytes) !== record.digest || (current.stat.mode & 0o777) !== 0o600) throw changed();
    verifyDirectory(record.parent); this.guard();
    const entry = lstatSync(record.path);
    if (!same(entry, current.stat)) throw changed();
    unlinkSync(record.path); this.sync(record.parent);
    const writer = new StateFileWriter(this.recordFile(record.id));
    const bytes = writer.read(16 * 1024);
    if (!bytes || JSON.stringify(recordSchema.parse(JSON.parse(bytes.toString('utf8')))) !== JSON.stringify(record)) throw changed();
    this.guard(); unlinkSync(this.recordFile(record.id)); this.sync(this.registry);
  }
  private discardEmptyIntent(record: Record) {
    this.guard(); verifyDirectory(record.parent);
    try { lstatSync(record.path); throw changed(); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    const writer = new StateFileWriter(this.recordFile(record.id)), bytes = writer.read(16 * 1024);
    if (!bytes || JSON.stringify(recordSchema.parse(JSON.parse(bytes.toString('utf8')))) !== JSON.stringify(record)) throw changed();
    this.guard(); unlinkSync(this.recordFile(record.id)); this.sync(this.registry);
  }
  private sync(directory: DirectoryIdentity) {
    verifyDirectory(directory);
    const fd = openSync(directory.path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { const stat = fstatSync(fd); if (String(stat.dev) !== directory.dev || String(stat.ino) !== directory.ino) throw changed(); fsyncSync(fd); verifyDirectory(directory); } finally { closeSync(fd); }
  }
  recover() {
    this.guard();
    const files = readdirSync(this.registry.path, { withFileTypes: true }).filter(file => !isFinderMetadata(file.name, file)).map(file => file.name);
    if (files.length > 1024) throw new Error('Claude 임시 설정 보존 기록이 너무 많습니다. 앱 데이터의 claude-settings-overlays를 확인하세요.');
    for (const name of files) {
      if (!/^[a-f0-9-]{36}\.json$/.test(name)) { this.warnings.push(`Claude 설정 보존 기록을 확인하세요: ${this.registry.path}`); continue; }
      try {
        const bytes = new StateFileWriter(join(this.registry.path, name)).read(16 * 1024);
        if (!bytes) continue;
        const record = recordSchema.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
        if (name !== `${record.id}.json`) throw changed();
        let alive: boolean;
        try { alive = processBirth(record.pid) === record.birth; }
        catch {
          try { process.kill(record.pid, 0); continue; }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') continue; alive = false; }
        }
        if (!alive) {
          if (record.execution === 'managed-starting') throw new Error('Claude 실행 PID 게시가 중단되었습니다. 실행 종료와 임시 설정의 소유권을 직접 확인하세요.');
          try { this.remove(record); }
          catch (error) {
            try { this.discardEmptyIntent(record); }
            catch { throw error; }
          }
        }
      } catch { this.warnings.push(`Claude 임시 설정의 소유권을 확인하지 못했습니다. 보존 위치: ${this.registry.path}`); }
    }
  }
  create(source: NonNullable<ReturnType<typeof readClaudeSettings>>['file'], value: { [key: string]: unknown }) {
    if (!source) throw changed();
    this.guard(); verifyDirectory(source.parent);
    const fresh = stableSettingsFile(source.path, maxOverlayBytes);
    if (!same(fresh.stat, source.stat) || !fresh.bytes.equals(source.bytes)) throw changed();
    const id = randomUUID(), bytes = Buffer.from(JSON.stringify(value) + '\n'), path = join(source.parent.path, `.swapdesk-claude-settings-${id}.json`);
    if (bytes.length > maxOverlayBytes) throw changed();
    const record: Record = { version: 1, id, parent: source.parent, source: source.path, sourceDev: String(source.stat.dev), sourceIno: String(source.stat.ino), sourceDigest: hash(source.bytes), path, digest: hash(bytes), pid: process.pid, birth: processBirth(process.pid), execution: this.managed ? 'managed-prepared' : 'same-pid', file: null };
    this.save(record);
    let fd: number | undefined;
    try {
      this.guard(); verifyDirectory(source.parent);
      fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      const stat = fstatSync(fd); record.file = { dev: String(stat.dev), ino: String(stat.ino) };
      for (let offset = 0; offset < bytes.length;) { const count = writeSync(fd, bytes, offset, bytes.length - offset, offset); if (!count) throw changed(); offset += count; }
      fsyncSync(fd); this.sync(source.parent);
      const readback = stableSettingsFile(path, maxOverlayBytes);
      if (!same(stat, readback.stat) || !readback.bytes.equals(bytes)) throw changed();
      const original = stableSettingsFile(source.path, maxOverlayBytes);
      if (!same(original.stat, source.stat) || !original.bytes.equals(source.bytes)) throw changed();
      this.save(record); this.created.push(record); return join(source.parent.requested, basename(path));
    } catch (error) {
      if (record.file) {
        try { this.save(record); this.remove(record); } catch { this.warnings.push(`Claude 임시 설정을 보존했습니다: ${path}`); }
      } else try { this.discardEmptyIntent(record); } catch { this.warnings.push(`Claude 설정 생성 기록을 보존했습니다: ${this.recordFile(id)}`); }
      throw error;
    } finally { if (fd !== undefined) closeSync(fd); }
  }
  track(pid: number) {
    this.tracked = true;
    if (!this.created.length) return true;
    try {
      const birth = processBirth(pid);
      for (let index = 0; index < this.created.length; index++) {
        const previous = this.created[index];
        if (previous.execution !== 'managed-starting') throw changed();
        const record: Record = { ...previous, pid, birth, execution: 'managed-running' };
        try { this.save(record); this.created[index] = record; }
        catch (error) {
          try {
            this.guard(); const bytes = new StateFileWriter(this.recordFile(record.id)).read(16 * 1024);
            if (bytes && JSON.stringify(recordSchema.parse(JSON.parse(bytes.toString('utf8')))) === JSON.stringify(record)) this.created[index] = record;
          } catch {}
          throw error;
        }
      }
      return true;
    } catch { this.warnings.push(`Claude 실행 PID를 저장하지 못했습니다. 임시 설정 보존 위치: ${this.registry.path}`); return false; }
  }
  beforeSpawn() {
    this.assertReady();
    if (!this.managed) return;
    for (let index = 0; index < this.created.length; index++) {
      const record: Record = { ...this.created[index], execution: 'managed-starting' };
      this.save(record); this.created[index] = record;
    }
  }
  assertReady() {
    this.guard();
    for (const record of this.created) {
      if (!record.file) throw changed();
      verifyDirectory(record.parent);
      const source = stableSettingsFile(record.source, maxOverlayBytes), overlay = stableSettingsFile(record.path, maxOverlayBytes);
      if (String(source.stat.dev) !== record.sourceDev || String(source.stat.ino) !== record.sourceIno || hash(source.bytes) !== record.sourceDigest || String(overlay.stat.dev) !== record.file.dev || String(overlay.stat.ino) !== record.file.ino || hash(overlay.bytes) !== record.digest || (overlay.stat.mode & 0o777) !== 0o600) throw changed();
    }
  }
  abort() {
    if (this.tracked) return;
    this.finish();
  }
  release() { this.finish(); }
  private finish() {
    for (let index = this.created.length - 1; index >= 0; index--) {
      const record = this.created[index];
      try { this.remove(record); this.created.splice(index, 1); }
      catch {
        try { this.discardEmptyIntent(record); this.created.splice(index, 1); }
        catch { this.warnings.push(`Claude 임시 설정을 보존했습니다: ${record.path}`); }
      }
    }
  }
}

export function augmentClaudeSettings(args: string[], additions: { [key: string]: unknown }, overlays?: ClaudeSettingsOverlays, required = false) {
  const argument = claudeSettingsArgument(args), result = [...args];
  if (!argument) {
    const end = args.indexOf('--'); result.splice(end < 0 ? result.length : end, 0, '--settings', JSON.stringify(additions)); return result;
  }
  const supplied = readClaudeSettings(argument.inline ? args[argument.index].slice('--settings='.length) : args[argument.index] ?? '', overlays);
  if (!supplied) {
    if (required) throw new Error('Claude 재시작 설정을 안전하게 추가하지 못했습니다. 유효한 설정 파일 또는 inline JSON을 지정하세요.');
    return result;
  }
  const value = { ...supplied.value, ...additions };
  let replacement: string;
  if (supplied.file) {
    if (!overlays) {
      if (required) throw new Error('Claude 파일 설정을 보존할 앱 데이터 위치를 확인하지 못했습니다. SwapDesk 터미널 연동으로 다시 실행하세요.');
      return result;
    }
    try { replacement = overlays.create(supplied.file, value); }
    catch (error) {
      if (required) throw new Error('Claude 설정 파일과 같은 폴더에 재시작용 임시 설정을 만들 수 없습니다. 쓰기 가능한 설정 폴더 또는 inline JSON을 사용하세요.', { cause: error });
      overlays.warnings.push(statuslineOmitted); return result;
    }
  } else replacement = JSON.stringify(value);
  result[argument.index] = argument.inline ? `--settings=${replacement}` : replacement;
  return result;
}
