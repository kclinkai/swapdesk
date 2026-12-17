import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { homedir, userInfo } from 'node:os';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { Controller } from '../electron/controller';
import { readClaudeCredential, initializeClaudeAuth, ClaudeCredentialReadError } from '../electron/claude-auth';
import { directoryIdentity } from '../electron/file-publication';
import { usageStatus } from '../shared/usage-status';
import { account, temporary, fixtureClaudeCredentialReader } from './helpers';

const host = { openFolder: async () => {}, pickDirectory: async () => null, setLaunchAtLogin: () => {}, copyText: async () => {}, readText: async () => '' };

test('Claude credential reads distinguish absent storage from unavailable storage and retain the file fallback', { skip: process.platform !== 'darwin' }, async t => {
  const root = temporary(t), a = account(root), guard = () => directoryIdentity(a.directory);
  const kind = (expected: string) => (error: unknown) => error instanceof ClaudeCredentialReadError && error.kind === expected;
  for (const code of [36, 1]) await assert.rejects(readClaudeCredential(a, guard, undefined, async () => ({ stdout: '', stderr: '', code })), kind('unavailable'));
  await assert.rejects(readClaudeCredential(a, guard, undefined, async () => { throw new Error('temporary failure'); }), kind('unavailable'));
  for (const stdout of ['{', 'null', 'false', '0', '"credential"', '[]']) await assert.rejects(readClaudeCredential(a, guard, undefined, async () => ({ stdout, stderr: '', code: 0 })), kind('unavailable'));
  const bytes = JSON.stringify({ claudeAiOauth: { accessToken: 'fixture-owned-token', expiresAt: Date.now() + 60000 } });
  writeFileSync(join(a.directory, '.credentials.json'), bytes);
  assert.equal((await readClaudeCredential(a, guard, undefined, async () => ({ stdout: '', stderr: '', code: 36 }))).accessToken, 'fixture-owned-token');
  assert.equal(readFileSync(join(a.directory, '.credentials.json'), 'utf8'), bytes);
  for (const contents of ['null', 'false', '0', '"credential"', '[]']) {
    writeFileSync(join(a.directory, '.credentials.json'), contents);
    await assert.rejects(readClaudeCredential(a, guard, undefined, async () => ({ stdout: '', stderr: '', code: 44 })), kind('unavailable'));
  }
  writeFileSync(join(a.directory, '.credentials.json'), Buffer.from([0xff]));
  await assert.rejects(readClaudeCredential(a, guard, undefined, async () => ({ stdout: '', stderr: '', code: 44 })), kind('unavailable'));
});

test('Claude credential absence is corroborated against configured user Keychains without reading more secrets', { skip: process.platform !== 'darwin' }, async t => {
  const root = temporary(t), a = account(root), guard = () => directoryIdentity(a.directory);
  const login = join(root, 'login.keychain-db'), custom = join(root, 'custom keychain-db');
  let calls: string[][] = [];
  const reader = (metadataCode: number): Parameters<typeof readClaudeCredential>[3] => async (binary, args) => {
    assert.equal(binary, '/usr/bin/security'); calls.push([...args]);
    if (args[0] === 'list-keychains') {
      assert.deepEqual(args, ['list-keychains', '-d', 'user']);
      return { code: 0, stderr: '', stdout: `    ${JSON.stringify(custom)}\n    ${JSON.stringify(login)}\n` };
    }
    if (args[0] === 'default-keychain') {
      assert.deepEqual(args, ['default-keychain', '-d', 'user']);
      return { code: 0, stderr: '', stdout: `${JSON.stringify(login)}\n` };
    }
    if (args.at(-1) === '-w') return { code: 44, stderr: '', stdout: '' };
    assert.deepEqual(args, [...calls[0].slice(0, -1), custom, login]);
    return { code: metadataCode, stderr: '', stdout: '' };
  };
  for (const metadataCode of [0, 36, 44]) {
    calls = [];
    await assert.rejects(readClaudeCredential(a, guard, undefined, reader(metadataCode)), (error: unknown) => error instanceof ClaudeCredentialReadError && error.kind === (metadataCode === 44 ? 'absent' : 'unavailable'));
    assert.equal(calls.length, 4); assert.equal(calls.filter(args => args.includes('-w')).length, 1);
  }
  const file = join(a.directory, '.credentials.json'), bytes = JSON.stringify({ claudeAiOauth: { accessToken: 'fixture-file-fallback' } });
  writeFileSync(file, bytes);
  for (const metadataCode of [0, 44]) {
    calls = [];
    assert.equal((await readClaudeCredential(a, guard, undefined, reader(metadataCode))).accessToken, 'fixture-file-fallback');
    assert.equal(readFileSync(file, 'utf8'), bytes);
  }
});

