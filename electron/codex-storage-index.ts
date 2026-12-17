import { isAbsolute } from 'node:path';
import * as z from 'zod';
import type { CodexRpc } from './rpc';

export type StorageThread = {
  id: string; sessionId?: string; path?: string; name?: string; cwd: string; updatedAt: number;
  parents: string[]; archived: boolean; active: boolean; ephemeral: boolean;
};
export type CodexStorageIndex = { threads: StorageThread[]; loaded: Set<string> };
type Reader = Pick<CodexRpc, 'call'>;
const sourceKinds = ['cli', 'vscode', 'exec', 'appServer', 'subAgent', 'subAgentReview', 'subAgentCompact',
  'subAgentThreadSpawn', 'subAgentOther', 'unknown'];
// [] means all providers but only interactive sources.
const scope = { currentAccountOnly: false, modelProviders: [], sourceKinds };
const id = z.guid().toLowerCase();
const text = z.string().min(1);
const path = text.refine(value => isAbsolute(value) && !value.includes('\0'));
const seconds = z.int().nonnegative().max(8_640_000_000_000);
const source = z.union([
  z.enum(['cli', 'vscode', 'exec', 'appServer', 'unknown']),
  z.strictObject({ custom: z.string() }),
  z.strictObject({ subAgent: z.union([
    z.enum(['review', 'compact', 'memory_consolidation']),
    z.strictObject({ other: z.string() }),
    z.strictObject({ thread_spawn: z.object({ parent_thread_id: id, depth: z.int() }) }),
  ]) }),
]);
const thread = z.object({
  id, sessionId: id, cliVersion: z.string(), projectId: z.string().nullable(), source, modelProvider: z.string(),
  name: z.string().nullish(), cwd: path, path: path.nullish(), ephemeral: z.boolean(),
  updatedAt: seconds, createdAt: seconds, historyMode: z.enum(['legacy', 'paginated']).optional(),
  parentThreadId: id.nullish(), forkedFromId: id.nullish(), attachedToThreadId: id.nullish(),
  status: z.union([
    z.object({ type: z.enum(['notLoaded', 'idle', 'systemError']) }),
    z.object({ type: z.literal('active'), activeFlags: z.array(z.enum(['waitingOnApproval', 'waitingOnUserInput'])) }),
  ]),
  canAcceptDirectInput: z.boolean().nullish(), environments: z.array(z.unknown()).nullish(),
  preview: z.string(), turns: z.custom(value => Array.isArray(value) && value.length === 0),
});

function metadata(value: unknown, archived: boolean): StorageThread {
  const row = thread.parse(value);
  const agent = typeof row.source === 'object' && 'subAgent' in row.source ? row.source.subAgent : undefined;
  const spawned = typeof agent === 'object' && 'thread_spawn' in agent ? agent.thread_spawn.parent_thread_id : undefined;
  const parents = new Set<string>();
  for (const parent of [row.forkedFromId, row.parentThreadId, row.attachedToThreadId, spawned]) if (parent) parents.add(parent);
  // Project only explicit metadata. Thread.preview can contain the user's first message.
  return {
    id: row.id, sessionId: row.sessionId, cwd: row.cwd, updatedAt: Math.max(row.createdAt, row.updatedAt) * 1000,
    ...(row.path && { path: row.path }), ...(row.name && { name: row.name }),
    parents: [...parents].sort(), archived, ephemeral: row.ephemeral,
    active: row.status.type !== 'notLoaded' || row.canAcceptDirectInput != null || row.environments != null ||
      row.source === 'unknown' || typeof row.source !== 'string',
  };
}

function unavailable() { return new Error('Codex 대화 목록을 확인하지 못했습니다. 다시 조회하세요.'); }
type Query = (method: 'thread/list' | 'thread/loaded/list' | 'thread/read', params: object) => Promise<unknown>;
function reader(rpc: Reader, signal?: AbortSignal): Query {
  return async (method, params) => {
    if (!signal) return rpc.call(method, params);
    signal.throwIfAborted();
    let abort!: () => void;
    const stopped = new Promise<never>((_, reject) => { abort = () => reject(unavailable()); });
    signal.addEventListener('abort', abort, { once: true });
    try { return await Promise.race([rpc.call(method, params), stopped]); }
    finally { signal.removeEventListener('abort', abort); }
  };
}

