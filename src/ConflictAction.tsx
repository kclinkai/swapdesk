import { createContext, useContext, type ReactNode } from 'react';
import { accountLabel } from '../shared/account-label';
import { conflictAccount, findsConversation, settingsDiffer } from '../shared/conflict-account';
import type { Account } from '../shared/types';
import { Button } from './Button';
import { t } from './i18n';

export const ConflictContext = createContext<{ accounts: Account[]; open: (accountId: string) => void; openSettings: () => void; openPast: (accountId?: string) => void } | null>(null);

export function ConflictAction({ message, accountId, children = null }: { message?: string; accountId?: string; children?: ReactNode }) {
  const context = useContext(ConflictContext);
  if (context && settingsDiffer(message)) return <Button type="button" small onClick={context.openSettings}>{t('설정에서 값 고르기')}</Button>;
  if (context && findsConversation(message)) return <Button type="button" small icon="chat" aria-haspopup="dialog" onClick={() => context.openPast(accountId)}>{t('이전 대화 열기')}</Button>;
  const account = context && conflictAccount(message, context.accounts, accountId);
  if (!account) return children;
  return <Button type="button" small onClick={() => context.open(account.id)}>{t('{0} 계정의 충돌 확인', [accountLabel(account, context.accounts)])}</Button>;
}
