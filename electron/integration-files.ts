import { constants, accessSync, existsSync, lstatSync, statSync, realpathSync, openSync, closeSync, fstatSync, readSync, writeSync, fsync, mkdirSync, readdirSync, renameSync } from 'node:fs';
import type { Stats } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawn, spawnSync, type ChildProcess, type ChildProcessByStdio } from 'node:child_process';
import type { Readable } from 'node:stream';
import { getSystemErrorName, promisify } from 'node:util';
import * as z from 'zod';
import { directoryIdentity, isFinderMetadata, unknownRecord, verifyDirectory, type DirectoryIdentity } from './file-publication';
import { openStandardInput } from './staging-files';
import { StateFileWriter, StatePublicationError, type PublicationStatus } from './state-file';
import { nativeDirectory, volumeAddon } from './native-volume';
import { directoryVolumeIdentity, stableDirectoryIdentity, filesystemIdentityMatches, volumeIdentitySchema, type StableDirectoryIdentity } from './volume-identity';

const limit = 2 * 1024 * 1024;
const synced = promisify(fsync);
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const decimal = z.string().regex(/^\d+$/), digest = z.string().regex(/^[a-f0-9]{64}$/), uuid = z.string().uuid();
const directorySchema = z.object({ requested: z.string(), path: z.string(), dev: decimal, ino: decimal, volume: volumeIdentitySchema.optional() }).strict();
const stampSchema = z.object({ dev: decimal, ino: decimal, volume: volumeIdentitySchema.optional(), digest, metadata: digest, mode: z.number().int().min(0).max(0o7777), uid: z.number().int().nonnegative(), gid: z.number().int().nonnegative(), flags: z.number().int().nonnegative(), nlink: z.number().int().positive(), size: z.number().int().min(0).max(limit), ctimeNs: decimal }).strict();
export type TerminalFileStamp = z.infer<typeof stampSchema>;
const sourceSchema = z.object({ path: z.string(), requested: z.string(), parent: directorySchema, link: z.object({ dev: decimal, ino: decimal, volume: volumeIdentitySchema.optional(), target: z.string() }).strict().optional() }).strict();
const planSchema = z.object({ path: z.string(), parent: directorySchema, stage: z.string(), stageName: z.enum(['candidate', 'original']), sources: z.array(sourceSchema).min(1), previous: stampSchema.nullable(), mode: z.number().int().min(0).max(0o7777), created: z.boolean(), group: z.number().int().nonnegative() }).strict();
const configBytesSchema = z.object({ bytes: z.string(), digest }).strict();
const resolutionSchema = z.object({ id: uuid, revision: digest, action: z.enum(['restore-original', 'keep-current']), sources: z.array(z.object({ path: z.string(), file: stampSchema }).strict()) }).strict();
const intentSchema = z.object({ version: z.literal(1), id: uuid, configFile: z.string(), oldConfig: configBytesSchema.nullable(), files: z.array(planSchema), unchangedBin: directorySchema.optional(), predecessors: z.array(uuid).optional(), resolution: resolutionSchema.optional() }).strict();
const preparedSchema = z.object({ version: z.literal(1), id: uuid, candidateConfig: configBytesSchema, files: z.array(planSchema.extend({ stageDirectory: directorySchema, incoming: stampSchema.nullable(), snapshot: z.string().nullable() }).strict()) }).strict();
const phases = ['preparing', 'prepared', 'applying', 'files-ready', 'config-attempted', 'committed', 'rolling-back', 'rolled-back', 'conflict', 'resolved'] as const;
const journalSchema = z.object({ version: z.literal(1), id: uuid, sequence: z.number().int().nonnegative(), phase: z.enum(phases), preparedDigest: digest.optional(), step: z.number().int().nonnegative(), error: z.string().optional(), publication: z.enum(['not-published', 'published-verified', 'publication-unknown']).optional(), retained: z.array(z.object({ path: z.string(), file: stampSchema }).strict()).optional(), resolvedBy: uuid.optional() }).strict();
type Intent = z.infer<typeof intentSchema>;
type Prepared = z.infer<typeof preparedSchema>;
type Journal = z.infer<typeof journalSchema>;
const volumeBindingSchema = z.object({ version: z.literal(1), id: uuid, intentDigest: digest, preparedDigest: digest.optional(), configDigest: digest.nullable(), directories: z.array(directorySchema.extend({ volume: volumeIdentitySchema }).strict()) }).strict();
type Record = { root: DirectoryIdentity; intent: Intent; prepared?: Prepared; journal: Journal; writer: StateFileWriter; live?: { previous: Buffer | null; uncertain?: boolean }; originals?: { intent: Intent; prepared?: Prepared; journal: Journal; intentDigest: string; preparedDigest?: string }; legacyDrift?: boolean; bound?: boolean; volumeBinding?: { value: z.infer<typeof volumeBindingSchema>; bytes: Buffer } };
class TerminalJournalError extends Error { constructor(cause: unknown) { super('터미널 복구 기록을 저장하지 못했습니다. 저장 공간과 폴더 권한을 확인한 뒤 다시 시도하세요.', { cause }); } }
export type FileEdit = { path: string; mode?: number; managed?: boolean; expected?: string; ownedCreated?: boolean; expectedIdentity?: { dev: string; ino: string; volume?: string }; expectedCurrent?: TerminalFileStamp | null; metadataSource?: { parent: DirectoryIdentity; path: string; file: TerminalFileStamp } }
  & ({ content: string | Buffer | null } | { transform(previous: Buffer | null): string | Buffer | null });
