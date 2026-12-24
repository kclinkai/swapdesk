import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, appendFileSync, readFileSync, renameSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import { firstRequest, SessionActivity } from '../electron/session-activity';
import { ActivityJSONL } from '../electron/session-activity-json';
import { jsonlText } from '../electron/jsonl-string';
import { temporary } from './helpers';

function setup(t: Parameters<typeof temporary>[0], provider: 'codex' | 'claude' = 'codex') {
  const root = temporary(t), path = join(root, 'activity.jsonl'); writeFileSync(path, '{}\n');
  const activity = new SessionActivity(provider, path);
  const read = () => activity.read(root, path, () => true);
  const event = (type: string, turnId: string) => appendFileSync(path, JSON.stringify({ type: 'event_msg', payload: { type, turn_id: turnId } }) + '\n');
  const message = (text: string, id = 'new') => appendFileSync(path, JSON.stringify({ type: 'event_msg', payload: { type: 'item_completed', turn_id: id, item: { type: 'UserMessage', client_id: `fixture-${id}`, content: [{ type: 'text', text }] } } }) + '\n');
  const legacy = (text: string, clientId?: string) => appendFileSync(path, JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: text, ...(clientId ? { client_id: clientId } : {}) } }) + '\n');
  return { root, path, activity, read, event, message, legacy };
}
for (const provider of ['codex', 'claude'] as const) {
  test(`${provider} refuses unsubmitted text and unicode deletion restores an empty safe editor`, async t => {
    const { activity, read } = setup(t, provider); activity.output('\x1b]0;Ready\x07'); await read();
    assert.equal(activity.safe, true);
    for (const draft of ['valuable draft', '  ', '한글😀']) {
      activity.input(draft); assert.equal(activity.busy, false); assert.equal(activity.safe, false);
      activity.input('\x7f'.repeat(Array.from(draft).length)); assert.equal(activity.safe, true);
    }
  });
}
test('partial control sequences, paste, editing uncertainty and open menus cannot look empty and safe', async t => {
  const { activity, read } = setup(t); activity.output('\x1b]0;Ready\x07'); await read();
  activity.input('\x1b['); assert.equal(activity.safe, false);
  activity.input('1;1R'); assert.equal(activity.safe, true);
  activity.input('/model\r'); assert.equal(activity.safe, false);
  activity.input('\x1b'); assert.equal(activity.safe, false);
  activity.input('\r'); assert.equal(activity.safe, true);
  activity.input('\x1b[200~'); assert.equal(activity.safe, false);
  activity.input('two\nlines'); activity.input('\x1b[201~'); assert.equal(activity.safe, false);
  activity.input('\x7f'.repeat(9)); assert.equal(activity.safe, true);
  activity.input('draft\x1b[D'); activity.input('\x7f'.repeat(5)); assert.equal(activity.safe, false);
});
test('Codex acknowledgements use native Unicode boundary whitespace and preserve the submitted interior', async t => {
  for (const [input, observed] of [['  request  ', 'request'], ['\u0085request\u0085', 'request'], ['\ufeffrequest\ufeff', '\ufeffrequest\ufeff'], ['\ufeff', '\ufeff'], ['\x1b[200~  two  spaces\nnext  \x1b[201~', 'two  spaces\nnext']]) {
    const { activity, read, event, message } = setup(t); activity.output('\x1b]0;Ready\x07'); await read();
    activity.input(input + '\r'); assert.equal(activity.safe, false);
    event('task_started', 'new'); message(observed); event('task_complete', 'new'); await read();
    assert.equal(activity.safe, true, JSON.stringify(input));
  }
  const empty = setup(t); empty.activity.output('\x1b]0;Ready\x07'); await empty.read();
  empty.activity.input('\u0085\r'); assert.equal(empty.activity.safe, true);
  const changed = setup(t); changed.activity.output('\x1b]0;Ready\x07'); await changed.read();
  changed.activity.input('two  spaces\r'); changed.event('task_started', 'new'); changed.message('two spaces'); changed.event('task_complete', 'new'); await changed.read();
  assert.equal(changed.activity.safe, false);
});
test('a late receipt for old input or a new draft cannot supersede a stop request', async t => {
  const { activity, read, event, message } = setup(t);
  activity.output('\x1b]0;Ready\x07'); await read();
  activity.input('same prompt\r');
  const stoppedAt = activity.inputRevision;
  event('task_started', 'old'); message('same prompt', 'old'); event('task_complete', 'old'); await read();
  assert.equal(activity.safe, true);
  activity.input('same prompt');
  assert.equal(activity.acknowledgedAfter(stoppedAt), false);
  activity.input('\r');
  assert.equal(activity.acknowledgedAfter(stoppedAt), false);
  event('task_started', 'new'); message('same prompt', 'new'); await read();
  assert.equal(activity.acknowledgedAfter(stoppedAt), true);
});
test('legacy receipts without turn ids acknowledge consecutive turns including repeated prompts', async t => {
  for (const clientIds of [false, true]) {
    const { activity, read, event, legacy } = setup(t); activity.output('\x1b]0;Ready\x07'); await read();
    for (const turn of ['first', 'second']) {
      activity.input('same prompt\r'); event('task_started', turn); legacy('same prompt', clientIds ? `client-${turn}` : undefined); event('task_complete', turn); await read();
      assert.equal(activity.safe, true);
    }
  }
});
test('mixed modern and legacy receipts cannot acknowledge another pending submission or same-turn steering', async t => {
  const { activity, read, event, message, legacy } = setup(t); activity.output('\x1b]0;Ready\x07'); await read();
  activity.input('same prompt\r'); event('task_started', 'first'); legacy('same prompt', 'fixture-first'); await read();
  activity.input('same prompt\r'); message('same prompt', 'first'); legacy('same prompt'); event('task_complete', 'first'); await read();
  assert.equal(activity.safe, false);
  event('task_started', 'second'); message('same prompt', 'second'); legacy('same prompt', 'fixture-second'); event('task_complete', 'second'); await read();
  assert.equal(activity.safe, true);
});
test('old active turns and ambiguous active turns never authorize a matching legacy receipt', async t => {
  const old = setup(t); old.activity.output('\x1b]0;Ready\x07'); await old.read();
  old.event('task_started', 'old'); old.activity.input('steering\r'); old.legacy('steering'); old.event('task_complete', 'old'); await old.read();
  assert.equal(old.activity.safe, false);
  const ambiguous = setup(t); ambiguous.activity.output('\x1b]0;Ready\x07'); await ambiguous.read();
  ambiguous.activity.input('new request\r'); ambiguous.event('task_started', 'first'); ambiguous.event('task_started', 'second'); ambiguous.legacy('new request', 'client'); ambiguous.event('task_complete', 'first'); ambiguous.event('task_complete', 'second'); await ambiguous.read();
  assert.equal(ambiguous.activity.safe, false);
});
test('native title parser handles chunk splits and both terminators without turning unknown titles into readiness', async t => {
  for (const terminator of ['\x07', '\x1b\\']) {
    const sequence = '\x1b]0;Ready' + terminator;
    for (let cut = 1; cut < sequence.length; cut++) {
      const { activity, read } = setup(t); await read(); assert.equal(activity.safe, false);
      activity.output(sequence.slice(0, cut)); assert.equal(activity.safe, false);
      activity.output(sequence.slice(cut)); assert.equal(activity.safe, true);
      activity.output('\x1b]0;Ready'); assert.equal(activity.safe, false);
      activity.output(terminator); assert.equal(activity.safe, true);
      activity.output('\x1b]0;Needs your input\x07'); assert.equal(activity.safe, false);
      activity.output('\x1b]0;' + 'x'.repeat(2000) + '\x07'); assert.equal(activity.safe, false);
      activity.output('\x1b]0;Ready\x07'); assert.equal(activity.safe, true);
    }
  }
});
test('old Ready or completion cannot acknowledge a new submission across its file boundary', async t => {
  const { activity, read, event, message } = setup(t); activity.output('\x1b]0;Ready\x07'); await read();
  event('task_started', 'old'); event('task_complete', 'old');
  activity.input('new request\r'); await read(); assert.equal(activity.busy, true);
  assert.equal(activity.working, false); assert.equal(activity.idle, true); assert.equal(activity.safe, false);
  activity.output('\x1b]0;Ready\x07'); assert.equal(activity.safe, false);
  event('task_started', 'unrelated'); event('task_complete', 'unrelated'); message('unrelated work', 'unrelated'); await read(); assert.equal(activity.safe, false);
  event('task_started', 'new'); message('new request'); event('task_complete', 'old'); await read(); assert.equal(activity.safe, false);
  event('task_complete', 'new'); await read(); assert.equal(activity.safe, true);
});
test('Codex closes a verified status overlay only after the editor redraw, even across split writes', async t => {
  const { activity, read } = setup(t);
  activity.output('\x1b]0;Ready\x07'); await read();
  activity.input('/status\r');
  activity.output('\x1b[?25l>_ \x1b[1mSession sta');
  activity.output('tus\x1b[22m  v0.177.3\x1b[?2026l');
  assert.equal(activity.busy, false);
  assert.equal(activity.inputState, 'unknown');
  activity.input('\x1b[C');
  activity.input('\x1b');
  assert.equal(activity.safe, false);
  activity.output('\x1b[?2026h\x1b[?25l› Ask Codex to do anything\x1b[?25h\x1b[?20');
  assert.equal(activity.safe, false);
  activity.output('26l');
  assert.equal(activity.safe, true);
  activity.input('draft');
  activity.output('\x1b[?25h\x1b[?2026l');
  assert.equal(activity.inputState, 'draft');
  assert.equal(activity.safe, false);
});

test('Codex reasoning and model pickers remain blocked until a verified return to the editor', async t => {
  for (const action of ['\x1b', '\r']) {
    const { activity, read } = setup(t);
    activity.output('\x1b]0;Ready\x07'); await read();
    activity.input('/model\r'); activity.output('Select Model and Ef'); activity.output('fort');
    activity.input('\x1b[B'); activity.input('\r');
    assert.equal(activity.safe, false);
    activity.output('\x1b[?25lSelect Reasoning Level\x1b[?2026l');
    assert.equal(activity.safe, false);
    activity.input('\x1b'); activity.output('Select Model and Effort');
    assert.equal(activity.safe, false);
    activity.input(action); activity.output('\x1b[?25h\x1b[?20');
    assert.equal(activity.safe, false);
    activity.output('26l');
    assert.equal(activity.safe, true);
    assert.equal(activity.busy, false);
  }
});

test('a late picker redraw cannot discard a draft or a partial escape', async t => {
  for (const edited of ['[', 'draft', '\x1b[200~', '\x1b[A']) {
    const { activity, read } = setup(t); activity.output('\x1b]0;Ready\x07'); await read();
    activity.input('/model\r'); activity.output('Select Model and Effort');
    activity.input('\x1b'); activity.input(edited); activity.output('\x1b[?25h\x1b[?2026l');
    assert.equal(activity.safe, false);
  }
});

test('a legacy status row, unrequested screen text and interrupted escape sequences cannot clear input', async t => {
  for (const mode of ['plain', 'unrequested', 'partial', 'typed']) {
    const { activity, read } = setup(t); activity.output('\x1b]0;Ready\x07'); await read();
    if (mode !== 'unrequested') activity.input('/status\r');
    if (mode === 'plain') { activity.output('Model provider: fixture'); assert.equal(activity.safe, true); }
    else activity.output('\x1b[?25lSession status\x1b[?2026l');
    activity.input('\x1b');
    if (mode === 'partial') activity.input('[');
    if (mode === 'typed') activity.input('unsubmitted');
    activity.output('\x1b[?25h\x1b[?2026l');
    assert.equal(activity.safe, false, mode);
  }
});

test('menu selection, whitespace and bracketed paste distinguish local actions from actual or uncertain submissions', async t => {
  const { activity, read } = setup(t); activity.output('\x1b]0;Ready\x07'); await read();
  activity.input('\x1b[1;1R'); activity.input('/status\r'); assert.equal(activity.busy, false);
  activity.input('/model\r'); activity.input('\x1b[B'); activity.input('\r'); activity.input('\x1b'); activity.input('\r');
  assert.equal(activity.busy, false);
  activity.input('\x1b[200~ordinary\npaste\x1b[201~'); assert.equal(activity.busy, false);
  activity.input('\r'); assert.equal(activity.busy, true);
  const other = setup(t); other.activity.output('\x1b]0;Ready\x07'); await other.read();
  other.activity.input(' /status\r'); assert.equal(other.activity.busy, true);
  const unknown = setup(t); unknown.activity.input('\x1b[A\r'); assert.equal(unknown.activity.busy, true);
});

