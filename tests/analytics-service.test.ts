import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFileSync, chmodSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import type { Worker } from 'node:worker_threads';
import { AnalyticsService } from '../electron/analytics-service';
import type { UsageSource } from '../electron/usage-collector';
import { directoryIdentity } from '../electron/file-publication';
import { processBirth } from '../electron/external-sessions';
import { UsageLedger, usageKey } from '../electron/usage-ledger';
import type { Account } from '../shared/types';
import { account, temporary } from './helpers';

const query = { from: 0, to: 86_400_000 }, everywhere = { ...query, allDevices: true };
function open(t: TestContext, root = temporary(t), sources: () => UsageSource[] = () => []) {
  const service = new AnalyticsService(root, join(process.cwd(), 'dist-electron/launcher.cjs'), sources, () => [], () => {});
  t.after(() => service.close());
  return { root, service };
}

test('AnalyticsService keeps quotaWorker warm beyond 1.5s and cleanly terminates it on close()', async t => {
  const root = temporary(t);
  const owner = account(root);
  const service = new AnalyticsService(
    root,
    join(process.cwd(), 'dist-electron/launcher.cjs'),
    () => [],
    () => [],
    () => {},
  );
  const internals = service as unknown as {
    quotaWorker?: Worker;
    quotaIdle?: NodeJS.Timeout;
    quotaFlight?: Promise<void>;
  };

  try {
    service.sample(owner, 'ready');
    await internals.quotaFlight;
    const firstWorker = internals.quotaWorker;
    assert.ok(firstWorker, 'quotaWorker should stay warm after writing a sample');
    assert.ok(internals.quotaIdle, 'quotaIdle timer should be scheduled');

    // Wait longer than the old 1500ms timeout to verify the extended 25s idle window keeps the worker warm.
    await delay(1700);
    assert.strictEqual(internals.quotaWorker, firstWorker, 'quotaWorker should remain warm past 1.5s');

    // Second sample reuses the exact same warm quotaWorker thread.
    service.sample(owner, 'ready');
    await internals.quotaFlight;
    assert.strictEqual(internals.quotaWorker, firstWorker, 'subsequent sample should reuse warm quotaWorker');

    const closeStart = performance.now();
    await service.close();
    assert.ok(performance.now() - closeStart < 2000, 'close() must promptly stop warm quotaWorker');
    assert.equal(internals.quotaWorker, undefined);
    assert.equal(internals.quotaIdle, undefined);

    const ledger = new UsageLedger(root, 0, { deferMigration: true });
    try {
      assert.equal(ledger.samples({ from: 0, to: Date.now() + 10000 }).rows.length, 2);
    } finally {
      ledger.close();
    }
  } finally {
    await service.close();
  }
});

test('unreadable device settings are reported instead of showing every device as disconnected', async t => {
  const { root, service } = open(t), id = randomUUID(), origin = randomUUID();
  let damaged = false;
  service.attachDevices({ targets: () => {
    if (damaged) throw new Error('fixture device settings damaged');
    return [{ id, name: 'Peer', online: true }];
  }, fetch: async () => ({ version: 1, deviceId: id, origin, name: 'Peer', collectedAt: 2500, partial: false, events: [], next: null }) });
  new UsageLedger(root).close();
  await service.collectRemote(everywhere, true);
  assert.equal((await service.reportInWorker(everywhere)).remote[0].status, 'ready');
  damaged = true;
  await service.collectRemote(everywhere, true);
  for (const report of [await service.reportInWorker(everywhere), service.report(everywhere)]) {
    assert.match(report.error!, /fixture device settings damaged/);
    assert.equal(report.partial, true);
    assert.deepEqual(report.remote, []);
  }
  assert.throws(() => service.csvAuthorization(everywhere), /fixture device settings damaged/);
  await assert.rejects(async () => service.csvInWorker(everywhere), /fixture device settings damaged/);
  assert.equal((await service.reportInWorker(query)).error, undefined);
  damaged = false;
  const restored = await service.reportInWorker(everywhere);
  assert.equal(restored.error, undefined);
  assert.equal(restored.remote[0].status, 'ready');
});

