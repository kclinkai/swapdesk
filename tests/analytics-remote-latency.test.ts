import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { join } from 'node:path';
import { test } from 'node:test';
import { Worker } from 'node:worker_threads';
import { Controller } from '../electron/controller';
import { AnalyticsService } from '../electron/analytics-service';
import { UsagePriceBook } from '../electron/usage-price-book';
import { PRICE_VERSION } from '../electron/usage-pricing';
import { UsageLedger, usageKey } from '../electron/usage-ledger';
import type { AnalyticsPage, AnalyticsReport, UsageEvent } from '../shared/analytics';
import { temporary } from './helpers';

const query = { from: 0, to: 86400000, allDevices: true };

function page(id: string, count: number): AnalyticsPage {
  const origin = randomUUID(), nativeId = randomUUID();
  const events: UsageEvent[] = Array.from({ length: count }, (_, i) => ({
    id: i.toString(16).padStart(64, '0'), origin, nativeId, provider: 'codex',
    parentNativeId: null, requestId: String(i), at: 1000 + i, model: null,
    accountId: null, accountName: 'Old grant account', projectId: usageKey('test project'),
    project: 'Test project', workId: null, executionId: null, input: i + 1,
    output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite5m: 0, cacheWrite1h: 0,
    cacheWriteUnknown: 0, contextTokens: null, attribution: 'unknown',
  }));
  return { version: 3, deviceId: id, name: 'Peer', origin, collectedAt: 2000, partial: false,
    revision: 1, restart: false, unchanged: false, events, next: null };
}

function competingWriter(file: string) {
  const state = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  const worker = new Worker(`
    const { parentPort, workerData } = require('node:worker_threads');
    const { DatabaseSync } = require('node:sqlite');
    const state = new Int32Array(workerData.state);
    const db = new DatabaseSync(workerData.file);
    db.exec('BEGIN IMMEDIATE');
    Atomics.store(state, 0, 1);
    parentPort.postMessage('locked');
    parentPort.once('message', () => {
      setTimeout(() => {
        db.exec('COMMIT');
        Atomics.store(state, 0, 0);
        db.close();
      }, 180);
    });
  `, { eval: true, execArgv: [], workerData: { state: state.buffer, file } });
  const locked = once(worker, 'message');
  const exit = once(worker, 'exit');
  return { worker, state, locked, exit };
}

const cases = [
  { count: 1, lockAt: 'start', action: 'collect' },
  { count: 300, lockAt: 'page', action: 'collect' },
  { count: 1, lockAt: 'page', action: 'replace grant' },
  { count: 1, lockAt: 'page', action: 'close' },
] as const;

for (const { count, lockAt, action } of cases) {
  test(`remote collection keeps the main loop responsive to ${action} with a writer at ${lockAt} (${count} ${count === 1 ? 'event' : 'events'})`, { timeout: 10000 }, async t => {
    const root = temporary(t), directory = join(root, '.swapdesk');
    const controller = new Controller(root, directory, {
      openFolder: async () => {}, pickDirectory: async () => null, setLaunchAtLogin: () => {},
      copyText: async () => {}, readText: async () => '',
    }, () => {});
    const service = controller.analytics;
    const ledger = new UsageLedger(directory);
    try { new UsagePriceBook(ledger).read(PRICE_VERSION); } finally { ledger.close(); }
    const id = randomUUID(), data = page(id, count);
    let authorization = 'first';
    let writer: ReturnType<typeof competingWriter> | undefined;
    let observation: Promise<{ held: boolean; delay: number }> | undefined;
    let closing: Promise<void> | undefined;
    async function holdWriteLock() {
      writer = competingWriter(join(directory, 'usage.sqlite'));
      await writer.locked;
      const state = writer.state, start = performance.now();
      observation = new Promise(resolve => setTimeout(() => {
        const held = Atomics.load(state, 0) === 1;
        if (action === 'replace grant') authorization = 'second';
        if (action === 'close') closing = service.close();
        resolve({ held, delay: performance.now() - start });
      }, 25));
      writer.worker.postMessage('release after 180ms');
    }

    service.attachDevices({
      targets: () => [{ id, name: 'Peer', authorization, online: true }],
      fetch: async () => {
        if (lockAt === 'page') await holdWriteLock();
        return data;
      },
    });
    try {
      if (lockAt === 'start') await holdWriteLock();
      if (lockAt === 'start') {
        const rendering = controller.invoke({ type: 'analytics.get', query }) as Promise<AnalyticsReport>;
        // Join the collection started by analytics.get before requesting a fresh report.
        const [snapshot] = await Promise.all([rendering, service.collectRemote(query)]);
        assert.equal(snapshot.priceVersion, PRICE_VERSION);
        assert.ok([0, count].includes(snapshot.total.events));
        const refreshed = await controller.invoke({ type: 'analytics.get', query }) as AnalyticsReport;
        assert.equal(refreshed.total.events, count);
        assert.equal(refreshed.remote.find(peer => peer.id === id)?.status, 'ready');
      } else {
        await service.collectRemote(query, true);
      }
      assert.ok(observation && writer, 'the requested collection phase ran');
      const sample = await observation;
      await closing;
      assert.deepEqual(await writer.exit, [0]);
      t.diagnostic(`25ms main-thread timer fired in ${sample.delay.toFixed(1)}ms; writer still held: ${sample.held}`);
      assert.ok(sample.held, 'the main-thread timer must run before the foreign writer commits');
      const stored = new UsageLedger(directory);
      try {
        if (action === 'collect') assert.equal(stored.events(query).length, count);
        if (action !== 'collect') {
          assert.equal(stored.events(query).length, 0);
          assert.equal(stored.metadata('remote-devices'), null);
        }
      } finally { stored.close(); }
      if (action === 'replace grant') {
        assert.equal(service.report(query).total.events, 0);
        assert.equal(service.csv(query).includes('Old grant account'), false);
      }
    } finally {
      if (writer) await writer.worker.terminate();
      await controller.shutdown();
    }
  });
}

test('remote publication lets main save prices while it confirms the current peer grant', async t => {
  const directory = temporary(t);
  const service = new AnalyticsService(directory, join(process.cwd(), 'dist-electron/launcher.cjs'), () => [], () => [], () => {});
  const id = randomUUID(), data = page(id, 1);
  let delivered = false, revision = service.prices().revision;
  const saves: Array<{ elapsed: number; error?: string }> = [];
  service.attachDevices({
    targets: () => {
      if (delivered) {
        const start = performance.now();
        try {
          revision = service.updatePrices([], revision).revision;
          saves.push({ elapsed: performance.now() - start });
        } catch (error) {
          saves.push({ elapsed: performance.now() - start, error: String(error) });
        }
      }
      return [{ id, name: 'Peer', authorization: 'current', online: true }];
    },
    fetch: async () => { delivered = true; return data; },
  });
  try {
    await service.collectRemote(query, true);
    delivered = false;
    assert.ok(saves.length, 'the main process checked the grant after receiving the remote page');
    t.diagnostic('Main price saves during grant checks (ms): ' + saves.map(save => save.elapsed.toFixed(1)).join(', '));
    assert.deepEqual(saves.flatMap(save => save.error ? [save.error] : []), []);
    assert.equal(service.prices().revision, saves.length);
    assert.equal(service.report(query).total.events, 1);
  } finally { await service.close(); }
});
