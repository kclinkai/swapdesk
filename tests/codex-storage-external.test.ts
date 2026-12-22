import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import { TerminalRouting } from '../electron/terminal-routing';
import { once } from 'node:events';
import { setImmediate } from 'node:timers/promises';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { storageExternal } from '../electron/codex-storage-external';
import { processBirth } from '../electron/external-sessions';
import { ChildScope } from '../electron/runtime';
import { UsageLedger, usageKey } from '../electron/usage-ledger';
import { account, temporary, writeFileWithMode } from './helpers';

function fixture(t: TestContext) {
  const scope = new ChildScope();
  const guards: Awaited<ReturnType<typeof storageExternal>>[] = [];
  let ledger: UsageLedger | undefined;
  const root = temporary(t, async () => { for (const guard of guards) guard.close(); ledger?.close(); await scope.shutdown(); });
  const profile = account(root, { provider: 'codex' }), profiles = new Set([profile.id]);
  const watch = async (included: Pick<ReadonlySet<string>, 'has'> = profiles) => {
    const guard = await storageExternal(root, scope, included);
    guards.push(guard);
    return guard;
  };
  const open = () => ledger ??= new UsageLedger(root);
  const child = async () => {
    const cli = scope.spawn(process.execPath, ['-e', 'process.stdin.resume()'], { cwd: root, env: {} });
    await once(cli, 'spawn');
    return { pid: cli.pid!, birth: processBirth(cli.pid!) };
  };
  return { scope, root, profile, open, watch, child };
}

test('a requested parent is protected outside the launch project without confirming a usage identity', async t => {
  const { root, profile, watch, open, child } = fixture(t);
  const id = randomUUID(), ledger = open();
  UsageLedger.startTerminal(root, profile, null, '/elsewhere', 0, await child(), id.toUpperCase());
  const guard = await watch();
  assert.equal(guard.held(id, '/project'), 'terminal');
  assert.equal(guard.held(randomUUID(), '/project'), undefined);
  const [launch] = ledger.openExternal();
  assert.equal(launch.nativeId, null);
  assert.equal(ledger.workFor('codex', id), undefined);
  ledger.end(launch.id);
  await guard.refresh();
  assert.equal(guard.held(id, '/project'), undefined);
  assert.equal(ledger.metadata(`codex-storage:${launch.id}`), null);
});

test('cross-project pickers hold their profile without excluding independent profiles', async t => {
  const { root, profile, watch, open, child } = fixture(t);
  UsageLedger.startTerminal(root, profile, null, '/start', 0, await child(), 'profile');
  const guard = await watch(), id = randomUUID();
  assert.equal(guard.held(id, '/other'), 'terminal');
  assert.equal((await watch(new Set([randomUUID()]))).held(id, '/other'), undefined);
  const ledger = open(), [launch] = ledger.openExternal();
  ledger.bind(launch.id, id);
  await guard.refresh();
  assert.equal(guard.held(id, '/other'), 'active');
  assert.equal(guard.held(randomUUID(), '/other'), 'terminal');
  ledger.end(launch.id);
  await guard.refresh();
  assert.equal(guard.held(id, '/other'), undefined);
});

