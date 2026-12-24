import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readFileSync, readSync, renameSync, writeFileSync, writeSync, type Stats } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { StateFileBusyError, StateFileWriter, StatePublicationError } from '../electron/state-file';
import { temporary } from './helpers';

type Pause = 'before-rename' | 'after-rename' | 'none';

function runChild(file: string, prior: string, change: string, pause: Pause) {
  const expected = JSON.parse(prior) as string | null;
  const waitForParent = () => {
    writeSync(1, 'ready');
    if (readSync(0, Buffer.alloc(1), 0, 1, null) !== 1) throw new Error('Test parent disconnected');
  };
  const writer = new StateFileWriter(file, { renameSync(from, to) {
    if (pause === 'before-rename') waitForParent();
    renameSync(from, to);
    if (pause === 'after-rename') waitForParent();
  } });
  try { writer.write((expected ?? '') + change, expected === null ? null : Buffer.from(expected)); }
  catch (error) {
    if (!(error instanceof StatePublicationError)) throw error;
    process.stdout.write(error.publication);
  }
}

function childArgs(file: string, expected: string | null, change: string, pause: Pause) {
  return ['--import', 'tsx', fileURLToPath(import.meta.url), 'writer', file, JSON.stringify(expected), change, pause];
}

async function pausedWriter(t: TestContext, file: string, expected: string | null, pause: Pause) {
  const child = spawn(process.execPath, childArgs(file, expected, 'A', pause), { stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  const exited = once(child, 'close');
  const firstOutput = await Promise.race([once(child.stdout, 'data'), exited]);
  assert.equal(String(firstOutput[0]), 'ready');
  let output = '';
  child.stdout.on('data', chunk => { output += chunk.toString(); });
  return { child, exited, async finish() {
    child.stdin.end('x');
    assert.deepEqual(await exited, [0, null]);
    assert.equal(output, '');
  } };
}

async function turnHolder(t: TestContext, file: string) {
  const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(import.meta.url), 'turn', file], { stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  assert.equal(String((await once(child.stdout, 'data'))[0]), 'ready');
  return child;
}

function publish(file: string, expected: string | null, change: string) {
  const result = spawnSync(process.execPath, childArgs(file, expected, change, 'none'), { encoding: 'utf8', timeout: 10_000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

if (process.argv[2] === 'writer') {
  runChild(process.argv[3], process.argv[4], process.argv[5], process.argv[6] as Pause);
} else if (process.argv[2] === 'turn') {
  void new StateFileWriter(process.argv[3]).inTurn(async () => { process.stdout.write('ready'); await once(process.stdin, 'data'); process.exit(); });
} else {
  test('work in turn waits for another process without stopping this one, and a stopped process releases its turn', async t => {
    const file = join(temporary(t), 'state.json'), writer = new StateFileWriter(file), order: string[] = [];
    const holder = await turnHolder(t, file);
    const waiting = [1, 2].map(turn => writer.inTurn(async () => { order.push(`start ${turn}`); await delay(30); order.push(`end ${turn}`); return turn; }));
    await delay(100);
    assert.deepEqual(order, []);
    holder.kill('SIGKILL');
    assert.deepEqual(await Promise.all(waiting), [1, 2]);
    assert.ok(['start 1,end 1,start 2,end 2', 'start 2,end 2,start 1,end 1'].includes(order.join()), order.join());
    await assert.rejects(writer.inTurn(() => { throw new Error('refused work'); }), /refused work/);
    assert.equal(await writer.inTurn(() => 'after a failure'), 'after a failure');
  });

  test('waiting for a turn ends when the caller stops or the limit passes, and leaves the other process its turn', async t => {
    const file = join(temporary(t), 'state.json'), writer = new StateFileWriter(file);
    const holder = await turnHolder(t, file), refused = () => assert.fail('another process still has the turn');
    await assert.rejects(writer.inTurn(refused, () => { throw new Error('the window closed'); }), /the window closed/);
    const now = performance.now.bind(performance);
    let elapsed = 0;
    t.mock.method(performance, 'now', () => now() + (elapsed += 10_000));
    await assert.rejects(writer.inTurn(refused), StateFileBusyError);
    assert.throws(() => writer.withFileLockSync(refused, true), StateFileBusyError);
    assert.deepEqual([holder.exitCode, holder.signalCode], [null, null]);
  });

  test('a read that a finished save overtakes returns the new file, but a file changed in place is refused', t => {
    const file = join(temporary(t), 'state.json');
    let during = () => {}, seen: Stats | undefined;
    const reader = new StateFileWriter(file, {
      readSync(...args: Parameters<typeof readSync>) {
        const count = readSync(...args), run = during;
        during = () => {}; run();
        return count;
      },
      lstatSync(path: string) { const entry = seen ?? lstatSync(path); seen = undefined; return entry; },
    } as never);
    writeFileSync(file, 'base');
    during = () => new StateFileWriter(file).write('replaced', Buffer.from('base'));
    assert.equal(String(reader.read()), 'replaced');
    // macOS can answer with the replaced file after it lost its name.
    during = () => {
      const old = openSync(file, constants.O_RDONLY);
      new StateFileWriter(file).write('again', Buffer.from('replaced'));
      seen = fstatSync(old); closeSync(old);
      assert.equal(seen.nlink, 0);
    };
    assert.equal(String(reader.read()), 'again');
    during = () => writeFileSync(file, 'in place');
    assert.throws(() => reader.read(), /변경되었습니다/);
    during = () => renameSync(file, file + '.moved');
    assert.throws(() => reader.read(), /변경되었습니다/);
  });

  for (const expected of ['initial', null]) {
    test('two processes publishing from ' + (expected === null ? 'an absent file' : 'the same generation') + ' preserve both edits after retry', async t => {
      const file = join(temporary(t), 'state.json');
      if (expected !== null) writeFileSync(file, expected);
      const first = await pausedWriter(t, file, expected, 'before-rename');
      assert.equal(publish(file, expected, 'B'), 'not-published');
      assert.equal(existsSync(file) ? readFileSync(file, 'utf8') : null, expected);
      await first.finish();
      const updated = (expected ?? '') + 'A';
      assert.equal(readFileSync(file, 'utf8'), updated);
      assert.equal(publish(file, expected, 'B'), 'not-published');
      assert.equal(publish(file, updated, 'B'), '');
      assert.equal(readFileSync(file, 'utf8'), updated + 'B');
    });

    test('a killed writer releases the ' + (expected === null ? 'creation' : 'previous generation') + ' lock', async t => {
      const file = join(temporary(t), 'state.json');
      if (expected !== null) writeFileSync(file, expected);
      const first = await pausedWriter(t, file, expected, 'before-rename');
      first.child.kill('SIGKILL');
      assert.deepEqual(await first.exited, [null, 'SIGKILL']);
      assert.equal(publish(file, expected, 'B'), '');
      assert.equal(readFileSync(file, 'utf8'), (expected ?? '') + 'B');
    });
  }

  test('a renamed generation stays locked through readback and process death releases it', async t => {
    const root = temporary(t), file = join(root, 'state.json'), sibling = join(root, 'other.json');
    writeFileSync(file, 'base'); writeFileSync(sibling, 'separate');
    const first = await pausedWriter(t, file, 'base', 'after-rename');
    assert.equal(readFileSync(file, 'utf8'), 'baseA');
    assert.equal(publish(file, 'baseA', 'B'), 'not-published');
    assert.equal(publish(sibling, 'separate', 'B'), '');
    first.child.kill('SIGKILL');
    assert.deepEqual(await first.exited, [null, 'SIGKILL']);
    assert.equal(publish(file, 'baseA', 'B'), '');
    assert.equal(readFileSync(file, 'utf8'), 'baseAB');
  });

  test('a repeated state confirmation respects a concurrent publisher and its new bytes', async t => {
    const file = join(temporary(t), 'state.json'), writer = new StateFileWriter(file);
    const data = Buffer.from('base');
    writer.write(data, null);
    const first = await pausedWriter(t, file, 'base', 'before-rename');
    assert.throws(() => writer.write(data, data), { publication: 'not-published' });
    await first.finish();
    assert.throws(() => writer.write(data, data), { publication: 'not-published' });
    assert.equal(readFileSync(file, 'utf8'), 'baseA');
  });
}
