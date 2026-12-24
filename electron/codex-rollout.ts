import { constants, closeSync, fstatSync, lstatSync, openSync, readSync, readdirSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { Account } from '../shared/types';
import { createHash } from 'node:crypto';
import { assertConversationJobs } from './conversation-job-records';
import { assertPublicationHistory, directoryIdentity, linkedConversation, readFileReference, streamFileReference, verifyDirectory, type FileReference } from './file-publication';
import { CodexJsonlScanner } from './codex-jsonl';
import { duplicateConversation, unsavedConversation } from './jsonl-string';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export type CodexHistoryBase = { thread_id: string; end_ordinal_exclusive: number; end_byte_offset: number };
export type CodexRolloutMetadata = { id: string; paginated: boolean; base: CodexHistoryBase | null };
function rolloutMetadata(row: Record<string, any>, nativeId: string | null, physical: boolean): CodexRolloutMetadata {
  const payload = row.payload;
  if (!nativeId || !uuid.test(nativeId) || row.type !== 'session_meta' || !payload || typeof payload !== 'object' || Array.isArray(payload) || typeof payload.id !== 'string' || !uuid.test(payload.id) || !physical && payload.id.toLowerCase() !== nativeId.toLowerCase()) throw new Error('대화 파일과 세션 ID가 일치하지 않습니다.');
  const base = payload.history_base ?? null, paginated = payload.history_mode === 'paginated';
  if (base !== null && (typeof base !== 'object' || Array.isArray(base) || !paginated || typeof base.thread_id !== 'string' || !uuid.test(base.thread_id)
    || !Number.isSafeInteger(base.end_ordinal_exclusive) || base.end_ordinal_exclusive < 1
    || !Number.isSafeInteger(base.end_byte_offset) || base.end_byte_offset < 0)) throw new Error('대화의 원본 기록 참조가 올바르지 않습니다.');
  return { id: payload.id.toLowerCase(), base, paginated };
}

export type CodexHeaderReference = { size: number; digest: string };
export type CodexRolloutReference = { snapshot: FileReference; metadata: CodexRolloutMetadata; header: CodexHeaderReference; timestamp: string | null };
// The originator is unique to one work. Its project folder can move, but the recorded header never changes.
export type CodexExecution = { originator: string };
export function matchesCodexProject(recorded: string, saved: string) {
  try {
    const actual = realpathSync.native(recorded);
    // Older sessions kept the caller's case and Unicode spelling. Accept only
    // aliases resolved by this filesystem, never a redirected saved path.
    return actual === saved || realpathSync(saved) === saved && realpathSync.native(saved) === actual;
  } catch { return recorded === saved || undefined; }
}

// Retain only the last large, validated body's result. Header checks (including
// execution identity) and the complete file hash always run.
type ValidatedBody = { size: number; headerDigest: string; digest: string; timestamp: string | null };
let lastBody: ValidatedBody | undefined;
function rolloutScanner(nativeId: string | null, physical: boolean, execution?: CodexExecution, knownDigest?: string) {
  let candidate: ValidatedBody | undefined;
  const scanner = new CodexJsonlScanner(), head = new CodexJsonlScanner(), hash = createHash('sha256');
  let headerSize = 0, header: CodexHeaderReference | undefined, metadata: CodexRolloutMetadata | undefined;
  const push = (chunk: Buffer, fileSize: number) => {
    if (!header) {
      const end = chunk.indexOf(10), length = end < 0 ? chunk.length : end + 1;
      headerSize += length;
      const bytes = chunk.subarray(0, length); hash.update(bytes); head.push(bytes);
      if (end < 0) return;
      head.finish(); if (!head.firstRow) throw new Error(unsavedConversation);
      header = { size: headerSize, digest: hash.digest('hex') };
      metadata = rolloutMetadata(head.firstRow, nativeId, physical);
      if (execution) {
        const payload = head.firstRow.payload as Record<string, unknown>;
        if (payload.source !== 'cli' || payload.originator !== execution.originator) throw new Error('저장된 원본 대화와 현재 기록이 일치하지 않습니다.');
      }
      if (lastBody?.size === fileSize && lastBody.headerDigest === header.digest && (!knownDigest || knownDigest === lastBody.digest)) candidate = lastBody;
      chunk = chunk.subarray(length);
    }
    if (!candidate && chunk.length) scanner.push(chunk);
  };
  const finish = (snapshot: FileReference): CodexRolloutReference => {
    if (!header || !metadata) throw new Error(unsavedConversation);
    if (candidate && snapshot.digest === candidate.digest) return { snapshot, metadata, header, timestamp: candidate.timestamp };
    if (candidate) {
      // An equal-length branch with the same header still needs full validation.
      let skip = header.size;
      streamFileReference(snapshot, { push(chunk) {
        const offset = Math.min(skip, chunk.length); skip -= offset;
        if (offset < chunk.length) scanner.push(chunk.subarray(offset));
      } });
    }
    scanner.finish();
    const timestamp = scanner.timestamp;
    if (snapshot.size - header.size >= 1024 * 1024) lastBody = { size: snapshot.size, headerDigest: header.digest, digest: snapshot.digest, timestamp };
    return { snapshot, metadata, header, timestamp };
  };
  return { push, finish };
}

export function readCodexRolloutReference(profile: string, path: string, nativeId: string | null, physical = false, execution?: CodexExecution): CodexRolloutReference {
  const scanner = rolloutScanner(nativeId, physical, execution);
  return scanner.finish(readFileReference(profile, path, false, scanner)!);
}
export function validateCodexRolloutReference(snapshot: FileReference, nativeId: string | null, physical = false): CodexRolloutReference {
  const scanner = rolloutScanner(nativeId, physical, undefined, snapshot.digest);
  streamFileReference(snapshot, scanner); return scanner.finish(snapshot);
}

function inside(root: string, path: string) {
  const rel = relative(root, path);
  return rel !== '' && rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel);
}
function assertRolloutJobs(profile: string, path: string, logicalId: string) {
  assertConversationJobs(profile, logicalId); assertConversationJobs(profile, path);
  const physicalId = physicalRolloutId(path);
  if (physicalId && physicalId !== logicalId) assertConversationJobs(profile, physicalId);
}
export function physicalRolloutId(path: string) {
  return path.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i)?.[1].toLowerCase();
}
/** After going back to an earlier request, Codex continues the same conversation in `<conversation>_<rollout>.jsonl`. */
function continuedConversation(path: string) {
  return path.match(/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})_[0-9a-f-]{36}\.jsonl$/i)?.[1].toLowerCase();
}
/** The ID shared by the copies of this file. The files that a conversation continued from are not copies of it. */
export function rolloutCopyId(path: string, conversation: string) {
  return continuedConversation(path) === conversation ? physicalRolloutId(path)! : conversation;
}
/** Old sessions that were moved to another disk. Their names tell which conversations are there, and nothing opens the files. */
function linkedRollouts(link: string, linked: Map<string, string>, inspected: string) {
  const pending = [link], seen = new Set<string>();
  while (pending.length) {
    const directory = pending.pop()!;
    let names: string[];
    try {
      const real = realpathSync(directory);
      if (seen.has(real) || real === inspected || inside(inspected, real)) continue;
      seen.add(real); names = readdirSync(real);
    } catch { continue; /* A file, or a disk that is away. There is no conversation to continue either way. */ }
    for (const name of names) {
      const path = join(directory, name), id = physicalRolloutId(name);
      // Codex keeps its files in folders for the year, the month and the day.
      if (!id) { if (/^(?:\d{4}|\d\d)$/.test(name)) pending.push(path); continue; }
      for (const conversation of [id, continuedConversation(name)]) if (conversation) linked.set(conversation, path);
    }
  }
}
function rolloutIndex(profile: string, folder: string, compared?: ReadonlySet<string>) {
  const root = directoryIdentity(profile), actual = root.path;
  const found = new Map<string, string[]>(), invalid = new Set<string>(), latest = new Map<string, string>(), linked = new Map<string, string>();
  const pending = [join(profile, folder)], inspected = join(actual, folder);
  while (pending.length) {
    const directory = pending.pop()!;
    let stat;
    try { stat = lstatSync(directory); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') { verifyDirectory(root); continue; } throw error; }
    // A folder already connected to another compared profile is read there.
    if (stat.isSymbolicLink() && compared?.has(realpathSync(directory))) continue;
    const folder = stat.isDirectory() && !stat.isSymbolicLink() ? directoryIdentity(directory) : undefined;
    if (!folder || !inside(actual, folder.path)) throw new Error('대화 폴더가 계정 밖이나 링크를 가리킵니다. 원본 위치를 확인하세요.');
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name), id = physicalRolloutId(entry.name);
      if (!id && entry.isSymbolicLink()) { linkedRollouts(path, linked, inspected); continue; }
      if (id) {
        if (!entry.isFile()) invalid.add(id);
        else {
          const records = found.get(id);
          if (records) records.push(path);
          else found.set(id, [path]);
          // The IDs of these files start with their creation time.
          const conversation = continuedConversation(entry.name);
          if (conversation && id > (latest.get(conversation) ?? '')) latest.set(conversation, id);
        }
      }
      if (entry.isDirectory()) pending.push(path);
    }
    verifyDirectory(folder); verifyDirectory(root);
  }
  verifyDirectory(root);
  const find = (id: string) => {
    if (invalid.has(id)) throw new Error('대화 기록이 일반 파일이 아닙니다. 기존 기록은 변경하지 않았습니다.');
    const path = linked.get(id);
    if (path) throw linkedConversation(path);
    return found.get(id) ?? [];
  };
  return { find, latest };
}
export function codexRolloutLookup(profile: string, compared?: ReadonlySet<string>) {
  const active = rolloutIndex(profile, 'sessions', compared);
  let archived: ReturnType<typeof rolloutIndex> | undefined;
  return {
    find(id: string, includeArchived = false) {
      const paths = active.find(id);
      if (!includeArchived) return paths;
      archived ??= rolloutIndex(profile, 'archived_sessions', compared);
      return [...paths, ...archived.find(id)];
    },
    /** The newest file of a conversation that went back to an earlier request. */
    latest: (conversation: string) => active.latest.get(conversation),
  };
}
export function codexRollouts(profile: string, id: string, includeArchived = false) {
  return codexRolloutLookup(profile).find(id.toLowerCase(), includeArchived);
}

