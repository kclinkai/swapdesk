import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, utimesSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Controller } from '../electron/controller';
import { CodexRpc } from '../electron/rpc';
import { prepareCodexResume } from '../electron/codex-resume';
import { scanCodexDisk } from '../electron/codex-disk';
import { openStorageGuard } from '../electron/codex-storage-guard-io';
import type { StorageCommand, StorageResult } from '../shared/codex-storage';
import { storageFixture } from './fixtures/storage-home';
import { account, removeAccount, temporary } from './helpers';

function fixture(t: TestContext, registerDefault = true) {
  const root = realpathSync(temporary(t, () => c.shutdown()));
  const { home, binary, make } = storageFixture(root);
  const environment = join(root, 'environment');
  const c: Controller = new Controller(root, join(root, '.swapdesk'), {
    codexHome: environment,
    openFolder: async () => {}, pickDirectory: async () => null, setLaunchAtLogin: () => {},
    copyText: async () => {}, readText: async () => '',
  }, () => {});
  const a = account(root, { provider: 'codex', directory: home, slug: 'default', owned: false });
  const b = account(root, { provider: 'codex' });
  c.store.state.accounts.push(...(registerDefault ? [a, b] : [b]));
  for (const profile of c.store.state.accounts) c.profileRoots.access(profile, c.store.state.accounts);
  c.store.state.settings.codexPath = binary;
  c.store.save();
  const parent = make(90, { archived: true });
  const at = Date.now() / 1000 - 90 * 86400;
  const timestamp = new Date(at * 1000).toISOString();
  let offset = 0;
  const header = (id: string, base?: string) => JSON.stringify({ timestamp, type: 'session_meta', payload: {
    id, timestamp, cwd: root, source: 'cli', originator: 'swapdesk-offline-test', history_mode: 'paginated',
    history_base: base && { thread_id: base, end_byte_offset: offset, end_ordinal_exclusive: 1 },
  } }) + '\n';
  const content = header(parent.id);
  offset = Buffer.byteLength(content);
  writeFileSync(parent.path, content);
  utimesSync(parent.path, at, at);
  function link(directory: string, id = randomUUID()) {
    const folder = join(directory, 'sessions');
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'rollout-' + id + '.jsonl'), header(id, parent.id));
    return id;
  }
  function pendingChild(folder: string) {
    const id = randomUUID(), path = join(folder, 'rollout-' + id + '.jsonl');
    const linked = header(id, parent.id);
    // Keep both the inode and length when the child starts referencing its base.
    writeFileSync(path, header(id).trimEnd().padEnd(linked.length - 1, ' ') + '\n');
    return { id, attach: () => writeFileSync(path, linked) };
  }
  const call = async <C extends StorageCommand>(command: C) => await c.invoke(command) as StorageResult<C>;
  const scan = async () => {
    const { locations } = await call({ type: 'codexStorage.locations' });
    return call({ type: 'codexStorage.scan', location: locations.find(item => item.path === home)!.id });
  };
  return { root, c, a, b, parent, make, link, pendingChild, scan, call, environment, requested: join(home, 'requested') };
}

for (const folder of ['archived_sessions', 'sessions']) {
  test('a new in-place dependency in ' + folder + ' protects an archived base before the first handoff', async t => {
    const { a, parent, pendingChild, scan, call, requested } = fixture(t);
    const path = join(a.directory, folder);
    mkdirSync(path, { recursive: true });
    const child = pendingChild(path), original = readFileSync(parent.path);
    const view = await scan(), key = view.rows.find(row => row.thread === parent.id)!.key;
    const review = await call({ type: 'codexStorage.review', scan: view.scan, keys: [key] });
    assert.deepEqual(review.keys, [key]);
    const send = CodexRpc.prototype.call;
    let changed = false;
    t.mock.method(CodexRpc.prototype, 'call', function (this: CodexRpc, ...args: Parameters<typeof send>) {
      if (!changed && args[0] === 'thread/read') { child.attach(); changed = true; }
      return send.apply(this, args);
    });
    const result = await call({ type: 'codexStorage.delete', ticket: review.ticket });
    assert(changed);
    assert(!existsSync(requested));
    assert.deepEqual(readFileSync(parent.path), original);
    assert.equal(result.deleted, 0);
    assert.deepEqual(result.omitted.map(item => item.key), [key]);
  });
}

