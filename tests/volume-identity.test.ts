import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, closeSync, mkdirSync, openSync, realpathSync, renameSync, symlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { directoryIdentity } from '../electron/file-publication';
import { directoryVolumeIdentity } from '../electron/volume-identity';
import { processBirth } from '../electron/external-sessions';
import { temporary } from './helpers';

const directory = resolve('dist-electron/native');
const binding = createRequire(import.meta.url)(join(directory, 'volume-identity.node'));
const addon = (root: ReturnType<typeof directoryIdentity>) => binding.directoryVolumeIdentity(root.path, root.dev, root.ino);
const cli = (root: ReturnType<typeof directoryIdentity>) => JSON.parse(execFileSync(join(directory, 'terminal-files'),
  ['identity', root.path, root.dev, root.ino], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })).volume;

test('terminal mode reports no usable limit for a non-TTY or closed descriptor', t => {
  const fd = openSync(temporary(t), 'r');
  try {
    assert.equal(binding.terminalInputMode(fd), null);
    for (const invalid of [fd + 0.5, 0x100000000 + fd, NaN, -1, 0, 2, '3']) {
      assert.throws(() => binding.terminalInputMode(invalid), TypeError);
    }
  } finally { closeSync(fd); }
  assert.equal(binding.terminalInputMode(fd), null);
});

test('bound volume lookup matches the helper and refuses a reused pathname and a symlink to the original inode', t => {
  const home = realpathSync(temporary(t));
  const parent = join(home, 'parent'), folder = join(parent, 'profile');
  mkdirSync(folder, { recursive: true });
  const before = directoryIdentity(folder);
  const volume = cli(before);
  assert.equal(addon(before), volume);
  assert.equal(directoryVolumeIdentity(before), volume);
  assert.throws(() => binding.directoryVolumeIdentity(folder + '\0ignored', before.dev, before.ino));

  const saved = join(home, 'saved');
  renameSync(parent, saved);
  symlinkSync(saved, parent);
  assert.throws(() => addon(before));
  assert.throws(() => cli(before));
  assert.throws(() => directoryVolumeIdentity(before));

  renameSync(parent, join(home, 'link'));
  mkdirSync(folder, { recursive: true });
  const after = directoryIdentity(folder);
  assert.notEqual(before.ino, after.ino);
  assert.throws(() => addon(before));
  assert.throws(() => cli(before));
  assert.throws(() => directoryVolumeIdentity(before));
  assert.equal(addon(after), volume);
});

test('volume lookup by path needs no read permission and reports a disk without a UUID', t => {
  const folder = join(realpathSync(temporary(t)), 'project'); mkdirSync(folder);
  const volume = cli(directoryIdentity(folder));
  chmodSync(folder, 0o111);
  try { assert.equal(binding.volumeUuid(folder), volume); } finally { chmodSync(folder, 0o700); }
  assert.equal(binding.volumeUuid('/dev'), null);
  assert.throws(() => binding.volumeUuid(folder + '\0ignored'), TypeError);
});

test('native processBirth matches UTC ps lstart, returns null for absent PIDs, and rejects invalid arguments', () => {
  const expected = execFileSync('/bin/ps', ['-p', String(process.pid), '-o', 'lstart='], {
    encoding: 'utf8', env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
  }).trim();
  assert.equal(binding.processBirth(process.pid), expected);
  assert.equal(processBirth(process.pid), expected);
  assert.equal(binding.processBirth(0x7fffffff), null);
  for (const invalid of [0, -1, 1.5, NaN, 0x100000000, '1']) {
    assert.throws(() => binding.processBirth(invalid), TypeError);
  }
});
