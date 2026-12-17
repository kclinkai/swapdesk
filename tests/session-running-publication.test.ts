import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Controller } from '../electron/controller';
import type { StateFileOperations } from '../electron/state-file';
import type { ManagedSession, Snapshot } from '../shared/types';
import { account, readStoredState } from './helpers';

const host = { openFolder: async () => {}, pickDirectory: async () => null, setLaunchAtLogin() {}, copyText: async () => {}, readText: async () => '' };
const gate = () => {
  let open!: () => void;
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { open, wait };
};

async function waitFor(check: () => boolean) {
  const deadline = performance.now() + 5000;
  while (!check()) { assert.ok(performance.now() < deadline, 'timed out waiting for fixture'); await delay(10); }
}

async function heldRestart(t: TestContext, failure?: 'file' | 'directory') {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'swapdesk-running-')));
  const c = new Controller(home, join(home, '.swapdesk'), host, () => {});
  const entered = gate(), release = gate();
  t.after(async () => {
    release.open();
    try { await c.shutdown(); }
    finally { rmSync(home, { recursive: true, force: true }); }
  });
  const a = account(home, { provider: 'codex' }), other = account(home, { provider: 'codex' });
  a.identity = basename(a.directory) + '@example.test';
  writeFileSync(join(a.directory, '.fixture-auth.json'), '{}');
  const nativeId = randomUUID(), executionId = randomUUID(), originator = 'Codex SwapDesk ' + executionId;
  const transcript = join(a.directory, 'sessions', 'rollout-' + nativeId + '.jsonl');
  mkdirSync(join(a.directory, 'sessions'));
  writeFileSync(transcript, JSON.stringify({ type: 'session_meta', payload: { id: nativeId, cwd: home, source: 'cli', originator } }) + '\n');
  const session: ManagedSession = { id: randomUUID(), kind: 'work', provider: 'codex', accountId: a.id, name: 'Fixture', cwd: home, nativeId, transcript,
    state: 'stopped', startedAt: Date.now() - 10000, codexBinding: { version: 1, executionId, originator, status: 'verified' } };
  c.store.state.settings.codexPath = c.store.state.settings.claudePath = resolve('tests/fixtures/fake-cli.mjs');
  c.store.commit({ accounts: [a, other], sessions: [session] });
  await c.invoke({ type: 'cli.refresh' });
  const io = (c.store as unknown as { writer: { io: StateFileOperations } }).writer.io;
  const sync = io.fsync, syncNow = io.fsyncSync, { id } = session;
  let held = true, settled = false;
  if (failure === 'directory') {
    let fail = true;
    t.mock.method(io, 'fsyncSync', (fd: number) => {
      if (!held && fail && fstatSync(fd).isDirectory()) { fail = false; throw new Error('directory sync failed'); }
      syncNow(fd);
    });
  }
  t.mock.method(io, 'fsync', async (fd: number) => {
    if (held) {
      held = false;
      assert.ok(fstatSync(fd).isFile());
      entered.open(); await release.wait;
      if (failure === 'file') throw new Error('file sync failed');
    }
    await sync(fd);
  });
  const pending = c.invoke({ type: 'session.restart', id }).finally(() => { settled = true; });
  await Promise.race([entered.wait, pending.then(() => assert.fail('restart reported success before syncing its state'))]);
  const disk = () => readStoredState(c.dataDirectory);
  const temps = () => readdirSync(c.dataDirectory).filter(name => /^state\.json\..*\.tmp$/.test(name));
  const buffer = () => c.sessions.buffer(id);
  assert.equal(temps().length, 1);
  assert.notEqual(session.transcript, transcript);
  assert.equal(disk().sessions[0].transcript, session.transcript);
  assert.equal(disk().sessions[0].state, 'stopped');
  await waitFor(() => buffer().data.includes('Conversation resumed.'));
  const generation = buffer().generation;
  assert.ok(generation);
  assert.equal(settled, false);
  return { c, a, other, session, id, generation, pending, release: release.open, disk, buffer, temps };
}

