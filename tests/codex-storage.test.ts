import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  appendFileSync, chmodSync, closeSync, constants, copyFileSync, existsSync, fstatSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, realpathSync,
  renameSync, statSync, symlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import { Controller, commandSchema } from '../electron/controller';
import { CodexStoragePolicy } from '../electron/codex-storage-policy';
import { StateFileWriter } from '../electron/state-file';
import { storageRoots } from '../electron/codex-storage-roots';
import { unwrapCommandResult } from '../shared/response-schema';
import type { StorageCommand, StorageEntry, StorageScan, StorageResult } from '../shared/codex-storage';
import { newCodexBinding } from '../electron/codex-binding';
import { UsageLedger } from '../electron/usage-ledger';
import { processBirth } from '../electron/external-sessions';
import { CodexRpc } from '../electron/rpc';
import { beginCodexRemoval, waitForCodexRemoval } from '../electron/codex-storage-lock';
import { exclusiveStagingLock, sharedStagingLock } from '../electron/staging-files';
import { volumeAddon } from '../electron/native-volume';
import { assertResumeFiles, type FileReference } from '../electron/file-publication';
import { codexHistoryRequest, prepareCodexResume } from '../electron/codex-resume';
import { TerminalRouting } from '../electron/terminal-routing';
import { storageFixture } from './fixtures/storage-home';
import { account, readStoredState, removeAccount, temporary } from './helpers';

const day = 86_400_000;
const host = { openFolder: async () => {}, pickDirectory: async () => null, setLaunchAtLogin: () => {},
  copyText: async () => {}, readText: async () => '' };

function setup(t: TestContext) {
  let controller: Controller;
  const root = realpathSync(temporary(t, () => controller.shutdown()));
  const data = join(root, '.swapdesk');
  const { home, binary, make } = storageFixture(root);
  const launch = () => {
    controller = new Controller(root, data, host, () => {});
    controller.store.state.settings.codexPath = binary;
    return controller;
  };
  const c = launch();
  async function call<C extends StorageCommand>(command: C): Promise<StorageResult<C>> {
    const value = await controller.invoke(command);
    return unwrapCommandResult(command, { ok: true, value }) as StorageResult<C>;
  }
  const locations = async () => (await call({ type: 'codexStorage.locations' })).locations;
  const scan = async () => {
    const [target] = await locations();
    const inventory = await call({ type: 'codexStorage.scan', location: target.id });
    assert.equal(inventory.issue, undefined);
    return inventory;
  };
  const review = (view: StorageScan, rows: StorageEntry[], days?: number) =>
    call({ type: 'codexStorage.review', scan: view.scan, keys: rows.map(row => row.key), days });
  return { root, data, home, c, binary, launch, call, make, scan, review, locations, requested: join(home, 'requested') };
}

test('storage reports the real scan stage and file count, then clears them before deletion or idle', async t => {
  const { make, call, scan, review } = setup(t);
  make(95);
  make(100, { archived: true });
  const status = { type: 'codexStorage.progress' } as const;
  const seen = new Map<string, StorageResult<typeof status>>();
  const send = CodexRpc.prototype.call;
  t.mock.method(CodexRpc.prototype, 'call', async function (this: CodexRpc, method: string, ...args: [unknown?, number?]) {
    if (!seen.has(method)) seen.set(method, await call(status));
    return send.call(this, method, ...args);
  });
  const inventory = await scan();
  const init = seen.get('initialize'), listing = seen.get('thread/list');
  assert.equal(init?.scanStep, 'connect');
  assert.equal(init?.filesFound, 2);
  assert.equal(listing?.scanStep, 'index');
  assert.equal(listing?.operation, init?.operation);
  assert.equal(listing?.phase, 'scanning');
  assert.equal(listing?.total, 0);
  const approval = await review(inventory, [inventory.rows[0]]);
  const result = await call({ type: 'codexStorage.delete', ticket: approval.ticket });
  assert.equal(result.deleted, 1);
  const deleting = seen.get('thread/delete');
  assert.equal(deleting?.phase, 'deleting');
  assert.equal(deleting?.total, 1);
  assert.equal(deleting?.scanStep, undefined);
  assert.equal(deleting?.filesFound, undefined);
  assert.throws(() => unwrapCommandResult(status, { ok: true, value: { ...deleting, scanStep: 'index' } }));
  assert.deepEqual(await call(status), { phase: 'idle', total: 0, processed: 0 });
});

test('storage waits for a ledger initialization that started while listing conversations', async t => {
  const { c, data, make, scan } = setup(t);
  make(120, { archived: true });
  make(65);
  make(1);
  const file = join(data, 'usage.sqlite');
  const send = CodexRpc.prototype.call;
  let pending: Promise<void> | undefined;
  t.mock.method(CodexRpc.prototype, 'call', async function (this: CodexRpc, method: string, ...args: [unknown?, number?]) {
    const reply = await send.call(this, method, ...args);
    if (method === 'thread/loaded/list') {
      UsageLedger.inspectSchema(data, undefined, true);
      assert.equal(statSync(file).size, 0);
      pending = c.analytics.prepareLedger('initialize');
    }
    return reply;
  });
  const inventory = await scan();
  assert.ok(pending);
  await pending;
  assert.ok(statSync(file).size > 0);
  assert.deepEqual(inventory.rows.map(row => row.reason), [undefined, undefined, undefined]);
});

test('storage scans can be cancelled while waiting for the ledger worker', { timeout: 15000 }, async t => {
  const { c, make, scan, call } = setup(t);
  make();
  let waiting!: () => void;
  const reached = new Promise<void>(resolve => { waiting = resolve; });
  const blocked = new Promise<void>(() => {});
  t.mock.getter(c.analytics, 'pendingMigration', () => { waiting(); return blocked; });
  const cancelled = assert.rejects(scan());
  await reached;
  const job = await call({ type: 'codexStorage.progress' });
  assert(job.operation && job.scanStep === 'references');
  await call({ type: 'codexStorage.cancel', operation: job.operation });
  await cancelled;
  assert.equal((await call({ type: 'codexStorage.progress' })).phase, 'idle');
});

test('storage never initializes an absent ledger or trusts an unexplained empty ledger', async t => {
  const { c, data, make, scan } = setup(t);
  make();
  const file = join(data, 'usage.sqlite');
  assert.equal((await scan()).rows[0].reason, undefined);
  assert.equal(existsSync(file), false);
  writeFileSync(file, '', { mode: 0o600, flag: 'wx' });
  assert.equal((await scan()).rows[0].reason, 'terminal-check');
  t.mock.getter(c.analytics, 'pendingMigration', () => Promise.reject(new Error('initialization failed')));
  assert.equal((await scan()).rows[0].reason, 'terminal-check');
  assert.equal(statSync(file).size, 0);
});

test('standalone storage distinguishes a missing CLI from unavailable cleanup support and recovers on rescan', async t => {
  const { c, binary, call, locations, make, scan, review, requested } = setup(t);
  const file = make(), [target] = await locations();
  assert.equal(c.store.state.accounts.length, 0);
  assert.equal(target.kind, 'default');
  const original = readFileSync(binary, 'utf8');
  for (const [issue, replacement] of [
    ['cli-unavailable', null],
    ['cli-unsupported', original.replace('app-server resume login', 'resume login')],
    ['cli-unsupported', original.replace('attachedToThreadId: {},', '')],
  ] as const) {
    if (replacement) writeFileSync(binary, replacement);
    c.store.state.settings.codexPath = replacement ? binary : binary + '.missing';
    const blocked = await call({ type: 'codexStorage.scan', location: target.id });
    assert.equal(blocked.issue, issue);
    assert.equal(blocked.rows.length, 1);
    await assert.rejects(review(blocked, blocked.rows));
  }
  writeFileSync(binary, original);
  const ready = await scan();
  assert.equal((await review(ready, ready.rows)).keys.length, 1);
  assert(existsSync(file.path));
  assert(!existsSync(requested));
});

test('plain Codex home: an approved selection deletes exactly the old files and cannot be replayed', async t => {
  const { c, make, call, locations, scan, review, home, requested } = setup(t);
  const old = make(), archived = make(91, { archived: true }), recent = make(1), untouched = make(120);
  assert.equal((await locations())[0].kind, 'default');
  await c.storageTick();
  assert(!existsSync(requested));
  const inventory = await scan();
  assert.equal(inventory.rows.length, 4);
  assert(!/secret fixture content|never copy this prompt/.test(JSON.stringify(inventory)));
  const rows = inventory.rows.filter(row => row.thread !== untouched.id);
  const approval = await review(inventory, rows, 30);
  assert.equal(approval.skipped[0].reason, 'recent');
  assert.equal(approval.keys.length, 2);
  assert.equal(approval.bytes, old.bytes + archived.bytes);
  assert.equal(approval.allocatedBytes, (statSync(old.path).blocks + statSync(archived.path).blocks) * 512);
  const later = make(140);
  const command = { type: 'codexStorage.delete', ticket: approval.ticket } as const;
  const result = await call(command);
  assert.deepEqual(result.deletedKeys, approval.keys);
  assert.equal(result.status, 'done');
  assert.equal(result.bytes, approval.bytes);
  assert(!existsSync(old.path) && !existsSync(archived.path));
  assert(existsSync(recent.path) && existsSync(untouched.path) && existsSync(later.path));
  assert.equal(readFileSync(requested, 'utf8').trim().split('\n').length, 2);
  await assert.rejects(call(command), /목록/);
  assert(!commandSchema.safeParse({ ...command, path: home }).success);
  assert(!commandSchema.safeParse({ type: 'codexStorage.scan', location: home }).success);
  assert(!commandSchema.safeParse({ type: 'codexStorage.review', scan: inventory.scan, keys: [rows[0].key, rows[0].key] }).success);
  assert.throws(() => unwrapCommandResult(command, { ok: true, value: { ...result, transcript: 'private' } }));
});

test('dependencies, duplicate rollouts, loaded threads and preserved items stay out of the ticket', async t => {
  const { make, call, home, scan, review, requested } = setup(t);
  const parent = make(), child = make(10, { archived: true, parent: parent.id });
  const duplicate = make(), copy = make(24, { id: duplicate.id, archived: true });
  const loaded = make(), kept = make();
  writeFileSync(join(home, 'mode'), 'loaded:' + loaded.id);
  const inventory = await scan();
  assert.equal(new Set(inventory.rows.map(row => row.key)).size, 6);
  const reason = (id: string) => inventory.rows.find(row => row.thread === id)!.reason;
  assert.equal(reason(parent.id), 'dependent');
  assert.equal(reason(child.id), 'dependent');
  assert.equal(reason(duplicate.id), 'duplicate');
  assert.equal(reason(loaded.id), 'active');
  const keys = inventory.rows.filter(row => row.thread === kept.id).map(row => row.key);
  const preserve = { type: 'codexStorage.keep', scan: inventory.scan, expected: null, keys, keep: true } as const;
  await call(preserve);
  await assert.rejects(call(preserve), /변경/);
  const approval = await review(inventory, inventory.rows);
  assert.equal(approval.keys.length, 0);
  assert(approval.skipped.some(row => row.reason === 'kept'));
  await assert.rejects(call({ type: 'codexStorage.delete', ticket: approval.ticket }));
  assert(!existsSync(requested));
  assert([parent, child, duplicate, copy, loaded, kept].every(item => existsSync(item.path)));
});

