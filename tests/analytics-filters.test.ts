import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AnalyticsReport, AnalyticsRow } from '../shared/analytics';
import { analyticsQuerySchema } from '../shared/analytics-query';
import { nameAccounts, usageAccountNames, usageFacets, usageFacetScope, usageRange } from '../src/analytics-filters';
import { account, temporary } from './helpers';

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
