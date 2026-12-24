import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Controller } from '../electron/controller';
import { directoryIdentity, prepareFilePublication } from '../electron/file-publication';
import { stableDirectoryIdentity } from '../electron/volume-identity';
import { StateFileWriter } from '../electron/state-file';
import { readStoredState } from './helpers';
import { workspaceReadError } from '../shared/settings-availability';
import type { Account } from '../shared/types';
import type { CliSettingsView, CliSettingsState } from '../shared/cli-settings';
import { account } from './helpers';

const host = { openFolder: async () => {}, pickDirectory: async () => null, setLaunchAtLogin: () => {}, copyText: async () => {}, readText: async () => '' };
const file = (a: Account) => join(a.directory, 'settings.json');
const read = (a: Account) => JSON.parse(readFileSync(file(a), 'utf8'));

function setup(t: TestContext, count = 26, missing = false) {
  const home = mkdtempSync(join(tmpdir(), 'swapdesk-view-')), dir = join(home, '.swapdesk');
  const c = new Controller(home, dir, host, () => {});
  t.after(async () => { try { await c.shutdown(); } finally { rmSync(home, { recursive: true, force: true }); } });
  const roots: Record<string, unknown> = {};
  const state: CliSettingsState = { version: 1, revision: 7, defaults: { claude: { model: 'base' }, codex: {} },
    overrides: {}, applied: {}, sharedProviders: ['claude'] };
  const accounts = Array.from({ length: count }, (_, index) => {
    const a = account(home, { provider: 'claude', name: 'Test ' + index });
    const { requested, path, volume, ino } = stableDirectoryIdentity(a.directory);
    if (index || !missing) roots[a.id] = { provider: a.provider, slug: a.slug, requested, path, volume, ino };
    state.applied[a.id] = { provider: a.provider, values: { model: 'base' }, originals: {} };
    writeFileSync(file(a), JSON.stringify({ model: 'base', fixture: index }), { mode: 0o600 });
    return a;
  });
  const ledger = join(dir, 'cli-settings.json');
  const persist = () => writeFileSync(ledger, JSON.stringify(state) + '\n', { mode: 0o600 });
  persist();
  writeFileSync(join(dir, 'profile-roots.json'), JSON.stringify({ version: 1, roots }) + '\n', { mode: 0o600 });
  c.store.commit({ accounts, active: { claude: accounts[0].id } });
  const get = () => c.invoke({ type: 'cliSettings.get' }) as Promise<CliSettingsView>;
  // The common value changed. Only the first account already has it, so the next inspection has to write.
  const commonChanged = () => {
    state.defaults.claude = { model: 'outside' }; persist();
    writeFileSync(file(accounts[0]), '{"model":"outside"}');
  };
  return { c, accounts, state, ledger, persist, get, commonChanged };
}

test('large settings inspection admits terminal input and queues the next profile change without losing the original view', async t => {
  const { c, accounts, get, ledger } = setup(t);
  const a = accounts[0], before = readFileSync(ledger);
  const full = t.mock.method(c.profileRoots, 'access');
  const input = t.mock.method(c.sessions, 'input', () => true);
  const pending = get(), next = get();
  const rename = c.invoke({ type: 'account.update', id: a.id, name: 'Renamed' });
  await c.invoke({ type: 'session.input', id: randomUUID(), data: 'a', generation: 1 });
  assert.equal(input.mock.callCount(), 1);
  assert.equal(a.name, 'Test 0');
  assert.ok(c.updateBlockers().includes('operations'));
  const [view, again] = await Promise.all([pending, next]);
  assert.equal(view.accounts[0].name, 'Test 0');
  assert.equal(again.accounts[0].name, 'Test 0');
  assert.ok(view.accounts.every(item => item.applied && !item.workspaceShared));
  assert.equal(view.revision, 7);
  assert.deepEqual(readFileSync(ledger), before);
  assert.equal(existsSync(ledger + '.lock'), false);
  assert.equal(full.mock.callCount(), 0);
  assert.equal(c.profileRoots.currentAccess(a, accounts).requested, a.directory);
  await rename;
  assert.equal(a.name, 'Renamed');
  assert.equal(c.updateBlockers().includes('operations'), false);
});

