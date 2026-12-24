import { canStartCodexRedemption } from '../shared/reset-credits';
import { isDeepStrictEqual } from 'node:util';
import { claudeModelLimit, codexMainWindow, observedWindows, quotaWindow, RESET_DRIFT } from '../shared/usage-windows';
import { codexAccessBlockReason } from '../shared/codex-access';
import { shortResetRefusal } from '../shared/schedule-change';
import { usageStatus } from '../shared/usage-status';
import * as z from 'zod';
import type { Account, Usage, UsageWindow } from '../shared/types';
import { OperationError } from '../shared/operation-error';
import type { LimitSample } from './limit-samples';
export { slugify } from '../shared/profile-name';
export { codexAccessBlockReason } from '../shared/codex-access';
const loginEmail = z.email();
export function sameResetEmail(saved: string | null, current: string | null) {
  if (!saved?.trim() || !current?.trim()) return false;
  if (saved === current) return true;
  if (!loginEmail.safeParse(saved).success || !loginEmail.safeParse(current).success) return false;
  const [local, domain] = saved.split('@'), [user, host] = current.split('@');
  return local === user && domain.toLowerCase() === host.toLowerCase();
}
type Login = Pick<Account, 'identity' | 'email' | 'organization'>;
// Older CLIs and some sign-ins report no organization. Only two confirmed values can differ.
export function organizationChanged(previous: Pick<Login, 'organization'>, current: Pick<Login, 'organization'>) {
  return !!previous.organization && !!current.organization && previous.organization.id !== current.organization.id;
}
export function identityCompatible(previous: Login, current: Login) {
  if (!current.identity?.trim() || organizationChanged(previous, current)) return false;
  if (!previous.identity?.trim() || previous.identity === current.identity) return true;
  const oldEmail = previous.email?.trim().toLowerCase(), newEmail = current.email?.trim().toLowerCase();
  return !!oldEmail && oldEmail === newEmail && previous.identity.trim().toLowerCase() === oldEmail;
}
/** Shown at the next start for a start message whose result the quit left unknown. */
export const unknownBeforeQuit = '앱 종료 전에 보낸 메시지의 결과를 확인하지 못했습니다. 사용량 확인 후 다시 켜세요.';
export const blankUsage = (): Usage => ({ windows: [], updatedAt: null, source: 'none', resetCount: null, credits: [] });
const integer = z.number().int().safe();
const seconds = integer.nonnegative().max(8_640_000_000_000);
const optionalText = z.string().nullable().optional();
const codexWindow = z.object({ usedPercent: integer.min(-2_147_483_648).max(2_147_483_647), windowDurationMins: integer.nonnegative().nullable().optional(), resetsAt: seconds.nullable().optional() }).passthrough();
const codexBucket = z.object({
  primary: codexWindow.nullable().optional(), secondary: codexWindow.nullable().optional(),
  limitId: optionalText, limitName: optionalText, normalModelSlug: optionalText,
  planType: optionalText,
  rateLimitReachedType: z.enum(['rate_limit_reached', 'workspace_owner_credits_depleted', 'workspace_member_credits_depleted', 'workspace_owner_usage_limit_reached', 'workspace_member_usage_limit_reached']).nullable().optional(),
  spendControlReached: z.boolean().nullable().optional(),
  credits: z.object({ hasCredits: z.boolean(), unlimited: z.boolean(), balance: optionalText }).passthrough().nullable().optional(),
  individualLimit: z.object({ limit: z.string(), remainingPercent: integer.min(-2_147_483_648).max(2_147_483_647), resetsAt: seconds, used: z.string() }).passthrough().nullable().optional(),
}).passthrough();
const codexUsage = z.object({
  rateLimits: codexBucket, rateLimitsByLimitId: z.record(z.string(), codexBucket).nullable().optional(),
  accountId: optionalText, ordinaryUsageAllowed: z.boolean().nullable().optional(),
  rateLimitResetCredits: z.object({
    availableCount: integer.nonnegative(), credits: z.array(z.object({
      id: z.string().min(1), grantedAt: seconds, resetType: z.enum(['codexRateLimits', 'unknown']), status: z.enum(['available', 'redeeming', 'redeemed', 'unknown']),
      title: optionalText, description: optionalText, expiresAt: seconds.nullable().optional(),
    }).passthrough()).nullable().optional(),
  }).passthrough().nullable().optional(),
}).passthrough();
function validResetDate(value: string) {
  const parts = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|([+-])(\d{2}):(\d{2}))$/.exec(value);
  if (!parts) return false;
  const [, year, month, day, hour, minute, second, , offsetHour, offsetMinute] = parts;
  const maxDay = new Date(Date.UTC(Number(year), Number(month), 0)).getUTCDate();
  const date = Date.parse(value);
  return Number(month) >= 1 && Number(month) <= 12 && Number(day) >= 1 && Number(day) <= maxDay && Number(hour) <= 23 && Number(minute) <= 59 && Number(second) <= 59
    && (!offsetHour || Number(offsetHour) <= 23 && Number(offsetMinute) <= 59) && Number.isFinite(date) && date >= 0;
}
const resetDate = z.string().refine(validResetDate).nullable().optional();
const claudeLimit = z.object({
  kind: z.string(), percent: z.number().finite(), resets_at: resetDate,
  scope: z.object({ model: z.object({ id: optionalText, display_name: optionalText }).passthrough().nullable().optional(), surface: z.union([z.string(), z.object({ display_name: z.string() }).passthrough()]).nullable().optional() }).passthrough().nullable().optional(),
}).passthrough().refine(value => value.kind !== 'weekly_scoped' || !!value.scope?.surface || !!(value.scope?.model?.display_name?.trim() || value.scope?.model?.id?.trim()));
function rawUsage<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new Error('서비스 사용량 응답 형식을 확인하지 못했습니다. 기존 사용량을 보존했습니다. 다시 조회하세요.');
  return result.data;
}
export function normalizeCodexUsage(input: unknown): Usage {
  const value = rawUsage(codexUsage, input);
  const legacy = value.rateLimits, indexed = value.rateLimitsByLimitId ?? {};
  // Some CLIs omit the legacy bucket's ID. Do not create a Codex allowance
  // when the same windows are already identified as another metered service.
  const matching = Object.entries(indexed).filter(([, bucket]) =>
    isDeepStrictEqual(legacy.primary ?? null, bucket.primary ?? null) && isDeepStrictEqual(legacy.secondary ?? null, bucket.secondary ?? null));
  const mainId = legacy.limitId?.trim() || (matching.length === 1 ? matching[0][0] : matching.length ? null : 'codex');
  const buckets = mainId ? { [mainId]: legacy, ...indexed } : { ...indexed };
  if (mainId && indexed[mainId]) {
    // The indexed copy can report only part of the same limit.
    const current = indexed[mainId];
    buckets[mainId] = { ...legacy, ...current,
      primary: current.primary ?? legacy.primary, secondary: current.secondary ?? legacy.secondary,
      spendControlReached: current.spendControlReached ?? legacy.spendControlReached,
      rateLimitReachedType: current.rateLimitReachedType ?? legacy.rateLimitReachedType,
    };
  }
  const windows: UsageWindow[] = [];
  for (const [key, bucket] of Object.entries(buckets)) {
    for (const part of ['primary', 'secondary'] as const) {
      const w = bucket[part]; if (!w) continue;
      const mins = w.windowDurationMins;
      const label = mins === 10080 ? '주간' : mins ? (mins % 60 ? `${mins}분` : `${mins / 60}시간`) : (part === 'primary' ? '기본 한도' : '추가 한도');
      windows.push({ key: `${key}:${part}:${mins ?? 'unknown'}`, label: key === 'codex' ? label : `${bucket.limitName ?? key} · ${label}`, usedPercent: w.usedPercent, resetsAt: typeof w.resetsAt === 'number' ? w.resetsAt * 1000 : null });
    }
  }
  const resets = value.rateLimitResetCredits;
  const main = buckets.codex;
  return { windows, ...((main?.credits?.unlimited || main?.credits?.hasCredits) && { extraUsage: true as const }), updatedAt: Date.now(), source: 'codex', resetCount: resets?.availableCount ?? null, resetCreditDetailsProvided: Array.isArray(resets?.credits), credits: (resets?.credits ?? []).map(c => ({ id: c.id, title: c.title ?? 'Codex 리셋권', status: c.status, resetType: c.resetType, expiresAt: typeof c.expiresAt === 'number' ? c.expiresAt * 1000 : null, source: 'server' as const })), codexAccess: { accountId: value.accountId ?? null, ordinaryUsageAllowed: value.ordinaryUsageAllowed ?? null, spendControlReached: main?.spendControlReached ?? null, rateLimitReachedType: main?.rateLimitReachedType ?? null } };
}
export function assertNewCodexRedemption(account: Account, creditId?: string, now = Date.now()) {
  if (!canStartCodexRedemption(account, creditId, now))
    throw new OperationError('invalid', '사용할 수 있는 Codex 리셋권을 확인하지 못했습니다. 최신 수량과 리셋권을 확인하세요.');
}
/** The limits that Claude Code reports. */
export function normalizeClaudeUsage(input: unknown): Usage {
  const windows = new Map<string, UsageWindow>();
  for (const raw of rawUsage(z.array(z.object({ kind: z.string() }).passthrough()), input)) {
    if (!['session', 'weekly_all', 'weekly_scoped'].includes(raw.kind)) continue;
    const w = rawUsage(claudeLimit, raw);
    const id = w.scope?.model?.id?.trim(), model = w.scope?.model?.display_name?.trim() || id;
    let key: string, label: string;
    if (w.kind === 'session' && !w.scope) { key = 'five_hour'; label = '5시간'; }
    else if (w.kind === 'weekly_all' && !w.scope) { key = 'seven_day'; label = '주간'; }
    else if (w.kind === 'weekly_scoped' && model && !w.scope?.surface) {
      const family = /^(?:claude )?(fable|opus|sonnet|haiku)$/i.exec(model)?.[1].toLowerCase();
      key = family && !id ? `seven_day_${family}` : `weekly_scoped:${id || model}`;
      label = model;
    } else continue;
    windows.set(key, { key, label, usedPercent: w.percent, resetsAt: w.resets_at ? Date.parse(w.resets_at) : null });
  }
  return { windows: [...windows.values()], updatedAt: Date.now(), source: 'claude', resetCount: null, credits: [] };
}
/** Applies limits that a work received with a response after the last read. */
export function sampledUsage(account: Pick<Account, 'auth' | 'authError' | 'usage'>, { at, limits }: LimitSample): Usage {
  const { usage } = account, current = usageStatus(account, at) === 'ready';
  if (usage.updatedAt !== null && at <= usage.updatedAt || !current && !limits.five_hour) return usage;
  // Without a current report, only the limits in the response are known.
  const windows = current ? [...usage.windows] : [];
  for (const [key, label] of [['seven_day', '주간'], ['five_hour', '5시간']] as const) {
    const limit = limits[key], index = windows.findIndex(window => window.key === key), saved = windows[index];
    if (!limit) continue;
    const later = saved?.resetsAt == null ? Infinity : limit.resetsAt - saved.resetsAt;
    // Works on one account answer in any order. Use only grows until the reset, so a lower value is an older one.
    if (later < -RESET_DRIFT || later <= RESET_DRIFT && limit.used <= saved.usedPercent) continue;
    const next = { key, label, usedPercent: limit.used, resetsAt: later <= RESET_DRIFT ? saved.resetsAt : limit.resetsAt };
    if (saved) windows[index] = { ...saved, ...next }; else windows.unshift(next);
  }
  if (!current) return { windows, ...(usage.extraUsage && { extraUsage: true as const }), updatedAt: at, source: 'claude-work', resetCount: null, credits: [] };
  const report = usage.source === 'claude';
  if (report && isDeepStrictEqual(windows, usage.windows)) return usage;
  const { unreportedExhausted, ...rest } = usage, missing = unreportedExhausted?.filter(window => !windows.some(item => item.key === window.key));
  // The time of a report stays, because the response says nothing about its other limits, such as Fable.
  return { ...rest, windows, ...(report ? {} : { updatedAt: at }), ...(missing?.length ? { unreportedExhausted: missing } : {}) };
}
export function schedulingWindow(account: Account): UsageWindow | undefined {
  const window = account.provider === 'claude' ? quotaWindow('claude', observedWindows(account.usage), 'short') : quotaWindow('codex', account.usage.windows, 'weekly');
  // A delayed read can repeat the reset that already triggered a verified send.
  if (window?.resetsAt != null && account.schedule.lastRunAt !== null && window.resetsAt <= account.schedule.lastRunAt) return;
  return account.provider === 'codex' && (!window || codexMainWindow(window)?.minutes !== '10080') ? undefined : window;
}
export function mergeCodexAccess(previous: Usage, next: Usage): Usage {
  if (next.source !== 'codex') return next;
  const before = previous.codexAccess, access = next.codexAccess;
  if (!before) return next;
  if (!access) return { ...next, codexAccess: { ...before } };
  if (before.accountId !== null && access.accountId !== null && before.accountId !== access.accountId) throw new Error('사용량 응답이 기존 Codex 계정과 일치하지 않습니다. 기존 사용량을 보존했습니다. 다시 로그인 상태를 확인하세요.');
  return { ...next, codexAccess: {
    accountId: access.accountId ?? before.accountId,
    ordinaryUsageAllowed: access.ordinaryUsageAllowed ?? (before.ordinaryUsageAllowed === false ? false : null),
    spendControlReached: access.spendControlReached ?? (before.spendControlReached === true ? true : null),
    rateLimitReachedType: access.rateLimitReachedType ?? (access.ordinaryUsageAllowed === true || before.ordinaryUsageAllowed === true ? null : before.rateLimitReachedType),
  } };
}
export function blockingWindows(account: Account, now = Date.now(), models: 'selected' | 'all' = 'selected') {
  return observedWindows(account.usage).filter(w => {
    const applies = account.provider === 'codex' ? !!codexMainWindow(w)
      : w.key === 'five_hour' || w.key === 'seven_day' || claudeModelLimit(w, models === 'all' ? null : account.schedule.model);
    return applies && w.usedPercent >= 100 && (w.resetsAt === null || w.resetsAt > now);
  });
}
export function mergeUsageReadback(previous: Account, next: Usage, now = Date.now()): Usage {
  const usage = mergeCodexAccess(previous.usage, next);
  if (previous.usage.source === 'none' || usage.source === 'none') return usage;
  // Changing the selected model affects applicability, not evidence for that model.
  const blockers = blockingWindows(previous, now, 'all');
  if (!blockers.length) return usage;
  // A missing limit is not a release. Keep it out of the fresh readings shown and exported.
  const reported = new Set(usage.windows.map(window => window.key));
  if (previous.provider === 'codex') {
    // Slots can reverse. Display-only durations and other services cannot clear a limit.
    const before = observedWindows(previous.usage).filter(codexMainWindow);
    const current = usage.windows.filter(codexMainWindow);
    for (const kind of ['short', 'weekly'] as const) {
      const prior = quotaWindow('codex', before, kind);
      if (prior && quotaWindow('codex', current, kind)) reported.add(prior.key);
    }
  }
  const missing = blockers.filter(window => !reported.has(window.key));
  return missing.length ? { ...usage, unreportedExhausted: missing } : usage;
}
export function nextSchedule(account: Account, now = Date.now()) {
  if (codexAccessBlockReason(account)) return null;
  const blockers = blockingWindows(account, now);
  const target = schedulingWindow(account);
  if (target?.resetsAt == null) return null;
  const resets = [target, ...blockers].map(w => resetWithGrace(w.resetsAt));
  if (resets.some(reset => reset === null)) return null;
  const next = Math.max(now, ...(resets as number[]));
  return Number.isFinite(new Date(next).getTime()) ? next : null;
}
/** No message has opened this window yet. Claude names no reset for it. Codex names one that stays a whole week away on every read. */
export function unopenedWindow(account: Account) {
  const window = schedulingWindow(account), { updatedAt } = account.usage;
  if (window?.usedPercent !== 0) return false;
  if (account.provider === 'claude') return window.resetsAt === null;
  return window.resetsAt !== null && updatedAt !== null && window.resetsAt - updatedAt >= 7 * 24 * 60 * 60_000 - 60_000;
}
export function resetWithGrace(reset: number | null) {
  if (reset === null || reset < 0 || !Number.isFinite(reset)) return null;
  const next = reset + 3000;
  return next >= 0 && Number.isFinite(new Date(next).getTime()) ? next : null;
}
export function resetNeeded(account: Account) {
  if (shortResetRefusal(account)) return;
  return unopenedWindow(account) ? '아직 시작하지 않은 구간이라 다음 리셋 시각이 없습니다. 작업을 하거나 ‘지금 한 번 개시’를 누르면 그다음 리셋부터 자동으로 개시합니다.'
    : '다음 리셋 시각이 필요합니다. 사용량을 새로고침하거나 ‘지금 한 번 개시’를 누르세요.';
}
/** Plans from the last report. Right after a message, a report still shows the week that it opened as unopened. */
export function scheduleReadback(account: Account, now = Date.now(), opened = false) {
  account.schedule.nextRunAt = !opened && unopenedWindow(account) ? null : nextSchedule(account, now);
  account.schedule.state = !account.schedule.enabled ? 'off' : account.schedule.nextRunAt === null ? 'waiting' : 'scheduled';
  delete account.schedule.error;
  const issue = !account.schedule.enabled || account.schedule.nextRunAt !== null ? undefined : codexAccessBlockReason(account) ?? (blockingWindows(account, now).some(w => w.resetsAt === null)
    ? '소진된 한도의 리셋 시각을 확인할 수 없습니다. 사용량을 새로고침한 뒤 다시 확인합니다.'
    : resetNeeded(account));
  if (issue) account.schedule.error = issue;
}
export function assertSubscription(account: Account) {
  if (account.auth !== 'connected' || !account.subscription) throw new OperationError('auth', '구독 계정으로 로그인 상태를 확인한 후 사용할 수 있습니다.');
}
