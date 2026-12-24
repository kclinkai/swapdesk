import { randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { aborted, isDeepStrictEqual } from 'node:util';
import type { Account } from '../shared/types';
import type {
  CodexRule, StorageCommand, StorageLocation, StorageOutcome, StorageProgress,
  StorageReason, StorageReview, StorageScan,
} from '../shared/codex-storage';
import { storageClockAhead } from '../shared/codex-storage-helpers';
import { OperationError } from '../shared/operation-error';
import { USAGE_MAX_AGE } from '../shared/usage-status';
import { failureDetail } from './operation-error';
import type { ChildScope } from './runtime';
import { directoryIdentity, verifyDirectory } from './file-publication';
import { volumeAddon } from './native-volume';
import { codexRemovalGuard, openCodexRemoval, sameCodexFile } from './codex-disk';
import { readStorageAges, readStorageDisk } from './codex-storage-read';
import { connectStorage, type StorageConnection } from './codex-storage-client';
import { readStorageIndex, verifyStorageThread, type CodexStorageIndex } from './codex-storage-index';
import { catalogue, day, excluded, incomplete, storageDirectories, type Catalogue, type StorageAccounts } from './codex-storage-list';
import { openStorageGuard, readStorageGuards } from './codex-storage-guard-io';
import { storageRoots, type CodexRoot } from './codex-storage-roots';
import type { RetainedCodexWorkspace } from './shared-workspace';
import { CodexStoragePolicy, StorageSpaceError } from './codex-storage-policy';
import { beginCodexRemoval } from './codex-storage-lock';
import { storageExternal } from './codex-storage-external';
import { StatePublicationError } from './state-file';

type Host = {
  home: string; environment?: string; dataDirectory: string; scope: ChildScope;
  access(): (account: Account) => Account;
  retained(): RetainedCodexWorkspace | undefined;
  context(): StorageAccounts;
  pendingLedger(): Promise<void> | undefined;
  ready(): Promise<void>;
  assertIdle(): void;
  forget(ids: string[]): void;
  deleted(count: number, automatic: boolean, path: string): void;
  report(error?: unknown): void;
};
type Selection = Map<string, string>;
type Checks = {
  client: StorageConnection;
  protect: ReturnType<typeof openStorageGuard>;
  external: Awaited<ReturnType<typeof storageExternal>>;
};
type AgeLimit = { asOf: number; cutoff: number };
type Approval = {
  ticket: string; expires: number; deadline: number; limit: AgeLimit; mode: 'selected' | 'period'; items: Selection;
};
const stale = () => new OperationError('conflict', '대화 목록이 변경되었습니다. 다시 조회하고 삭제 대상을 확인하세요.', true);
const busy = () => new OperationError('conflict', '대화 저장 공간을 확인하고 있습니다. 완료 후 다시 시도하세요.', true);
const totals = () => ({ deleted: 0, skipped: 0, bytes: 0, allocatedBytes: 0 });
function due(rule: CodexRule, now: number) {
  if (!rule.days || rule.last?.status === 'uncertain' || rule.last?.status === 'paused') return Infinity;
  const at = rule.last ? rule.last.at + day : rule.enabledAt!;
  // No check is planned more than a day ahead. This time was saved while the clock was ahead, so it would hold cleanup back until then.
  return at > now + 2 * day ? now : at;
}
/** A deletion is final, so the date of this Mac needs evidence before it decides which conversations are old. */
function clockIssue(rule: CodexRule, accounts: readonly Account[], now: number): StorageLocation['clockIssue'] {
  const resets = accounts.flatMap(({ usage }) => usage.updatedAt !== null && Math.abs(now - usage.updatedAt) <= USAGE_MAX_AGE
    ? usage.windows.flatMap(window => window.resetsAt ?? []) : []);
  // A provider reports resets that are still to come. One that has long passed here was read with a clock that is ahead.
  if (resets.some(reset => reset < now - day)) return 'ahead';
  // The Mac was off or its clock moved. Without a report nothing tells these apart.
  return !resets.length && now - (rule.last?.at ?? rule.enabledAt!) > 2 * day ? 'unconfirmed' : undefined;
}
function matches(a: CodexRoot, b: CodexRoot) {
  return a.location.id === b.location.id && a.location.manualOnly === b.location.manualOnly && a.location.rule?.revision === b.location.rule?.revision &&
    a.unverifiedProfiles === b.unverifiedProfiles && isDeepStrictEqual(a.origins, b.origins) && isDeepStrictEqual(a.root, b.root) &&
    isDeepStrictEqual(a.knownProfilesAtDefault, b.knownProfilesAtDefault) &&
    isDeepStrictEqual(a.profiles, b.profiles) && isDeepStrictEqual(a.pins, b.pins);
}

function peers(source: CodexRoot) {
  return source.origins?.filter(item => item !== source.root).map(item => {
    if (!item) throw stale();
    return item;
  });
}

export class CodexStorage {
  private policy: CodexStoragePolicy;
  private spaceErrors = new Map<string, { revision: string; stage: 'before' | 'after' }>();
  private opened?: Catalogue;
  private view?: string;
  private expiry?: NodeJS.Timeout;
  private approval?: Approval;
  private active?: AbortController;
  private progress: StorageProgress = { phase: 'idle', total: 0, processed: 0 };
  private next = 0;
  private plannedAt = 0;
  private writing = false;
  private pauseAutomatic = false;
  private completedAutomatic?: { operation: string; location: StorageLocation; last: NonNullable<CodexRule['last']> };
  private automatic?: Promise<void>;
  constructor(private host: Host) {
    this.policy = new CodexStoragePolicy(host.dataDirectory);
  }
  get deleting() { return this.writing; }
  get due() {
    const now = Date.now();
    // A clock that went back leaves the planned time too far ahead.
    return !this.view && !this.opened && !this.active && (this.next <= now || now < this.plannedAt);
  }
  private roots() {
    const roots = storageRoots(this.host.home, this.host.environment, this.host.context().state.accounts,
      this.host.access(), this.policy.all(), this.host.retained);
    // A failed receipt cannot describe itself on disk. Only annotate its unchanged rule.
    for (const [id, failure] of this.spaceErrors) {
      const location = roots.get(id)?.location;
      if (location?.rule?.revision === failure.revision) location.receiptSpaceError = failure.stage;
      else this.spaceErrors.delete(id);
    }
    const now = Date.now(), { accounts } = this.host.context().state;
    for (const { location } of roots.values())
      if (location.rule && due(location.rule, now) <= now) location.clockIssue = clockIssue(location.rule, accounts, now);
    return roots;
  }
  private source(id: string) {
    const source = this.roots().get(id);
    if (!source) throw stale();
    return source;
  }
  private locations(roots = this.roots()) { return { locations: [...roots.values()].map(item => item.location) }; }
  // Replacing the catalogue or finishing a manual deletion does not close the dialog.
  private dismiss() {
    this.view = undefined;
    this.release();
  }
  private release() {
    if (!this.view) {
      clearTimeout(this.expiry);
      this.expiry = undefined;
    }
    this.completedAutomatic = undefined;
    this.opened = undefined;
    this.approval = undefined;
  }
  private retain() {
    clearTimeout(this.expiry);
    this.expiry = setTimeout(() => this.dismiss(), 30 * 60_000);
    this.expiry.unref();
  }
  private current(id: string) {
    const saved = this.opened;
    if (!saved || saved.scan.scan !== id || !matches(saved.source, this.source(saved.source.location.id))) throw stale();
    this.retain();
    return saved;
  }
  close() {
    this.active?.abort();
    this.dismiss();
  }
  private async exclusive<T>(run: (signal: AbortSignal) => Promise<T>, automatic = false) {
    if (this.active) throw busy();
    const request = this.active = new AbortController();
    this.progress = { phase: 'scanning', operation: randomUUID(), automatic, total: 0, processed: 0 };
    try { return await run(request.signal); }
    finally {
      this.progress = { phase: 'idle', total: 0, processed: 0 };
      this.pauseAutomatic = false;
      this.active = undefined;
    }
  }
  async command(command: StorageCommand) {
    switch (command.type) {
      case 'codexStorage.progress': return { ...this.progress };
      case 'codexStorage.cancel':
        if (this.progress.operation === command.operation) {
          if (this.progress.automatic) this.pauseAutomatic = true;
          this.active?.abort();
        } else if (this.completedAutomatic?.operation === command.operation) {
          // The button stays visible until the next progress poll. Checkpoint
          // only this view's completed rule, guarded by its exact revision.
          const { location, last } = this.completedAutomatic;
          this.policy.checkpoint(location, { ...last, status: 'paused' });
          this.completedAutomatic = undefined;
        }
        return null;
      case 'codexStorage.touch': {
        if (command.view && this.view !== command.view) return false;
        // A long scan or deletion may have consumed the catalogue already.
        const current = !command.scan || this.opened?.scan.scan === command.scan;
        if (command.view || current) this.retain();
        return current;
      }
      case 'codexStorage.release':
        if (command.view && this.view === command.view) this.dismiss();
        if (command.scan && this.opened?.scan.scan === command.scan) this.release();
        return null;
      case 'codexStorage.locations': {
        const list = this.locations();
        if (!command.open) return list;
        this.release();
        this.view = randomUUID();
        this.retain();
        return { ...list, view: this.view };
      }
      case 'codexStorage.policy':
      case 'codexStorage.keep': return this.change(command);
      case 'codexStorage.scan':
        return this.exclusive(async signal => {
          this.release();
          return this.inspect(this.source(command.location), signal, async saved => {
            this.opened = saved;
            this.retain();
            return saved.scan;
          });
        });
      case 'codexStorage.review':
        return this.exclusive(signal => this.review(command, signal));
      case 'codexStorage.delete':
        return this.exclusive(async signal => {
          const approval = this.approval, saved = this.opened;
          this.approval = undefined;
          if (!approval || approval.ticket !== command.ticket || !saved ||
              approval.expires <= Date.now() || approval.deadline <= performance.now()) throw stale();
          this.release();
          const source = this.source(saved.source.location.id);
          if (!matches(saved.source, source)) throw stale();
          return this.inspect(source, signal, (fresh, checks) =>
            this.apply(fresh, checks, approval.items, approval.limit, approval.mode, signal));
        });
    }
  }
  private change(command: Extract<StorageCommand, { type: 'codexStorage.keep' | 'codexStorage.policy' }>) {
    if (this.active) throw busy();
    this.approval = undefined;
    const keep = command.type === 'codexStorage.keep';
    const location = keep ? this.current(command.scan).scan.location : this.source(command.location).location;
    if (keep) {
      const saved = this.opened!;
      if (command.keys.some(key => {
        const item = saved.items.get(key);
        return !item || item.row.pinLocked;
      })) throw stale();
      this.host.assertIdle();
      this.policy.keep(location, command.expected, command.keys, command.keep, saved.source.pins);
    } else {
      if (command.days !== null) {
        this.host.assertIdle();
        const saved = this.opened;
        if (location.manualOnly || !saved || saved.scan.issue || !saved.source.root ||
            saved.scan.location.id !== location.id || !matches(saved.source, this.source(location.id))) throw stale();
      }
      try { this.policy.configure(location, command.expected, command.days); }
      catch (error) {
        // A directory sync warning can follow a verified change to the schedule.
        if (error instanceof StatePublicationError && error.publication === 'published-verified') this.next = 0;
        throw error;
      }
    }
    this.next = 0;
    const roots = this.roots();
    const current = roots.get(location.id);
    if (this.opened?.scan.location.id === location.id && current) {
      this.opened.scan.location = this.opened.source.location = current.location;
      this.opened.source.pins = current.pins;
      for (const row of this.opened.scan.rows) if (!row.pinLocked) row.kept = current.pins.has(row.key);
      this.retain();
    }
    return this.locations(roots);
  }
  private async inspect<T>(source: CodexRoot, signal: AbortSignal,
    use: (snapshot: Catalogue, checks: Checks | undefined) => Promise<T>,
    automatic?: { cutoff: number; noCandidates(): T }) {
    const { root } = source;
    if (!root) throw stale();
    await this.host.ready();
    signal.throwIfAborted();
    this.progress.scanStep = 'files';
    const disk = await readStorageDisk(root, signal);
    this.progress.filesFound = disk.files.length;
    let client: StorageConnection | undefined, index: CodexStorageIndex | undefined;
    let protect: ReturnType<typeof openStorageGuard> | undefined;
    let terminal: Checks['external'] | undefined;
    let issue: StorageScan['issue'], failure: unknown;
    try {
      if (incomplete(disk) || source.unverifiedProfiles || source.origins?.includes(undefined)) issue = 'incomplete';
      // The index can only raise the catalogue timestamp. The final cutoff
      // can only move earlier if the clock changes during the scan.
      else if (automatic && disk.files.every(file =>
        !file.issue && Math.max(file.modifiedAt, file.createdAt ?? 0) > automatic.cutoff)) {
        signal.throwIfAborted();
        if (!matches(source, this.source(source.location.id))) throw stale();
        this.policy.guard(source.location, source.pins);
        return automatic.noCandidates();
      } else {
        try {
          this.progress.scanStep = 'connect';
          const connection = await connectStorage(this.host.home, () => this.host.context().state.settings, this.host.scope, root, signal);
          if (typeof connection === 'string') issue = connection;
          else {
            client = connection;
            this.progress.scanStep = 'index';
            index = await readStorageIndex(client.rpc, signal);
          }
        } catch (error) { issue = client ? 'index' : 'connect'; failure = error; }
      }
      signal.throwIfAborted();
      this.progress.scanStep = 'references';
      let checks: Checks | undefined;
      if (client && index) {
        // Reclaiming the default workspace replaces its registration, but a
        // running picker or --last still carries the previous ID in the ledger.
        const profiles = { has: (id: string) => source.profiles.has(id) || source.knownProfilesAtDefault?.has(id) === false };
        // Startup reserves an empty ledger before the worker commits its schema.
        // Never start a migration here. The reader must verify the file even on failure.
        const migration = this.host.pendingLedger();
        if (migration) {
          await Promise.race([migration.catch(() => {}), aborted(signal, migration)]);
          signal.throwIfAborted();
        }
        const external = terminal = await storageExternal(this.host.dataDirectory, this.host.scope, profiles);
        protect = openStorageGuard(storageDirectories(source), signal, undefined, peers(source));
        checks = { client, protect, external };
      }
      if (!matches(source, this.source(source.location.id))) throw stale();
      const saved = await catalogue(source, disk, index, issue, this.host.context(), signal, checks?.external.held, protect);
      signal.throwIfAborted();
      const detail = failure === undefined ? protect?.detail() : failureDetail(failure);
      if (detail) saved.scan.detail = detail;
      this.host.report(detail ? new Error(detail) : undefined);
      return await use(saved, checks);
    } finally {
      try { terminal?.close(); } finally { await Promise.all([client?.close(), protect?.close()]); }
    }
  }
  private async review(command: Extract<StorageCommand, { type: 'codexStorage.review' }>, signal: AbortSignal) {
    this.approval = undefined;
    const saved = this.current(command.scan), root = saved.source.root;
    if (saved.scan.issue || !root) throw stale();
    this.host.assertIdle();
    const asOf = Math.min(saved.scan.checkedAt, Date.now());
    const cutoff = asOf - (command.days ?? 0) * day;
    const approved: Selection = new Map();
    const review: StorageReview = { ticket: randomUUID(), expiresAt: 0, keys: [], skipped: [], bytes: 0, allocatedBytes: 0 };
    const progress = this.progress = { ...this.progress, phase: 'checking', total: command.keys.length, processed: 0 };
    const files = command.keys.map(key => {
      const item = saved.items.get(key);
      if (!item) throw stale();
      return item.file;
    });
    const guard = await readStorageGuards(storageDirectories(saved.source), files, signal, undefined, peers(saved.source));
    const period = command.days !== undefined;
    const ages = period ? await readStorageAges(root, files.filter((file, i) =>
      !guard.has(file.relative) && !excluded(saved.items.get(command.keys[i]), cutoff)), cutoff, signal) : undefined;
    for (const key of command.keys) {
      signal.throwIfAborted();
      const item = saved.items.get(key);
      if (!item) throw stale();
      let reason = excluded(item, cutoff) ?? guard.get(item.file.relative) ?? ages?.get(item.file);
      if (!reason && !await sameCodexFile(root, item.file)) reason = 'changed';
      if (reason) review.skipped.push({ key, reason });
      else {
        approved.set(key, item.stamp);
        review.keys.push(key);
        review.bytes += item.row.bytes;
        review.allocatedBytes += item.row.allocatedBytes;
      }
      if (++progress.processed % 32 === 0) await new Promise<void>(resolve => setImmediate(resolve));
    }
    signal.throwIfAborted();
    this.current(command.scan);
    review.expiresAt = Date.now() + 120_000;
    if (approved.size) this.approval = {
      ticket: review.ticket, expires: review.expiresAt, deadline: performance.now() + 120_000,
      limit: { asOf, cutoff }, mode: period ? 'period' : 'selected', items: approved,
    };
    return review;
  }
  private async apply(saved: Catalogue, checks: Checks | undefined, selected: Selection,
    { asOf, cutoff }: AgeLimit, mode: Approval['mode'] | 'automatic', signal: AbortSignal, unverified = 0) {
    const automatic = mode === 'automatic';
    const { source, scan } = saved, { root, location } = source;
    const client = checks?.client;
    const previous = location.rule?.last;
    const result: StorageOutcome = { ...totals(), skipped: unverified, deletedKeys: [], omitted: [], at: Date.now(), status: 'done' };
    const progress = this.progress = { operation: this.progress.operation, location: this.progress.location,
      automatic, phase: 'deleting', total: selected.size, processed: 0 };
    const skip = (key: string, reason: StorageReason) => {
      result.omitted.push({ key, reason });
      result.skipped++;
    };
    const uncertain = () => this.policy.checkpoint(location, {
      at: Date.now(), status: 'uncertain', deleted: result.deleted, skipped: result.skipped, bytes: result.bytes,
      allocatedBytes: result.allocatedBytes,
    });
    let stop: StorageReason | undefined, started = false;
    if (scan.issue || !root || !client) stop = 'unavailable';
    const disk = codexRemovalGuard(saved.disk);
    let verifyPolicy = this.policy.guard(location, source.pins);
    const remaining = new Map(selected);
    const protect = checks?.protect;
    try {
      for (const [key, stamp] of selected) {
        if (signal.aborted || stop || !checks || !client || !root || !protect) break;
        let sent = false, acknowledged = false;
        let retained: ReturnType<typeof openCodexRemoval>;
        try {
          const item = saved.items.get(key);
          const excludedReason = excluded(item, Math.min(cutoff, Date.now()), stamp);
          if (!item?.thread || excludedReason) { skip(key, excludedReason ?? 'changed'); continue; }
          const { file, thread } = item;
          const path = join(root.path, file.relative);
          const verified = await verifyStorageThread(client.rpc, thread, signal, mode === 'selected' ? undefined : cutoff);
          if (verified !== true) { skip(key, verified); continue; }
          // A direct CLI reader can open the rollout during the server round trips.
          signal.throwIfAborted();
          const opened = await volumeAddon()?.rolloutUse?.(path, file.dev, file.ino);
          if (opened !== 'idle' && opened !== 'user-idle') { skip(key, opened === 'active' ? 'active' : 'unavailable'); continue; }
          if (!started) {
            if (!matches(source, this.source(location.id))) throw stale();
            this.host.assertIdle();
            if (this.host.context().epoch !== saved.epoch) throw stale();
            this.writing = true;
            if (location.rule?.days && !automatic) {
              uncertain();
              verifyPolicy = this.policy.guard(location, source.pins);
            }
            started = true;
          }
          const parent = directoryIdentity(dirname(path));
          await checks.external.refresh();
          const active = checks.external.held(thread.id, thread.cwd);
          if (active) { skip(key, active); continue; }
          const [held, unchanged] = await Promise.all([
            protect.check(thread.id, file.relative), disk.sameFiles(root, signal),
          ]);
          if (!unchanged || !await disk.sameFolders(root, signal)) {
            skip(key, 'changed');
            stop = 'unattempted';
            continue;
          }
          if (held) {
            skip(key, held);
            // A lost peer snapshot persists for the rest of this pass.
            if (protect.invalidated()) stop = 'unattempted';
            continue;
          }
          // A reader can arrive during the reference scan without changing any bytes.
          signal.throwIfAborted();
          const current = await volumeAddon()?.rolloutUse?.(path, file.dev, file.ino);
          if (current !== opened) { skip(key, current === 'active' ? 'active' : 'unavailable'); continue; }
          // Same-user enumeration can take long enough for folder membership to change.
          if (current === 'user-idle' && !await disk.sameFolders(root, signal)) {
            skip(key, 'changed');
            stop = 'unattempted';
            continue;
          }
          if (!await sameCodexFile(root, file)) { skip(key, 'changed'); continue; }
          verifyPolicy();
          this.host.assertIdle();
          if (!client.current()) throw stale();
          signal.throwIfAborted();
          if (location.manualOnly && !matches(source, this.source(location.id))) throw stale();
          // A new terminal can publish admission during any of the async checks.
          // Hold only this request, then let the next launch take priority.
          const release = beginCodexRemoval(this.host.dataDirectory);
          if (!release) { skip(key, 'unavailable'); stop = 'unattempted'; continue; }
          try {
            if (!checks.external.current()) { skip(key, 'terminal-check'); continue; }
            // A clock correction can move the cutoff earlier than the worker's proof.
            if (mode !== 'selected' && Date.now() < asOf) { skip(key, 'changed'); continue; }
            retained = openCodexRemoval(root, parent, file);
            if (!retained) { skip(key, 'changed'); continue; }
            sent = true;
            acknowledged = await client.remove(thread.id).catch(() => false);
            if (!acknowledged) await client.close().catch(() => {});
          } finally { release(); }
          verifyDirectory(root);
          verifyDirectory(parent);
          if (lstatSync(path, { throwIfNoEntry: false })) throw stale();
          const after = await protect.afterRemoval(file, disk.changedAfterRemoval(root, file)).catch(() => 'incomplete' as const);
          const outcome = retained.finish(after === 'dependent' || after === 'recovery');
          if (outcome === 'restored') {
            stop = 'uncertain';
            skip(key, 'restored');
            continue;
          }
          if (!acknowledged || client.unexpectedDeletion || after || outcome !== 'removed' || lstatSync(path, { throwIfNoEntry: false })) throw stale();
          result.deletedKeys.push(key);
          result.deleted++;
          result.bytes += file.bytes;
          result.allocatedBytes += file.allocatedBytes;
          // Publish each confirmed file's listings before another RPC can stall
          // or the app can exit. A listing failure must stop the rest of the batch.
          if (item.sessions.length) {
            try { this.host.forget(item.sessions); }
            catch { stop = 'uncertain'; }
          }
          // An admitted launcher may have timed out and released its record
          // during the RPC. Preserve the next file even if no launcher remains.
          if (!stop && remaining.size > 1 && !signal.aborted && !checks.external.admissionsCurrent()) stop = 'unattempted';
        } catch (error) {
          if (!started && error instanceof StorageSpaceError) result.receiptSpaceError = 'before';
          stop = sent ? 'uncertain' : signal.aborted ? 'cancelled' : 'failed';
          skip(key, stop);
          if (stop !== 'cancelled') { result.detail = failureDetail(error); this.host.report(error); }
        } finally {
          retained?.close();
          remaining.delete(key);
          progress.processed++;
        }
      }
      // An additional deletion notice can arrive while checking the next
      // candidate, after the previous request has already been confirmed.
      if (result.deleted && client?.unexpectedDeletion) stop = 'uncertain';
      const rest = stop === 'uncertain' || stop === 'failed' ? 'unattempted' : stop ?? 'cancelled';
      for (const key of remaining.keys()) skip(key, rest);
      result.at = Date.now();
      result.status = stop === 'uncertain' ? 'uncertain' : signal.aborted ? 'cancelled' : result.skipped ? 'partial' : 'done';
      if (location.rule?.days && !automatic && started) {
        try {
          if (stop === 'uncertain') uncertain();
          else this.policy.checkpoint(location, previous);
        } catch (error) {
          if (error instanceof StorageSpaceError) result.receiptSpaceError = 'after';
          result.status = 'uncertain';
        }
        this.next = 0;
      }
      return result;
    } finally {
      this.writing = false;
      if (result.deleted) this.host.deleted(result.deleted, automatic, location.path);
    }
  }

  async yieldAutomatic() {
    if (!this.writing || !this.progress.automatic || !this.automatic) return;
    this.active?.abort();
    // Wait for an already submitted deletion and its listing change, never
    // queue a user command for an entire unattended batch or a stalled CLI.
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([this.automatic, new Promise<void>(resolve => { timer = setTimeout(resolve, 3000); })]);
    } finally { clearTimeout(timer); }
  }

  // Reuse the application wake/tick. Once disabled there is no polling I/O.
  async tick() {
    if (!this.due) return;
    this.plannedAt = Date.now();
    this.next = this.plannedAt + 60_000;
    const job = this.automatic = this.exclusive(async signal => {
      const rules = [...this.policy.all().values()].map(item => item.rule).filter(rule => rule.days);
      const now = Date.now(), { accounts } = this.host.context().state;
      const waiting = rules.filter(item => due(item, now) <= now);
      if (!waiting.length) {
        this.next = rules.reduce((time, item) => Math.min(time, due(item, now)), Infinity);
        return;
      }
      const scheduled = waiting.find(item => !clockIssue(item, accounts, now));
      if (!scheduled) {
        // Nothing is recorded, so the check runs as soon as the date is confirmed.
        if (waiting.some(item => clockIssue(item, accounts, now) === 'ahead')) this.host.report(new Error(storageClockAhead));
        return;
      }
      this.host.assertIdle();
      const source = this.source(scheduled.location);
      const { location } = source;
      if (location.rule?.revision !== scheduled.revision) return;
      const checkpoint = (last: NonNullable<CodexRule['last']>, stage: 'before' | 'after') => {
        try { this.policy.checkpoint(location, last); }
        catch (error) {
          if (error instanceof StorageSpaceError && location.rule)
            this.spaceErrors.set(location.id, { revision: location.rule.revision, stage });
          throw error;
        }
      };
      // A user may pause during the initial scan. Persist the stop condition
      // before yielding, even if writing the final receipt subsequently fails.
      checkpoint({ ...totals(), at: now, status: 'uncertain' }, 'before');
      this.progress.location = location.id;
      let applying = false, last: CodexRule['last'];
      try {
        const retention = scheduled.days! * day;
        await this.inspect(source, signal, async (saved, checks) => {
          const asOf = Math.min(saved.scan.checkedAt, now);
          const cutoff = asOf - retention;
          const selected: Selection = new Map();
          let unverified = 0;
          if (!saved.scan.issue) {
            for (const [key, item] of saved.items) {
              if (item.row.kept || item.row.modifiedAt > cutoff) continue;
              const reason = excluded(item, cutoff);
              if (!reason) selected.set(key, item.stamp);
              else if (reason === 'unavailable' || reason === 'incomplete' ||
                reason === 'terminal' || reason === 'terminal-check') unverified++;
            }
          }
          const candidates = [...selected.keys()].map(key => saved.items.get(key)!.file);
          this.progress.scanStep = 'dates';
          const ages = await readStorageAges(source.root!, candidates, cutoff, signal);
          for (const key of selected.keys()) {
            const reason = ages.get(saved.items.get(key)!.file);
            if (!reason) continue;
            selected.delete(key);
            if (reason !== 'recent') unverified++;
          }
          applying = true;
          const { at, deleted, skipped, bytes, allocatedBytes, status } =
            await this.apply(saved, checks, selected, { asOf, cutoff }, 'automatic', signal, unverified);
          last = {
            at, deleted, skipped, bytes, allocatedBytes,
            status: status === 'uncertain' ? status : saved.scan.issue ? 'unavailable'
              : status === 'cancelled' ? 'partial' : status,
          };
        }, {
          cutoff: now - retention,
          noCandidates() { last = { ...totals(), at: Date.now(), status: 'done' }; },
        });
      } catch (error) {
        if (!signal.aborted) this.host.report(error);
        if (!applying) last = { ...totals(), at: Date.now(), status: 'unavailable' };
      }
      this.next = 0;
      // A pause is still accepted while the guard and CLI are closing.
      // Leave the initial stop in place until a single final receipt can replace it.
      if (last) {
        // A backward clock adjustment must not move the next daily check before the start of this run plus one day.
        last.at = Math.max(now, last.at);
        if (this.pauseAutomatic && last.status !== 'uncertain') last.status = 'paused';
        checkpoint(last, 'after');
        if (this.view && this.progress.operation && last.status !== 'paused' && last.status !== 'uncertain')
          this.completedAutomatic = { operation: this.progress.operation, location, last };
      }
    }, true);
    try { await job; }
    finally { if (this.automatic === job) this.automatic = undefined; }
  }
}
