import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { test, type TestContext } from 'node:test';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Controller } from '../electron/controller';
import { Providers } from '../electron/providers';
import { newCodexBinding } from '../electron/codex-binding';
import { SessionSnapshots } from '../electron/session-snapshots';
import { parseAppEvent, unwrapCommandResult, eventSelection } from '../shared/response-schema';
import { completeSnapshot } from '../src/snapshot';
import type { ManagedSession, Snapshot } from '../shared/types';
import { account } from './helpers';

function controller(home: string) {
  return new Controller(home, join(home, '.swapdesk'), { openFolder: async () => {}, pickDirectory: async () => null, setLaunchAtLogin() {}, copyText: async () => {}, readText: async () => '' }, () => {});
}

function setup(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'swapdesk-snapshots-'));
  const c = controller(home);
  t.after(async () => { try { await c.shutdown(); } finally { rmSync(home, { recursive: true, force: true }); } });
  const a = account(home, { provider: 'codex' });
  const sessions: ManagedSession[] = Array.from({ length: 256 }, (_, index) => ({
    id: randomUUID(), kind: 'work', state: 'stopped', provider: a.provider, accountId: a.id, name: 'Session ' + index,
    cwd: home, transcript: null, nativeId: randomUUID(), startedAt: 1, archivedAt: 2,
    codexBinding: { version: 1, status: 'verified', executionId: randomUUID(), originator: 'Example' }
  }));
  c.store.commit({ accounts: [a], sessions });
  return { a, c, sessions, home };
}

test('session list reuse is opt-in for commands and can always be recovered with a full snapshot', async t => {
  const { c, a } = setup(t);
  const previous = c.snapshot(), id = previous.sessionCache!.id;
  const command = { type: 'account.update', id: a.id, name: 'Renamed' } as const;
  const partial = await c.invoke(command, id) as Snapshot;
  assert.equal(partial.sessionCache?.omitted, true);
  assert.equal(partial.sessions.length, 0);
  assert.equal(partial.accounts[0].name, command.name);
  const reply = { ok: true, value: partial };
  assert.equal(unwrapCommandResult(command, reply, id), partial);
  assert.throws(() => unwrapCommandResult(command, reply));
  assert.throws(() => unwrapCommandResult(command, reply, randomUUID()));
  assert.throws(() => unwrapCommandResult({ type: 'snapshot' }, reply, id));
  await assert.rejects(c.invoke({ ...command, name: 'Rejected' }, 'broadcast'), /작업 목록을 다시 확인/);
  assert.equal(a.name, command.name);
  const merged = completeSnapshot(previous, partial)!;
  assert.equal(merged.sessions, previous.sessions);
  assert.equal(merged.sessionCache?.omitted, false);
  assert.equal(completeSnapshot(null, partial), null);
  assert.equal(completeSnapshot(previous, { ...partial, accounts: [] }), null);
  const legacy = { ...partial, version: 1 as const, switchOperations: undefined, recentProjects: undefined };
  assert.doesNotThrow(() => parseAppEvent({ type: 'state', snapshot: legacy }));
  assert.throws(() => parseAppEvent({ type: 'state', snapshot: { ...legacy, sessions: previous.sessions, sessionCache: undefined } }));
  assert.equal(completeSnapshot(previous, legacy), null);
  const full = await c.invoke({ type: 'snapshot' }, id) as Snapshot;
  assert.deepEqual(full.sessions, merged.sessions);
  assert.equal(full.sessionCache?.omitted, false);
  assert.equal((await c.invoke(command) as Snapshot).sessions.length, 256);
});

test('a large ordinary revision keeps an independent comparison copy without a second full structured clone', t => {
  const { c, sessions } = setup(t);
  delete sessions[1].codexBinding;
  Object.freeze(sessions[2].codexBinding); Object.freeze(sessions[2]);
  const clone = t.mock.method(globalThis, 'structuredClone');
  const first = c.snapshot('broadcast');
  assert.equal(clone.mock.calls.filter(call => call.arguments[0] === sessions).length, 0);
  clone.mock.restore();
  first.sessions[0].name = 'Only in the returned snapshot';
  first.sessions[0].codexBinding!.status = 'blocked';
  assert.equal(sessions[0].codexBinding!.status, 'verified');
  assert.equal(c.snapshot('broadcast').sessionCache!.omitted, true);
  sessions[0].codexBinding!.error = undefined;
  assert.equal(c.snapshot('broadcast').sessionCache!.omitted, false);
  delete sessions[0].codexBinding!.error;
  assert.equal(c.snapshot('broadcast').sessionCache!.omitted, false);
});

