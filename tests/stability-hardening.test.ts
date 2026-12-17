import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createServer as createHttpServer } from 'node:http';
import { Worker } from 'node:worker_threads';
import { DeviceService, deviceCacheWorkerPath } from '../electron/device-service';
import { AnalyticsService } from '../electron/analytics-service';
import { AnalyticsPageReader } from '../electron/analytics-page';
import { AppearanceStore } from '../electron/appearance';
import { Providers } from '../electron/providers';
import { CodexRpc } from '../electron/rpc';
import { defaultSettings } from '../electron/state-schema';
import { directoryIdentity } from '../electron/file-publication';
import { localDeviceData } from '../electron/device-local';
import { Store } from '../electron/store';
import { account, temporary } from './helpers';

const range = { from: 0, to: 86400000 };

test('DeviceService resolves unpacked ASAR worker path and survives idle cache worker error/exit without uncaught errors', async t => {
  assert.equal(
    deviceCacheWorkerPath('/Applications/SwapDesk.app/Contents/Resources/app.asar/dist-electron'),
    '/Applications/SwapDesk.app/Contents/Resources/app.asar.unpacked/dist-electron/device-cache-worker.cjs',
  );
  assert.equal(
    deviceCacheWorkerPath('/Applications/SwapDesk.app/Contents/Resources/app.asar'),
    '/Applications/SwapDesk.app/Contents/Resources/app.asar.unpacked/device-cache-worker.cjs',
  );
  assert.equal(
    deviceCacheWorkerPath('/tmp/SwapDesk/dist-electron'),
    '/tmp/SwapDesk/dist-electron/device-cache-worker.cjs',
  );

  const root = temporary(t);
  const state = new Store(root).state;
  const peerId = randomUUID();
  const peerToken = 'a'.repeat(64);
  const server = createHttpServer((_req, res) => {
    res.end(JSON.stringify(localDeviceData(state, [], peerId, 'Peer A')));
  });
  await new Promise<void>(resolveReady => server.listen(0, '127.0.0.1', resolveReady));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const port = (server.address() as { port: number }).port;

  writeFileSync(join(root, 'devices.json'), JSON.stringify({
    version: 1, id: randomUUID(), name: 'Local', enabled: true, address: '127.0.0.1', port: 0,
    peers: [{ id: peerId, name: 'Peer A', address: '127.0.0.1', port, token: peerToken, fetchedAt: null }],
    viewers: [],
  }));

  const service = new DeviceService(root, (id, name) => localDeviceData(state, [], id, name), () => {}, true);
  t.after(async () => { service.close(); await service.drain(); });
  await service.start();
  await service.poll();
  await service.drain();

  const internal = service as unknown as { cacheWorker?: Worker; cachePending: boolean };
  const firstWorker = internal.cacheWorker;
  assert.ok(firstWorker, 'cacheWorker should stay warm while enabled with peers');

  // Emitting an error on an IDLE cache worker must not throw an uncaught EventEmitter error
  // and must clear cacheWorker immediately so the next flush spawns a healthy replacement.
  let uncaught = 0;
  const onUncaught = () => { uncaught++; };
  process.on('uncaughtException', onUncaught);
  try {
    firstWorker.emit('error', new Error('simulated idle cache worker failure'));
    assert.equal(uncaught, 0);
    assert.equal(internal.cacheWorker, undefined);
  } finally {
    process.off('uncaughtException', onUncaught);
  }
  await firstWorker.terminate().catch(() => {});

  // Next flush spawns a replacement worker and succeeds promptly.
  internal.cachePending = true;
  await service.drain();
  const secondWorker = internal.cacheWorker as Worker | undefined;
  assert.ok(secondWorker && secondWorker !== firstWorker);

  // Unexpected idle exit must also clear cacheWorker immediately so next flush does not stall.
  const exited = new Promise<void>(resolveExit => secondWorker.once('exit', () => resolveExit()));
  await secondWorker.terminate();
  await exited;
  assert.equal(internal.cacheWorker, undefined);

  const flushStart = performance.now();
  internal.cachePending = true;
  await service.drain();
  const thirdWorker = internal.cacheWorker as Worker | undefined;
  assert.ok(performance.now() - flushStart < 2000, 'flush after idle exit must not stall on dead worker');
  assert.ok(thirdWorker && thirdWorker !== secondWorker);
});

