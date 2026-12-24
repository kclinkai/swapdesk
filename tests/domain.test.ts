import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeClaudeUsage, normalizeCodexUsage, slugify, assertNewCodexRedemption, mergeCodexAccess, mergeUsageReadback, sampledUsage, codexAccessBlockReason, nextSchedule } from '../electron/domain';
import { resetCredits } from '../shared/reset-credits';
import { accountEnv } from '../electron/runtime';
import type { LimitSample } from '../electron/limit-samples';
import type { Usage } from '../shared/types';
import { account, claudeLimit, temporary } from './helpers';
import { homedir } from 'node:os';
import { join } from 'node:path';

test('Codex authoritative credit count survives missing detail rows; timestamps use milliseconds', () => {
  const result = normalizeCodexUsage({ rateLimits: {}, rateLimitsByLimitId: { codex: { primary: { usedPercent: 23, windowDurationMins: 300, resetsAt: 1800000000 }, secondary: { usedPercent: 45, windowDurationMins: 10080, resetsAt: 1800010000 } } }, rateLimitResetCredits: { availableCount: 3, credits: null } });
  assert.equal(result.resetCount, 3); assert.deepEqual(result.credits, []);
  assert.equal(result.windows[1].key, 'codex:secondary:10080'); assert.equal(result.windows[1].resetsAt, 1800010000000);
  assert.equal(normalizeCodexUsage({ rateLimits: { primary: null, secondary: null }, metadata: 'allowed' }).resetCount, null);
});
test('Claude retains each independent window without inventing a missing Fable allowance', () => {
  const reset = Date.parse('2026-09-27T10:00:00Z');
  const result = normalizeClaudeUsage([claudeLimit('session', 7, reset), claudeLimit('weekly_all', 82)]);
  assert.deepEqual(result.windows, [{ key: 'five_hour', label: '5시간', usedPercent: 7, resetsAt: reset }, { key: 'seven_day', label: '주간', usedPercent: 82, resetsAt: null }]);
  assert.equal(result.source, 'claude');
  assert.equal(normalizeClaudeUsage([claudeLimit({ model: 'Fable' }, 50)]).windows[0].label, 'Fable');
  assert.deepEqual(normalizeClaudeUsage([]).windows, []);
});
test('Claude named surface limits do not replace Claude Code subscription windows', () => {
  const usage = normalizeClaudeUsage([
    { kind: 'session', group: 'session', percent: 12, resets_at: null, severity: 'normal', is_active: true, scope: null },
    { kind: 'weekly_scoped', group: 'weekly', percent: 100, resets_at: '2026-10-01T00:00:00Z', severity: 'critical', is_active: false, scope: { surface: { display_name: 'Cowork' } } },
    { kind: 'weekly_scoped', group: 'weekly', percent: 90, resets_at: null, severity: 'warning', is_active: false, scope: { model: { display_name: 'Fable' }, surface: { display_name: 'Cowork' } } },
    { kind: 'weekly_scoped', group: 'weekly', percent: 30, resets_at: null, severity: 'normal', is_active: false, scope: { model: { display_name: 'Fable' }, surface: null } },
  ]);
  assert.deepEqual(usage.windows, [
    { key: 'five_hour', label: '5시간', usedPercent: 12, resetsAt: null },
    { key: 'seven_day_fable', label: 'Fable', usedPercent: 30, resetsAt: null },
  ]);
});
test('Claude reports inactive model allowances with nullable resets and ignores rows of another kind', () => {
  const usage = normalizeClaudeUsage([
    { kind: 'session', percent: 12, resets_at: null, scope: null },
    { kind: 'weekly_all', percent: 44, resets_at: '2026-10-01T00:00:00Z', scope: null },
    { kind: 'weekly_scoped', percent: 0, resets_at: null, is_active: false, scope: { model: { id: null, display_name: 'Fable' }, surface: null } },
    { kind: 'weekly_scoped', percent: 100, scope: { model: { display_name: 'Fable' }, surface: 'cowork' } },
    { kind: 'weekly_scoped', percent: 100, scope: { surface: 'cowork' } },
    { kind: 'unknown_banner', message: 'future metadata', percent: 'future percentage', resets_at: 'future metadata' },
  ]);
  assert.deepEqual(usage.windows, [
    { key: 'five_hour', label: '5시간', usedPercent: 12, resetsAt: null },
    { key: 'seven_day', label: '주간', usedPercent: 44, resetsAt: Date.parse('2026-10-01T00:00:00Z') },
    { key: 'seven_day_fable', label: 'Fable', usedPercent: 0, resetsAt: null },
  ]);
});
test('malformed raw usage never becomes a successful empty quota snapshot', () => {
  for (const raw of [null, [], {}, { rateLimits: null }, { rateLimits: {}, rateLimitsByLimitId: [] }, { rateLimits: { primary: { usedPercent: '100' } } }, { rateLimits: { primary: { usedPercent: 10, resetsAt: '0' } } }, { rateLimits: { primary: { usedPercent: 10, windowDurationMins: 1.5 } } }, { rateLimits: { credits: { hasCredits: 'yes', unlimited: false } } }, { rateLimits: {}, rateLimitResetCredits: { availableCount: 1, credits: [{ id: 'incomplete' }] } }]) assert.throws(() => normalizeCodexUsage(raw), /사용량 응답/);
  for (const raw of [null, {}, 'bad', [null], [{ percent: 1 }], [{ kind: 'session', percent: '100' }], [{ kind: 'session', percent: null }], [{ kind: 'weekly_scoped', percent: 0, scope: { model: { display_name: 1 } } }], [{ kind: 'weekly_scoped', percent: 0, scope: { surface: { display_name: 1 } } }], [{ kind: 'weekly_scoped', percent: 0, scope: { surface: {} } }]]) assert.throws(() => normalizeClaudeUsage(raw), /사용량 응답/);
  assert.equal(normalizeCodexUsage({ rateLimits: { primary: { usedPercent: 100 }, unknown: 'future' }, rateLimitsByLimitId: null }).windows[0].usedPercent, 100);
  for (const resets_at of ['0', '2026-02-30T00:00:00Z', '2026-01-01', '2026-01-01T00:00:00', '2026-01-01T00:00:00+24:00']) assert.throws(() => normalizeClaudeUsage([{ kind: 'session', percent: 100, resets_at }]), /사용량 응답/);
  assert.equal(normalizeClaudeUsage([{ kind: 'session', percent: 100, resets_at: '2026-10-01T01:00:00.123456+01:00' }]).windows[0].resetsAt, Date.parse('2026-10-01T00:00:00.123Z'));
});
test('Codex backend denial survives unavailable permission and reset times until explicit recovery', t => {
  const root = temporary(t), a = account(root, { provider: 'codex' });
  const bucket = { primary: { usedPercent: 0, windowDurationMins: 10080, resetsAt: Math.floor(Date.now() / 1000) + 3600 } };
  a.usage = normalizeCodexUsage({ rateLimits: bucket, ordinaryUsageAllowed: false, accountId: 'owned-account' });
  assert.ok(codexAccessBlockReason(a)); assert.equal(nextSchedule(a), null);
  a.usage = mergeCodexAccess(a.usage, normalizeCodexUsage({ rateLimits: bucket, ordinaryUsageAllowed: null, accountId: null }));
  assert.equal(a.usage.codexAccess?.ordinaryUsageAllowed, false); assert.equal(a.usage.codexAccess?.accountId, 'owned-account'); assert.ok(codexAccessBlockReason(a));
  a.usage = mergeCodexAccess(a.usage, normalizeCodexUsage({ rateLimits: bucket }));
  assert.ok(codexAccessBlockReason(a));
  a.usage = mergeCodexAccess(a.usage, normalizeCodexUsage({ rateLimits: { ...bucket, spendControlReached: false, rateLimitReachedType: 'workspace_member_usage_limit_reached' }, ordinaryUsageAllowed: true, accountId: 'owned-account' }));
  assert.equal(codexAccessBlockReason(a), undefined); assert.ok(nextSchedule(a)! > Date.now());
  a.usage = normalizeCodexUsage({ rateLimits: { ...bucket, spendControlReached: true }, ordinaryUsageAllowed: true });
  assert.ok(codexAccessBlockReason(a));
  a.usage = mergeCodexAccess(a.usage, normalizeCodexUsage({ rateLimits: bucket, ordinaryUsageAllowed: true }));
  assert.ok(codexAccessBlockReason(a));
  a.usage = mergeCodexAccess(a.usage, normalizeCodexUsage({ rateLimits: { ...bucket, spendControlReached: false }, ordinaryUsageAllowed: true }));
  assert.equal(codexAccessBlockReason(a), undefined);
  assert.throws(() => mergeCodexAccess(normalizeCodexUsage({ rateLimits: bucket, accountId: 'owned' }), normalizeCodexUsage({ rateLimits: bucket, accountId: 'foreign' })), /계정과 일치/);
});
test('Codex credits count as usage after the limits, also when only the legacy copy names them', () => {
  const read = (credits: object | null) => normalizeCodexUsage({ rateLimits: { limitId: 'codex', primary: { usedPercent: 100, windowDurationMins: 300 }, credits }, rateLimitsByLimitId: { codex: { primary: { usedPercent: 100, windowDurationMins: 300 } } } }).extraUsage;
  assert.equal(read({ hasCredits: true, unlimited: false, balance: '5' }), true); assert.equal(read({ hasCredits: false, unlimited: true }), true);
  assert.equal(read({ hasCredits: false, unlimited: false, balance: '0' }), undefined); assert.equal(read(null), undefined);
});
test('names are readable, normalized and cannot escape the home directory', () => {
  assert.equal(slugify(' My Work / 개인 '), 'my-work-개인'); assert.equal(slugify('../../work'), 'work'); assert.throws(() => slugify('.../'));
});
test('readable profile slugs truncate Unicode code points without splitting a character', () => {
  const value = slugify('a' + '𐐀'.repeat(24));
  assert.equal(value, 'a' + '𐐨'.repeat(24));
  assert.match(value, /^[\p{L}\p{N}_-]+$/u);
  assert.equal(Array.from(slugify('𐐀'.repeat(80))).length, 48);
});
test('each provider receives only its own profile and no inherited auth overrides', t => {
  const root = temporary(t), a = account(root);
  const keys = ['CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'OPENAI_API_KEY'];
  const prior = keys.map(key => process.env[key]);
  try {
    for (const key of keys) process.env[key] = 'inherited-secret';
    const claude = accountEnv(a, '/usr/local/bin/claude');
    assert.equal(claude.CLAUDE_CONFIG_DIR, a.directory); assert.equal(claude.CODEX_HOME, undefined);
    assert.equal(claude.ANTHROPIC_API_KEY, undefined); assert.equal(claude.CLAUDE_CODE_OAUTH_TOKEN, undefined);
    const codex = accountEnv({ ...a, provider: 'codex' }, '/usr/local/bin/codex');
    assert.equal(codex.CODEX_HOME, a.directory); assert.equal(codex.CLAUDE_CONFIG_DIR, undefined); assert.equal(codex.OPENAI_API_KEY, undefined);
    const defaultClaude = accountEnv({ ...a, directory: join(homedir(), '.claude') }, '/usr/local/bin/claude');
    assert.equal(defaultClaude.CLAUDE_CONFIG_DIR, undefined, 'default Claude must use its original Keychain namespace');
  } finally { keys.forEach((key, i) => { if (prior[i] === undefined) delete process.env[key]; else process.env[key] = prior[i]; }); }
});

test('Codex preserves independent main and supplementary buckets, minute durations and named-only limits', t => {
  const root = temporary(t), a = account(root, { provider: 'codex' }), now = Date.now();
  const limit = (percent: number, mins: number) => ({ usedPercent: percent, windowDurationMins: mins, resetsAt: Math.floor(now / 1000) + 3600 });
  const main = { limitId: 'codex', primary: limit(100, 90), secondary: limit(25, 10080) };
  const review = { limitId: 'review', primary: limit(30, 10080) };
  for (const indexed of [{ review }, { codex: main, review }]) {
    a.usage = normalizeCodexUsage({ rateLimits: main, rateLimitsByLimitId: indexed });
    assert.deepEqual(a.usage.windows.map(w => w.key), ['codex:primary:90', 'codex:secondary:10080', 'review:primary:10080']);
    assert.equal(a.usage.windows[0].label, '90분'); assert.equal(a.usage.windows[0].usedPercent, 100);
  }
  for (const named of [review, { primary: review.primary }]) {
    a.usage = normalizeCodexUsage({ rateLimits: named, rateLimitsByLimitId: { review: named } });
    assert.equal(a.usage.windows.length, 1); assert.equal(nextSchedule(a), null);
  }
});

test('null fields in a second copy of the Codex bucket cannot erase explicit limits', t => {
  const a = account(temporary(t), { provider: 'codex' }), now = Math.floor(Date.now() / 1000);
  const primary = { usedPercent: 100, windowDurationMins: 300, resetsAt: now + 3600 };
  const secondary = { usedPercent: 0, windowDurationMins: 10080, resetsAt: now - 60 };
  const rateLimits = { limitId: 'codex', primary, secondary };
  const rateLimitsByLimitId = { codex: { ...rateLimits, primary: null, secondary: null, spendControlReached: null, rateLimitReachedType: null } };
  for (const restriction of [{ spendControlReached: true }, { rateLimitReachedType: 'workspace_owner_credits_depleted' }]) {
    a.usage = normalizeCodexUsage({ rateLimits: { ...rateLimits, ...restriction }, rateLimitsByLimitId });
    assert.ok(codexAccessBlockReason(a)); assert.equal(nextSchedule(a), null);
  }
  a.usage = normalizeCodexUsage({ rateLimits, rateLimitsByLimitId });
  assert.equal(nextSchedule(a, now * 1000), primary.resetsAt * 1000 + 3000);
  assert.equal(a.usage.windows.length, 2);
});

test('Codex holds an omitted exhausted period until an explicit reading, even if slots reverse', t => {
  const a = account(temporary(t), { provider: 'codex' });
  const short = { usedPercent: 100, windowDurationMins: 300, resetsAt: null };
  const weekly = { usedPercent: 0, windowDurationMins: 10080, resetsAt: Math.floor(Date.now() / 1000) + 5000 };
  const read = (primary: typeof short | typeof weekly, secondary: typeof short | typeof weekly | null, accountId = 'source') =>
    mergeUsageReadback(a, normalizeCodexUsage({ accountId, rateLimits: { limitId: 'codex', primary, secondary } }));
  a.usage = read(short, weekly);
  a.usage = read(weekly, null);
  assert.equal(nextSchedule(a), null);
  const partial = normalizeCodexUsage({ accountId: 'source', rateLimits: { limitId: 'codex', primary: weekly } });
  for (const key of ['codex:300', 'review:primary:300', 'codex:review:primary:300']) {
    a.usage = mergeUsageReadback(a, { ...partial, windows: [...partial.windows, { key, label: '5시간', usedPercent: 0, resetsAt: null }] });
    assert.equal(nextSchedule(a), null);
  }
  assert.throws(() => read(weekly, { ...short, usedPercent: 5 }, 'other'), /일치/);
  assert.equal(nextSchedule(a), null);
  a.usage = read(weekly, { ...short, usedPercent: 5 });
  assert.equal(nextSchedule(a), weekly.resetsAt * 1000 + 3000);
  assert.equal(a.usage.unreportedExhausted, undefined);
});

test('Codex requires a fresh supported available credit or an explicit count-only response', t => {
  const root = temporary(t), a = account(root, { provider: 'codex' }), now = Date.now();
  const row = { id: 'specific', grantedAt: 1, resetType: 'codexRateLimits', status: 'available' };
  const usage = (credits: unknown, availableCount = 1) => normalizeCodexUsage({ rateLimits: {}, rateLimitResetCredits: { availableCount, credits } });
  a.usage = usage(null); assert.doesNotThrow(() => assertNewCodexRedemption(a)); assert.throws(() => assertNewCodexRedemption(a, row.id));
  assert.equal(resetCredits(a).serverCount, 1);
  for (const [rows, count] of [[[], 1], [[row], 2], [[row, row], 2], [[{ ...row, expiresAt: 1 }], 1]] as const) {
    a.usage = usage(rows, count);
    assert.equal(resetCredits(a).serverCount, null);
    assert.throws(() => assertNewCodexRedemption(a, row.id));
  }
  a.usage = usage([]); assert.throws(() => assertNewCodexRedemption(a));
  a.usage = usage([row]); assert.doesNotThrow(() => assertNewCodexRedemption(a, row.id)); assert.throws(() => assertNewCodexRedemption(a));
  for (const item of [{ ...row, status: 'redeeming' }, { ...row, resetType: 'unknown' }, { ...row, expiresAt: Math.floor(now / 1000) }]) {
    a.usage = usage([item]); assert.throws(() => assertNewCodexRedemption(a, row.id)); assert.throws(() => assertNewCodexRedemption(a));
  }
  a.usage = usage([row], 0); assert.throws(() => assertNewCodexRedemption(a, row.id));
  a.usage = usage([row]); delete a.usage.credits[0].resetType; assert.throws(() => assertNewCodexRedemption(a, row.id));
  a.usage = usage(null); delete a.usage.resetCreditDetailsProvided; assert.throws(() => assertNewCodexRedemption(a));
  a.usage = usage(null); a.usage.updatedAt = now - 3600000; assert.throws(() => assertNewCodexRedemption(a));
});

test('Claude scoped limits preserve model IDs and match exact versions, aliases and prefixed display names independently of order', async t => {
  const { blockingWindows } = await import('../electron/domain');
  const { quotaWindow } = await import('../shared/usage-windows');
  const a = account(temporary(t));
  const scoped = (id: string | null, display_name: string | null, percent = 100) => ({ kind: 'weekly_scoped', scope: { model: { id, display_name } }, percent });
  const first = scoped('claude-sonnet-4-5', 'Sonnet 4.5'), second = scoped('claude-sonnet-4-6', 'Sonnet 4.6', 5);
  for (const limits of [[first, second], [second, first]]) {
    a.usage = normalizeClaudeUsage(limits);
    assert.equal(a.usage.windows.length, 2);
    a.schedule.model = 'claude-sonnet-4-5-20250929';
    assert.deepEqual(blockingWindows(a).map(w => w.label), ['Sonnet 4.5']);
    a.schedule.model = 'claude-sonnet-4-6'; assert.deepEqual(blockingWindows(a), []);
    a.schedule.model = 'sonnet'; assert.equal(blockingWindows(a).length, 1);
  }
  for (const [model, limit] of [['haiku', scoped(null, 'Haiku')], ['claude-sonnet-4-5', scoped(null, 'Claude Sonnet 4.5')], ['haiku', scoped('claude-haiku-4-5', null)], ['claude-3-5-haiku-20241022', scoped(null, 'Haiku')]] as const) {
    a.usage = normalizeClaudeUsage([limit]); a.schedule.model = model;
    assert.equal(blockingWindows(a).length, 1);
    a.schedule.model = 'opus'; assert.equal(blockingWindows(a).length, 0);
  }
  a.usage = normalizeClaudeUsage([scoped('claude-fable-1', 'Fable', 5), scoped('claude-fable-2', 'Fable', 99)]);
  assert.equal(quotaWindow(a.provider, a.usage.windows, 'fable')?.usedPercent, 99);
});

test('limits from a response update only the limits they name, without looking like a new read', t => {
  const reset = Date.parse('2035-06-15T12:30:00Z'), week = reset + 5 * 86400000, minute = 60000;
  const fable = { key: 'seven_day_fable', label: 'Fable', usedPercent: 71, resetsAt: week };
  const read = { ...normalizeClaudeUsage([claudeLimit('session', 40, reset + 700), claudeLimit('weekly_all', 60, week)]), updatedAt: 1000 };
  read.windows.push(fable);
  const a = account(temporary(t)), apply = (usage: Usage, sample: LimitSample) => sampledUsage({ ...a, usage }, sample);
  const sample = (used: number, resetsAt = reset, at = 2000) => apply(read, { at, limits: { five_hour: { used, resetsAt } } });
  const updated = sample(43);
  assert.deepEqual(updated.windows, [{ ...read.windows[0], usedPercent: 43 }, read.windows[1], fable], 'the reset keeps its value because both name the same one');
  assert.equal(updated.updatedAt, 1000);
  assert.equal(sample(40), read); assert.equal(sample(39), read, 'another work answered earlier');
  assert.equal(sample(43, reset, 1000), read, 'the read is newer'); assert.equal(sample(99, reset - 5 * 60 * minute), read, 'the previous window has ended');
  assert.deepEqual(sample(2, reset + 300 * minute).windows[0], { ...read.windows[0], usedPercent: 2, resetsAt: reset + 300 * minute }, 'a new window starts low');
  const idle = { ...read, windows: [{ ...read.windows[0], usedPercent: 0, resetsAt: null }, fable] };
  assert.deepEqual(apply(idle, { at: 2000, limits: { five_hour: { used: 1, resetsAt: reset }, seven_day: { used: 60, resetsAt: week } } }).windows, [
    { key: 'five_hour', label: '5시간', usedPercent: 1, resetsAt: reset }, { key: 'seven_day', label: '주간', usedPercent: 60, resetsAt: week }, fable,
  ].sort((a, b) => ['seven_day', 'five_hour', 'seven_day_fable'].indexOf(a.key) - ['seven_day', 'five_hour', 'seven_day_fable'].indexOf(b.key)));
  const blocked = { ...read, windows: [fable], unreportedExhausted: [{ ...read.windows[0], usedPercent: 100 }] };
  assert.equal(apply(blocked, { at: 2000, limits: { five_hour: { used: 3, resetsAt: reset } } }).unreportedExhausted, undefined, 'a reported limit is no longer missing');
});

test('a response gives the two main limits while Claude Code has no current report', t => {
  const at = 10_000_000, reset = at + 3600_000, week = at + 5 * 86400000, a = account(temporary(t));
  const both = { at, limits: { five_hour: { used: 90, resetsAt: reset }, seven_day: { used: 20, resetsAt: week } } };
  const windows = [{ key: 'five_hour', label: '5시간', usedPercent: 90, resetsAt: reset }, { key: 'seven_day', label: '주간', usedPercent: 20, resetsAt: week }];
  const old = { ...normalizeClaudeUsage([claudeLimit('session', 95, reset), claudeLimit({ model: 'Fable' }, 71, week)]), updatedAt: at - 7 * 60_000 };
  const failed = { ...old, updatedAt: at - 1000, error: 'offline' };
  for (const usage of [a.usage, old, failed]) assert.deepEqual(sampledUsage({ ...a, usage }, both), { windows, updatedAt: at, source: 'claude-work', resetCount: null, credits: [] });
  // A weekly limit alone cannot say when the 5-hour limit returns.
  assert.equal(sampledUsage({ ...a, usage: old }, { at, limits: { seven_day: both.limits.seven_day } }), old);
  assert.equal(sampledUsage({ ...a, usage: failed }, { ...both, at: failed.updatedAt }), failed);
  const working = sampledUsage(a, both);
  assert.deepEqual(sampledUsage({ ...a, usage: working }, { at: at + 60_000, limits: { five_hour: { used: 93, resetsAt: reset } } }), { ...working, updatedAt: at + 60_000, windows: [{ ...windows[0], usedPercent: 93 }, windows[1]] });
  assert.equal(sampledUsage({ ...a, usage: working }, { at: at + 60_000, limits: { five_hour: { used: 90, resetsAt: reset } } }).updatedAt, at + 60_000, 'an unchanged value was still confirmed');
});
