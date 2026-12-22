import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs, { appendFileSync, linkSync, lstatSync, mkdirSync, renameSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { Worker } from 'node:worker_threads';
import { codexRemovalGuard, matches, scanCodexDisk, sameCodexFile, sameCodexFiles, sameCodexFolders } from '../electron/codex-disk';
import { volumeAddon } from '../electron/native-volume';
import { incomplete } from '../electron/codex-storage-list';
import { readStorageDisk } from '../electron/codex-storage-read';
import { directoryIdentity } from '../electron/file-publication';
import { temporary } from './helpers';

const header = (id: string, fields: Record<string, unknown> = {}) =>
  JSON.stringify({ type: 'session_meta', payload: { id, cwd: '/example/작업', ...fields } }) + '\n';

test('inventory measures active and archived copies, retaining only first-line metadata', async t => {
  const root = directoryIdentity(temporary(t)), id = randomUUID();
  const empty = await scanCodexDisk(root);
  assert.deepEqual(empty.files, []); assert.ok(await sameCodexFolders(root, empty));
  const folder = join(root.path, 'sessions/2026/10/21'), archive = join(root.path, 'archived_sessions');
  mkdirSync(folder, { recursive: true }); mkdirSync(archive);
  const path = join(folder, `rollout-2026-10-21T12-34-56-${id}.jsonl`);
  const first = header(id, { session_id: id, base_instructions: '합성'.repeat(12000) });
  writeFileSync(path, Buffer.concat([Buffer.from(first), Buffer.from([255]), Buffer.from(header(randomUUID()))]));
  truncateSync(path, 2 * 1024 * 1024);
  writeFileSync(join(archive, `rollout-${id}.jsonl`), header(id));
  writeFileSync(join(root.path, `rollout-${id}.jsonl`), header(id));
  writeFileSync(join(folder, '.DS_Store'), 'ignored');
  mkdirSync(join(folder, 'not-a-file.jsonl'));
  assert.equal(await sameCodexFolders(root, empty), false);
  const { files, complete } = await scanCodexDisk(root);
  assert.ok(complete); assert.equal(files.length, 2);
  assert.equal(files.filter(file => file.archived).length, 1);
  for (const file of files) {
    const stat = lstatSync(join(root.path, file.relative), { bigint: true });
    assert.equal(file.bytes, Number(stat.size)); assert.equal(file.allocatedBytes, Number(stat.blocks) * 512);
    assert.equal(file.modifiedAt, Number((stat.mtimeNs + 999_999n) / 1_000_000n)); assert.equal(file.ino, String(stat.ino));
    assert.equal(file.dev, String(stat.dev)); assert.equal(file.stamp, `${stat.mode}:${stat.mtimeNs}:${stat.ctimeNs}`);
    assert.equal(file.id, id); assert.equal(file.physicalId, id); assert.equal(file.cwd, '/example/작업');
    assert.deepEqual(file.parents, []); assert.equal(file.issue, undefined);
    assert.ok(await sameCodexFile(root, file));
  }
  assert.ok(!JSON.stringify(files).includes('합성'));
});

test('a file modified just after a retention boundary stays newer than the cutoff', async t => {
  const root = directoryIdentity(temporary(t)), dir = join(root.path, 'sessions');
  mkdirSync(dir);
  const cutoff = Date.parse('2026-10-31T09:00:00Z');
  const id = randomUUID(), path = join(dir, `rollout-${id}.jsonl`);
  writeFileSync(path, header(id));
  for (const offset of [0, 0.5]) {
    const seconds = (cutoff + offset) / 1000;
    fs.utimesSync(path, seconds, seconds);
    const [file] = (await scanCodexDisk(root)).files;
    assert.equal(file.modifiedAt, cutoff + Math.ceil(offset));
    assert.ok(await sameCodexFile(root, file));
  }
});

test('relationships survive ID mismatches, forks, tree and subagent metadata without scanning arbitrary fields', async t => {
  const root = directoryIdentity(temporary(t)), dir = join(root.path, 'sessions');
  mkdirSync(dir);
  const [id, base, parent, fork, tree, attached, side, physical] = Array.from({ length: 8 }, () => randomUUID());
  const fields = {
    history_mode: 'paginated', history_base: { thread_id: base, end_byte_offset: 0, end_ordinal_exclusive: 1 },
    parent_thread_id: parent, session_id: tree, forked_from_id: fork,
    source: { subagent: { thread_spawn: { parent_thread_id: parent } } },
    attached_to_thread_id: attached, side_chat: { thread_id: side },
    tools: [{ parent_thread_id: randomUUID() }],
  };
  for (const key of [physical, id]) writeFileSync(join(dir, `rollout-${key}.jsonl`), header(id, fields));
  const { files } = await scanCodexDisk(root);
  assert.equal(files.length, 2);
  for (const file of files) {
    assert.equal(file.id, id); assert.equal(file.referencesKnown, true);
    assert.deepEqual(new Set(file.parents), new Set([base, parent, tree, fork, attached, side]));
    assert.equal(file.issue, file.physicalId === physical ? 'unrecognized' : undefined);
  }
});

test('a fork or an attached thread depends on its source without making the whole inventory incomplete', async t => {
  const root = directoryIdentity(temporary(t)), dir = join(root.path, 'sessions');
  mkdirSync(dir);
  const source = randomUUID(), fork = randomUUID(), attached = randomUUID();
  // Fields and value types as Codex 0.179.0 records them for thread/fork.
  const fields = {
    forked_from_id: source, forked_from_ordinal_exclusive: 27, history_mode: 'paginated',
    history_base: { thread_id: source, end_ordinal_exclusive: 27, end_byte_offset: 85925 },
  };
  writeFileSync(join(dir, `rollout-${source}.jsonl`), header(source, { history_mode: 'paginated' }));
  writeFileSync(join(dir, `rollout-${fork}.jsonl`), header(fork, fields));
  writeFileSync(join(dir, `rollout-${attached}.jsonl`), header(attached, { ...fields, attached_thread: true }));
  const disk = await scanCodexDisk(root);
  assert.equal(incomplete(disk), false);
  for (const id of [fork, attached]) {
    const file = disk.files.find(value => value.id === id)!;
    assert.equal(file.issue, undefined);
    assert.deepEqual(file.parents, [source]);
  }
  // A fork that does not name its source can hide a dependency.
  writeFileSync(join(dir, `rollout-${fork}.jsonl`), header(fork, { forked_from_ordinal_exclusive: 27 }));
  assert.equal(incomplete(await scanCodexDisk(root)), true);
});

test('a physical base matching the logical ID is distinct from a self session_id', async t => {
  const root = directoryIdentity(temporary(t)), dir = join(root.path, 'sessions');
  mkdirSync(dir);
  const id = randomUUID();
  writeFileSync(join(dir, `rollout-${randomUUID()}.jsonl`), header(id, {
    history_mode: 'paginated', history_base: { thread_id: id, end_byte_offset: 1, end_ordinal_exclusive: 1 },
  }));
  writeFileSync(join(dir, `rollout-${id}.jsonl`), header(id, { session_id: id }));
  const { files } = await scanCodexDisk(root);
  assert.deepEqual(files.find(file => file.physicalId !== id)?.parents, [id]);
  assert.deepEqual(files.find(file => file.physicalId === id)?.parents, []);
});

test('isolates incomplete and unrecognized records from folder traversal failures', async t => {
  const root = directoryIdentity(temporary(t)), dir = join(root.path, 'sessions');
  mkdirSync(dir);
  const id = randomUUID(), invalid = [
    header(id, { cwd: undefined }), header(id, { parent_thread_id: 'unknown' }),
    header(id, { history_base: { thread_id: randomUUID() } }), '{bad}\n',
  ];
  for (const [index, line] of invalid.entries()) {
    const sub = join(dir, String(index)); mkdirSync(sub); writeFileSync(join(sub, `rollout-${id}.jsonl`), line);
  }
  writeFileSync(join(dir, 'custom.jsonl'), header(id));
  writeFileSync(join(dir, `rollout-${id}.jsonl`), header(id).trimEnd());
  writeFileSync(join(dir, `rollout-${randomUUID()}.jsonl`), ' '.repeat(512 * 1024));
  const { files, complete, unreadable } = await scanCodexDisk(root);
  assert.ok(complete); assert.equal(unreadable, 0);
  assert.equal(files.filter(f => f.issue === 'incomplete').length, 2);
  assert.equal(files.filter(f => f.issue === 'unrecognized').length, invalid.length + 1);
  for (const file of files) assert.equal(await sameCodexFile(root, file), false);
});

test('inventory streams large instructions through split UTF-8 and keeps late references only', async t => {
  const root = directoryIdentity(temporary(t)), dir = join(root.path, 'sessions');
  const [id, parent, branch, tree, side] = Array.from({ length: 5 }, () => randomUUID());
  mkdirSync(dir);
  const path = join(dir, `rollout-${id}.jsonl`);
  const prefix = '{"type":"session_meta","payload":{"base_instructions":"';
  writeFileSync(path, prefix.padEnd(4095, ' ') + '가');
  const part = 'x'.repeat(64 * 1024);
  for (let i = 0; i < 160; i++) appendFileSync(path, part);
  const fields = {
    id, cwd: '/work', session_id: tree, history_mode: 'paginated',
    history_base: { thread_id: parent, end_byte_offset: 0, end_ordinal_exclusive: 1 },
    source: { subagent: { thread_spawn: { parent_thread_id: branch } } },
    side_chat: { thread_id: side }, tools: [{ parent_thread_id: randomUUID() }],
  };
  appendFileSync(path, '",' + JSON.stringify(fields).slice(1) + '}\r\n');
  appendFileSync(path, Buffer.from([255, 10]));
  const abort = new AbortController();
  const reads = t.mock.method(fs, 'readSync');
  syncBuiltinESMExports();
  try {
    const pending = scanCodexDisk(root, abort.signal);
    abort.abort();
    await assert.rejects(pending, { name: 'AbortError' });
    const bytes = reads.mock.calls.reduce((sum, call) => sum + Number(call.result), 0);
    assert.ok(bytes > 0 && bytes <= 1024 * 1024);
  } finally { reads.mock.restore(); syncBuiltinESMExports(); }
  const { files: [file] } = await scanCodexDisk(root);
  assert.ok(await sameCodexFile(root, file));
  assert.equal(file.cwd, '/work');
  assert.deepEqual(new Set(file.parents), new Set([parent, branch, tree, side]));
  assert.ok(JSON.stringify(file).length < 1024);
});

test('ambiguous, malformed and excessively nested metadata never yields trusted references', async t => {
  const root = directoryIdentity(temporary(t)), dir = join(root.path, 'sessions');
  mkdirSync(dir);
  const ref = randomUUID();
  const cases = [
    String.raw`"parent_id":"${ref}","parent_\u0069d":null`,
    `"source":{"subagent":{"thread_spawn":{"parent_thread_id":"${ref}","parent_thread_id":null}}}`,
    '"subagent_history_start_ordinal":1',
    '"source":"' + 'x'.repeat(25 * 1024) + '"',
    '"parent_thread_id":[]',
    String.raw`"tools":[{"ignored":"\q"}]`,
    '"tools":' + '['.repeat(65) + ']'.repeat(65),
    '"' + 'x'.repeat(257) + '":true',
    Array.from({ length: 257 }, (_, i) => `"extra${i}":false`).join(','),
    Array.from({ length: 128 }, (_, i) => `"parent${i}":{"id":"${ref}"}`).join(','),
  ];
  for (const fields of cases) {
    const id = randomUUID();
    writeFileSync(join(dir, `rollout-${id}.jsonl`),
      `{"type":"session_meta","payload":{"id":"${id}","cwd":"/work",${fields}}}\n`);
  }
  const result = await scanCodexDisk(root);
  assert.equal(result.files.length, cases.length);
  for (const file of result.files) {
    assert.equal(file.issue, 'unrecognized');
    assert.ok(!file.referencesKnown);
    assert.equal(await sameCodexFile(root, file), false);
  }
});

test('rejects links, replacements and modified files and never follows linked folders', async t => {
  const root = directoryIdentity(temporary(t)), dir = join(root.path, 'sessions'), other = temporary(t);
  mkdirSync(dir);
  const id = randomUUID(), path = join(dir, `rollout-${id}.jsonl`);
  writeFileSync(path, header(id));
  const [file] = (await scanCodexDisk(root)).files;
  appendFileSync(path, '\n');
  assert.equal(await sameCodexFile(root, file), false);
  renameSync(path, join(other, 'original')); writeFileSync(path, header(id));
  assert.equal(await sameCodexFile(root, file), false);
  const [replacement] = (await scanCodexDisk(root)).files;
  assert.ok(await sameCodexFile(root, replacement));
  assert.equal(await sameCodexFile({ ...root, ino: '-1' }, replacement), false);
  linkSync(path, join(other, 'copy'));
  assert.equal(await sameCodexFile(root, replacement), false);
  symlinkSync(path, join(dir, 'alias.jsonl')); symlinkSync(other, join(dir, 'nested'));
  symlinkSync(other, join(root.path, 'archived_sessions'));
  writeFileSync(join(other, `rollout-${randomUUID()}.jsonl`), header(id));
  const result = await scanCodexDisk(root);
  assert.equal(result.complete, false); assert.equal(result.unreadable, 2);
  assert.equal(await sameCodexFolders(root, result), false);
  assert.deepEqual(result.files.map(f => f.issue), ['linked', 'linked']);
});

test('a write during header read invalidates the candidate and the reader stops at the first chunk', async t => {
  const root = directoryIdentity(temporary(t)), dir = join(root.path, 'sessions'), id = randomUUID();
  mkdirSync(dir);
  const path = join(dir, `rollout-${id}.jsonl`);
  writeFileSync(path, header(id)); truncateSync(path, 1024 * 1024);
  const read = fs.readSync;
  let bytes = 0;
  const observed = t.mock.method(fs, 'readSync', (...args: Parameters<typeof fs.readSync>) => {
    const size = (read as (...values: any[]) => number)(...args);
    if (!bytes) appendFileSync(path, '\n');
    bytes += size;
    return size;
  });
  syncBuiltinESMExports();
  try {
    const inventory = await scanCodexDisk(root);
    assert.equal(inventory.files[0].issue, 'changed');
    assert.ok(!inventory.files[0].referencesKnown);
    assert.equal(bytes, 4096);
  } finally { observed.mock.restore(); syncBuiltinESMExports(); }
});

test('one inaccessible file is distinct from an unreadable directory', async t => {
  const root = directoryIdentity(temporary(t)), dir = join(root.path, 'sessions'), id = randomUUID();
  mkdirSync(dir);
  const path = join(dir, `rollout-${id}.jsonl`);
  writeFileSync(path, header(id));
  const open = fs.openSync;
  const blocked = t.mock.method(fs, 'openSync', (...args: Parameters<typeof open>) => {
    if (args[0] === path) throw Object.assign(new Error('unavailable'), { code: 'EACCES' });
    return open(...args);
  });
  syncBuiltinESMExports();
  try {
    const result = await scanCodexDisk(root);
    assert.equal(result.files[0].issue, 'unreadable');
    assert.equal(result.unreadable, 0); assert.ok(result.complete);
  } finally { blocked.mock.restore(); syncBuiltinESMExports(); }
});

test('preserved transcripts and drafts protect known relationships without becoming eligible files', async t => {
  const root = directoryIdentity(temporary(t)), dir = join(root.path, 'sessions'), id = randomUUID(), parent = randomUUID();
  mkdirSync(dir);
  const draft = '.swapdesk-draft-' + randomUUID();
  for (const name of ['.swapdesk-preserved-' + randomUUID(), draft, '.discard-' + randomUUID() + '-' + draft]) {
    writeFileSync(join(dir, name), header(id, { parent_thread_id: parent, cwd: undefined }));
  }
  writeFileSync(join(dir, '.swapdesk-draft-' + randomUUID()), '{');
  const inventory = await scanCodexDisk(root);
  assert.ok(inventory.complete); assert.equal(inventory.files.length, 4);
  const known = inventory.files.filter(row => row.referencesKnown);
  assert.equal(known.length, 3);
  for (const file of known) {
    assert.equal(file.issue, 'unrecognized');
    assert.equal(file.physicalId, undefined); assert.equal(file.id, id);
    assert.deepEqual(file.parents, [parent]); assert.equal(await sameCodexFile(root, file), false);
  }
  assert.equal(inventory.files.find(row => !row.referencesKnown)?.issue, 'incomplete');
});

test('directory checks include absent roots, nested entries and moves while file checks cover in-place edits', async t => {
  const root = directoryIdentity(temporary(t)), folder = join(root.path, 'sessions/2026/10'), id = randomUUID();
  mkdirSync(folder, { recursive: true });
  const path = join(folder, `rollout-${id}.jsonl`);
  writeFileSync(path, header(id));
  const initial = structuredClone(await scanCodexDisk(root));
  assert.ok(await sameCodexFolders(root, initial));
  appendFileSync(path, 'change');
  assert.ok(await sameCodexFolders(root, initial)); assert.equal(await sameCodexFile(root, initial.files[0]), false);
  const second = randomUUID(), another = join(folder, `rollout-${second}.jsonl`);
  writeFileSync(another, header(second, { parent_thread_id: id }));
  assert.equal(await sameCodexFolders(root, initial), false);
  const beforeArchive = await scanCodexDisk(root), archive = join(root.path, 'archived_sessions');
  mkdirSync(archive);
  assert.equal(await sameCodexFolders(root, beforeArchive), false);
  const beforeMove = await scanCodexDisk(root);
  renameSync(another, join(archive, `rollout-${second}.jsonl`));
  assert.equal(await sameCodexFolders(root, beforeMove), false);
});

test('an aborted walk never returns a partially enumerated inventory', async t => {
  const root = directoryIdentity(temporary(t)), dir = join(root.path, 'sessions');
  mkdirSync(dir);
  for (let index = 0; index < 65; index++) writeFileSync(join(dir, String(index)), '');
  const abort = new AbortController();
  const pending = scanCodexDisk(root, abort.signal);
  abort.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  await assert.rejects(scanCodexDisk(root, abort.signal), { name: 'AbortError' });
  await assert.rejects(sameCodexFolders(root, await scanCodexDisk(root), abort.signal), { name: 'AbortError' });
});

test('storage worker preserves inventory details and never accepts a partial transfer', async t => {
  const root = directoryIdentity(temporary(t)), folder = join(root.path, 'sessions');
  mkdirSync(folder);
  for (let i = 0; i < 513; i++) {
    const sub = join(folder, String(i)), id = randomUUID();
    mkdirSync(sub);
    writeFileSync(join(sub, 'rollout-' + id + '.jsonl'), header(id));
  }
  symlinkSync(folder, join(folder, 'linked-directory'));
  const expected = await scanCodexDisk(root);
  assert.equal(expected.files.length, 513);
  assert.equal(expected.folders.length, 515);
  assert.equal(expected.unreadable, 1);
  assert(!expected.complete);
  assert.deepEqual(await readStorageDisk(root, new AbortController().signal), expected);

  const abort = new AbortController(), post = Worker.prototype.postMessage;
  let fault = false;
  t.mock.method(Worker.prototype, 'postMessage', function (this: Worker, ...args: Parameters<typeof post>) {
    if (args[0] === 'next') {
      if (!fault) return abort.abort();
      if (this.emit('messageerror', new Error('fixture'))) return;
    }
    return post.apply(this, args);
  });
  await assert.rejects(readStorageDisk(root, abort.signal), error => error === abort.signal.reason);
  fault = true;
  await assert.rejects(readStorageDisk(root, new AbortController().signal), /Codex 대화 파일/);
});

test('batch updates only its own parent stamp and ignores changes to the root index', async t => {
  const root = directoryIdentity(temporary(t)), folder = join(root.path, 'sessions/2026/10/31');
  mkdirSync(folder, { recursive: true });
  mkdirSync(join(folder, 'nested'));
  writeFileSync(join(folder, '.DS_Store'), 'ignored');
  writeFileSync(join(folder, '.swapdesk-preserved-' + randomUUID()), header(randomUUID()));
  for (let i = 0; i < 2; i++) {
    const id = randomUUID();
    writeFileSync(join(folder, `rollout-${id}.jsonl`), header(id));
  }
  const disk = await scanCodexDisk(root), original = structuredClone(disk);
  const { sameFolders, changedAfterRemoval } = codexRemovalGuard(disk);
  assert.ok(await sameFolders(root));
  for (const file of disk.files.filter(f => !f.issue)) {
    renameSync(join(root.path, file.relative), join(root.path, file.id!));
    appendFileSync(join(root.path, 'session_index.jsonl'), '{}\n');
    assert.equal(await changedAfterRemoval(root, structuredClone(file)), false);
    assert.ok(await sameFolders(root));
  }
  assert.deepEqual(disk, original);
  assert.equal(await sameCodexFolders(root, disk), false);
  const id = randomUUID();
  writeFileSync(join(folder, 'nested', `rollout-${id}.jsonl`), header(id));
  assert.equal(await sameFolders(root), false);
});

test('batch stops on collateral changes or name reuse, including in the expected parent', async t => {
  for (const change of ['missing', 'renamed', 'replaced', 'rewritten', 'elsewhere', 'recreated', 'additional', 'new folder', 'untouched']) {
    const root = directoryIdentity(temporary(t)), folder = join(root.path, 'sessions'), archive = join(root.path, 'archived_sessions');
    mkdirSync(folder); mkdirSync(archive);
    const id = randomUUID(), peer = randomUUID();
    const target = join(folder, `rollout-${id}.jsonl`), other = join(change === 'elsewhere' ? archive : folder, `rollout-${peer}.jsonl`);
    writeFileSync(target, header(id)); writeFileSync(other, header(peer));
    const disk = await scanCodexDisk(root), file = disk.files.find(f => f.id === id)!;
    const { sameFolders, changedAfterRemoval } = codexRemovalGuard(disk);
    if (change !== 'untouched') renameSync(target, join(root.path, id));
    if (change === 'recreated') writeFileSync(target, header(id));
    if (change === 'missing' || change === 'replaced') renameSync(other, join(root.path, peer));
    if (change === 'replaced') writeFileSync(other, header(peer));
    if (change === 'renamed') renameSync(other, join(folder, 'different.jsonl'));
    if (change === 'rewritten' || change === 'elsewhere') writeFileSync(other, header(randomUUID()));
    if (change === 'additional') writeFileSync(join(folder, '.swapdesk-draft-' + randomUUID()), header(id));
    if (change === 'new folder') mkdirSync(join(folder, 'new'));
    assert.equal(await changedAfterRemoval(root, file), true, change);
    assert.equal(await sameFolders(root), false, change);
  }
});

test('removal rechecks peers in nontrivial parent paths and stops on links or a racing folder change', async t => {
  for (const change of ['unchanged', 'symlink', 'hardlink', 'appeared', 'redirected']) {
    const root = directoryIdentity(temporary(t)), folder = join(root.path, 'sessions', '... #研究 %20');
    mkdirSync(folder, { recursive: true });
    const id = randomUUID(), peer = randomUUID();
    const target = join(folder, `rollout-${id}.jsonl`), other = join(folder, `rollout-${peer}.jsonl`);
    writeFileSync(target, header(id)); writeFileSync(other, header(peer));
    for (let i = 0; i < 64; i++) writeFileSync(join(folder, String(i)), '');
    const disk = await scanCodexDisk(root), guard = codexRemovalGuard(disk);
    assert.ok(await guard.sameFolders(root));
    renameSync(target, join(root.path, id));
    if (change === 'symlink') {
      renameSync(other, join(root.path, peer));
      symlinkSync(join(root.path, peer), other);
    }
    if (change === 'hardlink') linkSync(other, join(root.path, peer));
    const pending = guard.changedAfterRemoval(root, disk.files.find(file => file.id === id)!);
    if (change === 'appeared') writeFileSync(join(folder, 'later.jsonl'), header(randomUUID()));
    if (change === 'redirected') {
      renameSync(folder, join(root.path, 'original'));
      symlinkSync(join(root.path, 'original'), folder);
    }
    assert.equal(await pending, change !== 'unchanged', change);
    assert.equal(await guard.sameFolders(root), change === 'unchanged', change);
  }
});

test('interrupted batch checks cannot advance the approved snapshot', async t => {
  const root = directoryIdentity(temporary(t)), folder = join(root.path, 'sessions');
  mkdirSync(folder);
  const id = randomUUID(), target = join(folder, `rollout-${id}.jsonl`);
  writeFileSync(target, header(id));
  for (let i = 0; i < 64; i++) writeFileSync(join(folder, String(i)), '');
  const disk = await scanCodexDisk(root), guard = codexRemovalGuard(disk);
  renameSync(target, join(root.path, id));
  const abort = new AbortController();
  const pending = guard.changedAfterRemoval(root, disk.files[0], abort.signal);
  abort.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(await guard.sameFolders(root), false);
  assert.equal(await codexRemovalGuard(disk).changedAfterRemoval(root, disk.files[0]), false);
});

test('a native metadata batch makes the same decision as an individual stat, including time rounding and links', async t => {
  assert.equal(typeof volumeAddon()?.sameRollouts, 'function');
  const root = directoryIdentity(temporary(t)), folder = join(root.path, 'sessions', '기록 : 1\n☁');
  mkdirSync(folder, { recursive: true });
  const id = randomUUID(), path = join(folder, `rollout-${id}.jsonl`);
  writeFileSync(path, header(id));
  fs.utimesSync(path, 1725600000, 1725600000.00037);
  const [file] = (await scanCodexDisk(root)).files;
  const observed = lstatSync(path, { bigint: true });
  assert.ok(matches(file, observed));
  assert.equal(await sameCodexFiles(root, [file]), true);
  for (const diff of [{ dev: '0' }, { ino: '0' }, { bytes: file.bytes + 1 }, { allocatedBytes: file.allocatedBytes + 512 },
    { modifiedAt: file.modifiedAt - 1 }, { stamp: `${observed.mode}:${observed.mtimeNs + 1n}:${observed.ctimeNs}` },
    { stamp: `${observed.mode}:${observed.mtimeNs}:${observed.ctimeNs + 1n}` }, { stamp: `0:${observed.mtimeNs}:${observed.ctimeNs}` }]) {
    const other = { ...file, ...diff };
    assert.equal(matches(other, observed), false);
    assert.equal(await sameCodexFiles(root, [other]), false);
  }
  linkSync(path, join(root.path, 'second'));
  const [linked] = (await scanCodexDisk(root)).files;
  assert.equal(await sameCodexFiles(root, [linked]), false);
});

test('removals check files beyond the first batch outside the affected folder', async t => {
  const root = directoryIdentity(temporary(t)), folder = join(root.path, 'sessions'), archive = join(root.path, 'archived_sessions');
  mkdirSync(folder); mkdirSync(archive);
  for (let i = 0; i < 259; i++) {
    const id = randomUUID();
    writeFileSync(join(i < 2 ? folder : archive, `rollout-${id}.jsonl`), header(id));
  }
  const disk = await scanCodexDisk(root);
  disk.files.sort((a, b) => Number(a.archived) - Number(b.archived));
  const [first, second] = disk.files, peer = disk.files.at(-1)!;
  const guard = codexRemovalGuard(disk), signal = new AbortController().signal;
  const stop = new AbortController();
  const interrupted = guard.sameFiles(root, stop.signal);
  stop.abort();
  await assert.rejects(interrupted, { name: 'AbortError' });
  assert.ok(await guard.sameFiles(root, signal));
  renameSync(join(root.path, first.relative), join(root.path, first.id!));
  assert.equal(await guard.changedAfterRemoval(root, first), false);
  assert.ok(await guard.sameFiles(root, signal));
  appendFileSync(join(root.path, peer.relative), 'change');
  assert.equal(await guard.sameFiles(root, signal), false);
  renameSync(join(root.path, second.relative), join(root.path, second.id!));
  assert.equal(await guard.changedAfterRemoval(root, second), true);
});
