import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { readStorageIndex, verifyStorageThread, type StorageThread } from '../electron/codex-storage-index';
import { catalogue } from '../electron/codex-storage-list';
import { emptyState } from '../electron/store';
import { storageResponses } from '../shared/codex-storage';
import type { DeviceWork } from '../shared/devices';

type Params = Record<string, unknown>;
type Call = { method: string; params: Params };
function fake(respond: (method: string, params: Params) => unknown) {
  const calls: Call[] = [];
  return {
    calls,
    async call(method: string, value: unknown = {}) {
      const params = value as Params;
      calls.push({ method, params });
      return respond(method, params);
    },
  };
}
const guid = (n: number) => 'a0000000-1111-7000-8000-' + String(n).padStart(12, '0');
const content = 'example preview that must stay local';
const empty = { data: [], nextCursor: null };
function row(n: number, patch: Params = {}) {
  const id = guid(n);
  return {
    id, sessionId: id, cliVersion: '0.177.3', projectId: null, source: 'cli', modelProvider: 'example',
    preview: content, turns: [], name: null, path: '/example/rollout-' + id + '.jsonl', cwd: '/example/work',
    ephemeral: false, createdAt: 1_700_000_000, updatedAt: 1_700_000_001, status: { type: 'notLoaded' }, ...patch,
  };
}
const expected: StorageThread = {
  id: guid(1), sessionId: guid(1), cwd: row(1).cwd, path: row(1).path, updatedAt: 1_700_000_001_000,
  active: false, archived: false, parents: [], ephemeral: false,
};
const denied = (error: unknown) => error instanceof Error && error.message === 'Codex 대화 목록을 확인하지 못했습니다. 다시 조회하세요.' && !error.cause;
const sources = ['cli', 'vscode', 'exec', 'appServer', 'subAgent', 'subAgentReview', 'subAgentCompact',
  'subAgentThreadSpawn', 'subAgentOther', 'unknown'];

test('shared inventory scopes external work to its profiles and follows observations across yields', async () => {
  const profiles = new Map([['a', '/a'], ['b', '/b']]);
  const location = { id: '0'.repeat(64), path: '/example', kind: 'shared' as const, accounts: ['a', 'b'] };
  const files = Array.from({ length: 256 }, (_, i) => ({
    id: guid(i), physicalId: guid(i), relative: 'rollout-' + guid(i) + '.jsonl', parents: [], archived: false,
    cwd: i % 2 ? '/other/project' : '/example/work', dev: '1', ino: String(i), stamp: '1',
    modifiedAt: 1, bytes: 1, allocatedBytes: 1,
  }));
  const disk = { files, complete: true, folders: [], unreadable: 0 };
  const work: DeviceWork = { id: '1', provider: 'codex', accountId: 'b', name: 'b', project: 'work',
    state: 'running', email: null, identity: null, startedAt: 1 };
  const external = { incomplete: false, work: [work, { ...work, accountId: 'c', state: 'unknown' as const },
    { ...work, provider: 'claude' as const, state: 'unknown' as const }] };
  const scan = async () => (await catalogue({ profiles, location, pins: new Set() }, disk, undefined, 'index',
    { state: emptyState(), external, epoch: 0, inactive: () => true }, new AbortController().signal)).scan.rows;
  const pending = scan();
  await setImmediate();
  external.work = [{ ...work, project: 'project' }];
  const rows = await pending;
  assert.deepEqual(rows.slice(0, 2).map(row => row.reason), ['active', 'unavailable']);
  assert.deepEqual(rows.slice(-2).map(row => row.reason), ['unavailable', 'active']);
  external.work = [{ ...work, state: 'unknown' }];
  assert.ok((await scan()).every(row => row.reason === 'active'));
  external.work = [];
  external.incomplete = true;
  assert.ok((await scan()).every(row => row.reason === 'active'));
  profiles.clear();
  assert.ok((await scan()).every(row => row.reason === 'unavailable'));
});

