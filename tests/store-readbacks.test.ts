import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fstatSync, readdirSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { StateFileOperations } from '../electron/state-file';
import { Store } from '../electron/store';
import type { Account } from '../shared/types';
import { account, readStoredState, temporary } from './helpers';

type Stage = 'file' | 'folder';
const stages = ['file', 'folder'] as const;
const operations = (store: Store) => (store as unknown as { writer: { io: StateFileOperations } }).writer.io;
const stageOf = (fd: number): Stage => fstatSync(fd).isDirectory() ? 'folder' : 'file';
const temps = (directory: string) => readdirSync(directory).filter(name => /^state\.json\..*\.tmp$/.test(name));
const emails = (accounts: Account[]) => accounts.map(a => a.email);
const edit = (...edits: [Account, Partial<Account>][]) => new Map(edits.map(([a, patch]) => [a, { ...a, schedule: { ...a.schedule }, ...patch }]));
const signal = () => {
  let open!: () => void;
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { open, wait };
};

function fixture(t: TestContext) {
  const home = temporary(t), directory = join(home, '.swapdesk'), store = new Store(directory), io = operations(store);
  const accounts = [account(home, { email: 'a' }), account(home, { email: 'b' })];
  store.commit({ accounts });
  const { fsync } = io, blocking = t.mock.method(io, 'fsyncSync');
  // Holds the next sync of this kind until the test releases it.
  const hold = (stage: Stage, failure?: Error) => {
    const entered = signal(), release = signal();
    let held = false;
    io.fsync = async fd => {
      if (!held && stageOf(fd) === stage) {
        held = true; entered.open(); await release.wait;
        if (failure) throw failure;
      }
      await fsync(fd);
    };
    t.after(release.open);
    return { entered: entered.wait, release: release.open };
  };
  const disk = () => emails(readStoredState(directory).accounts);
  return { store, directory, accounts, blocking, hold, disk, memory: () => emails(store.state.accounts) };
}

test('readbacks reach the file and memory together, and finish after both syncs without blocking', async t => {
  const { store, accounts, blocking, hold, disk, memory } = fixture(t);
  let done = false;
  const file = hold('file'), save = store.commitReadbacks(() => edit([accounts[0], { email: 'a2' }], [accounts[1], { email: 'b2' }])).then(() => { done = true; });
  await file.entered;
  assert.deepEqual([disk(), memory()], [['a', 'b'], ['a', 'b']]);
  const folder = hold('folder');
  file.release(); await folder.entered;
  assert.deepEqual([disk(), memory(), done], [['a2', 'b2'], ['a2', 'b2'], false]);
  folder.release(); await save;
  assert.equal(blocking.mock.callCount(), 0);
  assert.equal(store.state.accounts[0], accounts[0]);
});

for (const stage of stages) test(`another save during the ${stage} sync does not wait and keeps both changes`, async t => {
  const { store, directory, accounts, hold, disk, memory } = fixture(t);
  const held = hold(stage), prepare = t.mock.fn(() => edit([accounts[0], { email: 'a2' }]));
  const save = store.commitReadbacks(prepare);
  await held.entered;
  store.commitAccount(accounts[1], { ...accounts[1], email: 'b2' });
  assert.deepEqual(disk(), [stage === 'file' ? 'a' : 'a2', 'b2']);
  held.release(); await save;
  assert.deepEqual([disk(), memory()], [['a2', 'b2'], ['a2', 'b2']]);
  assert.equal(prepare.mock.callCount(), stage === 'file' ? 2 : 1);
  assert.deepEqual([store.writable, temps(directory)], [true, []]);
  store.commitAccount(accounts[0], { ...accounts[0], email: 'a3' });
  assert.deepEqual(disk(), ['a3', 'b2']);
});

for (const stage of stages) test(`an account removed during the ${stage} sync stays removed`, async t => {
  const { store, accounts, hold, disk, memory } = fixture(t);
  const [kept, removed] = accounts, held = hold(stage);
  const save = store.commitReadbacks(() => new Map([...edit([kept, { email: 'a2' }], [removed, { email: 'b2' }])].filter(([a]) => store.state.accounts.includes(a))));
  await held.entered;
  store.commit({ accounts: [kept] });
  held.release(); await save;
  assert.deepEqual([disk(), memory()], [['a2'], ['a2']]);
});

