import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, readFileSync, writeFileSync, statSync, readdirSync, symlinkSync, lstatSync, openSync, writeSync, fsyncSync, renameSync, unlinkSync, closeSync, fstatSync, readSync, existsSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import { Controller } from '../electron/controller';
import { Store } from '../electron/store';
import type { ManagedSession, SwitchOperation } from '../shared/types';
import { account, temporary, writeFileWithMode } from './helpers';
import { StateFileWriter, StatePublicationError, type StateFileOperations } from '../electron/state-file';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { parseStoredState } from '../electron/state-schema';
import { newCodexBinding } from '../electron/codex-binding';
import { codexAccessBlockReason } from '../shared/codex-access';

test('dismissed account alerts survive repeated readback and restart without changing provider limits', t => {
  const root = temporary(t), store = new Store(root), a = account(root, { provider: 'codex' });
  a.usage.codexAccess = { accountId: null, ordinaryUsageAllowed: false, spendControlReached: false, rateLimitReachedType: 'rate_limit_reached' };
  store.commit({ accounts: [a] });
  const first = store.state.notifications![0];
  store.commit({ notifications: [{ ...first, read: true, dismissed: true }] });
  a.schedule.error = codexAccessBlockReason(a); store.save();
  assert.equal(store.state.notifications!.length, 1);
  const unavailable = structuredClone(a); unavailable.auth = 'error'; unavailable.authError = 'temporary identity read failed';
  store.commitAccount(a, unavailable);
  assert.ok(store.state.notifications!.find(item => item.id === first.id)!.dismissed);
  const recovered = structuredClone(a); recovered.auth = 'connected'; delete recovered.authError;
  store.commitAccount(a, recovered);
  a.usage.updatedAt = Date.now(); store.save(); store.log('another refresh');
  const restarted = new Store(root);
  assert.deepEqual(restarted.state.notifications, [{ ...first, read: true, dismissed: true }]);
  assert.deepEqual(restarted.state.accounts[0].usage.codexAccess, a.usage.codexAccess);
  assert.ok(codexAccessBlockReason(restarted.state.accounts[0]));
  assert.equal(restarted.state.accounts[0].schedule.enabled, a.schedule.enabled);
});

test('resolved alerts disappear and recurring or changed alerts become unread notifications', t => {
  const root = temporary(t), store = new Store(root), a = account(root, { provider: 'codex' });
  a.usage.codexAccess = { accountId: null, ordinaryUsageAllowed: true, spendControlReached: true, rateLimitReachedType: null };
  store.commit({ accounts: [a] });
  const first = store.state.notifications![0]; store.commit({ notifications: [{ ...first, read: true, dismissed: true }] });
  a.usage.codexAccess.spendControlReached = false; store.save(); assert.equal(store.state.notifications!.length, 0);
  a.usage.codexAccess.spendControlReached = true; store.save();
  const recurring = store.state.notifications![0]; assert.notEqual(recurring.id, first.id); assert.equal(recurring.read, false); assert.equal(recurring.dismissed, false);
  a.usage.codexAccess.ordinaryUsageAllowed = false; store.save();
  assert.notEqual(store.state.notifications![0].id, recurring.id);
  store.commit({ accounts: [] }); assert.deepEqual(new Store(root).state.notifications, []);
});

test('legacy state migrates current alerts', t => {
  const root = temporary(t), store = new Store(root), a = account(root);
  a.usage.error = 'HTTP 429'; store.commit({ accounts: [a] });
  const legacy = JSON.parse(readFileSync(store.file, 'utf8')); delete legacy.notifications;
  writeFileSync(store.file, JSON.stringify(legacy));
  const migrated = new Store(root); assert.equal(migrated.state.notifications!.length, 1); assert.equal(migrated.state.notifications![0].read, false);
  assert.deepEqual(JSON.parse(readFileSync(store.file, 'utf8')).notifications, migrated.state.notifications);
});

test('notification publication failure preserves read and dismissed flags in memory and on disk', t => {
  const root = temporary(t); let fail = false;
  const store = new Store(root, { fsyncSync: fd => { if (fail) throw new Error('controlled notification write failure'); fsyncSync(fd); } });
  const a = account(root, { authError: 'login needs attention' }); store.commit({ accounts: [a] });
  const before = readFileSync(store.file), notifications = structuredClone(store.state.notifications!); fail = true;
  assert.throws(() => store.commit({ notifications: notifications.map(item => ({ ...item, read: true, dismissed: true })) }));
  assert.deepEqual(store.state.notifications, notifications); assert.deepEqual(readFileSync(store.file), before);
});

test('stored notifications reject invalid references, timestamps, flags and duplicate occurrences', t => {
  const root = temporary(t), store = new Store(root); store.commit({ accounts: [account(root, { authError: 'login needs attention' })] });
  for (const patch of [{ accountId: randomUUID() }, { at: -1 }, { read: 'yes' }, { dismissed: null }, { extra: true }]) {
    const value = structuredClone(store.state); Object.assign(value.notifications![0], patch); assert.throws(() => parseStoredState(value));
  }
  const duplicate = structuredClone(store.state); duplicate.notifications!.push({ ...duplicate.notifications![0], id: randomUUID() }); assert.throws(() => parseStoredState(duplicate));
});

test('an expected config rejects an edit made before publication starts', t => {
  const root = temporary(t), file = join(root, 'terminal.json'), writer = new StateFileWriter(file);
  writeFileSync(file, 'original'); const expected = writer.read();
  writeFileSync(file, 'external');
  assert.throws(() => writer.write('candidate', expected), error => error instanceof StatePublicationError && error.publication === 'not-published');
  assert.equal(readFileSync(file, 'utf8'), 'external'); assert.deepEqual(readdirSync(root), ['terminal.json']);
  assert.throws(() => writer.write('candidate', null)); assert.equal(readFileSync(file, 'utf8'), 'external');
});

test('expected config publication pins bytes through staging and permits a proven absent file', t => {
  const root = temporary(t), file = join(root, 'terminal.json'); writeFileSync(file, 'original');
  let edited = false;
  const writer = new StateFileWriter(file, { fsyncSync: fd => { fsyncSync(fd); if (!edited && fstatSync(fd).isFile()) { edited = true; writeFileSync(file, 'external'); } } });
  assert.throws(() => writer.write('candidate', Buffer.from('original')));
  assert.equal(readFileSync(file, 'utf8'), 'external'); assert.deepEqual(readdirSync(root), ['terminal.json']);
  const missing = join(root, 'missing.json'); new StateFileWriter(missing).write('created', null);
  assert.equal(readFileSync(missing, 'utf8'), 'created');
  new StateFileWriter(file).write('updated', Buffer.from('external')); assert.equal(readFileSync(file, 'utf8'), 'updated');
});

test('startup refuses a FIFO without waiting for a writer', t => {
  const root = temporary(t), file = join(root, 'state.json');
  execFileSync('/usr/bin/mkfifo', [file]);
  const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e',
    'import {Store} from "./electron/store.ts"; try { new Store(process.argv[1]); process.exitCode=2; } catch { console.log("refused"); }', root],
  { cwd: process.cwd(), encoding: 'utf8', timeout: 3000 });
  assert.equal(result.error, undefined, 'nonregular startup must not block on open');
  assert.equal(result.status, 0); assert.match(result.stdout, /refused/); assert.ok(lstatSync(file).isFIFO());
});

test('startup accepts valid state beyond the old 2 MiB boundary', t => {
  const root = temporary(t), store = new Store(root), bytes = readFileSync(store.file);
  const oversized = Buffer.concat([bytes, Buffer.alloc(2 * 1024 * 1024, 32)]);
  writeFileSync(store.file, oversized);
  assert.deepEqual(new Store(root).state, store.state);
});

test('a recovery batch publishes only the newest 300 entries or leaves the previous log intact', t => {
  const root = temporary(t);
  let fail = false, writes = 0;
  const store = new Store(root, { renameSync(from, to) {
    writes++;
    if (fail) throw new Error('controlled rename failure');
    renameSync(from, to);
  } });
  store.log('previous');
  const original = readFileSync(store.file), previous = store.state.activities;
  const details = Object.freeze(Array.from({ length: 303 }, (_, i) => String(i)));
  writes = 0;
  assert.equal(store.log('recovery', 'info', undefined, []), false);
  assert.equal(writes, 0);
  fail = true;
  assert.throws(() => store.log('recovery', 'info', undefined, details), { publication: 'not-published' });
  assert.equal(store.state.activities, previous);
  assert.deepEqual(readFileSync(store.file), original);
  fail = false;
  assert.equal(store.log('recovery', 'info', undefined, details), true);
  assert.equal(writes, 2);
  const saved = new Store(root).state.activities;
  assert.deepEqual(saved.map(item => item.detail), details.slice(-300).reverse());
  assert.equal(new Set(saved.map(item => item.id)).size, 300);
});

test('large UTF-8 state survives candidate commit, save and restart', t => {
  const root = temporary(t), store = new Store(root);
  const oversized = [{ id: randomUUID(), at: 0, title: '한'.repeat(750_000), level: 'info' as const }];
  store.commit({ activities: oversized }); store.save();
  assert.ok(readFileSync(store.file).length > 2 * 1024 * 1024);
  assert.deepEqual(new Store(root).state.activities, oversized);
  assert.equal(store.capacity().maxBytes, null);
});

