import { constants, closeSync, existsSync, fstatSync, lstatSync, openSync, readSync, readdirSync, realpathSync, type BigIntStats } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { getSystemErrorName } from 'node:util';
import * as z from 'zod';
import { cleanPinnedStagingFiles, openStandardInput } from './staging-files';
import { volumeAddon } from './native-volume';
import { run, type ChildScope } from './runtime';

export type DirectoryIdentity = { requested: string; path: string; dev: string; ino: string };
export type FileReference = { root: DirectoryIdentity; relative: string; dev: string; ino: string; digest: string; size: number; stamp: string };
export type FileSnapshot = FileReference & { bytes: Buffer; maxBytes?: number };
export type PublicationInput = Buffer | FileReference;
const identityFields = { dev: z.string().regex(/^\d+$/), ino: z.string().regex(/^\d+$/), digest: z.string().regex(/^[a-f0-9]{64}$/) };
const identitySchema = z.object(identityFields).strict();
const volumeSchema = z.string().uuid();
const durableFileSchema = z.object({ ino: identityFields.ino, digest: identityFields.digest, volume: volumeSchema }).strict();
const durableDirectorySchema = z.object({ path: z.string(), ino: identityFields.ino, volume: volumeSchema }).strict();
const receiptFields = { phase: z.enum(['prepared', 'swapped', 'verified', 'conflict', 'aborted']), destination: z.string(), retained: z.string() };
export const receiptSchema = z.union([
  z.object({ ...receiptFields, version: z.literal(1), previous: identitySchema.nullable(), incoming: identitySchema }).strict(),
  z.object({ ...receiptFields, version: z.literal(2), previous: z.object({ ...identityFields, volume: volumeSchema }).strict().nullable(), incoming: z.object({ ...identityFields, volume: volumeSchema }).strict() }).strict()
]);
export const rebindSchema = z.object({ version: z.literal(1), destination: z.string().min(1), receipt: durableFileSchema, root: durableDirectorySchema, records: durableDirectorySchema, retained: z.object({ path: z.string(), parent: durableDirectorySchema, identity: durableFileSchema }).strict().nullable(), adopted: durableFileSchema }).strict();
const same = (a: { dev: bigint; ino: bigint }, b: { dev: bigint; ino: bigint }) => a.dev === b.dev && a.ino === b.ino;
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const changed = (cause?: unknown) => new Error('대화 또는 설정 파일의 경로·내용·보존 기록을 확인하지 못했습니다. 변경 여부를 계정 폴더에서 확인하세요.', { cause });
const notStored = (cause: unknown) => new Error('파일 저장을 완료하지 못했습니다. 계정 폴더의 공간과 보존된 원본을 확인하세요.', { cause });
let fileReferenceGuard: ((streaming?: boolean) => void) | undefined;
export function setFileReferenceGuard(check?: (streaming?: boolean) => void) { fileReferenceGuard = check; }
function relativePath(root: string, file: string, canonicalRoot?: string) {
  let rel = relative(resolve(root), resolve(file));
  if (canonicalRoot && (isAbsolute(rel) || rel.split('/').includes('..'))) rel = relative(canonicalRoot, resolve(file));
  if (!rel || isAbsolute(rel) || rel.split('/').some(part => part === '..' || part === '.')) throw changed();
  return rel;
}
export const linkedConversation = (path: string) => new Error(`링크로 연결된 대화 폴더는 이어서 쓸 수 없습니다: ${path}. 링크를 지우고 원본 폴더를 그 자리로 옮긴 뒤 다시 시도하세요.`);
export function directoryIdentity(path: string): DirectoryIdentity {
  const before = lstatSync(path, { bigint: true });
  if (!before.isDirectory()) throw new Error('계정 폴더가 일반 디렉터리가 아닙니다. 폴더 연결을 확인하세요.');
  const canonical = realpathSync(path), after = lstatSync(canonical, { bigint: true });
  if (!same(before, after) || !same(after, lstatSync(path, { bigint: true }))) throw changed();
  return { requested: resolve(path), path: canonical, dev: String(after.dev), ino: String(after.ino) };
}
export function verifyDirectory(root: DirectoryIdentity) {
  const current = directoryIdentity(root.requested);
  if (current.path !== root.path || current.dev !== root.dev || current.ino !== root.ino) throw changed();
}
function stable(a: BigIntStats, b: BigIntStats) {
  return same(a, b) && a.size === b.size && a.mode === b.mode && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}
