import assert from 'node:assert/strict';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import type { Worker } from 'node:worker_threads';
import { AnalyticsService } from '../electron/analytics-service';
import { UsageLedger } from '../electron/usage-ledger';
import { account, temporary } from './helpers';

test('AnalyticsService keeps quotaWorker warm beyond 1.5s and cleanly terminates it on close()', async t => {
  const root = temporary(t);
  const owner = account(root);
  const service = new AnalyticsService(
    root,
    join(process.cwd(), 'dist-electron/launcher.cjs'),
    () => [],
    () => [],
    () => {},
  );
  const internals = service as unknown as {
    quotaWorker?: Worker;
    quotaIdle?: NodeJS.Timeout;
    quotaFlight?: Promise<void>;
  };

  try {
    service.sample(owner, 'ready');
    await internals.quotaFlight;
    const firstWorker = internals.quotaWorker;
    assert.ok(firstWorker, 'quotaWorker should stay warm after writing a sample');
    assert.ok(internals.quotaIdle, 'quotaIdle timer should be scheduled');

    // Wait longer than the old 1500ms timeout to verify the extended 25s idle window keeps the worker warm.
    await delay(1700);
    assert.strictEqual(internals.quotaWorker, firstWorker, 'quotaWorker should remain warm past 1.5s');

    // Second sample reuses the exact same warm quotaWorker thread.
    service.sample(owner, 'ready');
    await internals.quotaFlight;
    assert.strictEqual(internals.quotaWorker, firstWorker, 'subsequent sample should reuse warm quotaWorker');

    const closeStart = performance.now();
    await service.close();
    assert.ok(performance.now() - closeStart < 2000, 'close() must promptly stop warm quotaWorker');
    assert.equal(internals.quotaWorker, undefined);
    assert.equal(internals.quotaIdle, undefined);

    const ledger = new UsageLedger(root, 0, { deferMigration: true });
    try {
      assert.equal(ledger.samples({ from: 0, to: Date.now() + 10000 }).rows.length, 2);
    } finally {
      ledger.close();
    }
  } finally {
    await service.close();
  }
});
