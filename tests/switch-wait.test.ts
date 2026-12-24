import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Controller } from '../electron/controller';
import { normalizeCodexUsage } from '../electron/domain';
import { validateSnapshot } from '../shared/response-schema';
import type { Account, ManagedSession, SwitchOperation, SwitchPreview } from '../shared/types';
import { account, claudeLimit, readStoredState, removeAccount, temporary } from './helpers';

const host = { openFolder: async () => {}, pickDirectory: async () => null, setLaunchAtLogin: () => {}, copyText: async () => {}, readText: async () => '' };
const providers = ['claude', 'codex'] as const;

function signIn(current: Account, identity = current.identity ?? current.id) {
  const { directory, provider } = current; current.identity ??= identity;
  writeFileSync(join(directory, '.fixture-auth.json'), JSON.stringify({ email: identity }));
  if (provider === 'codex') {
    writeFileSync(join(directory, 'auth.json'), JSON.stringify({ identity }));
    writeFileSync(join(directory, '.fixture-account-response.json'), JSON.stringify({ account: { type: 'chatgpt', accountId: identity, email: null, planType: 'plus' } }));
  } else {
    writeFileSync(join(directory, '.credentials.json'), JSON.stringify({ identity }));
    writeFileSync(join(directory, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, oauthAccount: { accountUuid: identity } }));
    writeFileSync(join(directory, '.fixture-identity-response.json'), JSON.stringify({ code: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email: null, accountUuid: identity, subscriptionType: 'max' }) }));
  }
}

/** Work that really runs in the test CLI, with every check of a login or its limits recorded and held on request.
    Without `ahead` the preview checks nothing, as if the user confirmed it long after its check. */
function fixture(t: TestContext, provider: Account['provider'], { ahead = false } = {}) {
  let c!: Controller;
  const root = temporary(t, async () => { for (const gate of gates.values()) gate.release(); await c?.shutdown(); }), data = join(root, '.swapdesk'), project = join(root, 'project');
  mkdirSync(project);
  c = new Controller(root, data, host, () => {});
  c.store.state.settings[`${provider}Path`] = resolve('tests/fixtures/fake-cli.mjs');
  // The first two accounts take both reads that a provider may have at once in the background.
  const names = ['other', 'source', 'another', 'target', 'third'] as const;
  const accounts = names.map(name => account(root, { provider, name, schedule: { enabled: false, model: 'haiku', nextRunAt: null, lastRunAt: null, lastWindow: null, state: 'off' } }));
  accounts.forEach(item => signIn(item));
  c.store.commit({ accounts, active: { [provider]: accounts[1].id } });
  const [other, source, another, target, third] = accounts;
  const checks: string[] = [], gates = new Map<string, { entered: Promise<void>; enter: () => void; opened: Promise<void>; release: () => void }>();
  const held = async (item: Account, check: string) => {
    checks.push(`${item.name} ${check}`);
    const gate = gates.get(item.id);
    if (gate) { gate.enter(); await gate.opened; }
  };
  if (!ahead) t.mock.method(c as unknown as { checkAhead(): Promise<void> }, 'checkAhead', async () => {});
  const busy = new Set<string>();
  t.mock.method(c.scheduler, 'isRunning', (item: string) => busy.has(item));
  const own = c.providers as unknown as Record<string, (item: Account, ...rest: unknown[]) => Promise<unknown>>;
  // One Codex process answers both questions.
  for (const [method, check] of provider === 'codex' ? [['codex', 'check']] : [['identity', 'login'], ['usage', 'limits']]) {
    const original = own[method].bind(c.providers);
    t.mock.method(own, method, async (item: Account, ...rest: unknown[]) => { await held(item, check); return original(item, ...rest); });
  }
  const hold = (item: Account) => {
    let enter!: () => void, release!: () => void;
    const entered = new Promise<void>(done => { enter = done; }), opened = new Promise<void>(done => { release = done; });
    gates.set(item.id, { entered, enter, opened, release: () => { gates.delete(item.id); release(); } });
    return gates.get(item.id)!;
  };
  const until = async (check: () => boolean, message = 'Timed out waiting for the owned CLI') => {
    for (const end = Date.now() + 20_000; !check(); await delay(20)) assert.ok(Date.now() < end, message);
  };
  const start = async (name: string) => {
    const { id } = await c.invoke({ type: 'session.start', id: source.id, cwd: project, name }) as ManagedSession;
    await until(() => (c.sessions.buffers.get(id) ?? '').includes('TEST TERMINAL'));
    c.sessions.input(id, `question for ${name}\r`);
    for (const end = Date.now() + 20_000; !c.sessions['activities'].get(id)?.safe || !c.sessions.get(id).transcript; await delay(20)) { assert.ok(Date.now() < end, 'The work did not settle'); await c.sessions.poll(); }
    return id;
  };
  const preview = async (ids: string[], to = target) => {
    const result = await c.invoke({ type: 'session.switch.preview', targetId: to.id, sessionIds: ids }) as SwitchPreview;
    assert.deepEqual(result.sessions.map(row => row.reason), ids.map(() => undefined));
    return result;
  };
  const execute = ({ id, revision }: SwitchPreview) => c.invoke({ type: 'session.switch.execute', previewId: id, revision }) as Promise<SwitchOperation | null>;
  const active = () => { const { switches } = validateSnapshot(c.snapshot()) as ReturnType<Controller['snapshot']>; return switches ?? []; };
  const stage = () => active().at(-1)?.stage;
  /** The last checks are too old to be used again, but the limits on screen are still current. */
  const age = (ms: number) => {
    for (const { verifiedAt, ...row } of c.providers['executionIdentityCache'].values()) c.providers['executionIdentityCache'].set(row.accountId, { ...row, verifiedAt: verifiedAt - ms });
    for (const item of accounts) if (item.usage.updatedAt) item.usage.updatedAt -= ms;
  };
  const unchanged = (id: string) => {
    assert.equal(c.sessions.get(id).accountId, source.id);
    assert.ok(c.sessions.terminals.has(id), 'the work keeps running on its account');
    assert.deepEqual(readStoredState(data).switchOperations ?? [], []);
  };
  return { c, data, project, other, another, source, target, third, busy, checks, hold, until, start, preview, execute, active, stage, age, unchanged };
}
const starts = (item: Account) => { try { return readFileSync(join(item.directory, '.fixture-session-starts.jsonl'), 'utf8').trim().split('\n').length; } catch { return 0; } };

