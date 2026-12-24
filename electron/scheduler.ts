import { isDeepStrictEqual } from 'node:util';
import type { Account, Activity, Schedule } from '../shared/types';
import { USAGE_CLOCK_SKEW, USAGE_MAX_AGE } from '../shared/usage-status';
import { assertSubscription, schedulingWindow, blockingWindows, scheduleReadback, resetNeeded, resetWithGrace, unopenedWindow, codexAccessBlockReason, unknownBeforeQuit } from './domain';
import { shortResetRefusal, unconfirmedStart, unreadStartReset } from '../shared/schedule-change';
import { safeError } from './runtime';
import type { Store } from './store';
import { StatePublicationError } from './state-file';
import { ProviderReadUnavailableError, ProviderSendNotStartedError } from './providers';

export interface ScheduleDriver { refresh(account: Account): Promise<void>; prepare?(account: Account): Promise<void>; send(account: Account, beforeSend: () => void): Promise<void> }
class QuotaWait extends Error {}
class ExpiredReadback extends ProviderReadUnavailableError {
  constructor() { super('최신 사용량을 확인할 수 없어 이번 개시 메시지는 보내지 않았습니다. 사용량을 새로고침한 뒤 다시 시도하세요.', true); }
}
/** The longest wait before a start that was not sent is tried again. */
const RETRY_MAX = 5 * 60_000;
const windowStillOpen = '서비스에서 이전 한도가 아직 리셋되지 않아 개시 메시지를 보내지 않았습니다. 리셋될 때까지 다시 확인합니다. 계속되면 시스템 설정에서 날짜와 시간을 확인하세요.';
const quotaResetWait = '소진된 한도의 리셋까지 자동 개시를 기다립니다.';
const unknownQuotaReset = '소진된 한도의 리셋 예약 시각을 확인하거나 표현할 수 없습니다. 사용량을 새로고침한 뒤 다시 확인합니다.';
const dueQuotaWait = '자동 개시 시각이 지났지만 소진된 다른 한도의 리셋 시각을 확인할 수 없습니다. 사용량을 새로고침하세요.';
function pendingQuotaReset(account: Account) {
  const { error, nextRunAt } = account.schedule;
  if (error !== quotaResetWait && error !== dueQuotaWait) return;
  const target = schedulingWindow(account);
  if (target?.usedPercent !== 0 || target.resetsAt === null) return;
  if (error === dueQuotaWait) return target.resetsAt;
  // A deadline before the target reset can belong to an already due, unused window.
  if (nextRunAt !== null && nextRunAt < target.resetsAt) return target.resetsAt;
}
function waitForQuota(account: Account, releases: (number | null)[], due: boolean) {
  const schedule = account.schedule, unknown = releases.some(reset => reset === null);
  schedule.nextRunAt = unknown ? null : Math.max(...releases as number[]);
  schedule.state = unknown ? 'waiting' : 'scheduled';
  schedule.error = !unknown ? quotaResetWait : due ? dueQuotaWait : unknownQuotaReset;
}
/** When the last reported reset allows the next start. An exhausted limit can have moved the reservation past that time. */
function reservedStart(account: Account, now: number) {
  const { error, nextRunAt } = account.schedule, reset = unopenedWindow(account) ? null : schedulingWindow(account)?.resetsAt;
  if (reset != null) return resetWithGrace(reset);
  return error === quotaResetWait || error === dueQuotaWait || codexAccessBlockReason(account) ? now : nextRunAt;
}
/** An unopened window has no reset of its own, so its start keeps the time from the reset before it. */
function reserveUnopened(account: Account, start: number, now: number) {
  // Waiting for an exhausted limit replaces that time, and its errors mean that the reset has passed. Until then the start keeps its time.
  const schedule = account.schedule, releases = start > now ? [] : blockingWindows(account, now).map(window => resetWithGrace(window.resetsAt));
  if (releases.length) return waitForQuota(account, [start, ...releases], true);
  schedule.nextRunAt = start; schedule.state = 'scheduled'; delete schedule.error;
}
export class Scheduler {
  private running = new Set<string>();
  private closing = false;
  private pending = new Set<Promise<unknown>>();
  private readRetries = new WeakMap<Account, number>();
  private drain?: Promise<void>;
  constructor(readonly store: Store, readonly driver: ScheduleDriver, readonly changed: () => void, readonly available: (id: string) => boolean = () => true) {}
  reconcileReadback(account: Account, now = Date.now(), previous = account) {
    const schedule = account.schedule, reserved = reservedStart(previous, now);
    // No start ran later than now. A clock that was ahead saved this time, and every reset until then would count as used.
    if (schedule.lastRunAt !== null && schedule.lastRunAt > now + USAGE_CLOCK_SKEW) schedule.lastRunAt = now;
    if (this.running.has(account.id)) return;
    if (shortResetRefusal(account)) {
      // Only the user settles a failed start or an unknown result.
      if (schedule.state === 'error' || schedule.state === 'uncertain') return;
      // Without a 5-hour limit there is no reset to wait for and no earlier start left to check.
      scheduleReadback(account, now);
      // One report can leave the limit out. The waiting reservation does nothing until a report has the limit again.
      if (schedule.enabled) schedule.nextRunAt = reserved;
      return;
    }
    if (!schedule.enabled) {
      // Before 0.3.38 a refused one-off start left its reason here, although nothing waits while starts are off.
      if (schedule.state === 'off' && (schedule.error === quotaResetWait || schedule.error === unknownQuotaReset)) delete schedule.error;
      return;
    }
    if (schedule.state === 'scheduled' && (schedule.nextRunAt ?? 0) > now) {
      // A scheduled error other than quota exhaustion reserves a pre-send retry.
      // Preserve its deadline across ordinary refreshes and application restarts, but not one that a corrected clock left far ahead.
      if (schedule.error && schedule.error !== quotaResetWait) { schedule.nextRunAt = Math.min(schedule.nextRunAt!, now + RETRY_MAX); return; }
    } else if (schedule.state !== 'waiting') return;
    if (reserved !== null && unopenedWindow(account) && !codexAccessBlockReason(account)) return reserveUnopened(account, reserved, now);
    const pending = pendingQuotaReset(previous);
    if (pending !== undefined && pending === pendingQuotaReset(account) && !codexAccessBlockReason(account)) {
      const releases = blockingWindows(account, now).map(window => resetWithGrace(window.resetsAt));
      // Missing limits remain in blockingWindows. Keep the previous deadline when
      // there is no longer a live limit to reconcile, including the reset grace.
      const floor = blockingWindows(previous, now).length ? now : schedule.nextRunAt;
      if (floor === null) return scheduleReadback(account, now);
      releases.push(floor);
      waitForQuota(account, releases, true);
      return;
    }
    scheduleReadback(account, now);
  }
  async tick(now?: number) {
    if (this.closing || !this.store.writable) return;
    const accounts = this.store.state.accounts;
    for (const account of accounts) {
      if (this.closing) return;
      if (accounts !== this.store.state.accounts && !this.store.state.accounts.includes(account)) continue;
      const current = now ?? Date.now();
      if (account.schedule.enabled && account.schedule.state === 'scheduled' && account.schedule.nextRunAt !== null && account.schedule.nextRunAt <= current && !this.running.has(account.id) && this.available(account.id)) await this.execute(account, false, current);
    }
  }
  execute(account: Account, manual: boolean, now = Date.now()) {
    if (this.closing) return Promise.reject(new Error('앱이 종료 중입니다. 자동 개시를 시작할 수 없습니다.'));
    const pending = this.performExecute(account, manual, now); this.pending.add(pending);
    void pending.then(() => this.pending.delete(pending), () => this.pending.delete(pending)); return pending;
  }
  private assertOpen() { if (this.closing) throw new Error('앱이 종료 중입니다. 자동 개시를 중단했습니다.'); }
  private async performExecute(account: Account, manual: boolean, now: number) {
    this.store.assertWritable();
    if (this.running.has(account.id)) throw new Error('이 계정의 자동 개시가 이미 실행 중입니다.');
    this.running.add(account.id);
    let attempted = false;
    let markerPending = false;
    let markerCommitted = false;
    let outcomeSaved = false;
    let completed = false;
    let lastRunAt = account.schedule.lastRunAt;
    let pendingSchedule: Schedule | undefined;
    const original = { ...account.schedule };
    let beforeSend = original;
    const commitSchedule = (next: Schedule, log?: { title: string; level: Activity['level']; detail?: string }) => {
      pendingSchedule = next;
      const activities = log && this.store.writable ? this.store.activity(log.title, log.level, account.id, log.detail) : this.store.state.activities;
      try { this.store.commitAccount(account, { ...account, schedule: next }, activities); }
      catch (error) {
        // The message may have been sent. Until its result is saved, the old reservation must not stay due.
        if (attempted && account.schedule.state === 'running') account.schedule = {
          ...next, enabled: false, nextRunAt: null, state: 'uncertain',
          error: next.state === 'uncertain' ? `${next.error} (${safeError(error)})`
            : `메시지는 전송됐지만 결과를 저장하지 못해 자동 개시를 껐습니다. 사용량을 확인하고 다시 켜세요. (${safeError(error)})`,
        };
        throw error;
      }
      pendingSchedule = undefined;
      outcomeSaved = true;
    };
    try {
      this.assertOpen();
      assertSubscription(account);
      const previous = schedulingWindow(account);
      const pending = manual ? pendingQuotaReset(account) : undefined, reserved = reservedStart(account, now);
      const windowId = manual ? `manual:${now}` : `${previous?.key ?? 'initial'}:${account.schedule.nextRunAt}`;
      if (!manual && windowId === account.schedule.lastWindow) { outcomeSaved = true; completed = true; return; }
      const startedAt = Date.now();
      await this.driver.refresh(account);
      this.assertOpen();
      const denied = codexAccessBlockReason(account);
      if (denied) {
        this.readRetries.delete(account);
        if (manual && original.state === 'uncertain') throw new QuotaWait(denied);
        const next: Schedule = { ...account.schedule, nextRunAt: null, state: account.schedule.enabled ? 'waiting' : 'off', error: denied };
        if (manual) { commitSchedule(next); throw new QuotaWait(denied); }
        commitSchedule(next, { title: '서비스의 사용 허용 확인을 기다립니다.', level: 'info' });
        completed = true; return;
      }
      const refused = manual && shortResetRefusal(account);
      if (refused) throw new QuotaWait(refused);
      const current = schedulingWindow(account);
      if (!manual && !unopenedWindow(account) && resetWithGrace(current?.resetsAt ?? null) === null) {
        this.readRetries.delete(account);
        const next: Schedule = { ...account.schedule, state: 'waiting' }, error = resetNeeded(account);
        if (error) { next.nextRunAt = null; next.error = error; } else delete next.error;
        commitSchedule(next, { title: '한도 리셋까지 자동 개시를 기다립니다.', level: 'info' });
        completed = true; return;
      }
      const exhausted = blockingWindows(account, now);
      if (exhausted.length) {
        this.readRetries.delete(account);
        // No automatic start waits for the reset, so nothing about this refusal is saved.
        if (!original.enabled) throw new QuotaWait('소진된 한도가 있어 메시지를 보내지 않았습니다. 한도가 리셋된 뒤 다시 시도하세요.');
        const resets = exhausted.map(w => resetWithGrace(w.resetsAt));
        // A refused one-off request must not turn a secondary reset into an early automatic kickoff.
        const due = !manual || original.nextRunAt !== null && original.nextRunAt <= now
          || pending !== undefined && pending === pendingQuotaReset(account);
        if (!due) resets.push(resetWithGrace(current?.resetsAt ?? null));
        const candidate: Account = { ...account, schedule: { ...account.schedule } };
        if (reserved !== null && unopenedWindow(account)) reserveUnopened(candidate, reserved, now);
        else waitForQuota(candidate, resets, due && current?.usedPercent === 0 && current.resetsAt !== null && current.resetsAt > now);
        const refusal = candidate.schedule.error ?? quotaResetWait;
        if (manual) { commitSchedule(candidate.schedule); throw new QuotaWait(refusal); }
        commitSchedule(candidate.schedule, { title: '한도 리셋까지 자동 개시를 기다립니다.', level: 'info' });
        completed = true; return;
      }
      // Claude names a reset only while a window runs. Codex can name one for a weekly window without any use, which still needs its message.
      if (!manual && current?.resetsAt && current.resetsAt > now && (account.provider === 'claude' || current.usedPercent > 0)) {
        this.readRetries.delete(account);
        const candidate: Account = { ...account, schedule: { ...account.schedule } };
        scheduleReadback(candidate, now);
        commitSchedule(candidate.schedule, { title: '일반 작업으로 새 구간이 시작되어 자동 개시를 건너뛰었습니다.', level: 'info' });
        completed = true; return;
      }
      // The report still names a reset that has passed here. The clock is ahead or the report is late, and a message would go to the open window.
      // One start message can leave that window at 0%. After a reset, Claude names no reset and Codex names one a week away.
      const open = [current, ...blockingWindows(account, 0)].some(window => window?.resetsAt != null && window.resetsAt <= now && account.usage.windows.includes(window));
      if (!manual && open) throw new ProviderReadUnavailableError(windowStillOpen, true);
      const readAt = account.usage.updatedAt ?? Date.now(), resetAt = current?.resetsAt;
      const needsReadback = (at: number) => at < Math.max(startedAt, readAt) || at - readAt > USAGE_MAX_AGE
        || resetAt != null && resetAt > readAt && resetAt <= at;
      await this.driver.prepare?.(account);
      this.assertOpen();
      let sentAt = Date.now();
      if (needsReadback(sentAt)) {
        if (manual) throw new ExpiredReadback();
        outcomeSaved = true; completed = true; return;
      }
      beforeSend = { ...account.schedule };
      const runningSchedule: Schedule = { ...account.schedule, state: 'running', lastWindow: windowId }; delete runningSchedule.error;
      markerPending = true; this.store.commitAccount(account, { ...account, schedule: runningSchedule }); markerPending = false; markerCommitted = true;
      this.changed(); this.assertOpen(); this.store.assertWritable(); attempted = true;
      await this.driver.send(account, () => {
        sentAt = Date.now();
        if (needsReadback(sentAt)) throw new ExpiredReadback();
      });
      this.readRetries.delete(account);
      // A manual send after a clock rollback must not make an older reset eligible again.
      lastRunAt = Math.max(account.schedule.lastRunAt ?? sentAt, sentAt, Date.now());
      this.assertOpen();
      let readBack = false;
      try { await this.driver.refresh(account); readBack = true; } catch { /* Sending succeeded; a missing readback must not cause a second send. */ }
      const confirmedAt = Date.now();
      const confirmedCandidate: Account = { ...account, schedule: { ...account.schedule, lastRunAt } };
      const reset = schedulingWindow(confirmedCandidate)?.resetsAt;
      const confirmed = readBack && typeof reset === 'number' && Number.isFinite(reset) && reset > confirmedAt;
      if (confirmed) {
        scheduleReadback(confirmedCandidate, confirmedAt, true);
        commitSchedule(confirmedCandidate.schedule, { title: '자동 개시 메시지를 보냈습니다.', level: 'success' });
      } else {
        const uncertain: Schedule = {
          ...account.schedule,
          lastRunAt,
          nextRunAt: null,
          enabled: false,
          state: 'uncertain',
          error: '메시지는 전송됐지만 다음 리셋 시각을 확인하지 못했습니다. 사용량을 확인하고 다시 켜세요.',
        };
        commitSchedule(uncertain, { title: unreadStartReset, level: 'info' });
      }
      completed = true;
    } catch (error) {
      let restoredFromMarker = false;
      if (attempted && error instanceof ProviderSendNotStartedError) {
        attempted = false;
        restoredFromMarker = true;
        // After sleep or a clock adjustment the original reservation may already be due.
        if (!manual && error.cause instanceof ExpiredReadback) {
          commitSchedule({ ...beforeSend });
          completed = true;
          return;
        }
      }
      const base = restoredFromMarker || (!attempted && markerCommitted) ? beforeSend : account.schedule;
      const restoreReservation = manual && (original.state === 'uncertain' || error instanceof ProviderReadUnavailableError && error.retryable);
      const saveCaught = (next: Schedule, log?: { title: string; level: Activity['level']; detail?: string }) => {
        if (!manual) { commitSchedule(next, log); return; }
        try { commitSchedule(next, log); } catch { /* Preserve the primary manual execution error if persisting fails. */ }
      };
      if (!attempted && restoreReservation) {
        const restored: Schedule = { ...original };
        if (markerCommitted || !isDeepStrictEqual(account.schedule, restored)) saveCaught(restored);
        else outcomeSaved = true;
      } else if (markerPending && error instanceof StatePublicationError && error.publication === 'published-verified') {
        const next: Schedule = {
          ...account.schedule,
          enabled: false,
          nextRunAt: null,
          state: 'uncertain',
          error: '전송 전 기록은 저장됐지만 후속 처리를 완료하지 못해 메시지를 보내지 않았습니다. 사용량을 확인하고 다시 켜세요.',
        };
        saveCaught(next);
      } else if (!attempted && this.closing) {
        // No send was attempted. Keep the persisted reservation for the next launch.
        if (markerCommitted) saveCaught({ ...beforeSend });
        else outcomeSaved = true;
      } else if (!attempted && error instanceof ProviderReadUnavailableError && error.retryable) {
        const count = (this.readRetries.get(account) ?? 0) + 1;
        this.readRetries.set(account, Math.min(count, 7));
        const next: Schedule = {
          ...base,
          state: base.enabled ? 'scheduled' : 'off',
          nextRunAt: base.enabled ? Math.min(8_640_000_000_000_000, Math.max(now, Date.now()) + Math.min(RETRY_MAX, 5000 * 2 ** Math.min(count - 1, 6))) : null,
          error: safeError(error),
        };
        // The same reason on every retry says nothing new.
        saveCaught(next, next.error === original.error ? undefined : { title: '서비스 조회를 다시 확인한 뒤 자동 개시를 재시도합니다.', level: 'info', detail: next.error });
      } else if (!(error instanceof QuotaWait) && !(error instanceof StatePublicationError)) {
        const next: Schedule = {
          ...base,
          ...(attempted ? { lastRunAt } : {}),
          state: attempted ? 'uncertain' : 'error',
          enabled: false,
          nextRunAt: null,
          error: attempted && this.closing ? unknownBeforeQuit : safeError(error),
        };
        saveCaught(next, { title: attempted ? unconfirmedStart : '자동 개시를 실행하지 못했습니다.', level: 'error', detail: next.error });
      }
      if (manual) throw error;
      completed = true;
    } finally {
      this.running.delete(account.id);
      // Only run a fallback save when an automatic run caught a publication error
      // without throwing; never double-save or mask an error thrown from try/catch.
      if (completed && !outcomeSaved && this.store.writable) {
        if (pendingSchedule) this.store.commitAccount(account, { ...account, schedule: pendingSchedule });
        else this.store.save();
      }
      this.changed();
    }
  }
  isRunning(id: string) { return this.running.has(id); }
  beginClosing() { this.closing = true; }
  shutdown(): Promise<void> {
    if (this.drain) return this.drain;
    this.beginClosing(); this.drain = Promise.allSettled(this.pending).then(() => {}); return this.drain;
  }
}