test('a device that answers with a failure is not shown as offline and its reason is reported', async t => {
  const { root, service } = open(t), id = randomUUID(), origin = randomUUID();
  let failure: Error | undefined;
  const page = { version: 1 as const, deviceId: id, origin, name: 'Peer', collectedAt: 2500, partial: false, events: [], next: null };
  let answer: unknown = page;
  service.attachDevices({ targets: () => [{ id, name: 'Peer', online: true }], fetch: async () => {
    if (failure) throw failure;
    return answer as typeof page;
  } });
  new UsageLedger(root).close();
  const collect = async () => { await service.collectRemote(everywhere, true); return service.reportInWorker(everywhere); };
  assert.equal((await collect()).error, undefined);
  failure = Object.assign(new Error('peer ledger unavailable'), { status: 503 });
  let report = await collect();
  assert.equal(report.remote[0].status, 'partial');
  assert.match(report.error!, /^Peer .*\(peer ledger unavailable\)$/);
  failure = undefined; answer = { ...page, deviceId: randomUUID() };
  report = await collect();
  assert.equal(report.remote[0].status, 'partial');
  assert.match(report.error!, /^Peer .*응답 형식/);
  failure = new Error('connection refused');
  report = await collect();
  assert.equal(report.remote[0].status, 'offline');
  assert.equal(report.error, undefined);
  failure = undefined; answer = page;
  report = await collect();
  assert.equal(report.remote[0].status, 'ready');
  assert.equal(report.error, undefined);
});

test('a failed limit history write names its cause, then keeps the samples and clears once saved', async t => {
  const root = temporary(t), owner = account(root), { service } = open(t, root);
  const sql = (text: string) => { const ledger = new UsageLedger(root); try { ledger.db.exec(text); } finally { ledger.close(); } };
  sql("CREATE TRIGGER stop BEFORE INSERT ON quota BEGIN SELECT RAISE(ABORT,'fixture quota stopped'); END;");
  service.sample(owner, 'ready');
  let report = await service.reportInWorker(query);
  assert.match(report.error!, /한도 조회 이력.*\(fixture quota stopped\)$/);
  sql('DROP TRIGGER stop');
  service.sample(owner, 'failed');
  report = await service.reportInWorker({ from: Date.now() - 60_000, to: Date.now() + 60_000 });
  assert.equal(report.error, undefined);
  assert.deepEqual(report.quotaSamples.map(sample => sample.status).sort(), ['failed', 'ready']);
});

test('a damaged ledger is named instead of asking for storage space and another try', async t => {
  const root = temporary(t);
  writeFileSync(join(root, 'usage.sqlite'), 'not a database '.repeat(400), { mode: 0o600 });
  await assert.rejects(open(t, root).service.reportInWorker(query), /손상되었습니다.*\(.*not a database.*\)/);
});

/** Breaks the pages where the given tables or indexes start. Everything else stays readable. */
function breakPart(root: string, ...names: string[]) {
  const file = join(root, 'usage.sqlite'), ledger = new UsageLedger(root);
  const pages = names.map(name => Number(ledger.db.prepare('SELECT rootpage FROM sqlite_schema WHERE name=?').get(name)!.rootpage));
  ledger.db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); ledger.close();
  const bytes = readFileSync(file), size = bytes.readUInt16BE(16);
  for (const page of pages) bytes.fill(0x5a, size * (page - 1), size * page);
  writeFileSync(file, bytes);
}

