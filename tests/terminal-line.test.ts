import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canonicalEdit, nextLine, rememberLine } from '../electron/terminal-line';

const mode = { limit: 1024, cr: true, lf: true, utf8: true, erase: 127, kill: 21, interrupt: 3, flush: true, literal: 22 };
const full = nextLine(mode, undefined, '한'.repeat(341))!;

test('canonical editor hints distinguish remapped keys, partial bytes and literal input', () => {
  assert.equal(canonicalEdit(mode, full, '\x7f'), 'erase');
  assert.equal(canonicalEdit({ ...mode, utf8: false }, full, '\x7f'), 'byteErase');
  assert.equal(canonicalEdit(mode, full, '\b'), 'uncertain');
  for (const erase of [8, -1]) assert.equal(canonicalEdit({ ...mode, erase }, full, '\x7f'), 'uncertain');
  const changed = { ...mode, kill: 8 };
  assert.equal(canonicalEdit(changed, full, '\x15'), 'uncertain');
  assert.equal(canonicalEdit(changed, full, '\b'), 'kill');
  assert.equal(canonicalEdit(mode, undefined, '\b'), 'uncertain');
  assert.equal(canonicalEdit(mode, undefined, '\x15'), 'kill');
  assert.equal(canonicalEdit(mode, { ...full, quoted: true }, '\x7f'), undefined);
  assert.equal(canonicalEdit(mode, full, '\x7fX'), undefined);
  assert.equal(canonicalEdit({ limit: 255, cr: true, lf: true }, full, '\x7f'), undefined);
});

test('UTF-8 erase credits the last code point, including the end of a combined glyph', () => {
  for (const [tail, width] of [['A', 1], ['한', 3], ['e\u0301', 2], ['👩‍💻', 4]] as const) {
    const line = nextLine(mode, undefined, 'x'.repeat(1023 - Buffer.byteLength(tail)) + tail);
    assert.equal(line?.bytes, 1023);
    const edited = nextLine(mode, line!, '\x7f');
    assert.equal(edited?.bytes, 1023 - width);
    assert.equal(nextLine(mode, edited!, 'x'.repeat(width + 1)), null);
    assert.equal(nextLine(mode, edited!, 'x'.repeat(width) + '\r'), undefined);
  }
  const line = nextLine(mode, undefined, 'A가🌊');
  const edited = nextLine(mode, line!, '\x7f');
  assert.equal(edited?.bytes, 4);
  assert.equal(nextLine(mode, edited!, '\x7f')?.bytes, 1);
  assert.equal(nextLine({ ...mode, utf8: false }, full, '\x7f')?.bytes, 1022);
});

test('only configured, unquoted single keys release canonical input capacity', () => {
  for (const key of ['\x15', '\x03']) assert.equal(nextLine(mode, full, key), undefined);
  assert.equal(nextLine({ ...mode, flush: false }, full, '\x03')?.bytes, full.bytes);
  assert.equal(nextLine({ ...mode, interrupt: -1 }, full, '\x03'), null);
  assert.equal(nextLine({ ...mode, kill: -1 }, full, '\x15'), null);
  assert.equal(nextLine({ ...mode, erase: 8 }, full, '\x7f'), null);
  assert.equal(nextLine({ ...mode, erase: 8 }, full, '\b')?.bytes, 1020);
  for (const value of ['\x7fX', 'X\x15', '\x03\r', '\x1b[3~']) assert.equal(nextLine(mode, full, value), null);
  const line = nextLine(mode, undefined, 'x'.repeat(1022))!;
  const literal = nextLine(mode, line, '\x16')!;
  for (const key of ['\x7f', '\x15', '\x03', '\r', '\n']) {
    const data = nextLine(mode, literal, key)!;
    assert.equal(data.bytes, 1023);
    assert.equal(data.quoted, false);
    assert.equal(nextLine(mode, data, 'x'), null);
  }
  assert.equal(nextLine({ ...mode, literal: -1 }, line, '\x16')?.bytes, 1023);
  const remapped = { ...mode, literal: 90 };
  const escaped = nextLine(remapped, line, 'Z')!;
  assert.equal(nextLine(remapped, escaped, '\x15')?.bytes, 1023);
  assert.equal(nextLine(mode, undefined, 'abc\x16\r')?.bytes, 5);
});

test('only a bounded width history survives successive edits and expires without polling', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const ascii = rememberLine(undefined, nextLine(mode, undefined, 'ASCII')!);
  assert.equal(ascii?.expiry, undefined);
  let recent = full;
  for (let i = 0; i < 16; i++) recent = nextLine(mode, recent, '\x7f')!;
  assert.equal(recent.bytes, 1023 - 16 * 3);
  assert.equal(nextLine(mode, recent, '\x7f')!.bytes, recent.bytes - 1);
  const first = rememberLine(ascii, nextLine(mode, ascii, '가')!)!;
  const timer = first.expiry;
  assert.ok(timer);
  // Node's mock Timeout.refresh() is a no-op. Check the refresh request
  // independently from the expiry callback.
  const refresh = t.mock.method(timer, 'refresh');
  t.mock.timers.tick(20_000);
  const updated = rememberLine(first, nextLine(mode, first, '나')!)!;
  assert.equal(updated.expiry, timer);
  assert.equal(refresh.mock.callCount(), 1);
  assert.ok(updated.widths);
  t.mock.timers.tick(30_000);
  assert.equal(updated.widths, 0);
  assert.equal(updated.expiry, undefined);
  assert.equal(updated.bytes, 11);
  const pending = rememberLine(updated, nextLine(mode, updated, '🌊')!)!;
  assert.equal(rememberLine(pending, undefined), undefined);
  assert.equal(pending.widths, 0);
  assert.equal(pending.expiry, undefined);
});
