import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, symlinkSync, lstatSync, unlinkSync, renameSync, fstatSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { directoryIdentity } from '../electron/file-publication';
import { StateFileWriter } from '../electron/state-file';
import { SharedSkills } from '../electron/shared-skills';
import { Store } from '../electron/store';
import { account, temporary, profileGuard } from './helpers';

const write = (path: string, content: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, content); };
test('skill readback distinguishes a temporary profile rescan from a confirmed change', async t => {
  const home = temporary(t), a = account(home);
  const manager = new SharedSkills(home, join(home, '.swapdesk'), () => directoryIdentity(a.directory));
  t.after(() => manager.shutdown());
  const confirmed = await manager.refreshStatus([a]);
  assert.equal(confirmed[0].checking, undefined);
  write(join(a.directory, 'unrelated'), 'updated');
  assert.equal(manager.status([a])[0].checking, true);
  assert.deepEqual(await manager.refreshStatus([a]), confirmed);
});

test('empty skill lists require no profile checks or status notifications, including after the last removal', async t => {
  const home = temporary(t), a = account(home), directory = join(home, '.swapdesk');
  let changes = 0, checked = 0;
  const verify = () => directoryIdentity(a.directory);
  const manager = new SharedSkills(home, directory, verify, verify, () => { changes++; }, () => { checked++; return verify; });
  t.after(() => manager.shutdown());
  assert.deepEqual(manager.status([]), []);
  assert.deepEqual(await manager.refreshStatus([]), []);
  assert.equal(checked, 0);
  assert.equal(changes, 0);
  assert.equal((await manager.refreshStatus([a]))[0].accountId, a.id);
  const previous = { checked, changes };
  assert.ok(checked && changes);
  assert.deepEqual(manager.status([]), []);
  assert.deepEqual(await manager.refreshStatus([]), []);
  assert.deepEqual({ checked, changes }, previous);
});

test('shared skills merge account-only files, reflect future add/update/delete, and restore originals across restart', async t => {
  const home = temporary(t), a = account(home), base = join(home, '.claude/skills'), personal = join(a.directory, 'skills');
  write(join(base, 'shared/SKILL.md'), 'v1'); write(join(personal, 'private/SKILL.md'), 'private'); write(join(personal, 'shared/SKILL.md'), 'v1');
  const manager = new SharedSkills(home, join(home, '.swapdesk'), profileGuard(home, join(home, '.swapdesk'), () => [a])); manager.sync([a], true);
  assert.equal((await manager.refreshStatus([a]))[0].status, 'shared'); assert.ok(lstatSync(personal).isSymbolicLink());
  assert.equal(readFileSync(join(base, 'private/SKILL.md'), 'utf8'), 'private');
  write(join(base, 'shared/SKILL.md'), 'v2'); write(join(base, 'new/SKILL.md'), 'new'); unlinkSync(join(base, 'private/SKILL.md'));
  assert.equal(readFileSync(join(personal, 'shared/SKILL.md'), 'utf8'), 'v2'); assert.ok(existsSync(join(personal, 'new/SKILL.md'))); assert.ok(!existsSync(join(personal, 'private/SKILL.md')));
  new SharedSkills(home, join(home, '.swapdesk'), profileGuard(home, join(home, '.swapdesk'), () => [a])).sync([{ ...a, name: 'Renamed' }], false);
  assert.ok(!lstatSync(personal).isSymbolicLink()); assert.equal(readFileSync(join(personal, 'shared/SKILL.md'), 'utf8'), 'v1'); assert.equal(readFileSync(join(personal, 'private/SKILL.md'), 'utf8'), 'private');
  assert.equal(readFileSync(join(base, 'shared/SKILL.md'), 'utf8'), 'v2');
});

