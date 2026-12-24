import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, linkSync, mkdirSync, readFileSync, renameSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { CliSettings } from '../electron/cli-settings';
import { directoryIdentity, prepareFilePublication, readProfileConfiguration } from '../electron/file-publication';
import { StateFileWriter } from '../electron/state-file';
import { WorkspaceLinks } from '../electron/workspace-links';
import { account, temporary } from './helpers';

function setup(t: TestContext) {
  const home = temporary(t), directory = join(home, '.swapdesk');
  mkdirSync(directory, { mode: 0o700 });
  const a = account(home, { provider: 'claude' }), accounts = [a];
  const owner = new CliSettings(directory), other = new CliSettings(directory);
  const ledger = join(directory, 'cli-settings.json'), lock = ledger + '.lock';
  const file = join(a.directory, 'settings.json'), verify = () => directoryIdentity(a.directory);
  return { home, directory, owner, other, a, accounts, ledger, lock, file, verify };
}

test('reading and applying an unchanged CLI profile need no new lock or settings files', t => {
  const { owner, a, accounts, ledger, lock, file, verify } = setup(t);
  assert.equal(owner.effective(a).revision, 0);
  assert.deepEqual(owner.initialValues('claude', {}), {});
  assert.equal(owner.inspect(accounts, verify).accounts[0].applied, true);
  assert.equal(owner.apply(a, verify), 0);
  owner.forget(a);
  owner.seedDefaults('claude', {});
  for (const path of [file, ledger, lock]) assert.equal(existsSync(path), false);
  writeFileSync(ledger, JSON.stringify({ version: 1, revision: 1, defaults: { claude: {}, codex: {} }, overrides: {},
    sharedProviders: ['claude'], applied: { [a.id]: { provider: 'claude', values: {}, originals: {} } } }));
  const before = readFileSync(ledger);
  assert.equal(owner.refreshShared(accounts, {}, verify).checked.size, 1);
  assert.equal(owner.apply(a, verify), 1);
  assert.deepEqual(readFileSync(ledger), before);
  assert.equal(existsSync(lock), false);
  assert.equal(existsSync(file), false);
  writeFileSync(file, '');
  assert.match(owner.inspect(accounts, verify).accounts[0].error!, /settings\.json 파일의 형식이 잘못되어/);
  assert.equal(statSync(file).size, 0);
  assert.equal(existsSync(lock), false);
});

test('keeping current profile values as overrides does not authorize a later overwrite', t => {
  const { owner, other, a, accounts, file, verify, ledger } = setup(t);
  writeFileSync(file, '{"model":"shared"}');
  owner.prepareShared(accounts, a, verify);
  writeFileSync(file, '{"model":"local"}');
  const view = owner.inspect(accounts, verify);
  const write = StateFileWriter.prototype.write;
  let edited = false;
  t.mock.method(StateFileWriter.prototype, 'write', function(this: StateFileWriter, ...args: Parameters<typeof write>) {
    const result = write.apply(this, args);
    if (this.file === ledger && !edited) {
      edited = true;
      writeFileSync(file, '{"model":"newer"}');
    }
    return result;
  });
  const saved = owner.update(accounts, 'claude', {}, view.revision, verify, undefined, false, a.id, true, view.observations);
  assert.equal(edited, true);
  assert.equal(saved.accounts[0].applied, false);
  assert.match(saved.accounts[0].error!, /직접 변경/);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).model, 'newer');
  // The later edit is the exception of the account now, and no start replaces it.
  other.prepareShared(accounts, a, verify);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).model, 'newer');
  const again = other.inspect(accounts, verify);
  const kept = other.update(accounts, 'claude', {}, again.revision, verify, undefined, false, a.id, true, again.observations);
  assert.equal(kept.accounts[0].applied, true);
  assert.deepEqual(kept.accounts[0].overrides, { model: 'newer' });
  assert.deepEqual(kept.defaults.claude, { model: 'shared' });
});

