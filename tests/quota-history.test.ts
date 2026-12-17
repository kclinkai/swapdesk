import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { AnalyticsService } from '../electron/analytics-service';
import { normalizeCodexUsage } from '../electron/domain';
import { UsageLedger, quotaSnapshot } from '../electron/usage-ledger';
import { account, temporary } from './helpers';

const service = (root: string) => new AnalyticsService(root, join(process.cwd(), 'dist-electron/launcher.cjs'), () => [], () => [], () => {});
const query = () => ({ from: Date.now() - 60000, to: Date.now() + 60000 });

test('quota history writes yield during SQLite contention, preserve snapshots and drain exactly once', async t => {
  const root = temporary(t), a = account(root), ledger = new UsageLedger(root), analytics = service(root);
  a.usage.windows = [{ key: 'five_hour', label: '5h', usedPercent: 18, resetsAt: null }];
  ledger.db.exec('BEGIN IMMEDIATE');
  const original = a.name;
  let released = false;
  try {
    const before = performance.now();
    analytics.sample(a, 'ready'); analytics.sample(a, 'failed');
    assert.ok(performance.now() - before < 500, 'Quota writes must not wait for SQLite on the main thread');
    a.usage.windows[0].usedPercent = 91;
    a.name = 'Changed after read';
    await delay(1400);
    assert.equal(ledger.samples(query()).rows.length, 0);
    const closing = analytics.close();
    ledger.db.exec('ROLLBACK'); released = true;
    await closing;
    const samples = ledger.samples(query()).rows;
    assert.equal(samples.length, 2);
    assert.equal(samples.find(row => row.status === 'ready')?.windows[0].usedPercent, 18);
    assert.deepEqual(samples.find(row => row.status === 'failed')?.windows, []);
    assert.ok(samples.every(row => row.accountName === original));
    const replay = quotaSnapshot(a, 'ready');
    ledger.writeSamples([replay, replay]);
    assert.equal(ledger.samples(query()).rows.length, 3);
  } finally {
    if (!released) ledger.db.exec('ROLLBACK');
    await analytics.close(); ledger.close();
  }
});

test('the report worker waits for accepted snapshots and preserves all valid provider windows', async t => {
  const root = temporary(t), a = account(root, { provider: 'codex' }), analytics = service(root);
  try {
    const rateLimitsByLimitId = Object.fromEntries(Array.from({ length: 65 }, (_, i) => ['meter-' + i,
      { limitName: 'a'.repeat(161), primary: { usedPercent: i === 0 ? -1 : 101, windowDurationMins: 300 } }]));
    a.usage = normalizeCodexUsage({ rateLimits: {}, rateLimitsByLimitId });
    analytics.sample(a, 'ready');
    const report = await analytics.reportInWorker(query());
    assert.equal(report.quotaSamples.length, 1);
    assert.equal(report.quotaSamples[0].windows.length, 65);
    assert.deepEqual(report.quotaSamples[0].windows, a.usage.windows);
  } finally { await analytics.close(); }
});