test('session comparison ignores insertion order but distinguishes missing and hidden keys with equal counts', t => {
  const { c, sessions } = setup(t);
  const row = sessions[2];
  row.error = undefined;
  row.codexBinding!.error = undefined;
  const initial = c.snapshot('broadcast');
  const reverse = <T extends object>(value: T) => Object.fromEntries(Object.entries(value).reverse()) as T;
  sessions[2] = reverse({ ...row, codexBinding: reverse(row.codexBinding!) });
  assert.equal(c.snapshot('broadcast').sessionCache!.id, initial.sessionCache!.id);
  const binding = sessions[2].codexBinding!;
  delete binding.error;
  binding.invalid = undefined;
  assert.equal(c.snapshot('broadcast').sessionCache!.omitted, false);
  Object.defineProperty(sessions[2], 'error', { value: undefined, enumerable: false });
  sessions[2].hasInput = undefined;
  assert.equal(c.snapshot('broadcast').sessionCache!.omitted, false);
});

test('reuse shows the latest account directory and never hides an unexpected session field', t => {
  const { c, a, sessions } = setup(t);
  const before = c.snapshot('broadcast');
  a.directory = join(a.directory, 'other');
  const moved = c.snapshot('broadcast');
  const restored = completeSnapshot(before, moved)!;
  assert.equal(restored.sessions, before.sessions);
  assert.equal(restored.accounts[0].directory, a.directory);

  const last = sessions.at(-1)!;
  Object.assign(last, { unexpected: undefined });
  try {
    const invalid = c.snapshot('broadcast');
    assert.equal(invalid.sessionCache?.omitted, false);
    assert.throws(() => parseAppEvent({ type: 'state', snapshot: invalid }));
  } finally { Reflect.deleteProperty(last, 'unexpected'); }
});

test('a failed comparison leaves the previous broadcast available for the next single-row change', t => {
  const { c, sessions } = setup(t);
  const before = c.snapshot('broadcast');
  sessions[1].name = 'Renamed';
  const last = sessions.at(-1)!, name = last.name;
  Object.defineProperty(last, 'name', { configurable: true, get() { throw new Error('read failed'); } });
  try { assert.throws(() => c.snapshot('broadcast'), /read failed/); }
  finally { Object.defineProperty(last, 'name', { value: name, writable: true }); }
  const next = c.snapshot('broadcast');
  assert.equal(next.sessionCache?.change?.baseId, before.sessionCache!.id);
  assert.deepEqual(completeSnapshot(before, next)!.sessions, sessions);
});

test('irregular bindings retain whole-graph comparison when a cycle changes shape', t => {
  const { c, sessions } = setup(t);
  const owner = new SessionSnapshots();
  const cycle: Record<string, unknown> = {};
  cycle.x = cycle.y = cycle;
  const binding = { ...sessions[0].codexBinding!, legacy: cycle };
  const rows = [{ ...sessions[0], codexBinding: binding }, ...sessions.slice(1)];
  const project = () => owner.project(c.store.state, rows, 'broadcast');
  project();
  assert.equal(project().sessionCache!.omitted, true);
  binding.legacy = { x: cycle, y: cycle };
  assert.equal(project().sessionCache!.omitted, false);
});

