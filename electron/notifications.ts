import { randomUUID } from 'node:crypto';
import type { AccountNotification, AppState } from '../shared/types';
import { codexAccessBlockReason } from '../shared/codex-access';

export function reconcileNotifications(state: AppState): AccountNotification[] {
  const previous = new Map((state.notifications ?? []).map(item => [`${item.accountId}:${item.kind}`, item]));
  const notifications: AccountNotification[] = [];
  for (const account of state.accounts) {
    const messages: Partial<Record<AccountNotification['kind'], string>> = {
      access: codexAccessBlockReason(account),
      auth: account.authError,
      usage: account.provider === 'claude' && !state.settings.claudeUsageEnabled ? undefined : account.usage.error,
      schedule: account.schedule.error,
    };
    const seen = new Set<string>();
    for (const kind of ['access', 'auth', 'usage', 'schedule'] as const) {
      const message = messages[kind];
      if (!message || seen.has(message)) continue;
      seen.add(message);
      const existing = previous.get(`${account.id}:${kind}`);
      notifications.push(existing?.message === message ? existing : {
        id: randomUUID(), accountId: account.id, kind, message, at: Date.now(), read: false, dismissed: false,
      });
    }
  }
  return notifications.sort((a, b) => b.at - a.at || a.id.localeCompare(b.id));
}