test('every request that meets a broken table names the damage and shows the notice', async t => {
  const requests: [string, string, (service: AnalyticsService, owner: Account) => unknown][] = [
    ['forecast', 'quota_account_time', (service, owner) => service.forecast(owner.id)],
    ['prices', 'metadata', service => service.prices()],
    ['new prices', 'metadata', service => service.updatePrices([], 0)],
    ['export', 'metadata', service => service.csvInWorker(query)],
    ['export in progress', 'events_at', service => service.csvInWorker(query)],
    ['report', 'quota_time', service => service.reportInWorker(query)],
  ];
  for (const [name, table, request] of requests) {
    const { root, service } = open(t), owner = account(root); await service.collect(); breakPart(root, table);
    await assert.rejects(async () => { await request(service, owner); }, /^Error: 사용량 기록 파일이 손상되었습니다\. .*\(database disk image is malformed\)$/, name);
    assert.equal(service.ledgerDamaged, true, name);
  }
});

test('a broken table that keeps the usage of a connected Mac from being saved names the damage and shows the notice', async t => {
  for (const table of ['metadata', 'events']) {
    const { root, service } = open(t), id = randomUUID(), origin = randomUUID();
    const event = { id: usageKey(origin), origin, provider: 'claude' as const, nativeId: 'n', parentNativeId: null, requestId: 'r', at: 1000, model: 'claude-haiku-5-5', accountId: null, accountName: '', projectId: usageKey('p'), project: 'p', workId: null, executionId: null,
      input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheWriteUnknown: 0, contextTokens: 1, attribution: 'unknown' as const };
    service.attachDevices({ targets: () => [{ id, name: 'Peer', online: true }], fetch: async () => ({ version: 1, deviceId: id, origin, name: 'Peer', collectedAt: 2500, partial: false, events: [event], next: null }) });
    new UsageLedger(root).close(); breakPart(root, table);
    await service.collectRemote(everywhere, true);
    assert.equal(service.ledgerDamaged, true, table);
    assert.match((service as unknown as { remoteError?: string }).remoteError!, /^사용량 기록 파일이 손상되었습니다/, table);
  }
});

test('a broken table that a collection meets is not blamed on the conversation file or a running process', async t => {
  for (const table of ['sources', 'events', 'executions']) {
    const root = temporary(t), owner = account(root), folder = join(owner.directory, 'projects', 'p'); mkdirSync(folder, { recursive: true });
    const { service } = open(t, root, () => [{ id: owner.id, name: owner.name, provider: 'claude', root: directoryIdentity(owner.directory) }]);
    await service.collect(); UsageLedger.startTerminal(root, owner, randomUUID(), '/project', 1, { pid: process.pid, birth: 'earlier process' });
    writeFileSync(join(folder, 'one.jsonl'), JSON.stringify({ type: 'assistant', sessionId: randomUUID(), timestamp: new Date(1000).toISOString(), cwd: '/project',
      message: { model: 'claude-haiku-5-5', id: 'one', usage: { input_tokens: 10, output_tokens: 1 } } }) + '\n');
    breakPart(root, table); await service.collect();
    assert.equal(service.ledgerDamaged, true, table);
  }
});

test('requests that only the log of the damaged ledger holds do not reach the new ledger', async t => {
  const root = temporary(t), file = join(root, 'usage.sqlite'), { service } = open(t, root), writer = new UsageLedger(root), { origin } = writer;
  try {
    writer.db.exec('PRAGMA wal_autocheckpoint=0'); writer.db.exec("INSERT INTO metadata VALUES('fixture','logged')");
    assert.ok(lstatSync(file + '-wal').size); (service as unknown as { noteDamage: (error: Error) => void }).noteDamage(Object.assign(new Error('fixture damage'), { errcode: 11 }));
    const kept = (await service.startOver())!.file;
    assert.ok(lstatSync(kept + '-wal').size);
    const next = new UsageLedger(root); try { assert.notEqual(next.origin, origin); assert.equal(next.metadata('fixture'), null); } finally { next.close(); }
  } finally { writer.close(); }
});

