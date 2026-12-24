import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import type { Terminal } from '@xterm/xterm';
import { loginLinks } from '../src/login-links';
import { addressInText, terminalLink } from '../src/terminal-links';
import { outputMatches } from '../src/terminal-search';

const { Terminal: XTerm } = createRequire(import.meta.url)('@xterm/xterm') as { Terminal: typeof Terminal };
async function show(output: string, cols = 20) {
  const terminal = new XTerm({ allowProposedApi: true, cols, rows: 6, scrollback: 3000 });
  await new Promise<void>(done => terminal.write(output, done));
  return terminal;
}

test('finding text covers wrapped rows, wide letters and separated Hangul, from the oldest output', async t => {
  // "한글" as macOS file names spell it takes the same four cells.
  const terminal = await show(`Error: one\r\n결제 오류 error\r\n${'x'.repeat(17)}ERROR\r\n${'한글'.normalize('NFD')} file`); t.after(() => terminal.dispose());
  const find = (query: string) => outputMatches(terminal.buffer.active, terminal.cols, query).map(({ row, column, length }) => [row, column, length]);
  assert.deepEqual(find('error'), [[0, 0, 5], [1, 10, 5], [2, 17, 5]]);
  assert.deepEqual(find('오류'), [[1, 5, 4]]);
  assert.deepEqual(find('한글 F'), [[4, 0, 6]]);
  assert.deepEqual(find('none'), []); assert.deepEqual(find(''), []);
});

test('a full scrollback is searched without a noticeable wait', async t => {
  const terminal = await show(Array.from({ length: 4000 }, (_, i) => `${i} ${'결과 result '.repeat(8)}`).join('\r\n'), 120); t.after(() => terminal.dispose());
  assert.equal(outputMatches(terminal.buffer.active, terminal.cols, '3999 ').length, 1);
  const start = performance.now(), { length } = outputMatches(terminal.buffer.active, terminal.cols, 'none of it');
  assert.equal(length, 0); assert.ok(performance.now() - start < 1000);
});

test('an address in a sentence ends where the sentence goes on', () => {
  for (const [text, address] of [
    ['https://example.com/a.', 'https://example.com/a'], ['https://example.com/a),', 'https://example.com/a'],
    ['https://en.wikipedia.org/wiki/Ada_(name)', 'https://en.wikipedia.org/wiki/Ada_(name)'],
    ['https://example.com에서', 'https://example.com'], ['http://localhost:3000/', 'http://localhost:3000/'],
    ['http://localhost:3000에서', 'http://localhost:3000'], ['http://localhost，然后', 'http://localhost'], ['http://dev-box:5173で', 'http://dev-box:5173'],
    ['http://a한글.example/', 'http://a한글.example/'],
    ['https://ko.wikipedia.org/wiki/한국', 'https://ko.wikipedia.org/wiki/한국'], ['https://bücher.example/', 'https://bücher.example/'],
  ]) assert.equal(addressInText(text), address);
});

test('the range of an address leaves out the letters after it', async t => {
  const terminal = await show('see (https://example.com/docs).', 40); t.after(() => terminal.dispose());
  assert.deepEqual(loginLinks(terminal.buffer.active, 1, addressInText).map(({ text, range }) => [text, range.start.x, range.end.x]), [['https://example.com/docs', 6, 29]]);
});

test('only a web address that the output shows opens without a question', () => {
  const link = (address: string, text = address) => { const found = terminalLink(address, text); return found && [found.url, found.shown]; };
  assert.deepEqual(link('https://example.com/docs'), ['https://example.com/docs', true]);
  assert.deepEqual(link('https://example.com'), ['https://example.com/', true]);
  assert.deepEqual(link('https://example.com/', ' https://example.com '), ['https://example.com/', true]);
  for (const [address, text] of [
    ['https://other.test/', 'https://example.com/'], ['https://other.test/', 'documentation'], ['https://example.com/a', 'https://example.com/b'],
    ['https://example.com@other.test/', 'https://example.com@other.test/'], ['https://аpple.com/', 'https://аpple.com/'],
  ]) assert.equal(link(address, text)?.[1], false, address);
  assert.equal(link('https://аpple.com/')?.[0], 'https://xn--pple-43d.com/');
  for (const address of ['file:///etc/passwd', 'javascript:alert(1)', 'vscode://open', 'mailto:a@example.com', 'https://', 'text']) assert.equal(link(address), undefined, address);
});

test('a sign-in address of the CLIs is told apart from other addresses', () => {
  const signIn = (address: string) => terminalLink(address, address)?.signIn;
  for (const address of ['https://claude.ai/oauth/authorize?code=true', 'https://claude.com/cai/oauth/authorize?x=1', 'https://platform.claude.com/oauth/authorize', 'https://console.anthropic.com/login', 'https://auth.openai.com/codex/device', 'https://auth.openai.com/oauth/authorize?x'])
    assert.equal(signIn(address), true, address);
  for (const address of ['https://claude.ai/share/1', 'https://code.claude.com/docs/en/overview', 'https://chatgpt.com/codex', 'https://claude.ai.other.test/oauth/authorize', 'https://other.test/oauth/authorize'])
    assert.equal(signIn(address), false, address);
});