test('state replacement preserves the old inode and verifies both cloned and fully written histories', t => {
  const root = temporary(t), file = join(root, 'state.json');
  const history = '한글'.repeat(100_000);
  let fail = false, written = 0, copied = false;
  const writer = new StateFileWriter(file, {
    writeSync: ((fd: number, bytes: Buffer, offset: number, length: number, position: number) => {
      if (fail) throw new Error('test write failure');
      const n = writeSync(fd, bytes, offset, Math.min(length, 509), position);
      written += n;
      return n;
    }) as StateFileOperations['writeSync'],
  });
  const io = (writer as unknown as { io: StateFileOperations }).io;
  const native = io.cloneStateTemporary;
  io.cloneStateTemporary = (...args) => {
    const fd = native(...args);
    copied = fd >= 0;
    return fd;
  };
  const original = Buffer.from(history + '-old');
  writer.write(original, null);
  const before = statSync(file), old = openSync(file, 'r');
  t.after(() => closeSync(old));
  const larger = Buffer.from(history + '-longer');
  written = 0;
  writer.write(larger, original);
  if (copied) assert.ok(written < 16 * 1024 + 10);
  else { t.diagnostic('Clone unavailable on this volume, verified full rewrite'); assert.equal(written, larger.length); }
  assert.notEqual(statSync(file).ino, before.ino);
  assert.deepEqual(readFileSync(old), original);
  assert.deepEqual(readFileSync(file), larger);
  const shorter = Buffer.from(history);
  writer.write(shorter, larger);
  assert.deepEqual(readFileSync(file), shorter);
  fail = true;
  assert.throws(() => writer.write(larger, shorter), /test write failure/);
  assert.deepEqual(readFileSync(file), shorter);
  assert.deepEqual(readdirSync(root), ['state.json']);
  fail = false;
  const changed = Buffer.from(shorter);
  changed.fill(65, 318_993, 319_101);
  written = 0;
  writer.write(changed, shorter);
  if (copied) assert.equal(written, 16 * 1024);
  assert.deepEqual(readFileSync(file), changed);
  io.cloneStateTemporary = () => -1;
  written = 0;
  writer.write(original, changed);
  assert.equal(written, original.length);
  assert.deepEqual(readFileSync(file), original);
});

test('cloned state rewrites only changed ranges while verifying skipped blocks and truncation', t => {
  const root = temporary(t), file = join(root, 'state.json'), block = 16 * 1024;
  let written = 0, clones = 0, corrupt = false;
  const writer = new StateFileWriter(file, {
    cloneStateTemporary(source, _parent, name) {
      // Exercise the partial writer even on filesystems without clone support.
      assert.equal(fstatSync(source).ino, statSync(file).ino);
      const copy = join(root, name);
      writeFileSync(copy, readFileSync(file), { mode: 0o600, flag: 'wx' });
      const fd = openSync(copy, 'r+');
      if (corrupt) writeSync(fd, Buffer.from([0]), 0, 1, 42 * block);
      clones++;
      return fd;
    },
    writeSync: ((fd: number, data: Buffer, offset: number, length: number, position: number) => {
      const n = writeSync(fd, data, offset, Math.min(length, 2027), position);
      written += n;
      return n;
    }) as StateFileOperations['writeSync'],
  });
  const old = Buffer.alloc(block * 64 + 7, 1), changed = Buffer.from(old);
  writer.write(old, null);
  changed[1]++; changed[30 * block + 9]++; changed[changed.length - 1]++;
  written = 0;
  writer.write(changed, old);
  assert.equal(clones, 1);
  assert.equal(written, 2 * block + 7);
  assert.deepEqual(readFileSync(file), changed);
  const smaller = Buffer.from(changed.subarray(0, block * 62 + 4));
  smaller[10]++;
  written = 0;
  writer.write(smaller, changed);
  assert.equal(written, block);
  assert.deepEqual(readFileSync(file), smaller);
  corrupt = true;
  const next = Buffer.from(smaller);
  next[3]++;
  assert.throws(() => writer.write(next, smaller), (e: unknown) => e instanceof StatePublicationError && e.publication === 'not-published');
  assert.deepEqual(readFileSync(file), smaller);
  assert.deepEqual(readdirSync(root), ['state.json']);
});

test('ordinary synchronous state saves avoid a second full copy and shared buffers remain isolated', t => {
  const root = temporary(t), file = join(root, 'state.json'), writer = new StateFileWriter(file);
  const bytes = Buffer.alloc(512 * 1024 + 2).subarray(1, -1); bytes.fill(65);
  const shared = Buffer.from(new SharedArrayBuffer(bytes.length)); shared.fill(66);
  const copies = t.mock.method(Buffer, 'from');
  try {
    writer.write(bytes, null);
    writer.write(shared, bytes);
    assert.equal(copies.mock.calls.some(call => call.arguments[0] === bytes), false);
    assert.equal(copies.mock.calls.some(call => call.arguments[0] === shared), true);
  } finally { copies.mock.restore(); }
  assert.deepEqual(readFileSync(file), shared);
});

test('state writes pin caller bytes across callbacks, substituted I/O and an asynchronous sync', async t => {
  const file = join(temporary(t), 'state.json'), writer = new StateFileWriter(file);
  const guarded = Buffer.from('guarded');
  writer.write(guarded, null, { beforeReplace: () => { guarded.fill(0); } });
  assert.equal(readFileSync(file, 'utf8'), 'guarded');

  const injected = Buffer.from('injected');
  new StateFileWriter(file, { fsyncSync(fd) { injected.fill(0); fsyncSync(fd); } }).write(injected, Buffer.from('guarded'));
  assert.equal(readFileSync(file, 'utf8'), 'injected');

  const pending = Buffer.from('pending');
  await writer.writeAfterFileSync(pending, Buffer.from('injected'), () => { pending.fill(0); }, result => assert.equal(result, undefined));
  assert.equal(readFileSync(file, 'utf8'), 'pending');
});

test('a changed staging prefix is rejected before publication', t => {
  const root = temporary(t), file = join(root, 'state.json');
  const previous = Buffer.alloc(512 * 1024, 7), next = Buffer.concat([previous, Buffer.from('other')]);
  const writer = new StateFileWriter(file);
  writer.write(previous, null);
  const io = (writer as unknown as { io: StateFileOperations }).io;
  io.fsyncSync = fd => {
    if (fstatSync(fd).isFile()) writeSync(fd, Buffer.from([0]), 0, 1, 0);
    fsyncSync(fd);
  };
  assert.throws(() => writer.write(next, previous), (e: unknown) => e instanceof StatePublicationError && e.publication === 'not-published');
  assert.deepEqual(readFileSync(file), previous);
  assert.deepEqual(readdirSync(root), ['state.json']);
});

test('large-state readback reuses a bounded buffer, tolerates short reads, and checks the final byte', t => {
  const root = temporary(t), file = join(root, 'state.json');
  const data = Buffer.alloc(1024 * 1024 + 17, 0x62);
  const buffers = new Set<Buffer>();
  const writer = new StateFileWriter(file, {
    readSync: ((fd: number, target: Buffer, offset: number, length: number, position: number) => {
      buffers.add(target);
      return readSync(fd, target, offset, Math.min(length, 31739), position);
    }) as StateFileOperations['readSync'],
  });
  writer.write(data, null);
  buffers.clear();
  writer.write(data, data);
  assert.equal(buffers.size, 1);
  assert.ok([...buffers][0].byteLength <= 128 * 1024);
  const changed = Buffer.from(data); changed[changed.length - 1] ^= 1;
  writeFileSync(file, changed);
  assert.throws(() => writer.write('tiny replacement', data));
  assert.deepEqual(readFileSync(file), changed);
  writer.write('tiny replacement', changed);
  assert.equal(readFileSync(file, 'utf8'), 'tiny replacement');
});

test('a FIFO swapped after lstat cannot block the pinned reader', t => {
  const root = temporary(t), file = join(root, 'read.json'); writeFileSync(file, '{}');
  const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e',
    'import {StateFileWriter} from "./electron/state-file.ts"; import {openSync,renameSync,realpathSync} from "node:fs"; import {execFileSync} from "node:child_process"; const file=process.argv[1],target=realpathSync(file); let replaced=false; const writer=new StateFileWriter(file,{openSync:(path,flags,mode)=>{if(!replaced && path===target){replaced=true;renameSync(file,file+".old");execFileSync("/usr/bin/mkfifo",[file]);}return openSync(path,flags,mode);}}); try{writer.read();process.exitCode=2;}catch{console.log("refused");}', file],
  { cwd: process.cwd(), encoding: 'utf8', timeout: 3000 });
  assert.equal(result.error, undefined); assert.equal(result.status, 0); assert.match(result.stdout, /refused/);
  assert.equal(readFileSync(file + '.old', 'utf8'), '{}'); assert.ok(lstatSync(file).isFIFO());
});

test('pinned state reads allow a stable directory alias and reject leaf and root replacements', t => {
  const root = temporary(t), store = new Store(join(root, 'actual')), alias = join(root, 'alias');
  symlinkSync(store.directory, alias);
  const writer = new StateFileWriter(join(alias, 'state.json'));
  assert.deepEqual(writer.read(), readFileSync(store.file)); writer.assertRoot();
  const absent = new StateFileWriter(join(alias, 'missing.json')); assert.equal(absent.read(), null);
  const sentinel = join(root, 'sentinel'); writeFileSync(sentinel, 'external');
  renameSync(store.file, store.file + '.original'); symlinkSync(sentinel, store.file);
  assert.throws(() => writer.read()); assert.equal(readFileSync(sentinel, 'utf8'), 'external');
  renameSync(store.directory, store.directory + '.original'); symlinkSync(root, store.directory);
  assert.throws(() => writer.assertRoot()); assert.throws(() => absent.read());
});

test('state reads reject oversized or changing files while closing retained descriptors', t => {
  const root = temporary(t), file = join(root, 'read.json'); writeFileSync(file, 'original');
  const writer = new StateFileWriter(file); assert.throws(() => writer.read(4));
  const opened = new Set<number>(); let changed = false;
  const guarded = new StateFileWriter(file, {
    openSync: ((...args: Parameters<typeof openSync>) => { const fd = openSync(...args); opened.add(fd); return fd; }) as typeof openSync,
    closeSync: fd => { opened.delete(fd); closeSync(fd); },
    readSync: ((...args: Parameters<StateFileOperations['readSync']>) => {
      const count = readSync(...args); if (!changed) { changed = true; writeFileSync(file, 'modified'); } return count;
    }) as StateFileOperations['readSync'],
  });
  assert.throws(() => guarded.read()); assert.equal(opened.size, 0);
});

