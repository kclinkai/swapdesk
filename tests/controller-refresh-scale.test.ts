import { test, type TestContext } from 'node:test';
import { fstatSync, mkdirSync, renameSync } from 'node:fs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { setImmediate as turn } from 'node:timers/promises';
import { Controller } from '../electron/controller';
import { ProviderReadUnavailableError } from '../electron/providers';
import { StatePublicationError, type StateFileOperations, type StateFileWriter } from '../electron/state-file';
import { StateValidationError } from '../shared/operation-error';
import { blankUsage } from '../electron/domain';
import { account, readStoredState, temporary } from './helpers';
import type { Account, AppState, ManagedSession, RefreshReport, Usage } from '../shared/types';

const host = { openFolder: async () => {}, pickDirectory: async () => null, setLaunchAtLogin() {}, copyText: async () => {}, readText: async () => '' };

test('bulk refresh preserves account order and bounded reads without rewriting unchanged history', async t => {
  t.after(() => c.shutdown());
  const home = temporary(t);
  let notices = 0, sessionRows = 0;
  const c = new Controller(home, join(home, '.swapdesk'), host, event => {
    if (event.type === 'state') { notices++; sessionRows += event.snapshot.sessions.length; }
  });
  const accounts = Array.from({ length: 50 }, (_, i) => account(home, { provider: i % 2 ? 'claude' : 'codex', identity: 'id-' + i }));
  const sessions = Array.from({ length: 1200 }, (_, i): ManagedSession => {
    const a = accounts[i % accounts.length];
    return { id: randomUUID(), kind: 'work', accountId: a.id, provider: a.provider, name: 'Workspace ' + i,
      cwd: a.directory, nativeId: null, transcript: null, state: 'stopped', startedAt: Date.now() - i };
  });
  c.store.commit({ accounts, sessions });
  accounts.forEach(c.profileRoots.accessBatch(accounts));
  const active = { total: 0, claude: 0, codex: 0 };
  let stamp = Date.now(), tick = false;
  const reads = new Map<string, number>();
  let peak = { ...active };
  const identity = async (a: Account) => {
    reads.set(a.id, (reads.get(a.id) ?? 0) + 1);
    active.total++; active[a.provider]++;
    peak.total = Math.max(peak.total, active.total);
    peak[a.provider] = Math.max(peak[a.provider], active[a.provider]);
    if (tick) await turn();
    active.total--; active[a.provider]--;
    return { connected: true, subscription: true, email: a.email, identity: a.identity, plan: a.plan };
  };
  const usage = (a: Account): Usage => ({ ...blankUsage(), source: a.provider === 'claude' ? 'claude' : 'codex', updatedAt: stamp });
  c.providers.readAccount = async a => ({ identity: await identity(a), usage: usage(a) });
  c.providers.identity = identity;
  c.providers.usage = async a => usage(a);
  const writes = t.mock.method(disk(c), 'renameSync'), blocking = t.mock.method(disk(c), 'fsyncSync');
  const samples = t.mock.method(c.analytics, 'sample');
  for (const mode of ['auto', 'same', 'manual']) {
    tick = mode === 'manual';
    if (tick) stamp += 1000;
    writes.mock.resetCalls(); blocking.mock.resetCalls(); samples.mock.resetCalls();
    notices = sessionRows = 0;
    reads.clear(); peak = { ...active };
    const start = performance.now(), cpu = process.cpuUsage();
    const result = mode === 'auto' ? await c.refreshAll() : await c.invoke({ type: 'accounts.refresh' }) as RefreshReport;
    await turn();
    const elapsed = process.cpuUsage(cpu);
    t.diagnostic(JSON.stringify({ mode, accounts: accounts.length, sessions: sessions.length, writes: writes.mock.callCount(),
      notices, sessionRows, peak, wallMs: Math.round(performance.now() - start), cpuMs: Math.round((elapsed.user + elapsed.system) / 1000) }));
    assert.deepEqual(result.results, accounts.map(a => ({ accountId: a.id, status: 'success' })));
    assert.equal(reads.size, accounts.length);
    assert.ok([...reads.values()].every(n => n === 1));
    assert.equal(samples.mock.callCount(), accounts.length);
    if (tick) assert.deepEqual(peak, { total: 6, claude: 3, codex: 3 });
    else assert.ok(peak.total <= 6 && peak.claude <= 3 && peak.codex <= 3);
    assert.equal(sessionRows, mode === 'auto' ? sessions.length : 0);
    assert.ok(notices > 0 && notices < accounts.length);
    assert.equal(blocking.mock.callCount(), 0);
    if (mode === 'same') assert.equal(writes.mock.callCount(), 0);
    else assert.ok(writes.mock.callCount() > 0 && writes.mock.callCount() <= accounts.length / 2);
    const saved = readStoredState(c.dataDirectory);
    assert.equal(saved.sessions.length, sessions.length);
    assert.ok(saved.accounts.every(a => a.usage.updatedAt === stamp));
  }
});

