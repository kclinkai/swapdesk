import { noticeAccountName } from '../shared/account-label';
import type { Account } from '../shared/types';
import { expiresWithinDay, resetCredits } from '../shared/reset-credits';

export type CreditReminder = {
  server: number;
  manual: number;
  single?: { accountName: string; title: string };
};

export class CreditReminders {
  private notified = new Map<string, number>();

  check(accounts: readonly Account[], now: number, show: (notice: CreditReminder, undelivered: () => void) => void) {
    const added: string[] = [];
    const next = new Map<string, number>();
    const notice: CreditReminder = { server: 0, manual: 0 };
    for (const account of accounts) {
      let serverConfirmed: boolean | undefined;
      for (const source of ['manual', 'server'] as const) {
        for (const credit of source === 'manual' ? account.manualCredits : account.usage.credits) {
          if (credit.source !== source || !expiresWithinDay(credit, now)) continue;
          const key = `${account.id}/${credit.source}/${credit.id}`;
          // A transient stale or pending readback must neither alert nor reset
          // a reminder we already delivered for this particular expiry.
          if (this.notified.get(key) !== credit.expiresAt && !next.has(key)) {
            if (source === 'server') {
              serverConfirmed ??= Boolean(resetCredits(account, now).serverCount);
              if (!serverConfirmed) continue;
            }
            notice[credit.source]++; added.push(key);
            notice.single = notice.server + notice.manual === 1 ? { accountName: noticeAccountName(account, accounts), title: credit.title } : undefined;
          }
          next.set(key, credit.expiresAt);
        }
      }
    }
    // The system can refuse a notification after show() returned.
    if (notice.server || notice.manual) show(notice, () => { for (const key of added) this.notified.delete(key); });
    this.notified = next;
  }
}
