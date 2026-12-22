import { claudeUsageFailure, serverUnreachable } from '../shared/operation-error';
import type { AccountNotification, Snapshot } from '../shared/types';

export type NotificationGroup = { key: string; cause?: 'connection' | 'cli' | 'usage'; items: AccountNotification[] };

/** One lost connection or missing CLI reaches every account, but the user has one thing to fix. */
export function groupNotifications(items: readonly AccountNotification[], { accounts, cli }: Pick<Snapshot, 'accounts' | 'cli'>): NotificationGroup[] {
  const providers = new Map(accounts.map(account => [account.id, account.provider]));
  const groups = new Map<string, NotificationGroup>();
  const unanswered = (item: AccountNotification) => item.kind === 'usage' && claudeUsageFailure(item.message);
  // Every check asks all accounts, so failures that stand together come from the same round. One failure keeps its own reason.
  const together = items.some(unanswered) && items.filter(item => unanswered(item) || item.message === serverUnreachable).length > 1;
  for (const item of items) {
    const provider = providers.get(item.accountId), status = provider && cli[provider];
    const unreachable = item.message === serverUnreachable;
    const cause = together && (unreachable || unanswered(item)) ? 'usage' : unreachable ? 'connection'
      : status && !status.available && item.message === status.reason ? 'cli' : undefined;
    const key = cause === 'cli' ? `cli:${provider}` : cause ?? item.id;
    const group = groups.get(key);
    if (group) group.items.push(item); else groups.set(key, { key, cause, items: [item] });
  }
  return [...groups.values()];
}
