import assert from 'node:assert/strict';
import test from 'node:test';
import { TerminalControl } from '../shared/terminal-control';
import { TerminalBuffers } from '../electron/terminal-buffers';

test('stopped scrollback replays the final UTF-16 code units across compression, resume and deletion', async () => {
  const buffers = new TerminalBuffers();
  const sample = '\ude00' + '작업\x1b[32mA😀\r\n'.repeat(18_000);
  buffers.append('a', sample);
  const tail = sample.slice(-160_000);
  await buffers.compact('a');
  assert.equal(buffers.get('a'), tail);
  buffers.append('a', '\ud800');
  await buffers.compact('a');
  assert.equal(buffers.get('a'), (tail + '\ud800').slice(-160_000));
  const compressing = buffers.compact('a');
  buffers.delete('a');
  await compressing;
  assert.equal(buffers.size, 0);
});

test('an arriving write or removal wins over pending compression', async () => {
  const buffers = new TerminalBuffers();
  for (const id of ['write', 'remove']) buffers.append(id, 'data'.repeat(30_000));
  const compressing = [buffers.compact('write'), buffers.compact('remove')];
  buffers.set('write', 'new');
  buffers.delete('remove');
  await Promise.all(compressing);
  assert.equal(buffers.get('write'), 'new');
  assert.equal(buffers.has('remove'), false);
});

test('long output restores the modes set before it and only unanswered query offsets', () => {
  const control = new TerminalControl(), buffers = new TerminalBuffers();
  const append = (text: string) => { control.output(text); buffers.append('work', text); };
  append('\x1b[?1;20'); append('04h'); append('x'.repeat(160_010));
  const current = () => control.snapshot(buffers.get('work')!);
  assert.deepEqual(current(), { modes: '\x1b[?1h\x1b[?2004h' });
  append('\x1b[0'); append('c'); append('\x1b[c');
  assert.deepEqual(current().replyRanges, [[160_000 - 7, 160_000]]);
  assert.equal(control.consume('\x1b[?1;2c'), true);
  assert.deepEqual(current().replyRanges, [[160_000 - 3, 160_000]]);
  assert.equal(control.consume('\x1b[?1;2c'), true);
  assert.equal(current().replyRanges, undefined);
  append('\x1b[?2004l');
  assert.deepEqual(current(), { modes: '\x1b[?1h' });
  append('\x1b[?2004h'); append('\x1b'); append('c');
  assert.deepEqual(current(), {});
  append('\x1b[?2004h'); append('\x1b[!'); append('p');
  assert.deepEqual(current(), {});
  assert.deepEqual(new TerminalControl().snapshot(buffers.get('work')!), {});
});

test('the next execution starts without the modes that the last one left on', () => {
  const control = new TerminalControl();
  assert.equal(control.modeReset, '');
  control.output('\x1b[?1004h\x1b[?2004h\x1b[?1000;1006h\x1b[?25l\x1b[?1049h');
  assert.equal(control.modeReset, '\x1b[?1004l\x1b[?2004l\x1b[?1000l\x1b[?1006l\x1b[?25h\x1b[?1049l');
  // A CLI that quits by itself has already restored the terminal.
  control.output('\x1b[?1004l\x1b[?2004l\x1b[?1000;1006l\x1b[?25h\x1b[?1049l');
  assert.equal(control.modeReset, '');
});

test('a replay restores each mode as its last change before the retained output left it', () => {
  const control = new TerminalControl(), buffers = new TerminalBuffers();
  const append = (text: string) => { control.output(text); buffers.append('work', text); };
  const modes = () => control.snapshot(buffers.get('work')!).modes;
  append('\x1b[?2004h\x1b[?1004h\x1b[?1049h\x1b[?1000;1002h\x1b[?1006h\x1b[?25h\x1b[?25l\x1b[?2026h\x1b[?2026l');
  assert.equal(modes(), undefined);
  append('x'.repeat(160_000));
  assert.equal(modes(), '\x1b[?2004h\x1b[?1004h\x1b[?1049h\x1b[?1000h\x1b[?1002h\x1b[?1006h\x1b[?25l');
  // The retained output replays this change itself, in its place.
  append('\x1b[?1049l');
  assert.equal(modes(), '\x1b[?2004h\x1b[?1004h\x1b[?1000h\x1b[?1002h\x1b[?1006h\x1b[?25l');
  append('\x1b[!p' + 'x'.repeat(160_000));
  assert.equal(modes(), '\x1b[?1000h\x1b[?1002h\x1b[?1006h\x1b[?1049l');
  append('\x1bc');
  assert.equal(modes(), undefined);
  // The cut falls inside the sequence, so the rest of it is no longer a mode change.
  append('\x1b[?25l' + 'x'.repeat(159_995));
  assert.equal(modes(), '\x1b[?25l');
});

test('out-of-order terminal replies leave only the exact unanswered queries in the retained suffix', () => {
  const control = new TerminalControl();
  const prefix = '한😀', status = '\x1b[5n', cursor = '\x1b[6n';
  const text = prefix + status + cursor + 'abc' + cursor;
  for (const char of text) control.output(char);
  assert.ok(control.consume('\x1b[1;4R'));
  const queries = (retained: string) => control.snapshot(retained).replyRanges?.map(([start, end]) => retained.slice(start, end));
  assert.deepEqual(queries(text), [status, cursor]);
  assert.deepEqual(queries(text.slice(prefix.length + 1)), [cursor]);
  assert.deepEqual(queries('older execution\r\n' + text), [status, cursor]);
  const padding = 'x'.repeat(160_000 - cursor.length);
  control.output(padding);
  assert.deepEqual(control.snapshot(cursor + padding).replyRanges, [[0, cursor.length]]);
  control.output('x');
  assert.deepEqual(control.snapshot(cursor.slice(1) + padding + 'x'), {});
});

test('a burst of unanswered queries coalesces through ordinary output without crossing other controls', () => {
  const control = new TerminalControl();
  const burst = '\x1b[5n'.repeat(128) + '일반 출력😀\x1b[6n'.repeat(4096);
  const text = burst + '\x1b[31m' + burst + '\x9b31m' + burst;
  control.output(text);
  assert.deepEqual(control.snapshot(text).replyRanges?.map(([start, end]) => text.slice(start, end)), [burst, burst, burst]);
});

test('unknown palette entries do not wait for a reply and indexed replies use the normalized index', () => {
  const control = new TerminalControl();
  const unknown = '\x1b]4;256;?\x07\x1b]4;999;?\x1b\\', valid = '\x1b]4;001;?\x1b\\';
  for (const char of unknown) control.output(char);
  assert.deepEqual(control.snapshot(unknown), {});
  for (const char of valid) control.output(char);
  assert.ok(control.consume('\x1b]4;1;rgb:0000/0000/0000\x1b\\'));
  assert.deepEqual(control.snapshot(unknown + valid), {});
});

test('streaming wrap preserves the exact UTF-16 suffix through partial overwrites and concurrent compression', async () => {
  const buffers = new TerminalBuffers();
  let expected = '';
  for (const text of ['prefix', '😀'.repeat(79000), 'A'.repeat(2048), 'B'.repeat(159999), '한😀', 'C'.repeat(80001), '🇰🇷'.repeat(20001)]) {
    buffers.append('wrap', text);
    expected = (expected + text).slice(-160000);
    assert.equal(buffers.get('wrap'), expected);
  }
  const saving = buffers.compact('wrap');
  buffers.append('wrap', 'last');
  await saving;
  assert.equal(buffers.get('wrap'), (expected + 'last').slice(-160000));
});
