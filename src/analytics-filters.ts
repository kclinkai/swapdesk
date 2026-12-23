import type { AnalyticsReport, AnalyticsRow } from '../shared/analytics';
import type { Account } from '../shared/types';
import { accountLabels } from '../shared/account-label';

export type UsageFacets = Pick<AnalyticsReport, 'accounts' | 'devices' | 'models' | 'projects'>;

export const localDay = (date: Date) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;

const calendarZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
// A rolling range ends now. Its days still follow the local calendar.
export const rollingRange = (from: number, now: Date) => ({ from, to: now.getTime() + 1, rolling: true, calendarZone: calendarZone() });

export function usageRange(period: string, from: string, to: string, now = new Date()) {
  if (period !== 'custom') {
    const start = period === 'today' ? new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
      : now.getTime() - Number(period) * 86400000;
    return rollingRange(start, now);
  }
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

export function usageAccountNames(accounts: Account[], historical: AnalyticsRow[]) {
  const names = new Map(accountLabels(accounts));
  for (const row of historical) {
    if (!row.key.startsWith('unknown:') && !names.has(row.key)) names.set(row.key, row.label);
  }
  return names;
}
