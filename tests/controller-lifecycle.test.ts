import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { writeFileSync } from 'node:fs';
import { Controller, commandSchema } from '../electron/controller';
import { account, readStoredState, temporary } from './helpers';

const host = { openFolder: async () => {}, pickDirectory: async () => null, setLaunchAtLogin: () => {}, copyText: async () => {}, readText: async () => '' };
function gate<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(accept => { resolve = accept; }); return { promise, resolve }; }

test('controller shutdown cancels held onboarding without a late session spawn or config write', async t => {
  const home = temporary(t), c = new Controller(home, join(home, '.swapdesk'), host, () => {}), a = account(home, { email: 'owned@example.test', identity: 'owned@example.test' });
  c.store.state.settings.claudePath = resolve('tests/fixtures/fake-cli.mjs');
  c.store.state.accounts.push(a); c.store.save();
  writeFileSync(join(home, '.claude.json'), '{"hasCompletedOnboarding":true}');
  const path = join(a.directory, '.claude.json'), original = '{"oauthAccount":{"emailAddress":"owned@example.test"}}'; writeFileSync(path, original);
  const identity = gate<{ connected: boolean; subscription: boolean; email: string; identity: string; plan: string }>(), entered = gate<void>(); let starts = 0;
  t.mock.method(c.providers, 'identity', () => { entered.resolve(); return identity.promise; });
  t.mock.method(c.sessions, 'start', async () => { starts++; throw new Error('unexpected spawn'); });
  const start = c.invoke({ type: 'session.start', id: a.id, cwd: home, name: 'held' }); const rejected = assert.rejects(start, /종료/);
  await entered.promise;
  const drain = c.shutdown(); assert.equal(c.shutdown(), drain);
  await assert.rejects(c.invoke({ type: 'account.add', provider: 'codex', name: 'late' }), /종료/);
  identity.resolve({ connected: true, subscription: true, email: a.email!, identity: a.identity!, plan: 'max' });
  await rejected; await drain;
  const { readFileSync } = await import('node:fs'); assert.equal(readFileSync(path, 'utf8'), original); assert.equal(starts, 0);
  assert.equal(readStoredState(c.store.directory).sessions.length, 0); assert.equal(c.childScope.size, 0);
});

test('controller shutdown preserves metadata when a held refresh completes after closing', async t => {
  const home = temporary(t), c = new Controller(home, join(home, '.swapdesk'), host, () => {}), a = account(home, { email: 'before@example.test', identity: 'before@example.test' });
  c.store.state.accounts.push(a); c.store.save(); const before = structuredClone(a), identity = gate<any>(), entered = gate<void>();
  t.mock.method(c.providers, 'identity', () => { entered.resolve(); return identity.promise; });
  const refresh = c.refresh(a, true), rejected = assert.rejects(refresh, /종료/); await entered.promise;
  const drain = c.shutdown(); identity.resolve({ connected: false, subscription: false, email: null, identity: null, plan: null });
  await rejected; await drain; assert.deepEqual(a, before); assert.deepEqual(readStoredState(c.store.directory).accounts[0], before);
});

test('terminal accessibility readback follows the host while the override alone is persisted', async t => {
  const home = temporary(t); let detected = false;
  const c = new Controller(home, join(home, '.swapdesk'), { ...host, terminalAccessibilitySupported: () => detected }, () => {});
  assert.equal(c.snapshot().terminalAccessibilitySupported, false); detected = true; assert.equal(c.snapshot().terminalAccessibilitySupported, true);
  t.mock.method(c, 'init', async () => {});
  await c.invoke({ type: 'settings.update', settings: { terminalScreenReaderMode: 'on' } });
  assert.equal(readStoredState(c.store.directory).settings.terminalScreenReaderMode, 'on');
  assert.equal('terminalAccessibilitySupported' in readStoredState(c.store.directory), false);
  assert.equal(commandSchema.safeParse({ type: 'settings.update', settings: { terminalScreenReaderMode: 'yes' } }).success, false);
  assert.equal(commandSchema.safeParse({ type: 'settings.update', settings: { terminalAccessibilitySupported: true } }).success, false);
  await c.shutdown();
});
