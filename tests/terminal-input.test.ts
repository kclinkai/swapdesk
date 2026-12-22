import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { pendingTerminalInput, reconcileTerminalInputs, writeTerminalInput } from '../src/terminal-input';
import type { Command } from '../shared/types';

type Input = Extract<Command, { type: 'session.input' }>;
function mockInput(t: TestContext, invoke: (command: Input) => Promise<void>) {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { relay: { invoke } } });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'window', original);
    else Reflect.deleteProperty(globalThis, 'window');
    reconcileTerminalInputs();
  });
}

for (const outcome of ['stops on replacement', 'fails before Enter', 'finishes before Enter after tab eviction']) test('pending paste ' + outcome, async t => {
  const replacement = outcome === 'stops on replacement';
  const received: { generation: number; data: string }[] = [];
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  mockInput(t, async command => {
    assert.equal(command.plainMultiline, undefined);
    received.push({ generation: command.generation, data: command.data });
    if (received.length === 1) {
      await held;
      if (outcome === 'fails before Enter') throw new Error('입력 실패');
    }
  });
  const text = '\x1b[200~' + 'x'.repeat(49993) + '🌊\rnext\x1b[201~';
  const paste = writeTerminalInput('owned', 1, text);
  const enter = writeTerminalInput('owned', 1, '\r');
  await Promise.resolve();
  assert.equal(received.length, 1);
  assert.equal(received[0].data.length, 49999, 'Surrogate pairs must stay together');
  reconcileTerminalInputs({ owned: replacement ? 2 : 1 });
  release();
  if (replacement) {
    const next = writeTerminalInput('owned', 2, 'new');
    await Promise.all([assert.rejects(paste, /앞부분/), assert.rejects(enter, /앞부분/), next]);
    assert.deepEqual(received.slice(1), [{ generation: 2, data: 'new' }]);
  } else if (outcome === 'fails before Enter') {
    await Promise.all([assert.rejects(paste, /입력 실패/), assert.rejects(enter, /입력 실패/)]);
    assert.equal(received.length, 1);
    await writeTerminalInput('owned', 1, 'fresh');
    assert.deepEqual(received.slice(1), [{ generation: 1, data: 'fresh' }]);
  } else {
    await Promise.all([paste, enter]);
    assert.deepEqual(received.map(chunk => chunk.generation), [1, 1, 1]);
    assert.equal(received.map(chunk => chunk.data).join(''), text + '\r');
  }
  assert.equal(pendingTerminalInput('owned'), undefined);
});

test('plain multiline detection covers later frames and excludes a single trailing Enter', async t => {
  const frames: Input[] = [];
  mockInput(t, async command => { frames.push(command); });
  for (const suffix of ['\r', '\n', '\r\n', '\rnext', '\n\n']) {
    await writeTerminalInput('owned', 1, '한'.repeat(50_002) + suffix);
    const expected = suffix === '\rnext' || suffix === '\n\n' ? true : undefined;
    assert.deepEqual(frames.splice(0).map(frame => frame.plainMultiline), [expected, expected]);
  }
});

for (const refused of [false, true]) test('a ' + (refused ? 'refused' : 'held') + ' paste keeps edits and Enter in the same queue', async t => {
  const sent: string[] = [];
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  mockInput(t, async ({ data }) => {
    sent.push(data);
    if (sent.length === 1) {
      await ready;
      if (refused) throw new Error('input refused');
    }
  });
  const frames = ['가'.repeat(342), '\x7f', '\x15', '\x03', '\r'];
  const result = Promise.allSettled(frames.map(frame => writeTerminalInput('owned', 3, frame)));
  await Promise.resolve();
  assert.equal(sent.length, 1);
  release();
  assert.ok((await result).every(row => row.status === (refused ? 'rejected' : 'fulfilled')));
  assert.deepEqual(sent, refused ? frames.slice(0, 1) : frames);
});

for (const partial of [false, true]) test('a queued device reply after a ' + (partial ? 'partial' : 'refused') + ' paste cannot release Enter', async t => {
  const sent: Input[] = [];
  mockInput(t, async command => {
    sent.push(command);
    if (sent.length === (partial ? 2 : 1)) throw new Error('입력 실패');
  });
  const paste = writeTerminalInput('owned', 1, 'x'.repeat(60_000));
  const device = writeTerminalInput('owned', 1, '\x1b[3;5R', true);
  const enter = writeTerminalInput('owned', 1, '\r');
  await Promise.all([assert.rejects(paste), partial ? assert.rejects(device, /앞부분/) : device, assert.rejects(enter)]);
  assert.equal(sent.length, 2);
  assert.equal(sent[1].data.length, partial ? 10_000 : 6);
  assert.equal(pendingTerminalInput('owned'), undefined);
});

test('a report that the terminal sent by itself is dropped quietly when its work was replaced', async t => {
  const sent: Input[] = []; let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  mockInput(t, async command => { sent.push(command); if (sent.length === 1) await ready; });
  const paste = writeTerminalInput('owned', 1, 'x'), typed = writeTerminalInput('owned', 1, 'y'), focus = writeTerminalInput('owned', 1, '\x1b[O', true);
  const settled = Promise.allSettled([paste, typed, focus]);
  await Promise.resolve(); reconcileTerminalInputs({ owned: 2 }); release();
  assert.deepEqual((await settled).map(row => row.status), ['fulfilled', 'rejected', 'fulfilled']);
  assert.deepEqual(sent.map(command => command.data), ['x']);
});