for (const provider of providers) test(`${provider} work changes accounts at once while its present account and others are being read`, async t => {
  const { c, other, source, target, checks, hold, start, preview, execute } = fixture(t, provider), id = await start('Work');
  const gates = [hold(other), hold(source)], round = c.refreshAll();
  await Promise.all(gates.map(gate => gate.entered));
  const operation = await execute(await preview([id]));
  assert.equal(operation?.status, 'complete');
  assert.deepEqual([c.sessions.get(id).accountId, starts(target)], [target.id, 1]);
  assert.deepEqual(c.snapshot().refreshingAccountIds.filter(item => item !== target.id).sort(), [other.id, source.id].sort(), 'both reads are still running');
  for (const gate of gates) gate.release();
  const { results } = await round;
  assert.deepEqual(results.filter(row => row.status === 'error'), []);
  assert.ok(checks.some(check => check.startsWith('another')), 'the paused round goes on with the remaining accounts');
  assert.equal(source.auth, 'connected');
});

for (const provider of providers) test(`${provider} work changes accounts while its new account is being read, without a second check of the same thing`, async t => {
  const { c, target, checks, hold, start, preview, execute, stage, until } = fixture(t, provider), id = await start('Work');
  const request = await preview([id]), gate = hold(target), read = c.invoke({ type: 'account.refresh', id: target.id });
  await gate.entered;
  const switching = execute(request);
  await until(() => !!stage());
  assert.deepEqual(stage(), { kind: 'checking' });
  await assert.rejects(c.invoke({ type: 'session.input', id, data: 'x', generation: c.sessions.liveGenerations()[id] }), /계정 전환 중/);
  assert.ok(c.sessions.terminals.has(id), 'the work keeps running during the check');
  gate.release(); await read;
  assert.equal((await switching)?.status, 'complete');
  assert.deepEqual([c.sessions.get(id).accountId, stage()], [target.id, undefined]);
  assert.equal(checks.filter(check => check === (provider === 'codex' ? 'target check' : 'target limits')).length, 1);
});

