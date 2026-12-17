import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { UsageLedger, usageKey } from '../electron/usage-ledger';
import type { UsageEvent } from '../shared/analytics';
import { temporary } from './helpers';

function makeEvent(origin: string, overrides: Partial<UsageEvent> = {}): UsageEvent {
  return {
    id: usageKey(randomUUID()),
    origin,
    provider: 'claude',
    nativeId: randomUUID(),
    parentNativeId: null,
    requestId: randomUUID(),
    at: 2000,
    model: 'claude-opus-4-6',
    accountId: randomUUID(),
    accountName: 'Owned',
    projectId: usageKey('project'),
    project: 'Project',
    workId: null,
    executionId: null,
    input: 100,
    output: 10,
    cacheRead: 0,
    cacheWrite: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    cacheWriteUnknown: 0,
    contextTokens: 100,
    attribution: 'confirmed',
    ...overrides,
  };
}

test('UsageLedger creates composite (provider, at) and (account, at) indexes on fresh and existing v6 ledgers', t => {
  const root = temporary(t);
  const ledger = new UsageLedger(root);
  const accountId = randomUUID();
  try {
    const indexes = ledger.db
      .prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='events'")
      .all()
      .map(row => String(row.name));
    assert.ok(indexes.includes('events_provider_time'), 'fresh ledger must create events_provider_time');
    assert.ok(indexes.includes('events_account_time'), 'fresh ledger must create events_account_time');

    ledger.event(makeEvent(ledger.origin, { provider: 'claude', accountId, at: 1500 }));
    ledger.event(makeEvent(ledger.origin, { provider: 'codex', accountId: randomUUID(), at: 2500 }));

    const providerPlan = ledger.db
      .prepare('EXPLAIN QUERY PLAN SELECT data FROM events WHERE provider=? AND at>=? AND at<?')
      .all('claude', 1000, 3000)
      .map(row => String(row.detail))
      .join('\n');
    assert.match(providerPlan, /events_provider_time/);

    const accountPlan = ledger.db
      .prepare('EXPLAIN QUERY PLAN SELECT data FROM events WHERE account=? AND at>=? AND at<?')
      .all(accountId, 1000, 3000)
      .map(row => String(row.detail))
      .join('\n');
    assert.match(accountPlan, /events_account_time/);

    // Simulate an existing v6 database created before these indexes were added.
    ledger.db.exec('DROP INDEX events_provider_time; DROP INDEX events_account_time;');
  } finally {
    ledger.close();
  }

  // Opening with deferMigration must not create indexes or take a write lock.
  const deferred = new UsageLedger(root, 0, { deferMigration: true });
  try {
    const beforeUpgrade = deferred.db
      .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name IN ('events_provider_time','events_account_time')")
      .all();
    assert.equal(beforeUpgrade.length, 0);
  } finally {
    deferred.close();
  }

  // Normal open automatically backfills both composite indexes while preserving user_version = 6 and all rows.
  const upgraded = new UsageLedger(root);
  try {
    const afterUpgrade = upgraded.db
      .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name IN ('events_provider_time','events_account_time')")
      .all()
      .map(row => String(row.name))
      .sort();
    assert.deepEqual(afterUpgrade, ['events_account_time', 'events_provider_time']);
    assert.equal(upgraded.db.prepare('PRAGMA user_version').get()!.user_version, 6);
    assert.equal(upgraded.events({ from: 0, to: 10000 }).length, 2);
  } finally {
    upgraded.close();
  }
});
