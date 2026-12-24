import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFileSync, readdirSync, writeFileSync, statSync, renameSync, mkdirSync, symlinkSync, fsyncSync, fstatSync, unlinkSync, truncateSync, rmSync } from 'node:fs';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { request, createServer as createHttpServer, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { randomUUID, createHash } from 'node:crypto';
import { DeviceService, tailscaleAddress } from '../electron/device-service';
import { ExternalSessions, recordExternalLaunch, launchProject, processBirth } from '../electron/external-sessions';
import { DEVICE_LIMITS, DEVICE_MAX_BODY_BYTES, DeviceExportError, deviceJsonBytes, parseDeviceExport, deviceAccountSchema, deviceWireSchema, type DevicesSnapshot, type DeviceView, type DeviceWork } from '../shared/devices';
import { groupDeviceAccounts } from '../shared/device-usage';
import { nextDeviceUpdate } from '../src/device-dashboard-model';
import type { StateFileOperations } from '../electron/state-file';
import { commandSchema, Controller } from '../electron/controller';
import { unwrapCommandResult } from '../shared/response-schema';
import { Store } from '../electron/store';
import { ChildScope } from '../electron/runtime';
import { account, localDeviceData, temporary } from './helpers';

const deviceFixtures = new Set<DeviceService>();
function deviceService(...args: ConstructorParameters<typeof DeviceService>) {
  const service = new DeviceService(...args); deviceFixtures.add(service); return service;
}
afterEach(async () => {
  for (const service of deviceFixtures) service.close();
  await Promise.all([...deviceFixtures].map(service => service.drain()));
  deviceFixtures.clear();
});

function deviceIO(service: DeviceService) { return (service as unknown as { writer: { io: StateFileOperations } }).writer.io; }
function trackedLaunch(t: Parameters<typeof temporary>[0]) {
  const root = temporary(t), store = new Store(root), profile = account(root);
  writeFileSync(join(root, 'devices.json'), JSON.stringify({ enabled: true }));
  recordExternalLaunch(root, profile, [], root);
  const directory = join(root, 'external-sessions'), file = join(directory, readdirSync(directory)[0]);
  return { root, store, profile, directory, file, bytes: readFileSync(file) };
}
async function until(condition: () => boolean, timeout = 3000) {
  const end = Date.now() + timeout;
  while (!condition()) {
    if (Date.now() >= end) throw new Error('owned loopback condition timed out');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}
async function loopbackPeers(t: Parameters<typeof temporary>[0], count: number, receive: (index: number, response: ServerResponse, data: ReturnType<typeof localDeviceData>) => void) {
  const root = temporary(t), state = new Store(root).state;
  const peers = Array.from({ length: count }, (_, i) => ({ id: randomUUID(), name: `Peer ${i}`, address: '127.0.0.1', port: 0,
    token: createHash('sha256').update(`owned-peer-${i}`).digest('hex'), fetchedAt: null }));
  const requests: number[] = []; let inflight = 0, maximum = 0;
  const server = createHttpServer((req, res) => {
    const index = peers.findIndex(peer => req.headers.authorization === `Bearer ${peer.token}`);
    assert.ok(index >= 0); requests.push(index); inflight++; maximum = Math.max(maximum, inflight);
    res.once('close', () => { inflight--; });
    receive(index, res, localDeviceData(state, [], peers[index].id, peers[index].name));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const port = (server.address() as { port: number }).port; peers.forEach(peer => { peer.port = port; });
  writeFileSync(join(root, 'devices.json'), JSON.stringify({ version: 1, id: randomUUID(), name: 'Local', enabled: true, address: '127.0.0.1', port: 0, peers,
    viewers: peers.map(peer => ({ id: peer.id, name: peer.name, hash: createHash('sha256').update(peer.token).digest('hex'), createdAt: Date.now() })) }));
  const service = deviceService(root, (id, name) => localDeviceData(state, [], id, name), () => {}, true);
  t.after(() => service.close()); await service.start();
  return { root, state, peers, service, requests, inflight: () => inflight, maximum: () => maximum };
}
function wireAtBytes(base: ReturnType<typeof localDeviceData>, bytes: number, envelope: boolean, unicode: boolean | string = false) {
  const wire = { ...base, accounts: Array.from({ length: 500 }, (_, i) => ({ id: String(i), provider: 'codex' as const, name: 'Owned', email: null, identity: null, auth: 'connected' as const, selected: false, usageAt: null,
    windows: Array.from({ length: 32 }, () => ({ key: '', label: '', usedPercent: 10, resetsAt: null })) })) };
  let remaining = bytes - deviceJsonBytes(envelope ? { version: 2, local: wire, relayed: [] } : wire);
  assert.ok(remaining >= 0);
  const unit = typeof unicode === 'string' ? unicode : unicode ? '가' : 'k', cost = deviceJsonBytes(unit) - 2;
  for (const a of wire.accounts) for (const w of a.windows) for (const field of ['key', 'label'] as const) {
    const count = Math.min(Math.floor(256 / unit.length), Math.floor(remaining / cost));
    w[field] = unit.repeat(count); remaining -= count * cost;
    if (remaining < cost) { const tail = Math.min(256 - w[field].length, remaining); w[field] += 'k'.repeat(tail); remaining -= tail; }
  }
  assert.equal(remaining, 0); assert.equal(deviceJsonBytes(envelope ? { version: 2, local: wire, relayed: [] } : wire), bytes); return wire;
}

test('healthy peer observations become durable before slow peers settle and the rolling pool stays bounded', async t => {
  const held: { response: ServerResponse; data: ReturnType<typeof localDeviceData> }[] = [];
  const fixture = await loopbackPeers(t, 32, (index, response, data) => {
    if (index === 0) response.end(JSON.stringify({ ...data, name: 'Renamed healthy peer' }));
    else held.push({ response, data });
  });
  const { service, peers } = fixture; let settled = false; const started = performance.now();
  const pending = service.poll().finally(() => { settled = true; });
  await until(() => service.snapshot().devices.find(device => device.id === peers[0].id)?.online === true);
  const publishedAfter = performance.now() - started;
  await until(() => fixture.requests.length >= 16);
  assert.equal(settled, false); assert.ok(fixture.requests.length >= 16); assert.ok(fixture.maximum() <= 16);
  await service.drain();
  const stored = JSON.parse(readFileSync(service.cacheFile, 'utf8'));
  assert.equal(stored.peers[0].name, 'Renamed healthy peer');
  assert.equal(JSON.parse(readFileSync(service.file, 'utf8')).peers[0].fetchedAt, null);
  const receivedAt = stored.peers[0].fetchedAt; assert.ok(receivedAt > 0);
  t.diagnostic(`early durable publication after ${Math.round(publishedAfter)}ms with ${fixture.inflight()} held HTTP responses`);
  const cached = deviceService(fixture.root, (id, name) => localDeviceData(fixture.state, [], id, name), () => {}, true);
  assert.equal(cached.snapshot().peers[0].name, stored.peers[0].name); assert.equal(cached.snapshot().viewers[0].name, stored.peers[0].name);
  assert.equal(cached.snapshot().devices.find(device => device.id === peers[0].id)?.online, false); cached.close();
  let released = 0;
  while (!settled) {
    for (const item of held.slice(released)) item.response.end(JSON.stringify(item.data));
    released = held.length; await new Promise(resolve => setTimeout(resolve, 5));
  }
  await pending; assert.equal(fixture.requests.length, 32); assert.ok(fixture.maximum() <= 16);
  assert.equal(service.snapshot().devices.find(device => device.id === peers[0].id)?.fetchedAt, receivedAt);
  t.mock.method(Date, 'now', () => receivedAt + 30_001);
  assert.equal(service.snapshot().devices.find(device => device.id === peers[0].id)?.online, false);
});

test('two timeout waves reach the last healthy peer before the polling budget expires', async t => {
  const fixture = await loopbackPeers(t, 32, () => {}), dispatched: number[] = [];
  let first!: () => void, second!: () => void;
  const firstWave = new Promise<void>(resolve => { first = resolve; }), secondWave = new Promise<void>(resolve => { second = resolve; });
  let inflight = 0, maximum = 0;
  t.mock.method(fixture.service as any, 'send', (_address: string, _port: number, _path: string, token: string, _body: unknown, owner: { controller: AbortController }) => {
    const index = fixture.peers.findIndex(peer => peer.token === token); dispatched.push(index); inflight++; maximum = Math.max(maximum, inflight);
    if (dispatched.length === 16) first(); if (dispatched.length === 32) second();
    if (index === 31) { inflight--; return Promise.resolve(localDeviceData(fixture.state, [], fixture.peers[index].id, fixture.peers[index].name)); }
    return new Promise<never>((_resolve, reject) => {
      const finish = () => { clearTimeout(timer); owner.controller.signal.removeEventListener('abort', finish); inflight--; reject(new Error('owned request timeout')); };
      const timer = setTimeout(finish, 4000); owner.controller.signal.addEventListener('abort', finish, { once: true });
    });
  });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const start = Date.now(), pending = fixture.service.poll(); await firstWave;
  t.mock.timers.tick(3999); assert.equal(dispatched.length, 16);
  t.mock.timers.tick(1); await secondWave; assert.equal(maximum, 16);
  await new Promise<void>(resolve => setImmediate(resolve));
  t.mock.timers.tick(100);
  assert.equal(fixture.service.snapshot().devices.find(device => device.id === fixture.peers[31].id)?.fetchedAt, start + 4000);
  t.mock.timers.tick(3900); await pending;
  assert.equal(Date.now() - start, 8000); assert.equal(dispatched.length, 32); assert.equal(inflight, 0);
  const healthy = fixture.service.snapshot().devices.find(device => device.id === fixture.peers[31].id)!;
  assert.equal(healthy.online, true); assert.equal(Date.now() - healthy.fetchedAt!, 4000);
  assert.equal(fixture.service.snapshot().devices.filter(device => !device.local && !device.online).length, 31);
  t.mock.timers.reset();
});

test('thirty-one real HTTP timeouts leave the last healthy peer current within the cycle budget', { timeout: 12000, skip: process.env.SWAPDESK_PERFORMANCE_TESTS !== '1' }, async t => {
  const fixture = await loopbackPeers(t, 32, (index, response, data) => { if (index === 31) response.end(JSON.stringify(data)); });
  const started = performance.now(); await fixture.service.poll(); const elapsed = performance.now() - started;
  assert.equal(fixture.requests.length, 32); assert.ok(fixture.maximum() <= 16);
  assert.ok(elapsed >= 7500 && elapsed < 10_000, `cycle took ${elapsed}ms`);
  const healthy = fixture.service.snapshot().devices.find(device => device.id === fixture.peers[31].id)!;
  assert.equal(healthy.online, true); assert.ok(Date.now() - healthy.fetchedAt! < 5000);
  assert.ok(fixture.service.snapshot().devices.filter(device => !device.local && !device.online).length === 31);
  await until(() => fixture.inflight() === 0);
  t.diagnostic(`32 logical peers, maximum HTTP concurrency ${fixture.maximum()}, cycle ${Math.round(elapsed)}ms, last healthy observation age ${Date.now() - healthy.fetchedAt!}ms`);
});

test('a budget-ended cycle resumes from the first undispatched peer', async t => {
  const fixture = await loopbackPeers(t, 32, () => {}), dispatched: number[] = [];
  let held = true, entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  t.mock.method(fixture.service as any, 'send', async (_address: string, _port: number, _path: string, token: string, _body: unknown, owner: { controller: AbortController }) => {
    const index = fixture.peers.findIndex(peer => peer.token === token); assert.ok(index >= 0); dispatched.push(index);
    if (dispatched.length === 16) entered();
    if (held) await new Promise<never>((_resolve, reject) => {
      const abort = () => reject(new Error('owned budget cancellation'));
      if (owner.controller.signal.aborted) abort(); else owner.controller.signal.addEventListener('abort', abort, { once: true });
    });
    return localDeviceData(fixture.state, [], fixture.peers[index].id, fixture.peers[index].name);
  });
  // Socket timers use the real event loop; this test isolates scheduler time and transport.
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const pending = fixture.service.poll(); await started;
  assert.deepEqual(dispatched, Array.from({ length: 16 }, (_, index) => index));
  t.mock.timers.tick(8999); assert.equal((fixture.service as any).polling, true);
  t.mock.timers.tick(1); await pending; t.mock.timers.reset();
  assert.equal(dispatched.length, 16); held = false;
  await fixture.service.poll(); assert.equal(dispatched[16], 16); assert.equal(dispatched.length, 48);
  assert.ok(fixture.service.snapshot().devices.filter(device => !device.local).every(device => device.online));
});

for (const action of ['disable', 'remove', 'revoke', 'pairing', 'close', 'storage-fault'] as const) test(`${action} stops owned polling connections before any later peer dispatch or publication`, async t => {
  const fixture = await loopbackPeers(t, 32, () => {}), { service } = fixture;
  const pending = service.poll(); await until(() => fixture.requests.length === 16);
  const before = service.snapshot();
  if (action === 'disable') await service.configure({ enabled: false, name: before.name, address: before.address, port: before.port });
  if (action === 'remove') service.remove(fixture.peers[0].id);
  if (action === 'revoke') service.revoke(fixture.peers[0].id);
  if (action === 'pairing') service.createPairing();
  if (action === 'close') service.close();
  if (action === 'storage-fault') { renameSync(service.file, service.file + '.preserved'); symlinkSync(service.file + '.preserved', service.file); service.snapshot(); }
  const bytes = readFileSync(service.file);
  await pending; await until(() => fixture.inflight() === 0);
  assert.equal(fixture.requests.length, 16); assert.deepEqual(readFileSync(service.file), bytes);
  assert.ok(service.snapshot().devices.every(device => device.local || !device.online));
  assert.equal((service as any).activePoll, undefined);
  if (action === 'storage-fault') { assert.equal(service.snapshot().configStatus, 'invalid'); assert.equal(service.snapshot().listening, false); }
});

for (const late of ['success', 'unauthorized', 'malformed'] as const) test(`a canceled cycle's late ${late} cannot alter or finish the replacement cycle`, async t => {
  const fixture = await loopbackPeers(t, 1, (_index, response, data) => response.end(JSON.stringify(data))), { service } = fixture;
  let releaseOld!: () => void, releaseNew!: () => void, oldEntered = false, newEntered = false;
  const oldGate = new Promise<void>(resolve => { releaseOld = resolve; }), newGate = new Promise<void>(resolve => { releaseNew = resolve; }); let calls = 0;
  t.mock.method(service as any, 'send', async () => {
    if (calls++ === 0) {
      oldEntered = true; await oldGate;
      if (late === 'unauthorized') throw new Error('old unauthorized');
      return late === 'malformed' ? null : localDeviceData(fixture.state, [], fixture.peers[0].id, 'Old name');
    }
    newEntered = true; await newGate; return localDeviceData(fixture.state, [], fixture.peers[0].id, 'New name');
  });
  const oldCycle = service.poll(); await until(() => oldEntered);
  service.createPairing(); const newCycle = service.poll(); await until(() => newEntered);
  const replacement = (service as any).activePoll, bytes = readFileSync(service.file); releaseOld(); await oldCycle;
  assert.equal((service as any).activePoll, replacement); assert.equal((service as any).polling, true);
  assert.deepEqual(readFileSync(service.file), bytes); assert.equal(service.snapshot().error, undefined);
  releaseNew(); await newCycle;
  assert.equal(service.snapshot().peers[0].name, 'New name'); assert.equal(service.snapshot().viewers[0].name, 'New name');
});

test('closing an outgoing pairing destroys its owned HTTP request and leaves no late authorization', async t => {
  const root = temporary(t), state = new Store(root).state; let response: ServerResponse | undefined;
  const server = createHttpServer((_req, res) => { response = res; });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve)); t.after(() => { server.closeAllConnections(); server.close(); });
  const service = deviceService(root, (id, name) => localDeviceData(state, [], id, name), () => {}, true); t.after(() => service.close());
  await service.configure({ enabled: true, name: 'Owned', address: '127.0.0.1', port: 0 });
  const before = readFileSync(service.file), pairing = service.add('127.0.0.1', (server.address() as { port: number }).port, 'owned-code');
  const rejected = assert.rejects(pairing, /변경|중단/); await until(() => !!response); service.close(); await rejected;
  await until(() => response!.destroyed); assert.deepEqual(readFileSync(service.file), before);
  assert.deepEqual(service.snapshot().peers, []); assert.deepEqual(service.snapshot().viewers, []);
});

test('observations never rewrite permissions and a redirected cache cannot overwrite foreign data', async t => {
  const fixture = await loopbackPeers(t, 8, (_index, response, data) => response.end(JSON.stringify(data))), { service } = fixture;
  const rights = readFileSync(service.file), sentinel = join(fixture.root, 'sentinel'); writeFileSync(sentinel, 'KEEP');
  symlinkSync(sentinel, service.cacheFile);
  deviceIO(service).fsyncSync = () => { throw new Error('poll must not write permissions'); };
  await service.poll(); await service.drain();
  assert.deepEqual(readFileSync(service.file), rights); assert.equal(readFileSync(sentinel, 'utf8'), 'KEEP');
  assert.equal(service.snapshot().configStatus, 'ready'); assert.equal(service.snapshot().devices.filter(device => !device.local && device.online).length, 8);
});

test('authenticated peer renames update both connection lists and cached restart without changing grants', async t => {
  const root = temporary(t), states = ['left', 'right'].map(name => new Store(join(root, name)).state);
  const roots = [join(root, 'left'), join(root, 'right')];
  const services = roots.map((directory, i) => deviceService(directory, (id, name) => localDeviceData(states[i], [], id, name), () => {}, true));
  t.after(() => services.forEach(service => service.close()));
  for (const [i, service] of services.entries()) await service.configure({ enabled: true, name: i ? 'Old peer' : 'Viewer', address: '127.0.0.1', port: 0 });
  const [left, right] = services; right.createPairing(); await left.add('127.0.0.1', right.snapshot().port, right.snapshot().pairing!.code);
  const original = JSON.parse(readFileSync(left.file, 'utf8')), rightConfig = right.snapshot();
  await right.configure({ enabled: true, name: 'Renamed peer', address: rightConfig.address, port: rightConfig.port }); await left.poll();
  const saved = JSON.parse(readFileSync(left.file, 'utf8'));
  assert.equal(left.snapshot().peers[0].name, 'Renamed peer'); assert.equal(left.snapshot().viewers[0].name, 'Renamed peer');
  assert.equal(left.snapshot().devices.find(device => device.id === rightConfig.id)?.name, 'Renamed peer');
  assert.deepEqual(saved.peers[0], original.peers[0]);
  assert.deepEqual({ ...saved.viewers[0], name: original.viewers[0].name }, original.viewers[0]);
  left.close(); await left.drain(); const restarted = deviceService(roots[0], (id, name) => localDeviceData(states[0], [], id, name), () => {}, true);
  t.after(() => restarted.close()); assert.equal(restarted.snapshot().peers[0].name, 'Renamed peer'); assert.equal(restarted.snapshot().viewers[0].name, 'Renamed peer');
  restarted.revoke(rightConfig.id); assert.deepEqual(restarted.snapshot().peers, []); assert.deepEqual(restarted.snapshot().viewers, []);
});

test('detached launch identifiers distinguish the complete identity tuple and never mutate observed work', t => {
  const root = temporary(t), state = new Store(root).state, originalAccountId = randomUUID(), startedAt = Date.now();
  const launch = (identity: string | null, email: string | null, provider: DeviceWork['provider'] = 'claude'): DeviceWork => ({
    id: randomUUID(), accountId: originalAccountId, provider, identity, email, name: 'Launch profile', project: 'Owned', startedAt, state: 'running',
  });
  const work = [launch(null, null), launch('null', null), launch(null, 'null'), launch('a:b', 'c'), launch('a', 'b:c'), launch('same', 'first'), launch('same', 'second'), launch('same', 'first', 'codex')];
  const original = structuredClone(work), id = randomUUID(), wire = localDeviceData(state, work, id, 'Local');
  assert.deepEqual(work, original); assert.deepEqual(state.accounts, []);
  assert.equal(new Set(wire.accounts.map(a => a.id)).size, work.length);
  for (const [i, exported] of wire.work.entries()) {
    assert.match(exported.accountId, /^launch:[a-f0-9]{64}$/); assert.equal(exported.accountId.length, 71);
    assert.equal(exported.accountId, 'launch:' + createHash('sha256').update(JSON.stringify([work[i].provider, originalAccountId, work[i].identity, work[i].email])).digest('hex'));
  }
  const renamed = localDeviceData(state, work.map(item => ({ ...item, name: 'Renamed launch profile' })), id, 'Renamed device');
  assert.deepEqual(renamed.work.map(item => item.accountId), wire.work.map(item => item.accountId));
  const groups = groupDeviceAccounts([{ id, name: wire.name, local: true, online: true, fetchedAt: startedAt, data: wire }]);
  assert.ok(groups.every(group => !group.localRegistered));
  assert.equal(groups.flatMap(group => group.members.flatMap(member => member.work)).length, work.length);
});

test('maximum launch identities export over both wire versions and survive observer cache restart', async t => {
  const root = temporary(t), sourceStore = new Store(join(root, 'source')), observerStore = new Store(join(root, 'observer'));
  const external: DeviceWork[] = [{ id: randomUUID(), accountId: randomUUID(), provider: 'claude', identity: 'i'.repeat(256), email: 'e'.repeat(256), name: 'Historical launch', project: 'Owned', startedAt: Date.now(), state: 'running' }];
  const original = structuredClone(external);
  const source = deviceService(sourceStore.directory, (id, name) => localDeviceData(sourceStore.state, external, id, name), () => {}, true);
  let observer = deviceService(observerStore.directory, (id, name) => localDeviceData(observerStore.state, [], id, name), () => {}, true);
  t.after(() => { source.close(); observer.close(); });
  for (const service of [source, observer]) await service.configure({ enabled: true, name: 'Owned', address: '127.0.0.1', port: 0 });
  source.createPairing(); await observer.add('127.0.0.1', source.snapshot().port, source.snapshot().pairing!.code);
  const stored = JSON.parse(readFileSync(observer.file, 'utf8')), token = stored.peers[0].token;
  let exported: ReturnType<typeof localDeviceData> | undefined;
  for (const version of [1, 2]) {
    const response = await fetch(`http://127.0.0.1:${source.snapshot().port}/v${version}/status`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(response.status, 200); const body = await response.json(); exported = deviceWireSchema.parse(version === 1 ? body : body.local);
    assert.equal(exported.accounts[0].id.length, 71); assert.equal(exported.work[0].accountId, exported.accounts[0].id);
    assert.deepEqual(exported.accounts[0].identity, external[0].identity); assert.deepEqual(exported.accounts[0].email, external[0].email);
  }
  const remote = observer.snapshot().devices.find(device => !device.local)!;
  assert.equal(remote.data!.work[0].accountId, exported!.work[0].accountId); assert.equal(groupDeviceAccounts([remote])[0].members[0].work.length, 1);
  observer.close(); await observer.drain(); observer = deviceService(observerStore.directory, (id, name) => localDeviceData(observerStore.state, [], id, name), () => {}, true);
  const cached = observer.snapshot().devices.find(device => !device.local)!;
  assert.equal(cached.online, false); assert.equal(cached.data!.work[0].accountId, exported!.work[0].accountId);
  assert.deepEqual(external, original); assert.deepEqual(sourceStore.state.accounts, []);
});

test('local snapshots validate each fresh device export once and recover after invalid input', async t => {
  const root = temporary(t, () => controller.shutdown()), directory = join(root, '.swapdesk');
  mkdirSync(directory);
  writeFileSync(join(directory, 'devices.json'), JSON.stringify({
    version: 1, id: randomUUID(), name: 'Local', enabled: true, address: '', port: 0, peers: [], viewers: [],
  }), { mode: 0o600 });
  const controller = new Controller(root, directory, { openFolder: async () => {}, pickDirectory: async () => null,
    setLaunchAtLogin() {}, copyText: async () => {}, readText: async () => '' }, () => {});
  t.mock.method(controller.devices, 'addresses', () => []);
  const profile = account(root);
  controller.store.state.accounts.push(profile);
  const original = deviceWireSchema.safeParse;
  const validate = t.mock.fn(original);
  deviceWireSchema.safeParse = validate;
  t.after(() => { deviceWireSchema.safeParse = original; });
  const read = () => controller.devices.snapshot().devices[0];
  assert.equal(read().data?.accounts[0].name, profile.name);
  assert.equal(validate.mock.callCount(), 1);
  profile.name = 'x'.repeat(DEVICE_LIMITS.text + 1);
  assert.equal(read().online, false);
  profile.name = 'Updated';
  assert.equal(read().data?.accounts[0].name, 'Updated');
  assert.equal(validate.mock.callCount(), 3);
});

test('account window overflow is distinct from malformed data and clears when a window expires', t => {
  const root = temporary(t), state = new Store(root).state, id = randomUUID(), a = account(root, { provider: 'codex' });
  state.accounts = [a];
  a.usage = { ...a.usage, source: 'codex', updatedAt: Date.now(), windows: Array.from({ length: DEVICE_LIMITS.windows + 1 },
    (_, i) => ({ key: `service-${i}:primary:300`, label: 'Shared name', usedPercent: 0, resetsAt: null })) };
  const read = () => localDeviceData(state, [], id, 'Local');
  assert.throws(read, error => error instanceof DeviceExportError && error.reason === 'window-limit');
  a.usage.windows[0].resetsAt = Date.now();
  assert.deepEqual(read().accounts[0].windows, a.usage.windows.slice(1));
  a.usage.windows[1].label = 'x'.repeat(DEVICE_LIMITS.text + 1);
  assert.throws(read, error => error instanceof DeviceExportError && error.reason === 'invalid');
  a.usage.windows[0].resetsAt = null;
  a.identity = 'x'.repeat(DEVICE_LIMITS.text + 1);
  assert.throws(read, error => error instanceof DeviceExportError && error.reason === 'invalid');
  assert.equal(a.usage.windows.length, DEVICE_LIMITS.windows + 1);
});

test('device export UTF-8 boundary reserves the v2 envelope without narrowing stored structural data', t => {
  const root = temporary(t), state = new Store(root).state, base = localDeviceData(state, [], randomUUID(), 'Owned');
  const wire = wireAtBytes(base, DEVICE_MAX_BODY_BYTES, true, true);
  assert.ok(JSON.stringify({ version: 2, local: wire, relayed: [] }).length < DEVICE_MAX_BODY_BYTES);
  assert.deepEqual(parseDeviceExport(wire), wire);
  const changed = structuredClone(wire); changed.accounts.at(-1)!.windows.at(-1)!.label += 'k';
  assert.equal(deviceJsonBytes({ version: 2, local: changed, relayed: [] }), DEVICE_MAX_BODY_BYTES + 1);
  assert.ok(deviceWireSchema.safeParse(changed).success); assert.throws(() => parseDeviceExport(changed), /2MiB/);
  for (const unit of ['𐐀', '"\n\\']) for (const delta of [-1, 0, 1]) {
    const sample = wireAtBytes(base, DEVICE_MAX_BODY_BYTES + delta, true, unit);
    assert.ok(deviceWireSchema.safeParse(sample).success);
    if (delta <= 0) assert.deepEqual(parseDeviceExport(sample), sample); else assert.throws(() => parseDeviceExport(sample), /2MiB/);
  }
});

test('individually bounded relay observations still refuse an oversized aggregate without dropping routes', async t => {
  const root = temporary(t), state = new Store(root).state, id = randomUUID(), viewerId = randomUUID(), token = 'a'.repeat(64);
  const peerData = Array.from({ length: 2 }, () => wireAtBytes(localDeviceData(state, [], randomUUID(), 'Bounded relay'), 1200 * 1024, false));
  for (const data of peerData) assert.ok(parseDeviceExport(data));
  const file = join(root, 'devices.json'); writeFileSync(file, JSON.stringify({ version: 1, id, name: 'Local', enabled: true, address: '127.0.0.1', port: 0,
    peers: peerData.map(data => ({ id: data.id, name: data.name, address: '127.0.0.1', port: 9, token: 'b'.repeat(64), fetchedAt: null, data, group: true })),
    viewers: [{ id: viewerId, name: 'Viewer', hash: createHash('sha256').update(token).digest('hex'), createdAt: Date.now(), group: true }] }));
  const service = deviceService(root, (id, name) => localDeviceData(state, [], id, name), () => {}, true); t.after(() => service.close()); await service.start();
  const before = service.snapshot(), bytes = readFileSync(file), headers = { Authorization: `Bearer ${token}`, 'X-SwapDesk-Features': 'reset-credits' }, url = `http://127.0.0.1:${before.port}/v2/status`;
  const response = await fetch(url, { headers }); assert.equal(response.status, 503); assert.deepEqual(await response.json(), { error: 'export-too-large' });
  assert.deepEqual(readFileSync(file), bytes); assert.equal(service.snapshot().peers.length, 2); assert.equal(service.snapshot().devices[0].online, true);
  service.remove(peerData[0].id); const recovered = await fetch(url, { headers }); assert.equal(recovered.status, 200); const raw = await recovered.text(); assert.ok(Buffer.byteLength(raw) <= DEVICE_MAX_BODY_BYTES);
  assert.equal(JSON.parse(raw).relayed.length, 1); assert.equal(service.snapshot().error, undefined); assert.deepEqual(service.snapshot().viewers, before.viewers);
});

test('oversized legacy peer cache keeps identity and grants while group export fails and recovers after route removal', async t => {
  const root = temporary(t), state = new Store(root).state, peerId = randomUUID(), id = randomUUID(), viewerId = randomUUID(), token = 'a'.repeat(64);
  const peer = wireAtBytes(localDeviceData(state, [], peerId, 'Legacy cache'), 3 * 1024 * 1024, false);
  assert.ok(deviceWireSchema.safeParse(peer).success);
  const file = join(root, 'devices.json'); writeFileSync(file, JSON.stringify({ version: 1, id, name: 'Local', enabled: true, address: '127.0.0.1', port: 0,
    peers: [{ id: peerId, name: peer.name, address: '127.0.0.1', port: 9, token: 'b'.repeat(64), fetchedAt: null, data: peer, group: true }],
    viewers: [{ id: viewerId, name: 'Independent viewer', hash: createHash('sha256').update(token).digest('hex'), createdAt: Date.now(), group: true }] }));
  const service = deviceService(root, (id, name) => localDeviceData(state, [], id, name), () => {}, true); t.after(() => service.close());
  await service.start(); const before = service.snapshot(), bytes = readFileSync(file);
  assert.equal(before.configStatus, 'ready'); assert.equal(before.id, id); assert.equal(before.devices[0].online, true); assert.deepEqual(before.devices[1].data, peer);
  const base = `http://127.0.0.1:${before.port}`, headers = { Authorization: `Bearer ${token}` };
  const oversized = await fetch(base + '/v2/status', { headers }); assert.equal(oversized.status, 503); assert.deepEqual(await oversized.json(), { error: 'export-too-large' });
  assert.equal((await fetch(base + '/v1/status', { headers })).status, 200);
  assert.match(service.snapshot().error!, /너무|공유|크기/); assert.equal(service.snapshot().devices[0].online, true); assert.deepEqual(readFileSync(file), bytes);
  service.remove(peerId); assert.equal((await fetch(base + '/v2/status', { headers })).status, 200);
  const recovered = service.snapshot(); assert.equal(recovered.id, id); assert.deepEqual(recovered.viewers, before.viewers); assert.equal(recovered.error, undefined);
});
for (const action of ['configure', 'remove', 'revoke', 'add', 'start'] as const) for (const failure of ['not-published', 'published-verified', 'publication-unknown'] as const) {
  test(`device ${action} adopts only the durable candidate after ${failure}`, async t => {
    const root = temporary(t), state = new Store(root).state, peerId = randomUUID(), id = randomUUID(), token = 'a'.repeat(64), data = localDeviceData(state, [], peerId, 'Before peer');
    const original = { version: 1, id, name: 'Before', enabled: action === 'add' || action === 'start', address: '127.0.0.1', port: 0,
      peers: [{ id: peerId, name: 'Before peer', address: '127.0.0.1', port: 9, token, fetchedAt: null, data, group: true }],
      viewers: [{ id: peerId, name: 'Before peer', hash: createHash('sha256').update(token).digest('hex'), createdAt: Date.now(), group: true }] };
    writeFileSync(join(root, 'devices.json'), JSON.stringify(original));
    const service = deviceService(root, (id, name) => localDeviceData(state, [], id, name), () => {}, true); t.after(() => service.close());
    if (original.enabled && action !== 'start') await service.start();
    const before = service.snapshot(), bytes = readFileSync(service.file), io = deviceIO(service); let failed = false;
    const sentinel = join(root, 'sentinel'); writeFileSync(sentinel, 'KEEP');
    io.fsyncSync = fd => {
      if (!failed && (failure === 'not-published' && fstatSync(fd).isFile() || failure === 'published-verified' && fstatSync(fd).isDirectory())) { failed = true; throw new Error('controlled device sync failure'); }
      fsyncSync(fd);
    };
    io.renameSync = (from, to) => { renameSync(from, to); if (!failed && failure === 'publication-unknown') { failed = true; unlinkSync(to); symlinkSync(sentinel, to); } };
    t.mock.method(service as any, 'send', async (_a: string, _p: number, path: string) => path.includes('pair') ? { id: peerId, name: 'Candidate peer', token: 'b'.repeat(64) } : { version: 2, local: { ...data, name: 'Candidate peer' }, relayed: [] });
    const invoke = async () => {
      if (action === 'configure') await service.configure({ enabled: false, name: 'Candidate', address: '', port: 0 });
      if (action === 'remove') service.remove(peerId);
      if (action === 'revoke') service.revoke(peerId);
      if (action === 'add') await service.add('127.0.0.1', 9, 'code');
      if (action === 'start') await service.start();
    };
    if (action === 'start') await invoke(); else await assert.rejects(invoke());
    const after = service.snapshot(); assert.equal(after.id, id); assert.equal(readFileSync(sentinel, 'utf8'), 'KEEP');
    if (failure === 'not-published') { assert.deepEqual(readFileSync(service.file), bytes); assert.deepEqual(after.peers, before.peers); assert.deepEqual(after.viewers, before.viewers); assert.equal(after.name, before.name); assert.deepEqual(after.devices.filter(d => !d.local), before.devices.filter(d => !d.local)); assert.equal(after.devices.find(d => d.local)?.online, before.devices.find(d => d.local)?.online); }
    if (failure === 'published-verified') {
      const stored = JSON.parse(readFileSync(service.file, 'utf8'));
      assert.equal(after.name, stored.name); assert.deepEqual(after.peers.map(p => p.id), stored.peers.map((p: any) => p.id)); assert.deepEqual(after.viewers.map(v => v.id), stored.viewers.map((v: any) => v.id));
      if (action === 'start') { assert.ok(stored.port > 0); assert.equal(after.port, stored.port); assert.equal(after.listening, true); }
      if (action === 'add') assert.equal(stored.peers[0].name, 'Candidate peer');
    }
    if (failure === 'publication-unknown') { assert.equal(after.configStatus, 'invalid'); assert.equal(after.listening, false); assert.equal(after.pairing, null); assert.throws(() => service.createPairing(), /복원|저장/); await assert.rejects(service.configure({ enabled: false, name: 'Later', address: '', port: 0 })); }
  });
}

for (const failure of ['not-published', 'published-verified', 'publication-unknown'] as const) test(`incoming authorization responds according to ${failure} and retains durable grant readback`, async t => {
  const root = temporary(t), state = new Store(root).state, service = deviceService(root, (id, name) => localDeviceData(state, [], id, name), () => {}, true);
  t.after(() => service.close()); await service.configure({ enabled: true, name: 'Owned', address: '127.0.0.1', port: 0 }); service.createPairing();
  const before = service.snapshot(), bytes = readFileSync(service.file), io = deviceIO(service), sentinel = join(root, 'sentinel'); writeFileSync(sentinel, 'KEEP'); let failed = false;
  io.fsyncSync = fd => { if (!failed && (failure === 'not-published' && fstatSync(fd).isFile() || failure === 'published-verified' && fstatSync(fd).isDirectory())) { failed = true; throw new Error('controlled incoming sync'); } fsyncSync(fd); };
  io.renameSync = (from, to) => { renameSync(from, to); if (!failed && failure === 'publication-unknown') { failed = true; unlinkSync(to); symlinkSync(sentinel, to); } };
  const peerId = randomUUID(), body = { id: peerId, name: 'Incoming', code: before.pairing!.code, port: 9, token: 'b'.repeat(64) };
  const response = await fetch(`http://127.0.0.1:${before.port}/v2/pair`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).catch(() => null);
  if (failure === 'published-verified') {
    assert.equal(response?.status, 200); const grant = await response!.json(), stored = JSON.parse(readFileSync(service.file, 'utf8'));
    assert.equal(stored.viewers[0].hash, createHash('sha256').update(grant.token).digest('hex')); assert.equal(stored.peers[0].token, body.token); assert.equal(service.snapshot().pairing, null); assert.ok(service.snapshot().error);
    assert.equal((await fetch(`http://127.0.0.1:${before.port}/v2/status`, { headers: { Authorization: `Bearer ${grant.token}` } })).status, 200);
  } else {
    assert.notEqual(response?.status, 200); assert.equal(service.snapshot().peers.length, 0); assert.equal(service.snapshot().viewers.length, 0);
    if (failure === 'not-published') { assert.deepEqual(readFileSync(service.file), bytes); assert.deepEqual(service.snapshot().pairing, before.pairing); }
    else { assert.equal(service.snapshot().configStatus, 'invalid'); assert.equal(service.snapshot().listening, false); assert.equal(service.snapshot().pairing, null); }
  }
  assert.equal(readFileSync(sentinel, 'utf8'), 'KEEP');
});

for (const invalid of ['no-pending-code', 'expired', 'wrong-code', 'missing-code', 'oversized'] as const) test(`incoming ${invalid} pairing preserves active polling and analytics transports`, async t => {
  const held: { response: ServerResponse; data: ReturnType<typeof localDeviceData> }[] = [];
  const { service, peers } = await loopbackPeers(t, 1, (_index, response, data) => held.push({ response, data }));
  if (invalid !== 'no-pending-code') service.createPairing();
  const before = service.snapshot(), bytes = readFileSync(service.file);
  if (invalid === 'expired') (service as any).pairing.expiresAt = Date.now() - 1;
  const poll = service.poll();
  const analytics = service.fetchAnalytics(peers[0].id, { version: 1, from: 0, to: 1, cursor: null }).then(value => ({ value }), error => ({ error }));
  await until(() => held.length === 2);
  const input = { id: randomUUID(), name: 'Incoming', code: invalid === 'wrong-code' ? 'wrong' : before.pairing?.code ?? 'unused', port: 9, token: 'b'.repeat(64) };
  const body = invalid === 'oversized' ? 'x'.repeat(4097) : JSON.stringify(invalid === 'missing-code' ? { ...input, code: undefined } : input);
  const response = await fetch(`http://127.0.0.1:${before.port}/v2/pair`, { method: 'POST', body });
  assert.equal(response.status, invalid === 'oversized' ? 413 : invalid === 'missing-code' ? 400 : 401); await response.arrayBuffer();
  assert.ok(held.every(item => !item.response.destroyed));
  for (const item of held) item.response.end(JSON.stringify(item.response.req.url?.startsWith('/v3/analytics?')
    ? { version: 1, deviceId: peers[0].id, name: peers[0].name, origin: randomUUID(), collectedAt: Date.now(), partial: false, events: [], next: null }
    : item.data));
  await poll; const result = await analytics;
  assert.ok('value' in result, 'the existing authenticated analytics request must finish');
  assert.equal(service.snapshot().devices.find(device => device.id === peers[0].id)?.online, true);
  assert.deepEqual(readFileSync(service.file), bytes);
});

test('incoming body reservations reject collisions without attempts and recheck expiry after await', async t => {
  const root = temporary(t), state = new Store(root).state, service = deviceService(root, (id, name) => localDeviceData(state, [], id, name), () => {}, true);
  t.after(() => service.close()); await service.configure({ enabled: true, name: 'Owned', address: '127.0.0.1', port: 0 }); service.createPairing();
  const before = service.snapshot(), bytes = readFileSync(service.file), body = JSON.stringify({ id: randomUUID(), name: 'Incoming', code: before.pairing!.code, port: 9, token: 'b'.repeat(64) });
  let resolve!: (status: number) => void, reject!: (error: Error) => void;
  const completed = new Promise<number>((yes, no) => { resolve = yes; reject = no; });
  const req = request({ host: '127.0.0.1', port: before.port, path: '/v2/pair', method: 'POST', headers: { 'Content-Length': Buffer.byteLength(body) } }, res => { res.resume(); res.on('end', () => resolve(res.statusCode!)); });
  req.on('error', reject); t.after(() => req.destroy()); req.write(body.slice(0, 8));
  await until(() => !!(service as any).incomingPair);
  assert.equal((service as any).mutation, undefined);
  const attempts = (service as any).pairing.attempts;
  const collision = await fetch(`http://127.0.0.1:${before.port}/v2/pair`, { method: 'POST', body });
  assert.equal(collision.status, 409); assert.deepEqual(await collision.json(), { error: 'pairing-busy', retryable: true }); assert.equal((service as any).pairing.attempts, attempts);
  t.mock.method(Date, 'now', () => before.pairing!.expiresAt + 1); req.end(body.slice(8)); assert.equal(await completed, 401); t.mock.restoreAll();
  assert.equal((service as any).mutation, undefined); assert.deepEqual(readFileSync(service.file), bytes); service.createPairing(); assert.ok(service.snapshot().pairing);
});

for (const action of ['valid-pair', 'revoke'] as const) test(`${action} still cancels polling and analytics before changing authorization`, async t => {
  const { service, peers, requests, inflight } = await loopbackPeers(t, 1, () => {});
  service.createPairing(); const before = service.snapshot();
  const poll = service.poll(), analytics = assert.rejects(service.fetchAnalytics(peers[0].id, { version: 1, from: 0, to: 1, cursor: null }), /변경|중단/);
  await until(() => requests.length === 2);
  if (action === 'valid-pair') {
    const id = randomUUID(), response = await fetch(`http://127.0.0.1:${before.port}/v2/pair`, { method: 'POST', body: JSON.stringify({ id, name: 'Incoming', code: before.pairing!.code, port: 9, token: 'b'.repeat(64) }) });
    assert.equal(response.status, 200); await response.arrayBuffer(); assert.ok(service.snapshot().viewers.some(viewer => viewer.id === id)); assert.equal(service.snapshot().pairing, null);
  } else { service.revoke(peers[0].id); assert.ok(!service.snapshot().viewers.some(viewer => viewer.id === peers[0].id)); }
  await Promise.all([poll, analytics]); await until(() => inflight() === 0);
  assert.equal((service as any).activePoll, undefined); assert.equal(service.snapshot().devices.find(device => device.id === peers[0].id)?.online, false);
});

for (const action of ['revoke', 'replace-code', 'configure', 'close'] as const) test(`pending incoming pairing cannot authorize after ${action}`, async t => {
  const { service, peers } = await loopbackPeers(t, 1, () => {}); service.createPairing();
  const before = service.snapshot(), id = randomUUID(), body = JSON.stringify({ id, name: 'Incoming', code: before.pairing!.code, port: 9, token: 'b'.repeat(64) });
  let finish!: (status: number | null) => void;
  const completed = new Promise<number | null>(resolve => { finish = resolve; });
  const req = request({ host: '127.0.0.1', port: before.port, path: '/v2/pair', method: 'POST', headers: { 'Content-Length': Buffer.byteLength(body) } }, res => { res.resume(); res.on('end', () => finish(res.statusCode!)); });
  req.on('error', () => finish(null)); t.after(() => req.destroy()); req.write(body.slice(0, 8));
  await until(() => !!(service as any).incomingPair);
  if (action === 'revoke') service.revoke(peers[0].id);
  if (action === 'replace-code') service.createPairing();
  if (action === 'configure') await service.configure({ enabled: true, name: 'Updated', address: before.address, port: before.port });
  if (action === 'close') service.close();
  const bytes = readFileSync(service.file); req.end(body.slice(8));
  assert.equal(await completed, action === 'configure' || action === 'close' ? null : 401);
  await until(() => !(service as any).incomingPair);
  assert.deepEqual(readFileSync(service.file), bytes); assert.ok(!service.snapshot().peers.some(peer => peer.id === id)); assert.ok(!service.snapshot().viewers.some(viewer => viewer.id === id));
});

test('incoming body timeout releases the reservation and preserves the unused code and stored grants', { timeout: 8000 }, async t => {
  const root = temporary(t), state = new Store(root).state, service = deviceService(root, (id, name) => localDeviceData(state, [], id, name), () => {}, true);
  t.after(() => service.close()); await service.configure({ enabled: true, name: 'Owned', address: '127.0.0.1', port: 0 }); service.createPairing();
  const before = service.snapshot(), bytes = readFileSync(service.file);
  const req = request({ host: '127.0.0.1', port: before.port, path: '/v2/pair', method: 'POST', headers: { 'Content-Length': 200 } }, res => res.resume());
  const closed = new Promise<void>(resolve => req.once('error', () => resolve())); t.after(() => req.destroy()); req.write('{'); await closed;
  await until(() => !(service as any).incomingPair);
  assert.equal((service as any).mutation, undefined);
  assert.deepEqual(readFileSync(service.file), bytes); assert.deepEqual(service.snapshot().pairing, before.pairing); assert.deepEqual(service.snapshot().peers, []); assert.deepEqual(service.snapshot().viewers, []);
  service.createPairing(); assert.ok(service.snapshot().pairing); assert.equal(service.snapshot().listening, true);
});

test('receiver enforces exact body byte bounds and retains cached peer data on excess', async t => {
  const root = temporary(t), state = new Store(root).state, peerId = randomUUID(), localId = randomUUID();
  let responseWire = wireAtBytes(localDeviceData(state, [], peerId, 'Remote'), DEVICE_MAX_BODY_BYTES, false, true);
  const server = createHttpServer((_req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(responseWire)); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve)); t.after(() => { server.closeAllConnections(); server.close(); }); const address = server.address() as { port: number };
  writeFileSync(join(root, 'devices.json'), JSON.stringify({ version: 1, id: localId, name: 'Local', enabled: true, address: '127.0.0.1', port: 0,
    peers: [{ id: peerId, name: 'Remote', address: '127.0.0.1', port: address.port, token: 'a'.repeat(64), fetchedAt: null }], viewers: [] }));
  const service = deviceService(root, (id, name) => localDeviceData(state, [], id, name), () => {}, true); t.after(() => service.close()); await service.start(); await service.poll();
  const healthy = service.snapshot().devices.find(d => d.id === peerId)!; assert.equal(healthy.online, true); assert.deepEqual(healthy.data, responseWire);
  responseWire = structuredClone(responseWire); responseWire.accounts.at(-1)!.windows.at(-1)!.label += 'k'; assert.equal(deviceJsonBytes(responseWire), DEVICE_MAX_BODY_BYTES + 1);
  await service.poll(); const failed = service.snapshot().devices.find(d => d.id === peerId)!; assert.equal(failed.online, false); assert.match(failed.error!, /너무 큽니다/); assert.deepEqual(failed.data, healthy.data); assert.equal(failed.fetchedAt, healthy.fetchedAt);
  responseWire.accounts.at(-1)!.windows.at(-1)!.label = ''; await service.poll(); assert.equal(service.snapshot().devices.find(d => d.id === peerId)!.online, true);
});

test('replaced device storage root refuses configure without writing outside the registered directory', async t => {
  const home = temporary(t), root = join(home, 'owned'), foreign = join(home, 'foreign');
  mkdirSync(root); mkdirSync(foreign);
  const state = new Store(root).state, service = deviceService(root, (id, name) => localDeviceData(state, [], id, name), () => {}, true);
  t.after(() => service.close());
  await service.configure({ enabled: false, name: 'Original', address: '', port: 0 });
  const original = readFileSync(join(root, 'devices.json')), before = service.snapshot();
  writeFileSync(join(foreign, 'devices.json'), 'FOREIGN_SENTINEL');
  renameSync(root, root + '-preserved'); symlinkSync(foreign, root);
  await assert.rejects(service.configure({ enabled: false, name: 'Candidate', address: '', port: 0 }), /폴더|설정|변경|저장/);
  assert.equal(readFileSync(join(foreign, 'devices.json'), 'utf8'), 'FOREIGN_SENTINEL');
  assert.deepEqual(readFileSync(join(root + '-preserved', 'devices.json')), original);
  assert.equal(service.snapshot().id, before.id); assert.equal(service.snapshot().name, before.name);
  assert.equal(service.snapshot().enabled, false); assert.equal(service.snapshot().listening, false);
});

test('device target symlinks are rejected before codes or outgoing authorization can change', async t => {
  const root = temporary(t), state = new Store(root).state, service = deviceService(root, (id, name) => localDeviceData(state, [], id, name), () => {}, true);
  t.after(() => service.close()); await service.configure({ enabled: true, name: 'Owned', address: '127.0.0.1', port: 0 }); service.createPairing();
  const before = service.snapshot(), sentinel = join(root, 'sentinel'); writeFileSync(sentinel, 'KEEP'); renameSync(service.file, service.file + '.preserved'); symlinkSync(sentinel, service.file);
  let sends = 0; t.mock.method(service as any, 'send', async () => { sends++; throw new Error('unexpected'); });
  await assert.rejects(service.add('127.0.0.1', 9, 'code'), /저장|보존/); assert.throws(() => service.createPairing());
  assert.equal(sends, 0); assert.equal(readFileSync(sentinel, 'utf8'), 'KEEP'); assert.equal(service.snapshot().id, before.id); assert.equal(service.snapshot().listening, false);
});

test('pairing and polling late replies cannot revive closed or removed connections', async t => {
  const root = temporary(t), state = new Store(root).state, service = deviceService(root, (id, name) => localDeviceData(state, [], id, name), () => {}, true);
  t.after(() => service.close()); await service.configure({ enabled: true, name: 'Owned', address: '127.0.0.1', port: 0 }); service.createPairing();
  let entered!: () => void, release!: () => void;
  const held = new Promise<void>(resolve => { entered = resolve; }), gate = new Promise<void>(resolve => { release = resolve; }); const peerId = randomUUID();
  t.mock.method(service as any, 'send', async () => { entered(); await gate; return { id: peerId, name: 'Late peer', token: 'a'.repeat(64) }; });
  const pending = service.add('127.0.0.1', 9, 'code'); await held;
  await assert.rejects(service.configure({ enabled: false, name: 'Disabled', address: '', port: 0 }), /처리 중/);
  assert.throws(() => service.remove(peerId), /처리 중/); assert.throws(() => service.revoke(peerId), /처리 중/); assert.throws(() => service.createPairing(), /처리 중/);
  const bytes = readFileSync(service.file); service.close(); release(); await assert.rejects(pending, /변경/);
  assert.deepEqual(readFileSync(service.file), bytes); assert.deepEqual(service.snapshot().peers, []); assert.equal(service.snapshot().listening, false);
  t.mock.restoreAll();
  await service.configure({ enabled: true, name: 'Owned', address: '127.0.0.1', port: 0 });
  t.mock.method(service as any, 'send', async () => ({ id: peerId, name: 'Peer', token: 'a'.repeat(64) })); await service.add('127.0.0.1', 9, 'code');
  t.mock.restoreAll();
  let pollEntered!: () => void, pollRelease!: () => void;
  const polling = new Promise<void>(resolve => { pollEntered = resolve; }), pollGate = new Promise<void>(resolve => { pollRelease = resolve; });
  t.mock.method(service as any, 'send', async () => { pollEntered(); await pollGate; return { version: 2, local: localDeviceData(state, [], peerId, 'Late'), relayed: [] }; });
  const pendingPoll = service.poll(); await polling; service.remove(peerId); const removed = readFileSync(service.file); pollRelease(); await pendingPoll;
  assert.deepEqual(service.snapshot().peers, []); assert.deepEqual(service.snapshot().viewers, []); assert.deepEqual(readFileSync(service.file), removed);
});

test('closing during startup settles polling and permits a later configured server to poll', async t => {
  const root = temporary(t), state = new Store(root).state, id = randomUUID();
  writeFileSync(join(root, 'devices.json'), JSON.stringify({ version: 1, id, name: 'Owned', enabled: true, address: '127.0.0.1', port: 0, peers: [], viewers: [] }));
  const service = deviceService(root, (id, name) => localDeviceData(state, [], id, name), () => {}, true); t.after(() => service.close());
  let settled = false; const pending = service.poll().finally(() => { settled = true; }); service.close();
  await new Promise(resolve => setImmediate(resolve)); await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, true); await pending; assert.equal((service as any).polling, false); assert.equal(service.snapshot().listening, false);
  await service.configure({ enabled: true, name: 'Reopened', address: '127.0.0.1', port: 0 }); await service.poll();
  assert.equal(service.snapshot().listening, true); assert.equal((service as any).polling, false); assert.equal(service.snapshot().id, id);
});

test('reciprocal pairing conflicts preserve both codes and allow one-sided retry with durable reciprocal authorization', async t => {
  const root = temporary(t), leftRoot = join(root, 'left'), rightRoot = join(root, 'right');
  const leftState = new Store(leftRoot).state, rightState = new Store(rightRoot).state;
  const left = deviceService(leftRoot, (id, name) => localDeviceData(leftState, [], id, name), () => {}, true);
  const right = deviceService(rightRoot, (id, name) => localDeviceData(rightState, [], id, name), () => {}, true);
  t.after(() => { left.close(); right.close(); });
  await left.configure({ enabled: true, name: 'Left', address: '127.0.0.1', port: 0 });
  await right.configure({ enabled: true, name: 'Right', address: '127.0.0.1', port: 0 });
  left.createPairing(); right.createPairing();
  const l = left.snapshot(), r = right.snapshot(), leftBytes = readFileSync(left.file), rightBytes = readFileSync(right.file);
  // Hold both HTTP completions until both servers have handled the requests.
  // This makes the mutation overlap deterministic without replacing transport.
  const originals = [left, right].map(service => (service as any).send.bind(service));
  for (let attempt = 0; attempt < 12; attempt++) {
    let arrived = 0, release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    for (const [index, service] of [left, right].entries()) t.mock.method(service as any, 'send', async (...args: any[]) => {
      try { return await originals[index](...args); }
      finally { if (++arrived === 2) release(); await barrier; }
    });
    const results = await Promise.allSettled([left.add('127.0.0.1', r.port, r.pairing!.code), right.add('127.0.0.1', l.port, l.pairing!.code)]);
    assert.deepEqual(results.map(result => result.status), ['rejected', 'rejected']);
    for (const result of results) if (result.status === 'rejected') assert.match(result.reason.message, /처리 중|동시에|재시도/);
    assert.deepEqual(left.snapshot().pairing, l.pairing); assert.deepEqual(right.snapshot().pairing, r.pairing);
    assert.deepEqual(readFileSync(left.file), leftBytes); assert.deepEqual(readFileSync(right.file), rightBytes);
  }
  t.mock.restoreAll();
  await left.add('127.0.0.1', r.port, r.pairing!.code); await right.poll();
  assert.equal(left.snapshot().devices.find(d => d.id === r.id)?.online, true);
  assert.equal(right.snapshot().devices.find(d => d.id === l.id)?.online, true);
  const storedL = JSON.parse(readFileSync(left.file, 'utf8')), storedR = JSON.parse(readFileSync(right.file, 'utf8'));
  assert.equal(storedR.viewers[0].hash, createHash('sha256').update(storedL.peers[0].token).digest('hex'));
  assert.equal(storedL.viewers[0].hash, createHash('sha256').update(storedR.peers[0].token).digest('hex'));
  left.close(); right.close();
  const resumedLeft = deviceService(leftRoot, (id, name) => localDeviceData(leftState, [], id, name), () => {}, true);
  const resumedRight = deviceService(rightRoot, (id, name) => localDeviceData(rightState, [], id, name), () => {}, true);
  t.after(() => { resumedLeft.close(); resumedRight.close(); });
  await resumedLeft.start(); await resumedRight.start(); await resumedLeft.poll(); await resumedRight.poll();
  assert.equal(resumedLeft.snapshot().id, l.id); assert.equal(resumedRight.snapshot().id, r.id);
  assert.equal(resumedLeft.snapshot().devices.find(d => d.id === r.id)?.online, true);
  assert.equal(resumedRight.snapshot().devices.find(d => d.id === l.id)?.online, true);
});

test('oversized structurally valid exports return a bounded error and recover with unchanged identity and grants', async t => {
  const root = temporary(t), state = new Store(root).state;
  let large = false;
  const data = (id: string, name: string) => {
    const wire = localDeviceData(state, [], id, name);
    if (large) wire.accounts = Array.from({ length: 500 }, (_, i) => ({ id: String(i), provider: 'codex' as const, name: 'Owned', email: null, identity: null, auth: 'connected' as const, selected: false, usageAt: Date.now(),
      windows: Array.from({ length: 32 }, () => ({ key: 'k'.repeat(256), label: 'l'.repeat(256), usedPercent: 10, resetsAt: null })) }));
    return wire;
  };
  const service = deviceService(root, data, () => {}, true); t.after(() => service.close());
  await service.configure({ enabled: true, name: 'Bounded', address: '127.0.0.1', port: 0 });
  service.createPairing();
  const token = 'a'.repeat(64), peerId = randomUUID(), before = service.snapshot();
  const response = await fetch(`http://127.0.0.1:${before.port}/v2/pair`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: peerId, name: 'Viewer', code: before.pairing!.code, port: 9, token }) });
  assert.equal(response.status, 200); const grant = (await response.json()).token;
  const saved = readFileSync(service.file), healthy = service.snapshot();
  large = true; assert.ok(Buffer.byteLength(JSON.stringify(deviceWireSchema.parse(data(before.id, before.name)))) > 2 * 1024 * 1024);
  assert.equal(service.snapshot().devices[0].online, false);
  for (const version of [1, 2]) {
    const reply = await fetch(`http://127.0.0.1:${before.port}/v${version}/status`, { headers: { Authorization: `Bearer ${grant}` } });
    assert.equal(reply.status, 503); assert.ok(Buffer.byteLength(await reply.text()) < 1024);
  }
  assert.deepEqual(readFileSync(service.file), saved);
  large = false; const recovered = service.snapshot(); assert.equal(recovered.id, healthy.id); assert.deepEqual(recovered.viewers, healthy.viewers); assert.equal(recovered.devices[0].online, true);
  assert.equal((await fetch(`http://127.0.0.1:${before.port}/v2/status`, { headers: { Authorization: `Bearer ${grant}` } })).status, 200);
});

