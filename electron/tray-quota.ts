import type { Locale } from '../shared/locale';
import { formatDateTime } from '../shared/date-time';
import { translate } from '../shared/localization';
import type { Account } from '../shared/types';
import { usageStatus, usageStatusLabel, visibleUsageWindows } from '../shared/usage-status';
import { quotaReading, quotaWindow } from '../shared/usage-windows';

const labels = { short: { ko: '5시간', en: '5h', 'zh-CN': '5 小时' }, weekly: { ko: '주간', en: '7d', 'zh-CN': '周' } };
function mainWindows(account: Account, now: number) {
  const windows = visibleUsageWindows(account, now);
  return (['short', 'weekly'] as const).flatMap(kind => {
    const window = quotaWindow(account.provider, windows, kind);
    return window ? [{ kind, ...quotaReading(window.usedPercent), resetsAt: window.resetsAt }] : [];
  });
}

/** The remaining limits of one account in the tray menu, or the reason they are not known. */
export function trayQuota(account: Account, now: number, language: Locale) {
  const windows = mainWindows(account, now);
  if (!windows.length) {
    const status = usageStatus(account, now);
    return translate(usageStatusLabel[status === 'ready' ? 'unknown' : status], language);
  }
  const today = new Date(now).toDateString();
  return windows.map(({ kind, percent, resetsAt }) => {
    const reset = resetsAt === null ? '' : ` (${formatDateTime(language, new Date(resetsAt).toDateString() === today ? 'time' : 'compact', resetsAt)})`;
    return `${labels[kind][language]} ${percent}${reset}`;
  }).join(' / ');
}

/** The menu bar text: the tighter of the two main limits for each account the terminal uses. */
export function trayTitle(accounts: readonly Account[], now: number) {
  return accounts.map(account => {
    const [tighter] = mainWindows(account, now).sort((a, b) => a.remaining - b.remaining);
    return `${account.provider === 'claude' ? 'Claude' : 'Codex'} ${tighter?.percent ?? '–'}`;
  }).join('  ');
}
