import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs, { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync, symlinkSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import childProcess, { spawnSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import * as pty from 'node-pty';
import { prepareCodexResume } from '../electron/codex-resume';
import { prepareCodexGoal, prepareCodexGoals, CodexGoalConflict } from '../electron/codex-goals';
import { CodexHistoryConflict } from '../electron/codex-history';
import { conflictAccount } from '../shared/conflict-account';
import { Store } from '../electron/store';
import { TerminalIntegration } from '../electron/terminal-integration';
import { Controller } from '../electron/controller';
import { account, temporary, profileGuard, removeAccount } from './helpers';
import { unwrapCommandResult } from '../shared/response-schema';
import { runConversationNative } from '../electron/conversation-jobs';
import { SharedWorkspace } from '../electron/shared-workspace';
import { conversationRecords, reconcileConversationRecords, setConversationMutationGuard } from '../electron/conversation-job-records';
import { assertPublicationHistory } from '../electron/file-publication';
import { identityCliFixture } from './fixtures/identity-cli';

const schema = readFileSync(resolve('tests/fixtures/codex-goals.sql'), 'utf8');
const storageOverrides = [
  ['-c', 'sqlite_home="/owned/custom"'], ['--config', 'sqlite_home="/owned/custom"'],
  ['--config=sqlite_home="/owned/custom"'], ['-csqlite_home="/owned/custom"'], ['-c=sqlite_home="/owned/custom"'],
  ['--config', '"sqlite_home" = "/owned/custom"'], ['-c', "'sqlite_home'='/owned/custom'"],
  ['-c', 'model="first"', '--config=sqlite_home="/owned/custom"', '-c', 'model="last"'],
];

function inventory(root: string, metadata = false) {
  const entries: Record<string, string> = {};
  const visit = (folder: string, prefix = '') => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const key = prefix + entry.name, path = join(folder, entry.name);
      if (entry.isDirectory()) { entries[key + '/'] = 'directory'; visit(path, key + '/'); }
      else {
        const hash = createHash('sha256').update(readFileSync(path)).digest('hex'), stat = lstatSync(path, { bigint: true });
        entries[key] = metadata ? JSON.stringify([hash, stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs].map(String)) : hash;
      }
      if (metadata && entry.isDirectory()) {
        const stat = lstatSync(path, { bigint: true }); entries[key + '/'] = JSON.stringify([stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs].map(String));
      }
    }
  };
  visit(root); return entries;
}

test('Codex dry-run with a valid Goal preserves every profile and app file without creating a ledger or permitting apply', t => {
  for (const saved of ['missing ledger', 'empty ledger', 'synced ledger'] as const) {
    const home = temporary(t), { a, b, id } = fixture(home); goal(a.directory, id);
    let target = b; const accounts = [a, b];
    if (saved === 'empty ledger') {
      mkdirSync(join(home, '.swapdesk')); const ledger = new DatabaseSync(join(home, '.swapdesk', 'codex-goals.sqlite')); ledger.close();
    } else if (saved === 'synced ledger') {
      prepareCodexResume(home, b, accounts, ['resume', id]); target = account(home, { provider: 'codex' }); accounts.push(target);
    }
    const before = inventory(home);
    assert.equal(prepareCodexResume(home, target, accounts, ['resume', id], true), null);
    assert.deepEqual(inventory(home), before);
    const readonly = prepareCodexGoal(home, target.directory, [a.directory, b.directory], id, [], undefined, true);
    try { assert.throws(() => readonly.apply(), /읽기 전용/); }
    finally { readonly.close(); }
    assert.deepEqual(inventory(home), before);
  }
});

for (const mode of ['live WAL and SHM', 'recovered WAL without SHM'] as const) test(`Codex Goal dry-run preserves provider and app bytes, inventory and write metadata with ${mode}`, t => {
  const home = temporary(t), { a, b, id } = fixture(home); goal(a.directory, id);
  prepareCodexResume(home, b, [a, b], ['resume', id]);
  const paths = [join(a.directory, 'goals_1.sqlite'), join(home, '.swapdesk', 'codex-goals.sqlite')], writers: DatabaseSync[] = [];
  try {
    for (const [index, path] of paths.entries()) {
      const sql = index === 0 ? 'UPDATE thread_goals SET tokens_used=tokens_used+1 WHERE thread_id=?' : 'UPDATE goals SET state=state||char(10) WHERE thread_id=?';
      if (mode === 'live WAL and SHM') {
        const db = new DatabaseSync(path); writers.push(db); db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0'); db.prepare(sql).run(id);
      } else {
        const script = "import {DatabaseSync} from 'node:sqlite';const db=new DatabaseSync(process.argv[1]);db.exec('PRAGMA journal_mode=WAL;PRAGMA wal_autocheckpoint=0');db.prepare(process.argv[2]).run(process.argv[3]);process.stdout.write('committed',()=>process.kill(process.pid,'SIGKILL'));";
        const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, path, sql, id], { encoding: 'utf8', timeout: 5000 });
        assert.equal(child.error, undefined); assert.equal(child.signal, 'SIGKILL'); assert.equal(child.stdout, 'committed');
        assert.ok(existsSync(path + '-shm')); unlinkSync(path + '-shm');
      }
      assert.ok(existsSync(path + '-wal')); assert.equal(existsSync(path + '-shm'), mode === 'live WAL and SHM');
    }
    const before = inventory(home, true);
    assert.equal(prepareCodexResume(home, b, [a, b], ['resume', id], true), null);
    assert.deepEqual(inventory(home, true), before);
  } finally { for (const db of writers) db.close(); }
});

test('Codex dry-run preserves an app history selection ledger with a committed WAL', t => {
  const home = temporary(t), { a, b, id } = fixture(home), folder = join(home, '.swapdesk'); mkdirSync(folder);
  const path = join(folder, 'codex-history.sqlite'), writer = new DatabaseSync(path);
  writer.exec('CREATE TABLE selections(session_id TEXT PRIMARY KEY, ignored TEXT NOT NULL)'); writer.prepare('INSERT INTO selections VALUES (?,?)').run(id, '{}');
  writer.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0'); writer.prepare('UPDATE selections SET ignored=? WHERE session_id=?').run(' { } ', id);
  try {
    assert.ok(existsSync(path + '-wal')); assert.ok(existsSync(path + '-shm'));
    const before = inventory(home, true); assert.equal(prepareCodexResume(home, b, [a, b], ['resume', id], true), null); assert.deepEqual(inventory(home, true), before);
  } finally { writer.close(); }
});

