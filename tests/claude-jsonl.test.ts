import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ClaudeJsonlScanner } from '../electron/claude-jsonl';

const id = '01234567-89ab-4cde-8fab-0123456789ab';
const conversation = JSON.stringify({ type: 'user', sessionId: id, message: { role: 'user', content: 'owned fixture' } }) + '\n';
const chunkSizes = [1, 2, 3, 7, 64 * 1024];

function scan(bytes: Buffer, chunkSize: number, requireConversation = true) {
  const scanner = new ClaudeJsonlScanner(id, requireConversation);
  for (let start = 0; start < bytes.length; start += chunkSize) scanner.push(bytes.subarray(start, start + chunkSize));
  scanner.finish();
}

function accepts(text: string) {
  for (const size of chunkSizes) assert.doesNotThrow(() => scan(Buffer.from(text), size), `chunk size ${size}: ${text}`);
}

function rejects(bytes: Buffer | string, expected: RegExp) {
  for (const size of chunkSizes) assert.throws(() => scan(typeof bytes === 'string' ? Buffer.from(bytes) : bytes, size), expected, `chunk size ${size}`);
}

test('Claude JSONL validates every JSON value while ignoring nested metadata and preserving unknown records', () => {
  const values = ['null', 'true', 'false', '0', '-0', '123', '-123', '1.25', '1e+12', '-1.25e-12', '1E0', '"한😀\\n\\t\\r\\b\\f\\/\\\\\\"\\uD83D\\uDE00"', '[]', '{}', '[null,true,false,-0,{"sessionId":"other","type":"assistant"}]', '{"nested":{"sessionId":"other","type":"user"}}'];
  for (const value of values) {
    const row = '{"unknown":' + value + ',"extension":{"sessionId":"other","type":"user"}}';
    assert.equal(typeof JSON.parse(row), 'object'); accepts(conversation + row + '\r\n');
  }
  accepts(conversation + '{}\n{"type":null}\n{"type":42}\n');
});

test('Claude JSONL uses final duplicate root metadata values like JSON.parse', () => {
  const valid = [
    '{"type":"system","type":"user","sessionId":"' + id + '"}',
    '{"type":null,"type":"assistant","sessionId":"other","sessionId":"' + id.toUpperCase() + '"}',
    '{"type":{},"type":"user","sessionId":null,"sessionId":"' + id + '"}',
    '{"type":"user","sessionId":{"bad":true},"sessionId":"' + id + '"}',
    '{"ty\\u0070e":"assistant","session\\u0049d":"' + id + '"}',
  ];
  for (const row of valid) {
    const parsed = JSON.parse(row); assert.ok(['user', 'assistant'].includes(parsed.type)); assert.equal(parsed.sessionId.toLowerCase(), id);
    accepts(row + '\n');
  }
  rejects('{"type":"user","type":"system","sessionId":"' + id + '"}\n', /아직 메시지를 보내지 않아/);
  rejects('{"type":"user","type":null,"sessionId":"' + id + '"}\n', /아직 메시지를 보내지 않아/);
  for (const value of ['"other"', 'null', 'false', '123', '[]', '{}']) {
    rejects('{"type":"user","sessionId":"' + id + '","sessionId":' + value + '}\n', /세션 ID/);
  }
});

test('Claude JSONL permits its initial UTF-8 BOM and whitespace-only lines while rejecting BOM inside records', () => {
  accepts('\uFEFF' + conversation);
  accepts('\n \t\r\n\u00a0\uFEFF\v\f\n' + conversation + '\n\t\r\n');
  rejects(' \uFEFF' + conversation, /형식/);
  rejects(conversation + '\uFEFF' + conversation, /형식/);
  rejects(conversation.replace('}\n', '}\uFEFF\n'), /형식/);
  rejects(conversation.replace('{', '{\u00a0'), /형식/);
});

test('Claude JSONL rejects malformed numbers, strings, delimiters and non-object records across chunk boundaries', () => {
  const malformed = ['null', 'true', '[]', '"text"', '{broken}', '{}{}', '{"value":}', '{"value":01}', '{"value":-}', '{"value":.1}', '{"value":1.}', '{"value":1e}', '{"value":1e+}', '{"value":+1}', '{"value":NaN}', '{"value":tru}', '{"value":truefalse}', '{"value":[1,]}', '{"value":{"a":1,}}', '{"value":[1 2]}', '{"value":"\\q"}', '{"value":"\\u12g4"}', '{"value":"\\u123"}', '{"value":"raw\tcontrol"}', '{"value":"raw\rcontrol"}', '{\n"value":true}', '{"value":{]}}'];
  for (const row of malformed) rejects(conversation + row + '\n', /형식/);
});

test('Claude JSONL rejects malformed UTF-8 in ignored content even when sequences span chunks', () => {
  for (const bytes of [[0xff], [0x80], [0xc0, 0xaf], [0xe0, 0x80, 0xaf], [0xed, 0xa0, 0x80], [0xf4, 0x90, 0x80, 0x80], [0xe2, 0x82]]) {
    const input = Buffer.concat([Buffer.from(conversation + '{"content":"'), Buffer.from(bytes), Buffer.from('"}\n')]);
    rejects(input, /UTF-8/);
  }
});

test('Claude JSONL requires a matching conversation record', () => {
  for (const text of ['', '\n \t\r\n', '{}\n', '{"type":"system","sessionId":"' + id + '"}\n']) rejects(text, /아직 메시지를 보내지 않아/);
  for (const text of [conversation.slice(0, -2), conversation.slice(0, -2) + '\n{}\n']) rejects(text, /다 저장되지 않아/);
  rejects('{"type":"user","message":{"sessionId":"' + id + '"}}\n', /해당 세션을 확인하지 못/);
  rejects(conversation + '{"sessionId":"other"}\n', /세션 ID/);
  for (const size of chunkSizes) assert.doesNotThrow(() => scan(Buffer.from('{"type":"system","sessionId":"' + id + '"}\n'), size, false));
});

test('Claude JSONL reads a last row without its newline like any other row', () => {
  for (const text of [conversation.trimEnd(), conversation + ' ', conversation + '{"type":"attachment"}']) accepts(text);
  rejects(conversation + '{"sessionId":"other"}', /세션 ID/);
  for (const tail of ['{broken', '{"type":"attachment"}}', '{"type":"attachment"}{"ty', 'text']) rejects(conversation + tail, /형식/);
});
