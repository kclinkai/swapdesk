import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { AnalyticsService } from '../electron/analytics-service';
import { collectUsage } from '../electron/usage-collector';
import { UsageLedger, usageKey } from '../electron/usage-ledger';
import type { UsageEvent } from '../shared/analytics';
import { account, temporary } from './helpers';
import { eventRows, storeAsLegacy } from './legacy-ledger';

const range = { from: 0, to: 10_000 };
function makeEvent(origin: string, overrides: Partial<UsageEvent> = {}): UsageEvent {
  const nativeId = overrides.nativeId ?? randomUUID(), requestId = overrides.requestId ?? randomUUID();
  return {
    id: usageKey(`claude:${nativeId}:${requestId}`),
    origin,
    provider: 'claude',
    nativeId,
    parentNativeId: null,
    requestId,
    at: 2000,
    model: 'claude-opus-4-6',
    accountId: randomUUID(),
    accountName: 'Owned',
    projectId: usageKey('project'),
    project: 'Project',
    workId: null,
    executionId: null,
    input: 100,
    output: 10,
    cacheRead: 0,
    cacheWrite: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    cacheWriteUnknown: 0,
    contextTokens: 100,
    attribution: 'confirmed',
    ...overrides,
  };
}
type Original = { kind: string; id: string; data: string };
const sorted = (rows: Original[]) => rows.map(({ kind, id, data }) => [kind, id, data].join('|')).sort();
const version = (db: DatabaseSync) => db.prepare('PRAGMA user_version').get()!.user_version;

// A version 6 ledger with every kind of row that a correction kept.
function legacyLedger(t: TestContext) {
  const root = temporary(t), ledger = new UsageLedger(root), peer = randomUUID();
  t.after(() => ledger.close());
  const local = Array.from({ length: 6 }, (_, i) => makeEvent(ledger.origin, { at: 1000 + i, input: 100 + i, contextTokens: 100 + i }));
  ledger.localEvents(local);
  ledger.event(makeEvent(peer, { at: 86_400_000 }), true);
  const upper = randomUUID().toUpperCase(), renamed = makeEvent(ledger.origin, { nativeId: upper, requestId: 'renamed' });
  ledger.event(renamed);
  storeAsLegacy(ledger.db, 6);
  const missing = makeEvent(ledger.origin), changed = { accountId: null, accountName: '계정 미확인', attribution: 'unknown' as const };
  const before: Original[] = [
    { kind: 'events', id: local[0].id, data: JSON.stringify(local[0]) },
    { kind: 'v3-events', id: local[0].id, data: JSON.stringify(local[0]) },
    { kind: 'events', id: local[1].id, data: JSON.stringify({ ...local[1], ...changed }) },
    { kind: 'v3-events', id: local[1].id, data: JSON.stringify({ ...local[1], project: 'Earlier', input: 9, contextTokens: null }) },
    { kind: 'v3-event-time', id: local[1].id, data: '900' },
    { kind: 'v3-events', id: renamed.id, data: JSON.stringify({ ...renamed, ...changed }) },
    { kind: 'v3-events', id: missing.id, data: JSON.stringify(missing) },
    { kind: 'v3-events', id: local[2].id, data: JSON.stringify(local[2], null, 1) },
    { kind: 'v3-events', id: local[3].id, data: JSON.stringify({ ...local[3], requestId: 'different' }) },
    { kind: 'sources', id: 'source', data: '{"offset":1}' },
  ];
  const keep = ledger.db.prepare('INSERT INTO correction_before VALUES(?,?,?)');
  for (const { kind, id, data } of before) keep.run(kind, id, data);
  return { root, ledger, local, renamed, before, events: eventRows(ledger.db) };
}
// Runs a step in the conversion's transaction, right after or before the SQL that contains the marker.
function during(t: TestContext, marker: string, step: (db: DatabaseSync) => void) {
  const exec = DatabaseSync.prototype.exec;
  return t.mock.method(DatabaseSync.prototype, 'exec', function (this: DatabaseSync, sql: string) {
    exec.call(this, sql);
    if (sql.includes(marker)) step(this);
  });
}