test('invalid writes preserve the last readable state and never create temporary files', t => {
  const root = temporary(t), store = new Store(root), a = account(root); store.state.accounts.push(a); store.save();
  const bytes = readFileSync(store.file), entries = readdirSync(root), identity = store.state;
  a.renewalAt = 1e16;
  assert.throws(() => store.save(), /저장|형식/);
  assert.deepEqual(readFileSync(store.file), bytes); assert.deepEqual(readdirSync(root), entries);
  assert.equal(store.state, identity); assert.equal(store.state.accounts[0], a);
  a.renewalAt = null; store.save();
  assert.equal(new Store(root).state.accounts[0].renewalAt, null);
});

test('serialization is validated without replacing live account references', t => {
  const root = temporary(t), store = new Store(root), a = account(root); store.state.accounts.push(a); store.save();
  const bytes = readFileSync(store.file);
  Object.assign(a.usage.credits, [{ id: 'owned', title: 'Owned credit', status: undefined, expiresAt: null, source: 'server' }]);
  assert.throws(() => store.save());
  assert.deepEqual(readFileSync(store.file), bytes);
  a.usage.credits = [{ id: 'owned', title: 'Owned credit', status: 'future-provider-status', expiresAt: null, source: 'server' }];
  a.usage.resetCount = -0.5; store.save();
  assert.equal(store.state.accounts[0], a);
  assert.equal(new Store(root).state.accounts[0].usage.credits[0].status, 'future-provider-status');
});

test('a legacy temporary symlink cannot redirect a state write to another file', t => {
  const root = temporary(t), store = new Store(root), sentinel = join(root, 'sentinel');
  writeFileSync(sentinel, 'owned external file', { mode: 0o640 });
  const before = readFileSync(sentinel), mode = statSync(sentinel).mode, temp = store.file + '.tmp';
  symlinkSync(sentinel, temp);
  store.state.settings.closeToTray = false; store.save();
  assert.deepEqual(readFileSync(sentinel), before); assert.equal(statSync(sentinel).mode, mode);
  assert.equal(lstatSync(temp).isSymbolicLink(), true);
  assert.equal(new Store(root).state.settings.closeToTray, false);
});

test('repeated large histories recheck raw input and serialized cross-references on every write', t => {
  const root = temporary(t), store = new Store(root), source = account(root, { provider: 'claude' });
  const sessions: ManagedSession[] = Array.from({ length: 128 }, (_, i) => ({
    id: randomUUID(), accountId: source.id, provider: source.provider, name: `저장·${i} \n"},[😀`, cwd: root,
    kind: 'work', nativeId: null, transcript: null, state: 'stopped', startedAt: 2, archivedAt: 10,
  }));
  store.commit({ accounts: [source], sessions });
  store.commitAccount(source, { ...source, name: '中文 · 한글' });
  const original = readFileSync(store.file);
  assert.deepEqual(parseStoredState(JSON.parse(original.toString())).sessions, sessions);
  assert.throws(() => store.commit({ accounts: [] }), /sessions.accountId/);
  assert.throws(() => store.commit({ version: 1 }), /version/);
  const bad = { ...sessions[1], extra: undefined };
  assert.throws(() => store.commit({ sessions: [sessions[0], bad, ...sessions.slice(2)] }), /sessions/);
  const changed = { ...source };
  Object.defineProperty(changed, 'toJSON', { value: () => ({ ...source, id: randomUUID() }) });
  assert.throws(() => store.commit({ accounts: [changed] }), /sessions.accountId/);
  const invalid = { ...sessions[0] };
  Object.defineProperty(invalid, 'toJSON', { value: () => ({ ...sessions[0], id: sessions[1].id }) });
  assert.throws(() => store.commit({ sessions: [invalid, ...sessions.slice(1)] }), /sessions.id/);
  assert.deepEqual(readFileSync(store.file), original);
  sessions[0].name = '바뀐 기록';
  sessions.reverse();
  store.save();
  store.commitAccount(source, { ...source, name: 'English' });
  const restored = new Store(root).state;
  assert.deepEqual(restored.sessions, sessions);
  assert.equal(restored.accounts[0].name, 'English');
});

test('account edits retain same-length session changes and refuse a newer history on disk', t => {
  const root = temporary(t), store = new Store(root), a = account(root, { provider: 'codex' });
  const sessions: ManagedSession[] = Array.from({ length: 128 }, () => ({
    id: randomUUID(), accountId: a.id, provider: a.provider, name: '원본', cwd: root, codexBinding: newCodexBinding(),
    kind: 'work', nativeId: null, transcript: null, state: 'stopped', startedAt: 2, archivedAt: 10,
  }));
  store.commit({ accounts: [a], sessions });
  const rename = (name: string) => {
    store.commitAccount(a, { ...a, name });
    const { sessions: rows, ...fields } = store.state;
    assert.deepEqual(readFileSync(store.file), Buffer.from(JSON.stringify({ sessions: rows, ...fields })));
  };
  rename('한글😀');
  sessions.at(-1)!.name = 'AB';
  rename('changed bytes');
  sessions.at(-1)!.codexBinding!.status = 'blocked';
  rename('changed binding');
  rename('다시 저장');

  const other = new Store(root);
  assert.deepEqual(other.state.sessions, sessions);
  other.state.sessions[0].name = '수정';
  other.save();
  const newer = readFileSync(store.file);
  assert.equal(newer.length, store.capacity().bytes);
  assert.throws(() => store.commitAccount(a, { ...a, name: 'stale' }));
  assert.equal(store.writable, false);
  assert.equal(a.name, '다시 저장');
  assert.deepEqual(readFileSync(store.file), newer);
});

function largeHistory(root: string, count = 128) {
  const store = new Store(root), source = account(root, { provider: 'claude' });
  const sessions: ManagedSession[] = Array.from({ length: count }, (_, i) => ({
    id: randomUUID(), kind: 'work', accountId: source.id, provider: source.provider, name: `작업 ${i} ],"version":2, 😀`,
    cwd: root, nativeId: null, transcript: null, state: 'stopped', startedAt: 1, archivedAt: 2,
  }));
  store.commit({ accounts: [source], sessions });
  return store;
}

test('private stopped history survives projections and metadata writes until the first live read', t => {
  const root = temporary(t), seed = largeHistory(root), expected = seed.state.sessions;
  const store = new Store(root), source = store.state.accounts[0];
  const rename = (name: string) => store.commitAccount(source, { ...source, name });
  rename('Warm');
  const snapshot = store.snapshotState(), cursor = expected[30].id;
  snapshot.sessions[0].name = 'Edited in the caller';
  assert.equal(store.snapshotState(snapshot.sessionCache!.id).sessions.length, 0);
  assert.deepEqual(store.deviceState().sessions, []);
  const backfill = store.historicalWork(cursor)!;
  assert.deepEqual(backfill, expected.filter(row => row.id > cursor).map(({ id, provider, nativeId, cwd }) => ({ id, provider, nativeId, cwd })));
  store.historicalWork('')![0].cwd = 'Edited in the caller';
  const stringify = t.mock.method(JSON, 'stringify');
  try {
    rename('Second');
    assert.equal(stringify.mock.calls.some(call => call.arguments[0]?.sessions?.length === expected.length), false);
  } finally { stringify.mock.restore(); }
  assert.deepEqual(JSON.parse(readFileSync(store.file, 'utf8')).sessions, expected);
  assert.throws(() => store.commit({ accounts: [] }), /sessions.accountId/);
  const live = store.state.sessions;
  rename('Observed');
  live.reverse();
  live[0].state = 'busy';
  assert.equal(store.deviceState().sessions[0], live[0]);
  assert.equal(store.historicalWork(''), undefined);
  rename('After edit');
  assert.deepEqual(JSON.parse(readFileSync(store.file, 'utf8')).sessions, live);
});

test('top-level accessors replacing a private list follow the original spread order', t => {
  for (const key of ['version', 'accounts', 'active', 'settings'] as const) {
    const root = temporary(t), seed = largeHistory(root), store = new Store(root);
    store.save();
    const original = seed.state.sessions, replacement = original.slice().reverse(), previous = store.state[key];
    const keys = Object.keys(store.state);
    const before = keys.indexOf(key) < keys.indexOf('sessions');
    let reads = 0;
    Object.defineProperty(store.state, key, { configurable: true, enumerable: true, get() {
      reads++;
      store.state.sessions = replacement;
      return previous;
    } });
    store.save();
    assert.equal(reads, 1, key);
    assert.equal(store.state.sessions, replacement);
    assert.deepEqual(JSON.parse(readFileSync(store.file, 'utf8')).sessions, before ? replacement : original, key);
    store.save();
    assert.deepEqual(JSON.parse(readFileSync(store.file, 'utf8')).sessions, replacement, key);
  }
});

test('metadata hooks and live getters cannot leave a reusable stale history', t => {
  const root = temporary(t);
  largeHistory(root);
  const store = new Store(root), source = store.state.accounts[0];
  store.save();
  const candidate = { ...source, name: 'Changed' };
  let reads = 0;
  Object.defineProperty(candidate, 'toJSON', { value() {
    Object.defineProperty(store.state.sessions[0], 'name', { configurable: true, enumerable: true, get: () => 'Read ' + ++reads });
    return { ...candidate };
  } });
  store.commitAccount(source, candidate);
  store.save();
  assert.equal(reads, 2);
  assert.equal(JSON.parse(readFileSync(store.file, 'utf8')).sessions[0].name, 'Read 2');
  const before = readFileSync(store.file), rows = store.state.sessions;
  Object.defineProperty(rows, 'toJSON', { value: () => [rows[1], ...rows.slice(1)] });
  assert.throws(() => store.save(), /sessions.id/);
  assert.deepEqual(readFileSync(store.file), before);
});

