import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { Controller } from '../electron/controller';
import { parseStoredState } from '../electron/state-schema';
import { Store } from '../electron/store';
import { accountRemovalScope, prepareAccountRemoval } from '../shared/account-removal';
import type { ManagedSession, Snapshot } from '../shared/types';
import { folderAccount } from '../src/folder-account';
import { account, readStoredState, temporary } from './helpers';

const uuid = (digit: string) => `${digit.repeat(8)}-${digit.repeat(4)}-4${digit.repeat(3)}-8${digit.repeat(3)}-${digit.repeat(12)}`;

function fixture(t: TestContext) {
  let controller: Controller;
  const root = temporary(t, () => controller?.shutdown());
  controller = new Controller(root, join(root, '.swapdesk'), { openFolder: async () => {}, pickDirectory: async () => null,
    setLaunchAtLogin: () => {}, copyText: async () => {}, readText: async () => '' }, () => {});
  const [work, personal] = ['Work', 'Home'].map(name => account(root, { name, slug: name.toLowerCase() }));
  controller.store.commit({ accounts: [work, personal], active: { claude: personal.id } });
  const folder = (...path: string[]) => { const value = join(root, ...path); mkdirSync(value, { recursive: true }); return value; };
  const saved = () => readStoredState(controller.store.directory).folderAccounts ?? [];
  return { controller, root, work, personal, folder, saved };
}

test('the closest assigned folder decides the account and folder names are compared whole', () => {
  const assigned = [
    { cwd: '/a/b', accountId: 'parent' }, { cwd: '/a/b/c/d', accountId: 'closest' }, { cwd: '/a/b/c', accountId: 'middle' },
    { cwd: '/a/space ', accountId: 'space' },
  ];
  const choose = (path: string, list = assigned) => folderAccount(list, path)?.accountId;
  assert.equal(choose('/a/b'), 'parent');
  assert.equal(choose('/a/b/x/y'), 'parent');
  assert.equal(choose('/a/b/c/d/e'), 'closest');
  assert.equal(choose('/a/b/c/dd'), 'middle');
  assert.equal(choose('/a/bc'), undefined);
  assert.equal(choose('/a'), undefined);
  assert.equal(choose('/a/space '), 'space');
  assert.equal(choose('/a/space'), undefined);
  assert.equal(choose('/a/B'), undefined);
  assert.equal(choose('/z', [...assigned, { cwd: '/', accountId: 'root' }]), 'root');
});

test('a folder account is saved under the folder that a session would really use', async t => {
  const { controller, root, work, personal, folder, saved } = fixture(t);
  const real = folder('Client', 'app'), trailing = folder('Space ');
  symlinkSync(join(root, 'Client'), join(root, 'link'));
  const resolve = (cwd: string, typedCwd?: true) => controller.invoke({ type: 'folder.resolve', cwd, typedCwd });
  assert.equal(await resolve(join(root, 'link', 'app')), real);
  assert.equal(await resolve(join(root, 'link', 'app', '..', 'app') + '/'), real);
  // The test volume decides whether another spelling is the same folder.
  const spelling = join(root, 'CLIENT', 'APP');
  const same = spawnSync('/bin/test', ['-d', spelling]).status === 0;
  assert.equal(await resolve(spelling), same ? real : null);
  assert.equal(await resolve(trailing), trailing);
  assert.equal(await resolve(trailing, true), trailing);
  assert.equal(await resolve(real + '  ', true), real);
  assert.equal(await resolve(real + '  '), null);
  assert.equal(await resolve(join(root, 'missing')), null);
  assert.equal(await resolve('Client'), null);
  writeFileSync(join(root, 'file'), '');
  assert.equal(await resolve(join(root, 'file')), null);

  await controller.invoke({ type: 'folder.account.set', cwd: join(root, 'link', 'app'), id: work.id });
  await controller.invoke({ type: 'folder.account.set', cwd: trailing + ' ', typedCwd: true, id: work.id }).then(
    () => assert.fail('a folder that does not exist must be refused'), error => assert.match(error.message, /존재하는 프로젝트 폴더/));
  await controller.invoke({ type: 'folder.account.set', cwd: trailing, typedCwd: true, id: work.id });
  assert.deepEqual(saved(), [{ cwd: real, accountId: work.id }, { cwd: trailing, accountId: work.id }]);
  const snapshot = await controller.invoke({ type: 'folder.account.set', cwd: real, id: personal.id }) as Snapshot;
  assert.deepEqual(snapshot.folderAccounts, saved());
  assert.deepEqual(saved(), [{ cwd: trailing, accountId: work.id }, { cwd: real, accountId: personal.id }]);
  assert.deepEqual(controller.store.state.active, { claude: personal.id });

  // A folder that is gone keeps its account until the user clears it.
  renameSync(real, join(root, 'moved'));
  assert.equal(saved().length, 2);
  await controller.invoke({ type: 'folder.account.clear', cwd: real });
  assert.deepEqual(saved(), [{ cwd: trailing, accountId: work.id }]);
  await assert.rejects(controller.invoke({ type: 'folder.account.set', cwd: trailing, id: uuid('9') }));
  assert.deepEqual(saved(), [{ cwd: trailing, accountId: work.id }]);
});