test('a queued terminal selection waits for the active profile inspection', async t => {
  const { c, accounts, get } = setup(t);
  t.mock.method(c.terminalIntegration, 'select', async (_provider: unknown, save: () => void) => { save(); });
  const pending = get();
  await assert.rejects(c.invoke({ type: 'cliSettings.get', unknown: true }), /요청 형식/);
  const select = c.invoke({ type: 'terminal.select', id: accounts[1].id });
  assert.equal(c.store.state.active.claude, accounts[0].id);
  const [view] = await Promise.all([pending, select]);
  assert.ok(view.accounts.every(row => row.applied));
  assert.equal(c.store.state.active.claude, accounts[1].id);
});

test('a queued separation reaches its own checks after the inspection has left the operation list', async t => {
  const { c, get } = setup(t);
  t.mock.method(c.terminalIntegration, 'holdManagedLaunches', () => () => {});
  t.mock.method(c.terminalIntegration, 'inspectRuns', async () => { throw new Error('fixture reached separation preflight'); });
  const pending = get();
  const separate = c.invoke({ type: 'separation.apply', revision: 'a'.repeat(64) });
  await Promise.all([pending, assert.rejects(separate, /fixture reached separation preflight/)]);
});

test('worker observations survive renderer edits and still protect an implicit save', async t => {
  const { c, accounts, get } = setup(t);
  const a = accounts[0];
  const view = await get();
  delete view.observations![a.id];
  writeFileSync(file(a), '{"model":"outside"}');
  const result = await c.invoke({ type: 'cliSettings.update', provider: 'claude', values: { model: 'base' }, expected: 7 }) as CliSettingsView;
  assert.match(result.accounts[0].error!, /직접 변경/);
  assert.equal(read(a).model, 'outside');
  assert.ok(result.accounts.slice(1).every(item => item.applied));
});

test('an inspection delegates missing enrollment and reports real links and local permissions after both get and save', async t => {
  const { c, accounts, get } = setup(t, 26, true);
  const [first, linked] = accounts;
  await c.workspace.prepare(linked);
  c.workspace.settings.permissionScope(linked, false).change();
  assert.equal(c.profileRoots.hasBinding(first), false);
  const view = await get();
  assert.equal(c.profileRoots.hasBinding(first), true);
  assert.equal(c.profileRoots.currentAccess(first, accounts).requested, first.directory);
  const saved = await c.invoke({ type: 'cliSettings.update', provider: 'claude', values: view.defaults.claude, expected: view.revision }) as CliSettingsView;
  for (const result of [view, saved]) {
    assert.equal(result.accounts[0].workspaceShared, false);
    assert.equal(result.accounts[1].workspaceShared, true);
    assert.equal(result.accounts[1].permissionsLocal, true);
    assert.ok(result.accounts.every(item => item.applied && !item.workspaceError));
  }
});

for (const change of ['legacy format', 'new directory']) {
  test('a valid registration change for the same account ID is confirmed without rewriting it or the original (' + change + ')', async t => {
    const { c, accounts, get, ledger } = setup(t);
    const a = accounts[0], registry = join(dirname(ledger), 'profile-roots.json'), before = readFileSync(file(a));
    await get();
    const parsed = JSON.parse(readFileSync(registry, 'utf8'));
    if (change === 'new directory') {
      renameSync(a.directory, a.directory + '-kept');
      mkdirSync(a.directory, { mode: 0o700 });
      writeFileSync(file(a), '{"model":"base","fixture":"new"}');
      const { requested, path, volume, ino } = stableDirectoryIdentity(a.directory);
      parsed.roots[a.id] = { provider: a.provider, slug: a.slug, requested, path, volume, ino };
    } else parsed.roots[a.id] = { provider: a.provider, slug: a.slug, ...directoryIdentity(a.directory) };
    const bytes = JSON.stringify(parsed) + '\n';
    writeFileSync(registry, bytes);
    assert.throws(() => c.profileRoots.currentAccess(a, accounts), /등록/);
    const confirmations = t.mock.method(c.profileRoots, 'confirmWorkerRegistration');
    const view = await get();
    assert.ok(view.accounts.every(row => row.applied));
    assert.equal(confirmations.mock.callCount(), 1);
    assert.equal(c.profileRoots.currentAccess(a, accounts).requested, a.directory);
    assert.equal(readFileSync(registry, 'utf8'), bytes);
    assert.deepEqual(readFileSync(change === 'new directory' ? join(a.directory + '-kept', 'settings.json') : file(a)), before);
    if (change === 'new directory') assert.equal(read(a).fixture, 'new');
  });
}

