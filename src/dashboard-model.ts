import type { Account, AppState, ManagedSession, Snapshot, TerminalIntegrationStatus } from '../shared/types';
import { workStartBlock, workStartReason } from '../shared/work-availability';
import { limitNotOffered, USAGE_CLOCK_SKEW, USAGE_MAX_AGE, visibleUsageWindows } from '../shared/usage-status';
import { CREDIT_REMINDER_WINDOW, creditAvailable } from '../shared/reset-credits';
import { quotaWindow, quotaWindows } from '../shared/usage-windows';
import { shortResetRefusal, startBlock } from '../shared/schedule-change';
import { cachedCollator } from './i18n';
import { awaitsResponse } from './session-label';

export type DashboardFilters = { query: string; provider: string; auth: string; automation: string; usage: string; sort: string };
export const defaultFilters: DashboardFilters = { query: '', provider: 'all', auth: 'all', automation: 'all', usage: 'all', sort: 'name' };
export function dashboardAvailability(accounts: readonly Account[], cli: Snapshot['cli'], active: AppState['active']) {
  let ready = 0, pending = 0;
  let first: Account | undefined, preferred: Account | undefined, firstPending: Account | undefined;
  let blocked: { account: Account; same: number } & NonNullable<ReturnType<typeof workStartBlock>> | undefined;
  for (const account of accounts) {
    if (account.pendingRedemption) { pending++; firstPending ??= account; }
    const block = workStartBlock(account, cli);
    if (block) {
      blocked ??= { account, same: 0, ...block };
      if (blocked.kind === block.kind) blocked.same++;
      continue;
    }
    ready++;
    first ??= account;
    if (active[account.provider] === account.id) preferred ??= account;
  }
  const startReason = first ? undefined : blocked?.reason ?? workStartReason(undefined);
  return { ready, pending, firstPending, first: preferred ?? first, blocked, startReason };
}
export function terminalAccountSelection(account: Pick<Account, 'id' | 'provider'>, active: AppState['active'], integration?: TerminalIntegrationStatus): 'unselected' | 'selected' | 'inactive' | 'saved' {
  if (active[account.provider] !== account.id) return 'unselected';
  if (!integration || integration.checking) return 'saved';
  if (!integration.installed || integration.recoveryRequired) return 'inactive';
  const routing = integration.routingByProvider?.[account.provider] ?? integration.routing;
  return routing === 'managed' ? 'selected' : routing === 'native' ? 'inactive' : 'saved';
}
// Use one wakeup for the whole visible surface. Relative times need at most a
// minute tick. Eligibility changes also have exact provider and local deadlines.
export function nextAccountUpdate(accounts: readonly Account[], now: number) {
  let next = Infinity;
  const at = (value: number | null | undefined) => {
    if (value != null && value > now && value < next) next = value;
  };
  const countdown = (value: number | null) => {
    if (value != null && value > now) at(Math.min(value, now + 60_000));
  };
  const credits = (items: Account['manualCredits']) => {
    for (const credit of items) {
      if (credit.expiresAt === null || !creditAvailable(credit, now)) continue;
      at(credit.expiresAt - CREDIT_REMINDER_WINDOW);
      at(credit.expiresAt);
    }
  };
  for (const account of accounts) {
    const { schedule, usage } = account;
    if (schedule.enabled) countdown(schedule.nextRunAt);
    credits(account.manualCredits);
    if (usage.updatedAt === null || usage.updatedAt + USAGE_MAX_AGE < now) continue;
    at(usage.updatedAt - USAGE_CLOCK_SKEW);
    at(usage.updatedAt + USAGE_MAX_AGE + 1);
    for (const window of usage.windows) countdown(window.resetsAt);
    credits(usage.credits);
  }
  return next;
}

