import { noticeAccountName } from './account-label';
import { localizeMessageWithCatalog } from './localization-runtime';
import type { Account } from './types';

const guidance = '계정 상세에서 공통 파일 충돌을 확인', settingsGuidance = '공통 CLI 설정에서 사용할 값을 고르세요';

/**
 * The account whose shared file conflicts explain a failure. A saved work keeps only the error text, so the text starts
 * with the account name when that is not the account that failed.
 */
export function conflictAccount(message: string | undefined, accounts: Account[], failedId?: string) {
  const text = localizeMessageWithCatalog(message, 'ko'), failed = accounts.find(account => account.id === failedId);
  if (!failed || !text.includes(guidance)) return;
  return accounts.find(account => account.provider === failed.provider && text.startsWith(`${noticeAccountName(account, accounts)}: `)) ?? failed;
}

/** The app names the window that finds a conversation, so a failure can open it. */
export const findsConversation = (message: string | undefined) => localizeMessageWithCatalog(message, 'ko').includes('이전 대화 열기');

export const settingsDiffer = (message: string | undefined) => localizeMessageWithCatalog(message, 'ko').includes(settingsGuidance);
