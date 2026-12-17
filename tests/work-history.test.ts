import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { WorkHistory } from '../electron/work-history';
import { UsageLedger, ledgerBusy } from '../electron/usage-ledger';
import { account, temporary } from './helpers';

test('WorkHistory.end defers on SQLITE_BUSY, preserves both errors via AggregateError when fallback fails, and skips deferEnd on non-SQLite errors', t => {
  const root = temporary(t);
  const owner = account(root);
  const ledger = new UsageLedger(root);
  t.after(() => ledger.close());
  const run = ledger.start({ id: randomUUID(), provider: owner.provider, nativeId: randomUUID(), cwd: root }, owner, 0);
  const history = new WorkHistory(root);
  t.after(() => history.close());
  const endingsFile = join(root, 'usage-endings.json');

  // 1. SQLITE_BUSY invokes deferEnd and rethrows original busy error.
  ledger.db.exec('BEGIN IMMEDIATE');
  try {
    assert.throws(() => history.end(run.id, 'stopped', 1500), ledgerBusy);
  } finally {
    ledger.db.exec('ROLLBACK');
  }
  assert.equal(existsSync(endingsFile), true);
  assert.equal(JSON.parse(readFileSync(endingsFile, 'utf8'))[0].id, run.id);

  // 2. When deferEnd itself fails after SQLITE_BUSY, AggregateError preserves both errors.
  const fallbackFailure = new Error('deferred journal write failed');
  const failDefer = t.mock.method(UsageLedger, 'deferEnd', () => { throw fallbackFailure; });
  ledger.db.exec('BEGIN IMMEDIATE');
  try {
    assert.throws(
      () => history.end(run.id, 'interrupted', 1600),
      (err: unknown) => {
        assert.ok(err instanceof AggregateError, `Expected AggregateError, got ${String(err)}`);
        assert.equal(err.errors.length, 2);
        assert.equal(ledgerBusy(err.errors[0]), true);
        assert.equal(err.errors[1], fallbackFailure);
        assert.equal(ledgerBusy(err), false);
        return true;
      },
    );
  } finally {
    failDefer.mock.restore();
    ledger.db.exec('ROLLBACK');
  }

  // 3. Non-SQLite error does NOT invoke UsageLedger.deferEnd and rethrows original error directly.
  const otherRoot = temporary(t);
  const otherHistory = new WorkHistory(otherRoot);
  t.after(() => otherHistory.close());
  const deferSpy = t.mock.method(UsageLedger, 'deferEnd');
  const storageError = new Error('storage root tampered');
  t.mock.method(otherHistory as unknown as { use: () => never }, 'use', () => { throw storageError; });
  assert.throws(() => otherHistory.end(randomUUID(), 'stopped', 1700), error => error === storageError);
  assert.equal(deferSpy.mock.callCount(), 0);
  assert.equal(existsSync(join(otherRoot, 'usage-endings.json')), false);
});

test('native file-publication rejects FIFOs without blocking and native helpers format far-date nanosecond timestamps without 64-bit overflow', t => {
  const root = temporary(t);
  const filePub = resolve('dist-electron/native/file-publication');
  const termFiles = resolve('dist-electron/native/terminal-files');
  const rootStat = lstatSync(root, { bigint: true });

  // 1. FIFO in .swapdesk-publications must fail cleanly without blocking on openat.
  const pubDir = join(root, '.swapdesk-publications');
  mkdirSync(pubDir, { mode: 0o700 });
  const id = randomUUID();
  const fifoPath = join(pubDir, `${id}.json`);
  execFileSync('/usr/bin/mkfifo', [fifoPath]);
  const fifoStat = lstatSync(fifoPath, { bigint: true });
  const dummyDigest = '0'.repeat(64);
  const fifoResult = spawnSync(
    filePub,
    ['record', root, String(rootStat.dev), String(rootStat.ino), 'settings.json', String(fifoStat.dev), String(fifoStat.ino), dummyDigest, dummyDigest, id, 'config'],
    { input: '{}', encoding: 'utf8', timeout: 2000 },
  );
  assert.equal(fifoResult.signal, null, 'file-publication must not hang on a FIFO');
  assert.notEqual(fifoResult.status, 0);

  // 2. Far-date (year 2300, > INT64_MAX nanoseconds!) timestamp works without 64-bit overflow in both helpers.
  const farTarget = join(root, 'far-date.txt');
  writeFileSync(farTarget, 'hello\n', { mode: 0o600 });
  const year2300Seconds = 10413792000; // 2300-01-01T00:00:00Z -> > 2^63-1 ns!
  utimesSync(farTarget, year2300Seconds, year2300Seconds);
  const farStat = lstatSync(farTarget, { bigint: true });
  const destDir = join(root, 'dest');
  mkdirSync(destDir, { mode: 0o700 });
  const destStat = lstatSync(destDir, { bigint: true });

  const inspectResult = spawnSync(
    termFiles,
    ['inspect', root, String(rootStat.dev), String(rootStat.ino), 'far-date.txt'],
    { encoding: 'utf8', timeout: 3000 },
  );
  assert.equal(inspectResult.status, 0, inspectResult.stderr);
  const parsed = JSON.parse(inspectResult.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.file.ctimeNs, String(farStat.ctimeNs));

  const moveResult = spawnSync(
    filePub,
    [
      'workspace-move',
      root,
      String(rootStat.dev),
      String(rootStat.ino),
      'far-date.txt',
      String(farStat.dev),
      String(farStat.ino),
      String(farStat.size),
      String(farStat.mtimeNs),
      destDir,
      String(destStat.dev),
      String(destStat.ino),
      'moved-far-date.txt',
    ],
    { encoding: 'utf8', timeout: 3000 },
  );
  assert.equal(moveResult.status, 0, moveResult.stderr);
  assert.equal(readFileSync(join(destDir, 'moved-far-date.txt'), 'utf8'), 'hello\n');
});
