import type { Account, Schedule } from './types';

export function scheduleEnableReason(account: Account, claudeUsageEnabled: boolean): string {
  if (account.auth !== 'connected' || !account.subscription) return '구독 계정 연결이 필요합니다.';
  return account.provider === 'claude' && !claudeUsageEnabled ? 'Claude 사용량 조회를 먼저 켜세요.' : '';
}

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