for (const { name, values, only = false, applyAll = false, files, applied = false, conflict = false, started } of [
  { name: 'another common value', values: { model: 'shared', effort: 'high' }, files: [{ model: 'mine', effortLevel: 'high' }, { model: 'shared', effortLevel: 'high' }], started: 'mine' },
  { name: 'an exception for another item', values: { effort: 'low' }, only: true, files: [{ model: 'mine', effortLevel: 'low' }, { model: 'shared' }], started: 'mine' },
  { name: 'an exception for the same item', values: { model: 'chosen' }, only: true, files: [{ model: 'chosen' }, { model: 'shared' }], applied: true, started: 'shared' },
  { name: 'the same item for every account', values: { model: 'next' }, applyAll: true, files: [{ model: 'next' }, { model: 'next' }], applied: true, started: 'next' },
  { name: 'a different common value for the same item', values: { model: 'next' }, files: [{ model: 'mine' }, { model: 'next' }], conflict: true, started: undefined },
]) test(`saving ${name} keeps or replaces a value edited in one account's file as the user asked`, t => {
  const { owner, other, home, a, file } = setup(t);
  const b = account(home), profiles = [a, b], root = (item: typeof a) => directoryIdentity(item.directory);
  const read = () => profiles.map(item => JSON.parse(readFileSync(join(item.directory, 'settings.json'), 'utf8')) as Record<string, unknown>);
  writeFileSync(file, '{"model":"shared"}'); owner.prepareShared(profiles, a, root);
  writeFileSync(file, '{"model":"mine"}');
  assert.equal(owner.refreshShared(profiles, {}, root).failures.size, 0);
  const view = owner.inspect(profiles, root);
  const saved = owner.update(profiles, 'claude', values, view.revision, root, undefined, applyAll, only ? a.id : undefined, false, view.observations);
  assert.deepEqual(read(), files);
  assert.deepEqual(saved.accounts.map(row => row.applied), [applied, true]);
  if (!applied) assert.match(saved.accounts[0].error!, conflict ? /사용할 값을 고르세요/ : /작업을 시작하면 공통값/);
  assert.equal(saved.conflicts!.length, conflict ? 1 : 0);
  const launch = (item: typeof a) => other.prepareShared(profiles, item, root, { selectedOnly: true });
  if (conflict) { assert.throws(() => launch(a), /다르게 편집/); assert.deepEqual(read(), files); return; }
  launch(a); launch(b);
  assert.deepEqual(read(), files.map((value, index) => index ? { ...value, model: started } : value));
});

test('first sharing and common edits leave a changed explicit exception for its owner', t => {
  const { owner, other, home, a, file, ledger } = setup(t);
  const b = account(home), profiles = [a, b], root = (item: typeof a) => directoryIdentity(item.directory);
  writeFileSync(file, '{"model":"local"}');
  writeFileSync(join(b.directory, 'settings.json'), '{"model":"shared"}');
  const saved = owner.update(profiles, 'claude', {}, 0, root, undefined, false, a.id, true);
  assert.equal(saved.accounts[0].applied, true);
  writeFileSync(file, '{"model":"newer"}');
  const before = readFileSync(ledger);
  assert.throws(() => other.prepareShared(profiles, a, root), /직접 변경/);
  assert.deepEqual(readFileSync(ledger), before);
  other.prepareShared(profiles, b, root, { selectedOnly: true });
  const view = other.inspect(profiles, root);
  const result = other.update(profiles, 'claude', { effort: 'high' }, view.revision, root, undefined, true, undefined, false, view.observations);
  assert.equal(result.accounts[0].applied, false);
  assert.match(result.accounts[0].error!, /직접 변경/);
  assert.equal(result.accounts[1].applied, true);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).model, 'newer');
  assert.throws(() => owner.prepareShared(profiles, a, root), /직접 변경/);
  const confirmed = owner.update(profiles, 'claude', { model: 'chosen' }, result.revision, root, undefined, false, a.id);
  assert.equal(confirmed.accounts[0].applied, true);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { model: 'chosen', effortLevel: 'high' });
});

