import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, writeFileSync, readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Controller } from '../electron/controller';
import { Store } from '../electron/store';
import type { Account, ManagedSession } from '../shared/types';

const host = { openFolder: async () => {}, pickDirectory: async () => null, setLaunchAtLogin: () => {}, copyText: async () => {}, readText: async () => '' };
async function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'swapdesk-login-test-')), controllers: Controller[] = [];
  t.after(async () => {
    const results = await Promise.allSettled(controllers.map(controller => Promise.resolve().then(() => controller.shutdown())));
    const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (failures.length) throw new AggregateError(failures.map(result => result.reason), 'Owned login controllers did not finish shutdown; the fixture home was preserved.');
    rmSync(root, { recursive: true, force: true });
  });
  const ownController = () => { const controller = new Controller(root, join(root, '.swapdesk'), host, () => {}); controllers.push(controller); return controller; };
  const c = ownController();
  c.store.state.settings.claudePath = resolve('tests/fixtures/fake-cli.mjs');
  const account = await c.invoke({ type: 'account.add', provider: 'claude', name: 'Browser login' }) as Account;
  return { c, account, ownController };
}
async function until(predicate: () => boolean) {
  const end = Date.now() + 10000;
  while (!predicate()) { assert.ok(Date.now() < end, 'login state did not settle'); await delay(25); }
}

test('browser callback completion persists without paste input, before slow or failed usage', async t => {
  const { c, account } = await setup(t);
  writeFileSync(join(c.home, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, lastOnboardingVersion: '2.1.283' }));
  const preferences = { oauthAccount: { emailAddress: `${account.directory.split('/').at(-1)}@example.test` }, theme: 'light', projects: {}, hasAcceptedDangerousMode: false };
  writeFileSync(join(account.directory, '.claude.json'), JSON.stringify(preferences));
  let rejectUsage: ((error: Error) => void) | undefined;
  c.providers.usage = () => new Promise((_resolve, reject) => { rejectUsage = reject; });
  const login = await c.invoke({ type: 'account.login', id: account.id }) as ManagedSession;
  await until(() => login.loginState === 'complete');
  assert.equal(account.auth, 'connected');
  assert.deepEqual(JSON.parse(readFileSync(join(account.directory, '.claude.json'), 'utf8')), { ...preferences, hasCompletedOnboarding: true, lastOnboardingVersion: '2.1.283' });
  assert.match(c.sessions.buffers.get(login.id)!, /Paste code here if prompted > Login successful\./);
  const saved = JSON.parse(readFileSync(c.store.file, 'utf8'));
  assert.equal(saved.sessions[0].loginState, 'complete');
  assert.equal(saved.accounts[0].auth, 'connected');
  await until(() => !!rejectUsage); rejectUsage!(new Error('usage offline'));
  await until(() => account.usage.error === 'usage offline');
  assert.equal(login.loginState, 'complete');
  assert.equal(account.auth, 'connected');
});

test('success text and exit zero cannot replace actual profile authentication; retry can complete', async t => {
  const { c, account } = await setup(t);
  const mode = join(account.directory, '.fixture-login-mode'); writeFileSync(mode, 'false-success');
  const login = await c.invoke({ type: 'account.login', id: account.id }) as ManagedSession;
  await until(() => login.loginState === 'error');
  assert.equal(account.auth, 'signed-out');
  assert.match(login.error!, /로그인이 필요/);
  writeFileSync(mode, 'success');
  await c.invoke({ type: 'session.restart', id: login.id });
  await until(() => login.loginState === 'complete');
  // The first check of the limits shows as a refresh, so the account is not offered for work and then refused.
  assert.deepEqual(c.snapshot().refreshingAccountIds, [account.id]);
  await until(() => !c.snapshot().refreshingAccountIds.length);
  assert.equal(account.usage.source, 'claude'); assert.equal(account.usage.error, undefined);
  assert.equal(account.auth, 'connected');
  assert.equal(login.error, undefined);
});

