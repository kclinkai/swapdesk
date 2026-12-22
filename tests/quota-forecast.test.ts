import assert from 'node:assert/strict';
import test from 'node:test';
import { forecastQuotas } from '../shared/quota-forecast';
import type { QuotaSample } from '../shared/analytics';

const MINUTE = 60_000, HOUR = 60 * MINUTE, start = 1_800_000_000_000;
const read = (minutes: number, windows: QuotaSample['windows'], status: QuotaSample['status'] = 'ready'): QuotaSample =>
  ({ accountId: '11111111-1111-4111-8111-111111111111', accountName: 'A', provider: 'claude', at: start + minutes * MINUTE, status, windows });
const short = (usedPercent: number, resetsAt = start + 4 * HOUR) => ({ key: 'five_hour', label: '5시간', usedPercent, resetsAt });
const weekly = (usedPercent: number, resetsAt = start + 100 * HOUR) => ({ key: 'seven_day', label: '주간', usedPercent, resetsAt });

test('a limit that runs out before its reset gets the time at the recent pace', () => {
  // 40% to 70% in one hour leaves 30%, which is one more hour.
  const samples = [read(0, [short(40)]), read(30, [short(50)]), read(60, [short(70)])];
  assert.deepEqual(forecastQuotas(samples), [{ key: 'five_hour', basis: HOUR, fullAt: start + 2 * HOUR }]);
  // An earlier quiet period does not slow the pace of the last hour.
  assert.deepEqual(forecastQuotas([read(-60, [short(40)]), ...samples]), forecastQuotas(samples));
});

test('a limit that lasts until its reset has no time', () => {
  assert.deepEqual(forecastQuotas([read(0, [short(10)]), read(60, [short(14)])]), [{ key: 'five_hour', basis: HOUR, fullAt: null }]);
});

test('one busy hour does not decide the weekly limit', () => {
  const day = [read(-23 * 60, [weekly(20)]), read(0, [weekly(20)]), read(60, [weekly(32)])];
  assert.deepEqual(forecastQuotas(day), [{ key: 'seven_day', basis: 24 * HOUR, fullAt: null }]);
  assert.deepEqual(forecastQuotas(day.slice(1)), [], 'one hour of history');
});

test('nothing is shown without enough history or recent use', () => {
  const none = (...samples: QuotaSample[]) => assert.deepEqual(forecastQuotas(samples), []);
  none();
  none(read(0, [short(40)]), read(20, [short(60)]));
  none(read(0, [short(40)]), read(60, [short(41)]));
  none(read(0, [short(40)]), read(60, [short(100)]));
  none(read(0, [], 'failed'), read(60, [short(70)]));
});

test('a reset starts a new period, and a drifting reset time does not', () => {
  const next = start + 9 * HOUR;
  assert.deepEqual(forecastQuotas([read(0, [short(90)]), read(20, [short(2, next)]), read(60, [short(22, next + 5000)])]),
    [{ key: 'five_hour', basis: 40 * MINUTE, fullAt: start + 60 * MINUTE + 156 * MINUTE }]);
  assert.deepEqual(forecastQuotas([read(0, [short(90)]), read(50, [short(2, next)]), read(60, [short(22, next)])]), []);
});
