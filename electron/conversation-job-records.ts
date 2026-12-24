import { createHash, randomUUID } from 'node:crypto';
import { conversationId } from '../shared/conversation-id';
import { workspaceCopySidesSchema } from '../shared/workspace-copy';
import { workspaceGoalSidesSchema } from '../shared/workspace-goal';
import { cleanConversationStaging } from './conversation-staging';
import { existsSync, mkdirSync, readdirSync, lstatSync, unlinkSync, type BigIntStats } from 'node:fs';
import { join, relative, isAbsolute, dirname } from 'node:path';
import * as z from 'zod';
import { directoryIdentity, isFinderMetadata, unknownRecord, verifyDirectory, fileStamp, matchesFileStat, readFileSnapshot, invalidatePublication, reconcilePublication, publicationVolume, publicationBinary, type DirectoryIdentity } from './file-publication';
import { StateFileWriter, StatePublicationError } from './state-file';
import { processBirth } from './external-sessions';
import { safeError } from './runtime';
import { inspectLegacyProfileVolumeRecovery, terminalFilesBinary } from './integration-files';

export const rootSchema = z.object({ requested: z.string().max(4096), path: z.string().max(4096), dev: z.string().regex(/^\d+$/), ino: z.string().regex(/^\d+$/) }).strict();
export const bindingSchema = z.object({ version: z.literal(1), executionId: z.string().uuid(), originator: z.string().max(128), status: z.enum(['pending', 'verified', 'blocked']), invalid: z.literal(true).optional(), error: z.string().max(4096).optional() }).strict();
export const profileSchema = z.object({ id: z.string().uuid(), provider: z.enum(['claude', 'codex']), name: z.string().optional(), directory: z.string().max(4096), root: rootSchema }).strict();
export const sessionSchema = z.object({ originalRoot: rootSchema.optional(), id: z.string().uuid(), accountId: z.string().uuid(), provider: z.enum(['claude', 'codex']), kind: z.enum(['work', 'login']), cwd: z.string().max(4096), nativeId: conversationId.nullable(), transcript: z.string().max(4096).nullable(), hasInput: z.boolean().optional(), codexBinding: bindingSchema.optional() }).strict();
const workspaceCheck = z.object({ path: z.string().min(1).max(4096), target: z.string().min(1).max(4096), revision: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
const workspaceChoice = z.object({ path: z.string().min(1).max(4096), use: z.enum(['original','shared']).optional(), revision: z.string().regex(/^[a-f0-9]{64}$/), settled: z.string().regex(/^[a-f0-9]{64}$/).optional() }).strict();
const workspaceConflict = workspaceChoice.omit({ use: true }).extend({ kind: z.enum(['file','transcript','goal']).optional(), goal: workspaceGoalSidesSchema.optional(), original: z.string().max(4096), shared: z.string().max(4096), missingShared: z.boolean().optional(), copies: workspaceCopySidesSchema.optional() }).strict();
export const jobSchema = z.object({ version: z.literal(1), id: z.string().uuid(), action: z.enum(['discover', 'resume', 'transfer', 'recover', 'workspace']), home: z.string().max(4096), storageDirectory: z.string().max(4096).optional(), entry: z.string().max(4096), account: profileSchema, profiles: z.array(profileSchema), roots: z.array(rootSchema), session: sessionSchema, thread: z.string().regex(/^[0-9a-f-]{8,36}$/).optional(), openFolder: z.string().max(4096).optional(), target: profileSchema.optional(), dryRun: z.boolean(), repairTransfer: z.literal(true).optional(), ledger: z.string().max(4096).optional(), folder: z.string().max(40).optional(), workspaceChoices: z.array(workspaceChoice).optional(), workspaceRetained: z.boolean().optional(), workspaceChecks: z.array(workspaceCheck).optional() }).strict();
export type ConversationJob = z.infer<typeof jobSchema>;
// Only a confirmed retry can repair the destination before a transfer
// preflight. Ordinary previews must leave unfinished work untouched.
export function reconcilesConversation(job: ConversationJob) {
  if (job.action === 'transfer') return !job.dryRun || !!(job.repairTransfer && job.session.nativeId && job.target?.provider === job.account.provider);
  return job.action === 'resume' || job.action === 'workspace' && !job.dryRun;
}
// Other jobs must find a copy by its conversation before its destination is
// checked. A resume in place creates its record with the first change and then
// repeats its checks. A folder merge names no conversation for others to find.
export function recordsBeforeReading(job: ConversationJob) {
  return job.action === 'transfer' && !!job.session.transcript && job.target?.directory !== job.account.directory;
}
const resumeFileSchema = z.object({ root: rootSchema, relative: z.string().max(4096), dev: rootSchema.shape.dev, ino: rootSchema.shape.ino, size: z.number().int().nonnegative().safe(), digest: z.string().regex(/^[a-f0-9]{64}$/), stamp: z.string().max(100) }).strict();
export const jobResultSchema = z.object({ resumeFiles: z.array(resumeFileSchema).optional(), nativeId: conversationId.nullable(), transcript: z.string().max(4096).nullable(), cwd: z.string().max(4096).optional(), elsewhere: conversationId.optional(), codexBinding: bindingSchema.optional(), error: z.string().max(4096).optional(), workspaceChecks: z.array(workspaceCheck).optional(), workspaceLeftovers: z.array(z.string().max(4096)).optional(), workspaceConflicts: z.array(workspaceConflict).optional() }).strict();
export type ConversationResult = z.infer<typeof jobResultSchema>;
const transactionSchema = z.object({ id: z.string().uuid(), destination: z.string().max(4096), incomingSize: z.number().int().nonnegative().safe().optional() }).strict();
export const recordSchema = z.object({ version: z.union([z.literal(1), z.literal(2)]), id: z.string().uuid(), provider: z.enum(['claude', 'codex']), nativeId: conversationId.nullable(), root: rootSchema.extend({ volume: z.string().uuid().optional() }), phase: z.enum(['prepared', 'publishing', 'complete', 'conflict']), transactions: z.array(transactionSchema), owner: z.object({ pid: z.number().int().positive(), birth: z.string() }).strict().optional(), source: z.object({ id: z.string().uuid(), name: z.string().optional(), directory: z.string() }).strict().optional() }).strict().refine(record => record.version !== 2 || !!record.root.volume);
export type ConversationRecord = z.infer<typeof recordSchema>;
// Keep the checked file identity out of the persisted schema. Even a
// byte-for-byte copy in a different inode is not this job's publication.
const identities = new WeakMap<ConversationRecord, string>();
const uncertain = new WeakMap<ConversationRecord, ConversationRecord>();
function unconfirmed(record: ConversationRecord, next = record) {
  return (entry: BigIntStats) => {
    const candidate = { ...next };
    identities.set(candidate, fileIdentity(entry));
    uncertain.set(record, candidate);
  };
}
export function unconfirmedConversationRecord(record: ConversationRecord) {
  return uncertain.get(record);
}
function identity(file: { dev: string; ino: string; stamp: string }) {
  return `${file.dev}:${file.ino}:${file.stamp}`;
}
function fileIdentity(entry: BigIntStats) {
  return `${entry.dev}:${entry.ino}:${fileStamp(entry)}`;
}
function observe(record: ConversationRecord) {
  return (entry: BigIntStats) => identities.set(record, fileIdentity(entry));
}
export function verifyConversationRecord(record: ConversationRecord) {
  const entry = lstatSync(join(record.root.path, '.swapdesk-conversation-jobs', `${record.id}.json`), { bigint: true });
  if (!entry.isFile() || identities.get(record) !== fileIdentity(entry)) throw new Error('대화 작업 기록이 변경됐습니다.');
}
export function conversationRevision(record: ConversationRecord) {
  const key = identities.get(record);
  if (!key) throw new Error('대화 작업 파일의 저장 이력을 확인하지 못했습니다.');
  return createHash('sha256').update(key).update(JSON.stringify(recordSchema.parse(record))).digest('hex');
}
type RecoveryContext = { home: string; directory: string };
const volumes = new Map<string, { dev: string; ino: string; volume: string }>();
export function rootVolume(root: DirectoryIdentity, entry?: string) {
  verifyDirectory(root);
  const saved = volumes.get(root.path);
  if (saved?.dev === root.dev && saved.ino === root.ino) return saved.volume;
  const volume = publicationVolume(root, publicationBinary(entry));
  volumes.set(root.path, { dev: root.dev, ino: root.ino, volume }); return volume;
}
let ownJob: string | undefined;
let mutationGuard: (() => void) | undefined;
export function enterConversationJob(id?: string) { ownJob = id; }
export function setConversationMutationGuard(guard?: () => void) { mutationGuard = guard; }
export function beforeConversationMutation() { mutationGuard?.(); }
export function relativeConversationPath(root: string, path: string) {
  const rel = relative(root, path);
  if (!rel || isAbsolute(rel) || rel.split('/').some(part => part === '..' || part === '.')) throw new Error('대화 작업의 파일 위치를 확인할 수 없습니다.');
  return rel;
}
function folder(root: DirectoryIdentity, create = false) {
  verifyDirectory(root); const path = join(root.path, '.swapdesk-conversation-jobs');
  if (!existsSync(path)) { if (!create) return undefined; mkdirSync(path, { mode: 0o700 }); }
  const dir = directoryIdentity(path); if (dir.path !== path) throw new Error('대화 작업 보존 폴더가 변경됐습니다. 원본을 확인하세요.');
  verifyDirectory(root); return path;
}
export function readConversationRecord(root: DirectoryIdentity, path: string, entry?: string, context?: RecoveryContext | 'current') {
  if (relativeConversationPath(root.path, path).split('/')[0] !== '.swapdesk-conversation-jobs') throw new Error('대화 작업 기록 위치를 확인할 수 없습니다.');
  if (lstatSync(path).size > 512 * 1024) throw new Error('대화 작업 기록을 읽을 수 없습니다.');
  const snapshot = readFileSnapshot(root.path, path, false, 512 * 1024)!;
  try {
    const record = recordSchema.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(snapshot.bytes)));
    if (path !== join(root.path, '.swapdesk-conversation-jobs', `${record.id}.json`) || record.root.path !== root.path || record.root.ino !== root.ino) throw new Error();
    if (record.version === 2 && record.root.volume !== rootVolume(root, entry)) throw new Error();
    if (record.root.dev !== root.dev) {
      if (context === 'current' || conversationOwnerActive(record)) throw new Error();
      let proof: ReturnType<typeof inspectLegacyProfileVolumeRecovery> = null;
      if (record.version === 1) {
        if (!context) throw new Error();
        proof = inspectLegacyProfileVolumeRecovery(context.home, context.directory, record.root.dev, terminalFilesBinary(entry));
        if (!proof || proof.volume !== rootVolume(root, entry)) throw new Error();
      }
      const next = { ...record, version: 2 as const, root: { ...root, volume: rootVolume(root, entry) } };
      if (proof && context && inspectLegacyProfileVolumeRecovery(context.home, context.directory, record.root.dev, terminalFilesBinary(entry))?.revision !== proof.revision) throw new Error();
      new StateFileWriter(path).write(JSON.stringify(next), snapshot.bytes, { beforeReplace: () => verifyDirectory(root), readback: observe(next) });
      verifyDirectory(root); return next;
    }
    identities.set(record, identity(snapshot));
    return record;
  }
  catch { throw new Error(`대화 작업 보존 기록을 읽을 수 없습니다. 원본을 확인하세요. 기록 파일: ${path}`); }
}
// An approved recovery moves an unfinished job to its restored folder. The files keep
// their recorded identities, so reconciliation still blocks a conversation it cannot prove.
export function rebindConversationRecords(rootPath: string, entry?: string) {
  const root = directoryIdentity(rootPath), directory = folder(root);
  if (!directory) return;
  const volume = rootVolume(root, entry);
  for (const name of recordNames(directory)) {
    const path = join(directory, name), snapshot = readFileSnapshot(root.path, path, false, 512 * 1024)!;
    let record: ConversationRecord;
    // readConversationRecord reports a damaged record to every caller that needs it.
    try { record = recordSchema.parse(JSON.parse(snapshot.bytes.toString('utf8'))); } catch { continue; }
    if (name !== `${record.id}.json` || record.root.path !== root.path || conversationOwnerActive(record)
      || record.root.ino === root.ino && (record.version === 2 ? record.root.volume === volume : record.root.dev === root.dev)) continue;
    const next = { ...record, version: 2 as const, root: { ...root, volume } };
    new StateFileWriter(path).write(JSON.stringify(next), snapshot.bytes, { beforeReplace: () => verifyDirectory(root) });
  }
}
function writableRecord(record: ConversationRecord) {
  recordSchema.parse(record);
  const volume = rootVolume(record.root);
  if (record.root.volume && record.root.volume !== volume) throw new Error('대화 작업 기록의 볼륨이 변경되었습니다. 원본을 보존했습니다.');
  record.version = 2; record.root = { ...record.root, volume };
  const directory = folder(record.root, true)!;
  const path = join(directory, `${record.id}.json`);
  if (existsSync(path) && !lstatSync(path).isFile()) throw new Error('대화 작업 기록이 변경됐습니다.');
  return path;
}
export function writeConversationRecord(record: ConversationRecord) {
  const path = writableRecord(record);
  new StateFileWriter(path).write(JSON.stringify(record), undefined, { beforeReplace: () => verifyDirectory(record.root), readback: observe(record) });
  verifyDirectory(record.root); return path;
}
// Creation holds the parent lock until directory sync. Workspace and session
// jobs have independent dispatch queues and can target the same directory.
const creating = new Map<string, Promise<void>>();
export async function prepareConversationRecord(job: ConversationJob, record: ConversationRecord, guard: () => void) {
  const root = record.root.path;
  const previous = creating.get(root);
  const create = async () => {
    if (previous) { await previous.catch(() => {}); guard(); }
    const path = writableRecord(record);
    try {
      await new StateFileWriter(path).writeAsync(JSON.stringify(record), null, { beforeReplace: guard, readback: observe(record), unconfirmed: unconfirmed(record) });
    } catch (error) {
      // Directory sync can fail after a verified replacement. Retain the
      // exact path for owner release, but never send this job to the worker.
      if (error instanceof StatePublicationError && error.publication === 'published-verified') job.ledger = path;
      throw error;
    }
    job.ledger = path;
  };
  const pending = create();
  creating.set(root, pending);
  try { await pending; }
  finally { if (creating.get(root) === pending) creating.delete(root); }
}
export function addConversationTransaction(record: ConversationRecord, transaction: ConversationRecord['transactions'][number], approval?: { job: ConversationJob; guard: () => void }) {
  const next: ConversationRecord = { ...record, phase: 'publishing', transactions: [...record.transactions, transaction] };
  const rollover = record.transactions.length && (record.transactions.length >= 128 || Buffer.byteLength(JSON.stringify(next)) > 256 * 1024);
  if (rollover) next.transactions = [transaction];
  if (!approval) {
    if (rollover) completeConversationRecord(record);
    writeConversationRecord(next);
    Object.assign(record, next); identities.set(record, identities.get(next)!);
    return;
  }
  if (rollover) return startNextBatch(record, next, approval.job, approval.guard);
  return replaceRecord(record, next, currentConversationRecord(record), approval.guard);
}
async function startNextBatch(record: ConversationRecord, next: ConversationRecord, job: ConversationJob, guard: () => void) {
  await completeConversationRecord(record, guard);
  guard();
  delete job.ledger;
  try { await prepareConversationRecord(job, next, guard); }
  finally {
    if (job.ledger) { Object.assign(record, next); identities.set(record, identities.get(next)!); }
    else if (uncertain.has(next)) uncertain.set(record, uncertain.get(next)!);
  }
}
export function preserveConversationRecord(record: ConversationRecord, entry?: string) {
  if (record.phase === 'complete') return;
  const previous = currentConversationRecord(record);
  const failures: unknown[] = [];
  for (const transaction of record.transactions) {
    const receipt = join(record.root.path, '.swapdesk-publications', `${transaction.id}.json`);
    if (!existsSync(receipt)) continue;
    verifyConversationRecord(record);
    try { invalidatePublication(record.root.requested, receipt, entry); }
    catch (failure) { failures.push(failure); }
  }
  replaceRecord(record, { ...record, phase: 'conflict', owner: undefined }, previous);
  if (failures.length) throw new AggregateError(failures, '대화 준비와 원본 변경 확인 또는 보존 기록 정리를 완료하지 못했습니다.');
}
// The worker's native transport already records these transactions in its parent.
export function directConversationJob(root: DirectoryIdentity, nativeId: string, entry?: string) {
  if (ownJob) return;
  let birth = '';
  try { birth = processBirth(process.pid); } catch { /* A live PID still prevents recovery. */ }
  const record: ConversationRecord = { version: 1, id: randomUUID(), root, provider: 'codex', nativeId, phase: 'prepared', transactions: [],
    owner: { pid: process.pid, birth } };
  enterConversationJob(record.id);
  return {
    add(transaction: ConversationRecord['transactions'][number]) { addConversationTransaction(record, transaction); },
    complete() { completeConversationRecord(record); },
    preserve() {
      const path = join(root.path, '.swapdesk-conversation-jobs', `${record.id}.json`);
      if (!existsSync(path)) return;
      preserveConversationRecord(readConversationRecord(root, path, entry), entry);
    },
    close() { enterConversationJob(); },
  };
}
function currentConversationRecord(record: ConversationRecord) {
  const path = join(record.root.path, '.swapdesk-conversation-jobs', `${record.id}.json`);
  const before = readFileSnapshot(record.root.path, path, false, 512 * 1024)!;
  const expected = identities.get(record);
  if (expected && expected !== identity(before) ||
    JSON.stringify(recordSchema.parse(JSON.parse(before.bytes.toString('utf8')))) !== JSON.stringify(recordSchema.parse(record)))
    throw new Error('대화 준비 기록이 확인 중 변경되었습니다. 다시 실행하세요.');
  verifyDirectory(record.root);
  return { path, before };
}
function replaceRecord(record: ConversationRecord, next: ConversationRecord, { path, before }: ReturnType<typeof currentConversationRecord>, guard?: () => void) {
  const writer = new StateFileWriter(path), bytes = JSON.stringify(next);
  const hooks = {
    beforeReplace() {
      if (guard) guard(); else verifyDirectory(record.root);
      if (!matchesFileStat(before, lstatSync(path, { bigint: true }))) throw new Error('대화 작업 기록이 변경됐습니다.');
    },
    readback: observe(record),
    unconfirmed: guard ? unconfirmed(record, next) : undefined,
  };
  const finish = () => {
    Object.assign(record, next);
    verifyDirectory(record.root);
    if (record.phase !== 'complete') return;
    const snapshot = readFileSnapshot(record.root.path, path, false, 512 * 1024)!;
    verifyDirectory(record.root);
    const current = lstatSync(path, { bigint: true });
    if (identities.get(record) !== identity(snapshot) || !matchesFileStat(snapshot, current) || !snapshot.bytes.equals(Buffer.from(bytes))) throw new Error('대화 작업 기록이 변경됐습니다.');
    unlinkSync(path);
  };
  if (guard) return writer.writeAsync(bytes, before.bytes, hooks).then(finish, error => {
    if (error instanceof StatePublicationError && error.publication === 'published-verified') Object.assign(record, next);
    throw error;
  });
  writer.write(bytes, before.bytes, hooks);
  finish();
}
export async function releaseConversationOwner(record: ConversationRecord, guard = () => verifyDirectory(record.root)) {
  const release = () => replaceRecord(record, { ...record, owner: undefined }, currentConversationRecord(record), guard);
  try { await release(); }
  catch (error) {
    // Only an uncommitted owner release is repeatable. Revalidate the
    // original file before a single retry, never retry a provider operation.
    if (!(error instanceof StatePublicationError) || error.publication !== 'not-published') throw error;
    await release();
  }
}
export function checkpointConversationRecord(record: ConversationRecord, guard?: () => void) {
  if (record.version !== 2 || record.root.volume !== rootVolume(record.root) || !folder(record.root)
    || record.phase !== 'prepared' && record.phase !== 'publishing') throw new Error('대화 작업 기록이 변경됐습니다.');
  const { path, before } = currentConversationRecord(record);
  // Each mutation still needs approval and a matching durable journal. Only a
  // phase transition or a new transaction changes the recovery information.
  if (record.phase === 'publishing') {
    const current = lstatSync(path, { bigint: true });
    if (!matchesFileStat(before, current) || (current.mode & 0o777n) !== 0o600n) throw new Error('대화 작업 기록이 변경됐습니다.');
    return;
  }
  return replaceRecord(record, { ...record, phase: 'publishing' }, { path, before }, guard);
}
export function completeConversationRecord(record: ConversationRecord, guard?: () => void) {
  return replaceRecord(record, { ...record, phase: 'complete' }, currentConversationRecord(record), guard);
}
const jobIdPattern = '[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}';
const stateDraft = new RegExp(`^${jobIdPattern}\\.json\\.${jobIdPattern}\\.tmp$`);
function recordNames(directory: string) {
  return readdirSync(directory, { withFileTypes: true })
    .filter(item => !(item.isFile() && stateDraft.test(item.name)) && !isFinderMetadata(item.name, item))
    .map(item => item.name);
}
export function conversationRecords(rootPath: string, entry?: string, context?: RecoveryContext) {
  const root = directoryIdentity(rootPath), directory = folder(root); if (!directory) return [];
  const records = recordNames(directory).map(name => {
    if (!/^[a-f0-9-]{36}\.json$/.test(name)) throw unknownRecord(join(directory, name));
    return readConversationRecord(root, join(directory, name), entry, context);
  });
  verifyDirectory(root); return records;
}
export function conversationOwnerActive(record: ConversationRecord) {
  if (!record.owner) return false;
  try { process.kill(record.owner.pid, 0); }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
  try { return !record.owner.birth || processBirth(record.owner.pid) === record.owner.birth; }
  catch { return true; }
}
function matchesKey(record: ConversationRecord, key?: string | string[]): boolean {
  if (Array.isArray(key)) return key.some(value => matchesKey(record, value));
  return key === undefined || record.nativeId?.toLowerCase() === key.toLowerCase() || record.transactions.some(t => join(record.root.path, t.destination) === key || t.destination.includes(key));
}
// Only journals present before planning are eligible for automatic ancestor
// recovery. A late journal must stop the operation at the next verification.
export function ancestorRecovery(rootPath: string, entry: string | undefined, context: RecoveryContext) {
  const pending = conversationRecords(rootPath, entry, context).filter(record => record.id !== ownJob && record.phase !== 'complete');
  const checked = new Set<string>();
  return (key: string) => {
    if (checked.has(key)) return;
    checked.add(key);
    const ids = new Set(pending.filter(record => matchesKey(record, key)).map(record => record.id));
    if (ids.size) reconcileConversationRecords(rootPath, key, entry, context, ids);
  };
}
// assertConversationJobs reports these with the exact account, journal and preserved files.
const recoveryFailures = new Map<string, unknown>();
export function reconcileConversationRecords(rootPath: string, key?: string, entry?: string, context?: RecoveryContext, eligible?: Set<string>) {
  cleanConversationStaging(directoryIdentity(rootPath), undefined, 'payload');
  for (const record of conversationRecords(rootPath, entry, context)) {
    if (record.id === ownJob || record.phase === 'complete' || eligible && !eligible.has(record.id) || !matchesKey(record, key) || conversationOwnerActive(record)) continue;
    try {
      for (const transaction of record.transactions) {
        verifyConversationRecord(record);
        const destination = join(record.root.path, transaction.destination);
        if (relativeConversationPath(record.root.path, destination) !== transaction.destination) throw new Error('대화 저장 위치가 변경되었습니다.');
        if (lstatSync(dirname(destination), { throwIfNoEntry: false })) {
          const parent = directoryIdentity(dirname(destination));
          if (parent.path !== dirname(destination)) throw new Error('대화 준비 폴더가 변경되었습니다.');
          cleanConversationStaging(parent, transaction.id, 'stage');
        }
        reconcilePublication(rootPath, transaction.id, transaction.destination, transaction.incomingSize, entry);
      }
      completeConversationRecord(record);
      recoveryFailures.delete(record.id);
    } catch (error) { recoveryFailures.set(record.id, error); }
  }
}
// Without a key, any unfinished job in the root blocks the caller.
export function assertConversationJobs(rootPath: string, key?: string | string[]) {
  const root = directoryIdentity(rootPath), directory = folder(root); if (!directory) return;
  for (const name of recordNames(directory)) {
    if (!/^[a-f0-9-]{36}\.json$/.test(name)) throw unknownRecord(join(directory, name));
    const record = readConversationRecord(root, join(directory, name));
    if (record.id === ownJob || record.phase === 'complete') continue;
    if (matchesKey(record, key)) {
      const source = record.source?.name ?? record.source?.directory ?? root.path;
      const failure = recoveryFailures.get(record.id);
      const files = record.transactions.map(transaction => join(root.path, transaction.destination));
      throw new Error(`이 대화의 이전 준비 작업을 완료하지 못했습니다. 계정: ${source} · 대화: ${record.nativeId ?? '공유 연결'} · 준비 기록: ${join(directory, name)}${files.length ? ` · 대화 파일: ${files[0]} · 보존 원본: 같은 폴더의 .swapdesk-preserved-*` : ''}. 다른 준비 작업이 끝난 뒤 다시 시도하세요. 저장 결과를 확인하고 갈라진 두 원본은 보존합니다.${failure === undefined ? '' : ` (${safeError(failure)})`}`, { cause: failure });
    }
  }
  verifyDirectory(root);
}
