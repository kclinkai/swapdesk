import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, linkSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { volumeAddon } from '../electron/native-volume';
import { temporary } from './helpers';

function fixture(t: TestContext) {
  const check = volumeAddon()?.rolloutUse;
  assert.ok(check);
  const path = join(realpathSync(temporary(t)), '테스트 기록.jsonl');
  writeFileSync(path, 'unchanged', { mode: 0o600 });
  const { dev, ino } = lstatSync(path, { bigint: true });
  const inUse = async () => {
    const result = await check(path, String(dev), String(ino));
    assert(result === 'active' || result === 'idle' || result === 'user-idle' || result === null);
    return result === null ? result : result === 'active';
  };
  return { path, dev, ino, check, inUse };
}

test('file use checks are asynchronous and include this process without keeping the file open', async t => {
  const { path, inUse } = fixture(t);
  const first = inUse();
  let settled = false;
  void first.then(() => { settled = true; });
  await Promise.resolve();
  assert.equal(settled, false);
  assert.equal(await first, false);
  const fd = openSync(path, 'r');
  try { assert.equal(await inUse(), true); }
  finally { closeSync(fd); }
  assert.equal(await inUse(), false);
  assert.equal(readFileSync(path, 'utf8'), 'unchanged');
});

test('file use includes an independent child holding an append descriptor until it closes', async t => {
  const { path, inUse } = fixture(t);
  const child = spawn(process.execPath, ['-e', `
    const fs = require('node:fs');
    const fd = fs.openSync(process.argv[1], fs.constants.O_WRONLY | fs.constants.O_APPEND);
    process.stdin.once('end', () => fs.closeSync(fd));
    process.stdin.resume();
    process.stdout.write('1');
  `, path], { stdio: ['pipe', 'pipe', 'inherit'] });
  const closed = once(child, 'close');
  try {
    const [ready] = await Promise.race([once(child.stdout, 'data'), closed]);
    assert.ok(Buffer.isBuffer(ready) && ready.toString() === '1');
    assert.equal(await inUse(), true);
  } finally {
    child.stdin.end();
    assert.deepEqual(await closed, [0, null]);
  }
  assert.equal(await inUse(), false);
  assert.equal(readFileSync(path, 'utf8'), 'unchanged');
});

test('file use protects a mapped rollout even after its reader closes the descriptor', async t => {
  const { path, inUse } = fixture(t);
  const reader = join(dirname(path), 'mapped-reader');
  execFileSync('/usr/bin/xcrun', ['clang', '-std=c11', '-x', 'c', '-', '-o', reader], { input: `
    #include <fcntl.h>
    #include <sys/mman.h>
    #include <unistd.h>
    int main(int argc, char **argv) {
      if (argc != 2) return 1;
      int fd = open(argv[1], O_RDONLY);
      if (fd < 0) return 2;
      char *bytes = mmap(NULL, 1, PROT_READ, MAP_SHARED, fd, 0);
      if (bytes == MAP_FAILED || close(fd)) return 3;
      char end;
      if (write(STDOUT_FILENO, bytes, 1) != 1 || read(STDIN_FILENO, &end, 1) != 0) return 4;
      return munmap(bytes, 1) != 0;
    }
  ` });
  const child = spawn(reader, [path], { stdio: ['pipe', 'pipe', 'inherit'] });
  const closed = once(child, 'close');
  try {
    const [ready] = await Promise.race([once(child.stdout, 'data'), closed]);
    assert.ok(Buffer.isBuffer(ready) && ready.toString() === 'u');
    assert.equal(await inUse(), true);
  } finally {
    child.stdin.end();
    assert.deepEqual(await closed, [0, null]);
  }
  assert.equal(await inUse(), false);
  assert.equal(readFileSync(path, 'utf8'), 'unchanged');
});

test('file use remains unknown for an unverified identity, replacement, link or missing file', async t => {
  const { path, dev, ino, check, inUse } = fixture(t);
  const original = path + '.original';
  const folder = lstatSync(dirname(path), { bigint: true });
  assert.equal(await check(dirname(path), String(folder.dev), String(folder.ino)), null);
  for (const [name, device, inode] of [
    ['relative', String(dev), String(ino)], [path + '\0suffix', String(dev), String(ino)],
    [path, String(dev + 1n), String(ino)], [path, String(dev), String(ino + 1n)],
    [path, String(dev), '+' + ino], [path, String(dev), '18446744073709551616'],
  ]) assert.equal(await check(name, device, inode), null);
  linkSync(path, original);
  assert.equal(await inUse(), null);
  unlinkSync(original);
  renameSync(path, original);
  assert.equal(await inUse(), null);
  symlinkSync(original, path);
  assert.equal(await inUse(), null);
  unlinkSync(path);
  writeFileSync(path, 'unchanged');
  assert.equal(await inUse(), null);
  assert.equal(readFileSync(original, 'utf8'), 'unchanged');
});
