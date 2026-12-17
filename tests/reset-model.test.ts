import { test } from 'node:test';
import assert from 'node:assert/strict';
import { account, temporary } from './helpers';
import { normalizeCodexUsage } from '../electron/domain';
import { canConfirmReset, redemptionRequest, resetOverview, sameResetRequest } from '../src/reset-model';
import { parseExpiryInput } from '../src/ResetCredits';

const detail = { id: 'selected', grantedAt: 1, resetType: 'codexRateLimits', status: 'available' };
const usage = (availableCount: number, credits?: unknown[]) => normalizeCodexUsage({ rateLimits: {}, rateLimitResetCredits: { availableCount, credits } });

test('reset view keeps confirmed quantities, manual notes and blocked readbacks separate', t => {
  const root = temporary(t);
  const byCount = account(root, { provider: 'codex', usage: usage(3) });
  const specific = account(root, { provider: 'codex', usage: usage(1, [detail]) });
  const mismatch = account(root, { provider: 'codex', usage: usage(2, [detail]) });
  const stale = account(root, { provider: 'codex', usage: { ...usage(4), updatedAt: 1 } });
  const now = Date.now();
  specific.manualCredits.push(
    { id: detail.id, title: 'Manual', status: 'available', source: 'manual', expiresAt: null },
    { id: 'expired', title: 'Past', status: 'available', source: 'manual', expiresAt: now },
  );
  const { rows, serverCount, manualCount, unknown, pending } = resetOverview([byCount, specific, mismatch, stale], now);
  assert.deepEqual([serverCount, manualCount, unknown, pending], [4, 1, 2, 0]);
  assert.equal(new Set(rows.map(item => item.id)).size, rows.length);
  assert.deepEqual(rows.map(row => redemptionRequest(row, now)).filter(Boolean), [
    { type: 'reset.use', id: byCount.id, creditId: undefined, expectedTarget: { identity: null, workspaceId: null } },
    { type: 'reset.use', id: specific.id, creditId: detail.id, expectedTarget: { identity: null, workspaceId: null } },
  ]);
});

test('a new confirmation expires if the balance, credit identity or readback changes while open', t => {
  const root = temporary(t);
  for (const specific of [false, true]) {
    const a = account(root, { provider: 'codex', usage: usage(1, specific ? [detail] : undefined) });
    const now = Date.now();
    const command = redemptionRequest(resetOverview([a], now).rows[0], now)!;
    assert.ok(sameResetRequest(a, command));
    assert.ok(canConfirmReset(a, command, now));
    assert.ok(!sameResetRequest(a, command, now + 7 * 60_000));
    assert.ok(!sameResetRequest({ ...a, subscription: false }, command));
    assert.ok(!sameResetRequest({ ...a, usage: usage(0) }, command));
    assert.ok(!sameResetRequest({ ...a, usage: usage(1, [{ ...detail, id: 'another' }]) }, command));
    assert.ok(!sameResetRequest({ ...a, usage: { ...a.usage, error: '429' } }, command));
  }
});

test('a new confirmation survives display updates and expires when the login or workspace changes', t => {
  const root = temporary(t), email = 'member@example.test';
  for (const credit of [undefined, detail]) {
    const a = account(root, { provider: 'codex', identity: email, email, usage: usage(1, credit && [credit]) });
    const now = Date.now(), request = () => redemptionRequest(resetOverview([a], now).rows[0], now)!;
    const command = request();
    a.name = 'Renamed';
    a.usage = usage(1, credit && [credit]);
    assert.ok(canConfirmReset(a, command, now));
    a.usage.codexAccess!.accountId = 'workspace';
    assert.ok(!canConfirmReset(a, command, now));
    const reviewed = request();
    assert.ok(canConfirmReset(a, reviewed, now));
    a.identity = 'verified';
    assert.ok(!canConfirmReset(a, reviewed, now));
    assert.ok(canConfirmReset(a, request(), now));
  }
});

test('a lost redemption stays first, has exactly one action and cannot be reconfirmed as a new use', t => {
  const root = temporary(t);
  for (const creditId of [undefined, detail.id]) {
    const pending = { creditId, idempotencyKey: 'request-one' };
    const a = account(root, { provider: 'codex', identity: 'original-id', usage: creditId ? usage(1, [detail]) : usage(2), pendingRedemption: pending });
    const b = account(root, { provider: 'codex', usage: usage(6) });
    for (const auth of ['connected', 'error', 'signed-out'] as const) {
      a.auth = auth;
      const { rows, serverCount, pending: waiting } = resetOverview([b, a], Date.now());
      assert.deepEqual([serverCount, waiting, rows.length, rows[0].kind], [6, 1, 2, 'pending']);
      const command = redemptionRequest(rows[0], Date.now())!;
      assert.deepEqual(command, { type: 'reset.use', id: a.id, creditId, expectedKey: pending.idempotencyKey });
      assert.ok(sameResetRequest(a, command));
      assert.ok(!sameResetRequest(a, { ...command, expectedKey: undefined }));
      assert.ok(!sameResetRequest(a, { ...command, creditId: 'other' }));
      assert.ok(!sameResetRequest({ ...a, pendingRedemption: { ...pending, idempotencyKey: 'request-two' } }, command));
      assert.ok(!sameResetRequest({ ...a, pendingRedemption: undefined }, command));
      const unidentified = { ...a, identity: null, email: null };
      assert.equal(redemptionRequest(resetOverview([unidentified], Date.now()).rows[0], Date.now()), null);
      assert.ok(!sameResetRequest(unidentified, command));
      const emailOnly = { ...unidentified, email: 'original@example.test' };
      for (const identity of [null, '   ']) {
        const latest = { ...emailOnly, identity };
        assert.ok(sameResetRequest(latest, command));
        assert.equal(redemptionRequest(resetOverview([latest], Date.now()).rows[0], Date.now()), null);
        assert.ok(!canConfirmReset(latest, command));
      }
      const checked = { ...emailOnly, identity: emailOnly.email };
      assert.deepEqual(redemptionRequest(resetOverview([checked], Date.now()).rows[0], Date.now()), command);
      assert.ok(canConfirmReset(checked, command));
      assert.ok(canConfirmReset({ ...checked, identity: 'verified' }, command));
      assert.ok(!canConfirmReset(checked, { ...command, expectedKey: 'another' }));
      assert.ok(!sameResetRequest(undefined, command));
      assert.ok(!sameResetRequest(b, command));
    }
  }
});

test('parseExpiryInput rejects calendar rollovers and invalid dates while accepting real dates', () => {
  assert.deepEqual(parseExpiryInput(''), { ok: true, value: null });
  assert.deepEqual(parseExpiryInput('   '), { ok: true, value: null });
  for (const invalid of [
    '2026-02-31T10:00',
    '2026-02-29T10:00',
    '2026-04-31T12:00',
    '2026-13-01T00:00',
    '2026-01-01T24:00',
    '1969-12-31T23:59',
    'not-a-date',
  ]) {
    assert.deepEqual(parseExpiryInput(invalid), { ok: false }, invalid);
  }
  const leap = parseExpiryInput('2024-02-29T12:30');
  assert.equal(leap.ok, true);
  assert.equal(leap.value, new Date(2024, 1, 29, 12, 30, 0, 0).getTime());
  const regular = parseExpiryInput('2026-06-15T09:45');
  assert.equal(regular.ok, true);
  assert.equal(regular.value, new Date(2026, 5, 15, 9, 45, 0, 0).getTime());
});