test('cursor and readline editing acknowledge the actual submitted text', async t => {
  const edits = [
    ['ac\x1b[Db', 'abc'], ['abXc\x1b[D\x7f', 'abc'],
    ['Xabc\x01\x1b[3~', 'abc'], ['ab\x01X\x05c', 'Xabc'],
    ['discard\x15abc', 'abc'], ['abc junk\x17', 'abc '],
    ['abcjunk\x1b[H\x1b[C\x1b[C\x1b[C\x0b', 'abc'],
    ['ab\x1b[1~X\x1b[4~c', 'Xabc'], ['한😀\x1b[D글', '한글😀'],
  ];
  for (const [input, expected] of edits) {
    const { activity, read, event, message } = setup(t); activity.output('\x1b]0;Ready\x07'); await read();
    for (const char of input) activity.input(char);
    activity.input('\r'); event('task_started', 'new'); message(expected.trim()); event('task_complete', 'new'); await read();
    assert.equal(activity.safe, true, JSON.stringify(input));
  }
});

test('split CRLF produces one submission and pasted newlines remain text', async t => {
  const { activity, read, event, message } = setup(t); activity.output('\x1b]0;Ready\x07'); await read();
  activity.input('hello\r'); activity.input('\n'); event('task_started', 'new'); message('hello'); event('task_complete', 'new'); await read();
  assert.equal(activity.safe, true);
  activity.input('\x1b[200~one\r\ntwo\x1b[201~\r'); event('task_started', 'second'); message('one\r\ntwo', 'second'); event('task_complete', 'second'); await read();
  assert.equal(activity.safe, true);
});

for (const [name, key] of [['Ctrl+J', '\n'], ['Option+Enter', '\x1b\r']]) test(`${name} adds a line to a Codex draft, and the request sent with it confirms the whole text`, async t => {
  const { activity, event, message, read } = setup(t); activity.output('\x1b]0;Ready\x07'); await read();
  activity.input('first'); activity.input(key); assert.equal(activity.busy, false); assert.equal(activity.inputState, 'draft');
  activity.input('second'); activity.input('\r'); assert.equal(activity.busy, true);
  event('task_started', 'new'); message('first\nsecond'); event('task_complete', 'new'); await read();
  assert.equal(activity.busy, false); assert.equal(activity.safe, true);
});
test('unknown submitted edits recover only through a newly owned single completed turn', async t => {
  for (const mode of ['clean', 'later-input', 'overlap', 'wrong-text', 'ready-only']) {
    const { activity, read, event, message } = setup(t); activity.output('\x1b]0;Ready\x07'); await read();
    activity.input('draft\x1b[A\r');
    if (mode === 'later-input') activity.input('x\x7f');
    if (mode !== 'ready-only') {
      event('task_started', 'new'); message(mode === 'wrong-text' ? '' : 'history-selected request');
      await read(); assert.equal(activity.safe, false);
      if (mode === 'overlap') { event('task_started', 'other'); event('task_complete', 'other'); }
      event('task_complete', 'new');
    }
    activity.output('\x1b]0;Ready\x07'); await read();
    assert.equal(activity.safe, mode === 'clean', mode);
  }
});

test('Claude unknown recovery requires a UUID-linked completed turn without later input', async t => {
  for (const mode of ['clean', 'missing-uuid', 'unrelated', 'later-input', 'overlap']) {
    const root = temporary(t), path = join(root, 'claude.jsonl'); writeFileSync(path, '{}\n');
    const activity = new SessionActivity('claude', path); const read = () => activity.read(root, path, () => true);
    const append = (value: unknown) => appendFileSync(path, JSON.stringify(value) + '\n');
    await read(); activity.input('draft\x1b[A\r');
    append({ type: 'user', ...(mode === 'missing-uuid' ? {} : { uuid: 'user' }), message: { content: 'selected history' } });
    await read(); assert.equal(activity.safe, false);
    if (mode === 'later-input') activity.input('x\x7f');
    if (mode === 'overlap') append({ type: 'user', uuid: 'other', message: { content: 'other' } });
    append({ type: 'assistant', uuid: 'assistant', parentUuid: mode === 'unrelated' ? 'unrelated' : mode === 'overlap' ? 'other' : 'user', message: { stop_reason: 'end_turn' } });
    await read(); assert.equal(activity.safe, mode === 'clean', mode);
  }
});

test('grapheme deletion handles accents and joined emoji; unsupported editing remains protected', async t => {
  const { activity, read } = setup(t); activity.output('\x1b]0;Ready\x07'); await read();
  for (const text of ['e\u0301', '👨‍👩‍👧‍👦', '🇰🇷']) {
    activity.input(text); activity.input('\x7f'); assert.equal(activity.safe, true, text);
  }
  activity.input('a\t'); assert.equal(activity.inputState, 'unknown'); assert.equal(activity.safe, false);
  const split = setup(t); split.activity.output('\x1b]0;Ready\x07'); await split.read();
  split.activity.input('\ud83d'); split.activity.input('\ude00'); split.activity.input('\x7f'); assert.equal(split.activity.safe, false);
});


test('a verified canonical erase keeps the rest of a grapheme pending until the exact receipt', async t => {
  for (const [draft, key, replacement, expected] of [
    ['e\u0301', '\x7f', 'ä', 'eä'], ['👩‍💻', '\b', '🌊', '👩‍🌊'], ['한', '\x7f', 'ᆯ', '할'],
  ]) {
    const { activity, read, event, message } = setup(t); activity.output('\x1b]0;Ready\x07'); await read();
    activity.input(draft); activity.input(key, 'erase');
    assert.equal(activity.inputState, 'draft'); assert.equal(activity.safe, false);
    activity.input(replacement + '\r');
    event('task_started', 'other'); message(replacement, 'other'); event('task_complete', 'other'); await read();
    assert.equal(activity.safe, false);
    event('task_started', 'new'); message(expected); event('task_complete', 'new'); await read();
    assert.equal(activity.safe, true);
  }
});

test('canonical erase applies only to a standalone key at the end of a known draft', async t => {
  const { activity, read } = setup(t); activity.output('\x1b]0;Ready\x07'); await read();
  activity.input('e\u0301'); activity.input('\x7f'); assert.equal(activity.inputState, 'empty');
  activity.input('👩‍💻'); activity.input('\x7f', 'erase'); activity.input('\x7f', 'erase');
  assert.equal(activity.inputState, 'draft');
  activity.input('\x7f', 'erase'); assert.equal(activity.safe, true);
  activity.input('e\u0301x\x1b[D'); activity.input('\x7f', 'erase'); activity.input('\x0b'); assert.equal(activity.safe, true);
  activity.input('e\u0301'); activity.input('\x7fX', 'erase'); activity.input('\x7f'); assert.equal(activity.safe, true);
  activity.input('e\u0301'); activity.input('\x7f', 'erase'); activity.input('\x15'); assert.equal(activity.safe, true);
  activity.input('\x1b[200~e\u0301'); activity.input('\x7f', 'erase'); assert.equal(activity.inputState, 'unknown');
  activity.input('\x1b[201~'); assert.equal(activity.safe, true);
  activity.input('e\u0301\t'); activity.input('\x7f', 'erase'); assert.equal(activity.inputState, 'unknown');
  assert.equal(activity.safe, false);
});

test('an uncertain canonical line blocks switching until a verified kill or a new completed turn', async t => {
  for (const [text, key, edit] of [['A', '\b', 'uncertain'], ['A', '\x7f', 'uncertain'], ['A', '\x15', 'uncertain'], ['가', '\x7f', 'byteErase']] as const) {
    const { activity, read, event, message } = setup(t); activity.output('\x1b]0;Ready\x07'); await read();
    activity.input(text); activity.input(key, edit);
    assert.equal(activity.inputState, 'unknown'); assert.equal(activity.safe, false);
    activity.input('\x7f', 'erase'); assert.equal(activity.safe, false);
    activity.input('\b', 'kill'); assert.equal(activity.safe, true);
    activity.input(text); activity.input(key, edit); activity.input('B\r');
    assert.equal(activity.safe, false);
    event('task_started', 'new'); message('received'); await read(); assert.equal(activity.safe, false);
    event('task_complete', 'new'); await read(); assert.equal(activity.safe, true);
  }
  const { activity, read } = setup(t); activity.output('\x1b]0;Ready\x07'); await read();
  activity.input('A'); activity.input('\x7f', 'byteErase'); assert.equal(activity.safe, true);
  activity.input('A'); activity.input('\b', 'uncertain'); activity.input('\t'); activity.input('\x15', 'kill');
  assert.equal(activity.inputState, 'unknown'); assert.equal(activity.safe, false);
});

test('batched paste has bounded tracker latency as input grows', t => {
  const timings: number[] = [];
  for (const size of [1000, 5000, 10000]) {
    const text = '\x1b[200~' + 'a'.repeat(size) + '\x1b[201~';
    const samples = Array.from({ length: 5 }, () => {
      const activity = new SessionActivity('codex');
      const start = performance.now(); activity.input(text);
      assert.equal(activity.inputState, 'draft');
      return performance.now() - start;
    });
    timings.push(Math.min(...samples));
  }
  t.diagnostic(`paste tracker milliseconds for 1000/5000/10000 characters: ${timings.map(time => time.toFixed(3)).join('/')}`);
  assert.ok(timings[2] < 100, `10000-character paste took ${timings[2].toFixed(1)}ms`);
});

test('batched and transport-split Unicode paste retains grapheme and cursor edits', async t => {
  // Codex shows the longer paste as one label, so the cursor moves over all of it.
  for (const [length, submitted] of [[900, (prefix: string) => prefix + '한글😀'], [10000, (prefix: string) => '글' + prefix + '한😀']] as const) {
    const { activity, read, event, message } = setup(t); activity.output('\x1b]0;Ready\x07'); await read();
    const prefix = 'a'.repeat(length);
    activity.input('\x1b[200~' + prefix + 'e'); activity.input('\u0301'); activity.input('\x7f');
    activity.input('👨‍'); activity.input('👩‍👧‍👦'); activity.input('\x7f');
    activity.input('🇰'); activity.input('🇷'); activity.input('\x7f');
    activity.input('한😀\x1b[201~\x1b[D글\r');
    event('task_started', 'new'); message(submitted(prefix)); event('task_complete', 'new'); await read();
    assert.equal(activity.safe, true, `${length}`);
  }
});

for (const provider of ['codex', 'claude'] as const) {
  test(`${provider} advances through a 9MiB tool row and acknowledges its following completed turn`, async t => {
    const { path, activity, read, event, message } = setup(t, provider);
    activity.output('\x1b]0;Ready\x07'); await read(); activity.input('한글 request\r');
    const prefix = provider === 'claude' ? '{"type":"user","uuid":"tool-result","message":{"content":[{"type":"tool_result","content":"' : '{"type":"response_item","payload":{"type":"function_call_output","output":"';
    const body = 'x'.repeat(65535 - Buffer.byteLength(prefix)) + '😀漢' + 'x'.repeat(8 * 1024 * 1024 - 1 - 65535 - 7) + '😀' + 'x'.repeat(1024 * 1024);
    appendFileSync(path, prefix + body + (provider === 'claude' ? '"}]}}\n' : '"}}\n'));
    if (provider === 'codex') { event('task_started', 'new'); message('한글 request'); event('task_complete', 'new'); }
    else appendFileSync(path, JSON.stringify({ type: 'user', uuid: 'new', message: { content: '한글 request' } }) + '\n' + JSON.stringify({ type: 'assistant', uuid: 'done', parentUuid: 'new', message: { stop_reason: 'end_turn' } }) + '\n');
    await read(); assert.equal(activity.safe, false);
    await read(); assert.equal(activity.safe, true);
    await read(); assert.equal(activity.safe, true);
  });

  test(`${provider} follows new requests below and beyond a row that its writer left unfinished`, async t => {
    const row = Buffer.from('{"type":"assistant","message":{"content":"쓰다 만 답\\u00'), root = temporary(t), path = join(root, 'cut.jsonl');
    const turn = (id: string) => (provider === 'claude' ? [{ type: 'user', uuid: id, message: { content: id } }, { type: 'assistant', uuid: `${id}-done`, parentUuid: id, message: { stop_reason: 'end_turn' } }]
      : [{ type: 'event_msg', payload: { type: 'task_started', turn_id: id } }, { type: 'event_msg', payload: { type: 'user_message', message: id, client_id: id } }, { type: 'event_msg', payload: { type: 'task_complete', turn_id: id } }])
      .map(value => JSON.stringify(value) + '\n').join('');
    for (const cut of [1, 24, row.length - 9, row.length - 8, row.length]) {
      writeFileSync(path, turn('old')); appendFileSync(path, row.subarray(0, cut));
      const activity = new SessionActivity(provider, path), read = () => activity.read(root, path, () => true);
      activity.output('\x1b]0;Ready\x07'); await read(); assert.equal(activity.safe, true);
      activity.input('new\r'); appendFileSync(path, '\n' + turn('new')); await read(); assert.equal(activity.safe, true, `row cut at ${cut}`);
      appendFileSync(path, row.subarray(0, cut)); await read(); assert.equal(activity.safe, false, 'the CLI may still be writing it');
      activity.input('next\r'); appendFileSync(path, '\n' + turn('next')); await read(); assert.equal(activity.safe, true);
      assert.equal(await firstRequest(provider, root, path), 'old');
    }
  });

  test(`${provider} rejects invalid syntax inside a skipped oversized tool payload`, async t => {
    const { path, activity, read } = setup(t, provider); activity.output('\x1b]0;Ready\x07'); await read();
    appendFileSync(path, '{"type":"ignored","payload":"' + 'x'.repeat(9 * 1024 * 1024) + '\\q"}\n');
    await read(); assert.equal(activity.safe, false);
    await read(); assert.equal(activity.safe, false);
    appendFileSync(path, '{"type":"assistant","message":{"stop_reason":"end_turn"}}\n');
    await read(); assert.equal(activity.safe, false);
  });

  test(`${provider} remains safe after 4105 completed turns and rejects an evicted receipt ID replay`, async t => {
    const { path, activity, read, event } = setup(t, provider); activity.output('\x1b]0;Ready\x07'); await read();
    const rows: string[] = [];
    for (let i = 0; i < 4105; i++) {
      if (provider === 'codex') {
        rows.push(JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', turn_id: `turn-${i}` } }), JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'request', client_id: `receipt-${i}` } }), JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete', turn_id: `turn-${i}` } }));
      } else rows.push(JSON.stringify({ type: 'user', uuid: `receipt-${i}`, message: { content: 'request' } }), JSON.stringify({ type: 'assistant', uuid: `assistant-${i}`, parentUuid: `receipt-${i}`, message: { stop_reason: 'end_turn' } }));
    }
    appendFileSync(path, rows.join('\n') + '\n'); await read();
    for (let i = 0; i < 3; i++) { assert.equal(activity.safe, true); await read(); }
    activity.input('request\r');
    if (provider === 'codex') {
      event('task_started', 'replay'); appendFileSync(path, JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'request', client_id: 'receipt-0' } }) + '\n'); appendFileSync(path, JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'request' } }) + '\n'); event('task_complete', 'replay');
    } else appendFileSync(path, JSON.stringify({ type: 'user', uuid: 'receipt-0', message: { content: 'request' } }) + '\n' + JSON.stringify({ type: 'assistant', uuid: 'replayed-assistant', parentUuid: 'receipt-0', message: { stop_reason: 'end_turn' } }) + '\n');
    await read(); assert.equal(activity.safe, false);
    if (provider === 'codex') {
      event('task_started', 'fresh'); appendFileSync(path, JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'request', client_id: 'fresh-receipt' } }) + '\n'); event('task_complete', 'fresh');
    } else appendFileSync(path, JSON.stringify({ type: 'user', uuid: 'fresh-receipt', message: { content: 'request' } }) + '\n' + JSON.stringify({ type: 'assistant', uuid: 'fresh-assistant', parentUuid: 'fresh-receipt', message: { stop_reason: 'end_turn' } }) + '\n');
    await read(); assert.equal(activity.safe, true);
  });
}

