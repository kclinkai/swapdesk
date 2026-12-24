import { workspaceGoalStatuses, type WorkspaceGoalView } from '../shared/workspace-goal';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { codexConfigOverrides } from './codex-arguments';
import { parseSettingsFile } from './profile-settings';
import { openReadonlySqliteSnapshot, readReadonlySqlite, sqliteDamaged } from './sqlite-readonly';

const fields = ['thread_id', 'goal_id', 'objective', 'status', 'token_budget', 'tokens_used', 'time_used_seconds', 'created_at_ms', 'updated_at_ms'];
const hashes = ['8ce6280244a0b4b39c7c37c7f67aff1670ec963d2401cdf2abcfea9904102db6cd99b7bedf366267791a45eb12f17713', 'f3ff7de2fd89914820bef371081e885fd17df18a6fbdc432399a83255a8a01aa32fb7eea5e4de21a17bda3da16c49584'];
const goalSql = `CREATE TABLE thread_goals (
thread_id TEXT PRIMARY KEY NOT NULL, goal_id TEXT NOT NULL, objective TEXT NOT NULL,
status TEXT NOT NULL CHECK(status IN ('active','paused','blocked','usage_limited','budget_limited','complete')),
token_budget INTEGER, tokens_used INTEGER NOT NULL DEFAULT 0, time_used_seconds INTEGER NOT NULL DEFAULT 0,
created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL)`;
const deferralSql = 'CREATE TABLE thread_goal_continuation_deferrals (thread_id TEXT PRIMARY KEY NOT NULL REFERENCES thread_goals(thread_id) ON DELETE CASCADE)';
const migrationSql = `CREATE TABLE _sqlx_migrations (version BIGINT PRIMARY KEY, description TEXT NOT NULL,
installed_on TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP, success BOOLEAN NOT NULL, checksum BLOB NOT NULL, execution_time BIGINT NOT NULL)`;
type Row = Record<string, SQLInputValue>;
type Snapshot = { goal: Row | null; deferred: boolean; migrations: Row[] };
type Ledger = { current: string; profiles: Record<string, string> };
export type GoalResolution = { profile: string; expected: Record<string, string> };
type GoalChoice = { profile: string; goal: Row | null; deferred: boolean };
export function codexGoalView(choice: GoalChoice): WorkspaceGoalView {
  const path = join(choice.profile, 'goals_1.sqlite'), goal = choice.goal;
  if (!goal) return { path, status: null };
  return {
    path, objective: String(goal.objective).slice(0, 512), status: goal.status as NonNullable<WorkspaceGoalView['status']>,
    tokensUsed: String(goal.tokens_used), tokenBudget: goal.token_budget === null ? null : String(goal.token_budget),
    timeUsedSeconds: String(goal.time_used_seconds), updatedAt: String(goal.updated_at_ms), deferred: choice.deferred,
  };
}
export class CodexGoalConflict extends Error {
  constructor(readonly id: string, readonly choices: GoalChoice[], readonly expected: Record<string, string>, message?: string) {
    super(message ?? `계정별 Goal이 서로 다르게 변경되었습니다. 일반 터미널에서 codex resume ${id}를 실행하고 이어갈 Goal을 선택하세요.`);
  }
}
const encode = (value: unknown) => JSON.stringify(value, (_, item) => typeof item === 'bigint' ? item.toString() : item);
const goalHash = (value: Snapshot) => createHash('sha256').update(encode([value.goal, value.deferred])).digest('hex');
const empty = (): Snapshot => ({ goal: null, deferred: false, migrations: [] });
const noGoalHash = goalHash(empty());
const digest = (value: Snapshot) => value.goal ? goalHash(value) : noGoalHash;
function closeFailures(errors: unknown[]) {
  if (errors.length === 1) throw errors[0];
  if (errors.length) throw new AggregateError(errors, 'Goal 준비와 저장소 정리를 완료하지 못했습니다.');
}

