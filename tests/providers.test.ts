import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createServer } from 'node:http';
import { Providers, ProviderReadUnavailableError, ProviderSendNotStartedError, accountCredentialStamp, claudeKeychainService } from '../electron/providers';
import { keychainMetadataStamp, volumeAddon } from '../electron/native-volume';
import { identityCompatible } from '../electron/domain';
import { CodexRpc, CodexTransportError, CodexRequestError } from '../electron/rpc';
import { defaultSettings } from '../electron/state-schema';
import { directoryIdentity } from '../electron/file-publication';
import { ClaudeCredentialReadError } from '../electron/claude-auth';
import { account, temporary, fixtureClaudeCredentialReader } from './helpers';
import { usageStatus } from '../shared/usage-status';
import { safeError } from '../electron/runtime';

test('Claude usage bounds decoded bytes, cancels oversized JSON and preserves cached usage without exposing body data', async t => {
  const home = temporary(t), a = account(home), before = structuredClone(a.usage);
  const bytes = Buffer.from(JSON.stringify({ private_padding: `SENSITIVE_USAGE_BODY${'가'.repeat(1000000)}`, five_hour: { utilization: 12, resets_at: null } }));
  let offset = 0, canceled = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) { if (offset === bytes.length) return controller.close(); const end = Math.min(offset + 64 * 1024, bytes.length); controller.enqueue(bytes.subarray(offset, end)); offset = end; },
    cancel() { canceled++; },
  }, { highWaterMark: 0 });
  const providers = new Providers(home, () => ({ ...defaultSettings, claudeUsageEnabled: true }), current => directoryIdentity(current.directory), {
    claudeAuthRenewal: 'disabled', claudeCredentialReader: async () => ({ accessToken: 'fixture-owned-token', expiresAt: null, refreshable: false }),
    usageFetch: async () => new Response(body, { headers: { 'content-length': '1' } }),
  });
  t.after(() => providers.scope.shutdown());
  await assert.rejects(providers.usage(a), (error: unknown) => { assert.ok(error instanceof ProviderReadUnavailableError); assert.doesNotMatch(safeError(error), /SENSITIVE_USAGE_BODY/); assert.equal(error.cause, undefined); return true; });
  assert.equal(canceled, 1); assert.ok(offset < bytes.length); assert.ok(offset <= 2 * 1024 * 1024 + 64 * 1024); assert.deepEqual(a.usage, before);
});

test('Claude usage body reads honor timeout and shutdown without exposing stream errors', async t => {
  for (const mode of ['timeout', 'shutdown']) {
    const home = temporary(t), a = account(home), timeout = new AbortController(); let reading!: () => void;
    const ready = new Promise<void>(resolve => { reading = resolve; });
    const injection = t.mock.method(AbortSignal, 'timeout', () => timeout.signal);
    const providers = new Providers(home, () => ({ ...defaultSettings, claudeUsageEnabled: true }), current => directoryIdentity(current.directory), {
      claudeAuthRenewal: 'disabled', claudeCredentialReader: async () => ({ accessToken: 'fixture-owned-token', expiresAt: null, refreshable: false }),
      usageFetch: async (_url, options) => new Response(new ReadableStream<Uint8Array>({
        start(controller) { options.signal.addEventListener('abort', () => controller.error(new Error('SENSITIVE_STREAM_ERROR')), { once: true }); },
        pull() { reading(); },
      }, { highWaterMark: 0 })),
    });
    const request = providers.usage(a);
    const rejected = assert.rejects(request, (error: unknown) => { assert.doesNotMatch(safeError(error), /SENSITIVE_STREAM_ERROR/); return mode === 'timeout' ? error instanceof ProviderReadUnavailableError && error.retryable && error.cause === undefined : error instanceof Error && /종료/.test(error.message); });
    await ready;
    if (mode === 'timeout') timeout.abort(); else await providers.scope.shutdown();
    await rejected; await providers.scope.shutdown(); injection.mock.restore();
  }
});