for (const provider of providers) test(`${provider} work stays where it is when its switch is cancelled during the check`, async t => {
  const { c, target, hold, start, preview, execute, active, until, unchanged } = fixture(t, provider), id = await start('Work');
  const request = await preview([id]), gate = hold(target), switching = execute(request);
  await gate.entered;
  await until(() => active().length === 1);
  const [{ id: current, ...rest }] = active();
  assert.deepEqual(rest, { kind: 'move', targetId: target.id, sessionIds: [id], stage: { kind: 'checking' } });
  assert.equal(await c.invoke({ type: 'session.switch.cancel', id: current }), true);
  assert.equal(await switching, null, 'the switch ends although the CLI still answers');
  unchanged(id);
  assert.equal(await c.invoke({ type: 'session.input', id, data: '', generation: c.sessions.liveGenerations()[id] }), null, 'the terminal takes input again');
  assert.equal(await c.invoke({ type: 'session.switch.cancel', id: current }), false);
  assert.ok(!c.store.state.activities.some(event => /전환/.test(event.title)), 'a choice of the user is no failure');
  gate.release();
  assert.equal((await execute(await preview([id])))?.status, 'complete');
});

test('a switch cannot be cancelled after its work closed', async t => {
  const { c, start, preview, execute, active, stage } = fixture(t, 'claude'), id = await start('Work');
  let cancelled: unknown;
  const stop = c.sessions.stop.bind(c.sessions);
  t.mock.method(c.sessions, 'stop', async (work: string, preserve?: boolean) => {
    await stop(work, preserve);
    if (preserve) { assert.deepEqual(stage(), { kind: 'moving' }); cancelled = await c.invoke({ type: 'session.switch.cancel', id: active()[0].id }); }
  });
  assert.equal((await execute(await preview([id])))?.status, 'complete');
  assert.equal(cancelled, false);
});

test('a switch waits for the automatic start of its new account only', async t => {
  const { c, other, source, target, busy, start, preview, execute, stage, until } = fixture(t, 'claude'), id = await start('Work');
  for (const item of [other, source, target]) busy.add(item.id);
  const request = await preview([id]);
  c.sessions['previews'].get(request.id)!.expiresAt = Date.now() + 1000;
  const switching = execute(request);
  await until(() => stage()?.kind === 'waiting');
  assert.deepEqual(stage(), { kind: 'waiting', for: 'schedule', accountId: target.id });
  await delay(1100);
  busy.delete(target.id);
  assert.equal((await switching)?.status, 'complete', 'a confirmed switch does not expire while it waits');
  assert.equal(c.sessions.get(id).accountId, target.id);
});

test('a waiting switch can be cancelled, gives up after a while and follows the end of the app', async t => {
  const { c, data, source, target, busy, start, preview, execute, active, stage, until, unchanged } = fixture(t, 'codex'), id = await start('Work');
  busy.add(target.id);
  const cancelled = execute(await preview([id]));
  await until(() => stage()?.kind === 'waiting');
  assert.equal(await c.invoke({ type: 'session.switch.cancel', id: active()[0].id }), true);
  assert.equal(await cancelled, null);
  unchanged(id);
  c['switchWaitLimit'] = 80;
  await assert.rejects(execute(await preview([id])), /끝나지 않아 전환하지 않았습니다/);
  unchanged(id);
  c['switchWaitLimit'] = 60_000;
  const closing = assert.rejects(execute(await preview([id])), /종료 중/);
  await until(() => stage()?.kind === 'waiting');
  const closed = c.shutdown();
  await closing; await closed;
  const saved = readStoredState(data);
  assert.deepEqual([saved.sessions[0].accountId, saved.switchOperations ?? []], [source.id, []]);
});

test('two switches run one after the other, and a second click on the same work starts nothing', async t => {
  const { c, target, third, start, preview, execute, active, until } = fixture(t, 'claude'), first = await start('First'), second = await start('Second');
  const requests = [await preview([first]), await preview([second], third)];
  let running = 0, most = 0;
  const own = c.sessions as unknown as Record<string, (...values: unknown[]) => Promise<unknown>>, original = own.runSwitch;
  t.mock.method(own, 'runSwitch', async function (this: unknown, ...values: unknown[]) {
    most = Math.max(most, ++running);
    try { return await original.apply(this, values); } finally { running--; }
  });
  const results = [execute(requests[0]), execute(requests[1])], again = assert.rejects(execute(requests[0]), /계정 전환 중/);
  await until(() => active().some(item => item.stage.kind === 'waiting' && item.stage.for === 'switch' && item.sessionIds[0] === second));
  assert.deepEqual((await Promise.all(results)).map(operation => operation?.status), ['complete', 'complete']);
  await again;
  assert.deepEqual([c.sessions.get(first).accountId, c.sessions.get(second).accountId, starts(target), starts(third), most], [target.id, third.id, 1, 1, 1]);
  assert.equal(c.store.state.switchOperations!.length, 2);
});

