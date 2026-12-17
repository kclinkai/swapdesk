import type { Usage } from '../shared/types';
import { usageRetryAt } from '../shared/usage-status';

export class UsageRateLimitedError extends Error {
  tokenExpiresAt?: number;
  verified = true;
  constructor(readonly retryAt: number, readonly count: number) {
    const date = new Intl.DateTimeFormat('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(retryAt);
    super(`Claude 사용량 조회 제한(429): ${date} 이후 자동으로 다시 확인합니다.`);
  }
}
export function usageCooldown(usage: Usage, now = Date.now()) {
  const retryAt = usageRetryAt(usage, now);
  if (retryAt === null) return null;
  const error = new UsageRateLimitedError(retryAt, usage.rateLimitCount ?? 1); error.tokenExpiresAt = usage.rateLimitTokenExpiresAt; return error;
}
export function rateLimitedUsage(usage: Usage, headers: Pick<Headers, 'get'>, now = Date.now(), jitter = Math.random()) {
  const previous = Number.isSafeInteger(usage.rateLimitCount) && usage.rateLimitCount! > 0 ? usage.rateLimitCount! : 0;
  const count = Math.min(previous + 1, 16);
  const backoff = Math.min(60, 10 * 2 ** Math.min(count - 1, 3)) * 60_000;
  const raw = headers.get('retry-after')?.trim() ?? '';
  const serverNow = Date.parse(headers.get('date') ?? '');
  const retryDelay = /^\d+$/.test(raw) ? Number(raw) * 1000 : Date.parse(raw) - (Number.isFinite(serverNow) ? serverNow : now);
  const delay = Number.isFinite(retryDelay) && retryDelay > 0 ? Math.max(backoff, retryDelay) : backoff;
  const retryAt = Math.min(8_640_000_000_000_000, now + delay + Math.floor(Math.max(0, Math.min(1, jitter)) * 60_000));
  return new UsageRateLimitedError(retryAt, count);
}