export function verifyCodexRolloutHeader(profile: string, path: string, expected: CodexHeaderReference, identity?: Pick<FileReference, 'dev' | 'ino'>) {
  const changed = () => new Error('대화의 원본 기록이 준비 중 변경됐습니다. 기존 CLI를 종료한 뒤 다시 실행하세요.');
  const root = directoryIdentity(profile);
  let rel = relative(root.requested, resolve(path));
  if (isAbsolute(rel) || rel.split('/').includes('..')) rel = relative(root.path, resolve(path));
  const canonical = join(root.path, rel);
  if (!inside(root.path, canonical) || realpathSync(path) !== canonical) throw changed();
  const before = lstatSync(path, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink() || identity && (String(before.dev) !== identity.dev || String(before.ino) !== identity.ino)) throw changed();
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const held = fstatSync(fd, { bigint: true });
    if (!held.isFile() || held.dev !== before.dev || held.ino !== before.ino) throw changed();
    const chunk = Buffer.alloc(Math.min(expected.size, 64 * 1024)), hash = createHash('sha256');
    for (let offset = 0; offset < expected.size;) {
      const count = readSync(fd, chunk, 0, Math.min(chunk.length, expected.size - offset), offset);
      if (!count) throw changed(); hash.update(chunk.subarray(0, count));
      offset += count;
    }
    if (hash.digest('hex') !== expected.digest) throw changed();
    const after = fstatSync(fd, { bigint: true }), entry = lstatSync(path, { bigint: true });
    if (!entry.isFile() || entry.isSymbolicLink() || entry.dev !== after.dev || entry.ino !== after.ino || held.dev !== after.dev || held.ino !== after.ino
      || held.size !== after.size || held.mtimeNs !== after.mtimeNs || held.ctimeNs !== after.ctimeNs || entry.size !== after.size || entry.mtimeNs !== after.mtimeNs || entry.ctimeNs !== after.ctimeNs || realpathSync(path) !== canonical) throw changed();
    verifyDirectory(root); return { dev: String(after.dev), ino: String(after.ino) };
  } finally { closeSync(fd); }
}

export function validateCodexTransfer(rollout: CodexRolloutReference, target: Pick<Account, 'directory'>, destination: string, previous: FileReference | null = null) {
  const { metadata, snapshot: source } = rollout, nativeId = metadata.id;
  assertRolloutJobs(source.root.requested, join(source.root.path, source.relative), metadata.id); assertRolloutJobs(target.directory, destination, metadata.id);
  if (previous && previous !== source) validateCodexRolloutReference(previous, nativeId);
  const records = codexRollouts(target.directory, rolloutCopyId(source.relative, metadata.id), true).filter(path => resolve(path) !== resolve(destination)).map(path => {
    assertRolloutJobs(target.directory, path, metadata.id); assertPublicationHistory(target.directory, path);
    return readCodexRolloutReference(target.directory, path, nativeId).snapshot;
  });
  if (records.length) throw duplicateConversation([source, ...records].map(({ root, relative }) => join(root.path, relative)));
  return records;
}
