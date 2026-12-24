import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { calendarTimestamp, calendarDate, CALENDAR_DATE_MIN, CALENDAR_DATE_MAX } from '../shared/calendar-date';

for (const timezone of ['America/Los_Angeles', 'Asia/Seoul', 'UTC']) test(`calendar dates preserve local day through repeated saves in ${timezone}`, () => {
  const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `import assert from 'node:assert/strict'; import {calendarDate,calendarTimestamp} from './shared/calendar-date.ts';
    for (const value of ['1970-01-01','9999-12-31','2026-09-30','2026-03-08','2026-11-01','2028-02-29']) {
      let timestamp=calendarTimestamp(value);
      for(let i=0;i<5;i++) { assert.equal(calendarDate(timestamp),value); const d=new Date(timestamp); assert.equal(d.getHours(),23); assert.equal(d.getMinutes(),59); timestamp=calendarTimestamp(calendarDate(timestamp)); }
    }`], { env: { ...process.env, TZ: timezone }, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});
/** Runs `calendar-date` in another time zone. */
function inZone(timezone: string, script: string) {
  const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `import {calendarDate,calendarTimestamp} from './shared/calendar-date.ts'; console.log(JSON.stringify(${script}));`],
    { env: { ...process.env, TZ: timezone }, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}
test('a renewal date keeps its day in every time zone', () => {
  // January and July differ where clocks change for summer.
  const days = ['2027-01-31', '2027-07-31', '2028-02-29'];
  // The value that a Mac in Seoul has always saved.
  assert.deepEqual(inZone('Asia/Seoul', `calendarTimestamp('2027-01-31')`), Date.parse('2027-01-31T23:59:00+09:00'));
  const entered = ['Asia/Seoul', 'Asia/Shanghai', 'Asia/Kathmandu', 'Europe/London', 'America/New_York', 'America/Los_Angeles', 'Pacific/Honolulu', 'Pacific/Auckland', 'Pacific/Chatham', 'Pacific/Kiritimati']
    .map(zone => [zone, inZone(zone, `${JSON.stringify(days)}.map(calendarTimestamp)`)] as const);
  for (const viewer of ['Asia/Seoul', 'America/Los_Angeles', 'Europe/London', 'Asia/Kolkata', 'Pacific/Auckland']) {
    const elsewhere = entered.filter(([zone]) => zone !== 'Pacific/Kiritimati');
    assert.deepEqual(inZone(viewer, `${JSON.stringify(elsewhere)}.map(([zone, saved]) => [zone, saved.map(calendarDate)])`), elsewhere.map(([zone]) => [zone, days]), viewer);
  }
  // UTC+14 and UTC-10 save the same times. Where a date was entered, it stays the same.
  const [zone, saved] = entered.at(-1)!;
  assert.deepEqual(inZone(zone, `${JSON.stringify(saved)}.map(calendarDate)`), days);
});
test('renewal input accepts both supported boundaries and refuses older or five-digit years', () => {
  for (const boundary of [CALENDAR_DATE_MIN, CALENDAR_DATE_MAX]) assert.equal(calendarDate(calendarTimestamp(boundary)), boundary);
  for (const value of ['1969-12-31', '0001-01-01', '10000-01-01', '99999-12-31', '2026-02-29']) assert.throws(() => calendarTimestamp(value));
  const old = new Date(0); old.setFullYear(1969, 11, 31); old.setHours(12, 0, 0, 0);
  assert.equal(calendarDate(old.getTime()), '1969-12-31');
});
test('empty and epoch dates remain explicit and malformed days are rejected', () => {
  assert.equal(calendarTimestamp(''), null); assert.equal(calendarDate(null), ''); assert.notEqual(calendarDate(0), '');
  for (const value of ['2026-02-30','2026-9-30','2026-13-01','2026-00-01','invalid']) assert.throws(() => calendarTimestamp(value));
});
