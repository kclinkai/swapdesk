import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { UsageEvent } from '../shared/analytics';
import {
  OFFICIAL_RATES as SHARED_RATES,
  OFFICIAL_RATE_ROWS as SHARED_ROWS,
  PRICE_SOURCES as SHARED_SOURCES,
  PRICE_VERSION as SHARED_VERSION,
  SUGGESTED_MODELS as SHARED_SUGGESTED,
} from '../shared/usage-pricing';
import {
  OFFICIAL_RATES,
  OFFICIAL_RATE_ROWS,
  PRICE_SOURCES,
  PRICE_VERSION,
  SUGGESTED_MODELS,
  equivalentCost,
} from '../electron/usage-pricing';

function sampleEvent(overrides: Partial<UsageEvent> = {}): UsageEvent {
  return {
    id: randomUUID(),
    origin: randomUUID(),
    provider: 'claude',
    nativeId: randomUUID(),
    parentNativeId: null,
    requestId: randomUUID(),
    at: 1000,
    model: 'claude-opus-4-6',
    accountId: null,
    accountName: 'Test',
    projectId: randomUUID(),
    project: 'Project',
    workId: null,
    executionId: null,
    input: 1000,
    output: 100,
    cacheRead: 200,
    cacheWrite: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    cacheWriteUnknown: 0,
    contextTokens: 1200,
    attribution: 'unknown',
    ...overrides,
  };
}

test('shared/usage-pricing is the single source of truth re-exported by electron/usage-pricing', () => {
  assert.strictEqual(OFFICIAL_RATES, SHARED_RATES);
  assert.strictEqual(OFFICIAL_RATE_ROWS, SHARED_ROWS);
  assert.strictEqual(PRICE_SOURCES, SHARED_SOURCES);
  assert.strictEqual(PRICE_VERSION, SHARED_VERSION);
  assert.strictEqual(SUGGESTED_MODELS, SHARED_SUGGESTED);

  const models = Object.keys(OFFICIAL_RATES);
  assert.equal(OFFICIAL_RATE_ROWS.length, models.length);
  for (const row of OFFICIAL_RATE_ROWS) {
    const rate = OFFICIAL_RATES[row.model];
    assert.ok(rate, `missing official rate for ${row.model}`);
    assert.equal(row.provider, row.model.startsWith('claude-') ? 'claude' : 'codex');
    assert.equal(row.input, rate.input);
    assert.equal(row.output, rate.output);
    assert.equal(row.read, rate.read);
    assert.equal(row.write5m, rate.writeUnknown ? null : rate.write5m);
    assert.equal(row.write1h, row.provider === 'codex' || rate.writeUnknown ? null : rate.write1h);
  }

  assert.ok(SUGGESTED_MODELS.claude.includes('haiku'));
  assert.ok(SUGGESTED_MODELS.claude.includes('claude-haiku-5-5'));
  assert.ok(SUGGESTED_MODELS.claude.includes('claude-sonnet-5-6'));
  assert.ok(SUGGESTED_MODELS.claude.includes('claude-opus-5-6'));
  assert.ok(SUGGESTED_MODELS.codex.includes('gpt-6-luna'));
  assert.ok(SUGGESTED_MODELS.codex.includes('gpt-6.1-sol'));
});

test('equivalentCost applies long-context tiers, context limits, writeUnknown, dated IDs, and custom overrides', () => {
  const haikuBase = sampleEvent({
    provider: 'claude',
    model: 'claude-haiku-5-5',
    input: 1000,
    output: 100,
    cacheRead: 200,
    contextTokens: 100000,
  });
  assert.equal(equivalentCost(haikuBase), (1000 * 0.1 + 100 * 0.5 + 200 * 0.01) / 1_000_000);
  assert.equal(
    equivalentCost({ ...haikuBase, contextTokens: 100001 }),
    (1000 * 0.5 + 100 * 2.5 + 200 * 0.05) / 1_000_000,
  );
  assert.equal(equivalentCost({ ...haikuBase, contextTokens: null }), null);

  // Dated model suffix strips cleanly for listed models.
  assert.equal(
    equivalentCost({ ...haikuBase, model: 'claude-haiku-5-5-20261001' }),
    equivalentCost(haikuBase),
  );

  // Opus 5.6 and Sonnet 5.6, with their own cache read rate and both cache write periods.
  const usage = { input: 1000, output: 100, cacheRead: 200, cacheWrite5m: 30, cacheWrite1h: 40 };
  assert.equal(equivalentCost(sampleEvent({ model: 'claude-opus-5-6', ...usage })), (1000 * 4 + 100 * 20 + 200 * 0.2 + 30 * 5 + 40 * 8) / 1_000_000);
  assert.equal(equivalentCost(sampleEvent({ model: 'claude-sonnet-5-6', ...usage })), (1000 * 2 + 100 * 10 + 200 * 0.1 + 30 * 2.5 + 40 * 4) / 1_000_000);

  // Provider mismatch returns null.
  assert.equal(equivalentCost({ ...haikuBase, provider: 'codex' }), null);

  // Context limit enforced on claude-sonnet-4 and claude-sonnet-4-5.
  for (const model of ['claude-sonnet-4', 'claude-sonnet-4-5']) {
    const ok = sampleEvent({ model, contextTokens: 200000 });
    assert.notEqual(equivalentCost(ok), null);
    assert.equal(equivalentCost({ ...ok, contextTokens: 200001 }), null);
    assert.equal(equivalentCost({ ...ok, contextTokens: null }), null);
  }

  // Codex long-context tier on gpt-6-luna and gpt-6.1-sol.
  const luna = sampleEvent({ provider: 'codex', model: 'gpt-6-luna', contextTokens: 272000 });
  assert.equal(equivalentCost(luna), (1000 * 0.1 + 100 * 0.5 + 200 * 0.01) / 1_000_000);
  assert.equal(
    equivalentCost({ ...luna, contextTokens: 272001 }),
    (1000 * 0.2 + 100 * 0.75 + 200 * 0.02) / 1_000_000,
  );

  // GPT-6.3 Astra bills the whole request at long rates above 272K input tokens.
  const astra = sampleEvent({ provider: 'codex', model: 'gpt-6.3-astra', cacheWrite: 10, contextTokens: 272000 });
  assert.equal(equivalentCost(astra), (1000 * 8 + 100 * 40 + 200 * 0.4 + 10 * 10) / 1_000_000);
  assert.equal(equivalentCost({ ...astra, contextTokens: 272001 }), (1000 * 16 + 100 * 60 + 200 * 0.8 + 10 * 20) / 1_000_000);

  // gpt-5.3-codex rejects unknown cache writes.
  assert.equal(equivalentCost(sampleEvent({ provider: 'codex', model: 'gpt-5.3-codex', cacheWrite: 1 })), null);

  // Custom override bypasses official table.
  const override = { provider: 'codex' as const, model: 'custom-model', input: 1, output: 2, cacheRead: 0.5, cacheWrite5m: 1.5, cacheWrite1h: 1.5 };
  assert.equal(
    equivalentCost(sampleEvent({ provider: 'codex', model: 'custom-model', input: 1_000_000, output: 0, cacheRead: 0 }), {
      rates: OFFICIAL_RATES,
      overrides: [override],
    }),
    1,
  );
});
