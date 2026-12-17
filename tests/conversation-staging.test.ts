import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanConversationStaging, withConversationPayload } from '../electron/conversation-staging';
import { directoryIdentity, prepareFilePublication, publicationBinary, readFileReference } from '../electron/file-publication';
import { reconcileConversationRecords, writeConversationRecord } from '../electron/conversation-job-records';
import { temporary } from './helpers';

test('payload copy cancellation and native handoff failure discard only the job-owned inode', t => {
  const root = directoryIdentity(temporary(t)), job = randomUUID(), request = randomUUID();
  const source = join(root.path, 'source'), data = Buffer.alloc(160 * 1024, 123);
  writeFileSync(source, data); let chunks = 0;
  const directory = join(root.path, '.swapdesk-conversation-payloads');
  assert.throws(() => withConversationPayload(root, job, request, readFileReference(root.path, source)!, () => {
    if (++chunks === 2) throw new Error('cancelled during copy');
  }, () => assert.fail('incomplete payload')), /cancelled during copy/);
  assert.deepEqual(readdirSync(directory), []);
  assert.throws(() => withConversationPayload(root, job, request, data, () => {}, payload => {
    reconcileConversationRecords(root.path);
    assert.deepEqual(readFileSync(payload.path), data);
    renameSync(payload.path, join(directory, 'displaced'));
    writeFileSync(payload.path, 'external replacement');
    throw new Error('handoff failed');
  }), /handoff failed/);
  assert.deepEqual(readFileSync(source), data);
  assert.deepEqual(readFileSync(join(directory, 'displaced')), data);
  assert.equal(readFileSync(join(directory, `${job}-${request}.bin`), 'utf8'), 'external replacement');
  assert.equal(readdirSync(directory).length, 2);
});