test('a temporary duplicate can neither lose an existing pin nor accept a path-only pin', async t => {
  const { root, make, call, scan, review } = setup(t);
  const original = make(), unpinned = make(), other = make();
  const first = await scan(), key = first.rows.find(row => row.thread === original.id)!.key;
  const set = { type: 'codexStorage.keep', scan: first.scan, keys: [key], expected: null, keep: true } satisfies StorageCommand;
  const { locations: [pinned] } = await call(set);
  const copy = make(100, { id: original.id, archived: true });
  make(100, { id: unpinned.id, archived: true });
  const second = await scan();
  const duplicates = second.rows.filter(row => row.reason === 'duplicate');
  assert.equal(duplicates.length, 4);
  for (const row of duplicates) {
    assert(row.pinLocked);
    assert.equal(row.kept, row.thread === original.id);
    await assert.rejects(call({ ...set, scan: second.scan, expected: pinned.rule!.revision, keys: [row.key], keep: !row.kept }));
  }
  const otherKey = second.rows.find(row => row.thread === other.id)!.key;
  const update = await call({ ...set, scan: second.scan, expected: pinned.rule!.revision, keys: [otherKey] });
  assert.deepEqual(update.locations[0].rule!.kept, [key, otherKey]);
  renameSync(copy.path, join(root, 'removed-duplicate'));
  const third = await scan(), kept = third.rows.find(row => row.thread === original.id)!;
  assert(!kept.pinLocked && kept.kept);
  assert.equal((await review(third, [kept])).skipped[0].reason, 'kept');
});

test('file identity, active readers, and new descendants are rechecked after approval', async t => {
  const { make, call, scan, review, requested } = setup(t);
  const changed = make(), open = make(), parent = make(), safe = make();
  const inventory = await scan();
  const approval = await review(inventory, inventory.rows);
  appendFileSync(changed.path, 'append\n');
  const late = make(1, { parent: parent.id });
  const fd = openSync(open.path, 'r');
  try {
    const result = await call({ type: 'codexStorage.delete', ticket: approval.ticket });
    assert.deepEqual(result.omitted.map(item => item.reason).sort(), ['active', 'changed', 'dependent']);
    assert.equal(result.status, 'partial');
    assert.equal(result.deleted, 1);
    assert.equal(readFileSync(requested, 'utf8').trim(), safe.id);
    assert([changed, open, parent, late].every(item => existsSync(item.path)));
  } finally { closeSync(fd); }
});

test('a reader opening a rollout during thread verification prevents the delete request', async t => {
  const { make, home, call, scan, review, requested } = setup(t);
  const item = make(), inventory = await scan();
  const ticket = await review(inventory, inventory.rows);
  assert.equal(ticket.keys.length, 1);
  writeFileSync(join(home, 'mode'), 'open-on-read');
  const result = await call({ type: 'codexStorage.delete', ticket: ticket.ticket });
  assert.equal(readFileSync(join(home, 'opened'), 'utf8'), item.id);
  assert.equal(result.deleted, 0);
  assert.deepEqual(result.omitted, [{ key: ticket.keys[0], reason: 'active' }]);
  assert(!existsSync(requested) && existsSync(item.path));
});

for (const initial of ['idle', 'user-idle'] as const) test(`a reader arriving during the final reference checks prevents deletion after ${initial}`, async t => {
  const { make, home, call, scan, review, requested } = setup(t);
  const item = make(), inventory = await scan();
  const ticket = await review(inventory, inventory.rows);
  assert.equal(ticket.keys.length, 1);
  writeFileSync(join(home, 'mode'), 'retained');
  const addon = volumeAddon(), check = addon?.rolloutUse;
  assert(addon && check);
  let reader: number | undefined;
  addon.rolloutUse = async (...args) => {
    const result = await check(...args);
    if (reader === undefined && (result === 'idle' || result === 'user-idle')) {
      reader = openSync(item.path, 'a');
      return initial;
    }
    return result;
  };
  try {
    const result = await call({ type: 'codexStorage.delete', ticket: ticket.ticket });
    assert.notEqual(reader, undefined);
    assert(!existsSync(requested) && existsSync(item.path));
    assert.deepEqual(result.omitted, [{ key: ticket.keys[0], reason: 'active' }]);
  } finally {
    addon.rolloutUse = check;
    if (reader !== undefined) closeSync(reader);
  }
});

for (const outcome of ['idle', 'unavailable', 'membership-change'] as const) test(`same-user reader check before removal handles ${outcome}`, async t => {
  const { make, call, scan, review, requested } = setup(t);
  const item = make(), inventory = await scan();
  const ticket = await review(inventory, inventory.rows);
  const addon = volumeAddon(), check = addon?.rolloutUse;
  assert(addon && check);
  let calls = 0;
  addon.rolloutUse = async () => {
    if (++calls === 2) {
      if (outcome === 'unavailable') return null;
      if (outcome === 'membership-change') make();
    }
    return 'user-idle';
  };
  try {
    const result = await call({ type: 'codexStorage.delete', ticket: ticket.ticket });
    assert.equal(calls, 2);
    if (outcome === 'idle') {
      assert.equal(readFileSync(requested, 'utf8').trim(), item.id);
      assert.equal(result.deleted, 1);
    } else {
      assert(!existsSync(requested) && existsSync(item.path));
      assert.deepEqual(result.omitted, [{ key: ticket.keys[0], reason: outcome === 'unavailable' ? outcome : 'changed' }]);
    }
  } finally { addon.rolloutUse = check; }
});

test('protection follows matching Codex threads between locations while schedules stay separate', async t => {
  const { c, root, make, locations, call, review } = setup(t);
  const file = make(), profile = account(root, { provider: 'codex' });
  c.store.state.accounts.push(profile);
  c.profileRoots.access(profile, [profile]);
  const folder = join(profile.directory, 'sessions/2026/04/01');
  mkdirSync(folder, { recursive: true });
  const copy = join(folder, file.path.split('/').at(-1)!);
  copyFileSync(file.path, copy);
  const targets = await locations();
  const first = targets.find(item => item.kind === 'default')!, second = targets.find(item => item.kind === 'account')!;
  assert(first && second && first.id !== second.id);
  const read = (location: string) => call({ type: 'codexStorage.scan', location });
  const original = await read(first.id);
  const keys = original.rows.map(row => row.key);
  assert.equal(keys.length, 1);
  const saved = await call({ type: 'codexStorage.keep', scan: original.scan, keys, keep: true, expected: null });
  await call({ type: 'codexStorage.policy', location: first.id,
    expected: saved.locations.find(item => item.id === first.id)!.rule!.revision, days: 30 });
  const other = await read(second.id);
  assert.equal(other.location.rule, undefined);
  assert.equal(other.rows[0].kept, true);
  assert.equal((await review(other, other.rows)).skipped[0].reason, 'kept');
  const updated = await call({ type: 'codexStorage.keep', scan: other.scan, keys, keep: false, expected: null });
  const rule = updated.locations.find(item => item.id === first.id)!.rule;
  assert.deepEqual(rule?.kept, []);
  assert.equal(rule.days, 30);
  assert.equal(updated.locations.find(item => item.id === second.id)!.rule, undefined);
  assert.equal((await review(other, other.rows)).keys.length, 1);
  assert.equal((await read(first.id)).rows[0].kept, false);
  assert(existsSync(file.path) && existsSync(copy));
});

for (const inventory of ['empty', 'recent', 'boundary', 'incomplete']) test(`automatic cleanup CLI use with ${inventory} inventory`, async t => {
  const { root, home, binary, c, make, call, scan, locations, requested } = setup(t);
  const now = Math.floor(Date.now() / 1000) * 1000;
  t.mock.method(Date, 'now', () => now);
  const list = await scan();
  await call({ type: 'codexStorage.policy', location: list.location.id, expected: null, days: 30 });
  await call({ type: 'codexStorage.release', scan: list.scan });
  if (inventory === 'recent' || inventory === 'boundary') {
    const restored = make(1, { archived: true }), touched = make();
    utimesSync(restored.path, 1, 1);
    utimesSync(touched.path, now / 1000, now / 1000);
    if (inventory === 'boundary') make(30);
  }
  if (inventory === 'incomplete') writeFileSync(join(home, 'sessions'), '');
  const trace = join(root, 'calls');
  writeFileSync(binary, readFileSync(binary, 'utf8').replace('const home =', `
    appendFileSync(join(fixtureRoot, 'calls'), args.join(' ') + '\\n');
    const home =`));
  await c.storageTick();
  const last = (await locations())[0].rule?.last;
  assert.equal(last?.status, inventory === 'incomplete' ? 'unavailable' : 'done');
  assert.equal(last.deleted, inventory === 'boundary' ? 1 : 0);
  assert.equal(last.skipped, 0);
  assert.equal(existsSync(requested), inventory === 'boundary');
  if (inventory === 'incomplete') return;
  if (inventory !== 'boundary') {
    assert(!existsSync(trace));
    await scan();
  }
  assert.match(readFileSync(trace, 'utf8'), /^app-server generate-json-schema /m);
  assert.match(readFileSync(trace, 'utf8'), /^app-server$/m);
});

test('an empty automatic scan cannot overwrite a policy changed after its initial checkpoint', async t => {
  const { c, call, scan, locations } = setup(t);
  const list = await scan();
  await call({ type: 'codexStorage.policy', location: list.location.id, expected: null, days: 30 });
  await call({ type: 'codexStorage.release', scan: list.scan });
  const checkpoint = CodexStoragePolicy.prototype.checkpoint;
  t.mock.method(CodexStoragePolicy.prototype, 'checkpoint', function (
    this: CodexStoragePolicy, ...args: Parameters<typeof checkpoint>
  ) {
    checkpoint.apply(this, args);
    this.configure(args[0], args[0].rule!.revision, 60);
  }, { times: 1 });
  await assert.rejects(c.storageTick());
  assert.equal((await locations())[0].rule?.days, 60);
});

test('automatic retention is opt-in, survives restart, is daily and honors pins across archive moves', async t => {
  const { make, c, scan, home, call, launch, locations, data, requested } = setup(t);
  const old = make(), pinned = make(), recent = make(3);
  const inventory = await scan();
  const keys = inventory.rows.filter(row => row.thread === pinned.id).map(row => row.key);
  const { locations: [location] } = await call({ type: 'codexStorage.keep', scan: inventory.scan, keys, expected: null, keep: true });
  assert.equal(location.rule?.days, null);
  assert(!JSON.stringify(c.snapshot()).includes(keys[0]));
  const policy = { type: 'codexStorage.policy', location: location.id, expected: location.rule!.revision, days: 30 } as const;
  for (const days of [0, 3651, 0.5, '10']) assert(!commandSchema.safeParse({ ...policy, days }).success);
  await call(policy);
  await c.storageTick();
  assert(!existsSync(requested));
  await c.shutdown();
  const restarted = launch();
  mkdirSync(join(home, 'archived_sessions'));
  const moved = join(home, 'archived_sessions', pinned.path.split('/').at(-1)!);
  renameSync(pinned.path, moved);
  await restarted.storageTick();
  const [after] = await locations();
  assert.equal(after.rule?.last?.status, 'done');
  assert.equal(after.rule?.last?.deleted, 1);
  assert.equal(after.rule?.last?.bytes, old.bytes);
  assert.deepEqual(after.rule?.kept, keys);
  assert(!existsSync(old.path) && existsSync(moved) && existsSync(recent.path));
  const added = make(50);
  await restarted.storageTick();
  assert(existsSync(added.path));
  assert.equal(statSync(join(data, 'codex-storage.json')).mode & 0o777, 0o600);
  await call({ ...policy, expected: after.rule!.revision, days: null });
  await restarted.shutdown();
  await launch().storageTick();
  assert(existsSync(added.path));
  assert.equal((await locations())[0].rule?.days, null);
});