test('read-only settings cannot apply a changed common value or create a publication lock', async t => {
  const { c, accounts, get, ledger, commonChanged } = setup(t);
  commonChanged();
  const [first, next] = accounts, before = readFileSync(ledger);
  c.store.storageError = '읽기 전용 상태';
  const result = await get();
  assert.equal(result.revision, 7);
  assert.ok(result.accounts.every(item => !item.applied && item.error?.includes('읽기 전용')));
  assert.deepEqual(result.observations, {});
  assert.deepEqual(readFileSync(ledger), before);
  assert.equal(existsSync(ledger + '.lock'), false);
  assert.equal(read(first).model, 'outside'); assert.equal(read(next).model, 'base');
});

test('even a two-profile inspection defers a real reconciliation and remembers its new revision before saving', async t => {
  const { c, accounts, get, ledger, commonChanged } = setup(t, 2);
  const peer = accounts[1];
  commonChanged();
  const before = readFileSync(ledger);
  const pending = get();
  const save = c.invoke({ type: 'cliSettings.update', provider: 'claude', values: { model: 'stale' }, expected: 7 });
  assert.deepEqual(readFileSync(ledger), before); assert.equal(existsSync(ledger + '.lock'), false);
  assert.equal(read(peer).model, 'base');
  const view = await pending;
  assert.equal(view.revision, 8);
  assert.deepEqual(read(peer), { model: 'outside', fixture: 1 });
  assert.ok(view.accounts.every(item => item.applied));
  await assert.rejects(save, /변경/);
  assert.equal(read(peer).model, 'outside');
});

test('a verified empty file is repaired only during the protected pass', async t => {
  const { accounts, get, state, persist, ledger } = setup(t, 1);
  const [a] = accounts;
  state.defaults.claude = {};
  state.applied[a.id].values = {};
  persist();
  renameSync(file(a), file(a) + '-kept');
  prepareFilePublication(a.directory, file(a), Buffer.alloc(0), null, [], undefined, 'config').publish();
  const pending = get();
  assert.equal(existsSync(file(a)), true); assert.equal(existsSync(ledger + '.lock'), false);
  const view = await pending;
  assert.equal(view.accounts[0].applied, true);
  assert.equal(existsSync(file(a)), false);
  assert.equal(existsSync(ledger + '.lock'), true);
});

test('a changed folder stays isolated during worker inspection and cannot become the new registration', async t => {
  const { accounts, get, ledger } = setup(t);
  const a = accounts[0], bytes = readFileSync(ledger);
  const pending = get();
  renameSync(a.directory, a.directory + '-kept'); mkdirSync(a.directory, { mode: 0o700 });
  const view = await pending;
  assert.equal(view.accounts[0].applied, false);
  assert.match(view.accounts[0].error!, /폴더|프로필/);
  assert.ok(view.accounts[0].workspaceError);
  assert.equal(view.observations?.[a.id], undefined);
  assert.equal(existsSync(file(a)), false);
  assert.deepEqual(readFileSync(ledger), bytes);
});

for (const reason of ['separation', 'shutdown']) {
  test('every settings file stays as it is when ' + reason + ' begins before worker verification', async t => {
    const { c, accounts, get, ledger, commonChanged } = setup(t, 2);
    commonChanged();
    const before = readFileSync(ledger), pending = get();
    if (reason === 'shutdown') await Promise.all([assert.rejects(pending, /종료/), c.shutdown()]);
    else {
      c.store.state.cliDetachment = { status: 'detached' };
      await assert.rejects(pending, /분리/);
    }
    assert.equal(read(accounts[0]).model, 'outside'); assert.equal(read(accounts[1]).model, 'base');
    assert.deepEqual(readFileSync(ledger), before);
    assert.equal(existsSync(ledger + '.lock'), false);
  });
}