const disk = (c: Controller) => (c.store as unknown as { writer: { io: StateFileOperations } }).writer.io;
// Accounts in each save of bulk readbacks, as they are when the save is prepared.
function batches(t: TestContext, c: Controller, saved = () => {}) {
  const saves: Account[][] = [], commit = c.store.commitReadbacks.bind(c.store);
  t.mock.method(c.store, 'commitReadbacks', async (prepare: () => ReadonlyMap<Account, Account>) => {
    let accounts: Account[] = [];
    await commit(() => { const changes = prepare(); accounts = [...changes.keys()]; return changes; });
    if (accounts.length) { saves.push(accounts); saved(); }
  });
  return saves;
}

function pendingBatch(t: TestContext) {
  t.after(() => c.shutdown());
  const home = temporary(t), c = new Controller(home, join(home, '.swapdesk'), host, () => {});
  const accounts = (['codex', 'codex', 'claude', 'codex'] as const).map((provider, i) => account(home, { provider, identity: 'id-' + i }));
  c.store.commit({ accounts });
  const identity = (a: Account) => ({ connected: true, subscription: true, email: a.email, identity: a.identity, plan: a.plan });
  const stamp = Date.now();
  const usage = (a: Account): Usage => ({ ...blankUsage(), updatedAt: stamp, source: a.provider === 'claude' ? 'claude' : 'codex' });
  const reads: string[] = [];
  c.providers.readAccount = async a => { reads.push(a.id); return { identity: identity(a), usage: usage(a) }; };
  c.providers.identity = async a => { reads.push(a.id); return identity(a); };
  c.providers.usage = async a => usage(a);
  const samples: string[] = [];
  c.analytics.sample = (a, status) => { if (status === 'ready') samples.push(a.id); };
  return { c, accounts, stamp, reads, samples };
}

test('a shared refresh round reports individual reads already running or started while queued as busy', async t => {
  const { c, accounts, reads } = pendingBatch(t);
  const first = c.invoke({ type: 'account.refresh', id: accounts[0].id });
  const round = c.refreshAll();
  const queued = c.invoke({ type: 'account.refresh', id: accounts[3].id });
  const joined = c.invoke({ type: 'accounts.refresh' });
  const [report, manual] = await Promise.all([round, joined, first, queued]);
  assert.deepEqual(report.results, [
    { accountId: accounts[0].id, status: 'skipped', reason: 'busy' },
    { accountId: accounts[1].id, status: 'success' },
    { accountId: accounts[2].id, status: 'success' },
    { accountId: accounts[3].id, status: 'skipped', reason: 'busy' },
  ]);
  assert.deepEqual(manual, report);
  assert.deepEqual(reads.sort(), accounts.map(a => a.id).sort());
  assert.deepEqual(c.snapshot().refreshingAccountIds, []);
});

