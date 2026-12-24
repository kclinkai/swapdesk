import { test, type TestContext } from 'node:test';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { basename, join, resolve } from 'node:path';
import { existsSync, lstatSync, renameSync, symlinkSync } from 'node:fs';
import { Controller } from '../electron/controller';
import { account, readStoredState, temporary, removeAccount } from './helpers';
import { blankUsage, normalizeCodexUsage } from '../electron/domain';
import { workStartReason } from '../shared/work-availability';
import { validateSnapshot } from '../shared/response-schema';
import type { Account, ManagedSession, RefreshReport, SwitchOperation, SwitchPreview } from '../shared/types';
import { setTimeout as delay } from 'node:timers/promises';
const host = { openFolder: async () => {}, pickDirectory: async () => null, setLaunchAtLogin() {}, copyText: async () => {}, readText: async () => '' };
const turn = () => new Promise<void>(resolve => setImmediate(resolve));

test('idle analytics readback skips unchanged app events but preserves host changes and concurrent state notices', async t => {
  t.after(() => controller.shutdown());
  let supported = false;
  const events: import('../shared/types').Snapshot[] = [];
  const home = temporary(t), controller = new Controller(home, join(home, '.swapdesk'),
    { ...host, terminalAccessibilitySupported: () => supported },
    event => { if (event.type === 'state') events.push(event.snapshot); });
  const collect = async () => { await controller.analytics.collect(); await turn(); };
  await controller.terminalIntegration.refreshStatus();
  await collect();
  assert.equal(events.at(-1)?.terminalAccessibilitySupported, false);
  events.length = 0;
  const terminal = t.mock.method(controller.terminalIntegration, 'status');
  const skills = t.mock.method(controller.sharedSkills, 'status');
  const devices = t.mock.method(controller.devices, 'snapshot');
  await collect();
  assert.equal(events.length, 0);
  for (const check of [terminal, skills, devices]) assert.ok(check.mock.callCount() > 0);
  supported = true;
  await collect();
  assert.equal(events.length, 1);
  assert.equal(events[0].terminalAccessibilitySupported, true);
  await controller.analytics.collect();
  controller.changed();
  await turn();
  assert.equal(events.length, 2);
  await collect();
  assert.equal(events.length, 2);
});

test('refresh pool bounds total and provider concurrency, shares one account read, and reports failures individually', async t => {
  t.after(() => controller.shutdown());
  const home = temporary(t), controller = new Controller(home, join(home, '.swapdesk'), host, () => {});
  const accounts = [...Array.from({ length: 4 }, () => account(home, { provider: 'claude' })), ...Array.from({ length: 4 }, () => account(home, { provider: 'codex' }))];
  controller.store.commit({ accounts });
  const active = { total: 0, claude: 0, codex: 0 }, max = { ...active };
  const releases: Array<() => void> = [], reads = new Map<string, number>();
  const readIdentity = async (a: typeof accounts[number]) => {
    reads.set(a.id, (reads.get(a.id) ?? 0) + 1); active.total++; active[a.provider]++;
    for (const key of ['total', 'claude', 'codex'] as const) max[key] = Math.max(max[key], active[key]);
    await new Promise<void>(resolve => releases.push(resolve));
    active.total--; active[a.provider]--;
    if (a.id === accounts[7].id) throw new Error('controlled identity read failure');
    return { connected: true, subscription: true, email: null, identity: 'verified-id', plan: 'max' };
  };
  t.mock.method(controller.providers, 'identity', readIdentity);
  t.mock.method(controller.providers, 'readAccount', async (a: typeof accounts[number]) => ({ identity: await readIdentity(a), usage: blankUsage() }));
  t.mock.method(controller.providers, 'usage', async () => blankUsage());
  const all = controller.invoke({ type: 'accounts.refresh' }) as Promise<RefreshReport>;
  await turn(); assert.equal(active.total, 6);
  const initial = controller.snapshot();
  assert.deepEqual(initial.refreshProgress, { processed: 0, total: 8 });
  validateSnapshot(initial);
  assert.throws(() => validateSnapshot({ ...initial, refreshProgress: { processed: 9, total: 8 } }));
  assert.throws(() => validateSnapshot({ ...initial, refreshProgress: { processed: 0, total: 0 } }));
  const concurrent = controller.refreshAll();
  const same = controller.refresh(accounts[0], true); await turn(); assert.equal(reads.get(accounts[0].id), 1);
  releases.shift()!();
  for (let wait = 0; wait < 200 && reads.size === 6; wait++) await delay(5);
  assert.equal(reads.size, 7);
  assert.deepEqual(controller.snapshot().refreshProgress, { processed: 1, total: 8 });
  assert.deepEqual(initial.refreshProgress, { processed: 0, total: 8 });
  for (let wave = 0; wave < 8; wave++) { releases.splice(0).forEach(release => release()); await turn(); }
  const report = await all; await same;
  assert.deepEqual(await concurrent, report);
  assert.equal(controller.snapshot().refreshProgress, undefined);
  assert.deepEqual(max, { total: 6, claude: 3, codex: 3 });
  assert.equal(report.results.filter(item => item.status === 'success').length, 7);
  assert.equal(report.results.filter(item => item.status === 'error').length, 1);
  assert.deepEqual(controller.snapshot().refreshingAccountIds, []);
  assert.ok([...reads.values()].every(count => count === 1));
});

