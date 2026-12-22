import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import type { Account, UsageWindow } from '../shared/types';
import { usageStatus, usageStatusLabel, visibleUsageWindows } from '../shared/usage-status';
import { quotaWindow, type QuotaKind } from '../shared/usage-windows';
import { shortResetRefusal, startLoginBlock } from '../shared/schedule-change';
import { accountLabel, sameLogins } from '../shared/account-label';
import { nextAccountUpdate } from './dashboard-model';
import { Icon } from './icons';
import { t, displayMessage, formatCompactResetTime, formatShortDateTime } from './i18n';

const ClockContext = createContext<number | null>(null);

export function ClockProvider({ accounts, active, snapshotNow, children }: {
  accounts?: readonly Account[]; active: boolean; snapshotNow: number; children: ReactNode;
}) {
  const [clock, setClock] = useState(() => ({ base: snapshotNow, now: snapshotNow }));
  const now = clock.base === snapshotNow ? clock.now : snapshotNow;
  useEffect(() => {
    if (!active || !accounts?.length) return;
    const deadline = nextAccountUpdate(accounts, now);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const update = () => {
      clearTimeout(timer);
      if (document.hidden) return;
      const time = Date.now();
      if (time < now || time >= deadline) setClock({ base: snapshotNow, now: time });
      else if (Number.isFinite(deadline)) timer = setTimeout(update, Math.min(2_147_483_647, Math.max(100, deadline - time)));
    };
    update();
    document.addEventListener('visibilitychange', update);
    return () => { clearTimeout(timer); document.removeEventListener('visibilitychange', update); };
  }, [active, accounts, now, snapshotNow]);
  return <ClockContext.Provider value={now}>{children}</ClockContext.Provider>;
}

export function useNow(explicitNow?: number): number {
  const fromContext = useContext(ClockContext);
  return explicitNow ?? fromContext ?? Date.now();
}

export const authLabel = (a: Account) => ({ connected: t("연결됨"), 'signed-out': t("로그인 필요"), error: t("연결 확인 필요"), unknown: t("연결 대기") })[a.auth];

/** Two accounts with one login share its limits, so switching between them gives no more usage. */
export function sameLoginNote(account: Account, accounts: readonly Account[]) {
  const same = sameLogins(account, accounts);
  if (same.length) return t("같은 로그인을 쓰는 계정이 있습니다: {0}. 한도를 함께 쓰므로 바꿔도 남은 양은 같습니다.", [same.map(other => accountLabel(other, accounts)).join(', ')]);
}

export function relative(timestamp: number | null | undefined, now: number, kind: 'reset' | 'schedule' = 'reset') {
  if (timestamp == null) return t("시각 확인 필요");
  const mins = Math.ceil((timestamp - now) / 60000);
  if (mins <= 0) return kind === 'schedule' ? t("예정 시각 도달") : t("리셋 확인 필요");
  if (mins < 60) return t("{0}분 후", [mins]);
  const hours = Math.floor(mins / 60);
  if (hours < 24) return mins % 60 ? t("{0}시간 {1}분 후", [hours, mins % 60]) : t("{0}시간 후", [hours]);
  const days = Math.floor(hours / 24);
  return hours % 24 ? t("{0}일 {1}시간 후", [days, hours % 24]) : t("{0}일 후", [days]);
}

export function startSummary(account: Account, now: number): { label: string; text?: string; hint?: string; warning: boolean } | undefined {
  const { schedule } = account, block = startLoginBlock(account), unneeded = account.auth === 'connected' && !block && shortResetRefusal(account);
  if (unneeded && schedule.state !== 'running') return { label: t("필요 없음"), hint: displayMessage(unneeded), warning: false };
  if (schedule.state === 'uncertain') return { label: t("결과 점검"), text: t("결과 확인 필요"), warning: true };
  if (schedule.state === 'error') return { label: t("실행 오류"), text: t("실행 중단"), warning: true };
  if (schedule.state === 'running') return { label: t("전송 중"), text: t("메시지 전송 중"), warning: false };
  if (block === 'subscription') return { label: t("구독 확인"), hint: t("구독 계정 연결이 필요합니다."), warning: true };
  if (block) return { label: t("로그인 필요"), warning: true, hint: schedule.nextRunAt === null ? t("로그인 연결이 필요합니다.")
    : t("{0} 전에 로그인하면 예약대로 실행합니다. 로그인하지 않으면 자동 개시가 꺼집니다.", [formatCompactResetTime(schedule.nextRunAt)]) };
  if (schedule.state === 'waiting') return { label: t("리셋 대기"), text: t("리셋 시각 대기"), warning: true };
  if (schedule.enabled) return { label: relative(schedule.nextRunAt, now, 'schedule'), warning: !!schedule.error || schedule.nextRunAt === null };
}

export type QuotaDisplayStatus = 'ready' | 'error' | 'cooldown' | 'stale' | 'unknown';