export function accountSearch(text: string) {
  const query = text.normalize('NFKC').trim().toLocaleLowerCase();
  return (account: Account) => !query || `${account.name} ${account.email ?? ''}`.normalize('NFKC').toLocaleLowerCase().includes(query);
}
export function scheduleNeedsReview(account: Account, cli?: Snapshot['cli']) {
  const { enabled, state, error } = account.schedule;
  const unneeded = !!shortResetRefusal(account);
  return !unneeded && (state === 'uncertain' || state === 'error' || state === 'waiting')
    || enabled && (!!error || !!startBlock(account, unneeded ? undefined : cli));
}
export function upcomingStarts(accounts: readonly Account[], cli?: Snapshot['cli']) {
  return reservedStarts(accounts).filter(account => !startBlock(account, cli));
}
/** Includes reservations that cannot run until the account is signed in or its CLI is connected again. */
export function reservedStarts(accounts: readonly Account[]) {
  return accounts.filter(({ schedule }) => schedule.enabled && schedule.state === 'scheduled' && schedule.nextRunAt !== null)
    .sort((a, b) => a.schedule.nextRunAt! - b.schedule.nextRunAt!);
}
function latestWorkBy(key: (session: ManagedSession) => string, sessions: readonly ManagedSession[], emptySessions?: readonly string[], waiting?: readonly string[]) {
  const latest = new Map<string, ManagedSession>(), empty = new Set(emptySessions);
  for (const session of sessions) {
    if (session.kind !== 'work' || session.archivedAt != null || empty.has(session.id)) continue;
    const previous = latest.get(key(session)), asks = awaitsResponse(session, waiting);
    // Work that waits for an answer cannot go on without the user, so it comes before newer work.
    if (!previous || (asks === awaitsResponse(previous, waiting) ? session.startedAt >= previous.startedAt : asks)) latest.set(key(session), session);
  }
  return latest;
}
/** The work to continue for each account. */
export const recentAccountWork = (sessions: readonly ManagedSession[], emptySessions?: readonly string[], waiting?: readonly string[]) =>
  latestWorkBy(session => session.accountId, sessions, emptySessions, waiting);
/** The work to continue among all accounts. */
export const latestWork = (sessions: readonly ManagedSession[], emptySessions?: readonly string[], waiting?: readonly string[]) =>
  latestWorkBy(() => '', sessions, emptySessions, waiting).get('');
const exhaustedResetOffset = 1e15;
export function dashboardGroups(accounts: Account[], filters: DashboardFilters, context: { now: number; cli?: Snapshot['cli']; managedUnavailable?: boolean }) {
  const nameOrder = cachedCollator({ numeric: true });
  const matches = accountSearch(filters.query);
  const groups = new Map<string, { key: string; accounts: Account[]; rank: number }>();
  const byQuota = filters.usage === 'low';
  const weeklyRanks = filters.sort === 'weekly' || filters.sort === 'weekly-most' || filters.sort === 'reset' ? new Map<string, number>() : null;
  const byWeek = filters.usage === 'unknown' || weeklyRanks !== null;
  for (const account of accounts) {
    if (filters.provider !== 'all' && account.provider !== filters.provider) continue;
    if (!matches(account)) continue;
    if (filters.auth === 'connected' && account.auth !== 'connected') continue;
    if (filters.auth === 'attention' && account.auth === 'connected') continue;
    if (filters.auth === 'ready' && (context.managedUnavailable || workStartBlock(account, context.cli))) continue;
    if (filters.automation === 'on' && !account.schedule.enabled) continue;
    if (filters.automation === 'off' && account.schedule.enabled) continue;
    if (filters.automation === 'attention' && !scheduleNeedsReview(account, context.cli)) continue;
    const windows = byQuota || byWeek ? visibleUsageWindows(account, context.now) : [];
    const quotas = byQuota ? quotaWindows(account.provider, windows) : [];
    if (filters.usage === 'low' && !quotas.some(w => w.usedPercent >= 80)) continue;
    const week = byWeek ? quotaWindow(account.provider, windows, 'weekly') : undefined;
    if (filters.usage === 'unknown' && (week || limitNotOffered(account, 'weekly', context.now))) continue;
    const key = account.name.normalize('NFKC').trim().toLocaleLowerCase();
    let group = groups.get(key);
    if (!group) { group = { key, accounts: [], rank: Infinity }; groups.set(key, group); }
    group.accounts.push(account);
    if (weeklyRanks && week) {
      const remaining = Math.max(0, Math.min(100, 100 - week.usedPercent));
      // Reset order puts the weekly quota that expires soonest first; an
      // exhausted week has nothing left to use, so it follows those with quota.
      const rank = filters.sort === 'reset' ? (remaining > 0 ? 0 : exhaustedResetOffset) + (week.resetsAt ?? Infinity)
        : filters.sort === 'weekly' ? remaining : -remaining;
      weeklyRanks.set(account.id, rank);
      group.rank = Math.min(group.rank, rank);
    }
  }
  const rank = (account: Account) => weeklyRanks?.get(account.id) ?? Infinity;
  return [...groups.values()].sort((a, b) => a.rank - b.rank || nameOrder.compare(a.key, b.key))
    .map(({ key, accounts }) => ({ key, accounts: accounts.sort((a, b) => rank(a) - rank(b)
      || a.provider.localeCompare(b.provider) || a.createdAt - b.createdAt || a.id.localeCompare(b.id)) }));
}