test('stored events return every field, including request IDs and context sizes that are not derived from the row', t => {
  const ledger = new UsageLedger(temporary(t));
  t.after(() => ledger.close());
  const at = Date.UTC(2026, 0, 2, 3, 4, 5, 6), time = new Date(at).toISOString();
  const values = [
    { requestId: `${time}:1,2,3` }, { requestId: time }, { requestId: ':leading' }, { requestId: '=leading' }, { requestId: '한글 "\\ 요청' },
    { requestId: `${new Date(at + 1).toISOString()}:other time` },
    { contextTokens: null }, { contextTokens: 0 }, { contextTokens: 7 }, { cacheRead: 5, cacheWrite: 1, cacheWrite5m: 2, cacheWrite1h: 3, cacheWriteUnknown: 4, contextTokens: 115 },
    { model: null, accountId: null, parentNativeId: randomUUID().toUpperCase(), workId: randomUUID(), executionId: randomUUID(), attribution: 'unknown' as const },
  ].map(overrides => makeEvent(ledger.origin, { at, ...overrides })).sort((a, b) => a.id.localeCompare(b.id));
  for (const value of values) ledger.event(value);
  assert.deepEqual(ledger.events({ from: at, to: at + 1 }), values);
  assert.deepEqual(ledger.page(at, at + 1, null), values);
  assert.deepEqual(ledger.page(at, at + 1, values[4].id), values.slice(5));
  assert.deepEqual([...ledger.iterateEvents({ from: at, to: at + 1 }, -1)].length, values.length);
});

test('no event query of collection, reports, sharing or corrections scans every event', t => {
  const root = temporary(t), owner = account(root), queries = new Set<string>(), ledger = new UsageLedger(root);
  const prepare = DatabaseSync.prototype.prepare;
  t.mock.method(DatabaseSync.prototype, 'prepare', function (this: DatabaseSync, sql: string) {
    queries.add(sql);
    return prepare.call(this, sql);
  });
  const native = randomUUID(), peer = randomUUID(), device = randomUUID();
  t.after(() => ledger.close());
  const work = { id: randomUUID(), provider: 'claude' as const, nativeId: native, cwd: root, startedAt: 1000 };
  const local = Array.from({ length: 3 }, () => makeEvent(ledger.origin, { nativeId: native, accountId: null, attribution: 'unknown' }));
  ledger.localEvents(local);
  ledger.event(makeEvent(ledger.origin));
  ledger.end(ledger.start(work, owner, 0, true).id, 'stopped', 3000);
  ledger.reconcile();
  ledger.recognizeCopies(local);
  ledger.hasEvent(local[0].id);
  ledger.setMetadata('normalize-v6', ''); ledger.setMetadata('correction-v3', '');
  while (ledger.normalizeConversations()) { /* one page at a time */ }
  while (ledger.correctUnverified()) { /* one page at a time */ }
  ledger.importRemote([makeEvent(peer)], peer, 1, 3, device);
  ledger.recordPeerPage(device, peer, 0, 10_000, 1, null, [], null);
  for (const query of [range, { ...range, allDevices: true }, { ...range, workId: work.id }, { ...range, accountId: owner.id }, { ...range, projectId: usageKey('project') }]) {
    ledger.events(query);
    for (const event of ledger.iterateEvents(query, -1)) assert.ok(event.at);
  }
  ledger.page(0, 10_000, null);
  collectUsage(root, []);
  const scans = [...queries].filter(sql => /\bevents e\b/.test(sql)).flatMap(sql =>
    prepare.call(ledger.db, `EXPLAIN QUERY PLAN ${sql}`).all().map(row => String(row.detail)).filter(detail => /^SCAN (e|p)\b/.test(detail)).map(detail => `${detail}: ${sql}`));
  assert.ok([...queries].filter(sql => /\bevents e\b/.test(sql)).length > 8);
  assert.deepEqual(scans, []);
});