test('a round in the background keeps its small pool, and one that the user asks for reads the accounts on screen and the oldest values first', async t => {
  t.after(async () => { releases.splice(0).forEach(release => release()); await controller.shutdown(); });
  const home = temporary(t), controller = new Controller(home, join(home, '.swapdesk'), host, () => {});
  const accounts = Array.from({ length: 10 }, (_, index) => account(home, { provider: index % 2 ? 'claude' : 'codex', name: String(index) }));
  accounts.forEach((item, index) => { item.usage = { ...blankUsage(), source: item.provider, updatedAt: Date.now() - (index === 7 ? 900_000 : 300_000) }; });
  accounts[4].usage = blankUsage();
  controller.store.commit({ accounts });
  const releases: Array<() => void> = [], reads: string[] = [];
  const read = async (item: Account) => {
    reads.push(item.name); await new Promise<void>(resolve => releases.push(resolve));
    return { connected: true, subscription: true, email: null, identity: 'verified-id', plan: 'max' };
  };
  t.mock.method(controller.providers, 'identity', read);
  t.mock.method(controller.providers, 'readAccount', async (item: Account) => ({ identity: await read(item), usage: { ...blankUsage(), source: 'codex', updatedAt: Date.now() } }));
  t.mock.method(controller.providers, 'usage', async () => ({ ...blankUsage(), source: 'claude', updatedAt: Date.now() }));
  const finish = async (round: Promise<RefreshReport>) => {
    let done = false; void round.finally(() => { done = true; });
    while (!done) { releases.splice(0).forEach(release => release()); await turn(); }
    return (await round).results.map(row => [row.accountId, row.status]);
  };
  const report = accounts.map(item => [item.id, 'success']);

  const background = controller.refreshAll(); await turn();
  assert.deepEqual(reads, ['4', '7', '0'], 'the oldest values come first');
  const joined = controller.invoke({ type: 'accounts.refresh' }) as Promise<RefreshReport>; await turn();
  assert.equal(reads.length, 6, 'a round that the user joins goes on faster');
  assert.deepEqual(await finish(background), report); await joined;

  reads.length = 0;
  const requested = controller.invoke({ type: 'accounts.refresh', first: [accounts[9].id, accounts[8].id] }) as Promise<RefreshReport>; await turn();
  assert.deepEqual([reads.slice(0, 2), reads.length], [['9', '8'], 6]);
  assert.deepEqual(await finish(requested), report);
  reads.length = 0;
  const next = controller.refreshAll(); await turn();
  assert.equal(reads.length, 3, 'the next round in the background is small again');
  await finish(next);
});