test('an incomplete large row cannot hide file replacement or truncation', async t => {
  for (const mode of ['replace', 'truncate']) {
    const { root, path, activity, read } = setup(t); activity.output('\x1b]0;Ready\x07'); await read();
    appendFileSync(path, '{"ignored":"' + 'x'.repeat(9 * 1024 * 1024) + '"}\n');
    await read(); assert.equal(activity.safe, false);
    if (mode === 'replace') { const replacement = join(root, 'replacement'); writeFileSync(replacement, '{}\n'); renameSync(replacement, path); }
    else writeFileSync(path, '{}\n');
    await read(); await read(); assert.equal(activity.safe, false, mode);
  }
});

test('Claude overlapping UUID chains stay busy until both owned completions arrive', async t => {
  const { path, activity, read } = setup(t, 'claude'); await read(); activity.input('request\r');
  const append = (event: unknown) => appendFileSync(path, JSON.stringify(event) + '\n');
  append({ type: 'user', uuid: 'first', message: { content: 'request' } });
  append({ type: 'user', uuid: 'second', message: { content: 'other request' } });
  append({ type: 'assistant', uuid: 'second-done', parentUuid: 'second', message: { stop_reason: 'end_turn' } });
  await read(); assert.equal(activity.working, true); assert.equal(activity.safe, false);
  append({ type: 'assistant', uuid: 'first-done', parentUuid: 'first', message: { stop_reason: 'end_turn' } });
  await read(); assert.equal(activity.safe, true);
});


test('Claude completion survives blank transcript separators at physical UTF-8 chunk boundaries', async t => {
  const root = temporary(t), prompt = 'x\uFEFFy';
  const user = JSON.stringify({ type: 'user', uuid: 'request', message: { content: prompt } });
  const done = JSON.stringify({ type: 'assistant', parentUuid: 'request', uuid: 'reply', message: { stop_reason: 'end_turn' } });
  for (const boundary of [65535, 65536, 65537]) {
    const path = join(root, boundary + '.jsonl');
    writeFileSync(path, '');
    const activity = new SessionActivity('claude', path);
    await activity.read(root, path, () => true);
    activity.input(prompt + '\r');
    const separators = '\uFEFF \t\r\n\u00a0\uFEFF\v\f\n';
    const padding = ' '.repeat(boundary - Buffer.byteLength(separators) - Buffer.byteLength(user.slice(0, user.indexOf('\uFEFF'))));
    appendFileSync(path, separators + padding + user + '\n');
    await activity.read(root, path, () => true);
    assert.equal(activity.safe, false);
    appendFileSync(path, '\r\n' + done + '\n');
    await activity.read(root, path, () => true);
    assert.equal(activity.safe, true, 'interior U+FEFF at byte ' + boundary);
  }
});

test('activity JSON projection validates ignored grammar across every transport split', () => {
  const source = JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', turn_id: '한글😀' }, ignored: [{ content: 'quote" slash\\ line\n 😀', number: -12.3e-4 }, null, false, true, 0] }) + '\n';
  for (let cut = 0; cut < Buffer.byteLength(source); cut++) {
    const parser = new ActivityJSONL(), bytes = Buffer.from(source);
    const first = jsonlText(bytes.subarray(0, cut)), second = jsonlText(Buffer.concat([first.tail, bytes.subarray(cut)]));
    assert.equal(second.tail.length, 0);
    const events = [...parser.write(first.text), ...parser.write(second.text)];
    assert.equal(parser.complete, true);
    assert.deepEqual(events, [{ value: { type: 'event_msg', payload: { type: 'task_started', turn_id: '한글😀' } }, end: Buffer.byteLength(source) }]);
  }
  const bomRecord = '\uFEFF{"type":"x\uFEFFy"}\n', split = Buffer.byteLength('\uFEFF{"type":"x'), raw = Buffer.from(bomRecord);
  const bomParser = new ActivityJSONL();
  bomParser.write(jsonlText(raw.subarray(0, split)).text);
  assert.deepEqual(bomParser.write(jsonlText(raw.subarray(split)).text), [{ value: { type: 'x\uFEFFy' }, end: raw.length }]);
  const blank = new ActivityJSONL(0, 'claude'), nonJsonSpace = '\u00a0\uFEFF';
  blank.write(nonJsonSpace);
  assert.throws(() => blank.clone().write(' {}\n'));
  assert.throws(() => new ActivityJSONL(0, 'claude').write('{}\u00a0\n'));
  assert.throws(() => new ActivityJSONL(0, 'codex').write(' \t\r\n'));
  const record = '\n{"type":"done"}\n';
  assert.deepEqual(blank.clone().write(record), [{ value: { type: 'done' }, end: Buffer.byteLength(nonJsonSpace + record) }]);
  for (const ignored of ['[1,]', '{"a":1,}', '[01]', '[1.]', '[1e+]', '[truefalse]', '"bad\\q"', '"raw\nline"', '{"a" 1}', '[1 2]']) {
    const parser = new ActivityJSONL(); assert.throws(() => parser.write('{"ignored":' + ignored + '}\n'), ignored);
  }
  assert.throws(() => jsonlText(Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x7d, 0x0a])));
});

test('a replay proof indexes a large initial prefix over bounded reads before refusing an old UUID', async t => {
  const { root, path } = setup(t, 'claude');
  appendFileSync(path, '{"ignored":"' + 'x'.repeat(9 * 1024 * 1024) + '"}\n' + JSON.stringify({ type: 'user', uuid: 'old', message: { content: 'request' } }) + '\n' + JSON.stringify({ type: 'assistant', uuid: 'old-done', parentUuid: 'old', message: { stop_reason: 'end_turn' } }) + '\n');
  const activity = new SessionActivity('claude', path), read = () => activity.read(root, path, () => true);
  await read(); assert.equal(activity.safe, true); activity.input('request\r');
  appendFileSync(path, JSON.stringify({ type: 'user', uuid: 'old', message: { content: 'request' } }) + '\n' + JSON.stringify({ type: 'assistant', uuid: 'replay-done', parentUuid: 'old', message: { stop_reason: 'end_turn' } }) + '\n');
  await read(); assert.equal(activity.safe, false); await read(); assert.equal(activity.safe, false);
  appendFileSync(path, JSON.stringify({ type: 'user', uuid: 'fresh', message: { content: 'request' } }) + '\n' + JSON.stringify({ type: 'assistant', uuid: 'fresh-done', parentUuid: 'fresh', message: { stop_reason: 'end_turn' } }) + '\n');
  await read(); assert.equal(activity.safe, true);
});

for (const provider of ['codex', 'claude'] as const) {
  test(`${provider} recovers oversized uncertain text only through its newly owned completed turn`, async t => {
    for (const contentArray of [false, true]) {
      for (const knownPrefix of [false, true]) {
        const { path, activity, read, event } = setup(t, provider); activity.output('\x1b]0;Ready\x07'); await read();
        const text = 'x'.repeat(50001);
        activity.input((knownPrefix ? text.slice(0, 50000) : text) + '\r');
        if (provider === 'codex') {
          event('task_started', 'fresh');
          const payload = contentArray ? { type: 'item_completed', turn_id: 'fresh', item: { type: 'UserMessage', client_id: 'fresh', content: [{ type: 'text', text }] } } : { type: 'user_message', message: text, client_id: 'fresh' };
          appendFileSync(path, JSON.stringify({ type: 'event_msg', payload }) + '\n'); event('task_complete', 'fresh');
        } else appendFileSync(path, JSON.stringify({ type: 'user', uuid: 'fresh', message: { content: contentArray ? [{ type: 'text', text }] : text } }) + '\n' + JSON.stringify({ type: 'assistant', uuid: 'done', parentUuid: 'fresh', message: { stop_reason: 'end_turn' } }) + '\n');
        await read(); assert.equal(activity.safe, !knownPrefix, `array=${contentArray} known-prefix=${knownPrefix}`);
      }
    }
  });

  test(`${provider} acknowledges exact text spread over more than 1024 content items`, async t => {
    const { path, activity, read, event } = setup(t, provider); activity.output('\x1b]0;Ready\x07'); await read();
    const content = Array.from({ length: 1500 }, () => ({ type: 'text', text: 'abc' }));
    activity.input('abc'.repeat(content.length) + '\r');
    if (provider === 'codex') {
      event('task_started', 'many-items'); appendFileSync(path, JSON.stringify({ type: 'event_msg', payload: { type: 'item_completed', turn_id: 'many-items', item: { type: 'UserMessage', client_id: 'many-items', content } } }) + '\n'); event('task_complete', 'many-items');
    } else appendFileSync(path, JSON.stringify({ type: 'user', uuid: 'many-items', message: { content } }) + '\n' + JSON.stringify({ type: 'assistant', uuid: 'done', parentUuid: 'many-items', message: { stop_reason: 'end_turn' } }) + '\n');
    await read(); assert.equal(activity.safe, true);
  });
}

test('Claude summarizes every tool-result content item without splitting the owned turn', async t => {
  for (const toolFirst of [true, false]) {
    const { path, activity, read } = setup(t, 'claude'); await read(); activity.input('request\r');
    const text = Array.from({ length: 1024 }, () => ({ type: 'text', text: 'context' }));
    const tool = { type: 'tool_result', content: 'data' }, content = toolFirst ? [tool, ...text] : [...text, tool];
    const events = [
      { type: 'user', uuid: 'one', message: { content: 'request' } },
      { type: 'assistant', uuid: 'tool-use', parentUuid: 'one', message: { stop_reason: 'tool_use' } },
      { type: 'user', uuid: 'tool-result', parentUuid: 'tool-use', message: { content } },
      { type: 'assistant', uuid: 'done', parentUuid: 'tool-result', message: { stop_reason: 'end_turn' } },
    ];
    appendFileSync(path, events.map(event => JSON.stringify(event)).join('\n') + '\n');
    await read(); assert.equal(activity.working, false); assert.equal(activity.safe, true, `tool-first=${toolFirst}`);
  }
});