function failStorageWrite(t: TestContext, data: string, at: number, directory = false) {
  const write = StateFileWriter.prototype.write;
  return t.mock.method(StateFileWriter.prototype, 'write', function (this: StateFileWriter, ...args: Parameters<typeof write>) {
    if (this.file !== join(data, 'codex-storage.json') || --at !== 0) return write.apply(this, args);
    const full = (): never => { throw Object.assign(new Error('ENOSPC /fixture/private-path'), { code: 'ENOSPC' }); };
    const writer = new StateFileWriter(this.file, directory ? {
      fsyncSync(fd) { if (fstatSync(fd).isDirectory()) full(); fsyncSync(fd); },
    } : { writeSync: full });
    return write.apply(writer, args);
  });
}

test('a full disk does not report a saved protection or expose a temporary path', async t => {
  const { data, make, scan, call, locations } = setup(t);
  make();
  const view = await scan();
  failStorageWrite(t, data, 1);
  await assert.rejects(call({ type: 'codexStorage.keep', scan: view.scan, expected: null, keys: [view.rows[0].key], keep: true }),
    { publication: 'not-published', message: /^저장 공간이 부족해 대화 정리 설정을 저장하지 못했습니다\. 공간을 확보한 뒤 다시 시도하세요\.$/ });
  assert.equal((await locations())[0].rule, undefined);
});

for (const automatic of [false, true]) for (const stage of ['before', 'after']) {
  test(`full disk ${stage} ${automatic ? 'automatic' : 'manual'} deletion preserves the durable restart decision`, async t => {
    const { data, c, make, scan, call, review, locations, requested, launch } = setup(t);
    const file = make(), view = await scan(), before = stage === 'before';
    await call({ type: 'codexStorage.policy', location: view.location.id, expected: null, days: 30 });
    const failure = failStorageWrite(t, data, before ? 1 : 2);
    if (automatic) {
      await call({ type: 'codexStorage.release', scan: view.scan });
      await assert.rejects(c.storageTick(), { publication: 'not-published', message: /^저장 공간이 부족해 대화 정리 설정을 저장하지 못했습니다\. 공간을 확보한 뒤 다시 시도하세요\.$/ });
      assert.equal((await locations())[0].receiptSpaceError, stage);
    } else {
      const { ticket } = await review(view, view.rows);
      const result = await call({ type: 'codexStorage.delete', ticket });
      assert.equal(result.receiptSpaceError, stage);
      assert.equal(result.deleted, before ? 0 : 1);
      assert.equal(result.allocatedBytes, before ? 0 : view.rows[0].allocatedBytes);
      assert.equal(result.status, before ? 'partial' : 'uncertain');
    }
    failure.mock.restore();
    assert.equal(existsSync(file.path), before);
    assert.equal(existsSync(requested), !before);
    const [current] = await locations();
    assert.equal(current.rule?.last?.status, before ? undefined : 'uncertain');
    await c.shutdown();
    const next = launch();
    await next.storageTick();
    const [again] = await locations();
    assert.equal(again.receiptSpaceError, undefined);
    assert.equal(again.rule?.last?.status, before ? 'done' : 'uncertain');
    assert.equal(readFileSync(requested, 'utf8').trim().split('\n').length, 1);
  });
}

for (const stage of ['before', 'after']) test(`full disk at directory sync ${stage} automatic deletion reports the published revision`, async t => {
  const { data, c, make, scan, call, locations, requested, launch } = setup(t);
  const file = make(), view = await scan(), before = stage === 'before';
  await call({ type: 'codexStorage.policy', location: view.location.id, expected: null, days: 30 });
  await call({ type: 'codexStorage.release', scan: view.scan });
  const failure = failStorageWrite(t, data, before ? 1 : 2, true);
  await assert.rejects(c.storageTick(), { publication: 'published-verified', message: /^저장 공간이 부족해/ });
  failure.mock.restore();
  const [current] = await locations();
  assert.equal(current.receiptSpaceError, stage);
  assert.equal(current.rule?.last?.status, before ? 'uncertain' : 'done');
  assert.equal(existsSync(file.path), before);
  await c.shutdown();
  await launch().storageTick();
  const [again] = await locations();
  assert.equal(again.receiptSpaceError, undefined);
  assert.deepEqual(again.rule, current.rule);
  assert.equal(existsSync(requested), !before);
});

test('a verified policy survives a directory sync warning and takes effect after closing the list', async t => {
  const { c, data, make, scan, call, locations, requested } = setup(t);
  await c.storageTick(); // No policy yet. The scheduler is asleep until a change.
  const recent = make(40), view = await scan();
  const write = StateFileWriter.prototype.write;
  const failure = t.mock.method(StateFileWriter.prototype, 'write', function (this: StateFileWriter, ...args: Parameters<typeof write>) {
    if (this.file !== join(data, 'codex-storage.json')) return write.apply(this, args);
    const writer = new StateFileWriter(this.file, { fsyncSync: fd => {
      if (fstatSync(fd).isDirectory()) throw new Error('fixture directory sync failure');
      fsyncSync(fd);
    } });
    return write.apply(writer, args);
  });
  await assert.rejects(call({ type: 'codexStorage.policy', location: view.location.id, expected: null, days: 45 }),
    { publication: 'published-verified' });
  failure.mock.restore();
  await c.storageTick();
  const [held] = await locations();
  assert.equal(held.rule?.days, 45);
  assert.equal(held.rule.last, undefined);
  await call({ type: 'codexStorage.release', scan: view.scan });
  await c.storageTick();
  const [checked] = await locations();
  assert.equal(checked.rule?.last?.status, 'done');
  assert.equal(checked.rule.last.deleted, 0);
  assert.ok(existsSync(recent.path) && !existsSync(requested));
});

test('an unconfirmed reply stops the automatic policy, including after process restart', async t => {
  const { c, home, scan, call, make, locations, requested, launch } = setup(t);
  const files = [make(), make()];
  writeFileSync(join(home, 'mode'), 'lost');
  const inventory = await scan();
  await call({ type: 'codexStorage.policy', location: inventory.location.id, expected: null, days: 14 });
  await call({ type: 'codexStorage.release', scan: inventory.scan });
  await c.storageTick();
  const [after] = await locations();
  assert.equal(after.rule?.last?.status, 'uncertain');
  assert.equal(after.rule?.last?.deleted, 0);
  assert.equal(after.rule?.last?.skipped, 2);
  assert.equal(files.filter(item => existsSync(item.path)).length, 1);
  const first = readFileSync(requested, 'utf8');
  assert.equal(first.trim().split('\n').length, 1);
  await c.shutdown();
  const second = launch();
  await second.storageTick();
  assert.equal(readFileSync(requested, 'utf8'), first);
});

for (const mode of ['manual', 'automatic']) test(`an unexpected deletion during the next ${mode} read stops automatic retries across restart`, async t => {
  const { c, home, scan, review, call, make, locations, requested, launch } = setup(t);
  const files = [make(), make()];
  writeFileSync(join(home, 'mode'), 'late-cascade');
  const inventory = await scan();
  await call({ type: 'codexStorage.policy', location: inventory.location.id, expected: null, days: 14 });
  if (mode === 'automatic') {
    await call({ type: 'codexStorage.release', scan: inventory.scan });
    await c.storageTick();
  } else {
    const approval = await review(inventory, inventory.rows);
    const result = await call({ type: 'codexStorage.delete', ticket: approval.ticket });
    assert.equal(result.status, 'uncertain');
  }
  const [after] = await locations();
  assert.equal(after.rule?.last?.status, 'uncertain');
  assert.equal(after.rule.last.deleted, 1);
  assert.equal(after.rule.last.skipped, 1);
  const first = readFileSync(requested, 'utf8').trim();
  assert.deepEqual(files.map(file => existsSync(file.path)), files.map(file => file.id !== first));
  await c.shutdown();
  writeFileSync(join(home, 'mode'), '');
  const later = Date.now() + 2 * day;
  t.mock.method(Date, 'now', () => later);
  await launch().storageTick();
  assert.equal(readFileSync(requested, 'utf8').trim(), first);
});

test('the provider success reply alone cannot claim disk savings', async t => {
  const { make, home, scan, call, review } = setup(t);
  const selected = make();
  writeFileSync(join(home, 'mode'), 'retained');
  const inventory = await scan(), approval = await review(inventory, inventory.rows);
  const result = await call({ type: 'codexStorage.delete', ticket: approval.ticket });
  assert.equal(result.status, 'uncertain');
  assert.equal(result.deleted + result.bytes + result.allocatedBytes, 0);
  assert(existsSync(selected.path));
});

test('an unexpected deletion notice stops the batch without counting unverified bytes', async t => {
  const { make, home, requested, scan, call, review } = setup(t);
  const files = [make(), make()];
  const list = await scan(), ticket = await review(list, list.rows);
  writeFileSync(join(home, 'mode'), 'cascade');
  const result = await call({ type: 'codexStorage.delete', ticket: ticket.ticket });
  assert.equal(result.status, 'uncertain');
  assert.equal(result.bytes + result.deleted, 0);
  assert.deepEqual(result.omitted, [
    { key: ticket.keys[0], reason: 'uncertain' },
    { key: ticket.keys[1], reason: 'unattempted' },
  ]);
  assert.equal(files.filter(file => existsSync(file.path)).length, 1);
  assert.equal(readFileSync(requested, 'utf8').trim().split('\n').length, 1);
});

test('an automation attached during deletion retains its source and stops the batch', async t => {
  const { make, home, scan, review, call, requested } = setup(t);
  const first = make(), next = make(), original = readFileSync(first.path);
  const view = await scan();
  const ordered = [first, next].map(item => view.rows.find(row => row.thread === item.id)!);
  const approval = await review(view, ordered);
  writeFileSync(join(home, 'mode'), 'protect:' + first.id);
  const outcome = await call({ type: 'codexStorage.delete', ticket: approval.ticket });
  assert.equal(outcome.status, 'uncertain');
  assert.equal(outcome.deleted, 0);
  assert.deepEqual(outcome.omitted.map(item => item.reason), ['restored', 'unattempted']);
  assert.equal(readFileSync(requested, 'utf8').trim(), first.id);
  assert.deepEqual(readFileSync(first.path), original);
  assert(existsSync(next.path));
  assert.equal((await scan()).rows.find(item => item.thread === first.id)?.reason, 'dependent');
});

test('a new write to the selected rollout at handoff survives unlink and keeps later files', async t => {
  const { make, scan, review, call, requested } = setup(t);
  const first = make(), next = make(), original = readFileSync(first.path, 'utf8');
  const addition = JSON.stringify({ type: 'event_msg', payload: { type: 'turn_started' } }) + '\n';
  const view = await scan();
  const approval = await review(view, [first, next].map(item => view.rows.find(row => row.thread === item.id)!));
  const send = CodexRpc.prototype.call;
  t.mock.method(CodexRpc.prototype, 'call', async function (this: CodexRpc, ...args: Parameters<typeof send>) {
    if (args[0] === 'thread/delete') appendFileSync(first.path, addition);
    return send.apply(this, args);
  });
  const outcome = await call({ type: 'codexStorage.delete', ticket: approval.ticket });
  assert.equal(outcome.status, 'uncertain');
  assert.equal(outcome.deleted, 0);
  assert.deepEqual(outcome.omitted.map(item => item.reason), ['restored', 'unattempted']);
  assert.equal(readFileSync(requested, 'utf8').trim(), first.id);
  assert.equal(readFileSync(first.path, 'utf8'), original + addition);
  assert(existsSync(next.path));
});

