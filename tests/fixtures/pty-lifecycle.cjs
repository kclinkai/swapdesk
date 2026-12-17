const assert = require('node:assert/strict');
const { mkdtempSync, readdirSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const pty = require(process.argv[2] || 'node-pty');
const addon = Object.values(require.cache).find(module => module.filename.endsWith('/pty.node')).exports;
const root = mkdtempSync(join(tmpdir(), 'swapdesk-pty-lifecycle-'));
const descriptors = () => readdirSync('/dev/fd').length;

async function run(kill) {
  const terminal = pty.spawn(kill ? '/bin/sleep' : '/usr/bin/printf', kill ? ['15'] : ['tty-ok'], {
    cwd: root, env: { PATH: '/usr/bin:/bin' }, cols: 76, rows: 17
  });
  let output = '';
  terminal.onData(data => { output += data; });
  const finished = new Promise(resolve => terminal.onExit(resolve));
  terminal.resize(78, 18);
  if (kill) terminal.kill('SIGKILL');
  const event = await finished;
  if (kill) assert.equal(event.signal, 9);
  else { assert.equal(event.exitCode, 0); assert.equal(output, 'tty-ok'); }
}

async function check() {
  await run(false);
  await delay(40);
  const baseline = descriptors();
  for (let i = 0; i < 12; i++) await run(false);
  await delay(40);
  const normal = descriptors();
  for (let i = 0; i < 12; i++) await run(true);
  await delay(40);
  const killed = descriptors();
  for (let i = 0; i < 6; i++) {
    assert.throws(() => addon.fork('/usr/bin/true', [], [], root, 80, 25, -1, -1, true, join(root, 'missing-pty-helper'), () => {}), /spawn/);
  }
  const failed = descriptors();
  console.log(JSON.stringify({ baseline, normal, killed, failed }));
  for (const count of [normal, killed, failed]) assert.ok(count <= baseline + 1, 'Each PTY must return its native descriptors.');
}
check().finally(() => rmSync(root, { recursive: true, force: true })).catch(error => { console.error(error); process.exitCode = 1; });
