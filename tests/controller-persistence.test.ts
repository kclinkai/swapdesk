import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fstatSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { Controller } from '../electron/controller';
import { StatePublicationError, type StateFileOperations } from '../electron/state-file';
import type { ManagedSession, Snapshot } from '../shared/types';
import { account, readStoredState } from './helpers';

const host = { openFolder: async () => {}, pickDirectory: async () => null, setLaunchAtLogin() {}, copyText: async () => {}, readText: async () => '' };

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'swapdesk-save-test-'));
  const updates: Snapshot[] = [];
  const c = new Controller(home, join(home, '.swapdesk'), host, event => { if (event.type === 'state') updates.push(event.snapshot); });
  t.after(async () => { await c.shutdown(); rmSync(home, { recursive: true, force: true }); });
  const a = account(home, { identity: 'example', email: 'test@example.invalid' });
  Object.assign(a.schedule, { enabled: false, state: 'off', nextRunAt: null });
  const reads = t.mock.method(c.providers, 'identity', async () => ({ connected: true, subscription: true, email: a.email, identity: a.identity, plan: a.plan }));
  t.mock.method(c.providers, 'usage', async () => ({ ...a.usage, updatedAt: Date.now() }));
  return { c, a, reads, updates };
}

for (const constant of [false, true]) test(`login confirmation when publication fails ${constant ? 'persistently' : 'once'}`, async t => {
  const { c, a, reads } = fixture(t);
  Object.assign(a, { identity: null, email: null, subscription: false, auth: 'unknown' });
  reads.mock.mockImplementation(async () => ({ connected: true, subscription: true, email: 'auth@example.invalid', identity: 'confirmed', plan: 'max' }));
  const session: ManagedSession = { id: randomUUID(), accountId: a.id, name: 'Login', provider: a.provider, cwd: a.directory, kind: 'login', state: 'stopped', nativeId: null, transcript: null, startedAt: Date.now(), loginState: 'checking' };
  c.store.commit({ accounts: [a], sessions: [session] });
  const commit = c.store.commit.bind(c.store);
  let attempts = 0;
  t.mock.method(c.store, 'commit', (patch: Parameters<typeof commit>[0], apply?: Parameters<typeof commit>[1]) => {
    if (patch.sessions?.[0].loginState === 'complete' && (++attempts === 1 || constant))
      throw new StatePublicationError('not-published', new Error('fixture failed to publish'));
    return commit(patch, apply);
  });
  if (constant) await assert.rejects(c.finishLogin(session), StatePublicationError);
  else await c.finishLogin(session);
  const saved = readStoredState(c.dataDirectory);
  assert.equal(attempts, 2);
  assert.equal(reads.mock.callCount(), 1);
  assert.equal(saved.accounts[0].auth, 'connected');
  assert.equal(session.loginState, constant ? 'checking' : 'complete');
  assert.equal(saved.sessions[0].loginState, session.loginState);
  assert.equal(saved.active.claude, constant ? undefined : a.id);
  assert.equal(saved.activities.filter(item => item.title === '로그인을 완료했습니다.').length, constant ? 0 : 1);
  assert.ok(!saved.activities.some(item => item.title === '로그인 연결을 확인하지 못했습니다.'));
  if (constant) assert.match(session.error!, /저장/);
});