test('a switch waits for a reset credit of its new account only', async t => {
  const { c, other, target, start, preview, execute, stage, until } = fixture(t, 'codex'), id = await start('Work');
  for (const item of [other, target]) {
    writeFileSync(join(item.directory, '.fixture-rate-limits-response.json'), JSON.stringify({ rateLimits: {}, rateLimitResetCredits: { availableCount: 1, credits: [{ id: 'credit', grantedAt: 1, expiresAt: null, status: 'available', resetType: 'codexRateLimits' }] } }));
    await c.invoke({ type: 'account.refresh', id: item.id });
  }
  const releases = new Map<string, () => void>();
  t.mock.method(c.providers, 'consume', async (item: Account) => { await new Promise<void>(done => releases.set(item.id, done)); return { outcome: 'reset' }; });
  const use = (item: Account) => c.invoke({ type: 'reset.use', id: item.id, creditId: 'credit' });
  const pending = [use(other), use(target)];
  await Promise.race([until(() => releases.size === 2), ...pending]);
  const switching = execute(await preview([id]));
  await until(() => stage()?.kind === 'waiting');
  assert.deepEqual(stage(), { kind: 'waiting', for: 'account', accountId: target.id });
  releases.get(target.id)!(); await pending[1];
  assert.equal((await switching)?.status, 'complete', 'the reset of another account is still open');
  releases.get(other.id)!(); await pending[0];
});

test('a switch waits for new work and for changes to the shared files of any account, and both finish', async t => {
  const { c, project, other, another, target, hold, start, preview, execute, stage, until } = fixture(t, 'claude'), id = await start('Work');
  const request = await preview([id]), gate = hold(other), starting = c.invoke({ type: 'session.start', id: other.id, cwd: project, name: 'New work' }) as Promise<ManagedSession>;
  await gate.entered;
  let release!: () => void;
  t.mock.method(c.workspace, 'resolve', () => new Promise<void>(done => { release = done; }));
  const resolving = c.invoke({ type: 'account.workspace.resolve', id: another.id, revision: '0'.repeat(64) });
  await until(() => !!release);
  const switching = execute(request);
  await until(() => stage()?.kind === 'waiting');
  assert.deepEqual(stage(), { kind: 'waiting', for: 'account', accountId: another.id });
  release(); await resolving;
  await until(() => { const current = stage(); return current?.kind === 'waiting' && current.for === 'work'; });
  gate.release();
  assert.ok(c.sessions.terminals.has((await starting).id), 'the switch does not refuse work that was already starting');
  assert.equal((await switching)?.status, 'complete');
  assert.equal(c.sessions.get(id).accountId, target.id);
});

test('an account cannot be removed under a waiting switch, and a replaced registration ends it', async t => {
  const { c, target, busy, start, preview, execute, stage, until, unchanged } = fixture(t, 'claude'), id = await start('Work');
  const request = await preview([id]); busy.add(target.id);
  const switching = assert.rejects(execute(request), /계정 등록 정보가 변경/);
  await until(() => stage()?.kind === 'waiting');
  await assert.rejects(removeAccount(c, target.id), /진행 중/);
  c.store.commit({ accounts: c.store.state.accounts.map(item => item === target ? { ...item } : item) });
  await switching;
  unchanged(id);
  busy.clear(); await removeAccount(c, target.id);
  await assert.rejects(execute(request), /계정을 찾을 수 없습니다/);
  unchanged(id);
});

