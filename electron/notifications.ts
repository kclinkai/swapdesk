import { randomUUID } from 'node:crypto';
import type { Account, AccountNotification, AppState } from '../shared/types';
import { codexAccessBlockReason } from '../shared/codex-access';
import { claudeUsageFailure } from '../shared/operation-error';
import { shownSchedule } from '../shared/schedule-change';

/** A start keeps its copy of a failed Claude check until it retries, but the account already shows the result of its last check. */
function scheduleMessage(account: Account) {
  const { usage } = account, schedule = shownSchedule(account);
  // Limits from running work hide that failure on the account, so only the start reports it.
  const shown = usage.error || usage.source !== 'claude-work';
  return shown && claudeUsageFailure(schedule.error) ? undefined : schedule.error;
}

export function reconcileNotifications(state: AppState): AccountNotification[] {
  const previous = new Map((state.notifications ?? []).map(item => [`${item.accountId}:${item.kind}`, item]));
  const notifications: AccountNotification[] = [];
  for (const account of state.accounts) {
    const messages: Partial<Record<AccountNotification['kind'], string>> = {
      access: codexAccessBlockReason(account),
      auth: account.authError,
      usage: account.usage.error,
      schedule: scheduleMessage(account),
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