test('export limits isolate local view and authenticated HTTP while retaining healthy remote data and recovering without re-pairing', async t => {
  const root = temporary(t), state = new Store(root).state, a = account(root); state.accounts.push(a);
  a.usage = { ...a.usage, source: 'claude', updatedAt: Date.now(), windows: [{ key: 'five_hour', label: 'window', usedPercent: 10, resetsAt: null }] };
  const peerId = randomUUID(), id = randomUUID(), viewerId = randomUUID(), token = 'a'.repeat(64);
  const peerData = localDeviceData(state, [], peerId, 'Healthy peer');
  writeFileSync(join(root, 'devices.json'), JSON.stringify({ version: 1, id, name: 'Owned local', enabled: true, address: '127.0.0.1', port: 0,
    peers: [{ id: peerId, name: peerData.name, address: '127.0.0.1', port: 9, token: 'b'.repeat(64), fetchedAt: Date.now(), data: peerData }],
    viewers: [{ id: viewerId, name: 'Viewer', hash: createHash('sha256').update(token).digest('hex'), createdAt: Date.now(), group: true }] }));
  let external: Parameters<typeof localDeviceData>[1] = [];
  const service = deviceService(root, (id, name) => localDeviceData(state, external, id, name), () => {}, true); t.after(() => service.close());
  await service.start(); const before = service.snapshot(), base = structuredClone(a);
  const checks = [
    (over: boolean) => { a.usage.windows = Array.from({ length: over ? 33 : 32 }, (_, i) => ({ key: `window-${i}`, label: 'window', usedPercent: 10, resetsAt: null })); },
    (over: boolean) => { a.usage.windows[0].key = 'k'.repeat(over ? 257 : 256); },
    (over: boolean) => { a.usage.windows[0].label = 'l'.repeat(over ? 257 : 256); },
    (over: boolean) => { a.identity = 'i'.repeat(over ? 257 : 256); },
    (over: boolean) => { state.accounts = Array.from({ length: over ? 501 : 500 }, (_, i) => ({ ...a, id: String(i) })); },
    (over: boolean) => { external = Array.from({ length: over ? 1001 : 1000 }, (_, i) => ({ id: String(i), accountId: a.id, provider: a.provider, name: a.name, email: a.email, identity: a.identity, project: 'synthetic', startedAt: Date.now(), state: 'running' })); },
    (over: boolean) => { external = Array.from({ length: over ? 500 : 499 }, (_, i) => ({ id: String(i), accountId: String(i), provider: a.provider, name: a.name, email: `launch-${i}`, identity: null, project: 'synthetic', startedAt: Date.now(), state: 'running' })); },
  ];
  for (const change of checks) {
    Object.assign(a, structuredClone(base)); state.accounts = [a]; external = [];
    change(false); assert.equal(service.snapshot().devices[0].online, true);
    change(true); const failed = service.snapshot();
    assert.equal(failed.configStatus, 'ready'); assert.equal(failed.id, before.id); assert.deepEqual(failed.peers, before.peers); assert.deepEqual(failed.viewers, before.viewers);
    assert.equal(failed.devices[0].online, false); assert.equal(failed.devices[0].data, undefined); assert.equal(failed.devices[0].fetchedAt, null); assert.ok(failed.devices[0].error);
    assert.deepEqual(failed.devices[1].data, peerData);
    for (const route of ['/v1/status', '/v2/status']) {
      const response = await fetch(`http://127.0.0.1:${before.port}${route}`, { headers: { Authorization: `Bearer ${token}` } });
      assert.equal(response.status, 503); const body = await response.text(); assert.ok(!body.includes('kkkk')); assert.ok(!body.includes(token));
    }
    change(false); const recovered = service.snapshot(); assert.equal(recovered.devices[0].online, true); assert.equal(recovered.devices[0].error, undefined); assert.equal(recovered.error, undefined);
  }
});