function interruptedSwitch(t: TestContext) {
  t.after(async () => { gates.forEach(gate => gate.release()); await c.shutdown(); });
  const home = temporary(t), c = new Controller(home, join(home, '.swapdesk'), host, () => {});
  const accounts = Array.from({ length: 4 }, () => account(home, { provider: 'codex' }));
  const [source, target] = accounts, other = account(home);
  const session: ManagedSession = { id: randomUUID(), kind: 'work', accountId: source.id, provider: source.provider,
    name: 'Keep this request out of activity', autoName: true, cwd: home, state: 'stopped', startedAt: Date.now(), nativeId: randomUUID(), transcript: join(source.directory, 'work.jsonl') };
  const operation: SwitchOperation = { id: randomUUID(), previewId: randomUUID(), provider: source.provider, targetId: target.id,
    revision: 3, status: 'recovery-required', createdAt: Date.now(), updatedAt: Date.now(),
    entries: [{ sessionId: session.id, name: session.name, phase: 'recovery-required',
      source: { accountId: source.id, nativeId: session.nativeId, transcript: session.transcript } }] };
  c.store.commit({ accounts: [...accounts, other], sessions: [session], switchOperations: [operation] });
  const gates = Array.from({ length: 3 }, () => {
    let release!: () => void;
    const promise = new Promise<void>(resolve => { release = resolve; });
    return { promise, release };
  });
  const reads: string[] = [], identity = { connected: true, subscription: true, email: null, identity: 'verified-id', plan: 'plus' };
  c.providers.readAccount = async a => {
    reads.push(a.id);
    await gates[accounts.indexOf(a)]?.promise;
    return { identity, usage: { ...blankUsage(), source: 'codex', updatedAt: Date.now() } };
  };
  c.providers.identity = async () => { await gates[2].promise; return identity; };
  c.providers.usage = async () => blankUsage();
  c.providers.assertExecutionIdentity = async () => identity;
  c.store.state.settings.codexPath = resolve('tests/fixtures/fake-cli.mjs');
  const recover = (action: 'source' | 'target') => c.invoke({ type: 'session.switch.recover', operationId: operation.id, sessionId: session.id, action, revision: 3 });
  return { c, accounts, operation, gates, recover, reads };
}

for (const direction of ['source', 'target'] as const) test(`switch recovery to ${direction} waits for no read of another account and joins the one of its new account`, { timeout: 20_000 }, async t => {
  const { c, accounts, operation, gates, recover, reads } = interruptedSwitch(t);
  const recovered = { ...structuredClone(operation), revision: 4 };
  const run = t.mock.method(c.sessions, 'recoverSwitch', async (...[, , , , prepare]: Parameters<typeof c.sessions.recoverSwitch>) => { await prepare?.(); return recovered; });
  const all = c.refreshAll('startup'); await turn();
  assert.deepEqual(reads, accounts.slice(0, 2).map(a => a.id));
  const pending = recover(direction);
  if (direction === 'target') {
    await assert.rejects(recover(direction), /전환 중/);
    const next = c.invoke({ type: 'session.switch.preview', targetId: accounts[1].id, sessionIds: [] }) as Promise<SwitchPreview>;
    while (c.snapshot().switches?.length !== 2) await delay(5);
    assert.deepEqual(c.snapshot().switches?.map(item => item.stage), [{ kind: 'checking' }, { kind: 'waiting', for: 'switch' }]);
    gates[1].release();
    assert.deepEqual((await next).sessions, []);
  }
  assert.deepEqual(await pending, recovered);
  assert.equal(run.mock.callCount(), 1);
  assert.ok(c.snapshot().refreshingAccountIds.includes(accounts[0].id), 'the other read is still running');
  const recorded = c.store.state.activities.filter(event => event.title === '중단된 계정 전환을 복구했습니다.');
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].detail, `${basename(c.home)}: ${c.home}`);
  assert.doesNotMatch(JSON.stringify(c.store.state.activities), /Keep this request/);
  const [id, sessionId, action, revision, prepare] = run.mock.calls[0].arguments;
  assert.deepEqual([id, sessionId, action, revision], [operation.id, operation.entries[0].sessionId, direction, 3]);
  assert.equal(typeof prepare, direction === 'target' ? 'function' : 'undefined');
  gates.forEach(gate => gate.release());
  assert.deepEqual((await all).results.map(row => row.status), Array(5).fill('success'));
  assert.deepEqual(reads, accounts.map(a => a.id));
});