for (const provider of providers) test(`${provider} work is not moved to an account whose login ended or changed after its last check`, async t => {
  const { c, target, start, preview, execute, unchanged } = fixture(t, provider), id = await start('Work');
  await c.invoke({ type: 'account.refresh', id: target.id });
  signIn({ ...target, identity: 'someone-else' });
  await assert.rejects(execute(await preview([id])), /추가한 계정과 현재 로그인 계정/);
  unchanged(id);
  assert.equal(starts(target), 0);
  signIn(target);
  await c.invoke({ type: 'account.refresh', id: target.id });
  const response = provider === 'codex' ? '.fixture-account-response.json' : '.fixture-identity-response.json', saved = provider === 'codex' ? 'auth.json' : '.credentials.json';
  const request = await preview([id]);
  writeFileSync(join(target.directory, response), JSON.stringify(provider === 'codex' ? { account: null } : { code: 1, stdout: JSON.stringify({ loggedIn: false, authMethod: 'none' }) }));
  writeFileSync(join(target.directory, saved), '{"signedOut":true}');
  await assert.rejects(execute(request), /로그인/);
  unchanged(id);
  assert.deepEqual([starts(target), target.auth], [0, 'signed-out']);
});

test('Claude work moves after one login check, and its current limits are read again afterwards', async t => {
  const { c, target, checks, start, preview, execute, until, age } = fixture(t, 'claude'), id = await start('Work');
  await c.invoke({ type: 'account.refresh', id: target.id }); age(60_000);
  // The account ran out of its limit after the last reading.
  writeFileSync(join(target.directory, '.fixture-usage.json'), JSON.stringify({ limits: [claudeLimit('session', 100, Date.now() + 3_600_000)] }));
  const request = await preview([id]); checks.length = 0;
  let atStop: string[] | undefined;
  const stop = c.sessions.stop.bind(c.sessions);
  t.mock.method(c.sessions, 'stop', (work: string, preserve?: boolean) => { atStop ??= [...checks]; return stop(work, preserve); });
  assert.equal((await execute(request))?.status, 'complete');
  assert.deepEqual(atStop, ['target login']);
  await until(() => target.usage.windows.some(window => window.usedPercent === 100), 'the used up limit appears without another action');
  assert.deepEqual(checks, ['target login', 'target limits']);
});

test('Claude work can end and reconnect while the limits of its new account are read', async t => {
  const { c, target, checks, hold, start, preview, execute } = fixture(t, 'claude'), id = await start('Work');
  let gate: ReturnType<typeof hold> | undefined;
  const stop = c.sessions.stop.bind(c.sessions);
  t.mock.method(c.sessions, 'stop', async (work: string, preserve?: boolean) => { await stop(work, preserve); gate ??= hold(target); });
  assert.equal((await execute(await preview([id])))?.status, 'complete');
  await gate!.entered;
  assert.deepEqual([checks.at(-1), c.snapshot().refreshingAccountIds], ['target limits', [target.id]]);
  await c.invoke({ type: 'session.stop', id });
  await c.invoke({ type: 'session.restart', id });
  assert.deepEqual([c.sessions.get(id).accountId, c.sessions.terminals.has(id), c.snapshot().refreshingAccountIds], [target.id, true, [target.id]]);
  await assert.rejects(c.invoke({ type: 'account.login', id: target.id }), /진행 중입니다/);
  gate!.release();
});

for (const provider of providers) test(`${provider} work uses a complete check of the last 30 seconds again and not an older one`, async t => {
  const { c, target, checks, start, preview, execute, age } = fixture(t, provider), id = await start('Work'), other = await start('Other');
  await c.invoke({ type: 'account.refresh', id: target.id });
  let request = await preview([id]); checks.length = 0;
  assert.equal((await execute(request))?.status, 'complete');
  assert.deepEqual(checks, []);
  age(31_000); request = await preview([other]);
  assert.equal((await execute(request))?.status, 'complete');
  assert.equal(checks[0], provider === 'codex' ? 'target check' : 'target login');
});

for (const provider of providers) test(`${provider} work changes accounts after the check that began with its preview`, async t => {
  const { c, target, checks, hold, start, preview, execute, active, stage, until, age, unchanged } = fixture(t, provider, { ahead: true }), id = await start('Work');
  await c.invoke({ type: 'account.refresh', id: target.id }); age(60_000); checks.length = 0;
  const asked = () => checks.filter(check => check === (provider === 'codex' ? 'target check' : 'target login')).length;
  const gate = hold(target), request = await preview([id]);
  await until(() => asked() === 1, 'the check begins before the user confirms');
  const cancelled = execute(request);
  await until(() => stage()?.kind === 'checking');
  assert.equal(await c.invoke({ type: 'session.switch.cancel', id: active()[0].id }), true);
  assert.equal(await cancelled, null, 'the switch ends although the shared check still runs');
  unchanged(id);
  const switching = execute(await preview([id]));
  await until(() => stage()?.kind === 'checking');
  gate.release();
  assert.equal((await switching)?.status, 'complete');
  assert.deepEqual([c.sessions.get(id).accountId, asked()], [target.id, 1]);
});

