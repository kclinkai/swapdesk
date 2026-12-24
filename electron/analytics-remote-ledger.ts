import { Worker, type MessagePort } from 'node:worker_threads';
import * as z from 'zod';
import { UsageLedger, LedgerDamaged, ledgerDamaged, ledgerBusy as usageLedgerBusy } from './usage-ledger';
import { errorMessage } from './system-error';
import type { AnalyticsPage } from '../shared/analytics';

const remoteSchema = z.object({
  id: z.string().uuid(), authorization: z.string().max(128).optional(), name: z.string().max(160),
  status: z.enum(['ready', 'offline', 'unsupported', 'partial', 'revoked']),
  fetchedAt: z.number().int().nonnegative().nullable(), origin: z.string().uuid().nullable(),
  from: z.number().int().nonnegative(), to: z.number().int().nonnegative(),
  cursor: z.string().regex(/^[a-f0-9]{64}$/).nullable(), revision: z.number().int().nonnegative().default(0),
  version: z.union([z.literal(1), z.literal(2), z.literal(3)]).default(1), tracked: z.boolean().optional(),
  segmentFrom: z.number().int().nonnegative().optional(), segmentPartial: z.boolean().optional(),
  completed: z.object({ from: z.number(), to: z.number(), origin: z.string().uuid(), revision: z.number().int().nonnegative() }).strict().optional(),
  scoped: z.boolean().optional(), collectedAt: z.number().int().nonnegative().nullable().optional(),
}).strict();
export type Remote = z.infer<typeof remoteSchema>;
const remotesSchema = z.array(remoteSchema).max(128);

export function readRemotes(ledger: UsageLedger): Remote[] {
  const bytes = ledger.metadata('remote-devices');
  if (!bytes) return [];
  try {
    // v4 could mark a range complete despite dropping copies owned by a different origin.
    return remotesSchema.parse(JSON.parse(bytes)).map(value=>value.scoped?value:{
      ...value, cursor:null, completed:undefined, tracked:false, segmentFrom:undefined, segmentPartial:undefined,
      status:value.status==='ready'&&value.tracked?'partial' as const:value.status,
    });
  }
  catch { throw new Error('기기별 분석 이력이 손상됐습니다. 원본을 보존하세요.'); }
}

type Initial = { origin: string; offset: number; known: Remote[]; revisions: Map<string, number> };
type PageImport = { page: AnalyticsPage; from: number; to: number; requestCursor: string | null; partial: boolean; askedAt?: number };
type Interrupted = Pick<Remote,'id'|'authorization'>;
type Operation =
  | { kind: 'initial' }
  | { kind: 'publish'; remote: Remote; boundOrigin?: string | null; batch?: PageImport }
  | { kind: 'rotate'; offset: number; interrupted: Interrupted[] };

type Request = { id: number; operation: Operation } | { close: true };
type Reply =
  | { id: number; grantCheck: Int32Array<SharedArrayBuffer> }
  | { id: number; ok: true; initial?: Initial }
  | { id: number; ok: false; message: string; damaged: boolean };

export class RemoteUsageLedger {
  private worker: Worker;
  private exit: Promise<void>;
  private failure?: Error;
  private closing = false;
  private closeTimer?: NodeJS.Timeout;
  private sequence = 0;
  private pending = new Map<number, {
    grantCheck?: Int32Array<SharedArrayBuffer>; authorized?: () => boolean; resolve: (result?: Initial) => void; reject: (error: Error) => void;
  }>();