test('Claude usage failures expose neither response-body excerpts nor redirected bearer requests', async t => {
  const home = temporary(t), a = account(home); let redirect = false, targetRequests = 0;
  const providers = new Providers(home, () => ({ ...defaultSettings, claudeUsageEnabled: true }), current => directoryIdentity(current.directory), { claudeAuthRenewal: 'disabled', claudeCredentialReader: async () => ({ accessToken: 'fixture-owned-token', expiresAt: null, refreshable: false }) });
  t.after(() => providers.scope.shutdown());
  const server = createServer((request, response) => {
    if (request.url === '/redirect-target') { targetRequests++; response.end('{}'); return; }
    assert.equal(request.headers.authorization, 'Bearer fixture-owned-token');
    if (redirect) { response.writeHead(302, { Location: '/redirect-target' }); response.end(); }
    else response.end('SENSITIVE_USAGE_BODY');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  const fetch = globalThis.fetch, address = server.address() as { port: number };
  t.mock.method(providers, 'usageFetch', (url: string, options: RequestInit) => { assert.equal(url, 'https://api.anthropic.com/api/oauth/usage'); return fetch(`http://127.0.0.1:${address.port}/usage`, options); });
  await assert.rejects(providers.usage(a), (error: unknown) => { assert.doesNotMatch(safeError(error), /SENSITIVE/); return true; });
  redirect = true;
  await assert.rejects(providers.usage(a), ProviderReadUnavailableError); assert.equal(targetRequests, 0);
});

test('Claude identity rejects malformed metadata and contradictory exits instead of reporting signed out', async t => {
  const home = temporary(t), a = account(home), path = join(a.directory, '.fixture-identity-response.json');
  const providers = new Providers(home, () => ({ ...defaultSettings, claudePath: resolve('tests/fixtures/fake-cli.mjs') }), current => directoryIdentity(current.directory), { claudeCredentialReader: fixtureClaudeCredentialReader });
  t.after(() => providers.scope.shutdown());
  for (const [raw, code] of [[{}, 0], [{ loggedIn: 'false' }, 0], [null, 0], [{ loggedIn: true, authMethod: 'claude.ai' }, 1], [{ loggedIn: false }, 2], [{ loggedIn: true }, 0], [{ loggedIn: true, authMethod: 'claude.ai', email: 2 }, 0], [{ loggedIn: true, authMethod: 'future' }, 0], [{ loggedIn: false, authMethod: null, configDirectory: join(home, 'foreign-profile') }, 1]] as const) {
    writeFileSync(path, JSON.stringify({ code, stdout: JSON.stringify(raw) }));
    await assert.rejects(providers.identity(a), /로그인 응답/);
  }
  for (const code of [0, 1]) {
    writeFileSync(path, JSON.stringify({ code, stdout: JSON.stringify({ loggedIn: false, authMethod: null, configDirectory: a.directory }) }));
    assert.deepEqual(await providers.identity(a), { connected: false, subscription: false, email: null, identity: null, plan: null });
  }
  writeFileSync(path, JSON.stringify({ code: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email: 'owned@example.test', accountUuid: 'owned-id', subscriptionType: 'max', future: true }) }));
  assert.deepEqual(await providers.identity(a), { connected: true, subscription: true, email: 'owned@example.test', identity: 'owned-id', plan: 'max' });
  writeFileSync(path, JSON.stringify({ code: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: 'api_key' }) }));
  assert.equal((await providers.identity(a)).subscription, false);
});

test('Claude identity rejects a malformed or contradictory retry without consulting credentials', async t => {
  const home = temporary(t), a = account(home), sequenceFile = join(a.directory, '.fixture-identity-sequence.json');
  let credentialReads = 0;
  const providers = new Providers(home, () => ({ ...defaultSettings, claudePath: resolve('tests/fixtures/fake-cli.mjs') }), current => directoryIdentity(current.directory), {
    claudeCredentialReader: async () => { credentialReads++; throw new Error('The invalid identity must stop before reading credentials'); },
  });
  t.after(() => providers.scope.shutdown());
  for (const response of [{ code: 0, stdout: JSON.stringify({ loggedIn: 'false' }) }, { code: 2, stdout: JSON.stringify({ loggedIn: false }) }]) {
    writeFileSync(sequenceFile, JSON.stringify([{ code: 0, stdout: JSON.stringify({ loggedIn: false, authMethod: null }) }, response]));
    writeFileSync(join(a.directory, '.fixture-identity-sequence-index'), '0');
    await assert.rejects(providers.identity(a), /로그인 응답/);
    assert.equal(readFileSync(join(a.directory, '.fixture-identity-sequence-index'), 'utf8'), '2');
    assert.equal(credentialReads, 0);
  }
});