test('an in-place write with the same length and modification time survives the CLI handoff', async t => {
  const { make, scan, review, call, requested } = setup(t);
  const first = make(), next = make();
  const changed = readFileSync(first.path, 'utf8').replace('response_item', 'RESPONSE_ITEM');
  assert.equal(Buffer.byteLength(changed), first.bytes);
  const date = Math.floor(Date.now() / 1000) - 90 * 86400;
  utimesSync(first.path, date, date);
  const before = statSync(first.path, { bigint: true });
  const view = await scan();
  const approval = await review(view, [first, next].map(item => view.rows.find(row => row.thread === item.id)!));
  const send = CodexRpc.prototype.call;
  t.mock.method(CodexRpc.prototype, 'call', function (this: CodexRpc, ...args: Parameters<typeof send>) {
    if (args[0] === 'thread/delete' && (args[1] as { threadId: string }).threadId === first.id) {
      writeFileSync(first.path, changed, { flag: 'r+' });
      utimesSync(first.path, date, date);
      const after = statSync(first.path, { bigint: true });
      assert.deepEqual([after.ino, after.size, after.mtimeNs], [before.ino, before.size, before.mtimeNs]);
    }
    return send.apply(this, args);
  });
  const result = await call({ type: 'codexStorage.delete', ticket: approval.ticket });
  assert.equal(result.status, 'uncertain');
  assert.equal(result.deleted + result.allocatedBytes + result.bytes, 0);
  assert.deepEqual(result.omitted.map(row => row.reason), ['restored', 'unattempted']);
  assert.equal(readFileSync(requested, 'utf8').trim(), first.id);
  assert.equal(readFileSync(first.path, 'utf8'), changed);
  assert(existsSync(next.path));
});

test('a missing unlink event cannot confirm removal or restore an unchanged file', async t => {
  const { make, scan, review, call, requested } = setup(t);
  const first = make(), next = make();
  const view = await scan();
  const approval = await review(view, [first, next].map(item => view.rows.find(row => row.thread === item.id)!));
  const native = volumeAddon();
  assert(native?.rolloutMayHaveChanged);
  const check = native.rolloutMayHaveChanged;
  let watcher: number | undefined;
  native.rolloutMayHaveChanged = (_source, watch) => { watcher = watch.fd; return null; };
  try {
    const result = await call({ type: 'codexStorage.delete', ticket: approval.ticket });
    assert.equal(result.status, 'uncertain');
    assert.equal(result.deleted + result.allocatedBytes + result.bytes, 0);
    assert.deepEqual(result.omitted.map(row => row.reason), ['uncertain', 'unattempted']);
    assert.equal(readFileSync(requested, 'utf8').trim(), first.id);
    assert(!existsSync(first.path) && existsSync(next.path));
    assert.notEqual(watcher, undefined);
  } finally { native.rolloutMayHaveChanged = check; }
});

test('a rollout moved out of the folder during deletion does not count as reclaimed space', async t => {
  const { make, home, scan, review, call } = setup(t);
  const first = make(), moved = join(home, 'moved');
  const original = readFileSync(first.path);
  const view = await scan(), approval = await review(view, view.rows);
  writeFileSync(join(home, 'mode'), 'retained');
  const send = CodexRpc.prototype.call;
  t.mock.method(CodexRpc.prototype, 'call', async function (this: CodexRpc, ...args: Parameters<typeof send>) {
    const response = await send.apply(this, args);
    if (args[0] === 'thread/delete') renameSync(first.path, moved);
    return response;
  });
  const outcome = await call({ type: 'codexStorage.delete', ticket: approval.ticket });
  assert.equal(outcome.status, 'uncertain');
  assert.equal(outcome.deleted + outcome.bytes + outcome.allocatedBytes, 0);
  assert.equal(existsSync(first.path), false);
  assert.deepEqual(readFileSync(moved), original);
});

test('the next file stays on disk if a new automation refers to it while the first request is in flight', async t => {
  const { make, home, scan, review, call, requested } = setup(t);
  const first = make(), next = make();
  const list = await scan();
  const order = [first, next].map(file => list.rows.find(row => row.thread === file.id)!);
  const ticket = await review(list, order);
  writeFileSync(join(home, 'mode'), 'protect:' + next.id);
  const outcome = await call({ type: 'codexStorage.delete', ticket: ticket.ticket });
  assert.equal(outcome.deleted, 1);
  assert.deepEqual(outcome.omitted, [{ key: order[1].key, reason: 'dependent' }]);
  assert.equal(readFileSync(requested, 'utf8').trim(), first.id);
  assert(!existsSync(first.path) && existsSync(next.path));
});

test('a conversation continued after its project moved can be deleted, and work in either folder protects it', async t => {
  const { c, make, root, call, locations, review } = setup(t), moved = join(root, 'moved project');
  const file = make(), profile = account(root, { provider: 'codex' });
  c.store.state.accounts.push(profile);
  c.profileRoots.access(profile, [profile]);
  const folder = join(profile.directory, 'sessions/2026/04/01'), path = join(folder, basename(file.path));
  mkdirSync(folder, { recursive: true });
  renameSync(file.path, path);
  writeFileSync(join(profile.directory, 'mode'), 'moved:' + moved);
  const scan = async () => call({ type: 'codexStorage.scan', location: (await locations()).find(item => item.kind === 'account')!.id });

  const [row] = (await scan()).rows;
  assert.equal(row.reason, undefined); assert.equal(row.project, moved);
  t.mock.method(c.externalSessions, 'poll', async () => {}); // Keep the observed work below through each scan.
  for (const project of [root, moved].map(folder => basename(folder))) {
    c.externalSessions.work = [{ id: randomUUID(), accountId: profile.id, provider: 'codex', name: '', email: null, identity: null, project, state: 'running', startedAt: 1 }];
    assert.equal((await scan()).rows[0].reason, 'active', project);
  }
  c.externalSessions.work = [];

  const list = await scan(), ticket = await review(list, list.rows);
  assert.equal((await call({ type: 'codexStorage.delete', ticket: ticket.ticket })).status, 'done');
  assert(!existsSync(path));
});

test('external resumes before and after selection protect only their exact conversation', async t => {
  const { make, root, data, requested, scan, call, review } = setup(t);
  const first = make(), second = make();
  const profile = account(root, { provider: 'codex' }), owner = { pid: process.pid, birth: processBirth(process.pid) };
  UsageLedger.startTerminal(data, profile, first.id, root, 0, owner);
  const list = await scan(), ticket = await review(list, list.rows);
  assert.equal(list.rows.find(row => row.thread === first.id)!.reason, 'active');
  assert.equal(ticket.keys.length, 1);
  UsageLedger.startTerminal(data, profile, second.id, root, 0, owner);
  const result = await call({ type: 'codexStorage.delete', ticket: ticket.ticket });
  assert.equal(result.status, 'partial');
  assert.equal(result.omitted[0].reason, 'active');
  assert(!existsSync(requested) && existsSync(first.path) && existsSync(second.path));
});

test('a terminal resume during the final reference check protects the file and its listing', async t => {
  const { c, root, data, requested, scan, review, call, files, sessions } = managedConversations(t, false);
  const list = await scan();
  const row = list.rows.find(item => item.thread === files[0].id)!;
  const ticket = await review(list, [row]);
  assert.deepEqual(ticket.keys, [row.key]);
  // The catalogue asks about all files. Only the final guard asks about this one.
  const post = Worker.prototype.postMessage;
  let resumed = false;
  t.mock.method(Worker.prototype, 'postMessage', function (this: Worker, ...args: Parameters<typeof post>) {
    const [message] = args;
    if (!resumed && message?.rows?.length === 1 && message.rows[0][0] === row.thread) {
      UsageLedger.startTerminal(data, c.store.state.accounts[0], files[0].id, root, 0,
        { pid: process.pid, birth: processBirth(process.pid) });
      resumed = true;
    }
    return post.apply(this, args);
  });
  const result = await call({ type: 'codexStorage.delete', ticket: ticket.ticket });
  assert(resumed);
  assert.equal(result.deleted, 0);
  assert.equal(result.status, 'partial');
  assert.deepEqual(result.omitted, [{ key: row.key, reason: 'terminal-check' }]);
  assert(!existsSync(requested) && existsSync(files[0].path));
  assert.deepEqual(c.store.state.sessions.map(item => item.id), sessions.map(item => item.id));

  const ledger = new UsageLedger(data);
  try { ledger.end(ledger.openExternal()[0].id, 'stopped'); }
  finally { ledger.close(); }
  const fresh = await scan();
  const again = await review(fresh, fresh.rows.filter(item => item.thread === row.thread));
  const done = await call({ type: 'codexStorage.delete', ticket: again.ticket });
  assert.equal(done.deleted, 1);
  assert.equal(readFileSync(requested, 'utf8').trim(), row.thread);
  assert.deepEqual(c.store.state.sessions.map(item => item.id), sessions.slice(1).map(item => item.id));
});

test('the latest rule can be turned off after a partial manual deletion without losing protected conversations', async t => {
  const { c, make, scan, call, locations, review, requested, launch } = setup(t);
  const first = make(), busy = make(), pinned = make();
  const { view } = await call({ type: 'codexStorage.locations', open: true });
  assert(view);
  const list = await scan(), location = list.location.id;
  const key = list.rows.find(row => row.thread === pinned.id)!.key;
  const pin = await call({ type: 'codexStorage.keep', scan: list.scan, expected: null, keys: [key], keep: true });
  const policy = { type: 'codexStorage.policy', location } as const;
  const enabled = await call({ ...policy, expected: pin.locations[0].rule!.revision, days: 30 });
  const initial = enabled.locations[0].rule!.revision;
  const ticket = await review(list, [first, busy].map(file => list.rows.find(row => row.thread === file.id)!));
  assert.equal(ticket.keys.length, 2);
  const reader = openSync(busy.path, 'r');
  try {
    const result = await call({ type: 'codexStorage.delete', ticket: ticket.ticket });
    assert.equal(result.status, 'partial');
    assert.equal(result.deleted, 1);
    assert.deepEqual(result.omitted, [{ key: ticket.keys[1], reason: 'active' }]);
  } finally { closeSync(reader); }
  await c.storageTick();
  const [latest] = await locations();
  assert.equal(latest.rule?.days, 30);
  assert.notEqual(latest.rule.revision, initial);
  await assert.rejects(call({ ...policy, expected: initial, days: null }));
  await call({ ...policy, expected: latest.rule.revision, days: null });
  await call({ type: 'codexStorage.release', view });
  await c.shutdown();
  await launch().storageTick();
  const [after] = await locations();
  assert.equal(after.rule?.days, null);
  assert.deepEqual(after.rule.kept, [key]);
  assert.equal(readFileSync(requested, 'utf8').trim(), first.id);
  assert(!existsSync(first.path) && existsSync(busy.path) && existsSync(pinned.path));
});

test('auto-delete stays on hold across location changes and an interrupted rescan until the current dialog closes', async t => {
  const { c, make, scan, call, requested } = setup(t);
  const file = make();
  const open = () => call({ type: 'codexStorage.locations', open: true });
  const first = await open(), list = await scan();
  assert(first.view);
  await call({ type: 'codexStorage.policy', location: list.location.id, expected: null, days: 30 });
  const refresh = assert.rejects(call({ type: 'codexStorage.scan', location: list.location.id }));
  const job = await call({ type: 'codexStorage.progress' });
  assert(job.operation && !job.automatic);
  await call({ type: 'codexStorage.cancel', operation: job.operation });
  await refresh;
  await call({ type: 'codexStorage.release', scan: list.scan });
  await c.storageTick();
  assert(!existsSync(requested) && existsSync(file.path));

  const second = await open();
  assert(second.view && second.view !== first.view);
  await call({ type: 'codexStorage.release', view: first.view });
  assert.equal(await call({ type: 'codexStorage.touch', view: first.view }), false);
  assert.equal(await call({ type: 'codexStorage.touch', view: second.view }), true);
  await c.storageTick();
  assert(!existsSync(requested) && existsSync(file.path));
  await call({ type: 'codexStorage.release', view: second.view });
  await c.storageTick();
  assert.equal(readFileSync(requested, 'utf8').trim(), file.id);
  assert(!existsSync(file.path));
});

