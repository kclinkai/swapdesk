import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CreditReminders, type CreditReminder } from '../electron/credit-reminders';
import { parseAppEvent } from '../shared/response-schema';
import type { ResetCredit } from '../shared/types';
import { account, temporary } from './helpers';

const now = 1_780_000_000_000;
const day = 86_400_000;
const manual: ResetCredit = { id: 'one', title: 'My reminder', status: 'available', source: 'manual', expiresAt: now + day };
const server: ResetCredit = { ...manual, title: 'Codex 리셋권', source: 'server', resetType: 'codexRateLimits' };

test('one notification per check separates manual notes from confirmed credits, including overlapping identifiers', t => {
  const a = account(temporary(t), { provider: 'codex', manualCredits: [{ ...manual }] });
  Object.assign(a.usage, { source: 'codex', updatedAt: now, resetCount: 1, resetCreditDetailsProvided: true, credits: [server] });
  const reminders = new CreditReminders(), received: CreditReminder[] = [];
  const check = (at: number) => reminders.check([a], at, notice => received.push(notice));
  check(now - 1);
  assert.equal(received.length, 0);
  check(now);
  assert.deepEqual(received, [{ server: 1, manual: 1, single: undefined }]);
  check(now + 1);
  check(now + 600_000);
  a.usage.updatedAt = now + 600_000;
  check(now + 600_001);
  assert.equal(received.length, 1);
  a.manualCredits[0].expiresAt = now + day + 600_000;
  check(now + 600_002);
  assert.deepEqual(received[1], { server: 0, manual: 1, single: { accountName: a.name, title: manual.title } });
  check(now + day + 600_000);
  assert.equal(received.length, 2);
});

test('a reminder the system refused to show is delivered at a later check', t => {
  const a = account(temporary(t), { provider: 'codex', manualCredits: [{ ...manual }] });
  const reminders = new CreditReminders(); let shown = 0, refuse = () => {};
  const check = () => reminders.check([a], now, (_notice, undelivered) => { shown++; refuse = undelivered; });
  check(); refuse(); check();
  assert.equal(shown, 2);
  check(); assert.equal(shown, 2);
});

test('uncertain, stale, unsupported, expired and inconsistent entries do not generate misleading reminders', t => {
  const a = account(temporary(t), { provider: 'codex' });
  const reminders = new CreditReminders(), received: CreditReminder[] = [];
  const check = () => reminders.check([a], now, notice => received.push(notice));
  a.manualCredits = [{ ...manual, id: 'used', status: 'used' }, { ...manual, id: 'expired', expiresAt: now }, { ...manual, expiresAt: null }];
  Object.assign(a.usage, { source: 'codex', updatedAt: now, resetCount: 2, resetCreditDetailsProvided: true, credits: [server] });
  check();
  a.usage.credits = [{ ...server, resetType: 'unknown' }];
  a.usage.resetCount = 0;
  check();
  a.usage.credits = [server];
  a.usage.resetCount = 1;
  a.pendingRedemption = { idempotencyKey: 'same-request' };
  check();
  delete a.pendingRedemption;
  a.usage.updatedAt = now - 10 * 60_000;
  check();
  assert.equal(received.length, 0);
  a.usage.updatedAt = now;
  assert.throws(() => reminders.check([a], now, () => { throw new Error('notification unavailable'); }));
  check();
  check();
  assert.deepEqual(received, [{ server: 1, manual: 0, single: { accountName: a.name, title: server.title } }]);
});

test('the reminder event contains no account data or action payload', () => {
  const event = { type: 'show-expiring-credits' };
  assert.deepEqual(parseAppEvent(event), event);
  assert.throws(() => parseAppEvent({ ...event, id: manual.id }));
});