for (const provider of ['claude', 'codex'] as const) test(`${provider} skills deleted while shared stay deleted when sharing is turned on again`, async t => {
  const home = temporary(t), accounts = [account(home, { provider }), account(home, { provider })], directory = join(home, '.swapdesk');
  const base = join(home, `.${provider}/skills`), [personal, other] = accounts.map(a => join(a.directory, 'skills'));
  const manager = () => { const skills = new SharedSkills(home, directory, profileGuard(home, directory, () => accounts)); t.after(() => skills.shutdown()); return skills; };
  const shared = async (skills: SharedSkills) => assert.deepEqual((await skills.refreshStatus(accounts)).map(link => [link.status, link.error]), [['shared', undefined], ['shared', undefined]]);
  for (const name of ['deleted', 'edited', 'kept']) write(join(personal, name, 'SKILL.md'), name);
  write(join(personal, 'kept/notes.md'), 'notes'); write(join(other, 'deleted/SKILL.md'), 'deleted');
  const first = manager(); first.sync(accounts, true); await shared(first);
  for (const path of ['deleted', 'edited', 'kept/notes.md']) rmSync(join(base, path), { recursive: true });
  write(join(base, 'added/SKILL.md'), 'added');

  manager().sync(accounts, false);
  assert.deepEqual(readdirSync(personal).sort(), ['deleted', 'edited', 'kept']);
  write(join(personal, 'edited/SKILL.md'), 'changed after sharing'); write(join(personal, 'created/SKILL.md'), 'created');

  for (let i = 0; i < 2; i++) {
    const again = manager(); again.sync(accounts, true); await shared(again);
    assert.deepEqual(readdirSync(base).sort(), ['added', 'created', 'edited', 'kept']);
    assert.deepEqual(readdirSync(join(base, 'kept')), ['SKILL.md']);
    assert.equal(readFileSync(join(base, 'edited/SKILL.md'), 'utf8'), 'changed after sharing');
    manager().sync(accounts, false);
    assert.equal(readFileSync(join(personal, 'deleted/SKILL.md'), 'utf8'), 'deleted');
    assert.equal(readFileSync(join(personal, 'kept/notes.md'), 'utf8'), 'notes');
  }
});

for (const provider of ['claude', 'codex'] as const) test(`${provider} skills edited while shared keep the shared version when sharing is turned on again`, async t => {
  const home = temporary(t), a = account(home, { provider }), directory = join(home, '.swapdesk');
  const base = join(home, `.${provider}/skills`), personal = join(a.directory, 'skills');
  const sync = async (enabled: boolean) => {
    const skills = new SharedSkills(home, directory, profileGuard(home, directory, () => [a])); t.after(() => skills.shutdown());
    skills.sync([a], enabled); return (await skills.refreshStatus([a]))[0];
  };
  for (const name of ['edited', 'replaced', 'same']) write(join(personal, name, 'SKILL.md'), 'v1');
  assert.equal((await sync(true)).status, 'shared');
  write(join(base, 'edited/SKILL.md'), 'v2');
  rmSync(join(base, 'replaced'), { recursive: true }); write(join(base, 'replaced'), 'a file now');
  for (let i = 0; i < 2; i++) {
    await sync(false);
    // The account keeps its own copies while sharing is off.
    for (const name of ['edited', 'replaced', 'same']) assert.equal(readFileSync(join(personal, name, 'SKILL.md'), 'utf8'), 'v1');
    const link = await sync(true); assert.deepEqual([link.status, link.error], ['shared', undefined]);
    assert.equal(readFileSync(join(base, 'edited/SKILL.md'), 'utf8'), 'v2');
    assert.equal(readFileSync(join(base, 'replaced'), 'utf8'), 'a file now');
  }
  // Both sides changed: neither version is chosen for the user.
  await sync(false); write(join(personal, 'edited/SKILL.md'), 'v3');
  assert.match((await sync(true)).error ?? '', /공통 폴더와 내용이 다릅니다: edited\/SKILL\.md/);
  assert.equal(readFileSync(join(base, 'edited/SKILL.md'), 'utf8'), 'v2'); assert.equal(readFileSync(join(personal, 'edited/SKILL.md'), 'utf8'), 'v3');
});

