import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { basename, join, relative, resolve } from 'node:path';
import { cpSync, mkdirSync, writeFileSync, appendFileSync, openSync, closeSync, readFileSync, readdirSync, realpathSync, statSync, createReadStream, fstatSync, fsync, renameSync, rmdirSync, symlinkSync, unlinkSync, existsSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import { Controller } from '../electron/controller';
import { CliSettings } from '../electron/cli-settings';
import { WorkHistory } from '../electron/work-history';
import { StateFileWriter } from '../electron/state-file';
import { promisify } from 'node:util';
import { ConversationExecutionChanged, ConversationJobs, runConversationNative, type NativeRunner } from '../electron/conversation-jobs';
import { assertPublicationHistory, directoryIdentity, prepareFilePublication, readFileSnapshot, invalidatePublication } from '../electron/file-publication';
import { assertConversationJobs, conversationRecords, rebindConversationRecords, writeConversationRecord, type ConversationJob } from '../electron/conversation-job-records';
import { account as fixtureAccount, temporary, removeAccount } from './helpers';
import type { Account, ManagedSession, SwitchPreview, SwitchOperation } from '../shared/types';
import { nativeRequestSchema } from '../electron/conversation-protocol';
import { processBirth } from '../electron/external-sessions';

function account(root: string, overrides: Partial<Account> = {}) {
  const current = fixtureAccount(root, overrides);
  current.identity ??= `${basename(current.directory)}@example.test`;
  writeFileSync(join(current.directory, '.fixture-auth.json'), '{}');
  return current;
}

const performanceChecks = process.env.SWAPDESK_PERFORMANCE_TESTS === '1';
const host = { openFolder: async () => {}, pickDirectory: async () => null, setLaunchAtLogin: () => {}, copyText: async () => {}, readText: async () => '', deviceTestLoopback: true };
function closeWithTest(t: Parameters<typeof temporary>[0], current: () => Controller | undefined) {
  // A timed-out switch can reject a normal stop. Close the entire owned scope
  // immediately on cancellation, and drain it before removing its temporary home.
  const cancel = () => { void current()?.shutdown().catch(() => {}); };
  t.signal.addEventListener('abort', cancel, { once: true });
  t.after(async () => {
    t.signal.removeEventListener('abort', cancel);
    await current()?.shutdown();
  });
}
function appendHistory(path: string, row: string, count: number) {
  const descriptor = openSync(path, 'a');
  try {
    const batch = Buffer.from(row.repeat(16));
    for (; count >= 16; count -= 16) writeFileSync(descriptor, batch);
    if (count) writeFileSync(descriptor, row.repeat(count));
  } finally { closeSync(descriptor); }
}
function savedConversation(t: Parameters<typeof temporary>[0], native?: NativeRunner, megabytes = 0) {
  let c: Controller, session: ManagedSession;
  closeWithTest(t, () => c);
  const root = realpathSync(temporary(t)), token = 'c'.repeat(64), data = join(root, '.swapdesk'); mkdirSync(data);
  writeFileSync(join(data, 'devices.json'), JSON.stringify({ version: 1, id: randomUUID(), name: 'Owned device', enabled: false, address: '', port: 0, peers: [], viewers: [{ id: randomUUID(), name: 'Owned viewer', hash: createHash('sha256').update(token).digest('hex'), createdAt: Date.now(), group: true }] }));
  c = new Controller(root, data, host, () => {}, undefined, native); const a = account(root, { provider: 'codex' }), b = account(root, { provider: 'codex' });
  c.store.state.accounts.push(a, b); c.store.state.settings.codexPath = resolve('tests/fixtures/fake-cli.mjs');
  c.store.state.settings.claudePath = c.store.state.settings.codexPath;
  const id = randomUUID(), executionId = randomUUID(), originator = `Codex SwapDesk ${executionId}`;
  const header = JSON.stringify({ type: 'session_meta', payload: { id, cwd: root, source: 'cli', originator } }) + '\n';
  const path = join(a.directory, 'sessions', `rollout-${id}.jsonl`), source = join(b.directory, 'sessions', `rollout-${id}.jsonl`);
  for (const file of [path, source]) { mkdirSync(join(file, '..'), { recursive: true }); writeFileSync(file, header); }
  const padding = JSON.stringify({ type: 'event_msg', payload: { type: 'synthetic', padding: 'x'.repeat(64 * 1024 - 128) } }) + '\n';
  if (megabytes) appendHistory(source, padding, Math.ceil(megabytes * 1024 * 1024 / Buffer.byteLength(padding)));
  if (!megabytes) appendFileSync(source, '{"type":"event_msg","payload":{"type":"synthetic"}}\n');
  session = { id: randomUUID(), kind: 'work', provider: 'codex', accountId: a.id, name: 'Saved conversation', cwd: root, nativeId: id, transcript: path, state: 'stopped', startedAt: Date.now(), codexBinding: { version: 1, executionId, originator, status: 'verified' } };
  c.store.state.sessions.push(session); c.store.save();
  const profile = (value: typeof a) => ({ id: value.id, provider: value.provider, directory: value.directory, root: c.providers.verify(value) });
  const profiles = [profile(a), profile(b)];
  const request: Omit<ConversationJob, 'id' | 'version'> = { action: 'resume', home: root, entry: resolve('dist-electron/launcher.cjs'), account: profiles[0], profiles, roots: profiles.map(p => p.root), session: { id: session.id, accountId: a.id, provider: 'codex', kind: 'work', cwd: root, nativeId: id, transcript: path, codexBinding: session.codexBinding }, dryRun: false };
  return { root, c, a, b, session, id, path, source, token, request };
}
async function explicitlyRepairAndRestart(c: Controller, request: Omit<ConversationJob, 'id' | 'version'>, phase?: (name: string) => void) {
  await c.invoke({ type: 'cli.refresh' });
  phase?.('repair');
  const session = c.store.state.sessions.find(value => value.id === request.session.id)!;
  const generations = (c.sessions as any).generations as Map<string, number>, generation = generations.get(session.id);
  await c.sessions.jobs.run(request, () => {
    if (!c.store.state.sessions.includes(session) || generations.get(session.id) !== generation) throw new ConversationExecutionChanged();
    const selected = c.store.state.accounts.find(value => value.id === request.account.id);
    if (!selected) throw new Error('선택한 계정이 변경되었습니다.');
    c.providers.verify(selected);
  });
  const started = performance.now();
  phase?.('restart');
  await c.sessions.restart(session.id);
  return Math.round(performance.now() - started);
}

function archivedConversation(t: Parameters<typeof temporary>[0], native?: NativeRunner) {
  const context = savedConversation(t, native), { a, b, path, source, id } = context;
  const parentId = randomUUID(), physicalId = randomUUID(), logicalId = randomUUID();
  const archived = join(b.directory, 'archived_sessions', `rollout-${physicalId}.jsonl`);
  mkdirSync(join(archived, '..'), { recursive: true });
  writeFileSync(archived, JSON.stringify({ type: 'session_meta', payload: { id: logicalId, history_mode: 'paginated' } }) + '\n');
  const parent = join(b.directory, 'sessions', `rollout-${parentId}.jsonl`);
  writeFileSync(parent, JSON.stringify({ type: 'session_meta', payload: { id: parentId, history_mode: 'paginated', history_base: { thread_id: physicalId, end_ordinal_exclusive: 1, end_byte_offset: statSync(archived).size } } }) + '\n');
  const header = JSON.parse(readFileSync(path, 'utf8'));
  Object.assign(header.payload, { history_mode: 'paginated', history_base: { thread_id: parentId, end_ordinal_exclusive: 1, end_byte_offset: statSync(parent).size } });
  const initial = JSON.stringify(header) + '\n'; writeFileSync(path, initial); writeFileSync(source, initial + '{"type":"event_msg","payload":{"type":"synthetic"}}\n');
  return { ...context, archived, parent, physicalId, logicalId, targetArchive: join(a.directory, 'archived_sessions', `rollout-${physicalId}.jsonl`), targetParent: join(a.directory, 'sessions', `rollout-${parentId}.jsonl`), nativeId: id };
}
function gate(action: string, after = false) {
  let entered!: () => void, release!: () => void, used = false;
  const waiting = new Promise<void>(done => { entered = done; }), held = new Promise<void>(done => { release = done; });
  const native: NativeRunner = async (binary, request, options) => {
    if (used || request.argv[0] !== action) return runConversationNative(binary, request, options);
    used = true;
    const result = after ? await runConversationNative(binary, request, options) : undefined;
    entered(); await held;
    return result ?? runConversationNative(binary, request, options);
  };
  return { waiting, release, native };
}
async function within<T>(promise: Promise<T>, milliseconds = 1000): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  try { return await Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('owner did not respond while conversation was held')), milliseconds); })]); }
  finally { clearTimeout(timer!); }
}
async function prefixDigest(path: string, size: number) {
  const hash = createHash('sha256'); for await (const bytes of createReadStream(path, { start: 0, end: size - 1 })) hash.update(bytes);
  return hash.digest('hex');
}

function holdJournal(t: Parameters<typeof temporary>[0], phase: string, stage: 'file' | 'directory', fail: boolean | 'persistent' = false) {
  const write = StateFileWriter.prototype.writeAsync, flush = promisify(fsync);
  let enter!: (path: string) => void, release!: () => void, reached = false;
  const waiting = new Promise<string>(ready => { enter = ready; });
  const held = new Promise<void>(done => { release = done; });
  t.after(() => release());
  const phases: string[] = [];
  t.mock.method(StateFileWriter.prototype, 'writeAsync', function(this: StateFileWriter, ...args: Parameters<typeof write>) {
    if (!this.file.includes('/.swapdesk-conversation-jobs/')) return write.apply(this, args);
    const data = JSON.parse(args[0].toString()), path = this.file;
    const mark = data.phase + (data.owner ? '' : ':released');
    phases.push(mark);
    return write.apply(new StateFileWriter(path, {
      fsyncSync() { assert.fail('unexpected blocking sync'); },
      async fsync(fd) {
        if ((!reached || fail === 'persistent') && mark === phase && fstatSync(fd).isDirectory() === (stage === 'directory')) {
          reached = true;
          enter(path);
          await held;
          if (fail) throw new Error('fixture sync failure');
        }
        await flush(fd);
      },
    }), args);
  });
  return { waiting, release, phases };
}

function journalWrites(t: Parameters<typeof temporary>[0]) {
  const phases: string[] = [];
  for (const method of ['write', 'writeAsync'] as const) {
    const write = StateFileWriter.prototype[method] as (...args: any[]) => any;
    t.mock.method(StateFileWriter.prototype, method, function(this: StateFileWriter, ...args: any[]) {
      if (this.file.includes('/.swapdesk-conversation-jobs/')) phases.push(JSON.parse(args[0].toString()).phase);
      return write.apply(this, args);
    } as any);
  }
  return phases;
}
function addGoal(directory: string, id: string) {
  const db = new DatabaseSync(join(directory, 'goals_1.sqlite'));
  try {
    db.exec(readFileSync(resolve('tests/fixtures/codex-goals.sql'), 'utf8'));
    db.prepare('INSERT INTO thread_goals VALUES (?,?,?,?,?,?,?,?,?)').run(id, randomUUID(), 'Owned goal', 'active', 1000, 10, 1, 100, 200);
  } finally { db.close(); }
}
function goalObjective(directory: string, id: string) {
  const path = join(directory, 'goals_1.sqlite');
  if (!existsSync(path)) return;
  const db = new DatabaseSync(path, { readOnly: true });
  try { return db.prepare('SELECT objective FROM thread_goals WHERE thread_id=?').get(id)?.objective; } finally { db.close(); }
}