test('the storage dialog hold expires if the renderer stops renewing it', async t => {
  const { call } = setup(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { view } = await call({ type: 'codexStorage.locations', open: true });
  assert(view);
  t.mock.timers.tick(20 * 60_000);
  assert.equal(await call({ type: 'codexStorage.touch', view, scan: randomUUID() }), false);
  t.mock.timers.tick(20 * 60_000);
  assert.equal(await call({ type: 'codexStorage.touch', view }), true);
  t.mock.timers.tick(31 * 60_000);
  assert.equal(await call({ type: 'codexStorage.touch', view }), false);
  t.mock.timers.reset();
});

test('only the current scan can retain a view and a previous cancellation cannot interrupt a new automatic job', async t => {
  const { c, make, home, requested, scan, call, locations } = setup(t);
  const files = [make(), make()];
  writeFileSync(join(home, 'mode'), 'pause');
  const stale = await scan(), list = await scan();
  assert.equal(await call({ type: 'codexStorage.touch', scan: stale.scan }), false);
  assert.equal(await call({ type: 'codexStorage.touch', scan: list.scan }), true);
  assert(!commandSchema.safeParse({ type: 'codexStorage.cancel' }).success);
  await call({ type: 'codexStorage.policy', location: list.location.id, expected: null, days: 30 });
  await call({ type: 'codexStorage.release', scan: list.scan });
  const pending = c.storageTick();
  await call({ type: 'codexStorage.cancel', operation: randomUUID() });
  for (let i = 0; i < 1250 && !existsSync(requested); i++) await delay(10);
  assert(existsSync(requested));
  const job = await call({ type: 'codexStorage.progress' });
  assert(job.operation && job.automatic);
  assert.equal(job.location, list.location.id);
  assert.equal(job.phase, 'deleting');
  await call({ type: 'codexStorage.cancel', operation: job.operation });
  await pending;
  const [after] = await locations();
  assert.equal(after.rule?.last?.deleted, 1);
  assert.equal(after.rule?.last?.status, 'paused');
  assert.equal(files.filter(item => existsSync(item.path)).length, 1);
});

test('pausing an automatic scan before any request stays paused across ticks and restart', async t => {
  const { c, make, scan, call, locations, launch, requested } = setup(t);
  const file = make();
  const list = await scan();
  await call({ type: 'codexStorage.policy', location: list.location.id, expected: null, days: 30 });
  await call({ type: 'codexStorage.release', scan: list.scan });
  const pending = c.storageTick();
  const current = await call({ type: 'codexStorage.progress' });
  assert(current.operation && current.automatic && current.phase === 'scanning');
  await call({ type: 'codexStorage.cancel', operation: current.operation });
  await pending;
  const [paused] = await locations();
  assert.equal(paused.rule?.last?.status, 'paused');
  assert.equal(paused.rule.last.deleted, 0);
  await c.storageTick();
  await c.shutdown();
  const restarted = launch();
  await restarted.storageTick();
  assert.equal((await locations())[0].rule?.revision, paused.rule.revision);
  assert(!existsSync(requested) && existsSync(file.path));
  const refreshed = await scan();
  await call({ type: 'codexStorage.policy', location: refreshed.location.id, expected: paused.rule.revision, days: 30 });
  await restarted.storageTick();
  assert(existsSync(file.path));
  await call({ type: 'codexStorage.release', scan: refreshed.scan });
  await restarted.storageTick();
  assert.equal((await locations())[0].rule?.last?.status, 'done');
  assert(!existsSync(file.path));
});

test('pause from the last visible automatic progress still protects the next day after restart', async t => {
  const { c, make, scan, call, locations, launch, requested } = setup(t);
  const file = make(29.5), list = await scan();
  const policy = { type: 'codexStorage.policy', location: list.location.id, days: 30 } as const;
  await call({ ...policy, expected: null });
  await call({ type: 'codexStorage.release', scan: list.scan });
  const pending = c.storageTick();
  const { view } = await call({ type: 'codexStorage.locations', open: true });
  const job = await call({ type: 'codexStorage.progress' });
  assert(view && job.operation && job.automatic);
  await pending;
  const [finished] = await locations();
  const last = finished.rule?.last;
  assert.equal(last?.status, 'done');
  // Completion may precede the next renderer poll while the pause button is still visible.
  const stop = { type: 'codexStorage.cancel', operation: job.operation } as const;
  await call(stop);
  await call({ type: 'codexStorage.release', view });
  await c.shutdown();
  const now = Date.now() + day;
  t.mock.method(Date, 'now', () => now);
  const restarted = launch();
  await restarted.storageTick();
  assert(existsSync(file.path) && !existsSync(requested));
  const [paused] = await locations();
  assert.deepEqual(paused.rule?.last, { ...last, status: 'paused' });
  const fresh = await scan();
  await call({ ...policy, expected: paused.rule!.revision });
  await call(stop);
  await call({ type: 'codexStorage.release', scan: fresh.scan });
  await restarted.storageTick();
  assert(!existsSync(file.path));
});

for (const phase of ['scanning', 'closing']) test(`a failed pause receipt while ${phase} leaves automatic cleanup stopped across restart`, async t => {
  const { c, make, scan, call, locations, launch, requested } = setup(t);
  const file = make(90, phase === 'closing' ? { parent: randomUUID() } : {}), list = await scan();
  await call({ type: 'codexStorage.policy', location: list.location.id, expected: null, days: 30 });
  await call({ type: 'codexStorage.release', scan: list.scan });
  const original = CodexStoragePolicy.prototype.checkpoint;
  const method = t.mock.method(CodexStoragePolicy.prototype, 'checkpoint', function (
    this: CodexStoragePolicy, ...args: Parameters<typeof original>
  ) {
    if (args[1]?.status === 'paused') throw new Error('pause receipt unavailable');
    original.apply(this, args);
  });
  const pause = async () => {
    const current = await call({ type: 'codexStorage.progress' });
    assert(current.operation && current.automatic);
    assert.equal(current.phase, phase === 'closing' ? 'deleting' : 'scanning');
    await call({ type: 'codexStorage.cancel', operation: current.operation });
  };
  if (phase === 'closing') {
    const close = CodexRpc.prototype.close;
    t.mock.method(CodexRpc.prototype, 'close', async function (this: CodexRpc) {
      const exit = close.call(this);
      try { await pause(); } finally { await exit; }
    }, { times: 1 });
  }
  const pending = c.storageTick();
  if (phase === 'scanning') await pause();
  await assert.rejects(pending, /pause receipt unavailable/);
  method.mock.restore();
  const [stopped] = await locations();
  assert.equal(stopped.rule?.last?.status, 'uncertain');
  await c.shutdown();
  const tomorrow = Date.now() + day;
  t.mock.method(Date, 'now', () => tomorrow);
  const restarted = launch();
  await restarted.storageTick();
  const [after] = await locations();
  assert.deepEqual(after.rule, stopped.rule);
  assert(!existsSync(requested) && existsSync(file.path));
});

test('automatic cleanup reports unverified old entries separately from recent and retained entries', async t => {
  const { c, make, scan, call, locations, home, requested } = setup(t);
  const files = [make(), make(1), make(60)], list = await scan();
  const pinned = list.rows.find(row => row.thread === files[2].id)!;
  const saved = await call({ type: 'codexStorage.keep', scan: list.scan, expected: null, keys: [pinned.key], keep: true });
  await call({ type: 'codexStorage.policy', location: list.location.id, expected: saved.locations[0].rule!.revision, days: 30 });
  await call({ type: 'codexStorage.release', scan: list.scan });
  const job = join(home, 'automations/check');
  mkdirSync(job, { recursive: true, mode: 0o700 });
  writeFileSync(join(job, 'automation.toml'), 'kind = "heartbeat"', { mode: 0o600 });
  await c.storageTick();
  const [after] = await locations();
  assert.equal(after.rule?.last?.status, 'partial');
  assert.equal(after.rule.last.skipped, 1);
  assert.equal(after.rule.last.deleted, 0);
  assert(!existsSync(requested) && files.every(file => existsSync(file.path)));
});

test('a nonempty or read-only cleanup file still serializes launches but never authorizes deletion', async t => {
  for (const [content, mode] of [['preserve me', 0o600], ['', 0o400]] as const) {
    const data = temporary(t), file = join(data, 'codex-cleanup.lock');
    writeFileSync(file, content, { mode });
    const before = statSync(file);
    const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | exclusiveStagingLock);
    const ready = waitForCodexRemoval(data).then(() => true);
    try { assert.equal(await Promise.race([ready, delay(30, false)]), false); }
    finally { closeSync(fd); }
    assert(await ready);
    assert.throws(() => beginCodexRemoval(data), /codex-cleanup\.lock/);
    const after = statSync(file);
    assert.equal(after.ino, before.ino);
    assert.equal(after.ctimeMs, before.ctimeMs);
    assert.equal(readFileSync(file, 'utf8'), content);
  }
});

test('launch and removal both require a readable single-link regular cleanup file when present', async t => {
  for (const kind of ['directory', 'linked', 'unreadable']) {
    if (kind === 'unreadable' && process.getuid?.() === 0) continue;
    const data = temporary(t), file = join(data, 'codex-cleanup.lock');
    if (kind === 'directory') mkdirSync(file);
    else {
      writeFileSync(file, '', { mode: kind === 'unreadable' ? 0 : 0o600 });
      if (kind === 'linked') linkSync(file, join(data, 'copy'));
    }
    const guided = (error: unknown) => error instanceof Error && error.message.includes('codex-cleanup.lock') && !error.message.includes(data);
    await assert.rejects(waitForCodexRemoval(data), guided);
    assert.throws(() => beginCodexRemoval(data), guided);
  }
});

test('an unusable cleanup file names itself in the result and activity instead of an unexplained failure', async t => {
  const { c, make, data, scan, call, review, requested } = setup(t);
  const file = make(), inventory = await scan(), approval = await review(inventory, inventory.rows);
  writeFileSync(join(data, 'codex-cleanup.lock'), 'preserve me', { mode: 0o600 });
  const result = await call({ type: 'codexStorage.delete', ticket: approval.ticket });
  assert(existsSync(file.path) && !existsSync(requested));
  assert.deepEqual(result.omitted.map(item => item.reason), ['failed']);
  assert.match(result.detail!, /codex-cleanup\.lock/);
  assert.match(c.store.state.activities[0].detail!, /codex-cleanup\.lock/);
});

test('a scan reports why the CLI could not be checked instead of asking for another CLI', async t => {
  const { c, binary, make, locations, call } = setup(t); make();
  const [target] = await locations();
  // The schema was written, but reading it back fails.
  writeFileSync(binary, readFileSync(binary, 'utf8').replace('const args =', `
if (process.argv.includes('generate-json-schema')) {
  const { mkdirSync } = await import('node:fs');
  mkdirSync(process.argv.at(-1) + '/v2/ThreadDeleteParams.json', { recursive: true });
  process.exit(0);
}
const args =`));
  const blocked = await call({ type: 'codexStorage.scan', location: target.id });
  assert.equal(blocked.issue, 'connect');
  assert.match(blocked.detail!, /EISDIR/);
  assert.match(c.store.state.activities[0].detail!, /EISDIR/);
});