test('switch recovery rechecks its revision and its account after a wait, and cannot start during shutdown', async t => {
  const { c, accounts, operation, recover } = interruptedSwitch(t);
  let sending = true;
  t.mock.method(c.scheduler, 'isRunning', () => sending);
  const waiting = async () => { while (c.snapshot().switches?.[0]?.stage.kind !== 'waiting') await delay(5); };
  const stale = assert.rejects(recover('target'), /전환 결과가 변경/); await waiting();
  c.store.commit({ switchOperations: [{ ...operation, revision: 4 }] });
  sending = false; await stale;
  c.store.commit({ switchOperations: [operation] });
  const run = t.mock.method(c.sessions, 'recoverSwitch');
  sending = true;
  const replaced = assert.rejects(recover('source'), /계정 등록 정보가 변경/); await waiting();
  c.store.commit({ accounts: c.store.state.accounts.map(a => a === accounts[0] ? { ...a } : a) });
  await replaced;
  const closed = assert.rejects(recover('source'), /종료 중/); await waiting();
  await Promise.all([c.shutdown(), closed]);
  assert.equal(run.mock.callCount(), 0);
});

test('switch recovery preserves a failed state publication and lets queued accounts finish', async t => {
  const { c, accounts, gates, recover, reads } = interruptedSwitch(t);
  const { StatePublicationError } = await import('../electron/state-file');
  const failure = new StatePublicationError('not-published', new Error('controlled write failure'));
  const save = c.store.commitAccount.bind(c.store);
  t.mock.method(c.store, 'commitAccount', (...args: Parameters<typeof save>) => {
    if (args[0] === accounts[1]) throw failure;
    return save(...args);
  });
  let moved = false;
  t.mock.method(c.sessions, 'recoverSwitch', async (...[, , , , prepare]: Parameters<typeof c.sessions.recoverSwitch>) => { await prepare!(); moved = true; });
  const all = c.refreshAll('startup'); await turn();
  const refused = assert.rejects(recover('target'), error => error === failure);
  gates.forEach(gate => gate.release());
  await refused;
  assert.equal(moved, false);
  assert.deepEqual((await all).results.map(row => row.status), ['success', 'error', 'success', 'success', 'success']);
  assert.deepEqual([...new Set(reads)], accounts.map(a => a.id));
});

test('settings patches refuse stale expected values without overwriting concurrent fields', async t => {
  let controller: Controller;
  const home = temporary(t, () => controller?.shutdown());
  controller = new Controller(home, join(home, '.swapdesk'), host, () => {});
  const current = controller.store.state.settings.closeToTray;
  await controller.invoke({ type: 'settings.update', settings: { closeToTray: !current }, expected: { closeToTray: current } });
  await assert.rejects(controller.invoke({ type: 'settings.update', settings: { closeToTray: current }, expected: { closeToTray: current } }), /설정이.*변경/);
  assert.equal(controller.store.state.settings.closeToTray, !current);
});

test('login confirmation owns its account through usage readback and blocks only switches of that account', async t => {
  t.after(() => controller.shutdown());
  const home = temporary(t), controller = new Controller(home, join(home, '.swapdesk'), host, () => {});
  const a = account(home, { provider: 'codex' }), target = account(home, { provider: 'codex' });
  const { randomUUID } = await import('node:crypto');
  const session: import('../shared/types').ManagedSession = { id: randomUUID(), kind: 'login', accountId: a.id, provider: a.provider, name: 'Login', cwd: a.directory, nativeId: null, transcript: null, state: 'stopped', startedAt: Date.now(), loginState: 'checking' };
  controller.store.commit({ accounts: [a, target], sessions: [session] });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  t.mock.method(controller.providers, 'readAccount', async (candidate: typeof a) => { if (candidate.id === a.id) await gate; return { identity: { connected: true, subscription: true, email: null, identity: 'verified-id', plan: 'plus' }, usage: blankUsage() }; });
  const confirming = controller.finishLogin(session); await turn();
  await assert.rejects(controller.invoke({ type: 'account.update', id: a.id, name: 'Concurrent edit' }), /진행 중/);
  await assert.rejects(controller.invoke({ type: 'session.switch.preview', targetId: a.id, sessionIds: [] }), /진행 중인 로그인/);
  assert.deepEqual((await controller.invoke({ type: 'session.switch.preview', targetId: target.id, sessionIds: [] }) as SwitchPreview).sessions, []);
  const report = await controller.invoke({ type: 'accounts.refresh' }) as RefreshReport;
  assert.deepEqual(report.results.find(item => item.accountId === a.id), { accountId: a.id, status: 'skipped', reason: 'login' });
  release(); await confirming; assert.equal(session.loginState, 'complete');
  await controller.invoke({ type: 'account.update', id: a.id, name: 'After confirmation' });
  assert.equal(a.name, 'After confirmation');
});

