import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, readFileSync, writeFileSync, readdirSync, symlinkSync, renameSync, lstatSync, unlinkSync, fsyncSync, fstatSync, openSync, realpathSync, closeSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { AppearanceStore } from '../electron/appearance';
import { Controller } from '../electron/controller';
import { StateFileWriter, StatePublicationError, type StateFileOperations } from '../electron/state-file';
import { run } from '../electron/runtime';
import { temporary, writeFileWithMode } from './helpers';

const options = { mode: 'light', density: 'compact', reduceMotion: true } as const;
function setup(t: TestContext) {
  const root = temporary(t), resources = join(root, 'design'), directory = join(root, 'appearance');
  cpSync(resolve('resources/design'), resources, { recursive: true });
  writeDefault(resources);
  return { root, resources, directory };
}
function resolved(resources: string, raw: string | Buffer) {
  const result = spawnSync(process.execPath, [join(resources, 'scripts/dev-os-design-resolve.mjs'), '--profile-stdin', '--emit-json'], { input: raw, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}
function writeDefault(resources: string) {
  writeFileSync(join(resources, 'dev-os-design.bundle.json'), JSON.stringify(resolved(resources, readFileSync(join(resources, 'profile.json')))));
}
function generation(directory: string) { return join(directory, JSON.parse(readFileSync(join(directory, 'current.json'), 'utf8')).generation); }

test('legacy file-mode generations with their original raw profile bytes reload without rewriting', t => {
  const { resources, directory } = setup(t), id = randomUUID(), path = join(directory, id); mkdirSync(path, { recursive: true });
  const profile = JSON.parse(readFileSync(join(resources, 'profile.json'), 'utf8')); profile.axes.mode = 'light'; profile.axes.density = 'spacious'; profile.flags.push('reduce-motion-always');
  profile.namespaces[0].icons = [...new Set([...profile.namespaces[0].icons, 'logout', 'moon', 'sun'])];
  const raw = JSON.stringify(profile, null, 2); writeFileSync(join(path, 'profile.json'), raw, { mode: 0o600 });
  const output = resolved(resources, raw);
  writeFileSync(join(path, 'dev-os-design.generated.css'), output.css, { mode: 0o600 });
  writeFileSync(join(path, 'dev-os-design.receipt.json'), JSON.stringify(output.receipt, null, 2) + '\n', { mode: 0o600 });
  const pointer = JSON.stringify({ generation: id }); writeFileSync(join(directory, 'current.json'), pointer, { mode: 0o600 });
  const loaded = new AppearanceStore(directory, resources); assert.equal(loaded.value.mode, 'light'); assert.equal(loaded.value.density, 'spacious'); assert.equal(loaded.value.reduceMotion, true); assert.equal(loaded.value.error, undefined);
  assert.equal(readFileSync(join(path, 'profile.json'), 'utf8'), raw); assert.equal(readFileSync(join(directory, 'current.json'), 'utf8'), pointer);
});

test('resolver stdin JSON matches the bundled default and never writes output or accepts mixed modes', t => {
  const { root, resources } = setup(t), script = join(resources, 'scripts/dev-os-design-resolve.mjs');
  const raw = readFileSync(join(resources, 'profile.json'));
  const result = spawnSync(process.execPath, [script, '--profile-stdin', '--emit-json'], { input: raw, encoding: 'utf8', cwd: root });
  assert.equal(result.status, 0, result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.deepEqual(parsed, JSON.parse(readFileSync(join(resources, 'dev-os-design.bundle.json'), 'utf8')));
  assert.deepEqual(readdirSync(root), ['design']);
  for (const args of [['--profile-stdin'], ['--emit-json'], ['--profile-stdin', '--emit-json', '--out-dir', root], ['--profile', join(resources, 'profile.json'), '--emit-json']]) {
    const failed = spawnSync(process.execPath, [script, ...args], { input: raw, encoding: 'utf8' }); assert.notEqual(failed.status, 0); assert.equal(failed.stdout, '');
  }
});

test('appearance uses a verified default and saves and reloads all applied options without following fixed temp links', async t => {
  const { root, resources, directory } = setup(t), store = new AppearanceStore(directory, resources);
  assert.match(store.value.css, /color-scheme: dark/); assert.match(store.value.digest, /^sha256:/);
  const sentinel = join(root, 'sentinel'); writeFileSync(sentinel, 'external', { mode: 0o640 }); symlinkSync(sentinel, join(directory, 'current.json.tmp'));
  await store.update(options); assert.equal(readFileSync(sentinel, 'utf8'), 'external'); assert.ok(lstatSync(join(directory, 'current.json.tmp')).isSymbolicLink());
  assert.equal(store.value.mode, 'light'); assert.equal(store.value.density, 'compact'); assert.equal(store.value.reduceMotion, true);
  assert.deepEqual(new AppearanceStore(directory, resources).value, store.value);
});

test('the bundled default requires a complete bundle matching the exact canonical profile', t => {
  const { root, resources, directory } = setup(t), file = join(resources, 'dev-os-design.bundle.json');
  const before = readFileSync(file, 'utf8'), raw = readFileSync(join(resources, 'profile.json'));
  const changedProfile = JSON.parse(raw.toString()); changedProfile.axes.mode = 'light';
  const changed = resolved(resources, JSON.stringify(changedProfile));
  for (const damaged of ['{', JSON.stringify(changed), JSON.stringify({ ...JSON.parse(before), undeclared: true })]) {
    writeFileSync(file, damaged);
    const store = new AppearanceStore(directory, resources);
    assert.equal(store.value.css, ''); assert.equal(store.value.digest, ''); assert.equal(store.value.recovery, 'restart');
    assert.equal(readFileSync(file, 'utf8'), damaged); assert.deepEqual(readFileSync(join(resources, 'profile.json')), raw);
  }
  unlinkSync(file); const sentinel = join(root, 'sentinel'); writeFileSync(sentinel, before); symlinkSync(sentinel, file);
  const linked = new AppearanceStore(directory, resources); assert.equal(linked.value.digest, ''); assert.equal(linked.value.recovery, 'restart');
  assert.equal(readFileSync(sentinel, 'utf8'), before);
  unlinkSync(file); assert.equal(spawnSync('/usr/bin/mkfifo', [file]).status, 0);
  const fifo = new AppearanceStore(directory, resources); assert.equal(fifo.value.digest, ''); assert.equal(fifo.value.recovery, 'restart'); assert.ok(lstatSync(file).isFIFO());
});

test('a corrupt receipt applies the default without changing damaged bytes and recovers only by explicit save', async t => {
  const { resources, directory } = setup(t), store = new AppearanceStore(directory, resources); await store.update(options);
  const file = join(generation(directory), 'dev-os-design.receipt.json'), receipt = JSON.parse(readFileSync(file, 'utf8')); delete receipt.resolutionDigest;
  const damaged = JSON.stringify(receipt); writeFileSync(file, damaged); const pointer = readFileSync(join(directory, 'current.json'));
  const loaded = new AppearanceStore(directory, resources);
  assert.equal(loaded.value.mode, 'dark'); assert.match(loaded.value.css, /color-scheme: dark/); assert.equal(loaded.value.error, '저장된 테마를 적용하지 못했습니다. 검증된 기본 테마를 사용합니다. 테마 파일의 형식이 올바르지 않습니다.'); assert.equal(loaded.value.recovery, 'save');
  assert.equal(readFileSync(file, 'utf8'), damaged); assert.deepEqual(readFileSync(join(directory, 'current.json')), pointer);
  await loaded.update(options); assert.equal(loaded.value.error, undefined); assert.equal(new AppearanceStore(directory, resources).value.mode, 'light'); assert.equal(readFileSync(file, 'utf8'), damaged);
});

test('a pointer symlink refuses update and root replacement never adopts an external directory', async t => {
  const { root, resources, directory } = setup(t), store = new AppearanceStore(directory, resources), sentinel = join(root, 'sentinel'); writeFileSync(sentinel, 'external');
  symlinkSync(sentinel, join(directory, 'current.json'));
  await assert.rejects(store.update(options)); assert.equal(readFileSync(sentinel, 'utf8'), 'external'); assert.equal(store.value.recovery, 'restart');
  unlinkSync(join(directory, 'current.json'));
  const second = new AppearanceStore(directory, resources), external = join(root, 'external'); mkdirSync(external); renameSync(directory, directory + '-original'); symlinkSync(external, directory);
  await assert.rejects(second.update(options)); assert.deepEqual(readdirSync(external), []); assert.equal(second.value.recovery, 'restart');
});

test('appearance verifies profile, receipt and CSS integrity and keeps ordinary corrupt generations recoverable', async t => {
  const { resources, directory } = setup(t), store = new AppearanceStore(directory, resources); await store.update(options);
  const path = generation(directory), cssFile = join(path, 'dev-os-design.generated.css'), receiptFile = join(path, 'dev-os-design.receipt.json'), profileFile = join(path, 'profile.json');
  const original = new Map([cssFile, receiptFile, profileFile].map(file => [file, readFileSync(file)]));
  for (const mutate of [
    () => writeFileSync(cssFile, ''), () => writeFileSync(cssFile, readFileSync(cssFile, 'utf8') + '/* changed */'),
    () => { const r = JSON.parse(original.get(receiptFile)!.toString()); r.resolutionDigest = 'sha256:' + '0'.repeat(64); writeFileSync(receiptFile, JSON.stringify(r)); },
    () => { const r = JSON.parse(original.get(receiptFile)!.toString()); r.resolverVersion = 'unsupported'; writeFileSync(receiptFile, JSON.stringify(r)); },
    () => { const r = JSON.parse(original.get(receiptFile)!.toString()); r.roleCount++; writeFileSync(receiptFile, JSON.stringify(r)); },
    () => { const r = JSON.parse(original.get(receiptFile)!.toString()); r.axes.mode = 'dark'; writeFileSync(receiptFile, JSON.stringify(r)); },
    () => { const p = JSON.parse(original.get(profileFile)!.toString()); p.axes.density = 'invalid'; writeFileSync(profileFile, JSON.stringify(p)); },
    () => { const p = JSON.parse(original.get(profileFile)!.toString()); p.flags.push('invalid'); writeFileSync(profileFile, JSON.stringify(p)); },
  ]) {
    mutate(); const damaged = new Map([...original.keys()].map(file => [file, readFileSync(file)])), pointer = readFileSync(join(directory, 'current.json'));
    const loaded = new AppearanceStore(directory, resources); assert.equal(loaded.value.mode, 'dark'); assert.equal(loaded.value.recovery, 'save'); assert.ok(loaded.value.digest);
    for (const [file, bytes] of damaged) assert.deepEqual(readFileSync(file), bytes);
    assert.deepEqual(readFileSync(join(directory, 'current.json')), pointer);
    for (const [file, bytes] of original) writeFileSync(file, bytes);
  }
});

test('old icon catalogs remain valid independently of the current default profile digest', async t => {
  const { resources, directory } = setup(t), original = JSON.parse(readFileSync(join(resources, 'profile.json'), 'utf8'));
  original.namespaces[0].icons = [...new Set([...original.namespaces[0].icons, 'logout', 'moon', 'sun'])];
  writeFileSync(join(resources, 'profile.json'), JSON.stringify(original, null, 2) + '\n');
  writeDefault(resources);
  const old = new AppearanceStore(directory, resources); await old.update(options); const oldDigest = old.value.digest;
  original.namespaces[0].icons = original.namespaces[0].icons.filter((name: string) => !['logout', 'moon', 'sun'].includes(name));
  writeFileSync(join(resources, 'profile.json'), JSON.stringify(original, null, 2) + '\n');
  writeDefault(resources);
  const loaded = new AppearanceStore(directory, resources); assert.equal(loaded.value.digest, oldDigest); assert.equal(loaded.value.mode, 'light'); assert.equal(loaded.value.error, undefined);
  await loaded.update({ ...options, mode: 'system', density: 'spacious', reduceMotion: false });
  const restarted = new AppearanceStore(directory, resources); assert.equal(restarted.value.mode, 'system'); assert.equal(restarted.value.density, 'spacious'); assert.equal(restarted.value.reduceMotion, false);
});

test('generation output leaf links created during resolution survive with their targets unchanged', async t => {
  for (const name of ['profile.json', 'dev-os-design.generated.css', 'dev-os-design.receipt.json']) {
    const { root, resources, directory } = setup(t), sentinel = join(root, 'sentinel');
    writeFileWithMode(sentinel, 'external', 0o640);
    const store = new AppearanceStore(directory, resources, { resolve: async (...args) => {
      const id = readdirSync(directory).find(entry => /^[a-f0-9-]{36}$/.test(entry))!; symlinkSync(sentinel, join(directory, id, name));
      return run(...args);
    } });
    await assert.rejects(store.update(options)); assert.equal(readFileSync(sentinel, 'utf8'), 'external'); assert.equal(lstatSync(sentinel).mode & 0o777, 0o640);
    const staged = readdirSync(directory).find(entry => /^[a-f0-9-]{36}$/.test(entry))!;
    assert.ok(lstatSync(join(directory, staged, name)).isSymbolicLink());
  }
});

test('generation and root swaps while awaiting the resolver preserve foreign directories and stop further writes', async t => {
  for (const kind of ['generation', 'root']) {
    const { root, resources, directory } = setup(t), external = join(root, 'external'); mkdirSync(external); writeFileSync(join(external, 'sentinel'), 'external');
    const store = new AppearanceStore(directory, resources, { resolve: async (...args) => {
      const id = readdirSync(directory).find(entry => /^[a-f0-9-]{36}$/.test(entry))!, target = kind === 'generation' ? join(directory, id) : directory;
      renameSync(target, target + '-original'); symlinkSync(external, target); return run(...args);
    } });
    await assert.rejects(store.update(options)); assert.equal(store.value.recovery, 'restart'); await assert.rejects(store.update(options)); assert.deepEqual(readdirSync(external), ['sentinel']);
  }
});

test('resolver failure or malformed stdout leaves the old pointer and only removes its own unpublished generation', async t => {
  const { resources, directory } = setup(t), original = new AppearanceStore(directory, resources); await original.update(options);
  const pointer = readFileSync(join(directory, 'current.json')), entries = readdirSync(directory), before = original.value.digest;
  for (const result of [{ code: 1, stdout: '', stderr: 'controlled' }, { code: 0, stdout: '{', stderr: '' }, { code: 0, stdout: '{}\n{}', stderr: '' }]) {
    const store = new AppearanceStore(directory, resources, { resolve: async () => result });
    await assert.rejects(store.update({ ...options, mode: 'dark' })); assert.deepEqual(readFileSync(join(directory, 'current.json')), pointer); assert.deepEqual(readdirSync(directory), entries); assert.equal(store.value.digest, before);
  }
});

test('pointer publication outcomes retain the correct generation and synchronize saved readback', async t => {
  for (const failure of ['before-rename', 'after-rename', 'directory-sync', 'unknown']) {
    const { root, resources, directory } = setup(t), initial = new AppearanceStore(directory, resources); await initial.update({ ...options, mode: 'dark' });
    const old = readFileSync(join(directory, 'current.json')), oldDigest = initial.value.digest, sentinel = join(root, 'sentinel'); writeFileSync(sentinel, 'external');
    const directories = new Set<number>(); let rejectPointer = false;
    const operations: Partial<StateFileOperations> = {
      openSync: ((path: string, flags: number, mode?: number) => { const fd = openSync(path, flags, mode); if (path === realpathSync(directory)) directories.add(fd); return fd; }) as typeof openSync,
      closeSync: fd => { directories.delete(fd); closeSync(fd); },
      renameSync: (from, to) => {
        if (!String(to).endsWith('/current.json')) { renameSync(from, to); return; }
        if (rejectPointer) throw new Error('controlled next pointer rejection');
        if (failure === 'before-rename') throw new Error('controlled before rename');
        renameSync(from, to);
        if (failure === 'after-rename') throw new Error('controlled after rename');
        if (failure === 'unknown') { unlinkSync(to); symlinkSync(sentinel, to); throw new Error('controlled unknown'); }
      },
      fsyncSync: fd => { if (failure === 'directory-sync' && directories.has(fd) && fstatSync(fd).isDirectory()) throw new Error('controlled pointer sync'); fsyncSync(fd); },
    };
    const store = new AppearanceStore(directory, resources, { fileOperations: operations });
    await assert.rejects(store.update(options), error => error instanceof StatePublicationError && error.publication === (failure === 'before-rename' ? 'not-published' : failure === 'unknown' ? 'publication-unknown' : 'published-verified'));
    if (failure === 'before-rename') { assert.deepEqual(readFileSync(join(directory, 'current.json')), old); assert.equal(store.value.digest, oldDigest); assert.equal(readdirSync(directory).filter(e => /^[a-f0-9-]{36}$/.test(e)).length, 1); }
    else if (failure === 'unknown') { assert.equal(store.value.digest, oldDigest); assert.equal(store.value.recovery, 'restart'); assert.equal(readdirSync(directory).filter(e => /^[a-f0-9-]{36}$/.test(e)).length, 2); await assert.rejects(store.update(options)); assert.equal(readFileSync(sentinel, 'utf8'), 'external'); }
    else {
      assert.equal(store.value.mode, 'light'); assert.equal(store.value.savedWithWarning, true); assert.ok(store.value.error); assert.equal(new AppearanceStore(directory, resources).value.digest, store.value.digest); assert.ok(lstatSync(generation(directory)).isDirectory());
      rejectPointer = true; await assert.rejects(store.update({ ...options, mode: 'dark' })); assert.equal(store.value.mode, 'light'); assert.equal(store.value.savedWithWarning, undefined); assert.equal(store.value.recovery, 'save'); assert.equal(new AppearanceStore(directory, resources).value.mode, 'light');
    }
  }
});

test('internal verified publication never selects a theme when the final pointer is not published', async t => {
  const { resources, directory } = setup(t), initial = new AppearanceStore(directory, resources); await initial.update({ ...options, mode: 'dark' }); const old = initial.value.digest;
  const store = new AppearanceStore(directory, resources, { fileOperations: {
    fsyncSync: fd => { if (fstatSync(fd).isDirectory()) throw new Error('controlled internal sync'); fsyncSync(fd); },
    renameSync: (from, to) => { if (String(to).endsWith('/current.json')) throw new Error('controlled pointer rejection'); renameSync(from, to); },
  } });
  await assert.rejects(store.update(options)); assert.equal(store.value.digest, old); assert.equal(new AppearanceStore(directory, resources).value.digest, old); assert.deepEqual(readdirSync(directory).sort(), [basename(generation(directory)), 'current.json', 'retained.json'].sort());
});

test('internal unknown publication preserves the candidate but does not select it', async t => {
  const { root, resources, directory } = setup(t), initial = new AppearanceStore(directory, resources); await initial.update({ ...options, mode: 'dark' }); const old = initial.value.digest, sentinel = join(root, 'sentinel'); writeFileSync(sentinel, 'external');
  const store = new AppearanceStore(directory, resources, { fileOperations: {
    renameSync: (from, to) => { renameSync(from, to); if (String(to).endsWith('profile.json')) { unlinkSync(to); symlinkSync(sentinel, to); throw new Error('controlled internal unknown'); } },
  } });
  await assert.rejects(store.update(options), error => error instanceof StatePublicationError && error.publication === 'publication-unknown');
  assert.equal(store.value.digest, old); assert.equal(store.value.recovery, 'restart'); assert.equal(new AppearanceStore(directory, resources).value.digest, old); assert.equal(readdirSync(directory).filter(e => /^[a-f0-9-]{36}$/.test(e)).length, 2); assert.equal(readFileSync(sentinel, 'utf8'), 'external');
});

test('missing ordinary files can recover, while persisted leaf links and an invalid bundled fallback are explicit failures', async t => {
  const { root, resources, directory } = setup(t), initial = new AppearanceStore(directory, resources); await initial.update(options);
  const path = generation(directory), receiptFile = join(path, 'dev-os-design.receipt.json'), bytes = readFileSync(receiptFile), sentinel = join(root, 'sentinel'); writeFileSync(sentinel, 'external');
  unlinkSync(receiptFile); const missing = new AppearanceStore(directory, resources); assert.equal(missing.value.recovery, 'save'); assert.ok(missing.value.css);
  symlinkSync(sentinel, receiptFile); const linked = new AppearanceStore(directory, resources); assert.equal(linked.value.recovery, 'restart'); await assert.rejects(linked.update(options)); assert.equal(readFileSync(sentinel, 'utf8'), 'external');
  unlinkSync(receiptFile); writeFileSync(receiptFile, bytes);
  const bundle = JSON.parse(readFileSync(join(resources, 'dev-os-design.bundle.json'), 'utf8')); bundle.css = '';
  writeFileSync(join(resources, 'dev-os-design.bundle.json'), JSON.stringify(bundle));
  const brokenDefault = new AppearanceStore(directory, resources); assert.equal(brokenDefault.value.css, ''); assert.equal(brokenDefault.value.digest, ''); assert.equal(brokenDefault.value.recovery, 'restart'); assert.match(brokenDefault.value.error!, /기본 테마 리소스/);
});

test('a generation replaced during final pointer publication is preserved and cannot be reported as verified selection', async t => {
  const { resources, directory } = setup(t), initial = new AppearanceStore(directory, resources); await initial.update({ ...options, mode: 'dark' }); const oldDigest = initial.value.digest;
  let foreign = '', owned = '';
  const store = new AppearanceStore(directory, resources, { fileOperations: { renameSync: (from, to) => {
    if (String(to).endsWith('/current.json')) {
      const id = JSON.parse(readFileSync(from, 'utf8')).generation; foreign = join(directory, id); owned = foreign + '-owned'; renameSync(foreign, owned); mkdirSync(foreign); writeFileSync(join(foreign, 'sentinel'), 'foreign');
    }
    renameSync(from, to);
  } } });
  await assert.rejects(store.update(options), error => error instanceof StatePublicationError && error.publication === 'publication-unknown');
  assert.equal(store.value.digest, oldDigest); assert.equal(store.value.recovery, 'restart'); assert.equal(readFileSync(join(foreign, 'sentinel'), 'utf8'), 'foreign'); assert.ok(lstatSync(join(owned, 'profile.json')).isFile());
});


test('repeated selections keep the pointer and verified saves retain the previous generation across a restart', async t => {
  const { resources, directory } = setup(t);
  const store = new AppearanceStore(directory, resources);
  await store.update(options);
  const first = generation(directory), pointer = readFileSync(join(directory, 'current.json'));
  for (let i = 0; i < 3; i++) await store.update(options);
  assert.deepEqual(readFileSync(join(directory, 'current.json')), pointer);
  await store.update({ ...options, mode: 'system' });
  const second = generation(directory);
  const restarted = new AppearanceStore(directory, resources);
  const unknown = join(directory, randomUUID()); mkdirSync(unknown); writeFileSync(join(unknown, 'note'), 'keep');
  await restarted.update({ ...options, mode: 'dark' });
  assert.equal(lstatSync(first, { throwIfNoEntry: false }), undefined);
  assert.ok(lstatSync(second).isDirectory());
  assert.equal(readFileSync(join(unknown, 'note'), 'utf8'), 'keep');
  const kept = readdirSync(directory, { withFileTypes: true }).filter(entry => entry.isDirectory());
  assert.equal(kept.length, 3);
  writeFileSync(join(second, 'private.txt'), 'preserve');
  await restarted.update({ ...options, reduceMotion: false });
  assert.equal(readFileSync(join(second, 'private.txt'), 'utf8'), 'preserve');
  assert.ok(lstatSync(join(second, 'profile.json')).isFile());
});

test('another appearance writer moving the pointer preserves the newer choice', async t => {
  const { resources, directory } = setup(t);
  const first = new AppearanceStore(directory, resources), stale = new AppearanceStore(directory, resources);
  await first.update(options);
  const saved = readFileSync(join(directory, 'current.json'));
  await assert.rejects(stale.update({ ...options, density: 'spacious' }));
  assert.deepEqual(readFileSync(join(directory, 'current.json')), saved);
});

test('failed theme publication preserves unrelated files created in the staging directory', async t => {
  const { resources, directory } = setup(t);
  let foreign = '';
  const store = new AppearanceStore(directory, resources, { fileOperations: { renameSync: (from, to) => {
    if (String(to).endsWith('/current.json')) {
      const { generation } = JSON.parse(readFileSync(from, 'utf8'));
      foreign = join(directory, generation, 'notes.txt'); writeFileSync(foreign, 'unrelated');
      throw new Error('controlled pointer failure');
    }
    renameSync(from, to);
  } } });
  await assert.rejects(store.update(options));
  assert.equal(readFileSync(foreign, 'utf8'), 'unrelated');
  assert.equal(new AppearanceStore(directory, resources).value.mode, 'dark');
});

test('default startup and child-process updates skip redundant in-process resolveSync while still rejecting tampered bundles', async t => {
  const { resources, directory } = setup(t);
  const spy = t.mock.method(AppearanceStore.prototype as unknown as { resolveSync: (bytes: Buffer) => unknown }, 'resolveSync');
  const store = new AppearanceStore(directory, resources);
  assert.equal(store.value.error, undefined);
  assert.equal(spy.mock.callCount(), 0, 'packaged default bundle should verify by digest without resolveSync');
  await store.update(options);
  assert.equal(spy.mock.callCount(), 0, 'update() should verify child-process output without duplicate in-process resolveSync');
  await store.update(options);
  assert.equal(spy.mock.callCount(), 0, 'no-op update() should verify without resolveSync');
  // Tampering axes.mode in the packaged bundle must still fail closed.
  const bundleFile = join(resources, 'dev-os-design.bundle.json');
  const tampered = JSON.parse(readFileSync(bundleFile, 'utf8'));
  tampered.receipt.axes.mode = 'light';
  writeFileSync(bundleFile, JSON.stringify(tampered));
  const broken = new AppearanceStore(directory, resources);
  assert.equal(broken.value.recovery, 'restart');
  assert.equal(broken.value.css, '');
});

test('in-process appearance updates cache static token assets and Controller skips child-process resolver by default', async t => {
  const { resources, directory } = setup(t);
  let tokenReads = 0;
  const origRead = StateFileWriter.prototype.read;
  t.mock.method(StateFileWriter.prototype, 'read', function (this: StateFileWriter, maxBytes?: number) {
    if (this.file.endsWith('.tokens.json')) tokenReads++;
    return origRead.call(this, maxBytes);
  });

  const store = new AppearanceStore(directory, resources);
  const initialReads = tokenReads;
  assert.equal(initialReads, 2, 'default startup reads core and variation token assets once');

  await store.update({ mode: 'light', density: 'compact', reduceMotion: true });
  await store.update({ mode: 'dark', density: 'comfortable', reduceMotion: false });
  await store.update({ mode: 'system', density: 'spacious', reduceMotion: true });
  assert.equal(tokenReads, initialReads, 'repeated updates must reuse cached static token JSON assets');
  assert.equal(new AppearanceStore(directory, resources).value.mode, 'system');

  let controller!: Controller;
  t.after(() => controller?.shutdown());
  const home = temporary(t);
  const host = {
    openFolder: async () => {},
    pickDirectory: async () => null,
    setLaunchAtLogin() {},
    copyText: async () => {},
    readText: async () => '',
  };
  controller = new Controller(home, join(home, '.swapdesk'), host, () => {});
  const inProcessSpy = t.mock.method(controller.appearance as unknown as { resolveInProcess: (bytes: Buffer) => unknown }, 'resolveInProcess');
  await controller.invoke({ type: 'appearance.update', appearance: { mode: 'light', density: 'compact', reduceMotion: false } });
  assert.equal(inProcessSpy.mock.callCount(), 1, 'Controller must use AppearanceStore.resolveInProcess() by default');
  assert.equal(controller.appearance.value.mode, 'light');
  await controller.invoke({ type: 'appearance.update', appearance: { density: 'spacious' } });
  const { mode, density, reduceMotion } = controller.appearance.value;
  assert.deepEqual({ mode, density, reduceMotion }, { mode: 'light', density: 'spacious', reduceMotion: false });
});

test('AppearanceStore uses a single generation directory fsync and supports deferred serialized retention', async t => {
  const { resources, directory } = setup(t);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  let genDirFsyncs = 0;
  const genDirFds = new Set<number>();
  const rootPath = realpathSync(directory);
  const ops: Partial<StateFileOperations> = {
    openSync: ((path: string, flags: number, mode?: number) => {
      const fd = openSync(path, flags, mode);
      if (path !== rootPath && path.startsWith(rootPath + '/') && fstatSync(fd).isDirectory()) genDirFds.add(fd);
      return fd;
    }) as typeof openSync,
    closeSync: fd => { genDirFds.delete(fd); closeSync(fd); },
    fsyncSync: fd => {
      if (genDirFds.has(fd)) genDirFsyncs++;
      fsyncSync(fd);
    },
  };
  const counted = new AppearanceStore(directory, resources, { fileOperations: ops });
  await counted.update({ mode: 'light', density: 'compact', reduceMotion: true });
  assert.equal(genDirFsyncs, 1, 'generation directory should be fsynced exactly once for all 3 files');

  // Production async path with deferred retention serializes rapid updates and removes expired generations.
  const prod = setup(t);
  const fast = new AppearanceStore(prod.directory, prod.resources);
  await fast.update({ mode: 'light', density: 'compact', reduceMotion: true }, { deferRetention: true });
  const firstGen = generation(prod.directory);
  await fast.update({ mode: 'system', density: 'spacious', reduceMotion: false }, { deferRetention: true });
  const secondGen = generation(prod.directory);
  await fast.update({ mode: 'dark', density: 'comfortable', reduceMotion: true }, { deferRetention: true });
  const thirdGen = generation(prod.directory);
  await fast.flushRetention();

  assert.equal(lstatSync(firstGen, { throwIfNoEntry: false }), undefined, 'expired first generation must be cleaned up after flushRetention');
  assert.ok(lstatSync(secondGen).isDirectory(), 'previous generation must be retained');
  assert.ok(lstatSync(thirdGen).isDirectory(), 'active generation must be retained');
  assert.deepEqual(new AppearanceStore(prod.directory, prod.resources).value, fast.value);
});