test('same-size external changes block publication after a metadata-only save', t => {
  const root = temporary(t);
  largeHistory(root);
  const store = new Store(root);
  store.save();
  const source = store.state.accounts[0];
  store.commitAccount(source, { ...source, name: 'Warm' });
  const bytes = readFileSync(store.file), external = Buffer.from(bytes.toString('utf8').replace('작업 0', '수정 0'));
  assert.equal(bytes.length, external.length);
  assert.notDeepEqual(bytes, external);
  writeFileSync(store.file, external);
  assert.throws(() => store.commitAccount(source, { ...source, name: 'Conflict' }), /다시 시작/);
  assert.equal(store.writable, false);
  assert.equal(source.name, 'Warm');
  assert.deepEqual(readFileSync(store.file), external);
});

test('a single work update verifies the changed row and reuses only exact surrounding history', t => {
  const root = temporary(t), store = largeHistory(root), { sessions } = store.state;
  const last = sessions.at(-1)!;
  const save = (name: string, expectedRows: number, row = last) => {
    const parse = t.mock.method(JSON, 'parse');
    try { store.commitSession(row, { ...row, name }); }
    finally { parse.mock.restore(); }
    assert.deepEqual(parse.mock.calls.filter(call => call.result?.sessions).map(call => call.result.sessions.length), [expectedRows]);
    const { sessions, ...rest } = store.state;
    assert.equal(readFileSync(store.file, 'utf8'), JSON.stringify({ sessions, ...rest }));
  };
  save('작업 😀 },{"id":"', 0);
  save('short', 0);
  for (const row of [sessions[0], sessions[64], sessions[126]]) {
    save('작업 😀 },{"id":" 길어진 이름', 0, row);
    save('x', 0, row);
  }
  sessions[0].hasInput = true;
  save('x', 0, sessions[0]);
  sessions[96].name = '다른 변경';
  save('two rows', sessions.length, sessions[64]);
  const previous = readFileSync(store.file);
  const later = { ...sessions[96] };
  Object.defineProperty(later, 'toJSON', { value: () => ({ ...later, id: sessions[97].id }) });
  const changed = sessions.slice();
  changed[64] = { ...sessions[64], name: '😀' };
  changed[96] = later;
  assert.throws(() => store.commit({ sessions: changed }), /sessions.id/);
  assert.deepEqual(readFileSync(store.file), previous);
  delete sessions[64].archivedAt;
  save('restored', 0, sessions[64]);
  sessions[64].archivedAt = 0;
  save('restored', 0, sessions[64]);
  sessions[5].name = '이전 작업 수정';
  save('also changed', sessions.length);
  // A legacy binding may contain nested arrays with the same separator.
  Object.assign(last, { codexBinding: [{}, { id: randomUUID() }] });
  save('nested', 0);
  save('next', sessions.length);
  Object.assign(sessions[64], { codexBinding: [{}, { id: randomUUID() }] });
  save('nested', 0, sessions[64]);
  save('next', sessions.length, sessions[64]);
  assert.deepEqual(new Store(root).state.sessions, sessions);
});

test('appending a session reuses only the exact published prefix and never publishes a failed index', t => {
  const root = temporary(t), initial = largeHistory(root), bytes = readFileSync(initial.file);
  let fail = true;
  const store = new Store(root, { fsyncSync(fd) {
    if (fail && fstatSync(fd).isFile()) throw new Error('controlled failure');
    fsyncSync(fd);
  } });
  const { sessions, accounts } = store.state, owner = account(root, { provider: 'codex' });
  const row = { ...sessions[0], id: randomUUID(), accountId: owner.id, provider: owner.provider, name: '새 작업 😀', codexBinding: newCodexBinding() };
  delete row.archivedAt;
  const append = () => store.commit({ accounts: [...accounts, owner], sessions: [...sessions, row] });
  assert.throws(append, { publication: 'not-published' });
  assert.deepEqual(readFileSync(store.file), bytes);
  fail = false;
  store.save();
  const parse = t.mock.method(JSON, 'parse');
  try { append(); } finally { parse.mock.restore(); }
  assert.deepEqual(parse.mock.calls.filter(call => call.result?.sessions).map(call => call.result.sessions.length), [0]);
  assert.deepEqual(new Store(root).state.sessions, [...sessions, row]);

  const next = { ...row, id: randomUUID() };
  const reordered = [...sessions].reverse();
  reordered[64] = { ...reordered[64], name: '다른 변경' };
  store.commit({ sessions: [...reordered, row, next] });
  assert.deepEqual(new Store(root).state.sessions, [...reordered, row, next]);
});

test('an appended session and its switch references are checked before and after serialization', t => {
  const store = largeHistory(temporary(t)), bytes = readFileSync(store.file);
  const { sessions, accounts: [source] } = store.state, other = account(store.directory, { provider: 'codex' });
  const row = { ...sessions[0], id: randomUUID() };
  const operation: SwitchOperation = {
    id: randomUUID(), previewId: randomUUID(), targetId: source.id, provider: source.provider,
    revision: 1, createdAt: 1, updatedAt: 1, status: 'running',
    entries: [{ sessionId: row.id, name: 'work', source: { accountId: source.id, nativeId: null, transcript: null }, phase: 'planned' }],
  };
  for (const live of [true, false]) {
    const save = (patch: object) => {
      const bad = { ...row, ...patch }, appended = live ? bad : { ...row };
      Object.defineProperty(appended, 'toJSON', { value: () => live ? row : bad });
      store.commit({ accounts: [source, other], sessions: [...sessions, appended], switchOperations: [operation] });
    };
    assert.throws(() => save({ id: sessions[0].id }), /sessions.id/);
    assert.throws(() => save({ id: 'invalid' }), /sessions.128.id/);
    assert.throws(() => save({ accountId: randomUUID() }), /sessions.accountId/);
    assert.throws(() => save({ provider: other.provider }), /sessions.accountId/);
    assert.throws(() => save({ provider: other.provider, accountId: other.id }), /switchOperations.entries/);
    assert.throws(() => save({ cwd: undefined }), /sessions.128.cwd/);
  }
  const extra = { ...row, extra: undefined };
  assert.throws(() => store.commit({ sessions: [...sessions, extra] }), /sessions/);
  assert.deepEqual(readFileSync(store.file), bytes);
  store.commit({ sessions: [...sessions, row], switchOperations: [operation] });
  assert.deepEqual(JSON.parse(readFileSync(store.file, 'utf8')).switchOperations, [operation]);
});

test('a v1 write rejects an archive added only during serialization of a previously active row', t => {
  const store = largeHistory(temporary(t)), { sessions } = store.state;
  for (const row of sessions) delete row.archivedAt;
  store.save();
  const previous = readFileSync(store.file);
  const candidate = sessions.slice();
  const row = candidate[64] = { ...sessions[64] };
  Object.defineProperty(row, 'toJSON', { value: () => ({ ...row, archivedAt: 0 }) });
  assert.throws(() => store.commit({ version: 1, switchOperations: undefined, recentProjects: undefined, sessions: candidate }), /version/);
  assert.deepEqual(readFileSync(store.file), previous);
  store.commitSession(sessions[64], { ...sessions[64], archivedAt: 0 });
  assert.deepEqual(new Store(store.directory).state.sessions, sessions);
});

test('a single serialized session cannot inherit a different identity or a valid state', t => {
  const root = temporary(t), store = largeHistory(root), { sessions } = store.state;
  const bytes = readFileSync(store.file);
  for (const row of [sessions[0], sessions[64], sessions.at(-1)!]) {
    for (const patch of [{ id: sessions[1].id }, { accountId: randomUUID() }, { provider: 'codex' }, { state: 'invalid' }]) {
      const candidate = { ...row };
      Object.defineProperty(candidate, 'toJSON', { value: () => ({ ...candidate, ...patch }) });
      assert.throws(() => store.commitSession(row, candidate), /sessions/);
      assert.deepEqual(readFileSync(store.file), bytes);
    }
  }
});

test('live and serialized histories independently enforce IDs, account links and switch providers', t => {
  const root = temporary(t), store = largeHistory(root), original = readFileSync(store.file);
  const { sessions, accounts: [source] } = store.state, row = sessions[64];
  const other = account(root, { provider: 'codex' });
  const operation: SwitchOperation = {
    id: randomUUID(), previewId: randomUUID(), targetId: source.id, provider: source.provider,
    revision: 1, createdAt: 1, updatedAt: 1, status: 'running',
    entries: [{ sessionId: row.id, name: 'work', source: { accountId: source.id, nativeId: null, transcript: null }, phase: 'planned' }],
  };
  for (const changeLive of [true, false]) {
    const save = (patch: Partial<ManagedSession>) => {
      const candidate = sessions.slice(), changed = { ...row, ...patch };
      candidate[64] = changeLive ? changed : { ...row };
      Object.defineProperty(candidate[64], 'toJSON', { value: () => changeLive ? row : changed });
      store.commit({ accounts: [source, other], sessions: candidate, switchOperations: [operation] });
    };
    assert.throws(() => save({ id: sessions[63].id }), /sessions.id/);
    assert.throws(() => save({ id: randomUUID() }), /switchOperations.entries/);
    assert.throws(() => save({ accountId: randomUUID() }), /sessions.accountId/);
    assert.throws(() => save({ provider: other.provider, accountId: other.id }), /switchOperations.entries/);
  }
  assert.deepEqual(readFileSync(store.file), original);
});

test('published session UUIDs cannot hide malformed live or serialized identifiers', t => {
  const root = temporary(t), original = largeHistory(root), bytes = readFileSync(original.file);
  const store = new Store(root), sessions = store.state.sessions, row = sessions[64];
  for (const key of ['id', 'accountId'] as const) {
    const candidate = sessions.slice();
    let reads = 0;
    const invalid = { ...row };
    Object.defineProperty(invalid, key, { get() { reads++; return 'not-a-uuid'; } });
    Object.defineProperty(invalid, 'toJSON', { value: () => row });
    candidate[64] = invalid;
    const location = new RegExp(`sessions\\.64\\.${key}\\)`);
    assert.throws(() => store.commit({ sessions: candidate }), location);
    assert.equal(reads, 1);
    invalid.startedAt = Number.NaN;
    assert.throws(() => store.commit({ sessions: candidate }), new RegExp(`sessions\\.64\\.(${key}|startedAt)\\)`));
    assert.equal(reads, 2);

    candidate[64] = { ...row };
    Object.defineProperty(candidate[64], 'toJSON', { value: () => ({ ...row, [key]: 'not-a-uuid' }) });
    assert.throws(() => store.commit({ sessions: candidate }), location);
  }
  assert.deepEqual(readFileSync(store.file), bytes);
});

