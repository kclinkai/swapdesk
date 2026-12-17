import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import type { Account, UsageWindow } from '../shared/types';
import { displayUsageWindows, usageStatus, usageStatusLabel, type UsageDisplayContext } from '../shared/usage-status';
import { quotaWindow } from '../shared/usage-windows';
import { nextAccountUpdate } from './dashboard-model';
import { Icon } from './icons';
import { t, displayMessage } from './i18n';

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

export function startSummary(schedule: Account['schedule'], paused: boolean, now: number) {
  if (schedule.state === 'uncertain') return { label: t("결과 점검"), text: t("결과 확인 필요"), warning: true };
  if (schedule.state === 'error') return { label: t("실행 오류"), text: t("실행 중단"), warning: true };
  if (schedule.state === 'running') return { label: t("전송 중"), text: t("메시지 전송 중"), warning: false };
  if (paused) return { label: t("일시 정지"), warning: true };
  if (schedule.state === 'waiting') return { label: t("리셋 대기"), text: t("리셋 시각 대기"), warning: true };
  if (schedule.enabled) return { label: relative(schedule.nextRunAt, now, 'schedule'), warning: !!schedule.error || schedule.nextRunAt === null };
}

export type QuotaDisplayStatus = 'ready' | 'error' | 'cooldown' | 'stale' | 'unknown' | 'disabled';

export function accountQuotas(account: Account, context: UsageDisplayContext) {
  const { provider } = account;
  const windows = displayUsageWindows(account, context);
  const disabled = provider === 'claude' && !context.claudeUsageEnabled;
  const rawStatus = disabled ? 'unknown' : usageStatus(account, context.now);
  const status: QuotaDisplayStatus = disabled ? 'disabled'
    : rawStatus === 'failed' ? 'error'
    : rawStatus === 'rate-limited' ? 'cooldown'
    : rawStatus;
  const absent = disabled ? t("사용량 조회 꺼짐") : displayMessage(usageStatusLabel[rawStatus === 'ready' ? 'unknown' : rawStatus]);
  return {
    short: quotaWindow(provider, windows, 'short'),
    weekly: quotaWindow(provider, windows, 'weekly'),
    fable: quotaWindow(provider, windows, 'fable'),
    absent,
    fableAbsent: provider === 'codex' ? t("해당 없음") : rawStatus === 'ready' && !quotaWindow(provider, account.usage.windows, 'fable') ? t("미제공") : absent,
    status,
  };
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

export function Meter({ window: w, label, labelNode, labelTitle, now, absent = t("확인 필요"), status }: {
  window?: UsageWindow; label: string; labelNode?: ReactNode; labelTitle?: string; now: number; absent?: string; status?: QuotaDisplayStatus;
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
    <div className="meter-time"><Icon name="clock"/>{w?.resetsAt ? t("{0} 리셋", [relative(w.resetsAt, now)]) : t("리셋 시각 확인 필요")}</div></>}
  </div>;
}