export type IntegrationFileReceipt = { path: string; aliases: string[]; dev: string; ino: string; volume?: string; created: boolean };
export type TerminalFileCheckpoint = (point: string, detail: { id: string; path?: string; step?: number }) => void | Promise<void>;
export type IntegrationTransaction = {
  configFile: string; oldConfig: Buffer | null;
  prepare(files: IntegrationFileReceipt[], id: string): Buffer;
  publish(bytes: Buffer, verifyFiles: () => Promise<void>): void | Promise<void>;
  native?: TerminalFileNative; checkpoint?: TerminalFileCheckpoint;
  resolution?: Intent['resolution'];
  verifySources?(): void | Promise<void>;
};
export type TerminalRecoveryInspection = { revision: string; transactions: Array<{ id: string; phase: Journal['phase']; error?: string; recoverable: boolean; choices: Array<'restore-original' | 'keep-current'>; files: Array<{ path: string; retained: string | null; snapshot: string | null; current: TerminalFileStamp | null; original: TerminalFileStamp | null; retainedState: TerminalFileStamp | null }> }> };
const changed = (cause?: unknown) => new Error('터미널 연동 파일이 변경되었거나 다른 실행 파일이 있어 덮어쓰지 않았습니다. 현재 파일과 보존 원본을 확인한 뒤 복구하세요.', { cause });
const notStored = (cause: unknown) => new Error('터미널 연동 파일을 저장하지 못했습니다. 저장 공간과 폴더 권한을 확인한 뒤 다시 시도하세요.', { cause });
function toolFailure(stderr: string, ended: string | number | null, path: string) {
  let report: { error?: unknown; errno?: number };
  try { report = JSON.parse(stderr); }
  catch { return new Error(`터미널 파일 저장 도구가 비정상 종료했습니다. 보존된 파일을 확인한 뒤 다시 시도하세요. (${ended})`); }
  const cause = new Error(`${report.error} ${report.errno ? getSystemErrorName(-report.errno) : ''}`.trim());
  if (report.error === 'unsupported') return new Error('이 파일시스템은 안전한 터미널 파일 교체를 지원하지 않습니다.', { cause });
  if (report.error === 'metadata') return new Error(`${path} 파일이 잠겨 있거나 소유자·권한·ACL·확장 속성을 그대로 지킬 수 없어 변경하지 않았습니다. 잠겨 있으면 Finder의 ‘정보 가져오기’에서 ‘잠금’을 끄고 다시 시도하세요.`, { cause });
  if (report.error === 'storage') return notStored(cause);
  return changed(cause);
}
export function entry(path: string): Stats | undefined { try { return lstatSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; } }
const same = (a: Stats | undefined, b: Stats | undefined) => !!a && !!b && a.dev === b.dev && a.ino === b.ino;
export function integrationFileBytes(path: string): Buffer | null {
  const before = entry(path); if (!before) return null;
  if (!before.isFile() || before.size > limit) throw changed();
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const initial = fstatSync(fd); if (!initial.isFile() || !same(before, initial) || initial.size > limit) throw changed();
    const bytes = Buffer.alloc(initial.size);
    for (let offset = 0; offset < bytes.length;) { const count = readSync(fd, bytes, offset, bytes.length - offset, offset); if (!count) throw changed(); offset += count; }
    const after = fstatSync(fd), current = entry(path);
    if (!same(initial, after) || !same(after, current) || initial.size !== after.size || after.size !== current?.size || initial.mtimeMs !== after.mtimeMs || after.mtimeMs !== current?.mtimeMs || initial.ctimeMs !== after.ctimeMs || after.ctimeMs !== current?.ctimeMs) throw changed();
    return bytes;
  } finally { closeSync(fd); }
}
const stableBytes = integrationFileBytes;
export function integrationProfileBytes(path: string) {
  const before = entry(path); if (!before) return null;
  if (before.isSymbolicLink() && !existsSync(path)) throw new Error(`링크가 가리키는 파일이 없습니다: ${path}. 원본을 되돌리거나 링크를 지운 뒤 다시 시도하세요.`);
  const parent = directoryIdentity(realpathSync(dirname(path))), canonical = before.isSymbolicLink() ? realpathSync(path) : join(parent.path, basename(path)), bytes = stableBytes(canonical);
  verifyDirectory(parent); if (!same(before, entry(path)) || before.isSymbolicLink() && realpathSync(path) !== canonical) throw changed(); return bytes;
}
export function managedContent(path: string, expected?: string) { const bytes = stableBytes(path); if (bytes && (expected === undefined || !bytes.equals(Buffer.from(expected)))) throw changed(); return bytes ?? undefined; }
export function terminalFilesBinary(entry = join(process.cwd(), 'dist-electron/launcher.cjs')) { return join(dirname(entry.replace(/\/app\.asar\//, '/app.asar.unpacked/')), 'native/terminal-files'); }
const defaultBinary = join(nativeDirectory, 'terminal-files');
// The app's own module reads the state without starting a process for each file.
function inspectInProcess(binary: string, parent: DirectoryIdentity, path: string): TerminalFileStamp | null | undefined {
  const read = binary === defaultBinary ? volumeAddon()?.fileStamp : undefined;
  if (!read) return;
  let state: string;
  try { state = read(parent.path, parent.dev, parent.ino, basename(path)); } catch { throw changed(); }
  return stampSchema.nullable().parse(JSON.parse(state));
}
export class TerminalFileNative {
  private readonly children = new Set<ChildProcess>();
  private closed = false;
  constructor(readonly binary = terminalFilesBinary(), private readonly onChild?: (child: ChildProcess) => void) {}
  private assertOpen() { if (this.closed) throw new Error('앱 종료 중에는 터미널 파일 저장 도구를 시작할 수 없습니다.'); }
  async run(args: string[], input?: Buffer): Promise<{ ok: true; file?: TerminalFileStamp | null }> {
    this.assertOpen();
    let stdin: number | undefined;
    // Only `stage` takes contents. It names the private folder that will hold them after the original's folder and name.
    try { stdin = input && openStandardInput(args[5], input); } catch (cause) { throw notStored(cause); }
    return new Promise((accept, reject) => {
      let child: ChildProcessByStdio<null, Readable, Readable>;
      try { child = spawn(this.binary, args, { stdio: [stdin ?? 'ignore', 'pipe', 'pipe'] }) as typeof child; } finally { if (stdin !== undefined) closeSync(stdin); }
      this.onChild?.(child);
      this.children.add(child); child.once('close', () => this.children.delete(child));
      let stdout = '', stderr = '', done = false, stopped: Error | undefined;
      let force: ReturnType<typeof setTimeout> | undefined;
      const finish = (error?: Error) => { if (done) return; done = true; clearTimeout(timer); clearTimeout(force); if (error) reject(error); else { try { accept(z.object({ ok: z.literal(true), file: stampSchema.nullable().optional() }).strict().parse(JSON.parse(stdout))); } catch { reject(new Error('터미널 파일 저장 결과를 확인하지 못했습니다. 보존된 파일을 확인하세요.')); } } };
      const timer = setTimeout(() => { stopped ??= new Error('터미널 파일 저장 도구가 제한 시간 안에 종료되지 않았습니다. 복구 기록을 확인하세요.'); child.kill('SIGTERM'); force = setTimeout(() => child.kill('SIGKILL'), 500); }, 30_000);
      const collect = (kind: 'stdout' | 'stderr', chunk: Buffer) => { if (stopped) return; if (kind === 'stdout') stdout += chunk.toString('utf8'); else stderr += chunk.toString('utf8'); if (Buffer.byteLength(stdout) + Buffer.byteLength(stderr) > 128 * 1024) { stopped = new Error('터미널 파일 저장 도구의 응답이 너무 큽니다.'); child.kill('SIGKILL'); } };
      child.stdout.on('data', chunk => collect('stdout', chunk)); child.stderr.on('data', chunk => collect('stderr', chunk));
      child.on('error', cause => { stopped ??= new Error('터미널 파일 저장 도구를 실행하지 못했습니다. 앱을 다시 빌드하거나 설치하세요.', { cause }); });
      child.on('close', (code, signal) => finish(stopped ?? (code === 0 ? undefined : toolFailure(stderr, signal ?? code, join(args[1], args[4])))));
    });
  }
  async inspect(parent: DirectoryIdentity, path: string) {
    this.assertOpen(); verifyDirectory(parent);
    const known = inspectInProcess(this.binary, parent, path), file = known === undefined ? (await this.run(['inspect', ...parentArgs(parent), basename(path)])).file ?? null : known;
    verifyDirectory(parent); return file;
  }
  async close() { this.closed = true; await Promise.all([...this.children].map(child => new Promise<void>(accept => { child.once('close', () => accept()); }))); }
  terminateOwned() { this.closed = true; for (const child of this.children) child.kill('SIGKILL'); }
}
const parentArgs = (root: DirectoryIdentity) => [root.path, root.dev, root.ino];
const stampArgs = (file: TerminalFileStamp | null) => file ? [file.dev, file.ino, file.digest, file.metadata, String(file.mode)] : ['-', '-', '-', '-', '0'];
const matches = (actual: TerminalFileStamp | null, expected: TerminalFileStamp | null) => actual === null ? expected === null : !!expected && filesystemIdentityMatches(actual, expected) && actual.digest === expected.digest && actual.metadata === expected.metadata && actual.mode === expected.mode;
const retainedMatches = (actual: TerminalFileStamp | null, expected: TerminalFileStamp) => matches(actual, expected) && actual?.ctimeNs === expected.ctimeNs && actual.nlink === expected.nlink && actual.uid === expected.uid && actual.gid === expected.gid && actual.flags === expected.flags && actual.size === expected.size;
const bytesRecord = (bytes: Buffer) => ({ bytes: bytes.toString('base64'), digest: hash(bytes) });
function decode(record: z.infer<typeof configBytesSchema>) { const bytes = Buffer.from(record.bytes, 'base64'); if (bytes.toString('base64') !== record.bytes || bytes.length > limit || hash(bytes) !== record.digest) throw changed(); return bytes; }
async function syncDirectory(root: DirectoryIdentity) {
  verifyDirectory(root); const fd = openSync(root.path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try { const current = fstatSync(fd); if (String(current.dev) !== root.dev || String(current.ino) !== root.ino) throw changed(); await synced(fd); verifyDirectory(root); } finally { closeSync(fd); }
}
function makeDirectory(path: string, parent: DirectoryIdentity) {
  verifyDirectory(parent); if (path !== join(parent.path, basename(path))) throw changed(); mkdirSync(path, { mode: 0o700 }); return directoryIdentity(path);
}
async function createDirectory(path: string, parent: DirectoryIdentity) {
  const root = makeDirectory(path, parent); await syncDirectory(root); await syncDirectory(parent); verifyDirectory(root); return root;
}
async function ensureDirectory(path: string): Promise<DirectoryIdentity> {
  if (entry(path)) return directoryIdentity(realpathSync(path));
  const parent = await ensureDirectory(dirname(path)); return createDirectory(join(parent.path, basename(path)), parent);
}
async function immutable(path: string, bytes: Buffer, root: DirectoryIdentity, native: TerminalFileNative) {
  if (bytes.length > limit) throw new Error('터미널 복구 기록의 저장 상한을 초과했습니다. 원본 파일을 변경하지 않았습니다.');
  const temporary = join(root.path, `${basename(path)}.${randomUUID()}.prepared`);
  verifyDirectory(root); const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { const identity = fstatSync(fd); for (let offset = 0; offset < bytes.length;) { const n = writeSync(fd, bytes, offset, bytes.length - offset, offset); if (!n) throw changed(); offset += n; } await synced(fd); verifyDirectory(root); if (!same(identity, entry(temporary))) throw changed(); }
  finally { closeSync(fd); }
  await syncDirectory(root);
  if (!stableBytes(temporary)?.equals(bytes)) throw changed();
  const file = await native.inspect(root, temporary); if (!file || file.digest !== hash(bytes)) throw changed();
  await native.run(['retain', ...parentArgs(root), basename(temporary), ...parentArgs(root), basename(path), ...stampArgs(file)]);
  if (!stableBytes(path)?.equals(bytes)) throw changed();
}
function recoveryRoot(path: string) {
  const root = directoryIdentity(path); if (root.path !== join(realpathSync(dirname(path)), 'terminal-recovery') || (statSync(root.path).mode & 0o777) !== 0o700) throw changed();
  const transactions = join(root.path, 'transactions');
  verifyDirectory(root); if (entry(transactions)) return directoryIdentity(transactions);
  // The first installation creates the two folders separately. An exit between them leaves the outer one empty.
  if (readdirSync(root.path, { withFileTypes: true }).some(file => !isFinderMetadata(file.name, file))) throw changed();
}
async function createRecoveryRoot(path: string) {
  const parent = directoryIdentity(realpathSync(dirname(path))), canonical = join(parent.path, basename(path));
  if (!entry(path)) await createDirectory(canonical, parent);
  return recoveryRoot(path) ?? createDirectory(join(canonical, 'transactions'), directoryIdentity(canonical));
}
function validateRecord(record: Record) {
  const { intent, prepared, root, journal } = record;
  if (intent.id !== journal.id || intent.configFile !== join(dirname(dirname(dirname(root.path))), 'terminal.json') || resolve(root.path) !== root.path) throw changed();
  if (intent.oldConfig) decode(intent.oldConfig);
  if (intent.unchangedBin && (intent.unchangedBin.path !== join(dirname(intent.configFile), 'bin') || intent.unchangedBin.requested !== intent.unchangedBin.path)) throw changed();
  if (intent.predecessors && (intent.predecessors.includes(intent.id) || new Set(intent.predecessors).size !== intent.predecessors.length)) throw changed();
  if (prepared) { if (prepared.id !== intent.id || prepared.files.length !== intent.files.length || journal.preparedDigest !== hash(Buffer.from(JSON.stringify(prepared)))) throw changed(); decode(prepared.candidateConfig); }
  for (let i = 0; i < intent.files.length; i++) {
    const file = intent.files[i], fresh = prepared?.files[i];
    if (file.path !== join(file.parent.path, basename(file.path)) || file.parent.requested !== file.parent.path || file.stage !== join(file.parent.path, `.swapdesk-terminal-${intent.id}-${i}`)) throw changed();
    if (fresh && (JSON.stringify(Object.fromEntries(Object.entries(fresh).filter(([key]) => !['stageDirectory', 'incoming', 'snapshot'].includes(key)))) !== JSON.stringify(file) || fresh.stageDirectory.path !== file.stage || fresh.stageDirectory.requested !== file.stage || fresh.snapshot !== null && fresh.snapshot !== join(file.stage, 'snapshot'))) throw changed();
    for (const source of file.sources) { if (resolve(source.path) !== source.path || source.parent.requested !== source.parent.path || dirname(source.path) !== source.parent.path || source.link && source.link.target !== file.path) throw changed(); }
  }
}
function recordDirectories(record: Record) {
  const values = record.intent.files.flatMap(file => [file.parent, ...file.sources.map(source => source.parent)]);
  values.push(...(record.prepared?.files.map(file => file.stageDirectory) ?? []));
  if (record.intent.unchangedBin) values.push(record.intent.unchangedBin);
  const unique = new Map<string, typeof values[number]>();
  for (const value of values) { const previous = unique.get(value.path); if (previous && JSON.stringify(previous) !== JSON.stringify(value)) throw changed(); unique.set(value.path, value); }
  return [...unique.values()];
}
function bindRecord(record: Record, recovery: string, binary: string, allowLegacy: boolean, volumes: Map<string, string>) {
  const bindingBytes = stableBytes(join(recovery, `${record.intent.id}.volumes.json`));
  if (bindingBytes) { const file = entry(join(recovery, `${record.intent.id}.volumes.json`)); if (!file || file.nlink !== 1 || file.uid !== process.getuid?.() || (file.mode & 0o777) !== 0o600) throw changed(); }
  const binding = bindingBytes ? volumeBindingSchema.parse(JSON.parse(bindingBytes.toString('utf8'))) : undefined;
  const original = record.originals!, directories = recordDirectories(record);
  if (binding && (binding.id !== record.intent.id || binding.intentDigest !== original.intentDigest || binding.preparedDigest !== original.preparedDigest || binding.directories.length !== directories.length)) throw changed();
  const current = new Map<string, z.infer<typeof directorySchema>>();
  for (const saved of directories) {
    const anchor = binding?.directories.find(value => value.path === saved.path);
    if (binding && (!anchor || anchor.requested !== saved.requested || anchor.dev !== saved.dev || anchor.ino !== saved.ino)) throw changed();
    const actual = directoryIdentity(saved.requested);
    if (actual.path !== saved.path || actual.ino !== saved.ino) throw changed();
    const volume = saved.volume ?? anchor?.volume;
    if (!volume && actual.dev !== saved.dev) { record.legacyDrift = true; if (!allowLegacy) throw changed(); }
    verifyDirectory(actual); const actualVolume = volumes.get(actual.dev) ?? directoryVolumeIdentity(actual, binary); verifyDirectory(actual); volumes.set(actual.dev, actualVolume);
    if (volume && volume !== actualVolume) throw changed();
    current.set(saved.path, { ...actual, volume: actualVolume });
  }
  const directory = (saved: z.infer<typeof directorySchema>) => current.get(saved.path)!;
  const stamp = (saved: TerminalFileStamp | null, parent: z.infer<typeof directorySchema>) => {
    if (!saved) return null;
    const actual = directory(parent);
    if (saved.volume ? saved.volume !== actual.volume : saved.dev !== parent.dev) throw changed();
    return { ...saved, dev: actual.dev, ...(actual.volume ? { volume: actual.volume } : {}) };
  };
  const plan = (file: Intent['files'][number]) => ({ ...file, parent: directory(file.parent), previous: stamp(file.previous, file.parent), sources: file.sources.map(source => {
    const actual = directory(source.parent);
    if (source.link && (source.link.volume ? source.link.volume !== actual.volume : source.link.dev !== source.parent.dev)) throw changed();
    return { ...source, parent: actual, ...(source.link ? { link: { ...source.link, dev: actual.dev, volume: actual.volume } } : {}) };
  }) });
  record.intent = { ...record.intent, files: record.intent.files.map(plan), ...(record.intent.unchangedBin ? { unchangedBin: directory(record.intent.unchangedBin) } : {}) };
  if (record.prepared) record.prepared = { ...record.prepared, files: record.prepared.files.map(file => ({ ...plan(file), stageDirectory: directory(file.stageDirectory), incoming: stamp(file.incoming, file.stageDirectory), snapshot: file.snapshot })) };
  record.journal = { ...record.journal, ...(record.journal.retained ? { retained: record.journal.retained.map(value => { const parent = directories.find(directory => directory.path === dirname(value.path)); if (!parent) throw changed(); return { ...value, file: stamp(value.file, parent)! }; }) } : {}) };
  record.bound = !!binding;
  if (binding && bindingBytes) record.volumeBinding = { value: binding, bytes: bindingBytes };
}
function records(path: string, recoverMissing = false, binary = terminalFilesBinary(), allowLegacy = false): Record[] {
  const volumes = new Map<string, string>();
  return readRecords(path, recoverMissing, record => { if (record.journal.phase !== 'rolled-back') bindRecord(record, path, binary, allowLegacy, volumes); });
}
function readRecords(path: string, recoverMissing = false, bind: (record: Record) => void = () => {}): Record[] {
  if (!entry(path)) return [];
  const transactions = recoveryRoot(path);
  if (!transactions) return [];
  const names = readdirSync(transactions.path, { withFileTypes: true })
    .filter(file => !isFinderMetadata(file.name, file))
    .map(file => file.name);
  const ids = new Set(names.filter(name => /^[a-f0-9-]{36}\.intent\.json$/.test(name)).map(name => name.slice(0, 36)));
  const temporary = /^[a-f0-9-]{36}\.intent\.json\.[a-f0-9-]{36}\.prepared$/;
  const unknown = names.find(name => !/^[a-f0-9-]{36}(?:\.intent\.json)?$/.test(name) && !temporary.test(name));
  if (unknown) throw unknownRecord(join(transactions.path, unknown));
  if (names.some(name => !name.endsWith('.json') && !temporary.test(name) && !ids.has(name))) throw changed();
  for (const name of names.filter(name => temporary.test(name))) { const file = entry(join(transactions.path, name)); if (!file?.isFile() || file.nlink !== 1 || file.uid !== process.getuid?.() || (file.mode & 0o777) !== 0o600) throw changed(); }
  return [...ids].map(id => {
    const intentBytes = stableBytes(join(transactions.path, `${id}.intent.json`))!, intent = intentSchema.parse(JSON.parse(intentBytes.toString('utf8'))), transactionPath = join(transactions.path, id);
    if (!entry(transactionPath)) { if (!recoverMissing) throw changed(); makeDirectory(transactionPath, transactions); }
    const root = directoryIdentity(transactionPath), writer = new StateFileWriter(join(root.path, 'journal.json')), phaseBytes = writer.read();
    const journal: Journal = phaseBytes ? journalSchema.parse(JSON.parse(phaseBytes.toString('utf8'))) : { version: 1, id, sequence: 0, phase: 'preparing', step: 0 };
    const bytes = stableBytes(join(root.path, 'prepared.json')); let prepared: Prepared | undefined;
    if (bytes) { try { prepared = preparedSchema.parse(JSON.parse(bytes.toString('utf8'))); } catch (cause) { if (journal.phase !== 'preparing' || journal.step !== 0) throw cause; } }
    if (prepared && journal.phase === 'preparing' && !journal.preparedDigest) journal.preparedDigest = hash(Buffer.from(JSON.stringify(prepared)));
    const record: Record = { root, intent, prepared, journal, writer, originals: { intent, prepared, journal, intentDigest: hash(intentBytes), ...(bytes && prepared ? { preparedDigest: hash(bytes) } : {}) } }; validateRecord(record); bind(record); return record;
  });
}
async function writePhase(record: Record, phase: Journal['phase'], patch: Partial<Journal> = {}) {
  verifyDirectory(record.root);
  if (record.live?.uncertain) throw changed();
  const next = journalSchema.parse({ ...record.journal, ...patch, phase, sequence: record.journal.sequence + 1 });
  const bytes = Buffer.from(JSON.stringify(next));
  const accept = () => { record.journal = next; if (record.live) record.live.previous = bytes; };
  try { await record.writer.writeAsync(bytes, record.live?.previous); accept(); }
  catch (cause) {
    if (cause instanceof StatePublicationError) {
      if (cause.publication === 'published-verified') accept();
      if (cause.publication === 'publication-unknown' && record.live) record.live.uncertain = true;
    }
    throw new TerminalJournalError(cause);
  }
}
function sourceGuard(file: Pick<Intent['files'][number], 'sources' | 'parent'>) {
  verifyDirectory(file.parent);
  for (const source of file.sources) {
    verifyDirectory(source.parent);
    if (realpathSync(dirname(source.requested)) !== source.parent.path) throw changed();
    if (source.link) { const current = entry(source.path); if (!current?.isSymbolicLink() || String(current.dev) !== source.link.dev || String(current.ino) !== source.link.ino || realpathSync(source.path) !== source.link.target) throw changed(); }
    else if (entry(source.path)?.isSymbolicLink()) throw changed();
  }
}
async function inspected(record: Record, native: TerminalFileNative) {
  const result: Array<{ current: TerminalFileStamp | null; retained: TerminalFileStamp | null }> = [];
  for (const file of record.prepared?.files ?? []) {
    sourceGuard(file); verifyDirectory(file.stageDirectory);
    result.push({ current: await native.inspect(file.parent, file.path), retained: await native.inspect(file.stageDirectory, join(file.stage, file.stageName)) });
  }
  return result;
}
async function verifyReady(record: Record, native: TerminalFileNative) {
  const values = await inspected(record, native);
  for (let i = 0; i < values.length; i++) { const file = record.prepared!.files[i]; if (!matches(values[i].current, file.incoming) || !matches(values[i].retained, file.previous) || file.previous && values[i].retained?.nlink !== file.previous.nlink) throw changed(); }
  return values.flatMap((value, index) => value.retained ? [{ path: join(record.prepared!.files[index].stage, record.prepared!.files[index].stageName), file: value.retained }] : []);
}
async function reverse(record: Record, native: TerminalFileNative) {
  await writePhase(record, 'rolling-back');
  const files = record.prepared!.files;
  for (let index = files.length - 1; index >= 0; index--) {
    const file = files[index]; sourceGuard(file);
    const current = await native.inspect(file.parent, file.path), retained = await native.inspect(file.stageDirectory, join(file.stage, file.stageName));
    const oldIdentity = (value: TerminalFileStamp | null) => !!value && !!file.previous && filesystemIdentityMatches(value, file.previous);
    if ((file.previous ? oldIdentity(current) : !current) && (file.incoming ? matches(retained, file.incoming) : !retained)) continue;
    if (!matches(current, file.incoming) || (file.previous ? !oldIdentity(retained) : !!retained)) throw changed();
    await native.run([file.previous ? 'swap' : 'retain', ...parentArgs(file.parent), basename(file.path), ...parentArgs(file.stageDirectory), file.stageName, ...stampArgs(current), ...(file.previous ? stampArgs(retained) : [])]);
    const restored = await native.inspect(file.parent, file.path); if (file.previous ? !matches(restored, retained) : restored !== null) throw changed();
  }
  await writePhase(record, 'rolled-back');
}
function configTransaction(bytes: Buffer | null) { if (bytes === null) return; return z.object({ transactionId: uuid.optional() }).passthrough().parse(JSON.parse(bytes.toString('utf8'))).transactionId; }
function succeededBy(record: Record, all: Record[]) { return all.some(next => next.intent.id !== record.intent.id && (next.journal.phase === 'committed' || next.journal.phase === 'resolved') && (next.intent.predecessors?.includes(record.intent.id) || next.intent.resolution?.id === record.intent.id || next.intent.oldConfig && configTransaction(decode(next.intent.oldConfig)) === record.intent.id)); }
function committedProvenance(record: Record, all: Record[], config: Buffer | null) {
  if (!record.prepared || record.journal.step !== record.prepared.files.length || !config) return false;
  const originals = record.prepared.files.filter(file => file.previous);
  if (record.journal.retained?.length !== originals.length || originals.some(file => !record.journal.retained?.some(value => value.path === join(file.stage, file.stageName) && matches(value.file, file.previous) && value.file.nlink === file.previous!.nlink))) return false;
  let next = all.find(value => value.prepared && config.equals(decode(value.prepared.candidateConfig)));
  const visited = new Set<string>();
  while (next && !visited.has(next.intent.id)) {
    if (next.intent.id === record.intent.id) return true;
    visited.add(next.intent.id); const previousBytes = next.intent.oldConfig && decode(next.intent.oldConfig);
    next = previousBytes ? all.find(value => value.prepared && previousBytes.equals(decode(value.prepared.candidateConfig))) : undefined;
  }
  return false;
}
async function verifyVolumeBindingSources(all: Record[], native: TerminalFileNative) {
  for (const record of all) {
    if (record.journal.phase === 'rolled-back') continue;
    if (record.intent.unchangedBin) verifyDirectory(record.intent.unchangedBin);
    for (const file of record.prepared?.files ?? []) { sourceGuard(file); verifyDirectory(file.stageDirectory); }
    for (const retained of record.journal.retained ?? []) if (!retainedMatches(await native.inspect(directoryIdentity(dirname(retained.path)), retained.path), retained.file)) throw changed();
  }
}
// This is called only by an explicitly selected recovery action. Old records do
// not identify a volume, so readback alone never grants automatic rebinding.
export async function bindLegacyIntegrationVolumes(path: string, revision: string, native = new TerminalFileNative(), checkpoint?: TerminalFileCheckpoint) {
  const inspection = await inspectIntegrationRecovery(path, native); if (inspection.revision !== revision) throw changed();
  const all = records(path, false, native.binary, true), legacy = all.filter(record => record.legacyDrift && !record.bound);
  if (!legacy.length) return;
  const configFile = all[0].intent.configFile, config = new StateFileWriter(configFile).read();
  await verifyVolumeBindingSources(all, native);
  if (legacy.some(record => !record.prepared || record.intent.resolution?.sources.some(source => !source.file.volume) || !committedProvenance(record, all, config))) throw changed();
  const root = directoryIdentity(path);
  for (const record of legacy) {
    const original = record.originals!, directories = recordDirectories({ ...record, intent: original.intent, prepared: original.prepared });
    const bound = recordDirectories(record);
    const receipt = volumeBindingSchema.parse({ version: 1, id: record.intent.id, intentDigest: original.intentDigest, preparedDigest: original.preparedDigest, configDigest: config === null ? null : hash(config), directories: directories.map(saved => ({ ...saved, volume: bound.find(value => value.path === saved.path)!.volume })) });
    await checkpoint?.('before-volume-binding', { id: record.intent.id });
    await verifyVolumeBindingSources(all, native);
    const actualConfig = new StateFileWriter(configFile).read(); if (config === null ? actualConfig !== null : !actualConfig?.equals(config)) throw changed();
    await immutable(join(root.path, `${record.intent.id}.volumes.json`), Buffer.from(JSON.stringify(receipt)), root, native);
    await checkpoint?.('volume-binding-published', { id: record.intent.id });
  }
  await verifyVolumeBindingSources(records(path, false, native.binary), native);
}
export type LegacyProfileVolumeRecovery = { revision: string; home: StableDirectoryIdentity; sourceDev: string; volume: string; anchor: { kind: 'home' | 'app-bin'; path: string; ino: string } };
function inspectFileSync(parent: DirectoryIdentity, path: string, binary: string): TerminalFileStamp | null {
  verifyDirectory(parent);
  if (dirname(path) !== parent.path) throw changed();
  const known = inspectInProcess(binary, parent, path);
  if (known !== undefined) { verifyDirectory(parent); return known; }
  const result = spawnSync(binary, ['inspect', ...parentArgs(parent), basename(path)], { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: 30_000, maxBuffer: 128 * 1024 });
  if (result.error) throw new Error('터미널 파일 확인 도구를 실행하지 못했습니다. 앱을 다시 설치하세요.', { cause: result.error });
  if (result.status !== 0) throw toolFailure(result.stderr, result.signal ?? result.status, path);
  const value = z.object({ ok: z.literal(true), file: stampSchema.nullable() }).strict().parse(JSON.parse(result.stdout));
  verifyDirectory(parent); return value.file;
}
// A profile can inherit only an exact home or configured app-bin proof already
// published by explicit terminal recovery. Other saved device numbers grant nothing.
export function inspectLegacyProfileVolumeRecovery(home: string, directory: string, sourceDev: string, binary = terminalFilesBinary()): LegacyProfileVolumeRecovery | null {
  decimal.parse(sourceDev);
  const currentHome = stableDirectoryIdentity(home, binary), registryRoot = stableDirectoryIdentity(directory, binary);
  if (registryRoot.requested !== join(currentHome.requested, '.swapdesk') || registryRoot.path !== join(currentHome.path, '.swapdesk') || registryRoot.volume !== currentHome.volume) throw changed();
  if (sourceDev === currentHome.dev) return null;
  const recovery = join(registryRoot.path, 'terminal-recovery');
  if (!entry(recovery)) return null;
  const all = records(recovery, false, binary), completed = all.filter(record => record.journal.phase !== 'rolled-back');
  if (completed.some(record => !record.prepared || !['committed', 'resolved'].includes(record.journal.phase) || record.journal.step !== record.prepared.files.length)) throw changed();
  const bin = stableDirectoryIdentity(join(directory, 'bin'), binary), binStat = statSync(bin.path);
  if (bin.path !== join(currentHome.path, '.swapdesk', 'bin') || bin.volume !== currentHome.volume || binStat.uid !== process.getuid?.() || (binStat.mode & 0o022) !== 0) throw changed();
  const originalHomes = new Map<string, string>();
  for (const record of completed) {
    const configuredHome = z.object({ home: z.string().refine(isAbsolute) }).passthrough().parse(JSON.parse(decode(record.originals!.prepared!.candidateConfig).toString('utf8'))).home;
    if (resolve(configuredHome) !== currentHome.requested || realpathSync(configuredHome) !== currentHome.path) throw changed();
    originalHomes.set(record.intent.id, configuredHome);
  }
  const anchors = completed.flatMap(record => {
    if (!record.volumeBinding) return [];
    const { files, unchangedBin } = record.originals!.intent;
    const parents = files.flatMap(file => [file.parent, ...file.sources.map(source => source.parent)]);
    if (unchangedBin) parents.push(unchangedBin);
    return parents.flatMap(parent => {
      if (parent.volume || parent.dev !== sourceDev || parent.requested !== parent.path) return [];
      const kind: 'home' | 'app-bin' | undefined = parent.path === currentHome.path && parent.ino === currentHome.ino ? 'home' : parent.path === bin.path && parent.ino === bin.ino ? 'app-bin' : undefined;
      return kind ? [{ record, kind, path: parent.path, ino: parent.ino }] : [];
    });
  });
  if (!anchors.length) return null;
  const configFile = join(registryRoot.path, 'terminal.json'), config = stableBytes(configFile), configStamp = inspectFileSync(registryRoot, configFile, binary);
  if (!config || !configStamp || configStamp.digest !== hash(config)) throw changed();
  const ancestry = new Set<string>(), generations = new Set<string>();
  let previous: Buffer | null = config;
  while (previous) {
    const digest = hash(previous); if (ancestry.has(digest)) throw changed(); ancestry.add(digest);
    const matches = completed.filter(record => previous!.equals(decode(record.prepared!.candidateConfig)));
    if (!matches.length) break;
    if (matches.length !== 1 || configTransaction(previous) !== matches[0].intent.id) throw changed();
    generations.add(matches[0].intent.id); previous = matches[0].intent.oldConfig && decode(matches[0].intent.oldConfig);
  }
  if (completed.some(record => !generations.has(record.intent.id))) throw changed();
  const evidence: unknown[] = [];
  for (const record of completed) {
    verifyDirectory(record.root);
    const original = record.originals!, binding = record.volumeBinding;
    if (binding && (!binding.value.configDigest || !ancestry.has(binding.value.configDigest) || !ancestry.has(record.prepared!.candidateConfig.digest))) throw changed();
    const retained: Array<{ path: string; file: TerminalFileStamp }> = [];
    for (const file of record.prepared!.files) {
      sourceGuard(file); verifyDirectory(file.stageDirectory);
      const path = join(file.stage, file.stageName), actual = inspectFileSync(file.stageDirectory, path, binary), saved = record.journal.retained?.find(value => value.path === path);
      if (actual ? !saved || !retainedMatches(actual, saved.file) : !!saved) throw changed();
      if (actual) retained.push({ path, file: actual });
    }
    if ((record.journal.retained?.length ?? 0) !== retained.length) throw changed();
    const resolution = (record.intent.resolution?.sources ?? []).map(source => {
      const file = inspectFileSync(directoryIdentity(dirname(source.path)), source.path, binary);
      if (!retainedMatches(file, source.file)) throw changed();
      return { path: source.path, file };
    });
    const paths = [join(dirname(record.root.path), `${record.intent.id}.intent.json`), join(record.root.path, 'prepared.json'), join(record.root.path, 'journal.json')];
    const snapshots = paths.map(path => {
      const file = entry(path), value = stableBytes(path);
      if (!file?.isFile() || file.nlink !== 1 || file.uid !== process.getuid?.() || (file.mode & 0o777) !== 0o600 || !value) throw changed();
      return { bytes: value, dev: String(file.dev), ino: String(file.ino), ctimeNs: String(lstatSync(path, { bigint: true }).ctimeNs) };
    });
    if (hash(snapshots[0].bytes) !== original.intentDigest || hash(snapshots[1].bytes) !== original.preparedDigest || JSON.stringify(journalSchema.parse(JSON.parse(snapshots[2].bytes.toString('utf8')))) !== JSON.stringify(original.journal)) throw changed();
    let bindingStamp: TerminalFileStamp | null = null;
    if (binding) {
      const path = join(recovery, `${record.intent.id}.volumes.json`);
      bindingStamp = inspectFileSync(directoryIdentity(recovery), path, binary);
      if (!bindingStamp || bindingStamp.nlink !== 1 || bindingStamp.uid !== process.getuid?.() || bindingStamp.mode !== 0o600 || bindingStamp.digest !== hash(binding.bytes) || !stableBytes(path)?.equals(binding.bytes)) throw changed();
    }
    evidence.push({ id: record.intent.id, root: record.root, home: originalHomes.get(record.intent.id), files: snapshots.map(({ bytes, ...identity }) => ({ ...identity, digest: hash(bytes) })), binding: bindingStamp, directories: recordDirectories(record), retained, resolution });
  }
  for (const { record, path, ino } of anchors) {
    const anchor = record.volumeBinding!.value.directories.find(value => value.requested === path && value.path === path && value.ino === ino && value.dev === sourceDev);
    if (!anchor || anchor.volume !== currentHome.volume) throw changed();
  }
  if (!stableBytes(configFile)?.equals(config) || !retainedMatches(inspectFileSync(registryRoot, configFile, binary), configStamp)) throw changed();
  verifyDirectory(currentHome); verifyDirectory(registryRoot); verifyDirectory(bin);
  const { kind, path, ino } = anchors[0], anchor = { kind, path, ino };
  return { revision: hash(Buffer.from(JSON.stringify({ home: currentHome, registryRoot, bin, sourceDev, config: configStamp, evidence, anchors: anchors.map(({ kind, path, ino }) => ({ kind, path, ino })) }))), home: currentHome, sourceDev, volume: currentHome.volume, anchor };
}
export function integrationConfigIdentity(path: string, identity: { dev: string; ino: string; volume?: string }, recovery: string, binary = terminalFilesBinary()) {
  if (identity.volume) { const parent = stableDirectoryIdentity(dirname(path), binary); if (parent.volume !== identity.volume) throw changed(); return { ...identity, dev: parent.dev }; }
  for (const record of records(recovery, false, binary)) {
    if (!record.bound) continue;
    const index = record.originals?.prepared?.files.findIndex(file => file.sources.some(source => source.requested === path) && file.incoming?.dev === identity.dev && file.incoming.ino === identity.ino) ?? -1;
    if (index >= 0) { const value = record.prepared!.files[index].incoming!; return { dev: value.dev, ino: value.ino, volume: value.volume }; }
  }
  return identity;
}
export async function recoverIntegrationTransactions(path: string, native = new TerminalFileNative()) {
  const loaded = records(path, true, native.binary);
  // An exit right after its intent leaves a transaction without a folder. Confirm a new one before its first record.
  for (const { root, journal } of loaded) if (!journal.sequence) { await syncDirectory(root); await syncDirectory(directoryIdentity(dirname(root.path))); }
  for (const record of loaded) if (record.intent.resolution && record.prepared) {
    const previous = loaded.find(item => item.intent.id === record.intent.resolution!.id);
    // Replay publication only while the paired journals are unfinished. After
    // resolution the user may edit their current shell file independently.
    if (record.journal.phase === 'committed' && previous?.journal.resolvedBy === record.intent.id) continue;
    const config = new StateFileWriter(record.intent.configFile).read();
    if (!config?.equals(decode(record.prepared.candidateConfig))) continue;
    await verifyReady(record, native);
    for (const source of record.intent.resolution.sources) if (!retainedMatches(await native.inspect(directoryIdentity(dirname(source.path)), source.path), source.file)) throw changed();
    if (record.journal.phase !== 'committed') await writePhase(record, 'committed', { retained: await verifyReady(record, native) });
    await markIntegrationRecoveryResolved(path, record.intent.resolution.id, record.intent.id, native, record.intent.resolution.sources);
  }
  for (const record of records(path, true, native.binary)) {
    if (record.journal.phase === 'rolled-back') continue;
    try {
      if (!record.prepared) { if (record.journal.phase !== 'preparing') throw changed(); await writePhase(record, 'rolled-back'); continue; }
      if (record.journal.phase === 'committed' || record.journal.phase === 'resolved') {
        for (const retained of record.journal.retained ?? []) { const parent = directoryIdentity(dirname(retained.path)); if (!retainedMatches(await native.inspect(parent, retained.path), retained.file)) throw changed(); }
        continue;
      }
      if (record.journal.phase === 'conflict' && record.journal.publication !== 'publication-unknown') {
        const config = new StateFileWriter(record.intent.configFile).read();
        if (record.bound && committedProvenance(record, loaded, config)) { await verifyVolumeBindingSources([record], native); await writePhase(record, 'committed'); continue; }
        throw changed();
      }
      const config = new StateFileWriter(record.intent.configFile).read(), candidate = decode(record.prepared.candidateConfig), old = record.intent.oldConfig && decode(record.intent.oldConfig);
      if (config?.equals(candidate)) { const retained = await verifyReady(record, native); await writePhase(record, 'committed', { retained }); }
      else if (old === null ? config === null : !!config?.equals(old)) await reverse(record, native);
      else throw changed();
    } catch (error) { try { await writePhase(record, 'conflict', { error: error instanceof Error ? error.message : changed().message }); } catch {} throw changed(error); }
  }
  const all = records(path, true, native.binary);
  for (const record of all.filter(record => record.journal.phase === 'committed' && record.journal.publication === 'published-verified' && !succeededBy(record, all))) {
    try {
      const config = new StateFileWriter(record.intent.configFile).read(), old = record.intent.oldConfig && decode(record.intent.oldConfig);
      if (configTransaction(config) === record.intent.id) continue;
      if (old === null ? config !== null : !config?.equals(old)) throw changed();
      await reverse(record, native);
      if (record.intent.resolution) { const previous = all.find(previous => previous.intent.id === record.intent.resolution!.id); if (previous?.journal.resolvedBy === record.intent.id) await writePhase(previous, 'conflict', { resolvedBy: undefined, error: changed().message }); }
    } catch (error) { try { await writePhase(record, 'conflict', { error: error instanceof Error ? error.message : changed().message }); } catch {} throw changed(error); }
  }
}
export const terminalRecoveryMessage = '터미널 연동 복구가 필요합니다. SwapDesk에서 ‘터미널 연동 복구’를 누르세요. 계정과 대화는 보존됩니다.';
export function assertTerminalRecoveryReady(directory: string, binary = terminalFilesBinary(), observe?: (paths: string[]) => void) {
  try { checkTerminalRecovery(directory, binary, observe); }
  catch (cause) { throw new Error(terminalRecoveryMessage, { cause }); }
}
function checkTerminalRecovery(directory: string, binary: string, observe?: (paths: string[]) => void) {
  const all = records(join(directory, 'terminal-recovery'), false, binary);
  observe?.(all.flatMap(record => record.journal.phase === 'rolled-back' ? [] : [
    ...(record.journal.retained ?? []).map(file => file.path),
    ...(record.prepared?.files ?? []).map(file => file.stage),
  ]));
  for (const record of all) {
    if (record.journal.phase === 'rolled-back') continue;
    if (record.journal.phase !== 'committed' && record.journal.phase !== 'resolved') throw changed();
    if (record.journal.phase === 'committed' && record.journal.publication === 'published-verified' && !succeededBy(record, all) && configTransaction(new StateFileWriter(record.intent.configFile).read()) !== record.intent.id) throw changed();
    for (const retained of record.journal.retained ?? []) {
      const file = lstatSync(retained.path, { bigint: true, throwIfNoEntry: false });
      if (!file?.isFile()
        || String(file.dev) !== retained.file.dev
        || String(file.ino) !== retained.file.ino
        || Number(file.size) !== retained.file.size
        || (Number(file.mode) & 0o7777) !== retained.file.mode
        || Number(file.uid) !== retained.file.uid
        || Number(file.gid) !== retained.file.gid
        || Number(file.nlink) !== retained.file.nlink
        || String(file.ctimeNs) !== retained.file.ctimeNs) throw changed();
    }
  }
}
export async function inspectIntegrationRecovery(path: string, native = new TerminalFileNative(), review?: (transaction: TerminalRecoveryInspection['transactions'][number], config: Buffer | null, record: Record) => void): Promise<TerminalRecoveryInspection> {
  const transactions: TerminalRecoveryInspection['transactions'] = [], configs: Array<{ id: string; file: TerminalFileStamp | null }> = [];
  // Volume binding compares the unfiltered file inspection. Recompute
  // available actions on each request without changing that revision.
  const reviewed: TerminalRecoveryInspection['transactions'] = [];
  const all = records(path, false, native.binary, true);
  for (const record of all) {
    if (record.journal.phase === 'rolled-back') continue;
    let values: Awaited<ReturnType<typeof inspected>> = [], recoverable = !!record.prepared, error = record.journal.error;
    let conflict = !!record.legacyDrift || record.journal.phase !== 'committed' && record.journal.phase !== 'resolved';
    try { for (const retained of record.journal.retained ?? []) { if (!retainedMatches(await native.inspect(directoryIdentity(dirname(retained.path)), retained.path), retained.file)) { conflict = true; if (record.legacyDrift) recoverable = false; } } } catch { conflict = true; if (record.legacyDrift) recoverable = false; }
    if (!conflict && record.journal.phase === 'committed' && record.journal.publication === 'published-verified' && !succeededBy(record, all)) {
      const current = new StateFileWriter(record.intent.configFile).read();
      try { conflict = configTransaction(current) !== record.intent.id; }
      catch { conflict = true; }
    }
    if (!conflict) continue;
    try { values = await inspected(record, native); } catch (cause) { recoverable = false; error = cause instanceof Error ? cause.message : changed().message; }
    const config = new StateFileWriter(record.intent.configFile).read(), configStamp = await native.inspect(directoryIdentity(dirname(record.intent.configFile)), record.intent.configFile);
    if (config === null ? configStamp !== null : configStamp?.digest !== hash(config)) throw changed(); configs.push({ id: record.intent.id, file: configStamp });
    transactions.push({ id: record.intent.id, phase: record.journal.phase, ...(error ? { error } : {}), recoverable, choices: recoverable ? ['restore-original', 'keep-current'] : [], files: (record.prepared?.files ?? []).map((file, i) => ({ path: file.path, retained: join(file.stage, file.stageName), snapshot: file.snapshot, current: values[i]?.current ?? null, original: file.previous, retainedState: values[i]?.retained ?? null })) });
    const transaction = { ...transactions.at(-1)! };
    if (review && recoverable) review(transaction, config, record);
    reviewed.push(transaction);
  }
  const revision = hash(Buffer.from(JSON.stringify({ transactions, configs })));
  return { revision, transactions: reviewed };
}
// A restored backup keeps the recorded paths and originals but gives their folders new inodes.
// Finished transactions then have nothing left to replay, so an approved recovery can retire
// the whole history. An unfinished one still needs the original files. The same inode on another
// volume, or a folder without its recorded original, is not a restored copy.
export async function restoredIntegrationHistory(path: string, current: () => string | undefined, native: TerminalFileNative) {
  const all = readRecords(path).filter(record => record.journal.phase !== 'rolled-back');
  if (all.some(({ journal }) => journal.phase !== 'committed' && journal.phase !== 'resolved')) return;
  const moved: { path: string; ino: string; volume: string }[] = [];
  for (const saved of all.flatMap(recordDirectories)) {
    if (!entry(saved.path)?.isDirectory()) return;
    const { path: canonical, ino, volume } = stableDirectoryIdentity(saved.path, native.binary);
    if (canonical !== saved.path || ino === saved.ino && saved.volume && volume !== saved.volume) return;
    if (ino !== saved.ino) moved.push({ path: canonical, ino, volume });
  }
  if (!moved.length) return;
  const state = async (path: string) => entry(dirname(path)) ? native.inspect(directoryIdentity(dirname(path)), path) : null;
  const inspected = new Map<Record, TerminalRecoveryInspection['transactions'][number]['files']>();
  for (const record of all) {
    if (!record.prepared) return;
    const files: TerminalRecoveryInspection['transactions'][number]['files'] = [];
    for (const file of record.prepared.files) {
      const retained = join(file.stage, file.stageName), retainedState = await state(retained);
      if (file.previous && retainedState?.digest !== file.previous.digest) return;
      files.push({ path: file.path, retained, snapshot: file.snapshot, current: await state(file.path), original: file.previous, retainedState });
    }
    inspected.set(record, files);
  }
  const id = current(), record = all.find(record => record.intent.id === id) ?? all.at(-1)!, files = inspected.get(record)!;
  const transaction: TerminalRecoveryInspection['transactions'][number] = { id: record.intent.id, phase: record.journal.phase, recoverable: true, choices: ['keep-current'], files };
  const root = directoryIdentity(path);
  return {
    transaction,
    revision: hash(Buffer.from(JSON.stringify([root, moved, [...inspected.values()], all.map(({ originals, journal }) => [originals!.intentDigest, originals!.preparedDigest, journal])]))),
    async retire() {
      const parent = directoryIdentity(dirname(root.path)); verifyDirectory(root);
      renameSync(root.path, join(parent.path, `${basename(root.path)}-restored-${randomUUID()}`)); await syncDirectory(parent);
    },
  };
}
export function integrationRecoveryRecord(path: string, id: string, binary = terminalFilesBinary(), allowLegacy = false) { const result = records(path, false, binary, allowLegacy).find(record => record.intent.id === id); if (!result?.prepared) throw changed(); return result; }
export function verifyIntegrationRecoverySources(path: string, id: string, binary = terminalFilesBinary()) { for (const file of integrationRecoveryRecord(path, id, binary).prepared!.files) { sourceGuard(file); verifyDirectory(file.stageDirectory); } }
export async function markIntegrationRecoveryResolved(path: string, id: string, resolvedBy: string, native = new TerminalFileNative(), expected?: Array<{ path: string; file: TerminalFileStamp }>) {
  const record = integrationRecoveryRecord(path, id, native.binary), retained: NonNullable<Journal['retained']> = [];
  for (const file of record.prepared!.files) { const path = join(file.stage, file.stageName), value = await native.inspect(file.stageDirectory, path), original = expected?.find(source => source.path === path); if (original && !retainedMatches(value, original.file)) throw changed(); if (value) retained.push({ path, file: value }); }
  await writePhase(record, 'resolved', { resolvedBy, retained });
}

export async function editIntegrationFiles(edits: FileEdit[], guard: () => void, commit: (files: IntegrationFileReceipt[]) => void, recoveryDirectory?: string, transaction?: IntegrationTransaction) {
  await transaction?.verifySources?.();
  guard();
  const native = transaction?.native ?? new TerminalFileNative(), id = randomUUID();
  const snapshots = [];
  for (const edit of edits) {
    if (edit.managed) managedContent(edit.path, edit.expected);
    await ensureDirectory(dirname(edit.path));
    const sourceParent = stableDirectoryIdentity(realpathSync(dirname(edit.path)), native.binary), originalPath = join(sourceParent.path, basename(edit.path)), original = entry(originalPath);
    const path = !edit.managed && original?.isSymbolicLink() ? realpathSync(originalPath) : originalPath, parent = stableDirectoryIdentity(dirname(path), native.binary);
    const previous = stableBytes(path), stamp = await native.inspect(parent, path);
    if (previous === null ? stamp !== null : !stamp || stamp.digest !== hash(previous)) throw changed();
    if (edit.expectedIdentity && stamp && !filesystemIdentityMatches(stamp, edit.expectedIdentity)) throw new Error('터미널 실행 파일이 교체되었습니다. 사용자 파일을 보존하고 연동 설정을 확인하세요.');
    if ('expectedCurrent' in edit && (edit.expectedCurrent === null ? stamp !== null : !edit.expectedCurrent || !retainedMatches(stamp, edit.expectedCurrent))) throw new Error('검사 후 현재 연동 파일이 변경되었습니다. 다시 검사하세요.');
    const value = 'transform' in edit ? edit.transform(previous) : edit.content, content = value === null ? null : Buffer.from(value);
    if (content && content.length > limit) throw new Error('터미널 시작 파일은 2 MiB 이하일 때 안전하게 편집할 수 있습니다. 원본을 보존했습니다.');
    const source = { path: originalPath, requested: resolve(edit.path), parent: sourceParent, ...(original?.isSymbolicLink() ? { link: { dev: String(original.dev), ino: String(original.ino), volume: sourceParent.volume, target: path } } : {}) };
    snapshots.push({ edit, path, parent, previous, stamp, content, source });
  }
  const groups = new Map<string, typeof snapshots>();
  for (const snapshot of snapshots) {
    const key = snapshot.stamp ? `${snapshot.stamp.dev}:${snapshot.stamp.ino}` : snapshot.path, group = groups.get(key);
    if (!group) groups.set(key, [snapshot]);
    else { const first = group[0]; if ((first.edit.mode ?? first.stamp?.mode ?? 0o600) !== (snapshot.edit.mode ?? snapshot.stamp?.mode ?? 0o600) || !!first.edit.managed !== !!snapshot.edit.managed || !matches(first.stamp, snapshot.stamp) || (first.edit.metadataSource?.file.metadata ?? first.stamp?.metadata) !== (snapshot.edit.metadataSource?.file.metadata ?? snapshot.stamp?.metadata) || (first.content === null ? snapshot.content !== null : !snapshot.content?.equals(first.content))) throw changed(); group.push(snapshot); }
  }
  const plans: Intent['files'] = [], contents: Array<Buffer | null> = [], originalBytes: Array<Buffer | null> = [], metadataSources: Array<FileEdit['metadataSource']> = [];
  const unchanged: typeof snapshots = [];
  const preservedReceipts: IntegrationFileReceipt[] = [];
  let groupIndex = 0;
  for (const group of groups.values()) {
    const paths = [...new Set(group.map(file => file.path))], first = group[0];
    if (first.stamp && first.stamp.nlink !== paths.length || first.content === null && paths.length > 1) throw new Error('등록되지 않은 hardlink 또는 여러 별칭의 삭제가 있어 변경하지 않았습니다. 모든 별칭을 확인하세요.');
    // Recovery always keeps an independently restorable copy of the selected
    // generation. Normal installs only exchange the inodes that need an edit.
    if (!transaction?.resolution && group.every(item => !item.edit.metadataSource
      && (item.previous === null ? item.content === null : item.content?.equals(item.previous))
      && (item.edit.mode === undefined || item.stamp?.mode === item.edit.mode))) {
      for (const item of group) if (item.edit.managed && item.content && item.edit.mode === 0o700) {
        try { accessSync(item.path, constants.X_OK); }
        catch { throw new Error('원본의 소유자·권한·ACL·확장 속성·file flags를 안전하게 보존할 수 없어 변경하지 않았습니다.'); }
      }
      unchanged.push(...group);
      for (const item of group) if (item.stamp) preservedReceipts.push({
        path: item.path, aliases: [item.source.requested], dev: item.stamp.dev, ino: item.stamp.ino,
        volume: item.stamp.volume, created: !!item.edit.ownedCreated,
      });
      continue;
    }
    for (const path of paths) {
      const file = group.find(snapshot => snapshot.path === path)!, index = plans.length;
      plans.push({ path, parent: file.parent, stage: join(file.parent.path, `.swapdesk-terminal-${id}-${index}`), stageName: file.content === null ? 'original' : 'candidate', sources: group.filter(snapshot => snapshot.path === path).map(snapshot => snapshot.source), previous: file.stamp, mode: file.edit.mode ?? file.stamp?.mode ?? 0o600, created: !file.stamp || !!file.edit.ownedCreated, group: groupIndex });
      contents.push(file.content); originalBytes.push(file.previous); metadataSources.push(file.edit.metadataSource);
    }
    groupIndex++;
  }
  if (!recoveryDirectory || !transaction) throw new Error('터미널 파일 변경에 복구 journal과 설정 게시 owner가 필요합니다.');
  const verifyPreserved = async () => {
    guard();
    for (const item of unchanged) {
      sourceGuard({ parent: item.parent, sources: [item.source] });
      const actual = await native.inspect(item.parent, item.path);
      if (item.stamp ? !retainedMatches(actual, item.stamp) : actual) throw changed();
    }
    guard();
  };
  const previousId = configTransaction(transaction.oldConfig);
  if (!plans.length && !transaction.resolution && previousId && transaction.oldConfig?.equals(transaction.prepare(preservedReceipts, previousId))) {
    await verifyPreserved();
    if (!new StateFileWriter(transaction.configFile).read()?.equals(transaction.oldConfig)) throw changed();
    return;
  }
  const transactions = await createRecoveryRoot(recoveryDirectory);
  const history = records(recoveryDirectory, false, native.binary);
  const predecessors = history.filter(item => item.journal.publication === 'published-verified' && item.intent.id !== previousId && !succeededBy(item, history)).map(item => item.intent.id);
  const unchangedBin = unchanged.find(item => item.edit.managed)?.parent;
  const intent = intentSchema.parse({
    version: 1, id, configFile: join(realpathSync(dirname(transaction.configFile)), basename(transaction.configFile)),
    oldConfig: transaction.oldConfig === null ? null : bytesRecord(transaction.oldConfig), files: plans,
    ...(unchangedBin ? { unchangedBin } : {}), ...(predecessors.length ? { predecessors } : {}),
    ...(transaction.resolution ? { resolution: transaction.resolution } : {}),
  });
  for (const plan of plans) { sourceGuard(plan); await native.run(['probe', ...parentArgs(plan.parent), basename(plan.path), ...stampArgs(plan.previous)]); }
  await transaction.checkpoint?.('before-journal', { id });
  await immutable(join(transactions.path, `${id}.intent.json`), Buffer.from(JSON.stringify(intent)), transactions, native);
  const root = await createDirectory(join(transactions.path, id), transactions), writer = new StateFileWriter(join(root.path, 'journal.json'));
  // Only this serialized edit owns a fresh journal. Its rollback must also
  // compare against the last confirmed bytes if publication fails.
  const live: { previous: Buffer | null } = { previous: null };
  const record: Record = { root, intent, journal: { version: 1, id, sequence: 0, phase: 'preparing', step: 0 }, writer, live };
  const persist = (phase: Journal['phase'], patch?: Partial<Journal>) => writePhase(record, phase, patch);
  await persist('preparing'); await transaction.checkpoint?.('journal-created', { id });
  const files: Prepared['files'] = [], stagedGroups = new Map<number, Prepared['files'][number]>();
  try {
    for (let index = 0; index < plans.length; index++) {
      await transaction.verifySources?.();
      const plan = plans[index]; guard(); sourceGuard(plan); await createDirectory(plan.stage, plan.parent); const stageDirectory = stableDirectoryIdentity(plan.stage, native.binary);
      const snapshot = originalBytes[index] === null ? null : join(plan.stage, 'snapshot'); if (snapshot) await immutable(snapshot, originalBytes[index]!, stageDirectory, native);
      let incoming: TerminalFileStamp | null = null;
      if (contents[index] !== null) {
        const earlier = stagedGroups.get(plan.group);
        if (earlier) { await native.run(['link', ...parentArgs(earlier.stageDirectory), earlier.stageName, ...parentArgs(stageDirectory), plan.stageName, ...stampArgs(earlier.incoming)]); incoming = await native.inspect(stageDirectory, join(plan.stage, plan.stageName)); }
        else { const metadata = metadataSources[index]; const result = await native.run(['stage', ...parentArgs(plan.parent), basename(plan.path), ...parentArgs(stageDirectory), plan.stageName, ...stampArgs(plan.previous), hash(contents[index]!), String(plan.mode), String(plans.filter(file => file.group === plan.group).length), ...(metadata ? [...parentArgs(metadata.parent), basename(metadata.path), ...stampArgs(metadata.file)] : [])], contents[index]!); incoming = result.file ?? null; if (!incoming) throw changed(); }
      }
      const file = { ...plan, stageDirectory, incoming, snapshot }; files.push(file); stagedGroups.set(plan.group, file);
      await transaction.checkpoint?.('file-staged', { id, path: plan.path, step: index });
    }
    const receipts: IntegrationFileReceipt[] = files.filter(file => file.incoming).map(file => ({ path: file.path, aliases: file.sources.map(source => source.requested), dev: file.incoming!.dev, ino: file.incoming!.ino, volume: file.incoming!.volume, created: file.created }));
    receipts.push(...preservedReceipts);
    const candidate = transaction.prepare(receipts, id); if (candidate.length > limit) throw changed();
    const prepared = preparedSchema.parse({ version: 1, id, candidateConfig: bytesRecord(candidate), files });
    await immutable(join(root.path, 'prepared.json'), Buffer.from(JSON.stringify(prepared)), root, native); record.prepared = prepared;
    await persist('prepared', { preparedDigest: hash(Buffer.from(JSON.stringify(prepared))) }); await transaction.checkpoint?.('prepared', { id });
    await transaction.verifySources?.();
    for (const file of files) { sourceGuard(file); const current = await native.inspect(file.parent, file.path); if (!matches(current, file.previous) || file.previous && current?.nlink !== file.previous.nlink) throw changed(); }
    for (let index = 0; index < files.length; index++) {
      await transaction.verifySources?.();
      const file = files[index]; guard(); sourceGuard(file);
      // Later files continue from the step recorded after the previous one.
      if (!index) await persist('applying', { step: 0 });
      await transaction.checkpoint?.('before-file-publication', { id, path: file.path, step: index });
      if (transaction.resolution) await transaction.verifySources?.();
      guard(); sourceGuard(file);
      if (file.previous || file.incoming) await native.run([file.incoming ? 'swap' : 'retain', ...parentArgs(file.parent), basename(file.path), ...parentArgs(file.stageDirectory), file.stageName, ...stampArgs(file.previous), ...(file.incoming ? stampArgs(file.incoming) : [])]);
      await transaction.checkpoint?.('after-file-publication', { id, path: file.path, step: index });
      const current = await native.inspect(file.parent, file.path), retained = await native.inspect(file.stageDirectory, join(file.stage, file.stageName));
      if (!matches(current, file.incoming) || !matches(retained, file.previous) || file.previous && retained?.nlink !== file.previous.nlink) throw changed();
      await persist('applying', { step: index + 1 });
    }
    let retained = await verifyReady(record, native); await persist('files-ready', { retained }); await transaction.checkpoint?.('files-ready', { id });
    guard(); retained = await verifyReady(record, native); await verifyPreserved(); await transaction.verifySources?.();
    const currentConfig = new StateFileWriter(intent.configFile).read(); if (transaction.oldConfig === null ? currentConfig !== null : !currentConfig?.equals(transaction.oldConfig)) throw changed();
    await persist('config-attempted', { retained }); await transaction.checkpoint?.('before-config-publication', { id });
    const verifyFiles = async () => { await verifyReady(record, native); await verifyPreserved(); await transaction.verifySources?.(); };
    await transaction.publish(candidate, verifyFiles); await verifyPreserved(); commit(receipts); await transaction.checkpoint?.('after-config-publication', { id });
    retained = await verifyReady(record, native); await persist('committed', { retained }); await transaction.checkpoint?.('committed', { id });
    await verifyReady(record, native);
  } catch (cause) {
    let publication: PublicationStatus = cause instanceof StatePublicationError ? cause.publication : record.journal.phase === 'committed' ? 'published-verified' : 'not-published';
    if (record.prepared && publication === 'not-published') {
      try { const actual = new StateFileWriter(intent.configFile).read(), old = intent.oldConfig && decode(intent.oldConfig); if (actual?.equals(decode(record.prepared.candidateConfig))) publication = 'published-verified'; else if (old === null ? actual === null : actual?.equals(old)) await reverse(record, native); else publication = 'publication-unknown'; }
      catch { publication = 'publication-unknown'; }
    }
    if (record.prepared && publication !== 'not-published') {
      try { if (publication === 'published-verified') await writePhase(record, 'committed', { retained: await verifyReady(record, native), publication }); else await writePhase(record, 'conflict', { publication, error: cause instanceof Error ? cause.message : changed().message }); }
      catch { try { await writePhase(record, 'conflict', { publication, error: cause instanceof Error ? cause.message : changed().message }); } catch {} }
    }
    else if (!record.prepared) { try { await writePhase(record, 'rolled-back'); } catch {} }
    throw cause;
  }
}