test('a pending CLI publication excludes competing settings operations until readback', t => {
  const { owner, other, a, accounts, ledger, lock, file, verify } = setup(t);
  const write = StateFileWriter.prototype.write;
  let attempts = 0;
  t.mock.method(StateFileWriter.prototype, 'write', function(this: StateFileWriter, ...args: Parameters<typeof write>) {
    const result = write.apply(this, args);
    if (this.file !== ledger || attempts || !JSON.parse(String(args[0])).pending?.[a.id]) return result;
    const before = readFileSync(ledger);
    for (const mutate of [
      () => other.apply(a, verify),
      () => other.prepareShared(accounts, a, verify),
      () => other.seedDefaults('codex', { model: 'different' }),
      () => other.forget(a),
      () => other.update(accounts, 'claude', { model: 'replaced' }, 1, verify),
      () => owner.update(accounts, 'claude', { model: 'nested' }, 1, verify),
    ]) {
      attempts++;
      assert.throws(mutate, /다른 프로세스|저장 중/);
      assert.deepEqual(readFileSync(ledger), before);
      assert.equal(existsSync(file), false);
    }
    return result;
  });
  const view = owner.update(accounts, 'claude', { model: 'common' }, 0, verify);
  assert.equal(attempts, 6);
  assert.equal(view.accounts[0].applied, true);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).model, 'common');
  const identity = statSync(lock);
  assert.equal(identity.size, 0); assert.equal(identity.mode & 0o7777, 0o600);
  assert.equal(identity.uid, process.getuid!()); assert.equal(identity.nlink, 1);
  assert.equal(other.apply(a, verify), 1);
  assert.equal(statSync(lock).ino, identity.ino);
});