test('the first edit after reopening reuses only the exact validated history and rechecks account links', t => {
  const root = temporary(t), original = largeHistory(root), bytes = readFileSync(original.file);
  const current = new Store(root), source = current.state.accounts[0];
  const invalid = { ...source };
  Object.defineProperty(invalid, 'toJSON', { value: () => ({ ...source, id: randomUUID() }) });
  assert.throws(() => current.commit({ accounts: [invalid] }), /sessions.accountId/);
  assert.deepEqual(readFileSync(original.file), bytes);

  const parse = t.mock.method(JSON, 'parse');
  current.commitAccount(source, { ...source, name: '변경한 이름' });
  parse.mock.restore();
  assert.deepEqual(parse.mock.calls.filter(call => call.result?.sessions).map(call => call.result.sessions.length), [0]);
  const reopened = new Store(root);
  assert.equal(reopened.state.accounts[0].name, source.name);
  assert.deepEqual(reopened.state.sessions, original.state.sessions);
});

test('a name edit after reopening keeps sessions in their published creation order and still saves live changes', t => {
  const root = temporary(t), original = new Store(root), owner = account(root, { provider: 'codex', name: 'Personal' });
  const sessions: ManagedSession[] = Array.from({ length: 128 }, () => ({
    id: randomUUID(), kind: 'work', provider: owner.provider, accountId: owner.id, cwd: root, name: '보관',
    nativeId: null, transcript: null, state: 'stopped', startedAt: 1, codexBinding: newCodexBinding(), hasInput: true, archivedAt: 2,
  }));
  delete sessions.at(-1)!.archivedAt;
  original.commit({ accounts: [owner], sessions });
  const before = readFileSync(original.file, 'utf8');
  const reopened = new Store(root), accountRow = reopened.state.accounts[0];
  const parse = t.mock.method(JSON, 'parse');
  try { reopened.commitAccount(accountRow, { ...accountRow, name: 'PersonaX' }); }
  finally { parse.mock.restore(); }
  assert.deepEqual(parse.mock.calls.filter(call => call.result?.sessions).map(call => call.result.sessions.length), [0]);
  assert.equal(readFileSync(original.file, 'utf8'), before.replace('"name":"Personal"', '"name":"PersonaX"'));

  reopened.state.sessions[0].name = '수정';
  reopened.state.sessions.at(-1)!.state = 'busy';
  reopened.commitAccount(accountRow, { ...accountRow, name: 'Personal' });
  const saved = () => JSON.parse(readFileSync(original.file, 'utf8')).sessions;
  assert.deepEqual(saved(), reopened.state.sessions);
  const recovered = new Store(root);
  assert.equal(recovered.state.sessions[0].name, '수정');
  assert.equal(recovered.state.sessions.at(-1)!.state, 'stopped');
  assert.deepEqual(saved(), recovered.state.sessions);
});

test('startup repairs interrupted sessions and missing settings without reordering untouched archived rows', t => {
  const root = temporary(t), original = largeHistory(root);
  const value = JSON.parse(readFileSync(original.file, 'utf8'));
  const codex = account(root, { provider: 'codex' });
  value.accounts.push(codex);
  const archived = value.sessions.map(({ name, ...fields }: ManagedSession) => ({ name, ...fields }));
  const active = { ...archived[0], id: randomUUID(), state: 'busy', archivedAt: undefined };
  const login = { ...active, id: randomUUID(), kind: 'login', loginState: 'waiting' };
  const damaged = { ...active, id: randomUUID(), accountId: codex.id, provider: 'codex', codexBinding: { version: 1 } };
  value.sessions = [...archived, active, login, damaged];
  delete value.settings.language;
  writeFileSync(original.file, JSON.stringify(value));
  const reopened = new Store(root), saved = readFileSync(original.file);
  const updated = JSON.parse(saved.toString('utf8'));
  assert.equal(updated.settings.language, 'ko');
  assert.equal(updated.sessions.at(-3).state, 'stopped');
  // The app reads the account before it decides how an interrupted login ended.
  assert.deepEqual([updated.sessions.at(-2).state, updated.sessions.at(-2).loginState], ['stopped', 'waiting']);
  assert.deepEqual(updated.sessions.at(-1).codexBinding, { version: 1, status: 'blocked', invalid: true });
  assert.match(updated.sessions.at(-1).error, /원본/);
  assert.equal(JSON.stringify(updated.sessions.slice(0, archived.length)), JSON.stringify(archived));
  assert.deepEqual(reopened.state.sessions, updated.sessions);
  const stable = new Store(root, { fsyncSync: () => { throw new Error('unchanged startup must not publish'); } });
  assert.deepEqual(stable.state, JSON.parse(JSON.stringify(reopened.state)));
  assert.deepEqual(readFileSync(original.file), saved);
});

test('reordered and duplicate session fields cannot make a different serialized history inherit a validated index', t => {
  const root = temporary(t), store = largeHistory(root);
  const { sessions, ...rest } = store.state;
  const duplicate = [{ ...sessions[0], id: sessions[1].id }, ...sessions.slice(1)];
  for (const raw of [
    JSON.stringify({ ...rest, sessions }),
    JSON.stringify({ sessions: sessions.map(({ name, ...fields }) => ({ name, ...fields })), ...rest }),
    '{"sessions":' + JSON.stringify(duplicate) + ',' + JSON.stringify({ sessions, ...rest }).slice(1),
  ]) {
    writeFileSync(store.file, raw);
    const opened = new Store(root);
    assert.deepEqual(opened.state.sessions, sessions);
    Object.defineProperty(opened.state.sessions[0], 'toJSON', { value: () => duplicate[0], configurable: true });
    assert.throws(() => opened.save(), /sessions.id/);
    assert.equal(readFileSync(store.file, 'utf8'), raw);
    Reflect.deleteProperty(opened.state.sessions[0], 'toJSON');
    opened.state.sessions.reverse();
    opened.save();
    assert.deepEqual(new Store(root).state.sessions, [...sessions].reverse());
  }
});

test('an initial publication failure and an external replacement cannot advance a reopened writer', t => {
  const root = temporary(t), store = largeHistory(root), bytes = readFileSync(store.file);
  let fail = true;
  const current = new Store(root, { fsyncSync: fd => {
    if (fail && fstatSync(fd).isFile()) throw new Error('controlled failure');
    fsyncSync(fd);
  } });
  const source = current.state.accounts[0], rename = () => current.commitAccount(source, { ...source, name: 'Changed' });
  assert.throws(rename, { publication: 'not-published' });
  assert.equal(current.writable, true);
  assert.deepEqual(readFileSync(store.file), bytes);
  fail = false;
  const other = new Store(root);
  other.state.sessions.reverse();
  other.save();
  const replacement = readFileSync(store.file);
  assert.equal(replacement.length, bytes.length);
  assert.throws(rename, /다시 시작/);
  assert.equal(current.writable, false);
  assert.deepEqual(readFileSync(store.file), replacement);
  assert.deepEqual(new Store(root).state.sessions, other.state.sessions);
});

test('a serialization hook cannot publish bytes that fail the restart schema', t => {
  const root = temporary(t), store = new Store(root), a = account(root); store.state.accounts.push(a); store.save();
  const bytes = readFileSync(store.file), entries = readdirSync(root);
  Object.defineProperty(a.usage, 'toJSON', { configurable: true, value: () => ({ ...a.usage, windows: null }) });
  assert.throws(() => store.save(), /저장|형식/);
  assert.deepEqual(readFileSync(store.file), bytes); assert.deepEqual(readdirSync(root), entries);
  delete (a.usage as typeof a.usage & { toJSON?: unknown }).toJSON;
  store.save(); assert.equal(new Store(root).state.accounts[0].id, a.id);
});

test('a dangling legacy temporary link remains untouched by state publication', t => {
  const root = temporary(t), store = new Store(root), temp = store.file + '.tmp', missing = join(root, 'missing');
  symlinkSync(missing, temp);
  store.save();
  assert.equal(lstatSync(temp).isSymbolicLink(), true);
  assert.ok(!readdirSync(root).includes('missing'));
  assert.equal(statSync(store.file).mode & 0o777, 0o600);
});

test('an unchanged save rechecks its durable state without another replacement', t => {
  const root = temporary(t);
  let syncs = 0, reads = 0, adopted = 0;
  const store = new Store(root, {
    fsyncSync: fd => { fsyncSync(fd); syncs++; },
    readSync: ((fd: number, data: Buffer, start: number, length: number, pos: number) => {
      const count = readSync(fd, data, start, Math.min(length, 37), pos);
      reads += count;
      return count;
    }) as StateFileOperations['readSync'],
  });
  const first = statSync(store.file);
  reads = 0;
  store.commit({}, () => { adopted++; });
  assert.equal(adopted, 1);
  assert.equal(reads, first.size);
  assert.equal(syncs, 2);
  assert.equal(statSync(store.file).ino, first.ino);
  store.state.settings.closeToTray = false;
  store.save();
  assert.equal(syncs, 4);
  assert.equal(new Store(root).state.settings.closeToTray, false);
  store.save();
  assert.equal(syncs, 4);
  chmodSync(store.file, 0o644);
  store.save();
  assert.equal(syncs, 6);
  assert.equal(statSync(store.file).mode & 0o777, 0o600);
});

