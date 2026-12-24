import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ClaudeJsonlScanner } from '../electron/claude-jsonl';
import { CodexJsonlScanner } from '../electron/codex-jsonl';

const id = '01234567-89ab-4cde-8fab-0123456789ab';
const timestamp = '2026-12-12T00:00:00.000Z';

test('streamed JSONL retains escaped metadata across every split within UTF-8 and JSON escapes', () => {
  const bytes = Buffer.from(String.raw`{"ty\u0070e":"us\u0065r","session\u0049d":"${id}","payload":{"cwd":"한😀\"\\\/\uD83D\uDE00"}}` + '\n');
  for (let cut = 0; cut <= bytes.length; cut++) {
    const codex = new CodexJsonlScanner(), claude = new ClaudeJsonlScanner(id);
    for (const scanner of [codex, claude]) {
      scanner.push(bytes.subarray(0, cut)); scanner.push(bytes.subarray(cut)); scanner.finish();
    }
    assert.deepEqual(codex.firstRow, { type: 'user', payload: { cwd: '한😀"\\/😀' } });
  }
});

test('Codex keeps only its bounded initial metadata and the latest conversation timestamp', () => {
  for (const count of [4096, 4097]) {
    const scanner = new CodexJsonlScanner();
    const row = `{"type":"session_meta","payload":{"id":"${id}","cwd":"${'\\u0061'.repeat(count)}"}}\n`;
    const bytes = Buffer.from(row);
    for (let i = 0; i < bytes.length; i += 67) scanner.push(bytes.subarray(i, i + 67));
    scanner.push(Buffer.from(JSON.stringify({ type: 'event_msg', timestamp, payload: { type: 'user_message', id: 'later', cwd: 'other' } }) + '\n'));
    scanner.finish();
    assert.deepEqual(scanner.firstRow, { type: 'session_meta', payload: { id, cwd: count === 4096 ? 'a'.repeat(count) : '\u0000' } });
    assert.equal(scanner.timestamp, timestamp);
  }
});

test('Codex age checks retain precise out-of-order events with compact and split payloads', () => {
  const event = JSON.stringify({ timestamp: '2026-12-12T09:00:00.000000001+09:00', type: 'event_msg',
    payload: { message: '한😀"\\\n', items: [false, null, { n: 1 }] } }) + '\n';
  const earlier = JSON.stringify({ timestamp, type: 'response_item', payload: { braces: '[{'.repeat(40) } }) + '\n';
  const bytes = Buffer.from(earlier + event + earlier);
  for (let split = 0; split <= bytes.length; split++) {
    const scanner = new CodexJsonlScanner('age');
    scanner.push(bytes.subarray(0, split)); scanner.push(bytes.subarray(split)); scanner.finish();
    assert.equal(scanner.latestEventAt, Date.parse(timestamp) + 1);
  }
});

test('Codex age checks keep root uniqueness, depth and string validation around a compact payload', () => {
  const prefix = '{"timestamp":"' + timestamp + '","type":"event_msg","payload":';
  const scan = (tail: string) => {
    const scanner = new CodexJsonlScanner('age');
    scanner.push(Buffer.from(prefix + tail + '}\n')); scanner.finish();
    return scanner.latestEventAt;
  };
  const nested = (depth: number) => '{"items":' + '['.repeat(depth) + ']'.repeat(depth) + '}';
  assert.equal(scan(nested(62)), Date.parse(timestamp));
  assert.equal(scan('{},"extra":{}'), Date.parse(timestamp));
  for (const tail of [nested(63), '{},"payload":{}', '{},"ty\\u0070e":"x","extra":{}', '{"text":"\\u12g4"}', '{"n":01}']) {
    assert.throws(() => scan(tail), /형식/);
  }
  const broken = Buffer.concat([Buffer.from(prefix + '{"text":"'), Buffer.from([0xc3]), Buffer.from('"}}\n')]);
  assert.throws(() => new CodexJsonlScanner('age').push(broken), /형식/);
});

test('ignored tool output remains fully validated through long runs and incomplete escapes', () => {
  const prefix = Buffer.from('{"type":"user","sessionId":"' + id + '","content":"' + 'x'.repeat(128 * 1024) + '\\');
  const suffix = Buffer.from('"}\n');
  const scan = (scanner: ClaudeJsonlScanner | CodexJsonlScanner, content: string) => {
    scanner.push(prefix);
    for (const c of content) scanner.push(Buffer.from(c));
    scanner.push(suffix);
    scanner.push(Buffer.from(JSON.stringify({ type: 'response_item', timestamp }) + '\n'));
    scanner.finish();
  };
  const codex = new CodexJsonlScanner();
  scan(codex, 'u007F'); assert.equal(codex.timestamp, timestamp);
  scan(new ClaudeJsonlScanner(id), 'u007F');
  for (const content of ['q', 'u12', 'u12z4', 'u007F\u0000', 'n\t', '\\\r']) {
    for (const scanner of [new CodexJsonlScanner(), new ClaudeJsonlScanner(id)]) {
      assert.throws(() => scan(scanner, content), /형식/);
    }
  }
});

test('a row whose writer stopped is skipped at the end of the file and after the CLI continues below it', () => {
  const kept = JSON.stringify({ type: 'response_item', sessionId: id, timestamp }) + '\n', user = JSON.stringify({ type: 'user', sessionId: id }) + '\n';
  const row = Buffer.from(String.raw`{"type":"response_item","sessionId":"${id}","n":[-1.5e+3,true,{}],"payload":{"text":"한😀\"\uD83D\uDE00"}}`);
  const read = (scanner: CodexJsonlScanner | ClaudeJsonlScanner, bytes: Buffer, split: number) => {
    scanner.push(bytes.subarray(0, split)); scanner.push(bytes.subarray(split)); scanner.finish();
  };
  for (let cut = 1; cut < row.length; cut++) for (const rest of ['', '\n' + kept]) {
    const before = Buffer.from(user + kept), bytes = Buffer.concat([before, row.subarray(0, cut), Buffer.from(rest)]);
    for (const split of [0, before.length + cut - 1, before.length + cut]) {
      const codex = new CodexJsonlScanner(); read(codex, bytes, split);
      assert.equal(codex.timestamp, timestamp); assert.deepEqual(codex.firstRow, { type: 'user' });
      read(new ClaudeJsonlScanner(id), bytes, split);
      // Deleting a conversation needs the time of every row in it.
      const dated = bytes.subarray(Buffer.byteLength(user));
      assert.throws(() => read(new CodexJsonlScanner('age'), dated, 0), /형식/);
    }
  }
  for (const invalid of [[0xff], [0x80], [0xe0, 0x80], [0xed, 0xa0]]) for (const rest of ['', '\n' + kept]) {
    const bytes = Buffer.concat([Buffer.from(user + '{"text":"'), Buffer.from(invalid), Buffer.from(rest)]);
    for (const scanner of [new CodexJsonlScanner(), new ClaudeJsonlScanner(id)]) assert.throws(() => read(scanner, bytes, 0), /형식|UTF-8/);
  }
});

test('Codex never takes a row without its end as the first row', () => {
  const scanner = new CodexJsonlScanner(); scanner.push(Buffer.from(`{"type":"session_meta","payload":{"id":"${id}"\n`)); scanner.finish();
  assert.equal(scanner.firstRow, undefined);
});
