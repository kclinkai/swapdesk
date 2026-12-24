import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { PastConversation, PastConversationQuery, PastConversations } from '../shared/past-conversations';
import type { Account, Provider } from '../shared/types';
import type { ConversationRoot, IndexedConversation } from './conversation-index';
import { nativeDirectory } from './native-volume';
import { explained } from './operation-error';

type Page = Omit<PastConversations, 'rows'> & { rows: (IndexedConversation & { lastAccountId?: string })[] };
/** `fresh` lists the folders again before the search. */
export type ConversationListRequest = { roots: ConversationRoot[]; fresh: boolean } & (
  { query: PastConversationQuery } | { query?: undefined; root: number; nativeId: string });
export type ConversationListWorkerData = { ledger: string; home: string };
export type ConversationListReply = { page?: Page; ledgerError?: string; found?: IndexedConversation };
export type AccountFolder = { account: Pick<Account, 'id' | 'provider' | 'directory'>; directory: string };
type Waiting = { resolve: (reply: ConversationListReply) => void; reject: (error: Error) => void };

const idleTime = 60_000;
const unread = (cause: unknown) => explained('이전 대화 목록을 읽지 못했습니다. 다시 시도하세요.', cause);

/** Reads the list only while someone looks at it. Closing it stops the worker, which is all that knows the titles. */
export class ConversationList {
  private worker?: Worker;
  private folders: AccountFolder[] = [];
  private failed = 0;
  private roots: ConversationRoot[] = [];
  private readonly waiting = new Map<number, Waiting>();
  private serial = 0;
  private idle?: NodeJS.Timeout;
  private closing = false;
  constructor(private readonly directory: string, private readonly home: string, private readonly access: () => { folders: AccountFolder[]; failed: number }, private readonly report: (error: string) => void) {}

  private refresh() {
    ({ folders: this.folders, failed: this.failed } = this.access());
    const roots = new Map<string, ConversationRoot>();
    for (const { account: { provider }, directory } of this.folders) roots.set(`${provider}:${directory}`, { provider, directory });
    this.roots = [...roots.values()];
  }
  private ask(request: ConversationListRequest): Promise<ConversationListReply> {
    if (this.closing) return Promise.reject(new Error('앱이 종료 중입니다. 새 작업을 시작할 수 없습니다.'));
    const worker = this.worker ??= this.start(), id = ++this.serial;
    clearTimeout(this.idle);
    return new Promise<ConversationListReply>((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      worker.postMessage({ ...request, id });
    }).finally(() => {
      if (this.waiting.size || this.worker !== worker) return;
      clearTimeout(this.idle);
      // A window that reloads or crashes never closes the list.
      this.idle = setTimeout(() => void this.close(), idleTime);
      this.idle.unref();
    });
  }
  private start() {
    const worker = new Worker(join(nativeDirectory, '..', 'conversation-list-worker.cjs'), { workerData: { ledger: join(this.directory, 'usage.sqlite'), home: this.home } satisfies ConversationListWorkerData, resourceLimits: { maxOldGenerationSizeMb: 256 } });
    worker.unref();
    const stop = (error: Error) => {
      if (this.worker !== worker) return;
      this.worker = undefined;
      for (const { reject } of this.waiting.values()) reject(unread(error));
      this.waiting.clear();
    };
    worker.on('message', ({ id, reply, error }: { id: number; reply?: ConversationListReply; error?: string }) => {
      const waiting = this.waiting.get(id); this.waiting.delete(id);
      if (reply) waiting?.resolve(reply); else waiting?.reject(unread(new Error(error)));
    });
    worker.on('error', stop);
    worker.once('exit', () => stop(new Error('대화 목록 작업이 끝났습니다.')));
    return worker;
  }

  private static accounts({ provider, root }: IndexedConversation, folders: AccountFolder[], roots: ConversationRoot[]) {
    const { directory } = roots[root], own = folders.filter(item => item.account.provider === provider && item.directory === directory);
    // Preparing an account that is not connected yet joins it to the shared folder, so it opens these too.
    const shared = own.some(item => item.account.directory !== directory);
    return (shared ? folders.filter(item => item.account.provider === provider) : own).map(item => item.account.id);
  }
  async list(query: PastConversationQuery): Promise<PastConversations> {
    const fresh = query.fresh || !this.worker;
    if (fresh) this.refresh();
    // Another request can read the accounts again before this answer arrives. Its folder numbers belong to these.
    const { folders, roots, failed } = this;
    const { page, ledgerError } = await this.ask({ roots, fresh, query });
    if (fresh && ledgerError) this.report(ledgerError);
    return { ...page!, unreadable: page!.unreadable + failed, rows: page!.rows.map((row): PastConversation => {
      const accountIds = ConversationList.accounts(row, folders, roots);
      return { provider: row.provider, nativeId: row.nativeId, title: row.title, cwd: row.cwd, modifiedAt: row.modifiedAt, accountIds,
        ...(row.lastAccountId && accountIds.includes(row.lastAccountId) && { lastAccountId: row.lastAccountId }), ...(row.provider === 'codex' && !row.originator && { unmarked: true as const }) };
    }) };
  }
  /** Looks in the folder that the account uses now. Preparing it can have moved its conversations to the shared one. */
  async locate(provider: Provider, directory: string, nativeId: string) {
    const find = async (fresh: boolean) => {
      if (fresh) this.refresh();
      const root = this.roots.findIndex(item => item.provider === provider && item.directory === directory);
      return root < 0 ? undefined : (await this.ask({ roots: this.roots, fresh, root, nativeId })).found;
    };
    return this.worker && await find(false) || await find(true);
  }
  async close(final = false) {
    this.closing ||= final;
    clearTimeout(this.idle);
    const worker = this.worker;
    this.worker = undefined;
    for (const { reject } of this.waiting.values()) reject(new Error('이전 대화 목록을 닫았습니다.'));
    this.waiting.clear();
    await worker?.terminate();
  }
}