test('a partial inventory counts linked files once per device and inode without hiding their rows', async () => {
  const location = { id: '0'.repeat(64), path: '/example', kind: 'default' as const, accounts: [] };
  const files = [['1', '7'], ['1', '7'], ['2', '7'], ['1', '8']].map(([dev, ino], i) => ({
    relative: `sessions/rollout-${guid(i)}.jsonl`, dev, ino, stamp: '1', parents: [], archived: false,
    bytes: 6 * 1024 ** 3, allocatedBytes: 4096, modifiedAt: 1, issue: i < 3 ? 'linked' as const : undefined,
  }));
  const { scan } = await catalogue({ profiles: new Map(), location, pins: new Set() },
    { files, complete: false, folders: [], unreadable: 1 }, undefined, 'incomplete',
    { state: emptyState(), external: { incomplete: false, work: [] }, epoch: 0, inactive: () => true },
    new AbortController().signal);
  const view = storageResponses['codexStorage.scan'].parse(scan);
  assert.equal(view.totalAllocatedBytes, 3 * 4096);
  assert.equal(view.unreadable, 1);
  assert.equal(view.issue, 'incomplete');
  assert.equal(view.rows.length, 4);
  assert.ok(view.rows.every(row => row.allocatedBytes === 4096 && row.pinLocked && row.reason));
});

test('cancelling a large inventory while indexing avoids a full reference lookup', async () => {
  const location = { id: '0'.repeat(64), path: '/example', kind: 'default' as const, accounts: [] };
  const files = Array.from({ length: 1024 }, (_, i) => ({
    id: guid(i), physicalId: guid(i), relative: 'sessions/rollout-' + guid(i) + '.jsonl', parents: [], archived: false,
    dev: '1', ino: String(i), stamp: '1', modifiedAt: 1, bytes: 1, allocatedBytes: 1,
  }));
  const abort = new AbortController();
  let queried = false;
  const pending = catalogue({ profiles: new Map(), location, pins: new Set() },
    { files, complete: true, folders: [], unreadable: 0 }, undefined, undefined,
    { state: emptyState(), external: { incomplete: false, work: [] }, epoch: 0, inactive: () => true },
    abort.signal, undefined, {
      list: async () => { queried = true; return new Map(); },
    });
  abort.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(queried, false);
});

test('storage inventory follows all cursors, keeps only explicit titles, and uses thread IDs independently of session trees', async () => {
  const rpc = fake((method, params) => {
    if (method === 'thread/loaded/list') return params.cursor ? { data: [guid(4).toUpperCase()] } : { data: [], nextCursor: 'next' };
    if (params.archived) return { data: [row(4, { name: '작업', sessionId: guid(2), attachedToThreadId: guid(2) })] };
    if (params.cursor) return { data: [row(2, { source: 'vscode' }), row(3, {
      parentThreadId: guid(1).toUpperCase(), forkedFromId: guid(2),
      source: { subAgent: { thread_spawn: { parent_thread_id: guid(1), depth: 1 } } },
    })] };
    return { data: [row(1, { id: guid(1).toUpperCase(), extra: { note: content } })], nextCursor: 'next', backwardsCursor: 'prev' };
  });
  const result = await readStorageIndex(rpc);
  assert.deepEqual(result.threads[0], expected);
  assert.deepEqual(result.threads[2].parents, [guid(1), guid(2)]);
  assert.equal(result.threads[2].active, true);
  assert.deepEqual(result.threads[3], { ...expected, id: guid(4), path: row(4).path, sessionId: guid(2), name: '작업', archived: true, parents: [guid(2)] });
  assert.deepEqual(result.loaded, new Set([guid(4)]));
  assert.ok(!JSON.stringify(result.threads).includes(content));
  const common = { limit: 100, archived: false, sourceKinds: sources, modelProviders: [], currentAccountOnly: false,
    useStateDbOnly: false };
  assert.deepEqual(rpc.calls, [
    { method: 'thread/list', params: common },
    { method: 'thread/list', params: { ...common, archived: true } },
    { method: 'thread/list', params: { ...common, cursor: 'next' } },
    { method: 'thread/loaded/list', params: { limit: 100 } },
    { method: 'thread/loaded/list', params: { limit: 100, cursor: 'next' } },
  ]);
});

