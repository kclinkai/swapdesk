import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { QuotaAlerts, quotaAlertText, type QuotaAlert } from '../electron/quota-alerts';
import { formatDateTime } from '../shared/date-time';
import { parseAppEvent } from '../shared/response-schema';
import type { Account, Provider, UsageWindow } from '../shared/types';
import { account, temporary } from './helpers';

const start = 1_780_000_000_000, minute = 60_000, hour = 60 * minute;
const five = (usedPercent: number, resetsAt: number | null = start + 5 * hour): UsageWindow => ({ key: 'five_hour', label: '5시간', usedPercent, resetsAt });
const week = (usedPercent: number, resetsAt: number | null = start + 100 * hour): UsageWindow => ({ key: 'seven_day', label: '주간', usedPercent, resetsAt });

function watch(t: TestContext, provider: Provider = 'claude') {
  const a = account(temporary(t), { provider }), alerts = new QuotaAlerts(), received: QuotaAlert[] = [];
  let undelivered = () => {};
  const check = (now: number, shown = true) => {
    received.length = 0;
    alerts.check([a], now, shown ? (alert, undo) => { received.push(alert); undelivered = undo; } : undefined);
    return received.map(({ low, reset }) => ({ low: low.map(limit => `${limit.kind} ${limit.percent}`), reset: reset.map(limit => limit.kind) }));
  };
  const read = (now: number, windows: UsageWindow[], shown?: boolean) => { a.usage = { ...a.usage, source: provider === 'claude' ? 'claude' : 'codex', updatedAt: now, windows }; return check(now, shown); };
  return { a, alerts, read, check, refuse: () => undelivered() };
}

test('a limit is reported once when it runs low and once when a new reading confirms its reset', t => {
  const { read, check } = watch(t);
  assert.deepEqual(read(start, [five(50), week(20)]), []);
  assert.deepEqual(read(start + minute, [five(89), week(20)]), []);
  assert.deepEqual(read(start + 2 * minute, [five(91), week(20)]), [{ low: ['short 9%'], reset: [] }]);
  assert.deepEqual(check(start + 3 * minute), []);
  // The reported reset moves a little between reads, and usage can round below the threshold again.
  assert.deepEqual(read(start + 4 * minute, [five(89, start + 5 * hour + 2000), week(20)]), []);
  assert.deepEqual(read(start + 5 * minute, [five(100, start + 5 * hour - 1000), week(20)]), []);
  assert.deepEqual(check(start + 5 * hour + minute), [], 'the reset time alone is not a confirmed reset');
  assert.deepEqual(read(start + 5 * hour + 2 * minute, [five(3, start + 10 * hour), week(20)]), [{ low: [], reset: ['short'] }]);
  assert.deepEqual(check(start + 5 * hour + 3 * minute), []);
  assert.deepEqual(read(start + 6 * hour, [five(95, start + 10 * hour), week(20)]), [{ low: ['short 5%'], reset: [] }]);
});

test('an idle limit without a reset time and an early reset both confirm that the limit is available again', t => {
  const { read } = watch(t);
  read(start, [five(50)]); read(start + minute, [five(97)]);
  assert.deepEqual(read(start + 5 * hour + minute, [five(0, null)]), [{ low: [], reset: ['short'] }]);
  assert.deepEqual(read(start + 5 * hour + 2 * minute, [five(1, start + 10 * hour)]), []);
  assert.deepEqual(read(start + 6 * hour, [five(92, start + 10 * hour)]), [{ low: ['short 8%'], reset: [] }]);
  assert.deepEqual(read(start + 7 * hour, [five(2, start + 12 * hour)]), [{ low: [], reset: ['short'] }]);
  assert.deepEqual(read(start + 8 * hour, [five(100, start + 12 * hour)]), [{ low: ['short 0%'], reset: [] }]);
  assert.deepEqual(read(start + 9 * hour, [five(100, null)]), [], 'an exhausted limit that loses its reset time has not been reset');
});

test('a limit that was already low when the app started is only reported after its reset', t => {
  const { read } = watch(t);
  assert.deepEqual(read(start, [five(100), week(95)]), []);
  assert.deepEqual(read(start + 5 * hour + minute, [five(0, start + 10 * hour), week(96)]), [{ low: [], reset: ['short'] }]);
});

test('unconfirmed readings neither alert nor forget what was reported', t => {
  const { a, read, check } = watch(t);
  read(start, [five(50)]);
  a.usage = { ...a.usage, windows: [five(95)], error: '조회 실패' };
  assert.deepEqual(check(start + minute), []);
  delete a.usage.error; a.usage.updatedAt = start;
  assert.deepEqual(check(start + 10 * minute), [], 'a stale reading is not a confirmed one');
  assert.deepEqual(read(start + 11 * minute, [five(95)]), [{ low: ['short 5%'], reset: [] }]);
  a.auth = 'error';
  assert.deepEqual(check(start + 12 * minute), []);
  a.auth = 'connected';
  assert.deepEqual(read(start + 13 * minute, [five(96)]), []);
  assert.deepEqual(read(start + 14 * minute, []), [], 'a limit missing from one reading is not a reset');
  assert.deepEqual(read(start + 15 * minute, [five(97)]), []);
});

test('another login in the same account folder starts from its own limits', t => {
  const { a, read } = watch(t);
  read(start, [five(50)]); read(start + minute, [five(99)]);
  a.identity = 'another-login';
  assert.deepEqual(read(start + 2 * minute, [five(1, start + 7 * hour)]), []);
});