test('unusual bindings and new mutable session fields never alias the private revision', t => {
  const { c, sessions } = setup(t), first = sessions[0];
  const legacy = { ...first.codexBinding!, nested: [{ revision: 1 }] };
  const extension = { items: new Map([['key', 1]]) };
  const extra = { ...first, extension };
  for (const [row, mutate] of [
    [{ ...first, codexBinding: legacy }, () => { legacy.nested[0].revision++; }],
    [extra, () => { extra.extension.items.set('key', 2); }],
  ] as const) {
    const owner = new SessionSnapshots(), rows = [...sessions.slice(1), row];
    const snapshot = () => owner.project(c.store.state, rows, 'broadcast');
    assert.equal(snapshot().sessionCache!.omitted, false);
    assert.equal(snapshot().sessionCache!.omitted, true);
    mutate();
    assert.equal(snapshot().sessionCache!.omitted, false);
    assert.equal(snapshot().sessionCache!.omitted, true);
  }
  const uncloneable = { ...first, codexBinding: new Proxy(first.codexBinding!, {}) };
  assert.throws(() => new SessionSnapshots().project(c.store.state, [...sessions.slice(1), uncloneable]), { name: 'DataCloneError' });
});

test('broadcasts only reuse the exact ordered list, including nested state and all switch references', t => {
  const { c, a, sessions } = setup(t);
  const first = c.snapshot('broadcast'), id = first.sessionCache!.id;
  assert.equal(first.sessionCache?.omitted, false);
  const last = sessions.at(-1)!;
  c.store.commitSwitch({ id: randomUUID(), previewId: randomUUID(), targetId: a.id, provider: a.provider, revision: 0, createdAt: 1, updatedAt: 2, status: 'complete', entries: [{ sessionId: last.id, name: last.name, source: { accountId: a.id, nativeId: last.nativeId, transcript: null }, phase: 'source-restored' }] });
  const next = c.snapshot('broadcast');
  assert.deepEqual(next.sessions, [last]);
  assert.doesNotThrow(() => parseAppEvent({ type: 'state', snapshot: next }));
  assert.equal(completeSnapshot(first, next)!.sessions, first.sessions);
  for (const invalid of [{ sessions: [] }, { sessions: sessions.slice(-2) }, { sessionCache: { id, size: 0, omitted: true } }]) {
    assert.throws(() => parseAppEvent({ type: 'state', snapshot: { ...next, ...invalid } }));
  }
  sessions[3].name = 'New name';
  const extra = c.snapshot('broadcast');
  assert.deepEqual(extra.sessions, [sessions[3], last]);
  assert.doesNotThrow(() => parseAppEvent({ type: 'state', snapshot: extra }));
  assert.throws(() => parseAppEvent({ type: 'state', snapshot: { ...extra, sessions: [sessions[3]] } }));
  const unknown = structuredClone(extra);
  unknown.sessions[1].id = randomUUID();
  unknown.switchOperations![0].entries[0].sessionId = unknown.sessions[1].id;
  assert.doesNotThrow(() => parseAppEvent({ type: 'state', snapshot: unknown }));
  assert.equal(completeSnapshot(first, unknown), null);
  last.name = 'Referenced change';
  const overlap = c.snapshot('broadcast');
  assert.deepEqual(overlap.sessions, [last]);
  assert.doesNotThrow(() => parseAppEvent({ type: 'state', snapshot: overlap }));
  assert.deepEqual(completeSnapshot(completeSnapshot(first, extra), overlap)!.sessions, sessions);
  last.codexBinding!.originator = 'Different origin';
  const changed = c.snapshot('broadcast');
  assert.notEqual(changed.sessionCache!.id, id);
  assert.equal(changed.sessionCache!.omitted, false);
  assert.equal(completeSnapshot(changed, next), null);
  sessions.reverse();
  assert.notEqual(c.snapshot('broadcast').sessionCache!.id, changed.sessionCache!.id);
  c.store.commit({ sessions: sessions.slice(0, 1) });
  assert.equal(c.snapshot('broadcast').sessionCache, undefined);
});