test('a conversion restores every original exactly, also after its event is updated or replaced', t => {
  const { root, local, renamed, before, events } = legacyLedger(t), ledger = new UsageLedger(root);
  t.after(() => ledger.close());
  assert.equal(version(ledger.db), 7);
  assert.deepEqual(eventRows(ledger.db), events);
  assert.deepEqual(sorted([...ledger.originals()]), sorted(before));
  // Two corrections of one row share it. Text that its event cannot restore stays whole.
  assert.equal(ledger.db.prepare('SELECT count(*) AS n FROM event_corrections').get()!.n, 5);
  assert.equal(ledger.db.prepare('SELECT count(*) AS n FROM correction_before').get()!.n, 4);

  ledger.localEvents([{ ...local[0], at: 10, output: 999 }, { ...local[1], at: 20, output: 999 }]);
  assert.deepEqual(ledger.events({ from: 0, to: 100 }).map(row => [row.id, row.at, row.output]), [[local[0].id, 10, 999], [local[1].id, 20, 999]]);
  ledger.setMetadata('normalize-v6', '');
  while (ledger.normalizeConversations()) { /* one page at a time */ }
  const native = renamed.nativeId.toLowerCase();
  assert.equal(ledger.hasEvent(renamed.id), false);
  assert.equal(ledger.hasEvent(usageKey(`claude:${native}:renamed`)), true);
  assert.deepEqual(sorted([...ledger.originals()]), sorted([...before, { kind: 'v6-events', id: renamed.id, data: JSON.stringify(renamed) }]));
});

for (const [change, sql] of [
  ['token count', 'UPDATE events SET input=input+1 WHERE n=1'],
  ['day', 'UPDATE events SET at=at+86400000 WHERE n=1'],
  ['row', 'DELETE FROM events WHERE n=1'],
  ['account', "UPDATE event_scopes SET account='other' WHERE id=1"],
  ['model', "UPDATE event_scopes SET model='other' WHERE id=1"],
  ['project', "UPDATE event_scopes SET project='other' WHERE id=1"],
])test(`a conversion that changed one ${change} keeps the previous ledger`, t => {
  const { root, ledger, before, events } = legacyLedger(t);
  const tamper = during(t, 'CREATE INDEX events_id', db => db.exec(sql));
  assert.throws(() => new UsageLedger(root), /기존 원장 파일을 보존/);
  assert.equal(version(ledger.db), 6);
  assert.deepEqual(eventRows(ledger.db), events);
  assert.deepEqual(sorted(ledger.db.prepare('SELECT * FROM correction_before').all() as Original[]), sorted(before));
  tamper.mock.restore();
  new UsageLedger(root).close();
  assert.equal(version(ledger.db), 7);
  assert.deepEqual(eventRows(ledger.db), events);
});

test('a process killed before a conversion commits leaves the previous ledger to convert again', t => {
  const { root, ledger, before, events } = legacyLedger(t);
  const script = `import { DatabaseSync } from 'node:sqlite'; import { UsageLedger } from './electron/usage-ledger.ts';
    const exec = DatabaseSync.prototype.exec;
    DatabaseSync.prototype.exec = function (sql) { exec.call(this, sql); if (sql.includes('DROP TABLE events_v6')) process.kill(process.pid, 'SIGKILL'); };
    new UsageLedger(${JSON.stringify(root)});`;
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { encoding: 'utf8' });
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  assert.equal(version(ledger.db), 6);
  assert.deepEqual(eventRows(ledger.db), events);
  const converted = new UsageLedger(root);
  t.after(() => converted.close());
  assert.equal(version(converted.db), 7);
  assert.deepEqual(eventRows(converted.db), events);
  assert.deepEqual(sorted([...converted.originals()]), sorted(before));
});

