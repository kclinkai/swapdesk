import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, appendFileSync, renameSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { join } from 'node:path';
import { SessionActivity } from '../electron/session-activity';
import { ActivityJSONL, activityText } from '../electron/session-activity-json';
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
  activity.input('\t'); assert.equal(activity.inputState, 'unknown'); assert.equal(activity.safe, false);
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
  const { activity, read, event, message } = setup(t); activity.output('\x1b]0;Ready\x07'); await read();
  const prefix = 'a'.repeat(10000);
  activity.input('\x1b[200~' + prefix + 'e'); activity.input('\u0301'); activity.input('\x7f');
  activity.input('👨‍'); activity.input('👩‍👧‍👦'); activity.input('\x7f');
  activity.input('🇰'); activity.input('🇷'); activity.input('\x7f');
  activity.input('한😀\x1b[201~\x1b[D글\r');
  event('task_started', 'new'); message(prefix + '한글😀'); event('task_complete', 'new'); await read();
  assert.equal(activity.safe, true);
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
    const first = activityText(bytes.subarray(0, cut)), second = activityText(Buffer.concat([first.tail, bytes.subarray(cut)]));
    assert.equal(second.tail.length, 0);
    const events = [...parser.write(first.text), ...parser.write(second.text)];
    assert.equal(parser.complete, true);
    assert.deepEqual(events, [{ value: { type: 'event_msg', payload: { type: 'task_started', turn_id: '한글😀' } }, end: Buffer.byteLength(source) }]);
  }
  const bomRecord = '\uFEFF{"type":"x\uFEFFy"}\n', split = Buffer.byteLength('\uFEFF{"type":"x'), raw = Buffer.from(bomRecord);
  const bomParser = new ActivityJSONL();
  bomParser.write(activityText(raw.subarray(0, split)).text);
  assert.deepEqual(bomParser.write(activityText(raw.subarray(split)).text), [{ value: { type: 'x\uFEFFy' }, end: raw.length }]);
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
  assert.throws(() => activityText(Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x7d, 0x0a])));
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
