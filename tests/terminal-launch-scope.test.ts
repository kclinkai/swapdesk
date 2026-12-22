import { ExternalSessions, liveProcessBirths } from '../electron/external-sessions';
import { UsageLedger, usageKey } from '../electron/usage-ledger';
import assert from 'node:assert/strict';
import fs, { readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { ProfileRoots } from '../electron/profile-roots';
import { prepareClaudeResume } from '../electron/claude-resume';
import { dirname, join, resolve } from 'node:path';
import * as pty from 'node-pty';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import { Store } from '../electron/store';
import { TerminalIntegration } from '../electron/terminal-integration';
import { account, temporary } from './helpers';
import { identityCliFixture } from './fixtures/identity-cli';

for (const count of process.env.SWAPDESK_PERFORMANCE_TESTS === '1' ? [1, 10, 50] : [3]) {
  test(`fresh external PTY work prepares only its selected profile among ${count} registrations`, async t => {
    const home = realpathSync(temporary(t)), directory = join(home, '.swapdesk'), store = new Store(directory);
    const accounts = Array.from({ length: count }, (_, index) => account(home, { identity: 'fixture-' + index }));
    if (count === 3) for (const profile of accounts) writeFileSync(join(profile.directory, 'settings.json'), '{"language":"en"}\n');
    const selected = accounts[0], binary = join(home, 'fixture-cli'), calls = join(home, 'fixture-calls'), meter = join(home, 'measure.cjs'), runtime = join(home, 'metered-runtime'), reads = join(home, 'fixture-reads');
    writeFileSync(binary, identityCliFixture(accounts, 'console.log("READY:" + process.env.CLAUDE_CONFIG_DIR);')
      .replace('const fixtureArgs = process.argv.slice(2);', `require('node:fs').appendFileSync(${JSON.stringify(calls)}, 'call\\n');\nconst fixtureArgs = process.argv.slice(2);`), { mode: 0o700 });
    store.commit({ accounts, active: { claude: selected.id }, settings: { ...store.state.settings, claudePath: binary, accountBanner: false, unifiedStatusline: false } });
    writeFileSync(meter, `
      const fs = require('node:fs'), counts = new Map();
      for (const name of ['openSync', 'readFileSync']) {
        const original = fs[name];
        fs[name] = function(path, ...args) {
          if (typeof path === 'string' && path.startsWith(${JSON.stringify(home + '/')}) &&
              (name !== 'openSync' || (typeof args[0] === 'number' ? (args[0] & 3) === 0 : String(args[0]).startsWith('r')))) {
            counts.set(path, (counts.get(path) || 0) + 1);
          }
          return original.call(this, path, ...args);
        };
      }
      require('node:module').syncBuiltinESMExports();
      const flush = () => { fs.appendFileSync(${JSON.stringify(reads)}, JSON.stringify([...counts]) + '\\n'); counts.clear(); };
      process.once('exit', flush);
      const execve = process.execve;
      process.execve = function(...args) { flush(); return execve.apply(this, args); };
    `);
    writeFileSync(runtime, `#!/bin/sh\nexec '${process.execPath}' --require '${meter}' "$@"\n`, { mode: 0o700 });
    const integration = new TerminalIntegration(home, directory, runtime, resolve('dist-electron/launcher.cjs'));
    t.after(() => integration.terminateOwned());
    await integration.install('zsh', { claude: binary }, [], ['claude']);
    const begin = performance.now();
    const child = pty.spawn(join(integration.bin, 'claude'), ['fixture task'], {
      cwd: home, cols: 120, rows: 30,
      env: { HOME: home, PATH: dirname(process.execPath) + ':/bin:/usr/bin', TERM: 'xterm-256color' },
    });
    let output = '';
    child.onData(data => output += data);
    const code = await new Promise<number>((ok, fail) => {
      const timer = setTimeout(() => { child.kill(); fail(new Error('Fixture PTY timed out: ' + output)); }, 90_000);
      child.onExit(event => { clearTimeout(timer); ok(event.exitCode); });
    });
    const elapsed = Math.round(performance.now() - begin);
    assert.equal(code, 0, output);
    assert.ok(output.includes('READY:' + selected.directory), output);
    const events = readFileSync(reads, 'utf8').trim().split('\n').flatMap(line => JSON.parse(line) as [string, number][]);
    const foreign = events.filter(([path]) => accounts.slice(1).some(candidate => path.startsWith(candidate.directory + '/')));
    t.diagnostic(JSON.stringify({ accounts:count, ptyMs:elapsed, temporaryHomeReadCalls:events.reduce((sum, [, value]) => sum + value,0),
      fixtureCliCalls:readFileSync(calls, 'utf8').trim().split('\n').length, otherProfileReadCalls:foreign.reduce((sum,[,value])=>sum+value,0) }));
    assert.deepEqual(foreign, []);
    for (const other of accounts.slice(1)) {
      assert.deepEqual(readdirSync(other.directory), count === 3 ? ['settings.json'] : []);
      if (count === 3) assert.equal(readFileSync(join(other.directory, 'settings.json'), 'utf8'), '{"language":"en"}\n');
    }
  });
}

test('UUID lookup verifies each live profile with one ownership index per synchronous pass', t => {
  const home = realpathSync(temporary(t)), directory = join(home, '.swapdesk');
  fs.mkdirSync(directory);
  const roots = new ProfileRoots(home, directory, resolve('dist-electron/launcher.cjs'));
  const profiles = Array.from({ length: 16 }, (_, index) => account(home, { name: 'Owner-' + index }));
  profiles.map(roots.accessBatch(profiles));
  const registered = new Set(profiles.map(profile => profile.directory));
  const realpath = fs.realpathSync, open = fs.openSync;
  let registryReads = 0, lookups = 0;
  const paths = t.mock.method(fs, 'realpathSync', (...args: any[]) => {
    if (registered.has(args[0])) lookups++;
    return (realpath as any)(...args);
  });
  const files = t.mock.method(fs, 'openSync', (...args: any[]) => {
    if (args[0] === join(directory, 'profile-roots.json')) registryReads++;
    return (open as any)(...args);
  });
  syncBuiltinESMExports();
  try {
    const latest = new ProfileRoots(home, directory, resolve('dist-electron/launcher.cjs'));
    assert.deepEqual(profiles.map(latest.accessBatch(profiles)).map(root => root.path), profiles.map(p => p.directory));
  } finally { paths.mock.restore(); files.mock.restore(); syncBuiltinESMExports(); }
  t.diagnostic(`16 profiles: ${lookups} root lookups, ${registryReads} registry reads`);
  assert.ok(lookups < profiles.length * 12);
  assert.equal(registryReads, 1);
  const moved = profiles.at(-1)!;
  fs.renameSync(moved.directory, moved.directory + '.original');
  fs.symlinkSync(profiles[0].directory, moved.directory);
  assert.throws(() => roots.accessBatch(profiles)(profiles[0]), /다른 계정/);
});

test('Claude UUID lookup reuses unrelated publication receipts and detects an edited receipt', t => {
  const home = realpathSync(temporary(t)), selected = account(home), id = randomUUID();
  const folder = join(selected.directory, 'projects', '-test'), history = join(selected.directory, '.swapdesk-publications');
  fs.mkdirSync(folder, { recursive: true }); fs.mkdirSync(history);
  const file = join(folder, id + '.jsonl');
  writeFileSync(file, JSON.stringify({ type: 'user', sessionId: id, uuid: 'message', message: { role: 'user', content: 'fixture' } }) + '\n');
  const receipt = { version: 1, phase: 'verified', destination: 'settings.json', retained: 'settings.old', previous: null, incoming: { dev: '1', ino: '2', digest: 'a'.repeat(64) } };
  const names = Array.from({ length: 12 }, () => join(history, randomUUID() + '.json'));
  for (const path of names) writeFileSync(path, JSON.stringify(receipt));
  const clock = Date.now() + 3000;
  t.mock.method(Date, 'now', () => clock);
  const open = fs.openSync;
  let reads = 0;
  const files = t.mock.method(fs, 'openSync', (...args: any[]) => {
    if (names.includes(args[0])) reads++;
    return (open as any)(...args);
  });
  syncBuiltinESMExports();
  const prepare = () => prepareClaudeResume(home, selected, [selected], ['--resume', id]);
  try {
    assert.equal(prepare()?.path, file);
    assert.equal(prepare()?.path, file);
    assert.equal(reads, names.length);
    writeFileSync(names[0], JSON.stringify({ ...receipt, phase: 'conflict', destination: 'projects/-test/' + id + '.jsonl' }));
    assert.throws(prepare, /이전 저장/);
  } finally { files.mock.restore(); syncBuiltinESMExports(); }
});

test('external Claude --session-id keeps its launch account through a switch, exit and reopen', async t => {
  const home = realpathSync(temporary(t)), directory = join(home, '.swapdesk'), store = new Store(directory);
  const accounts = ['alpha', 'beta'].map(identity => account(home, { identity }));
  const [first, second] = accounts, binary = join(home, 'fixture-cli'), nativeId = randomUUID();
  writeFileSync(binary, identityCliFixture(accounts, `
    console.log('STARTED:' + fixtureIdentity.identity + ':' + fixtureArgs[1]);
    process.stdin.once('data', () => process.exit(0));
  `), { mode: 0o700 });
  store.commit({ accounts, active: { claude: first.id }, settings: { ...store.state.settings, claudePath: binary } });
  writeFileSync(join(directory, 'devices.json'), '{"enabled":true}');
  const integration = new TerminalIntegration(home, directory, process.execPath, resolve('dist-electron/launcher.cjs'));
  t.after(() => integration.terminateOwned());
  await integration.install('zsh', { claude: binary }, [], ['claude']);
  const child = pty.spawn(join(integration.bin, 'claude'), ['--session-id', nativeId], {
    cwd: home, env: { PATH: dirname(process.execPath) + ':/bin:/usr/bin', TMPDIR: home, TERM: 'xterm-256color' },
  });
  let output = '', stopped = false;
  const timer = setTimeout(() => child.kill(), 30000);
  const exit = new Promise<number>(done => child.onExit(event => { stopped = true; clearTimeout(timer); done(event.exitCode); }));
  try {
    await new Promise<void>((ok, fail) => {
      child.onData(data => { output += data; if (output.includes('STARTED:alpha:' + nativeId)) ok(); });
      void exit.then(() => fail(new Error(output)));
    });
    store.commit({ active: { claude: second.id } });
    const tracker = new ExternalSessions(join(directory, 'external-sessions'));
    await tracker.poll();
    assert.deepEqual(tracker.work.map(item => item.accountId), [first.id]);
    const ledger = new UsageLedger(directory);
    try {
      const open = ledger.openExternal(), at = Date.now();
      ledger.observeExternal(open, await liveProcessBirths(String(child.pid)), at);
      assert.deepEqual(open.map(item => item.accountId), [first.id]);
      assert.equal(ledger.resolve({
        id: usageKey('message'), origin: ledger.origin, provider: 'claude', nativeId, parentNativeId: null, requestId: 'message', at,
        model: null, accountId: null, accountName: '', projectId: usageKey(home), project: '', workId: null, executionId: null,
        input: 1, output: 2, cacheRead: 0, cacheWrite: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheWriteUnknown: 0,
        contextTokens: null, attribution: 'unknown',
      }).accountId, first.id);
    } finally { ledger.close(); }
    child.write('\r');
    assert.equal(await exit, 0);
    const reopened = new UsageLedger(directory);
    try {
      reopened.observeExternal(reopened.openExternal(), await liveProcessBirths(String(child.pid)), Date.now());
      assert.deepEqual(reopened.executions().map(item => [item.nativeId, item.state]), [[nativeId, 'stopped']]);
    } finally { reopened.close(); }
    const restarted = new ExternalSessions(tracker.directory);
    await restarted.poll();
    assert.deepEqual(restarted.work, []);
  } finally { clearTimeout(timer); if (!stopped) child.kill(); }
});
