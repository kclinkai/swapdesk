import type { AnalyticsReport, AnalyticsRow } from '../shared/analytics';
import type { Account } from '../shared/types';
import type { DeviceView } from '../shared/devices';
import { accountLabels, nameKey } from '../shared/account-label';
import { recentDays } from '../shared/calendar-date';
import { t } from './i18n';

export type UsageFacets = Pick<AnalyticsReport, 'accounts' | 'devices' | 'models' | 'projects'>;

export const localDay = (date: Date) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;

const calendarZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
// A rolling range starts with a local day and ends now, so every read moves its end.
export const rollingRange = (from: number, now: Date) => ({ from, to: now.getTime() + 1, rolling: true, calendarZone: calendarZone() });

export function usageRange(period: string, from: string, to: string, now = new Date()) {
  if (period !== 'custom') return rollingRange(recentDays(period === 'today' ? 1 : Number(period), now), now);
  const start = new Date(`${from}T00:00:00`), end = new Date(`${to}T00:00:00`);
  // A midnight transition can skip an entire date or move its start to 01:00.
  // The next boundary must start its own day, independent of that adjustment.
  return {
    from: localDay(start) === from ? start.getTime() : NaN,
    to: localDay(end) === to ? end.setHours(24, 0, 0, 0) : NaN,
    calendarZone: calendarZone(),
  };
}

// Retained project labels include the device name, even when that device
// is absent from the current filtered rows.
export function usageFacetScope(remote: AnalyticsReport['remote']) {
  return JSON.stringify(remote.filter(d => d.origin && d.status !== 'revoked').map(d => [d.id, d.origin, d.name]).sort());
}

// Keep recent options when drilling into a result, but never carry device data into another scope.
export function usageFacets(next: UsageFacets, previous?: UsageFacets): UsageFacets {
  function merge(rows: AnalyticsRow[], older?: AnalyticsRow[]) {
    if (!older?.length) return rows;
    const options = new Map(rows.map(row => [row.key, row]));
    for (const row of older) {
      if (options.size >= 500) break;
      if (!options.has(row.key)) options.set(row.key, row);
    }
    return [...options.values()];
  }
  return {
    accounts: merge(next.accounts, previous?.accounts),
    devices: merge(next.devices, previous?.devices),
    models: merge(next.models, previous?.models),
    projects: merge(next.projects, previous?.projects),
  };
}

/** Usage keeps the name that an account had at the time. The report shows the one it has now, as the filters do. */
export function nameAccounts(report: AnalyticsReport, names: ReadonlyMap<string, string>): AnalyticsReport {
  const named = (row: AnalyticsRow) => ({ ...row, label: names.get(row.key) ?? row.label }), { comparison } = report;
  const owned = <T extends { accountId: string; accountName: string }>(item: T) => ({ ...item, accountName: names.get(item.accountId) ?? item.accountName });
  return {
    ...report, accounts: report.accounts.map(named), executions: report.executions.map(owned), quotaSamples: report.quotaSamples.map(owned),
    ...(comparison?.group === 'accounts' && { comparison: { ...comparison, series: comparison.series.map(item => ({ ...item, total: named(item.total) })) } }),
  };
}

/** A name that accounts of several Macs share starts with the Mac, as the projects do. Macs can share a name too, and then the profile ID tells the accounts apart. An account that is neither here nor on a connected Mac keeps its recorded name. */
export function usageAccountNames(accounts: Account[], historical: AnalyticsRow[], devices: readonly DeviceView[] = []) {
  const names = new Map(accountLabels(accounts)), here = { id: '', name: t("이 기기") };
  // Another Mac does not send the folders of its accounts.
  const connected = new Map(devices.flatMap(device => device.local ? [] : device.data?.accounts.map(account => [account.id, { account: { ...account, directory: '' }, device }] as const) ?? []));
  const placed: { account: Parameters<typeof accountLabels>[0][number]; device: Pick<DeviceView, 'id' | 'name'> }[] = accounts.map(account => ({ account, device: here }));
  const gone: string[] = [];
  for (const row of historical) {
    if (row.key.startsWith('unknown:') || names.has(row.key)) continue;
    const remote = connected.get(row.key);
    if (remote) placed.push(remote); else gone.push(row.key);
    names.set(row.key, row.label);
  }
  for (const { id } of devices) for (const [key, label] of accountLabels(placed.flatMap(({ account, device }) => device.id === id ? [account] : []))) names.set(key, label);
  const places = new Map<string, Set<string>>();
  for (const { account: { name }, device } of placed) places.set(nameKey(name), (places.get(nameKey(name)) ?? new Set()).add(device.id));
  for (const { account: { id, name }, device } of placed) if (places.get(nameKey(name))!.size > 1) names.set(id, `${device.name} · ${names.get(id)}`);
  for (const id of gone) if (places.has(nameKey(names.get(id)!))) names.set(id, `${names.get(id)} · ${t("이전 계정")}`);
  const seen = new Map<string, number>(), ids = [...placed.map(({ account }) => account.id), ...gone];
  for (const id of ids) seen.set(names.get(id)!, (seen.get(names.get(id)!) ?? 0) + 1);
  for (const id of ids) if (seen.get(names.get(id)!)! > 1) names.set(id, `${names.get(id)} · #${id.slice(-8)}`);
  return names;
}
