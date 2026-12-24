import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { mock, test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { CliSettings, type SettingsProfile } from '../electron/cli-settings';
import { directoryIdentity } from '../electron/file-publication';
import { StateFileWriter } from '../electron/state-file';
import type { CliSettingsState } from '../shared/cli-settings';
import { account, temporary } from './helpers';

const file = (a: SettingsProfile) => join(a.directory, 'settings.json');
const root = (a: SettingsProfile) => directoryIdentity(a.directory);
const model = (a: SettingsProfile) => (JSON.parse(readFileSync(file(a), 'utf8')) as { model: string }).model;
const ledgerFile = (directory: string) => join(directory, 'cli-settings.json');
const ledger = (directory: string) => JSON.parse(readFileSync(ledgerFile(directory), 'utf8')) as CliSettingsState;
const pending = (directory: string) => Object.keys(ledger(directory).pending ?? {});

// Runs before each save of the ledger. The first save of an update holds the common values, the second the intents.
function onSave(run: (count: number, state: CliSettingsState) => void) {
  const { write } = StateFileWriter.prototype;
  let count = 0;
  return mock.method(StateFileWriter.prototype, 'write', function(this: StateFileWriter, ...args: Parameters<typeof write>) {
    if (this.file.endsWith('/cli-settings.json')) run(++count, JSON.parse(String(args[0])) as CliSettingsState);
    return write.apply(this, args);
  });
}

function setup(t: TestContext, count = 4) {
  const home = temporary(t), directory = join(home, '.swapdesk');
  mkdirSync(directory, { mode: 0o700 });
  const accounts: SettingsProfile[] = Array.from({ length: count }, (_, i) => account(home, { provider: 'claude', name: 'Account ' + i }));
  for (const a of accounts) writeFileSync(file(a), JSON.stringify({ model: 'base', fixture: a.name }), { mode: 0o600 });
  const settings = new CliSettings(directory);
  settings.prepareShared(accounts, accounts[0], root);
  const update = (value: string, verify = root) => {
    const view = settings.inspect(accounts, root);
    return settings.update(accounts, 'claude', { model: value }, view.revision, verify, undefined, false, undefined, false, view.observations);
  };
  const settle = () => new CliSettings(directory).refreshShared(accounts, {}, root).failures;
  t.after(() => mock.restoreAll());
  return { directory, accounts, update, settle, models: () => accounts.map(model) };
}

test('a common save and a launch that shares an edit write the ledger the same number of times for any number of accounts', t => {
  const saves = [2, 8].map(count => {
    const { accounts, directory, update, models } = setup(t, count), writes = onSave(() => {});
    assert.ok(update('next').accounts.every(a => a.applied));
    const common = writes.mock.callCount();
    writeFileSync(file(accounts[0]), JSON.stringify({ model: 'edited' }));
    new CliSettings(directory).prepareShared(accounts, accounts[0], root);
    const shared = writes.mock.callCount() - common;
    assert.deepEqual([new Set(models()), pending(directory)], [new Set(['edited']), []]);
    writes.mock.restore();
    return [common, shared];
  });
  assert.deepEqual(saves, [[3, 3], [3, 3]]);
});

if (process.argv[2] === 'writer') {
  const [directory, profiles, stop] = process.argv.slice(3), accounts = JSON.parse(profiles) as SettingsProfile[];
  const kill = () => process.kill(process.pid, 'SIGKILL');
  const settings = new CliSettings(directory), view = settings.inspect(accounts, root);
  onSave(count => { if (stop === `save ${count}`) kill(); });
  settings.update(accounts, 'claude', { model: 'next' }, view.revision, a => {
    if (stop === 'second file' && model(accounts[0]) === 'next' && a.id === accounts[1].id) kill();
    return root(a);
  }, undefined, false, undefined, false, view.observations);
} else {
  const stopped = (directory: string, accounts: SettingsProfile[], stop: string) => {
    const child = spawnSync(process.execPath, ['--import', 'tsx', fileURLToPath(import.meta.url), 'writer', directory, JSON.stringify(accounts), stop], { stdio: ['ignore', 'inherit', 'inherit'] });
    assert.equal(child.signal, 'SIGKILL');
  };
  for (const [stop, changed, intents] of [['save 2', 0, 0], ['second file', 1, 4], ['save 3', 4, 4]] as const) test(`a save killed at ${stop} is completed by the next use`, t => {
    const { directory, accounts, settle, models } = setup(t);
    stopped(directory, accounts, stop);
    assert.deepEqual([models().filter(value => value === 'next').length, pending(directory).length], [changed, intents]);
    const saves = onSave(() => {});
    assert.equal(settle().size, 0);
    assert.ok(saves.mock.callCount() <= 3);
    assert.deepEqual([models(), pending(directory)], [Array(4).fill('next'), []]);
    for (const a of accounts) {
      assert.equal(ledger(directory).applied[a.id].values.model, 'next');
      assert.equal(JSON.parse(readFileSync(file(a), 'utf8')).fixture, a.name);
    }
  });
  test('an edit after a killed save is kept, and the other accounts are settled', t => {
    const { directory, accounts, settle } = setup(t), edited = accounts[2];
    stopped(directory, accounts, 'second file');
    writeFileSync(file(edited), '{"model":"mine"}');
    assert.match(String(settle().get('claude')), /직접 변경/);
    assert.deepEqual(pending(directory).includes(edited.id), true);
    assert.equal(model(edited), 'mine');
    const settings = new CliSettings(directory), view = settings.inspect(accounts, root);
    settings.update(accounts, 'claude', {}, view.revision, root, undefined, false, edited.id, true, view.observations);
    assert.equal(settle().size, 0);
    assert.deepEqual([accounts.map(model), pending(directory)], [['next', 'next', 'mine', 'next'], []]);
  });
}

for (const [at, changed] of [[2, 0], [3, 4]] as const) test(`a full disk at save ${at} reports every account and the next use completes them`, t => {
  const { directory, update, settle, models } = setup(t);
  const full = onSave(count => { if (count === at) throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }); });
  const view = update('next');
  full.mock.restore();
  assert.deepEqual(view.defaults.claude, { model: 'next' });
  for (const a of view.accounts) { assert.equal(a.applied, false); assert.match(a.error!, /남은 공간이 없습니다/); }
  assert.equal(models().filter(value => value === 'next').length, changed);
  assert.equal(settle().size, 0);
  assert.deepEqual([models(), pending(directory)], [Array(4).fill('next'), []]);
});

test('an account removed after the intents are saved keeps its file while the others are applied', t => {
  const { directory, accounts, update, settle } = setup(t), removed = accounts[1];
  let saves = 0;
  onSave(count => { saves = count; });
  const view = update('next', a => {
    if (saves >= 2 && a.id === removed.id) throw new Error('계정을 찾을 수 없습니다.');
    return root(a);
  });
  assert.deepEqual(accounts.map(model), ['next', 'base', 'next', 'next']);
  assert.deepEqual(view.accounts.map(a => a.applied), [true, false, true, true]);
  assert.match(view.accounts[1].error!, /계정을 찾을 수 없습니다/);
  new CliSettings(directory).forget({ ...removed });
  assert.deepEqual(pending(directory), []);
  accounts.splice(1, 1);
  assert.equal(settle().size, 0);
});