test('a missing ledger stays absent and a later managed resume holds only its UUID across aliases', async t => {
  const { root, scope, profile, watch, open, child } = fixture(t);
  const guard = await watch(), id = randomUUID(), owner = await child();
  assert.equal(guard.held(id, '/elsewhere'), undefined);
  assert.equal(existsSync(join(root, 'usage.sqlite')), false);
  UsageLedger.startTerminal(root, profile, id.toUpperCase(), '/project', 0, owner);
  const ledger = open(), [first] = ledger.openExternal();
  const reused = randomUUID(), other = randomUUID();
  UsageLedger.startTerminal(root, profile, reused, '/project', 0, { ...owner, birth: 'different process' });
  UsageLedger.startTerminal(root, account(root), other, '/project', 0, owner);
  ledger.transaction(() => {
    for (let i = 0; i < 101; i++) ledger.start({ id: randomUUID(), provider: 'codex', nativeId: other, cwd: '/project' }, profile, 0);
  });
  const inspect = t.mock.method(scope, 'spawn');
  await guard.refresh();
  assert.equal(guard.held(id.toUpperCase(), '/elsewhere'), 'active');
  assert.equal(guard.held(reused, '/project'), undefined);
  assert.equal(guard.held(other, '/project'), undefined);
  for (let i = 0; i < 10; i++) await guard.refresh();
  assert.equal(inspect.mock.callCount(), 1);
  assert.equal((await watch(new Set())).held(id, '/elsewhere'), 'active');
  assert.equal(ledger.openExternal().length, 3);
  assert.equal(ledger.db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()!.busy, 0);
  ledger.end(first.id, 'stopped');
  await guard.refresh();
  assert.equal(guard.held(id, '/elsewhere'), undefined);
  guard.close();
  await guard.refresh();
  assert.equal(guard.held(other, '/project'), 'terminal-check');
});

test('unbound launches narrow uncertainty to the exact project and account, even when ps fails', async t => {
  const { root, scope, profile, child, watch } = fixture(t);
  const id = randomUUID(), owner = await child();
  UsageLedger.startTerminal(root, profile, null, '/first/shared', 0, owner);
  const guard = await watch();
  assert.equal(guard.held(id, '/first/shared'), 'terminal');
  assert.equal(guard.held(id, '/second/shared'), undefined);
  assert.equal(guard.held(id, '/FIRST/shared/'), undefined);
  assert.equal((await watch(new Set([randomUUID()]))).held(id, '/first/shared'), undefined);
  t.mock.method(scope, 'spawn', () => { throw new Error('process table unavailable'); });
  UsageLedger.startTerminal(root, profile, id, '/second/shared', 0, owner);
  await guard.refresh();
  assert.equal(guard.held(id, '/elsewhere'), 'terminal');
  assert.equal(guard.held(randomUUID(), '/second/shared'), undefined);
  scope.beginClosing();
  assert.equal(guard.held(randomUUID(), '/second/shared'), 'terminal-check');
});

test('an unbound Codex launch holds the requested and physical folders without changing usage attribution', async t => {
  const { root, profile, child, watch, open } = fixture(t);
  const project = join(root, '프로젝트'), alias = join(root, 'Alias'), other = join(root, 'other', '프로젝트');
  mkdirSync(project); mkdirSync(other, { recursive: true }); symlinkSync(project, alias);
  const owner = await child(), id = randomUUID(), canonical = realpathSync.native(project);
  const resolve = t.mock.method(realpathSync, 'native');
  UsageLedger.startTerminal(root, profile, null, alias, 0, owner);
  const ledger = open(), [execution] = ledger.openExternal();
  assert.equal(execution.projectId, usageKey(`${ledger.origin}:${alias}`));
  assert.equal(execution.project, 'Alias');
  assert.equal(execution.nativeId, null);
  const guard = await watch();
  for (const cwd of [alias, canonical, alias + '/', canonical + '///']) assert.equal(guard.held(id, cwd), 'terminal');
  assert.equal((await watch(new Set([randomUUID()]))).held(id, canonical), undefined);
  assert.equal(guard.held(id, other), undefined);
  assert.equal(guard.held(id, other + '/'), undefined);
  assert.equal(guard.held(id, alias + '/child/..'), undefined);
  assert.deepEqual(resolve.mock.calls.map(call => call.arguments[0]), [alias]);
  ledger.end(execution.id);
  await guard.refresh();
  assert.equal(guard.held(id, canonical), undefined);
});