test('cancelling another login for a connected account is not reported as success', async t => {
  const { c, account } = await setup(t);
  writeFileSync(join(account.directory, '.fixture-auth.json'), '{}');
  await c.refresh(account);
  writeFileSync(join(account.directory, '.fixture-login-mode'), 'pending');
  const login = await c.invoke({ type: 'account.login', id: account.id }) as ManagedSession;
  await until(() => !!c.sessions.buffers.get(login.id));
  const priorUsage = structuredClone(account.usage);
  let identityReads = 0, usageReads = 0;
  t.mock.method(c.providers, 'identity', async () => { identityReads++; throw new Error('Unexpected read after cancelled login'); });
  t.mock.method(c.providers, 'usage', async () => { usageReads++; throw new Error('Unexpected usage after cancelled login'); });
  await c.invoke({ type: 'session.stop', id: login.id });
  assert.equal(login.loginState, 'cancelled');
  assert.equal(account.auth, 'connected');
  assert.ok(!c.store.state.activities.some(a => a.title === '로그인을 완료했습니다.'));
  assert.equal(identityReads, 0); assert.equal(usageReads, 0);
  assert.deepEqual(account.usage, priorUsage);
  assert.deepEqual(c.snapshot().refreshingAccountIds, []);
  const retry = await c.invoke({ type: 'account.login', id: account.id }) as ManagedSession;
  assert.ok(c.sessions.terminals.has(retry.id));
  await c.invoke({ type: 'session.stop', id: retry.id });
  assert.equal(retry.loginState, 'cancelled');
  assert.equal(identityReads, 0); assert.equal(usageReads, 0);
  assert.equal(account.auth, 'connected');
  assert.ok(!c.store.state.activities.some(a => a.title === '로그인을 완료했습니다.'));
  assert.deepEqual(account.usage, priorUsage);
});

test('a submitted code reaches only the live Claude login PTY and is never stored in app state', async t => {
  const { c, account } = await setup(t);
  writeFileSync(join(account.directory, '.fixture-login-mode'), 'code');
  const login = await c.invoke({ type: 'account.login', id: account.id }) as ManagedSession;
  await until(() => !!c.sessions.buffers.get(login.id));
  const originalGeneration = c.snapshot().terminalGenerations![login.id];
  assert.ok(originalGeneration > 0);
  await assert.rejects(c.invoke({ type: 'session.loginCode', id: login.id, generation: originalGeneration, code: 'first\nsecond' }));
  const form = { type: 'session.loginCode', id: login.id, code: 'fixture-pasted-code#state' };
  await c.invoke({ type: 'session.stop', id: login.id });
  await c.invoke({ type: 'session.restart', id: login.id });
  await until(() => !!c.sessions.buffers.get(login.id));
  const generation = c.snapshot().terminalGenerations![login.id];
  assert.ok(generation > originalGeneration);
  await assert.rejects(c.invoke({ ...form, generation: originalGeneration }), /로그인 세션이 없습니다/);
  assert.equal(existsSync(join(account.directory, '.fixture-code-received')), false);
  await c.invoke({ ...form, generation });
  await until(() => login.loginState === 'complete');
  assert.equal(account.usage.error, undefined);
  assert.equal(readFileSync(join(account.directory, '.fixture-code-received'), 'utf8'), 'accepted');
  assert.ok(!readFileSync(c.store.file, 'utf8').includes('fixture-pasted-code'));
  assert.equal(c.snapshot().terminalGenerations?.[login.id], undefined);
  await assert.rejects(c.invoke({ ...form, generation }), /로그인 세션이 없습니다/);
});

test('restart finishes a login check and decides an unfinished browser attempt after reading the account once', async t => {
  const { c, account, ownController } = await setup(t);
  writeFileSync(join(account.directory, '.fixture-auth.json'), '{}');
  const base = { kind: 'login' as const, provider: 'claude' as const, accountId: account.id, cwd: account.directory, name: 'Login', nativeId: null, transcript: null, state: 'stopped' as const, startedAt: Date.now() };
  c.store.state.sessions.push({ ...base, id: randomUUID(), loginState: 'checking' }, { ...base, id: randomUUID(), loginState: 'waiting' });
  c.store.save();
  await c.shutdown();
  assert.deepEqual(new Store(c.dataDirectory).state.sessions.map(session => session.loginState), ['checking', 'waiting']);
  const recovered = ownController(), [login, attempt] = recovered.store.state.sessions;
  await Promise.all([recovered.finishLogin(login), recovered.finishLogin(login)]);
  assert.equal(login.loginState, 'complete');
  // The account was already connected, so nothing shows that this attempt completed.
  await recovered.finishLogin(attempt);
  assert.equal(attempt.loginState, 'cancelled');
  assert.equal(recovered.store.state.activities.filter(a => a.title === '로그인을 완료했습니다.').length, 1);
});