test('Claude credential absence stays unavailable when the configured Keychain search cannot be confirmed', { skip: process.platform !== 'darwin' }, async t => {
  const root = temporary(t), a = account(root), guard = () => directoryIdentity(a.directory);
  for (const result of [
    { code: 36, stdout: '' },
    { code: 0, stdout: '' },
    { code: 0, stdout: '"relative.keychain-db"' },
    { code: 0, stdout: 'unparseable' },
    { code: 0, stdout: Array.from({ length: 33 }, (_, i) => JSON.stringify(join(root, `${i}.keychain-db`))).join('\n') },
  ]) {
    await assert.rejects(readClaudeCredential(a, guard, undefined, async (_binary, args) => {
      if (args[0] === 'find-generic-password') {
        assert.equal(args.at(-1), '-w');
        return { code: 44, stdout: '', stderr: '' };
      }
      return { ...result, stderr: '' };
    }), (error: unknown) => error instanceof ClaudeCredentialReadError && error.kind === 'unavailable');
  }
});

test('Claude Keychain lookup uses the CLI account and NFC profile namespace', { skip: process.platform !== 'darwin' }, async t => {
  const root = temporary(t), a = account(root);
  a.directory = join(root, 'cafe\u0301'); mkdirSync(a.directory);
  const username = process.env.USER || userInfo().username;
  const service = `Claude Code-credentials-${createHash('sha256').update(a.directory.normalize('NFC')).digest('hex').slice(0, 8)}`;
  const credential = await readClaudeCredential(a, () => directoryIdentity(a.directory), undefined, async (binary, args) => {
    assert.equal(binary, '/usr/bin/security');
    assert.deepEqual(args, ['find-generic-password', '-a', /^[a-zA-Z0-9._-]+$/.test(username) ? username : 'claude-code-user', '-s', service, '-w']);
    return { code: 0, stderr: '', stdout: JSON.stringify({ claudeAiOauth: { accessToken: 'fixture-owned-token' } }) };
  });
  assert.equal(credential.accessToken, 'fixture-owned-token');
});

test('Claude cleared OAuth credentials require login while partial or inaccessible credentials stay unavailable', { skip: process.platform !== 'darwin' }, async t => {
  const root = temporary(t), a = account(root), guard = () => directoryIdentity(a.directory);
  const cleared = { accessToken: '', refreshToken: '', expiresAt: 0, refreshTokenExpiresAt: Date.now() - 60000, scopes: ['user:profile'], subscriptionType: 'max' };
  for (const oauth of [cleared, { ...cleared, refreshToken: 'fixture-refresh' }, { ...cleared, expiresAt: null }, { ...cleared, accessToken: null }]) {
    const bytes = JSON.stringify({ claudeAiOauth: oauth });
    await assert.rejects(readClaudeCredential(a, guard, undefined, async () => ({ stdout: bytes, stderr: '', code: 0 })), (error: unknown) => error instanceof ClaudeCredentialReadError && error.kind === (oauth === cleared ? 'absent' : 'unavailable'));
  }
  const file = join(a.directory, '.credentials.json'), bytes = JSON.stringify({ claudeAiOauth: cleared });
  writeFileSync(file, bytes);
  await assert.rejects(readClaudeCredential(a, guard, undefined, async () => ({ stdout: '', stderr: '', code: 36 })), (error: unknown) => error instanceof ClaudeCredentialReadError && error.kind === 'unavailable');
  assert.equal(readFileSync(file, 'utf8'), bytes);
});