const goalRecord = (home: string) => join(home, '.swapdesk', 'codex-goals.sqlite');
/** Damage in SwapDesk's own record names the way out. A Goal file of Codex keeps its own error. */
function ownRecord<T>(use: () => T): T {
  try { return use(); }
  catch (error) { throw sqliteDamaged(error) ? new Error('Codex Goal 기록 파일이 손상되었습니다. SwapDesk 창 위쪽 안내에서 원본을 보관하고 다시 만드세요.', { cause: error }) : error; }
}
function regular(path: string) {
  let stat;
  try { stat = lstatSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Goal 저장소가 일반 파일이 아닙니다. 기존 상태는 변경하지 않았습니다.');
  return true;
}
function open(path: string, readOnly: boolean) {
  regular(path); regular(`${path}-wal`); regular(`${path}-shm`);
  const db = new DatabaseSync(path, { readOnly }); db.exec('PRAGMA busy_timeout=2000; PRAGMA trusted_schema=OFF'); return db;
}
function rows(db: DatabaseSync, sql: string, ...values: SQLInputValue[]) {
  const statement = db.prepare(sql); statement.setReadBigInts(true); return statement.all(...values) as Row[];
}
// Stay below SQLite's conservative 999 bound-variable limit with nine fields per row.
function batches<T>(values: T[]) {
  const result: T[][] = [];
  for (let i = 0; i < values.length; i += 100) result.push(values.slice(i, i + 100));
  return result;
}
const params = (values: unknown[]) => values.map(() => '?').join(',');
function snapshots(db: DatabaseSync, ids: string[]): Map<string, Snapshot> {
  const migrations = rows(db, 'SELECT version,description,installed_on,success,checksum,execution_time FROM _sqlx_migrations ORDER BY version');
  if (!migrations.length || migrations.length > hashes.length || migrations.some((row, index) => row.version !== BigInt(index + 1) || row.success !== 1n
    || !(row.checksum instanceof Uint8Array) || Buffer.from(row.checksum).toString('hex') !== hashes[index])) throw new Error('이 Codex Goal 저장 형식은 아직 지원하지 않습니다. 기존 상태는 변경하지 않았습니다.');
  const columns = rows(db, 'PRAGMA table_info(thread_goals)').map(row => row.name);
  if (encode(columns) !== encode(fields) || rows(db, "SELECT name FROM sqlite_master WHERE type='trigger'").length) throw new Error('Codex Goal 저장소의 구조가 예상과 다릅니다. 기존 상태는 변경하지 않았습니다.');
  const goals = new Map<string, Row>(), deferrals = new Set<string>();
  for (const batch of batches(ids)) {
    for (const row of rows(db, `SELECT ${fields.join(',')} FROM thread_goals WHERE thread_id IN (${params(batch)})`, ...batch)) goals.set(String(row.thread_id), row);
    if (migrations.length === 2) {
      for (const row of rows(db, `SELECT thread_id FROM thread_goal_continuation_deferrals WHERE thread_id IN (${params(batch)})`, ...batch)) deferrals.add(String(row.thread_id));
    }
  }
  return new Map(ids.map(id => {
    const goal = goals.get(id) ?? null;
    if (goal && (typeof goal.goal_id !== 'string' || !goal.goal_id || typeof goal.objective !== 'string'
      || !workspaceGoalStatuses.some(status => status === goal.status)
      || fields.slice(4).some(key => (key === 'token_budget' && goal[key] === null) ? false : typeof goal[key] !== 'bigint' || (goal[key] as bigint) < 0n))) throw new Error('저장된 Goal 상태를 읽을 수 없습니다. 기존 상태는 변경하지 않았습니다.');
    const deferred = deferrals.has(id);
    if (deferred && !goal) throw new Error('Goal의 자동 재개 상태가 올바르지 않습니다. 기존 상태는 변경하지 않았습니다.');
    return [id, { goal, deferred, migrations }];
  }));
}
function read(path: string, ids: string[], forbiddenRoots: readonly string[]) {
  if (!regular(path)) {
    if (regular(`${path}-wal`) || regular(`${path}-shm`) || regular(`${path}-journal`)) throw new Error('Goal 저장소의 본 파일이 없습니다. 원래 계정의 저장소를 복구한 뒤 다시 실행하세요.');
    return new Map(ids.map(id => [id, empty()]));
  }
  return readReadonlySqlite(path, forbiddenRoots, db => snapshots(db, ids));
}
function write(db: DatabaseSync, changes: { id: string; selected: Snapshot }[]) {
  const deferrals = rows(db, "SELECT name FROM sqlite_master WHERE name='thread_goal_continuation_deferrals'").length > 0;
  if (!deferrals && changes.some(change => change.selected.deferred)) throw new Error('대상 Codex가 Goal의 자동 재개 상태를 지원하지 않습니다. Codex를 업데이트하세요.');
  for (const batch of batches(changes)) {
    const removed = batch.filter(change => !change.selected.goal).map(change => change.id);
    const saved = batch.flatMap(change => change.selected.goal ? [change.selected.goal] : []);
    if (removed.length) db.prepare(`DELETE FROM thread_goals WHERE thread_id IN (${params(removed)})`).run(...removed);
    if (saved.length) db.prepare(`INSERT INTO thread_goals (${fields.join(',')}) VALUES ${saved.map(() => `(${params(fields)})`).join(',')} ON CONFLICT(thread_id) DO UPDATE SET ${fields.slice(1).map(field => `${field}=excluded.${field}`).join(',')}`)
      .run(...saved.flatMap(goal => fields.map(field => goal[field])));
    if (deferrals) {
      db.prepare(`DELETE FROM thread_goal_continuation_deferrals WHERE thread_id IN (${params(batch)})`).run(...batch.map(change => change.id));
      const deferred = batch.filter(change => change.selected.deferred);
      if (deferred.length) db.prepare(`INSERT INTO thread_goal_continuation_deferrals (thread_id) VALUES ${deferred.map(() => '(?)').join(',')}`).run(...deferred.map(change => change.id));
    }
  }
}

export function assertCodexGoalStorage(profile: string, args: string[] = []) {
  const config = join(profile, 'config.toml'), { sqlite_home: home } = parseSettingsFile(config, existsSync(config) ? readFileSync(config) : undefined);
  if (home !== undefined
    || codexConfigOverrides(args).some(override => override.key[0] === 'sqlite_home')) throw new Error('사용자 지정 sqlite_home에서는 Goal 자동 이전을 지원하지 않습니다. 원래 계정에서 이어가세요.');
}
function databasePath(profile: string, args: string[]) {
  assertCodexGoalStorage(profile, args);
  return join(profile, 'goals_1.sqlite');
}
export function hasPendingGoalReview(home: string, root: string, role: 'target' | 'participant') {
  const ledger = goalRecord(home);
  if (!regular(ledger)) {
    if (regular(`${ledger}-wal`) || regular(`${ledger}-shm`) || regular(`${ledger}-journal`)) throw new Error('Goal 동기화 저장소의 본 파일이 없습니다. 보존 기록을 확인하세요.');
    return false;
  }
  const path = join(root, 'goals_1.sqlite');
  return ownRecord(() => readReadonlySqlite(ledger, role === 'target' ? [home, root] : [home], db => {
    if (!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='goal_reviews'").get()) return false;
    if (role === 'target') return !!db.prepare('SELECT 1 FROM goal_reviews WHERE target=? LIMIT 1').get(path);
    return !!db.prepare('SELECT 1 FROM goal_reviews, json_each(goal_reviews.profiles) WHERE value=? LIMIT 1').get(path);
  }));
}

export function assertSharedGoalReviewsComplete(home: string, root: string) {
  const pending = hasPendingGoalReview(home, root, 'target');
  if (pending) throw new Error('공통 대화와 Goal 선택이 완료되지 않았습니다. 계정 상세에서 공통 파일 충돌을 다시 확인하고 연결을 완료한 뒤 분리하세요.');
}

export function prepareCodexGoal(home: string, target: string, profiles: string[], id: string, args: string[] = [], resolution?: GoalResolution, readOnly = false, replacingBranch = false) {
  return prepareCodexGoals(home, target, profiles, [id], args, resolution ? { [id]: resolution } : undefined, readOnly, replacingBranch ? { divergent: new Set([id]) } : undefined);
}

export function prepareCodexGoals(home: string, target: string, profiles: string[], ids: string[], args: string[] = [], resolutions?: Record<string, GoalResolution>, readOnly = false,
  review?: { retained?: boolean; divergent?: ReadonlySet<string>; validate?: (id: string, expected: Record<string, string>) => void; conflict?: (error: CodexGoalConflict) => GoalResolution | undefined }) {
  ids = [...new Set(ids)];
  const readonlyError = () => new Error('읽기 전용 Goal 준비에서는 상태를 저장할 수 없습니다.');
  const noGoals = (verify?: () => void) => ({ stageBranch() {}, apply: (_approve?: () => void) => { if (readOnly) throw readonlyError(); verify?.(); return false; }, close: (...causes: unknown[]) => closeFailures(causes) });
  if (!ids.length) return noGoals();
  const targetDirectory = realpathSync(target), directories = [...new Set([targetDirectory, ...profiles.map(path => realpathSync(path))])];
  const paths = directories.map(profile => databasePath(profile, profile === targetDirectory ? args : []));
  const targetPath = paths[0], ledgerPath = goalRecord(home);
  const forbiddenRoots = [home, ...directories], readGoals = (path: string) => read(path, ids, forbiddenRoots);
  const captured = paths.map(readGoals), ledgerExists = regular(ledgerPath);
  if (readOnly && !ledgerExists && (regular(`${ledgerPath}-wal`) || regular(`${ledgerPath}-shm`) || regular(`${ledgerPath}-journal`))) throw new Error('Goal 동기화 저장소의 본 파일이 없습니다. 보존 기록을 확인하세요.');
  // Absence is a snapshot too. Another CLI may create the first Goal during publication.
  const verifySources = () => {
    for (const [index, path] of paths.entries()) {
      const current = readGoals(path);
      if (ids.some(id => digest(current.get(id)!) !== digest(captured[index].get(id)!))) throw new Error('Goal이 준비 중 변경되었습니다. 기존 CLI를 종료한 뒤 다시 실행하세요.');
    }
  };
  if (!captured.some(values => [...values.values()].some(value => value.goal)) && !ledgerExists && !review?.divergent?.size && !resolutions) {
    if (review?.validate) {
      const expected = Object.fromEntries(paths.map(path => [path, noGoalHash]));
      for (const id of ids) review.validate(id, expected);
    }
    return noGoals(() => {
      verifySources();
      if (regular(ledgerPath)) throw new Error('Goal이 준비 중 변경되었습니다. 기존 CLI를 종료한 뒤 다시 실행하세요.');
    });
  }
  if (!readOnly) {
    mkdirSync(join(home, '.swapdesk'), { recursive: true, mode: 0o700 });
    if (!existsSync(ledgerPath)) { try { writeFileSync(ledgerPath, '', { flag: 'wx', mode: 0o600 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; } }
  }
  const readonlyLedger = readOnly && ledgerExists ? ownRecord(() => openReadonlySqliteSnapshot(ledgerPath, forbiddenRoots)) : undefined;
  const ledger = readOnly ? readonlyLedger?.db : open(ledgerPath, false);
  try {
    const savedStates = new Map<string, string>(), pending = new Set<string>();
    ownRecord(() => {
      if (!readOnly) ledger!.exec('CREATE TABLE IF NOT EXISTS goals (thread_id TEXT PRIMARY KEY, state TEXT NOT NULL); BEGIN IMMEDIATE');
      const table = ledger?.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='goals'").get();
      const hasPending = ledger?.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='goal_reviews'").get();
      if (ledger) for (const batch of batches(ids)) {
        if (table) for (const row of rows(ledger, `SELECT thread_id,state FROM goals WHERE thread_id IN (${params(batch)})`, ...batch)) savedStates.set(String(row.thread_id), String(row.state));
        if (hasPending) for (const row of rows(ledger, `SELECT thread_id,profiles FROM goal_reviews WHERE target=? AND thread_id IN (${params(batch)})`, targetPath, ...batch)) {
          const profiles = JSON.parse(String(row.profiles));
          if (!Array.isArray(profiles) || profiles.some(path => !paths.includes(path))) throw new Error('가장 최근 Goal이 있는 계정 폴더를 찾을 수 없습니다. 원래 계정을 연결한 뒤 이어가세요.');
          pending.add(String(row.thread_id));
        }
      }
    });
    const plans = ids.flatMap(id => {
      const values = captured.map(profile => profile.get(id)!), digests = values.map(digest);
      let resolution = resolutions?.[id];
      const expected = Object.fromEntries(paths.map((path, i) => [path, digests[i]]));
      review?.validate?.(id, expected);
      const saved = savedStates.get(id);
      const previous: Ledger | null = typeof saved === 'string' ? JSON.parse(saved) : null;
      if (previous && (typeof previous.current !== 'string' || !previous.profiles || typeof previous.profiles !== 'object')) throw new Error('Goal 동기화 기록을 읽을 수 없습니다. 기존 상태는 변경하지 않았습니다.');
      const expectedChoice = resolution?.expected;
      if (expectedChoice && (Object.keys(expectedChoice).length !== paths.length || paths.some((path, i) => expectedChoice[path] !== digests[i]))) throw new Error('선택하는 동안 Goal이 변경되었습니다. 기존 CLI를 종료한 뒤 다시 실행하세요.');
      const divergent = review?.divergent?.has(id) || pending.has(id);
      if (!values.some(value => value.goal) && saved === undefined && !resolution && !divergent) return [];
      const changed = values.filter((value, i) => previous?.profiles[paths[i]] !== undefined ? previous.profiles[paths[i]] !== digests[i] : value.goal !== null);
      const current = values.filter((_, i) => digests[i] === previous?.current);
      const firstEncounter = previous && values.some((value, i) => previous.profiles[paths[i]] === undefined && value.goal !== null);
      let candidates = changed.length ? changed : current;
      if (firstEncounter) candidates = [...changed, ...current];
      // An empty profile which has never held this Goal is not a recoverable deletion.
      if (review?.retained && previous && values.slice(1).some((value, i) =>
        value.goal || previous.profiles[paths[i + 1]] && previous.profiles[paths[i + 1]] !== noGoalHash)) candidates = values;
      // A rejected transcript's Goal may be the sole changed (or populated) value.
      if (divergent) candidates = values;
      if (!candidates.length) {
        if (previous && previous.current !== noGoalHash) throw new Error('가장 최근 Goal이 있는 계정 폴더를 찾을 수 없습니다. 원래 계정을 연결한 뒤 이어가세요.');
        candidates.push(empty());
      }
      if (!resolution && new Set(candidates.map(digest)).size > 1) {
        const unique = [...new Map(candidates.map(value => [digest(value), value])).values()];
        const conflict = new CodexGoalConflict(id, unique.map(value => ({ profile: directories[values.indexOf(value)], goal: value.goal, deferred: value.deferred })), expected);
        if (!review?.conflict) throw conflict;
        resolution = review.conflict(conflict);
        if (!resolution) {
          if (readOnly) return [];
          throw conflict;
        }
      }
      const selected = resolution ? values[directories.indexOf(realpathSync(resolution.profile))] : candidates[0];
      if (!selected) throw new Error('선택한 Goal의 계정 폴더를 찾을 수 없습니다. 다시 실행하세요.');
      const selectedDigest = digest(selected), changedTarget = selectedDigest !== digests[0];
      if (changedTarget && selected.deferred && values[0].migrations.length === 1) throw new Error('대상 Codex가 Goal의 자동 재개 상태를 지원하지 않습니다. Codex를 업데이트하세요.');
      return [{ id, selected, selectedDigest, digests, previous, changedTarget, divergent, replaced: resolution && changedTarget && values[0].goal ? values[0] : null }];
    });
    let closed = false;
    const close = (...causes: unknown[]) => {
      if (closed) { closeFailures(causes); return; }
      closed = true;
      if (readonlyLedger) {
        if (causes.length) readonlyLedger.close(causes.length === 1 ? causes[0] : new AggregateError(causes, 'Goal 준비를 완료하지 못했습니다.'));
        else readonlyLedger.close();
        return;
      }
      const failures = [...causes];
      try { ledger?.close(); } catch (error) { failures.push(error); }
      closeFailures(failures);
    };
    let preserved = false;
    const preserve = (branch: boolean) => {
      if (readOnly || !ledger) throw readonlyError();
      if (preserved) return;
      const staged = branch ? plans.filter(plan => plan.divergent && !pending.has(plan.id)) : [];
      const backups = plans.filter(plan => plan.replaced);
      if (!staged.length && !backups.length) return;
      // If JSONL publication succeeds before Goal commit, a retry must review
      // the old destination Goal even though both transcripts now match.
      if (staged.length) {
        ledger.exec('CREATE TABLE IF NOT EXISTS goal_reviews (target TEXT, thread_id TEXT, profiles TEXT NOT NULL, PRIMARY KEY (target,thread_id))');
        const insert = ledger.prepare('INSERT INTO goal_reviews VALUES (?,?,?)');
        for (const plan of staged) { insert.run(targetPath, plan.id, JSON.stringify(paths)); pending.add(plan.id); }
      }
      if (backups.length) {
        ledger.exec('CREATE TABLE IF NOT EXISTS goal_history (target TEXT, thread_id TEXT, digest TEXT, snapshot TEXT NOT NULL, PRIMARY KEY(target,thread_id,digest))');
        for (const batch of batches(backups)) ledger.prepare(`INSERT OR IGNORE INTO goal_history VALUES ${batch.map(() => '(?,?,?,?)').join(',')}`)
          .run(...batch.flatMap(plan => [targetPath, plan.id, plan.digests[0], encode({ goal: plan.replaced!.goal, deferred: plan.replaced!.deferred })]));
      }
      const version = ledger.prepare('PRAGMA data_version').get()!.data_version;
      ledger.exec('COMMIT; BEGIN IMMEDIATE');
      if (ledger.prepare('PRAGMA data_version').get()!.data_version !== version) throw new Error('Goal이 준비 중 변경되었습니다. 기존 CLI를 종료한 뒤 다시 실행하세요.');
      preserved = true;
    };
    return {
      close,
      stageBranch() { preserve(true); },
      apply(approve?: () => void) {
        if (readOnly || !ledger) throw readonlyError();
        const changes = plans.filter(plan => plan.changedTarget);
        const states = plans.flatMap(plan => {
          const state: Ledger = { current: plan.selectedDigest, profiles: { ...plan.previous?.profiles } };
          paths.forEach((path, i) => { state.profiles[path] = i === 0 ? plan.selectedDigest : plan.digests[i]; });
          const encoded = JSON.stringify(state);
          return savedStates.get(plan.id) === encoded ? [] : [[plan.id, encoded]];
        });
        // SwapDesk's own comparison state is one transaction. Only provider files need a journal.
        if (changes.length || pending.size) approve?.();
        preserve(false);
        if (changes.length && regular(targetPath)) {
          const db = open(targetPath, false);
          try { db.exec('BEGIN IMMEDIATE'); verifySources(); write(db, changes); db.exec('COMMIT'); } finally { db.close(); }
        } else if (changes.some(plan => plan.selected.goal)) {
          const temp = `${targetPath}.${randomUUID()}.tmp`; writeFileSync(temp, '', { flag: 'wx', mode: 0o600 });
          try {
            const db = open(temp, false);
            try {
              const migrations = changes.reduce((selected, plan) => plan.selected.migrations.length > selected.length ? plan.selected.migrations : selected, [] as Row[]);
              db.exec(`${migrationSql}; ${goalSql}; ${migrations.length === 2 ? deferralSql + ';' : ''} BEGIN IMMEDIATE`);
              const columns = ['version', 'description', 'installed_on', 'success', 'checksum', 'execution_time'];
              for (const row of migrations) db.prepare(`INSERT INTO _sqlx_migrations (${columns.join(',')}) VALUES (?,?,?,?,?,?)`).run(...columns.map(key => row[key]));
              write(db, changes);
              db.exec('COMMIT');
            } finally { db.close(); }
            verifySources(); linkSync(temp, targetPath); chmodSync(targetPath, 0o600);
          } finally { if (existsSync(temp)) unlinkSync(temp); }
        } else verifySources();
        ownRecord(() => {
          for (const batch of batches(states)) ledger.prepare(`INSERT INTO goals (thread_id,state) VALUES ${batch.map(() => '(?,?)').join(',')} ON CONFLICT(thread_id) DO UPDATE SET state=excluded.state`).run(...batch.flat());
          for (const batch of batches([...pending])) ledger.prepare(`DELETE FROM goal_reviews WHERE target=? AND thread_id IN (${params(batch)})`).run(targetPath, ...batch);
          ledger.exec('COMMIT');
        });
        return changes.length > 0;
      },
    };
  } catch (error) {
    if (readonlyLedger) readonlyLedger.close(error);
    else {
      try { ledger?.close(); }
      catch (closeError) { throw new AggregateError([error, closeError], 'Goal 준비와 저장소 정리를 완료하지 못했습니다.'); }
    }
    throw error;
  }
}

export function retainedCodexGoalIds(home: string, target: string, profile: string): string[] {
  const ledger = goalRecord(home);
  if (!regular(ledger)) return [];
  const paths = [target, profile].map(path => join(realpathSync(path), 'goals_1.sqlite'));
  return ownRecord(() => readReadonlySqlite(ledger, [home, target, profile], db => {
    if (!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='goals'").get()) return [];
    return db.prepare('SELECT thread_id,state FROM goals').all().flatMap(row => {
      const state = JSON.parse(String(row.state)) as Ledger;
      return paths.every(path => typeof state.profiles[path] === 'string') ? [String(row.thread_id)] : [];
    });
  }));
}
