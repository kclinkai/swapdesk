import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { appendFileSync, existsSync, readFileSync, realpathSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { CodexRpc } from '../electron/rpc';
import { Controller } from '../electron/controller';
import { scanCodexDisk } from '../electron/codex-disk';
import { readStorageAges } from '../electron/codex-storage-read';
import { readStorageIndex, verifyStorageThread } from '../electron/codex-storage-index';
import { directoryIdentity } from '../electron/file-publication';
import type { StorageCommand, StorageResult } from '../shared/codex-storage';
import { storageFixture } from './fixtures/storage-home';
import { account, temporary } from './helpers';

const day = 86_400_000;
const iso = (age: number) => new Date(Date.now() - day * age).toISOString();
const event = (timestamp: string, text = 'test') => JSON.stringify({
  type: 'event_msg', payload: { type: 'user_message', message: text }, timestamp,
}) + '\n';
function restore(path: string, data: string) {
  const { mtime } = statSync(path);
  appendFileSync(path, data);
  utimesSync(path, mtime, mtime);
}

function fixture(t: TestContext) {
  const root = realpathSync(temporary(t, () => c.shutdown()));
  const { home, make, binary } = storageFixture(root);
  const c: Controller = new Controller(root, join(root, '.swapdesk'), {
    openFolder: async () => {}, pickDirectory: async () => null, setLaunchAtLogin: () => {},
    copyText: async () => {}, readText: async () => '',
  }, () => {});
  c.store.state.settings.codexPath = binary;
  const call = async <C extends StorageCommand>(cmd: C) => await c.invoke(cmd) as StorageResult<C>;
  return { home, make, c, call };
}

test('period cleanup checks every event before approval and during automatic selection; manual selections stay explicit', async t => {
  const { make, c, call } = fixture(t);
  const old = make(), recent = make(80, { archived: true }), malformed = make(), edited = make();
  restore(recent.path, event(iso(1)) + event(iso(75)));
  restore(malformed.path, event('2026-02-31T10:12:00Z'));
  const [location] = (await call({ type: 'codexStorage.locations' })).locations;
  const scan = () => call({ type: 'codexStorage.scan', location: location.id });
  const list = await scan();
  assert.equal(list.issue, undefined);
  const keys = [old, recent, malformed, edited].map(f => list.rows.find(r => r.thread === f.id)!.key);
  const ticket = await call({ type: 'codexStorage.review', scan: list.scan, days: 30, keys });
  assert.deepEqual(ticket.keys, [keys[0], keys[3]]);
  assert.deepEqual(ticket.skipped, [{ key: keys[1], reason: 'recent' }, { key: keys[2], reason: 'incomplete' }]);
  restore(edited.path, event(iso(2)));
  const applied = await call({ type: 'codexStorage.delete', ticket: ticket.ticket });
  assert.deepEqual(applied.deletedKeys, [keys[0]]);
  assert.deepEqual(applied.omitted, [{ key: keys[3], reason: 'changed' }]);
  const eligible = make();
  const later = await scan();
  await call({ type: 'codexStorage.policy', location: location.id, days: 30, expected: null });
  await call({ type: 'codexStorage.release', scan: later.scan });
  await c.storageTick();
  assert(!existsSync(eligible.path));
  assert([recent, malformed, edited].every(f => existsSync(f.path)));
  const receipt = (await call({ type: 'codexStorage.locations' })).locations[0].rule!.last!;
  assert.equal(receipt.deleted, 1);
  assert.equal(receipt.skipped, 1);
  const current = await scan();
  const manual = await call({ type: 'codexStorage.review', scan: current.scan, keys: [keys[1]] });
  const outcome = await call({ type: 'codexStorage.delete', ticket: manual.ticket });
  assert.deepEqual(outcome.deletedKeys, [keys[1]]);
  assert(!existsSync(recent.path));
  // A run that deletes nothing leaves no entry.
  await c.storageTick();
  assert.deepEqual(c.snapshot().activities.filter(event => event.title.includes('영구 삭제')).map(event => [event.title, event.detail, event.level]), [
    ['Codex 대화 1개를 영구 삭제했습니다.', location.path, 'info'],
    ['자동 삭제로 Codex 대화 1개를 영구 삭제했습니다.', location.path, 'info'],
    ['Codex 대화 1개를 영구 삭제했습니다.', location.path, 'info'],
  ]);
});

test('a restored session header newer than the cached listing is visible before period approval', async t => {
  const { make, call } = fixture(t);
  const old = make(), recent = make(90, { archived: true });
  const [header, ...body] = readFileSync(recent.path, 'utf8').split('\n');
  const metadata = JSON.parse(header);
  const { mtime } = statSync(recent.path);
  const created = Date.now() - day;
  metadata.payload.timestamp = new Date(created).toISOString().replace('Z', '000001Z');
  writeFileSync(recent.path, [JSON.stringify(metadata), ...body].join('\n'));
  utimesSync(recent.path, mtime, mtime);
  const [location] = (await call({ type: 'codexStorage.locations' })).locations;
  const list = await call({ type: 'codexStorage.scan', location: location.id });
  const row = list.rows.find(r => r.thread === recent.id)!;
  const key = list.rows.find(r => r.thread === old.id)!.key;
  assert.equal(row.modifiedAt, created + 1);
  const review = await call({ type: 'codexStorage.review', scan: list.scan, keys: [key, row.key], days: 30 });
  assert.deepEqual(review.keys, [key]);
  assert.deepEqual(review.skipped, [{ key: row.key, reason: 'recent' }]);
  const manual = await call({ type: 'codexStorage.review', scan: list.scan, keys: [row.key] });
  assert.deepEqual(manual.keys, [row.key]);
});

test('age worker streams oversized rows, validates dates and file identity and supports cancellation', async t => {
  const { home, make } = storageFixture(realpathSync(temporary(t)));
  const root = directoryIdentity(home), huge = make(), changed = make(), old = make();
  const invalid = ['not a timestamp', '2026-10-02T00:00:00', '2026-02-29T01:02:03Z'].map(timestamp => {
    const f = make(); restore(f.path, event(timestamp)); return f;
  });
  const broken = make(), duplicate = make();
  restore(broken.path, '{"timestamp":"');
  restore(duplicate.path, '{"timestamp":"' + iso(2) + '","type":"event_msg","timestamp":"' + iso(90) + '"}\n');
  restore(huge.path, event(iso(2), 'a'.repeat(9 * 1024 * 1024)) + event(iso(60)));
  restore(old.path, event(iso(45).replace('Z', '+00:00')));
  const { files } = await scanCodexDisk(root);
  restore(changed.path, event(iso(80)));
  const cutoff = Date.now() - day * 30;
  const result = await readStorageAges(root, files, cutoff, new AbortController().signal);
  const reason = (item: typeof old) => result.get(files.find(f => f.id === item.id)!);
  assert.equal(reason(old), undefined);
  assert.equal(reason(huge), 'recent');
  assert.equal(reason(changed), 'changed');
  for (const file of [...invalid, broken, duplicate]) assert.equal(reason(file), 'incomplete');
  const abort = new AbortController();
  const pending = readStorageAges(root, files, cutoff, abort.signal);
  abort.abort();
  await assert.rejects(pending, { name: 'AbortError' });
});

/** After arm(), the 25 second limit of a date check passes once its first result is in and again before the second file has one. */
function slowSecondFile(t: TestContext) {
  const schedule = globalThis.setTimeout, emit = Worker.prototype.emit;
  let expire = () => {}, limits = 2;
  t.mock.method(globalThis, 'setTimeout', ((run: () => void, ms?: number, ...args: unknown[]) => {
    if (ms === 25_000) expire = run;
    return schedule(run, ms, ...args);
  }) as typeof setTimeout);
  t.mock.method(Worker.prototype, 'emit', function (this: Worker, name: string, ...args: unknown[]) {
    const handled = emit.call(this, name, ...args);
    const result = name === 'message' && typeof (args[0] as { batch?: unknown } | null)?.batch === 'string';
    if (limits === 0 && result || limits === 1 && name === 'online') { limits++; expire(); }
    return handled;
  });
  return { arm() { limits = 0; }, passed: () => limits };
}

test('a date check that reaches its time limit continues with the files that are left', async t => {
  const { home, make } = storageFixture(realpathSync(temporary(t)));
  const root = directoryIdentity(home), limit = slowSecondFile(t);
  for (let i = 0; i < 5; i++) make();
  restore(make().path, event(iso(2)));
  const { files } = await scanCodexDisk(root), recent = files.findIndex(file => readFileSync(join(home, file.relative), 'utf8').includes(iso(2).slice(0, 10)));
  // The recent conversation is read last, by the third worker.
  files.push(...files.splice(recent, 1));
  limit.arm();
  const held = await readStorageAges(root, files, Date.now() - day * 30, new AbortController().signal);
  assert.equal(limit.passed(), 2);
  assert.deepEqual([...held], [[files[1], 'incomplete'], [files.at(-1), 'recent']]);
});

test('period cleanup removes the conversations it could check in time and keeps the one it could not', async t => {
  const { make, c, call } = fixture(t), limit = slowSecondFile(t);
  const left = [make(), make(), make(), make()], existing = () => left.filter(file => existsSync(file.path)).length;
  const [location] = (await call({ type: 'codexStorage.locations' })).locations;
  const list = await call({ type: 'codexStorage.scan', location: location.id });
  limit.arm();
  const review = await call({ type: 'codexStorage.review', scan: list.scan, days: 30, keys: list.rows.map(row => row.key) });
  assert.equal(limit.passed(), 2);
  assert.equal(review.keys.length, 3);
  assert.deepEqual(review.skipped.map(item => item.reason), ['incomplete']);
  await call({ type: 'codexStorage.policy', location: location.id, days: 30, expected: null });
  await call({ type: 'codexStorage.release', scan: list.scan });
  limit.arm();
  await c.storageTick();
  assert.equal(limit.passed(), 2);
  assert.equal(existing(), 1);
  const receipt = (await call({ type: 'codexStorage.locations' })).locations[0].rule!.last!;
  assert.deepEqual([receipt.status, receipt.deleted, receipt.skipped], ['partial', 3, 1]);
});

test('listing and final read protect fresh creation or update times even when the other timestamp is old', async () => {
  const id = 'a0000000-1111-7000-8000-000000000001', cutoff = Date.now() - day * 30;
  const old = Math.floor((Date.now() - day * 50) / 1000), fresh = Math.floor((Date.now() - day) / 1000);
  const row = { id, sessionId: id, path: '/fixture/path', cwd: '/fixture', name: null, source: 'cli', cliVersion: 'fixture',
    projectId: null, modelProvider: 'openai', ephemeral: false, preview: '', turns: [], status: { type: 'notLoaded' },
    createdAt: old, updatedAt: old };
  const rpc = { async call(method: string, value: unknown = {}) {
    const params = value as Record<string, unknown>;
    if (method === 'thread/read') return { thread: row };
    return { data: method === 'thread/list' && !params.archived && !params.ancestorThreadId && !params.attachedToThreadId ? [row] : [], nextCursor: null };
  } };
  const [original] = (await readStorageIndex(rpc)).threads;
  for (const key of ['createdAt', 'updatedAt'] as const) {
    row[key] = fresh;
    assert.equal((await readStorageIndex(rpc)).threads[0].updatedAt, fresh * 1000);
    assert.equal(await verifyStorageThread(rpc, original, undefined, cutoff), 'recent');
    assert.equal(await verifyStorageThread(rpc, original), true);
    row[key] = old;
  }
});

test('a backwards clock invalidates period evidence before deletion without restricting explicit selections', async t => {
  const { home, make, call } = fixture(t);
  const file = make();
  const now = Date.now();
  let clock = now;
  t.mock.method(Date, 'now', () => clock);
  restore(file.path, event(new Date(now - 30 * day - 60_000).toISOString()));
  const [location] = (await call({ type: 'codexStorage.locations' })).locations;
  const review = async (days?: number) => {
    const list = await call({ type: 'codexStorage.scan', location: location.id });
    const result = await call({ type: 'codexStorage.review', scan: list.scan, keys: [list.rows[0].key], days });
    assert.equal(result.keys.length, 1);
    return result.ticket;
  };
  const ticket = await review(30);
  clock -= 120_000;
  const result = await call({ type: 'codexStorage.delete', ticket });
  assert.equal(result.deleted, 0);
  assert(existsSync(file.path) && !existsSync(join(home, 'requested')));
  const manual = await review();
  clock -= 120_000;
  const outcome = await call({ type: 'codexStorage.delete', ticket: manual });
  assert.equal(outcome.deleted, 1);
});

test('an automatic run rechecks the clock after its final provider read without advancing the next daily check', async t => {
  const { home, make, c, call } = fixture(t);
  const file = make();
  const started = Date.now();
  let clock = started;
  restore(file.path, event(new Date(clock - 30 * day - 60_000).toISOString()));
  t.mock.method(Date, 'now', () => clock);
  const [location] = (await call({ type: 'codexStorage.locations' })).locations;
  const list = await call({ type: 'codexStorage.scan', location: location.id });
  await call({ type: 'codexStorage.policy', location: location.id, days: 30, expected: null });
  await call({ type: 'codexStorage.release', scan: list.scan });
  const original = CodexRpc.prototype.call;
  let reads = 0;
  t.mock.method(CodexRpc.prototype, 'call', async function (this: CodexRpc, ...args: Parameters<typeof original>) {
    const result = await original.apply(this, args);
    if (args[0] === 'thread/read' && ++reads === 1) clock -= 120_000;
    return result;
  });
  await c.storageTick();
  assert.equal(reads, 1);
  assert(existsSync(file.path) && !existsSync(join(home, 'requested')));
  const receipt = (await call({ type: 'codexStorage.locations' })).locations[0].rule!.last!;
  assert.equal(receipt.deleted, 0);
  assert.equal(receipt.skipped, 1);
  clock = started + day - 1;
  await c.storageTick();
  assert.equal(reads, 1);
  assert(existsSync(file.path) && !existsSync(join(home, 'requested')));
  clock++;
  await c.storageTick();
  assert.equal(reads, 2);
  assert.equal(readFileSync(join(home, 'requested'), 'utf8').trim(), file.id);
});

/** Moves the clock of this Mac and reads usage as the provider reports it at the actual time. */
function movedClock(t: TestContext, c: Controller) {
  const actual = Date.now;
  let ahead = 0;
  t.mock.method(Date, 'now', () => actual() + ahead);
  return {
    move(by: number) { ahead += by; },
    read(at = actual()) {
      c.store.state.accounts = [account(c.store.directory, { usage: { source: 'claude', updatedAt: Date.now(), resetCount: null, credits: [],
        windows: [{ key: 'seven_day', label: '주간', usedPercent: 20, resetsAt: at + 5 * day }] } })];
    },
  };
}

test('a clock that is far ahead deletes no recent conversation and the location says why', async t => {
  const { make, c, call } = fixture(t), clock = movedClock(t, c);
  const old = make(60), recent = [make(1), make(7, { archived: true })];
  const locations = async () => (await call({ type: 'codexStorage.locations' })).locations;
  const [location] = await locations();
  const list = await call({ type: 'codexStorage.scan', location: location.id });
  await call({ type: 'codexStorage.policy', location: location.id, days: 30, expected: null });
  await call({ type: 'codexStorage.release', scan: list.scan });
  await c.storageTick();
  assert(!existsSync(old.path) && recent.every(file => existsSync(file.path)));
  const [checked] = await locations();
  assert.equal(checked.clockIssue, undefined);
  clock.move(40 * day);
  await c.storageTick();
  assert(recent.every(file => existsSync(file.path)));
  assert.equal((await locations())[0].clockIssue, 'unconfirmed');
  for (let i = 0; i < 2; i++) {
    clock.move(60_000);
    clock.read();
    await c.storageTick();
    assert.equal((await locations())[0].clockIssue, 'ahead');
  }
  assert(recent.every(file => existsSync(file.path)));
  assert.deepEqual((await locations())[0].rule, checked.rule);
  assert.equal(c.snapshot().activities.filter(event => event.detail?.includes('날짜')).length, 1);
});

test('automatic cleanup continues after the Mac was off for weeks, once a provider confirms the date', async t => {
  const { make, c, call } = fixture(t), clock = movedClock(t, c);
  const file = make(10);
  const [location] = (await call({ type: 'codexStorage.locations' })).locations;
  const list = await call({ type: 'codexStorage.scan', location: location.id });
  await call({ type: 'codexStorage.policy', location: location.id, days: 30, expected: null });
  await call({ type: 'codexStorage.release', scan: list.scan });
  await c.storageTick();
  clock.move(35 * day);
  const recent = make(1);
  await c.storageTick();
  assert(existsSync(file.path));
  clock.move(60_000);
  clock.read(Date.now());
  await c.storageTick();
  assert(!existsSync(file.path) && existsSync(recent.path));
  assert.equal((await call({ type: 'codexStorage.locations' })).locations[0].clockIssue, undefined);
});

test('a corrected clock resumes daily cleanup at once, also in the running app', async t => {
  const { make, c, call } = fixture(t), clock = movedClock(t, c);
  const [location] = (await call({ type: 'codexStorage.locations' })).locations;
  const checked = async () => (await call({ type: 'codexStorage.locations' })).locations[0].rule!.last!.at;
  const list = await call({ type: 'codexStorage.scan', location: location.id });
  clock.move(3 * day);
  await call({ type: 'codexStorage.policy', location: location.id, days: 30, expected: null });
  await call({ type: 'codexStorage.release', scan: list.scan });
  await c.storageTick();
  const ahead = await checked();
  // The next pass finds nothing to do and plans the following check with the wrong clock.
  await c.storageTick();
  clock.move(-3 * day);
  const old = make(60);
  await c.storageTick();
  assert(!existsSync(old.path));
  assert(await checked() < ahead - 2 * day);
  const later = make(60);
  clock.move(day - 60_000);
  await c.storageTick();
  assert(existsSync(later.path));
  clock.move(60_000);
  await c.storageTick();
  assert(!existsSync(later.path));
});

test('ISO event fractions beyond the millisecond cutoff are recent, even with trailing zeros', async t => {
  const { home, make } = storageFixture(realpathSync(temporary(t)));
  const root = directoryIdentity(home);
  for (const milliseconds of ['000', '110']) {
    const cutoff = Date.parse(iso(30).slice(0, 19) + '.' + milliseconds + 'Z');
    const offset = new Date(cutoff + 9 * 3600_000).toISOString().slice(0, -1);
    const at = make(), micro = make(), nano = make();
    restore(at.path, event(offset + '000000+09:00'));
    restore(micro.path, event(offset + '010+09:00'));
    restore(nano.path, event(offset + '000001+09:00'));
    const ids = new Set([at.id, micro.id, nano.id]);
    const { files } = await scanCodexDisk(root);
    const result = await readStorageAges(root, files.filter(file => ids.has(file.id!)), cutoff, new AbortController().signal);
    assert.deepEqual(new Map([...result].map(([f, reason]) => [f.id, reason])), new Map([[micro.id, 'recent'], [nano.id, 'recent']]));
  }
});