for (const [kind, bytes] of [['unsupported version', '{"version":999,"preserve":"owned sentinel"}'], ['malformed JSON', '{"broken":']]) {
  test(kind + ' in device config refuses every mutation and stays preserved until restart after repair', async t => {
    const root = temporary(t), state = new Store(root).state, file = join(root, 'devices.json');
    writeFileSync(file, bytes, { mode: 0o640 }); const mode = statSync(file).mode;
    let reads = 0, requests = 0;
    const service = deviceService(root, (id, name) => { reads++; return localDeviceData(state, [], id, name); }, () => {}, true);
    t.after(() => service.close());
    t.mock.method(service as any, 'send', async () => { requests++; throw new Error('unexpected request'); });
    await assert.rejects(service.configure({ enabled: false, name: 'Overwrite', address: '', port: 0 }), /설정/);
    await assert.rejects(service.configure({ enabled: true, name: 'Overwrite', address: '127.0.0.1', port: 0 }), /설정/);
    assert.throws(() => service.createPairing(), /설정/);
    await assert.rejects(service.add('127.0.0.1', 9, 'owned code'), /설정/);
    assert.throws(() => service.remove(randomUUID()), /설정/); assert.throws(() => service.revoke(randomUUID()), /설정/);
    await service.start(); await service.poll(); service.close();
    const snapshot = service.snapshot();
    assert.equal(snapshot.configStatus, 'invalid'); assert.equal(snapshot.enabled, false); assert.equal(snapshot.listening, false); assert.equal(snapshot.pairing, null);
    assert.equal(reads, 0); assert.equal(requests, 0); assert.equal(readFileSync(file, 'utf8'), bytes); assert.equal(statSync(file).mode, mode);
    assert.ok(!JSON.stringify(snapshot).includes('owned sentinel'));
    const token = 'a'.repeat(64), id = randomUUID(), viewer = { id: randomUUID(), name: 'Owned viewer', hash: createHash('sha256').update(token).digest('hex'), createdAt: Date.now() };
    const peer = { id: randomUUID(), name: 'Preserved peer', address: '127.0.0.1', port: 9, token: 'b'.repeat(64), fetchedAt: null };
    writeFileSync(file, JSON.stringify({ version: 1, id, name: 'Restored', enabled: false, address: '', port: 48171, peers: [peer], viewers: [viewer] }));
    await assert.rejects(service.configure({ enabled: false, name: 'Still blocked', address: '', port: 0 }), /설정/);
    const restored = deviceService(root, (id, name) => localDeviceData(state, [], id, name), () => {}, true); t.after(() => restored.close());
    assert.equal(restored.snapshot().configStatus, 'ready'); assert.equal(restored.snapshot().id, id); assert.equal(restored.snapshot().viewers[0].id, viewer.id);
    assert.equal(restored.snapshot().peers[0].id, peer.id);
    await restored.configure({ enabled: true, name: 'Restored', address: '127.0.0.1', port: 0 });
    const response = await fetch('http://127.0.0.1:' + restored.snapshot().port + '/v1/status', { headers: { Authorization: 'Bearer ' + token } });
    assert.equal(response.status, 200);
    assert.ok(!JSON.stringify(restored.snapshot()).includes(token));
  });
}

