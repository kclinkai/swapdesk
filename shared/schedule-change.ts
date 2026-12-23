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