test('a terminal launched during a conversion returns at once and its record waits in the queue', t => {
  const { root } = legacyLedger(t), owner = account(root), native = randomUUID();
  const convert = during(t, 'DROP TABLE events_v6', () => {
    convert.mock.restore();
    UsageLedger.startTerminal(root, owner, native, '/fixture/project', 7, { pid: 123, birth: 'fixture' });
    assert.equal(UsageLedger.hasDeferredStarts(root), true);
  });
  const ledger = new UsageLedger(root);
  t.after(() => ledger.close());
  assert.equal(convert.mock.callCount() > 0, true);
  assert.equal(version(ledger.db), 7);
  assert.equal(ledger.executions().length, 0);
  ledger.recoverStarts();
  assert.deepEqual(ledger.executions().map(run => [run.accountId, run.nativeId]), [[owner.id, native]]);
});

test('a conversion waits for enough free space while the previous ledger and terminal launches stay intact', async t => {
  const { root, ledger, events } = legacyLedger(t), owner = account(root), statfs = fs.statfsSync;
  const full = t.mock.method(fs, 'statfsSync', (...args: Parameters<typeof statfs>) => ({ ...statfs(...args), bavail: 0 }));
  syncBuiltinESMExports();
  t.after(() => { full.mock.restore(); syncBuiltinESMExports(); });
  assert.throws(() => new UsageLedger(root), /ENOSPC/);
  UsageLedger.startTerminal(root, owner, randomUUID(), '/fixture/project', 7, { pid: 123, birth: 'fixture' });
  assert.equal(version(ledger.db), 6);
  assert.deepEqual(eventRows(ledger.db), events);
  assert.equal(UsageLedger.hasDeferredStarts(root), true);
  full.mock.restore();
  syncBuiltinESMExports();
  const service = new AnalyticsService(root, join(process.cwd(), 'dist-electron/launcher.cjs'), () => [], () => [], () => {});
  t.after(() => service.close());
  await service.collect();
  assert.equal(service.error, undefined);
  assert.equal(version(ledger.db), 7);
  assert.deepEqual(eventRows(ledger.db), events);
  assert.equal(ledger.executions().length, 1);
});

test('a full launch queue does not convert a large ledger inside the terminal command', t => {
  const { root, ledger } = legacyLedger(t), owner = account(root), path = join(root, 'usage-starts.json');
  const launch = () => UsageLedger.startTerminal(root, owner, randomUUID(), '/fixture/project', 7, { pid: 123, birth: 'fixture' });
  launch();
  const [record] = JSON.parse(fs.readFileSync(path, 'utf8'));
  fs.writeFileSync(path, JSON.stringify(Array.from({ length: 64 }, () => ({ ...record, id: randomUUID() }))));
  ledger.db.exec('CREATE TABLE filler(data BLOB); INSERT INTO filler VALUES(zeroblob(33554432)); PRAGMA wal_checkpoint(TRUNCATE)');
  assert.throws(launch, /원장/);
  assert.equal(version(ledger.db), 6);
});

test('the space a conversion leaves unused returns to the disk in the same file once no reader needs it', t => {
  const root = temporary(t), ledger = new UsageLedger(root), value = makeEvent(ledger.origin);
  t.after(() => ledger.close());
  ledger.event(value);
  ledger.db.exec('CREATE TABLE filler(data BLOB); INSERT INTO filler VALUES(zeroblob(40000000)); DROP TABLE filler; PRAGMA wal_checkpoint(TRUNCATE)');
  const file = fs.statSync(ledger.file), upgrade = () => UsageLedger.inspectSchema(root)!.upgrade;
  assert.ok(file.size > 40_000_000);
  assert.equal(upgrade(), true);
  const reader = new DatabaseSync(ledger.file);
  t.after(() => { if (reader.isOpen) reader.close(); });
  reader.exec('BEGIN IMMEDIATE');
  ledger.compact();
  assert.equal(fs.statSync(ledger.file).size, file.size);
  reader.close();
  ledger.compact();
  const compacted = fs.statSync(ledger.file);
  assert.ok(compacted.size < 1_000_000);
  assert.equal(compacted.ino, file.ino);
  assert.equal(upgrade(), false);
  assert.deepEqual(ledger.events(range), [value]);
});