test('before publication, recheck profiles and a queued login without losing concurrent edits', async t => {
  const { c, accounts, stamp, reads, samples } = pendingBatch(t);
  const [first, replaced, other, queued] = accounts;
  const running = c.refreshAll();
  await turn();
  assert.deepEqual(reads, [first.id, replaced.id, other.id]);
  assert.ok(accounts.every(a => a.usage.updatedAt === null));
  assert.deepEqual(samples, []);
  const same = c.refresh(first, true);
  renameSync(replaced.directory, replaced.directory + '-before');
  mkdirSync(replaced.directory);
  const login: ManagedSession = { id: randomUUID(), kind: 'login', accountId: queued.id, provider: queued.provider,
    name: 'Login', cwd: queued.directory, nativeId: null, transcript: null, state: 'stopped', startedAt: stamp, loginState: 'waiting' };
  c.store.commit({ sessions: [login] });
  c.store.commitAccount(queued, { ...queued, name: 'Edited' });
  const result = await running;
  await same;
  assert.deepEqual(result.results.map(r => r.status), ['success', 'error', 'success', 'skipped']);
  assert.deepEqual(result.results.map(r => r.reason), [undefined, undefined, undefined, 'login']);
  assert.deepEqual(samples, [first.id, other.id]);
  assert.equal(reads.length, 3);
  const saved = readStoredState(c.dataDirectory);
  assert.deepEqual(saved.accounts.map(a => a.usage.updatedAt), [stamp, null, stamp, null]);
  assert.equal(saved.accounts[3].name, 'Edited');
  assert.equal(saved.sessions[0].id, login.id);
});

for (const failure of ['invalid', 'not-published', 'published-verified'] as const) test(`bulk refresh isolates invalid data and respects storage outcomes (${failure})`, async t => {
  const { c, accounts, stamp, samples } = pendingBatch(t);
  let failures = 0;
  const fail = (error: Error) => { failures++; throw error; };
  if (failure === 'invalid') {
    const { encoder } = c.store as unknown as { encoder: { encode(state: AppState): unknown } }, encode = encoder.encode.bind(encoder);
    encoder.encode = state => state.accounts[1].usage.updatedAt === stamp ? fail(new StateValidationError('Invalid second readback')) : encode(state);
  } else {
    const io = disk(c), { fsync } = io;
    io.fsync = async fd => {
      if (!failures && fstatSync(fd).isDirectory() === (failure === 'published-verified')) fail(new Error('Fixture write failure'));
      await fsync(fd);
    };
  }
  const refs = accounts.map(a => a.schedule);
  const report = await c.refreshAll();
  const isolated = failure === 'invalid', persisted = failure === 'published-verified';
  assert.deepEqual(report.results.map(r => r.status), isolated ? ['success', 'error', 'success', 'success'] : ['error', 'error', 'error', 'success']);
  assert.equal(failures, isolated ? 2 : 1);
  assert.deepEqual(samples, (isolated ? [accounts[0], accounts[2], accounts[3]] : [accounts[3]]).map(a => a.id));
  const expected = [isolated || persisted ? stamp : null, persisted ? stamp : null, isolated || persisted ? stamp : null, stamp];
  assert.deepEqual(accounts.map(a => a.usage.updatedAt), expected);
  assert.deepEqual(readStoredState(c.dataDirectory).accounts.map(a => a.usage.updatedAt), expected);
  accounts.forEach((a, i) => { assert.equal(c.account(a.id), a); assert.equal(a.schedule, refs[i]); });
});

test('shutdown drains queued publications without accepting late data or starting another account', async t => {
  const { c, accounts, reads, samples } = pendingBatch(t);
  const running = c.refreshAll();
  await turn();
  const closing = c.shutdown();
  const report = await running;
  await closing;
  assert.deepEqual(report.results.map(r => r.status), ['error', 'error', 'error', 'skipped']);
  assert.equal(report.results[3].reason, 'unavailable');
  assert.deepEqual(reads, accounts.slice(0, 3).map(a => a.id));
  assert.deepEqual(samples, []);
  assert.ok(readStoredState(c.dataDirectory).accounts.every(a => a.usage.updatedAt === null));
});

