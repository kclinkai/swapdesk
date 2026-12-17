import { test } from 'node:test';
import assert from 'node:assert/strict';
import { closeSync, existsSync, fstatSync, fsync, openSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { StateFileBusyError, StateFileWriter, StatePublicationError } from '../electron/state-file';
import { temporary } from './helpers';

const sync = promisify(fsync);
type Stage = 'file' | 'directory';

function paused(file: string, stage: Stage) {
  let enter!: () => void, release!: () => void;
  const waiting = new Promise<void>(resolve => { enter = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  const steps: string[] = [];
  const writer = new StateFileWriter(file, {
    fsyncSync() { assert.fail('unexpected blocking sync'); },
    async fsync(fd) {
      const current = fstatSync(fd).isDirectory() ? 'directory' : 'file';
      steps.push(current);
      if (current === stage) { enter(); await held; }
      await sync(fd);
    },
  });
  return { writer, waiting, release, steps };
}

test('async publication pins caller buffers and guards, then verifies the replacement before returning', async t => {
  const file = join(temporary(t), 'record.json'), expected = Buffer.from('before'), bytes = Buffer.from('after');
  writeFileSync(file, expected);
  const { writer, waiting, release, steps } = paused(file, 'file');
  const hooks = {
    beforeReplace() { steps.push('before'); assert.equal(readFileSync(file, 'utf8'), 'before'); },
    verified() { steps.push('verified'); assert.equal(readFileSync(file, 'utf8'), 'after'); },
  };
  const done = writer.writeAsync(bytes, expected, hooks);
  await waiting;
  expected.fill(0); bytes.fill(0);
  hooks.beforeReplace = hooks.verified = () => assert.fail('replaced guard');
  release(); await done;
  assert.deepEqual(steps, ['file', 'before', 'directory', 'verified']);
  assert.equal(statSync(file).mode & 0o777, 0o600);
});

for (const initial of [null, Buffer.from('prepared')]) {
  const action = initial ? 'update' : 'create';
  test('a competing ' + action + ' during file sync wins and a fresh retry succeeds', async t => {
    const root = temporary(t), file = join(root, 'record.json');
    if (initial) writeFileSync(file, initial);
    const { writer, waiting, release, steps } = paused(file, 'file');
    const done = writer.writeAsync('candidate', initial, { beforeReplace() { steps.push('before'); } });
    await waiting;
    try { new StateFileWriter(file).write('other', initial); }
    finally { release(); }
    await assert.rejects(done, { publication: 'not-published' });
    assert.deepEqual(steps, ['file']);
    assert.equal(readFileSync(file, 'utf8'), 'other');
    assert.deepEqual(readdirSync(root), ['record.json']);
    await writer.writeAsync('retry', Buffer.from('other'));
    assert.equal(readFileSync(file, 'utf8'), 'retry');
  });

  test('a competing ' + action + ' completed during the approval callback wins without another rename', async t => {
    const root = temporary(t), file = join(root, 'record.json');
    if (initial) writeFileSync(file, initial);
    const writer = new StateFileWriter(file);
    await assert.rejects(writer.writeAsync('ready', initial, {
      beforeReplace() {
        writeFileSync(file + '.other', 'other');
        renameSync(file + '.other', file);
      },
      readback() { assert.fail('a refused attempt cannot replace the saved identity'); },
    }), { publication: 'not-published' });
    assert.equal(readFileSync(file, 'utf8'), 'other');
    assert.deepEqual(readdirSync(root), ['record.json']);
  });

  test('the ' + action + ' lock and replacement survive the directory sync wait', async t => {
    const root = temporary(t), file = join(root, 'record.json');
    if (initial) writeFileSync(file, initial);
    const { writer, waiting, release } = paused(file, 'directory');
    const done = writer.writeAsync('ready', initial);
    await waiting;
    const other = new StateFileWriter(file), sibling = new StateFileWriter(join(root, 'sibling.json'));
    const busy = (e: unknown) => e instanceof StatePublicationError && e.publication === 'not-published' && e.cause instanceof StateFileBusyError;
    try {
      assert.equal(readFileSync(file, 'utf8'), 'ready');
      assert.throws(() => other.write('replacement', Buffer.from('ready')), busy);
      if (!initial) assert.throws(() => sibling.write('sibling', null), busy);
      else sibling.write('sibling', null);
    } finally { release(); await done; }
    await other.writeAsync('replacement', Buffer.from('ready'));
    assert.equal(readFileSync(file, 'utf8'), 'replacement');
    assert.ok(readdirSync(root).every(name => !name.endsWith('.tmp')));
  });
}

for (const stage of ['file', 'directory'] as const) {
  test('owner cancellation during ' + stage + ' sync keeps the proven publication outcome', async t => {
    const root = temporary(t), file = join(root, 'record.json');
    const { writer, waiting, release } = paused(file, stage);
    const owner = new AbortController(), guard = () => owner.signal.throwIfAborted();
    let readback: bigint | undefined;
    const done = writer.writeAsync('ready', null, { beforeReplace: guard, verified: guard, readback(entry) { readback = entry.ino; } });
    await waiting;
    owner.abort(new Error('cancelled')); release();
    const publication = stage === 'file' ? 'not-published' : 'published-verified';
    await assert.rejects(done, (e: unknown) => e instanceof StatePublicationError && e.publication === publication && e.cause === owner.signal.reason);
    assert.deepEqual(readdirSync(root), stage === 'file' ? [] : ['record.json']);
    assert.equal(readback, stage === 'file' ? undefined : statSync(file, { bigint: true }).ino);
  });

  test('a failed ' + stage + ' sync closes every descriptor and cannot qualify for a repeated save', async t => {
    const root = temporary(t), file = join(root, 'state.json'), opened = new Set<number>();
    let fail = true, syncs = 0;
    const writer = new StateFileWriter(file, {
      openSync(path, flags, mode) { const fd = openSync(path, flags, mode); opened.add(fd); return fd; },
      closeSync(fd) { closeSync(fd); assert.ok(opened.delete(fd)); },
      async fsync(fd) {
        if (fail && fstatSync(fd).isDirectory() === (stage === 'directory')) throw new Error('sync failed');
        await sync(fd); syncs++;
      },
    });
    const data = Buffer.from('state');
    await assert.rejects(writer.writeAsync(data, null), { publication: stage === 'file' ? 'not-published' : 'published-verified' });
    assert.equal(opened.size, 0);
    assert.deepEqual(readdirSync(root), stage === 'file' ? [] : ['state.json']);
    fail = false; syncs = 0;
    await writer.writeAsync(data, stage === 'file' ? null : data);
    assert.equal(syncs, 2);
    await writer.writeAsync(data, data);
    assert.equal(syncs, 2);
    assert.equal(opened.size, 0);
  });
}

test('a substituted temporary name is preserved and a substituted published file cannot be confirmed', async t => {
  const root = temporary(t), file = join(root, 'record.json');
  for (const stage of ['file', 'directory'] as const) {
    const { writer, waiting, release } = paused(file, stage);
    const done = writer.writeAsync('ready', null);
    await waiting;
    const current = stage === 'file' ? join(root, readdirSync(root).find(name => name.endsWith('.tmp'))!) : file;
    renameSync(current, current + '.original');
    writeFileSync(current, 'foreign');
    release();
    await assert.rejects(done, { publication: stage === 'file' ? 'not-published' : 'publication-unknown' });
    assert.equal(readFileSync(current, 'utf8'), 'foreign');
    assert.equal(readFileSync(current + '.original', 'utf8'), 'ready');
    if (stage === 'file') assert.equal(existsSync(file), false);
  }
});