test('quitting during a save of shared settings leaves a record of what was not saved', async t => {
  const { c, accounts, ledger } = setup(t, 2);
  await c.invoke({ type: 'cliSettings.get' });
  const before = readFileSync(ledger), titles = () => c.store.state.activities.map(item => item.title);
  const save = c.invoke({ type: 'cliSettings.update', provider: 'claude', values: { model: 'later' }, expected: 7 });
  const rejected = assert.rejects(save, /종료/);
  while (!(c as unknown as { cliSettingsFlight?: unknown }).cliSettingsFlight) await new Promise(resolve => setImmediate(resolve));
  await Promise.all([rejected, c.shutdown()]);
  assert.equal(read(accounts[0]).model, 'base'); assert.deepEqual(readFileSync(ledger), before);
  assert.deepEqual(titles(), ['앱을 종료해 CLI 설정 저장이 중단됐습니다. 설정에서 값을 확인한 뒤 필요하면 다시 저장하세요.']);
  assert.equal(readStoredState(c.dataDirectory).activities.length, 1, 'the record is on disk before the app is gone');
});

for (const when of ['startup', 'profile verification']) {
  test('a separation published on disk during worker ' + when + ' supersedes the connected display', async t => {
    const { c, accounts, get, ledger, commonChanged } = setup(t);
    assert.equal(c.workspace.status().status, 'connected');
    commonChanged();
    const before = readFileSync(ledger);
    const publish = () => writeFileSync(join(dirname(ledger), 'shared-workspace.json'), JSON.stringify({
      version: 1, roots: {}, accounts: {}, detach: { phase: 'preparing', providers: {} },
    }));
    if (when === 'profile verification') {
      const confirm = c.profileRoots.confirmWorkerRegistration.bind(c.profileRoots);
      t.mock.method(c.profileRoots, 'confirmWorkerRegistration', (...args: Parameters<typeof confirm>) => {
        confirm(...args);
        if (args[0] === accounts[0]) publish();
      });
    }
    const pending = get();
    if (when === 'startup') publish();
    await assert.rejects(pending, /분리/);
    assert.equal(c.workspace.status().status, 'detaching');
    assert.equal(read(accounts[1]).model, 'base');
    assert.deepEqual(readFileSync(ledger), before);
    assert.equal(existsSync(ledger + '.lock'), false);
  });
}

test('a workspace that becomes unreadable during a settings inspection blocks reconciliation without reporting separation', async t => {
  const { c, accounts, get, ledger, commonChanged } = setup(t, 2);
  const workspace = join(dirname(ledger), 'shared-workspace.json'), invalid = '{invalid workspace';
  assert.equal(c.workspace.status().status, 'connected');
  commonChanged();
  const before = readFileSync(ledger), pending = get();
  writeFileSync(workspace, invalid);
  await assert.rejects(pending, { code: 'storage', message: workspaceReadError });
  assert.equal(c.snapshot().cliSeparation.status, 'unavailable');
  assert.equal(readFileSync(workspace, 'utf8'), invalid);
  assert.deepEqual(readFileSync(ledger), before);
  assert.equal(existsSync(ledger + '.lock'), false);
  assert.equal(read(accounts[0]).model, 'outside'); assert.equal(read(accounts[1]).model, 'base');
  writeFileSync(workspace, JSON.stringify({ version: 1, roots: {}, accounts: {} }));
  assert.equal(c.managedWorkEnabled, true);
  assert.equal((await get()).revision, 8);
  assert.equal(read(accounts[1]).model, 'outside');
});

test('a busy common ledger reports the provider conflict and the next inspection applies the common value', async t => {
  const { accounts, get, ledger, commonChanged } = setup(t, 2);
  commonChanged();
  const request = new StateFileWriter(ledger).withFileLockSync(lock => { lock(); return { pending: get() }; });
  const view = await request.pending;
  assert.ok(view.accounts.every(item => !item.applied && item.error?.includes('다른 프로세스')));
  assert.equal(read(accounts[1]).model, 'base');
  const result = await get();
  assert.equal(result.revision, 8);
  assert.equal(read(accounts[1]).model, 'outside');
});