for (const signedOut of [true, false]) test(`repeated ${signedOut ? 'signed-out' : 'usage-error'} readbacks preserve history without rewriting the account`, async t => {
  const { c, accounts: [a] } = pendingBatch(t);
  c.store.commit({ accounts: [a] });
  const writes = t.mock.method(c.store, 'commit'), samples = t.mock.method(c.analytics, 'sample');
  c.providers.readAccount = async () => ({
    identity: { connected: !signedOut, subscription: !signedOut, email: a.email, identity: signedOut ? null : a.identity, plan: a.plan },
    usageError: new Error('Usage unavailable')
  });
  for (let i = 0; i < 2; i++) {
    assert.equal((await c.refreshAll()).results[0].status, 'error');
    assert.equal(writes.mock.callCount(), 1);
  }
  assert.equal(samples.mock.callCount(), signedOut ? 0 : 2);
  const saved = readStoredState(c.dataDirectory).accounts[0];
  assert.equal(saved.auth, signedOut ? 'signed-out' : 'connected');
  assert.equal(saved.usage.error, signedOut ? saved.authError : 'Usage unavailable');
  assert.equal(saved.identity, 'id-0');
});

test('one bulk publication can include an identity outage, a usage outage and a successful readback', async t => {
  const { c, accounts, stamp } = pendingBatch(t);
  const [offline, stale, ready, queued] = accounts;
  const read = c.providers.readAccount;
  c.providers.readAccount = async a => {
    if (a === offline) throw new ProviderReadUnavailableError('Identity unavailable', true);
    const { identity, usage } = await read(a);
    return a === stale ? { identity, usageError: new ProviderReadUnavailableError('Usage unavailable', true) } : { identity, usage };
  };
  const writes = t.mock.method(disk(c), 'renameSync'), samples = t.mock.method(c.analytics, 'sample');
  for (let i = 0; i < 2; i++) {
    samples.mock.resetCalls();
    const report = await c.refreshAll();
    assert.deepEqual(report.results.map(r => r.status), ['error', 'error', 'success', 'success']);
    assert.equal(writes.mock.callCount(), 2);
    assert.equal(samples.mock.callCount(), 3);
    assert.deepEqual(new Map(samples.mock.calls.map(call => [call.arguments[0].id, call.arguments[1]])), new Map([[stale.id, 'failed'], [ready.id, 'ready'], [queued.id, 'ready']]));
  }
  const saved = readStoredState(c.dataDirectory).accounts;
  assert.equal(saved[0].authError, 'Identity unavailable');
  assert.equal(saved[1].authError, undefined);
  assert.deepEqual(saved.map(a => a.usage.error), ['Identity unavailable', 'Usage unavailable', undefined, undefined]);
  assert.deepEqual(saved.map(a => a.usage.updatedAt), [null, null, stamp, stamp]);
  assert.ok(saved.every((a, i) => a.auth === 'connected' && a.identity === 'id-' + i));
});

function repeatedOutages(t: TestContext) {
  const fixture = pendingBatch(t), { c } = fixture;
  const failure = new ProviderReadUnavailableError('Identity unavailable', true);
  const accounts = Array.from({ length: 9 }, (_, i) => {
    const a = account(c.home, { provider: i % 2 ? 'claude' : 'codex', identity: 'mixed-' + i });
    if (i % 3) a.authError = a.usage.error = failure.message;
    return a;
  });
  c.store.commit({ accounts });
  const read = c.providers.readAccount, identity = c.providers.identity;
  const check = (a: Account) => { if (accounts.indexOf(a) % 3) throw failure; };
  c.providers.readAccount = async a => { const result = await read(a); check(a); return result; };
  c.providers.identity = async a => { const result = await identity(a); check(a); return result; };
  return { ...fixture, accounts, failure };
}

