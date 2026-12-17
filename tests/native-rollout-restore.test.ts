import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { closeSync, constants, fchmodSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync,
  readdirSync, readlinkSync, symlinkSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { volumeAddon } from '../electron/native-volume';
import { temporary } from './helpers';

function fixture(t: TestContext, name = `rollout-${randomUUID()}.jsonl`, body = Buffer.from('original')) {
  const restore = volumeAddon()?.restoreRemovedRollout;
  assert.ok(restore);
  const root = temporary(t), path = join(root, name);
  writeFileSync(path, body, { mode: 0o600 });
  const source = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const parent = openSync(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  t.after(() => { closeSync(source); closeSync(parent); });
  return { root, name, path, source, parent, restore };
}

test('a removed 16 MiB rollout is restored at its own name with the last changes and caller descriptors intact', t => {
  const body = Buffer.alloc(16 * 1024 * 1024, 0x41);
  const name = `rollout-2026-04-01T08-09-10-${randomUUID()}.jsonl`;
  const { path, source, parent, restore } = fixture(t, name, body);
  const writer = openSync(path, 'r+');
  try {
    fchmodSync(writer, 0o644);
    const tail = Buffer.from('changed before removal');
    writeSync(writer, tail, 0, tail.length, body.length - tail.length);
    tail.copy(body, body.length - tail.length);
    unlinkSync(path);
    const edit = Buffer.from('changed after removal');
    writeSync(writer, edit, 0, edit.length, 0);
    edit.copy(body);
    const original = fstatSync(source, { bigint: true });
    assert.equal(original.nlink, 0n);
    assert.equal(restore(source, parent, name), true);
    const copy = lstatSync(path, { bigint: true });
    assert.notEqual(copy.ino, original.ino);
    assert.equal(copy.dev, original.dev);
    assert.equal(copy.size, original.size);
    assert.equal(copy.mode, original.mode);
    assert.equal(copy.nlink, 1n);
    assert.equal(copy.mtimeNs, original.mtimeNs);
    assert(readFileSync(path).equals(body));
    assert.equal(fstatSync(source, { bigint: true }).ino, original.ino);
    assert(fstatSync(parent).isDirectory());
    assert.equal(restore(source, parent, name), false);
    assert.equal(lstatSync(path, { bigint: true }).ino, copy.ino);
  } finally { closeSync(writer); }
});

test('restoration accepts a bare UUID or fractional UTC timestamp and preserves private permissions', t => {
  for (const prefix of ['', '2026-04-01T08-09-10.123456Z-']) {
    const { path, source, parent, name, restore } = fixture(t, `rollout-${prefix}${randomUUID().toUpperCase()}.jsonl`);
    unlinkSync(path);
    assert.equal(restore(source, parent, name), true);
    assert.equal(lstatSync(path).mode & 0o777, 0o600);
    assert.equal(readFileSync(path, 'utf8'), 'original');
  }
});

test('restoration cannot replace a returned name, follow a link or duplicate a still linked source', t => {
  const { path, root, source, parent, name, restore } = fixture(t);
  const existing = join(root, 'existing');
  linkSync(path, existing);
  unlinkSync(path);
  assert.equal(restore(source, parent, name), false);
  assert.deepEqual(readdirSync(root), ['existing']);
  unlinkSync(existing);
  writeFileSync(existing, 'different');
  symlinkSync(existing, path);
  assert.equal(restore(source, parent, name), false);
  assert.equal(readlinkSync(path), existing);
  unlinkSync(path);
  writeFileSync(path, 'returned');
  const before = lstatSync(path, { bigint: true });
  assert.equal(restore(source, parent, name), false);
  assert.equal(lstatSync(path, { bigint: true }).ino, before.ino);
  assert.equal(readFileSync(path, 'utf8'), 'returned');
  assert.equal(readFileSync(existing, 'utf8'), 'different');
  assert.equal(readFileSync(source, 'utf8'), 'original');
});

test('restoration rejects other parents, names and invalid descriptors without publishing a copy', t => {
  const { path, root, source, parent, name, restore } = fixture(t);
  const other = join(root, 'other');
  mkdirSync(other);
  const otherParent = openSync(other, 'r');
  unlinkSync(path);
  try {
    assert.equal(restore(source, otherParent, name), false);
    assert.deepEqual(readdirSync(other), []);
  } finally { closeSync(otherParent); }
  assert.equal(restore(source, otherParent, name), false);
  assert.equal(restore(parent, source, name), false);
  for (const bad of [-1, NaN, source + 0.5, source + 2 ** 32])
    assert.equal(restore(bad, parent, name), false);
  for (const bad of [`rollout-${randomUUID()}.jsonl`, 'other/' + name, './' + name, name + '\0.jsonl', ''])
    assert.equal(restore(source, parent, bad), false);
  assert.deepEqual(readdirSync(root), ['other']);
  assert.equal(restore(source, parent, name), true);
});

test('even an exact removed name must match the Codex rollout filename format', t => {
  for (const name of ['other.jsonl', 'rollout-not-a-uuid.jsonl', `rollout-word-${randomUUID()}.jsonl`,
    `rollout-2026-04-01T08-09-10.Z-${randomUUID()}.jsonl`, `rollout-${randomUUID()}.jsonl.bak`]) {
    const f = fixture(t, name);
    unlinkSync(f.path);
    assert.equal(f.restore(f.source, f.parent, f.name), false);
    assert.deepEqual(readdirSync(f.root), []);
  }
});
