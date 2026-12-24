import { existsSync, lstatSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { SessionSnapshots } from './session-snapshots';
import { isDeepStrictEqual, types } from 'node:util';
import { randomUUID, createHash } from 'node:crypto';
import type { AppState, Activity, Account, ManagedSession, SessionResumeDescriptor, SwitchOperation, StorageCapacity } from '../shared/types';
import { switchEntryResolved, switchStatus } from '../shared/switch-operation';
import { validBinding, recoveryHint } from './codex-binding';
import { parseStoredState, StateReadError, StoredStateEncoder, defaultSettings } from './state-schema';
import type { Locale } from '../shared/locale-info';
import { runningUnsaved, StateValidationError } from '../shared/operation-error';
import { StateFileWriter, StatePublicationError, stateCopyNames, type StateFileOperations } from './state-file';
import { errorMessage } from './system-error';
import { unknownBeforeQuit } from './domain';
import { reconcileNotifications } from './notifications';
import { pausedStarts } from '../shared/schedule-change';
import { awaitsWorkName, publicWorkName } from '../shared/work-name';

export const emptyState = (): AppState => ({ version: 2, accounts: [], sessions: [], active: {}, activities: [], settings: { ...defaultSettings }, notifications: [], switchOperations: [], recentProjects: [] });
const operationUnresolved = (operation: SwitchOperation) => operation.status !== 'complete';
const activityLimit = 300;
const switchBytes = (operation: SwitchOperation) => Buffer.byteLength(JSON.stringify(operation, null, 2), 'utf8');
const switchReservation = (operation: SwitchOperation) => {
  if (!operationUnresolved(operation)) return 0;
  const base = { ...operation, entries: operation.entries.map(({ target: _target, error: _error, ...entry }) => ({ ...entry, phase: 'planned' })) };
  return Math.max(0, switchBytes(base as SwitchOperation) + operation.entries.length * 49152 + 2048 - switchBytes(operation));
};
export interface SwitchStart { session: ManagedSession; descriptor: SessionResumeDescriptor }

export function pendingLogin(session: ManagedSession) {
  return session.kind === 'login' && (session.loginState === 'waiting' || session.loginState === 'checking');
}

// Metadata carrying user-defined accessors or serialization hooks must keep
// the original read order. Inspect descriptors without evaluating getters.
function passive(value: unknown, seen = new Set<object>()): boolean {
  if (!value || typeof value !== 'object') return typeof value !== 'function';
  if (types.isProxy(value) || seen.has(value) || 'toJSON' in value ||
      Object.getPrototypeOf(value) !== (Array.isArray(value) ? Array.prototype : Object.prototype)) return false;
  seen.add(value);
  for (const key of Object.keys(value)) {
    const field = Object.getOwnPropertyDescriptor(value, key);
    if (!field || !('value' in field) || !passive(field.value, seen)) return false;
  }
  return true;
}

// Deep-copy plain JSON-like state graphs without V8 structuredClone serialization
// overhead, falling back to structuredClone for non-plain objects, Proxies or cycles.
function cloneSnapshotValue<T>(value: T, depth = 0): T {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'function') return structuredClone(value);
    return value;
  }
  if (depth > 16 || types.isProxy(value)) return structuredClone(value);
  const proto = Object.getPrototypeOf(value);
  if (Array.isArray(value)) {
    if (proto !== Array.prototype) return structuredClone(value);
    const length = value.length;
    const out = new Array(length);
    for (let i = 0; i < length; i++) {
      if (!(i in value)) continue;
      const item = value[i];
      out[i] = item !== null && (typeof item === 'object' || typeof item === 'function')
        ? cloneSnapshotValue(item, depth + 1)
        : item;
    }
    return out as unknown as T;
  }
  if (proto !== Object.prototype || Object.getOwnPropertySymbols(value).length > 0) {
    return structuredClone(value);
  }
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    const item = (value as Record<string, unknown>)[key];
    const cloned = item !== null && (typeof item === 'object' || typeof item === 'function')
      ? cloneSnapshotValue(item, depth + 1)
      : item;
    if (key === '__proto__') {
      Object.defineProperty(out, key, { value: cloned, writable: true, enumerable: true, configurable: true });
    } else {
      out[key] = cloned;
    }
  }
  return out as T;
}