test('removing an account restores its skills without leaving a record of deleted ones', async t => {
  const home = temporary(t), a = account(home), directory = join(home, '.swapdesk'), personal = join(a.directory, 'skills');
  write(join(personal, 'own/SKILL.md'), 'own');
  const skills = new SharedSkills(home, directory, profileGuard(home, directory, () => [a])); t.after(() => skills.shutdown());
  skills.sync([a], true); rmSync(join(home, '.claude/skills/own'), { recursive: true });
  skills.disconnectRemoved(a, directoryIdentity(a.directory));
  assert.equal(readFileSync(join(personal, 'own/SKILL.md'), 'utf8'), 'own');
  assert.deepEqual(readdirSync(join(directory, 'skill-links')), []);
});

test('a missing common skill folder is not taken for deleted skills', async t => {
  const home = temporary(t), a = account(home), directory = join(home, '.swapdesk'), base = join(home, '.claude/skills'), personal = join(a.directory, 'skills');
  write(join(personal, 'own/SKILL.md'), 'own');
  const skills = new SharedSkills(home, directory, profileGuard(home, directory, () => [a])); t.after(() => skills.shutdown());
  skills.sync([a], true); rmSync(base, { recursive: true });
  skills.sync([a], false); skills.sync([a], true);
  assert.equal((await skills.refreshStatus([a]))[0].status, 'shared');
  assert.equal(readFileSync(join(base, 'own/SKILL.md'), 'utf8'), 'own');
});

test('skill folders opened in Finder are shared and restored with their own window settings', async t => {
  const home = temporary(t), a = account(home), base = join(home, '.claude/skills'), personal = join(a.directory, 'skills'), directory = join(home, '.swapdesk');
  for (const root of [base, personal]) write(join(root, 'one/SKILL.md'), 'same');
  write(join(base, '.DS_Store'), 'window A'); write(join(personal, '.DS_Store'), 'window B'); write(join(personal, 'one/.DS_Store'), 'window C');
  const manager = new SharedSkills(home, directory, profileGuard(home, directory, () => [a])); t.after(() => manager.shutdown());
  manager.sync([a], true);
  const [link] = await manager.refreshStatus([a]); assert.equal(link.status, 'shared', link.error);
  assert.equal(readFileSync(join(base, '.DS_Store'), 'utf8'), 'window A');
  manager.sync([a], false);
  assert.equal(readFileSync(join(personal, '.DS_Store'), 'utf8'), 'window B'); assert.equal(readFileSync(join(personal, 'one/.DS_Store'), 'utf8'), 'window C');
});

test('conflicting skills and foreign links are preserved, no partial merge; resolving conflict permits retry', async t => {
  const home = temporary(t), a = account(home), base = join(home, '.claude/skills'), personal = join(a.directory, 'skills');
  write(join(base, 'same/SKILL.md'), 'canonical'); write(join(personal, 'same/SKILL.md'), 'account'); write(join(personal, 'only/SKILL.md'), 'only');
  const manager = new SharedSkills(home, join(home, '.swapdesk'), profileGuard(home, join(home, '.swapdesk'), () => [a])); manager.sync([a], true);
  assert.equal((await manager.refreshStatus([a]))[0].status, 'conflict'); assert.equal(readFileSync(join(base, 'same/SKILL.md'), 'utf8'), 'canonical'); assert.ok(!existsSync(join(base, 'only')));
  assert.equal(readFileSync(join(personal, 'same/SKILL.md'), 'utf8'), 'account');
  write(join(personal, 'same/SKILL.md'), 'canonical'); manager.sync([a], true); assert.equal((await manager.refreshStatus([a]))[0].status, 'shared');
  const foreign = join(home, 'foreign'); mkdirSync(foreign); unlinkSync(personal); symlinkSync(foreign, personal);
  manager.sync([a], false); assert.equal((await manager.refreshStatus([a]))[0].status, 'conflict'); assert.ok(lstatSync(personal).isSymbolicLink()); assert.ok(existsSync((await manager.refreshStatus([a]))[0].backup!));
});

