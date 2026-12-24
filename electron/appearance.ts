import { constants, closeSync, fchmodSync, fstatSync, fsync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, renameSync, rmdirSync, statSync, unlinkSync, writeSync } from 'node:fs';
import type { Stats } from 'node:fs';
import { basename, join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { readProfileBytes, resolveProfile } from '../resources/design/scripts/resolve-profile.mjs';
import { isDeepStrictEqual, promisify } from 'node:util';
import * as z from 'zod';
import { run, safeError } from './runtime';
import { StateFileWriter, StatePublicationError, type StateFileOperations } from './state-file';
import type { Appearance, AppearanceOptions } from '../shared/types';

const fsyncAsync = promisify(fsync);
const DARWIN_O_EXLOCK = 0x20;
const defaultFileOperations = { lstatSync, statSync, realpathSync, fstatSync, openSync, readSync, writeSync, fchmodSync, fsync: fsyncAsync, fsyncSync, closeSync, renameSync, unlinkSync };

const LIMIT = 2 * 1024 * 1024;
const CSS = 'dev-os-design.generated.css', RECEIPT = 'dev-os-design.receipt.json';
const BUNDLE = 'dev-os-design.bundle.json';
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const profileSchema = z.object({
  variation: z.string().optional(), axes: z.record(z.string(), z.unknown()).optional(), flags: z.array(z.string()).optional(),
  overlay: z.record(z.string(), z.unknown()).optional(),
  namespaces: z.array(z.object({ namespace: z.string(), roles: z.array(z.string()).optional(), icons: z.array(z.string()).optional() }).strict()).optional(),
  'spacing-base-unit-px': z.number().optional(),
}).strict();
const receiptSchema = z.object({
  schema: z.literal('dev-os-design.resolution-receipt.v1'), resolverVersion: z.literal('1.0.0'), variation: z.string(),
  axes: z.record(z.string(), z.unknown()), flags: z.array(z.string()), namespaces: z.array(z.object({ namespace: z.string(), roles: z.array(z.string()), icons: z.array(z.string()) }).strict()),
  spacingBaseUnitPx: z.number(), roleCount: z.number().int().positive(),
  roles: z.record(z.string(), z.object({ winningLayer: z.enum(['default', 'project']), sourceDigest: digest }).strict()),
  sources: z.record(z.string(), digest), outputs: z.object({ sheet: z.literal(CSS) }).strict(), resolutionDigest: digest,
}).strict();
const outputSchema = z.object({ css: z.string().min(1), receipt: receiptSchema }).strict();
const optionsSchema = z.object({ mode: z.enum(['dark', 'light', 'system']), density: z.enum(['compact', 'comfortable', 'spacious']), reduceMotion: z.boolean() }).strict();
const pointerSchema = z.object({ generation: z.string().regex(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/) }).strict();
const generationPin = pointerSchema.extend({
  directoryInode: z.string(), files: z.array(z.object({ inode: z.string(), digest }).strict()).length(3),
}).strict();
const retentionSchema = z.object({ current: generationPin, previous: generationPin.optional() }).strict();
type GenerationPin = z.infer<typeof generationPin>;
type Profile = z.infer<typeof profileSchema>;
type Output = z.infer<typeof outputSchema>;
type AppearanceValue = Appearance;
type Dependencies = { fileOperations?: Partial<StateFileOperations>; resolve?: typeof run };
const same = (a: Stats, b: Stats) => a.dev === b.dev && a.ino === b.ino;
class UnsafeAppearanceError extends Error {}
const unsafe = () => new UnsafeAppearanceError('테마 저장 경로나 파일이 변경되었습니다. 원본을 보존하고 수동으로 복구한 뒤 앱을 다시 시작하세요.');
function decode(bytes: Buffer) {
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { throw new Error('테마 파일의 문자 형식을 읽을 수 없습니다.'); }
}
function json(bytes: Buffer): unknown { return JSON.parse(decode(bytes)); }
function sha256(bytes: string | Buffer) { return `sha256:${createHash('sha256').update(bytes).digest('hex')}`; }
function appearanceError(error: unknown) {
  return error instanceof z.ZodError || error instanceof SyntaxError
    ? '테마 파일의 형식이 올바르지 않습니다.' : safeError(error);
}

export class AppearanceStore {
  value: AppearanceValue = { mode: 'dark', density: 'comfortable', reduceMotion: false, css: '', digest: '' };
  private profile: Profile = {};
  private busy = false;
  private blocked = false;
  private pointer?: StateFileWriter;
  private selectedPointer: Buffer | null = null;
  private root?: string;
  private identity?: Stats;
  private readonly tokenAssetCache = new Map<string, { data: unknown; digest: string }>();
  private retentionChain: Promise<void> = Promise.resolve();
  flushRetention(): Promise<void> { return this.retentionChain; }
  constructor(readonly directory: string, readonly resources: string, private readonly dependencies: Dependencies = {}) {
    let rootError: unknown;
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const identity = lstatSync(directory);
      if (!identity.isDirectory()) throw unsafe();
      this.root = realpathSync(directory); this.identity = identity;
      this.pointer = new StateFileWriter(join(directory, 'current.json'), dependencies.fileOperations);
      this.assertRoot();
    } catch (error) { rootError = error; this.blocked = true; }
    let defaultProfileBytes: Buffer;
    let defaultBundle: Output;
    try {
      defaultProfileBytes = this.required(new StateFileWriter(join(resources, 'profile.json')));
      defaultBundle = outputSchema.parse(json(this.required(new StateFileWriter(join(resources, BUNDLE)))));
      this.value = this.verifyOutput(defaultProfileBytes, defaultBundle.css, defaultBundle.receipt);
      this.profile = profileSchema.parse(json(defaultProfileBytes));
    } catch (error) {
      this.blocked = true;
      this.value.error = `기본 테마 리소스를 검증하지 못했습니다. ${appearanceError(error)}`;
      this.value.recovery = 'restart';
      return;
    }
    try {
      if (rootError) throw rootError;
      this.assertPointer();
      const bytes = this.pointer!.read(LIMIT); this.selectedPointer = bytes;
      if (!bytes) return;
      const { generation } = pointerSchema.parse(json(bytes));
      const files = this.generation(generation);
      const profileBytes = this.required(files.profile), css = decode(this.required(files.css)), receipt = json(this.required(files.receipt));
      files.assert();
      const canonical = profileBytes.equals(defaultProfileBytes) ? defaultBundle : this.resolveSync(profileBytes);
      const next = this.validate(profileBytes, css, receipt, canonical);
      files.assert(); this.assertRoot();
      if (!this.pointer!.read(LIMIT)?.equals(bytes)) throw unsafe();
      this.profile = profileSchema.parse(json(profileBytes)); this.value = next;
    } catch (error) {
      if (error instanceof UnsafeAppearanceError || rootError) this.blocked = true;
      this.value.error = `저장된 테마를 적용하지 못했습니다. 검증된 기본 테마를 사용합니다. ${appearanceError(error)}`;
      this.value.recovery = this.blocked ? 'restart' : 'save';
    }
  }
  private required(writer: StateFileWriter) {
    const bytes = writer.read(LIMIT);
    if (!bytes) throw new Error('테마 파일이 없습니다.');
    return bytes;
  }
  private assertRoot() {
    try {
      if (!this.root || !this.identity || !this.pointer) throw unsafe();
      const current = lstatSync(this.directory);
      if (!current.isDirectory() || !same(current, this.identity) || realpathSync(this.directory) !== this.root) throw unsafe();
      this.pointer.assertRoot();
    } catch { throw unsafe(); }
  }
  private assertPointer() {
    this.assertRoot();
    try { if (!lstatSync(join(this.root!, 'current.json')).isFile()) throw unsafe(); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  private generation(id: string) {
    this.assertRoot();
    const path = join(this.root!, id);
    let identity: Stats;
    try { identity = lstatSync(path); if (!identity.isDirectory()) throw unsafe(); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('저장된 테마 세대가 없습니다.'); throw error; }
    const assert = () => {
      this.assertRoot();
      try { const current = lstatSync(path); if (!current.isDirectory() || !same(identity, current) || realpathSync(path) !== path) throw unsafe(); }
      catch { throw unsafe(); }
    };
    const file = (name: string) => {
      assert();
      try { if (!lstatSync(join(path, name)).isFile()) throw unsafe(); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      return new StateFileWriter(join(path, name), this.dependencies.fileOperations);
    };
    return { path, assert, profile: file('profile.json'), css: file(CSS), receipt: file(RECEIPT) };
  }
  private pin(id: string, files: ReturnType<AppearanceStore['generation']>): GenerationPin {
    files.assert();
    const pin = { generation: id, directoryInode: String(lstatSync(files.path, { bigint: true }).ino),
      files: [files.profile, files.css, files.receipt].map(writer => ({
        inode: String(lstatSync(writer.file, { bigint: true }).ino), digest: sha256(this.required(writer)),
      })),
    };
    files.assert();
    return pin;
  }
  private async retain(current: GenerationPin, previousId: string | undefined, asyncWrite: boolean) {
    const journal = new StateFileWriter(join(this.root!, 'retained.json'));
    const old = journal.read(LIMIT);
    const history = old ? retentionSchema.parse(json(old)) : undefined;
    const previous = history?.current.generation === previousId ? history?.current : undefined;
    const expired = previous ? history?.previous : undefined;
    const serialized = JSON.stringify({ current, previous });
    if (asyncWrite && !this.dependencies.fileOperations) await journal.writeAsync(serialized, old);
    else journal.write(serialized, old);
    if (!expired || expired.generation === current.generation || expired.generation === previousId) return;
    const files = this.generation(expired.generation);
    if (!isDeepStrictEqual(this.pin(expired.generation, files), expired)
      || !isDeepStrictEqual(readdirSync(files.path).sort(), [CSS, RECEIPT, 'profile.json'].sort())) return;
    this.assertPointer();
    const pointerBytes = this.required(this.pointer!);
    const activePointer = pointerSchema.safeParse(json(pointerBytes));
    if (!activePointer.success || activePointer.data.generation === expired.generation) return;
    if (!asyncWrite && !this.selectedPointer?.equals(pointerBytes)) return;
    for (const [i, writer] of [files.profile, files.css, files.receipt].entries()) {
      files.assert();
      if (String(lstatSync(writer.file, { bigint: true }).ino) !== expired.files[i].inode || sha256(this.required(writer)) !== expired.files[i].digest) return;
      unlinkSync(writer.file);
    }
    files.assert(); rmdirSync(files.path);
  }
  private scheduleRetention(current: GenerationPin, previousId: string | undefined, defer: boolean): Promise<void> {
    const runTask = async () => {
      if (defer) await new Promise<void>(resolve => setImmediate(resolve));
      try {
        await this.retain(current, previousId, defer);
      } catch { /* An unreadable retention journal or an edited generation stays on disk. */ }
    };
    const next = this.retentionChain.then(runTask, runTask);
    this.retentionChain = next;
    return next;
  }
  private fileIo() {
    return { ...defaultFileOperations, ...this.dependencies.fileOperations };
  }
  private async stageGenerationFiles(
    files: ReturnType<AppearanceStore['generation']>,
    entries: ReadonlyArray<readonly [StateFileWriter, Buffer]>,
    staged: Map<StateFileWriter, { inode: bigint; digest: string; bytes: Buffer }>,
  ): Promise<StatePublicationError | undefined> {
    const io = this.fileIo();
    const useSyncFs = Boolean(this.dependencies.fileOperations);
    const dirIdentity = io.statSync(files.path);
    const entryAt = (path: string) => {
      try { return io.lstatSync(path); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
    };
    const changed = () => new Error('상태 저장 폴더 또는 임시 파일이 변경되었습니다. 저장 결과를 확인하세요.');
    const openTemp = (temp: string) => {
      const flags = constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW
        | (process.platform === 'darwin' ? DARWIN_O_EXLOCK | constants.O_NONBLOCK : 0);
      return io.openSync(temp, flags, 0o600);
    };
    const writeAll = (fd: number, buf: Buffer) => {
      for (let offset = 0; offset < buf.length;) {
        const written = io.writeSync(fd, buf, offset, buf.length - offset, offset);
        if (!written) throw new Error('상태 파일을 저장하지 못했습니다.');
        offset += written;
      }
      io.fchmodSync(fd, 0o600);
    };
    const verifyInstalled = (target: string, expectedIdentity: Stats, expectedBytes: Buffer) => {
      files.assert();
      let readFd: number | undefined;
      try {
        readFd = io.openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        const before = io.fstatSync(readFd);
        if (!before.isFile() || !same(expectedIdentity, before) || before.size !== expectedBytes.length || (before.mode & 0o777) !== 0o600) throw changed();
        const actual = Buffer.alloc(expectedBytes.length);
        for (let offset = 0; offset < actual.length;) {
          const count = io.readSync(readFd, actual, offset, actual.length - offset, offset);
          if (!count) throw changed();
          offset += count;
        }
        if (!actual.equals(expectedBytes)) throw changed();
        const after = io.fstatSync(readFd), current = entryAt(target);
        files.assert();
        if (!current?.isFile() || !same(before, after) || !same(after, current)
          || before.size !== after.size || after.size !== current.size
          || before.mtimeMs !== after.mtimeMs || after.mtimeMs !== current.mtimeMs
          || before.ctimeMs !== after.ctimeMs || after.ctimeMs !== current.ctimeMs) throw changed();
      } finally {
        if (readFd !== undefined) io.closeSync(readFd);
      }
    };
    let warning: StatePublicationError | undefined;
    if (!useSyncFs) {
      const openTemps: Array<{ writer: StateFileWriter; bytes: Buffer; temp: string; fd: number; identity: Stats; published: boolean; ambiguous: boolean }> = [];
      try {
        for (const [writer, bytes] of entries) {
          files.assert();
          if (entryAt(writer.file)) throw changed();
          const temp = `${writer.file}.${randomUUID()}.tmp`;
          const fd = openTemp(temp);
          try {
            const identity = io.fstatSync(fd);
            if (!identity.isFile()) throw changed();
            writeAll(fd, bytes);
            openTemps.push({ writer, bytes, temp, fd, identity, published: false, ambiguous: false });
          } catch (error) {
            try { io.closeSync(fd); } catch {}
            try { io.unlinkSync(temp); } catch {}
            throw error;
          }
        }
        await Promise.all(openTemps.map(item => io.fsync(item.fd)));
        for (const item of openTemps) {
          files.assert();
          const tempStat = entryAt(item.temp);
          if (!tempStat || !same(item.identity, tempStat) || entryAt(item.writer.file)) throw changed();
          let renameAttempted = false;
          try {
            renameAttempted = true;
            io.renameSync(item.temp, item.writer.file);
            item.published = true;
          } catch (error) {
            if (renameAttempted && !item.published) {
              try {
                files.assert();
                const current = entryAt(item.writer.file), temporary = entryAt(item.temp);
                if (current && same(item.identity, current)) item.published = true;
                else if (!temporary || !same(item.identity, temporary)) item.ambiguous = true;
              } catch { item.ambiguous = true; }
            }
            if (item.published || item.ambiguous) {
              try {
                verifyInstalled(item.writer.file, item.identity, item.bytes);
                warning = new StatePublicationError('published-verified', error);
              } catch { throw new StatePublicationError('publication-unknown', error); }
            } else throw new StatePublicationError('not-published', error);
          }
          io.closeSync(item.fd);
          item.fd = -1;
          files.assert();
          staged.set(item.writer, { inode: io.lstatSync(item.writer.file, { bigint: true }).ino, digest: sha256(item.bytes), bytes: item.bytes });
        }
      } finally {
        for (const item of openTemps) {
          if (item.fd >= 0) { try { io.closeSync(item.fd); } catch {} }
          if (!item.published && !item.ambiguous) {
            try {
              const current = entryAt(item.temp);
              if (current && same(item.identity, current)) io.unlinkSync(item.temp);
            } catch {}
          }
        }
      }
    } else {
      for (const [writer, bytes] of entries) {
        files.assert();
        if (entryAt(writer.file)) throw changed();
        const temp = `${writer.file}.${randomUUID()}.tmp`;
        let fd: number | undefined, identity: Stats | undefined;
        let renameAttempted = false, published = false, ambiguous = false;
        try {
          fd = openTemp(temp);
          identity = io.fstatSync(fd);
          if (!identity.isFile()) throw changed();
          writeAll(fd, bytes);
          io.fsyncSync(fd);
          files.assert();
          const tempStat = entryAt(temp);
          if (!tempStat || !same(identity, tempStat) || entryAt(writer.file)) throw changed();
          renameAttempted = true;
          io.renameSync(temp, writer.file);
          published = true;
          io.closeSync(fd); fd = undefined;
          files.assert();
          staged.set(writer, { inode: io.lstatSync(writer.file, { bigint: true }).ino, digest: sha256(bytes), bytes });
        } catch (error) {
          if (renameAttempted && !published && identity) {
            try {
              files.assert();
              const current = entryAt(writer.file), temporary = entryAt(temp);
              if (current && same(identity, current)) published = true;
              else if (!temporary || !same(identity, temporary)) ambiguous = true;
            } catch { ambiguous = true; }
          }
          if (fd !== undefined) { try { io.closeSync(fd); } catch {} }
          if (!published && !ambiguous && identity) {
            try {
              const current = entryAt(temp);
              if (current && same(identity, current)) io.unlinkSync(temp);
            } catch {}
          }
          if (published || ambiguous) {
            try {
              verifyInstalled(writer.file, identity!, bytes);
              warning = new StatePublicationError('published-verified', error);
              staged.set(writer, { inode: io.lstatSync(writer.file, { bigint: true }).ino, digest: sha256(bytes), bytes });
            } catch { throw new StatePublicationError('publication-unknown', error); }
          } else throw error instanceof StatePublicationError ? error : new StatePublicationError('not-published', error);
        }
      }
    }
    let dirFd: number | undefined;
    try {
      files.assert();
      dirFd = io.openSync(files.path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      if (!same(dirIdentity, io.fstatSync(dirFd))) throw changed();
      if (useSyncFs) io.fsyncSync(dirFd);
      else await io.fsync(dirFd);
    } catch (cause) {
      const syncError = new Error('파일을 교체했지만 디렉터리 저장 동기화를 완료하지 못했습니다. 저장 결과를 다시 확인하세요.', { cause });
      try {
        files.assert();
        for (const [writer, pin] of staged) {
          if (io.lstatSync(writer.file, { bigint: true }).ino !== pin.inode || !this.required(writer).equals(pin.bytes)) throw changed();
        }
        warning = new StatePublicationError('published-verified', syncError);
      } catch {
        throw new StatePublicationError('publication-unknown', syncError);
      }
    } finally {
      if (dirFd !== undefined) { try { io.closeSync(dirFd); } catch {} }
    }
    return warning;
  }
  private resolverArgs() { return [join(this.resources, 'scripts/dev-os-design-resolve.mjs'), '--profile-stdin', '--emit-json']; }
  private readTokenAsset(path: string): { data: unknown; digest: string } {
    const cached = this.tokenAssetCache.get(path);
    if (cached) return cached;
    const asset = this.required(new StateFileWriter(path));
    const entry = { data: json(asset), digest: sha256(asset) };
    this.tokenAssetCache.set(path, entry);
    return entry;
  }
  private resolveInProcess(bytes: Buffer): Output {
    try {
      const canonical = resolveProfile(readProfileBytes(bytes), join(this.resources, 'assets/tokens'), path => this.readTokenAsset(path));
      return outputSchema.parse(canonical);
    } catch (error) {
      if (error instanceof UnsafeAppearanceError) throw error;
      throw new Error('선택한 테마를 생성하지 못했습니다. 이전 테마를 유지합니다.');
    }
  }
  private resolveSync(bytes: Buffer): Output {
    const canonical = resolveProfile(readProfileBytes(bytes), join(this.resources, 'assets/tokens'), path => this.readTokenAsset(path));
    return outputSchema.parse(canonical);
  }
  private verifyOutput(bytes: Buffer, css: string, receiptValue: unknown): AppearanceValue {
    const profile = profileSchema.parse(json(bytes));
    const receipt = receiptSchema.parse(receiptValue);
    const variationFile = `${receipt.variation}.tokens.json`;
    const sourceKeys = Object.keys(receipt.sources).sort();
    const expectedKeys = ['core.tokens.json', 'profile', variationFile].sort();
    if (!isDeepStrictEqual(sourceKeys, expectedKeys) || receipt.sources.profile !== sha256(bytes)) {
      throw new Error('테마 설정과 생성된 화면이 일치하지 않습니다.');
    }
    for (const assetName of ['core.tokens.json', variationFile]) {
      const assetPath = join(this.resources, 'assets/tokens', assetName);
      if (receipt.sources[assetName] !== this.readTokenAsset(assetPath).digest) {
        throw new Error('테마 설정과 생성된 화면이 일치하지 않습니다.');
      }
    }
    if (profile.variation !== undefined && profile.variation !== receipt.variation) {
      throw new Error('테마 설정과 생성된 화면이 일치하지 않습니다.');
    }
    for (const [axis, value] of Object.entries(profile.axes ?? {})) {
      if (!isDeepStrictEqual(receipt.axes[axis], value)) {
        throw new Error('테마 설정과 생성된 화면이 일치하지 않습니다.');
      }
    }
    if (profile.flags !== undefined && !isDeepStrictEqual([...profile.flags].sort(), receipt.flags)) {
      throw new Error('테마 설정과 생성된 화면이 일치하지 않습니다.');
    }
    const allowedDigests = new Set(Object.values(receipt.sources));
    if (receipt.roleCount !== Object.keys(receipt.roles).length
      || Object.values(receipt.roles).some(role => !allowedDigests.has(role.sourceDigest))
      || receipt.resolutionDigest !== sha256(JSON.stringify({ css, roles: receipt.roles }))) {
      throw new Error('테마 설정과 생성된 화면이 일치하지 않습니다.');
    }
    const parsedOptions = optionsSchema.parse({ mode: receipt.axes.mode, density: receipt.axes.density, reduceMotion: receipt.flags.includes('reduce-motion-always') });
    const expectedScheme = parsedOptions.mode === 'system' ? 'light dark' : parsedOptions.mode === 'light' ? 'light' : 'dark';
    if (!css.includes(`  color-scheme: ${expectedScheme};\n`)) {
      throw new Error('테마 설정과 생성된 화면이 일치하지 않습니다.');
    }
    return { ...parsedOptions, css, digest: receipt.resolutionDigest };
  }
  private validate(bytes: Buffer, css: string, receiptValue: unknown, canonical: Output): AppearanceValue {
    profileSchema.parse(json(bytes));
    const receipt = receiptSchema.parse(receiptValue);
    if (receipt.sources.profile !== sha256(bytes) || receipt.roleCount !== Object.keys(receipt.roles).length
      || receipt.resolutionDigest !== sha256(JSON.stringify({ css, roles: receipt.roles }))
      || css !== canonical.css || !isDeepStrictEqual(receipt, canonical.receipt)) throw new Error('테마 설정과 생성된 화면이 일치하지 않습니다.');
    return { ...optionsSchema.parse({ mode: receipt.axes.mode, density: receipt.axes.density, reduceMotion: receipt.flags.includes('reduce-motion-always') }), css, digest: receipt.resolutionDigest };
  }
  /** Options that are left out keep their saved value. */
  async update(options: Partial<AppearanceOptions>, opts?: { deferRetention?: boolean }) {
    if (this.busy) throw new Error('테마를 저장하고 있습니다.');
    if (this.blocked) throw new Error(this.value.error ?? '테마 저장을 제한했습니다. 원본을 보존하고 앱을 다시 시작하세요.');
    const { mode, density, reduceMotion } = this.value;
    const selected = optionsSchema.parse({ mode, density, reduceMotion, ...options });
    this.busy = true;
    let files: ReturnType<AppearanceStore['generation']> | undefined, next: AppearanceValue | undefined, profile: Profile | undefined;
    let pointerPublished = false, warning: unknown;
    const staged = new Map<StateFileWriter, { inode: bigint; digest: string; bytes: Buffer }>();
    const id = randomUUID();
    try {
      this.assertPointer();
      const before = this.pointer!.read(LIMIT);
      if (before === null ? this.selectedPointer !== null : !this.selectedPointer?.equals(before)) throw unsafe();
      if (!this.value.error && selected.mode === this.value.mode && selected.density === this.value.density && selected.reduceMotion === this.value.reduceMotion) {
        if (before) {
          const generation = this.generation(pointerSchema.parse(json(before)).generation);
          const raw = this.required(generation.profile);
          const current = this.verifyOutput(raw, decode(this.required(generation.css)), json(this.required(generation.receipt)));
          generation.assert();
          if (current.digest !== this.value.digest || !this.required(this.pointer!).equals(before)) throw unsafe();
        }
        return;
      }
      profile = structuredClone(this.profile);
      profile.axes = { ...profile.axes, mode: selected.mode, density: selected.density };
      profile.flags = (profile.flags ?? []).filter(flag => flag !== 'reduce-motion-always');
      if (selected.reduceMotion) profile.flags.push('reduce-motion-always');
      const raw = Buffer.from(JSON.stringify(profile, null, 2) + '\n');
      mkdirSync(join(this.root!, id), { mode: 0o700 }); files = this.generation(id);
      let output: Output;
      if (this.dependencies.resolve || typeof resolveProfile !== 'function') {
        const result = await (this.dependencies.resolve ?? run)(process.execPath, this.resolverArgs(), { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, { input: decode(raw), completeStdoutBytes: LIMIT });
        files.assert(); this.assertPointer();
        if (result.code !== 0) throw new Error('선택한 테마를 생성하지 못했습니다. 이전 테마를 유지합니다.');
        output = outputSchema.parse(JSON.parse(result.stdout));
      } else {
        output = this.resolveInProcess(raw);
        files.assert(); this.assertPointer();
      }
      next = this.verifyOutput(raw, output.css, output.receipt);
      const cssBytes = Buffer.from(output.css);
      const receiptBytes = Buffer.from(JSON.stringify(output.receipt, null, 2) + '\n');
      const stageWarning = await this.stageGenerationFiles(files, [[files.profile, raw], [files.css, cssBytes], [files.receipt, receiptBytes]], staged);
      if (stageWarning) warning = stageWarning;
      files.assert();
      for (const [writer, pin] of staged) {
        const stat = lstatSync(writer.file, { bigint: true });
        if (!stat.isFile() || stat.ino !== pin.inode || stat.size !== BigInt(pin.bytes.length)) throw unsafe();
      }
      this.assertPointer();
      const pointerBytes = JSON.stringify({ generation: id });
      try {
        if (this.dependencies.fileOperations) this.pointer!.write(pointerBytes, before);
        else await this.pointer!.writeAsync(pointerBytes, before);
        pointerPublished = true;
      } catch (error) {
        if (error instanceof StatePublicationError && error.publication === 'published-verified') { pointerPublished = true; warning = error; }
        else throw error;
      }
      // Single inode + SHA-256 digest readback verification after pointer publication.
      files.assert();
      const directoryInode = String(lstatSync(files.path, { bigint: true }).ino);
      const pinnedFiles: GenerationPin['files'] = [];
      for (const writer of [files.profile, files.css, files.receipt]) {
        const expected = staged.get(writer)!;
        const actualBytes = this.required(writer);
        const actualInode = lstatSync(writer.file, { bigint: true }).ino;
        const actualDigest = sha256(actualBytes);
        if (actualInode !== expected.inode || actualDigest !== expected.digest) throw unsafe();
        pinnedFiles.push({ inode: String(actualInode), digest: actualDigest });
      }
      files.assert(); this.assertPointer();
      if (pointerSchema.parse(json(this.required(this.pointer!))).generation !== id) throw unsafe();
      this.value = next; this.profile = profile;
      this.selectedPointer = Buffer.from(pointerBytes);
      if (!warning) {
        const previous = before ? pointerSchema.safeParse(json(before)) : null;
        const pin: GenerationPin = { generation: id, directoryInode, files: pinnedFiles };
        const retentionTask = this.scheduleRetention(pin, previous?.success ? previous.data.generation : undefined, Boolean(opts?.deferRetention));
        if (!opts?.deferRetention) await retentionTask;
      }
    } catch (error) {
      if (pointerPublished) {
        const unknown = new StatePublicationError('publication-unknown', error);
        this.blocked = true; this.value = { ...this.value, error: safeError(unknown), recovery: 'restart', savedWithWarning: undefined }; throw unknown;
      } else if (error instanceof UnsafeAppearanceError || error instanceof StatePublicationError && error.publication === 'publication-unknown') {
        this.blocked = true; this.value = { ...this.value, error: safeError(error), recovery: 'restart', savedWithWarning: undefined };
      } else {
        if (files) {
          try {
            files.assert();
            const expected = [...staged.keys()].map(writer => basename(writer.file)).sort();
            if (isDeepStrictEqual(readdirSync(files.path).sort(), expected)) {
              for (const [writer, pin] of staged) {
                files.assert();
                if (lstatSync(writer.file, { bigint: true }).ino !== pin.inode || !this.required(writer).equals(pin.bytes)) throw unsafe();
                unlinkSync(writer.file);
              }
              files.assert(); rmdirSync(files.path);
            }
          } catch { this.blocked = true; }
        }
        this.value = { ...this.value, error: appearanceError(error), recovery: this.blocked ? 'restart' : 'save', savedWithWarning: undefined };
      }
      if (error instanceof z.ZodError || error instanceof SyntaxError) throw new Error(appearanceError(error));
      throw error;
    } finally { this.busy = false; }
    if (warning) {
      const saved = new StatePublicationError('published-verified', warning);
      this.value = { ...this.value, error: safeError(saved), savedWithWarning: true }; throw saved;
    }
  }
}