test('what Codex wrote before it stopped stays out of the activity, and the same failure is recorded once', async t => {
  const { c, binary, make, locations, call } = setup(t); make();
  const [target] = await locations();
  writeFileSync(binary, readFileSync(binary, 'utf8').replace('const args =', `
if (process.argv[2] === 'app-server' && process.argv[3] !== 'generate-json-schema') {
  process.stderr.write(new Date().toISOString() + ' ERROR login owner@example.test failed while sending "private question about my work"\\n');
  process.exit(3);
}
const args =`));
  for (let round = 0; round < 3; round++) await call({ type: 'codexStorage.scan', location: target.id });
  const records = readStoredState(c.dataDirectory).activities;
  assert.doesNotMatch(JSON.stringify(records), /owner@example\.test|private question/);
  assert.deepEqual(records.map(record => record.detail), ['Codex 연결이 종료되었습니다.\nexit 3']);
});

test('a protection record that blocks cleanup is named with its path', async t => {
  const { make, home, scan } = setup(t); make();
  mkdirSync(join(home, 'automations/daily'), { recursive: true, mode: 0o700 });
  writeFileSync(join(home, 'automations/daily/automation.toml'), 'name = "x"\n'); chmodSync(join(home, 'automations/daily/automation.toml'), 0o664);
  const inventory = await scan();
  assert.deepEqual(inventory.rows.map(row => row.reason), ['incomplete']);
  assert.match(inventory.detail!, /권한.*automations\/daily\/automation\.toml/);
});

test('a simultaneous Codex launch check prevents handing a removal to the CLI', async t => {
  const { make, data, scan, call, review, requested } = setup(t);
  const first = make(), second = make();
  const inventory = await scan(), approval = await review(inventory, inventory.rows);
  const fd = openSync(join(data, 'codex-cleanup.lock'), constants.O_RDONLY | constants.O_CREAT | constants.O_NONBLOCK | sharedStagingLock, 0o600);
  try {
    const result = await call({ type: 'codexStorage.delete', ticket: approval.ticket });
    assert(!existsSync(requested));
    assert(existsSync(first.path) && existsSync(second.path));
    assert.equal(result.status, 'partial');
    assert.deepEqual(result.omitted.map(item => item.reason), ['unavailable', 'unattempted']);
  } finally { closeSync(fd); }
  const renewed = await scan(), single = await review(renewed, [renewed.rows[0]]);
  assert.equal((await call({ type: 'codexStorage.delete', ticket: single.ticket })).deleted, 1);
});

test('cancellation finishes the in-flight request and stops before the next selected conversation', async t => {
  const { make, home, scan, call, review, requested } = setup(t);
  const files = [make(), make(), make()];
  writeFileSync(join(home, 'mode'), 'pause');
  const inventory = await scan(), approval = await review(inventory, inventory.rows);
  const result = call({ type: 'codexStorage.delete', ticket: approval.ticket });
  for (let i = 0; i < 500 && !existsSync(requested); i++) await delay(10);
  assert(existsSync(requested));
  const current = await call({ type: 'codexStorage.progress' });
  assert.equal(current.phase, 'deleting');
  assert.equal(current.automatic, false);
  assert(current.operation);
  await call({ type: 'codexStorage.cancel', operation: current.operation });
  const outcome = await result;
  assert.equal(outcome.status, 'cancelled');
  assert.equal(outcome.deleted, 1);
  assert.equal(outcome.skipped, 2);
  assert.deepEqual(outcome.omitted, approval.keys.slice(1).map(key => ({ key, reason: 'cancelled' })));
  assert.equal(outcome.bytes, files[0].bytes);
  assert.equal(files.filter(item => existsSync(item.path)).length, 2);
  assert.equal((await call({ type: 'codexStorage.progress' })).phase, 'idle');
});

test('linked accounts share a single target; losing it cannot redirect an enabled policy', async t => {
  const { root, home, data } = setup(t);
  const profiles = [account(root, { provider: 'codex' }), account(root, { provider: 'codex', name: 'Team' })];
  const policy = new CodexStoragePolicy(data);
  const roots = () => storageRoots(root, home, profiles, profile => ({ ...profile, directory: home }), policy.all());
  assert.equal(roots().size, 1);
  const [shared] = roots().values();
  assert.equal(shared.location.kind, 'shared');
  assert.deepEqual(shared.location.accounts, ['Personal', 'Team']);
  policy.configure(shared.location, null, 30);
  renameSync(home, home + '-old');
  mkdirSync(home);
  const after = roots();
  assert.equal(after.size, 2);
  assert.equal(after.get(shared.location.id)?.location.kind, 'unavailable');
  const available = [...after.values()].find(item => item.root)!;
  assert.equal(available.location.rule, undefined);
  const disabled = after.get(shared.location.id)!.location;
  policy.configure(disabled, disabled.rule!.revision, null);
  assert.equal(policy.all().size, 0);
});

test('a protected rollout remains excluded when first sharing moves it into a scheduled workspace', async t => {
  const { root, home, c, make, call, locations, review } = setup(t);
  const profile = account(root, { provider: 'codex', directory: home, slug: 'default', owned: false });
  const team = account(root, { provider: 'codex', name: 'Team' });
  c.store.state.accounts.push(profile, team);
  for (const current of [profile, team]) c.profileRoots.access(current, c.store.state.accounts);
  const workspace = await c.workspace.prepare(team);
  const shared = (await locations()).find(location => location.path === workspace.directory)!;
  const initial = await call({ type: 'codexStorage.scan', location: shared.id });
  assert.equal(initial.issue, undefined);
  await call({ type: 'codexStorage.policy', location: shared.id, expected: null, days: 30 });

  const kept = make(), control = make(), inode = statSync(kept.path).ino;
  const local = (await locations()).find(location => location.path === home)!;
  const before = await call({ type: 'codexStorage.scan', location: local.id });
  const key = before.rows.find(row => row.thread === kept.id)!.key;
  await call({ type: 'codexStorage.keep', scan: before.scan, expected: null, keys: [key], keep: true });
  assert.deepEqual((await review(before, before.rows, 30)).skipped, [{ key, reason: 'kept' }]);
  await call({ type: 'codexStorage.release', scan: before.scan });

  assert.equal((await c.workspace.prepare(profile)).directory, workspace.directory);
  assert.equal(realpathSync(kept.path), join(workspace.directory, kept.path.slice(home.length + 1)));
  assert.equal(statSync(kept.path).ino, inode);
  const after = await call({ type: 'codexStorage.scan', location: shared.id });
  assert.equal(after.issue, undefined);
  assert.equal(after.location.rule?.days, 30);
  const protectedRow = after.rows.find(row => row.thread === kept.id)!;
  const ordinary = after.rows.find(row => row.thread === control.id)!;
  const ticket = await review(after, after.rows, 30);
  assert.equal(existsSync(join(workspace.directory, 'requested')), false);
  assert.deepEqual({
    kept: protectedRow.kept, eligible: ticket.keys.includes(protectedRow.key),
    control: ticket.keys.includes(ordinary.key), reason: ticket.skipped.find(row => row.key === protectedRow.key)?.reason,
  }, { kept: true, eligible: false, control: true, reason: 'kept' });
});

for (const native of [false, true]) test(`shared history still honors a removed ${native ? 'default' : 'named'} profile’s automation`, async t => {
  const { root, home, c, make, call, locations, review } = setup(t);
  const a = account(root, { provider: 'codex' });
  const b = account(root, { provider: 'codex', name: 'Team',
    ...(native && { slug: 'default', directory: home, owned: false }) });
  c.store.state.accounts.push(a, b);
  const linked = await c.workspace.prepare(a);
  assert.equal((await c.workspace.prepare(b)).directory, linked.directory);
  assert(linked.directory.startsWith(root + '/'));
  const target = (await locations()).filter(item => item.kind === 'shared');
  assert.equal(target.length, 1);
  assert.deepEqual(target[0].accounts, [a.name, b.name]);
  const file = make();
  const relative = file.path.slice(home.length + 1);
  mkdirSync(join(linked.directory, 'sessions/2026/04/01'), { recursive: true });
  const physical = join(linked.directory, relative);
  if (physical !== file.path) renameSync(file.path, physical);
  for (const profile of [a, b]) assert.equal(realpathSync(join(profile.directory, relative)), physical);
  const inventory = await call({ type: 'codexStorage.scan', location: target[0].id });
  assert.equal(inventory.issue, undefined);
  assert.equal(inventory.rows.length, 1);
  assert.equal(inventory.rows[0].reason, undefined);
  const approved = await review(inventory, inventory.rows);
  const job = join(b.directory, 'automations/check');
  mkdirSync(job, { recursive: true, mode: 0o700 });
  writeFileSync(join(job, 'automation.toml'), 'kind="heartbeat"\nthread_id="' + file.id + '"\n', { mode: 0o600 });
  const skipped = await call({ type: 'codexStorage.delete', ticket: approved.ticket });
  assert.equal(skipped.omitted[0]?.reason, 'dependent');
  assert(existsSync(physical));
  assert(!existsSync(join(linked.directory, 'requested')));

  await removeAccount(c, b.id);
  if (native) assert.deepEqual((await locations()).map(item => item.id), [target[0].id]);
  const after = await call({ type: 'codexStorage.scan', location: target[0].id });
  assert.deepEqual(after.location.accounts, [a.name]);
  assert.equal(after.issue, undefined);
  assert.equal(after.rows[0].reason, 'dependent');
  assert.deepEqual((await review(after, after.rows)).keys, []);
  assert(!JSON.stringify(after).includes(b.directory));
  const other = make();
  const free = join(linked.directory, other.path.slice(home.length + 1));
  renameSync(other.path, free);
  await call({ type: 'codexStorage.policy', location: after.location.id, expected: null, days: 30 });
  await call({ type: 'codexStorage.release', scan: after.scan });
  await c.storageTick();
  assert.equal(readFileSync(join(linked.directory, 'requested'), 'utf8').trim(), other.id);
  assert(existsSync(physical));
  assert(!existsSync(free));

  // A replacement at the removed profile path cannot disprove the automation.
  renameSync(b.directory, b.directory + '-retained');
  mkdirSync(b.directory, { mode: 0o700 });
  const changed = await call({ type: 'codexStorage.scan', location: after.location.id });
  assert.equal(changed.issue, 'incomplete');
  await assert.rejects(review(changed, changed.rows));
  await call({ type: 'codexStorage.policy', location: changed.location.id, expected: changed.location.rule!.revision, days: null });
  assert(existsSync(physical));
});

test('untrusted links, damaged settings and stale tickets never fall back to deleting by path', async t => {
  const { home, data, requested, make, call, scan, review, locations } = setup(t);
  const item = make();
  const saved = await scan();
  const approval = await review(saved, saved.rows);
  await call({ type: 'codexStorage.release', scan: saved.scan });
  await assert.rejects(call({ type: 'codexStorage.delete', ticket: approval.ticket }));
  symlinkSync(item.path, join(home, 'sessions', 'linked.jsonl'));
  const partial = await call({ type: 'codexStorage.scan', location: saved.location.id });
  assert.equal(partial.issue, 'incomplete');
  await assert.rejects(call({ type: 'codexStorage.policy', location: saved.location.id, expected: null, days: 7 }));
  writeFileSync(join(data, 'codex-storage.json'), '{');
  await assert.rejects(locations(), /설정/);
  assert(!existsSync(requested) && existsSync(item.path));
});

