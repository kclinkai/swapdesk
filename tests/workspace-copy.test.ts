import { test } from 'node:test';
import assert from 'node:assert/strict';
import { utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readFileReference } from '../electron/file-publication';
import { describeCopy } from '../electron/workspace-copy';
import { temporary } from './helpers';

const time = '2026-12-22T10:00:00.000Z', edited = new Date('2026-12-23T00:00:00.000Z');
function describe(t: Parameters<typeof temporary>[0], rows: unknown[], transcript = true) {
  const root = temporary(t), path = join(root, 'conversation.jsonl');
  writeFileSync(path, rows.map(row => typeof row === 'string' ? row : JSON.stringify(row)).join('\n') + '\n');
  utimesSync(path, edited, edited);
  return describeCopy(readFileReference(root, path)!, transcript);
}
const event = (type: string, message: string, timestamp = time) => ({ timestamp, type: 'event_msg', payload: { type, message } });
const claude = (type: string, content: unknown, extra = {}) => ({ timestamp: time, type, message: { content }, ...extra });

test('a Codex copy shows its last request and reply and the time of its last record', t => {
  assert.deepEqual(describe(t, [event('user_message', 'first'), event('agent_message', 'done'), event('user_message', 'fix\n the login'), event('agent_message', 'fixed'), { timestamp: '2026-12-22T10:05:00.000Z', type: 'event_msg', payload: { type: 'task_complete' } }]),
    { at: Date.parse('2026-12-22T10:05:00.000Z'), request: 'fix the login', reply: 'fixed' });
  assert.deepEqual(describe(t, [
    { timestamp: time, type: 'event_msg', payload: { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text: 'newer format' }] } } },
    { timestamp: time, type: 'event_msg', payload: { type: 'item_completed', item: { type: 'AgentMessage', content: [{ type: 'Text', text: 'newer reply' }] } } },
  ]), { at: Date.parse(time), request: 'newer format', reply: 'newer reply' });
});

test('a Claude copy skips rows that the user did not write', t => {
  assert.deepEqual(describe(t, [
    claude('user', 'rename the page'), claude('assistant', [{ type: 'thinking', thinking: 'private' }, { type: 'text', text: 'Renamed.' }]),
    claude('assistant', [{ type: 'tool_use', name: 'Bash', input: {} }]), claude('user', [{ type: 'tool_result', content: 'output' }]),
    claude('user', 'reminder', { isMeta: true }), claude('user', 'summary', { isCompactSummary: true }), claude('user', 'agent', { isSidechain: true }),
    claude('user', '<command-name>/model</command-name>'), claude('user', '[Request interrupted by user]'), 'unfinished {',
  ]), { at: Date.parse(time), request: 'rename the page', reply: 'Renamed.' });
});

test('a long copy is read from its end and long or secret text is not returned whole', t => {
  const output = { timestamp: time, type: 'response_item', payload: { type: 'function_call_output', output: 'x'.repeat(400 * 1024) } };
  const view = describe(t, [event('user_message', `use sk-ant-${'a'.repeat(40)} ${'길게 '.repeat(200)}`), event('agent_message', 'reply'), output]);
  assert.equal(view.reply, 'reply');
  assert.match(view.request!, /^use \[숨김\] 길게/); assert.equal(view.request!.length, 160); assert.ok(view.request!.endsWith('…'));
});

test('a copy without readable records and an ordinary file show when they were edited', t => {
  assert.deepEqual(describe(t, ['not json']), { at: edited.getTime() });
  assert.deepEqual(describe(t, [event('user_message', 'request')], false), { at: edited.getTime() });
});
