import type { Account } from './types';

export function codexAccessBlockReason(account: Pick<Account, 'provider' | 'usage'>) {
  if (account.provider !== 'codex') return;
  const access = account.usage.codexAccess;
  if (access?.ordinaryUsageAllowed === false) return 'Codex가 일반 사용을 허용하지 않았습니다. 사용량을 새로고침하여 허용 상태를 확인하세요.';
  if (access?.spendControlReached === true) return 'Codex 지출 한도에 도달했습니다. 서비스에서 한도를 확인한 뒤 사용량을 새로고침하세요.';
  if (access?.ordinaryUsageAllowed === true) return;
  if (access?.rateLimitReachedType) return 'Codex가 사용 한도 도달을 보고했습니다. 사용량을 새로고침하여 허용 상태를 확인하세요.';
}