for (const action of ['resume', 'transfer'] as const) {
  test(`a Codex ${action} that changes nothing stores no journal, and one Goal change stores one`, async t => {
    const { root, c, a, b, id, path, source, request } = savedConversation(t), phases = journalWrites(t);
    writeFileSync(source, readFileSync(path));
    const job = action === 'transfer' ? { ...request, action, target: request.account } : request;
    const result = await c.sessions.jobs.run(job, () => {});
    assert.equal(result.transcript, path);
    assert.deepEqual(phases, []);
    assert.equal(existsSync(join(a.directory, '.swapdesk-conversation-jobs')), false);
    addGoal(b.directory, id);
    await c.sessions.jobs.run(job, () => {});
    assert.equal(goalObjective(a.directory, id), 'Owned goal');
    assert.deepEqual(phases, ['publishing', 'complete']);
    phases.length = 0;
    await c.sessions.jobs.run(job, () => {});
    assert.deepEqual(phases, []);
    // Progress already stored in the selected profile only updates SwapDesk's comparison state.
    const state = () => {
      const db = new DatabaseSync(join(root, '.swapdesk', 'codex-goals.sqlite'), { readOnly: true });
      try { return db.prepare('SELECT state FROM goals WHERE thread_id=?').get(id)!.state; } finally { db.close(); }
    };
    const db = new DatabaseSync(join(a.directory, 'goals_1.sqlite')), before = state();
    try { db.prepare('UPDATE thread_goals SET tokens_used=11 WHERE thread_id=?').run(id); } finally { db.close(); }
    await c.sessions.jobs.run(job, () => {});
    assert.notEqual(state(), before);
    assert.deepEqual(phases, []);
  });
  test(`a Claude ${action} of a shared conversation stores no journal`, async t => {
    const { root, c, request } = savedConversation(t), a = account(root), nativeId = randomUUID(), phases = journalWrites(t);
    c.store.state.accounts.push(a);
    const transcript = join(a.directory, 'projects', 'owned', `${nativeId}.jsonl`);
    mkdirSync(join(transcript, '..'), { recursive: true });
    writeFileSync(transcript, JSON.stringify({ type: 'user', sessionId: nativeId, uuid: randomUUID(), message: { role: 'user', content: 'owned' } }) + '\n');
    const profile = { id: a.id, provider: a.provider, directory: a.directory, root: c.providers.verify(a) };
    const result = await c.sessions.jobs.run({ ...request, action, account: profile, ...(action === 'transfer' && { target: profile }), profiles: [profile], roots: [profile.root],
      session: { ...request.session, provider: 'claude', accountId: a.id, nativeId, transcript, codexBinding: undefined } }, () => {});
    assert.equal(result.transcript, realpathSync(transcript));
    assert.deepEqual(phases, []);
  });
}

test('switching a work without a conversation yet stores no journal', async t => {
  const { root, c, request } = savedConversation(t), phases = journalWrites(t);
  const profiles = [account(root), account(root)].map(a => { c.store.state.accounts.push(a); return { id: a.id, provider: a.provider, directory: a.directory, root: c.providers.verify(a) }; });
  const result = await c.sessions.jobs.run({ ...request, action: 'transfer', account: profiles[0], target: profiles[1], profiles, roots: profiles.map(profile => profile.root),
    session: { ...request.session, provider: 'claude', accountId: profiles[0].id, nativeId: randomUUID(), transcript: null, codexBinding: undefined } }, () => {});
  assert.equal(result.transcript, null);
  assert.deepEqual(phases, []);
});

for (const interruption of ['worker loss', 'cancellation'] as const) test(`${interruption} while a resume only reads history leaves nothing to recover`, async t => {
  const controlled = gate('identity'), { c, a, session, id, path, source, request } = savedConversation(t, controlled.native);
  const original = readFileSync(path), failed = assert.rejects(c.sessions.jobs.run(request, () => {}), /종료|중단|취소|변경/);
  await within(controlled.waiting, 10000);
  if (interruption === 'cancellation') c.sessions.jobs.cancel(session.id);
  else await (c.sessions.jobs as any).worker.terminate();
  controlled.release();
  await failed;
  await within((async () => { while (c.sessions.jobs.has(session.id)) await delay(10); })(), 10000);
  assert.equal(existsSync(join(a.directory, '.swapdesk-conversation-jobs')), false);
  assert.doesNotThrow(() => assertConversationJobs(a.directory, id));
  assert.deepEqual(readFileSync(path), original);
  await c.sessions.jobs.run(request, () => {});
  assert.deepEqual(readFileSync(path), readFileSync(source));
});

for (const interruption of ['another journal', 'cancellation'] as const)
test(`${interruption} while the first Goal change is being recorded stops the change until the next resume`, async t => {
  const { c, a, b, session, id, path, source, request } = savedConversation(t);
  writeFileSync(source, readFileSync(path)); addGoal(b.directory, id);
  const hold = holdJournal(t, 'publishing', 'directory');
  const failed = assert.rejects(c.sessions.jobs.run(request, () => {}), interruption === 'cancellation' ? /취소/ : /이전 준비 작업/);
  const ledger = await within(hold.waiting, 10000);
  let other: string | undefined;
  if (interruption === 'cancellation') c.sessions.jobs.cancel(session.id);
  else {
    // Another app recorded its own change just before this folder was locked.
    const record = JSON.parse(readFileSync(ledger, 'utf8')); record.id = randomUUID();
    other = join(ledger, '..', `${record.id}.json`); writeFileSync(other, JSON.stringify(record), { mode: 0o600 });
  }
  hold.release();
  await failed;
  assert.equal(goalObjective(a.directory, id), undefined);
  const kept = JSON.parse(readFileSync(ledger, 'utf8'));
  assert.equal(kept.phase, 'conflict'); assert.equal(kept.owner, undefined); assert.deepEqual(kept.transactions, []);
  if (other) unlinkSync(other);
  await c.sessions.jobs.run(request, () => {});
  assert.equal(goalObjective(a.directory, id), 'Owned goal');
  assert.equal(existsSync(ledger), false);
});

// Copying to another folder records the job before its worker starts.
function transferRequest(request: Omit<ConversationJob, 'id' | 'version'>, source: string): typeof request {
  const [target, account] = request.profiles;
  return { ...request, action: 'transfer', account, target, session: { ...request.session, accountId: account.id, transcript: source } };
}

for (const action of ['transfer', 'resume'] as const) for (const stage of ['file', 'directory'] as const)
test(`cancelling a prepared ${action} journal during ${stage} sync never starts ${action === 'transfer' ? 'the worker request' : 'the publication'}`, async t => {
  const invoked: string[] = [];
  const { c, session, path, source, request } = savedConversation(t, async (...args) => {
    invoked.push(args[1].argv[0]);
    return runConversationNative(...args);
  });
  const jobs = c.sessions.jobs, original = readFileSync(path), pending = holdJournal(t, 'prepared', stage);
  const failed = assert.rejects(jobs.run(action === 'transfer' ? transferRequest(request, source) : request, () => {}), /취소/);
  const ledger = await within(pending.waiting, 5000);
  try {
    assert.equal(jobs.has(session.id), true);
    assert.equal(existsSync(ledger), stage === 'directory');
    jobs.cancel(session.id);
    assert.equal(jobs.has(session.id), true);
  } finally { pending.release(); }
  await failed;
  assert.equal(jobs.has(session.id), false);
  assert.deepEqual(invoked.filter(name => action === 'transfer' || name !== 'identity'), []);
  assert.deepEqual(readFileSync(path), original);
  if (action === 'transfer' && stage === 'directory') assert.equal(JSON.parse(readFileSync(ledger, 'utf8')).owner, undefined);
  else assert.equal(existsSync(ledger), false);
  await jobs.run(request, () => {});
  assert.deepEqual(readFileSync(path), readFileSync(source));
});

for (const phase of ['publishing', 'complete']) for (const stage of ['file', 'directory'] as const)
test(`cancelling during ${phase} ${stage} sync keeps publication and recovery in order`, async t => {
  let published = 0;
  const { c, session, path, source, request } = savedConversation(t, async (binary, command, options) => {
    if (command.argv[0] === 'publish') published++;
    return runConversationNative(binary, command, options);
  });
  const jobs = c.sessions.jobs, original = readFileSync(path), hold = holdJournal(t, phase, stage);
  const failed = assert.rejects(jobs.run(request, () => {}));
  const ledger = await within(hold.waiting, 10000);
  try {
    assert.equal(jobs.has(session.id), true);
    assert.equal(published, phase === 'publishing' ? 0 : 1);
    const during = JSON.parse(readFileSync(ledger, 'utf8'));
    assert.equal(during.phase, stage === 'directory' ? phase : phase === 'publishing' ? 'prepared' : 'publishing');
    jobs.cancel(session.id);
    assert.equal(jobs.has(session.id), true);
  } finally { hold.release(); }
  await failed;
  await within((async () => { while (jobs.has(session.id)) await delay(10); })(), 10000);
  assert.deepEqual(readFileSync(path), phase === 'publishing' ? original : readFileSync(source));
  if (existsSync(ledger)) assert.equal(JSON.parse(readFileSync(ledger, 'utf8')).owner, undefined);
  await jobs.run(request, () => {});
  assert.equal(published, 1);
  assert.deepEqual(readFileSync(path), readFileSync(source));
});

for (const replace of ['identical copy', 'different owner', 'different completed session'])
test(`an unconfirmed publishing checkpoint preserves a journal after replacement with ${replace}`, async t => {
  let published = 0;
  const { c, request, path } = savedConversation(t, async (binary, command, options) => {
    if (command.argv[0] === 'publish') published++;
    return runConversationNative(binary, command, options);
  });
  const original = readFileSync(path), hold = holdJournal(t, 'publishing', 'file');
  const failed = assert.rejects(c.sessions.jobs.run(request, () => {}));
  const ledger = await within(hold.waiting, 10000);
  const record = JSON.parse(readFileSync(ledger, 'utf8'));
  if (replace === 'different owner') record.owner.birth = 'other';
  if (replace === 'different completed session') { record.phase = 'complete'; record.nativeId = randomUUID(); }
  const next = Buffer.from(JSON.stringify(record));
  let inode: bigint;
  try {
    writeFileSync(ledger + '.external', next, { mode: 0o600 });
    renameSync(ledger + '.external', ledger);
    inode = statSync(ledger, { bigint: true }).ino;
  } finally { hold.release(); }
  await failed;
  assert.equal(published, 0);
  assert.deepEqual(readFileSync(path), original);
  assert.deepEqual(readFileSync(ledger), next);
  assert.equal(statSync(ledger, { bigint: true }).ino, inode);
});

test('a committed replacement during the final approval stops the next native write', async t => {
  let publishes = 0, replace: (() => void) | undefined;
  const { c, request, path } = savedConversation(t, async (binary, command, options) => {
    if (command.argv[0] === 'publish') publishes++;
    return runConversationNative(binary, command, options);
  });
  const original = readFileSync(path), hold = holdJournal(t, 'publishing', 'directory');
  const failed = assert.rejects(c.sessions.jobs.run(request, () => replace?.()));
  const ledger = await within(hold.waiting, 10000);
  const bytes = readFileSync(ledger);
  let inode: bigint | undefined;
  replace = () => {
    replace = undefined;
    writeFileSync(ledger + '.copy', bytes, { mode: 0o600 });
    renameSync(ledger + '.copy', ledger);
    inode = statSync(ledger, { bigint: true }).ino;
  };
  hold.release();
  await failed;
  assert.equal(publishes, 0);
  assert.equal(statSync(ledger, { bigint: true }).ino, inode);
  assert.deepEqual(readFileSync(ledger), bytes);
  assert.deepEqual(readFileSync(path), original);
});

for (const failure of ['storage', 'execution'] as const)
test(`a failed publication journal reports the ${failure} failure without starting the native write`, async t => {
  let publishes = 0;
  const { c, request, path } = savedConversation(t, async (binary, command, options) => {
    if (command.argv[0] === 'publish') publishes++;
    return runConversationNative(binary, command, options);
  });
  const original = readFileSync(path), hold = holdJournal(t, 'publishing', 'file', failure === 'storage');
  const failed = assert.rejects(explicitlyRepairAndRestart(c, request), failure === 'storage' ? /대화 저장 승인을 확인하지 못했습니다.*\(.+\)/s : /작업 실행이 변경됐습니다/);
  await within(hold.waiting, 10000);
  if (failure === 'execution') (c.sessions as any).generations.set(request.session.id, 999);
  hold.release();
  await failed;
  assert.equal(publishes, 0);
  assert.deepEqual(readFileSync(path), original);
});

for (const persistent of [false, true])
test(`a ${persistent ? 'persistent' : 'transient'} sync error during owner release retries only the exact local journal once`, async t => {
  const { c, request, path, source } = savedConversation(t);
  const jobs = c.sessions.jobs, original = readFileSync(path);
  const hold = holdJournal(t, 'prepared:released', 'file', persistent ? 'persistent' : true);
  const failed = assert.rejects(jobs.run(transferRequest(request, source), () => {
    if ((jobs as any).active?.job.ledger) throw new Error('registration changed');
  }), /registration changed/);
  const ledger = await within(hold.waiting, 5000);
  hold.release();
  await failed;
  assert.deepEqual(hold.phases, ['prepared', 'prepared:released', 'prepared:released']);
  assert.deepEqual(readFileSync(path), original);
  assert.equal(!!JSON.parse(readFileSync(ledger, 'utf8')).owner, persistent);
  if (!persistent) {
    await jobs.run(request, () => {});
    assert.deepEqual(readFileSync(path), readFileSync(source));
  }
});