test('an unchanged save cannot skip a failed directory sync or act on an old inode', t => {
  const root = temporary(t);
  let fail = false, syncs = 0;
  const store = new Store(root, { fsyncSync: fd => {
    if (fail && fstatSync(fd).isDirectory()) throw new Error('directory not synced');
    fsyncSync(fd); syncs++;
  } });
  fail = true;
  store.state.settings.closeToTray = false;
  assert.throws(() => store.save(), { publication: 'published-verified' });
  assert.throws(() => store.save(), { publication: 'published-verified' });
  fail = false;
  store.save();
  const completed = syncs;
  store.save();
  assert.equal(syncs, completed);
  const other = join(root, 'replaced');
  writeFileSync(other, readFileSync(store.file), { mode: 0o600 });
  renameSync(other, store.file);
  store.save();
  assert.equal(syncs, completed + 2);
  const changed = readFileSync(store.file);
  changed[changed.length - 1] ^= 1;
  writeFileSync(store.file, changed);
  assert.throws(() => store.save(), /다시 시작/);
  assert.equal(store.writable, false);
  assert.deepEqual(readFileSync(store.file), changed);
});

test('an unchanged save refuses an edit during readback before adopting the candidate', t => {
  const root = temporary(t);
  let edit = false, adopted = false;
  const file = join(root, 'state.json');
  const store = new Store(root, {
    readSync: ((fd: number, data: Buffer, start: number, length: number, pos: number) => {
      const count = readSync(fd, data, start, length, pos);
      if (edit) { edit = false; writeFileSync(file, 'external'); }
      return count;
    }) as StateFileOperations['readSync'],
  });
  edit = true;
  assert.throws(() => store.commit({}, () => { adopted = true; }), /다시 시작/);
  assert.equal(adopted, false);
  assert.equal(store.writable, false);
  assert.equal(readFileSync(file, 'utf8'), 'external');
});

test('explicit replacement hooks and other files still publish matching contents', t => {
  const root = temporary(t), data = Buffer.from('same');
  for (const name of ['state.json', 'settings.json']) {
    const file = join(root, name), writer = new StateFileWriter(file), calls: string[] = [];
    writer.write(data, null);
    const first = statSync(file);
    writer.write(data, data, name === 'state.json' ? {
      beforeReplace: () => calls.push('before'), verified: () => calls.push('after'),
    } : undefined);
    assert.deepEqual(calls, name === 'state.json' ? ['before', 'after'] : []);
    assert.notEqual(statSync(file).ino, first.ino);
  }
});

test('failed publication preserves readable bytes and closes and removes only its own files', t => {
  const root = temporary(t), store = new Store(root), bytes = readFileSync(store.file), entries = readdirSync(root);
  for (const failure of ['write', 'sync', 'rename']) {
    const opened = new Set<number>();
    const overrides: Partial<StateFileOperations> = {
      openSync: ((...args: Parameters<typeof openSync>) => { const fd = openSync(...args); opened.add(fd); return fd; }) as typeof openSync,
      closeSync: fd => { opened.delete(fd); closeSync(fd); },
    };
    if (failure === 'write') overrides.writeSync = (() => { throw new Error('controlled write failure'); }) as typeof writeSync;
    if (failure === 'sync') overrides.fsyncSync = () => { throw new Error('controlled sync failure'); };
    if (failure === 'rename') overrides.renameSync = () => { throw new Error('controlled rename failure'); };
    assert.throws(() => new Store(root, overrides).save(), /controlled/);
    assert.deepEqual(readFileSync(store.file), bytes); assert.deepEqual(readdirSync(root), entries); assert.equal(opened.size, 0);
    assert.equal(new Store(root).state.version, 2);
  }
});

test('an exclusive create collision preserves the foreign link and its target', t => {
  const root = temporary(t), store = new Store(root), sentinel = join(root, 'sentinel'), bytes = readFileSync(store.file);
  writeFileWithMode(sentinel, 'external sentinel', 0o640); let collision = '';
  assert.throws(() => new Store(root, { openSync: ((path: string, flags: number, mode?: number) => {
    if (path.endsWith('.tmp')) { collision = path; symlinkSync(sentinel, path); }
    return openSync(path, flags, mode);
  }) as typeof openSync }).save());
  assert.equal(readFileSync(sentinel, 'utf8'), 'external sentinel'); assert.equal(statSync(sentinel).mode & 0o777, 0o640);
  assert.equal(lstatSync(collision).isSymbolicLink(), true); assert.deepEqual(readFileSync(store.file), bytes);
});

test('a replaced temporary path is refused and never cleaned up as an owned inode', t => {
  const root = temporary(t), store = new Store(root), sentinel = join(root, 'sentinel'), bytes = readFileSync(store.file);
  writeFileSync(sentinel, 'external sentinel'); let temp = '';
  assert.throws(() => new Store(root, {
    openSync: ((path: string, flags: number, mode?: number) => { if (path.endsWith('.tmp')) temp = path; return openSync(path, flags, mode); }) as typeof openSync,
    fsyncSync: fd => { fsyncSync(fd); if (fstatSync(fd).isFile()) { unlinkSync(temp); symlinkSync(sentinel, temp); } },
  }).save(), /변경/);
  assert.equal(readFileSync(sentinel, 'utf8'), 'external sentinel'); assert.equal(lstatSync(temp).isSymbolicLink(), true);
  assert.deepEqual(readFileSync(store.file), bytes);
});

test('a directory sync failure reports the already published readable state', t => {
  const root = temporary(t), store = new Store(root);
  const state = JSON.parse(readFileSync(store.file, 'utf8')); state.settings.closeToTray = false;
  writeFileSync(store.file, JSON.stringify(state), { mode: 0o644 });
  assert.throws(() => new Store(root, { fsyncSync: fd => {
    if (fstatSync(fd).isDirectory()) throw new Error('controlled directory sync failure');
    fsyncSync(fd);
  } }).save(), /교체했지만/);
  assert.equal(statSync(store.file).mode & 0o777, 0o600); assert.equal(new Store(root).state.settings.closeToTray, false);
  assert.equal(readdirSync(root).filter(name => name.endsWith('.tmp')).length, 0);
});

test('short writes and a stable directory alias publish complete state', t => {
  const root = temporary(t), actual = join(root, 'actual'), alias = join(root, 'alias'), first = new Store(actual);
  symlinkSync(actual, alias); first.state.settings.closeToTray = false; first.save();
  new Store(alias, { writeSync: ((fd: number, buffer: Buffer, offset: number, length: number, position: number) =>
    writeSync(fd, buffer, offset, Math.min(length, 7), position)) as typeof writeSync }).save();
  assert.equal(new Store(actual).state.settings.closeToTray, false);
  renameSync(actual, join(root, 'moved'));
  assert.throws(() => first.save()); assert.equal(new Store(join(root, 'moved')).state.settings.closeToTray, false);
});

test('nested corrupt state is refused before rewriting original bytes or starting the controller', t => {
  const root = temporary(t), store = new Store(root), a = account(root); store.state.accounts.push(a); store.save();
  const original = JSON.parse(readFileSync(store.file, 'utf8')); delete original.accounts[0].manualCredits;
  const bytes = JSON.stringify(original), temp = `${store.file}.tmp`;
  writeFileSync(store.file, bytes, { mode: 0o600 }); writeFileSync(temp, 'old unfinished write');
  const mode = statSync(store.file).mode;
  assert.throws(() => new Store(root), /데이터|형식/);
  assert.equal(readFileSync(store.file, 'utf8'), bytes); assert.equal(statSync(store.file).mode, mode);
  assert.equal(readFileSync(temp, 'utf8'), 'old unfinished write');
  assert.throws(() => new Controller(root, root, { openFolder: async () => {}, pickDirectory: async () => null, setLaunchAtLogin: () => {}, copyText: async () => {}, readText: async () => '' }, () => {}));
});

test('structural and reference errors preserve stored bytes without logging rejected values', t => {
  const root = temporary(t), store = new Store(root), a = account(root); store.state.accounts.push(a); store.save();
  const base = JSON.parse(readFileSync(store.file, 'utf8'));
  for (const mutate of [
    (s: typeof base) => { s.accounts[0].usage.windows = null; },
    (s: typeof base) => { s.accounts[0].auth = 'SECRET_REJECTED_VALUE'; },
    (s: typeof base) => { s.accounts[0].schedule.enabled = 'true'; },
    (s: typeof base) => { s.accounts.push(s.accounts[0]); },
    (s: typeof base) => { s.active.codex = a.id; },
    (s: typeof base) => { s.settings.closeToTray = null; },
    (s: typeof base) => { s.version = 3; },
    (s: typeof base) => { s.unknown = 'SECRET_REJECTED_VALUE'; },
  ]) {
    const candidate = structuredClone(base); mutate(candidate);
    const bytes = JSON.stringify(candidate); writeFileSync(store.file, bytes);
    assert.throws(() => new Store(root), error => error instanceof Error && !error.message.includes('SECRET_REJECTED_VALUE'));
    assert.equal(readFileSync(store.file, 'utf8'), bytes);
  }
  writeFileSync(store.file, '{"SECRET_REJECTED_VALUE"');
  assert.throws(() => new Store(root), error => error instanceof Error && !error.message.includes('SECRET_REJECTED_VALUE'));
});

test('supported settings defaults, legacy browser metadata and pending redemption survive repeated reloads', t => {
  const root = temporary(t), store = new Store(root), a = account(root, { browserProfile: 'legacy-browser' });
  a.pendingRedemption = { idempotencyKey: 'persisted-key', creditId: 'credit' }; store.state.accounts.push(a); store.save();
  const value = JSON.parse(readFileSync(store.file, 'utf8')); delete value.settings.closeToTray; delete value.settings.accountBanner;
  writeFileSync(store.file, JSON.stringify(value));
  const loaded = new Store(root); assert.equal(loaded.state.settings.closeToTray, true); assert.equal(loaded.state.settings.accountBanner, true);
  const again = new Store(root); assert.deepEqual(again.state, loaded.state);
  assert.equal(again.state.accounts[0].browserProfile, 'legacy-browser'); assert.deepEqual(again.state.accounts[0].pendingRedemption, a.pendingRedemption);
  assert.equal(again.state.sessions.length, 0); assert.equal(statSync(store.file).mode & 0o777, 0o600);
});