test('repeated switch references reuse positions only for the same ordered IDs and requested rows', t => {
  const { c, a, sessions } = setup(t);
  const row = sessions[10], last = sessions.at(-1)!;
  c.store.commitSwitch({ id: randomUUID(), previewId: randomUUID(), targetId: a.id, provider: a.provider,
    revision: 0, createdAt: 1, updatedAt: 2, status: 'complete',
    entries: [last, row].map(s => ({ sessionId: s.id, name: s.name, phase: 'source-restored',
      source: { accountId: a.id, nativeId: s.nativeId, transcript: null } })) });
  const owner = new SessionSnapshots(), project = () => owner.project(c.store.state, sessions, 'broadcast');
  const first = project();
  const unrelated = sessions[50];
  let reads = 0;
  Object.defineProperty(sessions, 50, { configurable: true, get() { reads++; return unrelated; } });
  assert.deepEqual(project().sessions, [row, last]);
  const cold = reads;
  reads = 0;
  sessions[10] = { ...row };
  const again = project();
  assert.equal(again.sessionCache!.id, first.sessionCache!.id);
  assert.equal(again.sessions[0], sessions[10]);
  assert.ok(reads > 0 && reads < cold);
  Object.defineProperty(sessions, 50, { value: unrelated, writable: true });
  const entries = c.store.state.switchOperations![0].entries;
  entries[0].sessionId = sessions[2].id;
  assert.deepEqual(project().sessions, [sessions[2], sessions[10]]);
  sessions[7].name = 'New work';
  assert.deepEqual(project().sessions, [sessions[2], sessions[7], sessions[10]]);
  sessions[7].name = 'Changed again';
  assert.deepEqual(project().sessions, [sessions[2], sessions[7], sessions[10]]);
  sessions[2].name = 'Changed';
  assert.deepEqual(project().sessions, [sessions[2], sessions[10]]);
  assert.deepEqual(project().sessions, [sessions[2], sessions[10]]);
  sessions[2].codexBinding!.status = 'blocked';
  assert.equal(project().sessionCache!.omitted, false);
  const selected = [sessions[2], sessions[10]];
  assert.deepEqual(project().sessions, selected);
  sessions.reverse();
  assert.equal(project().sessionCache!.omitted, false);
  assert.deepEqual(project().sessions, selected.reverse());
});

test('event subscriptions accept only an application stream or one validated terminal id', () => {
  assert.ok(eventSelection.safeParse(undefined).success);
  assert.ok(eventSelection.safeParse({ type: 'application' }).success);
  assert.ok(eventSelection.safeParse({ type: 'terminal', id: randomUUID() }).success);
  for (const value of [{ type: 'terminal' }, { type: 'terminal', id: '*' }, { type: 'application', other: true }]) assert.ok(!eventSelection.safeParse(value).success);
});

test('an unchanged session list still receives replacement and expired PTY generations', t => {
  const { c, sessions } = setup(t), session = sessions.at(-1)!;
  delete session.archivedAt; session.state = 'idle';
  let generation = 1;
  t.mock.method(c.sessions, 'liveGenerations', () => generation ? { [session.id]: generation } : {});
  const current = c.snapshot('broadcast');
  for (generation of [2, 0]) {
    const event = c.snapshot('broadcast');
    assert.equal(event.sessionCache?.omitted, true);
    const merged = completeSnapshot(current, event)!;
    assert.equal(merged.sessions, current.sessions);
    assert.equal(merged.terminalGenerations?.[session.id], generation || undefined);
  }
});

test('one work row can be restored from the same base in either reply and broadcast order', async t => {
  const { c, sessions } = setup(t), row = sessions[8];
  const initial = c.snapshot();
  row.name = 'Renamed';
  const early = c.snapshot(initial.sessionCache!.id);
  assert.deepEqual(early.sessions, [row]);
  let base = c.snapshot('broadcast');
  assert.equal(base.sessionCache!.omitted, false);
  assert.deepEqual(completeSnapshot(initial, early)!.sessions, base.sessions);
  for (const type of ['session.restore', 'session.archive'] as const) {
    const command = { type, id: row.id }, known = base.sessionCache!.id;
    const reply = await c.invoke(command, known) as Snapshot;
    const event = c.snapshot('broadcast');
    const late = c.snapshot(known);
    for (const view of [reply, event, late]) {
      assert.deepEqual(view.sessions, [row]);
      assert.deepEqual(view.sessionCache?.change, { baseId: known, id: row.id, index: 8 });
      assert.equal(parseAppEvent({ type: 'state', snapshot: view }).type, 'state');
      const response = { ok: true, value: view };
      assert.equal(unwrapCommandResult(command, response, known), view);
      for (const unknown of [undefined, view.sessionCache!.id, randomUUID()]) {
        assert.throws(() => unwrapCommandResult(command, response, unknown));
      }
      assert.throws(() => unwrapCommandResult({ type: 'snapshot' }, response, known));
      const restored = completeSnapshot(base, view)!;
      assert.deepEqual(restored.sessions, sessions);
      assert.equal(restored.sessions[7], base.sessions[7]);
      assert.notDeepEqual(restored.sessions[8], base.sessions[8]);
      assert.deepEqual(restored.sessionCache, { id: view.sessionCache!.id, size: sessions.length, omitted: false });
      assert.equal(completeSnapshot(restored, view), null);
    }
    base = completeSnapshot(base, event)!;
    assert.equal(c.snapshot(base.sessionCache!.id).sessions.length, 0);
  }
});