test('malformed historical replay proofs cannot advance beyond their failed chunk on retry', async t => {
  const { root, path } = setup(t, 'claude');
  const oldUser = { type: 'user', uuid: 'old-receipt', message: { content: 'request' } };
  const oldDone = { type: 'assistant', uuid: 'old-done', parentUuid: 'old-receipt', message: { stop_reason: 'end_turn' } };
  writeFileSync(path, '{"ignored":"' + 'n'.repeat(8 * 1024 * 1024 + 1000) + '\\q' + 'n'.repeat(100) + '"}\n' + JSON.stringify(oldUser) + '\n' + JSON.stringify(oldDone) + '\n' + '{"ignored":"' + 'n'.repeat(1024 * 1024) + '"}\n');
  const activity = new SessionActivity('claude', path), read = () => activity.read(root, path, () => true);
  await read(); activity.input('request\r');
  appendFileSync(path, JSON.stringify(oldUser) + '\n' + JSON.stringify({ ...oldDone, uuid: 'replayed-done' }) + '\n');
  for (let attempt = 0; attempt < 6; attempt++) {
    await read(); assert.equal(activity.safe, false, `attempt ${attempt}`); assert.equal(activity.busy, true);
  }
});

test('split SS3 movement and graphemes on both sides of a long edit match normal cursor keys', async t => {
  const { activity, read, event, message } = setup(t);
  activity.output('\x1b]0;Ready\x07'); await read();
  for (const mode of ['O', '[']) {
    const move = (key: string) => {
      activity.input('\x1b' + mode);
      assert.equal(activity.inputState, 'unknown');
      activity.input(key);
    };
    activity.input('ab'); move('D'); activity.input('\x7f'); move('C'); activity.input('\x7f');
    assert.equal(activity.safe, true);
    const text = '🇰🇷🇺🇸🇬🇧' + 'a'.repeat(49000);
    activity.input(text); move('H'); activity.input('🇨');
    activity.input('\x7f'); move('F'); activity.input('끝\r');
    event('task_started', mode); message('🇷🇺🇸🇬🇧' + 'a'.repeat(49000) + '끝', mode); event('task_complete', mode);
    await read(); assert.equal(activity.safe, true);
    activity.input('👩a'); move('H'); activity.input('👨‍'); activity.input('\x7f'); move('F'); activity.input('\x7f');
    assert.equal(activity.safe, true);
  }
});

test('a terminal reply consumes exactly its own query and preserves drafts, paste mode and readiness', async t => {
  const { activity, read } = setup(t);
  activity.output('\x1b]0;Ready\x07'); await read();
  const queries = [
    ['\x1b[c', '\x1b[?1;2c'], ['\x1b[>0c', '\x1b[>0;276;0c'],
    ['\x1b[6n', '\x1b[1;2R'], ['\x1b[?6n', '\x1b[?1;2R'],
    ['\x1b[5n', '\x1b[0n'], ['\x1b[?2004$p', '\x1b[?2004;1$y'],
    ['\x1b[05n', '\x1b[0n'], ['\x1b[?02004$p', '\x1b[?2004;1$y'],
    ['\x1b[000c', '\x1b[?1;2c'], ['\x9b?06n', '\x1b[?1;2R'],
    ['\x1b]10;?\x1b\\', '\x1b]10;rgb:ffff/0000/1111\x1b\\'],
  ];
  for (const [query, reply] of queries) {
    for (const char of query) activity.output(char);
    assert.deepEqual(activity.terminal.snapshot(query).replyRanges, [[0, query.length]]);
    activity.input(reply);
    assert.equal(activity.terminal.snapshot(query).replyRanges, undefined);
    assert.equal(activity.safe, true);
  }
  activity.input('draft'); activity.output('\x1b[c'); activity.input('\x1b[?1;2c');
  assert.equal(activity.inputState, 'draft');
  activity.input('\x15'); assert.equal(activity.safe, true);
  activity.input('\x1b[?1;2c');
  assert.equal(activity.inputState, 'unknown', 'An unsolicited escape is not a verified device reply');
});

for (const provider of ['codex', 'claude'] as const) test(`${provider} focus reports are not user input while the CLI asks for them`, async t => {
  const { activity, read } = setup(t, provider);
  activity.output('\x1b]0;Ready\x07\x1b[?2004h\x1b[?10'); activity.output('04h'); await read();
  const revision = activity.inputRevision;
  for (const report of ['\x1b[O', '\x1b[I', '\x1b[O']) { activity.input(report); assert.equal(activity.safe, true, JSON.stringify(report)); }
  assert.equal(activity.inputRevision, revision);
  activity.input('draft'); activity.input('\x1b[O'); activity.input('\x1b[I'); assert.equal(activity.inputState, 'draft');
  activity.input('\x15'); assert.equal(activity.safe, true);
  activity.input('\x1b[200~pasted'); activity.input('\x1b[O'); activity.input(' text\x1b[201~'); assert.equal(activity.inputState, 'draft');
  activity.input('\x7f'.repeat(11)); assert.equal(activity.safe, true);
});
test('typed, joined or unrequested focus sequences keep protecting the input', async t => {
  const ready = async (modes: string) => { const { activity, read } = setup(t); activity.output('\x1b]0;Ready\x07' + modes); await read(); assert.equal(activity.safe, true); return activity; };
  for (const modes of ['', '\x1b[?1004h\x1b[?1004l', '\x1b[?1004h\x1bc', '\x1b[?1004h\x1b[!p']) {
    const activity = await ready(modes); activity.input('\x1b[O'); assert.equal(activity.inputState, 'unknown', JSON.stringify(modes));
  }
  for (const input of [['\x1b', '[', 'I'], ['\x1b[', 'O'], ['text\x1b[I'], ['\x1b[Itext']]) {
    const activity = await ready('\x1b[?1004h'); for (const part of input) activity.input(part);
    assert.notEqual(activity.inputState, 'empty', JSON.stringify(input)); assert.equal(activity.safe, false);
  }
});

// Rows written by Claude Code 2.1.354 against a local server, reduced to the fields that decide activity.
for (const [name, steps] of Object.entries({
  esc: [['MODE:hang please\r', 3], ['next question\r', 3]],
  toolesc: [['MODE:tool please\r', 4], ['next question\r', 3]],
  limit: [['MODE:limit please\r', 3], ['next question\r', 3]],
  bad: [['MODE:bad please\r', 2], ['next question\r', 2]],
  bash: [['!echo hi\r', 4], ['next question\r', 3]],
  compact: [['next question\r', 3], ['/compact\r', 5], ['after compact\r', 3]],
  custom: [['/fixture-command hello\r', 4], ['next question\r', 3]],
} satisfies Record<string, Array<[string, number]>>)) test(`Claude is ready for a switch after each recorded step: ${name}`, async t => {
  const { path, activity, read } = setup(t, 'claude'); await read();
  const rows = readFileSync(`tests/fixtures/claude-activity/${name}.jsonl`, 'utf8').trim().split('\n');
  assert.equal(steps.reduce((sum, [, count]) => sum + count, 0), rows.length);
  for (const [input, count] of steps) {
    activity.input(input); activity.output('\x1b]0;◐ Claude Code\x07');
    appendFileSync(path, rows.shift() + '\n'); await read();
    if (name.endsWith('esc') && input.startsWith('MODE:')) activity.input('\x1b');
    assert.equal(activity.safe, false, `${JSON.stringify(input)} has only started`);
    for (const row of rows.splice(0, count - 1)) appendFileSync(path, row + '\n');
    activity.output('\x1b]0;✳ Claude Code\x07'); await read();
    assert.deepEqual({ working: activity.working, safe: activity.safe }, { working: false, safe: true }, JSON.stringify(input));
  }
});

for (const [name, count, unfinished] of [['limit', 2, 'failed'], ['bad', 2, 'failed'], ['esc', 3, 'interrupted'], ['compact', 3, undefined]] as const)
  test(`Claude records why a request ended without an answer: ${name}`, async t => {
    const { path, activity, read } = setup(t, 'claude'); await read();
    const rows = readFileSync(`tests/fixtures/claude-activity/${name}.jsonl`, 'utf8').trim().split('\n');
    activity.input('first request\r'); for (const row of rows.slice(0, count)) appendFileSync(path, row + '\n');
    await read(); assert.equal(activity.working, false); assert.equal(activity.unfinished, unfinished);
    activity.input('/compact\r'); assert.equal(activity.unfinished, undefined, 'the next command has its own result');
  });
test('Codex records why a request ended without an answer', async t => {
  const { path, activity, read, event } = setup(t); await read();
  const end = (payload: object) => appendFileSync(path, JSON.stringify({ type: 'event_msg', payload }) + '\n');
  const error = { message: 'You’ve hit your usage limit.', codex_error_info: 'usage_limit_exceeded' };
  for (const [payload, unfinished] of [
    [{ type: 'task_complete', last_agent_message: null, error }, 'failed'], [{ type: 'task_complete', last_agent_message: 'OK' }, undefined],
    [{ type: 'turn_aborted', reason: 'interrupted' }, 'interrupted'], [{ type: 'task_complete', last_agent_message: 'OK', error: null }, undefined],
  ] as const) {
    event('task_started', 'one'); await read(); assert.equal(activity.unfinished, undefined, 'a new request has no result yet');
    end({ ...payload, turn_id: 'one' }); await read(); assert.equal(activity.working, false); assert.equal(activity.unfinished, unfinished);
  }
});

test('Claude keeps a queued request pending until its own turn completes', async t => {
  const { path, activity, read } = setup(t, 'claude'); await read();
  const rows = readFileSync('tests/fixtures/claude-activity/queue.jsonl', 'utf8').trim().split('\n');
  activity.input('MODE:slow please\r'); activity.input('second while busy\r');
  for (const row of rows.splice(0, 3)) appendFileSync(path, row + '\n');
  await read(); assert.deepEqual({ working: activity.working, busy: activity.busy, safe: activity.safe }, { working: false, busy: true, safe: false });
  for (const row of rows) appendFileSync(path, row + '\n');
  await read(); assert.equal(activity.safe, true);
});

test('a rewritten Claude command row cannot acknowledge the same command submitted later', async t => {
  const { path, activity, read } = setup(t, 'claude'); await read();
  const [row] = readFileSync('tests/fixtures/claude-activity/bash.jsonl', 'utf8').split('\n');
  activity.input('!echo hi\r'); appendFileSync(path, row + '\n'); await read(); assert.equal(activity.safe, true);
  activity.input('!echo hi\r'); appendFileSync(path, row + '\n'); await read(); assert.equal(activity.safe, false);
  appendFileSync(path, row.replace('"r1"', '"again"') + '\n'); await read(); assert.equal(activity.safe, true);
});

test('a Claude request withdrawn before any reply stops counting once the title settles', async t => {
  const { path, activity, read } = setup(t, 'claude'); await read();
  const [first] = readFileSync('tests/fixtures/claude-activity/silent.jsonl', 'utf8').split('\n');
  activity.output('\x1b]0;✳ Claude Code\x07'); await delay(1100);
  activity.input('MODE:silent please\r'); appendFileSync(path, first + '\n'); await read(); await read();
  assert.equal(activity.working, true, 'the title has not reported this request yet');
  activity.output('\x1b]0;◐ Claude Code\x07'); await read(); assert.equal(activity.working, true);
  activity.output('\x1b]0;✳ Claude Code\x07'); await read(); assert.equal(activity.working, true, 'its first reply may still be on its way to the file');
  await delay(1100); await read(); assert.equal(activity.working, false);
});

test('a Claude tool approval prompt keeps its request active under a settled title', async t => {
  const { path, activity, read } = setup(t, 'claude'); await read();
  const rows = readFileSync('tests/fixtures/claude-activity/permission.jsonl', 'utf8').trim().split('\n');
  activity.input('MODE:perm please\r'); activity.output('\x1b]0;◐ Claude Code\x07');
  for (const row of rows.splice(0, 2)) appendFileSync(path, row + '\n');
  activity.output('\x1b]0;✳ Claude Code\x07'); await read(); await delay(1100); await read();
  assert.equal(activity.working, true); assert.equal(activity.safe, false); assert.equal(activity.waiting, true);
  for (const row of rows) appendFileSync(path, row + '\n');
  await read(); assert.equal(activity.safe, true); assert.equal(activity.waiting, false);
});