test('repeated identity outages leave room for nearby changes without releasing an unwritten account', async t => {
  const { c, accounts, samples, reads } = repeatedOutages(t);
  const writes = batches(t, c);
  const running = c.refreshAll();
  await turn();
  assert.deepEqual(reads, accounts.slice(0, 3).map(a => a.id));
  for (const a of accounts.slice(0, 2)) await assert.rejects(c.invoke({ type: 'account.update', id: a.id, name: 'Busy' }), /진행 중/);
  const report = await running;
  assert.deepEqual(report.results.map(r => r.status), accounts.map((_, i) => i % 3 ? 'error' : 'success'));
  const changed = accounts.filter((_, i) => !(i % 3)).map(a => a.id);
  assert.deepEqual(samples, changed);
  assert.equal(reads.length, accounts.length);
  assert.ok(writes.length < changed.length);
  assert.deepEqual(writes.flat().map(a => a.id), changed);
});

test('a repeated outage rechecks changed diagnostics and rejects a removed account', async t => {
  const { c, accounts, failure } = repeatedOutages(t);
  const running = c.refreshAll();
  await turn();
  const edited = accounts[1], removed = accounts[2];
  c.store.commitAccount(edited, { ...edited, name: 'Edited', authError: 'Changed' });
  c.store.commit({ accounts: accounts.filter(a => a !== removed) });
  const report = await running;
  assert.equal(report.results[1].error, failure.message);
  assert.match(report.results[2].error!, /계정을 찾을 수 없습니다/);
  const saved = readStoredState(c.dataDirectory);
  assert.equal(saved.accounts[1].name, 'Edited');
  assert.equal(saved.accounts[1].authError, failure.message);
  assert.ok(!saved.accounts.some(a => a.id === removed.id));
});

test('shutdown can cancel repeated outages before the next account starts', async t => {
  const { c, accounts, reads, samples } = repeatedOutages(t);
  const running = c.refreshAll();
  await turn();
  const closing = c.shutdown(), report = await running;
  await closing;
  assert.deepEqual(reads, accounts.slice(0, 3).map(a => a.id));
  assert.deepEqual(report.results.map(r => r.status), accounts.map((_, i) => i < 3 ? 'error' : 'skipped'));
  assert.deepEqual(samples, []);
  assert.ok(readStoredState(c.dataDirectory).accounts.every(a => a.usage.updatedAt === null));
});

test('uncertain publication stops new reads after repeated outages complete', async t => {
  const { c, reads, samples } = repeatedOutages(t);
  const writer = (c.store as unknown as { writer: StateFileWriter }).writer;
  let started = 0;
  const write = t.mock.method(writer, 'writeBehind', async () => {
    started = reads.length;
    throw new StatePublicationError('publication-unknown', new Error('Fixture write failure'));
  });
  const report = await c.refreshAll();
  assert.equal(write.mock.callCount(), 1);
  assert.equal(c.store.writable, false);
  assert.equal(reads.length, started);
  assert.deepEqual(report.results.map(r => r.status), report.results.map(r => reads.includes(r.accountId) ? 'error' : 'skipped'));
  assert.ok(report.results.every(r => r.status !== 'skipped' || r.reason === 'unavailable'));
  assert.deepEqual(samples, []);
  assert.ok(readStoredState(c.dataDirectory).accounts.every(a => a.usage.updatedAt === null));
});