for (const variant of ['same', 'replacement', 'other queue'] as const)
test(`retry after a persistent owner release failure requires the original journal and queue (${variant})`, async t => {
  const { c, request, path, source } = savedConversation(t);
  const jobs = c.sessions.jobs, original = readFileSync(path);
  const hold = holdJournal(t, 'prepared:released', 'file', 'persistent');
  const failed = assert.rejects(jobs.run(transferRequest(request, source), () => {
    if ((jobs as any).active?.job.ledger) throw new Error('registration changed');
  }), /registration changed/);
  const ledger = await within(hold.waiting, 5000);
  hold.release();
  await failed;
  t.mock.restoreAll();
  const bytes = readFileSync(ledger);
  if (variant === 'replacement') {
    writeFileSync(ledger + '.new', bytes, { mode: 0o600 });
    renameSync(ledger + '.new', ledger);
  }
  const inode = statSync(ledger, { bigint: true }).ino;
  const queue = variant === 'other queue' ? new ConversationJobs(request.entry) : jobs;
  try {
    const retry = queue.run({ ...request, dryRun: true }, () => {});
    if (variant === 'same') {
      await retry;
      assert.equal(existsSync(ledger), false);
    } else {
      await assert.rejects(retry, /준비 작업/);
      assert.equal(statSync(ledger, { bigint: true }).ino, inode);
      assert.deepEqual(readFileSync(ledger), bytes);
    }
  } finally { if (queue !== jobs) await queue.close(); }
  assert.deepEqual(readFileSync(path), original);
});

test('a verified but unsynced completion is cleaned only on a new matching preparation', async t => {
  const { c, request, path, source } = savedConversation(t);
  const jobs = c.sessions.jobs, hold = holdJournal(t, 'complete', 'directory', true);
  const failed = assert.rejects(jobs.run(request, () => {}));
  const ledger = await within(hold.waiting, 10000);
  hold.release();
  await failed;
  await within((async () => { while (jobs.has(request.session.id)) await delay(10); })(), 5000);
  assert.equal(JSON.parse(readFileSync(ledger, 'utf8')).phase, 'complete');
  assert.deepEqual(readFileSync(path), readFileSync(source));
  await jobs.run({ ...request, dryRun: true }, () => {});
  assert.equal(existsSync(ledger), false);
  assert.deepEqual(readFileSync(path), readFileSync(source));
});

for (const phase of ['prepared', 'publishing', 'complete'] as const)
test(`a root replaced during ${phase} directory sync stays untouched until the same folder returns`, async t => {
  const { c, a, request, path, source } = savedConversation(t);
  const jobs = c.sessions.jobs, original = readFileSync(path), hold = holdJournal(t, phase, 'directory');
  const failed = assert.rejects(jobs.run(request, () => {}));
  const ledger = await within(hold.waiting, 10000);
  const moved = a.directory + '-original';
  renameSync(a.directory, moved);
  mkdirSync(a.directory, { mode: 0o700 });
  writeFileSync(join(a.directory, 'other'), 'keep');
  try {
    hold.release();
    await failed;
    await within((async () => { while (jobs.has(request.session.id)) await delay(10); })(), 5000);
    assert.deepEqual(readdirSync(a.directory), ['other']);
    assert.equal(readFileSync(join(a.directory, 'other'), 'utf8'), 'keep');
  } finally {
    renameSync(a.directory, a.directory + '-other');
    renameSync(moved, a.directory);
  }
  const saved = phase === 'complete' ? readFileSync(source) : original;
  assert.deepEqual(readFileSync(path), saved);
  assert.equal(JSON.parse(readFileSync(ledger, 'utf8')).phase, phase);
  await jobs.run({ ...request, dryRun: true }, () => {});
  assert.deepEqual(readFileSync(path), saved);
  assert.equal(existsSync(ledger), false);
});

test('a retired worker holds only its own job while a replacement reports failure', async t => {
  const { c, session, source, request } = savedConversation(t), next = savedConversation(t);
  const jobs = c.sessions.jobs, hold = holdJournal(t, 'prepared', 'directory');
  const first = assert.rejects(jobs.run(transferRequest(request, source), () => {}), /종료|중단/);
  const ledger = await within(hold.waiting, 5000);
  try {
    await (jobs as any).worker.terminate();
    await within(first, 5000);
    assert.equal(jobs.has(session.id), true);
    const second = jobs.run({ ...next.request, action: 'transfer', dryRun: true }, () => {});
    await within(assert.rejects(second, /같은 서비스/), 5000);
    assert.equal(jobs.has(next.session.id), false);
    assert.equal(jobs.has(session.id), true);
    assert.equal(JSON.parse(readFileSync(ledger, 'utf8')).owner.pid, process.pid);
  } finally { hold.release(); }
  await within((async () => { while (jobs.has(session.id)) await delay(10); })(), 5000);
  assert.equal(JSON.parse(readFileSync(ledger, 'utf8')).owner, undefined);
});

test('shutdown keeps the reservation until a prepared directory sync finishes after its deadline', async t => {
  const { request, session } = savedConversation(t);
  const jobs = new ConversationJobs(request.entry), hold = holdJournal(t, 'prepared', 'directory');
  t.after(async () => { hold.release(); await jobs.close().catch(() => {}); });
  const failed = assert.rejects(jobs.run(request, () => {}), /종료/);
  const ledger = await within(hold.waiting, 5000);
  try {
    await assert.rejects(jobs.close(performance.now() + 100), /종료/);
    await failed;
    assert.equal(jobs.has(session.id), true);
    assert.equal(JSON.parse(readFileSync(ledger, 'utf8')).owner.pid, process.pid);
  } finally { hold.release(); }
  await within((async () => { while (jobs.has(session.id)) await delay(10); })(), 5000);
  assert.equal(JSON.parse(readFileSync(ledger, 'utf8')).owner, undefined);
});

for (const content of ['none', 'new', 'refused'] as const)
test(`merging a shared folder with ${content} content records only an actual change`, async t => {
  const { a, b, c, request } = savedConversation(t), phases = journalWrites(t), [target, from] = request.profiles, folder = 'agents';
  mkdirSync(join(b.directory, folder));
  if (content !== 'none') writeFileSync(join(b.directory, folder, 'note.md'), 'from b');
  mkdirSync(join(a.directory, folder));
  if (content === 'refused') writeFileSync(join(a.directory, folder, 'note.md'), 'from a');
  const merging = c.sessions.jobs.run({ ...request, action: 'workspace', account: from, target, folder,
    session: { ...request.session, accountId: b.id, nativeId: null, transcript: null, codexBinding: undefined } }, () => {});
  if (content === 'refused') await assert.rejects(merging, /공통 작업 파일의 내용이 다릅니다/);
  else await merging;
  assert.deepEqual(phases, content === 'new' ? ['publishing', 'complete'] : []);
  assert.equal(existsSync(join(b.directory, folder, 'note.md')), content === 'refused');
  if (content !== 'none') assert.equal(readFileSync(join(a.directory, folder, 'note.md'), 'utf8'), content === 'new' ? 'from b' : 'from a');
  assert.doesNotThrow(() => assertConversationJobs(a.directory));
});

test('overlapping transcripts get independent worker approvals with a single durable publishing transition', async t => {
  const { c, a, b, request, path, source } = savedConversation(t);
  const [target, from] = request.profiles, folder = 'sessions';
  writeFileSync(source, readFileSync(path));
  const count = 8;
  for (let i = 1; i < count; i++) {
    const id = randomUUID(), bytes = JSON.stringify({ type: 'session_meta', payload: { id } }) + '\n';
    for (const account of [a, b]) writeFileSync(join(account.directory, folder, `rollout-${id}.jsonl`), bytes);
  }
  const journal = join(a.directory, '.swapdesk-conversation-jobs'), revisions = new Set<string>();
  let approvals = 0;
  const result = await c.sessions.jobs.run({
    ...request, action: 'workspace', account: from, target, folder,
    session: { ...request.session, accountId: b.id, nativeId: null, transcript: null, codexBinding: undefined },
  }, () => {
    if (!existsSync(journal)) return;
    for (const file of readdirSync(journal)) {
      const ledger = join(journal, file);
      if (JSON.parse(readFileSync(ledger, 'utf8')).phase !== 'publishing') continue;
      const stat = statSync(ledger, { bigint: true });
      revisions.add(`${stat.ino}:${stat.mtimeNs}`); approvals++;
    }
  });
  assert.equal(result.workspaceChecks?.length, count);
  assert.equal(result.workspaceLeftovers?.length, count);
  assert.ok(approvals >= count);
  assert.equal(revisions.size, 1);
  assert.deepEqual(readdirSync(journal), []);
});

test('an approved recovery keeps only the interrupted conversation blocked after the folder is restored', t => {
  const { a, path, source, id, request } = savedConversation(t);
  const receipt = prepareFilePublication(a.directory, path, readFileSync(source), readFileSnapshot(a.directory, path)!, [], request.entry).publish()!;
  invalidatePublication(a.directory, receipt, request.entry);
  writeConversationRecord({ version: 1, id: randomUUID(), provider: 'codex', nativeId: id, root: request.account.root, phase: 'conflict', transactions: [{ id: basename(receipt, '.json'), destination: relative(a.directory, path) }] });
  const saved = `${a.directory}-saved`; renameSync(a.directory, saved); cpSync(saved, a.directory, { recursive: true, verbatimSymlinks: true });
  assert.throws(() => conversationRecords(a.directory, request.entry), /보존 기록을 읽을 수 없습니다.*기록 파일: .*\.swapdesk-conversation-jobs\/[a-f0-9-]{36}\.json$/);
  rebindConversationRecords(a.directory, request.entry);
  assert.equal(conversationRecords(a.directory, request.entry).length, 1);
  assertConversationJobs(a.directory, randomUUID());
  assert.throws(() => assertConversationJobs(a.directory, id), /이전 준비 작업을 완료하지 못했습니다/);
});

test('cancelling the initial identity read releases its journal after native completion and permits retry in the same app', async t => {
  const controlled = gate('identity'), { c, request, session, a, path, source } = savedConversation(t, controlled.native);
  const pending = c.sessions.jobs.run(transferRequest(request, source), () => {}); void pending.catch(() => {});
  try {
    await within(controlled.waiting, 10000);
    c.sessions.jobs.cancel(session.id);
    const directory = join(a.directory, '.swapdesk-conversation-jobs'), names = readdirSync(directory);
    assert.equal(names.length, 1);
    const journal = join(directory, names[0]);
    assert.equal(JSON.parse(readFileSync(journal, 'utf8')).owner.pid, process.pid);
    assert.equal(c.sessions.jobs.has(session.id), true);
    controlled.release();
    await assert.rejects(pending, /취소|보존 기록/);
    assert.equal(JSON.parse(readFileSync(journal, 'utf8')).owner, undefined);
    await c.sessions.jobs.run(request, () => {});
    assert.deepEqual(readFileSync(path), readFileSync(source));
    assert.deepEqual(readdirSync(directory), []);
  } finally { controlled.release(); }
});

test('a resume preview reconciles an abandoned publication without starting work or copying more history', async t => {
  const { c, a, path, source, id, request } = savedConversation(t);
  const incoming = readFileSync(source), previous = readFileSnapshot(a.directory, path)!;
  const receipt = prepareFilePublication(a.directory, path, incoming, previous, [], request.entry).publish()!;
  const publication = JSON.parse(readFileSync(receipt, 'utf8'));
  invalidatePublication(a.directory, receipt, request.entry);
  const journal = writeConversationRecord({ version: 1, id: randomUUID(), provider: 'codex', nativeId: id, root: request.account.root, phase: 'conflict', transactions: [{ id: receipt.split('/').at(-1)!.slice(0, -5), destination: previous.relative, incomingSize: incoming.length }] });
  const result = await c.sessions.jobs.run({ ...request, dryRun: true }, () => {});
  assert.equal(result.nativeId, id); assert.equal(existsSync(journal), false);
  assertPublicationHistory(a.directory, path, request.entry);
  assert.deepEqual(readFileSync(path), incoming); assert.deepEqual(readFileSync(source), incoming);
  assert.deepEqual(readFileSync(join(a.directory, publication.retained)), previous.bytes);
  assert.equal(c.sessions.terminals.size, 0);
});