function managedConversations(t: TestContext, mixed: boolean) {
  const app = setup(t);
  const { c, home, root, make } = app;
  const profile = account(root, { provider: 'codex', directory: home, owned: false, slug: 'default' });
  c.store.state.accounts.push(profile);
  c.profileRoots.access(profile, [profile]);
  const files = [make(), make(), make()];
  const sessions = files.map((file, i) => ({
    id: randomUUID(), kind: 'work' as const, accountId: profile.id, provider: 'codex' as const, name: 'Managed ' + i,
    cwd: root, nativeId: file.id, transcript: file.path, state: mixed && i === 0 ? 'idle' as const : 'stopped' as const, startedAt: Date.now() - day,
    codexBinding: { ...newCodexBinding(), status: mixed && i === 2 ? 'blocked' as const : 'verified' as const },
  }));
  c.store.state.sessions.push(...sessions);
  c.store.save();
  return { ...app, files, sessions };
}

for (const mode of ['empty', 'copy', 'shutdown']) {
  test('a submitted removal keeps its peer checks and retires only its confirmed listing — ' + mode, async t => {
    const { c, root, home, requested, scan, review, call, files, sessions } = managedConversations(t, false);
    const peer = account(root, { provider: 'codex' });
    c.store.state.accounts.push(peer);
    c.profileRoots.access(peer, c.store.state.accounts);
    c.store.save();
    const first = files[0], folder = join(peer.directory, 'sessions');
    mkdirSync(folder);
    const copy = join(folder, basename(first.path)), content = readFileSync(first.path);
    if (mode === 'copy') writeFileSync(copy, content);
    const list = await scan(), rows = files.map(file => list.rows.find(row => row.thread === file.id)!);
    const approval = await review(list, rows);
    assert.equal(approval.keys.length, files.length);
    const gate = join(home, 'mode');
    writeFileSync(gate, 'hold-delete-reply');
    const command = call({ type: 'codexStorage.delete', ticket: approval.ticket });
    let stopping;
    try {
      for (let i = 0; i < 1500 && existsSync(first.path); i++) await delay(10);
      assert(!existsSync(first.path));
      const job = await call({ type: 'codexStorage.progress' });
      assert(job.operation);
      if (mode === 'shutdown') stopping = c.shutdown();
      else await call({ type: 'codexStorage.cancel', operation: job.operation });
    } finally { writeFileSync(gate, ''); }
    const [outcome] = await Promise.all([command, stopping]);
    assert.equal(outcome.status, 'cancelled');
    assert.deepEqual(outcome.deletedKeys, [rows[0].key]);
    assert.equal(outcome.deleted, 1);
    assert.equal(readFileSync(requested, 'utf8').trim(), first.id);
    assert(files.slice(1).every(file => existsSync(file.path)));
    if (mode === 'copy') assert.deepEqual(readFileSync(copy), content);
    assert.deepEqual(readStoredState(c.store.directory).sessions.map(item => item.id), sessions.slice(1).map(item => item.id));
  });
}

test('automatic cleanup yields to user work after confirming its one submitted deletion', async t => {
  const { c, home, requested, scan, call, files, sessions, locations } = managedConversations(t, false);
  const mode = join(home, 'mode');
  writeFileSync(mode, 'hold-delete-reply');
  const list = await scan();
  await call({ type: 'codexStorage.policy', location: list.location.id, expected: null, days: 30 });
  await call({ type: 'codexStorage.release', scan: list.scan });
  const pending = c.storageTick();
  for (let i = 0; i < 2500 && files.every(file => existsSync(file.path)); i++) await delay(10);
  const first = files.find(item => !existsSync(item.path));
  assert(first);
  const next = sessions.find(item => item.nativeId !== first.id)!;
  assert.equal((await call({ type: 'codexStorage.progress' })).automatic, true);
  const change = c.invoke({ type: 'session.archive', id: next.id });
  writeFileSync(mode, '');
  await Promise.all([change, pending]);
  assert.equal(readFileSync(requested, 'utf8').trim(), first.id);
  assert.equal(c.store.state.sessions.length, 2);
  assert(c.store.state.sessions.find(row => row.id === next.id)?.archivedAt);
  assert(files.filter(item => item !== first).every(item => existsSync(item.path)));
  const [after] = await locations();
  assert.equal(after.rule?.days, 30);
  assert.equal(after.rule?.last?.status, 'partial');
  assert.equal(after.rule?.last?.deleted, 1);
  assert.equal(after.rule?.last?.skipped, 2);
});

test('unrelated usage collection during one confirmed reply does not stop the batch', async t => {
  const { data, home, scan, call, files, review } = managedConversations(t, false);
  const ledger = new UsageLedger(data);
  try {
    const target = await scan(), approved = await review(target, target.rows);
    const mode = join(home, 'mode');
    writeFileSync(mode, 'hold-delete-reply');
    const result = call({ type: 'codexStorage.delete', ticket: approved.ticket });
    try {
      for (let i = 0; i < 2500 && files.every(file => existsSync(file.path)); i++) await delay(10);
      assert.equal(files.filter(file => existsSync(file.path)).length, 2);
      ledger.setMetadata('collected-at', String(Date.now()));
    } finally { writeFileSync(mode, ''); }
    assert.equal((await result).deleted, 3);
    assert(files.every(file => !existsSync(file.path)));
  } finally { ledger.close(); }
});

for (const stage of ['reply', 'listing']) test(`a released launch during ${stage} stops cleanup before the next conversation`, async t => {
  const { c, home, requested, scan, call, files, data, locations } = managedConversations(t, false);
  const mode = join(home, 'mode');
  writeFileSync(mode, 'hold-delete-reply');
  const list = await scan();
  await call({ type: 'codexStorage.policy', location: list.location.id, expected: null, days: 30 });
  await call({ type: 'codexStorage.release', scan: list.scan });
  const pending = c.storageTick();
  for (let i = 0; i < 2500 && files.every(file => existsSync(file.path)); i++) await delay(10);
  const first = files.find(item => !existsSync(item.path));
  assert(first);
  // A launcher can time out and release its admission while the reply is still pending.
  const launch = () => new TerminalRouting(data).admit('codex', true).release();
  if (stage === 'reply') launch();
  else {
    const forget = c.sessions.forgetCodexWork.bind(c.sessions);
    t.mock.method(c.sessions, 'forgetCodexWork', (ids: string[]) => { launch(); forget(ids); });
  }
  writeFileSync(mode, '');
  await pending;
  assert.equal(readFileSync(requested, 'utf8').trim(), first.id);
  assert.equal(c.store.state.sessions.length, 2);
  assert(files.filter(item => item !== first).every(item => existsSync(item.path)));
  const [after] = await locations();
  assert.equal(after.rule?.days, 30);
  assert.equal(after.rule?.last?.status, 'partial');
  assert.equal(after.rule?.last?.deleted, 1);
  assert.equal(after.rule?.last?.skipped, 2);
});

test('shutdown drains a submitted deletion before retiring its listing and stops before the next file', async t => {
  const { c, home, launch, requested, scan, review, call, files, sessions } = managedConversations(t, false);
  const mode = join(home, 'mode');
  writeFileSync(mode, 'hold-delete-reply');
  const list = await scan(), ticket = await review(list, list.rows);
  const command = call({ type: 'codexStorage.delete', ticket: ticket.ticket });
  const first = files.find(file => file.id === list.rows[0].thread)!;
  for (let i = 0; i < 2500 && existsSync(first.path); i++) await delay(10);
  assert(!existsSync(first.path));
  assert(c.updateBlockers().includes('operations'));
  await assert.rejects(c.invoke({ type: 'session.restart', id: sessions[0].id }), /대화 파일을 정리/);
  const launchReady = waitForCodexRemoval(c.store.directory).then(() => true);
  const drain = c.shutdown();
  try {
    assert.equal(await Promise.race([launchReady, delay(40, false)]), false);
  } finally { writeFileSync(mode, ''); }
  const [result] = await Promise.all([command, drain, launchReady]);
  assert.equal(c.childScope.size, 0);
  assert.equal(readFileSync(requested, 'utf8').trim(), first.id);
  assert.deepEqual(files.map(file => existsSync(file.path)), files.map(file => file !== first));
  assert.deepEqual(launch().store.state.sessions.map(item => item.id),
    sessions.filter(item => item.nativeId !== first.id).map(item => item.id));
  assert.deepEqual(result.deletedKeys, [list.rows[0].key]);
  assert.equal(result.status, 'cancelled');
});

test('a shutdown while checking the next conversation still retires only the confirmed listing', async t => {
  const { c, home, launch, requested, scan, review, call, files, sessions } = managedConversations(t, false);
  writeFileSync(join(home, 'mode'), 'wait-for-shutdown');
  const list = await scan(), ticket = await review(list, list.rows);
  assert.equal(ticket.keys.length, 3);
  const command = call({ type: 'codexStorage.delete', ticket: ticket.ticket });
  const marker = join(home, 'checking-next');
  for (let i = 0; i < 2500 && !existsSync(marker); i++) await delay(10);
  assert(existsSync(marker));
  const beforeShutdown = readStoredState(c.store.directory).sessions;
  const [result] = await Promise.all([command, c.shutdown()]);
  const first = readFileSync(requested, 'utf8').trim();
  assert.equal(first, list.rows[0].thread);
  assert.equal(readFileSync(marker, 'utf8'), list.rows[1].thread);
  assert.deepEqual(files.map(f => existsSync(f.path)), files.map(f => f.id !== first));
  const expected = sessions.filter(item => item.nativeId !== first).map(item => item.id);
  assert.deepEqual(beforeShutdown.map(item => item.id), expected);
  assert.deepEqual(launch().store.state.sessions.map(item => item.id), expected);
  assert.deepEqual(result.deletedKeys, [list.rows[0].key]);
  assert.equal(result.status, 'cancelled');
});

test('a listing write failure preserves the remaining files and stops automatic retry', async t => {
  const { c, scan, call, locations, requested, files, launch } = managedConversations(t, false);
  const list = await scan();
  await call({ type: 'codexStorage.policy', location: list.location.id, expected: null, days: 30 });
  await call({ type: 'codexStorage.release', scan: list.scan });
  t.mock.method(c.store, 'removeSessions', () => { throw new Error('listing write failed'); });
  await c.storageTick();
  const [after] = await locations();
  assert.equal(after.rule?.last?.status, 'uncertain');
  assert.equal(after.rule?.last?.deleted, 1);
  assert.equal(after.rule?.last?.skipped, 2);
  const first = readFileSync(requested, 'utf8').trim();
  assert.deepEqual(files.map(file => existsSync(file.path)), files.map(file => file.id !== first));
  await c.shutdown();
  const later = Date.now() + 2 * day;
  t.mock.method(Date, 'now', () => later);
  await launch().storageTick();
  assert.deepEqual((await locations())[0].rule, after.rule);
  assert.equal(readFileSync(requested, 'utf8').trim(), first);
});

test('deleting a stopped SwapDesk conversation removes its matching listing and preserves active work', async t => {
  const { c, files, sessions, scan, review, call } = managedConversations(t, true);
  const inventory = await scan();
  assert.equal(inventory.rows.find(row => row.thread === files[0].id)?.reason, 'active');
  assert.equal(inventory.rows.find(row => row.thread === files[2].id)?.reason, 'recovery');
  const approval = await review(inventory, inventory.rows);
  assert.equal(approval.keys.length, 1);
  const outcome = await call({ type: 'codexStorage.delete', ticket: approval.ticket });
  assert.equal(outcome.deleted, 1);
  assert.deepEqual(c.store.state.sessions.map(row => row.id), [sessions[0].id, sessions[2].id]);
  assert.deepEqual(files.map(file => existsSync(file.path)), [true, false, true]);
});