const files = (root: string) => readdirSync(root).filter(name => name.startsWith('usage')).sort();
/** A ledger whose first page is intact, so that only reading its tables finds the damage. */
function breakTables(root: string) {
  const file = join(root, 'usage.sqlite'), ledger = new UsageLedger(root);
  ledger.db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); ledger.close();
  const bytes = readFileSync(file), size = bytes.readUInt16BE(16); assert.ok(bytes.length > size * 4);
  bytes.fill(0x5a, size); writeFileSync(file, bytes); return bytes;
}

test('damage inside the tables is found by collecting, a report and a limit sample', async t => {
  for (const find of [
    (service: AnalyticsService) => service.collect(),
    (service: AnalyticsService) => assert.rejects(service.reportInWorker(query), /사용량 기록 파일이 손상되었습니다/),
    async (service: AnalyticsService, root: string) => { service.sample(account(root), 'ready'); await (service as unknown as { quotaFlight?: Promise<void> }).quotaFlight; },
  ]) {
    const root = temporary(t), bytes = breakTables(root), { service } = open(t, root), { ino } = lstatSync(join(root, 'usage.sqlite'));
    await find(service, root); assert.equal(service.ledgerDamaged, true, String(find));
    assert.equal((await service.startOver())?.file, join(root, `usage-damaged-${ino}.sqlite`));
    assert.equal(service.ledgerDamaged, false);
    const kept = readFileSync(join(root, `usage-damaged-${ino}.sqlite`)); assert.ok(kept.equals(bytes));
    await service.collect(); assert.equal((await service.reportInWorker(query)).error, undefined);
  }
});

test('a CLI that runs in an external terminal keeps its account in the new ledger while the damaged one still names it', async t => {
  const root = temporary(t), owner = account(root), native = randomUUID(), folder = join(owner.directory, 'projects', 'p'), file = join(root, 'usage.sqlite');
  mkdirSync(folder, { recursive: true });
  const { service } = open(t, root, () => [{ id: owner.id, name: owner.name, provider: 'claude', root: directoryIdentity(owner.directory) }]);
  await service.collect();
  const process = (birth = processBirth(globalThis.process.pid)) => ({ pid: globalThis.process.pid, birth });
  UsageLedger.startTerminal(root, owner, native, '/project', 1, process()); UsageLedger.startTerminal(root, owner, randomUUID(), '/ended', 1, process('earlier process'));
  const runs = () => { const ledger = new UsageLedger(root); try { return ledger.executions().map(run => ({ ...run, origin: ledger.origin })); } finally { ledger.close(); } };
  const first = runs().find(run => run.nativeId === native)!;
  const answer = (id: string) => appendFileSync(join(folder, `${native}.jsonl`), JSON.stringify({ type: 'assistant', sessionId: native, timestamp: new Date().toISOString(), cwd: '/project',
    message: { model: 'claude-haiku-5-5', id, usage: { input_tokens: 10, output_tokens: 1 } } }) + '\n');
  answer('before');
  // Only the list of the collected files is broken.
  breakPart(root, 'sqlite_autoindex_sources_1');
  await service.collect(); assert.equal(service.ledgerDamaged, true); const { ino } = lstatSync(file);
  const started = await service.startOver();

  answer('after'); await delay(5); await service.collect();
  const report = await service.reportInWorker({ from: first.startedAt - 1000, to: Date.now() + 60_000 });
  assert.deepEqual(report.accounts.map(row => [row.key, row.events]), [[owner.id, 2]]);
  assert.deepEqual(started, { file: join(root, `usage-damaged-${ino}.sqlite`), unread: undefined });
  const after = runs(), kept = after.find(run => run.nativeId === native)!; assert.notEqual(kept.origin, first.origin);
  assert.deepEqual(kept, { ...first, origin: kept.origin, projectId: usageKey(`${kept.origin}:/project`) }); assert.equal(report.projects[0].key, kept.projectId);
  assert.equal(after.filter(run => run.endedAt === null).length, 1, 'the process that is gone does not stay open');
});