test('an idle login waiting for browser authorization blocks only switch previews of its account', async t => {
  const home = temporary(t), controller = new Controller(home, join(home, '.swapdesk'), host, () => {});
  t.after(() => controller.devices.close());
  const a = account(home, { provider: 'codex' }), target = account(home, { provider: 'codex' });
  const { randomUUID } = await import('node:crypto');
  const session: import('../shared/types').ManagedSession = { id: randomUUID(), kind: 'login', accountId: a.id, provider: a.provider, name: 'Browser login', cwd: a.directory, nativeId: null, transcript: null, state: 'idle', startedAt: Date.now(), loginState: 'waiting' };
  controller.store.commit({ accounts: [a, target], sessions: [session] });
  await controller.invoke({ type: 'session.switch.preview', targetId: target.id, sessionIds: [] });
  await assert.rejects(controller.invoke({ type: 'session.switch.preview', targetId: a.id, sessionIds: [] }), /진행 중인 로그인/);
  controller.store.commitSession(session, { ...session, state: 'stopped', loginState: 'cancelled' });
  const preview = await controller.invoke({ type: 'session.switch.preview', targetId: a.id, sessionIds: [] }) as SwitchPreview;
  assert.deepEqual(preview.sessions, []);
});

test('each unchanged skill sync uses one ownership scan and rejects accounts replaced since the previous pass', async t => {
  t.after(() => c.shutdown());
  const home = temporary(t), c = new Controller(home, join(home, '.swapdesk'), host, () => {});
  const accounts = [account(home), account(home, { provider: 'codex' })];
  c.store.commit({ accounts });
  const scan = t.mock.method(c.profileRoots, 'accessBatch'), single = t.mock.method(c.profileRoots, 'access');
  for (const enabled of [false, true, false]) {
    c.sharedSkills.sync(accounts, enabled);
    scan.mock.resetCalls(); single.mock.resetCalls();
    c.sharedSkills.sync(accounts, enabled);
    assert.equal(scan.mock.callCount(), 1);
    assert.equal(single.mock.callCount(), 0);
    assert.ok((await c.sharedSkills.refreshStatus(accounts)).every(link => link.status === (enabled ? 'shared' : 'local')));
  }
  const current = accounts.map(a => ({ ...a }));
  c.store.commit({ accounts: current });
  c.sharedSkills.sync(accounts, true);
  assert.ok((await c.sharedSkills.refreshStatus(current)).every(link => link.status === 'conflict' && /등록 정보/.test(link.error!)));
  assert.ok(accounts.every(a => !existsSync(join(a.directory, 'skills'))));
});

for (const operation of ['create', 'connect', 'disconnect'] as const) test(`skill sync rechecks peer aliases before ${operation}`, async t => {
  t.after(() => c.shutdown());
  const home = temporary(t), c = new Controller(home, join(home, '.swapdesk'), host, () => {});
  const { mkdirSync } = await import('node:fs');
  const a = account(home), other = account(home), accounts = [a, other];
  c.store.commit({ accounts });
  const source = join(home, '.claude/skills'), destination = join(a.directory, 'skills'), manifest = join(c.dataDirectory, 'skill-links', a.id + '.json');
  const linked = operation === 'disconnect';
  if (operation === 'connect') mkdirSync(source, { recursive: true });
  c.sharedSkills.sync(accounts, linked);
  const scan = c.profileRoots.accessBatch.bind(c.profileRoots);
  t.mock.method(c.profileRoots, 'accessBatch', (profiles: typeof accounts) => {
    const initial = scan(profiles);
    renameSync(other.directory, other.directory + '-retained');
    symlinkSync(a.directory, other.directory);
    return initial;
  });
  c.sharedSkills.sync(accounts, !linked);
  assert.equal(existsSync(source), operation !== 'create');
  assert.equal(!!lstatSync(destination, { throwIfNoEntry: false })?.isSymbolicLink(), linked);
  assert.equal(existsSync(manifest), linked);
  assert.ok((await c.sharedSkills.refreshStatus(accounts)).every(link => link.status === 'conflict'));
});

