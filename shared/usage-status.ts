import type { Account, Usage, UsageWindow } from './types';

export type UsageStatus = 'ready' | 'rate-limited' | 'failed' | 'stale' | 'unknown';
export const USAGE_MAX_AGE = 6 * 60_000;
export const USAGE_CLOCK_SKEW = 60_000;
export const usageStatusLabel: Record<UsageStatus, string> = { ready: '확인됨', 'rate-limited': '조회 제한', failed: '조회 실패', stale: '갱신 필요', unknown: '조회 필요' };
export function usageRetryAt(usage: Usage, now = Date.now()) {
  return typeof usage.retryAt === 'number' && Number.isFinite(usage.retryAt) && usage.retryAt <= 8_640_000_000_000_000 && usage.retryAt > now ? usage.retryAt : null;
}
export function usageStatus(account: Pick<Account, 'auth' | 'authError' | 'usage'>, now = Date.now()): UsageStatus {
  if (usageRetryAt(account.usage, now)) return 'rate-limited';
  const error = account.usage.error || account.authError;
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
export type UsageDisplayContext = Readonly<{ now: number; claudeUsageEnabled: boolean }>;
export function displayUsageWindows(account: Pick<Account, 'provider' | 'auth' | 'authError' | 'usage'>, context: UsageDisplayContext) {
  return account.provider === 'claude' && !context.claudeUsageEnabled ? [] : visibleUsageWindows(account, context.now);
}
