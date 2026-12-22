import type { Locale } from '../shared/locale';
import { numberLocale, translate } from '../shared/localization';
import type { Account } from '../shared/types';
import { usageStatus, usageStatusLabel, visibleUsageWindows } from '../shared/usage-status';
import { quotaWindow } from '../shared/usage-windows';

const labels = { short: { ko: '5시간', en: '5h', 'zh-CN': '5 小时' }, weekly: { ko: '주간', en: '7d', 'zh-CN': '周' } };
const remaining = (usedPercent: number) => Math.max(0, Math.min(100, Math.round(100 - usedPercent)));
function mainWindows(account: Account, now: number) {
  const windows = visibleUsageWindows(account, now);
  return (['short', 'weekly'] as const).flatMap(kind => {
    const window = quotaWindow(account.provider, windows, kind);
    return window ? [{ kind, remaining: remaining(window.usedPercent), resetsAt: window.resetsAt }] : [];
  });
}

/** Accounts with the same name also show their email, or their folder while emails are hidden. */
export function trayAccountName(account: Account, repeated: boolean, hideEmails: boolean) {
  return repeated ? `${account.name} (${!hideEmails && account.email || account.slug})` : account.name;
}

/** The remaining limits of one account in the tray menu, or the reason they are not known. */
export function trayQuota(account: Account, now: number, language: Locale) {
  const windows = mainWindows(account, now);
  if (!windows.length) {
    const status = usageStatus(account, now);
    return translate(usageStatusLabel[status === 'ready' ? 'unknown' : status], language);
  }
  const today = new Date(now).toDateString();
  return windows.map(({ kind, remaining, resetsAt }) => {
    const reset = resetsAt === null ? '' : ` (${new Intl.DateTimeFormat(numberLocale(language), {
      ...(new Date(resetsAt).toDateString() !== today && { month: 'numeric', day: 'numeric' }), hour: 'numeric', minute: '2-digit',
    }).format(resetsAt)})`;
    return `${labels[kind][language]} ${remaining}%${reset}`;
  }).join(' / ');
}

/** The menu bar text: the tighter of the two main limits for each account the terminal uses. */
export function trayTitle(accounts: readonly Account[], now: number) {
  return accounts.map(account => {
    const windows = mainWindows(account, now);
    return `${account.provider === 'claude' ? 'Claude' : 'Codex'} ${windows.length ? `${Math.min(...windows.map(window => window.remaining))}%` : '–'}`;
  }).join('  ');
}
