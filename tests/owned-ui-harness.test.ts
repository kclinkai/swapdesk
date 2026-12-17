import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { observeOwnedCommandsInMain } from '../scripts/owned-ui-harness.mjs';

test('owned command observation preserves the IPC caller, cache argument, results and failures', async () => {
  const channel = 'relay:command', receiver = {}, sender = {}, event = { sender };
  const command = { type: 'terminal.install', shell: 'zsh' }, token = 'fixture-session-cache', extra = {};
  const success = { ok: true, value: {} }, rejected = { ok: false, error: { message: 'fixture' } };
  const failure = new Error('fixture rejection');
  const calls: unknown[][] = [];
  function handler(this: unknown, ...args: unknown[]) {
    assert.equal(this, receiver);
    calls.push(args);
    if (calls.length === 3) throw failure;
    return calls.length === 1 ? success : rejected;
  }
  type Handler = (this: unknown, ...args: unknown[]) => unknown;
  const handlers = new Map<string, Handler>([[channel, handler]]);
  const ipcMain = {
    _invokeHandlers: handlers,
    removeHandler: (key: string) => handlers.delete(key),
    handle: (key: string, fn: Handler) => handlers.set(key, fn),
  };
  const context = { ipcMain, process: { env: { SWAPDESK_TEST_ROOT: '/fixture' } }, performance };
  // Electron evaluates the observer in the main process, with no module closure.
  runInNewContext('(' + observeOwnedCommandsInMain.toString() + ')({ ipcMain })', context);
  const observed = handlers.get(channel)!;
  assert.notEqual(observed, handler);
  assert.equal(await observed.call(receiver, event, command, token, extra), success);
  assert.equal(await observed.call(receiver, event, command), rejected);
  await assert.rejects(async () => observed.call(receiver, event, command, token), error => error === failure);
  assert.deepEqual(calls.map(args => args.length), [4, 2, 3]);
  for (const args of calls) {
    assert.equal(args[0], event);
    assert.equal(args[1], command);
    if (args.length > 2) assert.equal(args[2], token);
  }
  assert.equal(calls[0][3], extra);
  const records = runInNewContext('__swapdeskOwnedCommands', context);
  assert.equal(records.length, 3);
  assert.equal(records.every((record: { settled: boolean }) => record.settled), true);
  assert.equal(records[0].status, 'fulfilled');
  assert.equal(records[1].message, rejected.error.message);
  assert.equal(records[2].message, failure.message);
});