function setup(t: TestContext) {
  t.after(() => c.shutdown());
  const root = temporary(t), c = new Controller(root, join(root, '.swapdesk'), host, () => {}), a = account(root), other = account(root);
  Object.assign(c.providers, { claudeCredentialReader: fixtureClaudeCredentialReader });
  c.store.state.settings.claudeUsageEnabled = true; c.store.state.settings.claudePath = resolve('tests/fixtures/fake-cli.mjs');
  c.store.state.accounts.push(a, other); c.store.state.active.claude = other.id;
  const file = join(a.directory, '.credentials.json');
  writeFileSync(join(a.directory, '.fixture-auth.json'), '{}');
  writeFileSync(join(other.directory, '.credentials.json'), 'other account sentinel');
  const writeCredential = (expiresAt: number | null, refreshable = true) => writeFileSync(file, JSON.stringify({ extra: 'preserve', claudeAiOauth: { accessToken: 'fixture-expired-access', ...(refreshable ? { refreshToken: 'fixture-refresh' } : {}), expiresAt } }), { mode: 0o600 });
  writeCredential(Date.now() - 60000);
  const initializations = () => { const path = join(a.directory, '.fixture-auth-initializations.jsonl'); return existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []; };
  return { root, c, a, other, file, writeCredential, initializations };
}