export const workLines = (sessions: readonly ManagedSession[]) =>
  sessions.slice(0, 10).map(session => `${publicWorkName(session)}: ${session.cwd}`).join('\n');

function settlePausedStarts(state: AppState) {
  const paused = pausedStarts(state);
  if (paused.length) state.pausedStarts = paused; else delete state.pausedStarts;
}

/** Work that ended with the app and has not started again. */
function settleInterruptedWork(state: AppState) {
  if (!state.interruptedWork) return;
  const ids = new Set(state.interruptedWork);
  const left = state.sessions.filter(({ id, kind, state, archivedAt }) => ids.has(id) && kind === 'work' && !archivedAt && ['stopped', 'error'].includes(state));
  if (left.length) state.interruptedWork = left.map(({ id }) => id); else delete state.interruptedWork;
}

export class Store {
  #history?: {
    owner: AppState; rows: ManagedSession[]; read: () => ManagedSession[]; revision: symbol;
    lastEdit?: { from: symbol; to: symbol; index: number };
    next?: { rows: ManagedSession[]; revision: symbol; index?: number; removed?: ReadonlySet<number> };
  };
  readonly #projection = new SessionSnapshots();

  // Only freshly decoded, unrepaired rows are private. The first public read
  // permanently hands the live list back to the mutable session lifecycle.
  #retain(rows: ManagedSession[]) {
    const owner = this.state;
    const release = (value: ManagedSession[]) => {
      this.#history = undefined;
      Object.defineProperty(owner, 'sessions', { value, writable: true, configurable: true, enumerable: true });
    };
    const read = () => {
      if (this.#privateRows()?.rows === rows) {
        if (Object.getOwnPropertyDescriptor(owner, 'sessions')?.configurable) release(rows);
        else this.#history = undefined;
      }
      return rows;
    };
    this.#history = { owner, rows, read, revision: Symbol() };
    Object.defineProperty(owner, 'sessions', { get: read, set: release, configurable: true, enumerable: true });
  }
  #privateRows() {
    const current = this.#history;
    if (current && (current.owner !== this.state || Object.getOwnPropertyDescriptor(this.state, 'sessions')?.get !== current.read))
      this.#history = undefined;
    return this.#history;
  }
  #view() {
    const current = this.#privateRows();
    if (!current) return { ...this.state };
    // A getter may replace sessions or remove a later field during the spread.
    // Preserve native evaluation order for anything other than plain fields.
    const keys = Object.keys(this.state) as (keyof AppState)[];
    if (Object.getOwnPropertySymbols(this.state).length ||
        keys.some(key => key !== 'sessions' && !('value' in Object.getOwnPropertyDescriptor(this.state, key)!)))
      return { ...this.state };
    const copy = {} as AppState;
    for (const key of keys) {
      Object.defineProperty(copy, key, { value: key === 'sessions' ? current.rows : this.state[key], writable: true, enumerable: true, configurable: true });
    }
    return copy;
  }
  // A retained revision contains only stopped sessions with no pending logins.
  // A consumer needing the history receives only its own projected scalar data.
  activityCandidates() {
    return this.#privateRows() ? [] : this.state.sessions;
  }
  deviceState(): Pick<AppState, 'accounts' | 'active' | 'settings' | 'sessions'> {
    const { accounts, active, settings } = this.state;
    return { accounts, active, settings, sessions: this.activityCandidates() };
  }
  historicalWork(cursor: string) {
    const rows = this.#privateRows()?.rows;
    return rows?.filter(row => row.kind === 'work' && row.id > cursor)
      .map(({ id, provider, nativeId, cwd }) => ({ id, provider, nativeId, cwd }));
  }
  snapshotState(reuse?: string, switching?: ManagedSession[]) {
    const privateRows = switching ? undefined : this.#privateRows();
    const rows = switching ?? privateRows?.rows ?? this.state.sessions;
    const view = this.#projection.project(this.state, rows, reuse, privateRows?.revision, privateRows?.lastEdit);
    const base = { ...this.#view(), ...view };
    return cloneSnapshotValue(base);
  }

  state: AppState;
  readonly file: string;
  private readonly writer: StateFileWriter;
  private readonly encoder = new StoredStateEncoder(rows => {
    const current = this.#privateRows();
    if (current?.rows === rows) return current.revision;
    return current?.next?.rows === rows ? current.next.revision : undefined;
  }, rows => {
    const current = this.#privateRows();
    if (current?.next?.rows !== rows) return;
    const { index } = current.next;
    if (index === undefined) return;
    return { revision: current.revision, before: current.rows[index], after: rows[index] };
  }, rows => {
    const current = this.#privateRows();
    if (current?.next?.rows !== rows || !current.next.removed) return;
    return { revision: current.revision, total: current.rows.length, removed: current.next.removed, remaining: rows };
  });
  private published: Buffer | null;
  private waiting?: Promise<unknown>;
  storageError?: string;
  get writable() { return !this.storageError; }
  // Replaced by every successful save.
  get saved() { return this.published; }
  assertWritable() { if (this.storageError) throw new StateValidationError(this.storageError); }
  /** `firstLanguage` applies only while nothing has been saved. */
  constructor(readonly directory: string, fileOperations: Partial<StateFileOperations> = {}, firstLanguage: Locale = defaultSettings.language) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.file = join(directory, 'state.json');
    this.writer = new StateFileWriter(this.file, fileOperations);
    let bytes: Buffer | null;
    try { bytes = this.writer.read(Number.MAX_SAFE_INTEGER); }
    catch (error) { throw new StateReadError('unavailable', `저장된 데이터(state.json)를 열지 못했습니다. ${errorMessage(error)}`, error); }
    this.published = bytes;
    let value: unknown;
    if (bytes !== null) {
      let loaded: ReturnType<StoredStateEncoder['decodePublished']>;
      try { loaded = this.encoder.decodePublished(bytes); }
      catch (error) { if (error instanceof StateReadError) error.contents = bytes; throw error; }
      value = loaded.value;
      this.state = loaded.data;
      if (this.state.version === 1) {
        const backup = new StateFileWriter(join(directory, 'state-v1-backup.json'));
        const existing = backup.read(Number.MAX_SAFE_INTEGER);
        if (existing === null) backup.write(bytes, null);
        else {
          try {
            const legacy = parseStoredState(JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(existing)));
            if (legacy.version !== 1) throw new StateValidationError();
          }
          catch { throw new StateValidationError('기존 마이그레이션 백업을 확인하지 못했습니다. state.json과 백업을 보존했습니다.'); }
          if (!existing.equals(bytes)) {
            const digest = createHash('sha256').update(bytes).digest('hex');
            const retained = new StateFileWriter(join(directory, `state-v1-backup-${digest}.json`));
            const previous = retained.read(Number.MAX_SAFE_INTEGER);
            if (previous === null) retained.write(bytes, null);
            else if (!previous.equals(bytes)) throw new StateValidationError('마이그레이션 백업의 원본을 확인하지 못했습니다. 기존 파일을 보존했습니다.');
          }
        }
        this.state = { ...this.state, version: 2, switchOperations: [], recentProjects: [] };
      }
    } else {
      const entries = readdirSync(directory);
      const backups = entries.filter(name => /^state-v1-backup(?:-[a-f0-9]{64})?\.json$/.test(name)).sort();
      if (backups.length || entries.some(name => ['profile-roots.json', 'shared-workspace.json', 'cli-settings.json', ...stateCopyNames].includes(name))) {
        const details = backups.map(name => {
          try {
            const contents = new StateFileWriter(join(directory, name)).read(Number.MAX_SAFE_INTEGER);
            if (!contents) throw new Error();
            const saved = parseStoredState(JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(contents)));
            if (saved.version !== 1) throw new Error();
            return `${name} (${saved.accounts.length}/${saved.sessions.length})`;
          } catch { return `${name} (?)`; }
        });
        throw new StateReadError('missing', `기존 상태 폴더에 state.json이 없습니다.${details.length ? ` v1 백업에는 이후 작업이 없습니다. 백업별 계정/작업 수: ${details.join(', ')}` : ''}`);
      }
      this.state = emptyState();
      this.state.settings.language = firstLanguage;
    }
    if (value) this.state.sessions = this.restoreSessions((value as AppState).sessions, this.state.switchOperations);
    for (const account of this.state.accounts) if (account.schedule.state === 'running') {
      account.schedule.state = 'uncertain'; account.schedule.enabled = false;
      account.schedule.nextRunAt = null;
      account.schedule.error = unknownBeforeQuit;
    }
    const unfinished = this.state.switchOperations?.filter(operationUnresolved);
    if (unfinished?.length) {
      const sessions = new Map(this.state.sessions.map(session => [session.id, session]));
      for (const operation of unfinished) this.reconcileSwitch(operation, sessions);
    }
    // A normal quit stops every work before the last save.
    const interrupted = (value as AppState | undefined)?.sessions.filter(session => session.kind === 'work' && !['stopped', 'error'].includes(session.state));
    if (interrupted?.length) {
      this.state.activities = this.activity('앱이 예기치 않게 종료되어 실행 중이던 작업이 중단됐습니다.', 'error', undefined, workLines(interrupted));
      this.state.interruptedWork = this.withInterrupted(interrupted).interruptedWork;
    }
    this.state.notifications = reconcileNotifications(this.state);
    settlePausedStarts(this.state); settleInterruptedWork(this.state);
    if (!isDeepStrictEqual(value, this.state) || (lstatSync(this.file).mode & 0o777) !== 0o600) this.save();
    else if (this.state.sessions.length >= 128 && this.state.sessions === (value as AppState).sessions && !unfinished?.length &&
             !this.state.sessions.some(pendingLogin)) {
      this.#retain(this.state.sessions);
      this.encoder.bindPrivateRevision(this.#history!.revision);
    }
    // Leftovers hold account and work details. Keep them until this state has been read and saved.
    try { this.writer.removeAbandoned(); }
    catch (error) { this.log('이전에 저장하다 남은 임시 파일을 지우지 못했습니다.', 'error', undefined, error instanceof Error ? error.message : String(error)); }
  }
  private restoreSessions(saved: ManagedSession[], operations: SwitchOperation[] = []) {
    // The strict session schema has already checked every row without transforms.
    // Copy only repaired rows so unchanged history keeps its published key order.
    let restored = saved;
    // Versions through 0.3.31 recorded a move only in this history, which drops old results.
    // A row that now belongs to the requested account was moved there.
    const moved = new Set(operations.flatMap(({ targetId, entries }) => entries.map(({ sessionId }) => sessionId + targetId)));
    for (let i = 0; i < saved.length; i++) {
      const current = saved[i], binding: unknown = current.codexBinding;
      const block = current.kind === 'work' && current.provider === 'codex' && !validBinding(binding);
      const switched = !current.switched && moved.has(current.id + current.accountId);
      const unsaved = current.error === runningUnsaved;
      if (!block && !switched && !unsaved && current.state === 'stopped') continue;
      const session: ManagedSession = { ...current, ...(switched && { switched }), state: 'stopped' };
      if (unsaved) delete session.error;
      if (block) {
        session.error = `이 대화의 원본을 확인할 수 없습니다. ${recoveryHint}`;
        if (binding && typeof binding === 'object') session.codexBinding = { ...binding, status: 'blocked', invalid: true } as ManagedSession['codexBinding'];
      }
      if (restored === saved) restored = saved.slice();
      restored[i] = session;
    }
    return restored;
  }
  private reconcileSwitch(operation: SwitchOperation, sessions: Map<string, ManagedSession>) {
    let changed = false;
    for (const entry of operation.entries) {
      if (switchEntryResolved(entry)) {
        const recorded = entry.phase === 'completed' ? entry.target : entry.source;
        const current = sessions.get(entry.sessionId);
        // The work can start another conversation after its switch, so only its account shows where it is.
        if (recorded && current?.kind === 'work' && current.accountId === recorded.accountId) continue;
      } else if (['failed', 'not-attempted', 'recovery-required'].includes(entry.phase)) continue;
      entry.phase = 'recovery-required'; entry.error = '전환이 중간에 멈췄습니다. 대화는 남아 있습니다. 이어갈 계정을 고르세요.';
      changed = true;
    }
    const status = switchStatus(operation.entries);
    if (changed || operation.status !== status) {
      operation.status = status; operation.revision += 1; operation.updatedAt = Date.now();
    }
  }
  save() {
    this.commit({});
  }
  /** Adds work that ends with the app, so that the next start can offer to open it again. */
  withInterrupted(sessions: readonly Pick<ManagedSession, 'id'>[]) {
    return { interruptedWork: [...new Set([...this.state.interruptedWork ?? [], ...sessions.map(({ id }) => id)])] };
  }
  /** Keeps the last saved state for a start that cannot read state.json. Saves never do this themselves. */
  keepCopy() {
    if (this.writable && this.published) this.writer.keepCopy(this.published);
  }
  private recordFault(error: unknown) {
    if (error instanceof StatePublicationError && error.publication === 'publication-unknown') this.storageError = error.message;
  }
  capacity(): StorageCapacity {
    const state = this.state, bytes = this.published?.length ?? 0;
    const reservedBytes = (state.switchOperations ?? []).reduce((sum, operation) => sum + switchReservation(operation), 0);
    return { bytes, maxBytes: null, reservedBytes, availableBytes: null };
  }
  commit(patch: Partial<AppState>, apply: () => void = () => Object.assign(this.state, patch)) {
    const { bytes, publish } = this.prepareCommit(patch, apply);
    this.write(bytes, publish);
  }
  private prepareCommit(patch: Partial<AppState>, apply: () => void) {
    this.assertWritable();
    const current = this.#privateRows();
    const candidate = { ...this.#view(), ...patch };
    candidate.notifications = reconcileNotifications(candidate);
    settlePausedStarts(candidate); settleInterruptedWork(candidate);
    if (current && (candidate.sessions === current.rows || candidate.sessions === current.next?.rows) &&
        (current !== this.#privateRows() || candidate.version !== 2 || 'toJSON' in Array.prototype ||
          !passive({ ...candidate, sessions: [] }))) current.read();
    const { bytes, published } = this.encoder.encode(candidate);
    const publish = () => {
      this.published = bytes; published(); apply(); this.state.notifications = candidate.notifications;
      for (const key of ['pausedStarts', 'interruptedWork'] as const) if (candidate[key]) this.state[key] = candidate[key]; else delete this.state[key];
    };
    return { bytes, publish };
  }
  private write(bytes: Buffer, publish: () => void) {
    try { this.writer.write(bytes, this.published); }
    catch (error) { this.publicationFailed(error, publish); }
    publish();
  }
  private publicationFailed(error: unknown, publish: () => void): never {
    this.recordFault(error);
    if (error instanceof StatePublicationError && error.publication === 'not-published') {
      try {
        const current = this.writer.read(Number.MAX_SAFE_INTEGER);
        if (current === null ? this.published !== null : !this.published?.equals(current)) {
          this.storageError = '앱이 실행되는 동안 state.json이 교체되거나 변경되었습니다. 현재 파일을 보존하고 앱을 다시 시작하세요.';
          throw new StateValidationError(this.storageError);
        }
      } catch (readError) {
        if (readError instanceof StateValidationError) throw readError;
      }
    }
    if (error instanceof StatePublicationError && error.publication === 'published-verified') publish();
    throw error;
  }
  // The live PTY is already registered. Capture the same full snapshot as
  // save(), without applying old session fields over output received meanwhile.
  saveRunning(current: () => boolean, signal?: AbortSignal) {
    return this.alone(() => this.writeRunning(current, signal));
  }
  // Saves that wait outside their turn follow one another. Any other save replaces the file at once and supersedes them.
  private async alone<T>(save: () => Promise<T>) {
    while (this.waiting) await Promise.allSettled([this.waiting]);
    const waiting = this.waiting = save();
    try { return await waiting; }
    finally { this.waiting = undefined; }
  }
  private async writeRunning(current: () => boolean, signal?: AbortSignal) {
    if (signal?.aborted || !current()) return;
    const expected = this.published, superseded = new Error('저장한 파일의 후속 정리를 완료하지 못했습니다.');
    const { bytes, publish } = this.prepareCommit({}, () => {});
    await this.writer.writeAfterFileSync(bytes, expected, () => {
      if (signal?.aborted || !current() || this.published !== expected) throw superseded;
      this.assertWritable();
    }, failure => {
      if (!failure) { publish(); return; }
      const { error } = failure;
      if (!(error instanceof StatePublicationError && error.publication === 'not-published' && error.cause === superseded))
        this.publicationFailed(error, publish);
      if (signal?.aborted || !current()) return;
      // A newer commit saved the live session as well. Reconfirm its entire
      // revision under lock instead of publishing an older snapshot.
      this.assertWritable();
      if (!this.published) throw error;
      try { this.writer.confirmSyncedState(this.published); }
      catch (cause) { this.publicationFailed(cause, () => {}); }
    }, signal);
  }
  activity(title: string, level: Activity['level'] = 'info', accountId?: string, detail?: string | readonly string[]) {
    const provider = accountId && !this.state.accounts.some(account => account.id === accountId)
      ? this.state.activities.find(event => event.accountId === accountId && event.provider)?.provider : undefined;
    const details = typeof detail === 'object' ? detail.slice(-activityLimit) : [detail];
    const entries: Activity[] = details.map(detail => ({ id: randomUUID(), at: Date.now(), title, level, accountId, detail, provider }));
    return entries.reverse().concat(this.state.activities.slice(0, activityLimit - entries.length));
  }
  commitAccount(account: Account, candidate: Account, activities = this.state.activities, patch: Partial<AppState> = {}) {
    this.commitAccounts(new Map([[account, candidate]]), activities, patch);
  }
  commitAccounts(changes: ReadonlyMap<Account, Account>, activities = this.state.activities, patch: Partial<AppState> = {}) {
    const edit = this.accountsEdit(changes, activities, patch);
    this.commit(edit.patch, edit.apply);
  }
  /**
   * Saves results that were read from a provider without holding the window for the disk. Memory changes when the file
   * is replaced, and the promise ends when the folder is synced as well. A save or a change to these accounts in the
   * meantime comes first. `prepare` then derives the results again from the accounts as they are.
   */
  async commitReadbacks(prepare: () => ReadonlyMap<Account, Account>) {
    for (let attempt = 1; !await this.alone(() => this.writeReadbacks(prepare(), attempt > 3)); attempt++);
  }
  private async writeReadbacks(changes: ReadonlyMap<Account, Account>, now: boolean) {
    if (!changes.size) return true;
    if (now) { this.commitAccounts(changes); return true; }
    const expected = this.published, superseded = new Error('저장한 파일의 후속 정리를 완료하지 못했습니다.');
    const before = new Map([...changes.keys()].map(account => [account, structuredClone(account)]));
    const edit = this.accountsEdit(changes), { bytes, publish } = this.prepareCommit(edit.patch, edit.apply);
    let installed = false;
    try {
      await this.writer.writeBehind(bytes, expected, {
        resume: () => {
          if (this.published !== expected || [...before].some(([account, seen]) => !isDeepStrictEqual(account, seen))) throw superseded;
          this.assertWritable();
        },
        installed: () => { installed = true; publish(); },
        latest: () => this.published === bytes,
      });
      return true;
    } catch (error) {
      if (error instanceof StatePublicationError && error.publication === 'not-published' && error.cause === superseded) return false;
      return this.publicationFailed(error, installed ? () => {} : publish);
    }
  }
  private accountsEdit(changes: ReadonlyMap<Account, Account>, activities = this.state.activities, patch: Partial<AppState> = {}) {
    let found = 0;
    const accounts = this.state.accounts.map(account => {
      const candidate = changes.get(account);
      if (!candidate) return account;
      if (candidate.id !== account.id) throw new Error('계정 등록 정보가 변경되었습니다.');
      found++;
      return candidate;
    });
    if (found !== changes.size) throw new Error('계정 등록 정보가 변경되었습니다.');
    return { patch: { ...patch, accounts, activities }, apply: () => {
      for (const [account, candidate] of changes) {
        const schedule = account.schedule;
        for (const key of Object.keys(account)) if (!(key in candidate)) Reflect.deleteProperty(account, key);
        for (const key of Object.keys(schedule)) if (!(key in candidate.schedule)) Reflect.deleteProperty(schedule, key);
        Object.assign(schedule, candidate.schedule);
        Object.assign(account, candidate, { schedule });
      }
      Object.assign(this.state, patch, { activities });
    } };
  }
  loginAttempted(accountId: string) {
    return (this.#privateRows()?.rows ?? this.state.sessions).some(row => row.kind === 'login' && row.accountId === accountId);
  }
  privateAccountHasWork(accountId: string, pending: (id: string) => boolean) {
    // Retained rows exclude unfinished logins. Runtime jobs still need an ID check.
    return this.#privateRows()?.rows.some(row => row.accountId === accountId && pending(row.id));
  }
  privateSessionProvider(id: string) {
    return this.#privateRows()?.rows.find(row => row.id === id)?.provider;
  }
  archivePrivate(id: string, archived: boolean, check: (row: ManagedSession) => void) {
    const current = this.#privateRows();
    if (!current) return false;
    const index = current.rows.findIndex(row => row.id === id);
    if (index < 0) return false;
    const row = current.rows[index]!;
    check(structuredClone(row));
    if (this.#privateRows() !== current) return false;
    const candidate = { ...row };
    if (archived) candidate.archivedAt = Date.now();
    else delete candidate.archivedAt;
    // Only this edit of a private row may reuse the unchanged prefix and suffix.
    // Publish the new revision together with the archive change.
    const next = { rows: current.rows.slice(), revision: Symbol(), index };
    next.rows[index] = candidate;
    current.next = next;
    try {
      const { bytes, publish } = this.prepareCommit({ sessions: next.rows }, () => {
        const previousRevision = current.revision;
        if (archived) row.archivedAt = candidate.archivedAt;
        else delete row.archivedAt;
        current.revision = next.revision;
        current.lastEdit = { from: previousRevision, to: next.revision, index };
      });
      this.write(bytes, publish);
    } finally { delete current.next; }
    return true;
  }
  /** Work that did not take its name from a first request. */
  uncheckedWork() {
    return (this.#privateRows()?.rows ?? this.state.sessions).filter(row => row.kind === 'work' && !row.autoName)
      .map(row => ({ id: row.id, provider: row.provider, accountId: row.accountId, nativeId: row.nativeId, transcript: row.transcript, unnamed: awaitsWorkName(row), archived: !!row.archivedAt }));
  }
  commitWorkNames(names: ReadonlyMap<string, Pick<ManagedSession, 'autoName'> & { name?: string }>) {
    const rows = this.state.sessions.filter(row => names.has(row.id) && awaitsWorkName(row)), changed = new Set(rows);
    if (rows.length) this.commit({ sessions: this.state.sessions.map(row => changed.has(row) ? { ...row, ...names.get(row.id) } : row) },
      () => { for (const row of rows) Object.assign(row, names.get(row.id)); });
  }
  commitSession(session: ManagedSession, candidate: ManagedSession, activities = this.state.activities) {
    this.commitSessionChange(session, candidate, { activities });
  }
  /** The recent project and the default account of the folder move with the work, so new work opens in the new location with the same account. */
  commitMovedSession(session: ManagedSession, candidate: ManagedSession) {
    const recentProjects = this.state.recentProjects?.map(item => item.cwd === session.cwd ? { ...item, cwd: candidate.cwd } : item)
      .filter((item, index, all) => all.findIndex(other => other.cwd === item.cwd) === index);
    const { folderAccounts = [] } = this.state, { cwd } = candidate;
    const assigned = cwd === session.cwd ? undefined : folderAccounts.find(item => item.cwd === session.cwd);
    this.commitSessionChange(session, candidate, { recentProjects, ...(assigned && { folderAccounts: [
      ...folderAccounts.filter(item => item !== assigned || existsSync(item.cwd)),
      ...(folderAccounts.some(item => item.cwd === cwd) ? [] : [{ ...assigned, cwd }]),
    ] }) });
  }
  private commitSessionChange(session: ManagedSession, candidate: ManagedSession, patch: Pick<AppState, 'activities'> | Pick<AppState, 'switchOperations'> | Pick<AppState, 'recentProjects' | 'folderAccounts'>) {
    if (!this.state.sessions.includes(session) || candidate.id !== session.id) throw new Error('작업 등록 정보가 변경되었습니다.');
    this.commit({ ...patch, sessions: this.state.sessions.map(current => current === session ? candidate : current) }, () => {
      for (const key of Object.keys(session)) if (!(key in candidate)) Reflect.deleteProperty(session, key);
      Object.assign(session, candidate);
      Object.assign(this.state, patch);
    });
  }
  commitSwitch(operation: SwitchOperation, starting?: SwitchStart) {
    const previous = this.state.switchOperations ?? [];
    const operations = [...previous.filter(item => item.id !== operation.id), operation];
    const complete = operations.filter(item => !operationUnresolved(item)).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 20);
    const switchOperations = [...operations.filter(operationUnresolved), ...complete];
    if (starting) {
      const { session, descriptor } = starting;
      this.commitSessionChange(session, { ...session, ...descriptor, ...(descriptor.accountId !== session.accountId && { switched: true }), state: 'stopped' }, { switchOperations });
    } else this.commit({ switchOperations });
  }
  referencesSession(id: string) { return (this.state.switchOperations ?? []).some(item => operationUnresolved(item) && item.entries.some(entry => entry.sessionId === id)); }
  referencesAccount(id: string) { return (this.state.switchOperations ?? []).some(item => operationUnresolved(item) && (item.targetId === id || item.entries.some(entry => entry.source.accountId === id))); }
  privateRemovalRows(ids: Set<string>) {
    const current = this.#privateRows();
    if (!current) return;
    const revision = current.revision;
    // Guards need only scalar status and ownership fields, never live rows.
    const rows = current.rows.filter(row => ids.has(row.id)).map(({ id, accountId, provider, state, loginState, archivedAt }) =>
      ({ id, accountId, provider, state, loginState, archivedAt }));
    return { rows, assertCurrent: () => {
      if (this.#privateRows()?.revision !== revision) throw new Error('작업 등록 정보가 변경되었습니다.');
    } };
  }
  hasRegisteredSession(ids: Set<string>, provider?: ManagedSession['provider']) {
    return (this.#privateRows()?.rows ?? this.state.sessions).some(row => (!provider || provider === row.provider) && ids.has(row.id));
  }
  removeSession(id: string, removed?: () => void) {
    if (this.referencesSession(id)) throw new Error('계정 전환 복구를 완료한 뒤 작업 기록을 정리하세요.');
    this.removeSessions(new Set([id]), removed);
  }
  projectsWith(cwd: string) { return [{ cwd, lastUsedAt: Date.now() }, ...(this.state.recentProjects ?? []).filter(item => item.cwd !== cwd)].slice(0, 12); }
  removeSessions(ids: Set<string>, removed?: () => void) {
    const current = this.#privateRows();
    let sessions: ManagedSession[];
    let removedIndices: Set<number> | undefined;
    if (current) {
      removedIndices = new Set<number>();
      sessions = [];
      for (let i = 0; i < current.rows.length; i++) {
        const item = current.rows[i];
        if (ids.has(item.id)) removedIndices.add(i);
        else sessions.push(item);
      }
    } else {
      sessions = this.state.sessions.filter(item => !ids.has(item.id));
    }
    const switchOperations = (this.state.switchOperations ?? []).flatMap(operation => {
      const entries = operation.entries.filter(entry => !ids.has(entry.sessionId));
      if (entries.length === operation.entries.length) return [operation];
      if (operationUnresolved(operation)) throw new Error('계정 전환 복구를 완료한 뒤 작업 기록을 정리하세요.');
      return entries.length ? [{ ...operation, entries }] : [];
    });
    if (!current) return this.commit({ sessions, switchOperations }, () => {
      this.state.sessions = sessions; this.state.switchOperations = switchOperations;
      removed?.();
    });
    const revision = current.revision;
    const next = { rows: sessions, revision: Symbol(), removed: removedIndices };
    current.next = next;
    try {
      const { bytes, publish } = this.prepareCommit({ sessions, switchOperations }, () => {
        if (current === this.#privateRows() && sessions.length >= 128) {
          // Keep the original getter identity so a saved descriptor still releases the live revision.
          for (let i = 0; i < sessions.length; i++) current.rows[i] = sessions[i];
          current.rows.length = sessions.length;
          current.revision = next.revision;
          delete current.lastEdit;
        } else this.state.sessions = sessions;
        this.state.switchOperations = switchOperations;
        removed?.();
      });
      if (this.#privateRows()?.revision !== revision) throw new Error('작업 등록 정보가 변경되었습니다.');
      this.write(bytes, publish);
    } finally { delete current.next; }
  }
  trimLogins(protectedIds = new Set<string>(), removed?: (obsolete: Set<string>) => void) {
    const completed = this.state.sessions.filter(item => item.kind === 'login' && ['complete', 'cancelled', 'error'].includes(item.loginState ?? '') && !protectedIds.has(item.id) && !this.referencesSession(item.id)).sort((a, b) => b.startedAt - a.startedAt);
    const obsolete = new Set(completed.slice(20).map(item => item.id));
    if (obsolete.size) this.removeSessions(obsolete, () => removed?.(obsolete));
    return [...obsolete];
  }
  log(title: string, level: Activity['level'] = 'info', accountId?: string, detail?: string | readonly string[]) {
    if (!this.writable || (Array.isArray(detail) && !detail.length)) return false;
    this.commit({ activities: this.activity(title, level, accountId, detail) }); return true;
  }
}