test('an account that changes in memory during the file sync is derived again', async t => {
  const { store, accounts: [first], hold } = fixture(t);
  const held = hold('file'), prepare = t.mock.fn(() => edit([first, { email: 'a2' }]));
  const save = store.commitReadbacks(prepare);
  await held.entered;
  first.schedule.error = 'changed';
  held.release(); await save;
  assert.equal(prepare.mock.callCount(), 2);
  assert.deepEqual([first.email, first.schedule.error], ['a2', 'changed']);
  assert.equal(readStoredState(store.directory).accounts[0].schedule.error, 'changed');
});

test('readbacks that keep being overtaken are saved in the same turn', async t => {
  const { store, accounts: [first, second], blocking, disk } = fixture(t);
  const io = operations(store), { fsync } = io;
  let overtaken = 0;
  io.fsync = async fd => {
    if (stageOf(fd) === 'file') store.commitAccount(second, { ...second, email: `b${++overtaken}` });
    await fsync(fd);
  };
  const before = blocking.mock.callCount();
  await store.commitReadbacks(() => edit([first, { email: 'a2' }]));
  assert.deepEqual([overtaken, disk()], [3, ['a2', 'b3']]);
  assert.equal(blocking.mock.callCount() - before, 8);
});

test('a full disk leaves the last saved state in the file and in memory', async t => {
  const { store, directory, accounts: [first], hold, disk, memory } = fixture(t);
  const held = hold('file', Object.assign(new Error('ENOSPC: no space left on device, fsync'), { code: 'ENOSPC' }));
  const save = assert.rejects(store.commitReadbacks(() => edit([first, { email: 'a2' }])), { publication: 'not-published' });
  await held.entered; held.release(); await save;
  assert.deepEqual([disk(), memory(), temps(directory), store.writable], [['a', 'b'], ['a', 'b'], [], true]);
  await store.commitReadbacks(() => edit([first, { email: 'a3' }]));
  assert.deepEqual([disk(), memory()], [['a3', 'b'], ['a3', 'b']]);
});

test('a folder sync failure is reported while memory follows the replaced file', async t => {
  const { store, accounts: [first], hold, disk, memory } = fixture(t);
  const held = hold('folder', new Error('folder sync failed'));
  const save = assert.rejects(store.commitReadbacks(() => edit([first, { email: 'a2' }])), { publication: 'published-verified' });
  await held.entered; held.release(); await save;
  assert.deepEqual([disk(), memory(), store.writable], [['a2', 'b'], ['a2', 'b'], true]);
});

test('a folder sync failure does not matter once a newer save synced the folder', async t => {
  const { store, accounts: [first, second], hold, disk } = fixture(t);
  const held = hold('folder', new Error('folder sync failed'));
  const save = store.commitReadbacks(() => edit([first, { email: 'a2' }]));
  await held.entered;
  store.commitAccount(second, { ...second, email: 'b2' });
  held.release(); await save;
  assert.deepEqual([disk(), store.writable], [['a2', 'b2'], true]);
});

test('a running work and readbacks save one after the other', async t => {
  const { store, accounts: [first], hold, disk } = fixture(t);
  const held = hold('file'), order: string[] = [];
  const readbacks = store.commitReadbacks(() => edit([first, { email: 'a2' }])).then(() => order.push('readbacks'));
  await held.entered;
  const running = store.saveRunning(() => true).then(() => order.push('running'));
  await turn();
  assert.equal(temps(store.directory).length, 1);
  held.release(); await Promise.all([readbacks, running]);
  assert.deepEqual([order, disk(), temps(store.directory)], [['readbacks', 'running'], ['a2', 'b'], []]);
});

if (process.argv[2] === 'writer') {
  const store = new Store(process.argv[3]), io = operations(store), [first] = store.state.accounts;
  io.fsync = fd => {
    if (stageOf(fd) !== process.argv[4]) return Promise.resolve();
    writeSync(1, 'ready');
    return new Promise(() => { setInterval(() => {}, 1000); });
  };
  void store.commitReadbacks(() => edit([first, { email: 'a2' }]));
} else for (const stage of stages) test(`a process killed during the ${stage} sync leaves a complete state`, async t => {
  const { directory, disk } = fixture(t);
  const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(import.meta.url), 'writer', directory, stage], { stdio: ['ignore', 'pipe', 'inherit'] });
  const exited = once(child, 'exit');
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  await once(child.stdout, 'data');
  child.kill('SIGKILL');
  assert.deepEqual(await exited, [null, 'SIGKILL']);
  const saved = [stage === 'file' ? 'a' : 'a2', 'b'];
  assert.deepEqual([disk(), temps(directory).length], [saved, stage === 'file' ? 1 : 0]);
  assert.deepEqual([emails(new Store(directory).state.accounts), temps(directory)], [saved, []]);
});