for (const ending of ['quit', 'crash'] as const) for (const saved of [true, false])
  test(`a ${ending} during a browser login ${saved ? 'keeps the login the CLI had saved' : 'leaves an unsaved login cancelled'}`, async t => {
    const { c, account, ownController } = await setup(t);
    writeFileSync(join(account.directory, '.fixture-login-mode'), 'pending');
    const login = await c.invoke({ type: 'account.login', id: account.id }) as ManagedSession;
    await until(() => !!c.sessions.buffers.get(login.id));
    if (saved) writeFileSync(join(account.directory, '.fixture-auth.json'), '{}');
    c.store.save();
    const crashed = readFileSync(c.store.file);
    await c.shutdown();
    if (ending === 'crash') writeFileSync(c.store.file, crashed);

    const reopened = ownController();
    await reopened.init();
    const session = reopened.store.state.sessions[0], current = reopened.store.state.accounts[0];
    await until(() => !['waiting', 'checking'].includes(session.loginState!));
    await reopened.refreshAll();
    assert.deepEqual([session.loginState, session.state, session.error], [saved ? 'complete' : 'cancelled', 'stopped', undefined]);
    assert.deepEqual([current.auth, reopened.store.state.active.claude], saved ? ['connected', account.id] : ['signed-out', undefined]);
    assert.deepEqual(reopened.store.state.activities.filter(a => /로그인/.test(a.title)).map(a => a.title), saved ? ['로그인을 완료했습니다.'] : []);
  });

test('a login that ended in another organization before the app closed is reported after restart', async t => {
  const { c, account, ownController } = await setup(t);
  const answer = (orgId: string, orgName: string) => writeFileSync(join(account.directory, '.fixture-identity-response.json'), JSON.stringify({ code: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email: 'same@example.test', orgId, orgName }) }));
  answer('company', 'Company Team');
  await c.invoke({ type: 'account.refresh', id: account.id });
  writeFileSync(join(account.directory, '.fixture-login-mode'), 'pending');
  const login = await c.invoke({ type: 'account.login', id: account.id }) as ManagedSession;
  await until(() => !!c.sessions.buffers.get(login.id));
  answer('personal', 'Personal');
  await c.shutdown();
  const reopened = ownController(); await reopened.init();
  const session = reopened.store.state.sessions[0];
  await until(() => !['waiting', 'checking'].includes(session.loginState!));
  assert.equal(session.loginState, 'error');
  assert.match(session.error!, /조직\(Company Team\).*조직\(Personal\)/);
});

test('a login the user cancelled stays cancelled after restart, and a full refresh still reads its account', async t => {
  const { c, account, ownController } = await setup(t);
  writeFileSync(join(account.directory, '.fixture-login-mode'), 'pending');
  const login = await c.invoke({ type: 'account.login', id: account.id }) as ManagedSession;
  await until(() => !!c.sessions.buffers.get(login.id));
  writeFileSync(join(account.directory, '.fixture-auth.json'), '{}');
  await c.invoke({ type: 'session.stop', id: login.id });
  assert.equal(login.loginState, 'cancelled');
  await c.shutdown();
  const reopened = ownController(); await reopened.init();
  assert.equal(reopened.store.state.accounts[0].auth, 'unknown');
  assert.deepEqual((await reopened.refreshAll()).results, [{ accountId: account.id, status: 'success' }]);
  assert.equal(reopened.store.state.accounts[0].auth, 'connected');
  assert.equal(reopened.store.state.sessions[0].loginState, 'cancelled');
});