test('empty profiles, preexisting shared links, interrupted moves, and source cycles recover without deleting user data', async t => {
  const home = temporary(t), a = account(home), base = join(home, '.claude/skills'), personal = join(a.directory, 'skills');
  const manager = new SharedSkills(home, join(home, '.swapdesk'), profileGuard(home, join(home, '.swapdesk'), () => [a])); manager.sync([a], true); manager.sync([a], true); manager.sync([a], false);
  assert.ok(!existsSync(personal));
  symlinkSync(base, personal); manager.sync([a], true); manager.sync([a], false); assert.ok(lstatSync(personal).isSymbolicLink()); unlinkSync(personal);
  write(join(personal, 'own/SKILL.md'), 'original'); manager.sync([a], true); unlinkSync(personal);
  new SharedSkills(home, join(home, '.swapdesk'), profileGuard(home, join(home, '.swapdesk'), () => [a])).sync([a], true); assert.ok(lstatSync(personal).isSymbolicLink()); manager.sync([a], false);
  const movedBase = `${base}-moved`; renameSync(base, movedBase); symlinkSync(personal, base);
  manager.sync([a], true); assert.equal((await manager.refreshStatus([a]))[0].status, 'conflict'); assert.equal(readFileSync(join(personal, 'own/SKILL.md'), 'utf8'), 'original');
});

test('upgrading settings preserves user values and adopts defaults for new presentation controls', async t => {
  const home = temporary(t), store = new Store(home);
  const saved = JSON.parse(readFileSync(store.file, 'utf8')); saved.settings = { claudePath: '/custom/claude', closeToTray: false }; writeFileSync(store.file, JSON.stringify(saved));
  const upgraded = new Store(home); assert.equal(upgraded.state.settings.claudePath, '/custom/claude'); assert.equal(upgraded.state.settings.closeToTray, false);
  assert.equal(upgraded.state.settings.unifiedStatusline, true); assert.equal(upgraded.state.settings.sharedSkills, true);
});

test('fixed manifest temporary symlink stays foreign and cannot redirect publication', async t => {
  const home = temporary(t), a = account(home), directory = join(home, '.swapdesk');
  const base = join(home, '.claude/skills'), personal = join(a.directory, 'skills');
  write(join(base, 'common/SKILL.md'), 'common'); write(join(personal, 'private/SKILL.md'), 'private');
  const file = join(directory, 'skill-links', `${a.id}.json`), sentinel = join(home, 'foreign');
  mkdirSync(dirname(file), { recursive: true }); writeFileSync(sentinel, 'FOREIGN_BYTES'); symlinkSync(sentinel, `${file}.tmp`);
  const manager = new SharedSkills(home, directory, () => directoryIdentity(a.directory));
  manager.sync([a], true);
  assert.equal(readFileSync(sentinel, 'utf8'), 'FOREIGN_BYTES'); assert.ok(lstatSync(`${file}.tmp`).isSymbolicLink());
  assert.ok(lstatSync(file).isFile()); assert.equal(lstatSync(file).mode & 0o777, 0o600);
  assert.equal((await manager.refreshStatus([a]))[0].status, 'shared');
  new SharedSkills(home, directory, () => directoryIdentity(a.directory)).sync([a], false);
  assert.equal(readFileSync(join(personal, 'private/SKILL.md'), 'utf8'), 'private'); assert.ok(!lstatSync(personal).isSymbolicLink());
});