test('DeviceService disabled snapshot still validates storage root via requireConfig', t => {
  const root = temporary(t);
  const state = new Store(root).state;
  const service = new DeviceService(root, (id, name) => localDeviceData(state, [], id, name), () => {}, true);
  t.after(async () => { service.close(); await service.drain(); });

  const requireSpy = t.mock.method(service as unknown as { requireConfig: () => void }, 'requireConfig');
  const first = service.snapshot();
  assert.equal(first.enabled, false);
  assert.equal(first.configStatus, 'ready');
  assert.equal(requireSpy.mock.callCount(), 1);
  assert.deepEqual(service.analyticsTargets(), []);
  assert.equal(requireSpy.mock.callCount(), 2);
});

test('AnalyticsPageReader cleans up on postMessage throw and awaits retiring idle workers in close()', async t => {
  const root = temporary(t);
  const workerFile = join(root, 'page-worker.cjs');
  const marker = join(root, 'retire-closed.txt');
  writeFileSync(workerFile, `
    const { parentPort } = require('node:worker_threads');
    const fs = require('node:fs');
    parentPort.on('message', raw => {
      if (raw === null) {
        setTimeout(() => {
          fs.writeFileSync(${JSON.stringify(marker)}, 'closed');
          parentPort.close();
        }, 60);
        return;
      }
      parentPort.postMessage({
        sequence: raw.sequence,
        page: {
          version: 1,
          deviceId: raw.deviceId,
          name: raw.name,
          origin: '00000000-0000-4000-8000-000000000001',
          collectedAt: 1000,
          partial: false,
          events: [],
          next: null,
        },
      });
    });
  `);

  const reader = new AnalyticsPageReader(workerFile, root);
  const deviceId = randomUUID();
  const req = { version: 1 as const, from: 0, to: 1000, cursor: null };
  try {
    // 1) Seed healthy worker, then make one postMessage throw synchronously.
    const first = await reader.read(req, deviceId, 'Peer', false);
    assert.equal(first.deviceId, deviceId);

    const internal = reader as unknown as {
      worker?: Worker;
      pending: Map<number, unknown>;
      retiring: Set<Worker>;
      idle?: NodeJS.Timeout;
    };
    const activeWorker = internal.worker!;
    assert.ok(activeWorker);

    const originalPost = activeWorker.postMessage.bind(activeWorker);
    let throwOnce = true;
    t.mock.method(activeWorker, 'postMessage', (msg: unknown) => {
      if (throwOnce && msg !== null) {
        throwOnce = false;
        throw new Error('simulated postMessage failure');
      }
      return originalPost(msg);
    });

    await assert.rejects(reader.read(req, deviceId, 'Peer', false), /simulated postMessage failure/);
    assert.equal(internal.pending.size, 0, 'failed postMessage must immediately clear pending map and timer');

    // Subsequent read on the same worker still works cleanly.
    const second = await reader.read(req, deviceId, 'Peer', false);
    assert.equal(second.deviceId, deviceId);

    // 2) Simulate idle retirement and verify close() waits for the retiring worker to finish writing marker and exit.
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const third = await reader.read(req, deviceId, 'Peer', false);
    assert.equal(third.deviceId, deviceId);
    t.mock.timers.tick(12000);
    t.mock.timers.reset();

    assert.equal(internal.worker, undefined);
    assert.equal(internal.retiring.size, 1);

    await reader.close();
    assert.equal(internal.retiring.size, 0);
    assert.equal(readFileSync(marker, 'utf8'), 'closed');
  } finally {
    await reader.close();
  }
});