test('a verified default Codex link stays selectable after removing the last account without restoring automatic cleanup', async t => {
  const { root, home, c, make, call, scan, review, locations } = setup(t);
  const profile = account(root, { provider: 'codex', directory: home, slug: 'default', owned: false });
  c.store.state.accounts.push(profile);
  c.profileRoots.access(profile, [profile]);
  c.store.save();
  const shared = await c.workspace.prepare(profile);
  const archived = make(95, { archived: true }), pin = make(110), referenced = make(120);
  const approved = await scan(), id = approved.location.id;
  const enable = { type: 'codexStorage.policy', location: id, expected: null, days: 30 } as const;
  await call(enable);
  await call({ type: 'codexStorage.release', scan: approved.scan });
  await removeAccount(c, profile.id);
  assert.equal(c.store.state.accounts.length, 0);
  await c.storageTick();
  const [offline] = await locations();
  assert.equal(offline.kind, 'unavailable');
  assert(existsSync(archived.path) && existsSync(pin.path));
  await call({ ...enable, expected: offline.rule!.revision, days: null });
  const job = join(home, 'automations/check');
  mkdirSync(job, { recursive: true });
  writeFileSync(join(job, 'automation.toml'), 'kind="heartbeat"\nthread_id="' + referenced.id + '"\n');
  const [manual] = await locations();
  assert.equal(manual?.kind, 'shared');
  assert.equal(manual.id, id);
  assert.equal(manual.path, shared.directory);
  assert.equal(manual.manualOnly, true);
  assert.deepEqual(manual.accounts, []);
  const first = await scan();
  assert.equal(first.rows.length, 3);
  assert.equal(first.rows.find(row => row.thread === referenced.id)?.reason, 'dependent');
  await assert.rejects(call(enable));
  const kept = first.rows.find(row => row.thread === pin.id)!;
  await call({ type: 'codexStorage.keep', scan: first.scan, expected: null, keys: [kept.key], keep: true });
  const current = await scan();
  assert(current.rows.find(row => row.thread === pin.id)?.kept);
  const ticket = await review(current, current.rows.filter(row => row.thread === archived.id));
  const link = join(home, 'archived_sessions');
  renameSync(link, link + '-saved');
  await assert.rejects(call({ type: 'codexStorage.delete', ticket: ticket.ticket }));
  assert(existsSync(join(shared.directory, 'archived_sessions', basename(archived.path))));
  renameSync(link + '-saved', link);
  const fresh = await scan();
  const next = await review(fresh, fresh.rows.filter(row => row.thread === archived.id));
  const result = await call({ type: 'codexStorage.delete', ticket: next.ticket });
  assert.equal(result.deleted, 1);
  assert(!existsSync(archived.path) && existsSync(pin.path) && existsSync(referenced.path));
  assert.equal((await locations())[0].rule?.days, null);
});

test('a removed profile with broken shared links cannot inherit the old local schedule on restart', async t => {
  const { root, home, c, make, call, scan, locations, launch, requested, review } = setup(t);
  const pinned = make(), initial = await scan();
  const id = initial.location.id;
  await call({ type: 'codexStorage.keep', scan: initial.scan, expected: null, keys: [initial.rows[0].key], keep: true });
  await call({ type: 'codexStorage.policy', location: id, expected: (await locations())[0].rule!.revision, days: 30 });
  await call({ type: 'codexStorage.release', scan: initial.scan });
  const profile = account(root, { provider: 'codex', directory: home, slug: 'default', owned: false });
  c.store.state.accounts.push(profile);
  c.profileRoots.access(profile, [profile]);
  c.store.save();
  await c.workspace.prepare(profile);
  await removeAccount(c, profile.id);
  await c.shutdown();

  const links = ['sessions', 'archived_sessions', 'agents', 'rules'].map(folder => join(home, folder));
  let service = launch();
  const linked = await scan();
  assert(linked.location.manualOnly && linked.rows[0].kept);
  await service.shutdown();
  for (const link of links) renameSync(link, link + '-saved');
  const local = make(120);
  service = launch();
  await service.storageTick();
  assert(existsSync(local.path) && !existsSync(requested));
  const [blocked] = await locations();
  assert.equal(blocked.id, id);
  assert.equal(blocked.kind, 'unavailable');
  assert.equal(blocked.rule?.last?.status, 'unavailable');
  await assert.rejects(call({ type: 'codexStorage.scan', location: id }));
  await call({ type: 'codexStorage.policy', location: id, expected: blocked.rule!.revision, days: null });
  await service.shutdown();

  renameSync(links[0], links[0] + '-local');
  for (const link of links) renameSync(link + '-saved', link);
  launch();
  const candidate = make(120, { archived: true });
  const restored = await scan();
  assert(restored.location.manualOnly);
  assert.equal(restored.location.id, linked.location.id);
  assert(restored.rows.find(row => row.thread === pinned.id)?.kept);
  const ticket = await review(restored, restored.rows);
  assert.deepEqual(ticket.keys, [restored.rows.find(row => row.thread === candidate.id)!.key]);
  assert.equal((await call({ type: 'codexStorage.delete', ticket: ticket.ticket })).deleted, 1);
  assert(!existsSync(candidate.path) && existsSync(pinned.path));
});

test('automatic cleanup protects a managed resume between admission and terminal ledger publication', async t => {
  const { c, root, data, home, make, scan, call, locations } = setup(t);
  const profile = account(root, { provider: 'codex', directory: home, slug: 'default', owned: false });
  c.store.state.accounts.push(profile);
  c.profileRoots.access(profile, [profile]);
  c.store.save();
  const shared = await c.workspace.prepare(profile), item = make(100);
  const view = await scan();
  assert.equal(view.rows[0].reason, undefined);
  await call({ type: 'codexStorage.policy', location: view.location.id, expected: null, days: 30 });
  await call({ type: 'codexStorage.release', scan: view.scan });
  const lease = new TerminalRouting(data).admit('codex', true);
  try {
    const files: FileReference[] = [];
    prepareCodexResume(root, shared, [shared], ['resume', item.id], false, undefined, {}, undefined, 'owned', { files });
    assert(files.length);
    assertResumeFiles(files);
    await c.storageTick();
    assert(!existsSync(join(shared.directory, 'requested')));
    assertResumeFiles(files);
    const last = (await locations())[0].rule?.last;
    assert.equal(last?.deleted, 0);
    assert.equal(last?.status, 'partial');
    assert.equal(last?.skipped, 1);
    UsageLedger.startTerminal(data, profile, item.id, root, 0, lease.owner);
    const another = make(120);
    const after = await scan();
    assert.equal(after.rows.find(row => row.thread === item.id)?.reason, 'active');
    assert.equal(after.rows.find(row => row.thread === another.id)?.reason, undefined);
  } finally { lease.release(); }
});

test('a new terminal admission after approval prevents sending a manual delete', async t => {
  const { data, make, scan, call, review, requested } = setup(t);
  const item = make(), view = await scan();
  const approval = await review(view, view.rows);
  assert.equal(approval.keys.length, 1);
  const launch = new TerminalRouting(data).admit('codex', true);
  try {
    const result = await call({ type: 'codexStorage.delete', ticket: approval.ticket });
    assert.equal(result.deleted, 0);
    assert.equal(result.omitted[0]?.reason, 'terminal-check');
    assert(!existsSync(requested) && existsSync(item.path));
  } finally { launch.release(); }
});

function runningPicker(t: TestContext, c: Controller, profile: ReturnType<typeof account>, all = false) {
  const owner = { pid: 777777, birth: 'Sat Dec 12 20:00:00 2026' };
  const spawn = c.childScope.spawn.bind(c.childScope);
  t.mock.method(c.childScope, 'spawn', (...args: Parameters<typeof spawn>) => {
    if (args[0] !== '/bin/ps') return spawn(...args);
    assert.equal(args[1][1], String(owner.pid));
    return spawn(process.execPath, ['-e', 'console.log("777777 Sat Dec 12 20:00:00 2026 S")'], args[2]);
  });
  const request = codexHistoryRequest(all ? ['resume', '--all'] : ['resume']);
  UsageLedger.startTerminal(c.dataDirectory, profile, null, all ? c.dataDirectory : c.home, 0, owner, request?.protect);
}

test('resume --all in another project reports a terminal hold on a previously approved conversation', async t => {
  const { root, home, c, make, scan, call, review, requested } = setup(t);
  const profile = account(root, { provider: 'codex', directory: home, slug: 'default', owned: false });
  c.store.state.accounts.push(profile);
  c.profileRoots.access(profile, [profile]);
  c.store.save();
  const item = make(), view = await scan(), approval = await review(view, view.rows);
  assert.equal(approval.keys.length, 1);
  runningPicker(t, c, profile, true);
  const result = await call({ type: 'codexStorage.delete', ticket: approval.ticket });
  assert.deepEqual(result.omitted, [{ key: view.rows[0].key, reason: 'terminal' }]);
  assert.equal(result.deleted, 0);
  assert(!existsSync(requested) && existsSync(item.path));
  assert.equal((await scan()).rows[0].reason, 'terminal');
});

test('a named account running in a separate workspace does not hold the default folder after removal', async t => {
  const { root, home, c, make, call, locations } = setup(t);
  const profile = account(root, { provider: 'codex' });
  c.store.state.accounts.push(profile);
  c.profileRoots.access(profile, [profile]);
  c.store.save();
  await c.workspace.prepare(profile);
  make();
  const target = (await locations()).find(item => item.path === home)!;
  const scan = () => call({ type: 'codexStorage.scan', location: target.id });
  runningPicker(t, c, profile);
  assert.equal((await scan()).rows[0].reason, undefined);
  await removeAccount(c, profile.id);
  assert.equal((await scan()).rows[0].reason, undefined);
});

test('removing and re-adding the default Codex account keeps its running project protected', async t => {
  const { home, c, make, call, locations } = setup(t);
  const { blankUsage } = await import('../electron/domain');
  t.mock.method(c.providers, 'readAccount', async () => ({ identity: {
    connected: true, subscription: true, email: 'fixture@example.invalid', identity: 'fixture', plan: 'plus',
  }, usage: blankUsage() }));
  const add = async () => {
    await c.invoke({ type: 'account.add', name: 'Default', provider: 'codex', existing: true });
    return c.store.state.accounts.find(item => item.directory === home)!;
  };
  const first = await add();
  const shared = await c.workspace.prepare(first);
  assert.notEqual(shared.directory, home);
  const file = make(120);
  const target = (await locations()).find(item => item.path === shared.directory)!;
  const scan = () => call({ type: 'codexStorage.scan', location: target.id });
  const initial = await scan();
  assert.equal(initial.rows[0].reason, undefined);
  await call({ type: 'codexStorage.policy', location: target.id, expected: null, days: 30 });
  await call({ type: 'codexStorage.release', scan: initial.scan });
  runningPicker(t, c, first);
  const active = await scan();
  assert.equal(active.rows[0].reason, 'terminal');
  await call({ type: 'codexStorage.release', scan: active.scan });
  await removeAccount(c, first.id);
  const current = await add();
  assert.notEqual(first.id, current.id);
  assert.equal(c.workspace.access(current).directory, shared.directory);
  await c.storageTick();
  const last = (await locations()).find(item => item.id === target.id)!.rule?.last;
  assert.equal(last?.deleted, 0);
  assert.equal(last?.status, 'partial');
  assert.equal(last?.skipped, 1);
  assert(existsSync(file.path));
  assert(!existsSync(join(shared.directory, 'requested')));
  assert.equal((await scan()).rows[0].reason, 'terminal');
  const ledger = new UsageLedger(c.dataDirectory);
  try { ledger.end(ledger.openExternal()[0].id, 'stopped'); } finally { ledger.close(); }
  assert.equal((await scan()).rows[0].reason, undefined);
});