const page = z.strictObject({
  data: z.array(z.unknown()).max(100), nextCursor: text.nullish(),
  backwardsCursor: text.nullish(), readStates: z.record(z.string(), z.unknown()).nullish(),
});
const read = z.strictObject({ thread: z.unknown(), readState: z.record(z.string(), z.unknown()).nullish() });
async function pages(query: Query, method: 'thread/list' | 'thread/loaded/list', filter: object,
  visit: (row: unknown) => void) {
  const seen = new Set<string>();
  let cursor: string | null | undefined;
  do {
    const result = page.parse(await query(method, { ...filter, limit: 100, ...(cursor && { cursor }) }));
    if (result.data.length === 100 && result.nextCursor === undefined) throw unavailable();
    for (const row of result.data) visit(row);
    cursor = result.nextCursor;
    if (cursor) {
      if (seen.has(cursor) || seen.size >= 10_000) throw unavailable();
      seen.add(cursor);
    }
  } while (cursor);
}

async function loadedThreads(query: Query) {
  const loaded = new Set<string>();
  await pages(query, 'thread/loaded/list', {}, value => {
    const key = id.parse(value);
    if (loaded.has(key)) throw unavailable();
    loaded.add(key);
  });
  return loaded;
}

export async function readStorageIndex(rpc: Reader, signal?: AbortSignal): Promise<CodexStorageIndex> {
  const stop = new AbortController();
  try {
    const query = reader(rpc, signal ? AbortSignal.any([signal, stop.signal]) : stop.signal);
    const byId = new Map<string, StorageThread>(), paths = new Set<string>();
    // A DB-only listing can miss files created since app-server started, including descendants.
    // The two scopes have independent cursors. Preserve their order regardless
    // of reply order and check loaded threads only after both lists are complete.
    const [active, archive] = await Promise.all([false, true].map(async archived => {
      const threads: StorageThread[] = [];
      // includeAttachedThreads requires a nonempty title search. Query hidden attachments by owner at verification.
      await pages(query, 'thread/list', { ...scope, archived, useStateDbOnly: false }, value => {
        const row = metadata(value, archived);
        const other = byId.get(row.id);
        if (row.path && paths.has(row.path)) throw unavailable();
        if (row.path) paths.add(row.path);
        if (other) {
          if (!row.path || !other.path) throw unavailable();
          // Keep the family evidence from both physical copies, but neither may be removed.
          other.active = row.active = true;
        }
        byId.set(row.id, row);
        threads.push(row);
      });
      return threads;
    }));
    const loaded = await loadedThreads(query);
    signal?.throwIfAborted();
    return { threads: active.concat(archive), loaded };
  } catch {
    stop.abort();
    throw unavailable();
  }
}

export async function verifyStorageThread(rpc: Reader, expected: StorageThread, signal?: AbortSignal, cutoff?: number):
  Promise<true | 'active' | 'changed' | 'dependent' | 'incomplete' | 'recent'> {
  if (expected.parents.length) return 'dependent';
  if (expected.active) return 'active';
  if (expected.ephemeral || !expected.path) return 'changed';
  try {
    const query = reader(rpc, signal), threadId = id.parse(expected.id);
    const current = metadata(read.parse(await query('thread/read', { threadId, includeTurns: false })).thread, expected.archived);
    // read uses rollout timestamps, list can use mtime. The caller rechecks the actual file and archive location.
    if (current.id !== expected.id || current.sessionId !== expected.sessionId || current.path !== expected.path ||
      current.cwd !== expected.cwd || current.name !== expected.name || current.ephemeral) return 'changed';
    if (current.parents.length) return 'dependent';
    if (current.active) return 'active';
    if (cutoff !== undefined && Math.max(expected.updatedAt, current.updatedAt) > cutoff) return 'recent';
    // Ordinary listings can hide attached threads, including empty ones. One match suffices to protect the tree.
    for (const archived of [false, true]) {
      for (const relationship of [{ ancestorThreadId: threadId }, { attachedToThreadId: threadId }]) {
        const related = page.parse(await query('thread/list', { ...scope, archived, ...relationship, limit: 1, useStateDbOnly: true }));
        if (related.data.length) return 'dependent';
        if (related.nextCursor) return 'incomplete';
      }
    }
    const loaded = await loadedThreads(query);
    signal?.throwIfAborted();
    return loaded.has(threadId) ? 'active' : true;
  } catch { throw unavailable(); }
}