test('an unbound queued launch without a physical folder protects only its profile across recovery', async t => {
  const { root, profile, open, watch, child } = fixture(t);
  const owner = await child(), id = randomUUID(), ledger = open(), guard = await watch();
  const unrelated = new Set([randomUUID()]);
  const check = async () => {
    await guard.refresh();
    assert.equal(guard.held(id, root), 'terminal');
    assert.equal((await watch(unrelated)).held(id, root), undefined);
  };
  const alias = join(root, 'alias');
  symlinkSync(root, alias);
  ledger.db.exec('BEGIN IMMEDIATE');
  try {
    assert.throws(() => UsageLedger.startTerminal(root, profile, null, alias, 0, owner));
    assert(!readFileSync(join(root, 'usage-starts.json'), 'utf8').includes(root));
    await check();
  } finally { ledger.db.exec('ROLLBACK'); }
  const [restored] = ledger.recoverStarts();
  await check();
  ledger.end(restored.id);
  await guard.refresh();
  assert.equal(guard.held(id, root), undefined);
});

test('a queued start stays protected across recovery without reopening an ended execution', async t => {
  const { root, profile, open, watch } = fixture(t);
  const id = randomUUID(), ledger = open(), guard = await watch();
  const queue = join(root, 'usage-starts.json');
  assert(guard.current());
  const lease = new TerminalRouting(root).admit('codex', true), { owner } = lease;
  assert(!guard.current());
  ledger.db.exec('BEGIN IMMEDIATE');
  try {
    assert.throws(() => UsageLedger.startTerminal(root, profile, id, '/project', 0, owner));
    assert(!guard.current());
    await guard.refresh();
    assert(guard.current());
    assert.equal(guard.held(id, '/other'), 'active');
    assert.deepEqual(ledger.openExternal(), []);
  } finally { ledger.db.exec('ROLLBACK'); }
  const bytes = readFileSync(queue);
  const [restored] = ledger.recoverStarts();
  assert(!guard.current());
  await guard.refresh();
  assert(guard.current());
  assert.equal(guard.held(id, '/other'), 'active');
  lease.release();
  ledger.end(restored.id, 'stopped');
  const [record] = JSON.parse(bytes.toString());
  writeFileSync(queue, JSON.stringify([record, { ...record, id: randomUUID(), origin: randomUUID() },
    { ...record, id: randomUUID(), ino: record.ino + 1 }]));
  await guard.refresh();
  assert.equal(guard.held(id, '/other'), undefined);
  assert.equal(JSON.parse(readFileSync(queue, 'utf8')).length, 3);
  writeFileWithMode(queue, bytes, 0o644);
  await guard.refresh();
  assert.equal(guard.held(randomUUID(), '/other'), 'terminal-check');
});

test('a launch committed during process inspection is checked before returning', async t => {
  const { root, scope, profile, watch, child } = fixture(t);
  const owner = await child(), first = randomUUID(), late = randomUUID();
  UsageLedger.startTerminal(root, profile, first, '/project', 0, owner);
  const spawn = scope.spawn.bind(scope);
  let calls = 0;
  t.mock.method(scope, 'spawn', (...args: Parameters<ChildScope['spawn']>) => {
    if (++calls === 1) UsageLedger.startTerminal(root, profile, late, '/other', 0, owner);
    return spawn(...args);
  });
  const guard = await watch();
  assert.equal(guard.held(first, '/project'), 'active');
  assert.equal(guard.held(late, '/project'), 'active');
  assert.equal(calls, 2);
});

test('a first scan retries a transient ledger lock but never accepts a locked or replaced ledger', async t => {
  const { root, watch } = fixture(t);
  const file = join(root, 'usage.sqlite');
  new UsageLedger(root).close();
  const lock = () => {
    const db = new DatabaseSync(file);
    db.exec('PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE');
    return db;
  };
  const held = lock();
  try {
    const blocked = await watch();
    assert.equal(blocked.held(randomUUID(), '/project'), 'terminal-check');
    assert.equal(blocked.current(), false);
    blocked.close();
  } finally { held.close(); }
  const transient = lock(), pending = watch();
  transient.close();
  const ready = await pending;
  assert.equal(ready.held(randomUUID(), '/project'), undefined);
  assert.equal(ready.current(), true);
  ready.close();
  const closing = lock(), delayed = watch();
  await setImmediate();
  closing.close();
  const recovered = await delayed;
  assert.equal(recovered.held(randomUUID(), '/project'), undefined);
  assert(recovered.current());
  recovered.close();
  const last = lock(), replaced = watch();
  await setImmediate();
  last.close();
  renameSync(file, file + '.previous');
  new UsageLedger(root).close();
  assert.equal((await replaced).held(randomUUID(), '/project'), 'terminal-check');
});