test('public Codex dry-run preserves both source identity refusal after native probe and changed app Goal ledger close failures', t => {
  const home = temporary(t), { a, b, id, path } = fixture(home); goal(a.directory, id);
  prepareCodexResume(home, b, [a, b], ['resume', id]);
  const ledger = join(home, '.swapdesk', 'codex-goals.sqlite'), ledgerBytes = readFileSync(ledger), sourceBytes = readFileSync(path), destination = join(b.directory, 'sessions', `rollout-${id}.jsonl`), targetBytes = readFileSync(destination);
  const beforeSourceGoal = readFileSync(join(a.directory, 'goals_1.sqlite')), beforeTargetGoal = readFileSync(join(b.directory, 'goals_1.sqlite'));
  writeFileSync(path, Buffer.concat([sourceBytes, Buffer.from('{"type":"event_msg","payload":{"type":"synthetic","phase":"before-probe"}}\n')]));
  const appended = Buffer.concat([readFileSync(path), Buffer.from('{"type":"event_msg","payload":{"type":"synthetic","phase":"external"}}\n')]);
  const run = childProcess.spawnSync; let probed = false;
  const mock = t.mock.method(childProcess, 'spawnSync', (...args: any[]) => {
    if (!probed && args[1]?.[0] === 'probe') {
      probed = true; renameSync(path, path + '.preserved'); writeFileSync(path, appended, { flag: 'wx', mode: 0o600 }); renameSync(ledger, ledger + '.preserved'); writeFileSync(ledger, ledgerBytes, { flag: 'wx', mode: 0o600 });
      const result = (run as any)(...args); assert.equal(result.status, 0, 'The real probe checks filesystem capability; the public source identity guard must refuse afterward.'); return result;
    }
    return (run as any)(...args);
  }); syncBuiltinESMExports();
  try {
    assert.throws(() => prepareCodexResume(home, b, [a, b], ['resume', id], true), error => {
      assert.ok(error instanceof AggregateError);
      const messages = (failure: unknown): string => failure instanceof AggregateError ? failure.errors.map(messages).join('\n') : String(failure);
      const text = messages(error); assert.match(text, /대화의 원본 기록이 준비 중 변경/); assert.match(text, /읽기 전용 SQLite 원본이 변경/); return true;
    });
  } finally { mock.mock.restore(); syncBuiltinESMExports(); }
  assert.ok(probed); assert.deepEqual(readFileSync(path), appended); assert.deepEqual(readFileSync(path + '.preserved'), Buffer.concat([sourceBytes, Buffer.from('{"type":"event_msg","payload":{"type":"synthetic","phase":"before-probe"}}\n')])); assert.deepEqual(readFileSync(destination), targetBytes);
  assert.deepEqual(readFileSync(ledger), ledgerBytes); assert.deepEqual(readFileSync(ledger + '.preserved'), ledgerBytes);
  assert.deepEqual(readFileSync(join(a.directory, 'goals_1.sqlite')), beforeSourceGoal); assert.deepEqual(readFileSync(join(b.directory, 'goals_1.sqlite')), beforeTargetGoal);
});

test('Goal close preserves an explicit cause even when its readonly ledger or entire Goal state is absent', t => {
  for (const state of ['no Goal', 'source Goal only', 'readonly ledger'] as const) {
    const home = temporary(t), { a, b, id } = fixture(home);
    if (state !== 'no Goal') goal(a.directory, id);
    if (state === 'readonly ledger') prepareCodexResume(home, b, [a, b], ['resume', id]);
    const before = inventory(home, true), prepared = prepareCodexGoal(home, b.directory, [a.directory], id, [], undefined, true), cause = new Error('owned caller refusal');
    assert.throws(() => prepared.close(cause), error => error === cause); prepared.close(); assert.deepEqual(inventory(home, true), before);
  }
});

test('Codex Goal dry-run retains conflict and native continuation compatibility refusals without changing any bytes', t => {
  for (const problem of ['conflicting Goal', 'incompatible continuation'] as const) {
    const home = temporary(t), { a, b, id } = fixture(home); goal(a.directory, id);
    if (problem === 'conflicting Goal') goal(b.directory, id, 'paused');
    else {
      change(a.directory, 'INSERT INTO thread_goal_continuation_deferrals VALUES (?)', id);
      const target = dbAt(b.directory); target.exec('DELETE FROM _sqlx_migrations WHERE version=2; DROP TABLE thread_goal_continuation_deferrals'); target.close();
    }
    const before = inventory(home);
    assert.throws(() => prepareCodexResume(home, b, [a, b], ['resume', id], true), problem === 'conflicting Goal' ? /Goal.*다르게/ : /자동 재개 상태/);
    assert.deepEqual(inventory(home), before); assert.equal(existsSync(join(home, '.swapdesk', 'codex-goals.sqlite')), false);
  }
});

test('a damaged Codex config stops the resume without repeating a line of it', t => {
  const home = temporary(t), { a, b, id } = fixture(home); goal(a.directory, id);
  writeFileSync(join(b.directory, 'config.toml'), 'experimental_bearer_token = "private-value\n');
  assert.throws(() => prepareCodexResume(home, b, [a, b], ['resume', id]), { message: `${join(b.directory, 'config.toml')} 파일의 형식이 잘못되어 사용할 수 없습니다. 파일을 고친 뒤 다시 시도하세요. 파일은 바꾸지 않았습니다.` });
});

test('Codex refusal recognizes every config spelling before creating history or Goal state', t => {
  for (const override of storageOverrides) {
    const home = temporary(t), { a, b, id, path } = fixture(home); goal(a.directory, id);
    const before = readFileSync(path), originalGoal = readFileSync(join(a.directory, 'goals_1.sqlite'));
    assert.throws(() => prepareCodexResume(home, b, [a, b], [...override, 'resume', id]), /sqlite_home/);
    assert.deepEqual(readFileSync(path), before); assert.deepEqual(readFileSync(join(a.directory, 'goals_1.sqlite')), originalGoal);
    assert.equal(existsSync(join(b.directory, 'sessions')), false); assert.equal(existsSync(join(b.directory, 'goals_1.sqlite')), false);
    assert.equal(existsSync(join(b.directory, '.swapdesk-publications')), false);
    assert.equal(existsSync(join(home, '.swapdesk', 'codex-history.sqlite')), false);
    assert.equal(existsSync(join(home, '.swapdesk', 'codex-goals.sqlite')), false);
  }
});

test('Codex config guards do not interpret prompt text or other option values as storage overrides', t => {
  for (const args of [
    ['resume', 'sqlite_home="prompt"'], ['--model', 'sqlite_home="model"'],
    ['--', '--config=sqlite_home="literal"'], ['--', '-c', 'sqlite_home="literal"'],
    ['-c', 'notice="sqlite_home=example"'],
  ]) {
    const home = temporary(t), { a, b, id } = fixture(home); goal(a.directory, id);
    const prepared = prepareCodexGoal(home, b.directory, [a.directory], id, args);
    try { prepared.apply(); } finally { prepared.close(); }
    assert.deepEqual(row(b.directory, id), row(a.directory, id));
  }
});
function fixture(home: string, id = randomUUID()) {
  const a = account(home, { provider: 'codex', identity: 'fixture-codex-a' }), b = account(home, { provider: 'codex', identity: 'fixture-codex-b' });
  const path = join(a.directory, 'sessions', `rollout-${id}.jsonl`); mkdirSync(join(a.directory, 'sessions'));
  writeFileSync(path, JSON.stringify({ type: 'session_meta', payload: { id } }) + '\n');
  return { a, b, id, path };
}
function dbAt(directory: string) {
  const path = join(directory, 'goals_1.sqlite'), fresh = !existsSync(path), db = new DatabaseSync(path);
  if (fresh) db.exec(schema); return db;
}
function goal(directory: string, id: string, status = 'active') {
  const db = dbAt(directory);
  try { db.prepare('INSERT INTO thread_goals VALUES (?,?,?,?,?,?,?,?,?)').run(id, randomUUID(), 'Preserve the original goal', status, 100000, 12345, 98, 1000, 2000); }
  finally { db.close(); }
}
function row(directory: string, id: string) {
  const db = dbAt(directory);
  try { const statement = db.prepare('SELECT * FROM thread_goals WHERE thread_id=?'); statement.setReadBigInts(true); return statement.get(id); }
  finally { db.close(); }
}
function change(directory: string, sql: string, id: string) { const db = dbAt(directory); try { db.prepare(sql).run(id); } finally { db.close(); } }