test('settings synchronization publishes its resulting skill conflict and recovered status to state subscribers', async t => {
  let controller: Controller;
  const home = temporary(t, () => controller?.shutdown()), events: import('../shared/types').AppEvent[] = [];
  controller = new Controller(home, join(home, '.swapdesk'), host, event => events.push(event));
  const a = account(home); controller.store.commit({ accounts: [a] });
  const { mkdirSync, writeFileSync } = await import('node:fs');
  const shared = join(home, '.claude/skills/same'), own = join(a.directory, 'skills/same');
  mkdirSync(shared, { recursive: true }); mkdirSync(own, { recursive: true });
  writeFileSync(join(shared, 'SKILL.md'), 'shared'); writeFileSync(join(own, 'SKILL.md'), 'different');
  await controller.invoke({ type: 'settings.update', settings: { sharedSkills: true } });
  const state = () => events.filter((event): event is Extract<import('../shared/types').AppEvent, { type: 'state' }> => event.type === 'state').at(-1)!.snapshot;
  const waitForStatus = async (status: 'conflict' | 'shared') => {
    const deadline = Date.now() + 5000;
    while (!events.some(event => event.type === 'state') || state().skillLinks[0].status !== status) { assert.ok(Date.now() < deadline, `State subscribers did not receive ${status}`); await delay(10); }
  };
  await waitForStatus('conflict');
  assert.equal(state().skillLinks[0].status, 'conflict');
  writeFileSync(join(own, 'SKILL.md'), 'shared');
  await controller.invoke({ type: 'settings.update', settings: { sharedSkills: true } });
  await waitForStatus('shared');
  assert.equal(state().skillLinks[0].status, 'shared');
});

test('first confirmed login sets a provider default and subsequent logins preserve that choice', async t => {
  t.after(() => controller.shutdown());
  const home = temporary(t), controller = new Controller(home, join(home, '.swapdesk'), host, () => {});
  const first = account(home, { provider: 'codex' }), second = account(home, { provider: 'codex' });
  const { randomUUID } = await import('node:crypto');
  const login = (a: typeof first): import('../shared/types').ManagedSession => ({ id: randomUUID(), kind: 'login', accountId: a.id, provider: a.provider, name: 'Login', cwd: a.directory, nativeId: null, transcript: null, state: 'stopped', startedAt: Date.now(), loginState: 'checking' });
  const sessions = [login(first), login(second)]; controller.store.commit({ accounts: [first, second], sessions });
  t.mock.method(controller.providers, 'readAccount', async () => ({ identity: { connected: true, subscription: true, email: null, identity: 'verified-id', plan: 'plus' }, usage: blankUsage() }));
  await controller.finishLogin(sessions[0]); assert.equal(controller.store.state.active.codex, first.id);
  await controller.finishLogin(sessions[1]); assert.equal(controller.store.state.active.codex, first.id);
});