export const fileStamp = (stat: BigIntStats) => `${stat.mode}:${stat.mtimeNs}:${stat.ctimeNs}`;
export function matchesFileStat(file: FileReference, stat: BigIntStats) {
  return stat.isFile() && String(stat.dev) === file.dev && String(stat.ino) === file.ino && Number(stat.size) === file.size && fileStamp(stat) === file.stamp;
}
export function assertResumeFiles(files?: FileReference[]) {
  if (!files) return;
  const roots = new Map<string, DirectoryIdentity>();
  for (const file of files) {
    const prior = roots.get(file.root.requested);
    if (!prior) { verifyDirectory(file.root); roots.set(file.root.requested, file.root); }
    else if (prior.dev !== file.root.dev || prior.ino !== file.root.ino || prior.path !== file.root.path) throw changed();
    const path = join(file.root.requested, file.relative);
    const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (!stat || !matchesFileStat(file, stat) || realpathSync(path) !== join(file.root.path, file.relative)) {
      throw new Error('대화의 원본 기록이 준비 중 변경됐습니다. 기존 CLI를 종료한 뒤 다시 실행하세요.');
    }
  }
}
function openFile(rootPath: string, path: string, allowMissing = false, maxBytes = Number.MAX_SAFE_INTEGER) {
  fileReferenceGuard?.();
  const root = directoryIdentity(rootPath), rel = relativePath(rootPath, path, root.path), canonical = join(root.path, rel);
  let before;
  try { before = lstatSync(path, { bigint: true }); }
  catch (error) { if (allowMissing && (error as NodeJS.ErrnoException).code === 'ENOENT') { verifyDirectory(root); return null; } throw error; }
  // Saving replaces the entry at this path. Through a link it would cut the link off, or change a file outside the account that others may use.
  if (before.isSymbolicLink()) throw new Error(`${path} 파일이 링크여서 사용할 수 없습니다. 링크를 지우고 원본 파일을 같은 이름으로 그 자리에 복사한 뒤 다시 시도하세요. 링크와 원본은 바꾸지 않았습니다.`);
  if (!before.isFile() || realpathSync(path) !== canonical) throw changed();
  if (before.size > BigInt(maxBytes)) throw new Error(`파일이 읽기 한도(${maxBytes}바이트)를 넘습니다. 원본은 변경하지 않았습니다.`);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || !stable(before, opened) || opened.size > BigInt(maxBytes)) throw changed();
    return { fd, root, relative: rel, dev: String(opened.dev), ino: String(opened.ino), size: Number(opened.size), stamp: fileStamp(opened), verify() {
      const after = fstatSync(fd, { bigint: true }), current = lstatSync(path, { bigint: true });
      verifyDirectory(root);
      if (!current.isFile() || !stable(before, after) || !stable(after, current) || realpathSync(path) !== canonical) throw changed();
      fileReferenceGuard?.();
    } };
  } catch (error) { closeSync(fd); throw error; }
}
type OpenFile = NonNullable<ReturnType<typeof openFile>>;
// Callbacks may keep their chunks. Streaming consumers finish each borrowed
// buffer synchronously so scans can reuse a single allocation.
type ChunkConsumer = ((chunk: Buffer) => void) | { push(chunk: Buffer, fileSize: number): void };
type Scan = ChunkConsumer | { prefixes: Map<number, string> };
function scanFile(file: OpenFile, scan?: Scan) {
  const hash = createHash('sha256'), prefixes = scan && 'prefixes' in scan ? scan.prefixes : undefined;
  const cuts = prefixes ? [...prefixes.keys()].sort((a, b) => a - b) : [];
  const buffer = typeof scan === 'function' ? undefined : Buffer.allocUnsafe(Math.min(64 * 1024, file.size));
  let next = 0;
  for (let offset = 0; offset < file.size;) {
    fileReferenceGuard?.(true);
    const length = Math.min(64 * 1024, file.size - offset);
    const chunk = buffer ?? Buffer.allocUnsafe(length);
    const count = readSync(file.fd, chunk, 0, length, offset);
    if (!count) throw changed();
    const bytes = count === chunk.length ? chunk : chunk.subarray(0, count);
    let start = 0;
    while (prefixes && next < cuts.length && cuts[next] <= offset + count) {
      const cut = cuts[next++], end = cut - offset;
      hash.update(bytes.subarray(start, end));
      prefixes.set(cut, hash.copy().digest('hex'));
      start = end;
    }
    hash.update(start ? bytes.subarray(start) : bytes);
    if (typeof scan === 'function') scan(bytes);
    else if (scan && 'push' in scan) scan.push(bytes, file.size);
    offset += count;
  }
  file.verify();
  return hash.digest('hex');
}
function reference(file: OpenFile, hash: string): FileReference {
  return { root: file.root, relative: file.relative, dev: file.dev, ino: file.ino, size: file.size, stamp: file.stamp, digest: hash };
}
function matches(a: FileReference, b: FileReference) {
  return a.root.path === b.root.path && a.root.dev === b.root.dev && a.root.ino === b.root.ino && a.relative === b.relative
    && a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.digest === b.digest;
}
export function readFileReference(rootPath: string, path: string, allowMissing = false, onChunk?: ChunkConsumer): FileReference | null {
  const file = openFile(rootPath, path, allowMissing); if (!file) return null;
  try { return reference(file, scanFile(file, onChunk)); }
  finally { closeSync(file.fd); }
}
export function streamFileReference(snapshot: FileReference, scan: Scan) {
  const file = openFile(snapshot.root.requested, join(snapshot.root.requested, snapshot.relative))!;
  try {
    if (!matches(reference(file, snapshot.digest), snapshot)) throw changed();
    if (scanFile(file, scan) !== snapshot.digest) throw changed();
  } finally { closeSync(file.fd); }
}
// Take SHA-256 checkpoints at all candidate lengths while still verifying
// the complete longer file, including the bytes after the last checkpoint.
export function matchingFilePrefixes(longer: FileReference, candidates: readonly FileReference[]) {
  const prefixes = new Map<number, string>();
  for (const { size } of candidates) if (size < longer.size && size >= 0 && Number.isSafeInteger(size)) prefixes.set(size, '');
  if (prefixes.size) streamFileReference(longer, { prefixes });
  prefixes.set(longer.size, longer.digest);
  return new Set(candidates.filter(candidate => prefixes.get(candidate.size) === candidate.digest));
}
export function fileReferenceExtends(longer: FileReference, shorter: FileReference) {
  if (longer.size < shorter.size) return false;
  if (longer.size === shorter.size) return longer.digest === shorter.digest;
  return matchingFilePrefixes(longer, [shorter]).has(shorter);
}
export function readFileSnapshot(rootPath: string, path: string, allowMissing = false, maxBytes = 256 * 1024 * 1024): FileSnapshot | null {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new Error('잘못된 파일 읽기 상한입니다.');
  const file = openFile(rootPath, path, allowMissing, maxBytes); if (!file) return null;
  try {
    const bytes = Buffer.alloc(file.size); let offset = 0;
    const hash = scanFile(file, { push(chunk) { chunk.copy(bytes, offset); offset += chunk.length; } });
    return { ...reference(file, hash), bytes, maxBytes };
  } finally { closeSync(file.fd); }
}
export function unchangedSnapshot(snapshot: FileReference) {
  fileReferenceGuard?.();
  try {
    const current = readFileReference(snapshot.root.requested, join(snapshot.root.requested, snapshot.relative));
    return !!current && matches(current, snapshot);
  } catch { fileReferenceGuard?.(); return false; }
}
export function publicationBinary(entry = typeof __dirname === 'string' ? join(__dirname, 'launcher.cjs') : join(process.cwd(), 'dist-electron/launcher.cjs')) {
  return join(dirname(entry.replace(/\/app\.asar\//, '/app.asar.unpacked/')), 'native/file-publication');
}
type NativeResult = { status: number | null; signal?: string | null; stdout: string; stderr: string; error?: unknown };
let transport: ((args: string[], input?: PublicationInput) => NativeResult) | undefined;
export function setPublicationTransport(invoke?: typeof transport) { transport = invoke; }
function invokeNative(binary: string, args: string[], input?: PublicationInput): NativeResult {
  const options = { encoding: 'utf8' as const, timeout: args[0] === 'identity' ? 30000 : 0, maxBuffer: 128 * 1024 };
  if (!input) return spawnSync(binary, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
  if (Buffer.isBuffer(input)) {
    let fd: number;
    // Every action with contents names the folder that will keep them first.
    try { fd = openStandardInput(args[1], input); } catch (cause) { throw notStored(cause); }
    try { return spawnSync(binary, args, { ...options, stdio: [fd, 'pipe', 'pipe'] }); } finally { closeSync(fd); }
  }
  const file = openFile(input.root.requested, join(input.root.requested, input.relative))!;
  try {
    if (!matches(reference(file, input.digest), input) || scanFile(file) !== input.digest) throw changed();
    // Positional scans leave this held descriptor at byte zero for the helper.
    return spawnSync(binary, args, { ...options, stdio: [file.fd, 'pipe', 'pipe'] });
  } finally { closeSync(file.fd); }
}
function invoke(binary: string, args: string[], input?: PublicationInput) {
  return publicationResult(transport ? transport(args, input) : invokeNative(binary, args, input));
}
function publicationResult(result: NativeResult) {
  if (result.error) throw new Error('파일 저장 도구를 실행하지 못했습니다. SwapDesk를 다시 빌드하거나 설치해 주세요.', { cause: result.error });
  if (result.status !== 0) {
    let error: unknown, cause: Error;
    try {
      const report: { error?: unknown; errno?: number } = JSON.parse(result.stderr);
      error = report.error; cause = new Error(`${report.error} ${report.errno ? getSystemErrorName(-report.errno) : ''}`.trim());
    } catch { throw new Error(`파일 저장 도구가 비정상 종료했습니다. 보존된 원본을 확인한 뒤 다시 시도하세요. (${result.signal ?? result.status})`); }
    if (error === 'unsupported') throw new Error('이 계정 폴더의 파일시스템은 안전한 파일 교체를 지원하지 않습니다. 로컬 디스크에 있는 계정을 선택하세요.', { cause });
    if (error === 'storage') throw notStored(cause);
    throw changed(cause);
  }
  try { return z.object({ ok: z.literal(true), receipt: z.string().regex(/^[a-f0-9-]{36}\.json$/).optional() }).strict().parse(JSON.parse(result.stdout)); }
  catch { throw new Error('파일 저장 결과를 확인하지 못했습니다. 계정 폴더의 원본을 확인하세요.'); }
}
export function moveWorkspaceEntry(source: DirectoryIdentity, target: DirectoryIdentity, path: string, identity: BigIntStats, entry?: string, detach = false, destinationPath = path) {
  verifyDirectory(source); verifyDirectory(target);
  const destination = detach ? `.swapdesk-workspace-retained-${randomUUID()}` : destinationPath;
  invoke(publicationBinary(entry), [detach ? 'workspace-detach' : 'workspace-move', source.path, source.dev, source.ino, path,
    String(identity.dev), String(identity.ino), String(identity.size), String(identity.mtimeNs), target.path, target.dev, target.ino, destination]);
  verifyDirectory(source); verifyDirectory(target);
}
export function retargetWorkspaceLink(account: DirectoryIdentity, folder: string, previous: string | null, target: DirectoryIdentity, identity: BigIntStats | null, entry?: string) {
  verifyDirectory(account); verifyDirectory(target);
  invoke(publicationBinary(entry), ['workspace-relink', account.path, account.dev, account.ino, folder, identity ? String(identity.dev) : '-', identity ? String(identity.ino) : '-', previous ?? '',
    join(target.path, folder), target.path, target.dev, target.ino, randomUUID()]);
  verifyDirectory(account); verifyDirectory(target);
}
// Clones the paths into a prepared folder without blocking the caller. A large folder can take seconds.
export async function cloneWorkspaceFiles(source: DirectoryIdentity, target: DirectoryIdentity, paths: string[], entry: string, scope: ChildScope) {
  if (!paths.length) return;
  verifyDirectory(source); verifyDirectory(target);
  const { code: status, ...output } = await run(publicationBinary(entry), ['workspace-clone', source.path, source.dev, source.ino, target.path, target.dev, target.ino, ...paths], {}, { scope, timeout: 10 * 60_000 });
  publicationResult({ status, ...output });
  verifyDirectory(source); verifyDirectory(target);
}
// Replaces the account's link, or a missing folder, with a prepared folder of that account.
export function adoptWorkspaceFolder(account: DirectoryIdentity, folder: string, prepared: string, previous: { target: string; identity: BigIntStats } | null, entry: string) {
  verifyDirectory(account);
  invoke(publicationBinary(entry), ['workspace-adopt', account.path, account.dev, account.ino, folder, previous ? String(previous.identity.dev) : '-', previous ? String(previous.identity.ino) : '-', previous?.target ?? '', prepared]);
  verifyDirectory(account);
}
export function publicationVolume(root: DirectoryIdentity, binary = publicationBinary()): string {
  verifyDirectory(root);
  const reader = !transport && binary === publicationBinary() ? volumeAddon()?.directoryVolumeIdentity : undefined;
  if (reader) {
    let volume: string;
    try { volume = reader(root.path, root.dev, root.ino); }
    catch { throw changed(); }
    try {
      const parsed = volumeSchema.parse(volume);
      verifyDirectory(root);
      return parsed;
    } catch { throw changed(); }
  }
  const result = transport ? transport(['identity', root.path, root.dev, root.ino]) : invokeNative(binary, ['identity', root.path, root.dev, root.ino]);
  if (result.error || result.status !== 0) throw changed();
  try {
    const value = z.object({ ok: z.literal(true), volume: volumeSchema }).strict().parse(JSON.parse(result.stdout));
    verifyDirectory(root); return value.volume;
  } catch { throw changed(); }
}
function durableDirectory(root: DirectoryIdentity, binary: string) { return { path: root.path, ino: root.ino, volume: publicationVolume(root, binary) }; }
function durableFile(file: FileReference, binary: string) {
  const parent = directoryIdentity(join(file.root.path, dirname(file.relative)));
  return { ino: file.ino, digest: file.digest, volume: publicationVolume(parent, binary) };
}
function sameDurableFile(current: FileReference, saved: z.infer<typeof durableFileSchema>, binary: string) {
  return current.ino === saved.ino && current.digest === saved.digest && durableFile(current, binary).volume === saved.volume;
}
function sameDurableDirectory(current: DirectoryIdentity, saved: z.infer<typeof durableDirectorySchema>, binary: string) {
  return current.path === saved.path && current.ino === saved.ino && publicationVolume(current, binary) === saved.volume;
}
/** Finder writes its window settings into any folder it opens. They are never account data. */
export const isFinderMetadata = (name: string, entry: { isFile(): boolean }) => name === '.DS_Store' && entry.isFile();
/** A folder of records with a file of unknown origin is not used. Only the user can tell what the file is. */
export const unknownRecord = (path: string) => new Error(`SwapDesk 기록 폴더에 모르는 파일이 있어 멈췄습니다. 이 파일을 다른 폴더로 옮긴 뒤 다시 시도하세요. 파일: ${path}`);
function historyRecords(root: DirectoryIdentity) {
  const records = join(root.path, '.swapdesk-publications');
  if (!existsSync(records)) return null;
  const identity = directoryIdentity(records);
  if (identity.path !== records) throw changed();
  const names = readdirSync(records, { withFileTypes: true })
    .filter(entry => !isFinderMetadata(entry.name, entry))
    .map(entry => entry.name);
  const unknown = names.find(name => !/^[a-f0-9-]{36}(?:\.rebind)?\.json$/.test(name));
  if (unknown) throw unknownRecord(join(records, unknown));
  const present = new Set(names);
  if (names.some(name => name.endsWith('.rebind.json') && !present.has(name.replace('.rebind.json', '.json')))) throw changed();
  return { identity, names: names.filter(name => !name.endsWith('.rebind.json')) };
}
function readReceipt(root: DirectoryIdentity, records: DirectoryIdentity, name: string) {
  const snapshot = readFileSnapshot(root.path, join(records.path, name), false, 512 * 1024)!;
  try { return { snapshot, receipt: receiptSchema.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(snapshot.bytes))) }; }
  catch { fileReferenceGuard?.(); throw new Error(`파일 보존 기록을 읽을 수 없습니다. 계정 폴더의 원본을 확인하세요. 기록 파일: ${join(records.path, name)}`); }
}
function validateRebind(root: DirectoryIdentity, records: DirectoryIdentity, name: string, snapshot: FileReference, receipt: z.infer<typeof receiptSchema>, binary: string) {
  // Only a legacy receipt needs a pin. A current receipt already records the volume.
  if (receipt.version !== 1) return null;
  const path = join(records.path, name.replace('.json', '.rebind.json'));
  const saved = readFileSnapshot(root.path, path, true, 512 * 1024);
  if (!saved) return null;
  const pin = rebindSchema.parse(JSON.parse(saved.bytes.toString('utf8')));
  if (pin.destination !== receipt.destination || receipt.phase !== 'verified'
    || !sameDurableDirectory(root, pin.root, binary) || !sameDurableDirectory(records, pin.records, binary)
    || !sameDurableFile(snapshot, pin.receipt, binary) || !!receipt.previous !== !!pin.retained) throw changed();
  if (receipt.previous && pin.retained) {
    const previous = readFileReference(root.path, join(root.path, receipt.retained));
    if (pin.retained.path !== receipt.retained || pin.retained.identity.ino !== receipt.previous.ino || pin.retained.identity.digest !== receipt.previous.digest
      || !sameDurableDirectory(directoryIdentity(join(root.path, dirname(receipt.retained))), pin.retained.parent, binary)
      || !previous || !sameDurableFile(previous, pin.retained.identity, binary)) throw changed();
  }
  return pin;
}
export function assertNoPendingPublications(rootPath: string, folder: string) {
  const root = directoryIdentity(rootPath), history = historyRecords(root); if (!history) return;
  for (const name of history.names) {
    const { receipt } = readReceipt(root, history.identity, name);
    if (receipt.destination.split('/')[0] === folder && receipt.phase !== 'verified' && receipt.phase !== 'aborted') throw new Error('이 대화 또는 설정의 이전 저장이 중단됐거나 충돌했습니다. 계정 폴더의 보존 원본을 확인하고 원래 계정이나 새 계정에서 다시 시작하세요.');
  }
}
export function verifiedConfigPublication(file: FileSnapshot, entry?: string) {
  if (file.relative !== 'settings.json' && file.relative !== 'config.toml') return;
  const binary = publicationBinary(entry), history = settledRecords(file.root, new Set([file.relative]), entry, binary);
  if (!history) return;
  for (const name of history.names) {
    const { receipt } = readReceipt(file.root, history.identity, name);
    if (receipt.phase !== 'verified' || receipt.destination !== file.relative || receipt.version !== 2 ||
      !sameDurableFile(file, receipt.incoming, binary)) continue;
    const expectedBackup = settingsBackup(file.relative, name);
    if (receipt.retained !== expectedBackup) throw changed();
    const deleted = originalDeleted(file.root, receipt, name);
    const previous = readFileSnapshot(file.root.path, join(file.root.path, expectedBackup), true, file.maxBytes);
    if (!deleted && (receipt.previous ? !previous || !sameDurableFile(previous, receipt.previous, binary) : previous !== null)) throw changed();
    assertPublicationHistory(file.root.path, join(file.root.path, file.relative), entry, binary);
    if (!unchangedSnapshot(file)) throw changed();
    return { previous: deleted ? undefined : previous, before: receipt.previous?.digest ?? null };
  }
}
// The settings file as something other than this app last wrote it, or null when the app created it.
export function beforeOwnPublications(file: FileSnapshot, entry?: string): FileSnapshot | null {
  const binary = publicationBinary(entry), history = settledRecords(file.root, new Set([file.relative]), entry, binary);
  if (!history) return file;
  const receipts = history.names.flatMap(name => {
    const { receipt } = readReceipt(file.root, history.identity, name);
    return receipt.version === 2 && receipt.phase === 'verified' && receipt.destination === file.relative ? [receipt] : [];
  });
  for (let current = file;;) {
    const at = receipts.findIndex(receipt => sameDurableFile(current, receipt.incoming, binary));
    if (at < 0) return current;
    const [{ previous, retained }] = receipts.splice(at, 1);
    if (!previous) return null;
    const backup = readFileSnapshot(file.root.path, join(file.root.path, retained), true, file.maxBytes);
    if (!backup || !sameDurableFile(backup, previous, binary)) return current;
    current = backup;
  }
}

export function readProfileConfiguration(root: string, filename: string, entry: string | undefined, maxBytes: number | undefined, protectRepair: (repair: () => void) => void) {
  const path = join(root, filename);
  const file = readFileSnapshot(root, path, true, maxBytes);
  if (!file || file.relative !== 'settings.json' || file.size !== 0) return file;
  const publication = verifiedConfigPublication(file, entry);
  if (!publication || publication.previous !== null) return file;
  protectRepair(() => {
    if (verifiedConfigPublication(file, entry)?.previous !== null) throw changed();
    const current = lstatSync(path, { bigint: true });
    if (!matchesFileStat(file, current)) throw changed();
    moveWorkspaceEntry(file.root, file.root, file.relative, current, entry, false, `.swapdesk-empty-settings-${randomUUID()}`);
  });
  return readFileSnapshot(root, path, true, maxBytes);
}

type ReceiptInfo = { snapshot: FileReference; receipt: z.infer<typeof receiptSchema> };
type IndexedReceipt = ReceiptInfo & { stamp: BigIntStats; reusable: boolean; retained?: { stamp: BigIntStats; reference: FileReference } };
type HistoryIndex = { key: string; entries: Map<string, IndexedReceipt>; destinations: Map<string, Set<string>> };
const historyIndexes = new Map<string, HistoryIndex>();
const historyIndexLimit = 8;

function regularStamp(root: DirectoryIdentity, path: string) {
  fileReferenceGuard?.();
  const canonical = join(root.path, relativePath(root.path, path));
  const stat = lstatSync(canonical, { bigint: true });
  if (!stat.isFile() || realpathSync(canonical) !== canonical) throw changed();
  return stat;
}
function outsideChangeTick(stamp: BigIntStats, checkedAt: number) {
  // A second edit on a coarse filesystem can share the timestamp of a just-read file.
  const tick = stamp.ctimeNs % 1_000_000n === 0n ? 2_000_000_000n : 1_000_000n;
  return stamp.ctimeNs + tick < BigInt(checkedAt) * 1_000_000n;
}
function sameStamp(a: BigIntStats, b: BigIntStats) {
  return stable(a, b) && a.birthtimeNs === b.birthtimeNs;
}
function publicationReceipts(root: DirectoryIdentity, history: NonNullable<ReturnType<typeof historyRecords>>, destinations?: Set<string>, batch?: Set<string>) {
  const key = JSON.stringify([root.dev, root.ino, history.identity.dev, history.identity.ino]);
  let index = historyIndexes.get(root.path);
  if (index?.key !== key) index = { key, entries: new Map(), destinations: new Map() };
  historyIndexes.delete(root.path);
  historyIndexes.set(root.path, index);
  // A sequential profile scan must not evict every hit in the next pass.
  // Keep the first histories for this pass and leave one slot for later roots.
  if (batch && batch.size < historyIndexLimit - 1) batch.add(root.path);
  if (historyIndexes.size > historyIndexLimit) {
    const paths = [...historyIndexes.keys()];
    historyIndexes.delete(paths.find(path => !batch?.has(path)) ?? paths[0]);
  }

  const currentNames = new Set(history.names);
  const forget = (name: string, item: IndexedReceipt) => {
    index.entries.delete(name);
    const names = index.destinations.get(item.receipt.destination)!;
    names.delete(name);
    if (!names.size) index.destinations.delete(item.receipt.destination);
  };
  for (const [name, item] of index.entries) if (!currentNames.has(name)) forget(name, item);
  for (const name of currentNames) {
    const path = join(history.identity.path, name), checkedAt = Date.now(), stamp = regularStamp(root, path);
    const previous = index.entries.get(name);
    if (previous?.reusable && sameStamp(previous.stamp, stamp) && outsideChangeTick(stamp, checkedAt)) continue;
    const { snapshot, receipt } = readReceipt(root, history.identity, name);
    if (!sameStamp(stamp, regularStamp(root, path))) throw changed();
    if (previous) forget(name, previous);
    const { bytes: _bytes, ...reference } = snapshot;
    index.entries.set(name, { stamp, reusable: outsideChangeTick(stamp, checkedAt), snapshot: reference, receipt });
    let group = index.destinations.get(receipt.destination);
    if (!group) index.destinations.set(receipt.destination, group = new Set());
    group.add(name);
  }
  if (!destinations) return index.entries;
  const selected = new Map<string, IndexedReceipt>();
  for (const path of destinations) for (const name of index.destinations.get(path) ?? []) selected.set(name, index.entries.get(name)!);
  return selected;
}

function checkedBackup(root: DirectoryIdentity, item: IndexedReceipt) {
  const path = join(root.path, item.receipt.retained), checkedAt = Date.now(), stamp = regularStamp(root, path);
  if (item.retained && outsideChangeTick(stamp, checkedAt) && sameStamp(item.retained.stamp, stamp)) return item.retained.reference;
  const reference = readFileReference(root.path, path)!;
  if (!sameStamp(stamp, regularStamp(root, path))) throw changed();
  item.retained = outsideChangeTick(stamp, checkedAt) ? { stamp, reference } : undefined;
  return reference;
}

const settingsBackup = (destination: string, name: string) => `${destination}.swapdesk-backup-${basename(name, '.json')}`;
// People delete the settings originals this app leaves next to the file. Nothing is left to compare
// then, and the settings themselves are complete. A transcript original must still exist.
const originalDeleted = (root: DirectoryIdentity, receipt: z.infer<typeof receiptSchema>, name: string) => !!receipt.previous &&
  receipt.retained === settingsBackup(receipt.destination, name) && !lstatSync(join(root.path, receipt.retained), { throwIfNoEntry: false });
// A crash or a full disk can stop a settings save halfway. Unlike a transcript, no conversation
// job owns it, so the next use of the file settles it.
function settledRecords(root: DirectoryIdentity, destinations: Set<string>, entry: string | undefined, binary: string) {
  const history = historyRecords(root); if (!history) return null;
  const stopped = [...publicationReceipts(root, history, destinations)].filter(([name, { receipt }]) =>
    receipt.phase !== 'verified' && receipt.phase !== 'aborted' && receipt.retained === settingsBackup(receipt.destination, name));
  for (const [name, { receipt }] of stopped) reconcilePublication(root.path, basename(name, '.json'), receipt.destination, undefined, entry, binary);
  return stopped.length ? historyRecords(root) : history;
}
export function assertPublicationHistory(rootPath: string, destination: string | string[], entry?: string, binary = publicationBinary(entry)) {
  const root = directoryIdentity(rootPath);
  const paths = new Set((Array.isArray(destination) ? destination : [destination]).map(path => relativePath(rootPath, path, root.path)));
  const history = settledRecords(root, paths, entry, binary); if (!history) return;
  const indexed = publicationReceipts(root, history, paths), retained: FileReference[] = [];
  const parents = new Map<string, string>();
  for (const [name, item] of indexed) {
    const { snapshot, receipt } = item, rel = receipt.destination;
    if (!paths.has(rel) || receipt.phase === 'aborted') continue;
    if (receipt.phase !== 'verified') throw new Error('이 대화 또는 설정의 이전 저장이 중단됐거나 충돌했습니다. 계정 폴더의 보존 원본을 확인하고 원래 계정이나 새 계정에서 다시 시작하세요.');
    if (originalDeleted(root, receipt, name)) continue;
    const pin = validateRebind(root, history.identity, name, snapshot, receipt, binary);
    if (receipt.previous) {
      // Always verify the retained transcript bytes, even when its receipt is unchanged.
      const previous = rel.endsWith('.jsonl') ? readFileReference(root.path, join(root.path, receipt.retained)) : checkedBackup(root, item);
      if (previous && paths.size > 1) retained.push(previous);
      let valid = !!previous && previous.ino === receipt.previous.ino && previous.digest === receipt.previous.digest;
      if (valid && previous) {
        if (receipt.version === 2) {
          const parent = directoryIdentity(join(root.path, dirname(previous.relative)));
          const identity = JSON.stringify([parent.path, parent.dev, parent.ino]);
          let volume = parents.get(identity);
          if (!volume) { volume = publicationVolume(parent, binary); parents.set(identity, volume); }
          valid = volume === receipt.previous.volume;
        } else if (pin?.retained) valid = sameDurableFile(previous, pin.retained.identity, binary);
        else valid = previous.dev === receipt.previous.dev;
      }
      if (!valid && previous?.digest === receipt.previous.digest) throw new Error('보존된 원본의 내용은 같지만 파일이 바뀌었습니다. 직접 복원한 폴더라면 계정 상세에서 ‘계정 폴더 다시 연결’을 열어 확인하세요.');
      if (!valid) throw new Error('보존된 원본에 다른 CLI가 내용을 추가했습니다. 두 기록을 확인하고 원래 계정이나 새 계정을 선택하세요.');
    }
  }
  if (paths.size > 1) {
    // A helper call for one ancestor can overlap a new publication for another.
    // Verify the entire selection again before releasing this batch.
    const current = historyRecords(root);
    if (!current || current.identity.dev !== history.identity.dev || current.identity.ino !== history.identity.ino) throw changed();
    const confirmed = publicationReceipts(root, current, paths);
    if (confirmed.size !== indexed.size) throw changed();
    for (const [name, item] of confirmed) {
      const initial = indexed.get(name);
      if (!initial || !sameStamp(item.stamp, initial.stamp) || !matches(item.snapshot, initial.snapshot)) throw changed();
    }
    assertResumeFiles(retained);
  }
  verifyDirectory(history.identity);
  verifyDirectory(root);
}
export function rebindLegacyProfilePublications(rootPath: string, anchor: (sourceDev: string) => { volume: string; verify: () => void } | null, entry?: string, binary = publicationBinary(entry), batch?: Set<string>) {
  const root = directoryIdentity(rootPath), history = historyRecords(root);
  if (!history) return;
  const pending: { name: string; bytes: Buffer; head: FileReference; guards: FileReference[]; verify: () => void }[] = [];
  const anchors = new Map<string, ReturnType<typeof anchor>>();
  const owned = (path: string) => {
    const stat = lstatSync(path);
    if (stat.uid !== process.getuid?.() || (stat.mode & 0o022) !== 0 || stat.isFile() && stat.nlink !== 1) throw changed();
  };
  for (const [name, { snapshot, receipt }] of publicationReceipts(root, history, undefined, batch)) {
    if (receipt.version !== 1 || receipt.phase !== 'verified' || !receipt.previous || receipt.previous.dev === root.dev
      || !(receipt.destination.endsWith('.jsonl') || ['settings.json', 'config.toml'].includes(receipt.destination))) continue;
    // A shared workspace replaces the folder with a link after moving its history out; these pins no longer describe files here.
    const folder = receipt.destination.includes('/') ? lstatSync(join(root.path, receipt.destination.split('/')[0]), { throwIfNoEntry: false }) : undefined;
    if (receipt.destination.includes('/') && !folder?.isDirectory()) continue;
    if (validateRebind(root, history.identity, name, snapshot, receipt, binary)) continue;
    if (!anchors.has(receipt.previous.dev)) anchors.set(receipt.previous.dev, anchor(receipt.previous.dev));
    const proof = anchors.get(receipt.previous.dev);
    if (!proof) continue;
    proof.verify();
    if (publicationVolume(root, binary) !== proof.volume || receipt.incoming.dev !== receipt.previous.dev) throw changed();
    owned(root.path); owned(history.identity.path); owned(join(root.path, snapshot.relative));
    const retained = readFileReference(root.path, join(root.path, receipt.retained));
    if (!retained || retained.ino !== receipt.previous.ino || retained.digest !== receipt.previous.digest) throw changed();
    const parent = directoryIdentity(join(root.path, dirname(receipt.retained)));
    owned(parent.path); owned(join(root.path, receipt.retained));
    if (publicationVolume(parent, binary) !== proof.volume) throw changed();
    const head = readFileReference(root.path, join(root.path, receipt.destination));
    if (!head) throw changed();
    const pin = { version: 1, destination: receipt.destination, receipt: durableFile(snapshot, binary), root: durableDirectory(root, binary), records: durableDirectory(history.identity, binary),
      retained: { path: receipt.retained, parent: durableDirectory(parent, binary), identity: durableFile(retained, binary) }, adopted: durableFile(head, binary) };
    pending.push({ name, bytes: Buffer.from(JSON.stringify(pin) + '\n'), head, guards: [snapshot, retained], verify: proof.verify });
  }
  for (const pin of pending) {
    pin.verify(); verifyDirectory(root); verifyDirectory(history.identity);
    if (!unchangedSnapshot(pin.head) || pin.guards.some(guard => !unchangedSnapshot(guard))) throw changed();
  }
  for (const pin of pending) {
    pin.verify();
    invoke(binary, ['pin', root.path, root.dev, root.ino, pin.head.relative, pin.head.dev, pin.head.ino, pin.head.digest, digest(pin.bytes), basename(pin.name, '.json'), pin.head.relative.endsWith('.jsonl') ? 'transcript' : 'config',
      ...pin.guards.flatMap(guard => [guard.root.path, guard.root.dev, guard.root.ino, guard.relative, guard.dev, guard.ino, guard.digest])], pin.bytes);
    pin.verify();
  }
  for (const destination of new Set(pending.map(pin => pin.head.relative))) assertPublicationHistory(root.requested, join(root.requested, destination), entry, binary);
}
export type ProfileRegistryPublicationProof = { snapshot: FileSnapshot; guards: FileReference[]; revision: string };
export function authenticateProfileRegistryPublicationHistory(snapshot: FileSnapshot, anchor: { sourceDev: string; volume: string }, entry?: string, binary = publicationBinary(entry)): ProfileRegistryPublicationProof {
  if (snapshot.relative !== 'profile-roots.json' || snapshot.size !== snapshot.bytes.length || digest(snapshot.bytes) !== snapshot.digest || !unchangedSnapshot(snapshot)
    || !identityFields.dev.safeParse(anchor.sourceDev).success || !volumeSchema.safeParse(anchor.volume).success) throw changed();
  const root = directoryIdentity(snapshot.root.requested), history = historyRecords(root);
  if (!history) throw changed();
  const directories = new Map<string, DirectoryIdentity>();
  const ownedDirectory = (directory: DirectoryIdentity) => {
    verifyDirectory(directory);
    const current = lstatSync(directory.path, { bigint: true });
    if (current.uid !== BigInt(process.getuid?.() ?? -1) || (current.mode & 0o022n) !== 0n || publicationVolume(directory, binary) !== anchor.volume) throw changed();
    verifyDirectory(directory); directories.set(directory.path, directory);
  };
  const ownedFile = (file: FileReference, pin = false) => {
    const current = lstatSync(join(file.root.path, file.relative), { bigint: true });
    if (!current.isFile() || String(current.dev) !== file.dev || String(current.ino) !== file.ino || current.uid !== BigInt(process.getuid?.() ?? -1)
      || current.nlink !== 1n || (current.mode & 0o022n) !== 0n || pin && (current.mode & 0o777n) !== 0o600n) throw changed();
    ownedDirectory(directoryIdentity(join(file.root.path, dirname(file.relative))));
  };
  ownedDirectory(root); ownedDirectory(history.identity); ownedFile(snapshot);
  const guards: FileReference[] = [];
  const nodes = history.names.map(name => ({ name, ...readReceipt(root, history.identity, name) }))
    .filter(node => node.receipt.destination === snapshot.relative && node.receipt.phase !== 'aborted');
  if (!nodes.length) throw changed();
  const incoming = new Map<string, typeof nodes[number]>();
  const key = (identity: { ino: string; digest: string }) => `${identity.ino}:${identity.digest}`;
  let sourceAnchored = false;
  for (const node of nodes) {
    const { name, receipt, snapshot: record } = node;
    if (receipt.phase !== 'verified' || receipt.retained !== `profile-roots.json.swapdesk-backup-${basename(name, '.json')}`) throw changed();
    ownedFile(record); guards.push(record);
    if (receipt.version === 1) {
      if (receipt.previous && receipt.previous.dev !== receipt.incoming.dev) throw changed();
    } else if ([receipt.incoming, ...(receipt.previous ? [receipt.previous] : [])].some(identity => identity.volume !== anchor.volume)) throw changed();
    sourceAnchored ||= receipt.incoming.dev === anchor.sourceDev;
    const pinPath = join(history.identity.path, name.replace('.json', '.rebind.json'));
    const pin = readFileSnapshot(root.path, pinPath, true, 512 * 1024);
    if (pin) {
      ownedFile(pin, true);
      if (!validateRebind(root, history.identity, name, record, receipt, binary)) throw changed();
      guards.push(pin);
    }
    if (receipt.previous) {
      const previous = readFileReference(root.path, join(root.path, receipt.retained));
      if (!previous || previous.ino !== receipt.previous.ino || previous.digest !== receipt.previous.digest) throw changed();
      ownedFile(previous); guards.push(previous);
    } else if (existsSync(join(root.path, receipt.retained))) throw changed();
    const incomingKey = key(receipt.incoming);
    if (incoming.has(incomingKey)) throw changed();
    incoming.set(incomingKey, node);
  }
  const consumed = new Set<string>();
  let current = incoming.get(key(snapshot));
  if (!current) throw changed();
  while (current) {
    if (consumed.has(current.name)) throw changed();
    consumed.add(current.name);
    if (!current.receipt.previous) break;
    const previous = incoming.get(key(current.receipt.previous));
    if (!previous) throw changed();
    current = previous;
  }
  if (!sourceAnchored || consumed.size !== nodes.length) throw changed();
  for (const directory of directories.values()) verifyDirectory(directory);
  const references = [snapshot, ...guards];
  if (references.some(guard => !unchangedSnapshot(guard)) || history.names.join('\n') !== historyRecords(root)?.names.join('\n')) throw changed();
  const revision = digest(Buffer.from(JSON.stringify({ anchor, directories: [...directories.values()], guards: references.map(({ root: owner, relative, dev, ino, digest: hash, size }) => ({ root: owner, relative, dev, ino, digest: hash, size })) })));
  return { snapshot, guards, revision };
}
export function rebindProfileRegistryPublicationHistory(snapshot: FileSnapshot, entry?: string, binary = publicationBinary(entry), check?: () => void) {
  check?.();
  if (snapshot.relative !== 'profile-roots.json' || !unchangedSnapshot(snapshot)) throw changed();
  const root = directoryIdentity(snapshot.root.requested), history = settledRecords(root, new Set([snapshot.relative]), entry, binary);
  if (!history) return;
  const observations = history.names.map(name => ({ name, ...readReceipt(root, history.identity, name) }));
  const pending: { name: string; bytes: Buffer; guards: FileReference[] }[] = [];
  for (const { name, snapshot: record, receipt } of observations) {
    if (receipt.destination !== 'profile-roots.json' || receipt.phase === 'aborted') continue;
    if (receipt.phase !== 'verified') throw changed();
    if (originalDeleted(root, receipt, name)) continue;
    if (receipt.version === 2) {
      if (receipt.previous) {
        const previous = readFileReference(root.path, join(root.path, receipt.retained));
        if (!previous || !sameDurableFile(previous, receipt.previous, binary)) throw changed();
      }
      continue;
    }
    if (validateRebind(root, history.identity, name, record, receipt, binary)) continue;
    const previous = receipt.previous ? readFileReference(root.path, join(root.path, receipt.retained)) : null;
    if (receipt.previous && (!previous || previous.ino !== receipt.previous.ino || previous.digest !== receipt.previous.digest)) throw changed();
    const incomingExists = snapshot.ino === receipt.incoming.ino && snapshot.digest === receipt.incoming.digest
      || observations.some(other => other.receipt.destination === receipt.destination && other.receipt.phase === 'verified' && other.receipt.previous?.ino === receipt.incoming.ino && other.receipt.previous.digest === receipt.incoming.digest);
    if (!incomingExists) throw changed();
    const pin = { version: 1, destination: 'profile-roots.json', receipt: durableFile(record, binary), root: durableDirectory(root, binary), records: durableDirectory(history.identity, binary),
      retained: previous ? { path: receipt.retained, parent: durableDirectory(directoryIdentity(join(root.path, dirname(receipt.retained))), binary), identity: durableFile(previous, binary) } : null,
      adopted: durableFile(snapshot, binary) };
    pending.push({ name, bytes: Buffer.from(JSON.stringify(pin) + '\n'), guards: [record, ...(previous ? [previous] : [])] });
  }
  verifyDirectory(history.identity);
  if (!unchangedSnapshot(snapshot) || pending.some(pin => pin.guards.some(guard => !unchangedSnapshot(guard)))) throw changed();
  for (const pin of pending) {
    check?.();
    invoke(binary, ['pin', root.path, root.dev, root.ino, snapshot.relative, snapshot.dev, snapshot.ino, snapshot.digest, digest(pin.bytes), basename(pin.name, '.json'), 'config',
      ...pin.guards.flatMap(guard => [guard.root.path, guard.root.dev, guard.root.ino, guard.relative, guard.dev, guard.ino, guard.digest])], pin.bytes);
    check?.();
  }
  check?.();
  if (!unchangedSnapshot(snapshot)) throw changed();
  verifyDirectory(history.identity);
  assertPublicationHistory(root.requested, join(root.requested, snapshot.relative), entry, binary);
}
// A restored backup keeps every byte but gives each file a new identity. An approved
// recovery adopts it only while the retained original still has its recorded digest.
// Changed originals and unfinished records keep blocking their own destination.
export async function rebindRestoredPublications(rootPath: string, entry?: string, binary = publicationBinary(entry)) {
  const root = directoryIdentity(rootPath), history = historyRecords(root);
  if (!history) return;
  type Identity = z.infer<typeof identitySchema> & { volume?: string };
  const key = ({ ino, digest }: Identity) => `${ino}:${digest}`;
  const moved = (saved: Identity, current: Identity) => saved.ino !== current.ino || (saved.volume ? saved.volume !== current.volume : saved.dev !== current.dev);
  const adopted = new Map<string, Required<Identity>>(), heads = new Map<string, FileReference | null>(), volumes = new Map<string, string>();
  const adopt = (saved: Identity, file: FileReference | null) => {
    if (file?.digest !== saved.digest) return;
    let volume = volumes.get(file.dev);
    if (!volume) volumes.set(file.dev, volume = publicationVolume(directoryIdentity(dirname(join(file.root.path, file.relative))), binary));
    adopted.set(key(saved), { dev: file.dev, ino: file.ino, digest: file.digest, volume });
  };
  const receipts = [...publicationReceipts(root, history)].filter(([, { receipt }]) => receipt.phase === 'verified' &&
    // A shared workspace replaces the folder with a link after moving its history out.
    (!receipt.destination.includes('/') || lstatSync(join(root.path, receipt.destination.split('/')[0]), { throwIfNoEntry: false })?.isDirectory()));
  for (const [, { receipt }] of receipts) {
    if (!heads.has(receipt.destination)) heads.set(receipt.destination, readFileReference(root.path, join(root.path, receipt.destination), true));
    adopt(receipt.incoming, heads.get(receipt.destination)!);
    if (receipt.previous) adopt(receipt.previous, readFileReference(root.path, join(root.path, receipt.retained), true));
    await nextTurn();
  }
  for (const [name, { receipt, snapshot }] of receipts) {
    const previous = receipt.previous && adopted.get(key(receipt.previous)), incoming = adopted.get(key(receipt.incoming));
    if (previous === undefined || !(previous && moved(receipt.previous!, previous)) && !(incoming && moved(receipt.incoming, incoming))) continue;
    const volume = 'volume' in receipt.incoming ? receipt.incoming.volume : publicationVolume(root, binary);
    const next = receiptSchema.parse({ ...receipt, version: 2, previous, incoming: incoming ?? { ...receipt.incoming, volume } });
    const bytes = Buffer.from(JSON.stringify(next) + '\n');
    verifyDirectory(root); verifyDirectory(history.identity);
    invoke(binary, ['record', root.path, root.dev, root.ino, receipt.destination, snapshot.dev, snapshot.ino, snapshot.digest, digest(bytes), basename(name, '.json'), 'transcript'], bytes);
    await nextTurn();
  }
  verifyDirectory(root);
}
export function invalidatePublication(rootPath: string, receiptPath: string, entry?: string, binary = publicationBinary(entry)) {
  // Cancellation must not prevent recording a conflict after a completed swap.
  const check = fileReferenceGuard; fileReferenceGuard = undefined;
  try {
    const root = directoryIdentity(rootPath);
    const snapshot = readFileSnapshot(root.path, receiptPath)!;
    const record = receiptSchema.parse(JSON.parse(snapshot.bytes.toString('utf8')));
    const bytes = Buffer.from(JSON.stringify({ ...record, phase: 'conflict' }) + '\n');
    const id = basename(receiptPath, '.json');
    invoke(binary, ['record', snapshot.root.path, snapshot.root.dev, snapshot.root.ino, record.destination, snapshot.dev, snapshot.ino, snapshot.digest, digest(bytes), id, 'transcript'], bytes);
  } finally { fileReferenceGuard = check; }
}
export function reconcilePublication(rootPath: string, id: string, destination: string, incomingSize?: number, entry?: string, binary = publicationBinary(entry)) {
  const root = directoryIdentity(rootPath), records = historyRecords(root);
  if (!records) return;
  const name = `${id}.json`;
  if (!records.names.includes(name)) return;
  const { snapshot, receipt } = readReceipt(root, records.identity, name);
  if (receipt.destination !== relativePath(root.path, join(root.path, destination), root.path)) throw changed();
  if (receipt.phase === 'aborted') return;
  const current = readFileReference(root.path, join(root.path, receipt.destination), true);
  const retained = readFileReference(root.path, join(root.path, receipt.retained), true);
  const matchesIdentity = (file: FileReference | null, identity: z.infer<typeof identitySchema>) => !!file && file.ino === identity.ino && (receipt.version === 2 && 'volume' in identity ? durableFile(file, binary).volume === identity.volume : file.dev === identity.dev);
  const exact = (file: FileReference | null, identity: z.infer<typeof identitySchema>) => matchesIdentity(file, identity) && file!.digest === identity.digest;
  const incoming = matchesIdentity(current, receipt.incoming) && (current!.digest === receipt.incoming.digest || incomingSize !== undefined && fileReferenceExtends(current!, { ...current!, size: incomingSize, digest: receipt.incoming.digest }));
  const before = receipt.previous ? exact(current, receipt.previous) : current === null;
  // The CLI can replace its settings right after a stopped save. Their preserved file still tells
  // the result: it holds the new contents before the swap and the previous contents after it.
  const settings = receipt.retained === settingsBackup(receipt.destination, name);
  const published = settings ? retained ? !!receipt.previous && exact(retained, receipt.previous) : !before
    : incoming && (receipt.previous ? exact(retained, receipt.previous) : retained === null);
  const untouched = settings ? retained ? exact(retained, receipt.incoming) : before
    : before && (retained === null || exact(retained, receipt.incoming));
  if (!published && !untouched && settings) throw new Error(`끊긴 설정 저장의 보존 파일이 바뀌어 자동으로 정리할 수 없습니다. 필요한 내용을 옮긴 뒤 보존 파일을 지우면 현재 설정으로 계속합니다. 현재 설정: ${join(root.path, receipt.destination)} · 보존 파일: ${join(root.path, receipt.retained)}`);
  if (!published && !untouched) throw new Error(`대화의 현재 기록과 보존 원본이 서로 달라 자동으로 복구할 수 없습니다. 현재 기록: ${join(root.path, receipt.destination)} · 보존 원본: ${join(root.path, receipt.retained)}`);
  const guards = [snapshot, ...(current ? [current] : []), ...(retained ? [retained] : [])];
  if (guards.some(guard => !unchangedSnapshot(guard))) throw changed();
  const phase = published ? 'verified' : 'aborted';
  if (receipt.phase === phase) return;
  const bytes = Buffer.from(JSON.stringify({ ...receipt, phase }) + '\n');
  try {
    invoke(binary, ['record', root.path, root.dev, root.ino, receipt.destination, snapshot.dev, snapshot.ino, snapshot.digest, digest(bytes), id, 'transcript',
      ...guards.slice(1).flatMap(guard => [guard.root.path, guard.root.dev, guard.root.ino, guard.relative, guard.dev, guard.ino, guard.digest])], bytes);
    if (guards.slice(1).some(guard => !unchangedSnapshot(guard))) throw changed();
  } catch (error) {
    try { invalidatePublication(rootPath, join(records.identity.path, name), entry, binary); } catch { /* Retain the failed recovery for the next inspection. */ }
    throw error;
  }
}
// A synchronous resume can publish several transcripts in the same folder.
const inspectedDraftFolders = new Set<string>();
export function prepareFilePublication(rootPath: string, destination: string, input: PublicationInput, previous: FileReference | null, guards: FileReference[] = [], entry?: string, kind: 'transcript' | 'config' | 'skill-executable' = 'transcript', binary = publicationBinary(entry)) {
  const root = directoryIdentity(rootPath), rel = relativePath(rootPath, destination, root.path), transaction = randomUUID();
  const incoming = Buffer.isBuffer(input) ? digest(input) : input.digest, size = Buffer.isBuffer(input) ? input.length : input.size;
  if (previous && (previous.root.dev !== root.dev || previous.root.ino !== root.ino || previous.relative !== rel)) throw changed();
  if (!Buffer.isBuffer(input) && !guards.some(guard => matches(guard, input))) {
    const sameDestination = input.root.path === root.path && input.relative === rel;
    if (sameDestination) { if (!previous || !matches(previous, input)) throw changed(); }
    else guards = [...guards, input];
  }
  assertPublicationHistory(rootPath, destination, entry, binary);
  const args = (action: string) => [action, root.path, root.dev, root.ino, rel, previous?.dev ?? '-', previous?.ino ?? '-', previous?.digest ?? '-', incoming, transaction, kind, ...guards.flatMap(guard => [guard.root.path, guard.root.dev, guard.root.ino, guard.relative, guard.dev, guard.ino, guard.digest])];
  invoke(binary, args('probe'));
  return { transaction: { id: transaction, destination: rel, incomingSize: size }, publish(onSaved?: (saved: FileReference) => void) {
    verifyDirectory(root);
    if (kind === 'transcript' && !transport) {
      const path = dirname(join(root.path, rel));
      if (lstatSync(path, { throwIfNoEntry: false })) {
        const parent = directoryIdentity(path);
        if (parent.path !== path) throw changed();
        const key = JSON.stringify([path, parent.dev, parent.ino]);
        if (!inspectedDraftFolders.has(key)) {
          cleanPinnedStagingFiles(path, undefined, 'stage', () => { verifyDirectory(root); verifyDirectory(parent); });
          if (!inspectedDraftFolders.size) setImmediate(() => inspectedDraftFolders.clear()).unref();
          inspectedDraftFolders.add(key);
        }
      }
    }
    if (guards.some(guard => !unchangedSnapshot(guard)) || previous && !unchangedSnapshot(previous)) throw changed();
    if (previous?.size === size && previous.digest === incoming) return null;
    let result;
    try { result = invoke(binary, args('publish'), input); }
    catch (error) { if (kind === 'transcript' && !transport) inspectedDraftFolders.clear(); throw error; }
    const record = result.receipt ? join(root.path, '.swapdesk-publications', result.receipt) : null;
    try {
      verifyDirectory(root); assertPublicationHistory(rootPath, destination, entry, binary);
      if (guards.some(guard => !unchangedSnapshot(guard))) throw changed();
      const saved = readFileReference(rootPath, destination);
      if (!saved || saved.size !== size || saved.digest !== incoming) throw changed();
      onSaved?.(saved);
      return record;
    } catch (error) {
      if (record) invalidatePublication(rootPath, record, entry, binary);
      throw error;
    }
  } };
}
