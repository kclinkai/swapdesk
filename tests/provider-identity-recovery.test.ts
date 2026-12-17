import { test } from 'node:test';
import assert from 'node:assert/strict';
import { basename, join, resolve } from 'node:path';
import { mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import type { TestContext } from 'node:test';
import { Controller } from '../electron/controller';
import { blankUsage, identityCompatible } from '../electron/domain';
import { Providers } from '../electron/providers';
import { CodexRequestError, CodexRpc, CodexTransportError } from '../electron/rpc';
import { readClaudeCredential } from '../electron/claude-auth';
import { account, temporary, readStoredState, removeAccount } from './helpers';

const host = { openFolder: async () => {}, pickDirectory: async () => null, setLaunchAtLogin: () => {}, copyText: async () => {}, readText: async () => '' };
const signedOutResponse = { code: 1, stdout: JSON.stringify({ loggedIn: false, authMethod: null, email: null, accountUuid: null, subscriptionType: null }) };
function useCombinedReadMock(controller: Controller) {
  controller.providers.readAccount = async current => {
    const identity = await controller.providers.identity(current);
    if (!identity.connected || !identity.subscription || !identityCompatible(current, identity)) return { identity };
    try { return { identity, usage: await controller.providers.usage(current) }; }
    catch (usageError) { return { identity, usageError }; }
  };
}
function claudeRecovery(t: TestContext, initiallySignedOut = false) {
  const home = mkdtempSync(join(tmpdir(), 'swapdesk-identity-test-')), data = join(home, '.swapdesk'), controllers: Controller[] = [];
  const a = account(home, { email: 'owned@example.test', identity: 'owned-claude', plan: 'max', ...(initiallySignedOut ? { auth: 'signed-out', subscription: false } : {}) });
  a.usage = { ...blankUsage(), source: 'claude-oauth', updatedAt: 12345, windows: [{ key: 'five_hour', label: '5시간', usedPercent: 35, resetsAt: Date.now() + 60000 }] };
  const file = join(a.directory, '.credentials.json');
  writeFileSync(file, JSON.stringify({ claudeAiOauth: { accessToken: 'fixture-owned-access', refreshToken: 'fixture-owned-refresh', expiresAt: Date.now() + 3600000 } }), { mode: 0o600 });
  const credentialReader: typeof readClaudeCredential = (current, verify, scope) => readClaudeCredential(current, verify, scope, async (_binary, args) => {
    if (args[0] === 'list-keychains' || args[0] === 'default-keychain') return { stdout: `${JSON.stringify(join(home, 'login.keychain-db'))}\n`, stderr: '', code: 0 };
    return { stdout: '', stderr: '', code: 44 };
  });
  const create = () => {
    const c = new Controller(home, data, host, () => {}); controllers.push(c);
    t.mock.method(c.providers, 'usageFetch', async () => { throw new Error('Owned identity fixture refuses provider traffic'); });
    const providers = new Providers(home, () => c.store.state.settings, c.providers.verify, { scope: c.providers.scope, claudeCredentialReader: credentialReader, usageFetch: (url, options) => controllers[0].providers.usageFetch(url, options) });
    t.mock.method(c.providers, 'identity', providers.identity.bind(providers));
    t.mock.method(c.providers, 'usage', providers.usage.bind(providers));
    return c;
  };
  t.after(async () => {
    for (const c of controllers) await c.shutdown();
    rmSync(home, { recursive: true, force: true });
  });
  const c = create();
  c.store.state.settings.claudePath = resolve('tests/fixtures/fake-cli.mjs'); c.store.state.settings.claudeUsageEnabled = true;
  c.store.state.accounts.push(a); c.store.save();
  const sequence = (...responses: { code: number; stdout: string }[]) => writeFileSync(join(a.directory, '.fixture-identity-sequence.json'), JSON.stringify(responses));
  const requests = () => readFileSync(join(a.directory, '.fixture-identity-requests.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  return { c, a, file, create, sequence, requests };
}

for (const credentialState of ['present', 'unavailable'] as const) test(`Claude false readback with ${credentialState} credentials preserves the connected account through public refresh and restart`, async t => {
  const { c, a, file, sequence, requests } = claudeRecovery(t), before = structuredClone(a);
  if (credentialState === 'unavailable') writeFileSync(file, 'invalid fixture credential JSON');
  const preservedCredential = readFileSync(file);
  sequence(signedOutResponse, signedOutResponse);
  let usageReads = 0;
  t.mock.method(c.providers, 'usageFetch', async () => { usageReads++; return new Response('{}'); });
  await c.invoke({ type: 'account.refresh', id: a.id });
  for (const cached of [a, readStoredState(c.store.directory).accounts[0]]) {
    assert.equal(cached.auth, 'connected'); assert.equal(cached.subscription, true);
    assert.equal(cached.identity, before.identity); assert.equal(cached.email, before.email); assert.equal(cached.plan, before.plan);
    assert.deepEqual(cached.usage.windows, before.usage.windows); assert.equal(cached.usage.updatedAt, before.usage.updatedAt);
    assert.ok(cached.authError); assert.ok(cached.usage.error);
  }
  assert.equal(usageReads, 0); assert.equal(requests().length, 2);
  assert.deepEqual(readFileSync(file), preservedCredential);
  assert.ok(!readFileSync(c.store.file, 'utf8').includes('fixture-owned-access'));
});

test('Claude retries a false readback once and restores verified identity and quota through public refresh and restart', async t => {
  const { c, a, create, sequence, requests } = claudeRecovery(t, true);
  sequence(signedOutResponse, { code: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email: a.email, accountUuid: a.identity, subscriptionType: a.plan }) });
  let usageReads = 0;
  t.mock.method(c.providers, 'usageFetch', async (_url: string, options: RequestInit) => {
    usageReads++;
    assert.equal((options.headers as Record<string, string>).Authorization, 'Bearer fixture-owned-access');
    return new Response('{"five_hour":{"utilization":17,"resets_at":null},"extra_usage":{"is_enabled":false,"monthly_limit":null,"used_credits":null,"utilization":null}}');
  });
  await c.invoke({ type: 'account.refresh', id: a.id });
  assert.equal(a.auth, 'connected'); assert.equal(a.subscription, true); assert.equal(a.authError, undefined); assert.equal(a.usage.error, undefined);
  assert.equal(usageReads, 1); assert.equal(requests().length, 3);
  for (const read of requests()) assert.deepEqual(read, { profile: a.directory, cwd: realpathSync(a.directory), args: ['auth', 'status', '--json'] });
  await c.shutdown();
  const restarted = create(), recovered = restarted.account(a.id);
  assert.equal(recovered.auth, 'connected'); assert.equal(recovered.identity, 'owned-claude'); assert.equal(recovered.usage.windows[0].usedPercent, 17);
  await restarted.invoke({ type: 'account.refresh', id: a.id });
  assert.equal(usageReads, 2); assert.equal(requests().length, 5); assert.equal(recovered.auth, 'connected'); assert.equal(recovered.authError, undefined);
  assert.equal(readStoredState(c.store.directory).accounts[0].usage.windows[0].usedPercent, 17);
});

test('Claude genuine missing authentication signs out after two false readbacks and persists cached identity', async t => {
  const { c, a, file, sequence, requests } = claudeRecovery(t), before = structuredClone(a);
  unlinkSync(file); sequence(signedOutResponse, signedOutResponse);
  let usageReads = 0;
  t.mock.method(c.providers, 'usageFetch', async () => { usageReads++; return new Response('{}'); });
  await c.invoke({ type: 'account.refresh', id: a.id });
  for (const cached of [a, readStoredState(c.store.directory).accounts[0]]) {
    assert.equal(cached.auth, 'signed-out'); assert.equal(cached.subscription, false);
    assert.equal(cached.identity, before.identity); assert.equal(cached.email, before.email); assert.equal(cached.plan, before.plan);
    assert.deepEqual(cached.usage.windows, before.usage.windows); assert.ok(cached.authError);
  }
  assert.equal(usageReads, 0); assert.equal(requests().length, 2);
});

test('Claude cleared OAuth credentials sign out through refresh and restart without discarding account history', async t => {
  const { c, a, file, create, sequence } = claudeRecovery(t), before = structuredClone(a);
  const bytes = JSON.stringify({ claudeAiOauth: { accessToken: '', refreshToken: '', expiresAt: 0, refreshTokenExpiresAt: Date.now() - 60000 } });
  writeFileSync(file, bytes); sequence(signedOutResponse, signedOutResponse);
  let usageReads = 0; t.mock.method(c.providers, 'usageFetch', async () => { usageReads++; return new Response('{}'); });
  await c.invoke({ type: 'account.refresh', id: a.id });
  await c.shutdown();
  for (const saved of [a, create().account(a.id)]) {
    assert.equal(saved.auth, 'signed-out'); assert.equal(saved.subscription, false);
    assert.equal(saved.identity, before.identity); assert.equal(saved.email, before.email);
    assert.deepEqual(saved.usage.windows, before.usage.windows); assert.ok(saved.authError);
  }
  assert.equal(usageReads, 0); assert.equal(readFileSync(file, 'utf8'), bytes);
});

for (const credentialState of ['present', 'unavailable'] as const) test(`Claude ${credentialState} credentials and false readbacks leave a previously signed-out account requiring verification`, async t => {
  const { c, a, file, sequence, requests } = claudeRecovery(t, true), before = structuredClone(a);
  if (credentialState === 'unavailable') writeFileSync(file, 'invalid fixture credential JSON');
  const preservedCredential = readFileSync(file);
  sequence(signedOutResponse, signedOutResponse);
  let usageReads = 0;
  t.mock.method(c.providers, 'usageFetch', async () => { usageReads++; return new Response('{}'); });
  await c.invoke({ type: 'account.refresh', id: a.id });
  for (const cached of [a, readStoredState(c.store.directory).accounts[0]]) {
    assert.equal(cached.auth, 'error'); assert.equal(cached.subscription, false);
    assert.equal(cached.identity, before.identity); assert.equal(cached.email, before.email); assert.equal(cached.plan, before.plan);
    assert.deepEqual(cached.usage.windows, before.usage.windows); assert.ok(cached.authError); assert.ok(cached.usage.error);
  }
  assert.equal(usageReads, 0); assert.equal(requests().length, 2);
  assert.deepEqual(readFileSync(file), preservedCredential);
});

for (const provider of ['claude', 'codex'] as const) test(`${provider} transient identity failures preserve linked account and recover without relogin`, async t => {
  t.after(() => c.shutdown());
  const home = temporary(t), c = new Controller(home, join(home, '.swapdesk'), host, () => {});
  const a = account(home, { provider, email: 'owned@example.test', identity: 'stable-account', plan: 'plus' });
  a.usage = { ...blankUsage(), source: provider === 'codex' ? 'codex' : 'claude-oauth', updatedAt: Date.now(), windows: [{ key: 'codex:primary:300', label: '5시간', usedPercent: 35, resetsAt: Date.now() + 60000 }] };
  c.store.state.settings.claudeUsageEnabled = true;
  c.store.state.accounts.push(a); c.store.save(); let usageReads = 0;
  c.providers.identity = async () => { throw new Error('temporary provider connection failure'); };
  c.providers.usage = async () => { usageReads++; return blankUsage(); };
  if (provider === 'codex') useCombinedReadMock(c);
  await c.invoke({ type: 'account.refresh', id: a.id });
  assert.equal(usageReads, 0);
  for (const saved of [a, readStoredState(c.store.directory).accounts[0]]) {
    assert.equal(saved.auth, 'connected'); assert.equal(saved.identity, 'stable-account'); assert.equal(saved.email, 'owned@example.test'); assert.equal(saved.subscription, true);
    assert.equal(saved.usage.windows[0].usedPercent, 35); assert.match(saved.usage.error!, /connection failure/);
  }
  c.providers.identity = async () => ({ connected: true, subscription: true, email: a.email, identity: a.identity, plan: 'plus' });
  await c.invoke({ type: 'account.refresh', id: a.id });
  assert.equal(usageReads, 1); assert.equal(a.auth, 'connected'); assert.equal(a.authError, undefined); assert.equal(a.usage.error, undefined);
  c.providers.identity = async () => ({ connected: false, subscription: false, email: null, identity: null, plan: null });
  await c.invoke({ type: 'account.refresh', id: a.id });
  assert.equal(a.auth, 'signed-out'); assert.equal(a.subscription, false); assert.equal(a.identity, 'stable-account'); assert.equal(a.email, 'owned@example.test');
});

test('Codex public refresh migrates email fallback once and refuses unrelated stable identities', async t => {
  t.after(() => c.shutdown());
  const home = temporary(t), c = new Controller(home, join(home, '.swapdesk'), host, () => {});
  const a = account(home, { provider: 'codex', email: 'owned@example.test', identity: 'owned@example.test' }); c.store.state.accounts.push(a); c.store.save();
  c.providers.identity = async () => ({ connected: true, subscription: true, email: 'OWNED@example.test', identity: 'stable-account', plan: 'plus' });
  c.providers.usage = async () => blankUsage();
  useCombinedReadMock(c);
  await c.invoke({ type: 'account.refresh', id: a.id });
  assert.equal(a.identity, 'stable-account'); assert.equal(readStoredState(c.store.directory).accounts[0].identity, 'stable-account');
  c.providers.identity = async () => ({ connected: true, subscription: true, email: 'OWNED@example.test', identity: 'other-stable-account', plan: 'plus' });
  await assert.rejects(c.refresh(a, true), /계정/);
  assert.equal(a.identity, 'stable-account'); assert.equal(a.auth, 'error');
});

test('manual Codex kickoff retains the registered account owner while validating its expected login', async t => {
  const home = mkdtempSync(join(tmpdir(), 'swapdesk-kickoff-identity-')), c = new Controller(home, join(home, '.swapdesk'), host, () => {});
  t.after(async () => { try { await c.shutdown(); } finally { rmSync(home, { recursive: true, force: true }); } });
  const a = account(home, { provider: 'codex' });
  a.email = a.identity = `${basename(a.directory)}@example.test`;
  writeFileSync(join(a.directory, '.fixture-auth.json'), '{}');
  c.store.state.settings.codexPath = resolve('tests/fixtures/fake-cli.mjs');
  c.store.state.accounts.push(a); c.store.save();
  await c.invoke({ type: 'schedule.run', id: a.id });
  assert.equal(c.account(a.id), a); assert.equal(a.auth, 'connected');
  assert.ok(a.schedule.lastRunAt); assert.equal(readStoredState(c.store.directory).accounts[0].schedule.lastRunAt, a.schedule.lastRunAt);
  assert.equal(readFileSync(join(a.directory, '.fixture-kickoff-starts.jsonl'), 'utf8').trim().split('\n').length, 1);
});

for (const drift of ['login', 'credential'] as const) test(`Claude public refresh preserves A's last quota when its ${drift} changes while receiving B's quota`, async t => {
  const { c, a, file, sequence } = claudeRecovery(t);
  const before = structuredClone(a.usage);
  const login = (id: string) => ({ code: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', accountUuid: id, email: a.email }) });
  sequence(login(a.identity!), login(drift === 'login' ? 'new-principal' : a.identity!));
  const states: string[] = [];
  t.mock.method(c.analytics, 'sample', (_current: unknown, state: string) => { states.push(state); });
  t.mock.method(c.providers, 'usageFetch', async () => {
    if (drift === 'credential') writeFileSync(file, JSON.stringify({ claudeAiOauth: { accessToken: 'fixture-replacement-secret', expiresAt: Date.now() + 60000 } }));
    return new Response(JSON.stringify({ five_hour: { utilization: 99, resets_at: null } }));
  });
  await c.invoke({ type: 'account.refresh', id: a.id });
  const saved = readStoredState(c.store.directory).accounts[0];
  assert.deepEqual(saved.usage.windows, before.windows); assert.equal(saved.usage.updatedAt, before.updatedAt); assert.ok(saved.usage.error);
  assert.deepEqual(states, ['failed']);
  assert.doesNotMatch(readFileSync(c.store.file, 'utf8'), /fixture-replacement-secret|fixture-owned-access/);
});

test('a Claude reservation retries a lost response body and stops on malformed JSON, with no model send in either case', async t => {
  for (const fault of ['disconnect', 'json']) {
    const { c, a, sequence } = claudeRecovery(t);
    sequence({ code: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email: a.email, accountUuid: a.identity }) });
    const now = Date.now();
    a.usage.windows[0].resetsAt = now - 5000; a.schedule.nextRunAt = now - 1000; c.store.save();
    let sends = 0;
    t.mock.method(c.providers, 'kickoff', async () => { sends++; });
    t.mock.method(c.providers, 'usageFetch', async () => fault === 'disconnect' ? new Response(new ReadableStream({
      pull(stream) { stream.error(new Error('private-fixture-stream')); },
    })) : new Response('invalid-private-fixture'));
    await c.scheduler.tick(now);
    const saved = readStoredState(c.store.directory).accounts[0];
    assert.equal(sends, 0); assert.equal(saved.schedule.lastWindow, null);
    assert.equal(saved.schedule.state, fault === 'disconnect' ? 'scheduled' : 'error');
    assert.equal(saved.schedule.enabled, fault === 'disconnect'); if (fault === 'disconnect') assert.ok(saved.schedule.nextRunAt! >= now + 5000 && saved.schedule.nextRunAt! <= Date.now() + 5000);
    else assert.equal(saved.schedule.nextRunAt, null);
    assert.equal(saved.usage.windows[0].usedPercent, 35); assert.doesNotMatch(JSON.stringify(saved), /private-fixture/);
  }
});

test('public Codex refresh refuses another workspace quota with the same email and no quota account ID', async t => {
  const home = mkdtempSync(join(tmpdir(), 'swapdesk-workspace-')), c = new Controller(home, join(home, '.swapdesk'), host, () => {});
  t.after(async () => { try { await c.shutdown(); } finally { rmSync(home, { recursive: true, force: true }); } });
  const a = account(home, { provider: 'codex', email: 'owned@example.test', identity: 'owned@example.test' });
  c.store.state.settings.codexPath = resolve('tests/fixtures/fake-cli.mjs'); c.store.commit({ accounts: [a] });
  const fixture = (id: string, percent: number) => {
    writeFileSync(join(a.directory, '.fixture-account-response.json'), JSON.stringify({ account: { type: 'chatgpt', email: a.email }, workspaceRouting: { chatgptAccountId: id } }));
    writeFileSync(join(a.directory, '.fixture-rate-limits-response.json'), JSON.stringify({ rateLimits: { primary: { usedPercent: percent, windowDurationMins: 300 } } }));
  };
  const samples: string[] = [];
  t.mock.method(c.analytics, 'sample', (_account: unknown, status: string) => { samples.push(status); });
  fixture('workspace-a', 28); await c.refresh(a, true); const before = structuredClone(a.usage);
  fixture('workspace-b', 94); await assert.rejects(c.refresh(a, true), /계정과 일치/);
  const saved = readStoredState(c.store.directory).accounts[0];
  assert.equal(saved.usage.updatedAt, before.updatedAt); assert.equal(saved.usage.codexAccess?.accountId, 'workspace-a');
  assert.deepEqual(saved.usage.windows, before.windows); assert.ok(saved.usage.error); assert.deepEqual(samples, ['ready', 'failed']);
});

async function codexResetFixture(t: TestContext) {
  const { existsSync } = await import('node:fs');
  const home = mkdtempSync(join(tmpdir(), 'swapdesk-reset-')), data = join(home, '.swapdesk');
  const open = () => {
    const controller = new Controller(home, data, host, () => {});
    controller.store.state.settings.codexPath = resolve('tests/fixtures/fake-cli.mjs');
    return controller;
  };
  let c = open();
  t.after(async () => { await c.shutdown(); rmSync(home, { recursive: true, force: true }); });
  const { id, directory } = await c.invoke({ type: 'account.add', provider: 'codex', name: 'Work' }) as import('../shared/types').Account;
  const path = (suffix: string) => join(directory, '.fixture-' + suffix);
  const write = (suffix: string, data: unknown) => writeFileSync(path(suffix), JSON.stringify(data));
  const email = 'member@example.test';
  const wire = (accountId: string | null, workspace: string | null, usageId = workspace) => {
    write('account-response.json', { account: { type: 'chatgpt', email, accountId }, workspaceRouting: workspace ? { chatgptAccountId: workspace } : null });
    write('rate-limits-response.json', { accountId: usageId, rateLimits: {}, rateLimitResetCredits: { availableCount: 1, credits: null } });
  };
  const attempts = () => existsSync(path('reset-attempts.jsonl')) ? readFileSync(path('reset-attempts.jsonl'), 'utf8').trim().split('\n').map(row => JSON.parse(row)) : [];
  return { controller: () => c, account: () => c.account(id), id, directory, email, wire, attempts, write, path,
    restart: async () => { await c.shutdown(); c = open(); } };
}

async function pendingCodexReset(t: TestContext, workspace: string | null) {
  const f = await codexResetFixture(t);
  f.wire(null, workspace);
  await f.controller().refresh(f.account(), true);
  f.write('reset-response-lost', true);
  await assert.rejects(f.controller().invoke({ type: 'reset.use', id: f.id }), { code: 'uncertain', retryable: false });
  unlinkSync(f.path('reset-response-lost'));
  const expectedKey = f.account().pendingRedemption!.idempotencyKey;
  const retry = () => f.controller().invoke({ type: 'reset.use', id: f.id, expectedKey });
  return { ...f, retry, expectedKey };
}

test('an email-only pending reset cannot be promoted or replayed under a newly supplied workspace', async t => {
  const f = await pendingCodexReset(t, null);
  f.wire('new-id', 'new-workspace');
  await assert.rejects(f.retry(), /작업 공간/);
  await assert.rejects(f.controller().refresh(f.account(), true), /작업 공간/);
  await f.restart();
  assert.equal(f.account().identity, f.email);
  assert.equal(f.account().usage.codexAccess?.accountId, null);
  await assert.rejects(f.controller().invoke({ type: 'account.reconnect.preview', id: f.id }), /작업 공간/);
  await assert.rejects(f.retry(), /작업 공간/);
  assert.deepEqual(f.attempts(), [{ idempotencyKey: f.expectedKey }]);
  f.wire(null, null);
  await f.retry();
  assert.deepEqual(f.attempts(), Array(2).fill({ idempotencyKey: f.expectedKey }));
  assert.equal(f.account().pendingRedemption, undefined);
});

test('conflicting reset workspace readback survives transient failures, sign-out and restart until a consistent check', async t => {
  const f = await pendingCodexReset(t, 'workspace-a');
  f.wire('id-a', 'workspace-a', 'workspace-b');
  await assert.rejects(f.retry(), /작업 공간/);
  assert.equal(f.account().auth, 'error');
  assert.equal(f.account().pendingRedemption?.verifyWorkspace, true);
  await assert.rejects(f.controller().refresh(f.account(), true), /작업 공간/);
  assert.equal(f.account().identity, f.email);
  assert.equal(f.account().pendingRedemption?.verifyWorkspace, true);
  f.write('usage-error', true);
  await assert.rejects(f.controller().refresh(f.account(), true));
  assert.equal(f.account().identity, f.email);
  unlinkSync(f.path('usage-error'));
  f.write('account-response.json', { account: null });
  await f.controller().invoke({ type: 'account.refresh', id: f.id });
  assert.equal(f.account().auth, 'signed-out');
  await f.restart();
  f.wire('id-a', 'workspace-a', 'workspace-b');
  assert.equal(f.account().pendingRedemption?.verifyWorkspace, true);
  await assert.rejects(f.retry(), /작업 공간/);
  assert.deepEqual(f.attempts(), [{ idempotencyKey: f.expectedKey }]);
  f.wire('id-a', 'workspace-a');
  await f.retry();
  assert.equal(f.account().identity, 'id-a');
  assert.equal(f.account().pendingRedemption, undefined);
  assert.deepEqual(f.attempts(), Array(2).fill({ idempotencyKey: f.expectedKey }));
});

test('a legacy pending request rechecks stale auth and can replay after verified recovery even during quota outage', async t => {
  const f = await codexResetFixture(t);
  f.wire('id-a', null, null);
  await f.controller().refresh(f.account(), true);
  const expectedKey = 'original-key', creditId = 'original-credit';
  const retry = () => f.controller().invoke({ type: 'reset.use', id: f.id, creditId, expectedKey });
  f.account().usage.codexAccess!.accountId = null;
  f.account().auth = 'error';
  f.account().pendingRedemption = { idempotencyKey: expectedKey, creditId };
  f.controller().store.save();
  await f.restart();
  f.wire('id-a', null, 'workspace-b');
  f.write('rate-limits-response.json', { accountId: 'workspace-b', rateLimits: 'invalid' });
  await assert.rejects(retry(), /작업 공간/);
  assert.equal(f.account().pendingRedemption?.verifyWorkspace, true);
  assert.deepEqual(f.attempts(), []);
  f.wire('id-a', null, 'id-a');
  await f.controller().refresh(f.account(), true);
  assert.deepEqual(f.account().pendingRedemption, { idempotencyKey: expectedKey, creditId });
  f.write('usage-error', true);
  await retry();
  assert.deepEqual(f.attempts(), [{ idempotencyKey: expectedKey, creditId }]);
  assert.equal(f.account().pendingRedemption, undefined);
  assert.equal(f.account().usage.resetCount, null);
  assert.ok(f.account().usage.error);
});

test('a new reset checks the reviewed target before and after refreshing the account', async t => {
  const f = await codexResetFixture(t), c = f.controller();
  f.wire(null, null);
  await c.refresh(f.account(), true);
  const command = { type: 'reset.use', id: f.id };
  const expectedTarget = { identity: f.email, workspaceId: null };
  const refresh = t.mock.method(c, 'refresh');
  const conflict = { code: 'conflict', retryable: true, message: /작업 공간/ };
  await assert.rejects(c.invoke({ ...command, expectedTarget: { identity: f.email } }), { code: 'invalid' });
  await assert.rejects(c.invoke({ ...command, expectedTarget, expectedKey: 'old' }), { code: 'invalid' });
  await assert.rejects(c.invoke({ ...command, expectedTarget: { ...expectedTarget, identity: 'stale' } }), conflict);
  assert.equal(refresh.mock.callCount(), 0);
  f.wire(null, 'workspace');
  await assert.rejects(c.invoke({ ...command, expectedTarget }), conflict);
  assert.equal(refresh.mock.callCount(), 1);
  f.wire('verified', 'workspace');
  await assert.rejects(c.invoke(command), conflict);
  assert.equal(refresh.mock.callCount(), 2);
  assert.deepEqual(f.attempts(), []);
  assert.equal(readStoredState(c.store.directory).accounts[0].pendingRedemption, undefined);
  await c.invoke({ ...command, expectedTarget: { identity: 'verified', workspaceId: 'workspace' } });
  assert.equal(f.attempts().length, 1);
});

test('a new reset requires another review if the final RPC first reports a stable login ID', async t => {
  const f = await codexResetFixture(t);
  f.wire(null, 'workspace-a');
  const c = f.controller();
  await c.refresh(f.account(), true);
  const consume = c.providers.consume.bind(c.providers);
  const drift = t.mock.method(c.providers, 'consume', (...args: Parameters<typeof consume>) => {
    f.wire('id-b', 'workspace-a');
    return consume(...args);
  });
  await assert.rejects(c.invoke({ type: 'reset.use', id: f.id }), /로그인|계정/);
  assert.equal(f.account().pendingRedemption, undefined);
  assert.deepEqual(f.attempts(), []);
  drift.mock.restore();
  await c.refresh(f.account(), true);
  await c.invoke({ type: 'reset.use', id: f.id });
  assert.equal(f.attempts().length, 1);
});

for (const when of ['before retry', 'during verification']) {
  test('a pending reset persists a promoted login ID before replay even if the reply is lost — ' + when, async t => {
    const f = await pendingCodexReset(t, 'workspace-a');
    const request = { idempotencyKey: f.expectedKey };
    if (when === 'before retry') f.wire('id-b', 'workspace-a');
    else f.account().pendingRedemption!.verifyWorkspace = true;
    f.write('reset-response-lost', true);
    const call = CodexRpc.prototype.call;
    let atSend: string | null | undefined;
    const probe = t.mock.method(CodexRpc.prototype, 'call', async function(this: CodexRpc, ...args: Parameters<typeof call>) {
      if (args[0] === 'account/rateLimitResetCredit/consume')
        atSend = readStoredState(f.controller().store.directory).accounts[0].identity;
      const reply = await call.apply(this, args);
      if (when === 'during verification' && args[0] === 'account/rateLimits/read') f.wire('id-b', 'workspace-a');
      return reply;
    });
    await assert.rejects(f.retry(), { code: 'uncertain', retryable: false });
    probe.mock.restore();
    unlinkSync(f.path('reset-response-lost'));
    assert.equal(atSend, 'id-b');
    await f.restart();
    assert.equal(f.account().identity, 'id-b');
    assert.equal(f.account().pendingRedemption?.idempotencyKey, f.expectedKey);
    f.wire('id-a', 'workspace-a');
    await assert.rejects(f.retry(), /로그인|계정/);
    assert.deepEqual(f.attempts(), [request, request]);
    f.wire('id-b', 'workspace-a');
    await f.retry();
    assert.deepEqual(f.attempts(), [request, request, request]);
    assert.equal(f.account().pendingRedemption, undefined);
  });
}

test('lost reset survives login drift and restart without promoting a different workspace or replaying a fresh request', async t => {
  const f = await pendingCodexReset(t, 'workspace-a');
  const { expectedKey } = f;
  f.wire('id-b', 'workspace-b');
  await assert.rejects(f.controller().refresh(f.account(), true), /작업 공간/);
  await f.restart();
  assert.equal(f.account().identity, f.email);
  assert.equal(f.account().usage.codexAccess?.accountId, 'workspace-a');
  assert.equal(f.account().pendingRedemption?.idempotencyKey, expectedKey);
  await assert.rejects(f.controller().invoke({ type: 'reset.use', id: f.id, expectedKey }), /작업 공간/);
  await assert.rejects(removeAccount(f.controller(), f.id));
  assert.deepEqual(f.attempts(), [{ idempotencyKey: expectedKey }]);
  f.wire('id-a', 'workspace-a');
  await f.controller().invoke({ type: 'reset.use', id: f.id, expectedKey });
  assert.equal(f.account().identity, 'id-a');
  assert.equal(f.account().pendingRedemption, undefined);
  await assert.rejects(f.controller().invoke({ type: 'reset.use', id: f.id, expectedKey }), /변경/);
  assert.deepEqual(f.attempts(), [{ idempotencyKey: expectedKey }, { idempotencyKey: expectedKey }]);
});

test('a rejected reset retry records login drift before another refresh or terminal selection', async t => {
  const f = await pendingCodexReset(t, 'workspace-a');
  const pending = { idempotencyKey: f.expectedKey };
  f.wire(null, 'workspace-b');
  await assert.rejects(f.retry(), /작업 공간/);
  await f.restart();
  const c = f.controller(), a = f.account();
  assert.equal(a.auth, 'error');
  assert.match(a.authError!, /작업 공간/);
  assert.equal(a.usage.codexAccess?.accountId, 'workspace-a');
  assert.deepEqual(a.pendingRedemption, pending);
  await assert.rejects(c.invoke({ type: 'terminal.select', id: f.id }), /로그인/);
  f.wire(null, 'workspace-a');
  await c.invoke({ type: 'account.refresh', id: f.id });
  await c.invoke({ type: 'terminal.select', id: f.id });
  assert.equal(a.authError, undefined);
  assert.deepEqual(f.attempts(), [pending]);
  await f.retry();
  assert.deepEqual(f.attempts(), [pending, pending]);
  assert.equal(a.pendingRedemption, undefined);
});

test('pending reset keeps its strongest verified login when the CLI later reports only email', async t => {
  const f = await codexResetFixture(t);
  f.wire(null, 'workspace-a');
  await f.controller().refresh(f.account(), true);
  const pending = { idempotencyKey: 'original-request', creditId: 'original-credit' };
  f.controller().store.commitAccount(f.account(), { ...f.account(), pendingRedemption: pending });
  f.wire('principal-a', 'workspace-a');
  await f.controller().refresh(f.account(), true);
  await f.restart();
  f.wire(null, 'workspace-a');
  await assert.rejects(f.controller().refresh(f.account(), true), /계정 ID/);
  assert.equal(f.account().identity, 'principal-a');
  assert.equal(f.account().usage.codexAccess?.accountId, 'workspace-a');
  f.wire('principal-a', 'workspace-a');
  await f.controller().refresh(f.account(), true);
  assert.equal(f.account().auth, 'connected');
  assert.equal(f.account().authError, undefined);
  assert.deepEqual(readStoredState(f.controller().store.directory).accounts[0].pendingRedemption, pending);
  assert.deepEqual(f.attempts(), []);
});

test('legacy mixed identity can resolve only against the same principal and workspace even with stale local auth', async t => {
  const f = await codexResetFixture(t);
  f.wire('id-b', 'workspace-a');
  await f.controller().refresh(f.account(), true);
  const expectedKey = 'previous-key';
  f.account().pendingRedemption = { idempotencyKey: expectedKey };
  f.controller().store.save();
  await f.restart();
  for (const [id, workspace] of [['id-a', 'workspace-a'], ['id-b', 'workspace-b']]) {
    f.wire(id, workspace);
    await assert.rejects(f.controller().refresh(f.account(), true), /작업 공간/);
    await assert.rejects(f.controller().invoke({ type: 'reset.use', id: f.id, expectedKey }), /작업 공간/);
    assert.equal(f.account().auth, 'error');
    assert.equal(f.account().pendingRedemption?.idempotencyKey, expectedKey);
    assert.deepEqual(f.attempts(), []);
  }
  f.wire('id-b', 'workspace-a');
  await f.controller().invoke({ type: 'reset.use', id: f.id, expectedKey });
  assert.deepEqual(f.attempts(), [{ idempotencyKey: expectedKey }]);
  await removeAccount(f.controller(), f.id);
});

test('quota-only workspace ID and missing or blank login identities never become usable or create a pending request', async t => {
  const f = await codexResetFixture(t);
  const { randomUUID } = await import('node:crypto');
  const c = f.controller(), a = f.account();
  for (const login of [{ type: 'chatgpt' }, { type: 'chatgpt', accountId: ' ' }, { type: 'chatgpt', email: f.email }]) {
    f.wire(null, null, 'quota-only');
    f.write('account-response.json', { account: login });
    const session: import('../shared/types').ManagedSession = { id: randomUUID(), kind: 'login', accountId: a.id, provider: a.provider, name: 'Login', cwd: a.directory, nativeId: null, transcript: null, state: 'stopped', startedAt: Date.now(), loginState: 'checking' };
    c.store.commit({ sessions: [session] }); await c.finishLogin(session);
    assert.equal(session.loginState, 'error');
    assert.equal(c.store.state.active.codex, undefined);
    assert.notEqual(a.auth, 'connected'); assert.equal(a.identity, null);
    await assert.rejects(c.invoke({ type: 'reset.use', id: f.id }));
    assert.equal(a.pendingRedemption, undefined);
  }
  assert.deepEqual(f.attempts(), []);
  await removeAccount(c, f.id);
});

test('new reset checks the final RPC identity before persisting a key and transmits a long server credit ID unchanged', async t => {
  const f = await codexResetFixture(t), c = f.controller(), a = f.account();
  const creditId = 'x'.repeat(501);
  const good = () => {
    f.wire('id-a', 'workspace-a');
    f.write('rate-limits-response.json', { rateLimits: {}, rateLimitResetCredits: { availableCount: 1, credits: [{ id: creditId, grantedAt: 1, status: 'available', resetType: 'codexRateLimits' }] } });
  };
  good(); await c.refresh(a, true);
  const consume = c.providers.consume.bind(c.providers);
  const drift = t.mock.method(c.providers, 'consume', (...args: Parameters<typeof consume>) => { f.wire('id-a', 'workspace-b'); return consume(...args); });
  await assert.rejects(c.invoke({ type: 'reset.use', id: f.id, creditId }), /계정/);
  assert.deepEqual(f.attempts(), []); assert.equal(a.pendingRedemption, undefined);
  assert.equal(readStoredState(c.store.directory).accounts[0].pendingRedemption, undefined);
  drift.mock.restore(); good();
  await c.invoke({ type: 'reset.use', id: f.id, creditId });
  assert.equal(f.attempts().length, 1); assert.equal(f.attempts()[0].creditId, creditId);
});

test('restored profile supports verified email promotion and rejects changed identity between preview and apply', async t => {
  const { renameSync, cpSync } = await import('node:fs');
  const f = await codexResetFixture(t);
  f.wire(null, 'workspace-a'); await f.controller().refresh(f.account(), true);
  await f.restart();
  renameSync(f.directory, f.directory + '.previous'); cpSync(f.directory + '.previous', f.directory, { recursive: true });
  const c = f.controller(), a = f.account();
  f.wire('id-a', 'workspace-a');
  const { revision } = await c.invoke({ type: 'account.reconnect.preview', id: a.id }) as { revision: string };
  f.wire('id-b', 'workspace-a');
  await assert.rejects(c.invoke({ type: 'account.reconnect.apply', id: a.id, revision }), /변경/);
  f.wire('id-a', 'workspace-b');
  await assert.rejects(c.invoke({ type: 'account.reconnect.preview', id: a.id }), /계정/);
  f.wire('id-a', 'workspace-a');
  await c.invoke({ type: 'account.reconnect.apply', id: a.id, revision });
  assert.equal(a.identity, 'id-a'); assert.equal(a.usage.codexAccess?.accountId, 'workspace-a');
  await c.providers.assertExecutionIdentity(a);
});

test('restored pending profile keeps its binding and request until the original subscription and workspace are present', async t => {
  const { renameSync, cpSync } = await import('node:fs');
  const f = await pendingCodexReset(t, 'workspace-a');
  await f.restart();
  renameSync(f.directory, f.directory + '.previous'); cpSync(f.directory + '.previous', f.directory, { recursive: true });
  const c = f.controller(), id = f.id;
  const registry = join(c.store.directory, 'profile-roots.json');
  const before = readFileSync(registry);
  const preview = async () => await c.invoke({ type: 'account.reconnect.preview', id }) as { revision: string };
  const { revision } = await preview();
  const apply = () => c.invoke({ type: 'account.reconnect.apply', id, revision });
  for (const [login, reason] of [
    [{ account: null }, /로그아웃/],
    [{ account: { type: 'apiKey', email: f.email }, workspaceRouting: { chatgptAccountId: 'workspace-a' } }, /구독/],
    [{ account: { type: 'chatgpt', email: f.email }, workspaceRouting: { chatgptAccountId: 'workspace-b' } }, /원본 폴더/],
    [{ account: { type: 'chatgpt', email: 'Member@example.test' }, workspaceRouting: { chatgptAccountId: 'workspace-a' } }, /원본 폴더/],
  ] as const) {
    f.write('account-response.json', login);
    await assert.rejects(preview(), reason);
    await assert.rejects(apply(), reason);
    assert.deepEqual(readFileSync(registry), before);
    assert.equal(f.account().pendingRedemption?.idempotencyKey, f.expectedKey);
    assert.deepEqual(f.attempts(), [{ idempotencyKey: f.expectedKey }]);
  }
  f.wire(null, 'workspace-a');
  f.write('usage-error', true);
  await assert.rejects(apply(), { code: 'failed', retryable: true, message: /429.*요청 번호.*연결 폴더 검사/ });
  unlinkSync(f.path('usage-error'));
  assert.deepEqual(readFileSync(registry), before);
  assert.equal(readStoredState(c.store.directory).accounts[0].pendingRedemption?.idempotencyKey, f.expectedKey);
  assert.deepEqual(f.attempts(), [{ idempotencyKey: f.expectedKey }]);
  const current = await preview();
  await c.invoke({ type: 'account.reconnect.apply', id, revision: current.revision });
  await f.restart();
  assert.equal(f.account().pendingRedemption?.idempotencyKey, f.expectedKey);
  assert.deepEqual(f.attempts(), [{ idempotencyKey: f.expectedKey }]);
  await f.retry();
  assert.deepEqual(f.attempts(), Array(2).fill({ idempotencyKey: f.expectedKey }));
});

test('a pending profile can be inspected again after a failed login or quota read without replaying its reset', async t => {
  const { renameSync, cpSync } = await import('node:fs');
  const f = await pendingCodexReset(t, 'workspace-a');
  await f.restart();
  renameSync(f.directory, f.directory + '.previous'); cpSync(f.directory + '.previous', f.directory, { recursive: true });
  const c = f.controller(), id = f.id;
  const registry = join(c.store.directory, 'profile-roots.json'), before = readFileSync(registry);
  const preview = async () => await c.invoke({ type: 'account.reconnect.preview', id }) as { revision: string };
  const apply = async () => c.invoke({ type: 'account.reconnect.apply', id, revision: (await preview()).revision });
  const call = CodexRpc.prototype.call;
  for (const method of ['account/read', 'account/rateLimits/read']) {
    const outage = t.mock.method(CodexRpc.prototype, 'call', async function(this: CodexRpc, ...args: Parameters<typeof call>) {
      if (args[0] !== method) return call.apply(this, args);
      throw method === 'account/read' ? new CodexTransportError('owned disconnect') : new CodexRequestError(503, 'owned outage');
    });
    await assert.rejects(apply(), { code: 'failed', retryable: true, message: /요청 번호.*연결 폴더 검사/ });
    outage.mock.restore();
    assert.deepEqual(readFileSync(registry), before);
    assert.deepEqual(f.attempts(), [{ idempotencyKey: f.expectedKey }]);
    assert.equal(f.account().pendingRedemption?.idempotencyKey, f.expectedKey);
  }
  await apply();
  assert.equal(f.account().pendingRedemption?.idempotencyKey, f.expectedKey);
  assert.deepEqual(f.attempts(), [{ idempotencyKey: f.expectedKey }]);
});

test('restored pending profile with only saved email pins the login ID reviewed before reconnect', async t => {
  const { renameSync, cpSync } = await import('node:fs');
  const f = await pendingCodexReset(t, 'workspace-a');
  f.account().identity = null;
  f.controller().store.save();
  await f.restart();
  renameSync(f.directory, f.directory + '.previous'); cpSync(f.directory + '.previous', f.directory, { recursive: true });
  const c = f.controller(), id = f.id;
  f.wire('id-a', 'workspace-a');
  const { revision } = await c.invoke({ type: 'account.reconnect.preview', id }) as { revision: string };
  f.wire('id-b', 'workspace-a');
  await assert.rejects(c.invoke({ type: 'account.reconnect.apply', id, revision }), /변경/);
  f.wire('id-a', 'workspace-a');
  await c.invoke({ type: 'account.reconnect.apply', id, revision });
  assert.equal(f.account().identity, 'id-a');
  assert.equal(f.account().pendingRedemption?.idempotencyKey, f.expectedKey);
  assert.deepEqual(f.attempts(), [{ idempotencyKey: f.expectedKey }]);
  await f.restart();
  await f.retry();
  assert.deepEqual(f.attempts(), Array(2).fill({ idempotencyKey: f.expectedKey }));
  assert.equal(f.account().pendingRedemption, undefined);
});

for (const approved of ['id-a', null]) test(`a pending email match cannot adopt a different login after the reconnect confirmation with ${approved ?? 'only email'}`, async t => {
  const { renameSync, cpSync } = await import('node:fs');
  const f = await pendingCodexReset(t, 'workspace-a');
  await f.restart();
  renameSync(f.directory, f.directory + '.previous'); cpSync(f.directory + '.previous', f.directory, { recursive: true });
  const c = f.controller(), id = f.id;
  const registry = join(c.store.directory, 'profile-roots.json');
  const before = readFileSync(registry);
  f.wire(approved, 'workspace-a');
  const { revision } = await c.invoke({ type: 'account.reconnect.preview', id }) as { revision: string };
  const call = CodexRpc.prototype.call;
  const drift = t.mock.method(CodexRpc.prototype, 'call', async function(this: CodexRpc, ...args: Parameters<typeof call>) {
    const reply = await call.apply(this, args);
    if (args[0] === 'account/read') f.wire('id-b', 'workspace-a');
    return reply;
  });
  await assert.rejects(c.invoke({ type: 'account.reconnect.apply', id, revision }), /변경|계정/);
  drift.mock.restore();
  f.wire(approved, 'workspace-a', 'other-workspace');
  await assert.rejects(c.invoke({ type: 'account.reconnect.apply', id, revision }), /작업 공간|계정/);
  assert.deepEqual(readFileSync(registry), before);
  assert.equal(f.account().identity, f.email);
  assert.equal(f.account().pendingRedemption?.idempotencyKey, f.expectedKey);
  assert.deepEqual(f.attempts(), [{ idempotencyKey: f.expectedKey }]);
  f.wire(approved, 'workspace-a');
  await c.invoke({ type: 'account.reconnect.apply', id, revision });
  await f.restart();
  assert.equal(f.account().identity, approved ?? f.email);
  await f.retry();
  assert.deepEqual(f.attempts(), Array(2).fill({ idempotencyKey: f.expectedKey }));
});

for (const operation of ['refresh', 'retry', 'verification']) {
  test('an email-only pending reset keeps its original local part during ' + operation, async t => {
    const f = await pendingCodexReset(t, null);
    const request = { idempotencyKey: f.expectedKey };
    const change = () => f.write('account-response.json', { account: { type: 'chatgpt', email: 'Member@example.test' } });
    if (operation === 'verification') {
      f.account().pendingRedemption!.verifyWorkspace = true;
      const call = CodexRpc.prototype.call;
      t.mock.method(CodexRpc.prototype, 'call', async function(this: CodexRpc, ...args: Parameters<typeof call>) {
        const reply = await call.apply(this, args);
        if (args[0] === 'account/rateLimits/read') change();
        return reply;
      });
    } else change();
    if (operation === 'refresh') await assert.rejects(f.controller().refresh(f.account(), true), /로그인|계정/);
    else await assert.rejects(f.retry(), /로그인|계정/);
    t.mock.restoreAll();
    await f.restart();
    assert.equal(f.account().identity, f.email);
    assert.equal(f.account().email, f.email);
    assert.equal(f.account().pendingRedemption?.idempotencyKey, f.expectedKey);
    assert.deepEqual(f.attempts(), [request]);
    f.wire(null, null);
    await f.retry();
    assert.deepEqual(f.attempts(), [request, request]);
    assert.equal(f.account().pendingRedemption, undefined);
  });
}

test('a matching workspace cannot promote a pending request after an email local part change', async t => {
  const f = await pendingCodexReset(t, 'workspace-a');
  const login = (email: string) => f.write('account-response.json', {
    account: { type: 'chatgpt', email, accountId: 'id-a' }, workspaceRouting: { chatgptAccountId: 'workspace-a' }
  });
  login('Member@EXAMPLE.TEST');
  await assert.rejects(f.retry(), /로그인|계정/);
  await f.restart();
  assert.equal(f.account().identity, f.email);
  assert.equal(f.account().pendingRedemption?.idempotencyKey, f.expectedKey);
  assert.deepEqual(f.attempts(), [{ idempotencyKey: f.expectedKey }]);
  login('member@EXAMPLE.TEST');
  await f.retry();
  assert.equal(f.account().identity, 'id-a');
  assert.equal(f.account().pendingRedemption, undefined);
  assert.deepEqual(f.attempts(), Array(2).fill({ idempotencyKey: f.expectedKey }));
});

test('a pending reset reconnects after a domain case change and replays only its original key', async t => {
  const { renameSync, cpSync } = await import('node:fs');
  const f = await pendingCodexReset(t, null);
  await f.restart();
  renameSync(f.directory, f.directory + '.previous'); cpSync(f.directory + '.previous', f.directory, { recursive: true });
  const c = f.controller(), id = f.id;
  const login = (email: string) => f.write('account-response.json', { account: { type: 'chatgpt', email } });
  login('member@EXAMPLE.TEST');
  const { revision } = await c.invoke({ type: 'account.reconnect.preview', id }) as { revision: string };
  login('member@Example.test');
  await assert.rejects(c.invoke({ type: 'account.reconnect.apply', id, revision }), /변경/);
  login('member@EXAMPLE.TEST');
  await c.invoke({ type: 'account.reconnect.apply', id, revision });
  await c.invoke({ type: 'account.refresh', id });
  assert.equal(f.account().auth, 'connected');
  assert.equal(f.account().identity, 'member@EXAMPLE.TEST');
  assert.equal(f.account().pendingRedemption?.idempotencyKey, f.expectedKey);
  assert.deepEqual(f.attempts(), [{ idempotencyKey: f.expectedKey }]);
  await f.restart();
  await f.retry();
  assert.deepEqual(f.attempts(), Array(2).fill({ idempotencyKey: f.expectedKey }));
  assert.equal(f.account().pendingRedemption, undefined);
});

for (const workspace of [null, 'workspace-a']) for (const legacy of [false, true])
test(`lost retry after email domain normalization reconnects a ${legacy ? 'legacy' : 'current'} profile with ${workspace ?? 'no workspace'}`, async t => {
  const { renameSync, cpSync } = await import('node:fs');
  const f = await pendingCodexReset(t, workspace);
  const login = (email: string) => f.write('account-response.json', { account: { type: 'chatgpt', email },
    workspaceRouting: workspace ? { chatgptAccountId: workspace } : null });
  login('member@EXAMPLE.TEST');
  f.write('reset-response-lost', true);
  await assert.rejects(f.retry(), { code: 'uncertain' });
  unlinkSync(f.path('reset-response-lost'));
  await f.restart();
  assert.equal(f.account().identity, f.email);
  assert.equal(f.account().email, f.email);
  if (legacy) {
    // A prior release persisted the domain variant in the fallback identity only.
    f.controller().store.commitAccount(f.account(), { ...f.account(), identity: 'member@EXAMPLE.TEST' });
    await f.restart();
  }
  renameSync(f.directory, f.directory + '.previous');
  cpSync(f.directory + '.previous', f.directory, { recursive: true });
  const c = f.controller(), id = f.id;
  assert.equal(f.account().usage.codexAccess?.accountId, workspace);
  login('Member@example.test');
  await assert.rejects(c.invoke({ type: 'account.reconnect.preview', id }), /원본 폴더/);
  f.wire(null, workspace);
  const { revision } = await c.invoke({ type: 'account.reconnect.preview', id }) as { revision: string };
  login('member@Example.test');
  await assert.rejects(c.invoke({ type: 'account.reconnect.apply', id, revision }), /변경/);
  f.wire(null, workspace);
  await c.invoke({ type: 'account.reconnect.apply', id, revision });
  assert.equal(f.account().pendingRedemption?.idempotencyKey, f.expectedKey);
  assert.deepEqual(f.attempts(), Array(2).fill({ idempotencyKey: f.expectedKey }));
  await f.retry();
  assert.deepEqual(f.attempts(), Array(3).fill({ idempotencyKey: f.expectedKey }));
  assert.equal(f.account().pendingRedemption, undefined);
});