test('v1 migration preserves exact original bytes once and refuses unsafe backup publication', t => {
  const root = temporary(t), store = new Store(root);
  const legacy = structuredClone(store.state); legacy.version = 1; delete legacy.switchOperations; delete legacy.recentProjects;
  const original = Buffer.from(JSON.stringify(legacy)); writeFileSync(store.file, original);
  const migrated = new Store(root);
  assert.equal(migrated.state.version, 2); assert.deepEqual(readFileSync(join(root, 'state-v1-backup.json')), original);
  migrated.commit({ settings: { ...migrated.state.settings, closeToTray: false } });
  new Store(root); assert.deepEqual(readFileSync(join(root, 'state-v1-backup.json')), original);
  const modified = { ...legacy, settings: { ...legacy.settings, accountBanner: false } };
  const updated = Buffer.from(JSON.stringify(modified)); writeFileSync(store.file, updated); new Store(root);
  const backups = readdirSync(root).filter(name => /^state-v1-backup-[a-f0-9]+\.json$/.test(name));
  assert.equal(backups.length, 1); assert.deepEqual(readFileSync(join(root, backups[0])), updated);
  assert.deepEqual(readFileSync(join(root, 'state-v1-backup.json')), original);
  const unsafe = temporary(t), first = new Store(unsafe), sentinel = join(unsafe, 'sentinel');
  writeFileSync(first.file, original); writeFileSync(sentinel, 'retained'); symlinkSync(sentinel, join(unsafe, 'state-v1-backup.json'));
  assert.throws(() => new Store(unsafe)); assert.deepEqual(readFileSync(first.file), original); assert.equal(readFileSync(sentinel, 'utf8'), 'retained');
});

test('interrupted switch retains original descriptors and reserves recovery capacity before effects', t => {
  const root = temporary(t), store = new Store(root), source = account(root), target = account(root);
  const session: ManagedSession = { id: randomUUID(), accountId: source.id, provider: source.provider, name: 'Work', cwd: root, kind: 'work', state: 'idle', nativeId: randomUUID(), transcript: join(source.directory, 'transcript.jsonl'), startedAt: Date.now() };
  store.commit({ accounts: [source, target], sessions: [session] });
  const operation: SwitchOperation = { id: randomUUID(), previewId: randomUUID(), targetId: target.id, provider: source.provider, revision: 0, createdAt: Date.now(), updatedAt: Date.now(), status: 'running', entries: [{ sessionId: session.id, name: session.name, source: { accountId: source.id, nativeId: session.nativeId, transcript: session.transcript }, phase: 'source-stopped' }] };
  store.commitSwitch(operation); assert.ok(store.capacity().reservedBytes > 0);
  assert.throws(() => store.removeSession(session.id));
  const old = structuredClone(store.state);
  store.commit({ activities: [{ id: randomUUID(), at: 0, level: 'info', title: 'x'.repeat(2 * 1024 * 1024) }] });
  assert.deepEqual(store.state.switchOperations, old.switchOperations);
  const restarted = new Store(root), recovered = restarted.state.switchOperations![0];
  assert.equal(recovered.status, 'recovery-required'); assert.equal(recovered.revision, 1);
  assert.deepEqual(recovered.entries[0].source, operation.entries[0].source); assert.equal(recovered.entries[0].phase, 'recovery-required');
  restarted.commitSwitch({ ...recovered, status: 'complete', entries: recovered.entries.map(entry => ({ ...entry, phase: 'source-restored' })) });
  assert.equal(restarted.capacity().reservedBytes, 0); restarted.removeSession(session.id);
  assert.equal(new Store(root).state.sessions.length, 0); assert.equal(restarted.state.switchOperations!.length, 0);
});

test('materialized switch recovery metadata consumes its reservation instead of charging twice', t => {
  const root = temporary(t), store = new Store(root), source = account(root), target = account(root);
  const session: ManagedSession = { id: randomUUID(), accountId: source.id, provider: source.provider, name: 'Work', cwd: root, kind: 'work', state: 'stopped', nativeId: randomUUID(), transcript: join(source.directory, 'saved.jsonl'), startedAt: Date.now() };
  store.commit({ accounts: [source, target], sessions: [session] });
  const operation: SwitchOperation = { id: randomUUID(), previewId: randomUUID(), targetId: target.id, provider: source.provider, revision: 0, createdAt: Date.now(), updatedAt: Date.now(), status: 'running', entries: [{ sessionId: session.id, name: session.name, source: { accountId: source.id, nativeId: session.nativeId, transcript: session.transcript }, phase: 'planned' }] };
  store.commitSwitch(operation);
  store.commit({ activities: [{ id: randomUUID(), at: 0, level: 'info', title: 'x'.repeat(2 * 1024 * 1024) }] });
  const reserved = store.capacity().reservedBytes;
  store.commitSwitch({ ...operation, revision: 1, entries: [{ ...operation.entries[0], target: { accountId: target.id, nativeId: session.nativeId, transcript: 'a'.repeat(4096) }, phase: 'prepared', error: '\u0000'.repeat(1000) }] });
  assert.ok(store.capacity().reservedBytes < reserved); assert.equal(store.capacity().availableBytes, null);
  assert.equal(new Store(root).state.switchOperations![0].entries[0].target!.transcript!.length, 4096);
});

test('capacity reports the published UTF-8 revision without serializing mutable live state', t => {
  const directory = temporary(t), store = new Store(directory), initial = readFileSync(store.file).length;
  assert.equal(store.capacity().bytes, initial);
  Object.defineProperty(store.state.settings, 'toJSON', { configurable: true, value: () => { throw new Error('capacity must not serialize'); } });
  assert.equal(store.capacity().bytes, initial);
  assert.throws(() => store.save());
  assert.equal(store.capacity().bytes, initial);
  delete (store.state.settings as typeof store.state.settings & { toJSON?: unknown }).toJSON;
  store.commit({ activities: store.activity('한글 published revision') });
  assert.equal(store.capacity().bytes, readFileSync(store.file).length);
  assert.ok(store.capacity().bytes > initial);
});

test('opening healthy v2 state preserves its inode and the active writer', t => {
  const directory = temporary(t), store = new Store(directory), a = account(directory);
  store.commit({ accounts: [a] });
  const original = statSync(store.file);
  assert.deepEqual(new Store(directory).state, store.state);
  assert.equal(statSync(store.file).ino, original.ino);
  assert.equal(store.log('active writer'), true);
  assert.equal(new Store(directory).state.activities[0].title, 'active writer');
});

test('external restore between commits preserves restored bytes until restart', t => {
  const directory = temporary(t), store = new Store(directory);
  const replacement = JSON.parse(readFileSync(store.file, 'utf8'));
  replacement.settings.language = 'ko';
  const restored = Buffer.from(JSON.stringify(replacement));
  writeFileSync(store.file + '.restored', restored);
  renameSync(store.file + '.restored', store.file);
  assert.throws(() => store.log('unrelated'), /다시 시작/);
  assert.equal(store.writable, false);
  assert.deepEqual(readFileSync(store.file), restored);
  assert.equal(new Store(directory).state.settings.language, 'ko');
});

test('missing primary state preserves both migration inputs and identifies backup account counts', t => {
  const directory = temporary(t), store = new Store(directory);
  const first = JSON.parse(readFileSync(store.file, 'utf8'));
  first.version = 1; delete first.recentProjects; delete first.switchOperations;
  writeFileSync(store.file, JSON.stringify(first)); new Store(directory);
  first.accounts.push(account(directory)); writeFileSync(store.file, JSON.stringify(first)); new Store(directory);
  renameSync(store.file, store.file + '.moved');
  assert.throws(() => new Store(directory), /계정\/작업 수: state-v1-backup-\w{64}\.json \(1\/0\), state-v1-backup\.json \(0\/0\)$/);
  assert.equal(lstatSync(store.file, { throwIfNoEntry: false }), undefined);
});

test('private archive revisions only follow successful publication and stop after public reads', t => {
  const root = temporary(t), seed = largeHistory(root), id = seed.state.sessions[0].id;
  let failure: 'file' | 'directory' | undefined;
  const store = new Store(root, { fsyncSync(fd) {
    if (failure === (fstatSync(fd).isDirectory() ? 'directory' : 'file')) throw new Error('ENOSPC');
    fsyncSync(fd);
  } }), source = store.state.accounts[0];
  const read = () => JSON.parse(readFileSync(store.file, 'utf8')).sessions;
  store.save();
  failure = 'file';
  assert.throws(() => store.archivePrivate(id, false, () => {}), { publication: 'not-published' });
  failure = undefined;
  store.save();
  assert.equal(read()[0].archivedAt, 2);
  failure = 'directory';
  assert.throws(() => store.archivePrivate(id, false, () => {}), { publication: 'published-verified' });
  failure = undefined;
  assert.equal(read()[0].archivedAt, undefined);
  assert.deepEqual(store.snapshotState().sessions, read());
  store.save();
  assert.equal(read()[0].archivedAt, undefined);
  for (const archived of [false, true]) {
    assert.equal(store.archivePrivate(id, archived, row => { row.name = 'guard'; }), true);
    const stringify = t.mock.method(JSON, 'stringify');
    try {
      store.commitAccount(source, { ...source, name: String(archived) });
      assert.equal(stringify.mock.calls.some(call => call.arguments[0]?.sessions?.length === 128), false);
    } finally { stringify.mock.restore(); }
    const rows = read();
    assert.equal(rows[0].archivedAt !== undefined, archived);
    assert.equal(rows[0].name, seed.state.sessions[0].name);
    assert.deepEqual(store.snapshotState().sessions, rows);
  }
  const live = store.state.sessions;
  live.reverse();
  live[0].name = 'Changed';
  assert.equal(store.archivePrivate(id, false, () => {}), false);
  store.save();
  assert.deepEqual(read(), live);
});