test('device transport pairs once, persists private grants, exports only metadata, revokes and goes offline', async t => {
  const root = temporary(t), leftDir = join(root, 'left'), rightDir = join(root, 'right');
  const leftState = new Store(leftDir).state, rightState = new Store(rightDir).state;
  const a = account(root, { identity: 'actual-provider-id', email: 'user@example.test', authError: 'PRIVATE_TOKEN', browserProfile: 'PRIVATE_PROFILE' });
  a.pendingRedemption = { idempotencyKey: 'PRIVATE_KEY' }; rightState.accounts.push(a);
  a.manualCredits = [{ id: 'PRIVATE_COUPON_ID', title: 'PRIVATE_COUPON_TITLE', source: 'manual', status: 'available', expiresAt: null }];
  const b = account(root, { identity: a.identity, email: a.email, name: 'Other profile' }); leftState.accounts.push(b);
  let left = deviceService(leftDir, (id, name) => localDeviceData(leftState, [], id, name), () => {}, true);
  const right = deviceService(rightDir, (id, name) => localDeviceData(rightState, [], id, name), () => {}, true);
  t.after(() => { left.close(); right.close(); });
  assert.equal(left.snapshot().enabled, false); assert.equal(left.snapshot().listening, false);
  await left.configure({ enabled: true, name: 'Mac', address: '127.0.0.1', port: 0 });
  await right.configure({ enabled: true, name: 'Linux', address: '127.0.0.1', port: 0 });
  const port = right.snapshot().port, url = `http://127.0.0.1:${port}`;
  assert.equal((await fetch(`${url}/v1/status`)).status, 401);
  right.createPairing(); const code = right.snapshot().pairing!.code;
  await assert.rejects(left.add('127.0.0.1', port, 'wrong'), /연결 코드/);
  await assert.rejects(left.add('192.168.1.1', port, code), /Tailscale IP/);
  assert.equal((await fetch(`${url}/v1/pair`, { method: 'POST', headers: { Origin: 'https://example.test' }, body: '{}' })).status, 403);
  await left.add('127.0.0.1', port, code);
  const view = left.snapshot().devices.find(d => !d.local)!;
  assert.equal(view.online, true); assert.equal(view.data?.accounts[0].email, a.email);
  assert.deepEqual(view.data?.accounts[0].resetCredits, { serverCount: 0, manualCount: 1 });
  assert.equal(right.snapshot().pairing, null);
  assert.equal(right.snapshot().viewers[0].name, 'Mac');
  assert.equal(groupDeviceAccounts(left.snapshot().devices).length, 1);
  assert.equal(groupDeviceAccounts(left.snapshot().devices)[0].members.length, 2);
  await assert.rejects(left.add('127.0.0.1', port, code), /연결 코드/);
  const wire = JSON.stringify(view.data), renderer = JSON.stringify(left.snapshot());
  for (const secret of ['PRIVATE_TOKEN', 'PRIVATE_PROFILE', 'PRIVATE_KEY', 'PRIVATE_COUPON_ID', 'PRIVATE_COUPON_TITLE', a.directory, 'browserProfile', 'pendingRedemption', 'transcript']) assert.ok(!wire.includes(secret));
  const stored = JSON.parse(readFileSync(join(leftDir, 'devices.json'), 'utf8'));
  for (const version of [1, 2]) {
    const response = await fetch(`${url}/v${version}/status`, { headers: { Authorization: `Bearer ${stored.peers[0].token}` } });
    assert.equal(response.status, 200);
    const legacy = await response.json();
    assert.ok(!JSON.stringify(legacy).includes('resetCredits'), 'old strict clients keep their existing status payload');
  }
  assert.ok(!renderer.includes(stored.peers[0].token)); assert.equal(statSync(join(leftDir, 'devices.json')).mode & 0o777, 0o600);
  assert.ok(!readFileSync(join(rightDir, 'devices.json'), 'utf8').includes(stored.peers[0].token));
  // Restart retains device ID and authorization, but does not present cached process state as live.
  const id = left.snapshot().id; left.close();
  left = deviceService(leftDir, (id, name) => localDeviceData(leftState, [], id, name), () => {}, true);
  assert.equal(left.snapshot().id, id); assert.equal(left.snapshot().devices[1].online, false);
  await left.poll(); assert.equal(left.snapshot().devices[1].online, true);
  right.revoke(id); await left.poll();
  assert.equal(left.snapshot().devices[1].online, false); assert.match(left.snapshot().devices[1].error!, /권한/);
  assert.equal(left.snapshot().devices[1].data?.accounts[0].email, a.email);
  right.createPairing(); await left.add('127.0.0.1', port, right.snapshot().pairing!.code);
  right.close(); await left.poll(); assert.equal(left.snapshot().devices[1].online, false);
  left.remove(right.snapshot().id); assert.equal(left.snapshot().devices.length, 1);
  await left.configure({ enabled: false, name: 'Mac', address: '127.0.0.1', port: left.snapshot().port });
  assert.equal(left.snapshot().listening, false); assert.deepEqual(left.snapshot().devices, []);
});