test('both storage scopes can read concurrently but finish in display order before loaded threads', async () => {
  let finish!: (result: unknown) => void;
  const first = new Promise(resolve => { finish = resolve; });
  const rpc = fake((method, params) => {
    if (method === 'thread/loaded/list') return { data: [guid(2)] };
    if (!params.archived) return first;
    return { data: [row(1, { path: '/archive/one', parentThreadId: guid(3) }), row(2)] };
  });
  const request = readStorageIndex(rpc);
  await setImmediate();
  assert.deepEqual(rpc.calls.map(call => call.params.archived), [false, true]);
  finish({ data: [row(1, { forkedFromId: guid(4) })] });
  const result = await request;
  assert.deepEqual(result.threads.map(item => [item.archived, item.active, item.parents]), [
    [false, true, [guid(4)]], [true, true, [guid(3)]], [true, false, []],
  ]);
  assert.deepEqual(result.loaded, new Set([guid(2)]));
  assert.equal(rpc.calls.at(-1)!.method, 'thread/loaded/list');
});

test('a failed inventory cancels the other cursor before its late response can start another page', async () => {
  for (const archived of [false, true]) {
    let finish!: (result: unknown) => void;
    const late = new Promise(resolve => { finish = resolve; });
    const rpc = fake((_method, params) => params.archived === archived ? null : late);
    const request = assert.rejects(readStorageIndex(rpc), denied);
    await setImmediate();
    finish({ data: [], nextCursor: 'more' });
    await request;
    await setImmediate();
    assert.deepEqual(rpc.calls.map(call => call.params.archived), [false, true]);
  }
});

test('inventory cost follows pages, not individual threads, and preserves evidence for protected rows', async () => {
  const evidence = [
    { status: { type: 'idle' } }, { status: { type: 'systemError' } }, { status: { type: 'active', activeFlags: ['waitingOnUserInput'] } },
    { canAcceptDirectInput: false }, { environments: [] }, { source: 'unknown' }, { source: { custom: 'example' } },
    { source: { subAgent: { thread_spawn: { depth: 2, parent_thread_id: guid(9) } } } },
  ];
  const rpc = fake((method, params) => {
    if (method !== 'thread/list' || params.archived) return empty;
    if (params.cursor) return { data: [row(101, { ephemeral: true, path: null })] };
    return { data: Array.from({ length: 100 }, (_, i) => row(i + 1, evidence[i])), nextCursor: 'more' };
  });
  const { threads } = await readStorageIndex(rpc);
  assert.equal(rpc.calls.length, 4);
  assert.equal(threads.length, 101);
  assert.ok(threads.slice(0, evidence.length).every(thread => thread.active));
  assert.deepEqual(threads[7].parents, [guid(9)]);
  assert.equal(threads[100].ephemeral, true);
  assert.equal(threads[100].path, undefined);
});

test('physical copies of one thread both stay protected and keep their family evidence', async () => {
  const rpc = fake((_method, p) => p.archived === false ? { data: [
    row(1, { parentThreadId: guid(2) }), row(1, { path: '/example/copy.jsonl', forkedFromId: guid(3) }), row(4),
  ] } : empty);
  const { threads } = await readStorageIndex(rpc);
  assert.deepEqual(threads.map(t => t.active), [true, true, false]);
  assert.deepEqual(threads.map(t => t.parents), [[guid(2)], [guid(3)], []]);
});