test('Codex system skills stay in the original backup and restore after shared restart readback', async t => {
  const home = temporary(t), a = account(home, { provider: 'codex' }), directory = join(home, '.swapdesk'), base = join(home, '.codex/skills'), personal = join(a.directory, 'skills');
  write(join(base, '.system/default/SKILL.md'), 'DEFAULT_SYSTEM_BYTES'); write(join(base, 'common/SKILL.md'), 'COMMON_BYTES');
  write(join(personal, '.system/private/SKILL.md'), 'ACCOUNT_SYSTEM_BYTES'); write(join(personal, 'private/SKILL.md'), 'PRIVATE_BYTES');
  const manager = new SharedSkills(home, directory, () => directoryIdentity(a.directory)); manager.sync([a], true);
  assert.equal((await manager.refreshStatus([a]))[0].status, 'shared'); assert.ok(lstatSync(personal).isSymbolicLink());
  assert.equal(readFileSync(join(personal, '.system/default/SKILL.md'), 'utf8'), 'DEFAULT_SYSTEM_BYTES'); assert.ok(!existsSync(join(base, '.system/private')));
  assert.equal(readFileSync(join(base, 'private/SKILL.md'), 'utf8'), 'PRIVATE_BYTES');
  const backup = join(a.directory, `skills.swapdesk-backup-${a.id}`); assert.equal(readFileSync(join(backup, '.system/private/SKILL.md'), 'utf8'), 'ACCOUNT_SYSTEM_BYTES');
  const restarted = new SharedSkills(home, directory, () => directoryIdentity(a.directory)); assert.equal((await restarted.refreshStatus([a]))[0].status, 'shared'); restarted.sync([a], false);
  assert.equal((await restarted.refreshStatus([a]))[0].status, 'local'); assert.ok(!lstatSync(personal).isSymbolicLink()); assert.equal(readFileSync(join(personal, '.system/private/SKILL.md'), 'utf8'), 'ACCOUNT_SYSTEM_BYTES');
  assert.ok(!existsSync(join(personal, '.system/default'))); assert.equal(readFileSync(join(base, '.system/default/SKILL.md'), 'utf8'), 'DEFAULT_SYSTEM_BYTES'); assert.ok(!existsSync(join(base, '.system/private')));
  assert.equal(readFileSync(join(personal, 'private/SKILL.md'), 'utf8'), 'PRIVATE_BYTES'); assert.ok(!existsSync(backup));
});

for (const replacement of ['symlink', 'directory'] as const) test(`pinned manifest root refuses ${replacement} replacement before provider mutation`, async t => {
  const home = temporary(t), a = account(home), directory = join(home, '.swapdesk'), original = `${directory}-original`, foreign = join(home, 'foreign');
  mkdirSync(directory); mkdirSync(foreign); write(join(a.directory, 'skills/private/SKILL.md'), 'PRIVATE_BYTES');
  write(join(home, '.claude/skills/common/SKILL.md'), 'COMMON_BYTES'); write(join(foreign, 'sentinel'), 'FOREIGN_BYTES');
  const manager = new SharedSkills(home, directory, () => directoryIdentity(a.directory));
  renameSync(directory, original); replacement === 'symlink' ? symlinkSync(foreign, directory) : mkdirSync(directory);
  manager.sync([a], true);
  assert.equal((await manager.refreshStatus([a]))[0].status, 'conflict'); assert.ok(!lstatSync(join(a.directory, 'skills')).isSymbolicLink());
  assert.equal(readFileSync(join(a.directory, 'skills/private/SKILL.md'), 'utf8'), 'PRIVATE_BYTES');
  assert.ok(!existsSync(join(home, '.claude/skills/private'))); assert.equal(readFileSync(join(foreign, 'sentinel'), 'utf8'), 'FOREIGN_BYTES');
  assert.ok(!existsSync(join(directory, 'skill-links', `${a.id}.json`)));
});

test('a foreign manifest symlink cannot authorize disconnect or be deleted', async t => {
  const home = temporary(t), a = account(home), directory = join(home, '.swapdesk'); mkdirSync(directory);
  write(join(a.directory, 'skills/private/SKILL.md'), 'private');
  const manager = new SharedSkills(home, directory, () => directoryIdentity(a.directory)); manager.sync([a], true);
  const file = join(directory, 'skill-links', `${a.id}.json`), foreign = join(home, 'foreign-manifest'), bytes = readFileSync(file);
  writeFileSync(foreign, bytes); unlinkSync(file); symlinkSync(foreign, file);
  manager.sync([a], false);
  assert.equal((await manager.refreshStatus([a]))[0].status, 'conflict'); assert.ok(lstatSync(file).isSymbolicLink());
  assert.deepEqual(readFileSync(foreign), bytes); assert.ok(lstatSync(join(a.directory, 'skills')).isSymbolicLink());
  assert.ok(existsSync(join(a.directory, `skills.swapdesk-backup-${a.id}`, 'private/SKILL.md')));
});