test('a Claude title that reports work blocks switching even without a recorded request', async t => {
  const { activity, read } = setup(t, 'claude'); await read(); assert.equal(activity.safe, true);
  activity.output('\x1b]0;◑ Claude Code\x07'); assert.equal(activity.working, true); assert.equal(activity.safe, false);
  activity.output('\x1b]0;✳ Claude Code\x07'); assert.equal(activity.safe, true);
});
test('Claude waits for the user only while a tool call has no result and the title has settled', async t => {
  const { path, activity, read } = setup(t, 'claude');
  const row = (value: object) => appendFileSync(path, JSON.stringify(value) + '\n');
  const call = (uuid: string, parentUuid: string, id: string) => row({ type: 'assistant', uuid, parentUuid, message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'touch private-file' } }] } });
  const result = (uuid: string, parentUuid: string, id: string) => row({ type: 'user', uuid, parentUuid, message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'done' }] } });
  const title = (text: string) => activity.output(`\x1b]0;${text}\x07`);
  title('✳ Claude Code'); await read(); assert.equal(activity.waiting, false);
  row({ type: 'user', uuid: 'request', turnOrigin: {}, message: { content: 'work' } }); title('◐ Claude Code');
  call('call-1', 'request', 'tool-1'); call('call-2', 'call-1', 'tool-2'); await read();
  assert.equal(activity.waiting, false, 'the tool is running');
  title('✳ Claude Code'); await read(); assert.equal(activity.waiting, false, 'the title has only just changed');
  await delay(1100); await read(); assert.equal(activity.waiting, true); assert.equal(activity.working, true);
  title('◐ Claude Code'); assert.equal(activity.waiting, false, 'the answer let the tool run');
  result('result-1', 'call-2', 'tool-1'); title('✳ Claude Code'); await delay(1100); await read();
  assert.equal(activity.waiting, true, 'the other call still needs an answer');
  result('result-2', 'result-1', 'tool-2'); await read(); assert.equal(activity.waiting, false);
  row({ type: 'assistant', uuid: 'answer', parentUuid: 'result-2', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'finished' }] } });
  await read(); assert.equal(activity.waiting, false); assert.equal(activity.working, false);
});
test('a rejected Claude tool call stops waiting', async t => {
  const { path, activity, read } = setup(t, 'claude');
  const row = (value: object) => appendFileSync(path, JSON.stringify(value) + '\n');
  row({ type: 'user', uuid: 'request', turnOrigin: {}, message: { content: 'work' } });
  row({ type: 'assistant', uuid: 'call', parentUuid: 'request', message: { content: [{ type: 'tool_use', id: 'tool', name: 'Bash', input: {} }] } });
  activity.output('\x1b]0;✳ Claude Code\x07'); await delay(1100); await read(); assert.equal(activity.waiting, true);
  row({ type: 'user', uuid: 'refused', parentUuid: 'call', message: { content: [{ type: 'tool_result', tool_use_id: 'tool', is_error: true, content: 'rejected' }] } });
  row({ type: 'user', uuid: 'stopped', parentUuid: 'refused', message: { content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] } });
  await read(); assert.equal(activity.waiting, false); assert.equal(activity.working, false);
});
// Codex 0.169.0 and 0.179.0 end every screen update with a hidden cursor while a dialog takes the keys.
const codexFrame = (activity: SessionActivity, dialog: boolean) => activity.output(`\x1b[?2026h\x1b[?25${dialog ? 'l' : 'h'}\x1b[?2026l`);
test('Codex waits for the user from its approval signal until an answer, a tool result or the end of the request', async t => {
  const { path, activity, read, event } = setup(t), signal = '\x1b]9;Approval requested: touch private-file\x07';
  const ask = () => { activity.output(signal.slice(0, 9)); activity.output(signal.slice(9)); };
  event('task_started', 'new'); activity.output('\x1b]0;Working\x07'); await read(); assert.equal(activity.waiting, false);
  ask(); assert.equal(activity.waiting, true); assert.equal(activity.working, true);
  for (const key of ['\x1b[B', '\x1b[O', '\x1b[I']) { activity.input(key); assert.equal(activity.waiting, true, `${JSON.stringify(key)} is not an answer`); }
  activity.input('y'); assert.equal(activity.waiting, true, 'nothing shows yet that the key closed the question');
  await read(); assert.equal(activity.waiting, true, 'reading unchanged history is not an answer');
  appendFileSync(path, JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', call_id: 'call' } }) + '\n');
  await read(); assert.equal(activity.waiting, false);
  ask(); event('turn_aborted', 'new'); await read(); assert.equal(activity.waiting, false);
  activity.output('\x1b]9;4;1;50\x07'); assert.equal(activity.waiting, false, 'terminal progress is not a question');
  ask(); codexFrame(activity, true); activity.input('y'); assert.equal(activity.waiting, true); codexFrame(activity, false); assert.equal(activity.waiting, false, 'the dialog closed');
});
test('answering a Codex question does not edit the draft or block a later switch', async t => {
  for (const answer of [['y'], ['p'], ['\r'], ['\x1b'], ['\x1b[B', '\x1b[B', '\r'], ['\x1b[O', '\x1b[I', 'y']]) {
    const { activity, read, event, message } = setup(t); activity.output('\x1b]0;Ready\x07'); await read();
    activity.input('first request\r'); event('task_started', 'one'); message('first request', 'one'); activity.output('\x1b]0;Working\x07');
    activity.output('\x1b]9;Codex wants to edit private-file\x07');
    for (const key of answer) activity.input(key);
    event('task_complete', 'one'); activity.output('\x1b]0;Ready\x07'); await read();
    assert.equal(activity.safe, true, JSON.stringify(answer));
    activity.input('second request\r'); assert.equal(activity.safe, false, 'an unrecorded request still blocks');
    event('task_started', 'two'); message('second request', 'two'); event('task_complete', 'two'); await read();
    assert.equal(activity.safe, true, JSON.stringify(answer));
  }
  const { activity, read, event } = setup(t); activity.output('\x1b]0;Ready\x07'); await read();
  event('task_started', 'one'); activity.input('kept draft'); activity.output('\x1b]9;Approval requested: private\x07'); activity.input('y');
  event('task_complete', 'one'); await read(); assert.equal(activity.inputState, 'draft'); assert.equal(activity.safe, false, 'the draft under the question is still unsent');
});

async function codexWork(t: Parameters<typeof temporary>[0]) {
  const { path, activity, read } = setup(t), at = () => new Date().toISOString();
  const row = (type: string, payload: object) => appendFileSync(path, JSON.stringify({ timestamp: at(), type, payload }) + '\n');
  const event = (type: string, id: string) => row('event_msg', { type, turn_id: id }), output = () => row('response_item', { type: 'function_call_output', call_id: 'call' });
  const start = (text: string, id: string) => { event('task_started', id); row('event_msg', { type: 'user_message', client_id: id, message: text }); activity.output('\x1b]0;Working\x07'); };
  const end = async (id: string) => { event('task_complete', id); activity.output('\x1b]0;Ready\x07'); await read(); };
  const signal = (text = 'Approval requested: touch a') => activity.output(`\x1b]9;${text}\x07`), frame = (dialog: boolean) => codexFrame(activity, dialog);
  const request = async (text: string, id = text) => { activity.input(text); frame(false); activity.input('\r'); frame(false); start(text, id); await read(); };
  activity.output('\x1b]0;Ready\x07'); await read(); await request('first', 'one');
  return { path, activity, read, row, output, start, end, signal, frame, request };
}
test('several keys answer a Codex question without leaving a draft', async t => {
  type Step = string | boolean | number;
  const cases: Record<string, Step[]> = {
    'two approvals behind one signal': [true, 'y', true, 'y', false],
    'moving with letters': [true, 'j', true, 'k', true, 'j', true, '\r', false],
    'keys without a meaning': [true, 'x', '\t', 'ㅛ', '\x1b[200~pasted\x1b[201~', 300, 'y', false],
    'a number and Enter in the next question': [true, '2', true, '\x1b[B', true, '\r', false],
    'refusing': [true, '\x1b', false],
    'an update after the key but before its effect': [true, 'y', true, false],
  };
  for (const [name, steps] of Object.entries(cases)) for (const early of [false, true]) {
    const { activity, read, signal, frame, output, end, request } = await codexWork(t);
    if (early) frame(true); signal();
    for (const step of steps) {
      if (typeof step === 'boolean') frame(step); else if (typeof step === 'number') await delay(step);
      else { assert.equal(activity.waiting, true, name); activity.input(step); }
    }
    assert.equal(activity.waiting, false, name); output(); await read(); await end('one'); assert.equal(activity.safe, true, name);
    await request('second'); await end('second'); assert.equal(activity.safe, true, name);
  }
});
test('notes written in a Codex question are part of the answer until the transcript shows its end', async t => {
  for (const mode of ['answer', 'recorded', 'unrecorded', 'draft', 'cleared']) {
    const { activity, read, row, signal, frame, output, start, end, request } = await codexWork(t);
    signal('Plan mode prompt: Color'); frame(true); activity.input('\x1b[B'); frame(true); activity.input('\t'); frame(false);
    for (const key of ['g', 'r', 'een']) { activity.input(key); frame(false); }
    if (mode === 'cleared') { activity.input('\x1b'); frame(true); activity.input('y'); await delay(300); }
    assert.equal(activity.waiting, true, 'the notes field is part of the question');
    activity.input('\r'); frame(false); await delay(5); output(); await delay(5);
    if (mode === 'draft') activity.input('next'); else if (mode.endsWith('recorded')) { activity.input('next'); activity.input('\r'); }
    if (mode === 'recorded') { row('event_msg', { type: 'task_complete', turn_id: 'one' }); start('next', 'two'); }
    await read(); assert.equal(activity.waiting, false, mode);
    await end(mode === 'recorded' ? 'two' : 'one'); assert.equal(activity.safe, !['draft', 'unrecorded'].includes(mode), mode); assert.equal(activity.inputState, mode === 'draft' ? 'draft' : 'empty', mode);
    if (mode === 'answer') { await request('second'); await end('second'); assert.equal(activity.safe, true); }
  }
});
test('text that reached the Codex editor around a question stays a draft', async t => {
  // The dialog opens one second after the last key, although its signal comes at once.
  for (const keys of [['whole draft pasted at once'], ['d', 'raft'], ['x']]) {
    const { activity, read, signal, frame, output, end } = await codexWork(t), draft = keys.join('');
    signal(); for (const key of keys) { activity.input(key); frame(false); } frame(true); activity.input('\x1b[B'); frame(true); activity.input('\r'); frame(false);
    output(); await read(); await end('one'); assert.equal(activity.inputState, 'draft', draft); assert.equal(activity.safe, false, draft);
    activity.input('\x7f'.repeat(draft.length)); assert.equal(activity.safe, true, draft);
  }
  for (const [key, text] of [['y', 'typed after'], ['\r', 'y'], ['\x1b', '2']]) {
    const { activity, read, signal, frame, output, end } = await codexWork(t);
    signal(); frame(true); activity.input(key); frame(false); activity.input(text); frame(false);
    output(); await read(); await end('one'); assert.equal(activity.inputState, 'draft', text); assert.equal(activity.safe, false, text);
  }
  // `n` refuses, so Codex adds only the rest to the editor. The next recorded request settles it.
  for (const keys of [['under'], ['y', 'd']]) {
    const { activity, read, signal, frame, output, end, start } = await codexWork(t);
    signal(); frame(true); for (const key of keys) activity.input(key); frame(false); output(); await read(); await end('one');
    assert.equal(activity.inputState, 'unknown'); assert.equal(activity.safe, false, 'part of the text may be in the editor');
    activity.input(' next'); activity.input('\r'); assert.equal(activity.safe, false); start('der next', 'two'); await read(); await end('two'); assert.equal(activity.safe, true);
  }
});
test('only its own end closes a Codex question', async t => {
  let work = await codexWork(t);
  await delay(5); work.output(); await delay(5); work.signal(); work.frame(true); await work.read(); assert.equal(work.activity.waiting, true, 'the result came before the question');
  work.output(); await work.read(); assert.equal(work.activity.waiting, true, 'another call ended behind the open dialog');
  work.activity.input('y'); work.frame(false); assert.equal(work.activity.waiting, false); await work.end('one'); assert.equal(work.activity.safe, true);
  work = await codexWork(t);
  work.signal(); work.output(); await work.read(); assert.equal(work.activity.waiting, true, 'the dialog has not opened yet'); await work.end('one'); assert.equal(work.activity.waiting, false);
  // Codex asks about a finished plan after the request has ended.
  work = await codexWork(t); await delay(5);
  const { activity, read, row, signal, frame } = work;
  row('event_msg', { type: 'task_complete', turn_id: 'one' }); activity.output('\x1b]0;Ready\x07'); await delay(5); signal('Plan mode prompt: Implement this plan?');
  await read(); assert.equal(activity.waiting, true, 'the request ended before the question'); frame(true); await read(); assert.equal(activity.waiting, true); activity.input('\x1b[B'); frame(true); activity.input('\r'); frame(false); assert.equal(activity.waiting, false); assert.equal(activity.safe, true);
});
test('a Codex question without screen updates takes keys until the transcript shows its end', async t => {
  for (const [keys, state] of [[['y'], 'empty'], [['y', 'y'], 'empty'], [['j', 'j', '\r'], 'empty'], [['\x1b[B', '\t', 'g', 'r', 'e', 'e', 'n', '\r'], 'empty'], [['y', 'typed after'], 'draft'], [['y', 'l', 'a', 't', 'e', 'r'], 'draft']] as const) {
    const { activity, read, event, message } = setup(t); activity.output('\x1b]0;Ready\x07'); await read();
    activity.input('first\r'); event('task_started', 'one'); message('first', 'one'); activity.output('\x1b]0;Working\x07'); await read(); activity.output('\x1b]9;Approval requested: touch a\x07');
    for (const key of keys) activity.input(key);
    assert.equal(activity.waiting, true); assert.equal(activity.safe, false);
    event('task_complete', 'one'); activity.output('\x1b]0;Ready\x07'); await read();
    assert.equal(activity.inputState, state, JSON.stringify(keys)); assert.equal(activity.safe, state === 'empty', JSON.stringify(keys));
  }
});

// The rows and their order follow Claude Code 2.1.354 against a local server.
async function claudeWork(t: Parameters<typeof temporary>[0]) {
  const { path, activity, read } = setup(t, 'claude');
  let last: string | null = null, count = 0;
  const at = (offset = 0) => new Date(Date.now() + offset).toISOString();
  const row = (value: Record<string, unknown>) => appendFileSync(path, JSON.stringify({ timestamp: at(), ...value }) + '\n');
  const chained = (value: Record<string, unknown>) => { const uuid = `row-${++count}`; row({ uuid, parentUuid: last, ...value }); last = uuid; };
  const title = (glyph: string) => activity.output(`\x1b]0;${glyph} Claude Code\x07`);
  const request = (content: string, promptSource = 'typed') => chained({ type: 'user', turnOrigin: 'human', promptSource, message: { content } });
  const reply = () => { chained({ type: 'assistant', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }] } }); chained({ type: 'system', subtype: 'turn_duration' }); };
  const queue = (operation: string) => row({ type: 'queue-operation', operation });
  const command = (name: string, args = '') => {
    chained({ type: 'system', subtype: 'local_command', content: `<command-name>${name}</command-name>\n            <command-message>${name.slice(1)}</command-message>\n            <command-args>${args}</command-args>` });
    chained({ type: 'system', subtype: 'local_command', content: '<local-command-stdout>Dialog dismissed</local-command-stdout>' });
  };
  const call = (id: string, name = 'Bash') => chained({ type: 'assistant', message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id, name, input: {} }] } });
  const started = (toolUseId: string) => row({ type: 'call-started', toolUseId, name: 'Bash' });
  const result = (id: string) => chained({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'done' }] } });
  const ask = async (text: string, recorded = text) => { activity.input(text); activity.input('\r'); title('◐'); request(recorded); reply(); title('✳'); await read(); };
  title('✳'); await read(); assert.equal(activity.safe, true);
  return { path, activity, read, row, chained, title, request, reply, queue, command, call, started, result, ask, at };
}
const pasted = (text: string) => `\x1b[200~${text}\x1b[201~`;
test('Claude confirms a request whose trailing whitespace the CLI left out or kept', async t => {
  for (const [input, recorded, safe] of [
    ['trailing question ', 'trailing question', true], ['nbsp\u00a0', 'nbsp', true], ['전각\u3000', '전각', true], ['  both sides  ', '  both sides', true],
    [pasted('pasted question\n'), 'pasted question', true], [pasted('\n\nlines\n\tsecond\n\n  '), '\n\nlines\n\tsecond\n\n  ', true], ['!echo hi  ', '<bash-input>echo hi</bash-input>', true],
    [' leading', 'leading', false], ['two  spaces', 'two spaces', false], ['question', 'question?', false],
  ] as const) {
    const { activity, read, request, reply } = await claudeWork(t);
    activity.input(input); activity.input('\r'); await read(); assert.equal(activity.safe, false, `${JSON.stringify(input)} is not recorded yet`);
    request(recorded); reply(); await read(); assert.equal(activity.safe, safe, JSON.stringify(input));
  }
});
test('a Claude request that was running when its conversation was copied stays active until it ends in the copy', async t => {
  const { root, path, activity, read } = setup(t, 'claude'); activity.output('\x1b]0;✳ Claude Code\x07'); await read();
  const row = (minute: number, value: object) => JSON.stringify({ timestamp: new Date(Date.now() + minute * 60_000).toISOString(), ...value }) + '\n';
  const request = row(1, { type: 'user', uuid: 'request', message: { role: 'user', content: 'long task' } });
  const call = row(2, { type: 'assistant', uuid: 'call', parentUuid: 'request', message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'tool', name: 'Bash', input: {} }] } });
  const result = row(4, { type: 'user', uuid: 'result', parentUuid: 'call', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool', content: 'done' }] } });
  activity.input('long task\r'); appendFileSync(path, request + call); await read(); assert.equal(activity.working, true);
  const copy = join(root, 'copy.jsonl'), readCopy = () => activity.read(root, copy, () => true);
  writeFileSync(copy, '{}\n' + request + call); activity.follow(copy, Date.now() + 3 * 60_000, true); await readCopy();
  assert.equal(activity.working, true); assert.equal(activity.safe, false);
  appendFileSync(copy, result + row(5, { type: 'assistant', uuid: 'end', parentUuid: 'result', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }] } })); await readCopy();
  assert.equal(activity.working, false); assert.equal(activity.safe, true);
});
test('Claude confirms a request entered over several lines', async t => {
  for (const [keys, recorded] of [[['one', '\n', 'two'], 'one\ntwo'], [['one', '\x1b\r', 'two'], 'one\ntwo'], [['one\\', '\r', 'two '], 'one\ntwo'], [['one', '\x1b[Z', ' two'], 'one two']] as const) {
    const { activity, read, request, reply } = await claudeWork(t);
    for (const key of keys) activity.input(key);
    assert.equal(activity.inputState, 'draft', JSON.stringify(keys));
    activity.input('\r'); await read(); assert.equal(activity.safe, false);
    request(recorded); reply(); await read(); assert.equal(activity.safe, true, JSON.stringify(keys));
  }
  const { activity } = await claudeWork(t);
  activity.input('\x1b'); activity.input('\r'); assert.equal(activity.inputState, 'empty', 'Enter pressed after a separate Esc adds no line');
});
test('Claude commands stay protected until the CLI records that they closed or are unknown', async t => {
  for (const name of ['/usage', '/config', '/permissions', '/memory']) {
    const { activity, read, command } = await claudeWork(t);
    activity.input(name); activity.input('\r'); await read(); assert.equal(activity.safe, false, `${name} is open`);
    activity.input('\x1b'); command(name); await read(); assert.equal(activity.safe, true, name);
  }
  for (const input of ['/no-such-command', '/no-such-command with args']) {
    const { activity, read, chained } = await claudeWork(t);
    activity.input(input); activity.input('\r'); await read(); assert.equal(activity.safe, false);
    chained({ type: 'system', subtype: 'informational', content: 'Unknown command: /another' }); await read(); assert.equal(activity.safe, false);
    chained({ type: 'system', subtype: 'informational', content: 'Unknown command: /no-such-command' }); await read(); assert.equal(activity.safe, true, input);
  }
  const { activity, read, title, request, reply, queue, command } = await claudeWork(t);
  activity.input('slow\r'); title('◐'); request('slow'); await read();
  activity.input('waiting question\r'); queue('enqueue'); activity.input('/usage\r'); activity.input('\x1b'); command('/usage');
  reply(); title('✳'); await read(); assert.equal(activity.safe, false, 'a command cannot confirm the question queued before it');
  queue('dequeue'); request('waiting question', 'queued'); reply(); await read(); assert.equal(activity.safe, true);
});
test('Claude confirms a request delivered to a running tool only when its own row arrives', async t => {
  const { path, activity, read, title, request, reply, queue, call, started, result, chained } = await claudeWork(t);
  const delivered = (prompt: string) => chained({ type: 'attachment', attachment: { type: 'queued_command', prompt, commandMode: 'prompt' } });
  activity.input('use a tool\r'); title('◐'); request('use a tool'); started('tool'); call('tool'); await read();
  for (const text of ['steer', 'steer', 'steer two ']) { activity.input(text + '\r'); queue('enqueue'); }
  for (let n = 0; n < 3; n++) queue('remove');
  result('tool'); delivered('steer'); await read();
  appendFileSync(path, readFileSync(path, 'utf8').trim().split('\n').at(-1) + '\n');
  reply(); title('✳'); await read(); assert.equal(activity.safe, false, 'one recorded row confirms one of two equal requests');
  delivered('steer'); await read(); assert.equal(activity.safe, false);
  delivered('steer two'); await read(); assert.equal(activity.safe, true);
});
test('the next request sent from an emptied editor settles unknown input, whatever is typed during the reply', async t => {
  for (const provider of ['codex', 'claude'] as const) for (const [name, unknown, recorded, afterOne] of [
    ['nothing was in the editor', ['\x1b[B'], 'question', true], ['an earlier request was cleared', ['\x1b[A', '\x1b[B', '\x15'], 'question', true],
    ['a draft was still there', ['\x1b[A', '\x1b[B'], 'earlierquestion', false], ['an earlier request was sent', ['\x1b[A'], 'earlier', false],
  ] as const) {
    const claude = provider === 'claude' ? await claudeWork(t) : undefined, codex = claude ? undefined : setup(t), { activity, read } = (claude ?? codex)!;
    if (codex) { activity.output('\x1b]0;Ready\x07'); await read(); }
    let count = 0;
    const ask = async (text: string, row = text) => {
      const id = `${++count}`; activity.input(text); activity.input('\r');
      if (claude) { claude.title('◐'); claude.request(row); } else { activity.output('\x1b]0;Working\x07'); codex!.event('task_started', id); codex!.message(row, id); }
      await read(); assert.equal(activity.safe, false); activity.input('ahead'); activity.input('\x7f'.repeat(5));
      if (claude) { claude.reply(); claude.title('✳'); } else { codex!.event('task_complete', id); activity.output('\x1b]0;Ready\x07'); }
      await read();
    };
    for (const key of unknown) activity.input(key);
    await ask(recorded === 'earlier' ? '' : 'question', recorded); assert.equal(activity.safe, afterOne, `${provider} ${name}`);
    await ask('next question'); assert.equal(activity.safe, true, `${provider} ${name}, then another request`);
  }
});
test('a Codex request sent during a reply does not settle the one before it', async t => {
  const { activity, read, event, message } = setup(t); activity.output('\x1b]0;Ready\x07'); await read();
  activity.input('\x1b[A'); activity.input('\r'); activity.output('\x1b]0;Working\x07'); activity.input('next'); activity.input('\r');
  event('task_started', 'one'); message('next', 'one'); event('task_complete', 'one'); activity.output('\x1b]0;Ready\x07'); await read();
  assert.equal(activity.safe, false, 'the recorded request may be the earlier one');
});
test('a later Claude request settles unrecognized input only when the CLI took it directly', async t => {
  for (const mode of ['typed', 'queued', 'waiting', 'earlier', 'other']) {
    const { activity, read, title, request, reply, queue, chained, at } = await claudeWork(t);
    activity.input('\x1b[A'); activity.input('\r'); activity.input('mistaken\r');
    if (mode === 'waiting') queue('enqueue');
    const before = at(-50);
    activity.input('next question\r'); title('◐');
    if (mode === 'earlier') chained({ type: 'user', timestamp: before, turnOrigin: 'human', promptSource: 'typed', message: { content: 'next question' } });
    else request(mode === 'other' ? 'another question' : 'next question', mode === 'queued' ? 'queued' : 'typed');
    reply(); title('✳'); await read(); assert.equal(activity.safe, mode === 'typed', mode);
  }
  const { activity, read, title, request, reply } = await claudeWork(t);
  activity.input('\x1b[A'); activity.input('\r'); activity.input('again\r'); activity.input('again\r'); title('◐');
  request('again'); reply(); title('✳'); await read(); assert.equal(activity.safe, false, 'the second equal request is not recorded');
  request('again'); reply(); await read(); assert.equal(activity.safe, true);
});
test('a Claude request interrupted before its reply ends with the next one taken directly', async t => {
  for (const mode of ['typed', 'queued']) {
    const { activity, read, title, chained, request, reply } = await claudeWork(t);
    activity.input('\x1b[A'); activity.input('\r'); title('◐'); activity.input('1'); request('recalled'); activity.input('\x1b'); title('✳'); await read();
    assert.equal(activity.working, true, 'nothing recorded that it ended');
    activity.input('\x7f'); activity.input('\x15'); activity.input('next question\r'); activity.input('last question\r'); title('◐');
    chained({ type: 'user', parentUuid: null, turnOrigin: 'human', promptSource: mode, message: { content: 'next question' } }); reply(); title('✳'); await read(); assert.equal(activity.working, mode !== 'typed', mode);
    assert.equal(activity.safe, false, 'the last question is not recorded');
  }
});
test('a Claude command recorded late does not settle what was sent after it', async t => {
  for (const keys of [['question', '\r'], ['\x1b[A', '\r'], ['1']]) {
    const { activity, read, command } = await claudeWork(t);
    activity.input('/context\r'); for (const key of keys) activity.input(key);
    command('/context'); await read(); assert.equal(activity.safe, false, JSON.stringify(keys));
  }
});
test('answering a Claude question is not a draft, before or after the wait is noticed', async t => {
  for (const noticed of [false, true]) for (const answer of [['1'], ['3'], ['\r'], ['\x1b[B', '\r'], ['1', '2', '\r'], ['\x1b[O', '\x1b[I', '1'], ['1', 'typed ahead', '\x7f'.repeat(11)]]) {
    const { activity, read, title, request, reply, call, started, result, ask } = await claudeWork(t), label = JSON.stringify({ noticed, answer });
    activity.output('\x1b[?1004h'); activity.input('go\r'); title('◐'); request('go'); call('tool'); title('✳'); await read();
    if (noticed) { await delay(1100); await read(); }
    assert.equal(activity.waiting, noticed, label);
    for (const key of answer) { activity.input(key); if (key === answer.filter(item => /^[\d\r]$/.test(item)).at(-1)) started('tool'); }
    title('◐'); result('tool'); reply(); title('✳'); await read();
    assert.equal(activity.safe, true, label);
    await ask('next question'); assert.equal(activity.safe, true, label);
  }
  for (const next of [['\r'], ['next question', '\r'], ['2']]) {
    const { activity, read, title, request, reply, queue, call, started, result, chained } = await claudeWork(t), label = JSON.stringify(next);
    activity.input('go\r'); title('◐'); request('go'); call('one'); call('two'); title('✳'); await read();
    activity.input('1'); started('one'); await delay(20);
    for (const key of next) activity.input(key);
    if (next[0] === '2') started('two'); else if (next.length > 1) queue('enqueue');
    await read(); if (next.length > 1) { assert.equal(activity.busy, true); title('◐'); await delay(600); }
    result('one'); result('two');
    if (next.length > 1) { reply(); title('✳'); await read(); assert.equal(activity.safe, false, `${label} is not recorded`); queue('remove'); chained({ type: 'attachment', attachment: { type: 'queued_command', prompt: 'next question' } }); }
    reply(); title('✳'); await read(); assert.equal(activity.safe, true, label);
  }
  const { activity, read, title, request, reply, call, result } = await claudeWork(t);
  activity.input('go\r'); title('◐'); request('go'); call('one', 'AskUserQuestion'); title('✳'); await read();
  activity.input('2'); result('one'); reply(); await read(); assert.equal(activity.safe, true, 'a question tool records only its result');
});
test('keys that did not answer the Claude question still protect the input', async t => {
  const open = async () => {
    const work = await claudeWork(t);
    work.activity.input('go\r'); work.title('◐'); work.request('go'); work.call('tool'); work.title('✳'); await work.read();
    return { ...work, async finish() { work.title('◐'); work.result('tool'); work.reply(); work.title('✳'); await work.read(); return work.activity.inputState; } };
  };
  // With a draft in the editor the CLI keeps typing there and only Esc reaches the question.
  let work = await open(); work.activity.input('draft'); work.activity.input('1'); work.started('tool');
  assert.equal(await work.finish(), 'draft', 'the number was added to the draft');
  work = await open(); work.activity.input('draft'); work.activity.input('\x1b'); work.result('tool');
  work.chained({ type: 'user', message: { content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] } }); await work.read();
  assert.equal(work.activity.inputState, 'draft', 'the draft survives a refusal'); assert.equal(work.activity.safe, false);
  work = await open(); work.activity.input('1'); work.started('tool'); work.activity.input('new draft');
  assert.equal(await work.finish(), 'draft', 'text typed after the answer stays'); work.activity.input('\x7f'.repeat(9)); assert.equal(work.activity.safe, true);
  work = await open(); work.activity.input('1'); await delay(600);
  assert.equal(await work.finish(), 'draft', 'the outcome came too late to belong to the number');
  work = await open(); work.activity.input('queued question'); work.activity.input('\r'); work.queue('enqueue'); work.started('tool');
  await work.finish(); assert.equal(work.activity.safe, false, 'the queued question is not recorded');
  work.queue('dequeue'); work.request('queued question', 'queued'); work.reply(); await work.read(); assert.equal(work.activity.safe, true);
  work = await open(); work.activity.input('draft\\'); work.activity.input('\r'); work.started('tool');
  assert.equal(await work.finish(), 'draft', 'Enter after a backslash adds a line to the draft');
  // A tool that needs no approval starts before its call is recorded.
  const { activity, read, title, request, reply, call, started, result } = await claudeWork(t);
  activity.input('go\r'); title('◐'); request('go'); await read(); title('✳'); activity.input('1'); started('tool'); call('tool'); await read();
  title('◐'); result('tool'); reply(); title('✳'); await read(); assert.equal(activity.inputState, 'draft');
});
test('line editing keys leave the other lines of a draft and never report a wrapped one as empty', async t => {
  for (const provider of ['codex', 'claude'] as const) {
    const long = pasted(provider === 'codex' ? `${'z'.repeat(1000)}\nlast` : 'one\ntwo\nthree\nfour');
    const start = async (columns = 120) => { const work = setup(t, provider); work.activity.columns = columns; work.activity.output('\x1b]0;Ready\x07'); await work.read(); return work.activity; };
    // One key press per step, and whether the editor is empty after it.
    for (const steps of [
      [[pasted('one\ntwo'), false], ['\x15', false], ['\x15', false], ['\x15', true]],
      [[pasted('one\r\ntwo'), false], ['\x15', false], ['\x15', false], ['\x15', true]],
      [[pasted('one\ntwo'), false], ['\x01', false], ['\x0b', false], ['\x7f', false], ['\x15', true]],
      [[pasted('one\ntwo'), false], ['\x1b[H', false], ['\x0b', false], ['\x0b', false], ['\x15', false], ['\x15', true]],
      [[pasted('one\ntwo'), false], ['\x17', false], ['\x17', true]],
      [['가'.repeat(56), false], ['\x15', true]],
      // Both CLIs show a long paste as one label that their keys treat as a single character.
      [[long, false], ['\x15', true]],
      [[long, false], ['\x7f', true]],
      [[long, false], ['\x1b[D', false], ['\x15', false], ['\x0b', true]],
      [[long, false], ['\x01', false], ['\x1b[3~', true]],
      [['ab ', false], [long, false], ['cd', false], ['\x17', false], ['\x17', true]],
      [['ab ', false], [long, false], [' cd', false], ['\x15', true]],
      [[long, false], ['\x1b[D', false], ['Q', false], ['\x0b', false], ['\x7f', true]],
      [[pasted('one\ntwo'), false], [long, false], ['\x15', false], ['\x15', false], ['\x15', true]],
    ] as const) {
      const activity = await start(), done: string[] = [];
      for (const [key, empty] of steps) { activity.input(key); done.push(key); assert.equal(activity.safe, empty, `${provider} ${JSON.stringify(done)}`); }
    }
    // Claude clears one row of a wrapped line.
    for (const [draft, columns, wraps] of [['가'.repeat(60), 120, true], ['word '.repeat(20), 80, true], ['word '.repeat(20), 120, false], [pasted('x'.repeat(10_000)), 80, false]] as const) for (const key of ['\x15', '\x01\x0b']) {
      const activity = await start(columns); activity.input(draft); for (const part of key) activity.input(part);
      assert.equal(activity.inputState, wraps && provider === 'claude' ? 'unknown' : 'empty', `${provider} ${columns} ${JSON.stringify(key)}`);
      if (activity.inputState === 'unknown') { activity.input('\x03'); assert.equal(activity.safe, true, 'Ctrl+C clears the whole editor'); }
    }
    let activity = await start(); for (const key of [pasted('one\ntwo'), '\x01', '\x01', '\x0b', '\x0b', '\x0b']) activity.input(key);
    assert.equal(activity.inputState, provider === 'codex' ? 'empty' : 'draft', 'only Codex goes on to the line before');
    activity = await start(); activity.input(provider === 'codex' ? pasted(`${'z'.repeat(990)}\nlast`) : pasted('one\ntwo\nthree')); activity.input('\x15');
    assert.equal(activity.inputState, 'draft', 'a paste below the limit keeps its lines');
  }
});
test('Ctrl+C clears a draft only while the CLI is idle and its editor is known', async t => {
  const { activity, read, title, request } = await claudeWork(t);
  activity.input(pasted('one\ntwo')); activity.input('\x03'); assert.equal(activity.safe, true);
  activity.input('\x03'); assert.equal(activity.safe, true, 'an empty editor stays empty');
  activity.input('\x12'); activity.input('\x03'); assert.equal(activity.inputState, 'unknown', 'a recalled request may still be open in a search');
  activity.input('\r'); activity.input('question'); activity.input('\r'); title('◐'); request('question'); await read();
  activity.input('typed ahead'); activity.input('\x03'); assert.equal(activity.inputState, 'unknown', 'the key may have interrupted the request instead');
});
// What each key does to an empty editor follows Claude Code 2.1.354 and Codex 0.179.0 against a local server.
test('keys that leave an empty editor empty do not block a switch', async t => {
  const codex = setup(t); codex.activity.output('\x1b]0;Ready\x07'); await codex.read(); const claude = await claudeWork(t);
  for (const [activity, keys] of [[codex.activity, ['\t', '\x1b[Z']], [claude.activity, ['\x1b[Z', '\x03']]] as const)
    for (const key of keys) { activity.input(key); assert.equal(activity.safe, true, `${activity.provider} ${JSON.stringify(key)}`); }
  for (const { activity } of [codex, claude]) for (const key of ['\t', '\x1b[Z']) {
    activity.input('draft'); activity.input(key); assert.equal(activity.safe, false, `${activity.provider} draft ${JSON.stringify(key)}`);
    activity.input('\x7f'.repeat(4)); assert.equal(activity.safe, false, `${activity.provider} rest of the draft ${JSON.stringify(key)}`);
    activity.input('\r');
    if (activity === claude.activity) { claude.title('◐'); claude.request('d'); claude.reply(); claude.title('✳'); await claude.read(); }
    else { const id = `draft-${key.length}`; codex.event('task_started', id); codex.message('d', id); codex.event('task_complete', id); await codex.read(); }
    assert.equal(activity.safe, true);
  }
});
test('a menu that may be open keeps blocking a switch after Tab, Shift+Tab or Ctrl+C', async t => {
  for (const key of ['\t', '\x1b[Z', '\x03']) for (const [name, keys] of [['status', ['/status', '\r']], ['earlier requests', ['\x1b', '\x1b']]] as const) {
    const { activity, read } = setup(t); activity.output('\x1b]0;Ready\x07'); await read();
    for (const each of keys) activity.input(each);
    if (name === 'status') activity.output('Session status');
    activity.input(key); assert.equal(activity.safe, false, `${name} ${JSON.stringify(key)}`);
    if (name === 'status' && key !== '\x03') { activity.input('\x1b'); activity.output('\x1b[?25h\x1b[?2026l'); assert.equal(activity.safe, true, 'closed'); }
  }
});
test('a Codex request that its conversation file never receives points to another file of the same conversation', async t => {
  const { activity, read, event, message } = setup(t), id = '01a29e5c-1ed2-7163-bc57-543b73eb464c';
  const title = (state: string) => activity.output(`\x1b]0;${state} | ${id.slice(0, 29)}...\x07`);
  title('Ready'); await read(); assert.equal(activity.movedThread(id), undefined);
  activity.input('first'); activity.input('\r'); title('Working'); event('task_started', 'one'); message('first', 'one'); await read();
  assert.equal(activity.movedThread(id), undefined, 'the file has the request');
  activity.input('steer'); activity.input('\r'); message('steer', 'one'); event('task_complete', 'one'); title('Ready'); await read();
  assert.equal(activity.busy, true); assert.equal(activity.movedThread(id), undefined, 'the file grew after the request');
  const sent = Date.now(); activity.input('second'); activity.input('\r'); title('Working'); await read();
  const moved = activity.movedThread(id); assert.ok(moved && id.startsWith(moved.nativeId)); assert.ok(moved.at >= sent - 5 && moved.at <= Date.now()); assert.ok(Number.isInteger(moved.at), 'the work history saves whole milliseconds');
  assert.equal(activity.movedThread(id), undefined, 'checked once for each title'); title('Ready'); assert.ok(activity.movedThread(id));
  assert.ok(activity.movedThread(id, true), 'the last check of an ended CLI');
});
test('an earlier request that Claude puts back from its list blocks a switch until the next request', async t => {
  for (const move of ['\x1b[H', '\x1b[A', '\x1b[D', '\x01']) {
    const { activity, title, request, reply, read } = await claudeWork(t), name = JSON.stringify(move);
    for (const key of ['\x1b', '\x1b', move, '\r', '\r']) activity.input(key);
    await read(); assert.equal(activity.safe, false, name);
    const ask = async (text: string, row = text) => { activity.input(text); activity.input('\r'); title('◐'); request(row); reply(); title('✳'); await read(); };
    await ask(' and more', 'earlier and more'); assert.equal(activity.safe, false, `${name} sent with the draft`);
    await ask('question'); assert.equal(activity.safe, true, name);
  }
});
test('Esc blocks a switch only while it may start another key or act on something', async t => {
  const codex = setup(t); codex.activity.output('\x1b]0;Ready\x07'); await codex.read(); const claude = await claudeWork(t);
  for (const { activity } of [codex, claude]) {
    activity.input('\x1b'); assert.equal(activity.safe, false, 'the rest of a key may follow'); await delay(600); assert.equal(activity.safe, true, activity.provider);
    activity.input('\x1b'); await delay(600); assert.equal(activity.safe, false, 'a second Esc opens the list of earlier requests');
  }
  const { activity, title, request, reply, read } = await claudeWork(t);
  activity.input('draft'); activity.input('\x1b'); await delay(600); assert.equal(activity.safe, false); activity.input('\r');
  title('◐'); request('draft'); activity.input('\x1b'); reply(); title('✳'); await read(); await delay(600); assert.equal(activity.safe, false, 'the key may have stopped a request');
});
test('a key that may put text into an empty editor blocks a switch until Ctrl+C clears it', async t => {
  for (const provider of ['codex', 'claude'] as const) for (const keys of [['\x1b[A'], ['\x1bOA', '\x1b[A'], ...provider === 'claude' ? [['\t'], ['\x1b[C'], ['\x1bOC'], ['\t', '\t']] : []]) {
    const work = provider === 'claude' ? await claudeWork(t) : setup(t), { activity } = work;
    if (provider === 'codex') { activity.output('\x1b]0;Ready\x07'); await work.read(); }
    for (const key of keys) activity.input(key);
    const name = `${provider} ${JSON.stringify(keys)}`;
    assert.equal(activity.safe, false, name); assert.equal(activity.clearable, true, name);
    activity.input('\x7f'); activity.input('\x15'); assert.equal(activity.safe, false, `${name} may hold several lines`);
    activity.input('x'); assert.equal(activity.clearable, true, name); activity.input('\x03'); assert.equal(activity.safe, true, name);
  }
  // ↓ can move the keys to the list of background commands, where Ctrl+C leaves the draft in the editor.
  // Option and a letter can open a menu, and there the key only closes the menu.
  for (const keys of [['\x1b[A', '\x1bp'], ['\x1b[A', '\x1b', 'x'], ['\x1b[B'], ['draft', '\x1b[B'], ['\x1b[A', 'x', '\x1b[B'], ['draft', '\x1b[A'], ['draft', '\t']]) {
    const { activity } = await claudeWork(t); for (const key of keys) activity.input(key);
    assert.equal(activity.clearable, false, JSON.stringify(keys)); activity.input('\x03'); assert.equal(activity.safe, false, JSON.stringify(keys));
  }
  // In a question → moves between the answers.
  const { activity, title, request, reply, call, result, read } = await claudeWork(t);
  activity.input('go'); activity.input('\r'); title('◐'); request('go'); call('ask', 'AskUserQuestion'); title('✳'); await read();
  activity.input('\x1b[C'); activity.input('1'); result('ask'); reply(); await read(); assert.equal(activity.safe, true);
});
test('a draft that Claude sets aside with Ctrl+S blocks switching until it is sent or cleared', async t => {
  type Work = Awaited<ReturnType<typeof claudeWork>>;
  const flows: Record<string, (work: Work) => Promise<unknown>> = {
    'returned by a request, then sent': async ({ activity, ask }) => { activity.input('\x13'); await ask('question'); held(activity); await ask('', 'draft'); },
    'returned by a request, then cleared': async ({ activity, ask }) => { activity.input('\x13'); await ask('question'); held(activity); activity.input('\x15'); },
    'returned at the end of the line': async ({ activity, ask }) => { activity.input('\x01'); activity.input('\x13'); await ask('question'); held(activity); activity.input('\x7f'.repeat(5)); },
    'returned by the key at the same place': async ({ activity }) => { activity.input('\x1b[D'); activity.input('\x13'); held(activity); activity.input('\x13'); held(activity); activity.input('\x15'); held(activity); activity.input('\x05'); activity.input('\x7f'); },
    'replaced by another draft': async ({ activity }) => { activity.input('\x13'); activity.input('other'); activity.input('\x13'); held(activity); activity.input('\x13'); activity.input('\x7f'.repeat(5)); },
    'kept through an empty Enter': async ({ activity, ask }) => { activity.input('\x13'); activity.input('\r'); held(activity); activity.input('  '); activity.input('\r'); held(activity); await ask('question'); held(activity); activity.input('\x15'); },
    'returned over spaces': async ({ activity }) => { activity.input('\x13'); activity.input('  '); activity.input('\x13'); activity.input('\x7f'.repeat(5)); },
    'kept while another draft is cleared': async ({ activity, ask }) => { activity.input('\x13'); activity.input('other'); activity.input('\x03'); held(activity); await ask('question'); held(activity); activity.input('\x15'); },
    'returned by a queued request': async ({ activity, title, request, reply, queue, read }) => {
      activity.input('\x13'); activity.input('slow'); activity.input('\r'); title('◐'); request('slow'); await read(); activity.input('\x13'); activity.input('next'); activity.input('\r'); queue('enqueue');
      held(activity); activity.input('\x15'); reply(); queue('dequeue'); request('next', 'queued'); reply(); title('✳'); await read();
    },
    'returned after a command': async ({ activity, command, read }) => { activity.input('\x13'); activity.input('/compact'); activity.input('\r'); held(activity); command('/compact'); await read(); held(activity); activity.input('\x15'); },
    'sent after a command with a menu': async ({ activity, command, read, ask }) => {
      activity.input('\x13'); activity.input('/model'); activity.input('\r'); activity.input('\x1b[B'); activity.input('\r'); held(activity); command('/model'); await read(); assert.equal(activity.safe, false); await ask('', 'draft');
    },
    'cleared after a command with a menu': async ({ activity, command, read }) => {
      activity.input('\x13'); activity.input('/model'); activity.input('\r'); activity.input('\x1b'); command('/model'); await read(); assert.equal(activity.safe, false); activity.input('\x03');
    },
    'returned by a new conversation': async ({ activity, path, read }) => {
      activity.input('\x13'); activity.input('/clear'); activity.input('\r'); await delay(5); activity.follow(path, Date.now()); await read(); held(activity); activity.input('\x15');
    },
    'set aside to answer an approval': async ({ activity, title, request, reply, call, started, result, read, ask }) => {
      activity.input('\x15'); activity.input('go'); activity.input('\r'); title('◐'); request('go'); call('tool'); title('✳'); await read();
      activity.input('draft'); activity.input('\x13'); activity.input('1'); started('tool'); title('◐'); await read(); held(activity);
      activity.input('\x13'); result('tool'); reply(); title('✳'); await read(); held(activity); await ask('', 'draft');
    },
    'kept while a question takes a written answer': async ({ activity, title, request, reply, call, result, read }) => {
      activity.input('\x15'); activity.input('go'); activity.input('\r'); title('◐'); request('go'); await read(); activity.input('draft'); activity.input('\x13'); call('ask', 'AskUserQuestion'); title('✳'); await read();
      activity.input('green'); activity.input('\r'); result('ask'); reply(); await read(); held(activity); activity.input('\x13'); held(activity); activity.input('\x15');
    },
  };
  const held = (activity: SessionActivity) => { assert.equal(activity.inputState, 'draft'); assert.equal(activity.safe, false); };
  for (const [name, flow] of Object.entries(flows)) {
    const work = await claudeWork(t); work.activity.input('draft');
    try { await flow(work); } catch (error) { throw new Error(name, { cause: error }); }
    await work.read(); assert.equal(work.activity.inputState, 'empty', name); assert.equal(work.activity.safe, true, name);
  }
  // Claude returns a shell command only with the key.
  const { activity, ask } = await claudeWork(t);
  activity.input('!make clean'); activity.input('\x13'); await ask('question'); held(activity); activity.input('\x15'); held(activity); activity.input('\x13'); activity.input('\x15'); assert.equal(activity.safe, true);
  activity.input('\x13'); assert.equal(activity.safe, true, 'nothing to set aside');
});
test('Claude input stays protected when a draft may be aside, until requests show that nothing was left', async t => {
  type Work = Awaited<ReturnType<typeof claudeWork>>;
  // How many exact requests prove that neither the editor nor the place aside holds a draft.
  const flows: Record<string, [number, (work: Work) => Promise<unknown> | void]> = {
    'recalled request set aside': [2, ({ activity }) => { activity.input('\x1b[A'); activity.input('\x13'); activity.input('\r'); }],
    'recalled request sent over a draft aside': [2, ({ activity }) => { activity.input('draft'); activity.input('\x13'); activity.input('\x1b[A'); activity.input('\r'); }],
    'Enter that completed a file name': [2, ({ activity }) => { activity.input('draft'); activity.input('\x13'); activity.input('@fi'); activity.input('\r'); activity.input('\x15'); }],
    'shell mode without a command': [2, ({ activity }) => { activity.input('draft'); activity.input('\x13'); activity.input('!'); activity.input('\r'); }],
    'key pressed while an approval is open': [2, async ({ activity, title, request, reply, call, started, result, read }) => {
      activity.input('go'); activity.input('\r'); title('◐'); request('go'); call('tool'); await read(); activity.input('draft'); activity.input('\x13'); title('✳'); await read();
      activity.input('\x13'); activity.input('\r'); started('tool'); result('tool'); reply(); await read();
    }],
  };
  for (const [name, [requests, flow]] of Object.entries(flows)) {
    const work = await claudeWork(t); await flow(work);
    for (let n = 1; n <= requests; n++) { await work.read(); assert.equal(work.activity.safe, false, `${name} ${n}`); await work.ask(`question ${n}`); }
    assert.equal(work.activity.safe, true, name);
    // A request that carried other text proves nothing.
    const other = await claudeWork(t); await flow(other);
    for (let n = 1; n <= requests; n++) await other.ask(`question ${n}`, `draftquestion ${n}`);
    assert.equal(other.activity.safe, false, name);
  }
});
test('a Claude request that returns to the editor after Esc blocks switching until it is sent or cleared', async t => {
  const interrupted = async (keys: string[], text = 'old question') => {
    const work = await claudeWork(t); work.activity.input(text); work.activity.input('\r'); work.title('◐'); work.request(text.replace(/\x1b\[20[01]~/g, '')); await work.read();
    for (const key of keys) work.activity.input(key);
    work.title('✳'); await delay(1100); await work.read(); assert.equal(work.activity.working, false); return work;
  };
  let work = await interrupted(['\x1b']); assert.equal(work.activity.inputState, 'draft');
  work.activity.input('x'); work.activity.input('\x7f'); assert.equal(work.activity.safe, false, 'the request is still in the editor');
  work.activity.input('\x15'); assert.equal(work.activity.safe, true);
  work = await interrupted(['\x1b'], pasted('old\nquestion')); work.activity.input('\x15'); assert.equal(work.activity.inputState, 'draft', 'the first line is still there');
  work = await interrupted(['\x1b']); await work.ask(' again', 'old question again'); assert.equal(work.activity.safe, true);
  // Keys pressed before the end was noticed may have edited the returned request.
  work = await interrupted(['\x1b', 'x', '\x7f']); assert.equal(work.activity.inputState, 'unknown'); assert.equal(work.activity.safe, false);
  await work.ask('', 'old question'); assert.equal(work.activity.safe, true);
  work = await interrupted(['\x1b', 'x']); work.activity.input('\x03'); assert.equal(work.activity.safe, true);
  // Without Esc nothing returned.
  work = await interrupted(['\x1b[D']); assert.equal(work.activity.safe, true);
});
test('an earlier request that Codex puts back into its editor protects the input', async t => {
  const frame = (activity: SessionActivity, hidden: boolean) => activity.output(`\x1b[?2026h\x1b[?25${hidden ? 'l' : 'h'}\x1b[?2026l`);
  for (const [keys, state] of [[['\x1b[D', '\r'], 'unknown'], [['\r'], 'unknown'], [['h', '\r'], 'unknown'], [['\x1b', '\r'], 'empty']] as const) {
    const { activity, read, event, message } = setup(t); activity.output('\x1b]0;Ready\x07'); await read(); frame(activity, false);
    activity.input('\x1b'); frame(activity, false); activity.input('\x1b'); frame(activity, true);
    for (const key of keys) { activity.input(key); frame(activity, key !== '\x1b' && key !== '\r'); }
    assert.equal(activity.inputState, state, JSON.stringify(keys)); assert.equal(activity.safe, state === 'empty');
    if (state === 'unknown') { activity.input('\x03'); assert.equal(activity.safe, true, 'cleared'); activity.input('\x1b'); frame(activity, false); activity.input('\x1b'); frame(activity, true); activity.input('\r'); frame(activity, false); }
    activity.input(' edited'); activity.input('\r'); event('task_started', 'new'); message(state === 'empty' ? 'edited' : 'earlier edited'); event('task_complete', 'new'); await read();
    assert.equal(activity.safe, true, JSON.stringify(keys));
  }
});