test('malformed, duplicate and interrupted inventories fail without exposing preview, turns or RPC diagnostics', async () => {
  for (const result of [
    null, { partial: true, data: [] }, { data: [], nextCursor: '' }, { data: [], nextCursor: 1 },
    { data: [row(1, { turns: [content] })] }, { data: [row(1, { status: { type: 'unexpected' } })] },
    { data: [row(1, { updatedAt: Number.MAX_SAFE_INTEGER })] }, { data: [row(1, { attachedToThreadId: 'invalid' })] },
    { data: [row(1, { sessionId: null })] }, { data: [row(1, { source: 'new-source' })] },
    { data: [row(1, { cwd: 'relative' })] }, { data: [row(1), row(1)] },
  ]) {
    const rpc = fake((_method, p) => p.archived === false ? result : empty);
    await assert.rejects(readStorageIndex(rpc), denied);
  }
  const both = fake(method => method === 'thread/list' ? { data: [row(1)] } : empty);
  await assert.rejects(readStorageIndex(both), denied);
  for (const target of ['thread/list', 'thread/loaded/list']) {
    const loop = fake((method, p) => method === target && !p.archived ? { data: [], nextCursor: p.cursor === 'a' ? 'b' : 'a' } : empty);
    await assert.rejects(readStorageIndex(loop), denied);
    assert.equal(loop.calls.filter(c => c.method === target && !c.params.archived).length, 3);
  }
  const failed = fake((_method, p) => { if (p.archived) throw Error(content); return { data: [row(1)] }; });
  await assert.rejects(readStorageIndex(failed), denied);
  const loaded = fake(method => method === 'thread/loaded/list' ? { data: [guid(1), guid(1).toUpperCase()] } : empty);
  await assert.rejects(readStorageIndex(loaded), denied);
});

test('verification explicitly checks both archived scopes for spawned descendants and hidden attached threads, then loaded pages', async () => {
  const rpc = fake((method, params) => {
    if (method === 'thread/read') return { thread: row(1, { updatedAt: 1_700_000_000 }) };
    if (method === 'thread/loaded/list' && !params.cursor) return { data: [guid(2)], nextCursor: 'next' };
    return empty;
  });
  assert.equal(await verifyStorageThread(rpc, expected), true);
  assert.deepEqual(rpc.calls[0], { method: 'thread/read', params: { threadId: expected.id, includeTurns: false } });
  const checks = [];
  for (const archived of [false, true]) for (const key of ['ancestorThreadId', 'attachedToThreadId']) {
    checks.push({ method: 'thread/list', params: {
      [key]: expected.id, archived, modelProviders: [], currentAccountOnly: false, sourceKinds: sources, limit: 1, useStateDbOnly: true,
    } });
    const found = fake((method, p) => method === 'thread/read' ? { thread: row(1) }
      : p[key] && p.archived === archived ? { data: [row(5)] } : empty);
    assert.equal(await verifyStorageThread(found, expected), 'dependent');
  }
  assert.deepEqual(rpc.calls.slice(1, 5), checks);
  assert.deepEqual(rpc.calls.slice(5), [
    { method: 'thread/loaded/list', params: { limit: 100 } },
    { method: 'thread/loaded/list', params: { limit: 100, cursor: 'next' } },
  ]);
});

test('verification distinguishes changed metadata, related conversations, live use and incomplete pages', async () => {
  for (const [reason, changes] of [
    ['changed', [{ id: guid(2) }, { sessionId: guid(2) }, { name: 'changed' }, { cwd: '/other' },
      { path: null }, { path: '/other.jsonl' }, { ephemeral: true }]],
    ['dependent', [{ forkedFromId: guid(2) }, { parentThreadId: guid(2) }]],
    ['active', [{ status: { type: 'active', activeFlags: ['waitingOnApproval'] } }, { status: { type: 'idle' } }, { source: 'unknown' }]],
  ] as const) for (const change of changes) {
    const rpc = fake(() => ({ thread: row(1, change) }));
    assert.equal(await verifyStorageThread(rpc, expected), reason);
    assert.equal(rpc.calls.length, 1);
  }
  const live = fake((method, p) => method === 'thread/read' ? { thread: row(1) }
    : method === 'thread/list' ? empty : p.cursor ? { data: [guid(1).toUpperCase()] } : { data: [], nextCursor: 'more' });
  assert.equal(await verifyStorageThread(live, expected), 'active');
  const partial = fake(method => method === 'thread/read' ? { thread: row(1) } : { data: [], nextCursor: 'more' });
  assert.equal(await verifyStorageThread(partial, expected), 'incomplete');
  const unavailable = fake(method => { if (method === 'thread/read') return { thread: row(1) }; throw Error(content); });
  await assert.rejects(verifyStorageThread(unavailable, expected), denied);
});