test('consecutive collection commits do not hide a launch arriving during revalidation', async t => {
  const { root, profile, open, watch } = fixture(t);
  const ledger = open(), reader = UsageLedger.terminalReader(root), read = reader.read;
  const id = randomUUID(), routes = new TerminalRouting(root);
  let lease: ReturnType<TerminalRouting['admit']> | undefined, calls = 0;
  t.mock.method(UsageLedger, 'terminalReader', () => reader);
  t.mock.method(reader, 'read', () => {
    const snapshot = read();
    if (++calls <= 2) ledger.setMetadata('collected-at', String(calls));
    if (calls === 3) queueMicrotask(() => {
      lease = routes.admit('codex', true);
      UsageLedger.startTerminal(root, profile, id, '/project', 0, lease.owner);
    });
    return snapshot;
  });
  try {
    const guard = await watch();
    assert(lease);
    assert.equal(guard.held(id, '/project'), 'active');
    assert.equal(guard.held(randomUUID(), '/other'), undefined);
    assert(guard.current());
  } finally { lease?.release(); }
});

test('persistent collection writes block deletion with a bounded retry budget across rows', async t => {
  const { root, open, watch } = fixture(t);
  const ledger = open(), reader = UsageLedger.terminalReader(root), read = reader.read;
  let writes = 0, collecting = true;
  t.mock.method(UsageLedger, 'terminalReader', () => reader);
  t.mock.method(reader, 'read', () => {
    const snapshot = read();
    if (collecting) ledger.setMetadata('collected-at', String(++writes));
    return snapshot;
  });
  const guard = await watch();
  assert(!guard.current());
  const initial = writes;
  assert(initial <= 12);
  for (let row = 0; row < 10; row++) {
    await guard.refresh();
    assert.equal(guard.held(randomUUID(), '/project'), 'terminal-check');
  }
  assert(writes - initial <= 30);
  collecting = false;
  await guard.refresh();
  assert(guard.current());
});

test('shutdown while waiting for the ledger stops revalidation', async t => {
  const { root, scope, open, watch } = fixture(t);
  open();
  const reader = UsageLedger.terminalReader(root), read = reader.read;
  let attempts = 0;
  t.mock.method(UsageLedger, 'terminalReader', () => reader);
  t.mock.method(reader, 'read', () => {
    if (++attempts <= 2) throw Object.assign(new Error('database is locked'), { errcode: 5 });
    return read();
  });
  const pending = watch();
  await setImmediate();
  await scope.shutdown();
  const guard = await pending;
  assert.equal(attempts, 2);
  assert(!guard.current());
  assert.equal(guard.held(randomUUID(), '/project'), 'terminal-check');
});

test('a busy ledger on the second read restarts verification and includes new terminal holds', async t => {
  const { root, open, profile, watch } = fixture(t);
  const ledger = open(), id = randomUUID(), reader = UsageLedger.terminalReader(root);
  const read = reader.read;
  let calls = 0;
  t.mock.method(UsageLedger, 'terminalReader', () => reader);
  t.mock.method(reader, 'read', () => {
    if (++calls === 2) {
      queueMicrotask(() => ledger.start({ id: randomUUID(), provider: 'codex', nativeId: id, cwd: '/project' }, profile, 0, true));
      throw Object.assign(new Error('database is locked'), { errcode: 5 });
    }
    return read();
  });
  const guard = await watch();
  assert.equal(guard.held(id, '/project'), 'terminal');
  assert.equal(guard.held(randomUUID(), '/other'), undefined);
  assert.equal(calls, 4);
});