for (const provider of providers) test(`${provider} work starts with the check that began in its dialog, and a refused login shows before the start`, async t => {
  const { c, project, source, target, checks, hold, until, age } = fixture(t, provider, { ahead: true });
  const begin = (item: Account) => c.invoke({ type: 'session.start', id: item.id, cwd: project, name: 'Work' }) as Promise<ManagedSession>;
  const asked = (item: Account) => checks.filter(check => check === `${item.name} ${provider === 'codex' ? 'check' : 'login'}`).length;
  await c.invoke({ type: 'session.stop', id: (await begin(source)).id }); age(60_000); checks.length = 0;
  const gate = hold(source), ahead = c.invoke({ type: 'session.prepare', id: source.id });
  await until(() => asked(source) === 1);
  assert.deepEqual(c.snapshot().sessions.filter(row => row.state !== 'stopped'), [], 'the check starts no work');
  const starting = begin(source);
  await delay(50); gate.release();
  assert.equal(await ahead, null);
  assert.ok(c.sessions.terminals.has((await starting).id));
  assert.equal(asked(source), 1);
  await c.invoke({ type: 'session.prepare', id: source.id });
  assert.equal(asked(source), 1, 'an answer of the last 30 seconds is enough');

  const response = provider === 'codex' ? '.fixture-account-response.json' : '.fixture-identity-response.json';
  writeFileSync(join(target.directory, response), JSON.stringify(provider === 'codex' ? { account: null } : { code: 1, stdout: JSON.stringify({ loggedIn: false, authMethod: 'none' }) }));
  assert.equal(await c.invoke({ type: 'session.prepare', id: target.id }), null);
  assert.deepEqual([target.auth, asked(target), starts(target)], ['signed-out', 1, 0]);
  await assert.rejects(begin(target), /로그인/);
  signIn(target); await c.invoke({ type: 'account.refresh', id: target.id });
  assert.ok(c.sessions.terminals.has((await begin(target)).id), 'a refusal is not kept for the next start');
});

test('a Codex account that refuses ordinary use stops the switch before its work closes', async t => {
  const { c, target, start, preview, execute, unchanged, age } = fixture(t, 'codex'), id = await start('Work');
  await c.invoke({ type: 'account.refresh', id: target.id }); age(60_000);
  writeFileSync(join(target.directory, '.fixture-rate-limits-response.json'), JSON.stringify({ ordinaryUsageAllowed: false, rateLimits: {} }));
  assert.equal(normalizeCodexUsage({ ordinaryUsageAllowed: false, rateLimits: {} }).codexAccess?.ordinaryUsageAllowed, false);
  const request = await preview([id]);
  await assert.rejects(execute(request), /Codex가 일반 사용/);
  unchanged(id);
  writeFileSync(join(target.directory, '.fixture-rate-limits-response.json'), JSON.stringify({ ordinaryUsageAllowed: true, rateLimits: {} }));
  assert.equal((await execute(request))?.status, 'complete', 'a refusal is not kept for the next press');
});

test('a login of the new account has to finish first, and one of the present account leaves the switch alone', async t => {
  const { c, project, source, target, start, preview, execute, unchanged } = fixture(t, 'claude'), id = await start('Work');
  const login = { id: '11111111-1111-4111-8111-111111111111', kind: 'login' as const, accountId: target.id, provider: 'claude' as const, name: 'Login', cwd: project, nativeId: null, transcript: null, state: 'idle' as const, startedAt: Date.now(), loginState: 'waiting' as const };
  const request = await preview([id]);
  c.store.commit({ sessions: [...c.store.state.sessions, login] });
  await assert.rejects(execute(request), /진행 중인 로그인을 먼저 완료/);
  unchanged(id);
  c.store.commit({ sessions: c.store.state.sessions.map(row => row.id === login.id ? { ...row, accountId: source.id } : row) });
  assert.equal((await execute(await preview([id])))?.status, 'complete');
});
