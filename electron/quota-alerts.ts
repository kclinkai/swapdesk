import type { Locale } from '../shared/locale';
import { numberLocale, translate } from '../shared/localization';
import { noticeAccountName } from '../shared/account-label';
import type { Account } from '../shared/types';
import { visibleUsageWindows } from '../shared/usage-status';
import { quotaWindow, RESET_DRIFT, type QuotaKind } from '../shared/usage-windows';

export type QuotaLimit = { accountId: string; accountName: string; kind: QuotaKind; remaining: number; resetsAt: number | null };
export type QuotaAlert = { low: QuotaLimit[]; reset: QuotaLimit[] };
type Seen = { low: boolean; resetsAt: number | null };

const LOW_PERCENT = 10;

export class QuotaAlerts {
  private seen = new Map<string, Seen>();

  /** Compares confirmed readings only. Without `show`, changes are remembered but not reported. */
  check(accounts: readonly Account[], now: number, show?: (alert: QuotaAlert, undelivered: () => void) => void) {
    const next = new Map<string, Seen>(), reported: Array<[string, Seen]> = [], alert: QuotaAlert = { low: [], reset: [] };
    for (const account of accounts) {
      const windows = visibleUsageWindows(account, now);
      for (const kind of ['short', 'weekly', 'fable'] as const) {
        // Another login in the same folder has its own limits.
        const key = `${account.id}/${account.identity}/${kind}`, previous = this.seen.get(key);
        const window = quotaWindow(account.provider, windows, kind);
        if (!window) { if (previous) next.set(key, previous); continue; }
        const remaining = Math.max(0, Math.min(100, Math.round(100 - window.usedPercent))), low = remaining <= LOW_PERCENT;
        const renewed = previous?.resetsAt != null
          && (window.resetsAt === null ? !low : Math.abs(window.resetsAt - previous.resetsAt) >= RESET_DRIFT);
        next.set(key, { low: low || !!previous?.low && !renewed, resetsAt: window.resetsAt });
        // The first reading only sets the starting point.
        const change = !previous ? undefined : low ? !previous.low || renewed ? alert.low : undefined : previous.low && renewed ? alert.reset : undefined;
        if (!previous || !change) continue;
        change.push({ accountId: account.id, accountName: noticeAccountName(account, accounts), kind, remaining, resetsAt: window.resetsAt });
        reported.push([key, previous]);
      }
    }
    this.seen = next;
    if (!show || !reported.length) return;
    // The system can refuse a notification after show() returned.
    const undelivered = () => { for (const [key, previous] of reported) if (this.seen.has(key)) this.seen.set(key, previous); };
    try { show(alert, undelivered); } catch (error) { undelivered(); throw error; }
  }
}

const kindLabel: Record<QuotaKind, string> = { short: '5시간 한도', weekly: '주간 한도', fable: 'Fable 한도' };
const shownLimits = 3;
/** Names only the account and the limit, because notifications also appear on the lock screen. */
export function quotaAlertText({ low, reset }: QuotaAlert, language: Locale) {
  const t = (source: string, values?: readonly unknown[]) => translate(source, language, values);
  const title = (limit: QuotaLimit) => low.includes(limit)
    ? t('{0} · {1} {2}% 남음', [limit.accountName, t(kindLabel[limit.kind]), limit.remaining])
    : t('{0} · {1} 리셋됨', [limit.accountName, t(kindLabel[limit.kind])]);
  const limits = [...low, ...reset], [only] = limits;
  if (limits.length === 1) {
    if (reset.length) return { title: title(only), body: t('사용 가능한 한도가 {0}% 남았습니다.', [only.remaining]) };
    const time = only.resetsAt && new Intl.DateTimeFormat(numberLocale(language), { month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(only.resetsAt);
    return { title: title(only), body: time ? t('리셋 시각: {0}', [time]) : t('리셋 시각을 확인하지 못했습니다.') };
  }
  const hidden = limits.length - shownLimits;
  return {
    title: !reset.length ? t('한도 부족 {0}건', [low.length]) : !low.length ? t('한도 리셋 {0}건', [reset.length]) : t('한도 부족 {0}건 · 리셋 {1}건', [low.length, reset.length]),
    body: [...limits.slice(0, shownLimits).map(title), ...(hidden > 0 ? [t('그 밖에 {0}건', [hidden])] : [])].join('\n'),
  };
}