test('lost revisions and malformed row changes cannot overwrite a different list', t => {
  const { c, sessions } = setup(t), row = sessions[3];
  const first = c.snapshot('broadcast');
  row.name = 'First';
  const dropped = c.snapshot('broadcast');
  row.name = 'Second';
  const next = c.snapshot('broadcast'), cache = next.sessionCache!, change = cache.change!;
  assert.equal(completeSnapshot(first, next), null);
  assert.equal(completeSnapshot(dropped, next), null);
  assert.equal(c.snapshot(first.sessionCache!.id).sessionCache!.omitted, false);
  const full = c.snapshot();
  assert.equal(completeSnapshot(full, dropped), null);
  const base = completeSnapshot(first, dropped)!;
  assert.deepEqual(completeSnapshot(base, next)!.sessions, full.sessions);
  const validate = (changes: Partial<Snapshot>) => parseAppEvent({ type: 'state', snapshot: { ...next, ...changes } });
  for (const patch of [{ index: -1 }, { index: 1.5 }, { index: sessions.length }, { id: randomUUID() }, { baseId: cache.id }, { extra: true }]) {
    assert.throws(() => validate({ sessionCache: { ...cache, change: { ...change, ...patch } } }));
  }
  const invalidRows: ManagedSession[][] = [[], [row, row], [row, sessions[0]], [{ ...row, kind: 'login' }], [{ ...row, state: 'switching' }]];
  for (const patch of invalidRows) {
    assert.throws(() => validate({ sessions: patch }));
  }
  assert.throws(() => validate({ sessions, sessionCache: { ...cache, omitted: false } }));
  assert.equal(completeSnapshot(base, { ...next, sessionCache: { ...cache, change: { ...change, index: 4 } } }), null);
  assert.equal(completeSnapshot(base, { ...next, sessionCache: { ...cache, size: cache.size + 1 } }), null);
  assert.equal(completeSnapshot(base, { ...next, sessions: [] }), null);
  assert.equal(completeSnapshot(base, { ...next, accounts: [] }), null);
});

test('identity, login, switching, reordering and multiple changes force full lists', t => {
  const { c, a, sessions } = setup(t), row = sessions[5];
  const previous = c.snapshot('broadcast'), second = account(previous.home, { provider: a.provider });
  c.store.commit({ accounts: [a, second] });
  row.hasInput = true;
  const input = c.snapshot('broadcast');
  assert.deepEqual(input.sessions, [row]);
  assert.equal(completeSnapshot(previous, input)!.accounts[1].id, second.id);
  const full = () => {
    const next = c.snapshot('broadcast');
    assert.equal(next.sessionCache?.omitted, false);
    assert.deepEqual(next.sessions, sessions);
  };
  row.accountId = second.id; full();
  row.state = 'switching'; full();
  row.state = 'idle'; full();
  row.name = 'Changed'; sessions[0].name = 'And another'; full();
  row.id = randomUUID(); full();
  [sessions[2], sessions[3]] = [sessions[3], sessions[2]]; full();
  row.kind = 'login'; row.loginState = 'waiting'; full();
  row.loginState = 'checking'; full();
  row.state = 'stopped'; full();
});

