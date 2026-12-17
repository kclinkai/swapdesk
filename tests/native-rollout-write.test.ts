import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { closeSync, fstatSync, futimesSync, openSync, readSync, unlinkSync, utimesSync, writeFileSync, writeSync } from 'node:fs';
import { basename, join } from 'node:path';
import { openCodexRemoval } from '../electron/codex-disk';
import { directoryIdentity, fileStamp } from '../electron/file-publication';
import { volumeAddon } from '../electron/native-volume';
import { temporary } from './helpers';

function fixture(t: TestContext) {
  const { watchRolloutWrites: watch, rolloutMayHaveChanged: written } = volumeAddon() ?? {};
  assert.ok(watch && written);
  const root = temporary(t), path = join(root, `rollout-${randomUUID()}.jsonl`);
  writeFileSync(path, 'before', { mode: 0o600 });
  const stamp = 1700000000;
  utimesSync(path, stamp, stamp);
  const source = openSync(path, 'r');
  t.after(() => closeSync(source));
  const observe = () => {
    const queue = watch(source);
    assert.ok(queue && queue !== 'hold');
    t.after(() => closeSync(queue.fd));
    return queue;
  };
  return { root, path, source, stamp, watch, observe, written };
}

test('unlink without edits is observed once, including when a writer only opens and closes', t => {
  for (const openWriter of [false, true]) {
    const { path, source, observe, written, watch } = fixture(t);
    const queue = observe();
    if (openWriter) closeSync(openSync(path, 'r+'));
    assert.equal(written(source, queue), null);
    unlinkSync(path);
    assert.equal(watch(source), null);
    assert.equal(written(source, queue), false);
    assert.equal(written(source, queue), null);
    assert.equal(fstatSync(source).nlink, 0);
  }
});

test('same-size writes with restored mtime are observed before and after unlink', t => {
  for (const early of [true, false]) for (const after of [true, false]) {
    const { source, stamp, path, observe, written } = fixture(t);
    const first = early ? openSync(path, 'r+') : undefined;
    const queue = observe();
    const writer = first ?? openSync(path, 'r+');
    try {
      const before = fstatSync(source, { bigint: true });
      if (after) unlinkSync(path);
      assert.equal(writeSync(writer, 'edited', 0), 6);
      futimesSync(writer, stamp, stamp);
      if (!after) unlinkSync(path);
      const current = fstatSync(source, { bigint: true });
      assert.equal(current.size, before.size);
      assert.equal(current.mtimeNs, before.mtimeNs);
      assert.equal(written(source, queue), true);
    } finally { closeSync(writer); }
  }
});

test('even a closed writer that rewrites identical bytes is reported', t => {
  const { path, source, observe, written } = fixture(t);
  const queue = observe();
  const writer = openSync(path, 'r+');
  try { writeSync(writer, 'before', 0); } finally { closeSync(writer); }
  unlinkSync(path);
  assert.equal(written(source, queue), true);
});

test('wrong sources, stale tokens and invalid descriptors cannot consume another pending result', t => {
  const a = fixture(t), b = fixture(t);
  const first = a.observe(), second = b.observe();
  const directory = openSync(a.root, 'r');
  try { assert.equal(a.watch(directory), null); } finally { closeSync(directory); }
  const stale = a.watch(a.source);
  assert.ok(stale && stale !== 'hold');
  closeSync(stale.fd);
  unlinkSync(a.path);
  unlinkSync(b.path);
  for (const fd of [-1, NaN, 2 ** 32 + first.fd, first.fd + 0.5, a.source]) {
    assert.equal(a.written(a.source, { ...first, fd }), null);
    assert.equal(a.watch(fd), null);
  }
  assert.equal(a.written(a.source, stale), null);
  assert.equal(a.written(a.source, second), null);
  assert.equal(a.written(b.source, first), null);
  for (const token of [first.token ^ 1n, first.token + 2n ** 64n, -1n])
    assert.equal(a.written(a.source, { ...first, token }), null);
  assert.equal(a.written(a.source, first), false);
  assert.equal(b.written(b.source, second), false);
});

