import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { createServer } from 'node:http';
import { Controller } from '../electron/controller';
import { Providers } from '../electron/providers';
import { emptyState } from '../electron/store';
import { UsageRateLimitedError, rateLimitedUsage } from '../electron/usage-rate-limit';
import { blankUsage } from '../electron/domain';
import { usageStatus, visibleUsageWindows } from '../shared/usage-status';
import { account, temporary, profileGuard, readStoredState } from './helpers';

const host = { openFolder: async () => {}, pickDirectory: async () => null, setLaunchAtLogin: () => {}, copyText: async () => {}, readText: async () => '' };

test('usage retry respects server seconds and dates, increases waiting and handles invalid headers', () => {
  const now = Date.parse('2026-09-28T01:00:00Z'), usage = blankUsage();
  for (const [index, minutes] of [10, 20, 40, 60, 60].entries()) {
    usage.rateLimitCount = index;
    const result = rateLimitedUsage(usage, new Headers(), now, 0);
    assert.equal(result.retryAt, now + minutes * 60000); assert.equal(result.count, index + 1);
  }
  delete usage.rateLimitCount;
  assert.equal(rateLimitedUsage(usage, new Headers({ 'retry-after': '7200' }), now, 0).retryAt, now + 7200000);
  assert.equal(rateLimitedUsage(usage, new Headers({ date: 'Mon, 28 Sep 2026 00:00:00 GMT', 'retry-after': 'Mon, 28 Sep 2026 02:00:00 GMT' }), now, 0).retryAt, now + 7200000);
  for (const value of ['garbage', '-1', 'Infinity', '0']) assert.equal(rateLimitedUsage(usage, new Headers({ 'retry-after': value }), now, 0).retryAt, now + 600000);
  assert.equal(rateLimitedUsage(usage, new Headers(), now, 0.5).retryAt, now + 630000);
});