test('cancellation stops a pending inventory without scheduling any more reads', async () => {
  const controller = new AbortController();
  const rpc = fake(() => new Promise(() => {}));
  const request = readStorageIndex(rpc, controller.signal);
  controller.abort();
  await assert.rejects(request, denied);
  await assert.rejects(verifyStorageThread(rpc, expected, controller.signal), denied);
  assert.deepEqual(rpc.calls.map(call => call.params.archived), [false, true]);
});

test('pending Codex work protects the same Korean project spelling in active and archived lists', async () => {
  const location = { id: '0'.repeat(64), path: '/example', kind: 'shared' as const, accounts: ['a'] };
  const project = '/first/작업 공간', paths = [project.normalize('NFD') + '/', project, '/second/작업 공간', '/first/작업  공간',
    '/first//./작업 공간/.', '/first/link/../작업 공간', '/first/.작업 공간', '/./'];
  const files = paths.map((cwd, i) => ({
    id: guid(i), physicalId: guid(i), relative: (i ? 'archived_sessions/' : 'sessions/') + 'rollout-' + guid(i) + '.jsonl',
    parents: [], archived: !!i, cwd, dev: '1', ino: String(i), stamp: '1', modifiedAt: 1, bytes: 1, allocatedBytes: 1,
  }));
  const threads = files.map(file => ({ ...expected, id: file.id, sessionId: file.id, archived: file.archived,
    cwd: file.cwd, path: location.path + '/' + file.relative }));
  const state = emptyState();
  state.sessions.push({ id: guid(9), kind: 'work', provider: 'codex', accountId: 'a', name: 'work', cwd: project,
    nativeId: null, transcript: null, state: 'starting', startedAt: 1 });
  const scan = async (work: DeviceWork[]) => (await catalogue({ profiles: new Map([['a', '/a']]), location, pins: new Set() },
    { files, complete: true, folders: [], unreadable: 0 }, { threads, loaded: new Set() }, undefined,
    { state, external: { work, incomplete: false }, epoch: 0, inactive: () => false }, new AbortController().signal)).scan.rows;
  const managed = await scan([]);
  assert.deepEqual(managed.map(row => row.project), paths);
  assert.deepEqual(managed.map(row => row.reason), ['active', 'active', undefined, undefined, 'active', undefined, undefined, undefined]);
  state.sessions[0].cwd = project + '///';
  assert.deepEqual((await scan([])).map(row => row.reason), ['active', 'active', undefined, undefined, 'active', undefined, undefined, undefined]);
  state.sessions = [];
  const external = await scan([{ id: '1', provider: 'codex', accountId: 'a', name: 'a', project: '작업 공간'.normalize('NFD'),
    state: 'running', email: null, identity: null, startedAt: 1 }]);
  assert.deepEqual(external.map(row => row.reason), ['active', 'active', 'active', undefined, 'active', 'active', undefined, undefined]);
  const root = await scan([{ id: '2', provider: 'codex', accountId: 'a', name: 'a', project: '/',
    state: 'running', email: null, identity: null, startedAt: 1 }]);
  assert.deepEqual(root.filter(row => row.reason === 'active').map(row => row.project), ['/./']);
});