test('a definite failure persists immediately even when shutdown cancels a concurrent batch of transient failures', async t => {
  const { c, accounts } = pendingBatch(t);
  const [offline, stale, outdated] = accounts;
  const failure = new ProviderReadUnavailableError('Temporary outage', true);
  const read = c.providers.readAccount;
  c.providers.readAccount = async a => {
    if (a === offline) throw failure;
    return { identity: (await read(a)).identity, usageError: failure };
  };
  c.providers.usage = async () => { throw new ProviderReadUnavailableError('Claude Code needs an update'); };
  const samples = t.mock.method(c.analytics, 'sample');
  const running = c.refreshAll();
  await turn();
  const saved = readStoredState(c.dataDirectory).accounts;
  assert.equal(saved[2].usage.error, 'Claude Code needs an update');
  assert.equal(saved[0].authError, undefined);
  assert.equal(saved[1].usage.error, undefined);
  const closing = c.shutdown();
  assert.deepEqual((await running).results.map(r => r.status), ['error', 'error', 'error', 'skipped']);
  await closing;
  assert.equal(stale.usage.error, undefined);
  assert.equal(offline.authError, undefined);
  assert.deepEqual(samples.mock.calls.map(call => [call.arguments[0].id, call.arguments[1]]), [[outdated.id, 'failed']]);
});

test('a slow bulk write allows nearby reads to join, flushing on a full group or the deadline', async t => {
  const { c, reads, samples } = pendingBatch(t);
  const accounts = Array.from({ length: 10 }, (_, i) => account(c.home, { provider: 'codex', identity: 'bulk-' + i }));
  c.store.commit({ accounts });
  const read = c.providers.readAccount;
  let now = 0, releaseNear!: () => void, releaseLate!: () => void;
  const nearby = new Promise<void>(resolve => { releaseNear = resolve; }), delayed = new Promise<void>(resolve => { releaseLate = resolve; });
  c.providers.readAccount = async a => {
    const result = await read(a);
    if (a === accounts[3]) await nearby;
    if (a === accounts[5]) await delayed;
    return result;
  };
  disk(c).fsync = async () => {};
  const saves = batches(t, c, () => { now += 60; }), writes = () => saves.map(accounts => accounts.length);
  const clock = t.mock.method(performance, 'now', () => now);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const all = c.refreshAll();
    await turn(); await turn(); await turn();
    assert.deepEqual(writes(), [2]);
    assert.equal(reads.length, 4);
    t.mock.timers.tick(10);
    assert.equal(samples.length, 2);
    releaseNear(); await turn(); await turn();
    assert.deepEqual(writes(), [2, 2]);
    assert.equal(reads.length, 6);
    t.mock.timers.tick(15);
    assert.deepEqual(writes(), [2, 2]);
    t.mock.timers.tick(1); await turn();
    assert.deepEqual(writes(), [2, 2, 1]);
    releaseLate();
    assert.ok((await all).results.every(r => r.status === 'success'));
    assert.equal(samples.length, accounts.length);
    assert.equal(new Set(reads).size, accounts.length);
  } finally { releaseNear(); releaseLate(); clock.mock.restore(); t.mock.timers.reset(); }
});

test('staggered bulk reads briefly share a publication without holding up the last accounts', async t => {
  const { c, accounts: initial, reads } = pendingBatch(t);
  const accounts = [...initial, ...(['claude', 'codex', 'claude'] as const).map((provider, i) => account(c.home, { provider, identity: 'tail-' + i }))];
  c.store.commit({ accounts });
  const writes = t.mock.method(c.store, 'commitReadbacks');
  disk(c).fsync = async () => {};
  const read = c.providers.readAccount;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  c.providers.readAccount = async a => {
    const result = await read(a);
    if (a === initial[1]) await gate;
    return result;
  };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const all = c.refreshAll();
    await turn(); await turn();
    assert.equal(writes.mock.callCount(), 0);
    assert.equal(reads.length, 3);
    release(); await turn();
    t.mock.timers.tick(10);
    assert.equal(writes.mock.callCount(), 1);
    assert.ok((await all).results.every(r => r.status === 'success'));
    assert.equal(writes.mock.callCount(), 3);
    assert.equal(reads.length, accounts.length);
  } finally { release(); t.mock.timers.reset(); }
});