test('failed initial default publication preserves confirmed authentication and an explicit Codex denial', async t => {
  t.after(() => controller.shutdown());
  const home = temporary(t), controller = new Controller(home, join(home, '.swapdesk'), host, () => {});
  const a = account(home, { provider: 'codex', auth: 'unknown' });
  const { randomUUID } = await import('node:crypto');
  const session: import('../shared/types').ManagedSession = { id: randomUUID(), kind: 'login', accountId: a.id, provider: a.provider, name: 'Login', cwd: a.directory, nativeId: null, transcript: null, state: 'stopped', startedAt: Date.now(), loginState: 'checking' };
  controller.store.commit({ accounts: [a], sessions: [session] });
  const usage = normalizeCodexUsage({ accountId: 'workspace', ordinaryUsageAllowed: false, rateLimits: {} });
  const reads = t.mock.method(controller.providers, 'readAccount', async () => ({ identity: { connected: true, subscription: true, email: 'verified@example.invalid', identity: 'verified-id', plan: 'plus' }, usage }));
  const { StatePublicationError } = await import('../electron/state-file');
  const commit = controller.store.commit.bind(controller.store);
  t.mock.method(controller.store, 'commit', (patch: Parameters<typeof commit>[0], apply?: Parameters<typeof commit>[1]) => {
    if (patch.active) throw new StatePublicationError('not-published', new Error('controlled storage write failure'));
    return commit(patch, apply);
  });
  await assert.rejects(controller.finishLogin(session), error => { assert.equal((error as { code: string }).code, 'storage'); assert.match((error as Error).message, /로그인은 완료됐지만/); return true; });
  assert.equal(a.auth, 'connected'); assert.equal(a.identity, 'verified-id'); assert.equal(session.loginState, 'complete');
  assert.equal(controller.store.state.active.codex, undefined);
  const persisted = readStoredState(controller.dataDirectory);
  assert.equal(persisted.accounts[0].auth, 'connected'); assert.equal(persisted.sessions[0].loginState, 'complete');
  assert.equal(reads.mock.callCount(), 1);
  assert.deepEqual(persisted.accounts[0].usage, usage);
  assert.match(workStartReason(a)!, /Codex가 일반 사용/);
});

test('importing a verified provider default initializes selection without changing an existing selection', async t => {
  t.after(() => controller.shutdown());
  const home = temporary(t), controller = new Controller(home, join(home, '.swapdesk'), host, () => {});
  const { mkdirSync } = await import('node:fs'); mkdirSync(join(home, '.codex'));
  t.mock.method(controller.providers, 'identity', async () => ({ connected: true, subscription: true, email: 'imported@example.invalid', identity: 'imported-id', plan: 'plus' }));
  t.mock.method(controller.providers, 'usage', async () => blankUsage());
  t.mock.method(controller.providers, 'readAccount', async () => ({ identity: { connected: true, subscription: true, email: 'imported@example.invalid', identity: 'imported-id', plan: 'plus' }, usage: blankUsage() }));
  const imported = await controller.invoke({ type: 'account.add', provider: 'codex', name: 'Imported', existing: true }) as import('../shared/types').Account;
  assert.equal(imported.auth, 'connected'); assert.equal(controller.store.state.active.codex, imported.id);
  const selected = account(home, { provider: 'claude' }); controller.store.commit({ accounts: [...controller.store.state.accounts, selected], active: { ...controller.store.state.active, claude: selected.id } });
  mkdirSync(join(home, '.claude'));
  await controller.invoke({ type: 'account.add', provider: 'claude', name: 'Second imported', existing: true });
  assert.equal(controller.store.state.active.claude, selected.id);
});

test('cancelled and failed login exit callbacks cannot start a refresh or block immediate retry', async t => {
  let controller: Controller;
  const home = temporary(t, () => controller?.shutdown());
  controller = new Controller(home, join(home, '.swapdesk'), host, () => {});
  const a = account(home); controller.store.commit({ accounts: [a] });
  const { randomUUID } = await import('node:crypto');
  let identityReads = 0, retries = 0;
  t.mock.method(controller.providers, 'identity', async () => { identityReads++; throw new Error('Unexpected authentication read'); });
  t.mock.method(controller.sessions, 'start', async () => { retries++; return { retried: true }; });
  // The original explicit CLI fixture advertises supported offline capabilities.
  const { resolve } = await import('node:path'); controller.store.state.settings.claudePath = resolve('tests/fixtures/fake-cli.mjs');
  for (const loginState of ['cancelled', 'error'] as const) {
    const session: import('../shared/types').ManagedSession = { id: randomUUID(), kind: 'login', accountId: a.id, provider: a.provider, name: 'Ended login', cwd: a.directory, nativeId: null, transcript: null, state: 'stopped', startedAt: Date.now(), loginState };
    controller.store.commit({ sessions: [...controller.store.state.sessions, session] });
    await controller.finishLogin(session);
    assert.equal(identityReads, 0); assert.deepEqual(controller.snapshot().refreshingAccountIds, []);
    await controller.invoke({ type: 'account.login', id: a.id });
  }
  assert.equal(retries, 2); assert.equal(a.auth, 'connected');
});