test('a dead worker and an interrupted native draft recover without claiming legacy preserved files', t => {
  const root = directoryIdentity(temporary(t)), job = randomUUID(), request = randomUUID(), tx = randomUUID();
  const folder = join(root.path, 'sessions'); mkdirSync(folder);
  const destination = 'sessions/chat.jsonl', original = Buffer.from('old transcript\n');
  writeFileSync(join(root.path, destination), original);
  const bytes = Buffer.alloc(65536, 65), previous = readFileReference(root.path, join(root.path, destination))!;
  const old = join(folder, `.swapdesk-preserved-${randomUUID()}`); writeFileSync(old, 'legacy copy\n');
  const ledger = writeConversationRecord({ version: 1, id: job, provider: 'codex', nativeId: null, root, phase: 'publishing', transactions: [{ id: tx, destination, incomingSize: bytes.length }] });
  const helper = join(root.path, 'fixture-helper');
  execFileSync('/usr/bin/xcrun', ['clang', '-Wno-deprecated-declarations', 'tests/fixtures/publication-harness.c', '-o', helper]);
  const native = spawnSync(helper, ['publish', root.path, root.dev, root.ino, destination, previous.dev, previous.ino, previous.digest,
    createHash('sha256').update(bytes).digest('hex'), tx, 'transcript'], { input: bytes, env: { ...process.env, RELAY_PUBLICATION_TEST_ACTION: 'draft-partial' } });
  assert.equal(native.status, 99);
  const partial = join(folder, `.swapdesk-draft-${tx}`);
  assert.equal(readFileSync(partial).length, 32768);
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    import { withConversationPayload } from './electron/conversation-staging.ts';
    withConversationPayload(JSON.parse(process.argv[1]), process.argv[2], process.argv[3], Buffer.from('partial handoff'), () => {}, () => process.exit(72));
  `, JSON.stringify(root), job, request]);
  assert.equal(child.status, 72, child.stderr.toString());
  reconcileConversationRecords(root.path);
  assert.equal(existsSync(ledger), false);
  assert.deepEqual(readdirSync(join(root.path, '.swapdesk-conversation-payloads')), []);
  assert.deepEqual(readdirSync(folder).sort(), [old.split('/').at(-1), 'chat.jsonl'].sort());
  assert.deepEqual(readFileSync(join(root.path, destination)), original);
  assert.equal(readFileSync(old, 'utf8'), 'legacy copy\n');

  const standalone = randomUUID();
  const failed = spawnSync(helper, ['publish', root.path, root.dev, root.ino, destination, previous.dev, previous.ino, previous.digest,
    createHash('sha256').update(bytes).digest('hex'), standalone, 'transcript'], { input: bytes, env: { ...process.env, RELAY_PUBLICATION_TEST_ACTION: 'draft-partial' } });
  assert.equal(failed.status, 99);
  const path = join(root.path, destination), direct = prepareFilePublication(root.path, path, bytes, previous);
  assert.equal(readFileSync(join(folder, `.swapdesk-draft-${standalone}`)).length, 32768);
  const receipt = direct.publish();
  assert.ok(receipt);
  assert.equal(readdirSync(folder).filter(name => name.startsWith('.swapdesk-draft-')).length, 0);
  assert.deepEqual(readFileSync(path), bytes);
  assert.deepEqual(readFileSync(join(root.path, JSON.parse(readFileSync(receipt, 'utf8')).retained)), original);
  assert.equal(readFileSync(old, 'utf8'), 'legacy copy\n');
});

test('direct cleanup resumes an interrupted draft discard only with a matching second link', t => {
  const folder = directoryIdentity(temporary(t));
  function interrupted(discardId: string) {
    const name = `.swapdesk-draft-${randomUUID()}`;
    const draft = join(folder.path, name), isolated = join(folder.path, `.discard-${discardId}-${name}`);
    writeFileSync(draft, 'partial', { mode: 0o600 });
    const owner = `${draft}.${statSync(draft, { bigint: true }).ino}.owned`;
    linkSync(draft, owner);
    renameSync(draft, isolated);
    return { draft, isolated, owner };
  }
  const stopped = interrupted(randomUUID()), replaced = interrupted(randomUUID()), lookalike = interrupted('a'.repeat(36));
  writeFileSync(stopped.draft, 'new file');
  renameSync(replaced.isolated, join(folder.path, 'unrelated'));
  writeFileSync(replaced.isolated, 'foreign file');
  cleanConversationStaging(folder, undefined, 'stage');
  assert.equal(existsSync(stopped.isolated), false);
  assert.equal(existsSync(stopped.owner), false);
  assert.equal(readFileSync(stopped.draft, 'utf8'), 'new file');
  assert.equal(readFileSync(replaced.isolated, 'utf8'), 'foreign file');
  for (const path of [replaced.owner, lookalike.owner, lookalike.isolated]) assert.equal(readFileSync(path, 'utf8'), 'partial');
});

test('a still-running helper keeps its draft and journal until exit, then a foreign replacement survives cleanup', async t => {
  const root = directoryIdentity(temporary(t)), tx = randomUUID(), original = Buffer.from('old transcript\n');
  const folder = join(root.path, 'sessions'), destination = 'sessions/chat.jsonl'; mkdirSync(folder);
  writeFileSync(join(root.path, destination), original);
  const previous = readFileReference(root.path, join(root.path, destination))!;
  const bytes = Buffer.alloc(65536, 65);
  const ledger = writeConversationRecord({ version: 1, id: randomUUID(), provider: 'codex', nativeId: null, root,
    phase: 'publishing', transactions: [{ id: tx, destination, incomingSize: bytes.length }] });
  const child = spawn(publicationBinary(), ['publish', root.path, root.dev, root.ino, destination, previous.dev, previous.ino, previous.digest,
    createHash('sha256').update(bytes).digest('hex'), tx, 'transcript'], { stdio: ['pipe', 'ignore', 'ignore'] });
  const stopped = once(child, 'close'); t.after(async () => { child.kill('SIGKILL'); await stopped; });
  child.stdin.write(bytes.subarray(0, 32768));
  const draft = join(folder, `.swapdesk-draft-${tx}`);
  const deadline = Date.now() + 4000;
  while (!existsSync(draft) || statSync(draft).size !== 32768) { assert.ok(Date.now() < deadline); await delay(10); }
  reconcileConversationRecords(root.path);
  assert.equal(existsSync(ledger), true); assert.equal(statSync(draft).size, 32768);
  child.kill('SIGKILL'); await stopped;
  renameSync(draft, join(folder, 'external-preserved')); writeFileSync(draft, 'replacement\n');
  reconcileConversationRecords(root.path);
  assert.equal(existsSync(ledger), false);
  assert.equal(readFileSync(draft, 'utf8'), 'replacement\n');
  assert.deepEqual(readFileSync(join(folder, 'external-preserved')), bytes.subarray(0, 32768));
  assert.deepEqual(readFileSync(join(root.path, destination)), original);
});