test('accounts with the same name are told apart without showing their emails', t => {
  const root = temporary(t), named = (provider: Provider, folder: string) => account(join(root, folder), { id: folder, provider, name: 'Work', directory: join(root, folder), email: `${folder.slice(1)}@example.test` });
  const names = (accounts: Account[]) => {
    const alerts = new QuotaAlerts(); let shown: string[] = [];
    const read = (now: number, usedPercent: number) => {
      for (const a of accounts) a.usage = { ...a.usage, source: a.provider === 'claude' ? 'claude' : 'codex', updatedAt: now, windows: [a.provider === 'claude' ? five(usedPercent) : { ...five(usedPercent), key: 'codex:primary:300' }] };
      alerts.check(accounts, now, alert => { shown = alert.low.map(limit => limit.accountName); });
    };
    read(start, 50); read(start + minute, 95); return shown;
  };
  const claude = named('claude', '.claude-work'), second = named('claude', '.claude-work-2'), codex = named('codex', '.codex-work');
  assert.deepEqual(names([claude]), ['Work']);
  assert.deepEqual(names([claude, codex]), ['Work (Claude Code)', 'Work (Codex)']);
  assert.deepEqual(names([claude, second, codex]), ['Work (Claude Code · work)', 'Work (Claude Code · work-2)', 'Work (Codex)']);
});

test('one check combines every changed limit, and a refused or failed notification is delivered later', t => {
  const { a, alerts, read, check, refuse } = watch(t);
  const fable = (usedPercent: number): UsageWindow => ({ key: 'weekly_scoped:fable', label: 'Fable', usedPercent, resetsAt: start + 100 * hour });
  read(start, [five(50), week(50), fable(50)]);
  const alert = [{ low: ['short 5%', 'fable 10%'], reset: [] }];
  assert.deepEqual(read(start + minute, [five(95), week(50), fable(90)]), alert);
  refuse();
  assert.deepEqual(check(start + 2 * minute), alert);
  assert.deepEqual(check(start + 3 * minute), []);
  a.usage = { ...a.usage, updatedAt: start + 4 * minute, windows: [five(95), week(99), fable(90)] };
  assert.throws(() => alerts.check([a], start + 4 * minute, () => { throw new Error('notification unavailable'); }), /unavailable/);
  assert.deepEqual(check(start + 5 * minute), [{ low: ['weekly 1%'], reset: [] }]);
});

test('changes while alerts are off are not reported when they are turned on', t => {
  const { read, check } = watch(t);
  read(start, [five(50)], false);
  assert.deepEqual(read(start + minute, [five(95)], false), []);
  assert.deepEqual(check(start + 2 * minute), []);
});

test('Codex limits use the main windows', t => {
  const codex = watch(t, 'codex'), main = (usedPercent: number): UsageWindow => ({ key: 'codex:primary:300', label: '5시간', usedPercent, resetsAt: start + 5 * hour });
  const other = (usedPercent: number): UsageWindow => ({ key: 'other:primary:300', label: '기타', usedPercent, resetsAt: start + 5 * hour });
  codex.read(start, [main(10), other(10)]);
  assert.deepEqual(codex.read(start + minute, [main(10), other(100)]), []);
  assert.deepEqual(codex.read(start + 2 * minute, [main(93), other(100)]), [{ low: ['short 7%'], reset: [] }]);
});

test('a small rest is reported as it is and only a balance of ten percent or less counts as low', t => {
  const { a, alerts, read } = watch(t);
  read(start, [five(50)]);
  assert.deepEqual(read(start + minute, [five(89.6)]), []);
  a.usage = { ...a.usage, updatedAt: start + 2 * minute, windows: [five(99.6)] };
  const shown: string[] = [];
  alerts.check([a], start + 2 * minute, alert => { shown.push(quotaAlertText(alert, 'ko').title, quotaAlertText(alert, 'en').title); });
  assert.deepEqual(shown, [`${a.name} · 5시간 한도 <1% 남음`, `${a.name} · 5-hour limit: <1% left`]);
});

test('the notification names the account and limit in each language and never the email', () => {
  const limit = (accountName: string, kind: QuotaAlert['low'][number]['kind'], remaining: number, resetsAt: number | null = start) => ({ accountId: accountName, accountName, kind, percent: `${remaining}%`, resetsAt });
  assert.deepEqual(quotaAlertText({ low: [limit('회사', 'short', 8)], reset: [] }, 'ko'), { title: '회사 · 5시간 한도 8% 남음', body: `리셋 시각: ${formatDateTime('ko', 'compact', start)}` });
  assert.deepEqual(quotaAlertText({ low: [limit('Work', 'fable', 0, null)], reset: [] }, 'en'), { title: 'Work · Fable limit: 0% left', body: 'The reset time is unavailable.' });
  assert.deepEqual(quotaAlertText({ low: [], reset: [limit('工作', 'weekly', 100)] }, 'zh-CN'), { title: '工作 · 每周额度已重置', body: '当前可用 100%。' });
  const many = quotaAlertText({ low: [limit('A', 'short', 8), limit('B', 'weekly', 3)], reset: [limit('C', 'short', 99), limit('D', 'short', 98)] }, 'ko');
  assert.deepEqual(many, { title: '한도 부족 2건 · 리셋 2건', body: 'A · 5시간 한도 8% 남음\nB · 주간 한도 3% 남음\nC · 5시간 한도 리셋됨\n그 밖에 1건' });
});

test('opening an account from a notification carries only its identifier', () => {
  const event = { type: 'open-account', id: '3f0b8a52-5a0f-4c39-9a53-0d5b4f0a7f11' };
  assert.deepEqual(parseAppEvent(event), event);
  assert.throws(() => parseAppEvent({ ...event, email: 'a@example.com' }));
});
