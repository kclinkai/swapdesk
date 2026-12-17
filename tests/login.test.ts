import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, writeFileSync, readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Controller } from '../electron/controller';
import { fixtureClaudeCredentialReader } from './helpers';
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
  const ownController = () => { const controller = new Controller(root, join(root, '.swapdesk'), host, () => {}); Object.assign(controller.providers, { claudeCredentialReader: fixtureClaudeCredentialReader }); controllers.push(controller); return controller; };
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
  c.store.state.settings.claudeUsageEnabled = true;
  let rejectUsage!: (error: Error) => void;
  c.providers.usage = () => new Promise((_resolve, reject) => { rejectUsage = reject; });
  const login = await c.invoke({ type: 'account.login', id: account.id }) as ManagedSession;
  await until(() => login.loginState === 'complete');
  assert.equal(account.auth, 'connected');
  assert.deepEqual(JSON.parse(readFileSync(join(account.directory, '.claude.json'), 'utf8')), { ...preferences, hasCompletedOnboarding: true, lastOnboardingVersion: '2.1.283' });
  assert.match(c.sessions.buffers.get(login.id)!, /Paste code here if prompted > Login successful\./);
  const saved = JSON.parse(readFileSync(c.store.file, 'utf8'));
  assert.equal(saved.sessions[0].loginState, 'complete');
  assert.equal(saved.accounts[0].auth, 'connected');
  rejectUsage(new Error('usage offline'));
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
  assert.equal(account.usage.error, undefined);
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

test('restart recovers interrupted identity confirmation and cancels unfinished browser attempts', async t => {
  const { c, account, ownController } = await setup(t);
  writeFileSync(join(account.directory, '.fixture-auth.json'), '{}');
  const base = { kind: 'login' as const, provider: 'claude' as const, accountId: account.id, cwd: account.directory, name: 'Login', nativeId: null, transcript: null, state: 'stopped' as const, startedAt: Date.now() };
  c.store.state.sessions.push({ ...base, id: randomUUID(), loginState: 'checking' }, { ...base, id: randomUUID(), loginState: 'waiting' });
  c.store.save();
  await c.shutdown();
  assert.deepEqual(JSON.parse(readFileSync(c.store.file, 'utf8')).sessions.map((session: ManagedSession) => session.loginState), ['checking', 'waiting']);
  const loaded = new Store(c.dataDirectory);
  assert.equal(loaded.state.sessions[1].loginState, 'cancelled');
  const recovered = ownController();
  const login = recovered.store.state.sessions[0];
  await Promise.all([recovered.finishLogin(login), recovered.finishLogin(login)]);
  assert.equal(login.loginState, 'complete');
  assert.equal(recovered.store.state.activities.filter(a => a.title === '로그인을 완료했습니다.').length, 1);
  assert.equal(recovered.store.state.sessions[1].loginState, 'cancelled');
});