  constructor(path: string, directory: string, private signal: AbortSignal) {
    this.worker = new Worker(path, { workerData: { task: 'remote', directory }, resourceLimits: { maxOldGenerationSizeMb: 128 } });
    const cancel = () => this.refreshGrants();
    this.signal.addEventListener('abort', cancel, { once: true });
    this.exit = new Promise<void>(resolve => {
      this.worker.on('error', error => { this.failure ??= error; });
      this.worker.once('exit', () => {
        if (this.closeTimer) { clearTimeout(this.closeTimer); this.closeTimer = undefined; }
        this.signal.removeEventListener('abort', cancel);
        this.failure ??= new Error('기기별 사용량 기록 작업이 종료됐습니다.');
        for (const task of this.pending.values()) task.reject(this.failure);
        this.pending.clear();
        resolve();
      });
    });
    this.worker.on('message', (reply: Reply) => {
      const task = this.pending.get(reply.id);
      if ('grantCheck' in reply) {
        if (task) task.grantCheck = reply.grantCheck;
        Atomics.store(reply.grantCheck, 0, this.allowed(task?.authorized) ? 1 : -1);
        Atomics.notify(reply.grantCheck, 0);
        return;
      }
      if (!task) return;
      this.pending.delete(reply.id);
      if (reply.ok) task.resolve(reply.initial);
      else task.reject(reply.damaged ? new LedgerDamaged(reply.message) : new Error(reply.message));
    });
  }

  private allowed(authorized?: () => boolean) {
    try { return !this.signal.aborted && authorized?.() === true; }
    catch { return false; }
  }
  refreshGrants() {
    for (const { grantCheck, authorized } of this.pending.values()) {
      if (grantCheck && Atomics.load(grantCheck, 0) === 1 && !this.allowed(authorized)) Atomics.store(grantCheck, 0, -1);
    }
  }

  private run(operation: Operation, authorized?: () => boolean): Promise<Initial | undefined> {
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => {
      const id = ++this.sequence;
      this.pending.set(id, { resolve, reject, authorized });
      try { this.worker.postMessage({ id, operation } satisfies Request); }
      catch (error) { this.pending.delete(id); reject(error); }
    });
  }

  async initial(): Promise<Initial> {
    const result = await this.run({ kind: 'initial' });
    if (!result) throw new Error('기기별 사용량 기록의 현재 상태를 읽지 못했습니다.');
    return result;
  }
  publish(remote: Remote, authorized: () => boolean, boundOrigin?: string | null, batch?: PageImport) {
    return this.run({ kind: 'publish', remote, boundOrigin, batch }, authorized);
  }
  rotate(offset: number, interrupted:Interrupted[]) { return this.run({ kind: 'rotate', offset, interrupted }); }
  close(graceMs = 1500) {
    if (!this.closing) {
      this.closing = true;
      this.refreshGrants();
      try { this.worker.postMessage({ close: true } satisfies Request); }
      catch { void this.worker.terminate().catch(() => {}); }
      if (!this.failure) {
        this.closeTimer = setTimeout(() => {
          this.closeTimer = undefined;
          void this.worker.terminate().catch(() => {});
        }, graceMs);
        this.closeTimer.unref();
      }
    }
    return this.exit;
  }
}

const BUSY_ERRCODES = new Set([5, 6, 261, 517]);
const BUSY_STRING_CODES = new Set(['SQLITE_BUSY', 'SQLITE_LOCKED', 'SQLITE_BUSY_RECOVERY', 'SQLITE_BUSY_SNAPSHOT']);

export function ledgerBusy(error: unknown): boolean {
  if (usageLedgerBusy(error)) return true;
  if (!error || typeof error !== 'object') return false;
  const record = error as { errcode?: unknown; code?: unknown; errstr?: unknown };
  if (typeof record.errcode === 'number') {
    if (BUSY_ERRCODES.has(record.errcode) || (record.errcode & 0xff) === 5 || (record.errcode & 0xff) === 6) return true;
  }
  if (typeof record.code === 'string' && BUSY_STRING_CODES.has(record.code)) return true;
  if (typeof record.errstr === 'string' && (BUSY_STRING_CODES.has(record.errstr) || /database (?:table )?is locked/i.test(record.errstr))) return true;
  return false;
}