test('starting over goes on without the external terminals that the damaged ledger cannot name, and says why', async t => {
  const root = temporary(t), { service } = open(t, root), bytes = breakTables(root), { ino } = lstatSync(join(root, 'usage.sqlite'));
  await service.collect(); const { file, unread } = (await service.startOver())!;
  assert.equal(file, join(root, `usage-damaged-${ino}.sqlite`)); assert.ok(readFileSync(file).equals(bytes)); assert.match(String(unread), /malformed/);
  assert.equal((await service.reportInWorker(query)).total.events, 0);
});

test('a start over that stopped halfway goes on, and the log of the damaged ledger never reaches the new one', async t => {
  const root = temporary(t), file = join(root, 'usage.sqlite'), { service } = open(t, root);
  writeFileSync(file, 'not a database '.repeat(400), { mode: 0o600 }); writeFileSync(file + '-wal', 'old log', { mode: 0o600 });
  const { ino } = lstatSync(file), kept = `usage-damaged-${ino}.sqlite`;
  await assert.rejects(service.reportInWorker(query));
  // The first try moved the log. Then something else wrote one again.
  renameSync(file + '-wal', join(root, kept + '-wal')); writeFileSync(file + '-wal', 'later log', { mode: 0o600 });
  await service.startOver();
  assert.deepEqual(files(root).filter(name => /damaged/.test(name) && !name.endsWith('-shm')), [`usage-damaged-${ino}-2.sqlite-wal`, kept, kept + '-wal'].sort());
  assert.equal(readFileSync(join(root, kept + '-wal'), 'utf8'), 'old log'); assert.equal(readFileSync(join(root, `usage-damaged-${ino}-2.sqlite-wal`), 'utf8'), 'later log');
  assert.equal((await service.reportInWorker(query)).total.events, 0);
});

test('a locked, newer, unreadable or replaced ledger is not damaged and stays where it is', async t => {
  const root = temporary(t), file = join(root, 'usage.sqlite'), { service } = open(t, root), healthy = new UsageLedger(root);
  const refused = async (name: string) => {
    await service.collect(); await service.reportInWorker(query).catch(() => {});
    assert.equal(service.ledgerDamaged, false, name); const { ino } = lstatSync(file), before = files(root).filter(entry => /damaged/.test(entry));
    assert.equal(await service.startOver(), undefined, name); assert.equal(lstatSync(file).ino, ino, name); assert.deepEqual(files(root).filter(entry => /damaged/.test(entry)), before, name);
  };
  healthy.db.exec('BEGIN EXCLUSIVE'); await refused('locked'); healthy.db.exec('ROLLBACK');
  const version = healthy.db.prepare('PRAGMA user_version').get()!.user_version;
  healthy.db.exec('PRAGMA user_version=99'); await refused('newer'); healthy.db.exec(`PRAGMA user_version=${version}`);
  // SQLite would write a log that is left behind into the file that takes the place.
  healthy.db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); healthy.close();
  if (process.getuid?.() !== 0) { chmodSync(file, 0); await refused('unreadable'); chmodSync(file, 0o600); }
  // The user put another file in place of the damaged one.
  const intact = readFileSync(file); renameSync(file, file + '-intact'); writeFileSync(file, 'not a database '.repeat(400), { mode: 0o600 });
  await service.collect(); assert.equal(service.ledgerDamaged, true);
  writeFileSync(file, intact); await refused('restored in place');
  writeFileSync(file, 'not a database '.repeat(400)); await service.collect(); assert.equal(service.ledgerDamaged, true);
  renameSync(file, file + '-other'); writeFileSync(file, intact, { mode: 0o600 }); await refused('replaced');
});

test('a collection failure keeps the reason instead of only naming the ledger', async t => {
  const { root, service } = open(t);
  const ledger = new UsageLedger(root);
  ledger.db.exec("CREATE TRIGGER stop BEFORE INSERT ON metadata WHEN NEW.key='collected-at' BEGIN SELECT RAISE(ABORT,'fixture collection stopped'); END;");
  ledger.close();
  await service.collect();
  assert.match(service.report(query).error!, /^사용량 기록을 읽지 못했습니다\..*\(fixture collection stopped\)$/);
});

