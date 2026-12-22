import assert from 'node:assert/strict';
import { readdirSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { test } from 'node:test';
import { collectUsage, type UsageSource } from '../electron/usage-collector';
import { UsageLedger, usageKey } from '../electron/usage-ledger';
import { directoryIdentity } from '../electron/file-publication';
import { temporary } from './helpers';
import { currentFiles, profile, restore, storedCases, writeFiles } from './stored-usage';

const everything = { from: 0, to: Number.MAX_SAFE_INTEGER };
function read(path: string) {
  const ledger = new UsageLedger(path);
  try {
    const events = ledger.events(everything);
    return {
      // Files read first give a shared Claude response its conversation, so only Codex rows name one.
      rows: events.map(e => [e.provider === 'codex' ? e.nativeId : '-', e.requestId, e.at, e.model, e.input, e.output].join(' ')).sort(),
      // A Codex copy has another time. Its cumulative totals still identify the request.
      requests: new Set(events.map(e => e.provider === 'codex' ? e.requestId.slice(25) : e.requestId)),
      tokens: events.reduce((sum, e) => sum + e.input + e.output, 0), loss: ledger.metadata('collection-loss'), revision: ledger.revision(),
    };
  } finally { ledger.close(); }
}
function finish(path: string, source: () => UsageSource, round = () => {}) {
  for (let i = 0; i < 30; i++) { const { pending } = collectUsage(path, [source()]); round(); if (!pending) return; }
  assert.fail('collection did not finish');
}
function fresh(root: string, name: string) {
  const value = storedCases[name], directory = join(root, 'profile');
  writeFiles(directory, currentFiles(value));
  new UsageLedger(root).close();
  finish(root, () => ({ id: profile, name: 'Profile', provider: value.provider, root: directoryIdentity(directory) }));
  return read(root);
}
const readable = Object.keys(storedCases).filter(name => !storedCases[name].unverifiable);

for (const name of readable) test(`a ledger from 0.3.31 is corrected: ${name}`, t => {
  const expected = fresh(temporary(t), name), { ledger, source } = restore(temporary(t), name);
  let { rows, loss, requests } = read(ledger);
  assert.notDeepEqual({ rows, loss }, { rows: expected.rows, loss: expected.loss });
  finish(ledger, source, () => {
    const current = read(ledger).requests;
    assert.deepEqual([...requests].filter(request => expected.requests.has(request) && !current.has(request)), []);
    requests = current;
  });
  const corrected = read(ledger);
  assert.deepEqual({ rows: corrected.rows, loss: corrected.loss }, { rows: expected.rows, loss: expected.loss });
  collectUsage(ledger, [source()]);
  assert.equal(read(ledger).revision, corrected.revision);
});

test('a correction that stops after any commit finishes the next time', t => {
  const commit = DatabaseSync.prototype.exec;
  let left = Infinity;
  t.mock.method(DatabaseSync.prototype, 'exec', function (this: DatabaseSync, sql: string) {
    commit.call(this, sql);
    if (sql === 'COMMIT' && --left === 0) throw new Error('stopped');
  });
  for (const name of ['a Claude fork repeats the responses of its source', 'a source read after its Codex forks lacks its own requests', 'a failed first request repeats a request from two forks before']) {
    const expected = fresh(temporary(t), name).rows;
    for (let stop = 1, stopped = true; stopped; stop++) {
      const { ledger, source } = restore(temporary(t), name);
      new UsageLedger(ledger).close();
      stopped = false; left = stop;
      try { finish(ledger, source); } catch (error) { assert.equal((error as Error).message, 'stopped'); stopped = true; }
      left = Infinity;
      finish(ledger, source);
      assert.deepEqual(read(ledger).rows, expected, `${name}, commit ${stop}`);
    }
  }
});

test('requests of a deleted fork stay, and its source gets back its own', t => {
  const name = 'the fork that took the requests of its source was deleted', { ledger, source } = restore(temporary(t), name);
  assert.equal(read(ledger).tokens, 9900);
  finish(ledger, source);
  const { rows, tokens } = read(ledger);
  // 1000, 2000 and 3000 from the source, and 6000 of the fork that no file shows any more.
  assert.equal(tokens, 13200);
  assert.deepEqual(rows.map(row => row.split(' ')[2]).sort(), ['1100', '2000', '5200', '6000']);
});

test('without transcripts only the errors that the stored rows prove are corrected', t => {
  for (const [name, { provider }] of Object.entries(storedCases)) {
    const root = temporary(t), { ledger, source } = restore(root, name), before = read(ledger).rows;
    for (const folder of readdirSync(join(root, 'profile'))) rmSync(join(root, 'profile', folder), { recursive: true });
    finish(ledger, source);
    const { rows } = read(ledger);
    if (provider === 'codex') assert.deepEqual(rows, before, name);
    else assert.deepEqual(rows.map(row => row.split(' ')[1]), [...new Set(before.filter(row => !row.includes('<synthetic>')).map(row => row.split(' ')[1]))], name);
  }
});

test('Claude copies are corrected in small steps and keep the largest counters', t => {
  const ledger = new UsageLedger(temporary(t)), at = 1000;
  try {
    const event = (native: string, request: string, output: number, time = at) => ({ id: usageKey(`claude:${native}:${request}`), origin: ledger.origin, provider: 'claude' as const, nativeId: native, parentNativeId: null, requestId: request, at: time, model: 'claude-opus-5-5', accountId: null, accountName: '계정 미확인',
      projectId: usageKey('project'), project: 'project', workId: null, executionId: null, input: 100, output, cacheRead: 0, cacheWrite: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheWriteUnknown: 0, contextTokens: 100, attribution: 'unknown' as const });
    // Many different responses share one time, and only one of them has copies.
    ledger.localEvents(Array.from({ length: 20 }, (_, i) => event('a', `msg_${i}`, 10)));
    ledger.localEvents([event('b', 'msg_7', 30), event('c', 'msg_7', 20), event('b', 'msg_later', 10, 6000)]);
    ledger.db.exec("DELETE FROM metadata WHERE key='claude-copies'");
    let steps = 0;
    while (ledger.correctClaude(3, 1)) assert.ok(++steps < 50);
    assert.ok(steps > 1);
    const rows = ledger.events(everything);
    assert.deepEqual(rows.filter(row => row.requestId === 'msg_7').map(row => [row.nativeId, row.output]), [['a', 30]]);
    assert.equal(rows.length, 21);
    assert.equal(ledger.correctClaude(3, 1), false);
  } finally { ledger.close(); }
});
