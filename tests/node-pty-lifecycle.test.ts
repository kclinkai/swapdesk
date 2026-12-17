import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import test from 'node:test';

test('macOS PTYs release native descriptors on normal exit, signal exit and helper startup failure', { skip: process.platform !== 'darwin' }, () => {
  const child = spawnSync(process.execPath, [resolve('tests/fixtures/pty-lifecycle.cjs')], { encoding: 'utf8', timeout: 20000 });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stdout + child.stderr);
});