test('actual Codex RPC malformed quota is rejected before replacing the cached snapshot', async t => {
  const home = temporary(t), a = account(home, { provider: 'codex' });
  writeFileSync(join(a.directory, '.fixture-auth.json'), '{}');
  const providers = new Providers(home, () => ({ ...defaultSettings, codexPath: resolve('tests/fixtures/fake-cli.mjs') }), current => directoryIdentity(current.directory));
  t.after(() => providers.scope.shutdown());
  a.usage.windows = [{ key: 'codex:secondary:10080', label: 'weekly', usedPercent: 100, resetsAt: Date.now() + 100000 }];
  const before = structuredClone(a.usage), path = join(a.directory, '.fixture-rate-limits-response.json');
  for (const raw of [{ rateLimits: { primary: { usedPercent: '100' } } }, { rateLimitsByLimitId: {} }, { rateLimits: {}, rateLimitResetCredits: { availableCount: '1' } }]) {
    writeFileSync(path, JSON.stringify(raw));
    await assert.rejects(providers.usage(a), /사용량 응답/);
    assert.deepEqual(a.usage, before);
  }
  writeFileSync(path, JSON.stringify({ rateLimits: { primary: null, secondary: null }, rateLimitsByLimitId: null, unknownMetadata: { useful: true } }));
  assert.deepEqual((await providers.usage(a)).windows, []);
});
test('Codex usage refuses a changed active account or account-bound snapshot within the same RPC', async t => {
  const home = temporary(t), a = account(home, { provider: 'codex', identity: 'owned@example.test' });
  const providers = new Providers(home, () => ({ ...defaultSettings, codexPath: resolve('tests/fixtures/fake-cli.mjs') }), current => directoryIdentity(current.directory));
  t.after(() => providers.scope.shutdown());
  const usageFile = join(a.directory, '.fixture-rate-limits-response.json'), identityFile = join(a.directory, '.fixture-account-response.json');
  const identity = { type: 'chatgpt', email: 'owned@example.test', planType: 'plus' };
  writeFileSync(usageFile, JSON.stringify({ rateLimits: {}, ordinaryUsageAllowed: true, accountId: 'owned-account' }));
  writeFileSync(identityFile, JSON.stringify({ account: identity, workspaceRouting: { chatgptAccountId: 'owned-account' } }));
  const good = await providers.usage(a); assert.equal(good.codexAccess?.ordinaryUsageAllowed, true); a.usage = good;
  for (const raw of [{}, { requiresOpenaiAuth: true }, { requiresOpenaiAuth: false }, { account: { ...identity, email: 1 } }]) {
    writeFileSync(identityFile, JSON.stringify(raw)); await assert.rejects(providers.identity(a), /로그인 응답/); await assert.rejects(providers.usage(a), /로그인 응답/);
    assert.deepEqual(a.usage, good);
  }
  for (const raw of [{ account: { ...identity, email: 'foreign@example.test' } }, { account: identity, workspaceRouting: { chatgptAccountId: 'foreign-account' } }]) {
    writeFileSync(identityFile, JSON.stringify(raw)); await assert.rejects(providers.usage(a), /계정과 일치/); assert.deepEqual(a.usage, good);
  }
  writeFileSync(identityFile, JSON.stringify({ account: identity }));
  for (const accountId of ['foreign-account', '']) {
    writeFileSync(usageFile, JSON.stringify({ rateLimits: {}, accountId, ordinaryUsageAllowed: true }));
    await assert.rejects(providers.usage(a), /계정과 일치/); assert.deepEqual(a.usage, good);
  }
});
test('read-only Claude usage never renews credentials or mutates cooldown on expiry and 401', async t => {
  const home = temporary(t), a = account(home), file = join(a.directory, '.credentials.json');
  const providers = new Providers(home, () => ({ ...defaultSettings, claudePath: resolve('tests/fixtures/fake-cli.mjs'), claudeUsageEnabled: true }), current => directoryIdentity(current.directory), { claudeAuthRenewal: 'disabled', claudeCredentialReader: fixtureClaudeCredentialReader });
  t.after(() => providers.scope.shutdown());
  Object.assign(a.usage, { retryAt: Date.now() + 10000, rateLimitCount: 2, rateLimitTokenExpiresAt: Date.now() - 10000 });
  const before = structuredClone(a.usage);
  writeFileSync(file, JSON.stringify({ claudeAiOauth: { accessToken: 'fixture-owned-token', refreshToken: 'fixture-owned-refresh', expiresAt: Date.now() - 1 } }));
  const expired = readFileSync(file, 'utf8'); let calls = 0;
  t.mock.method(providers, 'usageFetch', async () => { calls++; return new Response('{}', { status: 401 }); });
  await assert.rejects(providers.usage(a), /읽기 전용/);
  assert.equal(calls, 0); assert.deepEqual(a.usage, before); assert.equal(readFileSync(file, 'utf8'), expired);
  writeFileSync(file, JSON.stringify({ claudeAiOauth: { accessToken: 'fixture-owned-token', refreshToken: 'fixture-owned-refresh', expiresAt: Date.now() + 100000 } }));
  await assert.rejects(providers.usage(a), /429/); assert.equal(calls, 0); assert.deepEqual(a.usage, before);
  delete a.usage.retryAt;
  const valid = readFileSync(file, 'utf8'), withoutRetry = structuredClone(a.usage);
  await assert.rejects(providers.usage(a), /만료/);
  assert.equal(calls, 1); assert.deepEqual(a.usage, withoutRetry); assert.equal(readFileSync(file, 'utf8'), valid);
  assert.equal(existsSync(join(a.directory, '.fixture-auth-initializations.jsonl')), false);
});
test('invalid credential encoding and expiry metadata fail without provider or renewal traffic', async t => {
  const home = temporary(t), a = account(home), file = join(a.directory, '.credentials.json');
  for (const bytes of [Buffer.from([0xff]), Buffer.from(JSON.stringify({ claudeAiOauth: { accessToken: 'owned-token', expiresAt: '100' } }))]) {
    writeFileSync(file, bytes);
    await assert.rejects(fixtureClaudeCredentialReader(a, current => directoryIdentity(current.directory)), (error: unknown) => error instanceof ClaudeCredentialReadError && error.kind === 'unavailable');
    assert.deepEqual(readFileSync(file), bytes);
  }
});
test('a failed Claude read after external renewal leaves persisted cooldown metadata intact', async t => {
  const home = temporary(t), a = account(home), providers = new Providers(home, () => ({ ...defaultSettings, claudePath: resolve('tests/fixtures/fake-cli.mjs'), claudeUsageEnabled: true }), current => directoryIdentity(current.directory), { claudeCredentialReader: fixtureClaudeCredentialReader });
  t.after(() => providers.scope.shutdown());
  Object.assign(a.usage, { retryAt: Date.now() + 30000, rateLimitCount: 4, rateLimitTokenExpiresAt: Date.now() - 10000 });
  writeFileSync(join(a.directory, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'fixture-owned-new-token', expiresAt: Date.now() + 60000 } }));
  const before = structuredClone(a.usage); let requests = 0;
  t.mock.method(providers, 'usageFetch', async () => { requests++; return new Response(JSON.stringify({ five_hour: { utilization: 'bad' } }), { status: 200 }); });
  await assert.rejects(providers.usage(a), /사용량 응답/);
  assert.equal(requests, 1); assert.deepEqual(a.usage, before);
});

 test('Claude 401 renews a future-dated isolated credential once and refuses unchanged renewal', async t => {
  const home = temporary(t), a = account(home), file = join(a.directory, '.credentials.json');
  const providers = new Providers(home, () => ({ ...defaultSettings, claudePath: resolve('tests/fixtures/fake-cli.mjs'), claudeUsageEnabled: true }), current => directoryIdentity(current.directory), { claudeCredentialReader: fixtureClaudeCredentialReader });
  t.after(() => providers.scope.shutdown());
  a.identity = 'owned';
  writeFileSync(join(a.directory, '.fixture-identity-response.json'), JSON.stringify({ code: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', accountUuid: a.identity }) }));
  const writeCredential = () => writeFileSync(file, JSON.stringify({ claudeAiOauth: { accessToken: 'fixture-expired-access', refreshToken: 'fixture-refresh', expiresAt: Date.now() + 60000 } }));
  writeCredential(); let calls = 0;
  t.mock.method(providers, 'usageFetch', async (_url: string, options: RequestInit) => {
    calls++;
    if (calls === 1) return new Response('{}', { status: 401 });
    assert.equal((options.headers as Record<string, string>).Authorization, 'Bearer fixture-refreshed-access');
    return new Response('{"five_hour":{"utilization":12,"resets_at":null}}');
  });
  assert.equal((await providers.usage(a)).windows[0].usedPercent, 12); assert.equal(calls, 2);
  writeCredential(); writeFileSync(join(a.directory, '.fixture-auth-mode'), 'unchanged'); calls = 0;
  await assert.rejects(providers.usage(a), /인증 갱신/); assert.equal(calls, 1);
 });
 test('Codex reset unknown or malformed outcomes remain uncertain rather than terminal failure', async t => {
  const home = temporary(t), a = account(home, { provider: 'codex', identity: 'owned-account' });
  const providers = new Providers(home, () => defaultSettings, current => directoryIdentity(current.directory));
  t.after(() => providers.scope.shutdown());
  let outcome: unknown, readFailure: Error | undefined;
  t.mock.method(providers, 'codex', async (_account: unknown, task: (rpc: { call: (method: string) => Promise<unknown> }) => Promise<unknown>) => task({ call: async method => {
    if (method === 'account/read') {
      if (readFailure) throw readFailure;
      return { account: { type: 'chatgpt', accountId: a.identity } };
    }
    if (outcome instanceof Error) throw outcome;
    return outcome;
  } }));
  readFailure = new CodexTransportError('lost before consume');
  await assert.rejects(providers.consume(a, 'same-key'), readFailure);
  readFailure = undefined;
  const refusal = new CodexRequestError(403, 'explicit refusal');
  outcome = refusal;
  await assert.rejects(providers.consume(a, 'same-key'), refusal);
  for (outcome of [new CodexTransportError('lost during consume'), null, {}, { outcome: 'future' }, { outcome: 1 }])
    await assert.rejects(providers.consume(a, 'same-key'), { code: 'uncertain', retryable: false, message: /결과 확인 필요.*계정만 조회/ });
  for (const value of ['reset', 'alreadyRedeemed', 'noCredit', 'nothingToReset']) { outcome = { outcome: value }; assert.equal((await providers.consume(a, 'same-key')).outcome, value); }
 });

test('Codex usage accepts email fallback gaining stable identity but rejects a changed stable identity', async t => {
  const home = temporary(t), a = account(home, { provider: 'codex', identity: 'owned@example.test', email: 'owned@example.test' });
  const providers = new Providers(home, () => ({ ...defaultSettings, codexPath: resolve('tests/fixtures/fake-cli.mjs') }), current => directoryIdentity(current.directory));
  t.after(() => providers.scope.shutdown());
  writeFileSync(join(a.directory, '.fixture-rate-limits-response.json'), JSON.stringify({ rateLimits: {}, accountId: 'owned-account' }));
  writeFileSync(join(a.directory, '.fixture-account-response.json'), JSON.stringify({ account: { type: 'chatgpt', accountId: 'owned-account', email: 'OWNED@example.test' } }));
  await providers.usage(a);
  a.identity = 'previous-stable-account';
  await assert.rejects(providers.usage(a), /계정과 일치/);
  assert.equal(identityCompatible({ identity: 'old@example.test', email: 'old@example.test' }, { identity: 'new-account', email: 'new@example.test' }), false);
  assert.equal(identityCompatible({ identity: 'old@example.test', email: null }, { identity: 'new-account', email: 'old@example.test' }), false);
});

test('Codex new plan metadata and empty multi-bucket view retain the valid legacy quota', async t => {
  const home = temporary(t), a = account(home, { provider: 'codex' });
  writeFileSync(join(a.directory, '.fixture-auth.json'), '{}');
  const providers = new Providers(home, () => ({ ...defaultSettings, codexPath: resolve('tests/fixtures/fake-cli.mjs') }), current => directoryIdentity(current.directory));
  t.after(() => providers.scope.shutdown());
  for (const planType of ['promax', 'future-plan']) {
    writeFileSync(join(a.directory, '.fixture-rate-limits-response.json'), JSON.stringify({ rateLimits: { planType, primary: { usedPercent: 37, windowDurationMins: 300, resetsAt: 2000000000 } }, rateLimitsByLimitId: {} }));
    const usage = await providers.usage(a);
    assert.equal(usage.windows.length, 1); assert.equal(usage.windows[0].usedPercent, 37);
    assert.equal(usage.windows[0].resetsAt, 2000000000000);
  }
});

for (const provider of ['claude', 'codex'] as const) test(`${provider} execution requires the registered live login identity and preserves cached metadata`, async t => {
  const home = temporary(t), a = account(home, { provider, identity: 'owned-account', email: 'owned@example.test' });
  const providers = new Providers(home, () => ({ ...defaultSettings, [`${provider}Path`]: resolve('tests/fixtures/fake-cli.mjs') }), current => directoryIdentity(current.directory), { claudeCredentialReader: fixtureClaudeCredentialReader });
  t.after(() => providers.scope.shutdown());
  const identityFile = join(a.directory, provider === 'claude' ? '.fixture-identity-response.json' : '.fixture-account-response.json');
  const write = (id: string | null, connected = true) => writeFileSync(identityFile, JSON.stringify(provider === 'claude'
    ? { code: connected ? 0 : 1, stdout: JSON.stringify({ loggedIn: connected, authMethod: connected ? 'claude.ai' : 'none', accountUuid: id, email: null }) }
    : { account: connected ? { type: 'chatgpt', accountId: id } : null }));
  const before = structuredClone(a);
  write('owned-account'); assert.equal((await providers.assertExecutionIdentity(a)).identity, a.identity);
  for (const id of ['other-account', null]) { write(id); await assert.rejects(providers.assertExecutionIdentity(a), /계정|신원/); }
  write(null, false); await assert.rejects(providers.assertExecutionIdentity(a), /로그인/);
  assert.deepEqual(a, before);
  write('owned-account'); a.identity = null;
  await assert.rejects(providers.assertExecutionIdentity(a), /신원/);
});

test('Codex consume refuses identity or workspace changes on its own RPC before sending and retains the exact retry key', async t => {
  const home = temporary(t), a = account(home, { provider: 'codex', identity: 'owned-account' });
  const providers = new Providers(home, () => ({ ...defaultSettings, codexPath: resolve('tests/fixtures/fake-cli.mjs') }), current => directoryIdentity(current.directory));
  t.after(() => providers.scope.shutdown());
  const identityFile = join(a.directory, '.fixture-account-response.json'), request = join(a.directory, '.fixture-reset-request.json');
  a.usage.codexAccess = { accountId: 'owned-workspace', ordinaryUsageAllowed: null, spendControlReached: null, rateLimitReachedType: null };
  for (const raw of [{ account: null }, { account: { type: 'chatgpt', accountId: 'other-account' } }, { account: { type: 'chatgpt', accountId: 'owned-account' }, workspaceRouting: { chatgptAccountId: 'other-workspace' } }]) {
    writeFileSync(identityFile, JSON.stringify(raw));
    await assert.rejects(providers.consume(a, 'persisted-key', 'owned-credit'), /계정|로그인/);
    assert.equal(existsSync(request), false);
  }
  writeFileSync(identityFile, JSON.stringify({ account: { type: 'chatgpt', accountId: 'owned-account' }, workspaceRouting: { chatgptAccountId: 'owned-workspace' } }));
  assert.equal((await providers.consume(a, 'persisted-key', 'owned-credit')).outcome, 'reset');
  assert.deepEqual(JSON.parse(readFileSync(request, 'utf8')), { idempotencyKey: 'persisted-key', creditId: 'owned-credit' });
});

test('Codex combined refresh uses one RPC and rejects a login change after quota readback', async t => {
  const home = temporary(t), a = account(home, { provider: 'codex', identity: 'owned-account' });
  const providers = new Providers(home, () => ({ ...defaultSettings, codexPath: resolve('tests/fixtures/fake-cli.mjs') }), current => directoryIdentity(current.directory));
  t.after(() => providers.scope.shutdown());
  const identityFile = join(a.directory, '.fixture-account-response.json');
  writeFileSync(identityFile, JSON.stringify({ account: { type: 'chatgpt', accountId: 'owned-account' } }));
  writeFileSync(join(a.directory, '.fixture-rate-limits-response.json'), JSON.stringify({ rateLimits: { primary: { usedPercent: 15 } } }));
  let drift = false;
  const methods: string[] = [], processes = new Set<number>();
  const call = CodexRpc.prototype.call;
  t.mock.method(CodexRpc.prototype, 'call', async function(this: CodexRpc, method: string, params?: unknown, timeout?: number) {
    methods.push(method); processes.add(this.child.pid!);
    const result = await call.call(this, method, params, timeout);
    if (drift && method === 'account/rateLimits/read') writeFileSync(identityFile, JSON.stringify({ account: { type: 'chatgpt', accountId: 'other-account' } }));
    return result;
  });
  const read = await providers.readAccount(a);
  assert.equal(processes.size, 1); assert.deepEqual(methods, ['initialize', 'account/read', 'account/rateLimits/read', 'account/read']);
  assert.equal(read.identity.identity, 'owned-account'); assert.equal(read.usage?.windows[0].usedPercent, 15);
  drift = true;
  const changed = await providers.readAccount(a);
  assert.equal(processes.size, 2); assert.equal(changed.usage, undefined); assert.match(String(changed.usageError), /계정과 일치/);
});

test('Codex RPC throttling is retryable and exposed as rate-limited without raw provider text', async t => {
  const home = temporary(t), a = account(home, { provider: 'codex', identity: 'owned-account' });
  const providers = new Providers(home, () => defaultSettings, current => directoryIdentity(current.directory));
  t.after(() => providers.scope.shutdown());
  t.mock.method(providers, 'codex', async () => { throw new CodexRequestError(429, 'raw fixture'); });
  await assert.rejects(providers.readAccount(a), error => {
    assert.ok(error instanceof ProviderReadUnavailableError && error.retryable);
    assert.doesNotMatch(error.message, /raw fixture/);
    assert.equal(usageStatus({ ...a, authError: error.message }), 'rate-limited');
    return true;
  });
});

test('only transport failures carry retryable provider read status', async t => {
  const home = temporary(t), a = account(home, { provider: 'codex', identity: 'owned-account' });
  const providers = new Providers(home, () => defaultSettings, current => directoryIdentity(current.directory));
  t.after(() => providers.scope.shutdown());
  t.mock.method(providers, 'codex', async () => { throw new CodexTransportError('owned transport failure'); });
  await assert.rejects(providers.assertExecutionIdentity(a), (error: unknown) => error instanceof ProviderReadUnavailableError && error.retryable);
  await assert.rejects(providers.readAccount(a), (error: unknown) => error instanceof ProviderReadUnavailableError && error.retryable);
});

test('kickoff proves read failure occurred before model spawn while submitted failures stay uncertain', async t => {
  const home = temporary(t), a = account(home, { provider: 'codex', identity: 'owned-account' });
  const providers = new Providers(home, () => ({ ...defaultSettings, codexPath: resolve('tests/fixtures/fake-cli.mjs') }), current => directoryIdentity(current.directory));
  t.after(() => providers.scope.shutdown());
  let readError: Error = new ProviderReadUnavailableError('temporary owned read failure', true);
  const gate = t.mock.method(providers, 'assertExecutionIdentity', async () => { throw readError; });
  await assert.rejects(providers.kickoff(a), (error: unknown) => error instanceof ProviderSendNotStartedError && error.retryable);
  assert.equal(existsSync(join(a.directory, '.fixture-kickoff-starts.jsonl')), false);
  readError = new Error('definitive owned preparation failure');
  await assert.rejects(providers.kickoff(a), (error: unknown) => error instanceof ProviderSendNotStartedError && !error.retryable);
  gate.mock.restore();
  writeFileSync(join(a.directory, '.fixture-account-response.json'), JSON.stringify({ account: { type: 'chatgpt', accountId: 'owned-account' } }));
  writeFileSync(join(a.directory, '.fixture-kickoff-error'), 'owned post-submission failure');
  await assert.rejects(providers.kickoff(a), (error: unknown) => error instanceof Error && !(error instanceof ProviderSendNotStartedError));
  assert.equal(existsSync(join(a.directory, '.fixture-kickoff-starts.jsonl')), true);
});

test('kickoff keeps its initial expected identity when login metadata changes during model preparation', async t => {
  const home = temporary(t), a = account(home, { provider: 'codex', identity: 'owned-account' });
  const providers = new Providers(home, () => ({ ...defaultSettings, codexPath: resolve('tests/fixtures/fake-cli.mjs') }), current => {
    assert.equal(current, a);
    return directoryIdentity(current.directory);
  });
  t.after(() => providers.scope.shutdown());
  const identityFile = join(a.directory, '.fixture-account-response.json');
  writeFileSync(identityFile, JSON.stringify({ account: { type: 'chatgpt', accountId: 'owned-account' } }));
  const call = CodexRpc.prototype.call;
  t.mock.method(CodexRpc.prototype, 'call', async function(this: CodexRpc, method: string, params?: unknown, timeout?: number) {
    const result = await call.call(this, method, params, timeout);
    if (method === 'model/list') {
      a.identity = 'other-account';
      writeFileSync(identityFile, JSON.stringify({ account: { type: 'chatgpt', accountId: 'other-account' } }));
    }
    return result;
  });
  await assert.rejects(providers.kickoff(a), (error: unknown) => error instanceof ProviderSendNotStartedError && error.code === 'auth');
  assert.equal(existsSync(join(a.directory, '.fixture-kickoff-starts.jsonl')), false);
});

test('Codex binds an ID-less quota to its live workspace across reads and reconnects', async t => {
  const home = temporary(t), a = account(home, { provider: 'codex', email: 'shared@example.test', identity: 'shared@example.test' });
  const providers = new Providers(home, () => ({ ...defaultSettings, codexPath: resolve('tests/fixtures/fake-cli.mjs') }), current => directoryIdentity(current.directory));
  t.after(() => providers.scope.shutdown());
  const writeLogin = (id: string, type = 'chatgpt') => writeFileSync(join(a.directory, '.fixture-account-response.json'), JSON.stringify({ account: { type, email: a.email }, workspaceRouting: { chatgptAccountId: id } }));
  writeFileSync(join(a.directory, '.fixture-rate-limits-response.json'), JSON.stringify({ rateLimits: {}, accountId: null }));
  writeLogin('workspace-a');
  a.usage = (await providers.readAccount(a)).usage!;
  assert.equal(a.usage.codexAccess?.accountId, 'workspace-a');
  writeLogin('workspace-a', 'apiKey');
  assert.equal((await providers.readRebindIdentity(a)).subscription, false);
  writeLogin('workspace-b');
  await assert.rejects(providers.readRebindIdentity(a), /계정/);
  await assert.rejects(providers.usage(a), /계정과 일치/);
  const result = await providers.readAccount(a);
  assert.equal(result.usage, undefined); assert.match(String(result.usageError), /계정과 일치/);
});

test('Codex model lookup follows provider cursors and distinguishes invalid responses from absence', async t => {
  const home = temporary(t), a = account(home, { provider: 'codex' });
  const providers = new Providers(home, () => defaultSettings, current => directoryIdentity(current.directory));
  t.after(() => providers.scope.shutdown());
  let next: unknown;
  const cursors: (string | undefined)[] = [];
  t.mock.method(providers, 'codex', async (_account: unknown, task: (rpc: unknown) => Promise<unknown>) => task({
    call: async (method: string, params: { limit: number; cursor?: string }) => {
      assert.equal(method, 'model/list'); assert.equal(params.limit, 100); cursors.push(params.cursor);
      return params.cursor ? next : { data: [{ model: 'other' }], nextCursor: 'page-two' };
    },
  }));
  next = { data: [{ id: 'needed' }], nextCursor: 'unused' };
  assert.equal(await providers.hasCodexModel(a, 'needed'), true);
  assert.deepEqual(cursors, [undefined, 'page-two']);
  next = { data: [], nextCursor: null }; assert.equal(await providers.hasCodexModel(a, 'needed'), false);
  next = { data: [], nextCursor: 'page-two' }; await assert.rejects(providers.hasCodexModel(a, 'needed'), /반복/);
  next = { data: [{ unrelated: true }] }; await assert.rejects(providers.hasCodexModel(a, 'needed'), /응답 형식/);
});

test('Claude usage binding verification runs identity and credential checks in parallel while preserving identity error precedence', async t => {
  const home = temporary(t), a = account(home, { identity: 'owned-claude' });
  let credentialCalls = 0, overlap = 0, maxOverlap = 0, release!: () => void;
  let barrier = new Promise<void>(resolve => { release = resolve; });
  let failBoth = false;
  const providers = new Providers(home, () => ({ ...defaultSettings, claudeUsageEnabled: true }), current => directoryIdentity(current.directory), {
    claudeAuthRenewal: 'disabled',
    claudeCredentialReader: async () => {
      credentialCalls++;
      if (credentialCalls >= 2) {
        overlap++; maxOverlap = Math.max(maxOverlap, overlap);
        if (overlap === 2) release();
        await barrier;
        overlap--;
        if (failBoth) throw new Error('credential-failure');
      }
      return { accessToken: 'fixture-owned-token', expiresAt: null, refreshable: false };
    },
    usageFetch: async () => new Response('{"five_hour":{"utilization":22,"resets_at":null}}'),
  });
  t.after(() => providers.scope.shutdown());
  t.mock.method(providers, 'identity', async () => {
    overlap++; maxOverlap = Math.max(maxOverlap, overlap);
    if (overlap === 2) release();
    await barrier;
    overlap--;
    if (failBoth) throw new Error('identity-failure');
    return { connected: true, subscription: true, email: a.email, identity: a.identity, plan: 'max' };
  });
  const usage = await providers.usage(a);
  assert.equal(usage.windows[0].usedPercent, 22);
  assert.equal(maxOverlap, 2);

  failBoth = true; credentialCalls = 0; overlap = 0;
  barrier = new Promise<void>(resolve => { release = resolve; });
  await assert.rejects(providers.usage(a), /identity-failure/);
});

test('macOS Keychain metadata stamp enables fail-closed executionIdentityCache for Keychain-backed Claude accounts', async t => {
  const home = temporary(t);
  const a = account(home, { provider: 'claude', identity: 'keychain-claude-id', email: 'kc@example.test' });
  const addon = volumeAddon();
  if (process.platform === 'darwin' && addon?.keychainMetadataStamp) {
    assert.equal(keychainMetadataStamp(`SwapDesk-nonexistent-${Date.now()}`), 'missing');
    for (const invalid of ['', 'bad\0service', 123, null]) {
      assert.throws(() => addon.keychainMetadataStamp!(invalid as string), TypeError);
    }
  }

  let kcStamp: string | null = 'present:1:' + 'a'.repeat(64);
  let probeCount = 0;
  const cli = join(home, 'kc-claude');
  writeFileSync(cli, `#!/bin/sh
if [ "$1" = "auth" ] && [ "$2" = "status" ]; then
  printf 'x\\n' >> ${JSON.stringify(join(home, 'kc-probes'))}
  printf '{"loggedIn":true,"authMethod":"claude.ai","email":"kc@example.test","accountUuid":"keychain-claude-id","subscriptionType":"max"}\\n'
  exit 0
fi
exit 0
`, { mode: 0o700 });
  writeFileSync(join(a.directory, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'keychain-claude-id' } }));

  const providers = new Providers(
    home,
    () => ({ ...defaultSettings, claudePath: cli }),
    current => directoryIdentity(current.directory),
    { keychainStamp: service => { assert.equal(service, claudeKeychainService(a)); return kcStamp; } },
  );
  t.after(() => providers.scope.shutdown());
  const probes = () => existsSync(join(home, 'kc-probes')) ? readFileSync(join(home, 'kc-probes'), 'utf8').trim().split('\n').filter(Boolean).length : 0;

  assert.ok(providers.credentialStamp(a)?.includes('present:1:'));

  // identity() populates executionIdentityCache when pre/post stamp matches.
  await providers.identity(a);
  assert.equal(probes(), 1);
  // Subsequent assertExecutionIdentity hits cache without re-probing CLI!
  const hit = await providers.assertExecutionIdentity(a);
  assert.equal(hit.identity, 'keychain-claude-id');
  assert.equal(probes(), 1);

  // Keychain metadata drift immediately invalidates cache and triggers live verification.
  kcStamp = 'present:1:' + 'b'.repeat(64);
  await providers.assertExecutionIdentity(a);
  assert.equal(probes(), 2);
  // Cache warm again on new Keychain stamp.
  await providers.assertExecutionIdentity(a);
  assert.equal(probes(), 2);

  // .claude.json edit invalidates cache immediately.
  writeFileSync(join(a.directory, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'keychain-claude-id', updated: true } }));
  await providers.assertExecutionIdentity(a);
  assert.equal(probes(), 3);

  // Unexpected Security error (null) or missing Keychain item without .credentials.json fails closed (no cache).
  for (const uncacheable of [null, 'missing'] as const) {
    kcStamp = uncacheable;
    assert.equal(accountCredentialStamp(a, () => kcStamp), null);
    probeCount = probes();
    await providers.assertExecutionIdentity(a);
    assert.equal(probes(), probeCount + 1);
    await providers.assertExecutionIdentity(a);
    assert.equal(probes(), probeCount + 2);
  }
});