test('429 cooldown persists across manual refresh and restart, suppresses requests and recovers with fresh usage', async t => {
  const root = temporary(t), directory = join(root, '.swapdesk'); let requests = 0, status = 429;
  const server = createServer((_request, response) => {
    requests++;
    if (status !== 200) { response.writeHead(status, { 'retry-after': '1200' }); response.end('{}'); }
    else { response.setHeader('content-type', 'application/json'); response.end(JSON.stringify({ five_hour: { utilization: 14, resets_at: new Date(Date.now() + 3600000).toISOString() } })); }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  const address = server.address() as { port: number }, fetch = globalThis.fetch;
  const usageFetch = (url: string, options: RequestInit) => { assert.equal(url, 'https://api.anthropic.com/api/oauth/usage'); return fetch(`http://127.0.0.1:${address.port}/usage`, options); };
  const make = () => {
    const controller = new Controller(root, directory, host, () => {});
    t.mock.method(controller.providers, 'usageFetch', usageFetch);
    controller.store.state.settings.claudeUsageEnabled = true;
    controller.store.state.settings.claudePath = resolve('tests/fixtures/fake-cli.mjs');
    controller.providers.identity = async () => ({ connected: true, subscription: true, email: 'fixture@example.test', identity: 'fixture@example.test', plan: 'max' });
    (controller.providers as any).claudeToken = async () => ({ accessToken: 'fixture-token', expiresAt: Date.now() + 3600000, refreshable: true });
    return controller;
  };
  let c = make(), a = account(root, { email: 'fixture@example.test', identity: 'fixture@example.test' }); c.store.state.accounts.push(a);
  a.usage.updatedAt = Date.now(); a.usage.windows = [{ key: 'five_hour', label: '5시간', usedPercent: 1, resetsAt: Date.now() + 3600000 }];
  const before = Date.now(); await c.refresh(a);
  assert.equal(requests, 1); assert.ok(a.usage.retryAt! >= before + 1200000); assert.equal(a.usage.rateLimitCount, 1);
  assert.equal(a.auth, 'connected'); assert.equal(usageStatus(a), 'rate-limited'); assert.deepEqual(visibleUsageWindows(a), []);
  const retryAt = a.usage.retryAt;
  await c.invoke({ type: 'account.refresh', id: a.id }); await c.refreshAll();
  assert.equal(requests, 1); assert.equal(a.usage.retryAt, retryAt);
  await c.shutdown(); c = make(); a = c.account(a.id); await c.refreshAll();
  await assert.rejects(c.refresh(a, true), UsageRateLimitedError);
  assert.equal(requests, 1); assert.equal(a.usage.retryAt, retryAt);
  a.usage.retryAt = Date.now() - 1; await c.refresh(a); assert.equal(requests, 2); assert.equal(a.usage.rateLimitCount, 2);
  status = 200; a.usage.retryAt = Date.now() - 1; const recovered = await c.refreshAll();
  assert.equal(requests, 3, JSON.stringify(recovered)); assert.equal(a.usage.retryAt, undefined); assert.equal(a.usage.rateLimitCount, undefined);
  assert.equal(usageStatus(a), 'ready'); assert.equal(visibleUsageWindows(a)[0].usedPercent, 14);
  assert.equal(readStoredState(directory).accounts[0].usage.retryAt, undefined);
  status = 401; await c.refresh(a); assert.equal(requests, 4); assert.equal(a.usage.retryAt, undefined);
  assert.equal(usageStatus(a), 'failed'); assert.match(a.usage.error!, /인증|만료/);
  await c.shutdown();
});

test('overlapping usage reads share one request while other accounts remain independent', async t => {
  const root = temporary(t), a = account(root, {identity: 'owned-a'}), b = account(root, {identity: 'owned-b'}), settings = emptyState().settings;
  settings.claudeUsageEnabled = true;
  const providers = new Providers(root, () => settings, profileGuard(root, root, () => [a])); (providers as any).claudeToken = async () => ({ accessToken: 'fixture-token', expiresAt: Date.now() + 3600000, refreshable: true });
  providers.identity = async a => ({ connected: true, subscription: true, email: null, identity: a.identity, plan: 'max' });
  let calls = 0;
  t.mock.method(providers, 'usageFetch', async () => { calls++; await new Promise(resolve => setTimeout(resolve, 10)); return new Response('{}', { status: 429 }); });
  const results = await Promise.allSettled([providers.usage(a), providers.usage(a), providers.usage(b)]);
  assert.equal(calls, 2); for (const result of results) { assert.equal(result.status, 'rejected'); if (result.status === 'rejected') assert.ok(result.reason instanceof UsageRateLimitedError); }
  const first = results[0] as PromiseRejectedResult; a.usage.retryAt = first.reason.retryAt;
  await assert.rejects(providers.usage(a), UsageRateLimitedError); assert.equal(calls, 2);
});

test('a transient binding failure after 429 suppresses repeat traffic without persisting an unverified limit', async t => {
  t.after(() => c.shutdown());
  const root = temporary(t), a = account(root, { identity: 'verified' }), c = new Controller(root, join(root, '.swapdesk'), host, () => {});
  c.store.state.settings.claudeUsageEnabled = true; c.store.state.settings.claudePath = resolve('tests/fixtures/fake-cli.mjs');
  c.store.commit({ accounts: [a] });
  let requests = 0, identities = 0, expiresAt = Date.now() + 3600000;
  Object.assign(c.providers, { claudeCredentialReader: async () => ({ accessToken: 'fixture', expiresAt, refreshable: false }) });
  c.providers.identity = async () => {
    if (++identities === 2) throw new Error('temporary readback failure');
    return { connected: true, subscription: true, identity: a.identity, email: null, plan: 'max' };
  };
  t.mock.method(c.providers, 'usageFetch', async () => {
    requests++;
    return new Response('{}', { status: 429, headers: { 'retry-after': '3600' } });
  });
  await assert.rejects(c.refresh(a, true), /temporary readback/);
  assert.equal(a.usage.retryAt, undefined);
  await assert.rejects(c.refresh(a, true), error => error instanceof UsageRateLimitedError && !error.verified && error.retryAt > Date.now() + 3500000);
  assert.equal(requests, 1); assert.equal(identities, 3);
  assert.equal(readStoredState(c.store.directory).accounts[0].usage.retryAt, undefined);
  expiresAt += 3600000;
  await assert.rejects(c.refresh(a, true), error => error instanceof UsageRateLimitedError && error.verified);
  assert.equal(requests, 2); assert.ok(a.usage.retryAt);
});

test('disabled Claude checks skip usage, failed samples and kickoff even when disabled mid-read', async t => {
  t.after(() => c.shutdown());
  const root = temporary(t), a = account(root, { identity: 'owned' }), c = new Controller(root, join(root, '.swapdesk'), host, () => {});
  c.store.state.settings.claudePath = resolve('tests/fixtures/fake-cli.mjs');
  c.store.commit({ accounts: [a] });
  const original = structuredClone(a.schedule), settings = (claudeUsageEnabled: boolean) => c.invoke({ type: 'settings.update', settings: { claudeUsageEnabled } });
  let reads = 0, samples = 0, requests = 0, sends = 0, identities = 0;
  let release!: () => void, enter!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; }), entered = new Promise<void>(resolve => { enter = resolve; });
  c.providers.identity = async () => { identities++; return { connected: true, subscription: true, identity: 'owned', email: null, plan: 'max' }; };
  t.mock.method(c.analytics, 'sample', () => { samples++; });
  Object.assign(c.providers, { claudeCredentialReader: async () => {
    reads++; enter(); await gate;
    return { accessToken: 'fixture', expiresAt: null, refreshable: false };
  } });
  t.mock.method(c.providers, 'usageFetch', async () => {
    requests++;
    return new Response(JSON.stringify({ five_hour: { utilization: sends ? 1 : 0, resets_at: new Date(Date.now() + 3600000).toISOString() } }));
  });
  t.mock.method(c.providers, 'kickoff', async () => { sends++; });
  const writes = t.mock.method(c.store, 'commitAccount');
  for (let i = 0; i < 2; i++) assert.equal((await c.refreshAll()).results[0].status, 'success');
  assert.equal(writes.mock.callCount(), 0); writes.mock.restore();
  await c.scheduler.tick();
  assert.equal(identities, 2); assert.equal(reads, 0); assert.equal(samples, 0);
  assert.equal(a.usage.error, undefined); assert.deepEqual(a.schedule, original);
  await settings(true);
  const attempt = c.scheduler.tick(); await entered;
  try { await settings(false); } finally { release(); }
  await attempt;
  assert.equal(requests, 0); assert.equal(samples, 0); assert.equal(sends, 0); assert.deepEqual(a.schedule, original);
  await assert.rejects(c.invoke({ type: 'schedule.run', id: a.id }), /사용량 조회/);
  await settings(true); await c.scheduler.tick();
  assert.equal(sends, 1); assert.equal(requests, 2); assert.equal(a.schedule.state, 'scheduled');
});
