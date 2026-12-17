import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { publishRelease, appInventorySha256 } from './release-publication.mjs';

const zip = 'SwapDesk-mac-arm64.zip', moduleURL = new URL('./release-publication.mjs', import.meta.url).href;
function pair(dir, name) {
  const app = join(dir, 'mac-arm64/SwapDesk.app');
  mkdirSync(app, { recursive: true }); writeFileSync(join(app, 'version'), name); writeFileSync(join(dir, zip), name);
  return { appInventorySha256: appInventorySha256(app), archive: { sha256: createHash('sha256').update(name).digest('hex') } };
}
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'swapdesk publication 한글-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const output = join(root, 'release'); pair(output, 'old');
  return name => {
    const candidate = join(root, name), manifest = pair(candidate, name);
    writeFileSync(join(candidate, 'manifest.json'), JSON.stringify(manifest));
    return { output, candidate, appDirectory: join(candidate, 'mac-arm64'), archive: join(candidate, zip) };
  };
}
function readPair(dir) {
  const app = readFileSync(join(dir, 'mac-arm64/SwapDesk.app/version'), 'utf8');
  assert.equal(readFileSync(join(dir, zip), 'utf8'), app);
  return app;
}
test('publication atomically selects a complete verifiable pair and preserves the preceding generation', t => {
  const candidate = fixture(t), first = candidate('first'), next = candidate('next');
  assert.equal(readPair(publishRelease(first).backup), 'old');
  const second = publishRelease(next);
  assert.equal(readPair(second.backup), 'first');
  assert.equal(readPair(next.output), 'next');
  publishRelease(first);
  assert.equal(readPair(next.output), 'first');
  assert.deepEqual(readdirSync(next.output).sort(), [zip, 'mac-arm64']);
});
test('refuses unrelated siblings of the installed app and carries Finder metadata across an exchange', t => {
  const value = fixture(t)('candidate');
  const folder = join(value.output, 'mac-arm64');
  const other = join(folder, 'notes.txt'), finder = join(folder, '.DS_Store');
  writeFileSync(other, 'keep'); writeFileSync(finder, 'metadata');
  assert.throws(() => publishRelease(value), /mac-arm64/);
  assert.equal(readPair(value.output), 'old');
  assert.equal(readFileSync(other, 'utf8'), 'keep');
  assert.equal(readdirSync(value.candidate).some(name => name.startsWith('previous-')), false);
  rmSync(other); publishRelease(value);
  assert.equal(readPair(value.output), 'candidate');
  assert.equal(readFileSync(finder, 'utf8'), 'metadata');
});
test('refuses app-only, altered and nested candidates before touching the existing delivery', t => {
  const value = fixture(t)('candidate');
  assert.throws(() => publishRelease({ ...value, archive: undefined }), /Both/);
  assert.throws(() => publishRelease({ ...value, candidate: value.output }), /outside/);
  writeFileSync(value.archive, 'other');
  assert.throws(() => publishRelease(value), /differs/);
  assert.equal(readPair(value.output), 'old');
});
for (const after of [false, true]) {
  test(`interruption ${after ? 'after' : 'before'} the kernel exchange leaves a complete generation and permits retry`, t => {
    const value = fixture(t)('replacement');
    assert.throws(() => execFileSync(process.execPath, ['--input-type=module', '-e', `
      import { publishRelease, exchangeDelivery } from ${JSON.stringify(moduleURL)};
      publishRelease({...JSON.parse(process.argv[1]),exchange(staging,output){
        if (${after}) exchangeDelivery(staging,output); process.kill(process.pid,'SIGKILL');
      }});
    `, JSON.stringify(value)]), error => error.signal === 'SIGKILL');
    assert.equal(readPair(value.output), after ? 'replacement' : 'old');
    publishRelease(value); assert.equal(readPair(value.output), 'replacement');
  });
}
test('concurrent publishers retain the exact preceding pairs', async t => {
  const candidate = fixture(t), a = candidate('first'), b = candidate('second');
  const results = await Promise.all([a,b].map(async value => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', `
      import { publishRelease } from ${JSON.stringify(moduleURL)};
      console.log(publishRelease(JSON.parse(process.argv[1])).backup);
    `, JSON.stringify(value)]);
    let output = ''; child.stdout.on('data', data => output += data);
    const [code] = await once(child, 'close'); assert.equal(code, 0);
    return readPair(output.trim());
  }));
  assert.deepEqual([...results,readPair(a.output)].sort(), ['first','old','second']);
});

test('a reader holding the selected delivery directory sees one complete pair across publication', async t => {
  const value = fixture(t)('replacement');
  const reader = spawn('/usr/bin/python3', ['-c', `
import os, sys
directory = os.open(sys.argv[1], os.O_RDONLY | os.O_DIRECTORY)
def read(name):
    with os.fdopen(os.open(name, os.O_RDONLY, dir_fd=directory)) as f:
        return f.read()
app = read('mac-arm64/SwapDesk.app/version')
print('selected', flush=True)
sys.stdin.readline()
assert app == read('SwapDesk-mac-arm64.zip') == 'old'
`, value.output]);
  const done = once(reader, 'close');
  t.after(() => { reader.stdin.end(); });
  await once(reader.stdout, 'data');
  publishRelease(value);
  reader.stdin.end('read\n');
  assert.equal((await done)[0], 0);
  assert.equal(readPair(value.output), 'replacement');
});