test('AnalyticsService reuses warm collect worker across sequential collections and retires cleanly on idle/close', async t => {
  const root = temporary(t);
  const owner = account(root);
  const folder = join(owner.directory, 'projects', 'sample');
  mkdirSync(folder, { recursive: true });
  const source = () => [{ id: owner.id, name: owner.name, provider: owner.provider, root: directoryIdentity(owner.directory) }];
  const service = new AnalyticsService(root, join(process.cwd(), 'dist-electron/launcher.cjs'), source, () => [], () => {});
  const internal = service as unknown as { worker: Worker | null; collectIdleMs: number; collectIdle?: NodeJS.Timeout };
  const native = randomUUID();
  const row = (id: string, at: number) => JSON.stringify({
    type: 'assistant', sessionId: native, cwd: '/owned/project', timestamp: new Date(at).toISOString(),
    message: { id, model: 'claude-opus-4-6', usage: { input_tokens: 100, output_tokens: 10, cache_creation_input_tokens: 0 } },
  }) + '\n';

  try {
    writeFileSync(join(folder, `${native}.jsonl`), row('req-1', 1500));
    await service.collect();
    assert.equal(service.error, undefined);
    const firstWorker = internal.worker;
    assert.ok(firstWorker, 'collect worker should stay warm after collection');
    const firstThreadId = firstWorker.threadId;
    assert.equal(service.report(range).total.events, 1);

    // Second collect reuses the exact same warm worker thread and ingests newly written events.
    writeFileSync(join(folder, `${native}.jsonl`), row('req-1', 1500) + row('req-2', 2500));
    await service.collect();
    assert.equal(service.error, undefined);
    assert.equal(internal.worker, firstWorker);
    assert.equal(internal.worker?.threadId, firstThreadId);
    assert.equal(service.report(range).total.events, 2);

    // Idle expiry retires the warm worker cleanly via null shutdown message.
    const retired = new Promise<number>(resolveExit => firstWorker.once('exit', code => resolveExit(code)));
    internal.collectIdleMs = 20;
    await service.collect();
    const exitCode = await retired;
    assert.equal(exitCode, 0);
    assert.equal(internal.worker, null);

    // Subsequent collect respawns cleanly and close() terminates immediately.
    internal.collectIdleMs = 25000;
    await service.collect();
    const respawned = internal.worker;
    assert.ok(respawned && respawned !== firstWorker);
    await service.close();
    assert.equal(internal.worker, null);
    assert.equal(internal.collectIdle, undefined);
  } finally {
    await service.close();
  }
});

test('AppearanceStore resolves updates in-process without external spawn while preserving atomic readback', async t => {
  const root = temporary(t);
  const resources = join(root, 'design');
  const directory = join(root, 'appearance');
  cpSync(resolve('resources/design'), resources, { recursive: true });
  const initial = spawnSync(process.execPath, [join(resources, 'scripts/dev-os-design-resolve.mjs'), '--profile-stdin', '--emit-json'], {
    input: readFileSync(join(resources, 'profile.json')), encoding: 'utf8',
  });
  assert.equal(initial.status, 0, initial.stderr);
  writeFileSync(join(resources, 'dev-os-design.bundle.json'), initial.stdout);

  const store = new AppearanceStore(directory, resources);
  assert.equal(store.value.error, undefined);

  const inProcessSpy = t.mock.method(AppearanceStore.prototype as unknown as { resolveInProcess: (bytes: Buffer) => unknown }, 'resolveInProcess');
  const started = performance.now();
  await store.update({ mode: 'light', density: 'compact', reduceMotion: true });
  const elapsed = performance.now() - started;
  assert.equal(inProcessSpy.mock.callCount(), 1, 'update() without injected resolver must run in-process');
  assert.equal(store.value.mode, 'light');
  assert.equal(store.value.density, 'compact');
  assert.equal(store.value.reduceMotion, true);
  assert.equal(store.value.error, undefined);
  assert.match(store.value.css, /color-scheme: light;/);
  assert.ok(elapsed < 500, `in-process update should be fast (took ${Math.round(elapsed)}ms)`);

  // Reloading from disk verifies full atomic publication & receipt integrity.
  const reloaded = new AppearanceStore(directory, resources);
  assert.deepEqual(reloaded.value, store.value);
  assert.equal(reloaded.value.error, undefined);
});

test('Codex kickoff reuses a single codex app-server RPC session for model/list and account/read', async t => {
  const home = temporary(t);
  const a = account(home, { provider: 'codex', identity: 'owned-account' });
  writeFileSync(join(a.directory, '.fixture-account-response.json'), JSON.stringify({
    account: { type: 'chatgpt', accountId: 'owned-account' },
  }));
  const providers = new Providers(
    home,
    () => ({ ...defaultSettings, codexPath: resolve('tests/fixtures/fake-cli.mjs') }),
    current => directoryIdentity(current.directory),
  );
  t.after(() => providers.scope.shutdown());

  const methods: string[] = [];
  const pids = new Set<number>();
  const originalCall = CodexRpc.prototype.call;
  t.mock.method(CodexRpc.prototype, 'call', async function(this: CodexRpc, method: string, params?: unknown, timeout?: number) {
    methods.push(method);
    pids.add(this.child.pid!);
    return originalCall.call(this, method, params, timeout);
  });

  await providers.kickoff(a);
  assert.equal(pids.size, 1, 'Codex kickoff must reuse one app-server process for model/list and account/read');
  assert.deepEqual(methods, ['initialize', 'model/list', 'account/read']);
});
