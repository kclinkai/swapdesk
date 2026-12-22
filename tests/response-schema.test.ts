import { initialAppUpdate } from '../shared/app-updates';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RelayOperationError } from '../shared/operation-error';
import { operationError } from '../electron/operation-error';
import { parseStoredState } from '../electron/state-schema';
import { parseAppEvent, unwrapCommandResult } from '../shared/response-schema';

test('IPC refuses old bare values, missing result bytes and foreign envelope fields', () => {
  for (const value of ['text', { ok: true }, { ok: true, value: 'text', token: 'unexpected' }, { ok: false, error: { code: 'failed', message: 'failure' } }]) {
    assert.throws(() => unwrapCommandResult({ type: 'clipboard.read' }, value), error => error instanceof RelayOperationError && error.code === 'invalid');
  }
  assert.equal(unwrapCommandResult({ type: 'clipboard.read' }, { ok: true, value: 'text' }), 'text');
});
test('operation failure preserves actionable code and retry policy without extra fields', () => {
  const failure = { code: 'uncertain', message: 'Read back before retrying', retryable: false };
  assert.throws(() => unwrapCommandResult({ type: 'snapshot' }, { ok: false, error: failure }), error => {
    assert.ok(error instanceof RelayOperationError);
    assert.deepEqual(operationError(error), failure);
    return true;
  });
  assert.throws(() => parseStoredState({}), error => operationError(error).code === 'storage');
  assert.throws(() => unwrapCommandResult({ type: 'snapshot' }, { ok: false, error: { code: 'made-up', message: 'failure', retryable: true } }), error => error instanceof RelayOperationError && error.code === 'invalid');
});
test('a refused response records the command and field without its value', t => {
  const log = t.mock.method(console, 'error', () => {});
  assert.throws(() => unwrapCommandResult({ type: 'session.buffer', id: 'unused' }, { ok: true, value: { data: 'private output', sequence: 'private sequence' } }), { code: 'invalid' });
  const recorded = log.mock.calls.map(call => call.arguments.join(' ')).join('\n');
  assert.match(recorded, /session\.buffer/); assert.match(recorded, /sequence/);
  assert.doesNotMatch(recorded, /private/);
});
test('bulk refresh accepts earlier reports and restricts skip reasons to skipped accounts', () => {
  const accountId = '6f65b930-2192-4c6d-b988-f8caeb35a99f';
  const read = (row: unknown) => unwrapCommandResult({ type: 'accounts.refresh' }, { ok: true, value: { results: [row] } }).results[0];
  for (const row of [
    { accountId, status: 'success' }, { accountId, status: 'error', error: 'fixture' },
    { accountId, status: 'skipped' }, { accountId, status: 'skipped', error: 'legacy' },
    ...['login', 'unchecked', 'busy', 'unavailable', 'startup'].map(reason => ({ accountId, status: 'skipped', reason })),
  ]) assert.deepEqual(read(row), row);
  for (const row of [
    { status: 'error', reason: 'login' }, { status: 'success', reason: 'busy' },
    { status: 'skipped', reason: 'signed-out' }, { status: 'skipped', reason: null }, { status: 'skipped', foreign: true },
  ]) assert.throws(() => read({ accountId, ...row }), { code: 'invalid' });
});
test('terminal response and events reject invalid ordering or leaked foreign values', () => {
  for (const value of [{ data: 'output', sequence: -1 }, { data: 'output', sequence: 0.5 }, { data: 'output', sequence: 1, credentials: {} }, { data: 'output', sequence: 1, generation: 0 }]) assert.throws(() => unwrapCommandResult({ type: 'session.buffer', id: 'unused' }, { ok: true, value }));
  assert.deepEqual(unwrapCommandResult({ type: 'session.buffer', id: 'unused' }, { ok: true, value: { data: 'output', sequence: 1 } }), { data: 'output', sequence: 1 });
  const running = { data: '\x1b[cX\x1b[5n', sequence: 1, generation: 2, modes: '\x1b[?2004h\x1b[?25l', replyRanges: [[0, 3], [4, 8]] };
  for (const invalid of [{ replyRanges: [[-1, 3]] }, { replyRanges: [[4, 9]] }, { replyRanges: [[0, 4], [3, 8]] },
    { replyRanges: [[4, 8], [0, 3]] }, { replyRanges: [[4, 4]] }, { replyRanges: [[0, 1]] }, { replyRanges: [[0]] },
    { replyRanges: [] }, { generation: undefined }, { modes: 1 }, { modes: '' }, { modes: '\x1b[?25l\x1b[2J' }]) {
    assert.throws(() => unwrapCommandResult({ type: 'session.buffer', id: 'unused' }, { ok: true, value: { ...running, ...invalid } }));
  }
  assert.deepEqual(unwrapCommandResult({ type: 'session.buffer', id: 'unused' }, { ok: true, value: running }), running);
  assert.throws(() => parseAppEvent({ type: 'terminal', id: 'bad', data: 'output', sequence: 1 }));
});
test('window visibility events accept only a boolean and reject foreign fields', () => {
  for (const visible of [true, false]) assert.deepEqual(parseAppEvent({ type: 'visibility', visible }), { type: 'visibility', visible });
  for (const event of [{ type: 'visibility', visible: 'false' }, { type: 'visibility', visible: false, token: 'foreign' }, { type: 'visibility' }]) assert.throws(() => parseAppEvent(event));
});
test('snapshot replies do not accept terminal-shaped or incomplete saved-state values', () => {
  assert.throws(() => unwrapCommandResult({ type: 'snapshot' }, { ok: true, value: { data: 'output', sequence: 1 } }));
  assert.throws(() => parseAppEvent({ type: 'state', snapshot: {} }));
});
test('complete snapshot validates its durable and runtime fields and refuses an unknown runtime key', () => {
  const uuid = '6f65b930-2192-4c6d-b988-f8caeb35a99f';
  const value = { version: 2, accounts: [], sessions: [], active: {}, activities: [], settings: {}, notifications: [], switchOperations: [], recentProjects: [], folderAccounts: [], scheduleUsed: true, appVersion: '0.1.0', updates: initialAppUpdate('0.1.0'), storageCapacity: { bytes: 500, maxBytes: 2097152, reservedBytes: 0, availableBytes: 2096652 }, devices: { configStatus: 'ready', enabled: false, id: uuid, name: 'Local', address: '', port: 4444, addresses: [], listening: false, pairing: null, peers: [], viewers: [], devices: [] }, cli: { claude: { available: false, path: '' }, codex: { available: false, path: '' } }, home: '/owned/home', dataDirectory: '/owned/data', appearance: { mode: 'system', density: 'comfortable', reduceMotion: false, css: '', digest: 'digest' }, terminalIntegration: { installed: false, shells: [], defaultShell: 'zsh', bin: '' }, cliSeparation: { status: 'connected', portableRoots: [], linkedAccounts: 0 }, skillLinks: [], terminalAccessibilitySupported: true, refreshingAccountIds: [] };
  assert.deepEqual(unwrapCommandResult({ type: 'snapshot' }, { ok: true, value }), value);
  const checking = { ...value, skillLinks: [{ accountId: uuid, status: 'conflict', checking: true }] };
  assert.deepEqual(unwrapCommandResult({ type: 'snapshot' }, { ok: true, value: checking }), checking);
  const live = { ...value, terminalGenerations: { [uuid]: 2 } };
  assert.deepEqual(unwrapCommandResult({ type: 'snapshot' }, { ok: true, value: live }), live);
  assert.throws(() => unwrapCommandResult({ type: 'snapshot' }, { ok: true, value: { ...value, terminalGenerations: { [uuid]: 0 } } }));
  const routing = { ...value, terminalIntegration: { ...value.terminalIntegration, routing: 'mixed', routingByProvider: { claude: 'native', codex: 'managed' } } };
  assert.deepEqual(unwrapCommandResult({ type: 'snapshot' }, { ok: true, value: routing }), routing);
  for (const routingByProvider of [{ claude: 'native' }, { claude: 'native', codex: 'unknown' }, { claude: 'native', codex: 'managed', foreign: 'native' }]) {
    assert.throws(() => unwrapCommandResult({ type: 'snapshot' }, { ok: true, value: { ...routing, terminalIntegration: { ...routing.terminalIntegration, routingByProvider } } }));
  }
  assert.throws(() => unwrapCommandResult({ type: 'snapshot' }, { ok: true, value: { ...value, providerToken: 'unexpected' } }));
  assert.throws(() => unwrapCommandResult({ type: 'snapshot' }, { ok: true, value: { ...value, cli: { claude: value.cli.claude } } }));
});