test('explicit resume uses other profiles as read-only sources and preserves their unfinished journals', async t => {
  const { c, b, id, path, source, request } = savedConversation(t);
  const original = readFileSync(source), previous = readFileSync(path);
  const journal = writeConversationRecord({ version: 1, id: randomUUID(), provider: 'codex', nativeId: id, root: request.profiles[1].root, phase: 'prepared', transactions: [] });
  const bytes = readFileSync(journal);
  await assert.rejects(c.sessions.jobs.run(request, () => {}), /이전 준비 작업/);
  assert.deepEqual(readFileSync(journal), bytes);
  assert.deepEqual(readFileSync(source), original);
  assert.deepEqual(readFileSync(path), previous);
  assert.equal(existsSync(join(b.directory, '.swapdesk-conversation-payloads')), false);
});

test('resume stops while an account that may hold the newer Codex history cannot be read', async t => {
  const { c, a, b, path, source, session } = savedConversation(t), away = b.directory + '-away';
  b.name = 'Newer account'; const older = readFileSync(path), newer = readFileSync(source);
  assert.notDeepEqual(newer, older); await c.invoke({ type: 'cli.refresh' });
  renameSync(b.directory, away);
  await assert.rejects(c.sessions.restart(session.id), /Newer account 계정의 대화 폴더/);
  assert.equal(c.sessions.terminals.size, 0); assert.match(session.error!, /Newer account/);
  assert.deepEqual(readFileSync(join(away, 'sessions', basename(source))), newer);
  // An empty folder in its place does not show that the account had no conversations.
  mkdirSync(b.directory);
  await assert.rejects(c.sessions.restart(session.id), /Newer account 계정의 대화 폴더/); assert.equal(c.sessions.terminals.size, 0);
  rmdirSync(b.directory); renameSync(away, b.directory);
  await c.sessions.restart(session.id);
  assert.ok(c.sessions.terminals.has(session.id));
  assert.deepEqual(readFileSync(session.transcript!).subarray(0, newer.length), newer);
  await c.sessions.stop(session.id);

  // Once its folders are in the common workspace, a missing profile holds nothing else to compare.
  await c.workspace.prepare(b); renameSync(b.directory, away);
  await c.sessions.restart(session.id);
  assert.ok(c.sessions.terminals.has(session.id)); assert.equal(session.accountId, a.id);
});

test('native handoff uses the pinned file as stdin and refuses success after a partial read', async t => {
  const root = temporary(t), path = join(root, 'payload.bin'), helper = join(root, 'owned-helper');
  const bytes = Buffer.alloc(3 * 64 * 1024 + 19, 65);
  writeFileSync(path, bytes, { mode: 0o600 }); const stat = statSync(path);
  const payload = { path, root: directoryIdentity(root), dev: String(stat.dev), ino: String(stat.ino), size: stat.size };
  writeFileSync(helper, `#!${process.execPath}
    const fs = require('node:fs'), stat = fs.fstatSync(0);
    if (!stat.isFile() || stat.ino !== ${stat.ino} || stat.dev !== ${stat.dev}) process.exit(2);
    if (process.argv[2] === 'partial') fs.readSync(0, Buffer.alloc(1), 0, 1, null);
    else process.stdout.write(require('node:crypto').createHash('sha256').update(fs.readFileSync(0)).digest('hex'));
  `, { mode: 0o700 });
  const request = nativeRequestSchema.parse({ type: 'native', version: 1, id: randomUUID(), requestId: randomUUID(), argv: Array(11).fill('partial'), payload, reply: new SharedArrayBuffer(256 * 1024) });
  const partial = await runConversationNative(helper, request);
  assert.equal(partial.status, 0); assert.match(partial.error!, /전송/);
  const complete = await runConversationNative(helper, { ...request, argv: Array(11).fill('complete') });
  assert.equal(complete.status, 0); assert.equal(complete.error, undefined);
  assert.equal(complete.stdout, createHash('sha256').update(bytes).digest('hex'));
  assert.deepEqual(readFileSync(path), bytes);
});

test('native payload FIFO replacement refuses before helper spawn within the read deadline', t => {
  const root = temporary(t), folder = join(root, 'owned-payloads'); mkdirSync(folder);
  const path = join(folder, 'payload.bin'), original = path + '.original', marker = join(root, 'helper-started'), helper = join(root, 'owned-helper');
  writeFileSync(path, 'owned payload', { mode: 0o600 }); const regular = statSync(path);
  const payload = { path, root: directoryIdentity(folder), dev: String(regular.dev), ino: String(regular.ino), size: regular.size };
  renameSync(path, original);
  const created = spawnSync('/usr/bin/mkfifo', [path], { timeout: 1000, encoding: 'utf8' }); assert.equal(created.status, 0, created.stderr);
  const fifo = statSync(path);
  writeFileSync(helper, `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(marker)},'unexpected helper');\n`, { mode: 0o700 });
  const script = `import {runConversationNative} from ${JSON.stringify(resolve('electron/conversation-jobs.ts'))};
    const before=performance.now();let refused=false;
    try{await runConversationNative(${JSON.stringify(helper)},{type:'native',version:1,id:${JSON.stringify(randomUUID())},requestId:${JSON.stringify(randomUUID())},argv:Array(11).fill('probe'),reply:new SharedArrayBuffer(256*1024),payload:${JSON.stringify(payload)}},{timeout:50});}
    catch(error){if(!/준비 파일/.test(error.message))throw error;refused=true;}
    if(!refused)throw Error('FIFO payload accepted');process.stdout.write(JSON.stringify({refused,elapsed:performance.now()-before}));`;
  const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { timeout: 3000, killSignal: 'SIGKILL', encoding: 'utf8' });
  assert.equal(result.error, undefined, 'Opening a substituted FIFO must not block the owner process.'); assert.equal(result.status, 0, result.stderr);
  assert.ok(JSON.parse(result.stdout).elapsed < 500);
  assert.equal(existsSync(marker), false); assert.equal(readFileSync(original, 'utf8'), 'owned payload');
  const after = statSync(path); assert.equal(after.isFIFO(), true); assert.equal(after.dev, fifo.dev); assert.equal(after.ino, fifo.ino); assert.equal(after.mode, fifo.mode);
});

test('a confirmed switch recovery repairs a failed preparation before preflight and restarts exactly once', async t => {
  const { c, a, b, session, id } = savedConversation(t);
  await c.invoke({ type: 'cli.refresh' });
  await c.sessions.restart(session.id);
  await within((async () => { while (session.state !== 'idle' || !(c.sessions as any).activities.get(session.id)?.safe) { await c.sessions.poll(); await delay(25); } })(), 10000);
  await c.workspace.prepare(b);
  // A switch within the common workspace records its preparation only for a change, such as a Goal from a third account.
  const other = account(c.home, { provider: 'codex' });
  c.store.state.accounts.push(other); c.providers.verify(other); addGoal(other.directory, id);
  mkdirSync(join(other.directory, 'sessions')); writeFileSync(join(other.directory, 'sessions', basename(session.transcript!)), readFileSync(session.transcript!));
  const preview = await c.sessions.switchPreview(b, [session.id]);
  const hold = holdJournal(t, 'publishing', 'directory', true);
  const pending = c.sessions.switchExecute(preview.id, preview.revision);
  const ledger = await within(hold.waiting, 10000);
  hold.release();
  const interrupted = (await pending)!;
  assert.equal(interrupted.status, 'recovery-required');
  assert.equal(session.accountId, a.id);
  assert.equal(c.sessions.terminals.size, 0);
  const original = readFileSync(session.transcript!);
  const retained = readFileSync(ledger);
  assert.equal(JSON.parse(retained.toString()).nativeId, id);
  await assert.rejects((c.sessions as any).conversation('transfer', session, a, b, true), /준비 작업/);
  assert.deepEqual(readFileSync(ledger), retained);
  const updated = structuredClone(interrupted);
  updated.revision++;
  updated.entries[0].error = 'Newer recovery decision';
  await assert.rejects(c.sessions.switchRecover(interrupted.id, session.id, 'target', interrupted.revision, async () => {
    c.store.commitSwitch(structuredClone(updated));
  }), /전환 결과가 변경/);
  assert.deepEqual(c.store.state.switchOperations?.find(item => item.id === interrupted.id), updated);
  assert.equal(c.sessions.terminals.size, 0);
  const recover = () => c.sessions.switchRecover(updated.id, session.id, 'target', updated.revision);
  const completed = await recover();
  assert.equal(completed.status, 'complete');
  assert.equal(existsSync(ledger), false);
  assert.equal(session.nativeId, id);
  assert.equal(session.accountId, b.id);
  const terminal = c.sessions.terminals.get(session.id);
  assert.ok(terminal);
  assert.deepEqual(await recover(), completed);
  assert.equal(c.sessions.terminals.get(session.id), terminal);
  assert.deepEqual(readFileSync(session.transcript!).subarray(0, original.length), original);
});

test('shared Codex migration restores archived physical ancestors and account switching keeps one logical conversation', async t => {
  const { c, request, a, b, session, id, path, source, archived, parent, targetArchive, targetParent, physicalId, logicalId } = archivedConversation(t);
  const initial = readFileSync(path), originalArchive = readFileSync(archived), originalParent = readFileSync(parent);
  assert.notEqual(physicalId, logicalId);
  await c.sessions.jobs.run({ ...request, dryRun: true }, () => {});
  assert.equal(existsSync(targetArchive), false); assert.equal(existsSync(targetParent), false);
  assert.equal(existsSync(join(a.directory, '.swapdesk-conversation-jobs')), false); assert.deepEqual(readFileSync(path), initial);
  await c.invoke({ type: 'cli.refresh' });
  await c.sessions.restart(session.id);
  assert.equal(session.nativeId, id); assert.equal(session.accountId, a.id);
  assert.deepEqual(readFileSync(targetArchive), originalArchive); assert.deepEqual(readFileSync(targetParent), originalParent);
  assert.deepEqual(readFileSync(path), readFileSync(source)); assert.deepEqual(readFileSync(archived), originalArchive);
  assert.notEqual(realpathSync(targetArchive), realpathSync(archived));
  assert.equal(existsSync(join(b.directory, `.swapdesk-workspace-originals-${b.id}`)), false);
  await within((async () => { while (session.state !== 'idle' || !(c.sessions as any).activities.get(session.id)?.safe) { await c.sessions.poll(); await delay(25); } })(), 10000);
  const preview = await c.sessions.switchPreview(b, [session.id]);
  const operation = await c.sessions.switchExecute(preview.id, preview.revision); assert.equal(operation?.status, 'complete');
  assert.equal(session.nativeId, id); assert.equal(session.accountId, b.id);
  assert.deepEqual(readFileSync(archived), originalArchive);
  assert.deepEqual(readFileSync(targetArchive), originalArchive);
});