test('device credit export counts only available coupons and valid server readback without exporting coupon details', t => {
  const root = temporary(t), state = new Store(root).state, now = Date.now();
  const codex = account(root, { provider: 'codex' }), claude = account(root, { provider: 'claude' });
  codex.usage.updatedAt = now; codex.usage.resetCount = 3;
  codex.usage.credits = [{ id: 'PRIVATE_SERVER_ID', title: 'PRIVATE_SERVER_TITLE', source: 'server', status: 'available', expiresAt: null }];
  codex.manualCredits = [
    { id: 'PRIVATE_MANUAL_ID', title: 'PRIVATE_MANUAL_TITLE', source: 'manual', status: 'available', expiresAt: null },
    { id: 'expired', title: '', source: 'manual', status: 'available', expiresAt: now - 1 },
    { id: 'used', title: '', source: 'manual', status: 'used', expiresAt: null },
  ];
  claude.manualCredits = [{ id: 'c', title: '', source: 'manual', status: 'available', expiresAt: now + 3600000 }];
  state.accounts.push(codex, claude);
  const read = () => localDeviceData(state, [], randomUUID(), 'Mac');
  let wire = read();
  assert.deepEqual(wire.accounts.map(a => a.resetCredits), [{ serverCount: 3, manualCount: 1 }, { serverCount: 0, manualCount: 1 }]);
  for (const secret of ['PRIVATE_SERVER_ID', 'PRIVATE_SERVER_TITLE', 'PRIVATE_MANUAL_ID', 'PRIVATE_MANUAL_TITLE']) assert.ok(!JSON.stringify(wire).includes(secret));
  codex.usage.error = 'HTTP 429';
  assert.deepEqual(read().accounts[0].resetCredits, { serverCount: null, manualCount: 1 });
  delete codex.usage.error; codex.usage.updatedAt = now - 7 * 60_000;
  assert.equal(read().accounts[0].resetCredits?.serverCount, null);
  codex.usage.updatedAt = now; codex.usage.resetCount = -1;
  assert.equal(read().accounts[0].resetCredits?.serverCount, null);
  codex.usage.resetCount = 0;
  assert.equal(read().accounts[0].resetCredits?.serverCount, 0);
  wire = read(); delete wire.accounts[0].resetCredits;
  assert.equal(deviceWireSchema.parse(wire).accounts[0].resetCredits, undefined);
  assert.throws(() => deviceAccountSchema.parse({ ...wire.accounts[0], resetCredits: { serverCount: 1.5, manualCount: 0 } }));
  assert.throws(() => deviceAccountSchema.parse({ ...wire.accounts[0], resetCredits: { serverCount: 1, manualCount: 0, code: 'secret' } }));
});

test('network boundaries, strict wire schema and IPC reject unapproved targets and content', async t => {
  const root = temporary(t), state = new Store(root).state;
  const service = deviceService(root, (id, name) => localDeviceData(state, [], id, name), () => {}); t.after(() => service.close());
  for (const address of ['127.0.0.1', '0.0.0.0', 'example.com', '100.63.1.1', '100.128.0.1', '::1', '169.254.169.254']) {
    assert.equal(tailscaleAddress(address), false); await assert.rejects(service.configure({ enabled: true, address, port: 48171, name: 'Bad' }));
  }
  for (const address of ['100.64.0.1', '100.127.255.254', 'fd7a:115c:a1e0::1']) assert.equal(tailscaleAddress(address), true);
  assert.throws(() => deviceWireSchema.parse({ ...localDeviceData(state, [], randomUUID(), 'Mac'), credentials: 'secret' }));
  assert.throws(() => commandSchema.parse({ type: 'devices.add', address: '100.64.1.1', port: 80, code: 'x' }));
  assert.throws(() => commandSchema.parse({ type: 'devices.configure', name: 'x', enabled: true, address: '100.64.1.1', port: 48171, token: 'secret' }));
});

test('pairing attempts are bounded and a different device cannot replace a pinned peer', async t => {
  const root = temporary(t), state = new Store(root).state; let substituted = false;
  const left = deviceService(join(root, 'a'), (id, name) => localDeviceData(state, [], id, name), () => {}, true);
  let shown: DevicesSnapshot | undefined;
  const right = deviceService(join(root, 'b'), (id, name) => localDeviceData(state, [], substituted ? randomUUID() : id, substituted ? 'Untrusted rename' : name), () => { shown = right.snapshot(); }, true);
  t.after(() => { left.close(); right.close(); });
  for (const service of [left, right]) await service.configure({ enabled: true, name: 'Peer', address: '127.0.0.1', port: 0 });
  right.createPairing(); const port = right.snapshot().port, code = right.snapshot().pairing!.code;
  for (let i = 0; i < 9; i++) await assert.rejects(left.add('127.0.0.1', port, 'wrong'), /연결 코드가 만료되었거나/);
  assert.equal(shown!.pairing!.code, code); assert.equal(shown!.pairingBlocked, undefined);
  await assert.rejects(left.add('127.0.0.1', port, 'wrong'), /연결 코드가 만료되었거나/);
  assert.equal(shown!.pairing, null, 'the window hears that the code is gone'); assert.equal(shown!.pairingBlocked, true);
  await assert.rejects(left.add('127.0.0.1', port, code), /연결 시도가 많/);
  assert.equal(left.snapshot().pendingPair, undefined);
  right.createPairing(); assert.equal(right.snapshot().pairingBlocked, undefined);
  for (let i = 0; i < 9; i++) await assert.rejects(left.add('127.0.0.1', port, 'wrong'));
  await left.add('127.0.0.1', port, right.snapshot().pairing!.code);
  const pinned = left.snapshot().devices[1].data!.id, peers = left.snapshot().peers, viewers = left.snapshot().viewers;
  substituted = true; await left.poll();
  assert.equal(left.snapshot().devices[1].online, false); assert.match(left.snapshot().devices[1].error!, /기기 ID/);
  assert.equal(left.snapshot().devices[1].data!.id, pinned);
  assert.deepEqual(left.snapshot().peers, peers); assert.deepEqual(left.snapshot().viewers, viewers);
});

test('external process identity and initial account survive selection changes, exit and PID reuse are safe', async t => {
  const root = temporary(t), dataDirectory = join(root, '.swapdesk'), store = new Store(dataDirectory);
  writeFileSync(join(dataDirectory, 'devices.json'), JSON.stringify({ enabled: true }));
  const first = account(root, { identity: 'first-id', email: 'first@example.test' }), second = account(root, { identity: 'second-id', email: 'second@example.test' });
  store.state.accounts.push(first, second); store.state.active.claude = first.id;
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  await once(child, 'spawn');
  recordExternalLaunch(dataDirectory, first, ['PRIVATE_PROMPT'], join(root, 'project alpha'), child.pid);
  store.state.active.claude = second.id;
  const tracker = new ExternalSessions(join(dataDirectory, 'external-sessions')); await tracker.poll();
  assert.equal(tracker.work.length, 1); assert.equal(tracker.work[0].state, 'running'); assert.equal(tracker.work[0].project, 'project alpha');
  let wire = localDeviceData(store.state, tracker.work, randomUUID(), 'Mac');
  assert.equal(wire.accounts.find(a => a.id === first.id)?.selected, false); assert.equal(wire.work[0].email, first.email);
  assert.ok(!JSON.stringify(wire).includes('PRIVATE_PROMPT')); assert.ok(!JSON.stringify(wire).includes(root));
  store.state.accounts = [second];
  wire = localDeviceData(store.state, tracker.work, randomUUID(), 'Mac');
  assert.equal(wire.accounts.find(a => a.email === first.email)?.selected, false);
  assert.equal(groupDeviceAccounts([{ id: wire.id, name: wire.name, local: true, online: true, fetchedAt: Date.now(), data: wire }]).find(g => g.account.email === first.email)?.members[0].work.length, 1);
  const recordFile = join(dataDirectory, 'external-sessions', readdirSync(join(dataDirectory, 'external-sessions'))[0]);
  const record = JSON.parse(readFileSync(recordFile, 'utf8')); record.birth = 'another process birth'; writeFileSync(recordFile, JSON.stringify(record));
  await tracker.poll(); assert.equal(tracker.work.length, 0); assert.equal(child.exitCode, null);
  recordExternalLaunch(dataDirectory, first, [], root, child.pid); child.kill(); await once(child, 'exit'); await tracker.poll(); assert.equal(tracker.work.length, 0);
  assert.equal(launchProject('/projects/a', 'codex', ['--cd', '../b']), 'b');
  assert.equal(launchProject('/projects/a', 'codex', ['--', '--cd', '../b']), 'a');
});

test('external Codex project detection follows shared option values and the literal delimiter', () => {
  const cwd = '/owned/projects/alpha';
  for (const args of [['-C', '../beta'], ['-C../beta'], ['-C=../beta'], ['--cd', '../beta'], ['--cd=../beta']]) assert.equal(launchProject(cwd, 'codex', args), 'beta');
  for (const args of [['--model', '--cd', '../beta'], ['-c', '--cd', '../beta'], ['--config', '-C../beta'], ['--', '-C../beta'], ['--', '--cd=../beta'], ['prompt says --cd=../beta']]) assert.equal(launchProject(cwd, 'codex', args), 'alpha');
  assert.equal(launchProject(cwd, 'codex', ['--model=--cd', '-C../beta']), 'beta');
  assert.equal(launchProject(cwd, 'codex', ['-C../beta', '--cd=../gamma']), 'gamma');
  assert.equal(launchProject(cwd, 'claude', ['-C../beta', '--cd=../gamma']), 'alpha');
});

for (const mode of ['record-fifo', 'config-fifo'] as const) test(`external observation ${mode} refuses promptly in an actual subprocess`, t => {
  const root = temporary(t), store = new Store(root), profile = account(root), directory = join(root, 'external-sessions'); mkdirSync(directory);
  const path = mode === 'record-fifo' ? join(directory, `${randomUUID()}.json`) : join(root, 'devices.json');
  execFileSync('/usr/bin/mkfifo', [path]);
  const source = mode === 'record-fifo'
    ? `const tracker = new ExternalSessions(${JSON.stringify(directory)}); await tracker.poll(); console.log(JSON.stringify({ incomplete: tracker.incomplete, work: tracker.work }));`
    : `try { recordExternalLaunch(${JSON.stringify(root)}, ${JSON.stringify(profile)}, [], ${JSON.stringify(root)}); console.log('unexpected record'); } catch { console.log('refused config'); }`;
  const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', `import { ExternalSessions, recordExternalLaunch } from ${JSON.stringify(join(process.cwd(), 'electron/external-sessions.ts'))}; ${source}`], { encoding: 'utf8', timeout: 3000, killSignal: 'SIGKILL' });
  assert.equal(result.error, undefined); assert.equal(result.status, 0);
  if (mode === 'record-fifo') assert.deepEqual(JSON.parse(result.stdout), { incomplete: true, work: [] }); else assert.match(result.stdout, /refused config/);
  assert.equal(statSync(path).isFIFO(), true); assert.equal(store.state.accounts.length, 0);
});

test('external config reads preserve legacy caches while refusing oversized or redirected tracking state', t => {
  const root = temporary(t), profile = account(root), directory = join(root, 'data'); mkdirSync(directory);
  const file = join(directory, 'devices.json'); writeFileSync(file, JSON.stringify({ enabled: true }) + ' '.repeat(3 * 1024 * 1024));
  recordExternalLaunch(directory, profile, [], root);
  assert.equal(readdirSync(join(directory, 'external-sessions')).filter(file => file.endsWith('.json')).length, 1);
  assert.equal(statSync(join(directory, 'external-sessions', readdirSync(join(directory, 'external-sessions'))[0])).mode & 0o777, 0o600);
  truncateSync(file, 128 * 1024 * 1024 + 1);
  assert.throws(() => recordExternalLaunch(directory, profile, [], root), /변경|상태/);
  assert.equal(readdirSync(join(directory, 'external-sessions')).length, 1);
  unlinkSync(file); const foreign = join(root, 'foreign.json'); writeFileSync(foreign, '{"enabled":true}'); symlinkSync(foreign, file);
  assert.throws(() => recordExternalLaunch(directory, profile, [], root)); assert.equal(readFileSync(foreign, 'utf8'), '{"enabled":true}');
  unlinkSync(file); writeFileSync(file, '{"enabled":true}');
  const owned = join(directory, 'external-sessions'); renameSync(owned, owned + '.preserved');
  const foreignRoot = join(root, 'foreign-records'); mkdirSync(foreignRoot); writeFileSync(join(foreignRoot, 'sentinel'), 'KEEP'); symlinkSync(foreignRoot, owned);
  assert.throws(() => recordExternalLaunch(directory, profile, [], root)); assert.deepEqual(readdirSync(foreignRoot), ['sentinel']);
});

test('external observation refuses a redirected requested storage parent without creating or deleting foreign entries', async t => {
  const root = temporary(t), profile = account(root), directory = join(root, 'data'), foreign = join(root, 'foreign');
  mkdirSync(directory); mkdirSync(foreign); writeFileSync(join(foreign, 'devices.json'), '{"enabled":true}');
  renameSync(directory, directory + '.preserved'); symlinkSync(foreign, directory);
  assert.throws(() => recordExternalLaunch(directory, profile, [], root));
  const tracker = new ExternalSessions(join(directory, 'external-sessions')); await tracker.poll();
  assert.equal(tracker.incomplete, true); assert.deepEqual(tracker.work, []);
  assert.deepEqual(readdirSync(foreign), ['devices.json']); assert.equal(readFileSync(join(foreign, 'devices.json'), 'utf8'), '{"enabled":true}');
});

for (const failure of ['fifo', 'link', 'oversized', 'invalid-utf8', 'malformed'] as const) test(`external record ${failure} preserves the verified observation as unknown and keeps the entry`, async t => {
  const fixture = trackedLaunch(t), tracker = new ExternalSessions(fixture.directory); await tracker.poll(); assert.equal(tracker.work[0].state, 'running');
  const original = tracker.work[0], sentinel = join(fixture.root, 'sentinel'); writeFileSync(sentinel, fixture.bytes);
  if (failure === 'fifo' || failure === 'link') unlinkSync(fixture.file);
  if (failure === 'fifo') execFileSync('/usr/bin/mkfifo', [fixture.file]);
  if (failure === 'link') symlinkSync(sentinel, fixture.file);
  if (failure === 'oversized') writeFileSync(fixture.file, Buffer.concat([fixture.bytes, Buffer.alloc(16 * 1024 + 1 - fixture.bytes.length, 0x20)]));
  if (failure === 'invalid-utf8') writeFileSync(fixture.file, Buffer.from([0xff, 0xfe]));
  if (failure === 'malformed') writeFileSync(fixture.file, '{');
  await tracker.poll(); assert.equal(tracker.incomplete, true); assert.deepEqual(tracker.work, [{ ...original, state: 'unknown' }]);
  assert.deepEqual(readFileSync(sentinel), fixture.bytes);
  if (failure === 'fifo') assert.equal(statSync(fixture.file).isFIFO(), true); else if (failure === 'link') assert.deepEqual(readFileSync(fixture.file), fixture.bytes); else assert.ok(statSync(fixture.file).isFile());
  if (failure === 'fifo' || failure === 'link') unlinkSync(fixture.file);
  writeFileSync(fixture.file, fixture.bytes); await tracker.poll(); assert.equal(tracker.incomplete, false); assert.deepEqual(tracker.work, [original]);
});

