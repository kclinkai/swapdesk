import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, readFileSync, writeFileSync, mkdirSync, readdirSync, symlinkSync, lstatSync, linkSync, chmodSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { AppearanceStore } from '../electron/appearance';
import { temporary } from './helpers';

const bundleName = 'dev-os-design.bundle.json';
function setup(t: Parameters<typeof temporary>[0]) {
  const root = temporary(t), resources = join(root, 'design');
  cpSync(resolve('resources/design'), resources, { recursive: true });
  const script = join(resources, 'scripts/dev-os-design-resolve.mjs');
  const raw = readFileSync(join(resources, 'profile.json'), 'utf8');
  const result = spawnSync(process.execPath, [script, '--profile-stdin', '--emit-json'], { input: raw, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return { root, resources, script, raw, output: JSON.parse(result.stdout) };
}

test('resolver and appearance reject undeclared namespace fields and malformed entries', t => {
  const { root, resources, script, raw, output } = setup(t), base = JSON.parse(raw);
  const destination = join(root, 'output'); mkdirSync(destination);
  const previous = JSON.stringify(output); writeFileSync(join(destination, bundleName), previous);
  const entry = base.namespaces[0];
  for (const namespaces of [[{ ...entry, accidental: 'ignored' }], [[]], [null], ['relay'], [{ ...entry, namespace: 'Bad Name' }], [{ ...entry, roles: null }], [{ ...entry, icons: {} }]]) {
    const bytes = JSON.stringify({ ...base, namespaces });
    const result = spawnSync(process.execPath, [script, '--profile-stdin', '--emit-json'], { input: bytes, encoding: 'utf8' });
    assert.notEqual(result.status, 0, `accepted ${JSON.stringify(namespaces)}`);
    assert.equal(result.stdout, '');
    writeFileSync(join(resources, 'profile.json'), bytes);
    const fileMode = spawnSync(process.execPath, [script, '--profile', join(resources, 'profile.json'), '--out-dir', destination], { encoding: 'utf8' });
    assert.notEqual(fileMode.status, 0); assert.equal(fileMode.stdout, '');
    assert.equal(readFileSync(join(destination, bundleName), 'utf8'), previous); assert.deepEqual(readdirSync(destination), [bundleName]);
    writeFileSync(join(resources, bundleName), JSON.stringify(output));
    const store = new AppearanceStore(join(root, 'appearance'), resources);
    assert.equal(store.value.digest, ''); assert.equal(store.value.recovery, 'restart');
  }
});

test('file mode replaces one complete bundle and does not write flat CSS or receipt files', t => {
  const { root, resources, script, raw, output } = setup(t), destination = join(root, 'output');
  mkdirSync(destination); writeFileSync(join(destination, bundleName), JSON.stringify({ css: 'previous', receipt: {} }));
  const result = spawnSync(process.execPath, [script, '--profile', join(resources, 'profile.json'), '--out-dir', destination], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(readFileSync(join(destination, bundleName), 'utf8')), output);
  assert.equal(lstatSync(join(destination, bundleName)).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(destination), [bundleName]);
  assert.equal(JSON.parse(result.stdout).bundle, bundleName);
  assert.equal(readFileSync(join(resources, 'profile.json'), 'utf8'), raw);
});

test('file mode safely creates nested output directories through an existing parent alias', t => {
  const { root, resources, script, output } = setup(t), parent = join(root, 'parent'); mkdirSync(parent);
  symlinkSync(parent, join(root, 'parent-link'));
  const result = spawnSync(process.execPath, [script, '--profile', join(resources, 'profile.json'), '--out-dir', 'parent-link/new/nested'], { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(readFileSync(join(parent, 'new/nested', bundleName), 'utf8')), output);
  assert.deepEqual(readdirSync(join(parent, 'new/nested')), [bundleName]);
});

test('file and stdin modes reject invalid UTF-8 before publishing a bundle', t => {
  const { root, script, raw } = setup(t), destination = join(root, 'output'); mkdirSync(destination);
  const bytes = Buffer.from(raw), index = bytes.indexOf('Bricolage'); assert.notEqual(index, -1); bytes[index] = 0xff;
  const profile = join(root, 'invalid-profile.json'), previous = '{"css":"old","receipt":{}}'; writeFileSync(profile, bytes);
  writeFileSync(join(destination, bundleName), previous);
  for (const args of [['--profile-stdin', '--emit-json'], ['--profile', profile, '--out-dir', destination]]) {
    const result = spawnSync(process.execPath, [script, ...args], { input: bytes, encoding: 'utf8' });
    assert.notEqual(result.status, 0); assert.equal(result.stdout, '');
    assert.equal(readFileSync(join(destination, bundleName), 'utf8'), previous); assert.deepEqual(readdirSync(destination), [bundleName]);
    assert.deepEqual(readFileSync(profile), bytes);
  }
});

test('bundle output refuses symlinks and FIFOs without following or blocking on them', t => {
  const { root, resources, script } = setup(t), destination = join(root, 'output'), sentinel = join(root, 'sentinel');
  mkdirSync(destination); writeFileSync(sentinel, 'external'); symlinkSync(sentinel, join(destination, bundleName));
  let result = spawnSync(process.execPath, [script, '--profile', join(resources, 'profile.json'), '--out-dir', destination], { encoding: 'utf8', timeout: 5000 });
  assert.notEqual(result.status, 0); assert.equal(readFileSync(sentinel, 'utf8'), 'external');
  assert.ok(lstatSync(join(destination, bundleName)).isSymbolicLink());
  const fifo = join(root, 'fifo-output'); mkdirSync(fifo);
  assert.equal(spawnSync('/usr/bin/mkfifo', [join(fifo, bundleName)]).status, 0);
  result = spawnSync(process.execPath, [script, '--profile', join(resources, 'profile.json'), '--out-dir', fifo], { encoding: 'utf8', timeout: 5000 });
  assert.notEqual(result.status, 0); assert.equal(result.error, undefined); assert.ok(lstatSync(join(fifo, bundleName)).isFIFO());
  const linked = join(root, 'linked'); symlinkSync(destination, linked);
  result = spawnSync(process.execPath, [script, '--profile', join(resources, 'profile.json'), '--out-dir', linked], { encoding: 'utf8', timeout: 5000 });
  assert.notEqual(result.status, 0); assert.deepEqual(readdirSync(destination), [bundleName]);
});

test('public build defaults retain canonical bytes and change only a pinned owned regular file', async t => {
  const { root, resources, output } = setup(t), helper = join(resources, 'scripts/design-bundle.mjs');
  const body = `import fs from 'node:fs'; import path from 'node:path'; import { pathToFileURL } from 'node:url';
const { makeBundlePublic } = await import(pathToFileURL(process.argv[1]));
const expected = JSON.parse(fs.readFileSync(0, 'utf8')), target = process.argv[2], phase = process.argv[3];
if (phase) {
  const original = fs.fchmodSync;
  fs.fchmodSync = (fd, mode) => {
    if (phase === 'entry-swap') fs.renameSync(target, target + '-owned');
    else { const directory = path.dirname(target); fs.renameSync(directory, directory + '-owned'); fs.mkdirSync(directory); }
    fs.writeFileSync(target, JSON.stringify(expected), { mode: 0o600 });
    return original(fd, mode);
  };
}
makeBundlePublic(target, expected);
`;
  const execute = (file: string, phase?: string) => spawnSync(process.execPath, ['--input-type=module', '--eval', body, helper, file, ...(phase ? [phase] : [])], { input: JSON.stringify(output), encoding: 'utf8', timeout: 5000 });
  const file = join(resources, bundleName), original = readFileSync(file);
  chmodSync(file, 0o600); assert.equal(execute(file).status, 0);
  assert.equal(lstatSync(file).mode & 0o777, 0o644); assert.deepEqual(readFileSync(file), original);
  const appearance = join(root, 'appearance'), store = new AppearanceStore(appearance, resources);
  await store.update({ mode: 'light', density: 'compact', reduceMotion: true });
  const generation = join(appearance, JSON.parse(readFileSync(join(appearance, 'current.json'), 'utf8')).generation);
  for (const privateFile of [join(appearance, 'current.json'), ...['profile.json', 'dev-os-design.generated.css', 'dev-os-design.receipt.json'].map(name => join(generation, name))]) {
    assert.equal(lstatSync(privateFile).mode & 0o777, 0o600);
  }
  const sentinel = join(root, 'sentinel'); writeFileSync(sentinel, original, { mode: 0o600 });
  for (const kind of ['symlink', 'hardlink', 'fifo', 'noncanonical']) {
    const destination = join(root, kind);
    if (kind === 'symlink') symlinkSync(sentinel, destination);
    else if (kind === 'hardlink') linkSync(sentinel, destination);
    else if (kind === 'fifo') assert.equal(spawnSync('/usr/bin/mkfifo', [destination]).status, 0);
    else writeFileSync(destination, JSON.stringify({ ...output, css: 'unverified' }), { mode: 0o600 });
    const result = execute(destination); assert.notEqual(result.status, 0, kind); assert.equal(result.error, undefined);
    assert.equal(lstatSync(sentinel).mode & 0o777, 0o600); assert.deepEqual(readFileSync(sentinel), original);
    if (kind === 'noncanonical') assert.equal(lstatSync(destination).mode & 0o777, 0o600);
  }
  for (const phase of ['entry-swap', 'root-swap']) {
    const directory = join(root, `public-${phase}`), destination = join(directory, bundleName); mkdirSync(directory);
    writeFileSync(destination, original, { mode: 0o600 });
    const result = execute(destination, phase); assert.notEqual(result.status, 0, phase); assert.equal(result.error, undefined);
    assert.equal(lstatSync(destination).mode & 0o777, 0o600); assert.deepEqual(JSON.parse(readFileSync(destination, 'utf8')), output);
    const retained = phase === 'entry-swap' ? destination + '-owned' : join(directory + '-owned', bundleName);
    assert.equal(lstatSync(retained).mode & 0o777, 0o644); assert.deepEqual(readFileSync(retained), original);
  }
});

test('publication failures and termination expose either the old or a complete new bundle', t => {
  const { root, resources, script, output } = setup(t), before = JSON.stringify({ css: 'old complete', receipt: { version: 'old' } });
  const injection = join(root, 'inject.mjs');
  writeFileSync(injection, `import fs from 'node:fs';
const phase = process.env.BUNDLE_TEST_PHASE, directory = process.env.BUNDLE_TEST_DIRECTORY;
const original = { ...fs }, descriptors = new Map();
fs.openSync = (...args) => { const fd = original.openSync(...args); descriptors.set(fd, String(args[0])); if (phase === 'same-bytes-replacement' && String(args[0]) === 'dev-os-design.bundle.json') { const bytes = original.readFileSync(fd); original.writeFileSync('replacement', bytes); original.renameSync('replacement', args[0]); } return fd; };
const hit = label => { if (phase === label + '-kill') process.kill(process.pid, 'SIGKILL'); if (phase === label) throw new Error('controlled ' + label); };
fs.writeSync = (...args) => { if (descriptors.get(args[0])?.endsWith('.tmp')) { hit('write'); if (phase.startsWith('partial-write')) { args[3] = Math.min(16, args[3]); original.writeSync(...args); hit('partial-write'); } if (phase === 'root-swap') { original.renameSync(directory, directory + '-owned'); original.mkdirSync(directory); original.writeFileSync(directory + '/sentinel', 'foreign'); } } return original.writeSync(...args); };
fs.renameSync = (...args) => { if (String(args[1]).endsWith('dev-os-design.bundle.json')) { hit('before-rename'); const result = original.renameSync(...args); hit('after-rename'); return result; } return original.renameSync(...args); };
fs.fsyncSync = fd => { if (descriptors.get(fd)?.endsWith('.tmp')) hit('file-sync'); if (original.fstatSync(fd).isDirectory() && original.existsSync('dev-os-design.bundle.json')) hit('directory-sync'); return original.fsyncSync(fd); };
fs.readSync = (...args) => { if (descriptors.get(args[0]) === 'dev-os-design.bundle.json') hit('readback'); return original.readSync(...args); };
`);
  for (const phase of ['write', 'write-kill', 'partial-write', 'partial-write-kill', 'file-sync', 'file-sync-kill', 'before-rename', 'before-rename-kill', 'after-rename', 'after-rename-kill', 'directory-sync', 'directory-sync-kill', 'readback', 'same-bytes-replacement', 'root-swap']) {
    const destination = join(root, phase); mkdirSync(destination); writeFileSync(join(destination, bundleName), before);
    const result = spawnSync(process.execPath, ['--import', injection, script, '--profile', join(resources, 'profile.json'), '--out-dir', destination], {
      env: { ...process.env, BUNDLE_TEST_PHASE: phase, BUNDLE_TEST_DIRECTORY: destination }, encoding: 'utf8', timeout: 5000,
    });
    assert.notEqual(result.status, 0, `${phase}: ${result.stdout}`); assert.equal(result.stdout, '');
    if (['write', 'file-sync', 'before-rename'].includes(phase)) assert.equal(JSON.parse(result.stderr).detail.message, 'controlled ' + phase);
    if (phase === 'same-bytes-replacement') assert.equal(JSON.parse(result.stderr).detail.publication, 'publication-unknown');
    if (phase === 'root-swap') { assert.deepEqual(readdirSync(destination), ['sentinel']); assert.equal(readFileSync(join(destination, 'sentinel'), 'utf8'), 'foreign'); }
    const selected = join(phase === 'root-swap' ? destination + '-owned' : destination, bundleName);
    const bytes = readFileSync(selected, 'utf8');
    if (bytes !== before) assert.deepEqual(JSON.parse(bytes), output, phase);
    if (['write', 'write-kill', 'partial-write', 'partial-write-kill', 'file-sync', 'file-sync-kill', 'before-rename', 'before-rename-kill', 'root-swap'].includes(phase)) assert.equal(bytes, before, phase);
  }
});

test('the resolver waits for a profile that arrives after it started', async t => {
  const { script, raw } = setup(t);
  const child = spawn(process.execPath, [script, '--profile-stdin', '--emit-json'], { stdio: ['pipe', 'pipe', 'inherit'] });
  const output: Buffer[] = []; child.stdout.on('data', chunk => output.push(chunk));
  const closed = once(child, 'close');
  await delay(500); child.stdin.end(raw);
  assert.deepEqual(await closed, [0, null]);
  assert.ok(JSON.parse(Buffer.concat(output).toString()).receipt.resolutionDigest);
});
