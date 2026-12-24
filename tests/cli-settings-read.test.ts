import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { CliSettings, type SettingsProfile } from '../electron/cli-settings';
import { directoryIdentity } from '../electron/file-publication';
import { StateFileWriter } from '../electron/state-file';
import { cliSettingsSchema, type CliSettingsState } from '../shared/cli-settings';
import { account, temporary } from './helpers';

const file = (a: SettingsProfile) => join(a.directory, 'settings.json');
const root = (a: SettingsProfile) => directoryIdentity(a.directory);
const contents = (a: SettingsProfile) => readFileSync(file(a), 'utf8');
const digest = (a: SettingsProfile) => createHash('sha256').update(contents(a)).digest('hex');

function setup(t: TestContext, count = 4) {
  const home = temporary(t), directory = join(home, '.swapdesk'), ledger = join(directory, 'cli-settings.json');
  mkdirSync(directory, { mode: 0o700 });
  const accounts = Array.from({ length: count }, (_, i) => account(home, { provider: 'claude', name: 'Account ' + i }));
  const state: CliSettingsState = { version: 1, revision: 6, defaults: { claude: { model: 'base' }, codex: {} }, overrides: {}, applied: {} };
  for (const a of accounts) {
    state.applied[a.id] = { provider: 'claude', values: { model: 'base' }, originals: { model: 'original' } };
    writeFileSync(file(a), JSON.stringify({ model: 'base', fixture: a.name }), { mode: 0o600 });
  }
  const persist = (value: CliSettingsState) => writeFileSync(ledger, JSON.stringify(value) + '\n', { mode: 0o600 });
  const current = () => JSON.parse(readFileSync(ledger, 'utf8')) as CliSettingsState;
  const settings = new CliSettings(directory);
  const save = (verify = root) => {
    persist(state);
    const previous = settings.inspect(accounts, root);
    return settings.update<SettingsProfile>(accounts, 'claude', { model: 'base' }, previous.revision, verify,
      undefined, false, undefined, false, previous.observations);
  };
  return { accounts, state, settings, save, current, persist, ledger, directory };
}

test('identical profile settings share parsing only within a pass and return independent observations', t => {
  const { accounts, state, settings, persist } = setup(t);
  state.sharedProviders = ['claude'];
  persist(state);
  const text = '{"model":"base"}';
  for (const a of accounts) writeFileSync(file(a), text);
  const parse = t.mock.method(JSON, 'parse');
  const parsedProfiles = () => parse.mock.calls.filter(call => call.arguments[0] === text).length;
  const { checked, failures } = settings.refreshShared(accounts, {}, root);
  assert.equal(failures.size, 0);
  assert.equal(checked.size, accounts.length);
  assert.equal(parsedProfiles(), 1);
  const [first, second] = accounts.map(a => checked.get(a.id)!);
  first.values.model = 'edited';
  first.unsupported.add('effort');
  assert.deepEqual(second.values, { model: 'base' });
  assert.equal(second.unsupported.size, 0);
  const view = settings.inspect(accounts, root);
  assert.equal(parsedProfiles(), 2);
  assert.ok(view.accounts.every(a => a.applied));
  assert.equal(new Set(Object.values(view.observations!)).size, 1);
});

test('a shared read still checks each file and keeps same-size edits, parse failures and providers separate', t => {
  const { accounts, directory, settings, state, persist } = setup(t);
  const [first, second, changed, broken] = accounts;
  const codex = account(dirname(directory), { provider: 'codex' });
  const original = '{"model":"base"}', replacement = '{"model":"late"}';
  persist(state);
  for (const a of accounts) writeFileSync(file(a), original);
  writeFileSync(join(codex.directory, 'config.toml'), original);
  const view = settings.inspect([first, codex, second, changed, broken], a => {
    if (a === changed) writeFileSync(file(a), replacement);
    if (a === broken) writeFileSync(file(a), '{');
    return root(a);
  });
  assert.deepEqual(view.accounts.map(row => row.applied), [true, false, true, false, false]);
  assert.equal(view.observations![first.id], view.observations![second.id]);
  assert.notEqual(view.observations![changed.id], view.observations![first.id]);
  for (const a of [codex, broken]) {
    assert.equal(view.observations![a.id], undefined);
    assert.match(view.accounts.find(row => row.id === a.id)!.error!, /(settings\.json|config\.toml) 파일의 형식이 잘못되어 사용할 수 없습니다\./);
  }
  assert.equal(contents(changed), replacement);
  assert.equal(contents(broken), '{');
  writeFileSync(file(broken), original);
  assert.deepEqual(settings.inspect(accounts, root).accounts.map(row => row.applied), [true, true, false, true]);
});

test('unchanged profiles reread each ledger but parse identical bytes once during the apply loop', t => {
  const { accounts, state, settings, current, persist, ledger } = setup(t, 8);
  persist(state);
  const view = settings.inspect(accounts, root), originals = accounts.map(contents);
  const read = t.mock.method(StateFileWriter.prototype, 'read');
  const parse = t.mock.method(cliSettingsSchema, 'safeParse');
  const check = t.mock.fn(), verify = t.mock.fn(root);
  const result = settings.update<SettingsProfile>(accounts, 'claude', { model: 'base' }, 6, verify, undefined, false, undefined, false, view.observations, check);
  assert.equal(result.revision, 7);
  assert.ok(result.accounts.every(a => a.applied));
  assert.equal(check.mock.callCount(), 1);
  assert.equal(verify.mock.callCount(), 2 * accounts.length);
  assert.equal(read.mock.callCount(), accounts.length + 2);
  // One initial read, one read for the loop and one fresh final inspection.
  assert.equal(parse.mock.callCount(), 3);
  assert.deepEqual(accounts.map(contents), originals);
  assert.deepEqual(current(), { ...state, revision: 7 });
  const bytes = readFileSync(ledger);
  assert.throws(() => settings.update(accounts, 'claude', {}, 6, root), /변경/);
  assert.deepEqual(readFileSync(ledger), bytes);
});

