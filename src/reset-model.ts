import type { Account, Command, ResetCredit } from '../shared/types';
import { canRedeemByCount, canStartCodexRedemption, creditAvailable, missingResetOwner, resetCredits, resetTarget, resetTargetMatches } from '../shared/reset-credits';
import type { UsageStatus } from '../shared/usage-status';

export type ResetRequest = Extract<Command, { type: 'reset.use' }>;
export type ResetRow = {
  id: string;
  account: Account;
  kind: 'pending' | 'server' | 'manual' | 'unknown';
  credit?: ResetCredit;
  count?: number;
  status: UsageStatus;
};

// A credit without a known date can expire at any time, but only a date says which one to use first.
const soonestFirst = (a: ResetRow, b: ResetRow) =>
  (a.credit?.expiresAt ?? Number.MAX_SAFE_INTEGER) - (b.credit?.expiresAt ?? Number.MAX_SAFE_INTEGER);

/** A credit that can be used now, or a note that is not used or expired. */
export const usableRow = ({ kind, credit, count }: ResetRow, now: number) =>
  (kind === 'manual' || kind === 'server' && !!count) && (!credit || creditAvailable(credit, now));

export const pendingResetRowId = (accountId: string) => `${accountId}/pending`;

export function resetOverview(accounts: readonly Account[], now: number) {
  const pending: ResetRow[] = [], server: ResetRow[] = [], manual: ResetRow[] = [], unknown: ResetRow[] = [], past: ResetRow[] = [];
  let serverCount = 0, manualCount = 0;
  for (const account of accounts) {
    const current = resetCredits(account, now);
    const { status, serverCredits } = current;
    const base = { account, status };
    manualCount += current.manualCount;
    for (let i = account.manualCredits.length - 1; i >= 0; i--) {
      const credit = account.manualCredits[i];
      (creditAvailable(credit, now) ? manual : past).push({ ...base, id: `${account.id}/manual/${credit.id}`, kind: 'manual', credit });
    }
    if (account.provider !== 'codex') continue;
    // While a request is unsettled, never show an old balance as available.
    if (account.pendingRedemption) {
      pending.push({ ...base, id: pendingResetRowId(account.id), kind: 'pending' });
      continue;
    }
    const count = current.serverCount;
    const byCount = canRedeemByCount(account.usage);
    if (count === null || count > 0 && !byCount && !serverCredits.length) {
      unknown.push({ ...base, id: `${account.id}/unknown`, kind: 'unknown' });
      continue;
    }
    serverCount += count;
    if (byCount) server.push({ ...base, id: `${account.id}/count`, kind: 'server', count });
    for (const credit of serverCredits) {
      (count && creditAvailable(credit, now) ? server : past).push({ ...base, id: `${account.id}/server/${credit.id}`, kind: 'server', credit, count });
    }
  }
  return { pending: pending.length, unknown: unknown.length, serverCount, manualCount, rows: [...pending, ...[...server, ...manual].sort(soonestFirst), ...unknown, ...past] };
}

const canRetryPending = (account: Account) => !!account.identity?.trim();

export function redemptionRequest(row: ResetRow, now: number): ResetRequest | null {
  const { account, kind, credit } = row;
  const pending = account.pendingRedemption;
  if (kind === 'pending' && pending) return canRetryPending(account) ? { type: 'reset.use', id: account.id, creditId: pending.creditId, expectedKey: pending.idempotencyKey } : null;
  if (kind !== 'server' || pending || !account.subscription || !row.count || credit && !creditAvailable(credit, now)) return null;
  return { type: 'reset.use', id: account.id, creditId: credit?.id, expectedTarget: resetTarget(account) };
}

export function sameResetRequest(account: Account | undefined, command: ResetRequest, now = Date.now()) {
  if (!account || account.id !== command.id || account.provider !== 'codex') return false;
  const pending = account.pendingRedemption;
  if (pending) return !missingResetOwner(account) && command.expectedKey === pending.idempotencyKey && command.creditId === pending.creditId;
  return !command.expectedKey && !!command.expectedTarget && resetTargetMatches(account, command.expectedTarget)
    && account.subscription && canStartCodexRedemption(account, command.creditId, now);
}

export function canConfirmReset(account: Account | undefined, command: ResetRequest, now = Date.now()) {
  return sameResetRequest(account, command, now) && (!account?.pendingRedemption || canRetryPending(account));
}