test('a closed source invalidates its watch even when the same path is removed again', t => {
  const { path, source, watch, written } = fixture(t);
  const original = openSync(path, 'r');
  const stale = watch(original);
  assert.ok(stale && stale !== 'hold');
  unlinkSync(path);
  closeSync(original);
  writeFileSync(path, 'new file');
  const replacement = openSync(path, 'r');
  try {
    const current = watch(replacement);
    assert.ok(current && current !== 'hold');
    try {
      unlinkSync(path);
      assert.equal(written(source, stale), null);
      assert.equal(written(replacement, stale), null);
      assert.equal(written(replacement, { ...current, token: stale.token }), null);
      assert.equal(written(replacement, current), false);
    } finally { closeSync(current.fd); }
  } finally { closeSync(stale.fd); closeSync(replacement); }
});

test('unavailable generation preserves write notifications and invalid generation cannot confirm removal', t => {
  for (const edit of [true, false]) {
    const { source, observe, path, written } = fixture(t);
    const unsupported = observe(), malformed = observe();
    if (edit) writeFileSync(path, 'before', { flag: 'r+' });
    unlinkSync(path);
    assert.equal(written(source, { ...unsupported, generation: null }), edit);
    assert.equal(written(source, { ...malformed, generation: NaN }), edit ? true : null);
  }
});

test('a writable shared mapping blocks handoff or restores its unsynced edit after unlink', async t => {
  const helper = join(temporary(t), 'mapped-writer');
  execFileSync('/usr/bin/xcrun', ['clang', '-std=c11', '-x', 'c', '-', '-o', helper], { input: `
    #include <fcntl.h>
    #include <sys/mman.h>
    #include <unistd.h>
    int main(int argc, char **argv) {
      if (argc != 2) return 1;
      int fd = open(argv[1], O_RDWR);
      if (fd < 0) return 2;
      char *p = mmap(NULL, 1, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
      if (p == MAP_FAILED || close(fd)) return 3;
      char end;
      if (write(1, p, 1) != 1 || read(0, &end, 1) != 0) return 4;
      p[0] = 'B';
      return munmap(p, 1) != 0;
    }
  ` });
  const { path, root, source, watch } = fixture(t);
  const dir = directoryIdentity(root), before = fstatSync(source, { bigint: true });
  const file = {
    relative: basename(path), dev: String(before.dev), ino: String(before.ino), stamp: fileStamp(before),
    bytes: Number(before.size), allocatedBytes: Number(before.blocks) * 512, modifiedAt: Number(before.mtimeMs),
    parents: [], archived: false
  };
  const held = openCodexRemoval(dir, dir, file);
  assert.ok(held);
  try {
    const child = spawn(helper, [path], { stdio: ['pipe', 'pipe', 'inherit'] });
    const closed = once(child, 'close');
    try {
      const [ready] = await Promise.race([once(child.stdout, 'data'), closed]);
      assert.ok(Buffer.isBuffer(ready) && ready.toString() === 'b');
      assert.equal(watch(source), 'hold');
      assert.equal(openCodexRemoval(dir, dir, file), undefined);
      unlinkSync(path);
    } finally {
      child.stdin.end();
      assert.deepEqual(await closed, [0, null]);
    }
    const after = fstatSync(source, { bigint: true });
    assert.equal(after.size, before.size);
    assert.equal(after.mtimeNs, before.mtimeNs);
    assert.equal(held.finish(false), 'restored');
    const copy = openSync(path, 'r'), byte = Buffer.alloc(1);
    try {
      assert.equal(readSync(copy, byte, 0, 1, 0), 1);
      assert.equal(byte.toString(), 'B');
    } finally { closeSync(copy); }
  } finally { held.close(); }
});