test('archive commands preserve private stopped history for subsequent account edits', async t => {
  const { a, c: seed, sessions, home } = setup(t);
  a.auth = 'unknown';
  // Example bindings need repair on restart and cannot enter the private history path.
  for (const session of sessions) session.codexBinding = newCodexBinding();
  seed.store.save();
  await seed.shutdown();
  const c = controller(home);
  try {
    c.devices['config'].enabled = true;
    t.mock.method(c, 'pollDevices', async () => {});
    t.mock.method(c as any, 'refreshCli', async () => {});
    t.mock.method(c.sharedSkills, 'sync', () => {});
    t.mock.method(c.sharedSkills, 'refreshStatus', async () => {});
    await c.init();
    let view = c.snapshot();
    const refresh = await c.refreshAll('startup');
    assert.equal(refresh.results[0].reason, 'unchecked');
    await c.sessions.poll('automatic');
    const device = c.devices.snapshot();
    assert.equal(device.enabled, true);
    assert.equal(device.listening, false);
    assert.equal(device.devices[0].data?.work.length, 0);
    assert.equal(c.store.historicalWork('')?.length, sessions.length);
    for (const type of ['session.restore', 'session.archive'] as const) {
      const id = sessions[8].id;
      assert.deepEqual(await c.invoke({ type: 'session.buffer', id }), { data: '', sequence: 0 });
      await c.invoke({ type: 'session.resize', id, cols: 100, rows: 35 });
      assert.equal(c.store.historicalWork('')?.length, sessions.length);
      const reply = await c.invoke({ type, id }, view.sessionCache!.id) as Snapshot;
      view = completeSnapshot(view, reply)!;
      assert.equal(view.sessions[8].archivedAt !== undefined, type === 'session.archive');
      assert.equal(c.store.historicalWork('')?.length, sessions.length);
      const stringify = t.mock.method(JSON, 'stringify');
      try {
        const renamed = await c.invoke({ type: 'account.update', id: a.id, name: type }, view.sessionCache!.id) as Snapshot;
        assert.equal(stringify.mock.calls.some(call => call.arguments[0]?.sessions?.length === sessions.length), false);
        view = completeSnapshot(view, renamed)!;
      } finally { stringify.mock.restore(); }
    }
  } finally { await c.shutdown(); }
});

test('reconnect preview checks pending jobs without exposing private stopped history', async t => {
  const { a, c: seed, sessions, home } = setup(t);
  a.identity = 'fixture-identity';
  for (const session of sessions) session.codexBinding = newCodexBinding();
  seed.store.save();
  await seed.shutdown();
  const c = controller(home);
  try {
    c.profileRoots.verify(c.store.state.accounts[0], c.store.state.accounts);
    const read = t.mock.method(Providers.prototype, 'readRebindIdentity', async () =>
      ({ connected: true, email: null, identity: a.identity, subscription: true, plan: 'demo' }));
    const preview = () => c.invoke({ type: 'account.reconnect.preview', id: a.id });
    const id = sessions[0].id;
    await c.invoke({ type: 'session.restore', id });
    c.sessions['stopping'].add(id);
    try { await assert.rejects(preview(), /작업이 아직 진행 중/); }
    finally { c.sessions['stopping'].delete(id); }
    assert.equal(read.mock.callCount(), 0);
    await preview();
    assert.equal(read.mock.callCount(), 1);
    assert.equal(c.store.historicalWork('')?.length, sessions.length);
    const stringify = t.mock.method(JSON, 'stringify');
    try {
      await c.invoke({ type: 'account.update', id: a.id, name: 'Renamed' });
      assert.equal(stringify.mock.calls.some(call => call.arguments[0]?.sessions?.length === sessions.length), false);
    } finally { stringify.mock.restore(); }
    const live = c.store.state.sessions;
    live[0].loginState = 'checking';
    try { assert.throws(() => c.sessions.assertReconnectable(a.id), /작업이 아직 진행 중/); }
    finally { delete live[0].loginState; }
    assert.equal(c.store.historicalWork(''), undefined);
  } finally { await c.shutdown(); }
});

async function stoppedHistory(t: TestContext) {
  let c: Controller;
  t.after(async () => { await c?.shutdown(); });
  const { c: seed, sessions, home, a } = setup(t);
  for (const row of sessions) row.codexBinding = newCodexBinding();
  seed.store.save();
  await seed.shutdown();
  c = controller(home);
  return { c, sessions, a };
}

