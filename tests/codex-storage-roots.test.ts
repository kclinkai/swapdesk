import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, renameSync, statSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { CodexStoragePolicy } from '../electron/codex-storage-policy';
import { storageKey, storageRoots } from '../electron/codex-storage-roots';
import { stableDirectoryIdentity } from '../electron/volume-identity';
import { account, temporary } from './helpers';

test('default and environment spellings expose one schedule only for the same directory', t => {
  const home = realpathSync(temporary(t)), path = join(home, '.codex'), alias = join(home, '.CODEX');
  mkdirSync(path);
  mkdirSync(alias, { recursive: true });
  const same = statSync(path, { bigint: true }).ino === statSync(alias, { bigint: true }).ino;
  const policy = new CodexStoragePolicy(home);
  const read = () => storageRoots(home, alias, [], item => item, policy.all());
  const [original] = read().values();
  policy.configure(original.location, null, 30);
  const locations = [...read().values()];
  assert.equal(locations.length, same ? 1 : 2);
  assert.equal(locations[0].location.rule?.days, 30);
  if (!same) assert.equal(locations[1].location.rule, undefined);
  renameSync(path, path + '-old');
  mkdirSync(path);
  const replacement = [...read().values()].find(item => item.location.kind === 'default')!;
  assert.notEqual(replacement.location.id, original.location.id);
  assert.equal(replacement.location.rule, undefined);
  assert.equal(read().get(original.location.id)?.location.kind, 'unavailable');
});

test('shared profile aliases retain both profiles and keep pins when an obsolete rule is disabled', t => {
  const home = realpathSync(temporary(t)), path = join(home, 'Café한글'), alias = path.normalize('NFD');
  mkdirSync(path);
  mkdirSync(alias, { recursive: true });
  const a = account(home, { provider: 'codex' }), b = account(home, { provider: 'codex' });
  const policy = new CodexStoragePolicy(home);
  const roots = () => storageRoots(home, alias, [a, b], item => ({
    ...item, directory: item.id === a.id ? alias : path,
  }), policy.all());
  if (statSync(path, { bigint: true }).ino !== statSync(alias, { bigint: true }).ino) {
    assert.deepEqual([...roots().values()].map(item => [...item.profiles]), [[[a.id, a.directory]], [[b.id, b.directory]]]);
    return;
  }
  const [shared] = roots().values();
  const actual = realpathSync.native(path), previous = actual === alias ? path : alias;
  assert.equal(shared.root?.path, actual);
  assert.equal(roots().size, 1);
  assert.deepEqual([...shared.profiles.values()], [a.directory, b.directory]);
  const old = { ...shared.location, path: previous, id: storageKey(previous, shared.root!.volume, shared.root!.ino) };
  const key = storageKey('retained');
  policy.keep(old, null, [key], true, new Set());
  policy.configure(old, policy.all().get(old.id)!.rule.revision, 10);
  const current = roots();
  assert.equal(current.get(shared.location.id)?.location.rule, undefined);
  assert(current.get(shared.location.id)?.pins.has(key));
  const unavailable = current.get(old.id)!.location;
  assert.equal(unavailable.kind, 'unavailable');
  policy.configure(unavailable, unavailable.rule!.revision, null);
  assert.equal(roots().get(old.id)?.location.rule?.days, null);
  assert(roots().get(shared.location.id)?.pins.has(key));
});

test('an explicit shared home can identify a retained default alias without a listed account', t => {
  const home = realpathSync(temporary(t)), folder = join(home, '.codex'), shared = join(home, 'shared');
  mkdirSync(folder);
  mkdirSync(shared);
  const retained = () => ({ root: stableDirectoryIdentity(shared), profiles: new Map([['retained', folder]]) });
  for (const environment of [undefined, folder]) {
    const manual = storageRoots(home, environment, [], item => item, new Map(), retained);
    assert.equal(manual.size, 1);
    const [source] = manual.values();
    assert.equal(source.location.manualOnly, true);
    assert.equal(source.location.path, shared);
    assert.deepEqual(source.origins, [source.root]);
    const uncertain = () => ({ ...retained(), unverifiedProfiles: [folder] });
    assert.equal(storageRoots(home, environment, [], item => item, new Map(), uncertain).size, 0);
  }
  const roots = storageRoots(home, shared, [], item => item, new Map(), retained);
  assert.equal(roots.size, 1);
  const [source] = roots.values();
  assert.equal(source.location.kind, 'environment');
  assert.deepEqual(source.location.accounts, []);
  assert.deepEqual([...source.profiles.values()], [folder]);
  assert.deepEqual(source.origins, [source.root]);
  const separate = join(home, 'independent');
  mkdirSync(separate);
  const independent = storageRoots(home, separate, [], item => item, new Map(), retained);
  assert.equal(independent.size, 1);
  const [other] = independent.values();
  assert.equal(other.location.path, separate);
  assert.deepEqual([...other.profiles], []);
  assert.deepEqual(other.origins, [other.root, retained().root]);
});

test('a registered profile cannot reappear as a standalone alias when linked or unavailable', t => {
  const home = realpathSync(temporary(t)), path = join(home, 'shared');
  const profile = account(home, { provider: 'codex', slug: 'test' });
  const alias = join(home, '.CODEX-TEST');
  mkdirSync(path);
  mkdirSync(alias, { recursive: true });
  const same = statSync(alias, { bigint: true }).ino === statSync(profile.directory, { bigint: true }).ino;
  for (const active of [true, false]) {
    const roots = storageRoots(home, alias, [profile], item => {
      if (!active) throw new Error('profile unavailable');
      return { ...item, directory: path };
    }, new Map());
    assert.equal(roots.size, same ? 1 : 2);
    assert.equal([...roots.values()][0].location.kind, active ? 'shared' : 'unavailable');
  }
  const link = join(home, 'link');
  symlinkSync(path, link);
  const [rejected] = storageRoots(home, link, [], item => item, new Map()).values();
  assert.equal(rejected.location.kind, 'unavailable');
  assert.equal(rejected.root, undefined);
});

test('a broken retained profile keeps one unavailable schedule across aliases and folder replacement', t => {
  const home = realpathSync(temporary(t)), folder = join(home, '.codex'), shared = join(home, 'shared');
  mkdirSync(folder);
  mkdirSync(shared);
  const policy = new CodexStoragePolicy(home);
  const [original] = storageRoots(home, undefined, [], item => item, policy.all()).values();
  policy.configure(original.location, null, 30);
  const alias = join(home, '.CODEX');
  const retained = () => ({ root: stableDirectoryIdentity(shared), profiles: new Map(), unverifiedProfiles: [folder] });
  for (const replacement of [false, true]) {
    if (replacement) {
      renameSync(folder, folder + '-saved');
      mkdirSync(folder);
    }
    const roots = storageRoots(home, alias, [], item => item, policy.all(), retained);
    assert.equal(roots.size, 1);
    const blocked = roots.get(original.location.id)!;
    assert.equal(blocked.root, undefined);
    assert.equal(blocked.location.kind, 'unavailable');
    assert.equal(blocked.location.rule?.days, 30);
  }
});