for (const relation of ['account', 'parent', 'destination', 'descendant'] as const) test(`canonical source ${relation} overlap preserves every provider file`, async t => {
  const home = temporary(t), a = account(home), directory = join(home, '.swapdesk'), personal = join(a.directory, 'skills'); mkdirSync(directory);
  write(join(personal, 'private/SKILL.md'), 'PRIVATE_BYTES'); mkdirSync(join(personal, 'child'));
  const base = join(home, '.claude/skills'); mkdirSync(dirname(base), { recursive: true });
  const target = relation === 'account' ? a.directory : relation === 'parent' ? home : relation === 'destination' ? personal : join(personal, 'child');
  symlinkSync(target, base);
  const manager = new SharedSkills(home, directory, () => directoryIdentity(a.directory)); manager.sync([a], true);
  assert.equal((await manager.refreshStatus([a]))[0].status, 'conflict'); assert.ok(!lstatSync(personal).isSymbolicLink());
  assert.equal(readFileSync(join(personal, 'private/SKILL.md'), 'utf8'), 'PRIVATE_BYTES');
  assert.ok(!existsSync(join(a.directory, `skills.swapdesk-backup-${a.id}`))); assert.ok(!existsSync(join(directory, 'skill-links', `${a.id}.json`)));
});

test('indirect ancestor refusal precedes manifest publication even with a pending storage failure', async t => {
  const home = temporary(t), a = account(home), directory = join(home, '.swapdesk'), personal = join(a.directory, 'skills'), bridge = join(home, 'indirect-account-root'), base = join(home, '.claude/skills');
  write(join(personal, 'private/SKILL.md'), 'PRIVATE_BYTES'); mkdirSync(dirname(base), { recursive: true }); symlinkSync(a.directory, bridge); symlinkSync(bridge, base);
  const sourceInode = lstatSync(base).ino, bridgeInode = lstatSync(bridge).ino, personalInode = lstatSync(personal).ino;
  const manager = new SharedSkills(home, directory, () => directoryIdentity(a.directory)); let writes = 0;
  const injection = t.mock.method(StateFileWriter.prototype, 'write', () => { writes++; throw new Error('controlled pending manifest storage failure'); });
  try { manager.sync([a], true); } finally { injection.mock.restore(); }
  const result = (await manager.refreshStatus([a]))[0]; assert.equal(result.status, 'conflict'); assert.match(result.error!, /순환/); assert.equal(writes, 0);
  assert.equal(lstatSync(base).ino, sourceInode); assert.equal(lstatSync(bridge).ino, bridgeInode); assert.equal(lstatSync(personal).ino, personalInode); assert.ok(!lstatSync(personal).isSymbolicLink());
  assert.equal(readFileSync(join(personal, 'private/SKILL.md'), 'utf8'), 'PRIVATE_BYTES'); assert.ok(!existsSync(join(a.directory, `skills.swapdesk-backup-${a.id}`))); assert.ok(!existsSync(join(directory, 'skill-links', `${a.id}.json`)));
});

test('default profile no-op and disjoint external source aliases remain supported', async t => {
  const home = temporary(t), directory = join(home, '.swapdesk'); mkdirSync(directory);
  const defaultAccount = account(home, { owned: false, slug: 'default', directory: join(home, '.claude') });
  write(join(defaultAccount.directory, 'skills/common/SKILL.md'), 'common');
  const manager = new SharedSkills(home, directory, a => directoryIdentity(a.directory)); manager.sync([defaultAccount], true);
  assert.equal((await manager.refreshStatus([defaultAccount]))[0].status, 'shared'); assert.ok(!lstatSync(join(defaultAccount.directory, 'skills')).isSymbolicLink());
  const a = account(home), external = join(home, 'skills-external'), base = join(home, '.claude/skills'); renameSync(base, external); symlinkSync(external, base);
  manager.sync([a], true); assert.equal((await manager.refreshStatus([a]))[0].status, 'shared'); manager.sync([a], false);
  assert.equal(readFileSync(join(external, 'common/SKILL.md'), 'utf8'), 'common');
});