test('removal keeps only private survivors reusable and a previously saved getter releases them', async t => {
  const { c, sessions, a } = await stoppedHistory(t);
  const get = Object.getOwnPropertyDescriptor(c.store.state, 'sessions')!.get!;
  const read = () => JSON.parse(readFileSync(c.store.file, 'utf8')).sessions;
  let view = c.snapshot();
  const expected = sessions.slice();
  for (const count of [1, 127]) {
    const removed = expected.splice(0, count);
    const result = await c.invoke(count === 1 ? { type: 'session.remove', id: removed[0].id }
      : { type: 'session.removeMany', ids: removed.map(row => row.id) }, view.sessionCache!.id) as Snapshot;
    view = completeSnapshot(view, result)!;
    assert.deepEqual(view.sessions, expected);
    assert.equal(c.store.historicalWork('')?.length, expected.length);
    const stringify = t.mock.method(JSON, 'stringify');
    try {
      await c.invoke({ type: 'account.update', id: a.id, name: 'Remaining ' + expected.length });
      assert.equal(stringify.mock.calls.some(call => call.arguments[0]?.sessions?.length === expected.length), false);
    } finally { stringify.mock.restore(); }
    assert.deepEqual(read(), expected);
  }
  const live = get.call(c.store.state);
  assert.equal(live, c.store.state.sessions);
  live.reverse();
  live[0].name = 'Live change';
  c.store.save();
  assert.deepEqual(read(), live);
});

test('restoration or a live reference obtained during a removal guard prevents stale removal', async t => {
  const { c, sessions } = await stoppedHistory(t);
  const ids = sessions.slice(0, 2).map(row => row.id);
  let restored = false;
  assert.throws(() => c.sessions.removeMany(ids, () => {
    if (!restored) { restored = true; c.sessions.restore(ids[0]); }
  }), /등록 정보가 변경/);
  const read = () => JSON.parse(readFileSync(c.store.file, 'utf8')).sessions;
  assert.equal(read().length, sessions.length);
  assert.equal(read()[0].archivedAt, undefined);
  const before = readFileSync(c.store.file);
  assert.throws(() => c.sessions.removeMany([ids[1]], () => {
    delete c.store.state.sessions[1].archivedAt;
  }), /등록 정보가 변경/);
  assert.deepEqual(readFileSync(c.store.file), before);
  assert.equal(c.store.state.sessions[1].archivedAt, undefined);
});

test('unchanged private revisions and single private archive edits project snapshots without rescanning all rows', async t => {
  const { c, sessions, a } = await stoppedHistory(t);
  let view = c.snapshot();
  const baseId = view.sessionCache!.id;

  // Unchanged private revision returns omitted snapshot while still updating account metadata.
  await c.invoke({ type: 'account.update', id: a.id, name: 'Fast Snapshot' });
  const metaSnap = c.snapshot(baseId);
  assert.equal(metaSnap.sessionCache?.id, baseId);
  assert.equal(metaSnap.sessionCache?.omitted, true);
  assert.equal(metaSnap.sessions.length, 0);
  assert.equal(metaSnap.accounts[0].name, 'Fast Snapshot');

  // Single private archive edit emits an exact single-row delta from the cached revision.
  const target = sessions[10];
  const archived = await c.invoke({ type: 'session.archive', id: target.id }, baseId) as Snapshot;
  assert.equal(archived.sessionCache?.omitted, true);
  assert.equal(archived.sessionCache?.change?.baseId, baseId);
  assert.equal(archived.sessionCache?.change?.id, target.id);
  assert.equal(archived.sessionCache?.change?.index, 10);
  assert.equal(archived.sessions.length, 1);
  assert.ok(archived.sessions[0].archivedAt);
  view = completeSnapshot(view, archived)!;
  assert.equal(view.sessions[10].archivedAt, archived.sessions[0].archivedAt);

  // Releasing private rows still detects subsequent in-place live mutations.
  c.store.state.sessions[5].name = 'Post-release mutation';
  const afterLive = c.snapshot(view.sessionCache!.id);
  assert.equal(afterLive.sessionCache?.change?.index, 5);
  assert.equal(afterLive.sessions[0].name, 'Post-release mutation');
});
