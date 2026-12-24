import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { AnalyticsReport, AnalyticsRow } from '../shared/analytics';
import { analyticsQuerySchema } from '../shared/analytics-query';
import { nameAccounts, usageAccountNames, usageFacets, usageFacetScope, usageRange } from '../src/analytics-filters';
import type { AppState } from '../shared/types';
import type { DeviceView } from '../shared/devices';
import { setLocale } from '../src/i18n';
import { account, localDeviceData, temporary } from './helpers';

setLocale('ko');

const row = (key: string, label = key): AnalyticsRow => ({
  key, label, provider: 'claude', events: 1, costUsd: null, unknownCostEvents: 1,
  input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheWriteUnknown: 0,
});

test('usage dates follow local day boundaries even when midnight or a whole date is skipped', () => {
  const previous = process.env.TZ;
  try {
    for (const [zone, date, start, end] of [
      ['Africa/Cairo', '2026-04-24', '2026-04-23T22:00Z', '2026-04-24T21:00Z'],
      ['America/New_York', '2026-11-01', '2026-11-01T04:00Z', '2026-11-02T05:00Z'],
    ]) {
      process.env.TZ = zone;
      const range = usageRange('custom', date, date);
      assert.deepEqual(analyticsQuerySchema.parse(range), { from: Date.parse(start), to: Date.parse(end), calendarZone: zone });
      const today = usageRange('today', '', '', new Date(range.to - 1));
      assert.equal(today.from, range.from);
      assert.deepEqual(analyticsQuerySchema.parse(today), { from: range.from, to: range.to, rolling: true, calendarZone: zone });
      assert.equal(usageRange('today', '', '', new Date(range.to)).from, range.to);
    }
    process.env.TZ = 'Pacific/Apia';
    for (const [from, to] of [['2011-12-29', '2011-12-30'], ['2011-12-30', '2011-12-31']]) {
      assert.equal(analyticsQuerySchema.safeParse(usageRange('custom', from, to)).success, false);
    }
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
});

test('the last 7 and 30 days are whole calendar days that include today, also across days of 23 and 25 hours', () => {
  const previous = process.env.TZ;
  try {
    // Midnight does not exist on 24 April in Cairo, so that day starts at 01:00.
    for (const [zone, now, week, month] of [
      ['Asia/Seoul', '2026-12-24T00:00+09:00', '2026-12-18T00:00+09:00', '2026-11-25T00:00+09:00'],
      ['Asia/Seoul', '2026-12-24T23:59+09:00', '2026-12-18T00:00+09:00', '2026-11-25T00:00+09:00'],
      ['America/New_York', '2026-03-10T09:00-04:00', '2026-03-04T00:00-05:00', '2026-02-09T00:00-05:00'],
      ['America/New_York', '2026-11-03T09:00-05:00', '2026-10-28T00:00-04:00', '2026-10-05T00:00-04:00'],
      ['Africa/Cairo', '2026-04-30T09:00+03:00', '2026-04-24T01:00+03:00', '2026-04-01T00:00+02:00'],
    ]) {
      process.env.TZ = zone;
      for (const [period, start] of [['7', week], ['30', month]]) {
        const range = analyticsQuerySchema.parse(usageRange(period, '', '', new Date(now)));
        assert.equal(new Date(range.from).toISOString(), new Date(start).toISOString(), `${zone} ${period}`);
        assert.equal(range.to, Date.parse(now) + 1);
      }
    }
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
});

test('usage account filters prefer the current name, disambiguate duplicates and keep renamed history separate', t => {
  const root = temporary(t);
  const a = account(root, { name: 'New' }), b = account(root, { name: 'New', provider: 'codex' });
  const past = [row(a.id, 'Old'), row('other', 'Former'), row('unknown:claude')];
  assert.deepEqual([...usageAccountNames([a], past)], [[a.id, 'New'], ['other', 'Former']]);
  const duplicate = usageAccountNames([a, b], past);
  assert.match(duplicate.get(a.id)!, /New.*Claude/);
  assert.match(duplicate.get(b.id)!, /New.*Codex/);
});

test('usage recorded before accounts changed names is shown under the names they have now', t => {
  const root = temporary(t), first = account(root, { name: 'Home' }), second = account(root, { name: 'Work' });
  const accounts = [row(first.id, 'Work'), row(second.id, 'Home'), row('removed', 'Former'), row('unknown:claude')], names = usageAccountNames([first, second], accounts);
  const report = (group: 'accounts' | 'models') => ({ accounts, models: [row(first.id, 'model')], comparison: { group, series: [{ total: accounts[0], days: [] }] },
    executions: [{ accountId: first.id, accountName: 'Work' }], quotaSamples: [{ accountId: second.id, accountName: 'Home' }] }) as unknown as AnalyticsReport;
  const named = nameAccounts(report('accounts'), names);
  assert.deepEqual(named.accounts.map(item => item.label), ['Home', 'Work', 'Former', 'unknown:claude']);
  assert.equal(named.comparison!.series[0].total.label, 'Home'); assert.equal(named.executions[0].accountName, 'Home'); assert.equal(named.quotaSamples[0].accountName, 'Work');
  assert.equal(named.models[0].label, 'model'); assert.equal(nameAccounts(report('models'), names).comparison!.series[0].total.label, 'Work');
});

test('usage from a connected Mac is shown under the names that Mac uses now', t => {
  const root = temporary(t), mine = account(root, { name: 'Mine' }), work = account(root, { name: 'Work' }), home = account(root, { name: 'Home' }), id = randomUUID();
  const device = (local: boolean, accounts: typeof mine[]): DeviceView => ({ id, name: 'Mac', local, online: false, fetchedAt: 1,
    data: localDeviceData({ accounts, active: {}, sessions: [] } as unknown as AppState, [], id, 'Mac') });
  const rows = [row(mine.id, 'Old'), row(work.id, 'Home'), row(home.id, 'Work'), row('removed', 'Former'), row('unknown:codex')];
  const other = device(false, [work, home, { ...mine, name: 'Copied' }, account(root, { name: 'Unused' })]);
  assert.deepEqual([...usageAccountNames([mine], rows, [device(true, [mine]), other, { ...other, data: undefined }])],
    [[mine.id, 'Mine'], [work.id, 'Work'], [home.id, 'Home'], ['removed', 'Former']]);
  assert.equal(usageAccountNames([mine], rows, []).get(work.id), 'Home', 'a Mac that is no longer connected leaves the recorded name');
});

test('accounts of several Macs with the same name also show their Mac', t => {
  const root = temporary(t), mine = account(root, { name: 'Work' }), only = account(root, { name: 'Mine' });
  const [first, second, unused] = ['work ', 'Work', 'Mine'].map(name => account(root, { name })), other = account(root, { name: 'Home' });
  const device = (name: string, accounts: typeof mine[]): DeviceView => { const id = randomUUID(); return { id, name, local: false, online: true, fetchedAt: 1,
    data: localDeviceData({ accounts, active: {}, sessions: [] } as unknown as AppState, [], id, name) }; };
  const names = usageAccountNames([mine, only], [mine, first, second, other].map(item => row(item.id)), [device('Studio', [first, unused]), device('Laptop', [second, other])]);
  assert.deepEqual([mine, first, second].map(item => names.get(item.id)), ['이 기기 · Work', 'Studio · work ', 'Laptop · Work']);
  assert.deepEqual([names.get(only.id), names.get(other.id), names.has(unused.id)], ['Mine', 'Home', false], 'other names stay short');
});

test('accounts with one name on another Mac, or on two Macs with one name, stay apart in usage', t => {
  const root = temporary(t), mine = account(root, { name: 'Mine' }), other = account(root, { name: 'Home' });
  const claude = account(root, { name: 'Work', email: 'work@example.test' }), codex = account(root, { name: 'Work', provider: 'codex', email: 'work@example.test' });
  const [first, second] = [claude, claude].map(item => ({ ...item, id: randomUUID() }));
  const device = (name: string, accounts: typeof mine[]): DeviceView => { const id = randomUUID(); return { id, name, local: false, online: true, fetchedAt: 1,
    data: localDeviceData({ accounts, active: {}, sessions: [] } as unknown as AppState, [], id, name) }; };
  const end = ({ id }: typeof mine) => `#${id.slice(-8)}`, labels = (devices: DeviceView[], ...used: typeof mine[]) => {
    const names = usageAccountNames([mine], [mine, ...used].map(item => row(item.id)), devices); return used.map(item => names.get(item.id));
  };
  // Another Mac does not send its folders, so the end of the profile ID stands in for them.
  assert.deepEqual(labels([device('Studio', [claude, codex, other])], claude, codex, other),
    [`Work · Claude Code · work@example.test · ${end(claude)}`, `Work · Codex · work@example.test · ${end(codex)}`, 'Home']);
  assert.deepEqual(labels([device('Studio', [claude, codex])], claude), ['Work'], 'an account without usage changes no name');
  assert.deepEqual(labels([device('Mac', [first, other]), device('Mac', [second])], first, second, other),
    [`Mac · Work · ${end(first)}`, `Mac · Work · ${end(second)}`, 'Home']);
  assert.deepEqual(labels([device('Mac', [claude, codex]), device('Laptop', [second])], claude, codex, second),
    [`Mac · Work · Claude Code · work@example.test · ${end(claude)}`, `Mac · Work · Codex · work@example.test · ${end(codex)}`, 'Laptop · Work']);
});

test('usage of an account that is gone stays apart from accounts with the same name', t => {
  const root = temporary(t), again = account(root, { name: 'Work' }), other = account(root, { name: 'Home' });
  const labels = (...past: [string, string][]) => { const names = usageAccountNames([again, other], [row(again.id), ...past.map(([id, name]) => row(id, name))]); return [names.get(again.id), ...past.map(([id]) => names.get(id))]; };
  assert.deepEqual(labels(['removed', 'work ']), ['Work', 'work  · 이전 계정'], 'an account added again under its old name has a new ID');
  assert.deepEqual(labels(['first-12345678', 'Work'], ['second-87654321', 'Work']), ['Work', 'Work · 이전 계정 · #12345678', 'Work · 이전 계정 · #87654321']);
  assert.deepEqual(labels(['first-12345678', 'Former'], ['second-87654321', 'Former'], ['removed', 'Alone']), ['Work', 'Former · #12345678', 'Former · #87654321', 'Alone']);
});

test('retained usage options expire on device rename but survive reordering and clock updates', () => {
  const a = { id: 'a', origin: 'one', name: 'Laptop', status: 'ready' as const, fetchedAt: 100 };
  const b = { ...a, id: 'b', origin: 'two', name: 'Desktop' };
  const scope = usageFacetScope([a, b]);
  assert.equal(usageFacetScope([{ ...b, fetchedAt: 200, status: 'offline' }, a]), scope);
  assert.notEqual(usageFacetScope([a, { ...b, name: 'Office' }]), scope);
});

test('usage options keep all current rows before cached choices and drop cached data on scope changes', () => {
  const empty = { models: [], projects: [], devices: [], accounts: [] };
  const previous = { ...empty, projects: Array.from({ length: 500 }, (_, i) => row(String(i))) };
  const next = { ...empty, projects: [row('0', 'new name'), row('new')] };
  const options = usageFacets(next, previous);
  assert.equal(options.projects.length, 500);
  assert.equal(options.projects[0].label, 'new name');
  assert.ok(options.projects.some(row => row.key === 'new'));
  assert.deepEqual(usageFacets(empty, options).projects, options.projects);
  assert.deepEqual(usageFacets(empty).projects, []);
});
