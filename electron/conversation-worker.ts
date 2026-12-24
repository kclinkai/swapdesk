import { CodexGoalConflict } from './codex-goals';
import { cleanConversationStaging, withConversationPayload } from './conversation-staging';
import { parentPort } from 'node:worker_threads';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { conversationRevision, reconcilesConversation, rootVolume, verifyConversationRecord, ancestorRecovery, assertConversationJobs, jobSchema, jobResultSchema, enterConversationJob, readConversationRecord, preserveConversationRecord, completeConversationRecord, reconcileConversationRecords, setConversationMutationGuard, type ConversationJob, type ConversationResult } from './conversation-job-records';
import { assertResumeFiles, fileReferenceExtends, setPublicationTransport, setFileReferenceGuard, verifyDirectory, assertPublicationHistory } from './file-publication';
import { CodexTranscripts, isUuid, validBinding, recoveryHint, readCodexHeader } from './codex-binding';
import { codexRolloutLookup, codexRollouts, matchesCodexProject, physicalRolloutId, readCodexRolloutReference, rolloutCopyId } from './codex-rollout';
import { CodexHistoryConflict } from './codex-history';
import { resumedRollout, resumedRolloutCopy } from './codex-state';
import { prepareCodexResume } from './codex-resume';
import { claudeProjectFolder, claudeSessionFiles, existingFolder, DivergedTransfer, managedClaudeResume, validateClaudeTransfer } from './claude-resume';
import { explained } from './operation-error';
import { copyTranscript } from './transcripts';
import { nativeRequestSchema, type NativeRequest, type NativeResponse } from './conversation-protocol';
import { divergedHistory, mergeWorkspaceFolder, inspectWorkspaceFolder, checkWorkspaceRetention, resolvePreservedWorkspaceFiles, inspectWorkspaceGoals, resolveWorkspaceGoals, type WorkspaceCheck } from './shared-workspace-files';
import { errorMessage, systemErrorMessage } from './system-error';

