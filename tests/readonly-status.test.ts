import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs, { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import threads from 'node:worker_threads';
import { join } from 'node:path';
import { ReadonlyStatus } from '../electron/readonly-status';
import { temporary } from './helpers';

function watchFixture(t: TestContext, automatic = true) {
  class Watch extends EventEmitter {
    closes = 0;
    constructor() {
      super();
      handles.push(this);
      this.on('change', (_event, name) => this.emit('message', name));
      if (automatic) queueMicrotask(() => this.emit('message', true));
    }
    close() { this.closes++; this.emit('exit', 0); }
    async terminate() { this.close(); return 0; }
    unref() {}
  }
  const handles: Watch[] = [];
  const open = t.mock.method(threads, 'Worker', function () { return new Watch(); });
  syncBuiltinESMExports();
  t.after(() => { open.mock.restore(); syncBuiltinESMExports(); });
  const directory = join(temporary(t), 'state'); mkdirSync(directory);
  const subscribe = (name: string) => {
    const status = new ReadonlyStatus(directory, () => [join(directory, name)], [], () => name, () => 'pending');
    t.after(() => status.close()); return status;
  };
  return { directory, handles, subscribe };
}

test('unused status caches neither open nor keep a folder watch alive', async t => {
  const { handles, subscribe } = watchFixture(t);
  const unused = subscribe('unused'), active = subscribe('active');
  unused.invalidate(true);
  assert.equal(unused.hasCandidate(() => true), false);
  assert.equal(handles.length, 0);
  await active.refresh();
  await active.close();
  assert.equal(handles[0].closes, 1);
  await unused.close();
  assert.equal(unused.get(), 'pending');
  assert.equal(await unused.refresh(), 'pending');
  assert.equal(handles.length, 1);
});

test('one folder watch preserves independent path filters and closes only with its last subscriber', async t => {
  const { handles, subscribe } = watchFixture(t);
  const a = subscribe('a'), b = subscribe('b');
  assert.equal(a.get(), 'pending');
  assert.equal(handles.length, 1);
  await Promise.all([a.refresh(), b.refresh()]);
  assert.equal(handles.length, 1);
  handles[0].emit('change', 'rename', 'a/child');
  assert.equal(a.get(), 'pending'); assert.equal(b.get(), 'b');
  await a.close(); await a.close();
  assert.equal(handles[0].closes, 0);
  handles[0].emit('change', 'rename', 'b');
  assert.equal(b.get(), 'pending');
  await b.close();
  assert.equal(handles[0].closes, 1);
  const restart = subscribe('a');
  const first = restart.refresh();
  assert.equal(handles.length, 2);
  assert.equal(await first, 'a');
  handles[0].emit('change', 'rename', 'a');
  assert.equal(restart.get(), 'a');
});

test('unrelated watch events reuse the displayed paths while reads follow the current selection', async t => {
  const { directory, handles } = watchFixture(t);
  const selected = [join(directory, 'old', 'file')];
  let reads = 0;
  const cache = new ReadonlyStatus(directory, () => { reads++; return selected; }, [join(directory, 'tree')],
    () => selected[0], () => 'pending');
  t.after(() => cache.close());
  const notify = (name: string) => handles[0].emit('change', 'rename', name);
  assert.equal(await cache.refresh(), selected[0]);
  const confirmed = reads;
  for (let i = 0; i < 100; i++) notify('usage.sqlite-wal');
  assert.equal(reads, confirmed);
  assert.equal(cache.get(), selected[0]);
  assert.ok(reads > confirmed);

  selected[0] = join(directory, 'new', 'file');
  assert.equal(cache.get(), 'pending');
  assert.equal(await cache.refresh(), selected[0]);
  notify('old/file'); notify('new/file-other');
  assert.equal(cache.get(), selected[0]);
  for (const name of ['new', 'new/file', 'new/file/child', 'tree/nested']) {
    notify(name);
    assert.equal(cache.get(), 'pending');
    assert.equal(await cache.refresh(), selected[0]);
  }
  selected[0] = join(directory, '..', 'external');
  assert.equal(cache.get(), 'pending');
  assert.equal(await cache.refresh(), selected[0]);
  const external = reads;
  notify('state.json'); assert.equal(reads, external);
  writeFileSync(selected[0], 'external update');
  assert.equal(cache.get(), 'pending');
  assert.equal(await cache.refresh(), selected[0]);
  notify('../external');
  assert.equal(cache.get(), 'pending');
});

test('a selection containing the watched directory still observes nested changes', async t => {
  const { directory, handles } = watchFixture(t);
  for (const parent of [directory, join(directory, '..')]) {
    const cache = new ReadonlyStatus(directory, () => [parent], [], () => 'ready', () => 'pending');
    t.after(() => cache.close());
    assert.equal(await cache.refresh(), 'ready');
    handles[0].emit('change', 'rename', 'subdirectory/new');
    assert.equal(cache.get(), 'pending');
  }
});

test('a missing root at subscription is watched when a later validation finds it', async t => {
  const { directory, handles, subscribe } = watchFixture(t);
  renameSync(directory, directory + '-retained');
  const status = subscribe('a');
  await status.refresh();
  assert.equal(handles.length, 0);
  mkdirSync(directory);
  assert.equal(await status.refresh(), 'a');
  assert.equal(handles.length, 1);
  handles[0].emit('change', 'rename', 'a');
  assert.equal(status.get(), 'pending');
});

for (const reason of ['error', 'close', 'replacement'] as const) test(`a shared watch reconnects after ${reason} and ignores obsolete events`, async t => {
  const { directory, handles, subscribe } = watchFixture(t);
  let elapsed = 20;
  t.mock.method(performance, 'now', () => elapsed);
  const a = subscribe('a'), b = subscribe('b');
  await Promise.all([a.refresh(), b.refresh()]);
  if (reason === 'replacement') { renameSync(directory, directory + '-old'); mkdirSync(directory); }
  else if (reason === 'error') handles[0].emit('error', new Error('watch unavailable'));
  else handles[0].close();
  assert.equal(a.get(), 'pending'); assert.equal(b.get(), 'pending');
  if (reason !== 'replacement') {
    await Promise.all([a.refresh(), b.refresh()]);
    assert.equal(handles.length, 1);
    elapsed += 1000;
    assert.equal(a.get(), 'pending'); assert.equal(b.get(), 'pending');
  }
  await Promise.all([a.refresh(), b.refresh()]);
  assert.equal(handles.length, 2);
  assert.equal(handles[0].closes, 1);
  handles[0].emit('change', 'rename', 'a'); handles[0].emit('error', new Error('late error'));
  assert.equal(a.get(), 'a'); assert.equal(b.get(), 'b');
  handles[1].emit('change', 'rename', null);
  assert.equal(a.get(), 'pending'); assert.equal(b.get(), 'pending');
});

test('the last close and a new subscription share the wait for a retiring worker', async t => {
  const { handles, subscribe } = watchFixture(t);
  const old = subscribe('old');
  assert.equal(await old.refresh(), 'old');
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  handles[0].terminate = async () => { await gate; handles[0].close(); return 0; };
  const closing = old.close();
  const another = old.close();
  const a = subscribe('a'), b = subscribe('b');
  const next = Promise.all([a.refresh(), b.refresh()]);
  let finished = false;
  void another.then(() => { finished = true; });
  try {
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(finished, false);
    assert.equal(handles.length, 1);
  } finally { release(); }
  await Promise.all([closing, another]);
  assert.deepEqual(await next, ['a', 'b']);
  assert.equal(handles.length, 2);
  handles[0].emit('message', null);
  assert.equal(a.get(), 'a');
  handles[1].emit('message', 'b');
  assert.equal(b.get(), 'pending');
});

test('a reader closing during watch startup does not inspect or leak a worker', async t => {
  const { handles, subscribe } = watchFixture(t, false);
  const a = subscribe('a');
  const start = a.refresh();
  await a.close();
  assert.equal(await start, 'pending');
  assert.equal(handles[0].closes, 1);
});

test('a failed watch start uses metadata until the next subscription is ready', async t => {
  const { directory, handles } = watchFixture(t, false);
  let time = 20;
  t.mock.method(performance, 'now', () => time);
  const tree = join(directory, 'tree'), file = join(tree, 'one');
  mkdirSync(tree); writeFileSync(file, 'before');
  const cache = new ReadonlyStatus(directory, () => [], [tree], () => readFileSync(file, 'utf8'), () => 'pending');
  t.after(() => cache.close());
  const start = cache.refresh();
  handles[0].emit('error', new Error('unavailable'));
  assert.equal(await start, 'before');
  for (let i = 0; i < 10; i++) assert.equal(await cache.refresh(), 'before');
  assert.equal(handles.length, 1);
  time += 1000;
  const displayed = cache.get();
  const waiting = cache.refresh();
  assert.equal(handles.length, 2);
  writeFileSync(file, 'after');
  handles[1].emit('message', true);
  assert.equal(await waiting, 'after');
  assert.equal(displayed, 'pending');
});

test('warm status and unchanged metadata sweeps reuse confirmed validation without reading retained bytes', async t => {
  const directory = temporary(t), tree = join(directory, 'recovery'), file = join(tree, 'retained'); mkdirSync(tree); writeFileSync(file, 'original');
  let reads = 0, changes = 0;
  const cache = new ReadonlyStatus(directory, () => [], [tree], () => { reads++; return readFileSync(file, 'utf8'); }, () => 'pending', () => { changes++; });
  t.after(() => cache.close());
  assert.equal(cache.get(), 'pending'); assert.equal(reads, 0);
  assert.equal(await cache.refresh(), 'original');
  const confirmedReads = reads;
  for (let i = 0; i < 20; i++) assert.equal(cache.get(), 'original');
  assert.equal(await cache.refresh(), 'original'); assert.equal(reads, confirmedReads);
  writeFileSync(file, 'changed retained bytes');
  assert.equal(await cache.refresh(), 'changed retained bytes'); assert.equal(cache.get(), 'changed retained bytes');
  assert.ok(reads > confirmedReads); assert.ok(changes >= 2);
});

test('watch-independent rechecks still run after the system clock is set back', async t => {
  const { directory } = watchFixture(t);
  const tree = join(directory, 'tree'), file = join(tree, 'item');
  mkdirSync(tree); writeFileSync(file, 'old');
  const cache = new ReadonlyStatus(directory, () => [], [tree], () => readFileSync(file, 'utf8'), () => 'pending');
  t.after(() => cache.close());
  let elapsed = 20, wall = Date.now();
  t.mock.method(performance, 'now', () => elapsed);
  t.mock.method(Date, 'now', () => wall);
  assert.equal(await cache.refresh(), 'old');
  const recheck = t.mock.method(cache, 'refresh');
  // The mock watch intentionally delivers no event.
  writeFileSync(file, 'current');
  wall -= 3_600_000; elapsed += 999;
  cache.get();
  assert.equal(recheck.mock.callCount(), 0);
  elapsed++;
  cache.get();
  assert.equal(recheck.mock.callCount(), 1);
  assert.equal(await recheck.mock.calls[0].result, 'current');
  assert.equal(cache.get(), 'current');
});

test('root replacement invalidates confirmed status before asynchronous validation finishes', async t => {
  const parent = temporary(t), directory = join(parent, 'state'); mkdirSync(directory);
  let notifications = 0;
  const cache = new ReadonlyStatus(directory, () => [], [], () => 'confirmed', () => 'pending', () => { notifications++; }); t.after(() => cache.close());
  assert.equal(await cache.refresh(), 'confirmed');
  renameSync(directory, `${directory}-retained`); mkdirSync(directory);
  assert.equal(cache.get(), 'pending');
  assert.equal(await cache.refresh(), 'confirmed');
  assert.equal(notifications, 2);
});

for (const pass of [1, 2]) test(`closing during metadata pass ${pass} drains the current read without starting another`, async t => {
  const { directory, handles } = watchFixture(t);
  let entered!: () => void, release!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
  const lstat = fs.promises.lstat;
  let visits = 0, reads = 0, inspections = 0, changes = 0;
  const check = t.mock.method(fs.promises, 'lstat', async (path: string) => {
    reads++;
    if (path === directory && ++visits === pass) { entered(); await gate; }
    return lstat(path);
  });
  syncBuiltinESMExports();
  t.after(() => { check.mock.restore(); syncBuiltinESMExports(); });
  const cache = new ReadonlyStatus(directory, () => [join(directory, 'entry')], [join(directory, 'tree')],
    () => ++inspections, () => 0, () => { changes++; }, () => inspections ? [join(directory, 'discovered')] : []);
  const pending = cache.refresh();
  await waiting;
  const before = reads;
  let closed = false;
  const closing = cache.close().then(() => { closed = true; });
  try {
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(closed, false);
  } finally { release(); }
  await closing;
  assert.equal(reads, before);
  assert.equal(await pending, 0);
  assert.equal(inspections, pass - 1);
  assert.equal(changes, 0);
  await cache.close();
  assert.equal(handles[0].closes, 1);
});

function delayRead(t: TestContext, selected: string, pass: number, change: () => void) {
  const lstat = fs.promises.lstat;
  let matches = 0;
  const read = t.mock.method(fs.promises, 'lstat', async (path: string) => {
    const result = await lstat(path);
    if (path === selected && ++matches === pass) change();
    return result;
  });
  syncBuiltinESMExports();
  t.after(() => { read.mock.restore(); syncBuiltinESMExports(); });
}

for (const warm of [false, true]) test(`a profile updated after the last async stat cannot confirm an older ${warm ? 'cached' : 'inspected'} value`, async t => {
  const { directory } = watchFixture(t);
  const path = join(directory, '..', 'outside');
  writeFileSync(path, 'previous');
  const status = new ReadonlyStatus(directory, () => [path], [], () => readFileSync(path, 'utf8'), () => 'pending');
  t.after(() => status.close());
  if (warm) assert.equal(await status.refresh(), 'previous');
  delayRead(t, path, warm ? 1 : 2, () => writeFileSync(path, 'current contents'));
  assert.equal(await status.refresh(), 'current contents');
  assert.equal(status.get(), 'current contents');
});

test('a nested change during a warm metadata pass invalidates the completed portion of that pass', async t => {
  const { directory, handles } = watchFixture(t);
  const tree = join(directory, 'tree'), file = join(tree, 'item');
  mkdirSync(tree); writeFileSync(file, 'previous');
  const status = new ReadonlyStatus(directory, () => [], [tree], () => readFileSync(file, 'utf8'), () => 'pending');
  t.after(() => status.close());
  assert.equal(await status.refresh(), 'previous');
  delayRead(t, file, 1, () => {
    writeFileSync(file, 'current contents');
    handles[0].emit('change', 'change', 'tree/item');
  });
  assert.equal(await status.refresh(), 'current contents');
  assert.equal(status.get(), 'current contents');
});

test('small recovery trees detect additions, in-place edits and late changes without a recursive watch', async t => {
  const { directory, handles } = watchFixture(t);
  const tree = join(directory, 'recovery'), nested = join(tree, 'nested'), file = join(nested, 'item');
  let calls = 0;
  const cache = new ReadonlyStatus(directory, () => [], [tree], () => {
    calls++;
    return fs.existsSync(file) ? readFileSync(file, 'utf8') : 'absent';
  }, () => 'pending', undefined, undefined, 'adaptive');
  t.after(() => cache.close());
  assert.equal(await cache.refresh(), 'absent');
  mkdirSync(nested, { recursive: true }); writeFileSync(file, 'original');
  assert.equal(cache.get(), 'pending');
  assert.equal(await cache.refresh(), 'original');
  const confirmed = calls;
  for (let i = 0; i < 20; i++) assert.equal(cache.get(), 'original');
  assert.equal(calls, confirmed);
  writeFileSync(file, 'changed in place');
  assert.equal(cache.get(), 'pending');
  assert.equal(await cache.refresh(), 'changed in place');
  delayRead(t, file, 1, () => writeFileSync(file, 'late update'));
  assert.equal(await cache.refresh(), 'late update');
  fs.unlinkSync(file);
  assert.equal(cache.get(), 'pending');
  assert.equal(await cache.refresh(), 'absent');
  assert.equal(handles.length, 0);
});

test('adaptive status checks discovered retained files even outside the recovery tree', async t => {
  const { directory, handles } = watchFixture(t);
  const bin = join(directory, 'bin'), stage = join(bin, 'retained'), file = join(stage, 'original');
  mkdirSync(stage, { recursive: true });
  writeFileSync(file, 'verified');
  let retained: string[] = [];
  const cache = new ReadonlyStatus(directory, () => [bin], [join(directory, 'recovery')], () => {
    retained = [file, stage];
    return readFileSync(file, 'utf8');
  }, () => 'pending', undefined, () => retained, 'adaptive');
  t.after(() => cache.close());
  assert.equal(await cache.refresh(), 'verified');
  assert.equal(handles.length, 0);
  writeFileSync(file, 'edited');
  assert.equal(cache.get(), 'pending');
  assert.equal(await cache.refresh(), 'edited');
  delayRead(t, file, 1, () => writeFileSync(file, 'late change'));
  assert.equal(await cache.refresh(), 'late change');
  assert.equal(handles.length, 0);
});

test('switching to a large recovery watch still checks retained shell files outside its root', async t => {
  const { directory, handles } = watchFixture(t);
  const tree = join(directory, 'recovery'), stage = join(directory, '..', 'state-backup'), file = join(stage, 'original');
  mkdirSync(tree); mkdirSync(stage);
  writeFileSync(file, 'verified');
  for (let i = 0; i < 125; i++) writeFileSync(join(tree, String(i)), 'entry');
  const cache = new ReadonlyStatus(directory, () => [], [tree], () => readFileSync(file, 'utf8'),
    () => 'pending', undefined, () => [file, stage], 'adaptive');
  t.after(() => cache.close());
  assert.equal(await cache.refresh(), 'verified');
  assert.equal(handles.length, 0);
  writeFileSync(join(tree, 'more'), 'entry');
  assert.equal(await cache.refresh(), 'verified');
  assert.equal(handles.length, 1);
  writeFileSync(file, 'edited');
  assert.equal(cache.get(), 'pending');
  assert.equal(await cache.refresh(), 'edited');
  delayRead(t, file, 1, () => writeFileSync(file, 'late change'));
  assert.equal(await cache.refresh(), 'late change');
  assert.equal(handles.length, 1);
});

test('retained paths share the direct check budget and draining without a subscription never opens a watch', async t => {
  const { directory, handles } = watchFixture(t);
  const bin = join(directory, 'bin'), retained = Array.from({ length: 128 }, (_, i) => join(bin, String(i)));
  const cache = new ReadonlyStatus(directory, () => [bin], [join(directory, 'recovery')], () => 'ready',
    () => 'pending', undefined, () => retained, 'adaptive');
  t.after(() => cache.close());
  assert.equal(await cache.refresh(true, { subscribe: false }), 'ready');
  assert.equal(handles.length, 0);
  assert.equal(await cache.refresh(), 'ready');
  assert.equal(handles.length, 1);
  handles[0].emit('change', 'rename', 'bin/0');
  assert.equal(cache.get(), 'pending');
  assert.equal(await cache.refresh(), 'ready');
});

test('growing recovery trees switch to a shared watch, including changes after the limit', async t => {
  const { directory, handles } = watchFixture(t);
  const tree = join(directory, 'tree'), last = join(tree, 'z-last');
  const cache = () => new ReadonlyStatus(directory, () => [], [tree], () => readFileSync(last, 'utf8'),
    () => 'pending', undefined, undefined, 'adaptive');
  const a = cache(), b = cache();
  t.after(async () => { await a.close(); await b.close(); });
  mkdirSync(tree); writeFileSync(last, 'before');
  assert.equal(await a.refresh(), 'before');
  assert.equal(handles.length, 0);
  for (let i = 0; i < 126; i++) writeFileSync(join(tree, String(i)), 'entry');
  assert.equal(a.get(), 'pending');
  assert.equal(await a.refresh(), 'before');
  assert.equal(handles.length, 0);
  writeFileSync(last, 'updated at the limit');
  assert.equal(a.get(), 'pending');
  assert.equal(await a.refresh(), 'updated at the limit');
  writeFileSync(join(tree, 'more'), 'entry');
  assert.equal(a.get(), 'pending');
  assert.deepEqual(await Promise.all([a.refresh(), b.refresh()]), ['updated at the limit', 'updated at the limit']);
  assert.equal(handles.length, 1);
  writeFileSync(last, 'after');
  handles[0].emit('change', 'change', 'tree/z-last');
  assert.equal(a.get(), 'pending'); assert.equal(b.get(), 'pending');
  assert.equal(await b.refresh(), 'after');
  await a.close();
  assert.equal(handles[0].closes, 0);
  await b.close();
  assert.equal(handles[0].closes, 1);
});

test('shrinking the last large tree releases its worker and keeps direct metadata checks current', async t => {
  const { directory, handles } = watchFixture(t);
  const tree = join(directory, 'tree');
  mkdirSync(tree);
  for (let i = 0; i < 128; i++) writeFileSync(join(tree, String(i)), 'initial');
  const file = join(tree, '0');
  const status = () => new ReadonlyStatus(directory, () => [], [tree], () => readFileSync(file, 'utf8'), () => 'pending',
    undefined, undefined, 'adaptive');
  const a = status(), b = status();
  t.after(async () => { await a.close(); await b.close(); });
  assert.deepEqual(await Promise.all([a.refresh(), b.refresh()]), ['initial', 'initial']);
  assert.equal(handles.length, 1);
  fs.unlinkSync(join(tree, '127'));
  await a.refresh();
  assert.equal(handles[0].closes, 0);
  for (let i = 63; i < 127; i++) fs.unlinkSync(join(tree, String(i)));
  await a.refresh();
  assert.equal(handles[0].closes, 0);
  await b.refresh();
  assert.equal(handles[0].closes, 1);
  writeFileSync(file, 'current');
  assert.equal(a.get(), 'pending'); assert.equal(b.get(), 'pending');
  assert.deepEqual(await Promise.all([a.refresh(), b.refresh()]), ['current', 'current']);
  for (let i = 63; i < 128; i++) writeFileSync(join(tree, String(i)), 'restored');
  await Promise.all([a.refresh(), b.refresh()]);
  assert.equal(handles.length, 2);
});

test('a forced refresh joining the confirmation pass cannot disappear into an older inspection', async t => {
  const { directory } = watchFixture(t);
  let value = 'previous', joined: Promise<string> | undefined;
  const status = new ReadonlyStatus(directory, () => [], [], () => value, () => 'pending');
  t.after(() => status.close());
  delayRead(t, directory, 2, () => {
    value = 'current';
    joined = status.refresh(true);
  });
  const first = status.refresh();
  assert.equal(await first, 'current');
  assert.equal(await joined, 'current');
  assert.equal(status.get(), 'current');
});

for (const edited of [false, true]) test(`discovered retained paths leave a retry for a late watch event${edited ? ' with a real edit' : ''}`, async t => {
  const { directory, handles } = watchFixture(t);
  const retained = join(directory, '..', 'original');
  writeFileSync(retained, 'installed');
  let inspections = 0, paths: string[] = [];
  const status = new ReadonlyStatus(directory, () => [], [join(directory, 'recovery')], () => {
    paths = [retained];
    const result = readFileSync(retained, 'utf8');
    if (++inspections === 2) {
      if (edited) writeFileSync(retained, 'modified original');
      handles[0].emit('change', 'rename', 'recovery/receipt');
    }
    return result;
  }, () => 'pending', () => {}, () => paths);
  t.after(() => status.close());
  const expected = edited ? 'modified original' : 'installed';
  assert.equal(await status.refresh(true), expected);
  assert.equal(status.get(), expected);
  assert.equal(inspections, 3);
});

test('continued invalidation keeps a pending display and retries at most once until the next read', async t => {
  const { directory, handles } = watchFixture(t);
  let changes = 0, calls = 0, unstable = false;
  const cache = new ReadonlyStatus(directory, () => [], [join(directory, 'tree')], () => {
    calls++;
    if (unstable) handles[0].emit('change', 'rename', 'tree/item');
    return calls;
  }, () => 0, () => { changes++; });
  t.after(() => cache.close());
  assert.equal(await cache.refresh(), 1);
  unstable = true;
  assert.equal(await cache.refresh(true), 0);
  assert.equal(calls, 3);
  assert.equal(changes, 1);
  assert.equal(cache.hasCandidate(() => true), false);
  unstable = false;
  assert.equal(cache.get(), 0);
  assert.equal(await cache.refresh(), 4);
  assert.equal(cache.get(), 4);
  assert.equal(changes, 2);
});

test('readback and on-demand checks agree on the spelling of a selected link destination', async t => {
  const { directory } = watchFixture(t);
  const project = join(directory, '한글Project'), link = join(directory, 'chosen'), next = join(directory, 'Other');
  mkdirSync(project); mkdirSync(next);
  const alias = [join(directory, '한글project'), project.normalize('NFD')].find(path =>
    path !== project && fs.existsSync(path) && fs.realpathSync.native(path) === fs.realpathSync.native(project));
  if (!alias) t.diagnostic('This volume distinguishes both alternate spellings. Checking an exact link and its replacement.');
  fs.symlinkSync(alias ?? project, link);
  let reads = 0;
  const cache = new ReadonlyStatus(directory, () => [link], [], () => {
    reads++;
    return fs.realpathSync.native(link);
  }, () => 'pending', undefined, undefined, 'adaptive');
  t.after(() => cache.close());
  assert.equal(await cache.refresh(), fs.realpathSync.native(project));
  for (let i = 0; i < 5; i++) assert.equal(cache.get(), fs.realpathSync.native(project));
  assert.equal(reads, 1);
  fs.unlinkSync(link); fs.symlinkSync(next, link);
  assert.equal(cache.get(), 'pending');
  assert.equal(await cache.refresh(), fs.realpathSync.native(next));
  assert.equal(cache.get(), fs.realpathSync.native(next));
});

test('a lasting read failure is shown once instead of a pending state, and clears after recovery', async t => {
  const { directory } = watchFixture(t);
  const path = join(directory, 'loop'); let changes = 0;
  fs.symlinkSync(path, path);
  const status = new ReadonlyStatus(directory, () => [path], [], () => 'ready', failure => failure ?? 'pending', () => { changes++; });
  t.after(() => status.close());
  assert.equal(status.get(), 'pending');
  assert.match(await status.refresh(), /ELOOP.*loop/);
  assert.match(status.get(), /ELOOP/); await status.refresh(true);
  assert.equal(changes, 1);
  fs.unlinkSync(path);
  assert.equal(await status.refresh(true), 'ready');
  assert.equal(status.get(), 'ready'); assert.equal(changes, 2);
});

test('one interrupted read is repeated before it is reported', async t => {
  const { directory } = watchFixture(t); let reads = 0;
  const status = new ReadonlyStatus(directory, () => [], [], () => { if (++reads === 1) throw new Error('interrupted'); return 'ready'; }, failure => failure ?? 'pending');
  t.after(() => status.close());
  assert.equal(await status.refresh(), 'ready');
});

test('a broken selected link is stable until its destination appears', async t => {
  const { directory } = watchFixture(t);
  const path = join(directory, 'link'), target = join(directory, '..', 'target');
  fs.symlinkSync(target, path);
  const status = new ReadonlyStatus(directory, () => [path], [],
    () => fs.existsSync(path) ? 'connected' : 'absent', () => 'pending');
  t.after(() => status.close());
  assert.equal(await status.refresh(), 'absent');
  assert.equal(status.get(), 'absent');
  writeFileSync(target, 'ready');
  assert.equal(status.get(), 'pending');
  assert.equal(await status.refresh(), 'connected');
  assert.equal(status.get(), 'connected');
});