test('usage refresh renews an expired non-selected profile without opening a conversation, including legacy 429 waits', async t => {
  const { c, a, other, file, initializations } = setup(t); let calls = 0;
  const server = createServer((request, response) => {
    calls++;
    assert.equal(request.headers.authorization, 'Bearer fixture-refreshed-access');
    response.setHeader('content-type', 'application/json'); response.end(JSON.stringify({ five_hour: { utilization: 14, resets_at: new Date(Date.now() + 3600000).toISOString() } }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  const fetch = globalThis.fetch, address = server.address() as { port: number };
  t.mock.method(c.providers, 'usageFetch', (url: string, options: RequestInit) => { assert.equal(url, 'https://api.anthropic.com/api/oauth/usage'); return fetch(`http://127.0.0.1:${address.port}`, options); });
  Object.assign(a.usage, { error: 'HTTP 429', retryAt: Date.now() + 3600000, rateLimitCount: 3 }); c.store.save();
  await c.invoke({ type: 'account.refresh', id: a.id });
  assert.equal(usageStatus(a), 'ready'); assert.equal(a.usage.windows[0].usedPercent, 14); assert.equal(a.usage.retryAt, undefined);
  assert.equal(calls, 1); assert.equal(c.store.state.active.claude, other.id); assert.equal(c.store.state.sessions.length, 0);
  assert.equal(readFileSync(join(other.directory, '.credentials.json'), 'utf8'), 'other account sentinel');
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).extra, 'preserve');
  const [invocation] = initializations(); assert.equal(initializations().length, 1);
  assert.deepEqual(invocation.input, [{ type: 'control_request', request_id: invocation.input[0].request_id, request: { subtype: 'initialize' } }]);
  assert.ok(invocation.args.includes('--no-session-persistence')); assert.ok(invocation.args.includes('--safe-mode'));
  assert.equal(invocation.args[invocation.args.indexOf('--tools') + 1], '');
  assert.deepEqual(JSON.parse(invocation.args[invocation.args.indexOf('--mcp-config') + 1]), { mcpServers: {} });
  assert.equal(invocation.args[invocation.args.indexOf('--setting-sources') + 1], '');
  assert.deepEqual(JSON.parse(invocation.args[invocation.args.indexOf('--settings') + 1]), { disableAllHooks: true });
  assert.equal(existsSync(invocation.cwd), false); assert.equal(existsSync(join(a.directory, 'sessions')), false);
  assert.doesNotMatch(readFileSync(c.store.file, 'utf8'), /fixture-(?:expired|refreshed|refresh)/);
  await c.invoke({ type: 'account.refresh', id: a.id }); assert.equal(calls, 2); assert.equal(initializations().length, 1);
});

test('a valid-token 429 still waits, but a later expired token is renewed before the deadline', async t => {
  const { c, a, writeCredential, initializations } = setup(t); let calls = 0, status = 429;
  writeCredential(Date.now() + 3600000);
  t.mock.method(c.providers, 'usageFetch', async () => { calls++; return new Response(status === 200 ? '{"five_hour":{"utilization":12,"resets_at":null}}' : '{}', { status, headers: { 'retry-after': '7200' } }); });
  await c.refresh(a); assert.equal(calls, 1); assert.equal(initializations().length, 0); assert.ok(a.usage.rateLimitTokenExpiresAt! > Date.now());
  await c.refresh(a); assert.equal(calls, 1); assert.equal(initializations().length, 0);
  writeCredential(Date.now() - 1000); status = 200;
  await c.refresh(a); assert.equal(calls, 2); assert.equal(initializations().length, 1); assert.equal(usageStatus(a), 'ready');
  assert.equal(a.usage.rateLimitTokenExpiresAt, undefined);
});

test('external CLI credential renewal releases an expired-token wait across app restart', async t => {
  const { c, a, root, writeCredential, initializations } = setup(t); let calls = 0;
  Object.assign(a.usage, { error: 'HTTP 429', retryAt: Date.now() + 3600000, rateLimitCount: 2, rateLimitTokenExpiresAt: Date.now() - 1000 }); c.store.save();
  writeCredential(Date.now() + 3600000);
  await c.shutdown();
  const restarted = new Controller(root, c.store.directory, host, () => {});
  Object.assign(restarted.providers, { claudeCredentialReader: fixtureClaudeCredentialReader });
  t.mock.method(restarted.providers, 'usageFetch', async () => { calls++; return new Response('{"five_hour":{"utilization":12,"resets_at":null}}'); });
  await restarted.invoke({ type: 'account.refresh', id: a.id });
  await restarted.shutdown();
  assert.equal(calls, 1); assert.equal(initializations().length, 0); assert.equal(usageStatus(restarted.account(a.id)), 'ready');
});

test('failed initialization or unchanged expiry never sends the expired token to usage', async t => {
  for (const mode of ['unchanged', 'failure']) {
    const { c, a, file, initializations } = setup(t); let calls = 0;
    writeFileSync(join(a.directory, '.fixture-auth-mode'), mode); const before = readFileSync(file, 'utf8');
    t.mock.method(c.providers, 'usageFetch', async () => { calls++; throw new Error('must not fetch'); });
    Object.assign(a.usage, { error: 'HTTP 429', retryAt: Date.now() + 3600000, rateLimitCount: 2 });
    await c.refresh(a);
    assert.equal(calls, 0); assert.equal(initializations().length, 1); assert.equal(readFileSync(file, 'utf8'), before);
    assert.equal(usageStatus(a), 'failed'); assert.equal(a.usage.retryAt, undefined); assert.match(a.usage.error!, /Claude 인증/);
    assert.equal(existsSync(initializations()[0].cwd), false);
  }
});

test('expired credentials without refresh grant require login; undated credentials are not forcibly renewed', async t => {
  const { c, a, writeCredential, initializations } = setup(t); let calls = 0;
  t.mock.method(c.providers, 'usageFetch', async () => { calls++; return new Response('{"five_hour":{"utilization":12,"resets_at":null}}'); });
  writeCredential(Date.now() - 1000, false); await c.refresh(a);
  assert.equal(calls, 0); assert.equal(initializations().length, 0); assert.match(a.usage.error!, /다시 로그인/);
  writeCredential(null, false); assert.equal((await fixtureClaudeCredentialReader(a, c.providers.verify)).expiresAt, null);
  await c.refresh(a); assert.equal(calls, 1); assert.equal(initializations().length, 0); assert.equal(usageStatus(a), 'ready');
});

test('concurrent usage callers share one native refresh and one request', async t => {
  const { c, a, initializations } = setup(t); let calls = 0;
  t.mock.method(c.providers, 'usageFetch', async () => { calls++; return new Response('{"five_hour":{"utilization":12,"resets_at":null}}'); });
  a.identity = (await c.providers.identity(a)).identity;
  await Promise.all([c.providers.usage(a), c.providers.usage(a), c.providers.usage(a)]);
  assert.equal(calls, 1); assert.equal(initializations().length, 1);
});

 test('native renewal refuses the linked default profile before starting any CLI', async t => {
  const root = temporary(t), a = account(root);
  a.directory = join(homedir(), '.claude');
  let verified = false;
  await assert.rejects(initializeClaudeAuth(a, '/must-not-run', root, () => { verified = true; return directoryIdentity(root); }), /기본 Claude 인증/);
  assert.equal(verified, true);
 });