test('queued refreshes allow edits and removal, then re-check registration when a slot opens', async t => {
  t.after(() => c.shutdown());
  const home = temporary(t), c = new Controller(home, join(home, '.swapdesk'), host, () => {});
  const accounts = Array.from({ length: 4 }, () => account(home, { provider: 'codex' }));
  const { resolve } = await import('node:path'), { writeFileSync } = await import('node:fs');
  c.store.state.settings.codexPath = resolve('tests/fixtures/fake-cli.mjs');
  accounts[2].identity = accounts[2].id;
  writeFileSync(join(accounts[2].directory, '.fixture-account-response.json'), JSON.stringify({ account: { type: 'chatgpt', accountId: accounts[2].id } }));
  c.store.commit({ accounts });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; }), reads: string[] = [];
  c.providers.readAccount = async current => {
    reads.push(current.id); await gate;
    return { identity: { connected: true, subscription: true, email: null, identity: current.id, plan: 'plus' }, usage: blankUsage() };
  };
  const all = c.refreshAll(); await turn();
  try {
    assert.deepEqual(c.snapshot().refreshingAccountIds, accounts.slice(0, 2).map(a => a.id));
    await assert.rejects(c.invoke({ type: 'account.update', id: accounts[0].id, name: 'Busy' }), /진행 중/);
    await c.invoke({ type: 'account.update', id: accounts[2].id, name: 'Renamed' });
    const session = await c.invoke({ type: 'session.start', id: accounts[2].id, cwd: home, name: 'Queued launch' }) as import('../shared/types').ManagedSession;
    assert.equal(session.kind, 'work'); assert.equal(session.accountId, accounts[2].id);
    await c.invoke({ type: 'session.stop', id: session.id });
    await removeAccount(c, accounts[3].id);
  } finally { release(); }
  const report = await all;
  assert.equal(accounts[2].name, 'Renamed');
  assert.deepEqual(report.results[3], { accountId: accounts[3].id, status: 'skipped', reason: 'unavailable' });
  assert.deepEqual(reads, accounts.slice(0, 3).map(a => a.id));
  assert.deepEqual(c.snapshot().refreshingAccountIds, []);
});

test('a failed login confirmation remains eligible for full refresh after restart while a pristine profile stays untouched', async t => {
  const { randomUUID } = await import('node:crypto');
  t.after(() => c.shutdown());
  const home = temporary(t), data = join(home, '.swapdesk');
  let c = new Controller(home, data, host, () => {});
  const a = account(home, { provider: 'codex', auth: 'unknown', subscription: false }), pristine = account(home, { provider: 'codex', auth: 'unknown', subscription: false });
  const login: import('../shared/types').ManagedSession = { id: randomUUID(), kind: 'login', accountId: a.id, provider: a.provider, name: 'Login', cwd: a.directory, nativeId: null, transcript: null, state: 'stopped', startedAt: Date.now(), loginState: 'checking' };
  c.store.commit({ accounts: [a, pristine], sessions: [login] });
  c.providers.readAccount = async () => { throw new Error('temporary read failure'); };
  await c.finishLogin(login); assert.equal(login.loginState, 'error'); assert.ok(a.authError);
  await c.shutdown();
  c = new Controller(home, data, host, () => {});
  c.providers.readAccount = async current => {
    assert.equal(current.id, a.id);
    return { identity: { connected: true, subscription: true, identity: 'verified', email: null, plan: 'plus' }, usage: blankUsage() };
  };
  assert.deepEqual((await c.refreshAll()).results, [
    { accountId: a.id, status: 'success' },
    { accountId: pristine.id, status: 'skipped', reason: 'unchecked' },
  ]);
  assert.equal(c.account(a.id).auth, 'connected'); assert.equal(c.account(a.id).authError, undefined);
  assert.equal(c.store.state.active.codex, undefined);
});
