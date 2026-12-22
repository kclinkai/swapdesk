import { serverUnreachable } from '../shared/operation-error';
import type { AccountNotification, Snapshot } from '../shared/types';

export type NotificationGroup = { key: string; cause?: 'connection' | 'cli'; items: AccountNotification[] };

/** One lost connection or missing CLI reaches every account, but the user has one thing to fix. */
export function groupNotifications(items: readonly AccountNotification[], { accounts, cli }: Pick<Snapshot, 'accounts' | 'cli'>): NotificationGroup[] {
  const providers = new Map(accounts.map(account => [account.id, account.provider]));
  const groups = new Map<string, NotificationGroup>();
  for (const item of items) {
    const provider = providers.get(item.accountId), status = provider && cli[provider];
    const cause = item.message === serverUnreachable ? 'connection'
      : status && !status.available && item.message === status.reason ? 'cli' : undefined;
    const key = cause === 'cli' ? `cli:${provider}` : cause ?? item.id;
    const group = groups.get(key);
    if (group) group.items.push(item); else groups.set(key, { key, cause, items: [item] });
  }
  return [...groups.values()];
}
