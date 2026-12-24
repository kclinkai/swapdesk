import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import fs, { appendFileSync, chmodSync, copyFileSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, writeFileSync, symlinkSync, existsSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import { buildSync } from 'esbuild';
import { TerminalFileNative } from '../electron/integration-files';
import { temporary } from './helpers';
import { assertPublicationHistory, authenticateProfileRegistryPublicationHistory, directoryIdentity, prepareFilePublication, readFileSnapshot, readFileReference, streamFileReference, fileReferenceExtends, matchingFilePrefixes, unchangedSnapshot, setFileReferenceGuard, setPublicationTransport, publicationBinary, rebindProfileRegistryPublicationHistory, rebindRestoredPublications, reconcilePublication, invalidatePublication, moveWorkspaceEntry, adoptWorkspaceFolder } from '../electron/file-publication';

let harness: string;
test('transcript snapshots enforce their owner byte bound and refuse nonregular leaves', t => {
  const root = temporary(t), path = join(root, 'transcript.jsonl'); writeFileSync(path, '12345');
  assert.throws(() => readFileSnapshot(root, path, false, 4), /읽기 한도/);
  assert.equal(readFileSnapshot(root, path, false, 5)!.bytes.toString(), '12345');
  assert.throws(() => readFileSnapshot(root, path, false, NaN));
  const fifo = join(root, 'fifo'); execFileSync('/usr/bin/mkfifo', [fifo]);
  const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e',
    'import {readFileSnapshot} from "./electron/file-publication.ts"; try {readFileSnapshot(process.argv[1],process.argv[2]); process.exitCode=2;} catch { console.log("refused"); }', root, fifo],
  { cwd: process.cwd(), encoding: 'utf8', timeout: 3000 });
  assert.equal(result.error, undefined); assert.equal(result.status, 0); assert.match(result.stdout, /refused/);
  assert.equal(readFileSync(path, 'utf8'), '12345');
});
test('streaming references keep bounded chunks and compare the whole prefix across chunk boundaries', t => {
  const root = temporary(t), first = join(root, 'first'), second = join(root, 'second');
  const prefix = Buffer.alloc(2 * 64 * 1024 + 31, 65), suffix = Buffer.from('continued\n');
  writeFileSync(first, prefix); writeFileSync(second, Buffer.concat([prefix, suffix]));
  const chunks: Buffer[] = [], longer = readFileReference(root, second, false, chunk => chunks.push(chunk))!;
  const shorter = readFileReference(root, first)!;
  assert.equal(longer.size, prefix.length + suffix.length); assert.equal('bytes' in longer, false);
  assert.ok(chunks.length > 1 && chunks.every(chunk => chunk.length <= 64 * 1024));
  assert.equal(longer.digest, createHash('sha256').update(Buffer.concat(chunks)).digest('hex'));
  assert.equal(fileReferenceExtends(longer, shorter), true); assert.equal(fileReferenceExtends(shorter, longer), false);
  const divergent = Buffer.from(prefix); divergent[64 * 1024] = 66; writeFileSync(first, divergent);
  assert.equal(fileReferenceExtends(longer, readFileReference(root, first)!), false);
  assert.equal(unchangedSnapshot(shorter), false);
  assert.throws(() => streamFileReference(shorter, () => {}), /변경/);
});
test('one complete scan checks every prefix length and detects changes beyond the longest prefix', t => {
  const root = temporary(t), path = join(root, 'large'), block = 64 * 1024;
  const bytes = Buffer.alloc(4 * block + 1, 65); bytes[block] = 66;
  writeFileSync(path, bytes);
  const reference = readFileReference(root, path)!;
  const candidates = [0, block + 1, block, block - 1, 2 * block + 59, bytes.length].map(size => ({
    ...reference, size, digest: createHash('sha256').update(bytes.subarray(0, size)).digest('hex'),
  }));
  const different = { ...candidates[1], digest: candidates[2].digest };
  let chunks = 0;
  setFileReferenceGuard(streaming => { if (streaming) chunks++; });
  try {
    const matches = matchingFilePrefixes(reference, [...candidates, different, { ...reference, size: bytes.length + 1 }]);
    assert.deepEqual(matches, new Set(candidates));
    assert.equal(chunks, Math.ceil(bytes.length / block));
  } finally { setFileReferenceGuard(); }
  bytes[bytes.length - 1] = 67; writeFileSync(path, bytes);
  assert.throws(() => matchingFilePrefixes(reference, candidates.slice(0, -1)), /변경/);
});
test('streaming consumers borrow one bounded buffer while standalone callbacks retain all bytes', t => {
  const root = temporary(t), path = join(root, 'source'), bytes = Buffer.alloc(3 * 64 * 1024 + 11, 65);
  bytes[64 * 1024] = 66; bytes[bytes.length - 1] = 67; writeFileSync(path, bytes);
  const borrowed = new Set<ArrayBufferLike>(), hash = createHash('sha256');
  const reference = readFileReference(root, path, false, { push(chunk) { borrowed.add(chunk.buffer); hash.update(chunk); } })!;
  assert.equal(borrowed.size, 1); assert.equal(hash.digest('hex'), reference.digest);
  const retained: Buffer[] = [];
  streamFileReference(reference, chunk => retained.push(chunk));
  assert.deepEqual(Buffer.concat(retained), bytes);
});
test('streaming reads reject append and inode replacement while retaining both originals', t => {
  const root = temporary(t), path = join(root, 'source'); writeFileSync(path, Buffer.alloc(128 * 1024, 65));
  let changed = false;
  assert.throws(() => readFileReference(root, path, false, () => { if (!changed) { changed = true; appendFileSync(path, 'late'); } }), /변경/);
  const before = readFileReference(root, path)!;
  changed = false;
  assert.throws(() => streamFileReference(before, () => { if (!changed) { changed = true; renameSync(path, path + '.retained'); writeFileSync(path, 'replacement'); } }), /변경/);
  assert.equal(readFileSync(path, 'utf8'), 'replacement'); assert.equal(readFileSync(path + '.retained').length, 128 * 1024 + 4);
});
test('streaming read cancellation remains cancellation when rechecking a reference', t => {
  const root = temporary(t), path = join(root, 'source'); writeFileSync(path, 'unchanged');
  const reference = readFileReference(root, path)!;
  setFileReferenceGuard(() => { throw new Error('cancelled'); });
  try { assert.throws(() => unchangedSnapshot(reference), /cancelled/); }
  finally { setFileReferenceGuard(); }
});
before(t => {
  harness = join(temporary(t as import('node:test').TestContext), 'publication-harness');
  const result = spawnSync('/usr/bin/xcrun', ['clang', '-std=c11', '-Wall', '-Wextra', '-Werror', '-Wno-deprecated-declarations', 'tests/fixtures/publication-harness.c', '-o', harness], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});
function fixture(t: any, exists = true) {
  const root = temporary(t), path = join(root, 'sessions/chat.jsonl'); mkdirSync(join(root, 'sessions'));
  if (exists) writeFileSync(path, 'common\n');
  return { root, path, previous: readFileSnapshot(root, path, true), bytes: Buffer.from('common\ncontinued\n') };
}
function raced(t: any, action: string, exists = true) {
  const f = fixture(t, exists);
  const original = process.env.RELAY_PUBLICATION_TEST_ACTION;
  process.env.RELAY_PUBLICATION_TEST_ACTION = action;
  try { assert.throws(() => prepareFilePublication(f.root, f.path, f.bytes, f.previous, [], undefined, 'transcript', harness).publish()); }
  finally { if (original === undefined) delete process.env.RELAY_PUBLICATION_TEST_ACTION; else process.env.RELAY_PUBLICATION_TEST_ACTION = original; }
  return f;
}
function versions(f: {root: string;path: string}) { return readdirSync(join(f.root, 'sessions')).map(name => readFileSync(join(f.root, 'sessions', name), 'utf8')); }
test('production native executable publishes exclusively and retains the actual replaced inode', t => {
  const f = fixture(t, false); prepareFilePublication(f.root, f.path, f.bytes, null).publish();
  const original = readFileSnapshot(f.root, f.path)!;
  const receipt = prepareFilePublication(f.root, f.path, Buffer.from('common\ncontinued\nmore\n'), original).publish()!;
  const record = JSON.parse(readFileSync(receipt, 'utf8'));
  assert.equal(record.phase, 'verified');
  assert.equal(readFileSnapshot(f.root, join(f.root, record.retained))!.ino, original.ino);
  assertPublicationHistory(f.root, f.path);
  const count = readdirSync(join(f.root, '.swapdesk-publications')).length;
  assert.equal(prepareFilePublication(f.root, f.path, readFileSync(f.path), readFileSnapshot(f.root, f.path)).publish(), null);
  assert.equal(readdirSync(join(f.root, '.swapdesk-publications')).length, count);
});
for (const change of ['receipt', 'retained'] as const) test(`batched transcript verification detects a late ${change} change during volume readback`, t => {
  const f = fixture(t), other = join(f.root, 'sessions/other.jsonl');
  const receipt = prepareFilePublication(f.root, f.path, f.bytes, f.previous).publish()!;
  const first = JSON.parse(readFileSync(receipt, 'utf8'));
  writeFileSync(other, 'initial\n');
  const second = prepareFilePublication(f.root, other, Buffer.from('initial\nsecond\n'), readFileReference(f.root, other)).publish()!;
  let raced = false;
  setPublicationTransport(args => {
    assert.equal(args[0], 'identity');
    const result = spawnSync(publicationBinary(), args, { encoding: 'utf8' });
    if (!raced) {
      raced = true;
      if (change === 'receipt') writeFileSync(second, JSON.stringify({ ...JSON.parse(readFileSync(second, 'utf8')), phase: 'conflict' }));
      else appendFileSync(join(f.root, first.retained), 'late\n');
    }
    return result;
  });
  try { assert.throws(() => assertPublicationHistory(f.root, [f.path, other]), /변경|보존/); }
  finally { setPublicationTransport(); }
  assert.ok(raced); assert.deepEqual(readFileSync(f.path), f.bytes); assert.equal(readFileSync(other, 'utf8'), 'initial\nsecond\n');
  assert.throws(() => assertPublicationHistory(f.root, [f.path, other]), /보존/);
});
test('durable publication history tolerates persisted device drift and rejects foreign volume and appended originals', t => {
  const f = fixture(t), receipt = prepareFilePublication(f.root, f.path, f.bytes, f.previous).publish()!;
  const record = JSON.parse(readFileSync(receipt, 'utf8'));
  assert.equal(record.version, 2); assert.match(record.previous.volume, /^[a-f0-9-]{36}$/);
  record.previous.dev = String(BigInt(record.previous.dev) + 1n); record.incoming.dev = record.previous.dev;
  writeFileSync(receipt, JSON.stringify(record)); assertPublicationHistory(f.root, f.path);
  const volume = record.previous.volume; record.previous.volume = randomUUID();
  writeFileSync(receipt, JSON.stringify(record)); assert.throws(() => assertPublicationHistory(f.root, f.path), /보존된 원본/);
  record.previous.volume = volume; writeFileSync(receipt, JSON.stringify(record));
  appendFileSync(join(f.root, record.retained), 'late\n');
  assert.throws(() => assertPublicationHistory(f.root, f.path), /보존된 원본/);
  assert.equal(readFileSync(f.path, 'utf8'), f.bytes.toString());
  assert.equal(readFileSync(join(f.root, record.retained), 'utf8'), 'common\nlate\n');
});
function restored(root: string) {
  const saved = `${root}-saved`; renameSync(root, saved);
  try { execFileSync('/usr/bin/ditto', [saved, root]); } finally { rmSync(saved, { recursive: true, force: true }); }
}
test('an approved recovery adopts restored originals and accepts the next save, but keeps refusing a changed one', async t => {
  const f = fixture(t), other = join(f.root, 'sessions/other.jsonl');
  prepareFilePublication(f.root, f.path, f.bytes, f.previous).publish();
  const latest = Buffer.from('common\ncontinued\nmore\n');
  prepareFilePublication(f.root, f.path, latest, readFileSnapshot(f.root, f.path)).publish();
  writeFileSync(other, 'initial\n');
  const receipt = prepareFilePublication(f.root, other, Buffer.from('initial\nsecond\n'), readFileReference(f.root, other)).publish()!;
  for (let restore = 0; restore < 2; restore++) {
    restored(f.root);
    assert.throws(() => assertPublicationHistory(f.root, f.path), /내용은 같지만 파일이 바뀌었습니다/);
    await rebindRestoredPublications(f.root);
    assertPublicationHistory(f.root, [f.path, other]);
  }
  const records = () => readdirSync(join(f.root, '.swapdesk-publications')).sort().map(name => [name, readFileSync(join(f.root, '.swapdesk-publications', name), 'utf8')]);
  const adopted = records();
  await rebindRestoredPublications(f.root);
  assert.deepEqual(records(), adopted);
  prepareFilePublication(f.root, f.path, Buffer.concat([latest, Buffer.from('next\n')]), readFileSnapshot(f.root, f.path)).publish();
  assertPublicationHistory(f.root, f.path);
  restored(f.root);
  appendFileSync(join(f.root, JSON.parse(readFileSync(receipt, 'utf8')).retained), 'late\n');
  const unchanged = readFileSync(receipt, 'utf8');
  await rebindRestoredPublications(f.root);
  assertPublicationHistory(f.root, f.path);
  assert.throws(() => assertPublicationHistory(f.root, other), /다른 CLI가 내용을 추가/);
  assert.equal(readFileSync(receipt, 'utf8'), unchanged);
});
test('an approved recovery leaves an unfinished save blocked', async t => {
  const f = fixture(t), receipt = prepareFilePublication(f.root, f.path, f.bytes, f.previous).publish()!;
  invalidatePublication(f.root, receipt);
  restored(f.root);
  const before = readFileSync(receipt, 'utf8');
  await rebindRestoredPublications(f.root);
  assert.equal(readFileSync(receipt, 'utf8'), before);
  assert.throws(() => assertPublicationHistory(f.root, f.path), /중단됐거나 충돌/);
});
test('an approved recovery adopts legacy records after the folder is restored', async t => {
  const f = legacyRegistry(t);
  restored(f.root);
  assert.throws(() => assertPublicationHistory(f.root, f.path), /보존된 원본/);
  await rebindRestoredPublications(f.root);
  assertPublicationHistory(f.root, f.path);
  prepareFilePublication(f.root, f.path, Buffer.from('third\n'), readFileSnapshot(f.root, f.path), [], undefined, 'config').publish();
  assertPublicationHistory(f.root, f.path);
});
function legacyRegistry(t: import('node:test').TestContext) {
  const root = temporary(t), path = join(root, 'profile-roots.json');
  prepareFilePublication(root, path, Buffer.from('first\n'), null, [], undefined, 'config').publish();
  prepareFilePublication(root, path, Buffer.from('second\n'), readFileSnapshot(root, path), [], undefined, 'config').publish();
  const records = join(root, '.swapdesk-publications'), receipts = readdirSync(records).map(name => join(records, name));
  for (const path of receipts) {
    const record = JSON.parse(readFileSync(path, 'utf8')); record.version = 1;
    for (const key of ['previous', 'incoming']) if (record[key]) record[key] = { dev: String(BigInt(record[key].dev) + 1n), ino: record[key].ino, digest: record[key].digest };
    writeFileSync(path, JSON.stringify(record) + '\n');
  }
  return { root, path, records, receipts };
}
function registryAnchor(f: ReturnType<typeof legacyRegistry>) {
  const root = directoryIdentity(f.root), result = spawnSync(publicationBinary(), ['identity', root.path, root.dev, root.ino], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return { sourceDev: JSON.parse(readFileSync(f.receipts[0], 'utf8')).incoming.dev as string, volume: JSON.parse(result.stdout).volume as string };
}
test('authenticated registry history is read-only and anchors the complete legacy chain to the observed volume', t => {
  const f = legacyRegistry(t), anchor = registryAnchor(f), snapshot = readFileSnapshot(f.root, f.path)!;
  const before = [f.path, ...f.receipts].map(path => readFileSync(path));
  let reads = 0;
  setPublicationTransport((args, input) => {
    assert.equal(args[0], 'identity'); assert.equal(input, undefined); reads++;
    return spawnSync(publicationBinary(), args, { encoding: 'utf8' });
  });
  try {
    const proof = authenticateProfileRegistryPublicationHistory(snapshot, anchor);
    assert.ok(reads); assert.equal(proof.snapshot, snapshot); assert.equal(proof.guards.length, 3);
    assert.ok(proof.guards.every(unchangedSnapshot));
    assert.equal(authenticateProfileRegistryPublicationHistory(snapshot, anchor).revision, proof.revision);
  } finally { setPublicationTransport(); }
  [f.path, ...f.receipts].forEach((path, index) => assert.deepEqual(readFileSync(path), before[index]));
  assert.equal(readdirSync(f.records).length, 2);
});
test('authenticated registry history keeps publication device consistency across different boot identities', t => {
  const f = legacyRegistry(t), anchor = registryAnchor(f), snapshot = readFileSnapshot(f.root, f.path)!;
  const origin = f.receipts.find(path => !JSON.parse(readFileSync(path, 'utf8')).previous)!;
  const value = JSON.parse(readFileSync(origin, 'utf8')); value.incoming.dev = String(BigInt(anchor.sourceDev) + 1n);
  writeFileSync(origin, JSON.stringify(value) + '\n');
  const proof = authenticateProfileRegistryPublicationHistory(snapshot, anchor);
  assert.ok(proof.guards.every(unchangedSnapshot));
  const head = f.receipts.find(path => path !== origin)!, original = readFileSync(head), receipt = JSON.parse(original.toString('utf8'));
  receipt.previous.dev = value.incoming.dev; writeFileSync(head, JSON.stringify(receipt) + '\n');
  assert.throws(() => authenticateProfileRegistryPublicationHistory(snapshot, anchor));
  writeFileSync(head, original);
  assert.equal(authenticateProfileRegistryPublicationHistory(snapshot, anchor).revision, proof.revision);
});
test('authenticated registry history validates an adopted legacy chain and a new volume-bound live head', t => {
  const f = legacyRegistry(t), anchor = registryAnchor(f);
  rebindProfileRegistryPublicationHistory(readFileSnapshot(f.root, f.path)!);
  const previous = authenticateProfileRegistryPublicationHistory(readFileSnapshot(f.root, f.path)!, anchor);
  prepareFilePublication(f.root, f.path, Buffer.from('third\n'), previous.snapshot, previous.guards, undefined, 'config').publish();
  const snapshot = readFileSnapshot(f.root, f.path)!, proof = authenticateProfileRegistryPublicationHistory(snapshot, anchor);
  assert.ok(proof.guards.some(guard => guard.relative.endsWith('.rebind.json')));
  const headPath = readdirSync(f.records).filter(name => !name.endsWith('.rebind.json')).map(name => join(f.records, name))
    .find(path => JSON.parse(readFileSync(path, 'utf8')).incoming.ino === snapshot.ino)!;
  const head = JSON.parse(readFileSync(headPath, 'utf8')); assert.equal(head.version, 2);
  head.incoming.dev = String(BigInt(head.incoming.dev) + 99n); writeFileSync(headPath, JSON.stringify(head));
  authenticateProfileRegistryPublicationHistory(snapshot, anchor);
  head.incoming.volume = randomUUID(); writeFileSync(headPath, JSON.stringify(head));
  assert.throws(() => authenticateProfileRegistryPublicationHistory(snapshot, anchor), /변경/);
  assert.equal(readFileSync(f.path, 'utf8'), 'third\n');
});
test('authenticated registry history refuses missing history, edited live bytes, and a missing chain origin', t => {
  const f = legacyRegistry(t), anchor = registryAnchor(f), root = temporary(t), path = join(root, 'profile-roots.json');
  writeFileSync(path, 'unpublished\n');
  assert.throws(() => authenticateProfileRegistryPublicationHistory(readFileSnapshot(root, path)!, anchor), /변경/);
  const bytes = readFileSync(f.path); appendFileSync(f.path, 'edited\n');
  assert.throws(() => authenticateProfileRegistryPublicationHistory(readFileSnapshot(f.root, f.path)!, anchor), /변경/);
  writeFileSync(f.path, bytes);
  const origin = f.receipts.find(path => !JSON.parse(readFileSync(path, 'utf8')).previous)!;
  renameSync(origin, join(f.root, 'preserved-origin.json'));
  assert.throws(() => authenticateProfileRegistryPublicationHistory(readFileSnapshot(f.root, f.path)!, anchor), /변경/);
  assert.deepEqual(readFileSync(f.path), bytes);
});
test('authenticated registry history refuses competing heads, disconnected receipts, and incomplete phases', t => {
  const f = legacyRegistry(t), anchor = registryAnchor(f), snapshot = readFileSnapshot(f.root, f.path)!;
  const headPath = f.receipts.find(path => JSON.parse(readFileSync(path, 'utf8')).incoming.ino === snapshot.ino)!;
  const head = JSON.parse(readFileSync(headPath, 'utf8')), bytes = readFileSync(headPath);
  const id = randomUUID(), extraPath = join(f.records, `${id}.json`);
  const extra = { ...head, previous: null, retained: `profile-roots.json.swapdesk-backup-${id}` };
  writeFileSync(extraPath, JSON.stringify(extra));
  assert.throws(() => authenticateProfileRegistryPublicationHistory(snapshot, anchor), /변경/);
  extra.incoming = { ...extra.incoming, ino: String(BigInt(extra.incoming.ino) + 99n) };
  writeFileSync(extraPath, JSON.stringify(extra));
  assert.throws(() => authenticateProfileRegistryPublicationHistory(snapshot, anchor), /변경/);
  renameSync(extraPath, join(f.root, 'preserved-disconnected.json'));
  for (const phase of ['prepared', 'swapped', 'conflict']) {
    writeFileSync(headPath, JSON.stringify({ ...head, phase }));
    assert.throws(() => authenticateProfileRegistryPublicationHistory(snapshot, anchor), /변경/);
  }
  writeFileSync(headPath, bytes); authenticateProfileRegistryPublicationHistory(snapshot, anchor);
});
test('authenticated registry history refuses mismatched anchors, divergent originals, mutable directories, and foreign pins', t => {
  const f = legacyRegistry(t), anchor = registryAnchor(f), snapshot = readFileSnapshot(f.root, f.path)!;
  assert.throws(() => authenticateProfileRegistryPublicationHistory(snapshot, { ...anchor, sourceDev: String(BigInt(anchor.sourceDev) + 1n) }), /변경/);
  assert.throws(() => authenticateProfileRegistryPublicationHistory(snapshot, { ...anchor, volume: randomUUID() }), /변경/);
  chmodSync(f.records, 0o777);
  assert.throws(() => authenticateProfileRegistryPublicationHistory(snapshot, anchor), /변경/);
  chmodSync(f.records, 0o700);
  const receipt = f.receipts.map(path => JSON.parse(readFileSync(path, 'utf8'))).find(receipt => receipt.previous);
  const retained = join(f.root, receipt.retained), original = readFileSync(retained);
  appendFileSync(retained, 'divergent\n');
  assert.throws(() => authenticateProfileRegistryPublicationHistory(snapshot, anchor), /변경/);
  writeFileSync(retained, original); rebindProfileRegistryPublicationHistory(snapshot);
  const pinPath = join(f.records, readdirSync(f.records).find(name => name.endsWith('.rebind.json'))!);
  const pin = JSON.parse(readFileSync(pinPath, 'utf8')); pin.receipt.digest = '0'.repeat(64); writeFileSync(pinPath, JSON.stringify(pin));
  assert.throws(() => authenticateProfileRegistryPublicationHistory(snapshot, anchor), /변경/);
});
test('authenticated registry history rejects aliased receipt leaves and owner cancellation stops before pin publication', t => {
  const f = legacyRegistry(t), anchor = registryAnchor(f), snapshot = readFileSnapshot(f.root, f.path)!;
  linkSync(f.receipts[0], join(f.root, 'receipt-alias'));
  assert.throws(() => authenticateProfileRegistryPublicationHistory(snapshot, anchor), /변경/);
  const before = readdirSync(f.records);
  assert.throws(() => rebindProfileRegistryPublicationHistory(snapshot, undefined, undefined, () => { throw new Error('owner-proof-stale'); }), /owner-proof-stale/);
  assert.deepEqual(readdirSync(f.records), before); assert.equal(readFileSync(f.path, 'utf8'), 'second\n');
});
test('explicit registry adoption pins immutable legacy receipts and original bytes, and rejects stale or foreign pins', t => {
  const f = legacyRegistry(t), snapshot = readFileSnapshot(f.root, f.path)!;
  const originals = f.receipts.map(path => readFileSync(path)); f.receipts.forEach(path => chmodSync(path, 0o400));
  assert.throws(() => assertPublicationHistory(f.root, f.path), /보존된 원본/);
  rebindProfileRegistryPublicationHistory(snapshot); assertPublicationHistory(f.root, f.path);
  f.receipts.forEach((path, index) => assert.deepEqual(readFileSync(path), originals[index]));
  const pins = readdirSync(f.records).filter(name => name.endsWith('.rebind.json'));
  assert.equal(pins.length, 2); rebindProfileRegistryPublicationHistory(snapshot);
  const pinPath = join(f.records, pins[0]), bytes = readFileSync(pinPath), pin = JSON.parse(bytes.toString());
  pin.root.volume = randomUUID(); writeFileSync(pinPath, JSON.stringify(pin));
  assert.throws(() => assertPublicationHistory(f.root, f.path), /변경/);
  assert.throws(() => rebindProfileRegistryPublicationHistory(snapshot), /변경/);
  writeFileSync(pinPath, bytes);
  chmodSync(f.receipts[0], 0o600); appendFileSync(f.receipts[0], ' ');
  assert.throws(() => assertPublicationHistory(f.root, f.path), /변경/);
  assert.equal(readFileSync(f.path, 'utf8'), 'second\n');
});
test('a folder can be reconnected after its registry originals were deleted or its last registry save was stopped', t => {
  for (const legacy of [true, false]) {
    const f = legacyRegistry(t);
    if (!legacy) for (const path of f.receipts) rmSync(path);
    if (!legacy) prepareFilePublication(f.root, f.path, Buffer.from('third\n'), readFileSnapshot(f.root, f.path), [], undefined, 'config').publish();
    for (const name of readdirSync(f.root).filter(name => name.includes('.swapdesk-backup-'))) rmSync(join(f.root, name));
    const snapshot = readFileSnapshot(f.root, f.path)!;
    rebindProfileRegistryPublicationHistory(snapshot);
    prepareFilePublication(f.root, f.path, Buffer.from('reconnected\n'), snapshot, [], undefined, 'config').publish();
    assert.equal(readFileSync(f.path, 'utf8'), 'reconnected\n');
    const [last] = readdirSync(f.records).map(name => join(f.records, name)).filter(path => JSON.parse(readFileSync(path, 'utf8')).incoming?.ino === readFileSnapshot(f.root, f.path)!.ino);
    writeFileSync(last, JSON.stringify({ ...JSON.parse(readFileSync(last, 'utf8')), phase: 'swapped' }));
    rebindProfileRegistryPublicationHistory(readFileSnapshot(f.root, f.path)!); assertPublicationHistory(f.root, f.path);
  }
});
test('registry adoption validates the complete history before creating pins and preserves changed originals', t => {
  const f = legacyRegistry(t), snapshot = readFileSnapshot(f.root, f.path)!;
  const receipt = f.receipts.map(path => JSON.parse(readFileSync(path, 'utf8'))).find(receipt => receipt.previous);
  appendFileSync(join(f.root, receipt.retained), 'external\n');
  assert.throws(() => rebindProfileRegistryPublicationHistory(snapshot), /변경/);
  assert.equal(readdirSync(f.records).filter(name => name.endsWith('.rebind.json')).length, 0);
  assert.equal(readFileSync(join(f.root, receipt.retained), 'utf8'), 'first\nexternal\n');
  writeFileSync(f.path, 'changed-current\n');
  assert.throws(() => rebindProfileRegistryPublicationHistory(snapshot), /변경/);
  assert.equal(readFileSync(f.path, 'utf8'), 'changed-current\n');
  const transcript = join(f.root, 'conversation.jsonl'); writeFileSync(transcript, 'conversation\n');
  assert.throws(() => rebindProfileRegistryPublicationHistory(readFileSnapshot(f.root, transcript)!), /변경/);
});
test('an interrupted registry pin preserves its temporary file and explicit adoption retries without blocking receipt history', t => {
  const f = legacyRegistry(t), snapshot = readFileSnapshot(f.root, f.path)!;
  const original = process.env.RELAY_PUBLICATION_TEST_ACTION;
  process.env.RELAY_PUBLICATION_TEST_ACTION = 'pin-exit-before';
  try { assert.throws(() => rebindProfileRegistryPublicationHistory(snapshot, undefined, harness)); }
  finally { if (original === undefined) delete process.env.RELAY_PUBLICATION_TEST_ACTION; else process.env.RELAY_PUBLICATION_TEST_ACTION = original; }
  const stage = readdirSync(f.root).find(name => name.startsWith('.swapdesk-pin-'))!;
  assert.ok(stage); const bytes = readFileSync(join(f.root, stage));
  assert.equal(readdirSync(f.records).length, 2);
  rebindProfileRegistryPublicationHistory(snapshot, undefined, harness);
  assertPublicationHistory(f.root, f.path, undefined, harness);
  assert.deepEqual(readFileSync(join(f.root, stage)), bytes); assert.equal(readFileSync(f.path, 'utf8'), 'second\n');
});
test('bundled history readback resolves its native helper from the loaded bundle in an unrelated working directory', t => {
  const f = fixture(t); prepareFilePublication(f.root, f.path, f.bytes, f.previous).publish();
  const bundle = join(temporary(t), 'dist-electron/history.cjs'), binary = join(dirname(bundle), 'native/file-publication');
  mkdirSync(dirname(binary), { recursive: true }); copyFileSync(publicationBinary(), binary);
  buildSync({ entryPoints: ['electron/file-publication.ts'], outfile: bundle, bundle: true, platform: 'node', format: 'cjs' });
  const result = spawnSync(process.execPath, ['-e', 'require(process.argv[1]).assertPublicationHistory(process.argv[2],process.argv[3]);', bundle, f.root, f.path], { cwd: temporary(t), encoding: 'utf8', timeout: 5000 });
  assert.equal(result.error, undefined); assert.equal(result.status, 0, result.stderr);
});
test('native publication streams a reference, retains its destination inode, and guards the source', t => {
  const f = fixture(t), source = join(f.root, 'source');
  writeFileSync(source, f.bytes); const incoming = readFileReference(f.root, source)!;
  const receipt = prepareFilePublication(f.root, f.path, incoming, f.previous).publish()!;
  assert.deepEqual(readFileSync(f.path), f.bytes); assert.equal(unchangedSnapshot(incoming), true);
  const record = JSON.parse(readFileSync(receipt, 'utf8'));
  assert.equal(readFileReference(f.root, join(f.root, record.retained))!.ino, f.previous!.ino);
  assertPublicationHistory(f.root, f.path);
  appendFileSync(source, 'later');
  assert.throws(() => prepareFilePublication(f.root, join(f.root, 'new'), incoming, null).publish(), /변경/);
  assert.equal(existsSync(join(f.root, 'new')), false);
});
test('saved contents reach the native tool as a private file without a name, never as a socket', t => {
  const f = fixture(t), tools = temporary(t), log = join(tools, 'stdin.log'), helper = join(tools, 'file-publication');
  writeFileSync(helper, `#!/bin/sh\nprintf '%s ' "$1" >> '${log}'\n/usr/bin/stat -f '%HT %Lp %l' >> '${log}'\nexec '${publicationBinary()}' "$@"\n`, { mode: 0o700 });
  const previous = process.umask(0);
  let receipt: string;
  try { receipt = prepareFilePublication(f.root, f.path, f.bytes, f.previous, [], undefined, 'transcript', helper).publish()!; }
  finally { process.umask(previous); }
  invalidatePublication(f.root, receipt, undefined, helper);
  const saved = readFileSync(log, 'utf8').split('\n').filter(line => /^(publish|record) /.test(line));
  assert.deepEqual(saved, ['publish Regular File 600 0', 'record Regular File 600 0']);
  assert.deepEqual(readFileSync(f.path), f.bytes);
  assert.deepEqual(readdirSync(f.root, { recursive: true }).filter(path => String(path).includes('.swapdesk-input-')), []);
});
test('contents that cannot be handed to the native tool are a failed save and leave nothing behind', t => {
  const f = fixture(t), prepared = prepareFilePublication(f.root, f.path, f.bytes, f.previous), before = readdirSync(f.root, { recursive: true }).sort();
  const full = t.mock.method(fs, 'writeSync', () => { throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' }); });
  syncBuiltinESMExports();
  try { assert.throws(() => prepared.publish(), /파일 저장을 완료하지 못했습니다/); }
  finally { full.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(readFileSync(f.path, 'utf8'), 'common\n');
  assert.deepEqual(readdirSync(f.root, { recursive: true }).sort(), before);
  prepared.publish(); assert.deepEqual(readFileSync(f.path), f.bytes);
});
test('cancellation after native publication still marks its receipt as conflicted', t => {
  const f = fixture(t);
  setPublicationTransport((args, input) => {
    assert.ok(!input || Buffer.isBuffer(input));
    const result = spawnSync(publicationBinary(), args, { input, encoding: 'utf8' });
    if (args[0] === 'publish' && result.status === 0) setFileReferenceGuard(() => { throw new Error('cancelled'); });
    return result;
  });
  try { assert.throws(() => prepareFilePublication(f.root, f.path, f.bytes, f.previous).publish(), /cancelled/); }
  finally { setFileReferenceGuard(); setPublicationTransport(); }
  const receipts = readdirSync(join(f.root, '.swapdesk-publications'));
  assert.equal(receipts.length, 1);
  assert.equal(JSON.parse(readFileSync(join(f.root, '.swapdesk-publications', receipts[0]), 'utf8')).phase, 'conflict');
  assert.throws(() => assertPublicationHistory(f.root, f.path), /충돌/);
});
for (const action of ['append-before', 'append-after', 'append-exit']) test(`${action} retains every destination continuation and blocks restart`, t => {
  const f = raced(t, action), contents = versions(f);
  assert.ok(contents.includes(action === 'append-exit' ? 'common\nlate\n' : 'common\nrace\n') || action === 'append-after' && contents.includes('common\nlate\n'), contents.join('|'));
  assert.ok(contents.includes(f.bytes.toString()));
  assert.throws(() => assertPublicationHistory(f.root, f.path), /衝突|충돌|다른 CLI|중단/);
});
test('an inode replacement just before swap retains both external versions', t => {
  const f = raced(t, 'replace-before');
  const contents = versions(f); assert.ok(contents.includes('replacement\n')); assert.ok(contents.includes('common\n')); assert.ok(contents.includes(f.bytes.toString()));
  assert.throws(() => assertPublicationHistory(f.root, f.path), /충돌|중단/);
});
test('a newly appeared destination is never overwritten', t => {
  const f = raced(t, 'appear-before', false); assert.equal(readFileSync(f.path, 'utf8'), 'appeared\n');
  assert.equal(versions(f).length, 1); assertPublicationHistory(f.root, f.path);
});
test('interruption after swap preserves both files and blocks unverified restart', t => {
  const f = raced(t, 'exit-after'); assert.ok(versions(f).includes('common\n')); assert.ok(versions(f).includes(f.bytes.toString()));
  assert.throws(() => assertPublicationHistory(f.root, f.path), /충돌|중단/);
});
for (const action of ['receipt-partial', 'receipt-before-2', 'receipt-after-2', 'receipt-before-3', 'receipt-after-3']) test(`${action} preserves a complete recovery record and reconciles the actual published files`, t => {
  const f = raced(t, action), records = readdirSync(join(f.root, '.swapdesk-publications'));
  assert.equal(records.length, 1);
  const record = JSON.parse(readFileSync(join(f.root, '.swapdesk-publications', records[0]), 'utf8'));
  assert.ok(['prepared', 'swapped', 'verified'].includes(record.phase));
  assert.ok(versions(f).includes('common\n')); assert.ok(versions(f).includes(f.bytes.toString()));
  reconcilePublication(f.root, records[0].replace('.json', ''), 'sessions/chat.jsonl', f.bytes.length);
  assertPublicationHistory(f.root, f.path);
  assert.equal(JSON.parse(readFileSync(join(f.root, '.swapdesk-publications', records[0]), 'utf8')).phase, 'verified');
});
test('a partial recovery update leaves the last complete record and both transcript versions available', t => {
  const f = fixture(t), receipt = prepareFilePublication(f.root, f.path, f.bytes, f.previous).publish()!;
  const before = readFileSync(receipt), original = process.env.RELAY_PUBLICATION_TEST_ACTION;
  process.env.RELAY_PUBLICATION_TEST_ACTION = 'record-partial';
  try { assert.throws(() => invalidatePublication(f.root, receipt, undefined, harness)); }
  finally { if (original === undefined) delete process.env.RELAY_PUBLICATION_TEST_ACTION; else process.env.RELAY_PUBLICATION_TEST_ACTION = original; }
  assert.deepEqual(readFileSync(receipt), before); assert.ok(versions(f).includes('common\n')); assert.ok(versions(f).includes(f.bytes.toString()));
  invalidatePublication(f.root, receipt);
  assert.equal(JSON.parse(readFileSync(receipt, 'utf8')).phase, 'conflict');
  reconcilePublication(f.root, receipt.split('/').at(-1)!.replace('.json', ''), 'sessions/chat.jsonl', f.bytes.length);
  assertPublicationHistory(f.root, f.path);
});
for (const action of ['workspace-replace-before', 'workspace-appear-before', 'workspace-parent-before', 'workspace-exit-after']) test(`${action} never deletes a unique workspace file or overwrites a competing destination`, t => {
  const source = temporary(t), target = temporary(t), outside = temporary(t);
  for (const root of [source, target]) mkdirSync(join(root, 'agents'));
  const path = join(source, 'agents/command.md'); writeFileSync(path, 'owned\n');
  const observed = lstatSync(path, { bigint: true });
  setPublicationTransport((args, input) => spawnSync(harness, args, { encoding: 'utf8', input: input as Buffer | undefined,
    env: { ...process.env, RELAY_PUBLICATION_TEST_ACTION: action, RELAY_PUBLICATION_TEST_OUTSIDE: outside } }));
  try { assert.throws(() => moveWorkspaceEntry(directoryIdentity(source), directoryIdentity(target), 'agents/command.md', observed)); }
  finally { setPublicationTransport(); }
  assert.deepEqual(readdirSync(outside), []);
  if (action === 'workspace-replace-before') { assert.equal(readFileSync(join(target, 'agents/command.md'), 'utf8'), 'replacement\n'); assert.equal(readFileSync(join(source, 'agents/external-original'), 'utf8'), 'owned\n'); }
  if (action === 'workspace-appear-before') { assert.equal(readFileSync(path, 'utf8'), 'owned\n'); assert.equal(readFileSync(join(target, 'agents/command.md'), 'utf8'), 'appeared\n'); }
  if (action === 'workspace-parent-before') assert.equal(readFileSync(join(target, 'agents-external/command.md'), 'utf8'), 'owned\n');
  if (action === 'workspace-exit-after') assert.equal(readFileSync(join(target, 'agents/command.md'), 'utf8'), 'owned\n');
});
for (const action of ['replace-before', 'appear-before', 'exit-after']) test(`${action} while an account receives its own folder never replaces another file`, t => {
  const root = realpathSync(temporary(t)), shared = realpathSync(temporary(t)), path = join(root, 'plugins');
  mkdirSync(join(root, 'prepared')); writeFileSync(join(root, 'prepared/mine'), 'mine');
  if (action !== 'appear-before') symlinkSync(shared, path);
  const previous = action === 'appear-before' ? null : { target: shared, identity: lstatSync(path, { bigint: true }) };
  setPublicationTransport(args => spawnSync(harness, args, { encoding: 'utf8', env: { ...process.env, RELAY_PUBLICATION_TEST_ACTION: action } }));
  try { assert.throws(() => adoptWorkspaceFolder(directoryIdentity(root), 'plugins', 'prepared', previous, '')); }
  finally { setPublicationTransport(); }
  if (action === 'exit-after') { assert.equal(readFileSync(join(path, 'mine'), 'utf8'), 'mine'); assert.equal(readlinkSync(join(root, 'prepared')), shared); return; }
  assert.equal(readFileSync(path, 'utf8'), action === 'replace-before' ? 'replacement\n' : 'appeared\n');
  assert.equal(readFileSync(join(root, 'prepared/mine'), 'utf8'), 'mine');
});
// Leaves settings.json and its record as a crash or a full disk leaves them in the middle of a save.
function stoppedSettings(t: Parameters<typeof temporary>[0], phase: string, at: 'before-swap' | 'after-swap', original: string | null = '{"model":"first"}') {
  const root = temporary(t), path = join(root, 'settings.json');
  if (original !== null) writeFileSync(path, original);
  prepareFilePublication(root, path, Buffer.from('{"model":"second"}'), readFileSnapshot(root, path, true), [], undefined, 'config').publish();
  const records = join(root, '.swapdesk-publications'), record = join(records, readdirSync(records)[0]);
  const saved = JSON.parse(readFileSync(record, 'utf8')), kept = join(root, saved.retained);
  if (at === 'before-swap') {
    const incoming = join(root, 'incoming'); renameSync(path, incoming);
    if (original !== null) renameSync(kept, path);
    renameSync(incoming, kept);
  }
  writeFileSync(record, JSON.stringify({ ...saved, phase }));
  return { root, path, record, kept, read: () => readFileSync(path, 'utf8'), phase: () => JSON.parse(readFileSync(record, 'utf8')).phase,
    save: (text: string) => prepareFilePublication(root, path, Buffer.from(text), readFileSnapshot(root, path, true), [], undefined, 'config').publish() };
}
for (const phase of ['prepared', 'swapped', 'conflict']) for (const at of ['before-swap', 'after-swap'] as const) for (const original of ['{"model":"first"}', null])
  test(`a settings save stopped ${at} as ${phase} ${original ? 'over a file' : 'in a new account'} does not block the next save`, t => {
    const f = stoppedSettings(t, phase, at, original);
    assertPublicationHistory(f.root, f.path);
    assert.equal(f.phase(), at === 'before-swap' ? 'aborted' : 'verified');
    assert.equal(existsSync(f.path) ? f.read() : null, at === 'before-swap' ? original : '{"model":"second"}');
    f.save('{"model":"third"}'); assert.equal(f.read(), '{"model":"third"}');
  });
test('settings edited by the CLI after a stopped save are kept and can be saved again', t => {
  for (const at of ['before-swap', 'after-swap'] as const) {
    const f = stoppedSettings(t, 'prepared', at), edited = join(f.root, 'edited');
    writeFileSync(edited, '{"model":"by the CLI"}'); renameSync(edited, f.path);
    assertPublicationHistory(f.root, f.path); assert.equal(f.read(), '{"model":"by the CLI"}');
    f.save('{"model":"third"}'); assert.equal(f.read(), '{"model":"third"}');
  }
});
test('a stopped settings save stays blocked when its preserved file holds other contents', t => {
  const f = stoppedSettings(t, 'swapped', 'after-swap'); appendFileSync(f.kept, '\n{}');
  assert.throws(() => assertPublicationHistory(f.root, f.path), /보존 파일을 지우면/);
  assert.equal(f.phase(), 'swapped'); assert.equal(f.read(), '{"model":"second"}');
  rmSync(f.kept); f.save('{"model":"third"}'); assert.equal(f.read(), '{"model":"third"}');
});
test('a settings save that is still running is not settled by another reader', async t => {
  const f = stoppedSettings(t, 'prepared', 'before-swap');
  const holder = spawn('/usr/bin/python3', ['-I', '-c', 'import fcntl,sys; f=open(sys.argv[1]); fcntl.flock(f,fcntl.LOCK_EX); print("held",flush=True); sys.stdin.read()', f.record], { stdio: ['pipe', 'pipe', 'inherit'] });
  await once(holder.stdout, 'data');
  assert.throws(() => assertPublicationHistory(f.root, f.path)); assert.equal(f.phase(), 'prepared');
  const done = once(holder, 'exit'); holder.stdin.end(); await done;
  assertPublicationHistory(f.root, f.path); assert.equal(f.phase(), 'aborted');
});
test('deleting the preserved file of a finished settings save does not block the account', t => {
  const root = temporary(t), path = join(root, 'settings.json'); writeFileSync(path, '{"model":"first"}');
  const save = (text: string) => prepareFilePublication(root, path, Buffer.from(text), readFileSnapshot(root, path), [], undefined, 'config').publish();
  save('{"model":"second"}'); const [kept] = readdirSync(root).filter(name => name.includes('.swapdesk-backup-'));
  rmSync(join(root, kept)); assertPublicationHistory(root, path);
  save('{"model":"third"}'); assert.equal(readFileSync(path, 'utf8'), '{"model":"third"}');
  const [newer] = readdirSync(root).filter(name => name.includes('.swapdesk-backup-'));
  appendFileSync(join(root, newer), '\n'); assert.throws(() => assertPublicationHistory(root, path), /보존된 원본/);
});
test('unsupported filesystem stops before creating staging or receipt files', t => {
  const f = raced(t, 'unsupported'); assert.equal(readFileSync(f.path, 'utf8'), 'common\n'); assert.equal(existsSync(join(f.root, '.swapdesk-publications')), false);
});
test('parent symlink and changed source guard cannot publish into an unrelated directory', t => {
  const f = fixture(t, false), outside = temporary(t); symlinkSync(outside, join(f.root, 'linked'));
  assert.throws(() => prepareFilePublication(f.root, join(f.root, 'linked/chat'), f.bytes, null)); assert.deepEqual(readdirSync(outside), []);
  const source = join(f.root, 'source'); writeFileSync(source, 'source'); const guard = readFileSnapshot(f.root, source)!;
  const prepared = prepareFilePublication(f.root, f.path, f.bytes, null, [guard]); writeFileSync(source, 'changed'); assert.throws(() => prepared.publish()); assert.equal(existsSync(f.path), false);
});
test('packaged launcher resolves its executable outside the asar archive', () => {
  assert.equal(publicationBinary('/Applications/SwapDesk.app/Contents/Resources/app.asar/dist-electron/launcher.cjs'), '/Applications/SwapDesk.app/Contents/Resources/app.asar.unpacked/dist-electron/native/file-publication');
});

test('a hot settings history reuses old bytes, but validates modified receipts, preserved files and volume identity', async t => {
  const root = temporary(t), path = join(root, 'settings.json'), input = Buffer.from('first-value');
  writeFileSync(path, input);
  const receipt = prepareFilePublication(root, path, Buffer.from('second-value'), readFileSnapshot(root, path), [], undefined, 'config').publish()!;
  const stored = JSON.parse(readFileSync(receipt, 'utf8')), backup = join(root, stored.retained), originalReceipt = readFileSync(receipt);
  const fs = (await import('node:fs')).default, { syncBuiltinESMExports } = await import('node:module');
  const backupStat = lstatSync(backup, { bigint: true }), read = fs.readSync;
  let reads = 0;
  const observe = t.mock.method(fs, 'readSync', (...args: any[]) => {
    const stat = fs.fstatSync(args[0], { bigint: true });
    if (stat.dev === backupStat.dev && stat.ino === backupStat.ino) reads++;
    return (read as any)(...args);
  });
  syncBuiltinESMExports();
  try {
    await new Promise(resolve => setTimeout(resolve, backupStat.ctimeNs % 1_000_000n === 0n ? 2100 : 10));
    assertPublicationHistory(root, path);
    reads = 0;
    assertPublicationHistory(root, path);
    assert.equal(reads, 0, 'A second verification does not read unchanged backup contents.');
    const uuid = randomUUID();
    setPublicationTransport(args => {
      assert.equal(args[0], 'identity');
      return { status: 0, stdout: JSON.stringify({ ok: true, volume: uuid }), stderr: '' };
    });
    try { assert.throws(() => assertPublicationHistory(root, path)); }
    finally { setPublicationTransport(); }

    // A still-open writer may change bytes without replacing the inode or increasing its length.
    const fd = fs.openSync(backup, 'r+');
    try { fs.writeSync(fd, Buffer.from('other-value'), 0, input.length, 0); } finally { fs.closeSync(fd); }
    fs.utimesSync(backup, Number(backupStat.atimeNs) / 1e9, Number(backupStat.mtimeNs) / 1e9);
    assert.throws(() => assertPublicationHistory(root, path), /보존된 원본/);
    writeFileSync(backup, input);
    assertPublicationHistory(root, path);
    renameSync(backup, backup + '.kept'); writeFileSync(backup, input);
    assert.throws(() => assertPublicationHistory(root, path), /보존된 원본/);
    renameSync(backup + '.kept', backup);

    const other = join(root, 'config.toml');
    const otherReceipt = prepareFilePublication(root, other, Buffer.from('a=1'), null, [], undefined, 'config').publish()!;
    assertPublicationHistory(root, path);
    writeFileSync(otherReceipt, '{');
    assert.throws(() => assertPublicationHistory(root, path), /보존 기록/);
    assert.deepEqual(readFileSync(receipt), originalReceipt);
  } finally { observe.mock.restore(); syncBuiltinESMExports(); }
});

test('a file tool that crashes or cannot save is not reported as a changed file', async t => {
  const root = realpathSync(temporary(t)), native = join(root, 'native'), parent = directoryIdentity(root);
  mkdirSync(native); mkdirSync(join(root, 'agents')); writeFileSync(join(root, 'agents/command.md'), 'owned\n');
  const observed = lstatSync(join(root, 'agents/command.md'), { bigint: true });
  const attempt = async (script: string) => {
    for (const name of ['file-publication', 'terminal-files']) writeFileSync(join(native, name), `#!/bin/sh\n${script}\n`, { mode: 0o700 });
    const errors = [await new TerminalFileNative(join(native, 'terminal-files')).inspect(parent, join(root, 'file')).then(() => null, error => error)];
    try { moveWorkspaceEntry(parent, parent, 'agents/command.md', observed, join(root, 'launcher.cjs')); } catch (error) { errors.push(error); }
    assert.equal(errors.length, 2);
    return errors as Error[];
  };
  for (const error of await attempt('kill -9 $$')) assert.match(error.message, /비정상 종료했습니다.*\(SIGKILL\)$/);
  for (const error of await attempt(`echo '{"error":"storage","errno":28}' >&2; exit 1`)) {
    assert.match(error.message, /저장하지 못했습니다|저장을 완료하지 못했습니다/);
    assert.equal((error.cause as Error).message, 'storage ENOSPC');
  }
  for (const error of await attempt(`echo '{"error":"changed","errno":0}' >&2; exit 1`)) assert.match(error.message, /변경/);
});