for (const replacement of ['inode', 'bytes', 'root', 'parent'] as const) test(`external ${replacement} replacement during process readback cannot delete the foreign record or report it live`, async t => {
  const fixture = trackedLaunch(t), tracker = new ExternalSessions(fixture.directory); await tracker.poll(); const original = tracker.work[0];
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(yes => { entered = yes; }), gate = new Promise<void>(yes => { release = yes; });
  t.mock.method(tracker as any, 'processes', async () => { entered(); await gate; return ''; });
  const pending = tracker.poll(); await started;
  const foreign = JSON.stringify({ ...JSON.parse(fixture.bytes.toString()), name: 'Foreign replacement', birth: 'different birth' });
  const target = fixture.file; let preserved: string | undefined;
  if (replacement === 'inode') { preserved = fixture.file + '.preserved'; renameSync(fixture.file, preserved); }
  if (replacement === 'root') { preserved = fixture.directory + '.preserved'; renameSync(fixture.directory, preserved); mkdirSync(fixture.directory); }
  if (replacement === 'parent') {
    preserved = fixture.root + '.preserved'; renameSync(fixture.root, preserved); t.after(() => rmSync(preserved!, { recursive: true, force: true }));
    mkdirSync(fixture.root); mkdirSync(fixture.directory);
  }
  writeFileSync(target, foreign); release(); await pending;
  assert.equal(readFileSync(target, 'utf8'), foreign); assert.equal(tracker.incomplete, true); assert.deepEqual(tracker.work, [{ ...original, state: 'unknown' }]);
  if (replacement === 'inode') assert.deepEqual(readFileSync(preserved!), fixture.bytes);
  if (replacement === 'root') assert.deepEqual(readFileSync(join(preserved!, fixture.file.split('/').at(-1)!)), fixture.bytes);
  if (replacement === 'parent') assert.deepEqual(readFileSync(join(preserved!, 'external-sessions', fixture.file.split('/').at(-1)!)), fixture.bytes);
});

test('failed process readback and cleanup retain unknown metadata without deleting records', async t => {
  const fixture = trackedLaunch(t), tracker = new ExternalSessions(fixture.directory); await tracker.poll(); const original = tracker.work[0];
  t.mock.method(tracker as any, 'processes', async () => { throw new Error('controlled ps error'); });
  await tracker.poll(); assert.deepEqual(tracker.work, [{ ...original, state: 'unknown' }]); assert.equal(tracker.incomplete, true); assert.deepEqual(readFileSync(fixture.file), fixture.bytes);
  t.mock.restoreAll(); t.mock.method(tracker as any, 'processes', async () => '');
  t.mock.method((tracker as any).owner, 'remove', () => { throw new Error('controlled cleanup permission error'); });
  await tracker.poll(); assert.deepEqual(tracker.work, [{ ...original, state: 'unknown' }]); assert.equal(tracker.incomplete, true); assert.deepEqual(readFileSync(fixture.file), fixture.bytes);
});

test('scope shutdown cancels only owned process inspection and prevents later batches or record cleanup', async t => {
  const fixture = trackedLaunch(t), first = JSON.parse(fixture.bytes.toString());
  for (let i = 0; i < 100; i++) { const record = { ...first, id: randomUUID() }; writeFileSync(join(fixture.directory, `${record.id}.json`), JSON.stringify(record)); }
  const scope = new ChildScope(), tracker = new ExternalSessions(fixture.directory, { scope }), originalSpawn = scope.spawn.bind(scope);
  t.after(() => scope.shutdown());
  let inspections = 0;
  t.mock.method(scope, 'spawn', (command: string, args: string[], options: any) => {
    assert.equal(command, '/bin/ps'); assert.equal(args[0], '-p'); inspections++;
    return originalSpawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], options);
  });
  const before = readFileSync(fixture.file), pending = tracker.poll(); await until(() => scope.size === 1);
  scope.beginClosing(); await scope.shutdown(); await pending;
  assert.equal(inspections, 1); assert.equal(scope.size, 0); assert.equal(tracker.work.length, 101);
  assert.ok(tracker.work.every(item => item.state === 'unknown')); assert.equal(tracker.incomplete, true);
  assert.deepEqual(readFileSync(fixture.file), before); assert.equal(readdirSync(fixture.directory).length, 101);
  await tracker.poll(); assert.equal(inspections, 1); assert.ok(tracker.work.every(item => item.state === 'unknown'));
  assert.equal(processBirth(first.pid), first.birth);
});

test('grouping uses provider identity and latest quota, retains ambiguity and ignores future clock skew', () => {
  const now = Date.now(), mk = (name: string, identity: string | null, used: number, at: number): DeviceView => {
    const id = randomUUID(); return { id, name, local: false, online: true, fetchedAt: now, data: { version: 1, id, name, at: now, work: [], accounts: [{ id: randomUUID(), provider: 'codex', name, email: 'same@example.test', identity, auth: 'connected', selected: true, usageAt: at, usageStatus: 'ready', windows: [{ key: 'codex:10080', label: '주간', usedPercent: used, resetsAt: null }] }] } };
  };
  const a = mk('Personal', 'actual-id', 10, now - 1000), b = mk('Work', 'actual-id', 85, now), c = mk('Old', null, 20, now - 2000);
  const group = groupDeviceAccounts([a, b, c]); assert.equal(group.length, 1); assert.equal(group[0].windows[0].usedPercent, 85); assert.equal(group[0].members.length, 3);
  const differentOrg = mk('Org', 'other-id', 50, now); assert.equal(groupDeviceAccounts([a, c, differentOrg]).length, 3);
  assert.equal(groupDeviceAccounts([a, mk('Future clock', 'actual-id', 99, now + 3600000)])[0].windows[0].usedPercent, 10);
});

test('one-time links distribute unequal account sets to all devices, including an empty observer, without copying local profiles', async t => {
  const root = temporary(t), stores = ['A', 'B', 'C'].map(name => new Store(join(root, name)));
  for (const [index, label] of ['Personal', 'Different profile'].entries()) {
    stores[index].state.accounts.push(account(root, { provider: 'codex', name: label, identity: 'shared-login', email: 'same@example.test' }));
    stores[index].state.accounts.push(account(root, { provider: 'codex', name: 'Same local name', identity: `only-${index}`, email: `only-${index}@example.test` }));
    stores[index].save();
  }
  let services = stores.map(s => deviceService(s.directory, (id, name) => localDeviceData(s.state, [], id, name), () => {}, true));
  t.after(() => services.forEach(s => s.close()));
  for (const [i, service] of services.entries()) await service.configure({ enabled: true, name: ['A', 'B', 'C'][i], address: '127.0.0.1', port: 0 });
  const [a, b] = services;
  for (const other of services.slice(1)) { other.createPairing(); await a.add('127.0.0.1', other.snapshot().port, other.snapshot().pairing!.code); }
  const sync = async () => { for (let n = 0; n < 2; n++) for (const service of services) await service.poll(); };
  await sync();
  for (const service of services) {
    const groups = groupDeviceAccounts(service.snapshot().devices);
    assert.equal(service.snapshot().devices.length, 3); assert.equal(groups.length, 3);
    const shared = groups.find(g => g.account.identity === 'shared-login')!;
    assert.deepEqual(new Set(shared.members.map(m => m.account.name)), new Set(['Personal', 'Different profile']));
  }
  assert.ok(groupDeviceAccounts(services[2].snapshot().devices).every(g => !g.localRegistered));
  assert.equal(services[2].snapshot().peers.length, 1);
  const observerConfig = JSON.parse(readFileSync(join(stores[2].directory, 'devices.json'), 'utf8'));
  const legacyResponse = await fetch(`http://127.0.0.1:${a.snapshot().port}/v2/status`, { headers: { Authorization: `Bearer ${observerConfig.peers[0].token}` } });
  assert.equal(legacyResponse.status, 200);
  const legacyGroup = await legacyResponse.json();
  assert.ok(legacyGroup.relayed.length > 0);
  assert.ok(!JSON.stringify(legacyGroup).includes('resetCredits'), 'legacy group clients also receive compatible relayed accounts');
  const added = account(root, { provider: 'codex', name: 'Added later', identity: 'new-login', email: 'later@example.test' });
  stores[1].state.accounts.push(added); await sync();
  for (const service of services) assert.ok(groupDeviceAccounts(service.snapshot().devices).some(g => g.account.identity === 'new-login'));
  stores[1].state.accounts[0].name = 'Renamed again'; stores[1].state.accounts.pop(); await sync();
  for (const service of services) { assert.equal(groupDeviceAccounts(service.snapshot().devices).length, 3); assert.equal(groupDeviceAccounts(service.snapshot().devices).find(g => g.account.identity === 'shared-login')!.members.length, 2); }
  services[2].close(); services[2] = deviceService(stores[2].directory, (id, name) => localDeviceData(stores[2].state, [], id, name), () => {}, true);
  await sync(); assert.equal(services[2].snapshot().devices.length, 3);
  assert.deepEqual(stores.map(s => JSON.parse(readFileSync(s.file, 'utf8')).accounts.length), [2, 2, 0]);
  assert.ok(!readFileSync(stores[2].file, 'utf8').includes('same@example.test'));
  // A second route must not duplicate devices or make cached data look newly observed.
  b.createPairing(); await services[2].add('127.0.0.1', b.snapshot().port, b.snapshot().pairing!.code); await sync();
  assert.equal(services[2].snapshot().devices.length, 3);
  b.close(); services = [a, services[2]];
  await sync();
  for (const service of services) assert.equal(service.snapshot().devices.find(d => d.id === b.snapshot().id)?.online, false);
});

test('failed, offline and expired usage never contributes old percentages to grouped accounts', t => {
  const now = Date.now(), root = temporary(t), state = new Store(root).state;
  const a = account(root, { provider: 'codex', identity: 'account', email: 'same@example.test' });
  a.usage = { ...a.usage, updatedAt: now, error: 'HTTP 429 Too many requests', windows: [{ key: 'codex:10080', label: '주간', usedPercent: 100, resetsAt: now + 86400000 }] };
  state.accounts.push(a);
  const wire = localDeviceData(state, [], randomUUID(), 'A');
  assert.deepEqual(wire.accounts[0].windows, []); assert.equal(wire.accounts[0].usageStatus, 'rate-limited');
  const failed: DeviceView = { id: wire.id, name: 'A', local: true, online: true, fetchedAt: now, data: wire };
  let group = groupDeviceAccounts([failed], now)[0]; assert.equal(group.usageStatus, 'rate-limited'); assert.deepEqual(group.windows, []);
  delete a.usage.error;
  const goodWire = localDeviceData(state, [], randomUUID(), 'B');
  const good: DeviceView = { id: goodWire.id, name: 'B', local: false, online: true, fetchedAt: now, data: goodWire };
  group = groupDeviceAccounts([failed, good], now)[0]; assert.equal(group.windows[0].usedPercent, 100);
  group = groupDeviceAccounts([{ ...good, online: false }], now)[0]; assert.deepEqual(group.windows, []);
  group = groupDeviceAccounts([{ ...good, fetchedAt: now + 7 * 60_000, data: { ...goodWire, at: now + 7 * 60_000 } }], now + 7 * 60_000)[0]; assert.deepEqual(group.windows, []);
  delete goodWire.accounts[0].usageStatus;
  assert.deepEqual(groupDeviceAccounts([good], now)[0].windows, [], 'Legacy peers cannot attest that their cached usage is still valid');
});

test('usage from another Mac is as old as it is there, whatever its clock says', t => {
  const now = Date.now(), minute = 60_000, state = new Store(temporary(t)).state;
  /** A Mac whose clock differs by `skew`. It read its usage `age` ago and answered this Mac `answered` ago. */
  const peer = (skew: number, age: number, used = 20, answered = 0): DeviceView => {
    const at = now - answered + skew, a = account(temporary(t), { provider: 'codex', identity: 'login', email: 'same@example.test' });
    a.usage = { ...a.usage, updatedAt: at - age, windows: [{ key: 'codex:primary:300', label: '5시간', usedPercent: used, resetsAt: now + 60 * minute }] };
    const data = { ...localDeviceData({ ...state, accounts: [a] }, [], randomUUID(), 'Peer'), at };
    data.accounts[0].usageStatus = 'ready'; data.accounts[0].windows = a.usage.windows;
    return { id: data.id, name: 'Peer', local: false, online: true, fetchedAt: now - answered, data };
  };
  for (const skew of [-3 * 24 * 60, -7, -1.5, 0, 1.5, 7, 3 * 24 * 60].map(value => value * minute)) {
    const read = peer(skew, 2 * minute), [group] = groupDeviceAccounts([read], now);
    assert.equal(group.usageStatus, 'ready', `${skew}`); assert.equal(group.windows[0].usedPercent, 20);
    // The time on the page is a time of this Mac.
    assert.equal(group.usageAt, now - 2 * minute);
    // The page changes when the usage becomes too old here.
    assert.equal(nextDeviceUpdate([peer(skew, 6 * minute - 5000)], now), now + 5001);
    // Old usage stays old, also when the answer itself has waited.
    assert.equal(groupDeviceAccounts([peer(skew, 6 * minute + 1)], now)[0].usageStatus, 'stale', `${skew}`);
    assert.equal(groupDeviceAccounts([peer(skew, 6 * minute - 10_000, 20, 20_000)], now)[0].usageStatus, 'stale', `${skew}`);
    // The newest usage wins, not the fastest clock.
    for (const order of [(devices: DeviceView[]) => devices, (devices: DeviceView[]) => devices.reverse()]) {
      const [both] = groupDeviceAccounts(order([peer(skew, 5 * minute, 10), peer(0, minute, 60)]), now);
      assert.equal(both.windows[0].usedPercent, 60, `${skew}`);
    }
    // A read later than the answer has no known age. The other Mac corrected its clock in between.
    assert.equal(groupDeviceAccounts([peer(skew, -2 * minute)], now)[0].usageStatus, 'stale', `${skew}`);
  }
});

test('a signed-out profile keeps the wire format and is shown as needing a login', t => {
  const now = Date.now(), root = temporary(t), state = new Store(root).state;
  const a = account(root, { provider: 'codex', auth: 'signed-out', authError: '로그인이 필요합니다.' });
  a.usage = { ...a.usage, updatedAt: now, error: '로그인이 필요합니다.' };
  state.accounts.push(a);
  const data = localDeviceData(state, [], randomUUID(), 'A');
  assert.equal(data.accounts[0].usageStatus, 'unknown');
  const device: DeviceView = { id: data.id, name: 'A', local: false, online: true, fetchedAt: now, data };
  assert.equal(groupDeviceAccounts([device], now)[0].usageStatus, 'signed-out');
});

test('legacy one-way authorization does not silently expose peer metadata to a new group', async t => {
  const root = temporary(t), stores = ['A', 'B', 'C'].map(n => new Store(join(root, n)));
  stores[1].state.accounts.push(account(root, { identity: 'legacy-only', email: 'legacy@example.test' }));
  const create = (i: number) => deviceService(stores[i].directory, (id, name) => localDeviceData(stores[i].state, [], id, name), () => {}, true);
  const services = stores.map((_, i) => create(i)); t.after(() => services.forEach(s => s.close()));
  for (const s of services) await s.configure({ enabled: true, name: 'Device', address: '127.0.0.1', port: 0 });
  services[1].createPairing(); await services[0].add('127.0.0.1', services[1].snapshot().port, services[1].snapshot().pairing!.code);
  for (const i of [0, 1]) {
    services[i].close(); const file = join(stores[i].directory, 'devices.json'), config = JSON.parse(readFileSync(file, 'utf8'));
    config.peers.forEach((p: any) => { delete p.group; delete p.relayed; }); config.viewers.forEach((v: any) => { delete v.group; });
    writeFileSync(file, JSON.stringify(config)); services[i] = create(i); await services[i].start();
  }
  services[0].createPairing(); await services[2].add('127.0.0.1', services[0].snapshot().port, services[0].snapshot().pairing!.code);
  for (let n = 0; n < 2; n++) for (const s of services) await s.poll();
  assert.ok(groupDeviceAccounts(services[0].snapshot().devices).some(g => g.account.identity === 'legacy-only'));
  assert.ok(!JSON.stringify(services[2].snapshot()).includes('legacy@example.test'));
});

test('observation negotiation preserves exact reset-credit compatibility and strips safety fields for undeclared peers', async t => {
  const root = temporary(t), stores = ['source', 'observer'].map(name => new Store(join(root, name)));
  const [source, observer] = stores.map((store, i) => deviceService(store.directory, (id, name) => localDeviceData(store.state, [], id, name, i ? 'complete' : 'partial'), () => {}, true));
  t.after(async () => { source.close(); observer.close(); await Promise.all([source.drain(), observer.drain()]); });
  for (const service of [source, observer]) await service.configure({ enabled: true, name: 'Owned', address: '127.0.0.1', port: 0 });
  source.createPairing(); await observer.add('127.0.0.1', source.snapshot().port, source.snapshot().pairing!.code);
  const credentials = JSON.parse(readFileSync(observer.file, 'utf8')).peers[0], base = `http://127.0.0.1:${source.snapshot().port}`;
  assert.equal(observer.snapshot().devices.find(device => !device.local)!.data!.observation, 'partial');
  for (const version of [1, 2]) for (const observed of [false, true]) {
    const headers = { Authorization: `Bearer ${credentials.token}`, 'X-SwapDesk-Features': 'reset-credits', ...(observed ? { 'X-SwapDesk-Observation': '1' } : {}) };
    const response = await fetch(`${base}/v${version}/status`, { headers }); assert.equal(response.status, 200);
    const body = await response.json(), data = version === 1 ? body : body.local;
    assert.equal(data.observation, observed ? 'partial' : undefined); deviceWireSchema.parse(data);
  }
  const original = (observer as any).send.bind(observer);
  t.mock.method(observer as any, 'send', async (...args: unknown[]) => { const result = await original(...args); delete result.local.observation; return result; });
  await observer.poll(); assert.equal(observer.snapshot().devices.find(device => !device.local)!.data!.observation, undefined);
});