test('an unreadable queue, old or replaced ledger withholds deletion without migration or repair', async t => {
  const { root, open, watch } = fixture(t);
  const ledger = open(), queue = join(root, 'usage-starts.json');
  ledger.db.exec('PRAGMA user_version=5');
  const guard = await watch(), check = () => guard.held(randomUUID(), '/project');
  assert.equal(check(), 'terminal-check');
  assert.equal(ledger.db.prepare('PRAGMA user_version').get()!.user_version, 5);
  ledger.db.exec('PRAGMA user_version=7');
  writeFileWithMode(queue, '{', 0o600);
  await guard.refresh();
  assert.equal(check(), 'terminal-check');
  assert.equal(readFileSync(queue, 'utf8'), '{');
  writeFileSync(queue, '[]');
  await guard.refresh();
  assert.equal(check(), undefined);
  renameSync(ledger.file, ledger.file + '.original');
  writeFileSync(ledger.file, 'replacement');
  await guard.refresh();
  assert.equal(check(), 'terminal-check');
  assert.equal(readFileSync(ledger.file, 'utf8'), 'replacement');
});

test('an incomplete or malformed execution list never publishes a partial set of holds', async t => {
  const { open, watch, profile } = fixture(t);
  const ledger = open(), id = randomUUID();
  ledger.start({ id: randomUUID(), provider: 'codex', nativeId: id, cwd: '/project' }, profile, 0, true);
  const guard = await watch(), check = () => guard.held(randomUUID(), '/project');
  assert.equal(guard.held(id, '/project'), 'terminal');
  assert.equal(check(), undefined);
  ledger.db.exec(`WITH RECURSIVE batch(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM batch WHERE i<1000)
    INSERT INTO executions SELECT cast(i AS TEXT),work,native,account,started,ended,data,verified FROM batch CROSS JOIN executions`);
  await guard.refresh();
  assert.equal(check(), 'terminal-check');
  ledger.db.exec("DELETE FROM executions WHERE length(id)<36; UPDATE executions SET data='{'");
  await guard.refresh();
  assert.equal(check(), 'terminal-check');
});

test('a Codex admission invalidates a checked snapshot until the same live owner publishes', async t => {
  const { scope, root, profile, watch } = fixture(t);
  const routes = new TerminalRouting(root), guard = await watch(), id = randomUUID();
  const another = () => guard.held(randomUUID(), '/other');
  const lease = routes.admit('codex', true);
  try {
    assert(!guard.current());
    const inspect = t.mock.method(scope, 'spawn');
    await guard.refresh();
    assert.equal(another(), 'terminal-check');
    assert(!guard.current());
    UsageLedger.startTerminal(root, profile, id, '/project', 0, { ...lease.owner, birth: 'previous process' });
    await guard.refresh();
    assert.equal(another(), 'terminal-check');
    UsageLedger.startTerminal(root, profile, id, '/project', 0, lease.owner);
    await guard.refresh();
    assert(guard.current());
    assert.equal(another(), undefined);
    for (let i = 0; i < 10; i++) { await guard.refresh(); assert(guard.current()); }
    assert.equal(inspect.mock.callCount(), 3);
    assert.equal((await watch(new Set())).held(id, '/other'), 'active');
    const second = routes.admit('codex', true);
    try {
      assert(!guard.current());
      await guard.refresh();
      assert.equal(another(), 'terminal-check');
    } finally { second.release(); }
    await guard.refresh();
    assert(guard.current());
  } finally { lease.release(); }
  assert(!guard.current());
});

test('a second admission during process inspection joins the batch and waits for its own project', async t => {
  const { scope, root, profile, watch, child } = fixture(t);
  const first = await child(), id = randomUUID(), routes = new TerminalRouting(root);
  UsageLedger.startTerminal(root, profile, id, '/project', 0, first);
  const spawn = scope.spawn.bind(scope);
  let lease: ReturnType<TerminalRouting['admit']> | undefined, calls = 0;
  t.mock.method(scope, 'spawn', (...args: Parameters<ChildScope['spawn']>) => {
    if (++calls === 1) lease = routes.admit('codex', true);
    return spawn(...args);
  });
  try {
    const guard = await watch();
    assert(lease);
    assert.equal(calls, 2);
    assert.equal(guard.held(randomUUID(), '/other'), 'terminal-check');
    UsageLedger.startTerminal(root, profile, null, '/other', 0, lease.owner);
    await guard.refresh();
    assert.equal(calls, 3);
    assert(guard.current());
    assert.equal(guard.held(id, '/any'), 'active');
    assert.equal(guard.held(randomUUID(), '/other'), 'terminal');
    assert.equal(guard.held(randomUUID(), '/elsewhere'), undefined);
  } finally { lease?.release(); }
});