for (const failure of ['not-published', 'published-verified', 'publication-unknown'] as const) test(`manifest ${failure} preserves originals and has an explicit retry boundary`, async t => {
  const home = temporary(t), a = account(home), directory = join(home, '.swapdesk'), file = join(directory, 'skill-links', `${a.id}.json`), personal = join(a.directory, 'skills');
  mkdirSync(dirname(file), { recursive: true }); write(join(personal, 'private/SKILL.md'), 'PRIVATE_BYTES');
  const base = join(home, '.claude/skills'); write(join(base, 'common/SKILL.md'), 'COMMON_BYTES');
  const foreign = join(home, 'foreign'), retained = join(home, 'retained-manifest'); writeFileSync(foreign, 'FOREIGN_BYTES');
  const manager = new SharedSkills(home, directory, () => directoryIdentity(a.directory)), originalWrite = StateFileWriter.prototype.write;
  const injection = t.mock.method(StateFileWriter.prototype, 'write', function(this: StateFileWriter, bytes: string | Buffer) {
    if (this.file !== file) return originalWrite.call(this, bytes);
    const io = (this as any).io, rename = io.renameSync, sync = io.fsyncSync;
    const operation = failure === 'published-verified' ? t.mock.method(io, 'fsyncSync', (fd: number) => { sync(fd); if (fstatSync(fd).isDirectory()) throw new Error('controlled directory sync failure'); })
      : t.mock.method(io, 'renameSync', (from: string, to: string) => {
        if (failure === 'not-published') throw new Error('controlled pre-publication failure');
        rename(from, to); rename(to, retained); symlinkSync(foreign, to);
      });
    try { return originalWrite.call(this, bytes); } finally { operation.mock.restore(); }
  });
  manager.sync([a], true); injection.mock.restore();
  assert.equal((await manager.refreshStatus([a]))[0].status, 'conflict'); assert.ok(!lstatSync(personal).isSymbolicLink());
  assert.equal(readFileSync(join(personal, 'private/SKILL.md'), 'utf8'), 'PRIVATE_BYTES'); assert.ok(!existsSync(join(a.directory, `skills.swapdesk-backup-${a.id}`)));
  assert.equal(readFileSync(foreign, 'utf8'), 'FOREIGN_BYTES');
  assert.equal(readFileSync(join(base, 'common/SKILL.md'), 'utf8'), 'COMMON_BYTES'); assert.equal(readFileSync(join(base, 'private/SKILL.md'), 'utf8'), 'PRIVATE_BYTES');
  if (failure === 'publication-unknown') {
    const originalRecord = readFileSync(retained); unlinkSync(file); writeFileSync(file, originalRecord, { mode: 0o600 });
    manager.sync([a], true); manager.sync([a], false); assert.ok(!lstatSync(personal).isSymbolicLink());
    assert.deepEqual(readFileSync(file), originalRecord);
    new SharedSkills(home, directory, () => directoryIdentity(a.directory)).sync([a], true);
  } else { assert.equal(existsSync(file), failure === 'published-verified'); manager.sync([a], true); }
  const resumed = new SharedSkills(home, directory, () => directoryIdentity(a.directory)); assert.equal((await resumed.refreshStatus([a]))[0].status, 'shared'); resumed.sync([a], false);
  assert.equal(readFileSync(join(personal, 'private/SKILL.md'), 'utf8'), 'PRIVATE_BYTES'); assert.ok(!lstatSync(personal).isSymbolicLink());
  assert.equal(readFileSync(join(base, 'common/SKILL.md'), 'utf8'), 'COMMON_BYTES'); assert.equal(readFileSync(join(base, 'private/SKILL.md'), 'utf8'), 'PRIVATE_BYTES');
});

for (const replacement of ['symlink', 'directory'] as const) test(`pinned skill-links child refuses ${replacement} replacement`, async t => {
  const home = temporary(t), a = account(home), directory = join(home, '.swapdesk'), links = join(directory, 'skill-links'), moved = `${links}-original`, foreign = join(home, 'foreign');
  mkdirSync(links, { recursive: true }); mkdirSync(foreign); write(join(a.directory, 'skills/private/SKILL.md'), 'PRIVATE_BYTES');
  write(join(home, '.claude/skills/common/SKILL.md'), 'COMMON_BYTES');
  const manager = new SharedSkills(home, directory, () => directoryIdentity(a.directory)); renameSync(links, moved);
  replacement === 'symlink' ? symlinkSync(foreign, links) : mkdirSync(links);
  manager.sync([a], true); assert.equal((await manager.refreshStatus([a]))[0].status, 'conflict');
  assert.equal(readFileSync(join(a.directory, 'skills/private/SKILL.md'), 'utf8'), 'PRIVATE_BYTES'); assert.ok(!existsSync(join(home, '.claude/skills/private')));
  assert.ok(!existsSync(join(links, `${a.id}.json`)));
});

