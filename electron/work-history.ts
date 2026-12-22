import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { UsageLedger, ledgerBusy } from './usage-ledger';
import type { Account, ManagedSession } from '../shared/types';

const IDLE_CLOSE_MS = 30_000;

export class WorkHistory {
  private cached?: { ledger: UsageLedger; dev: bigint; ino: bigint };
  private idleTimer?: NodeJS.Timeout;

  constructor(readonly directory: string) {}

  close() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    const current = this.cached;
    this.cached = undefined;
    if (current) {
      try {
        current.ledger.close();
      } catch {}
    }
  }

  private scheduleClose() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.close(), IDLE_CLOSE_MS);
    this.idleTimer.unref();
  }

  private acquire(timeout?: number): UsageLedger {
    const file = join(this.directory, 'usage.sqlite');
    const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (
      this.cached &&
      (this.cached.ledger.older || !stat || !stat.isFile() || stat.nlink !== 1n || stat.dev !== this.cached.dev || stat.ino !== this.cached.ino)
    ) {
      this.close();
    }
    if (!this.cached) {
      // An older ledger converts for minutes. Until then its changes wait in the journal.
      const ledger = new UsageLedger(this.directory, timeout, { deferMigration: true, keepVersion: true, synchronous: 'NORMAL' });
      try {
        const opened = lstatSync(file, { bigint: true });
        this.cached = { ledger, dev: opened.dev, ino: opened.ino };
      } catch (error) {
        try {
          ledger.close();
        } catch {}
        throw error;
      }
    }
    this.scheduleClose();
    return this.cached.ledger;
  }

  private use<T>(task: (ledger: UsageLedger) => T, timeout?: number): T {
    const ledger = this.acquire(timeout);
    try {
      const result = task(ledger);
      this.scheduleClose();
      return result;
    } catch (error) {
      this.close();
      throw error;
    }
  }

  start(session: ManagedSession, account: Account, settingsRevision: number) {
    return this.use(ledger => ledger.startManaged(session, account, settingsRevision), 0);
  }

  bind(id: string, nativeId: string) {
    this.use(ledger => ledger.bindManaged(id, nativeId), 0);
  }

  end(id: string, state: 'stopped' | 'interrupted' = 'stopped', at = Date.now()) {
    try {
      this.use(ledger => ledger.end(id, state, at), 0);
    } catch (error) {
      const sqlite = error as { code?: unknown; errcode?: unknown } | undefined;
      if (ledgerBusy(error) || (sqlite?.code === 'ERR_SQLITE_ERROR' && typeof sqlite.errcode === 'number')) {
        try {
          UsageLedger.deferEnd(this.directory, { id, state, at });
        } catch (fallbackError) {
          throw new AggregateError(
            [error, fallbackError],
            '작업 종료 이력을 저장하지 못했고 임시 저장에도 실패했습니다.',
          );
        }
      }
      throw error;
    }
  }
}