const port = parentPort!;
const sqlite = new DatabaseSync(':memory:'); sqlite.prepare('SELECT 1').get(); sqlite.close();
const codex = new CodexTranscripts();
let running = false;
const missingTranscript = (path: string) => `저장된 위치에서 원본 대화 파일을 찾을 수 없습니다. 파일을 원래 위치에 복원한 뒤 ‘이어가기’를 누르세요. 작업 기록이 필요 없으면 ‘목록에서 제거’를 선택하세요. 대화 파일: ${path}`;
// Codex moves an archived conversation out of the sessions folder and back when it is unarchived.
function missingRollout(directory: string, path: string) {
  const archived = join(directory, 'archived_sessions', basename(path));
  return existsSync(archived) ? `Codex에서 보관한 대화입니다. Codex에서 보관을 해제한 뒤 ‘이어가기’를 누르세요. 보관 파일: ${archived}` : missingTranscript(path);
}
function safeMessage(error: unknown) {
  return (error instanceof Error ? errorMessage(error) : '대화 준비를 완료하지 못했습니다.').replace(/\b(?:sk-|sk-ant-|eyJ)[A-Za-z0-9._-]{16,}/g, '[숨김]').replace(/(Bearer\s+)\S+/gi, '$1[숨김]').slice(0, 4096);
}
// An account that is not connected yet keeps its own copies. Its conflict check in the app compares them with the shared ones.
function forkMessage(error: unknown, job: ConversationJob) {
  const goal = error instanceof CodexGoalConflict ? '계정별 Goal이 서로 다르게 변경되었습니다. 계정 상세에서 공통 파일 충돌을 확인하고 이어갈 Goal을 선택하세요.' : undefined;
  if (goal && job.action === 'workspace') return goal;
  if (!job.storageDirectory || !(error instanceof CodexGoalConflict || error instanceof CodexHistoryConflict || error instanceof DivergedTransfer)) return;
  let storage: string;
  // The app data folder can be moved or removed while the job runs. The fork then keeps its own text, followed by that reason.
  try { storage = realpathSync(job.storageDirectory); } catch (cause) { return explained(safeMessage(error), cause).message; }
  const shared = join(storage, 'workspaces', job.account.provider);
  const accounts = error.choices.map(({ profile }) => job.profiles.find(({ directory, root }) => [directory, root.requested, root.path].includes(profile)));
  const index = accounts.findIndex(account => account && account.root.path !== shared), name = accounts[index]?.name;
  if (!name || !accounts.some(account => account?.root.path === shared)) return;
  if (goal) return `${name}: ${goal}`;
  const { profile, path } = (error as CodexHistoryConflict | DivergedTransfer).choices[index];
  return `${name}: ${divergedHistory(relative(profile, path)).message}`;
}
async function discover(job: ConversationJob, account = job.account, session = job.session, allowMissing = false): Promise<ConversationResult> {
  verifyDirectory(account.root);
  const result: ConversationResult = { nativeId: session.nativeId, transcript: session.transcript, ...(session.codexBinding ? { codexBinding: { ...session.codexBinding } } : {}) };
  if (account.provider === 'claude') {
    // Claude moves the file to the folder it continues in after /cd or in a worktree.
    const moved = result.transcript && !existsSync(result.transcript);
    if ((moved || !result.transcript) && session.nativeId) {
      const candidates = claudeSessionFiles(account.directory, session.nativeId);
      if (candidates.length > 1) throw new Error(`이 작업의 Claude 대화 기록이 여러 곳에 있어 연결하지 않았습니다. 이어갈 파일 하나만 남기고 나머지는 다른 폴더로 옮기세요. 대화 파일: ${candidates.join(', ')}`);
      result.transcript = candidates[0] ?? result.transcript;
    }
    if (result.transcript) {
      if (!existsSync(result.transcript)) throw new Error(missingTranscript(result.transcript));
      assertPublicationHistory(account.directory, result.transcript);
    }
    if (moved || job.openFolder) result.cwd = await claudeProjectFolder(result.transcript, job.openFolder);
    verifyDirectory(account.root); return result;
  }
  const binding = result.codexBinding;
  if (!validBinding(binding)) return { ...result, error: `실행 식별자를 확인하지 못했습니다. ${recoveryHint}` };
  if (session.transcript && session.nativeId) {
    if (allowMissing && !lstatSync(session.transcript, { throwIfNoEntry: false })) return result;
    let path = session.transcript;
    if (session.originalRoot && !lstatSync(path, { throwIfNoEntry: false })) {
      const original = session.originalRoot, rel = relative(account.directory, path), physical = physicalRolloutId(path);
      if (!physical || !rel.startsWith('sessions/')) throw new Error('저장된 원본 대화와 현재 기록이 일치하지 않습니다.');
      verifyDirectory(original);
      const from = join(original.path, rel), candidates = codexRollouts(account.directory, physical);
      if (candidates.length !== 1) throw new Error('저장된 원본 대화와 현재 기록이 일치하지 않습니다.');
      assertConversationJobs(original.path, [session.nativeId, physical, from]); assertPublicationHistory(original.path, from);
      const prior = readCodexRolloutReference(original.path, from, session.nativeId);
      const current = readCodexRolloutReference(account.directory, candidates[0], session.nativeId);
      if (!fileReferenceExtends(current.snapshot, prior.snapshot)) throw new Error('저장된 원본 대화와 현재 기록이 일치하지 않습니다.');
      assertResumeFiles([prior.snapshot, current.snapshot]);
      path = result.transcript = candidates[0];
    }
    const owned = (header: Awaited<ReturnType<typeof readCodexHeader>>) => header.kind === 'complete' && header.meta.id === session.nativeId && header.meta.originator === binding.originator && header.meta.source === 'cli';
    let header = await readCodexHeader(account.directory, path);
    // The last check of the work can be from before the conversation went back to an earlier request.
    if (job.action !== 'discover' && owned(header)) {
      const next = resumedRollout(account.directory, path, session.nativeId);
      const continued = next ? await readCodexHeader(account.directory, next) : undefined;
      if (next && continued && owned(continued)) { header = continued; result.transcript = next; }
    }
    if (owned(header)) {
      result.codexBinding = { ...binding, status: 'verified' }; delete result.codexBinding.error;
      return result;
    }
    if (header.kind === 'missing') verifyDirectory(account.root);
    const error = (header.kind === 'missing' && !session.originalRoot && job.action !== 'transfer' ? missingRollout(account.directory, session.transcript)
      : header.kind === 'unsafe' && systemErrorMessage(header.cause) || `${header.kind === 'complete' ? '저장된 대화의 실행 계정·프로젝트·식별자가 현재 원본과 일치하지 않습니다.'
        : '대화 헤더가 손상됐거나 안전하게 읽을 수 없습니다.'} 대화 파일: ${session.transcript}`).slice(0, 1000);
    result.codexBinding = { ...binding, status: 'blocked', error };
    result.error = error; return result;
  }
  const scan = await codex.scan(account.directory, binding.originator);
  const written: { path: string; meta: Record<string, unknown> }[] = [], owned: { path: string; id: string }[] = [];
  let issue = '', unknown = scan.incomplete ? '대화 폴더 탐색을 완료하지 못했습니다.' : '', pending = false;
  for (const { path, header } of scan.candidates) {
    if (header.kind !== 'complete') {
      if (header.kind === 'pending') pending = true;
      else unknown = '대화 헤더가 손상됐거나 안전하게 읽을 수 없습니다.';
      continue;
    }
    written.push({ path, meta: header.meta });
  }
  // One execution writes several conversations after /new or /fork; its title names the current one.
  // Earlier ones can name the folder this work was moved from.
  const shown = written.filter(({ meta }) => job.thread && isUuid(meta.id) && meta.id.startsWith(job.thread));
  for (const { path, meta: { id, cwd, source } } of shown.length ? shown : written) {
    if (!isUuid(id) || typeof cwd !== 'string' || source !== 'cli') { issue = '대화의 ID 또는 CLI 출처를 확인하지 못했습니다.'; continue; }
    // Codex starts another conversation when /cd changes its folder.
    const sameProject = shown.length > 0 || matchesCodexProject(cwd, session.cwd);
    if (!sameProject) {
      issue = sameProject === undefined ? '대화의 프로젝트 폴더를 확인하지 못했습니다.' : '대화의 프로젝트 폴더가 일치하지 않습니다.';
      continue;
    }
    owned.push({ path, id });
  }
  // One conversation has several files after it went back to an earlier request.
  if (owned.length > 1 && owned.every(({ id }) => id === owned[0].id)) {
    const copy = resumedRolloutCopy(account.directory, codexRolloutLookup(account.directory), owned[0].id);
    owned.splice(0, owned.length, ...owned.filter(({ path, id }) => rolloutCopyId(path, id) === copy));
  }
  verifyDirectory(account.root);
  // The title can also name a conversation that this execution did not start, such as one of other work after /resume.
  if (job.thread && !shown.length) for (const { id } of scan.others)
    if (id?.startsWith(job.thread) && isUuid(id)) result.elsewhere = id;
  if (!owned.length) issue ||= unknown;
  else pending = false;
  if (owned.length > 1) issue = '이 작업에 연결된 대화가 여러 개 있습니다.';
  if (owned.length === 1 && (session.nativeId && session.nativeId !== owned[0].id || session.transcript && session.transcript !== owned[0].path)) issue = '저장된 원본 대화와 현재 기록이 일치하지 않습니다.';
  if (allowMissing && !issue && !pending && !owned.length) return result;
  if (issue || pending || owned.length !== 1) {
    // After the CLI ends, only the last check knows which conversation it had opened instead.
    if (issue || job.thread || binding.status !== 'pending' || !binding.error) binding.error = `${issue || '원본 대화 기록이 아직 확인되지 않았습니다.'} ${recoveryHint}`;
    binding.status = issue ? 'blocked' : 'pending';
    if (issue || pending || session.hasInput || session.nativeId) result.error = binding.error;
  } else {
    result.nativeId = owned[0].id; result.transcript = owned[0].path; binding.status = 'verified'; delete binding.error;
  }
  return result;
}
function recover(job: ConversationJob, approve: (revision: string) => NativeResponse) {
  // The record of this job can be created after its request was sent.
  const root = (job.target ?? job.account).root, ledger = job.ledger ?? join(root.path, '.swapdesk-conversation-jobs', `${job.id}.json`);
  if (!existsSync(ledger)) return;
  const record = readConversationRecord(root, ledger, job.entry, 'current');
  if (record.phase === 'complete') return;
  const result = approve(conversationRevision(record));
  if (result.status !== 0 || result.error) throw new Error('대화 작업 기록이 변경됐습니다.');
  verifyConversationRecord(record);
  cleanConversationStaging(root, record.id, 'payload');
  if (record.phase === 'prepared' && !record.transactions.length) { completeConversationRecord(record); return; }
  preserveConversationRecord(record, job.entry);
}
port.on('message', async (message: unknown) => {
  const raw = message as { type?: unknown; job?: unknown; cancel?: unknown };
  if (raw.type !== 'job' || running || !(raw.cancel instanceof SharedArrayBuffer) || raw.cancel.byteLength !== 4) throw new Error('대화 작업 요청 형식을 확인할 수 없습니다.');
  const job = jobSchema.parse(raw.job), cancel = new Int32Array(raw.cancel); running = true; enterConversationJob(job.id);
  const checkCancelled = () => { if (Atomics.load(cancel, 0)) throw new Error('대화 준비가 취소됐습니다. 원본과 작업 기록을 보존했습니다.'); };
  const check = () => { checkCancelled(); for (const root of job.roots) verifyDirectory(root); };
  // An open descriptor is pinned for the whole scan. Recheck every root at
  // both file boundaries and before mutations, and cancellation on each chunk.
  setFileReferenceGuard(streaming => streaming ? checkCancelled() : check());
  // The worker waits synchronously until the parent publishes each complete
  // response. No two requests in a job can share an in-flight reply.
  let response: SharedArrayBuffer | undefined;
  const exchange = (send: (reply: SharedArrayBuffer) => void) => {
    const reply = response ??= new SharedArrayBuffer(256 * 1024);
    const header = new Int32Array(reply, 0, 2);
    Atomics.store(header, 0, 0);
    send(reply);
    while (!Atomics.load(header, 0)) Atomics.wait(header, 0, 0, 1000);
    return JSON.parse(Buffer.from(reply, 8, Atomics.load(header, 1)).toString('utf8')) as NativeResponse;
  };
  const recoverCurrent = () => recover(job, revision => exchange(reply =>
    port.postMessage({ type: 'recovery', version: 1, id: job.id, revision, reply })));
  setConversationMutationGuard(() => {
    check();
    const result = exchange(reply => port.postMessage({ type: 'checkpoint', version: 1, id: job.id, reply }));
    if (result.error) throw new Error(result.error); check();
  });
  setPublicationTransport((argv, input) => {
    const recovering = argv[0] === 'record'; if (!recovering) check();
    const requestId = randomUUID(), root = recovering ? job.roots.find(root => root.path === argv[1]) ?? (job.target ?? job.account).root : (job.target ?? job.account).root;
    const send = (payload?: NativeRequest['payload']) => {
      const result = exchange(reply => port.postMessage(nativeRequestSchema.parse({ type: 'native', version: 1, id: job.id, requestId, argv, payload, reply })));
      if (!recovering) check();
      // Only main sets error. Native stdout and stderr stay in the protocol.
      if (result.error) throw new Error(result.error);
      return result;
    };
    return input ? withConversationPayload(root, job.id, requestId, input, () => { if (!recovering) check(); }, send) : send();
  });
  try {
    check();
    if (reconcilesConversation(job)) {
      const key = job.action === 'workspace' ? undefined : job.session.nativeId ?? undefined;
      const owners = job.action === 'workspace' ? job.roots : [(job.target ?? job.account).root];
      for (const root of owners) { check(); reconcileConversationRecords(root.path, key, job.entry, { home: job.home, directory: job.storageDirectory ?? join(job.home, '.swapdesk') }); }
    }
    // The volume cannot be requested after a cancellation, but is needed to read
    // a record created later in this job. Look it up while requests are accepted.
    if (!job.dryRun && job.action !== 'recover') rootVolume((job.target ?? job.account).root, job.entry);
    const recoverAncestor = job.account.provider === 'codex' && (job.action === 'resume' || job.action === 'transfer' && !job.dryRun)
      ? ancestorRecovery((job.target ?? job.account).root.path, job.entry, { home: job.home, directory: job.storageDirectory ?? join(job.home, '.swapdesk') })
      : undefined;
    let result: ConversationResult;
    if (job.action === 'workspace') {
      if (!job.target || job.target.provider !== job.account.provider || !job.folder) throw new Error('공통 작업 공간의 대상 폴더를 확인할 수 없습니다.');
      const source = job.account.directory, target = job.target.directory, goalSource = job.profiles[0]?.directory ?? source;
      result = { nativeId: job.session.nativeId, transcript: job.session.transcript };
      if (job.workspaceChecks && job.dryRun) {
        checkWorkspaceRetention(source, target, job.folder, job.workspaceChecks);
      } else if (job.dryRun) {
        result.workspaceConflicts = inspectWorkspaceFolder(source, target, job.folder, job.workspaceRetained);
        if (job.account.provider === 'codex') result.workspaceConflicts.push(...inspectWorkspaceGoals(job.home, source, target, job.folder, goalSource, job.workspaceRetained, result.workspaceConflicts));
      } else if (job.workspaceRetained) {
        const choices = job.workspaceChoices ?? [];
        const publish = () => resolvePreservedWorkspaceFiles(source, target, job.folder!, choices, job.entry);
        if (job.account.provider === 'codex') resolveWorkspaceGoals(job.home, source, target, job.folder, goalSource, choices, publish);
        else publish();
      } else {
        const checks: WorkspaceCheck[] = [];
        result.workspaceLeftovers = mergeWorkspaceFolder(source, target, job.account.provider, job.folder, job.entry, job.home, goalSource, job.workspaceChoices, checks);
        result.workspaceChecks = checks;
      }

    }
    else if (job.action === 'recover') { recoverCurrent(); result = { nativeId: job.session.nativeId, transcript: job.session.transcript }; }
    else if (job.action === 'discover') {
      result = await discover(job);
      if (job.openFolder && job.account.provider === 'codex') result.cwd = existingFolder(job.openFolder);
    }
    else if (job.action === 'resume' || job.action === 'transfer' && job.target?.provider === job.account.provider
      && job.target.directory === job.account.directory && job.session.transcript && job.session.nativeId) {
      const files: ConversationResult['resumeFiles'] = [];
      if (job.account.provider === 'claude') {
        const moved = !job.session.transcript || !existsSync(job.session.transcript);
        const transcript = managedClaudeResume(job.account, job.session.nativeId, job.session.transcript, files);
        result = { nativeId: job.session.nativeId, transcript, ...(moved && { cwd: await claudeProjectFolder(transcript) }) };
      } else {
        result = await discover(job);
        if (!validBinding(result.codexBinding) || result.codexBinding.status !== 'verified' || !result.nativeId || !result.transcript) throw new Error(result.error ?? recoveryHint);
        const bound = { profile: job.account.directory, path: result.transcript, execution: { originator: result.codexBinding.originator } };
        const prepared = prepareCodexResume(job.home, job.account, job.profiles, ['resume', result.nativeId], job.dryRun, undefined, {}, job.entry, 'owned',
          { bound, files, recover: recoverAncestor });
        if (prepared) result.transcript = prepared.destination;
        assertPublicationHistory(job.account.directory, result.transcript);
        result = await discover(job, job.account, { ...job.session, ...result });
        if (result.codexBinding?.status !== 'verified') throw new Error(result.error ?? recoveryHint);
      }
      if (job.action === 'resume' && !job.dryRun) { assertResumeFiles(files); result.resumeFiles = files; }
    } else {
      const target = job.target; if (!target || target.provider !== job.account.provider) throw new Error('같은 서비스의 대상 계정 폴더가 필요합니다.');
      const conversation = target.provider === 'codex' && job.session.transcript ? job.session.nativeId : null;
      const session = conversation ? { ...job.session, transcript: resumedRollout(job.account.directory, job.session.transcript!, conversation) ?? job.session.transcript } : job.session;
      if (conversation) {
        const copy = rolloutCopyId(session.transcript!, conversation);
        if (resumedRolloutCopy(target.directory, codexRolloutLookup(target.directory), conversation, copy) !== copy) throw new Error('선택한 계정의 Codex에는 이 대화의 이전 기록이 남아 있어, 전환하면 되돌린 뒤의 내용이 빠진 대화가 열립니다. 지금 계정에서 계속하거나 다른 계정으로 전환하세요.');
      }
      const execution = validBinding(job.session.codexBinding) ? { originator: job.session.codexBinding.originator } : undefined;
      const bound = session.transcript && execution ? { profile: job.account.directory, path: session.transcript, execution } : undefined;
      if (target.provider === 'codex' && job.session.nativeId) prepareCodexResume(job.home, target, job.profiles, ['resume', job.session.nativeId], true, undefined, {}, job.entry, 'owned', { bound, recover: recoverAncestor });
      const validate = target.provider === 'claude' ? (source: Parameters<typeof validateClaudeTransfer>[0], destination: string, previous: Parameters<typeof validateClaudeTransfer>[4]) => validateClaudeTransfer(source, target, job.session.nativeId, destination, previous) : undefined;
      const transcript = copyTranscript(session, job.account, target, job.dryRun, job.entry, validate);
      result = { nativeId: job.session.nativeId, transcript, ...(job.session.codexBinding ? { codexBinding: { ...job.session.codexBinding } } : {}) };
      if (target.provider === 'codex' && result.nativeId) {
        if (job.dryRun) {
          const probe = await discover(job, target, { ...job.session, accountId: target.id, transcript }, true);
          if (probe.codexBinding?.status !== 'verified') throw new Error(probe.error ?? recoveryHint);
        }
        if (!job.dryRun) prepareCodexResume(job.home, target, job.profiles, ['resume', result.nativeId], false, undefined, {}, job.entry, 'owned',
          { bound: transcript && execution ? { profile: target.directory, path: transcript, execution } : undefined, recover: recoverAncestor });
        if (!job.dryRun) {
          result = await discover(job, target, { ...job.session, accountId: target.id, transcript });
          if (result.codexBinding?.status !== 'verified') throw new Error(result.error ?? recoveryHint);
        }
      } else if (!job.dryRun && transcript) result.transcript = managedClaudeResume(target, result.nativeId, transcript);
    }
    check(); port.postMessage({ type: 'done', version: 1, id: job.id, ok: true, result: jobResultSchema.parse(result) });
  } catch (error) {
    setFileReferenceGuard();
    try { if (job.action !== 'recover') recoverCurrent(); } catch { /* The durable incomplete record blocks automatic retry. */ }
    port.postMessage({ type: 'done', version: 1, id: job.id, ok: false, error: forkMessage(error, job) ?? safeMessage(error), ...(error instanceof CodexGoalConflict ? { goalId: error.id } : {}) });
  } finally { setPublicationTransport(); setFileReferenceGuard(); setConversationMutationGuard(); enterConversationJob(); running = false; }
});
if (!realpathSync(__filename).endsWith('conversation-worker.cjs')) throw new Error('빌드된 대화 worker를 찾을 수 없습니다.');
port.postMessage({ type: 'ready', version: 1, sqlite: true });