test('a restarted PTY accepts input during file sync and preserves a newer publication', async t => {
  const { c, a, other, session, id, generation, pending, release, disk, buffer, temps } = await heldRestart(t);
  const snap = await c.invoke({ type: 'snapshot' }) as Snapshot;
  assert.equal(snap.terminalGenerations?.[id], generation);
  assert.equal(snap.sessions[0].startedAt, session.startedAt);
  assert.equal(snap.storageCapacity.bytes, readFileSync(c.store.file).length);
  for (const type of ['session.restart', 'session.archive', 'session.remove']) await assert.rejects(c.invoke({ type, id }));
  await assert.rejects(c.invoke({ type: 'account.update', id: a.id, name: 'Locked' }));
  await assert.rejects(c.invoke({ type: 'session.input', id, generation: generation + 1, data: 'wrong\r' }));
  await c.invoke({ type: 'session.input', id, generation, data: 'accepted-once\r' });
  assert.equal(disk().sessions[0].hasInput, true);
  await waitFor(() => buffer().data.includes('OK · test reply'));
  const transcript = readFileSync(session.transcript!, 'utf8');
  assert.equal(transcript.split('accepted-once').length - 1, 1);
  assert.ok(!transcript.includes('wrong'));
  await c.invoke({ type: 'account.update', id: other.id, name: 'Independent update' });
  const latest = readFileSync(c.store.file);
  release();
  assert.equal(await pending, session);
  assert.deepEqual(readFileSync(c.store.file), latest);
  assert.equal(disk().accounts[1].name, 'Independent update');
  assert.equal(disk().sessions[0].startedAt, session.startedAt);
  assert.deepEqual(temps(), []);
});

test('a stop during file sync owns the final revision and permits a later restart', async t => {
  const { c, session, id, generation, pending, release, disk, buffer, temps } = await heldRestart(t);
  await c.invoke({ type: 'session.stop', id });
  assert.equal(buffer().generation, undefined);
  assert.equal(disk().sessions[0].state, 'stopped');
  const latest = readFileSync(c.store.file);
  await assert.rejects(c.invoke({ type: 'session.restart', id }));
  release();
  assert.equal(await pending, session);
  assert.equal(session.state, 'stopped');
  assert.deepEqual(readFileSync(c.store.file), latest);
  assert.deepEqual(temps(), []);
  await c.invoke({ type: 'session.restart', id });
  assert.ok(buffer().generation! > generation);
  await assert.rejects(c.invoke({ type: 'session.input', id, generation, data: 'stale\r' }));
});

test('a delayed restart never republishes over an equal replacement of the newer state', async t => {
  const { c, other, pending, release, session, temps } = await heldRestart(t);
  await c.invoke({ type: 'account.update', id: other.id, name: 'Newer revision' });
  const file = c.store.file, latest = readFileSync(file);
  renameSync(file, file + '.old');
  writeFileSync(file, latest, { mode: 0o600 });
  const { ino } = statSync(file);
  release();
  assert.equal(await pending, session);
  assert.match(session.error!, /실행 중이지만 상태 저장/);
  assert.equal(statSync(file).ino, ino);
  assert.deepEqual(readFileSync(file), latest);
  assert.deepEqual(temps(), []);
});

test('shutdown drains a restarted PTY and the private file before returning', async t => {
  const { c, session, pending, release, disk, buffer, temps } = await heldRestart(t);
  let drained = false;
  const shutdown = c.shutdown().then(() => { drained = true; });
  assert.deepEqual(temps(), []);
  const rejected = assert.rejects(pending);
  await waitFor(() => !buffer().generation && disk().sessions[0].startedAt === session.startedAt && disk().sessions[0].state === 'stopped');
  assert.equal(drained, false);
  release();
  await Promise.all([shutdown, rejected]);
  assert.equal(disk().sessions[0].state, 'stopped');
  assert.deepEqual(temps(), []);
});

for (const failure of ['file', 'directory'] as const) test(`a ${failure} sync failure warns the same PTY and allows a later save`, async t => {
  const { c, session, pending, release, disk, buffer, generation, temps } = await heldRestart(t, failure);
  release();
  assert.equal(await pending, session);
  assert.match(session.error!, /실행 중이지만 상태 저장/);
  assert.equal(buffer().generation, generation);
  assert.equal(disk().sessions[0].startedAt === session.startedAt, failure === 'directory');
  assert.deepEqual(temps(), []);
  c.store.save();
  assert.equal(disk().sessions[0].startedAt, session.startedAt);
  assert.equal(disk().sessions[0].error, session.error);
});