test('revoked permissions reject a stale cache after restart', async t => {
  const fixture = await loopbackPeers(t, 1, (_index, response, data) => response.end(JSON.stringify(data))), { service } = fixture;
  await service.poll(); await service.drain(); const stale = readFileSync(service.cacheFile);
  service.remove(fixture.peers[0].id); await service.drain();
  assert.deepEqual(JSON.parse(readFileSync(service.cacheFile, 'utf8')).peers, []);
  assert.equal((service as any).cacheWorker, undefined);
  writeFileSync(service.cacheFile, stale);
  const restarted = deviceService(fixture.root, (id, name) => localDeviceData(fixture.state, [], id, name), () => {}, true);
  t.after(() => restarted.close()); assert.deepEqual(restarted.snapshot().peers, []); assert.equal(restarted.snapshot().devices.length, 1);
});

test('staggered large peer observations share one worker cache write and repeated failures do not rewrite it', async t => {
  const fixture = await loopbackPeers(t, 8, (index, response, data) => {
    const accounts = Array.from({ length: 500 }, (_, n) => ({ id: `account-${n}`, provider: 'codex', name: 'Owned fixture', email: null, identity: null, auth: 'connected', selected: false, usageAt: null, windows: [] }));
    const work = Array.from({ length: 1000 }, (_, n) => ({ id: `work-${n}`, accountId: `account-${n % 500}`, provider: 'codex', email: null, identity: null, name: 'Owned fixture', project: 'Owned project', startedAt: 1, state: 'running' }));
    setTimeout(() => response.end(JSON.stringify({ ...data, accounts, work })), index * 30);
  }), { service } = fixture;
  await service.drain(); const worker = (service as any).cacheWorker, send = worker.postMessage.bind(worker); let writes = 0;
  t.mock.method(worker, 'postMessage', (...args: unknown[]) => { writes++; return send(...args); });
  const rights = readFileSync(service.file);
  await service.poll(); await service.drain();
  assert.equal(writes, 1); assert.deepEqual(readFileSync(service.file), rights);
  assert.equal(JSON.parse(readFileSync(service.cacheFile, 'utf8')).peers.length, 8);
  const bytes = readFileSync(service.cacheFile); t.mock.method(service as any, 'send', async () => { throw new Error('owned repeated network failure'); });
  await service.poll(); await service.drain(); await service.poll(); await service.drain();
  assert.equal(writes, 1); assert.deepEqual(readFileSync(service.cacheFile), bytes);
  t.diagnostic(`8 peers / ${bytes.length} cache bytes / ${writes} worker publication / no permission rewrite`);
});

async function pairingFixture(t: Parameters<typeof temporary>[0]) {
  const root = temporary(t), directories = [join(root, 'left'), join(root, 'right')];
  const open = () => directories.map(directory => {
    const state = new Store(directory).state;
    return deviceService(directory, (id, name) => localDeviceData(state, [], id, name), () => {}, true);
  });
  const services = open();
  for (const [i, service] of services.entries()) await service.configure({ enabled: true, name: i ? 'Right' : 'Left', address: '127.0.0.1', port: 0 });
  const [left, right] = services;
  right.createPairing();
  await left.add('127.0.0.1', right.snapshot().port, right.snapshot().pairing!.code);
  return { left, right, open };
}

const rights = (service: DeviceService) => JSON.parse(readFileSync(service.file, 'utf8'));
const status = async (service: DeviceService, token: string) => {
  const result = await fetch(`http://127.0.0.1:${service.snapshot().port}/v2/status`, { headers: { Authorization: `Bearer ${token}` } });
  await result.arrayBuffer(); return result.status;
};

for (const boundary of ['prepare-reply', 'caller-write', 'confirm-reply', 'final-write'] as const) test(`new pairing resumes the same attempt across both restarts after ${boundary}`, async t => {
  const { left, right, open } = await pairingFixture(t);
  const original = rights(left).peers[0].token as string;
  right.createPairing();
  if (boundary.endsWith('reply')) {
    const send = (left as any).send.bind(left), endpoint = boundary === 'prepare-reply' ? '/v3/pair/prepare' : '/v3/pair/confirm';
    t.mock.method(left as any, 'send', async (...args: any[]) => {
      const value = await send(...args);
      if (args[2] === endpoint) throw new Error('owned interrupted reply');
      return value;
    });
  } else {
    const writer = (left as any).writer, write = writer.write.bind(writer);
    t.mock.method(writer, 'write', (bytes: string) => {
      const candidate = JSON.parse(bytes);
      if (boundary === 'caller-write' ? candidate.outgoing?.remote : !candidate.outgoing) throw new Error('owned interrupted write');
      return write(bytes);
    });
  }
  await assert.rejects(left.add('127.0.0.1', right.snapshot().port, right.snapshot().pairing!.code), /interrupted/);
  const pending = rights(left).outgoing;
  assert.ok(pending.attempt); assert.ok(left.snapshot().pendingPair);
  assert.equal(JSON.stringify(left.snapshot()).includes(pending.token), false);
  if (boundary === 'prepare-reply' || boundary === 'caller-write') {
    assert.equal(await status(right, original), 200);
    assert.equal(await status(right, rights(right).incoming.grant), 401);
  }
  left.close(); right.close(); await Promise.all([left.drain(), right.drain()]);
  const [againLeft, againRight] = open();
  await againLeft.start(); await againRight.start(); await againLeft.resumePair();
  const l = rights(againLeft), r = rights(againRight);
  assert.equal(l.peers[0].pairAttempt, pending.attempt); assert.equal(r.peers[0].pairAttempt, pending.attempt);
  assert.equal(l.outgoing, undefined); assert.equal(r.incoming, undefined); assert.equal(againLeft.snapshot().pendingPair, undefined);
  assert.equal(await status(againRight, l.peers[0].token), 200); assert.equal(await status(againLeft, r.peers[0].token), 200);
  assert.equal(await status(againRight, original), 401);
});

for (const action of ['rotate', 'revoke', 'expire']) test(`a prepared device grant cannot revive after ${action}`, async t => {
  const { left, right } = await pairingFixture(t), old = rights(left).peers[0].token;
  right.createPairing();
  const send = (left as any).send.bind(left);
  const fail = t.mock.method(left as any, 'send', async (...args: any[]) => {
    const response = await send(...args);
    if (args[2] === '/v3/pair/prepare') throw new Error('owned reply loss');
    return response;
  });
  await assert.rejects(left.add('127.0.0.1', right.snapshot().port, right.snapshot().pairing!.code)); fail.mock.restore();
  const prepared = rights(right).incoming;
  if (action === 'rotate') right.createPairing();
  if (action === 'revoke') right.revoke(left.snapshot().id);
  if (action === 'expire') { const now = prepared.expiresAt + 1000; t.mock.method(Date, 'now', () => now); await right.poll(); }
  await assert.rejects(left.resumePair()); assert.equal(rights(left).outgoing, undefined);
  assert.equal(rights(right).incoming, undefined); assert.equal(await status(right, prepared.grant), 401);
  assert.equal(await status(right, old), action === 'revoke' ? 401 : 200);
});