test('a new dependency among 256 peer files protects the next base after the first deletion', async t => {
  const { root, a, b, c, parent, pendingChild, make, scan, call, requested } = fixture(t);
  const folder = join(b.directory, 'sessions');
  mkdirSync(folder);
  const children = Array.from({ length: 256 }, () => pendingChild(folder));
  const peer = await scanCodexDisk(c.providers.verify(b));
  const child = children.find(item => item.id === peer.files[128].id)!;
  const first = make(), later = make(), original = readFileSync(parent.path);
  const view = await scan(), keys = [first, parent, later].map(file => view.rows.find(row => row.thread === file.id)!.key);
  const review = await call({ type: 'codexStorage.review', scan: view.scan, keys });
  assert.deepEqual(review.keys, keys);
  const send = CodexRpc.prototype.call;
  let changed = false, reads = 0;
  t.mock.method(CodexRpc.prototype, 'call', async function (this: CodexRpc, ...args: Parameters<typeof send>) {
    if (args[0] === 'thread/read') reads++;
    const reply = await send.apply(this, args);
    if (!changed && args[0] === 'thread/delete') { child.attach(); changed = true; }
    return reply;
  });
  const result = await call({ type: 'codexStorage.delete', ticket: review.ticket });
  assert(changed);
  assert.equal(readFileSync(requested, 'utf8').trim(), first.id);
  assert.deepEqual(readFileSync(parent.path), original);
  assert.equal(result.deleted, 1);
  assert.equal(reads, 2);
  assert.deepEqual(result.omitted, [{ key: keys[1], reason: 'incomplete' }, { key: keys[2], reason: 'unattempted' }]);
  assert(existsSync(later.path));
  prepareCodexResume(root, b, [a, b], ['resume', child.id], true, undefined, {}, resolve('dist-electron/launcher.cjs'), 'owned');
});

for (const mode of ['manual', 'automatic', 'cancel', 'same profile', 'lost reply']) {
  test('a reference added at the delete handoff prevents confirmation and further requests — ' + mode, async t => {
    const { a, b, c, parent, pendingChild, make, scan, call, requested } = fixture(t);
    const folder = join(mode === 'same profile' ? a.directory : b.directory, 'sessions');
    mkdirSync(folder, { recursive: true });
    if (mode === 'lost reply') writeFileSync(join(a.directory, 'mode'), 'lost');
    const child = pendingChild(folder), original = readFileSync(parent.path);
    const later = mode === 'automatic' ? undefined : make();
    const view = await scan();
    const keys = [parent, ...(later ? [later] : [])].map(file => view.rows.find(row => row.thread === file.id)!.key);
    const send = CodexRpc.prototype.call;
    let reads = 0;
    t.mock.method(CodexRpc.prototype, 'call', async function (this: CodexRpc, ...args: Parameters<typeof send>) {
      if (args[0] === 'thread/read') reads++;
      if (args[0] === 'thread/delete') child.attach();
      const reply = send.apply(this, args);
      if (mode === 'cancel' && args[0] === 'thread/delete') {
        const job = await call({ type: 'codexStorage.progress' });
        assert(job.operation);
        await call({ type: 'codexStorage.cancel', operation: job.operation });
      }
      return reply;
    });
    if (mode === 'automatic') {
      await call({ type: 'codexStorage.policy', location: view.location.id, expected: null, days: 30 });
      await call({ type: 'codexStorage.release', scan: view.scan });
      await c.storageTick();
      const { locations } = await call({ type: 'codexStorage.locations' });
      const last = locations.find(item => item.id === view.location.id)?.rule?.last;
      assert.equal(last?.status, 'uncertain');
      assert.equal(last.deleted, 0);
    } else {
      const approval = await call({ type: 'codexStorage.review', scan: view.scan, keys });
      const result = await call({ type: 'codexStorage.delete', ticket: approval.ticket });
      assert.equal(result.status, 'uncertain');
      assert.equal(result.deleted, 0);
      assert.deepEqual(result.omitted, [{ key: keys[0], reason: 'restored' }, { key: keys[1], reason: 'unattempted' }]);
      assert(existsSync(later!.path));
    }
    assert.equal(readFileSync(requested, 'utf8').trim(), parent.id);
    assert.deepEqual(readFileSync(parent.path), original);
    assert.equal(reads, 1);
  });
}