test('temporary and unverifiable runs block cleanup without reaping unrelated or exited runs', async t => {
  const { root, scope, watch } = fixture(t);
  const routes = new TerminalRouting(root), guard = await watch();
  const claude = routes.admit('claude', true);
  try {
    const runs = join(root, 'terminal-runs');
    const file = join(runs, randomUUID() + '.json');
    const exited = spawnSync(process.execPath, ['-e', ''], { cwd: root, env: {} });
    assert.equal(exited.status, 0);
    const record = { version: 1, pid: exited.pid, provider: 'codex', startedAt: Date.now() };
    writeFileWithMode(file, JSON.stringify(record), 0o600);
    await guard.refresh();
    assert(guard.current());
    assert(existsSync(file));
    const name = join(runs, randomUUID() + '.json'), temporary = name + '.' + randomUUID() + '.tmp';
    writeFileWithMode(temporary, JSON.stringify({ ...record, pid: process.pid }), 0o600);
    assert(!guard.current());
    await guard.refresh();
    assert.equal(guard.held(randomUUID(), '/project'), 'terminal-check');
    assert(existsSync(temporary));
    renameSync(temporary, name);
    await guard.refresh();
    assert(!guard.current()); // Living legacy record without a birth time.
    const lease = routes.admit('codex', true);
    try {
      renameSync(name, join(root, 'previous'));
      t.mock.method(scope, 'spawn', () => { throw new Error('ps unavailable'); });
      await guard.refresh();
      assert(!guard.current());
    } finally { lease.release(); }
  } finally { claude.release(); }
});

test('one cleanup pass filters unbound profiles once per live snapshot and rebuilds on each change', async t => {
  const { root, profile, open, watch } = fixture(t);
  const ledger = open(), id = randomUUID();
  const start = (accountId: string) => ledger.start({ id: randomUUID(), provider: 'codex', nativeId: null, cwd: root },
    { ...profile, id: accountId }, 0, true);
  const others = Array.from({ length: 20 }, () => start(randomUUID()));
  let probes = 0;
  const guard = await watch({ has(accountId) { probes++; return accountId === profile.id; } });
  const check = async (expected: 'terminal' | undefined) => {
    await guard.refresh();
    assert(guard.current());
    const before = probes;
    for (let i = 0; i < 100; i++) assert.equal(guard.held(id, root), expected);
    await guard.refresh();
    assert.equal(probes, before);
  };
  await check(undefined);
  assert.equal(probes, others.length);
  for (let i = 0; i < 2; i++) {
    const local = start(profile.id);
    assert(!guard.current());
    await check('terminal');
    ledger.end(local.id);
    assert(!guard.current());
    await check(undefined);
  }
});

test('an unbound terminal holds equivalent Korean project spellings without merging same-named folders', async t => {
  const { root, profile, child, watch } = fixture(t);
  const project = join(root, '작업 공간', '한글'.normalize('NFD'));
  mkdirSync(project, { recursive: true });
  UsageLedger.startTerminal(root, profile, null, project, 0, await child());
  const guard = await watch(), id = randomUUID();
  for (const cwd of [project, project.normalize('NFC'), project.normalize('NFD'), project.normalize('NFD') + '/']) assert.equal(guard.held(id, cwd), 'terminal');
  assert.equal(guard.held(id, root + '/./작업 공간//한글/.'), 'terminal');
  assert.equal(guard.held(id, root + '/link/../작업 공간/한글'), undefined);
  assert.equal(guard.held(id, join(root, '다른 공간', '한글')), undefined);
  assert.equal(guard.held(id, join(root, '작업  공간', '한글')), undefined);
});