test('an independent CLI settings writer cannot enter, and process exit releases its stable lock', t => {
  const { home, directory, owner, other, ledger, lock } = setup(t);
  const run = (interrupt: boolean) => spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    import { CliSettings } from './electron/cli-settings.ts';
    import { StateFileWriter } from './electron/state-file.ts';
    if (process.argv[2] === 'interrupt') StateFileWriter.prototype.write = () => process.exit(31);
    try { new CliSettings(process.argv[1]).seedDefaults('codex', { model: 'other' }); }
    catch (error) { process.exit(/다른 프로세스|저장 중/.test(error.message) ? 32 : 33); }
  `, directory, interrupt ? 'interrupt' : 'compete'], {
    timeout: 15000, env: { TMPDIR: home, CODEX_HOME: join(home, 'codex-fixture'), CLAUDE_CONFIG_DIR: join(home, 'claude-fixture') },
  });
  assert.equal(run(true).status, 31);
  const identity = statSync(lock);
  assert.equal(existsSync(ledger), false);
  const write = StateFileWriter.prototype.write;
  const fault = t.mock.method(StateFileWriter.prototype, 'write', function(this: StateFileWriter, ...args: Parameters<typeof write>) {
    if (this.file !== ledger) return write.apply(this, args);
    assert.equal(run(false).status, 32);
    new StateFileWriter(join(directory, 'unrelated.json')).write('{}', null);
    throw new Error('interrupted before storing the defaults');
  });
  assert.throws(() => owner.seedDefaults('claude', { model: 'first' }), /interrupted before/);
  fault.mock.restore();
  assert.equal(existsSync(ledger), false);
  other.seedDefaults('codex', { model: 'recovered' });
  assert.equal(JSON.parse(readFileSync(ledger, 'utf8')).defaults.codex.model, 'recovered');
  assert.equal(statSync(lock).ino, identity.ino);
});

test('a changed CLI settings lock stops replacement and leaves both files intact', t => {
  const { owner, ledger, lock } = setup(t);
  const write = StateFileWriter.prototype.write;
  t.mock.method(StateFileWriter.prototype, 'write', function(this: StateFileWriter, ...args: Parameters<typeof write>) {
    renameSync(lock, lock + '-retained'); writeFileSync(lock, '', { mode: 0o600 });
    return write.apply(this, args);
  });
  assert.throws(() => owner.seedDefaults('claude', { model: 'first' }), /잠금|변경/);
  assert.equal(existsSync(ledger), false);
  assert.notEqual(statSync(lock).ino, statSync(lock + '-retained').ino);
});

test('a CLI settings lock refuses unrelated content, links and non-private files without altering them', t => {
  const { owner, ledger, lock, directory } = setup(t);
  const attempt = () => owner.seedDefaults('claude', { model: 'first' });
  const unrelated = join(directory, 'unrelated');
  writeFileSync(unrelated, '', { mode: 0o600 });
  for (const create of [
    () => writeFileSync(lock, 'existing', { mode: 0o600 }),
    () => { writeFileSync(lock, ''); chmodSync(lock, 0o644); },
    () => linkSync(unrelated, lock),
    () => symlinkSync(unrelated, lock),
  ]) {
    create();
    const before = statSync(lock), bytes = readFileSync(lock);
    assert.throws(attempt, /잠금|변경/);
    assert.equal(statSync(lock).ino, before.ino);
    assert.equal(statSync(lock).mode, before.mode);
    assert.deepEqual(readFileSync(lock), bytes);
    assert.equal(existsSync(ledger), false);
    unlinkSync(lock);
  }
  mkdirSync(lock); assert.throws(attempt, /잠금|변경/);
  assert.ok(statSync(lock).isDirectory());
});

test('verified empty Claude settings wait for the writer before recovery during inspection', t => {
  const { owner, other, a, accounts, ledger, file, verify } = setup(t);
  prepareFilePublication(a.directory, file, Buffer.alloc(0), null, [], undefined, 'config').publish();
  const write = StateFileWriter.prototype.write;
  t.mock.method(StateFileWriter.prototype, 'write', function(this: StateFileWriter, ...args: Parameters<typeof write>) {
    if (this.file === ledger) {
      assert.match(other.inspect(accounts, verify).accounts[0].error!, /다른 프로세스|저장 중/);
      assert.equal(statSync(file).size, 0);
    }
    return write.apply(this, args);
  });
  owner.seedDefaults('codex', { model: 'common' });
  assert.equal(other.inspect(accounts, verify).accounts[0].applied, true);
  assert.equal(existsSync(file), false);
});

test('workspace validation and sync keep a verified empty profile until recovery can confirm its registration', t => {
  const { home, owner, directory, ledger, lock, file, a, accounts, verify } = setup(t);
  let registered = false;
  const workspace = new WorkspaceLinks(home, directory, resolve('dist-electron/launcher.cjs'), () => {
    if (!registered) throw new Error('fixture registration removed');
    return verify();
  });
  workspace.settings.validate(a);
  assert.ok(!existsSync(lock));
  prepareFilePublication(a.directory, file, Buffer.alloc(0), null, [], undefined, 'config').publish();
  const original = statSync(file);
  new StateFileWriter(ledger).withFileLockSync(claim => {
    claim();
    assert.throws(() => workspace.settings.validate(a), /다른 프로세스/);
    assert.throws(() => workspace.settings.sync(accounts, a, verify, directoryIdentity(home)), /다른 프로세스/);
  });
  assert.throws(() => workspace.settings.validate(a), /registration removed/);
  assert.equal(statSync(file).ino, original.ino);
  assert.ok(!existsSync(ledger));
  registered = true;
  workspace.settings.validate(a);
  assert.ok(!existsSync(file));
  owner.seedDefaults('claude', { model: 'next' });
  assert.equal(owner.effective(a).values.model, 'next');
});

test('first sharing rechecks registration inside the held lock before moving an empty profile', t => {
  const { owner, ledger, file, a, accounts, verify } = setup(t);
  prepareFilePublication(a.directory, file, Buffer.alloc(0), null, [], undefined, 'config').publish();
  let registered = true;
  const root = () => { if (!registered) throw new Error('fixture registration removed'); return verify(); };
  assert.throws(() => owner.prepareShared(accounts, a, root, undefined, () => { registered = false; }), /registration removed/);
  assert.equal(statSync(file).size, 0);
  assert.ok(!existsSync(ledger));
  registered = true;
  assert.ok(owner.prepareShared(accounts, a, root).firstSharing);
  assert.ok(!existsSync(file));
});

test('losing the first lock creation prevents a stale sharing backup', t => {
  const { owner, other, directory, ledger, lock, a, accounts, verify } = setup(t);
  writeFileSync(ledger, JSON.stringify({ version: 1, revision: 1, defaults: { claude: {}, codex: {} }, overrides: {}, applied: {} }));
  const backup = join(directory, 'cli-settings-before-sharing.json');
  assert.throws(() => owner.prepareShared(accounts, a, () => {
    other.seedDefaults('codex', { model: 'winner' });
    return verify();
  }), /다른 프로세스|저장 중/);
  assert.equal(existsSync(lock), true);
  assert.equal(existsSync(backup), false);
  const latest = readFileSync(ledger);
  assert.equal(JSON.parse(String(latest)).defaults.codex.model, 'winner');
  assert.equal(owner.prepareShared(accounts, a, verify).firstSharing, true);
  assert.deepEqual(readFileSync(backup), latest);
});

test('first sharing records matching profiles in one revision and keeps the first later edit', t => {
  const { home, owner, ledger, a, file } = setup(t);
  const profiles = [a, ...Array.from({ length: 23 }, () => account(home))];
  const root = (profile: typeof a) => directoryIdentity(profile.directory);
  const write = t.mock.method(StateFileWriter.prototype, 'write');
  assert.equal(owner.prepareShared(profiles, a, root).firstSharing, true);
  assert.equal(write.mock.calls.filter(call => call.this instanceof StateFileWriter && call.this.file === ledger).length, 1);
  const saved = JSON.parse(readFileSync(ledger, 'utf8'));
  assert.equal(saved.revision, 1);
  assert.deepEqual(Object.keys(saved.applied).sort(), profiles.map(p => p.id).sort());
  assert.ok(profiles.every(p => !existsSync(join(p.directory, 'settings.json'))));
  writeFileSync(file, '{"model":"changed"}');
  owner.prepareShared(profiles, a, root, { selectedOnly: true });
  assert.equal(owner.effective(a).values.model, 'changed');
  assert.equal(existsSync(join(profiles[1].directory, 'settings.json')), false);
});

test('first sharing cannot commit defaults changed during authorization', t => {
  const { owner, accounts, ledger, a, file, verify } = setup(t);
  writeFileSync(file, '{"model":"first"}');
  const replacement = '{"model":"second","theme":"custom"}';
  assert.throws(() => owner.prepareShared(accounts, a, verify, undefined, () => writeFileSync(file, replacement)), /직접 변경/);
  assert.equal(readFileSync(file, 'utf8'), replacement);
  assert.equal(existsSync(ledger), false);
  owner.prepareShared(accounts, a, verify);
  assert.equal(owner.effective(a).values.model, 'second');
});

test('a changed peer between matching groups is applied before inspecting the next group', t => {
  const { home, owner, other, ledger, a, file } = setup(t);
  const peer = account(home), later = account(home), profiles = [a, peer, later, account(home)];
  const peerFile = join(peer.directory, 'settings.json');
  const root = (profile: typeof a) => directoryIdentity(profile.directory);
  writeFileSync(peerFile, '{"model":"old"}');
  const write = t.mock.method(StateFileWriter.prototype, 'write');
  owner.prepareShared(profiles, a, profile => {
    if (profile === later) writeFileSync(peerFile, '{"model":"external"}');
    return root(profile);
  });
  assert.equal(write.mock.calls.filter(call => call.this instanceof StateFileWriter && call.this.file === ledger).length, 4);
  assert.equal(JSON.parse(readFileSync(peerFile, 'utf8')).model, 'external');
  other.prepareShared(profiles, peer, root);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).model, 'external');
});

test('after adopting an edit, a rejected launch keeps the next edit through restart', t => {
  const { home, directory, owner, other, a, accounts, verify, file } = setup(t);
  const workspace = new WorkspaceLinks(home, directory, resolve('dist-electron/launcher.cjs'), verify);
  const validated = () => ({ selectedOnly: true, validatedDigest: workspace.settings.validate(a) });
  writeFileSync(file, '{"model":"first"}');
  owner.prepareShared(accounts, a, verify, validated());
  writeFileSync(file, '{"model":"accepted"}');
  const late = '{"model":"late","other":true}';
  assert.throws(() => owner.prepareShared(accounts, a, verify, validated(), () => writeFileSync(file, late)), /변경/);
  assert.equal(other.effective(a).values.model, 'accepted');
  assert.equal(readFileSync(file, 'utf8'), late);
  other.prepareShared(accounts, a, verify, validated());
  assert.equal(readFileSync(file, 'utf8'), late);
  assert.equal(other.effective(a).values.model, 'late');
});

for (const otherEdit of [false, true]) {
  test(`a peer adding a model during publication keeps it for conflict resolution (other edit: ${otherEdit})`, t => {
    const { home, owner, other, a, file } = setup(t);
    const peer = account(home), profiles = [a, peer], peerFile = join(peer.directory, 'settings.json');
    const root = (profile: typeof a) => directoryIdentity(profile.directory);
    owner.prepareShared(profiles, a, root);
    writeFileSync(file, '{"model":"accepted"}');
    if (otherEdit) writeFileSync(peerFile, '{"effortLevel":"low"}');
    const late = otherEdit ? '{"effortLevel":"low","model":"different"}' : '{"model":"different"}';
    owner.prepareShared(profiles, a, root, undefined, () => writeFileSync(peerFile, late));
    assert.equal(readFileSync(peerFile, 'utf8'), late);
    assert.throws(() => other.prepareShared(profiles, a, root), /다르게 편집/);
    assert.equal(readFileSync(peerFile, 'utf8'), late);
    assert.equal(other.effective(a).values.model, 'accepted');
  });
}

test('a late edit of the selected account survives first sharing and the next read', t => {
  const { home, owner, other, a, file } = setup(t);
  const first = account(home), later = account(home), profiles = [first, later, a];
  writeFileSync(join(first.directory, 'settings.json'), '{"model":"old"}');
  const root = (profile: typeof a) => directoryIdentity(profile.directory);
  assert.throws(() => owner.prepareShared(profiles, a, profile => {
    if (profile === later) writeFileSync(file, '{"model":"external"}');
    return root(profile);
  }), /직접 변경/);
  assert.equal(other.refreshShared(profiles, { claude: a.id }, root).failures.size, 0);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).model, 'external');
  other.prepareShared(profiles, a, root);
  assert.equal(other.effective(a).values.model, 'external');
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).model, 'external');
});

test('a native change during the first ledger write keeps the original comparison on retry', t => {
  const { home, owner, other, ledger, a } = setup(t);
  const peer = account(home), profiles = [a, peer];
  const root = (profile: typeof a) => directoryIdentity(profile.directory);
  const file = join(peer.directory, 'settings.json');
  writeFileSync(file, '{"model":"old"}');
  const write = StateFileWriter.prototype.write;
  let changed = false;
  t.mock.method(StateFileWriter.prototype, 'write', function(this: StateFileWriter, ...args: Parameters<typeof write>) {
    const result = write.apply(this, args);
    if (this.file === ledger && !changed) {
      changed = true;
      writeFileSync(file, '{"model":"external"}');
    }
    return result;
  });
  owner.prepareShared(profiles, a, root);
  assert.equal(changed, true);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(ledger, 'utf8')).pending), [peer.id]);
  assert.throws(() => other.prepareShared(profiles, a, root), /직접 변경/);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).model, 'external');
});

test('a selected-only launch verifies the native file after the first ledger publication', t => {
  const { owner, other, file, ledger, a, accounts, verify } = setup(t);
  const write = StateFileWriter.prototype.write;
  t.mock.method(StateFileWriter.prototype, 'write', function(this: StateFileWriter, ...args: Parameters<typeof write>) {
    const result = write.apply(this, args);
    if (this.file === ledger && !existsSync(file)) writeFileSync(file, '{"model":"external"}');
    return result;
  });
  assert.throws(() => owner.prepareShared(accounts, a, verify, { selectedOnly: true }), /직접 변경/);
  other.prepareShared(accounts, a, verify, { selectedOnly: true });
  assert.equal(other.effective(a).values.model, 'external');
});

test('a different first-share ledger cannot supply new defaults during a peer write', t => {
  const { home, owner, ledger, a } = setup(t);
  const first = account(home), second = account(home);
  const file = (profile: typeof a) => join(profile.directory, 'settings.json');
  for (const profile of [first, second]) writeFileSync(file(profile), '{"model":"old"}');
  assert.throws(() => owner.prepareShared([a, first, second], a, profile => {
    if (profile === second) {
      const state = JSON.parse(readFileSync(ledger, 'utf8'));
      state.defaults.claude = { model: 'unexpected' };
      writeFileSync(ledger, JSON.stringify(state));
    }
    return directoryIdentity(profile.directory);
  }), /직접 변경/);
  assert.equal(JSON.parse(readFileSync(file(second), 'utf8')).model, 'old');
  assert.equal(JSON.parse(readFileSync(ledger, 'utf8')).applied[second.id], undefined);
});

test('only changed peers require a pending publication and its recovery on first sharing', t => {
  const { home, owner, other, ledger, a, file } = setup(t);
  const peer = account(home), profiles = [a, peer];
  const root = (profile: typeof a) => directoryIdentity(profile.directory);
  const peerFile = join(peer.directory, 'settings.json');
  writeFileSync(file, '{"model":"shared"}');
  writeFileSync(peerFile, '{"model":"old","theme":"private"}');
  const write = StateFileWriter.prototype.write;
  let interrupted = false;
  t.mock.method(StateFileWriter.prototype, 'write', function(this: StateFileWriter, ...args: Parameters<typeof write>) {
    if (this.file === ledger && !interrupted && JSON.parse(readFileSync(peerFile, 'utf8')).model === 'shared') {
      interrupted = true;
      throw new Error('interrupted after publication');
    }
    return write.apply(this, args);
  });
  owner.prepareShared(profiles, a, root);
  assert.equal(interrupted, true);
  const pending = JSON.parse(readFileSync(ledger, 'utf8'));
  assert.deepEqual(Object.keys(pending.applied), [a.id]);
  assert.deepEqual(Object.keys(pending.pending), [peer.id]);
  other.prepareShared(profiles, peer, root);
  const recovered = JSON.parse(readFileSync(ledger, 'utf8'));
  assert.deepEqual(recovered.pending, {});
  assert.equal(recovered.applied[peer.id].values.model, 'shared');
  assert.deepEqual(JSON.parse(readFileSync(peerFile, 'utf8')), { model: 'shared', theme: 'private' });
});

test('a changed settings directory is rejected before creating the lock', t => {
  const { owner, directory, ledger, lock } = setup(t);
  renameSync(directory, directory + '-prior');
  mkdirSync(directory, { mode: 0o700 });
  assert.throws(() => owner.seedDefaults('claude', { model: 'first' }), /폴더/);
  for (const path of [ledger, lock, join(directory + '-prior', 'cli-settings.json.lock')]) assert.equal(existsSync(path), false);
});

test('repair of a verified empty file rechecks its original metadata inside the claim', t => {
  const { a, file } = setup(t);
  prepareFilePublication(a.directory, file, Buffer.alloc(0), null, [], undefined, 'config').publish();
  const original = statSync(file);
  assert.throws(() => readProfileConfiguration(a.directory, 'settings.json', undefined, undefined, repair => {
    chmodSync(file, 0o400);
    repair();
  }), /변경/);
  assert.equal(statSync(file).ino, original.ino);
  assert.equal(statSync(file).mode & 0o777, 0o400);
  assert.equal(statSync(file).size, 0);
});

test('an external profile edit after the intent is saved survives both publication and retry', t => {
  const { owner, other, ledger, a, accounts, verify, file } = setup(t);
  const write = StateFileWriter.prototype.write;
  const external = '{"model":"external","hooks":{"Stop":[]}}';
  t.mock.method(StateFileWriter.prototype, 'write', function(this: StateFileWriter, ...args: Parameters<typeof write>) {
    const result = write.apply(this, args);
    if (this.file === ledger && JSON.parse(String(args[0])).pending?.[a.id]) writeFileSync(file, external);
    return result;
  });
  const view = owner.update(accounts, 'claude', { model: 'app' }, 0, verify);
  assert.equal(view.accounts[0].applied, false);
  const pending = readFileSync(ledger);
  assert.equal(JSON.parse(String(pending)).pending[a.id].values.model, 'app');
  assert.equal(readFileSync(file, 'utf8'), external);
  assert.throws(() => other.apply(a, verify), /직접 변경/);
  assert.equal(readFileSync(file, 'utf8'), external);
  assert.deepEqual(readFileSync(ledger), pending);
  const next = other.inspect(accounts, verify);
  const adopted = other.update(accounts, 'claude', {}, next.revision, verify, undefined, false, a.id, true, next.observations);
  assert.equal(adopted.accounts[0].applied, true);
  assert.deepEqual(adopted.accounts[0].overrides, { model: 'external' });
  assert.equal(JSON.parse(readFileSync(ledger, 'utf8')).pending[a.id], undefined);
  owner.prepareShared(accounts, a, verify);
  assert.equal(readFileSync(file, 'utf8'), external);
});

test('adoption only supersedes a conflicting pending save after inspecting supported profile values', t => {
  const { owner, other, ledger, a, accounts, verify, file } = setup(t);
  writeFileSync(file, '{"model":"initial"}');
  owner.prepareShared(accounts, a, verify);
  const write = StateFileWriter.prototype.write;
  const interrupted = t.mock.method(StateFileWriter.prototype, 'write', function(this: StateFileWriter, ...args: Parameters<typeof write>) {
    const result = write.apply(this, args);
    if (this.file === ledger && JSON.parse(String(args[0])).pending?.[a.id]) throw new Error('interrupted before publication');
    return result;
  });
  const view = owner.inspect(accounts, verify);
  const result = owner.update(accounts, 'claude', { model: 'requested' }, view.revision, verify, undefined, false, a.id);
  assert.equal(result.accounts[0].applied, false);
  interrupted.mock.restore();
  const before = readFileSync(ledger);
  const adopt = (observations?: Record<string, string>) =>
    other.update(accounts, 'claude', {}, result.revision, verify, undefined, false, a.id, true, observations);
  writeFileSync(file, '{"model":"local"}');
  assert.throws(() => adopt(), /직접 변경/);
  const stale = other.inspect(accounts, verify);
  writeFileSync(file, '{"model":"later"}');
  assert.throws(() => adopt(stale.observations), /직접 변경/);
  for (const text of ['{"model":{}}', '{"hooks":{}}', undefined]) {
    if (text) writeFileSync(file, text); else unlinkSync(file);
    assert.throws(() => adopt(other.inspect(accounts, verify).observations), /직접 변경|표현할 수 없는/);
    assert.deepEqual(readFileSync(ledger), before);
    assert.equal(existsSync(file) ? readFileSync(file, 'utf8') : undefined, text);
  }
  const external = '{"model":"later","hooks":{"Stop":[]}}';
  writeFileSync(file, external);
  const accepted = adopt(other.inspect(accounts, verify).observations);
  assert.equal(accepted.accounts[0].applied, true);
  assert.deepEqual(accepted.accounts[0].overrides, { model: 'later' });
  assert.deepEqual(accepted.defaults.claude, { model: 'initial' });
  owner.prepareShared(accounts, a, verify);
  assert.equal(readFileSync(file, 'utf8'), external);
  const saved = owner.update(accounts, 'claude', { model: 'next' }, accepted.revision, verify, undefined, false, a.id);
  assert.equal(saved.accounts[0].applied, true);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { model: 'next', hooks: { Stop: [] } });
});

test('adoption conflicts with a pending save for another provider or an unverified publication', t => {
  const { owner, ledger, a, accounts, verify, file } = setup(t);
  const external = '{"model":"edited"}';
  writeFileSync(file, external);
  for (const provider of ['codex', 'claude']) {
    const after = provider === 'claude' ? createHash('sha256').update(external).digest('hex') : '0'.repeat(64);
    const pending = { provider, before: null, after, values: { model: 'edited' }, originals: {} };
    const initial = JSON.stringify({ version: 1, revision: 1, defaults: { claude: {}, codex: {} },
      overrides: {}, applied: {}, pending: { [a.id]: pending } });
    writeFileSync(ledger, initial);
    const view = owner.inspect(accounts, verify);
    assert.throws(() => owner.update(accounts, 'claude', {}, view.revision, verify, undefined, false, a.id, true, view.observations), /직접 변경/);
    assert.equal(readFileSync(file, 'utf8'), external);
    assert.equal(readFileSync(ledger, 'utf8'), initial);
  }
});