for (const mode of ['automation', 'peer', 'local', 'peer with local write', 'unrelated']) {
  test('an incomplete concurrent write cannot hide a confirmed reference after removal — ' + mode, async t => {
    const { a, b, parent, link, scan, call } = fixture(t);
    const original = readFileSync(parent.path);
    const view = await scan();
    const key = view.rows.find(row => row.thread === parent.id)!.key;
    const review = await call({ type: 'codexStorage.review', scan: view.scan, keys: [key] });
    const send = CodexRpc.prototype.call;
    if (mode === 'automation') writeFileSync(join(a.directory, 'mode'), 'protect:' + parent.id);
    t.mock.method(CodexRpc.prototype, 'call', async function (this: CodexRpc, ...args: Parameters<typeof send>) {
      const reply = await send.apply(this, args);
      if (args[0] === 'thread/delete') {
        assert(!existsSync(parent.path));
        const folder = join(mode === 'peer with local write' ? a.directory : b.directory, 'sessions');
        mkdirSync(folder, { recursive: true });
        writeFileSync(join(folder, 'rollout-' + randomUUID() + '.jsonl'), '{');
        if (mode.startsWith('peer')) link(b.directory);
        if (mode === 'local') link(a.directory);
      }
      return reply;
    });
    const outcome = await call({ type: 'codexStorage.delete', ticket: review.ticket });
    assert.equal(outcome.status, 'uncertain');
    assert.equal(outcome.deleted + outcome.bytes + outcome.allocatedBytes, 0);
    if (mode === 'unrelated') {
      assert.deepEqual(outcome.omitted, [{ key, reason: 'uncertain' }]);
      assert(!existsSync(parent.path));
    } else {
      assert.deepEqual(outcome.omitted, [{ key, reason: 'restored' }]);
      assert.deepEqual(readFileSync(parent.path), original);
    }
  });
}

test('an unchanged identical peer copy can still confirm a removal after the original is gone', async t => {
  const { b, parent, scan, call } = fixture(t);
  const folder = join(b.directory, 'archived_sessions');
  mkdirSync(folder);
  const copy = join(folder, 'rollout-' + parent.id + '.jsonl');
  const content = readFileSync(parent.path);
  writeFileSync(copy, content);
  const view = await scan();
  const review = await call({ type: 'codexStorage.review', scan: view.scan, keys: [view.rows[0].key] });
  const result = await call({ type: 'codexStorage.delete', ticket: review.ticket });
  assert.equal(result.status, 'done');
  assert.equal(result.deleted, 1);
  assert(!existsSync(parent.path));
  assert.deepEqual(readFileSync(copy), content);
});

test('an archived base required for cross-account resume survives approval while an unrelated UUID can be removed', async t => {
  const { root, a, b, parent, link, make, scan, call, requested } = fixture(t);
  const other = make(), view = await scan();
  const review = await call({ type: 'codexStorage.review', scan: view.scan, keys: view.rows.map(row => row.key) });
  assert.equal(review.keys.length, 2);
  const child = link(b.directory);
  const resume = () => prepareCodexResume(root, b, [a, b], ['resume', child], true, undefined, {},
    resolve('dist-electron/launcher.cjs'), 'owned');
  resume();
  const result = await call({ type: 'codexStorage.delete', ticket: review.ticket });
  assert.equal(result.deleted, 1);
  assert.equal(readFileSync(requested, 'utf8').trim(), other.id);
  assert(existsSync(parent.path));
  resume();
  const fresh = await scan();
  assert.equal(fresh.rows[0].reason, 'dependent');
  assert(!JSON.stringify(fresh).includes(child));
  assert(!JSON.stringify(fresh).includes(b.directory));
});

