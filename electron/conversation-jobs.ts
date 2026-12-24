import { CodexGoalConflict } from './codex-goals';
import { sharedStagingLock } from './staging-files';
import { Worker } from 'node:worker_threads';
import { randomUUID } from 'node:crypto';
import { constants, existsSync, fstatSync, lstatSync, openSync, closeSync, readSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { spawn } from 'node:child_process';
import { jobSchema, reconcilesConversation, recordsBeforeReading, prepareConversationRecord, releaseConversationOwner, conversationRevision, verifyConversationRecord, unconfirmedConversationRecord, readConversationRecord, checkpointConversationRecord, completeConversationRecord, addConversationTransaction, conversationRecords, conversationOwnerActive, relativeConversationPath, type ConversationJob, type ConversationResult, type ConversationRecord } from './conversation-job-records';
import { workerResponseSchema, settleNative, type NativeRequest, type NativeResponse } from './conversation-protocol';
import { publicationBinary, verifyDirectory } from './file-publication';
import { ChildScope } from './runtime';
import { explained } from './operation-error';
import { workspaceFolders } from './workspace-folders';
import { StatePublicationError } from './state-file';
import { processBirth } from './external-sessions';
let ownerBirth: string | undefined;

type Request = Omit<ConversationJob, 'version' | 'id'>;
export class ConversationExecutionChanged extends Error {
  constructor() { super('작업 실행이 변경됐습니다. 대화 준비 결과를 반영하지 않았습니다.'); }
}
function refusal(cause: unknown, fallback: string): NativeResponse {
  if (cause instanceof StatePublicationError && cause.publication === 'not-published') cause = cause.cause;
  return { status: null, stdout: '', stderr: '', error: cause instanceof ConversationExecutionChanged ? cause.message : explained(fallback, cause).message };
}
type Pending = {
  job: ConversationJob;
  guard: () => void;
  cancel: SharedArrayBuffer;
  resolve: (result: ConversationResult) => void;
  reject: (error: Error) => void;
  promise: Promise<ConversationResult>;
  key?: string;
  steps: Set<Promise<void>>;
  record?: ConversationRecord;
  recovery?: Pending;
  release?: Promise<void>;
  posted?: boolean;
};
// Versions up to 0.3.31 shared plugins too, and one of their publications can still be unfinished.
const recoverableFolder = (provider: keyof typeof workspaceFolders, folder: string) => workspaceFolders[provider].includes(folder) || provider === 'claude' && folder === 'plugins';
type NativeOptions = { scope?: ChildScope; signal?: AbortSignal; timeout?: number };
export type NativeRunner = (binary: string, request: NativeRequest, options?: NativeOptions) => Promise<NativeResponse>;
export async function runConversationNative(binary: string, request: NativeRequest, options: number | NativeOptions = {}): Promise<NativeResponse> {
  const { timeout = request.argv[0] === 'identity' ? 30000 : 0, signal, scope = new ChildScope() } = typeof options === 'number' ? { timeout: options } : options;
  let descriptor: number | undefined;
  const payload = request.payload;
  const verifyPayload = () => {
    if (!payload || descriptor === undefined) return;
    verifyDirectory(payload.root);
    const fd = fstatSync(descriptor, { bigint: true }), entry = lstatSync(payload.path, { bigint: true });
    if (!fd.isFile() || !entry.isFile() || String(fd.dev) !== payload.dev || String(fd.ino) !== payload.ino || fd.dev !== entry.dev || fd.ino !== entry.ino || Number(fd.size) !== payload.size || fd.size !== entry.size || (fd.mode & 0o777n) !== 0o600n) throw new Error('대화 준비 파일이 변경됐습니다.');
  };
  try {
    if (payload) {
      try { descriptor = openSync(payload.path, sharedStagingLock | constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
      catch (cause) { throw new Error('대화 준비 파일을 열 수 없습니다.', { cause }); }
      verifyPayload();
    }
    if (signal?.aborted) return { status: null, stdout: '', stderr: '', error: '파일 저장 도구 실행이 취소됐습니다. 작업 기록을 보존했습니다.' };
    // The native helper reads stdin sequentially and checks the entire SHA-256.
    // Share the pinned payload descriptor instead of copying it through main.
    scope.assertOpen();
    const child = scope.track(spawn(binary, request.argv, { stdio: [descriptor ?? 'ignore', 'pipe', 'pipe'] }));
    let stdout = '', stderr = '', timedOut = false;
    const limit = 64 * 1024;
    child.stdout?.on('data', bytes => { stdout = (stdout + bytes).slice(-limit); });
    child.stderr?.on('data', bytes => { stderr = (stderr + bytes).slice(-limit); });
    let settle!: (value: NativeResponse) => void, settled = false;
    const closed = new Promise<NativeResponse>(resolve => { settle = resolve; });
    const finish = (status: number | null, error?: string) => {
      if (settled) return; settled = true; clearTimeout(timer); signal?.removeEventListener('abort', abort);
      child.stdout?.destroy(); child.stderr?.destroy();
      settle({ status, stdout, stderr, ...(error ? { error } : {}) });
    };
    const abort = () => {
      if (settled || timedOut) return; timedOut = true;
      void scope.terminate(child).then(() => finish(child.exitCode, '파일 저장 도구 실행을 완료하지 못했습니다. 작업 기록을 보존했습니다.'), () => {
        // A helper may still be writing after the process deadline. Keep this
        // request and its payload reserved until the owned process really exits.
        child.stdout?.destroy(); child.stderr?.destroy();
        const exited = () => finish(null, '파일 저장 도구의 종료를 확인하지 못했습니다. 작업 기록을 보존했습니다.');
        if (child.exitCode !== null || child.signalCode !== null) exited(); else child.once('exit', exited);
      });
    };
    const timer = timeout > 0 ? setTimeout(abort, timeout) : undefined;
    signal?.addEventListener('abort', abort, { once: true });
    child.once('error', () => finish(null, '파일 저장 도구를 실행하지 못했습니다. SwapDesk를 다시 빌드하거나 설치해 주세요.'));
    child.once('close', status => { if (!timedOut) finish(status); });
    if (signal?.aborted) abort();
    const result = await closed;
    verifyPayload();
    // The duplicated stdin shares our open file offset. A successful helper
    // must have consumed the whole file, including a final short chunk.
    if (!result.error && result.status === 0 && descriptor !== undefined && readSync(descriptor, Buffer.alloc(1), 0, 1, null)) return { ...result, error: '대화 준비 파일 전송을 확인하지 못했습니다.' };
    return result;
  } finally { if (descriptor !== undefined) closeSync(descriptor); }
}
export class ConversationJobs {
  private worker?: Worker;
  private ready = false;
  private queue: Pending[] = [];
  private active?: Pending;
  private deferredCleanup = new Map<string, { root: ConversationRecord['root']; nativeId: string | null; revision: string }>();
  private closing = false;
  private readonly nativeScope = new ChildScope();
  private readonly nativeAbort = new AbortController();
  private disposals = new Map<Promise<void>, string | undefined>();
  private closed?: Promise<void>;
  constructor(readonly entry: string, private readonly nativeRunner: NativeRunner = runConversationNative) {}
  get canDispatchDiscovery() { return this.ready && !!this.worker && !this.active && !this.queue.length; }
  run(request: Request, guard: () => void, key?: string) {
    return this.enqueue(request, guard, key);
  }
  private enqueue(request: Request, guard: () => void, key?: string, recovery?: Pending): Promise<ConversationResult> {
    if (this.closing) return Promise.reject(new Error('앱 종료 중에는 대화 준비를 시작할 수 없습니다.'));
    if (key) { const existing = [this.active, ...this.queue].find(item => item?.key === key); if (existing) return existing.promise; }
    if (this.queue.length >= 16) return Promise.reject(new Error('대화 준비 대기열이 가득 찼습니다. 진행 중인 작업이 끝난 뒤 다시 시도하세요.'));
    let job: ConversationJob;
    try {
      // Read-only discovery dispatches synchronously to an idle worker and
      // guards at handoff. Queued work must also be current on admission.
      if (request.action !== 'discover' || !this.canDispatchDiscovery) guard();
      job = jobSchema.parse({ ...request, version: 1, id: randomUUID() });
    }
    catch (error) { return Promise.reject(error); }
    let resolve!: Pending['resolve'], reject!: Pending['reject'];
    const promise = new Promise<ConversationResult>((done, fail) => { resolve = done; reject = fail; });
    const pending: Pending = { job, guard, recovery, steps: new Set(), cancel: new SharedArrayBuffer(4), resolve, reject, promise, key };
    this.queue.push(pending);
    try { this.start(); void this.dispatch(); }
    catch { this.fail(new Error('대화 준비 도구를 시작하지 못했습니다.')); }
    return promise;
  }
  private start() {
    if (this.worker) { this.worker.ref(); return; }
    const path = join(dirname(this.entry.replace(/\/app\.asar\//, '/app.asar.unpacked/')), 'conversation-worker.cjs');
    if (!existsSync(path)) { this.fail(new Error('대화 준비 도구가 없습니다. SwapDesk를 다시 빌드하거나 설치하세요.')); return; }
    const worker = new Worker(path, { resourceLimits: { maxOldGenerationSizeMb: 256 } }); this.worker = worker;
    const startup = setTimeout(() => { if (this.worker === worker && !this.ready) this.fail(new Error('대화 준비 도구 시작 시간이 초과됐습니다. 앱을 다시 시작하세요.')); }, 10000); startup.unref();
    worker.on('message', async (raw: unknown) => {
      if (this.worker !== worker) return;
      try {
        const message = workerResponseSchema.parse(raw);
        if (message.type === 'ready') { clearTimeout(startup); this.ready = true; this.dispatch(); return; }
        const active = this.active;
        if (!active?.posted || message.id !== active.job.id) throw new Error('대화 준비 응답의 작업 ID가 일치하지 않습니다.');
        if (message.type === 'native') {
          void this.track(active, this.invokeNative(active, message)); return;
        }
        if (message.type === 'recovery') {
          const approved = active.job.ledger && active.record && conversationRevision(active.record) === message.revision;
          settleNative(message.reply, { status: approved ? 0 : null, stdout: '', stderr: '' });
          return;
        }
        if (message.type === 'checkpoint') {
          try {
            active.guard(); if (Atomics.load(new Int32Array(active.cancel), 0) || !active.record || active.job.dryRun) throw new Error();
            const write = active.job.ledger ? checkpointConversationRecord(active.record, () => this.checkPending(active)) : this.createRecord(active, 'publishing');
            if (write) {
              await this.track(active, write);
              this.checkPending(active);
              verifyConversationRecord(active.record);
            }
            settleNative(message.reply, { status: 0, stdout: '', stderr: '' });
          } catch (cause) { settleNative(message.reply, refusal(cause, '대화 상태 저장 승인을 확인하지 못했습니다. 작업 기록을 보존했습니다.')); }
          return;
        }
        if (message.ok) {
          try {
            active.guard();
            if (Atomics.load(new Int32Array(active.cancel), 0)) throw new Error('대화 준비가 취소됐습니다.');
            if (active.record && active.job.ledger && active.job.action !== 'recover') {
              await this.track(active, completeConversationRecord(active.record, () => this.checkPending(active)));
              this.checkPending(active);
            }
            active.resolve(message.result);
          } catch (error) {
            if (this.active !== active) return;
            active.reject(error instanceof Error ? error : new Error('대화 준비 결과를 반영하지 못했습니다.'));
            this.dispose(active, this.recover(active));
          }
        } else {
          await Promise.allSettled(active.steps);
          if (this.active !== active) return;
          await this.releaseOwner(active);
          if (this.active !== active) return;
          active.reject(message.goalId ? new CodexGoalConflict(message.goalId, [], {}, message.error) : new Error(message.error));
        }
        this.active = undefined; this.dispatch();
      } catch { if (this.worker === worker) this.fail(new Error('대화 준비 도구의 응답을 확인하지 못했습니다. 작업 기록과 원본을 보존했습니다.')); }
    });
    worker.on('error', error => { if (this.worker === worker) this.fail(explained('대화 준비 도구가 중단됐습니다. 보존 기록을 확인한 뒤 다시 시도하세요.', error)); });
    worker.on('exit', () => { if (this.worker === worker) { this.worker = undefined; this.ready = false; if (this.active || this.queue.length) this.fail(new Error('대화 준비 도구가 종료됐습니다. 작업 기록과 원본을 보존했습니다.')); } });
  }
  private track(pending: Pending, step: Promise<void> | void) {
    if (!step) return;
    const task = step.finally(() => pending.steps.delete(task));
    pending.steps.add(task);
    return task;
  }
  private checkPending(pending: Pending) {
    if (this.active !== pending || this.closing || Atomics.load(new Int32Array(pending.cancel), 0)) throw new Error('대화 준비가 취소됐습니다.');
    pending.guard();
    for (const root of pending.job.roots) verifyDirectory(root);
  }
  private async dispatch() {
    if (!this.ready || !this.worker || this.active) return;
    const pending = this.queue.shift();
    if (!pending) { this.worker.unref(); return; }
    const worker = this.worker;
    this.active = pending;
    // Transfer cleanup only at dispatch. Rejected admissions and cancelled
    // queue entries still belong to the original job.
    if (pending.recovery) {
      pending.record = pending.recovery.record;
      pending.recovery.record = undefined;
      pending.recovery = undefined;
    }
    try {
      this.checkPending(pending);
      if (this.deferredCleanup.size && reconcilesConversation(pending.job)) {
        await this.track(pending, this.retryCleanup(pending));
        this.checkPending(pending);
      }
      if (!pending.job.dryRun && ['resume', 'transfer', 'workspace'].includes(pending.job.action)) {
        const target = pending.job.target ?? pending.job.account;
        if (ownerBirth === undefined) { try { ownerBirth = processBirth(process.pid); } catch { ownerBirth = ''; } }
        const source = pending.job.account;
        pending.record = { version: 1, id: pending.job.id, provider: target.provider, nativeId: pending.job.session.nativeId, root: target.root, phase: 'prepared', transactions: [], owner: { pid: process.pid, birth: ownerBirth }, source: { id: source.id, name: source.name, directory: source.directory } };
        if (recordsBeforeReading(pending.job)) {
          await this.track(pending, this.createRecord(pending, 'prepared'));
          this.checkPending(pending);
          verifyConversationRecord(pending.record);
        }
      }
      pending.posted = true;
      worker.postMessage({ type: 'job', job: pending.job, cancel: pending.cancel });
    } catch (error) {
      if (this.active !== pending) return; // Worker disposal owns any unfinished journal.
      await this.releaseOwner(pending);
      if (this.active !== pending) return;
      pending.reject(error instanceof Error ? error : new Error('대화 준비를 시작하지 못했습니다.'));
      this.active = undefined;
      void this.dispatch();
    }
  }
  private createRecord(pending: Pending, phase: 'prepared' | 'publishing') {
    pending.record!.phase = phase;
    return prepareConversationRecord(pending.job, pending.record!, () => this.checkPending(pending));
  }
  private async invokeNative(pending: Pending, request: NativeRequest) {
    let result: NativeResponse;
    try {
      const { argv } = request, action = argv[0], selected = pending.job.target ?? pending.job.account;
      const recoveryRoots = pending.job.action === 'workspace' ? pending.job.roots : [selected.root];
      const recoveryRoot = action === 'record' ? recoveryRoots.find(root => root.path === argv[1] && root.dev === argv[2] && root.ino === argv[3]) : undefined;
      const target = recoveryRoot ? { ...selected, root: recoveryRoot } : selected;
      let verifyIdentity: (() => void) | undefined, recoveringAbandoned = false;
      if (action === 'identity') {
        if (argv.length !== 4 || request.payload || !/^\d+$/.test(argv[2]) || !/^\d+$/.test(argv[3])) throw new Error('허용되지 않은 대화 검사 요청입니다.');
        const profiles = [pending.job.account, ...(pending.job.target ? [pending.job.target] : []), ...pending.job.profiles];
        const root = pending.job.roots.find(root => root.path === argv[1]) ?? pending.job.roots.find(root => {
          const profile = profiles.find(profile => profile.provider === pending.job.account.provider && profile.root.path === root.path && profile.root.dev === root.dev && profile.root.ino === root.ino);
          if (!profile) return false;
          try {
            const path = relativeConversationPath(root.path, argv[1]);
            const parents = profile.provider === 'codex' ? /^(sessions|archived_sessions)(\/[^/]+)*$/ : /^projects(\/[^/]+)*$/;
            // Publication history validation pins its own records folder alongside transcript parents.
            return join(root.path, path) === argv[1] && (parents.test(path) || path === '.swapdesk-publications' || pending.job.action === 'workspace' && recoverableFolder(profile.provider, path.split('/')[0]));
          } catch { return false; }
        });
        if (!root) throw new Error('대화 검사 대상이 요청한 계정과 다릅니다.');
        const directory = { requested: argv[1], path: argv[1], dev: argv[2], ino: argv[3] };
        verifyIdentity = () => {
          pending.guard(); if (Atomics.load(new Int32Array(pending.cancel), 0)) throw new Error('대화 준비가 취소됐습니다.');
          verifyDirectory(root); verifyDirectory(directory);
        };
        verifyIdentity();
      } else if (action === 'workspace-move' || action === 'workspace-detach') {
        const source = pending.job.account.root, root = selected.root;
        if (pending.job.action !== 'workspace' || pending.job.dryRun || !pending.record || request.payload || argv.length !== 13
          || argv[1] !== source.path || argv[2] !== source.dev || argv[3] !== source.ino || argv[9] !== root.path || argv[10] !== root.dev || argv[11] !== root.ino
          || !argv.slice(5, 9).every(value => /^\d+$/.test(value)) || argv[4].split('/')[0] !== pending.job.folder
          || !workspaceFolders[selected.provider].includes(pending.job.folder!) || relativeConversationPath(source.path, join(source.path, argv[4])) !== argv[4]
          || (action === 'workspace-move' ? argv[12] !== argv[4] : !/^\.swapdesk-workspace-retained-[a-f0-9-]{36}$/.test(argv[12]))) throw new Error('공유 파일 이동 대상이 요청한 폴더와 다릅니다.');
        pending.guard(); if (Atomics.load(new Int32Array(pending.cancel), 0)) throw new Error('대화 준비가 취소됐습니다.');
        verifyDirectory(source); verifyDirectory(root); verifyConversationRecord(pending.record);
      } else {
        if (!['probe', 'publish', 'record'].includes(action) || argv.length < 11 || (argv.length - 11) % 7 || argv[10] !== 'transcript') throw new Error('허용되지 않은 대화 저장 요청입니다.');
        const destination = target.provider === 'codex' ? /^(sessions|archived_sessions)\/.+\.jsonl$/ : /^projects\/.+\.jsonl$/;
        const folder = argv[4].split('/')[0];
        const selectedWorkspaceFile = pending.job.action === 'workspace' && folder === pending.job.folder
          && (argv[4].endsWith('.jsonl') || pending.job.workspaceChoices?.some(choice => choice.path === argv[4] && choice.use === 'original'));
        // The record command below also verifies ownership of this exact transaction and destination.
        const workspaceDestination = workspaceFolders[target.provider].includes(folder) && selectedWorkspaceFile || action === 'record' && recoverableFolder(target.provider, folder);
        if (argv[1] !== target.root.path || argv[2] !== target.root.dev || argv[3] !== target.root.ino || !(destination.test(argv[4]) || workspaceDestination) || relativeConversationPath(target.root.path, join(target.root.path, argv[4])) !== argv[4]) throw new Error('대화 저장 대상이 요청한 계정과 다릅니다.');
        const identity = (dev: string, ino: string, digest: string) => dev === '-' && ino === '-' && digest === '-' || /^\d+$/.test(dev) && /^\d+$/.test(ino) && /^[a-f0-9]{64}$/.test(digest);
        if (!identity(argv[5], argv[6], argv[7]) || !/^[a-f0-9]{64}$/.test(argv[8]) || !/^[a-f0-9-]{36}$/.test(argv[9])) throw new Error('대화 저장 식별자가 올바르지 않습니다.');
        for (let i = 11; i < argv.length; i += 7) {
          const root = pending.job.roots.find(root => root.path === argv[i] && root.dev === argv[i+1] && root.ino === argv[i+2]);
          if (!root || relativeConversationPath(root.path, join(root.path, argv[i+3])) !== argv[i+3] || !identity(argv[i+4], argv[i+5], argv[i+6])) throw new Error('대화 원본 검증 요청을 확인할 수 없습니다.');
          verifyDirectory(root);
        }
        verifyDirectory(target.root);
        if (action === 'record') {
          const owned = pending.record?.transactions.some(t => t.id === argv[9] && t.destination === argv[4]);
          recoveringAbandoned = !owned && conversationRecords(target.root.path).some(record => record.id !== pending.job.id && !conversationOwnerActive(record) && record.transactions.some(t => t.id === argv[9] && t.destination === argv[4]));
          if (!owned && !recoveringAbandoned) throw new Error('이 작업이 소유하지 않은 보존 기록입니다.');
        } else {
          pending.guard(); if (Atomics.load(new Int32Array(pending.cancel), 0)) throw new Error('대화 준비가 취소됐습니다.');
        }
        if (action !== 'probe') {
          if (!request.payload || !recoveringAbandoned && (pending.job.dryRun || !pending.record)) throw new Error('대화 저장의 준비 기록이 없습니다.');
          const path = join(target.root.path, '.swapdesk-conversation-payloads', `${pending.job.id}-${request.requestId}.bin`);
          if (request.payload.path !== path || request.payload.root.path !== join(target.root.path, '.swapdesk-conversation-payloads')) throw new Error('대화 준비 파일이 작업 소유 폴더에 없습니다.');
          if (action === 'publish') {
            if (!pending.record) throw new Error('대화 저장의 준비 기록이 없습니다.');
            const transaction = { id: argv[9], destination: argv[4], incomingSize: request.payload.size };
            await addConversationTransaction(pending.record, transaction, { job: pending.job, guard: () => this.checkPending(pending) });
            this.checkPending(pending);
          }
          if (!recoveringAbandoned && pending.record) verifyConversationRecord(pending.record);
        } else {
          if (request.payload) throw new Error('대화 검사 요청에는 파일을 보낼 수 없습니다.');
          // A publication starts with this probe, before its payload is written.
          if (pending.record && !pending.job.ledger) {
            await this.createRecord(pending, 'prepared');
            this.checkPending(pending);
            verifyConversationRecord(pending.record);
          }
        }
      }
      result = await this.nativeRunner(publicationBinary(this.entry), request, { scope: this.nativeScope, signal: this.nativeAbort.signal });
      verifyIdentity?.();
      if (this.nativeAbort.signal.aborted) result = { status: null, stdout: '', stderr: '', error: '앱 종료로 대화 저장 결과를 확정하지 못했습니다. 작업 기록을 보존했습니다.' };
    } catch (cause) { result = refusal(cause, '대화 저장 승인을 확인하지 못했습니다. 작업 기록과 원본을 보존했습니다.'); }
    try { settleNative(request.reply, result); }
    catch { settleNative(request.reply, { status: null, stdout: '', stderr: '', error: '대화 저장 응답 범위를 확인하지 못했습니다. 작업 기록을 보존했습니다.' }); }
  }
  // A retired worker can be draining a different profile while the new
  // worker accepts a job. Only shutdown must wait for both reservations.
  private dispose(pending: Pending | undefined, work: Promise<void>) {
    const disposal = work.finally(() => this.disposals.delete(disposal));
    this.disposals.set(disposal, pending?.job.session.id);
    void disposal.catch(() => {});
  }
  private fail(error: Error) {
    const abandoned = this.active, worker = this.worker;
    abandoned?.reject(error); this.active = undefined; this.worker = undefined;
    for (const item of this.queue.splice(0)) item.reject(error);
    this.ready = false;
    this.dispose(abandoned, (async () => {
      await Promise.allSettled(abandoned?.steps ?? []);
      await worker?.terminate().catch(() => {});
      if (abandoned?.posted) await this.recover(abandoned);
      else await this.releaseOwner(abandoned);
    })());
  }
  private async recover(abandoned: Pending): Promise<void> {
    if (!abandoned.record) return;
    if (abandoned.record.phase === 'complete' || unconfirmedConversationRecord(abandoned.record)) return this.deferCleanup(abandoned.record);
    if (!abandoned.job.ledger) return;
    if (this.closing || abandoned.job.action === 'recover') return this.releaseOwner(abandoned);
    const { version: _version, id: _id, ...request } = abandoned.job;
    // Carry the last verified journal through worker replacement, even if
    // admission fails before the recovery job can enter the queue.
    try {
      await this.enqueue({ ...request, action: 'recover', dryRun: false }, () => {
        for (const root of request.roots) verifyDirectory(root);
      }, undefined, abandoned);
    } catch { await this.releaseOwner(abandoned); }
  }
  private releaseOwner(pending?: Pending) {
    const record = pending?.record;
    if (!pending || record?.owner?.pid !== process.pid || record.owner.birth !== ownerBirth) return;
    if (record.phase === 'complete' || unconfirmedConversationRecord(record)) return this.deferCleanup(record);
    if (!pending.job.ledger) return;
    return pending.release ??= this.track(pending, releaseConversationOwner(record).catch(() => {
      if (record.owner) this.deferCleanup(record);
    }));
  }
  // Never decide a PID is stale. Retain only an exact readback for this
  // queue's finished work. Older failures still require normal restart recovery.
  private deferCleanup(record: ConversationRecord) {
    record = unconfirmedConversationRecord(record) ?? record;
    if (this.closing || record.owner?.pid !== process.pid || record.owner.birth !== ownerBirth) return;
    try {
      verifyDirectory(record.root);
      try { verifyConversationRecord(record); }
      catch (error) { if (!(error as NodeJS.ErrnoException).code || (error as NodeJS.ErrnoException).code === 'ENOENT') return; } // The worker may already have recovered it.
    } catch { /* A temporarily unavailable root must match again before use. */ }
    this.deferredCleanup.set(record.id, { root: record.root, nativeId: record.nativeId, revision: conversationRevision(record) });
    if (this.deferredCleanup.size > 128) this.deferredCleanup.delete(this.deferredCleanup.keys().next().value!);
  }
  private async retryCleanup(pending: Pending) {
    const { job } = pending;
    const roots = job.action === 'workspace' ? job.roots : [(job.target ?? job.account).root];
    for (const [id, saved] of this.deferredCleanup) {
      const root = roots.find(r => r.path === saved.root.path && r.dev === saved.root.dev && r.ino === saved.root.ino);
      if (!root || job.action !== 'workspace' && job.session.nativeId !== saved.nativeId) continue;
      this.checkPending(pending);
      verifyDirectory(saved.root);
      const path = join(root.path, '.swapdesk-conversation-jobs', `${id}.json`);
      if (!existsSync(path)) continue;
      const record = readConversationRecord(root, path, job.entry, 'current');
      if (conversationRevision(record) !== saved.revision) continue;
      const guard = () => { this.checkPending(pending); verifyDirectory(saved.root); };
      try {
        if (record.phase === 'complete') await completeConversationRecord(record, guard);
        else await releaseConversationOwner(record, guard);
      } catch (error) {
        // A second directory failure can itself leave a new verified inode.
        if (record.owner) this.deferCleanup(record);
        else this.deferredCleanup.delete(id);
        throw error;
      }
      this.deferredCleanup.delete(id);
    }
  }
  cancel(sessionId: string) {
    for (const pending of [this.active, ...this.queue]) if (pending?.job.session.id === sessionId) Atomics.store(new Int32Array(pending.cancel), 0, 1);
    for (const pending of this.queue.filter(item => item.job.session.id === sessionId)) { this.queue.splice(this.queue.indexOf(pending), 1); pending.reject(new Error('대화 준비가 취소됐습니다.')); }
  }
  cancelAll() {
    if (this.active) Atomics.store(new Int32Array(this.active.cancel), 0, 1);
    for (const item of this.queue.splice(0)) { Atomics.store(new Int32Array(item.cancel), 0, 1); item.reject(new Error('앱 종료로 대화 준비를 취소했습니다.')); }
  }
  has(sessionId: string) { return [this.active, ...this.queue].some(item => item?.job.session.id === sessionId) || [...this.disposals.values()].includes(sessionId); }
  close(deadline = performance.now() + 10000): Promise<void> {
    if (this.closed) return this.closed;
    this.closing = true; const abandoned = this.active;
    this.cancelAll();
    this.closed = (async () => {
      let abortTimer: NodeJS.Timeout | undefined, deadlineTimer: NodeJS.Timeout | undefined;
      const cancelled = new Error('앱 종료로 대화 준비를 취소했습니다. 원본과 미완료 작업 기록을 보존했습니다.');
      const cleanup = (async () => {
        await abandoned?.promise.catch(() => {}); await Promise.allSettled(abandoned?.steps ?? []);
        await Promise.all([...this.disposals.keys()]);
        await this.nativeScope.shutdown();
        const worker = this.worker; this.worker = undefined; this.ready = false; await worker?.terminate().catch(() => {});
        await this.releaseOwner(abandoned);
      })();
      abortTimer = setTimeout(() => { this.nativeAbort.abort(cancelled); void this.nativeScope.shutdown().catch(() => {}); }, Math.max(0, deadline - performance.now() - 2000));
      try {
        await Promise.race([cleanup, new Promise<void>((_, reject) => {
          deadlineTimer = setTimeout(() => {
            this.nativeAbort.abort(cancelled); const abandoned = this.active; abandoned?.reject(cancelled); this.active = undefined;
            const worker = this.worker; this.worker = undefined; this.ready = false;
            this.dispose(abandoned, (async () => {
              await worker?.terminate().catch(() => {});
              await Promise.allSettled(abandoned?.steps ?? []);
              await this.releaseOwner(abandoned);
            })());
            reject(new Error('대화 준비 도구의 종료를 확인하지 못했습니다. 미완료 작업 기록을 보존했습니다.'));
          }, Math.max(0, deadline - performance.now()));
        })]);
      } finally { if (abortTimer) clearTimeout(abortTimer); if (deadlineTimer) clearTimeout(deadlineTimer); }
    })(); return this.closed;
  }
}