test('an initial linked metadata child reports a local conflict without failing construction', async t => {
  const home = temporary(t), a = account(home), directory = join(home, '.swapdesk'), foreign = join(home, 'foreign'); mkdirSync(directory); mkdirSync(foreign); symlinkSync(foreign, join(directory, 'skill-links'));
  const manager = new SharedSkills(home, directory, () => directoryIdentity(a.directory)); manager.sync([a], true);
  assert.equal((await manager.refreshStatus([a]))[0].status, 'conflict'); assert.ok(!existsSync(join(home, '.claude/skills'))); assert.ok(!existsSync(join(foreign, `${a.id}.json`)));
});

test('restart reports an already unsafe ancestor link as conflict without deleting it', async t => {
  const home = temporary(t), a = account(home), directory = join(home, '.swapdesk'), base = join(home, '.claude/skills'), personal = join(a.directory, 'skills');
  mkdirSync(directory); mkdirSync(dirname(base), { recursive: true }); symlinkSync(a.directory, base); symlinkSync(base, personal);
  const manager = new SharedSkills(home, directory, () => directoryIdentity(a.directory));
  assert.equal((await manager.refreshStatus([a]))[0].status, 'conflict'); assert.ok(lstatSync(base).isSymbolicLink()); assert.ok(lstatSync(personal).isSymbolicLink());
});

test('shared skill aliases keep their in-tree target and preserve disjoint external targets after disconnect', async t => {
  const home = temporary(t), a = account(home), personal = join(a.directory, 'skills'), base = join(home, '.claude/skills');
  write(join(personal, 'one/SKILL.md'), 'old'); write(join(a.directory, 'external.md'), 'outside');
  symlinkSync('SKILL.md', join(personal, 'one/inside'));
  symlinkSync('../../external.md', join(personal, 'one/outside'));
  const skills = new SharedSkills(home, join(home, '.swapdesk'), p => directoryIdentity(p.directory));
  t.after(() => skills.shutdown());
  skills.sync([a], true); assert.equal((await skills.refreshStatus([a]))[0].status, 'shared');
  writeFileSync(join(base, 'one/SKILL.md'), 'new');
  skills.sync([a], false);
  assert.equal(readFileSync(join(personal, 'one/inside'), 'utf8'), 'old');
  assert.equal(readFileSync(join(base, 'one/inside'), 'utf8'), 'new');
  assert.equal(readFileSync(join(base, 'one/outside'), 'utf8'), 'outside');
});

test('a dangling shared skill folder is a recoverable conflict, not a new empty directory', async t => {
  const home = temporary(t), a = account(home), base = join(home, '.claude/skills');
  write(join(base, 'one/SKILL.md'), 'retained');
  const skills = new SharedSkills(home, join(home, '.swapdesk'), p => directoryIdentity(p.directory));
  t.after(() => skills.shutdown());
  skills.sync([a], true);
  renameSync(base, base+'-saved');
  assert.equal((await skills.refreshStatus([a]))[0].status, 'conflict');
  skills.sync([a], true); assert.equal(existsSync(base), false);
  const b = account(home);
  skills.sync([b], true, [a,b]); assert.equal(existsSync(base), false);
  assert.equal((await skills.refreshStatus([a,b]))[1].status, 'conflict');
  renameSync(base+'-saved', base); skills.sync([a,b], true);
  assert.equal(readFileSync(join(b.directory, 'skills/one/SKILL.md'), 'utf8'), 'retained');
  assert.equal((await skills.refreshStatus([a]))[0].status, 'shared');
  assert.equal(readFileSync(join(a.directory, 'skills/one/SKILL.md'), 'utf8'), 'retained');
});