export function accountQuotas(account: Account, now: number) {
  const { provider, usage } = account, windows = visibleUsageWindows(account, now), rawStatus = usageStatus(account, now);
  const status: QuotaDisplayStatus = rawStatus === 'failed' ? 'error'
    : rawStatus === 'rate-limited' ? 'cooldown'
    : rawStatus === 'signed-out' ? 'unknown'
    : rawStatus;
  const unread = displayMessage(usageStatusLabel[rawStatus === 'ready' ? 'unknown' : rawStatus]);
  // A report names every limit of the plan. A response of running work names only two.
  const reported = (kind: QuotaKind) => rawStatus !== 'ready' || usage.source !== 'claude' || !!quotaWindow(provider, usage.windows, kind);
  const absent = (kind: QuotaKind) => !reported(kind) ? t("미제공")
    : rawStatus === 'ready' && quotaWindow(provider, usage.windows, kind) ? t("리셋 시각 지남") : unread;
  const fableOffered = provider === 'claude' && reported('fable');
  return {
    short: quotaWindow(provider, windows, 'short'),
    weekly: quotaWindow(provider, windows, 'weekly'),
    fable: quotaWindow(provider, windows, 'fable'),
    absent: { short: absent('short'), weekly: absent('weekly'), fable: provider === 'codex' ? t("해당 없음") : absent('fable') },
    fableOffered,
    status,
  };
}

/** Used percentage of the basic limit that runs out first. Model limits are left out. */
export function basicUse(short?: UsageWindow, weekly?: UsageWindow) {
  return short && weekly ? Math.max(short.usedPercent, weekly.usedPercent) : (short ?? weekly)?.usedPercent;
}

/** The basic limits with nothing left. An old or missing reading does not count as used up. */
export function usedUpLimits(account: Account, now: number) {
  const { short, weekly } = accountQuotas(account, now);
  return [short, weekly].filter((quota): quota is UsageWindow => !!quota && quota.usedPercent >= 100);
}

/** The last reported limits that are no longer current, and when they were reported. */
export function pastUsage(account: Account, now: number) {
  const { usage } = account, current = visibleUsageWindows(account, now), past = usage.windows.filter(window => !current.includes(window));
  if (usage.updatedAt === null || !past.length) return;
  return t("{0}에 확인한 값: {1}", [formatShortDateTime(usage.updatedAt), past.map(({ label, usedPercent, resetsAt }) =>
    t("{0} {1} 남음", [displayMessage(label), quotaReading(usedPercent).percent]) + (resetsAt !== null && resetsAt <= now ? ` (${t("리셋 시각 지남")})` : '')).join(' · ')]);
}

export function quotaReading(usedPercent: number) {
  const remaining = Math.max(0, Math.min(100, 100 - usedPercent));
  const rounded = Number(remaining.toFixed(1));
  // Don't round a positive balance to zero or across the low-usage filter boundary.
  const percent = remaining > 0 && remaining < 1 ? '<1%' :
    remaining > 20 && rounded === 20 ? '>20%' :
    remaining < 100 && rounded === 100 ? '<100%' : `${rounded}%`;
  return { remaining, percent };
}

export function quotaLevel(remaining: number): 'empty' | 'low' | 'half' | 'good' | 'full' {
  return remaining <= 20 ? 'empty' : remaining <= 40 ? 'low' : remaining <= 60 ? 'half' : remaining <= 80 ? 'good' : 'full';
}

export function Meter({ window: w, label, labelNode, labelTitle, now, absent = t("확인 필요"), status, note }: {
  window?: UsageWindow; label: string; labelNode?: ReactNode; labelTitle?: string; now: number; absent?: string; status?: QuotaDisplayStatus; note?: string;
}) {
  const reading = w && quotaReading(w.usedPercent);
  const level = reading ? quotaLevel(reading.remaining) : undefined;
  const trackClass = level === 'half' ? 'quota-mid quota-half' : level ? `quota-${level}` : '';
  const remainingParts = reading && level ? t("{0} 남음", ['\0']).split('\0') : null;
  const isError = !reading && (status === 'error' || (!status && absent === t("조회 실패")));
  const isCooldown = !reading && status === 'cooldown';
  return <div className="meter">
    <div className="meter-label"><span title={labelTitle}>{labelNode ?? label}</span><span>{reading && level && remainingParts ? <>{remainingParts[0]}<strong className={`quota-${level}`}>{level === 'empty' && <Icon name="alert" className="quota-urgency-icon"/>}{reading.percent}</strong>{remainingParts[1]}</> : isError ? <span className="table-quota-error"><Icon name="alert" className="quota-urgency-icon danger"/>{absent}</span> : isCooldown ? <span className="table-quota-cooldown"><Icon name="clock" className="quota-urgency-icon warning"/>{absent}</span> : <em>{absent}</em>}</span></div>
    {reading && <><div className="meter-track" role="progressbar" aria-label={t("{0} 남은 사용량", [label])} aria-valuenow={reading.remaining} aria-valuetext={reading.percent} aria-valuemin={0} aria-valuemax={100}>
      <span className={trackClass} style={{ width: `${reading.remaining}%` }}/>
    </div>
    <div className="meter-time"><Icon name="clock"/>{w?.resetsAt ? t("{0} 리셋", [relative(w.resetsAt, now)]) : t("리셋 시각 확인 필요")}</div>
    {note && <div className="meter-time"><Icon name="activity"/>{note}</div>}</>}
  </div>;
}