test('the account of a folder moves with work whose folder gets a new location', async t => {
  const { controller, work, personal, folder, saved } = fixture(t);
  const [gone, moved, kept, copy, taken] = ['gone', 'moved', 'kept', 'copy', 'taken'].map(name => folder(name));
  const sessions = [gone, kept, moved].map((cwd, index): ManagedSession => ({ id: uuid(`${index + 1}`), kind: 'work', provider: 'claude', accountId: work.id, name: 'Work', cwd, state: 'stopped',
    nativeId: null, transcript: null, startedAt: 1 }));
  controller.store.commit({ sessions });
  const assign = (cwd: string, id: string) => controller.invoke({ type: 'folder.account.set', cwd, id });
  const relocate = (index: number, cwd: string) => controller.invoke({ type: 'session.relocate', id: sessions[index].id, cwd });
  for (const cwd of [gone, kept]) await assign(cwd, work.id);
  rmSync(gone, { recursive: true });
  await relocate(0, moved);
  assert.deepEqual(saved(), [{ cwd: kept, accountId: work.id }, { cwd: moved, accountId: work.id }]);
  // A folder that is still there keeps its account.
  await relocate(1, copy);
  assert.deepEqual(saved(), [kept, moved, copy].map(cwd => ({ cwd, accountId: work.id })));
  // The new folder keeps the account it already has.
  await assign(taken, personal.id);
  rmSync(moved, { recursive: true });
  await relocate(2, taken);
  assert.deepEqual(saved(), [...[kept, copy].map(cwd => ({ cwd, accountId: work.id })), { cwd: taken, accountId: personal.id }]);
  assert.deepEqual(new Store(controller.store.directory).state.folderAccounts, saved());
});

test('removing an account removes its folders and a changed list asks for confirmation again', async t => {
  const { controller, work, personal, folder, saved } = fixture(t);
  const first = folder('first'), second = folder('second');
  await controller.invoke({ type: 'folder.account.set', cwd: first, id: work.id });
  const { command } = await prepareAccountRemoval(controller.store.state, work.id);
  const other = accountRemovalScope(controller.store.state, personal.id);
  await controller.invoke({ type: 'folder.account.set', cwd: second, id: work.id });
  assert.equal(accountRemovalScope(controller.store.state, personal.id), other);
  await assert.rejects(controller.invoke(command), /함께 지워질 기록이 바뀌어/);
  await controller.invoke({ type: 'folder.account.set', cwd: first, id: personal.id });
  await controller.invoke((await prepareAccountRemoval(controller.store.state, work.id)).command);
  assert.deepEqual(saved(), [{ cwd: first, accountId: personal.id }]);
  assert.deepEqual(new Store(controller.store.directory).state.folderAccounts, saved());
});

test('saved folder accounts are checked and a state from an earlier version still opens', t => {
  const root = temporary(t), store = new Store(root), owner = account(root);
  assert.equal(store.state.folderAccounts, undefined);
  store.commit({ accounts: [owner] });
  const earlier = JSON.parse(readFileSync(store.file, 'utf8'));
  assert.ok(!('folderAccounts' in earlier));
  assert.equal(new Store(root).state.accounts[0].id, owner.id);
  const rejected = (folderAccounts: unknown, version = 2) =>
    assert.throws(() => parseStoredState({ ...earlier, version, folderAccounts, ...(version === 1 && { switchOperations: undefined, recentProjects: undefined }) }));
  const entry = { cwd: '/work', accountId: owner.id };
  assert.deepEqual(parseStoredState({ ...earlier, folderAccounts: [entry] }).folderAccounts, [entry]);
  rejected([entry, entry]);
  rejected([{ ...entry, accountId: uuid('9') }]);
  rejected([{ ...entry, cwd: 'work' }]);
  rejected([{ ...entry, note: 'x' }]);
  rejected([entry], 1);
  rmSync(store.file);
});