test('Goal failure after transcript publication retains both versions and blocks a partial resume after restart', t => {
  const home = temporary(t), { a, b, id, path } = fixture(home); goal(a.directory, id);
  const source = readFileSync(path), run = childProcess.spawnSync;
  let published = false;
  const mock = t.mock.method(childProcess, 'spawnSync', (...args: any[]) => {
    const result = (run as any)(...args);
    if (!published && args[1]?.[0] === 'publish' && result.status === 0) { published = true; change(a.directory, 'UPDATE thread_goals SET tokens_used=20000 WHERE thread_id=?', id); }
    return result;
  }); syncBuiltinESMExports();
  try { assert.throws(() => prepareCodexResume(home, b, [a, b], ['resume', id]), /준비 중 변경/); }
  finally { mock.mock.restore(); syncBuiltinESMExports(); }
  assert.ok(published);
  const destination = join(b.directory, 'sessions', `rollout-${id}.jsonl`);
  assert.deepEqual(readFileSync(path), source); assert.deepEqual(readFileSync(destination), source); assert.equal(row(b.directory, id), undefined);
  assert.throws(() => assertPublicationHistory(b.directory, destination), /충돌|중단/);
  assert.throws(() => prepareCodexResume(home, b, [a, b], ['resume', id]), /충돌|중단|이전 준비/);
  const [journal] = conversationRecords(b.directory);
  assert.equal(journal.phase, 'conflict');
  assert.equal(journal.transactions[0].incomingSize, source.length);
  reconcileConversationRecords(b.directory, id);
  assert.deepEqual(conversationRecords(b.directory), []);
  assertPublicationHistory(b.directory, destination);
  prepareCodexResume(home, b, [a, b], ['resume', id]);
  assert.deepEqual(row(b.directory, id), row(a.directory, id));
  assert.equal(prepareCodexResume(home, b, [a, b], ['resume', id]), null);
});

