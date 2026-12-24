import type { Account, AppState, Schedule, Snapshot } from './types';
import { observedWindows, quotaWindow } from './usage-windows';

/** Claude leaves the 5-hour limit out for accounts without one, such as a verified Ultra plan. That is normal, not a failure. */
export function shortResetRefusal({ provider, usage }: Account) {
  return usage.source === 'claude' && !quotaWindow(provider, observedWindows(usage), 'short')
    ? '이 계정에는 5시간 한도가 없어 자동 개시가 필요 없습니다.' : '';
}
/** One report can leave the limit out, so a failed start and an unknown result stay saved. While the limit is missing, they are shown like a start that is off. */
export function shownSchedule(account: Account): Schedule {
  const { schedule } = account;
  return (schedule.state === 'error' || schedule.state === 'uncertain') && shortResetRefusal(account) ? { ...schedule, state: 'off', error: undefined } : schedule;
}
export function scheduleEnableReason(account: Account): string {
  return account.auth !== 'connected' || !account.subscription ? '구독 계정 연결이 필요합니다.' : shortResetRefusal(account);
}

/** At its time, a start needs a usable CLI and a confirmed login. Without them it stops and turns itself off. */
export function startBlock({ provider, auth, subscription, schedule }: Pick<Account, 'provider' | 'auth' | 'subscription' | 'schedule'>, cli?: Snapshot['cli']) {
  if (!schedule.enabled) return;
  // Until the first check ends there is no reason, and the CLI is not known to be missing.
  if (cli && !cli[provider].available && cli[provider].reason) return 'cli' as const;
  return auth !== 'connected' ? 'login' as const : subscription ? undefined : 'subscription' as const;
}

// Older states only show earlier use through an account that is still on.
export const firstSchedule = (state: Pick<AppState, 'accounts' | 'scheduleUsed'>) =>
  !state.scheduleUsed && !state.accounts.some(account => account.schedule.enabled);

// Activity titles of a start whose message may have been sent.
export const unconfirmedStart = '자동 개시 결과 확인이 필요합니다.';
export const unreadStartReset = '자동 개시 후 다음 리셋 시각 확인이 필요합니다.';
/** What to do about such a start. Some of them were stopped before the message was sent, so this does not say that it was. */
export const unconfirmedStartStep = '사용량을 새로고침해 새 구간이 시작됐는지 먼저 확인하세요. 새로고침은 메시지를 보내지 않습니다.';
/** The starts that "Pause all" turned off. Resuming sends messages, so a start that was turned on since, or whose result is unknown, needs its own decision. */
export const pausedStarts = ({ accounts, pausedStarts: ids = [] }: Pick<AppState, 'accounts' | 'pausedStarts'>) =>
  accounts.filter(({ id, schedule }) => ids.includes(id) && !schedule.enabled && schedule.state !== 'uncertain').map(account => account.id);

export type ScheduleExpectation = Pick<Schedule, 'enabled' | 'model' | 'state' | 'nextRunAt' | 'lastRunAt' | 'lastWindow'>;
export type ScheduleChange = { expected: ScheduleExpectation; enabled?: boolean; model?: string; acknowledgeUncertain?: true };

export function scheduleExpectation(schedule: Schedule): ScheduleExpectation {
  const { enabled, model, state, nextRunAt, lastRunAt, lastWindow } = schedule;
  return { enabled, model, state, nextRunAt, lastRunAt, lastWindow };
}

export function scheduleMatches(schedule: Schedule, expected: ScheduleExpectation) {
  const actual = scheduleExpectation(schedule);
  return (Object.keys(actual) as (keyof ScheduleExpectation)[]).every(key => actual[key] === expected[key]);
}
