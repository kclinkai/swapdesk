import type { Account, UsageWindow } from './types';
import { quotaWindow, type QuotaKind } from './usage-windows';

export type UsageStatus = 'ready' | 'signed-out' | 'rate-limited' | 'failed' | 'stale' | 'unknown';
export const USAGE_MAX_AGE = 6 * 60_000;
export const USAGE_CLOCK_SKEW = 60_000;
export const usageStatusLabel: Record<UsageStatus, string> = { ready: '확인됨', 'signed-out': '로그인 필요', 'rate-limited': '조회 제한', failed: '조회 실패', stale: '갱신 필요', unknown: '조회 필요' };
export function usageStatus(account: Pick<Account, 'auth' | 'authError' | 'usage'>, now = Date.now()): UsageStatus {
  const error = account.usage.error || account.authError;
  // A new account has not been read yet, and a failed read leaves its error.
  if (account.auth === 'signed-out' || account.auth === 'unknown' && !error) return 'signed-out';
  if (error && /\b429\b|rate.?limit|too many requests/i.test(error)) return 'rate-limited';
  if (error || account.auth !== 'connected') return 'failed';
  if (account.usage.updatedAt === null) return 'unknown';
  if (now - account.usage.updatedAt > USAGE_MAX_AGE || account.usage.updatedAt > now + USAGE_CLOCK_SKEW) return 'stale';
  return 'ready';
}
export function currentWindows(windows: UsageWindow[], now = Date.now()) {
  return windows.filter(w => Number.isFinite(w.usedPercent) && (w.resetsAt === null || w.resetsAt > now));
}
export function visibleUsageWindows(account: Pick<Account, 'auth' | 'authError' | 'usage'>, now = Date.now()) {
  return usageStatus(account, now) === 'ready' ? currentWindows(account.usage.windows, now) : [];
}
/** Whether the provider left this limit out of a current report. Old values, a response of running work and an exhausted limit that disappeared do not show that. */
export function limitNotOffered(account: Pick<Account, 'provider' | 'auth' | 'authError' | 'usage'>, kind: QuotaKind, now = Date.now()) {
  const { provider, usage } = account;
  return usage.source === provider && usageStatus(account, now) === 'ready'
    && !quotaWindow(provider, usage.windows.concat(currentWindows(usage.unreportedExhausted ?? [], now)), kind);
}