for (const failure of ['cancel', 'worker-loss', 'goal-change'] as const) test(`${failure} after archived publication retains history and recovers on the next explicit restart`, async t => {
  let c: Controller, session: ManagedSession, changed = false;
  const requests: { action: string; destination: string }[] = [];
  const native: NativeRunner = async (binary, request) => {
    requests.push({ action: request.argv[0], destination: request.argv[4] });
    const result = await runConversationNative(binary, request);
    if (!changed && request.argv[0] === 'publish' && result.status === 0) {
      changed = true; assert.match(request.argv[4], /^archived_sessions\//);
      if (failure === 'cancel') c.sessions.jobs.cancel(session.id);
      else if (failure === 'worker-loss') await (c.sessions.jobs as any).worker.terminate();
      else {
        const db = new DatabaseSync(join(context.b.directory, 'goals_1.sqlite'));
        try { db.prepare('UPDATE thread_goals SET tokens_used=11 WHERE thread_id=?').run(context.id); } finally { db.close(); }
      }
    }
    return result;
  };
  const context = archivedConversation(t, native); c = context.c; session = context.session;
  if (failure === 'goal-change') {
    const db = new DatabaseSync(join(context.b.directory, 'goals_1.sqlite'));
    try { db.exec(readFileSync(resolve('tests/fixtures/codex-goals.sql'), 'utf8')); db.prepare('INSERT INTO thread_goals VALUES (?,?,?,?,?,?,?,?,?)').run(context.id, randomUUID(), 'Owned goal', 'active', 1000, 10, 1, 100, 200); } finally { db.close(); }
  }
  const original = readFileSync(context.archived);
  await assert.rejects(explicitlyRepairAndRestart(c, context.request), /취소|도구|종료|중단|Goal|변경|상태/);
  await within((async () => { while (c.sessions.jobs.has(session.id)) await delay(25); })(), 10000);
  assert.equal(c.sessions.terminals.size, 0); assert.ok(changed);
  assert.deepEqual(readFileSync(context.archived), original); assert.deepEqual(readFileSync(context.targetArchive), original);
  assert.ok(requests.some(request => request.action === 'record' && request.destination.startsWith('archived_sessions/')));
  assert.throws(() => assertPublicationHistory(context.a.directory, context.targetArchive), /충돌|중단/);
  assert.throws(() => assertConversationJobs(context.a.directory, context.id), /이전|완료/);
  await c.sessions.restart(session.id);
  assert.equal(session.nativeId, context.id); assert.equal(c.sessions.terminals.has(session.id), true);
  assert.deepEqual(readFileSync(context.archived), original);
});

test('native conversation approval rejects unrelated provider destinations and escaping paths before invoking its runner', async t => {
  const { c, request, root } = savedConversation(t);
  const claude = account(root); c.store.state.accounts.push(claude);
  let invoked = 0;
  const jobs = new ConversationJobs(request.entry, async () => { invoked++; return { status: 0, stdout: '', stderr: '' }; });
  t.after(() => jobs.close());
  for (const [profile, destinations] of [[request.account, ['projects/chat.jsonl', 'archived_sessions/../auth.json', '/sessions/chat.jsonl', 'sessions/../sessions/chat.jsonl', 'auth.json']], [{ id: claude.id, provider: claude.provider, directory: claude.directory, root: c.providers.verify(claude) }, ['sessions/chat.jsonl', 'archived_sessions/chat.jsonl', 'projects/../../outside.jsonl']]] as const) {
    for (const destination of destinations) {
      const id = randomUUID(), reply = new SharedArrayBuffer(256 * 1024);
      const pending = { job: { ...request, account: profile, id, version: 1 }, guard: () => {}, cancel: new SharedArrayBuffer(4) };
      const native = nativeRequestSchema.parse({ type: 'native', version: 1, id, requestId: randomUUID(), argv: ['probe', profile.root.path, profile.root.dev, profile.root.ino, destination, '-', '-', '-', 'a'.repeat(64), randomUUID(), 'transcript'], reply });
      await (jobs as any).invokeNative(pending, native);
      assert.equal(invoked, 0, destination);
      const header = new Int32Array(reply, 0, 2), result = JSON.parse(Buffer.from(reply, 8, header[1]).toString('utf8'));
      assert.ok(result.error, destination);
    }
  }
});

test('a terminal resize while its worker prepares resume reaches the new PTY before first output', async t => {
  const controlled = gate('probe'), { request, c, session, a } = savedConversation(t, controlled.native);
  c.sessions.resize(session.id, 107, 37);
  const restarting = explicitlyRepairAndRestart(c, request);
  try { await within(controlled.waiting, 10000); c.sessions.resize(session.id, 83, 24); }
  finally { controlled.release(); }
  await restarting;
  assert.equal(c.sessions.terminals.get(session.id)?.cols, 83); assert.equal(c.sessions.terminals.get(session.id)?.rows, 24);
  await within((async () => { while (!existsSync(join(a.directory, '.fixture-session-starts.jsonl'))) await delay(25); })(), 10000);
  const actual = JSON.parse(readFileSync(join(a.directory, '.fixture-session-starts.jsonl'), 'utf8').trim().split('\n').at(-1)!);
  assert.deepEqual({ cols: actual.cols, rows: actual.rows }, { cols: 83, rows: 24 });
});

function measureRestartWork(t: Parameters<typeof temporary>[0], c: Controller) {
  const empty = { journalOpen: 0, journalWrite: 0, journalRename: 0, journalClose: 0, ptySpawn: 0, historyStart: 0, stateCommit: 0, stateFsync: 0, workspaceFsync: 0, cliSettingsApply: 0 };
  const elapsed = { ...empty }, total = { ...empty };
  let statePrivateWaitMs = 0;
  const record = (key: keyof typeof elapsed, duration: number) => {
    elapsed[key] += duration; total[key] += duration;
  };
  const timed = <A extends unknown[], R>(key: keyof typeof elapsed, original: (...args: A) => R) =>
    function(this: unknown, ...args: A) {
      const start = performance.now();
      try { return original.apply(this, args); }
      finally { record(key, performance.now() - start); }
    };
  const writer = c.store['writer'], io = writer['io'];
  const workspaceIO = c.workspace['writer']['io'];
  // Wall times include worker waits. Keep these separate from main-thread synchronous work.
  const stages: { part: string; at: number; elapsedMs: number }[] = [];
  function stage<T>(part: string, start: () => Promise<T>) {
    const at = performance.now(), task = start();
    const end = () => stages.push({ part, at, elapsedMs: Math.round(performance.now() - at) });
    void task.then(end, end);
    return task;
  }
  const connect = c.workspace.prepare.bind(c.workspace), run = c.sessions.jobs.run.bind(c.sessions.jobs);
  // Terminal setup uses its own writers, outside the state.json fsync probe.
  const terminal = c.terminalIntegration, prepare = terminal.prepareNative;
  const routing = terminal['routing'], initial = routing.prepareFirstHelper.bind(routing);
  const preparations: { part: string; at: number; elapsedMs: number; threadCpuMs: number; privateWaitMs?: number }[] = [];
  const beginSetup = () => {
    const cpu = process.threadCpuUsage(), at = performance.now();
    return (part: string, privateWaitMs?: number) => {
      const elapsedMs = Math.round(performance.now() - at), { user, system } = process.threadCpuUsage(cpu);
      preparations.push({ part, at, elapsedMs, threadCpuMs: Math.round((user + system) / 1000), privateWaitMs });
    };
  };
  const writers: typeof writer = Object.getPrototypeOf(writer), write = writers.writeAfterFileSync;
  let finish: ReturnType<typeof beginSetup>, waiting: number, waited: number;
  const writeJournal = writers.writeAsync;
  const probes = [
    // Job journals await both fsync calls, but descriptor and rename work
    // between those waits still runs synchronously on the main thread.
    t.mock.method(writers, 'writeAsync', async function(this: StateFileWriter, ...args: Parameters<typeof writeJournal>) {
      if (!this.file.includes('/.swapdesk-conversation-jobs/')) return writeJournal.apply(this, args);
      const io = this['io'];
      const { openSync, writeSync, renameSync, closeSync } = io;
      Object.assign(io, {
        openSync: timed('journalOpen', openSync), writeSync: timed('journalWrite', writeSync),
        renameSync: timed('journalRename', renameSync), closeSync: timed('journalClose', closeSync),
      });
      try { await writeJournal.apply(this, args); }
      finally { Object.assign(io, { openSync, writeSync, renameSync, closeSync }); }
    }),
    t.mock.method(writers, 'writeAfterFileSync', function(this: typeof writer, ...args: Parameters<typeof write>) {
      if (this === writer) {
        // saveRunning returns at the private file sync. The resume and
        // completion hooks bracket the rest of publication in a later turn.
        const [bytes, expected, resume, complete, signal] = args;
        let pendingAt: number, resumedAt: number | undefined;
        const task = write.call(this, bytes, expected, () => {
          resumedAt = performance.now();
          statePrivateWaitMs += resumedAt - pendingAt;
          resume();
        }, failure => {
          try { complete(failure); }
          finally { if (resumedAt !== undefined) record('stateCommit', performance.now() - resumedAt); }
        }, signal);
        pendingAt = performance.now();
        return task;
      }
      const task = write.apply(this, args);
      if (this.file === routing.command) {
        finish('command', waited); waiting = performance.now();
      }
      return task;
    }),
    t.mock.method(routing, 'prepareFirstHelper', (current: () => void, signal: AbortSignal) => {
      const start = beginSetup();
      const task = initial(() => {
        waited = Math.round(performance.now() - waiting);
        finish = beginSetup(); current();
      }, signal);
      start('receipt'); waiting = performance.now();
      task.then(() => finish('helper', waited), () => {});
      return task;
    }),
    t.mock.method(terminal, 'prepareNative', function(this: typeof terminal, ...args: Parameters<typeof prepare>) {
      const finish = beginSetup();
      try { return prepare.apply(this, args); }
      finally { finish(args[2] === undefined ? 'all' : args[2].join('+') || 'helper'); }
    }),
    t.mock.method(c.workspace, 'prepare', (...args: Parameters<typeof connect>) => stage('workspace', () => connect(...args))),
    t.mock.method(c.sessions.jobs, 'run', (...args: Parameters<typeof run>) => stage(args[0].action, () => run(...args))),
    t.mock.method(workspaceIO, 'fsyncSync', timed('workspaceFsync', workspaceIO.fsyncSync)),
    t.mock.method(CliSettings.prototype, 'apply', timed('cliSettingsApply', CliSettings.prototype.apply)),
    t.mock.method(c.sessions as any, 'spawnTerminal', timed('ptySpawn', c.sessions['spawnTerminal'])),
    t.mock.method(WorkHistory.prototype, 'start', timed('historyStart', WorkHistory.prototype.start)),
    t.mock.method(c.store, 'commit', timed('stateCommit', c.store.commit)),
    t.mock.method(c.store, 'saveRunning', timed('stateCommit', c.store.saveRunning)),
    t.mock.method(io, 'fsyncSync', timed('stateFsync', io.fsyncSync)),
  ];
  const read = (sample = elapsed) => {
    assert.ok(sample.stateCommit >= sample.stateFsync, 'unmeasured synchronous state publication');
    return {
      journalOpen: Math.round(sample.journalOpen), journalWrite: Math.round(sample.journalWrite),
      journalRename: Math.round(sample.journalRename), journalClose: Math.round(sample.journalClose),
      workspaceFsync: Math.round(sample.workspaceFsync), cliSettingsApply: Math.round(sample.cliSettingsApply),
      ptySpawn: Math.round(sample.ptySpawn), historyStart: Math.round(sample.historyStart),
      stateFsync: Math.round(sample.stateFsync), stateCommitExcludingFsync: Math.round(sample.stateCommit - sample.stateFsync),
    };
  };
  return {
    restore: () => probes.forEach(probe => probe.mock.restore()),
    stages: (started: number) => stages.map(({ at, ...entry }) => ({ atMs: Math.round(at - started), ...entry })),
    terminalPreparation: (started: number) => preparations.map(({ at, ...entry }) => ({ atMs: Math.round(at - started), ...entry })),
    reset: () => Object.assign(elapsed, empty),
    read: () => read(),
    totals: () => ({ totalSyncMs: read(total), statePrivateWaitMs: Math.round(statePrivateWaitMs) }),
  };
}

test('restart timing isolates synchronous journal operations on either side of asynchronous flushes', async t => {
  const { c, root } = savedConversation(t);
  const directory = join(root, '.swapdesk-conversation-jobs');
  mkdirSync(directory);
  let now = 0, closeMs = 0;
  const journal = new StateFileWriter(join(directory, 'fixture.json'), {
    async fsync(fd) { await promisify(fsync)(fd); now += 100; },
    renameSync(from, to) { now += 13; renameSync(from, to); },
    closeSync(fd) { closeMs += 7; now += 7; closeSync(fd); },
  });
  const clock = t.mock.method(performance, 'now', () => now);
  const work = measureRestartWork(t, c);
  try {
    const writing = journal.writeAsync('{}', null);
    assert.equal(work.read().journalRename, 0);
    work.reset();
    await writing;
    assert.equal(work.read().journalRename, 13);
    assert.ok(closeMs > 0);
    assert.equal(work.totals().totalSyncMs.journalClose, closeMs);
    assert.equal(work.totals().totalSyncMs.stateFsync, 0);
    assert.equal(now, 213 + closeMs);
  } finally { work.restore(); clock.mock.restore(); }
});

test('restart timing separates the private file wait from synchronous publication across pulses', async t => {
  const { c, session, a } = savedConversation(t);
  const io = c.store['writer']['io'], sync = io.fsyncSync, flush = io.fsync;
  let now = 0;
  const clock = t.mock.method(performance, 'now', () => now);
  t.mock.method(io, 'fsyncSync', (fd: number) => { now += 7; sync(fd); });
  t.mock.method(io, 'fsync', async (fd: number) => { await flush(fd); now += 40; });
  const workspace = c.workspace['writer'], syncWorkspace = workspace['io'].fsyncSync;
  t.mock.method(workspace['io'], 'fsyncSync', (fd: number) => { now += 11; syncWorkspace(fd); });
  t.mock.method(c.workspace, 'prepare', async () => {
    workspace.write(JSON.stringify({ version: 1, roots: {}, accounts: {} }), null);
    await delay(0); now += 30;
    return a;
  });
  const work = measureRestartWork(t, c);
  try {
    await c.workspace.prepare(a);
    assert.deepEqual(work.stages(0), [{ part: 'workspace', atMs: 0, elapsedMs: 52 }]);
    assert.equal(work.read().workspaceFsync, 22);
    assert.equal(work.read().stateFsync, 0);
    session.name = 'Restarted';
    const saving = c.store.saveRunning(() => { now += 3; return true; });
    const before = work.read();
    work.reset();
    await saving;
    assert.equal(work.read().stateFsync, 7);
    assert.equal(work.read().stateCommitExcludingFsync, 3);
    assert.equal(before.stateCommitExcludingFsync, 3);
    assert.equal(work.totals().statePrivateWaitMs, 40);
    assert.equal(work.totals().totalSyncMs.stateCommitExcludingFsync, 6);
    work.reset();
    session.name = 'Committed';
    c.store.save();
    assert.equal(work.read().stateFsync, 14);
    assert.equal(work.read().stateCommitExcludingFsync, 0);
    assert.equal(work.totals().totalSyncMs.stateFsync, 21);
  } finally { work.restore(); clock.mock.restore(); }
});

for (const megabytes of [128, 256]) test(`${megabytes} MiB managed resume keeps snapshot, unrelated account and authenticated device HTTP responsive while native publication is held`, { timeout: 90000 }, async t => {
  const controlled = gate('publish'), { request, c, b, session, id, token, root, source, a } = savedConversation(t, controlled.native, megabytes);
  const schema = readFileSync(resolve('tests/fixtures/codex-goals.sql'), 'utf8'), db = new DatabaseSync(join(b.directory, 'goals_1.sqlite'));
  db.exec(schema); db.prepare('INSERT INTO thread_goals VALUES (?,?,?,?,?,?,?,?,?)').run(id, randomUUID(), 'Synthetic durable goal', 'paused', 123456, 23456, 345, 1000, 2000); db.prepare('INSERT INTO thread_goal_continuation_deferrals VALUES (?)').run(id); db.close();
  await c.devices.configure({ enabled: true, name: 'Owned device', address: '127.0.0.1', port: 0 });
  const work = performanceChecks ? measureRestartWork(t, c) : undefined;
  const resolution = 10, lag = monitorEventLoopDelay({ resolution }); lag.enable();
  const started = performance.now();
  // The native histogram can miss synchronous PTY and ledger work that ends
  // in the same turn as restart. Include that final, still-open interval.
  let lastTick = started;
  // The histogram has its own sampling clock. Record overlapping phases
  // for the longest completed interval of this timer, before resetting it.
  const phases = [{ name: 'cli', at: started }];
  const phase = (name: string) => { if (work) phases.push({ name, at: performance.now() }); };
  let lastCpu = work && process.threadCpuUsage();
  let longest = { start: started, end: started, syncMs: work?.read(), threadCpuMs: 0 };
  const pulse = setInterval(() => {
    const now = performance.now();
    if (work && lastCpu) {
      const cpu = process.threadCpuUsage();
      if (now - lastTick > longest.end - longest.start) {
        const threadCpuMs = Math.round((cpu.user + cpu.system - lastCpu.user - lastCpu.system) / 1000);
        longest = { start: lastTick, end: now, syncMs: work.read(), threadCpuMs };
      }
      lastCpu = cpu;
    }
    lastTick = now; work?.reset();
  }, resolution).unref();
  const stopSampling = () => {
    clearInterval(pulse);
    if (lag.disable()) work?.restore();
  };
  t.after(stopSampling);
  const resumed = explicitlyRepairAndRestart(c, request, phase)
    .then(restartMilliseconds => ({ restartMilliseconds, ready: performance.now() }))
    .finally(stopSampling);
  try {
    await within(controlled.waiting, 45000);
    phase('heldChecks');
    const at = performance.now();
    const [snapshot, independent, http] = await within(Promise.all([
      c.invoke({ type: 'snapshot' }), c.invoke({ type: 'account.update', id: b.id, name: 'Independent update' }),
      fetch(`http://127.0.0.1:${c.devices.snapshot().port}/v2/status`, { headers: { Authorization: `Bearer ${token}` } }),
    ]), performanceChecks ? 1000 : 10000);
    assert.ok(snapshot); assert.ok(independent); assert.equal(http.status, 200); await http.arrayBuffer();
    if (performanceChecks) assert.ok(performance.now() - at < 1000);
    t.diagnostic(`controller and authenticated HTTP responded during held publication in ${Math.round(performance.now() - at)}ms`);
    await assert.rejects(removeAccount(c, session.accountId), /진행 중/);
    phase('heldWait');
    await delay(2100); assert.equal(c.sessions.terminals.has(session.id), false);
  } finally { phase('publish'); controlled.release(); }
  const { restartMilliseconds, ready } = await resumed;
  const sampledMainLagMs = Math.round(lag.max / 1e6), finalMainIntervalMs = Math.round(ready - lastTick);
  assert.equal(session.nativeId, id); assert.equal(session.accountId, a.id); assert.ok(c.sessions.terminals.has(session.id));
  assert.equal(await prefixDigest(session.transcript!, statSync(source).size), await prefixDigest(source, statSync(source).size));
  const targetGoal = new DatabaseSync(join(a.directory, 'goals_1.sqlite'), { readOnly: true });
  assert.equal(targetGoal.prepare('SELECT tokens_used FROM thread_goals WHERE thread_id=?').get(id)?.tokens_used, 23456); assert.equal(targetGoal.prepare('SELECT count(*) n FROM thread_goal_continuation_deferrals WHERE thread_id=?').get(id)?.n, 1); targetGoal.close();
  assert.equal(readdirSync(join(a.directory, '.swapdesk-conversation-jobs')).length, 0);
  const verified = performance.now();
  t.diagnostic(JSON.stringify({
    historyMiB: megabytes, totalMilliseconds: Math.round(verified - started), restartMilliseconds, verificationMilliseconds: Math.round(verified - ready),
    maximumMainLagMs: Math.max(sampledMainLagMs, finalMainIntervalMs), sampledMainLagMs, finalMainIntervalMs,
    ...(work && {
      conversationStages: work.stages(started),
      terminalPreparation: work.terminalPreparation(started),
      ...work.totals(),
      finalSyncMs: work.read(),
      longestCompletedPulse: {
        atMs: Math.round(longest.start - started), intervalMs: Math.round(longest.end - longest.start),
        threadCpuMs: longest.threadCpuMs, syncMs: longest.syncMs,
        phases: phases.filter(({ at }, i) => at < longest.end && (phases[i + 1]?.at ?? ready) > longest.start).map(p => p.name),
      },
    }),
    processRSSIncludingWorkersMiB: Math.round(process.memoryUsage().rss / 1024 ** 2), runtime: process.version, platform: process.platform, ownedRoot: root,
  }));
});

test('257 MiB Claude migration moves history without copying and switching keeps one live transcript and private credentials', { timeout: 90000 }, async t => {
  let c: Controller;
  closeWithTest(t, () => c);
  const root = realpathSync(temporary(t));
  c = new Controller(root, join(root, '.swapdesk'), host, () => {});
  const a = account(root), b = account(root); c.store.state.accounts.push(a, b); c.store.state.settings.claudePath = resolve('tests/fixtures/fake-cli.mjs');
  const auth = Buffer.from('{}'); for (const value of [a, b]) writeFileSync(join(value.directory, '.fixture-auth.json'), auth);
  const settings = Buffer.from('{"permissions":{"allow":["Read"]},"hooks":{"Stop":[]}}');
  for (const value of [a,b]) writeFileSync(join(value.directory, 'settings.json'), settings);
  const originalId = randomUUID(), source = join(a.directory, 'projects', 'owned', `${originalId}.jsonl`);
  mkdirSync(join(source, '..'), {recursive:true});
  const userId=randomUUID();
  writeFileSync(source, [
    {type:'system',sessionId:originalId},
    {type:'user',sessionId:originalId,uuid:userId,message:{role:'user',content:'synthetic completed turn'}},
    {type:'assistant',sessionId:originalId,uuid:randomUUID(),parentUuid:userId,message:{role:'assistant',content:'synthetic response',stop_reason:'end_turn'}}
  ].map(row=>JSON.stringify(row)+'\n').join(''));
  const padding = JSON.stringify({ type: 'system', sessionId: originalId, padding: 'x'.repeat(64 * 1024 - 128) }) + '\n';
  appendHistory(source, padding, Math.ceil((257 * 1024 * 1024 + 1 - statSync(source).size) / Buffer.byteLength(padding)));
  const length = statSync(source).size, originalDigest = await prefixDigest(source,length);
  const session: ManagedSession = {id:randomUUID(),kind:'work',provider:'claude',accountId:a.id,name:'Large Claude',cwd:root,nativeId:originalId,transcript:source,state:'stopped',startedAt:Date.now()};
  c.store.state.sessions.push(session); c.store.save();
  const moved = statSync(source).ino;
  await within(c.invoke({type:'session.restart',id:session.id}),45000);
  assert.equal(statSync(join(root,'.swapdesk','workspaces','claude','projects','owned',`${originalId}.jsonl`)).ino,moved);
  const deadline=Date.now()+30000;
  while (!(c.sessions as any).activities.get(session.id)?.safe) {assert.ok(Date.now()<deadline);await c.sessions.poll();await delay(10);}
  const sharedTranscript=session.transcript, defaultAccount=c.store.state.active.claude;
  await c.invoke({type:'account.refresh',id:b.id});
  const preview = await c.invoke({type:'session.switch.preview',targetId:b.id,sessionIds:[session.id]}) as SwitchPreview;
  assert.equal(preview.sessions[0].eligible,true,preview.sessions[0].reason);
  const operation=await c.invoke({type:'session.switch.execute',previewId:preview.id,revision:preview.revision}) as SwitchOperation;
  assert.equal(operation.status,'complete');assert.equal(session.nativeId,originalId);assert.equal(session.accountId,b.id);assert.equal(session.transcript,sharedTranscript);
  assert.equal(c.store.state.active.claude,defaultAccount);
  assert.equal(await prefixDigest(session.transcript!,length),originalDigest);
  assert.equal(existsSync(join(a.directory,`.swapdesk-workspace-originals-${a.id}`,'projects','owned',`${originalId}.jsonl`)),false);
  for (const value of [a,b]) assert.deepEqual(readFileSync(join(value.directory,'.fixture-auth.json')),auth);
  assert.deepEqual(readFileSync(join(b.directory,'settings.json')),settings);
});

test('Codex resume rechecks every source profile after worker dispatch without adopting unregistered folders', async t => {
  const { root, c, session, a, b, path } = savedConversation(t);
  const extra = account(root, { provider: 'codex' });
  c.store.state.accounts.push(extra);
  const dry = () => c.sessions['conversation']('resume', session, a, undefined, true);
  const before = readFileSync(path);
  await dry();
  const run = c.sessions.jobs.run.bind(c.sessions.jobs);
  let rejected: unknown;
  t.mock.method(c.sessions.jobs, 'run', (...[request, guard, key]: Parameters<typeof run>) => {
    assert.deepEqual(request.profiles.map(profile => profile.id), [a.id, b.id]);
    const pending = run(request, () => {
      try { guard(); } catch (error) { rejected = error; throw error; }
    }, key);
    renameSync(extra.directory, extra.directory + '-original');
    symlinkSync(b.directory, extra.directory, 'dir');
    return pending;
  });
  await assert.rejects(dry());
  assert.match(String(rejected), /같은 계정 폴더/);
  assert.equal(c.profileRoots.hasBinding(extra), false);
  assert.deepEqual(readFileSync(path), before);
});

test('idle discovery verifies the profile once per phase and rejects a new alias during worker readback', async t => {
  const { c, a, b, session } = savedConversation(t);
  await c.sessions.discover(session, a);
  const access = t.mock.method(c.profileRoots, 'access');
  await c.sessions.discover(session, a);
  // Build the profile, dispatch to the ready worker, then check its result.
  assert.equal(access.mock.callCount(), 3);
  const run = c.sessions.jobs.run.bind(c.sessions.jobs);
  const before = structuredClone(session);
  t.mock.method(c.sessions.jobs, 'run', (...args: Parameters<typeof run>) => {
    const reading = run(...args);
    renameSync(b.directory, b.directory + '-preserved');
    symlinkSync(a.directory, b.directory, 'dir');
    return reading;
  });
  await assert.rejects(c.sessions.discover(session, a), /같은 계정 폴더/);
  assert.deepEqual(session, before);
});

test('only inline automatic discovery shares the initial profile check and every poll rereads activity', async t => {
  const { c, a, b, root, request } = savedConversation(t);
  await c.invoke({ type: 'cli.refresh' });
  const { sessions } = c;
  sessions.watchTerminals([]);
  const session = await sessions.start(a, root, 'automatic discovery');
  const activity = (sessions as any).activities.get(session.id);
  await within((async () => {
    while (session.state !== 'idle' || !activity.safe) { await sessions.poll(); await delay(25); }
  })(), 10000);
  const access = t.mock.method(c.profileRoots, 'access'), reads = t.mock.method(activity, 'read');
  const tick = async (expected: number, direct = false) => {
    const before = access.mock.callCount(), read = reads.mock.callCount();
    if (direct) await sessions.poll(); else await sessions.poll('automatic');
    assert.equal(access.mock.callCount() - before, expected);
    assert.equal(reads.mock.callCount() - read, 1);
  };
  await tick(4, true);
  await tick(3);
  const held = sessions.jobs.run({ ...request, action: 'discover', dryRun: true }, () => {});
  await Promise.all([held, tick(5)]); // Queue admission and delayed dispatch each recheck the profile.
  await tick(3);

  const run = sessions.jobs.run.bind(sessions.jobs);
  const change = t.mock.method(sessions.jobs, 'run', (...args: Parameters<typeof run>) => {
    const result = run(...args);
    renameSync(b.directory, b.directory + '-preserved');
    symlinkSync(a.directory, b.directory, 'dir');
    return result;
  });
  try { await assert.rejects(sessions.poll('automatic'), /같은 계정 폴더/); }
  finally { change.mock.restore(); unlinkSync(b.directory); renameSync(b.directory + '-preserved', b.directory); }
  await tick(3);
});

test('bounded conversation queue coalesces repeated discovery and cancellation drains the active native operation', async t => {
  const controlled = gate('probe'), { request, c } = savedConversation(t);
  const jobs = new ConversationJobs(request.entry, controlled.native); t.after(async () => { controlled.release(); await jobs.close(); });
  const first = jobs.run(request, () => {}); const rejectedFirst = assert.rejects(first, /취소/); await controlled.waiting;
  const queued = Array.from({ length: 16 }, () => jobs.run({ ...request, action: 'discover', dryRun: true, session: { ...request.session, id: randomUUID() } }, () => {}));
  await assert.rejects(jobs.run({ ...request, action: 'discover', dryRun: true }, () => {}), /대기열/);
  jobs.cancel(request.session.id); const closing = jobs.close(); let done = false; void closing.then(() => { done = true; });
  for (const pending of queued) void pending.catch(() => {});
  await delay(25); assert.equal(done, false); controlled.release(); await rejectedFirst; await closing;
  assert.equal((await Promise.allSettled(queued)).every(result => result.status === 'rejected'), true);
  const coalescing = new ConversationJobs(request.entry); t.after(() => coalescing.close());
  const repeated = coalescing.run({ ...request, action: 'discover', dryRun: true }, () => {}, 'same-execution');
  assert.equal(coalescing.run({ ...request, action: 'discover', dryRun: true }, () => {}, 'same-execution'), repeated);
  await repeated; assert.equal(c.sessions.terminals.size, 0);
});

test('shutdown cancels a held publication within its deadline and preserves the incomplete ledger', async t => {
  const controlled = gate('publish', true), { request, c, a, id, path, source } = savedConversation(t);
  t.after(() => controlled.release());
  const jobs = new ConversationJobs(request.entry, controlled.native);
  const running = jobs.run(request, () => {}), rejected = assert.rejects(running, /취소|종료/);
  await controlled.waiting;
  const published = readFileSync(path); assert.deepEqual(published, readFileSync(source));
  const before = performance.now(), closing = jobs.close(performance.now() + 150);
  assert.equal(jobs.close(), closing);
  await assert.rejects(closing, /종료/); assert.ok(performance.now() - before < 1500);
  await rejected; assert.equal(jobs.has(request.session.id), true);
  assert.throws(() => assertConversationJobs(a.directory, id), /이전|완료/);
  controlled.release();
  await within((async () => { while (jobs.has(request.session.id)) await delay(10); })(), 2000);
  assert.deepEqual(readFileSync(path), published); assert.throws(() => assertConversationJobs(a.directory, id), /이전|완료/);
  assert.equal(c.sessions.terminals.size, 0);
  await assert.rejects(jobs.run(request, () => {}), /종료/);
});

test('shutdown bounds a nonresponsive worker while preserving its prepared job', async t => {
  const { root, request, a, id, path, source } = savedConversation(t), bundle = join(root, 'owned-worker'); mkdirSync(bundle);
  writeFileSync(join(bundle, 'conversation-worker.cjs'), `
    const { parentPort } = require('node:worker_threads');
    parentPort.postMessage({ type: 'ready', version: 1, sqlite: true });
    parentPort.on('message', () => {
      require('node:fs').writeFileSync(__dirname + '/received', '');
      const state = new Int32Array(new SharedArrayBuffer(4));
      while (true) Atomics.wait(state, 0, 0, 1000);
    });
  `);
  const jobs = new ConversationJobs(join(bundle, 'launcher.cjs'));
  const before = readFileSync(path), original = readFileSync(source), running = jobs.run({ ...transferRequest(request, source), entry: join(bundle, 'launcher.cjs') }, () => {}), failed = assert.rejects(running, /종료|취소/);
  await within((async () => { while (!existsSync(join(bundle, 'received'))) await delay(10); })(), 2000);
  await assert.rejects(jobs.close(performance.now() + 150), /종료/); await failed;
  await within((async () => { while (jobs.has(request.session.id)) await delay(10); })(), 2000);
  assert.deepEqual(readFileSync(path), before); assert.deepEqual(readFileSync(source), original);
  assert.throws(() => assertConversationJobs(a.directory, id), /이전|완료/);
});

test('known Claude discovery finds its original among more than six thousand records', async t => {
  const { root, c, request } = savedConversation(t), a = account(root), id = '00000000-0000-4000-a000-000000000001'; c.store.state.accounts.push(a);
  const folder = join(a.directory, 'projects', 'owned-project'); mkdirSync(folder, { recursive: true });
  const path = join(folder, `${id}.jsonl`); writeFileSync(path, JSON.stringify({ type: 'system', sessionId: id }) + '\n');
  for (let index = 0; index < 6000; index++) writeFileSync(join(folder, `10000000-0000-4000-a000-${String(index).padStart(12, '0')}.jsonl`), '{}\n');
  const profile = { id: a.id, provider: a.provider, directory: a.directory, root: c.providers.verify(a) };
  const result = await c.sessions.jobs.run({ ...request, action: 'discover', account: profile, profiles: [profile], roots: [profile.root], session: { ...request.session, provider: 'claude', accountId: a.id, nativeId: id, transcript: null, codexBinding: undefined }, dryRun: true }, () => {});
  assert.equal(result.transcript, path); assert.equal(result.nativeId, id);
});

for (const ledgerProfile of ['source', 'empty registered profile'] as const) test(`managed resume refuses ${ledgerProfile === 'source' ? 'a source' : 'an empty registered profile'} conflict ledger created while its native probe was held`, async t => {
  const controlled = gate('probe'); let publications = 0;
  const native: NativeRunner = (binary, request, options) => { if (request.argv[0] === 'publish') publications++; return controlled.native(binary, request, options); };
  const { request, c, a, b, id, path, source } = savedConversation(t, native); t.after(() => controlled.release());
  const conflicted = ledgerProfile === 'source' ? b : account(c.home, { provider: 'codex' });
  if (ledgerProfile !== 'source') {
    c.store.state.accounts.push(conflicted);
    const profile = { id: conflicted.id, provider: conflicted.provider, directory: conflicted.directory, root: c.providers.verify(conflicted) };
    request.profiles.push(profile); request.roots.push(profile.root);
  }
  const original = readFileSync(source), destination = readFileSync(path);
  const restarting = explicitlyRepairAndRestart(c, request), refused = assert.rejects(restarting, error => {
    assert.ok(error instanceof Error); t.diagnostic(`held-probe rejection: ${error.message}`);
    assert.match(error.message, /이 대화의 이전 준비 작업을 완료하지 못했습니다/); return true;
  });
  await controlled.waiting;
  writeConversationRecord({ version: 1, id: randomUUID(), provider: 'codex', nativeId: id, root: c.providers.verify(conflicted), phase: 'conflict', transactions: [], owner: { pid: process.pid, birth: processBirth(process.pid) } });
  controlled.release(); await refused;
  assert.equal(publications, 0); assert.equal(c.sessions.terminals.size, 0);
  assert.deepEqual(readFileSync(path), destination); assert.deepEqual(readFileSync(source), original);
  assert.throws(() => assertConversationJobs(conflicted.directory, id), /이전|완료/); assert.doesNotThrow(() => assertConversationJobs(a.directory, id));
  await assert.rejects(explicitlyRepairAndRestart(c, request), /이전|완료|중단|충돌/);
  assert.equal(publications, 0); assert.equal(c.sessions.terminals.size, 0); assert.deepEqual(readFileSync(source), original);
});

test('explicitly scoped repair before managed resume rechecks source publication authority after its native probe was held', async t => {
  const controlled = gate('probe'); let publications = 0;
  const native: NativeRunner = (binary, request, options) => { if (request.argv[0] === 'publish') publications++; return controlled.native(binary, request, options); };
  const { c, b, path, source, request } = savedConversation(t, native); t.after(() => controlled.release());
  const bytes = Buffer.concat([readFileSync(source), Buffer.from('{"type":"event_msg","payload":{"type":"synthetic","authority":"owned"}}\n')]);
  const receipt = prepareFilePublication(b.directory, source, bytes, readFileSnapshot(b.directory, source), [], request.entry).publish(); assert.ok(receipt);
  const destination = readFileSync(path), identity = statSync(source);
  const restarting = explicitlyRepairAndRestart(c, request), refused = assert.rejects(restarting, /이 대화 또는 설정의 이전 저장이 중단됐거나 충돌했습니다/);
  await controlled.waiting; invalidatePublication(b.directory, receipt, request.entry); controlled.release(); await refused;
  assert.equal(publications, 0); assert.equal(c.sessions.terminals.size, 0);
  assert.deepEqual(readFileSync(path), destination); assert.deepEqual(readFileSync(source), bytes);
  assert.equal(statSync(source).dev, identity.dev); assert.equal(statSync(source).ino, identity.ino);
  assert.throws(() => assertPublicationHistory(b.directory, source), /이전 저장이 중단됐거나 충돌/);
  await assert.rejects(explicitlyRepairAndRestart(c, request), /이전 저장이 중단됐거나 충돌/); assert.equal(publications, 0); assert.equal(c.sessions.terminals.size, 0);
});

test('explicitly scoped repair before managed resume refuses a new divergent target candidate after its native probe was held', async t => {
  const controlled = gate('probe'); let publications = 0;
  const native: NativeRunner = (binary, request, options) => { if (request.argv[0] === 'publish') publications++; return controlled.native(binary, request, options); };
  const { request, c, a, session, id, path, source } = savedConversation(t, native); t.after(() => controlled.release());
  const destination = readFileSync(path), original = readFileSync(source), foreign = join(a.directory, 'sessions', `extra-${id}.jsonl`);
  const bytes = Buffer.concat([destination, Buffer.from('{"type":"event_msg","payload":{"type":"synthetic","branch":"foreign"}}\n')]);
  const restarting = explicitlyRepairAndRestart(c, request), refused = assert.rejects(restarting, /후보|같은 ID|변경/);
  await controlled.waiting; writeFileSync(foreign, bytes); controlled.release(); await refused;
  assert.equal(publications, 0); assert.equal(c.sessions.terminals.size, 0);
  assert.deepEqual(readFileSync(path), destination); assert.deepEqual(readFileSync(source), original); assert.deepEqual(readFileSync(foreign), bytes);
  await assert.rejects(c.sessions.restart(session.id), /여러|같은|후보|변경/); assert.equal(publications, 0); assert.equal(c.sessions.terminals.size, 0);
  assert.deepEqual(readFileSync(foreign), bytes);
});

test('cancel after verified publication preserves originals and the next restart reconciles the interrupted preparation', async t => {
  const controlled = gate('publish', true), { request, c, session, a, id, path, source } = savedConversation(t, controlled.native);
  const before = readFileSync(source); const restarting = explicitlyRepairAndRestart(c, request), failed = assert.rejects(restarting, /취소|도구/);
  await controlled.waiting; c.sessions.jobs.cancel(session.id); controlled.release(); await failed;
  assert.deepEqual(readFileSync(path), before); assert.deepEqual(readFileSync(source), before); assert.equal(c.sessions.terminals.size, 0);
  assert.throws(() => assertConversationJobs(a.directory, id), /이전|완료/); assert.throws(() => assertPublicationHistory(a.directory, path), /충돌|중단/);
  await c.sessions.restart(session.id);
  assert.equal(session.nativeId, id); assert.equal(c.sessions.terminals.has(session.id), true);
  assert.ok(readFileSync(session.transcript!).subarray(0, before.length).equals(before));
});

test('worker loss after native publication recovers receipts without treating history-only publication as a complete job', async t => {
  let c: Controller, killed = false;
  const native: NativeRunner = async (binary, request) => {
    const result = await runConversationNative(binary, request);
    if (!killed && request.argv[0] === 'publish' && result.status === 0) { killed = true; await (c.sessions.jobs as any).worker.terminate(); }
    return result;
  };
  const context = savedConversation(t, native); c = context.c;
  await assert.rejects(explicitlyRepairAndRestart(c, context.request), /종료|중단|도구/);
  assert.throws(() => assertConversationJobs(context.a.directory, context.id), /이전|완료/);
  const deadline = Date.now() + 10000;
  while (true) {
    try { assertPublicationHistory(context.a.directory, context.path); }
    catch { break; }
    assert.ok(Date.now() < deadline, 'recovery worker did not invalidate the native receipt'); await delay(25);
  }
  assert.equal(c.sessions.terminals.size, 0); assert.deepEqual(readFileSync(context.path), readFileSync(context.source));
});

for (const change of ['root-replaced', 'stale-generation'] as const) test(`${change} during conversation preflight cannot publish or spawn a replacement execution`, async t => {
  const controlled = gate('probe'), { request, c, a, session, path, source, root } = savedConversation(t, controlled.native);
  const original = readFileSync(path), before = readFileSync(source), starting = explicitlyRepairAndRestart(c, request);
  const rejected = assert.rejects(starting, change === 'stale-generation' ? /작업 실행이 변경됐습니다/ : /변경|폴더/);
  await controlled.waiting;
  if (change === 'root-replaced') {
    renameSync(a.directory, a.directory + '-original'); const foreign = join(root, 'foreign-default'); mkdirSync(foreign); writeFileSync(join(foreign, 'sentinel'), 'owned foreign sentinel'); symlinkSync(foreign, a.directory);
  } else (c.sessions as any).generations.set(session.id, 999);
  controlled.release(); await rejected;
  assert.equal(c.sessions.terminals.size, 0); assert.equal(session.accountId, a.id); assert.deepEqual(readFileSync(source), before);
  if (change === 'root-replaced') { assert.deepEqual(readFileSync(join(a.directory + '-original', 'sessions', path.split('/').at(-1)!)), original); assert.equal(readFileSync(join(a.directory, 'sentinel'), 'utf8'), 'owned foreign sentinel'); }
  else assert.deepEqual(readFileSync(path), original);
});

test('owned native timeout closes its original child handle while the event loop remains available', async t => {
  const root = temporary(t), binary = join(root, 'owned-timeout-tool');
  writeFileSync(binary, `#!${process.execPath}\nprocess.on('SIGTERM',()=>{}); setInterval(()=>{},1000);\n`, { mode: 0o700 });
  const request = nativeRequestSchema.parse({ type: 'native', version: 1, id: randomUUID(), requestId: randomUUID(), argv: ['probe', root, '1', '1', 'sessions/test.jsonl', '-', '-', '-', 'a'.repeat(64), randomUUID(), 'transcript'], reply: new SharedArrayBuffer(256 * 1024) });
  const pending = runConversationNative(binary, request, 200); await within(delay(25));
  const result = await within(pending, 3000); assert.ok(result.error); assert.notEqual(result.status, 0);
});

test('Goal source changes after history publication leave an incomplete job and invalidate the receipt', async t => {
  const controlled = gate('publish', true), { request, c, a, b, id, source, path } = savedConversation(t, controlled.native);
  const goalPath = join(b.directory, 'goals_1.sqlite'), db = new DatabaseSync(goalPath); db.exec(readFileSync(resolve('tests/fixtures/codex-goals.sql'), 'utf8'));
  db.prepare('INSERT INTO thread_goals VALUES (?,?,?,?,?,?,?,?,?)').run(id, randomUUID(), 'Owned goal', 'active', 1000, 10, 1, 100, 200); db.close();
  const resuming = explicitlyRepairAndRestart(c, request), failed = assert.rejects(resuming, /Goal|변경|상태/); await controlled.waiting;
  const changed = new DatabaseSync(goalPath); changed.prepare('UPDATE thread_goals SET tokens_used=11 WHERE thread_id=?').run(id); changed.close(); controlled.release(); await failed;
  assert.equal(c.sessions.terminals.size, 0); assert.deepEqual(readFileSync(path), readFileSync(source));
  assert.throws(() => assertConversationJobs(a.directory, id), /이전|완료/); assert.throws(() => assertPublicationHistory(a.directory, path), /충돌|중단/);
});

for (const failure of ['missing', 'broken'] as const) test(`worker startup ${failure} rejects queued work without changing history`, async t => {
  const { root, request, path, c } = savedConversation(t), directory = join(root, 'owned-worker-startup'); mkdirSync(directory);
  if (failure === 'broken') writeFileSync(join(directory, 'conversation-worker.cjs'), 'throw new Error("owned worker startup failure");');
  const jobs = new ConversationJobs(join(directory, 'launcher.cjs')); t.after(() => jobs.close()); const bytes = readFileSync(path);
  await assert.rejects(jobs.run(request, () => {}), /도구|중단|종료/); await jobs.close(); assert.deepEqual(readFileSync(path), bytes); assert.equal(c.sessions.terminals.size, 0);
});

test('worker failure retains the removal reservation until owned native readback and recovery finish', async t => {
  let c: Controller, release!: () => void, killed = false;
  const held = new Promise<void>(done => { release = done; }); t.after(() => release());
  const native: NativeRunner = async (binary, request) => {
    const result = await runConversationNative(binary, request);
    if (!killed && request.argv[0] === 'publish' && result.status === 0) { killed = true; await (c.sessions.jobs as any).worker.terminate(); await held; }
    return result;
  };
  const context = savedConversation(t, native); c = context.c;
  await assert.rejects(explicitlyRepairAndRestart(c, context.request), /종료|중단|도구/);
  try { await assert.rejects(removeAccount(c, context.a.id), /진행 중/); assert.ok(c.store.state.accounts.includes(context.a)); }
  finally { release(); }
  await within((async () => { while (c.sessions.jobs.has(context.session.id)) await delay(25); })(), 10000);
  await removeAccount(c, context.a.id); assert.ok(!c.store.state.sessions.includes(context.session));
});

test('a verified logical Codex binding keeps its differently named physical root during branch and ancestry checks', async t => {
  const { c, request, path, source, a, id } = savedConversation(t);
  const other = randomUUID(), pinned = join(a.directory, 'sessions', `rollout-${other}.jsonl`);
  renameSync(path, pinned); request.session.transcript = pinned;
  const header = readFileSync(pinned, 'utf8');
  appendFileSync(pinned, '{"type":"pinned"}\n');
  for (const dryRun of [true, false]) await assert.rejects(c.sessions.jobs.run({ ...request, dryRun }, () => {}), /서로 다른 내용/);
  assert.equal(existsSync(path), false); assert.equal(readFileSync(pinned, 'utf8'), header + '{"type":"pinned"}\n');
  writeFileSync(source, readFileSync(pinned, 'utf8') + '{"type":"continued"}\n');
  for (let index = 0; index < 2; index++) {
    const result = await c.sessions.jobs.run(request, () => {});
    assert.equal(result.transcript, pinned); assert.equal(result.nativeId, id); assert.equal(result.codexBinding?.status, 'verified');
    assert.deepEqual(readFileSync(pinned), readFileSync(source)); assert.equal(existsSync(path), false);
  }
  renameSync(source, source + '.saved');
  const meta = JSON.parse(header);
  Object.assign(meta.payload, { history_mode: 'paginated', history_base: { thread_id: randomUUID(), end_ordinal_exclusive: 1, end_byte_offset: 1 } });
  writeFileSync(pinned, JSON.stringify(meta) + '\n');
  await assert.rejects(c.sessions.jobs.run(request, () => {}), /참조하는 원본 기록/);
});

test('moving an already bound account to a shared folder accepts a proven path change only while the preserved original is a prefix', async t => {
  const { c, a, b, path, source, request } = savedConversation(t);
  const next = join(b.directory, 'sessions', 'different', basename(source));
  mkdirSync(join(next, '..')); renameSync(source, next);
  await c.workspace.prepare(b);
  const shared = await c.workspace.prepare(a), mapped = c.workspace.transcript(a, path)!;
  const originalRoot = c.workspace.transcriptOriginalRoot(a, path, mapped)!;
  const account = { ...request.account, directory: shared.directory, root: directoryIdentity(shared.directory) };
  const job = { ...request, account, profiles: [account], roots: [account.root, originalRoot], session: { ...request.session, transcript: mapped, originalRoot } };
  const result = await c.sessions.jobs.run(job, () => {});
  assert.equal(result.transcript, join(shared.directory, 'sessions', 'different', basename(source)));
  assert.equal(result.codexBinding?.status, 'verified');
  appendFileSync(join(originalRoot.path, 'sessions', basename(path)), '{"type":"different"}\n');
  await assert.rejects(c.sessions.jobs.run(job, () => {}), /일치하지 않습니다/);
});

test('a child resume reconciles abandoned target ancestors, preserves unrelated jobs and keeps archived parents unique', async t => {
  const { c, a, b, request, physicalId, archived, targetArchive, logicalId } = archivedConversation(t);
  const journal = (nativeId: string) => writeConversationRecord({ version: 1, id: randomUUID(), provider: 'codex', nativeId, root: directoryIdentity(a.directory), phase: 'prepared', transactions: [] });
  const abandoned = [journal(physicalId), journal(logicalId)], unrelated = journal(randomUUID());
  await c.sessions.jobs.run(request, () => {});
  assert.ok(abandoned.every(path => !existsSync(path))); assert.ok(existsSync(unrelated));
  assert.deepEqual(readFileSync(targetArchive), readFileSync(archived));
  const current = join(b.directory, 'sessions', basename(archived));
  renameSync(archived, current);
  await c.sessions.jobs.run(request, () => {});
  assert.equal(existsSync(join(a.directory, 'sessions', basename(archived))), false);
  assert.deepEqual(readFileSync(targetArchive), readFileSync(current));
});

for (const mutation of ['append', 'replace'] as const) test(`transcript mutation during the last identity read blocks the PTY (${mutation})`, async t => {
  const { c, session } = savedConversation(t);
  await c.invoke({ type: 'cli.refresh' });
  const run = c.sessions.jobs.run.bind(c.sessions.jobs), verify = c.providers.assertExecutionIdentity.bind(c.providers);
  let file: string | undefined, changed = false;
  t.mock.method(c.sessions.jobs, 'run', async (...args: Parameters<typeof run>) => {
    const result = await run(...args);
    if (args[0].action === 'resume' && !args[0].dryRun && result.transcript) file = result.transcript;
    return result;
  });
  t.mock.method(c.providers, 'assertExecutionIdentity', async (...args: Parameters<typeof verify>) => {
    const identity = verify(...args);
    if (file && !changed) {
      changed = true;
      if (mutation === 'append') appendFileSync(file, '{"type":"incomplete"');
      else {
        const original = readFileSync(file, 'utf8');
        writeFileSync(file + '.replacement', original.replace(session.codexBinding!.executionId, randomUUID()));
        renameSync(file + '.replacement', file);
      }
    }
    return identity;
  });
  await assert.rejects(c.sessions.restart(session.id), /원본 기록이 준비 중 변경/);
  assert.equal(changed, true); assert.equal(c.sessions.terminals.size, 0);
  assert.equal(session.codexBinding?.status, 'blocked'); assert.equal(session.state, 'error');
});