test('automatic cleanup of the default home honors a new dependency in a shared workspace', async t => {
  const { c, b, parent, link, scan, call, requested } = fixture(t, false);
  const shared = await c.workspace.prepare(b);
  const view = await scan();
  await call({ type: 'codexStorage.policy', location: view.location.id, expected: null, days: 30 });
  await call({ type: 'codexStorage.release', scan: view.scan });
  link(shared.directory);
  await c.storageTick();
  const { locations } = await call({ type: 'codexStorage.locations' });
  assert.equal(locations.find(item => item.id === view.location.id)?.rule?.last?.deleted, 0);
  assert(existsSync(parent.path) && !existsSync(requested));
  assert.equal((await scan()).rows[0].reason, 'dependent');
});

test('after removing the last account, a hidden shared history still protects its base during automatic cleanup', async t => {
  const { c, b, parent, link, make, scan, call, requested } = fixture(t, false);
  const shared = await c.workspace.prepare(b);
  const other = make(), view = await scan();
  await call({ type: 'codexStorage.policy', location: view.location.id, expected: null, days: 30 });
  await call({ type: 'codexStorage.release', scan: view.scan });
  await removeAccount(c, b.id);
  link(shared.directory);
  await c.storageTick();
  assert.deepEqual((await call({ type: 'codexStorage.locations' })).locations.map(item => item.id), [view.location.id]);
  assert.equal(readFileSync(requested, 'utf8').trim(), other.id);
  assert(existsSync(parent.path) && !existsSync(other.path));
  assert.equal((await scan()).rows[0].reason, 'dependent');
});

test('unreadable dependencies and changes to registered source locations never validate an old ticket', async t => {
  const { c, b, parent, scan, call, requested } = fixture(t);
  const folder = join(b.directory, 'sessions');
  mkdirSync(folder);
  writeFileSync(join(folder, 'notes.txt'), 'not a transcript');
  const view = await scan();
  const review = await call({ type: 'codexStorage.review', scan: view.scan, keys: [view.rows[0].key] });
  assert.equal(review.keys.length, 1);
  writeFileSync(join(folder, 'rollout-' + randomUUID() + '.jsonl'), '{');
  const unknown = await scan();
  assert.equal(unknown.rows[0].reason, 'incomplete');
  renameSync(folder, folder + '-old');
  const clean = await scan();
  const ticket = await call({ type: 'codexStorage.review', scan: clean.scan, keys: [clean.rows[0].key] });
  await c.workspace.prepare(b);
  await assert.rejects(call({ type: 'codexStorage.delete', ticket: ticket.ticket }));
  assert(existsSync(parent.path) && !existsSync(requested));
});

test('a vanished policy-only home is ignored but a missing registered account makes references uncertain', async t => {
  const { b, environment, scan, call } = fixture(t);
  mkdirSync(environment);
  const { locations } = await call({ type: 'codexStorage.locations' });
  const location = locations.find(item => item.path === environment)!.id;
  await call({ type: 'codexStorage.scan', location });
  await call({ type: 'codexStorage.policy', location, expected: null, days: 30 });
  renameSync(environment, environment + '-old');
  const available = await scan();
  assert.equal(available.issue, undefined);
  assert.equal(available.rows[0].reason, undefined);
  renameSync(b.directory, b.directory + '-old');
  assert.equal((await scan()).issue, 'incomplete');
});

test('a new peer file stops the next handoff and partial peer reads cannot stand in for an empty directory', async t => {
  const { a, b, c, parent, link } = fixture(t);
  const root = c.providers.verify(a), peer = c.providers.verify(b);
  const abort = new AbortController();
  const guard = openStorageGuard([root], abort.signal, undefined, [peer]);
  const relative = parent.path.slice(a.directory.length + 1);
  try {
    assert.equal(await guard.check(parent.id, relative), undefined);
    link(b.directory);
    assert.equal(await guard.check(parent.id, relative), 'incomplete');
  } finally { await guard.close(); }
  const limited = await scanCodexDisk(peer, abort.signal, { entries: 1, bytes: 12 });
  assert(!limited.files[0].referencesKnown);
  assert(!(await scanCodexDisk(peer, abort.signal, { entries: 0, bytes: 4096 })).complete);
});