// Never hold a database lock while waiting on main, where price and quota updates can write.
// If a different writer wins after our grant check, wait off-main and check the grant again.
function writeIfGranted(ledger: UsageLedger, busyTimeout: number, checkGrant: () => Int32Array<SharedArrayBuffer>, write: () => void) {
  const revoked = Symbol('revoked');
  for (;;) {
    const grant = checkGrant();
    if (Atomics.load(grant, 0) !== 1) return;
    ledger.db.exec('PRAGMA busy_timeout=0');
    try {
      ledger.transaction(() => {
        write();
        // Main can invalidate a page in progress without waiting for this writer.
        if (Atomics.load(grant, 0) !== 1) throw revoked;
      });
      return;
    } catch (error) {
      if (error === revoked) return;
      if (!ledgerBusy(error)) throw error;
    } finally {
      ledger.db.exec(`PRAGMA busy_timeout=${busyTimeout}`);
    }
    ledger.transaction(() => {});
  }
}

export function runRemoteLedger(port: MessagePort, directory: string) {
  const ledger = new UsageLedger(directory);
  const busyTimeout = Number(ledger.db.prepare('PRAGMA busy_timeout').get()!.timeout);
  port.once('close', () => ledger.close());
  port.on('message', (request: Request) => {
    if ('close' in request) { port.close(); return; }
    const { id, operation } = request;
    try {
      let initial: Initial | undefined;
      if (operation.kind === 'initial') {
        initial = ledger.transaction(() => ({
          origin: ledger.origin,
          known: readRemotes(ledger),
          revisions: ledger.peerRevisions(),
          offset: Number(ledger.metadata('remote-index')) || 0,
        }), true);
      } else if (operation.kind === 'rotate') {
        ledger.transaction(()=>{
          const {offset,interrupted}=operation;
          if(ledger.metadata('remote-index')!==String(offset))ledger.setMetadata('remote-index',String(offset));
          if(!interrupted.length)return;
          const current=readRemotes(ledger);
          let changed=false;
          for(const value of current){
            if(value.status==='ready'&&interrupted.some(peer=>value.id===peer.id&&value.authorization===peer.authorization)){
              value.status='partial';
              changed=true;
            }
          }
          if(changed)ledger.setMetadata('remote-devices',JSON.stringify(current));
        });
      } else {
        const { remote, boundOrigin, batch } = operation;
        const checkGrant = () => {
          const grantCheck = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
          port.postMessage({ id, grantCheck } satisfies Reply);
          Atomics.wait(grantCheck, 0, 0, 9000);
          return grantCheck;
        };
        writeIfGranted(ledger, busyTimeout, checkGrant, () => {
          const current = readRemotes(ledger);
          if (boundOrigin && !current.some(value => value.id === remote.id && value.authorization === remote.authorization && value.origin === boundOrigin)) return;
          if (batch) {
            const { page, from, to, requestCursor, partial, askedAt } = batch;
            const revision = page.version === 1 ? 0 : page.revision;
            if (!ledger.importRemote(page.events, page.origin, revision, page.version, remote.id, current, askedAt)) throw new Error('이전 기기 분석 보정 응답입니다.');
            if (page.version === 3 && !page.unchanged) {
              const started = ledger.recordPeerPage(remote.id, page.origin, from, to, revision, requestCursor, page.events, page.next);
              if (started === null) {
                remote.cursor = null;
                remote.completed = undefined;
                remote.status = 'partial';
              } else if (page.next === null && !partial && remote.completed) remote.completed.revision = started;
            }
          }
          ledger.setMetadata('remote-devices', JSON.stringify([...current.filter(r => r.id !== remote.id), remote].slice(-128)));
        });
      }
      port.postMessage({ id, ok: true, initial } satisfies Reply);
    } catch (error) {
      port.postMessage({ id, ok: false, damaged: ledgerDamaged(error), message: error instanceof Error ? errorMessage(error).slice(0, 600) : '기기별 사용량 기록에 저장하지 못했습니다.' } satisfies Reply);
    }
  });
}
