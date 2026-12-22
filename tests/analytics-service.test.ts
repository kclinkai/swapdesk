import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmodSync, linkSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import type { Worker } from 'node:worker_threads';
import { AnalyticsService } from '../electron/analytics-service';
import type { UsageSource } from '../electron/usage-collector';
import { directoryIdentity } from '../electron/file-publication';
import { UsageLedger } from '../electron/usage-ledger';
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
  await assert.rejects(open(t, root).service.reportInWorker(query), /손상됐습니다.*\(.*not a database.*\)/);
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