test('installed Codex launcher restores only the resumed goal with exact accounting and without touching auth', async t => {
  const home = temporary(t), { a, b, id, path } = fixture(home), unrelated = randomUUID();
  prepareCodexResume(home, b, [a, b], ['resume', id]);
  goal(a.directory, id); goal(a.directory, unrelated); goal(b.directory, unrelated, 'paused');
  const original = readFileSync(path), savedOther = row(b.directory, unrelated);
  writeFileSync(join(b.directory, 'auth.json'), 'selected auth');
  const store = new Store(join(home, '.swapdesk')); store.state.accounts = [a, b]; store.state.active.codex = b.id;
  const cli = join(home, 'fixture');
  writeFileSync(cli, identityCliFixture([a, b], `const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync((process.env.CODEX_SQLITE_HOME||process.env.CODEX_HOME)+'/goals_1.sqlite');console.log(JSON.stringify(db.prepare('SELECT * FROM thread_goals WHERE thread_id=?').get(process.argv[3])));db.close();`), { mode: 0o700 });
  store.state.settings.codexPath = cli; store.save();
  const integration = new TerminalIntegration(home, store.directory, process.execPath, resolve('dist-electron/launcher.cjs')); await integration.install('zsh', { codex: cli });
  const result = spawnSync(join(integration.bin, 'codex'), ['resume', id], { cwd: home, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr); assert.equal(JSON.parse(result.stdout).tokens_used, 12345);
  assert.deepEqual(row(join(store.directory,'workspaces/codex'), id), row(a.directory, id)); assert.equal(row(b.directory,id),undefined); assert.deepEqual(row(b.directory, unrelated), savedOther);
  assert.deepEqual(readFileSync(path), original); assert.equal(readFileSync(join(b.directory, 'auth.json'), 'utf8'), 'selected auth');
});

test('installed Codex launcher rejects every storage override before starting the CLI and permits matching prompt text', async t => {
  const home = temporary(t), { a, b, id, path } = fixture(home); goal(a.directory, id);
  const source = readFileSync(path), sourceGoal = readFileSync(join(a.directory, 'goals_1.sqlite'));
  const store = new Store(join(home, '.swapdesk')); store.state.accounts = [a, b]; store.state.active.codex = b.id;
  const cli = join(home, 'fixture'); writeFileSync(cli, identityCliFixture([a, b], `require('node:fs').writeFileSync(process.env.CODEX_HOME+'/cli-started','started');console.log('CODEX_STARTED');`), { mode: 0o700 });
  store.state.settings.codexPath = cli; store.save();
  const integration = new TerminalIntegration(home, store.directory, process.execPath, resolve('dist-electron/launcher.cjs')); await integration.install('zsh', { codex: cli });
  for (const override of storageOverrides) {
    const result = spawnSync(join(integration.bin, 'codex'), [...override, 'resume', id], { cwd: home, encoding: 'utf8', timeout: 10_000 });
    assert.equal(result.status, 1, result.stderr); assert.match(result.stderr, /sqlite_home/); assert.doesNotMatch(result.stdout, /CODEX_STARTED/);
    assert.equal(existsSync(join(b.directory, 'cli-started')), false); assert.equal(existsSync(join(b.directory, 'sessions')), false);
    assert.equal(existsSync(join(b.directory, 'goals_1.sqlite')), false); assert.equal(existsSync(join(b.directory, '.swapdesk-publications')), false);
    assert.equal(existsSync(join(home, '.swapdesk', 'codex-history.sqlite')), false); assert.equal(existsSync(join(home, '.swapdesk', 'codex-goals.sqlite')), false);
    assert.deepEqual(readFileSync(path), source); assert.deepEqual(readFileSync(join(a.directory, 'goals_1.sqlite')), sourceGoal);
  }
  const prompt = spawnSync(join(integration.bin, 'codex'), ['resume', id, 'sqlite_home="prompt text"'], { cwd: home, encoding: 'utf8', timeout: 10_000 });
  assert.equal(prompt.status, 0, prompt.stderr); assert.match(prompt.stdout, /CODEX_STARTED/); assert.equal(existsSync(join(b.directory, 'cli-started')), true);
  assert.deepEqual(row(join(store.directory,'workspaces/codex'), id), row(a.directory, id)); assert.equal(existsSync(join(b.directory,'goals_1.sqlite')),false); assert.deepEqual(readFileSync(path), source);
});

test('fresh Goal stores preserve all statuses, nullable budgets, large counters and native continuation deferrals', t => {
  const home = temporary(t);
  for (const status of ['active', 'paused', 'blocked', 'usage_limited', 'budget_limited', 'complete']) {
    const { a, b, id } = fixture(home); goal(a.directory, id, status);
    change(a.directory, 'UPDATE thread_goals SET token_budget=NULL,tokens_used=9007199254740993 WHERE thread_id=?', id);
    change(a.directory, 'INSERT INTO thread_goal_continuation_deferrals VALUES (?)', id);
    const other = randomUUID(); goal(a.directory, other);
    prepareCodexResume(home, b, [a, b], ['resume', id]);
    assert.deepEqual(row(b.directory, id), row(a.directory, id)); assert.equal(row(b.directory, other), undefined);
    const db = dbAt(b.directory); assert.ok(db.prepare('SELECT * FROM thread_goal_continuation_deferrals WHERE thread_id=?').get(id)); db.close();
  }
});

test('A to B to A carries progress, pauses and clears without resurrecting an old Goal', t => {
  const home = temporary(t), { a, b, id } = fixture(home); goal(a.directory, id);
  prepareCodexResume(home, b, [a, b], ['resume', id]);
  change(b.directory, "UPDATE thread_goals SET tokens_used=30000,time_used_seconds=250,status='paused',updated_at_ms=3000 WHERE thread_id=?", id);
  prepareCodexResume(home, a, [a, b], ['resume', id]); assert.deepEqual(row(a.directory, id), row(b.directory, id));
  change(a.directory, 'DELETE FROM thread_goals WHERE thread_id=?', id);
  prepareCodexResume(home, b, [a, b], ['resume', id]); assert.equal(row(b.directory, id), undefined);
  assert.equal(prepareCodexResume(home, a, [a, b], ['resume', id]), null); assert.equal(row(a.directory, id), undefined);
});

test('Goal conflicts stop before copying a new rollout and concurrent source changes never overwrite the target', t => {
  const home = temporary(t), { a, b, id } = fixture(home); goal(a.directory, id); goal(b.directory, id, 'paused');
  const before = row(b.directory, id);
  assert.throws(() => prepareCodexResume(home, b, [a, b], ['resume', id]), /Goal.*다르게/);
  assert.ok(!existsSync(join(b.directory, 'sessions'))); assert.deepEqual(row(b.directory, id), before);
  change(b.directory, 'DELETE FROM thread_goals WHERE thread_id=?', id);
  const pending = prepareCodexGoal(home, b.directory, [a.directory], id);
  try { change(a.directory, 'UPDATE thread_goals SET tokens_used=20000 WHERE thread_id=?', id); assert.throws(() => pending.apply(), /준비 중 변경/); }
  finally { pending.close(); }
  assert.equal(row(b.directory, id), undefined);
});

test('explicit conflict selection preserves accounting, remembers the choice and refuses a stale choice', t => {
  const home = temporary(t), { a, b, id } = fixture(home); goal(a.directory, id);
  prepareCodexResume(home, b, [a, b], ['resume', id]);
  change(a.directory, 'UPDATE thread_goals SET tokens_used=15000 WHERE thread_id=?', id);
  change(b.directory, 'UPDATE thread_goals SET tokens_used=30000 WHERE thread_id=?', id);
  const conflict = () => {
    try { prepareCodexResume(home, b, [a, b], ['resume', id]); assert.fail('Expected conflict'); }
    catch (error) { assert.ok(error instanceof CodexGoalConflict); return error; }
  };
  const first = conflict();
  change(a.directory, 'UPDATE thread_goals SET time_used_seconds=200 WHERE thread_id=?', id);
  assert.throws(() => prepareCodexResume(home, b, [a, b], ['resume', id], false, { profile: a.directory, expected: first.expected }), /선택하는 동안/);
  assert.equal(row(b.directory, id)?.tokens_used, 30000n);
  const second = conflict();
  prepareCodexResume(home, b, [a, b], ['resume', id], false, { profile: a.directory, expected: second.expected });
  assert.deepEqual(row(b.directory, id), row(a.directory, id));
  assert.equal(prepareCodexResume(home, b, [a, b], ['resume', id]), null);
});

test('installed terminal launcher reads the shared Goal and preserves stale account-local Goal stores', async t => {
  const home = temporary(t), { a, b, id } = fixture(home); goal(a.directory,id); goal(b.directory,id,'paused');
  const beforeA=readFileSync(join(a.directory,'goals_1.sqlite')), beforeB=readFileSync(join(b.directory,'goals_1.sqlite'));
  const store=new Store(join(home,'.swapdesk'));store.state.accounts=[a,b];store.state.active.codex=b.id;
  const cli=join(home,'fixture');writeFileSync(cli,identityCliFixture([a,b],`const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync(process.env.CODEX_SQLITE_HOME+'/goals_1.sqlite',{readOnly:true});console.log(JSON.stringify(db.prepare('SELECT status,tokens_used FROM thread_goals WHERE thread_id=?').get(process.argv[3])));db.close();`),{mode:0o700});
  store.state.settings.codexPath=cli;store.save();
  const integration=new TerminalIntegration(home,store.directory,process.execPath,resolve('dist-electron/launcher.cjs'));await integration.install('zsh',{codex:cli});
  for (const selected of [b,a,b]) {
    store.state.active.codex=selected.id;store.save();
    const result=spawnSync(join(integration.bin,'codex'),['resume',id],{cwd:home,encoding:'utf8'});
    assert.equal(result.status,0,result.stderr);assert.deepEqual(JSON.parse(result.stdout),{status:'active',tokens_used:12345});
    assert.deepEqual(readFileSync(join(a.directory,'goals_1.sqlite')),beforeA);assert.deepEqual(readFileSync(join(b.directory,'goals_1.sqlite')),beforeB);
  }
});

test('unsupported or linked Goal stores are refused and parent goals are not inherited by a different session', t => {
  const home = temporary(t), { a, b, id } = fixture(home); goal(a.directory, id);
  change(a.directory, 'UPDATE _sqlx_migrations SET checksum=X\'00\' WHERE version=2 AND ? IS NOT NULL', id);
  assert.throws(() => prepareCodexResume(home, b, [a, b], ['resume', id]), /지원하지/); assert.ok(!existsSync(join(b.directory, 'sessions')));
  const second = fixture(home); goal(second.a.directory, randomUUID());
  prepareCodexResume(home, second.b, [second.a, second.b], ['resume', second.id]); assert.ok(!existsSync(join(second.b.directory, 'goals_1.sqlite')));
  const linked = fixture(home); goal(linked.a.directory, linked.id);
  symlinkSync(join(linked.a.directory, 'goals_1.sqlite'), join(linked.b.directory, 'goals_1.sqlite'));
  assert.throws(() => prepareCodexResume(home, linked.b, [linked.a, linked.b], ['resume', linked.id]), /일반 파일/);
  const dangling = fixture(home); symlinkSync(join(home, 'missing'), join(dangling.b.directory, 'goals_1.sqlite'));
  assert.throws(() => prepareCodexResume(home, dangling.b, [dangling.a, dangling.b], ['resume', dangling.id]), /일반 파일/);
});

test('choosing a conversation branch excludes the other branch Goal from recovery', t => {
  const home = temporary(t), { a, b, id, path } = fixture(home), original = join(home,'.codex');
  mkdirSync(join(original,'sessions'),{recursive:true});
  writeFileSync(join(original,'sessions',`rollout-${id}.jsonl`),readFileSync(path,'utf8')+'{"type":"other-branch"}\n');
  writeFileSync(path,readFileSync(path,'utf8')+'{"type":"selected-branch"}\n');
  goal(original,id,'active');goal(a.directory,id,'paused');
  const sourceGoal=row(a.directory,id), otherGoal=row(original,id);
  let conflict:CodexHistoryConflict;
  try {prepareCodexResume(home,b,[a,b],['resume',id]);assert.fail();}catch(error){assert.ok(error instanceof CodexHistoryConflict);conflict=error;}
  prepareCodexResume(home,b,[a,b],['resume',id],false,undefined,{[id]:{path,expected:conflict.expected}});
  assert.deepEqual(row(b.directory,id),sourceGoal);assert.deepEqual(row(original,id),otherGoal);
  assert.equal(prepareCodexResume(home,b,[a,b],['resume',id]),null);
});

test('Goal batch source database reads stay constant as selected Goal count increases', t => {
  const home = temporary(t), { a, id } = fixture(home), ids = [id, ...Array.from({ length: 9 }, () => randomUUID())];
  for (const thread of ids) goal(a.directory, thread);
  const source = join(a.directory, 'goals_1.sqlite'), db = dbAt(a.directory);
  try { db.exec('CREATE TABLE padding(value BLOB); INSERT INTO padding VALUES(zeroblob(2097152))'); } finally { db.close(); }
  const stamp = lstatSync(source), read = fs.readSync;
  const measure = (selected: string[]) => {
    const target = account(home, { provider: 'codex' }); let bytes = 0;
    const mock = t.mock.method(fs, 'readSync', (...args: any[]) => {
      const count = (read as any)(...args), stat = fs.fstatSync(args[0]);
      if (stat.dev === stamp.dev && stat.ino === stamp.ino) bytes += count;
      return count;
    }); syncBuiltinESMExports();
    try {
      const prepared = prepareCodexGoals(home, target.directory, [a.directory], selected);
      try { assert.equal(prepared.apply(), true); } finally { prepared.close(); }
    } finally { mock.mock.restore(); syncBuiltinESMExports(); }
    return bytes;
  };
  const one = measure(ids.slice(0, 1)), ten = measure(ids);
  t.diagnostic(`Source database ${stamp.size} B: 1 Goal ${one} B; 10 Goals ${ten} B`);
  assert.ok(one >= stamp.size, 'Measure real reads of the provider database.');
  assert.equal(ten, one, 'Additional Goal rows reuse the same private snapshot and source verification pass.');
});

test('Goal batch refuses a later conflict before publishing earlier Goals', t => {
  const home = temporary(t), { a, b, id } = fixture(home), second = randomUUID();
  goal(a.directory, id); goal(a.directory, second); goal(b.directory, second, 'paused');
  const source = inventory(a.directory, true), target = inventory(b.directory, true);
  assert.throws(() => prepareCodexGoals(home, b.directory, [a.directory], [id, second]), CodexGoalConflict);
  assert.deepEqual(inventory(a.directory, true), source); assert.deepEqual(inventory(b.directory, true), target);
  const ledger = new DatabaseSync(join(home, '.swapdesk', 'codex-goals.sqlite'), { readOnly: true });
  try { assert.equal(ledger.prepare('SELECT count(*) AS count FROM goals').get()?.count, 0); } finally { ledger.close(); }
});

test('Goal batch verifies every selected source before publishing any target row', t => {
  const home = temporary(t), { a, b, id } = fixture(home), second = randomUUID(); goal(a.directory, id); goal(a.directory, second);
  const prepared = prepareCodexGoals(home, b.directory, [a.directory], [id, second]);
  try {
    change(a.directory, 'UPDATE thread_goals SET tokens_used=20000 WHERE thread_id=?', second);
    assert.throws(() => prepared.apply(), /준비 중 변경/);
  } finally { prepared.close(); }
  assert.equal(existsSync(join(b.directory, 'goals_1.sqlite')), false);
  const ledger = new DatabaseSync(join(home, '.swapdesk', 'codex-goals.sqlite'), { readOnly: true });
  try { assert.equal(ledger.prepare('SELECT count(*) AS count FROM goals').get()?.count, 0); } finally { ledger.close(); }
});

test('Goal batch rolls back every target and ledger row when a later target write fails', t => {
  const home = temporary(t), { a, b, id } = fixture(home), second = randomUUID(); goal(a.directory, id); goal(a.directory, second);
  const target = dbAt(b.directory); try { target.exec('CREATE UNIQUE INDEX single_status ON thread_goals(status)'); } finally { target.close(); }
  const prepared = prepareCodexGoals(home, b.directory, [a.directory], [id, second]);
  try { assert.throws(() => prepared.apply(), /UNIQUE constraint/); } finally { prepared.close(); }
  assert.equal(row(b.directory, id), undefined); assert.equal(row(b.directory, second), undefined);
  const ledger = new DatabaseSync(join(home, '.swapdesk', 'codex-goals.sqlite'), { readOnly: true });
  try { assert.equal(ledger.prepare('SELECT count(*) AS count FROM goals').get()?.count, 0); } finally { ledger.close(); }
});

test('Goal batch preserves provider WAL and SHM while migrating each logical Goal once', t => {
  const home = temporary(t), { a, b, id } = fixture(home), second = randomUUID(); goal(a.directory, id); goal(a.directory, second, 'blocked');
  const writer = dbAt(a.directory); writer.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0');
  writer.prepare('UPDATE thread_goals SET tokens_used=9007199254740993,token_budget=NULL WHERE thread_id=?').run(second);
  writer.prepare('INSERT INTO thread_goal_continuation_deferrals VALUES (?)').run(second);
  try {
    const before = inventory(a.directory, true), prepared = prepareCodexGoals(home, b.directory, [a.directory], [id, second, id, randomUUID()]);
    try { assert.equal(prepared.apply(), true); } finally { prepared.close(); }
    assert.deepEqual(inventory(a.directory, true), before);
    const target = dbAt(b.directory);
    try {
      assert.equal(target.prepare('SELECT count(*) AS count FROM thread_goals').get()?.count, 2);
      const select = target.prepare('SELECT tokens_used,token_budget,status FROM thread_goals WHERE thread_id=?'); select.setReadBigInts(true);
      assert.deepEqual({ ...select.get(second) }, { tokens_used: 9007199254740993n, token_budget: null, status: 'blocked' });
      assert.ok(target.prepare('SELECT thread_id FROM thread_goal_continuation_deferrals WHERE thread_id=?').get(second));
    } finally { target.close(); }
    const ledger = new DatabaseSync(join(home, '.swapdesk', 'codex-goals.sqlite'), { readOnly: true });
    try { assert.equal(ledger.prepare('SELECT count(*) AS count FROM goals').get()?.count, 2); } finally { ledger.close(); }
  } finally { writer.close(); }
});

test('first encounter with a populated profile preserves the existing shared Goal until a choice is applied', t => {
  for (const order of ['active', 'paused']) {
    const home = temporary(t), { a, b, id } = fixture(home);
    const shared = account(home, { provider: 'codex' }).directory;
    goal(a.directory, id, order);
    goal(b.directory, id, order === 'active' ? 'paused' : 'active');
    change(a.directory, 'UPDATE thread_goals SET tokens_used=100,updated_at_ms=500 WHERE thread_id=?', id);
    change(b.directory, 'UPDATE thread_goals SET tokens_used=3,updated_at_ms=100 WHERE thread_id=?', id);
    const first = prepareCodexGoal(home, shared, [a.directory], id);
    try { first.apply(); } finally { first.close(); }
    const before = [shared, a.directory, b.directory].map(path => inventory(path, true));
    let conflict: CodexGoalConflict | undefined;
    assert.throws(() => prepareCodexGoal(home, shared, [b.directory], id), error => {
      if (!(error instanceof CodexGoalConflict)) return false;
      conflict = error;
      return error.id === id && error.choices.length === 2;
    });
    assert.deepEqual([shared, a.directory, b.directory].map(path => inventory(path, true)), before);
    const choice = prepareCodexGoal(home, shared, [b.directory], id, [], { profile: shared, expected: conflict!.expected });
    try { assert.equal(choice.apply(), false); } finally { choice.close(); }
    const again = prepareCodexGoal(home, shared, [b.directory], id);
    try { assert.equal(again.apply(), false); } finally { again.close(); }
    assert.deepEqual(row(shared, id), row(a.directory, id));
    assert.deepEqual([a.directory, b.directory].map(path => inventory(path, true)), before.slice(1));
  }
});

test('a workspace folder with no transcript IDs does not open unrelated Goal databases', t => {
  const home = temporary(t), { a, b } = fixture(home);
  writeFileSync(join(a.directory, 'goals_1.sqlite'), 'unsupported database');
  const plan = prepareCodexGoals(home, b.directory, [a.directory], []);
  try { assert.equal(plan.apply(), false); } finally { plan.close(); }
  assert.equal(existsSync(join(home, '.swapdesk', 'codex-goals.sqlite')), false);
});

for (const phase of ['before', 'after'] as const) test(`an interruption ${phase} initial branch publication cannot pair the old transcript with the new Goal`, async t => {
  let c: Controller | undefined;
  t.after(() => c?.shutdown());
  const home = fs.realpathSync(temporary(t)), { a, b, id, path } = fixture(home);
  const relative = `sessions/rollout-${id}.jsonl`, header = readFileSync(path, 'utf8');
  const original = header + '{"type":"event_msg","payload":{"text":"original"}}\n';
  const incoming = header + '{"type":"event_msg","payload":{"text":"incoming"}}\n';
  writeFileSync(path, original);
  mkdirSync(join(b.directory, 'sessions'));
  writeFileSync(join(b.directory, relative), incoming);
  goal(a.directory, id, 'active'); goal(b.directory, id, 'paused');
  const directory = join(home, '.swapdesk'), entry = resolve('dist-electron/launcher.cjs');
  const other = account(home, { provider: 'codex' });
  new Store(directory).commit({ accounts: [a, b, other] });
  const guard = profileGuard(home, directory, () => [a, b, other]);
  let interrupted = false;
  const workspace = new SharedWorkspace(home, directory, entry, guard, async (binary, request, options) => {
    if (!interrupted && request.argv[0] === 'publish') {
      interrupted = true;
      if (phase === 'before') return { status: 1, stdout: '', stderr: 'fixture publication failed' };
      const result = await runConversationNative(binary, request, options);
      change(b.directory, 'UPDATE thread_goals SET tokens_used=321 WHERE thread_id=?', id);
      return result;
    }
    return runConversationNative(binary, request, options);
  });
  t.after(() => workspace.close());
  const shared = await workspace.prepare(a);
  const choose = async (owner: SharedWorkspace, source = b) => {
    const review = await owner.inspect(source);
    assert(review.conflicts.some(item => item.kind === 'goal'));
    return owner.resolve(source, review.revision, review.conflicts.map(item => ({ path: item.path, use: 'original' })));
  };
  await assert.rejects(choose(workspace));
  assert(interrupted);
  await workspace.close();
  assert.equal(readFileSync(join(shared.directory, relative), 'utf8'), phase === 'before' ? original : incoming);
  assert.equal(readFileSync(join(b.directory, relative), 'utf8'), incoming);
  assert.deepEqual(row(shared.directory, id), row(a.directory, id));
  reconcileConversationRecords(shared.directory, id, entry, { home, directory });
  assert.throws(() => prepareCodexResume(home, shared, [], ['resume', id], true), /Goal/);
  const host = { openFolder: async () => {}, pickDirectory: async () => null, setLaunchAtLogin() {}, copyText: async () => {}, readText: async () => '' };
  c = new Controller(home, directory, host, () => {});
  const reopened = c.workspace;
  c.profileRoots.access(c.store.state.accounts[2], c.store.state.accounts);
  await removeAccount(c, other.id);
  renameSync(b.directory, b.directory + '-moved');
  try { await assert.rejects(removeAccount(c, b.id), /Goal 선택/); }
  finally { renameSync(b.directory + '-moved', b.directory); }
  assert.deepEqual(c.store.state.accounts.map(item => item.id), [a.id, b.id]);
  if (phase === 'after') await assert.rejects(reopened.inspectDetach([a, b]), /Goal 선택/);
  await choose(reopened, c.store.state.accounts[1]);
  await removeAccount(c, b.id);
  if (phase === 'after') assert.equal((await reopened.inspectDetach(c.store.state.accounts)).status, 'connected');
  assert.equal(readFileSync(join(shared.directory, relative), 'utf8'), incoming);
  assert.deepEqual(row(shared.directory, id), row(b.directory, id));
  assert.equal(prepareCodexResume(home, shared, [], ['resume', id], true), null);
});

test('account workspace inspection resolves a new Goal, preserves both source DBs and can restore an old retained choice', async t => {
  const home = fs.realpathSync(temporary(t)), { a, b, id, path } = fixture(home);
  mkdirSync(join(b.directory, 'sessions'));
  writeFileSync(join(b.directory, 'sessions', `rollout-${id}.jsonl`), readFileSync(path));
  goal(a.directory, id, 'active'); goal(b.directory, id, 'paused');
  change(b.directory, 'UPDATE thread_goals SET tokens_used=9007199254740995 WHERE thread_id=?', id);
  const directory = join(home, '.swapdesk'); mkdirSync(directory, { recursive: true });
  const workspace = new SharedWorkspace(home, directory, resolve('dist-electron/launcher.cjs'), profileGuard(home, directory, () => [a, b]));
  t.after(() => workspace.close());
  const shared = (await workspace.prepare(a)).directory;
  await assert.rejects(workspace.prepare(b), (error: Error) => error instanceof CodexGoalConflict && error.id === id && conflictAccount(error.message, [a, b], b.id) === b);
  const inspection = await workspace.inspect(b);
  assert.deepEqual(inspection.conflicts.map(item => item.path), [`Goal/${id}`]);
  assert.match(inspection.conflicts[0].original, /paused/);
  assert.match(inspection.conflicts[0].shared, /active/);
  const command = { type: 'account.workspace.inspect' as const, id: b.id };
  const { conflicts } = unwrapCommandResult(command, { ok: true, value: inspection });
  assert.deepEqual(conflicts[0].goal?.original, { path: join(b.directory, 'goals_1.sqlite'), status: 'paused',
    objective: 'Preserve the original goal', tokensUsed: '9007199254740995', tokenBudget: '100000', timeUsedSeconds: '98', updatedAt: '2000', deferred: false });
  assert.equal(conflicts[0].goal?.shared.status, 'active');
  const choose = [{ path: `Goal/${id}`, use: 'shared' as const }];
  await assert.rejects(workspace.resolve(b, inspection.revision), /명시/);
  change(b.directory, 'UPDATE thread_goals SET tokens_used=3 WHERE thread_id=?', id);
  await assert.rejects(workspace.resolve(b, inspection.revision, choose), /변경/);
  const before = [a, b].map(item => readFileSync(join(item.directory, 'goals_1.sqlite')));
  const fresh = await workspace.inspect(b);
  await workspace.resolve(b, fresh.revision, choose);
  assert.deepEqual(row(shared, id), row(a.directory, id));
  assert.deepEqual((await workspace.inspect(b)).conflicts, []);
  change(shared, 'UPDATE thread_goals SET tokens_used=77 WHERE thread_id=?', id);
  assert.deepEqual((await workspace.inspect(b)).conflicts, [], 'continuing the chosen Goal keeps the choice');
  const ledger = join(directory, 'shared-workspace.json');
  const previousVersion = JSON.parse(readFileSync(ledger, 'utf8'));
  delete previousVersion.accounts[b.id].reviewed;
  writeFileSync(ledger, JSON.stringify(previousVersion));
  const history = await workspace.inspect(b);
  assert.deepEqual(history.conflicts.map(item => item.path), [`Goal/${id}`]);
  await workspace.resolve(b, history.revision, [{ path: choose[0].path, use: 'original' }]);
  assert.deepEqual(row(shared, id), row(b.directory, id));
  assert.deepEqual([a, b].map(item => readFileSync(join(item.directory, 'goals_1.sqlite'))), before);
  change(shared, 'UPDATE thread_goals SET tokens_used=78 WHERE thread_id=?', id);
  assert.deepEqual((await workspace.inspect(b)).conflicts, [], 'continuing the restored Goal keeps the choice');
});

test('retained Goal inspection excludes an empty profile that never held the Goal', t => {
  const home = temporary(t), { a, b, id } = fixture(home);
  goal(a.directory, id);
  const connected = prepareCodexGoal(home, a.directory, [b.directory], id);
  try { connected.apply(); } finally { connected.close(); }
  const inspected = prepareCodexGoals(home, a.directory, [b.directory], [id], [], undefined, true, {
    retained: true, conflict() { assert.fail('An empty profile has no preserved deletion to choose.'); },
  });
  inspected.close();
  assert.equal(row(a.directory, id)!.status, 'active');
});

test('installed codex resume can cancel then choose a first-connection Goal and repeat without another prompt', async t => {
  const home = fs.realpathSync(temporary(t)), { a, b, id, path } = fixture(home);
  mkdirSync(join(b.directory, 'sessions'));
  writeFileSync(join(b.directory, 'sessions', `rollout-${id}.jsonl`), readFileSync(path));
  goal(a.directory, id); goal(b.directory, id, 'paused');
  const before = [a, b].map(account => readFileSync(join(account.directory, 'goals_1.sqlite')));
  const store = new Store(join(home,'.swapdesk'));
  store.state.accounts = [a,b]; store.state.active.codex = b.id;
  const cli = join(home, 'owned-cli');
  writeFileSync(cli, identityCliFixture([a,b], `const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync(process.env.CODEX_SQLITE_HOME+'/goals_1.sqlite',{readOnly:true});console.log('GOAL_STATE='+db.prepare('SELECT status FROM thread_goals WHERE thread_id=?').get(process.argv[3]).status);db.close();`), { mode: 0o700 });
  store.state.settings.codexPath = cli; store.save();
  const entry = resolve('dist-electron/launcher.cjs');
  const workspace = new SharedWorkspace(home, store.directory, entry, profileGuard(home, store.directory, () => [a,b]));
  try { await workspace.prepare(a); } finally { await workspace.close(); }
  const integration = new TerminalIntegration(home, store.directory, process.execPath, entry);
  await integration.install('zsh', { codex: cli });
  const run = (answer: string) => new Promise<{ output:string; code:number }>((done, fail) => {
    const terminal = pty.spawn(join(integration.bin,'codex'), ['resume',id], { cwd:home, cols:160, rows:30, env:process.env as Record<string,string> });
    let output = '', answered = false;
    const timer = setTimeout(() => { terminal.kill(); fail(new Error(output)); }, 30_000);
    terminal.onData(data => { output += data; if (!answered && /Enter[:：]/.test(output)) { answered = true; terminal.write(answer); } });
    terminal.onExit(({ exitCode }) => { clearTimeout(timer); done({ output, code: exitCode }); });
  });
  for (const [language, original, shared, question] of [
    ['ko', '계정 원본', '공통본', '이어갈 번호'],
    ['en', 'Account original', 'Shared version', 'Number to continue'],
    ['zh-CN', '账号原件', '共享版本', '输入继续的编号'],
  ] as const) {
    const current = new Store(store.directory); current.state.settings.language = language; current.save();
    const cancelled = await run('\r');
    assert.notEqual(cancelled.code, 0); assert.doesNotMatch(cancelled.output, /GOAL_STATE=/);
    for (const value of [original, shared, question, 'Preserve the original goal']) assert.ok(cancelled.output.includes(value), cancelled.output);
  }
  const unprompted = spawnSync(join(integration.bin, 'codex'), ['resume', id], { cwd: home, encoding: 'utf8' });
  assert.notEqual(unprompted.status, 0); assert.doesNotMatch(unprompted.stdout + unprompted.stderr, /GOAL_STATE=|输入继续的编号/);
  const accepted = await run('2\r'); assert.equal(accepted.code, 0, accepted.output); assert.match(accepted.output, /GOAL_STATE=active/);
  const again = await run('\r'); assert.equal(again.code, 0, again.output); assert.doesNotMatch(again.output, /Enter[:：]/);
  assert.match(again.output, /GOAL_STATE=active/);
  assert.deepEqual([a,b].map(account => readFileSync(join(account.directory, 'goals_1.sqlite'))), before);
});

for (const mode of ['destination only', 'destination changed', 'interrupted after replacement'] as const) test(`divergent branch requires explicit Goal confirmation when ${mode}`, t => {
  const home = fs.realpathSync(temporary(t)), { a, b, id, path } = fixture(home), args = ['resume', id];
  if (mode !== 'destination only') goal(a.directory, id, 'paused');
  const target = prepareCodexResume(home, b, [a, b], args)!.destination;
  if (mode === 'destination only') goal(b.directory, id);
  change(b.directory, "UPDATE thread_goals SET status='active',tokens_used=9007199254740997 WHERE thread_id=?", id);
  change(b.directory, 'INSERT INTO thread_goal_continuation_deferrals VALUES (?)', id);
  fs.appendFileSync(path, '{"type":"source"}\n'); fs.appendFileSync(target, '{"type":"rejected"}\n');
  const previous = readFileSync(target), priorGoal = row(b.directory, id);
  let branch: CodexHistoryConflict;
  try { prepareCodexResume(home, b, [a, b], args); assert.fail(); }
  catch (error) { assert.ok(error instanceof CodexHistoryConflict); branch = error; }
  const history = { [id]: { path, expected: branch.expected, replaceDivergent: true } };
  let conflict: CodexGoalConflict;
  try { prepareCodexResume(home, b, [a, b], args, false, undefined, history); assert.fail(); }
  catch (error) { assert.ok(error instanceof CodexGoalConflict); conflict = error; }
  assert.equal(conflict.choices.length, 2);
  assert.equal(conflict.choices.find(choice => choice.profile === b.directory)?.deferred, true);
  assert.deepEqual(readFileSync(target), previous); assert.deepEqual(row(b.directory, id), priorGoal);
  const resolution = { profile: a.directory, expected: conflict.expected };
  if (mode === 'interrupted after replacement') {
    setConversationMutationGuard(() => change(b.directory, "UPDATE thread_goals SET updated_at_ms=3000 WHERE thread_id=?", id));
    try { assert.throws(() => prepareCodexResume(home, b, [a, b], args, false, resolution, history), /준비 중 변경/); }
    finally { setConversationMutationGuard(); }
    assert.deepEqual(readFileSync(target), readFileSync(path));
    reconcileConversationRecords(b.directory, id);
    assert.throws(() => prepareCodexResume(home, b, [a, b], args, false, resolution), /선택하는 동안/);
    try { prepareCodexResume(home, b, [a, b], args); assert.fail(); }
    catch (error) { assert.ok(error instanceof CodexGoalConflict); resolution.expected = error.expected; }
    prepareCodexResume(home, b, [a, b], args, false, resolution);
  } else prepareCodexResume(home, b, [a, b], args, false, resolution, history);
  assert.deepEqual(readFileSync(target), readFileSync(path));
  assert.deepEqual(row(b.directory, id), mode === 'destination only' ? undefined : row(a.directory, id));
  const store = dbAt(b.directory);
  try { assert.equal(store.prepare('SELECT 1 FROM thread_goal_continuation_deferrals WHERE thread_id=?').get(id), undefined); }
  finally { store.close(); }
  const ledger = new DatabaseSync(join(home, '.swapdesk', 'codex-goals.sqlite'), { readOnly: true });
  try {
    const saved = JSON.parse(String(ledger.prepare('SELECT snapshot FROM goal_history WHERE thread_id=?').get(id)?.snapshot));
    assert.equal(saved.goal.tokens_used, '9007199254740997'); assert.equal(saved.deferred, true);
    assert.equal(ledger.prepare('SELECT count(*) AS n FROM goal_reviews').get()?.n, 0);
  } finally { ledger.close(); }
  assert.equal(prepareCodexResume(home, b, [a, b], args), null);
  assert.deepEqual(row(b.directory, id), mode === 'destination only' ? undefined : row(a.directory, id));
});

test('adding the first Goal after preparation is detected even for IDs omitted from a mixed batch', t => {
  for (const mixed of [false, true]) for (const destination of [false, true]) {
    const home = temporary(t), { a, b, id } = fixture(home), other = randomUUID();
    if (mixed) goal(a.directory, other);
    const pending = prepareCodexGoals(home, b.directory, [a.directory], [id, other]);
    try {
      goal(destination ? b.directory : a.directory, id, 'paused');
      assert.throws(() => pending.apply(), /준비 중 변경/);
    } finally { pending.close(); }
    assert.equal(row(destination ? b.directory : a.directory, id)!.status, 'paused');
    assert.equal(row(b.directory, other), undefined);
  }
});

for (const folder of ['sessions', 'archived_sessions']) test(`first Goals after retained ${folder} overlap can be selected and rechecked`, async t => {
  const home = fs.realpathSync(temporary(t)), { a, b, id, path } = fixture(home);
  if (folder !== 'sessions') renameSync(join(a.directory, 'sessions'), join(a.directory, folder));
  mkdirSync(join(b.directory, folder));
  writeFileSync(join(b.directory, folder, `rollout-${id}.jsonl`), readFileSync(path.replace('/sessions/', `/${folder}/`)));
  const directory = join(home, '.swapdesk'); mkdirSync(directory, { recursive: true });
  const workspace = new SharedWorkspace(home, directory, resolve('dist-electron/launcher.cjs'), profileGuard(home, directory, () => [a, b]));
  t.after(() => workspace.close());
  const shared = (await workspace.prepare(a)).directory;
  await workspace.prepare(b);
  goal(b.directory, id, 'paused'); goal(shared, id);
  const before = readFileSync(join(b.directory, 'goals_1.sqlite')), inspection = await workspace.inspect(b);
  assert.deepEqual(inspection.conflicts.map(item => item.path), [`Goal/${id}`]);
  await workspace.resolve(b, inspection.revision, [{ path: `Goal/${id}`, use: 'original' }]);
  assert.deepEqual(row(shared, id), row(b.directory, id)); assert.deepEqual((await workspace.inspect(b)).conflicts, []);
  assert.deepEqual(readFileSync(join(b.directory, 'goals_1.sqlite')), before);
});

test('large Goal migrations batch SQL calls and preserve deferrals across batch boundaries', t => {
  const home = temporary(t), { a, b } = fixture(home), ids = Array.from({ length: 1001 }, () => randomUUID());
  const source = dbAt(a.directory);
  const prototype = Object.getPrototypeOf(source.prepare('SELECT 1'));
  try {
    source.exec('BEGIN');
    const insert = source.prepare("INSERT INTO thread_goals VALUES (?,?,'task','active',NULL,9007199254740995,1,10,20)");
    const defer = source.prepare('INSERT INTO thread_goal_continuation_deferrals VALUES (?)');
    for (const [index, id] of ids.entries()) { insert.run(id, randomUUID()); if (index % 100 === 0) defer.run(id); }
    source.exec('COMMIT');
  } finally { source.close(); }
  let calls = 0;
  const mocks = ['get', 'all', 'run'].map(method => {
    const original = prototype[method];
    return t.mock.method(prototype, method, function (this: unknown, ...args: unknown[]) {
      calls++; return original.apply(this, args);
    });
  });
  try {
    const prepared = prepareCodexGoals(home, b.directory, [a.directory], ids);
    try { assert.equal(prepared.apply(), true); } finally { prepared.close(); }
  } finally { for (const mock of mocks) mock.mock.restore(); }
  assert.ok(calls < ids.length, `${calls} queries for ${ids.length} Goals`);
  const target = dbAt(b.directory);
  try {
    assert.equal(target.prepare('SELECT count(*) AS n FROM thread_goals').get()?.n, ids.length);
    assert.equal(target.prepare('SELECT count(*) AS n FROM thread_goal_continuation_deferrals').get()?.n, 11);
  } finally { target.close(); }
  assert.deepEqual(row(b.directory, ids[1000]), row(a.directory, ids[1000]));
});
