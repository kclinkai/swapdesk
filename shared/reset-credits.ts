import type { Account, ResetCredit, ResetTarget, Usage } from './types';
import { usageStatus } from './usage-status';

export const pendingResetFolderMismatch = '이 폴더의 계정 또는 작업 공간이 이전 리셋 요청과 일치하지 않습니다. 원본 폴더와 요청 번호를 보존하고 요청 당시 로그인이 남아 있는 폴더인지 확인하세요.';

export const unconfirmedResetMessage = 'Codex 리셋 결과를 확인하지 못했습니다. 해당 계정의 ‘결과 확인 필요’ 카드에서 ‘계정만 조회’를 눌러 로그인 상태와 사용량을 확인하세요. 이전 요청은 미확인으로 남습니다.';

/** The activity title of a reset without a confirmed result. */
export const unconfirmedReset = '리셋권 사용 결과 확인이 필요합니다.';

export const creditAvailable = (credit: Account['manualCredits'][number], now: number) => (credit.source === 'manual' || credit.resetType === 'codexRateLimits') && credit.status === 'available' && (credit.expiresAt === null || credit.expiresAt > now);
export const CREDIT_REMINDER_WINDOW = 86_400_000;
export function expiresWithinDay(credit: ResetCredit, now: number): credit is ResetCredit & { expiresAt: number } {
  return credit.expiresAt !== null && credit.expiresAt <= now + CREDIT_REMINDER_WINDOW && creditAvailable(credit, now);
}
export function canRedeemByCount(usage: Usage) {
  return usage.source === 'codex' && Number.isSafeInteger(usage.resetCount) && usage.resetCount! > 0 && usage.resetCreditDetailsProvided === false && usage.credits.length === 0;
}
function confirmedResetCount(usage: Usage, now: number) {
  const count = usage.resetCount;
  if (!Number.isSafeInteger(count) || count! < 0) return null;
  if (usage.resetCreditDetailsProvided === true) {
    const ids = new Set<string>();
    let available = 0;
    for (const credit of usage.credits) {
      if (credit.source !== 'server' || !credit.id || ids.has(credit.id)) return null;
      ids.add(credit.id);
      if (creditAvailable(credit, now)) available++;
    }
    if (count !== available) return null;
  }
  return count;
}
export function resetTarget(account: Account): ResetTarget {
  return { identity: account.identity, workspaceId: account.usage.codexAccess?.accountId ?? null };
}

export function resetTargetMatches(account: Account, expected: ResetTarget) {
  const current = resetTarget(account);
  return current.identity === expected.identity && current.workspaceId === expected.workspaceId;
}

export function canStartCodexRedemption(account: Account, creditId?: string, now = Date.now()) {
  const usage = account.usage;
  if (account.provider !== 'codex' || usage.source !== 'codex' || usageStatus(account, now) !== 'ready' || !confirmedResetCount(usage, now)) return false;
  return creditId === undefined ? canRedeemByCount(usage)
    : usage.credits.some(credit => credit.source === 'server' && credit.id === creditId && creditAvailable(credit, now));
}

export function missingResetOwner(account: Account) {
  if (account.pendingRedemption && !account.identity?.trim() && !account.email?.trim())
    return '이전 요청의 계정 ID와 이메일이 모두 없어 재전송할 수 없습니다. 앱 데이터와 계정 폴더를 보존하고 서비스에서 사용 내역을 확인하세요. 내역 확인만으로 보류가 해제되지는 않습니다.';
}

export function resetCredits(account: Account, now = Date.now()) {
  const status = usageStatus(account, now), ready = status === 'ready';
  const serverCount = account.provider === 'claude' ? 0 : ready && !account.pendingRedemption ? confirmedResetCount(account.usage, now) : null;
  return { serverCount, manualCount: account.manualCredits.filter(c => creditAvailable(c, now)).length,
    serverCredits: account.provider === 'codex' && ready ? account.usage.credits.filter(c => c.source === 'server') : [], status };
}