test('a same-length pending edit at the same revision is read before recovery', t => {
  const { accounts, state, save, current, persist, ledger, directory } = setup(t);
  const [first, target] = accounts;
  const before = digest(target), original = contents(target);
  state.pending = { [target.id]: { ...state.applied[target.id], before, after: '0'.repeat(64) } };
  let injected = false;
  const view = save(a => {
    if (!injected && a.id === first.id) {
      const data = current(), size = statSync(ledger).size;
      assert.equal(data.revision, 7);
      data.pending![target.id].before = '1'.repeat(64);
      persist(data);
      assert.equal(statSync(ledger).size, size);
      injected = true;
    }
    return root(a);
  });
  assert.ok(injected);
  assert.deepEqual(view.accounts.map(row => row.applied), [true, false, true, true]);
  assert.match(view.accounts[1].error!, /직접 변경/);
  const interrupted = current();
  assert.equal(interrupted.pending![target.id].before, '1'.repeat(64));
  assert.equal(contents(target), original);
  interrupted.pending![target.id].before = before;
  persist(interrupted);
  assert.equal(new CliSettings(directory).apply(target, root), 7);
  assert.equal(current().pending?.[target.id], undefined);
  assert.equal(contents(target), original);
});

test('a failed intent cannot leak into the next account save when the ledger bytes are still identical', t => {
  const { accounts, state, save, current, ledger, directory } = setup(t);
  const [, failed, next] = accounts, original = contents(failed);
  state.explicitOverrides = [failed.id];
  state.overrides[failed.id] = { model: 'private' };
  delete state.applied[next.id];
  const write = StateFileWriter.prototype.write;
  let interrupted = false;
  t.mock.method(StateFileWriter.prototype, 'write', function(this: StateFileWriter, ...args: Parameters<typeof write>) {
    if (this.file === ledger && !interrupted && JSON.parse(String(args[0])).pending?.[failed.id]) {
      interrupted = true;
      throw new Error('interrupted intent');
    }
    return write.apply(this, args);
  });
  const view = save();
  assert.ok(interrupted);
  assert.deepEqual(view.accounts.map(row => row.applied), [true, false, true, true]);
  assert.match(view.accounts[1].error!, /interrupted intent/);
  assert.equal(contents(failed), original);
  assert.equal(current().pending?.[failed.id], undefined);
  assert.equal(current().applied[next.id].values.model, 'base');
  assert.equal(current().overrides[failed.id].model, 'private');
  assert.equal(new CliSettings(directory).apply(failed, root), 7);
  assert.deepEqual(JSON.parse(contents(failed)), { model: 'private', fixture: failed.name });
  assert.equal(current().applied[failed.id].originals.model, 'original');
});

test('common settings detect external edits both before application and on final inspection', t => {
  const { accounts, save } = setup(t);
  const [first, second] = accounts;
  let edited = false;
  const view = save(a => {
    if (!edited && a.id === second.id) {
      for (const item of [first, second]) writeFileSync(file(item), '{"model":"outside"}');
      edited = true;
    }
    return root(a);
  });
  assert.deepEqual(view.accounts.map(row => row.applied), [false, false, true, true]);
  assert.match(view.accounts[1].error!, /직접 변경/);
  for (const item of [first, second]) assert.equal(contents(item), '{"model":"outside"}');
});

test('an empty common configuration preserves unmanaged profiles without parsing the same ledger per target', t => {
  const { accounts, state, settings, current, persist } = setup(t);
  state.applied = {}; state.defaults.claude = {};
  persist(state);
  const originals = accounts.map(contents), before = settings.inspect(accounts, root);
  const parse = t.mock.method(cliSettingsSchema, 'safeParse');
  const result = settings.update(accounts, 'claude', {}, before.revision, root);
  assert.equal(result.revision, 7);
  assert.ok(result.accounts.every(a => a.applied));
  assert.equal(parse.mock.callCount(), 3);
  assert.deepEqual(accounts.map(contents), originals);
  assert.deepEqual(current(), { ...state, revision: 7 });
});

test('a different provider’s invalid setting at the same revision is rejected before using the next ledger', t => {
  const { accounts, state, current, persist, save, ledger } = setup(t);
  state.defaults.codex = { model: 'codex' };
  const [first, second] = accounts;
  const read = StateFileWriter.prototype.read;
  let replace = false, injected = false;
  t.mock.method(StateFileWriter.prototype, 'read', function(this: StateFileWriter, ...args: Parameters<typeof read>) {
    if (!replace || this.file !== ledger) return read.apply(this, args);
    replace = false;
    const prior = readFileSync(ledger);
    try {
      const data = current();
      data.defaults.codex = { language: 'en' };
      persist(data);
      assert.equal(statSync(ledger).size, prior.length);
      injected = true;
      return read.apply(this, args);
    } finally { writeFileSync(ledger, prior); }
  });
  const original = contents(second);
  const view = save(a => {
    if (!injected && a.id === first.id) replace = true;
    return root(a);
  });
  assert.ok(injected);
  assert.deepEqual(view.accounts.map(row => row.applied), [true, false, true, true]);
  assert.match(view.accounts[1].error!, /더 새로운 SwapDesk/);
  assert.equal(contents(second), original);
  assert.deepEqual(current(), { ...state, revision: 7 });
});
