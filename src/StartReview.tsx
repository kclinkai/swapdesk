import { useState } from 'react';
import type { Account } from '../shared/types';
import { shownSchedule, unconfirmedStartStep } from '../shared/schedule-change';
import { visibleUsageWindows } from '../shared/usage-status';
import { quotaWindow } from '../shared/usage-windows';
import { startTone, useNow } from './AccountUsage';
import { Button } from './Button';
import { displayMessage, formatCompactResetTime, formatShortDateTime, t } from './i18n';

/** The next reset of the last report. */
function reportedReset({ provider, auth, authError, usage }: Account, now: number) {
  const reset = quotaWindow(provider, visibleUsageWindows({ auth, authError, usage }, now), provider === 'claude' ? 'short' : 'weekly')?.resetsAt;
  return usage.updatedAt && reset ? { at: usage.updatedAt, reset } : undefined;
}

/** Why a start stopped. One without a confirmed result also says what to check before the next message, and offers that check. */
export function StartReview({ account, disabled, title, refresh }: {
  account: Account; disabled: boolean; title?: string; refresh?: () => Promise<unknown>;
}) {
  const now = useNow();
  const { state, error, lastWindow } = shownSchedule(account);
  // A report from before the start says nothing about it, so only a check from here counts, and only for this start.
  const [checkedStart, setCheckedStart] = useState<string | null>(null);
  if (!error) return null;
  if (state !== 'uncertain') return <div data-result tabIndex={-1} className={startTone(state) === 'danger' ? 'inline-error' : 'inline-warning'}>{displayMessage(error)}</div>;
  const checked = checkedStart !== null && checkedStart === lastWindow ? reportedReset(account, now) : undefined;
  return <div data-result tabIndex={-1} className="inline-warning">{displayMessage(error)}
    <p>{checked ? t("{0}에 조회한 다음 리셋은 {1}입니다. 새 구간이 시작됐으면 자동 개시를 다시 켜세요.", [formatShortDateTime(checked.at), formatCompactResetTime(checked.reset)]) : t(unconfirmedStartStep)}</p>
    {refresh && <div className="row-controls"><Button type="button" small icon="refresh" disabled={disabled} title={title} onClick={() => void refresh().then(() => setCheckedStart(lastWindow), () => {})}>{t("사용량 새로고침")}</Button></div>}
  </div>;
}
