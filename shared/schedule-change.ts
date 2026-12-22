import type { Account, AppState, Schedule } from './types';
import { quotaWindow } from './usage-windows';

/** Claude leaves the 5-hour limit out for accounts without one, such as a verified Ultra plan. That is normal, not a failure. */
export function shortResetRefusal({ provider, usage }: Account) {
  return usage.source === 'claude' && !quotaWindow(provider, usage.windows, 'short')
    ? '이 계정에는 5시간 한도가 없어 자동 개시가 필요 없습니다.' : '';
}
export function scheduleEnableReason(account: Account): string {
  return account.auth !== 'connected' || !account.subscription ? '구독 계정 연결이 필요합니다.' : shortResetRefusal(account);
}

/** At its time, a start needs a confirmed login. Without one it stops and turns itself off. */
export function startLoginBlock({ auth, subscription, schedule }: Pick<Account, 'auth' | 'subscription' | 'schedule'>) {
  if (schedule.enabled) return auth !== 'connected' ? 'login' as const : subscription ? undefined : 'subscription' as const;
}

// Older states only show earlier use through an account that is still on.
export const firstSchedule = (state: Pick<AppState, 'accounts' | 'scheduleUsed'>) =>
  !state.scheduleUsed && !state.accounts.some(account => account.schedule.enabled);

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