test('128-device display, analytics and group exports retain every direct peer before relays', async t => {
  const root = temporary(t), state = new Store(root).state, localId = randomUUID(), viewerId = randomUUID(), token = 'e'.repeat(64), now = Date.now();
  const peers = [0, 1].map(index => {
    const id = randomUUID(), name = `Direct ${index}`;
    return { id, name, token: 'a'.repeat(64), group: true, address: '127.0.0.1', port: 9 + index, fetchedAt: now, data: localDeviceData(state, [], id, name),
      relayed: index ? [] : Array.from({ length: 127 }, (_, order) => {
        const remote = randomUUID(); return { data: localDeviceData(state, [], remote, `Relay ${order}`), path: [remote, id], ageMs: 1, online: true };
      }) };
  });
  writeFileSync(join(root, 'devices.json'), JSON.stringify({ version: 1, id: localId, name: 'Local', enabled: true, address: '127.0.0.1', port: 0, peers,
    viewers: [{ id: viewerId, name: 'Viewer', hash: createHash('sha256').update(token).digest('hex'), createdAt: now, group: true }] }));
  const service = deviceService(root, (id, name) => localDeviceData(state, [], id, name), () => {}, true); await service.start();
  const snapshot = service.snapshot(), targets = service.analyticsTargets();
  assert.equal(snapshot.devices.length, 128); assert.equal(snapshot.omittedRoutes, 2); assert.equal(targets.length, 127);
  for (const peer of peers) { assert.ok(snapshot.devices.some(d => d.id === peer.id)); assert.ok(targets.some(d => d.id === peer.id)); }
  const exportData = await fetch(`http://127.0.0.1:${snapshot.port}/v2/status`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(exportData.status, 200); const group = await exportData.json();
  assert.equal(group.relayed.length, 127); assert.deepEqual(group.relayed.slice(0, 2).map((relay: any) => relay.data.id), peers.map(p => p.id));
});

test('new requester retains legacy v2 pairing and identifies an ambiguous local save', async t => {
  const root = temporary(t), state = new Store(root).state, id = randomUUID(), requests: string[] = [];
  const server = createHttpServer((req, res) => {
    requests.push(req.url!); req.resume();
    assert.ok(['/v2/pair', '/v2/status'].includes(req.url!));
    res.end(JSON.stringify(req.url === '/v2/pair' ? { id, name: 'Legacy', token: 'a'.repeat(64) }
      : { version: 2, local: localDeviceData(state, [], id, 'Legacy'), relayed: [] }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const port = (server.address() as { port: number }).port;
  const service = deviceService(root, (id, name) => localDeviceData(state, [], id, name), () => {}, true);
  await service.configure({ enabled: true, name: 'Current', address: '127.0.0.1', port: 0 });
  const fail = t.mock.method((service as any).writer, 'write', () => { throw new Error('owned storage failure'); });
  await assert.rejects(service.add('127.0.0.1', port, 'legacy-code'), /새 코드/);
  assert.equal(service.snapshot().peers.length, 0); assert.equal(service.snapshot().pendingPair, undefined); fail.mock.restore();
  await service.add('127.0.0.1', port, 'replacement-code');
  assert.equal(service.snapshot().devices.find(device => device.id === id)?.online, true); assert.deepEqual(requests, ['/v2/pair', '/v2/pair', '/v2/status']);
});

test('invalid UTF-8 inside an otherwise valid device name is preserved and blocks publication',async t=>{
  const root=temporary(t),state=new Store(root).state;
  const file=join(root,'devices.json'),bytes=Buffer.from(JSON.stringify({version:1,id:randomUUID(),name:'Owned',enabled:false,address:'',port:48171,peers:[],viewers:[]}));
  bytes[bytes.indexOf('Owned')]=0xff;
  writeFileSync(file,bytes);
  const service=deviceService(root,(id,name)=>localDeviceData(state,[],id,name),()=>{},true);
  assert.equal(service.snapshot().configStatus,'invalid');
  await assert.rejects(service.configure({enabled:false,name:'Other',address:'',port:48172}),/복원/);
  assert.deepEqual(readFileSync(file),bytes);
});

test('workspace-specific Codex quotas stay independent and only negotiated keys cross the wire',async t=>{
  const root=temporary(t),store=new Store(root),other=new Store(join(root,'other')),now=Date.now();
  const email='person@example.test';
  const workspace=(name:string,used:number)=>{
    const a=account(root,{provider:'codex',name,email,identity:email});
    a.usage={...a.usage,source:'codex',updatedAt:now,windows:[{key:'codex:primary:300',label:'5h',usedPercent:used,resetsAt:null}],
      codexAccess:{accountId:'owned-workspace-'+name,ordinaryUsageAllowed:true,spendControlReached:null,rateLimitReachedType:null}};
    return a;
  };
  store.state.accounts.push(workspace('A',95),workspace('B',10));
  const local=deviceService(store.directory,(id,name)=>localDeviceData(store.state,[],id,name),()=>{},true);
  const viewer=deviceService(other.directory,(id,name)=>localDeviceData(other.state,[],id,name),()=>{},true);
  for(const service of [local,viewer])await service.configure({enabled:true,name:'Peer',address:'127.0.0.1',port:0});
  local.createPairing();
  await viewer.add('127.0.0.1',local.snapshot().port,local.snapshot().pairing!.code);
  const devices=viewer.snapshot().devices;
  assert.ok(!JSON.stringify(devices).includes('owned-workspace-'));
  assert.deepEqual(devices.find(d=>!d.local)!.data!.accounts.map(a=>a.notOffered),[['weekly'],['weekly']]);
  assert.deepEqual(groupDeviceAccounts(devices).map(g=>g.windows[0].usedPercent).sort((a,b)=>a-b),[10,95]);
  const legacy=await fetch(`http://127.0.0.1:${local.snapshot().port}/v2/status`,{headers:{Authorization:`Bearer ${rights(viewer).peers[0].token}`,'X-SwapDesk-Features':'reset-credits'}});
  assert.equal(legacy.status,200);
  const response=await legacy.json() as {local:{accounts:Array<Record<string,unknown>>}};
  assert.ok(response.local.accounts.every(a=>'resetCredits' in a&&!('workspaceKey' in a)&&!('codexAccess' in a)&&!('notOffered' in a)));
  const data=deviceWireSchema.parse(response.local);
  const legacyGroups=groupDeviceAccounts([{id:data.id,name:data.name,local:false,online:true,fetchedAt:now,data}],now);
  assert.equal(legacyGroups.length,1);
  assert.deepEqual(legacyGroups[0].members.map(m=>m.profileQuota?.windows[0].usedPercent),[95,10]);
});

test('Claude organizations with one email keep separate quotas and a peer that sends none joins the only one',t=>{
  const root=temporary(t),now=Date.now(),email='same@example.test';
  const device=(...profiles:Array<[organization:string|null,used:number]>):DeviceView=>{
    const store=new Store(join(root,randomUUID())),id=randomUUID();
    for(const [organization,used] of profiles){
      const a=account(root,{name:'Demo',email,identity:email,...(organization?{organization:{id:organization,name:'Private '+organization}}:{})});
      a.usage={...a.usage,source:'claude',updatedAt:now-used,windows:[{key:'five_hour',label:'5시간',usedPercent:used,resetsAt:null}]};
      store.state.accounts.push(a);
    }
    const data={...localDeviceData(store.state,[],id,'Peer'),at:now};
    assert.ok(!/company|personal/i.test(JSON.stringify(data)));
    return {id,name:'Peer',local:false,online:true,fetchedAt:now,data};
  };
  const quotas=(...devices:DeviceView[])=>groupDeviceAccounts(devices,now).map(g=>[g.windows[0].usedPercent,g.members.length]).sort(([a],[b])=>a-b);
  assert.deepEqual(quotas(device(['company',95],['personal',10])),[[10,1],[95,1]]);
  assert.deepEqual(quotas(device(['company',95]),device(['company',10])),[[10,2]]);
  assert.deepEqual(quotas(device(['company',95]),device([null,10])),[[10,2]]);
  assert.deepEqual(quotas(device(['company',95],['personal',10]),device([null,40])),[[10,1],[40,1],[95,1]]);
});

test('the newest usable quota survives newer empty, expired and unrelated windows',()=>{
  const now=Date.now();
  function fixture(used:number,at:number):DeviceView {
    const id=randomUUID();
    return {id,local:false,online:true,name:'Peer',fetchedAt:now,data:{id,name:'Peer',version:1,at:now,work:[],accounts:[{
      id:randomUUID(),provider:'codex',name:'Demo',identity:'login',email:null,auth:'connected',selected:true,usageStatus:'ready',usageAt:at,
      windows:[{key:'codex:primary:300',label:'5h',usedPercent:used,resetsAt:now+5000}],
    }]}};
  }
  const earlier=fixture(95,now-2000),later=fixture(83,now),window=later.data!.accounts[0].windows[0];
  for(const windows of [[],[{...window,resetsAt:now}],[{...window,key:'review:primary:300'}]]){
    later.data!.accounts[0].windows=windows;
    for(const devices of [[earlier,later],[later,earlier]]){
      const group=groupDeviceAccounts(devices,now)[0];
      assert.equal(group.usageAt,now-2000);
      assert.equal(group.windows[0].usedPercent,95);
    }
  }
  later.data!.accounts[0].windows=[window];
  assert.equal(groupDeviceAccounts([earlier,later],now)[0].windows[0].usedPercent,83);
});

test('only the matching local pairing can be cancelled after a lost receipt and a port change',async t=>{
  const {left,right,open}=await pairingFixture(t);
  left.remove(right.snapshot().id);right.remove(left.snapshot().id);
  right.createPairing();
  const send=(left as any).send.bind(left);
  t.mock.method(left as any,'send',async(...args:unknown[])=>{
    const response=await send(...args);
    if(args[2]==='/v3/pair/confirm')throw Error('lost response');
    return response;
  });
  await assert.rejects(left.add('127.0.0.1',right.snapshot().port,right.snapshot().pairing!.code),/lost response/);
  const pending=left.snapshot().pendingPair!;
  assert.equal(pending.requiresPairing,false);
  assert.equal(pending.expiresAt,null);
  assert.equal(left.snapshot().peers.length,0);
  await left.configure({enabled:true,address:'127.0.0.1',port:0,name:'Another endpoint'});
  left.close();right.close();await Promise.all([left.drain(),right.drain()]);
  const [reopened,other]=open();
  await reopened.start();await other.start();
  assert.equal(reopened.snapshot().pendingPair?.requiresPairing,true);
  await assert.rejects(reopened.resumePair(),/포트/);
  assert.throws(()=>reopened.cancelPair(randomUUID()),/확인/);
  assert.equal(reopened.snapshot().pendingPair?.attempt,pending.attempt);
  assert.equal(commandSchema.safeParse({type:'devices.cancelPair',attempt:pending.attempt}).success,true);
  assert.equal(commandSchema.safeParse({type:'devices.cancelPair'}).success,false);
  reopened.cancelPair(pending.attempt);
  assert.equal(reopened.snapshot().pendingPair,undefined);
  assert.equal(other.snapshot().peers.length,1);
  other.createPairing();
  await reopened.add('127.0.0.1',other.snapshot().port,other.snapshot().pairing!.code);
  await other.poll();
  assert.ok(other.snapshot().devices[1].online);
});

test('endpoint changes require re-pairing and a refreshed analytics grant survives a restart',async t=>{
  const {left,right,open}=await pairingFixture(t);
  const first=left.analyticsTargets()[0];
  const settings={enabled:true,address:'127.0.0.1',port:left.snapshot().port,name:'Renamed'};
  await left.configure({...settings,enabled:false});
  assert.equal(left.analyticsTargets().length,0);
  await left.configure(settings);
  assert.ok(!left.snapshot().peers[0].requiresPairing);
  const fresh=left.analyticsTargets()[0];
  assert.ok(first.authorization!==fresh.authorization);
  left.close();right.close();await Promise.all([left.drain(),right.drain()]);
  const [reopened,other]=open();await reopened.start();await other.start();
  assert.ok(reopened.analyticsTargets()[0].authorization===fresh.authorization);
  await reopened.configure({...settings,port:0});
  assert.equal(reopened.snapshot().peers[0].requiresPairing,true);
  other.createPairing();
  await reopened.add('127.0.0.1',other.snapshot().port,other.snapshot().pairing!.code);
  await other.poll();
  assert.ok(other.snapshot().devices[1].online);
  assert.ok(!reopened.snapshot().peers[0].requiresPairing);
});

test('warm external observations read each verified live file once and recheck replacements',async t=>{
  const directory=join(temporary(t),'external-sessions');mkdirSync(directory);
  const now=Date.now(),accountId=randomUUID();
  const records=Array.from({length:100},(_,i)=>({id:randomUUID(),accountId,provider:'codex',pid:2000+i,birth:'owned',state:'running',startedAt:now,project:'Owned',email:null,identity:null,name:'Demo'}));
  for(const record of records)writeFileSync(join(directory,record.id+'.json'),JSON.stringify(record));
  const tracker=new ExternalSessions(directory);
  let replace=false;
  t.mock.method(tracker as any,'processes',async()=>{
    if(replace)writeFileSync(join(directory,records[0].id+'.json'),JSON.stringify({...records[0],name:'Next'}));
    return records.map(record=>`${record.pid} owned S`).join('\n');
  });
  const reads=t.mock.method((tracker as any).owner,'read');
  const pending=tracker.poll();
  assert.equal(reads.mock.callCount(),0);
  await pending;
  assert.equal(tracker.work.length,100);assert.equal(tracker.observation,'complete');
  reads.mock.resetCalls();
  await tracker.poll();
  assert.equal(reads.mock.callCount(),100);
  assert.equal(tracker.work.length,100);
  replace=true;
  await tracker.poll();
  const replaced=tracker.work.find(value=>value.id===records[0].id);
  assert.equal(replaced?.name,'Demo');assert.equal(replaced?.state,'unknown');
  assert.equal(tracker.observation,'partial');
});

test('a local-only refresh publishes external work starting and stopping without an unrelated state notice',async t=>{
  const root=temporary(t),directory=join(root,'.swapdesk'),changes:number[]=[];
  const c=new Controller(root,directory,{openFolder:async()=>{},pickDirectory:async()=>null,setLaunchAtLogin(){},copyText:async()=>{},readText:async()=>'',deviceTestLoopback:true},event=>{
    if(event.type==='state')changes.push(event.snapshot.devices.devices[0]?.data?.work.length??0);
  });
  try{
    // The first terminal inspection legitimately publishes its own result.
    await c.terminalIntegration.refreshStatus();
    await c.devices.configure({enabled:true,address:'127.0.0.1',port:0,name:'Local'});
    const command={type:'devices.refresh'} as const;
    const refresh=async()=>{
      const value=unwrapCommandResult(command,{ok:true,value:await c.invoke(command)});
      await new Promise(resolve=>setImmediate(resolve));
      return value;
    };
    await refresh();
    changes.length=0;
    const records=join(directory,'external-sessions'),id=randomUUID();
    mkdirSync(records,{recursive:true});
    writeFileSync(join(records,id+'.json'),JSON.stringify({id,pid:1234,birth:'fixture',accountId:randomUUID(),provider:'codex',
      name:'Demo',email:null,identity:null,project:'Owned',startedAt:Date.now(),state:'running'}));
    let live=true;
    t.mock.method(c.externalSessions as any,'processes',async()=>live?'1234 fixture S':'');
    await refresh();
    assert.deepEqual(changes,[1]);
    await refresh();
    assert.deepEqual(changes,[1]);
    live=false;
    await refresh();
    assert.deepEqual(changes,[1,0]);
    assert.deepEqual(readdirSync(records),[]);
    await c.devices.drain();
    assert.equal((c.devices as any).cacheWorker,undefined);
    assert.ok(!readdirSync(directory).includes('device-cache.json'));
  }finally{await c.shutdown();}
});

test('reconfiguring the same port awaits previous server close, drain waits for close, and snapshot caches addresses', async t => {
  const root = temporary(t), directory = join(root, '.swapdesk');
  const service = new DeviceService(directory, (id, name) => ({ version: 1, id, name, at: Date.now(), accounts: [], work: [] }), () => {}, true);
  try {
    await service.configure({ enabled: true, name: 'First', address: '127.0.0.1', port: 0 });
    const port = service.snapshot().port;
    assert.ok(port > 0);
    assert.equal(service.snapshot().listening, true);
    // Rebind the exact same port immediately; configure() must wait for close before re-listening.
    await service.configure({ enabled: true, name: 'Renamed', address: '127.0.0.1', port });
    const after = service.snapshot();
    assert.equal(after.listening, true);
    assert.equal(after.port, port);
    assert.equal(after.name, 'Renamed');
    assert.equal(after.error, undefined);
    // Snapshot uses the short-TTL cached address list without mutating cached values.
    const cached = service.snapshot().addresses;
    cached.push('100.64.0.99');
    assert.equal(service.snapshot().addresses.includes('100.64.0.99'), false);
    const server = (service as unknown as { server?: { listening: boolean } }).server!;
    service.close();
    await service.drain();
    assert.equal(server.listening, false);
  } finally {
    service.close();
    await service.drain();
  }
});

test('DeviceService auto-recovers after post-start server close or error, drains 413 sockets immediately, and bounds flushCache shutdown', async t => {
  const root = temporary(t), directory = join(root, '.swapdesk');
  let changeCount = 0;
  let accountName = 'Initial';
  let localCalls = 0;
  const state = new Store(directory).state;
  const service = deviceService(directory, (id, name) => {
    localCalls++;
    return {
      ...localDeviceData(state, [], id, name),
      accounts: [{
        id: 'acct-1', provider: 'codex', name: accountName, email: null, identity: null,
        auth: 'connected', selected: false, usageAt: null, windows: [],
      }],
    };
  }, () => { changeCount++; }, true);
  await service.configure({ enabled: true, name: 'AutoRecover', address: '127.0.0.1', port: 0 });
  const initialPort = service.snapshot().port;
  assert.equal(service.snapshot().listening, true);

  // Memoized exportLocal reuses cached validation on identical payloads and updates immediately on changes.
  const firstSnap = service.snapshot();
  const secondSnap = service.snapshot();
  assert.equal(firstSnap.devices[0]?.data?.accounts[0]?.name, 'Initial');
  assert.equal(secondSnap.devices[0]?.data?.accounts[0]?.name, 'Initial');
  accountName = 'Updated';
  assert.equal(service.snapshot().devices[0]?.data?.accounts[0]?.name, 'Updated');
  assert.ok(localCalls >= 3);

  // 1) Post-start unexpected close clears server and next poll() rebinds automatically.
  const firstServer = (service as unknown as { server?: import('node:http').Server }).server!;
  const closed = once(firstServer, 'close');
  firstServer.close();
  await closed;
  assert.equal(service.snapshot().listening, false);
  assert.equal((service as unknown as { server?: unknown }).server, undefined);
  assert.ok(changeCount > 0);
  await service.poll();
  assert.equal(service.snapshot().listening, true);
  assert.equal(service.snapshot().port, initialPort);

  // 2) Post-start error on a non-listening server clears it so next poll() recovers.
  const secondServer = (service as unknown as { server?: import('node:http').Server }).server!;
  Object.defineProperty(secondServer, 'listening', { value: false, configurable: true });
  secondServer.emit('error', new Error('simulated post-start socket loss'));
  assert.equal((service as unknown as { server?: unknown }).server, undefined);
  await service.drain();
  await service.poll();
  assert.equal(service.snapshot().listening, true);

  // 3) Oversized pairing POST returns 413 and closes stalled socket without waiting for requestTimeout.
  service.createPairing();
  const port = service.snapshot().port;
  const started413 = performance.now();
  const statusAndClosed = await new Promise<{ status: number; connection?: string }>((resolve, reject) => {
    let responded = false;
    const req = request({
      hostname: '127.0.0.1', port, path: '/v2/pair', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': '100000' },
    }, res => {
      responded = true;
      res.resume();
      res.once('close', () => resolve({ status: res.statusCode ?? 0, connection: res.headers.connection }));
    });
    req.on('error', err => {
      // A socket teardown after writing 413 can surface ECONNRESET/EPIPE on a stalled writer; accept if response arrived.
      if (!responded) reject(err);
    });
    req.write('x'.repeat(5000));
    // Deliberately do NOT call req.end() to simulate a stalled client holding a connection slot.
  });
  assert.equal(statusAndClosed.status, 413);
  assert.equal(statusAndClosed.connection, 'close');
  assert.ok(performance.now() - started413 < 1500, '413 socket must close promptly instead of holding a slot until timeout');

  // 4) Bounded flushCache timeout during close() terminates a hung cache worker promptly.
  (service as unknown as { cacheCloseTimeoutMs: number }).cacheCloseTimeoutMs = 150;
  (service as unknown as { cachePending: boolean }).cachePending = true;
  const originalPost = Worker.prototype.postMessage;
  const hung = t.mock.method(Worker.prototype, 'postMessage', function(this: Worker, message: unknown, ...rest: unknown[]) {
    if (message && typeof message === 'object' && 'epoch' in message && 'peers' in message) return;
    return originalPost.apply(this, [message, ...rest as []]);
  });
  try {
    const closeStart = performance.now();
    service.close();
    await service.drain();
    assert.ok(performance.now() - closeStart < 1500, 'drain() must respect bounded flushCache shutdown timeout');
    assert.equal((service as unknown as { cacheWorker?: unknown }).cacheWorker, undefined);
  } finally {
    hung.mock.restore();
  }
});

test('an unreachable legacy device keeps the connection advice instead of claiming a saved pairing', async t => {
  const root = temporary(t), state = new Store(root).state, service = deviceService(root, (id, name) => localDeviceData(state, [], id, name), () => {}, true);
  await service.configure({ enabled: true, name: 'Current', address: '127.0.0.1', port: 0 });
  const closed = createHttpServer(); await new Promise<void>(resolve => closed.listen(0, '127.0.0.1', resolve));
  const { port } = closed.address() as { port: number }; await new Promise(resolve => closed.close(resolve));
  await assert.rejects(service.add('127.0.0.1', port, 'legacy-code'), /기기에 연결하지 못했습니다/);
});

test('a port that is in use is no longer reported once the device connection is off', async t => {
  const root = temporary(t), state = new Store(root).state, service = deviceService(root, (id, name) => localDeviceData(state, [], id, name), () => {}, true);
  const used = createHttpServer(); await new Promise<void>(resolve => used.listen(0, '127.0.0.1', resolve)); t.after(() => used.close());
  const { port } = used.address() as { port: number };
  await service.configure({ enabled: true, name: 'Current', address: '127.0.0.1', port }); assert.match(service.snapshot().error!, /이 포트는 사용 중입니다/);
  await service.configure({ enabled: false, name: 'Current', address: '127.0.0.1', port }); assert.equal(service.snapshot().error, undefined);
});

test('damaged device settings name the field without quoting stored tokens', t => {
  const saved = { version: 1, id: randomUUID(), name: 'Owned', enabled: false, address: '', port: 48171, peers: [], viewers: [] };
  for (const [content, reason] of [[JSON.stringify({ ...saved, port: 'private-token' }), /\(port invalid_type\)$/], ['{"token":"private-token"', /\(JSON\)$/]] as const) {
    const root = temporary(t), state = new Store(root).state;
    writeFileSync(join(root, 'devices.json'), content);
    const { error } = deviceService(root, (id, name) => localDeviceData(state, [], id, name), () => {}, true).snapshot();
    assert.match(error!, reason); assert.doesNotMatch(error!, /private-token/);
  }
});

test('an incoming pairing that cannot be saved is reported on this device too, until the next one is saved', async t => {
  const root = temporary(t), make = (name: string) => { const path = join(root, name), state = new Store(path).state; return deviceService(path, (id, label) => localDeviceData(state, [], id, label), () => {}, true); };
  const host = make('host'), guest = make('guest');
  for (const [service, name] of [[host, 'Host'], [guest, 'Guest']] as const) await service.configure({ enabled: true, name, address: '127.0.0.1', port: 0 });
  host.createPairing(); const { port, pairing } = host.snapshot(), code = pairing!.code;
  const io = deviceIO(host), fail = t.mock.method(io, 'renameSync', () => { throw Object.assign(new Error('ENOSPC: fixture full disk'), { code: 'ENOSPC' }); });
  await assert.rejects(guest.add('127.0.0.1', port, code));
  fail.mock.restore();
  assert.match(host.snapshot().error!, /^다른 기기의 연결 요청을 저장하지 못했습니다\. \(디스크에 남은 공간이 없습니다\./);
  await guest.resumePair().catch(async () => { host.createPairing(); await guest.add('127.0.0.1', port, host.snapshot().pairing!.code); });
  assert.equal(host.snapshot().viewers.length, 1); assert.equal(host.snapshot().error, undefined);
});

test('an unreadable launch record is named in the observation problem', async t => {
  const fixture = trackedLaunch(t), tracker = new ExternalSessions(fixture.directory), name = `${randomUUID()}.json`;
  await tracker.poll(); assert.equal(tracker.problem, undefined);
  writeFileSync(join(fixture.directory, name), '{', { mode: 0o600 });
  await tracker.poll();
  assert.equal(tracker.observation, 'partial');
  assert.match(String(tracker.problem), new RegExp(`${name}: `));
  rmSync(join(fixture.directory, name));
  await tracker.poll(); assert.equal(tracker.problem, undefined);
});

test('a refresh that the user asks for during a check reads a device that came back since', async t => {
  const root = temporary(t), directory = join(root, '.swapdesk'), id = randomUUID();
  mkdirSync(directory); writeFileSync(join(directory, 'devices.json'), JSON.stringify({ version: 1, id: randomUUID(), name: 'Local', enabled: true, address: '127.0.0.1', port: 0, viewers: [],
    peers: [{ id, name: 'Peer', address: '127.0.0.1', port: 9, token: 'a'.repeat(64), fetchedAt: null }] }));
  const c = new Controller(root, directory, { openFolder: async () => {}, pickDirectory: async () => null, setLaunchAtLogin() {}, copyText: async () => {}, readText: async () => '', deviceTestLoopback: true }, () => {});
  try {
    let fail!: () => void, asked = 0;
    const off = new Promise<never>((_, reject) => { fail = () => reject(new Error('Device is off')); }); off.catch(() => {});
    t.mock.method(c.devices as any, 'send', async () => ++asked === 1 ? off : localDeviceData(c.store.state, [], id, 'Peer'));
    const earlier = c.pollDevices(); await until(() => asked === 1);
    // The device answers from here on, but the running check already has its old answer.
    const refreshed = c.invoke({ type: 'devices.refresh' }); await new Promise(resolve => setTimeout(resolve, 50)); fail();
    await Promise.all([earlier, refreshed]);
    assert.equal(asked, 2); assert.equal(c.devices.snapshot().devices.find(device => device.id === id)?.online, true);
  } finally { await c.shutdown(); }
});
