import type { Account, Snapshot } from './types';
import { codexAccessBlockReason } from './codex-access';

export function workStartBlock(account: Account, cli?: Snapshot['cli']) {
  if (cli && !cli[account.provider].available) return { kind: 'cli' as const, reason: cli[account.provider].reason || 'CLI 실행 파일을 찾지 못했습니다.' };
  const blocked = cli?.[account.provider].blocked?.[account.id];
  if (blocked) return blocked;
  if (account.auth !== 'connected') return { kind: 'login' as const, reason: '로그인 연결이 필요합니다.' };
  if (!account.subscription) return { kind: 'subscription' as const, reason: '지원하는 구독 계정인지 확인하지 못했습니다. 사용량을 다시 확인하거나 로그인 연결을 확인하세요.' };
  if (!account.identity?.trim()) return { kind: 'identity' as const, reason: '로그인 신원을 확인하지 못했습니다. 계정 정보를 다시 조회한 뒤 실행하세요.' };
  const reason = codexAccessBlockReason(account);
  if (reason) return { kind: 'access' as const, reason };
}

export function workStartReason(account: Account | undefined, cli?: Snapshot['cli']): string | undefined {
  return account ? workStartBlock(account, cli)?.reason : '계정을 먼저 추가하세요.';
}