for (const publication of ['not-published', 'publication-unknown'] as const) test(`login storage faults reach subscribers even when history cleanup fails or is blocked: ${publication}`, async t => {
  const { c, a, reads, updates } = fixture(t);
  const login: ManagedSession = { id: randomUUID(), accountId: a.id, name: 'Login', provider: a.provider, cwd: a.directory, kind: 'login', state: 'stopped', nativeId: null, transcript: null, startedAt: 100, loginState: 'checking' };
  const previous = Array.from({ length: 21 }, (_, index) => ({ ...login, id: randomUUID(), startedAt: index, loginState: 'complete' as const }));
  c.store.commit({ accounts: [a], sessions: [...previous, login] });
  const io = (c.store as unknown as { writer: { io: StateFileOperations } }).writer.io;
  const { fsyncSync, readSync } = io;
  let failures = 0;
  io.fsyncSync = fd => {
    if (publication === 'publication-unknown') {
      if (!fstatSync(fd).isDirectory()) return fsyncSync(fd);
      io.readSync = () => { throw new Error('controlled readback failure'); };
    }
    failures++;
    throw new Error('controlled sync failure');
  };
  try {
    await assert.rejects(Promise.all([c.finishLogin(login), c.finishLogin(login)]), { publication });
  } finally { io.fsyncSync = fsyncSync; io.readSync = readSync; }
  await nextTurn();
  assert.equal(reads.mock.callCount(), 1);
  assert.equal(failures, publication === 'not-published' ? 3 : 1);
  assert.equal(c.store.writable, publication === 'not-published');
  const saved = readStoredState(c.dataDirectory);
  assert.equal(saved.sessions.length, 22);
  assert.equal(saved.sessions.at(-1)?.loginState, publication === 'not-published' ? 'checking' : 'complete');
  const view = updates.at(-1);
  assert.ok(view);
  const pending = view.sessions.find(session => session.id === login.id);
  assert.equal(pending?.loginState, 'checking');
  assert.match(pending.error ?? '', /저장.*다시 시작/);
  assert.equal(view.storageError, c.store.storageError);
  if (!c.store.writable) assert.equal(pending.error, c.store.storageError);
});

test('single-account refresh publishes the usage update once', async t => {
  const { c, a } = fixture(t);
  c.store.commit({ accounts: [a] });
  const writes = t.mock.method(c.store, 'commit');
  await c.invoke({ type: 'account.refresh', id: a.id });
  assert.equal(writes.mock.callCount(), 1);
  assert.ok(readStoredState(c.dataDirectory).accounts[0].usage.updatedAt);
});

test('a lasting background failure is recorded once and again only after it recovers', async t => {
  const { c } = fixture(t);
  let failure: Error | undefined = new Error('account folder changed');
  t.mock.method(c.sessions, 'poll', async () => { if (failure) throw failure; });
  const records = () => readStoredState(c.dataDirectory).activities.map(item => [item.level, item.detail]);
  await c.pollSessions(); await c.pollSessions(); await c.pollSessions();
  assert.deepEqual(records(), [['error', 'account folder changed']]);
  failure = undefined; await c.pollSessions();
  failure = new Error('account folder changed'); await c.pollSessions(); await c.pollSessions();
  assert.equal(records().length, 2);
  failure = new Error('worker stopped', { cause: new Error('out of memory') }); await c.pollSessions();
  assert.deepEqual(records()[0], ['error', 'worker stopped\nout of memory']);
});

// The app ticks every 15 seconds, while cleanup itself runs at most once a minute.
test('automatic cleanup that cannot read its settings leaves one record instead of one every minute', async t => {
  const { c } = fixture(t);
  let clock = Date.now(); t.mock.method(Date, 'now', () => clock);
  writeFileSync(join(c.dataDirectory, 'codex-storage.json'), '{', { mode: 0o600 });
  for (let tick = 0; tick < 40; tick++) { await c.cleanupTick(); clock += 15_000; }
  const records = readStoredState(c.dataDirectory).activities;
  assert.equal(records.length, 1);
  assert.match(records[0].detail!, /대화 정리 설정을 읽을 수 없어/);
});

test('a refresh that cannot save usage warns on screen until something is saved again', async t => {
  const { c, a, updates } = fixture(t);
  c.store.commit({ accounts: [a] });
  const io = (c.store as unknown as { writer: { io: StateFileOperations } }).writer.io, { fsyncSync } = io;
  io.fsyncSync = () => { throw Object.assign(new Error('ENOSPC: no space left on device, fsync'), { code: 'ENOSPC' }); };
  try { await c.refreshAll('startup'); } finally { io.fsyncSync = fsyncSync; }
  await nextTurn();
  assert.match(updates.at(-1)!.storageError ?? '', /이전 사용량을 표시합니다.*\(디스크에 남은 공간이 없습니다\. 공간을 확보한 뒤 다시 시도하세요\.\)$/);
  assert.equal(c.store.writable, true);
  await c.refreshAll(); await nextTurn();
  assert.equal(updates.at(-1)!.storageError, undefined);
  assert.ok(readStoredState(c.dataDirectory).accounts[0].usage.updatedAt);
});