test('readAccount populates executionIdentityCache fail-closed and assertExecutionIdentity honors request-scoped binary, env, and signal', async t => {
  const home = temporary(t);
  const codex = account(home, { provider: 'codex', identity: 'codex-id-1', email: 'c@example.test' });
  writeFileSync(join(codex.directory, 'auth.json'), JSON.stringify({ token: 'v1' }), { mode: 0o600 });
  const probeLog = join(home, 'codex-probes.log');
  const writeCodexCli = (filePath: string, tag: string) => writeFileSync(filePath, `#!/bin/sh
if [ "$1" = "app-server" ]; then
  while IFS= read -r line; do
    req_id=$(printf '%s' "$line" | /usr/bin/sed -n 's/.*"id":\\([0-9]*\\).*/\\1/p')
    case "$line" in
      *'"method":"initialize"'*) printf '{"id":%s,"result":{}}\\n' "$req_id" ;;
      *'"method":"account/read"'*)
        printf '%s:%s\\n' '${tag}' "\${CUSTOM_TEST_TAG:-}" >> ${JSON.stringify(probeLog)}
        printf '{"id":%s,"result":{"account":{"type":"chatgpt","email":"c@example.test","accountId":"codex-id-1","planType":"pro"}}}\\n' "$req_id"
        ;;
      *'"method":"account/rateLimits/read"'*)
        printf '{"id":%s,"result":{"rateLimits":{}}}\\n' "$req_id"
        ;;
    esac
  done
  exit 0
fi
exit 0
`, { mode: 0o700 });
  const cliA = join(home, 'codex-a');
  const cliB = join(home, 'codex-b');
  writeCodexCli(cliA, 'A');
  writeCodexCli(cliB, 'B');

  const providers = new Providers(
    home,
    () => ({ ...defaultSettings, codexPath: cliA }),
    current => directoryIdentity(current.directory),
  );
  t.after(() => providers.scope.shutdown());
  const readLines = () => existsSync(probeLog) ? readFileSync(probeLog, 'utf8').trim().split('\n').filter(Boolean) : [];

  // readAccount populates cache for cliA.
  const read = await providers.readAccount(codex);
  assert.equal(read.identity.identity, 'codex-id-1');
  const afterRead = readLines().length;
  assert.ok(afterRead >= 1);

  // assertExecutionIdentity with cliA hits cache.
  await providers.assertExecutionIdentity(codex, { binary: cliA });
  assert.equal(readLines().length, afterRead);

  // Request-scoped binary cliB misses cliA's binaryStamp and runs with cliB + request-scoped env.
  await providers.assertExecutionIdentity(codex, { binary: cliB, env: { ...process.env, CUSTOM_TEST_TAG: 'req-b' } });
  const linesAfterB = readLines();
  assert.equal(linesAfterB.length, afterRead + 1);
  assert.equal(linesAfterB.at(-1), 'B:req-b');

  // Pre-aborted signal fails immediately before spawning.
  const aborted = new AbortController();
  aborted.abort(new Error('cancelled'));
  await assert.rejects(
    providers.assertExecutionIdentity(codex, { binary: cliB, bypassCache: true, signal: aborted.signal }),
    /cancelled/,
  );
  assert.equal(readLines().length, linesAfterB.length);
});