test('records left out of the totals are listed with their path and reason', async t => {
  if (process.getuid?.() === 0) return t.skip('root can read every folder');
  const root = temporary(t, async () => chmodSync(closed, 0o700)), owner = account(root), projects = join(owner.directory, 'projects');
  const closed = join(projects, 'closed'), linked = join(projects, 'p', 'linked.jsonl'), broken = join(projects, 'p', 'broken.jsonl');
  mkdirSync(closed, { recursive: true }); mkdirSync(join(projects, 'p'));
  writeFileSync(linked, '{}\n'); linkSync(linked, join(root, 'copy.jsonl'));
  writeFileSync(broken, '{broken\n');
  chmodSync(closed, 0);
  const { service } = open(t, root, () => [{ id: owner.id, name: owner.name, provider: 'claude', root: directoryIdentity(owner.directory) }]);
  await service.collect();
  const report = await service.reportInWorker(query);
  assert.equal(report.loss, true);
  const reason = (name: string) => report.problems!.find(problem => problem.path.endsWith(name))?.reason ?? '';
  assert.match(reason('closed'), /^파일이나 폴더를 열 권한이 없습니다\./);
  assert.match(reason('linked.jsonl'), /하드 링크/);
  assert.match(reason('broken.jsonl'), /읽지 못한 줄/);
});

test('unread history is collected with short pauses and reports how many files are left', async t => {
  const root = temporary(t), history = temporary(t), folder = join(history, 'projects', 'past');
  mkdirSync(folder, { recursive: true });
  const line = JSON.stringify({ type: 'user', message: 'private past content '.repeat(25_000) }) + '\n';
  for (let index = 0; index < 6; index++) writeFileSync(join(folder, `${index}.jsonl`), line.repeat(5));
  const source: UsageSource = { id: randomUUID(), name: 'History', provider: 'claude', root: directoryIdentity(history) };
  const { service } = open(t, root, () => [source]);
  const internals = service as unknown as { nextCollectionAt: number; started: boolean };
  // Scheduling needs an open service. The rounds below are started by hand.
  internals.started = true;
  const rounds: { remaining?: number; pause: number }[] = [];
  do {
    await service.collect();
    const pause = internals.nextCollectionAt - Date.now();
    rounds.push({ remaining: (await service.reportInWorker(query)).remaining, pause });
  } while (rounds.at(-1)!.remaining && rounds.length < 12);
  assert.ok(rounds.length > 2, JSON.stringify(rounds));
  assert.ok(rounds.slice(0, -1).every(round => round.pause >= 400 && round.pause < 5000), JSON.stringify(rounds));
  assert.ok(rounds.every((round, index) => !index || (round.remaining ?? 0) <= rounds[index - 1].remaining!), JSON.stringify(rounds));
  assert.equal(rounds.at(-1)!.remaining, undefined);
  assert.ok(rounds.at(-1)!.pause > 4900, 'the last round still read something');
  await service.collect();
  assert.ok(internals.nextCollectionAt - Date.now() > 59_000, 'nothing is left to read');
});

test('a file that cannot be read neither counts as left nor shortens the pause', async t => {
  const root = temporary(t), history = temporary(t), folder = join(history, 'projects', 'past');
  mkdirSync(folder, { recursive: true });
  const file = join(folder, 'one.jsonl');
  writeFileSync(file, '{"type":"user"}\n'); linkSync(file, join(history, 'other-name.jsonl'));
  const source: UsageSource = { id: randomUUID(), name: 'History', provider: 'claude', root: directoryIdentity(history) };
  const { service } = open(t, root, () => [source]), internals = service as unknown as { nextCollectionAt: number; started: boolean };
  internals.started = true;
  await service.collect();
  assert.ok(internals.nextCollectionAt - Date.now() > 4900);
  const report = await service.reportInWorker(query);
  assert.deepEqual([report.pending, report.remaining], [true, undefined]);
});