test('metadata hooks and same-length external edits invalidate archive reuse', t => {
  const root = temporary(t), seed = largeHistory(root), id = seed.state.sessions[0].id;
  const store = new Store(root);
  const settings = store.state.settings;
  Object.defineProperty(settings, 'toJSON', { value() {
    store.state.sessions[1].name = 'External';
    return { ...settings };
  }, configurable: true });
  store.archivePrivate(id, false, () => {});
  Reflect.deleteProperty(settings, 'toJSON');
  assert.equal(store.historicalWork(''), undefined);
  store.save();
  assert.equal(JSON.parse(readFileSync(store.file, 'utf8')).sessions[1].name, 'External');
  const fresh = new Store(root);
  assert.equal(fresh.archivePrivate(id, true, () => {}), true);
  const bytes = readFileSync(fresh.file), external = Buffer.from(bytes.toString().replace('작업 0', '수정 0'));
  assert.equal(bytes.length, external.length);
  assert.notDeepEqual(bytes, external);
  writeFileSync(fresh.file, external);
  assert.throws(() => fresh.save(), /다시 시작/);
  assert.equal(fresh.writable, false);
  assert.deepEqual(readFileSync(fresh.file), external);
});

test('private archive edits reuse only an unambiguous canonical row and match full UTF-8 encoding', t => {
  const root = temporary(t), seed = largeHistory(root), rows = seed.state.sessions;
  rows[1].name = '이름 😀 } , {"id":"\\\n';
  rows[2].name = '가'.repeat(25000);
  rows[4].codexBinding = { ...rows[3] } as unknown as ManagedSession['codexBinding'];
  seed.save();
  const store = new Store(root);
  const verify = () => {
    const expected = store.snapshotState().sessions;
    const rest = Object.fromEntries(Object.entries(Object.getOwnPropertyDescriptors(store.state))
      .filter(([key]) => key !== 'sessions').map(([key, d]) => [key, d.value]));
    assert.deepEqual(readFileSync(store.file), Buffer.from(JSON.stringify({ sessions: expected, ...rest })));
  };
  function edit(i: number, archived: boolean, full: boolean) {
    const stringify = t.mock.method(JSON, 'stringify');
    try {
      assert.equal(store.archivePrivate(rows[i].id, archived, () => {}), true);
      assert.equal(stringify.mock.calls.some(call => call.arguments[0]?.sessions?.length === rows.length), full);
    } finally { stringify.mock.restore(); }
    verify();
    assert.equal(store.snapshotState().sessions[i].archivedAt !== undefined, archived);
  }
  edit(0, false, false);
  for (const index of [1, 64, 127]) { edit(index, false, false); edit(index, true, false); }
  edit(2, false, true);
  edit(3, false, true);
  edit(0, true, false);
  assert.deepEqual(new Store(root).state.sessions, store.snapshotState().sessions);
});

test('first reopened metadata edit and private removals splice UTF-8 history without full re-encoding', t => {
  const root = temporary(t), seed = largeHistory(root, 140), rows = seed.state.sessions;
  rows[0].name = '첫줄 😀 },{"id":"\\"\\n';
  rows[1].name = '둘째 한글';
  rows[64].name = '중간 😀';
  rows[139].name = '마지막';
  seed.save();

  const store = new Store(root), owner = store.state.accounts[0];
  const verify = () => {
    const expected = store.snapshotState().sessions;
    const rest = Object.fromEntries(Object.entries(Object.getOwnPropertyDescriptors(store.state))
      .filter(([key]) => key !== 'sessions').map(([key, d]) => [key, d.value]));
    assert.deepEqual(readFileSync(store.file), Buffer.from(JSON.stringify({ sessions: expected, ...rest })));
  };

  // First metadata edit after reopening must reuse the published private prefix directly.
  const firstMeta = t.mock.method(JSON, 'stringify');
  try {
    store.commitAccount(owner, { ...owner, name: 'First Reopen Edit' });
    assert.equal(firstMeta.mock.calls.some(call => call.arguments[0]?.sessions?.length === rows.length), false);
  } finally { firstMeta.mock.restore(); }
  verify();

  // Single and batch removals from private history splice UTF-8 slices without serializing survivors.
  const expected = rows.slice();
  const batches = [
    [expected[0].id],
    [expected[64].id, expected[65].id, expected[139].id],
    [expected[1].id, expected[2].id, expected[3].id],
  ];
  for (const batch of batches) {
    const ids = new Set(batch);
    const nextExpected = expected.filter(row => !ids.has(row.id));
    const stringify = t.mock.method(JSON, 'stringify');
    try {
      store.removeSessions(ids);
      assert.equal(stringify.mock.calls.some(call => call.arguments[0]?.sessions?.length === nextExpected.length), false);
    } finally { stringify.mock.restore(); }
    expected.length = 0;
    expected.push(...nextExpected);
    verify();
    assert.deepEqual(new Store(root).state.sessions, expected);
  }

  // Removing every remaining private row drops cleanly to empty history without full encoding.
  const all = new Set(expected.map(row => row.id));
  const clearAll = t.mock.method(JSON, 'stringify');
  try {
    store.removeSessions(all);
    assert.equal(clearAll.mock.calls.some(call => Array.isArray(call.arguments[0]?.sessions) && call.arguments[0].sessions.length > 0), false);
  } finally { clearAll.mock.restore(); }
  assert.deepEqual(store.state.sessions, []);
  assert.deepEqual(new Store(root).state.sessions, []);
});

test('non-canonical pretty-printed reopened state falls back safely on private edit and removal', t => {
  const root = temporary(t), seed = largeHistory(root);
  const pretty = JSON.stringify(JSON.parse(readFileSync(seed.file, 'utf8')), null, 2);
  writeFileSync(seed.file, pretty, { mode: 0o600 });
  const store = new Store(root);
  const firstId = seed.state.sessions[0].id, secondId = seed.state.sessions[1].id;
  assert.equal(store.archivePrivate(firstId, false, () => {}), true);
  store.removeSessions(new Set([secondId]));
  const reopened = new Store(root);
  assert.equal(reopened.state.sessions.length, seed.state.sessions.length - 1);
  assert.equal(reopened.state.sessions[0].archivedAt, undefined);
});

test('private archive reuse releases on metadata access and validates external mutations', t => {
  const root = temporary(t), seed = largeHistory(root), store = new Store(root);
  const id = seed.state.sessions[0].id;
  store.save();
  const previous = store.state.accounts;
  Object.defineProperty(store.state, 'accounts', { enumerable: true, configurable: true, get() {
    store.state.sessions[1].name = 'Changed by getter';
    return previous;
  } });
  assert.equal(store.archivePrivate(id, false, () => {}), true);
  assert.equal(store.historicalWork(''), undefined);
  assert.equal(JSON.parse(readFileSync(store.file, 'utf8')).sessions[1].name, 'Changed by getter');
  const before = readFileSync(store.file);
  store.state.sessions[1].id = id;
  assert.throws(() => store.save(), /sessions.id/);
  assert.deepEqual(readFileSync(store.file), before);
});

test('an archive row encoding failure leaves the published revision usable', t => {
  const root = temporary(t), seed = largeHistory(root), store = new Store(root);
  store.save();
  const id = seed.state.sessions[0].id, bytes = readFileSync(store.file), original = JSON.stringify;
  const stringify = t.mock.method(JSON, 'stringify', ((value: ManagedSession) => {
    if (value?.id === id && value.archivedAt === undefined) throw new Error('row encoding failed');
    return original(value);
  }) as typeof JSON.stringify);
  try {
    assert.throws(() => store.archivePrivate(id, false, () => {}), /데이터를 직렬화하지 못했습니다/);
  } finally { stringify.mock.restore(); }
  assert.deepEqual(readFileSync(store.file), bytes);
  assert.equal(store.snapshotState().sessions[0].archivedAt, 2);
  assert.equal(store.archivePrivate(id, false, () => {}), true);
  assert.equal(new Store(root).state.sessions[0].archivedAt, undefined);
});

test('opening the state removes only copies left by an interrupted save and reports a failure to do so', t => {
  const directory = join(temporary(t), 'app'); new Store(directory).save();
  const left = join(directory, `state.json.${randomUUID()}.tmp`), linked = join(directory, `state.json.${randomUUID()}.tmp`);
  const others = [join(directory, `usage-starts.json.${randomUUID()}.tmp`), join(directory, 'state.json.backup.tmp')];
  for (const file of [left, ...others]) writeFileSync(file, 'copy'); symlinkSync(others[1], linked);
  const refused = new Store(directory, { unlinkSync: () => { throw new Error('EPERM'); } });
  assert.equal(existsSync(left), true); assert.match(refused.state.activities.at(-1)!.title, /임시 파일/); assert.equal(refused.state.activities.at(-1)!.level, 'error');
  new Store(directory);
  assert.equal(existsSync(left), false); for (const file of [linked, ...others]) assert.equal(lstatSync(file, { throwIfNoEntry: false }) !== undefined, true, file);
  rmSync(join(directory, 'state.json')); writeFileSync(left, 'copy'); writeFileSync(join(directory, 'profile-roots.json'), '{}');
  assert.throws(() => new Store(directory), /state.json이 없습니다/); assert.equal(existsSync(left), true, 'a copy stays when the state is missing');
});

test('work cut off by an unexpected quit is recorded once, without the request that named it', t => {
  const root = temporary(t), a = account(root, { provider: 'codex' }), store = new Store(root);
  const session = (name: string, state: ManagedSession['state'], kind: ManagedSession['kind'] = 'work'): ManagedSession => ({ id: randomUUID(), accountId: a.id, provider: 'codex', kind, name, cwd: root, nativeId: null, transcript: null, state, startedAt: 1 });
  store.commit({ accounts: [a], sessions: [session('running', 'idle'), { ...session('Keep this request out of activity', 'busy'), autoName: true }, session('새 작업', 'idle'), session('finished', 'stopped'), session('failed', 'error'), session('sign-in', 'idle', 'login')] });
  const [event, ...rest] = new Store(root).state.activities;
  assert.deepEqual([event.title, event.level, event.detail, rest], ['앱이 예기치 않게 종료되어 실행 중이던 작업이 중단됐습니다.', 'error', ['running', basename(root), basename(root)].map(name => `${name}: ${root}`).join('\n'), []]);
  assert.equal(new Store(root).state.activities.length, 1);
});
