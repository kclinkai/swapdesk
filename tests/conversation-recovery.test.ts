import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, realpathSync, statSync, symlinkSync, unlinkSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { account, temporary } from './helpers';
import { directoryIdentity, readFileReference, prepareFilePublication, invalidatePublication, assertPublicationHistory } from '../electron/file-publication';
import { addConversationTransaction, assertConversationJobs, checkpointConversationRecord, completeConversationRecord, conversationRecords, reconcileConversationRecords, writeConversationRecord } from '../electron/conversation-job-records';
import { processBirth } from '../electron/external-sessions';

const entry = resolve('dist-electron/launcher.cjs');
function fixture(t: Parameters<typeof temporary>[0]) {
  const home = temporary(t), a = account(home, { provider: 'codex' }), nativeId = randomUUID();
  const path = join(a.directory, 'sessions', `rollout-${nativeId}.jsonl`); mkdirSync(join(path, '..'), { recursive: true });
  const original = Buffer.from(JSON.stringify({ type: 'session_meta', payload: { id: nativeId } }) + '\n');
  writeFileSync(path, original);
  const record = { version: 1 as const, id: randomUUID(), provider: 'codex' as const, nativeId, root: directoryIdentity(a.directory), phase: 'prepared' as const, transactions: [] as Array<{ id: string; destination: string; incomingSize?: number }>, source: { id: a.id, name: a.name, directory: a.directory } };
  return { home, a, nativeId, path, original, record };
}

test('mutation approval validates the durable phase and each new transaction without rewriting matching checkpoints', t => {
  const { record, nativeId } = fixture(t), ledger = writeConversationRecord(record);
  const revision = () => { const stat = statSync(ledger, { bigint: true }); return [stat.ino, stat.mtimeNs]; };
  assert.equal(JSON.parse(readFileSync(ledger, 'utf8')).phase, 'prepared');
  checkpointConversationRecord(record);
  assert.equal(JSON.parse(readFileSync(ledger, 'utf8')).phase, 'publishing');
  const started = revision();
  checkpointConversationRecord(record);
  assert.deepEqual(revision(), started);

  const transaction = { id: randomUUID(), destination: `sessions/rollout-${nativeId}.jsonl`, incomingSize: 42 };
  addConversationTransaction(record, transaction);
  const published = revision();
  assert.notDeepEqual(published, started);
  assert.deepEqual(JSON.parse(readFileSync(ledger, 'utf8')).transactions, [transaction]);
  checkpointConversationRecord(record);
  assert.deepEqual(revision(), published);

  writeConversationRecord({ ...record, transactions: [] });
  const changed = readFileSync(ledger);
  assert.throws(() => checkpointConversationRecord(record), /변경/);
  assert.deepEqual(readFileSync(ledger), changed);
  unlinkSync(ledger);
  assert.throws(() => checkpointConversationRecord(record));
  assert.equal(existsSync(ledger), false);
});

for (const phase of ['prepared', 'publishing', 'conflict'] as const) test(`an abandoned ${phase} preparation without file writes is reconciled from its stored account`, t => {
  const { a, nativeId, path, original, record } = fixture(t), saved = writeConversationRecord({ ...record, phase });
  reconcileConversationRecords(a.directory, nativeId, entry);
  assertConversationJobs(a.directory, nativeId); assert.equal(existsSync(saved), false);
  assert.deepEqual(readFileSync(path), original);
});

test('a verified interrupted publication and its appended continuation recover without replacing either original', t => {
  const { a, nativeId, path, original, record } = fixture(t), previous = readFileReference(a.directory, path)!;
  const incoming = Buffer.concat([original, Buffer.from('{"type":"event_msg","payload":{"type":"synthetic"}}\n')]);
  const receipt = prepareFilePublication(a.directory, path, incoming, previous, [], entry).publish()!;
  const savedReceipt = JSON.parse(readFileSync(receipt, 'utf8'));
  invalidatePublication(a.directory, receipt, entry);
  const continuation = Buffer.concat([incoming, Buffer.from('{"type":"response_item","payload":{}}\n')]); writeFileSync(path, continuation);
  const saved = writeConversationRecord({ ...record, phase: 'conflict', transactions: [{ id: receipt.split('/').at(-1)!.slice(0, -5), destination: previous.relative, incomingSize: incoming.length }] });
  reconcileConversationRecords(a.directory, nativeId, entry);
  assertConversationJobs(a.directory, nativeId); assertPublicationHistory(a.directory, path, entry);
  assert.equal(existsSync(saved), false); assert.deepEqual(readFileSync(path), continuation);
  assert.deepEqual(readFileSync(join(a.directory, savedReceipt.retained)), original);
});

test('divergent bytes retain the journal and both files with account and conversation locations in the error', t => {
  const { a, nativeId, path, original, record } = fixture(t), previous = readFileReference(a.directory, path)!;
  const incoming = Buffer.concat([original, Buffer.from('{"type":"event_msg","payload":{}}\n')]);
  const receipt = prepareFilePublication(a.directory, path, incoming, previous, [], entry).publish()!, savedReceipt = JSON.parse(readFileSync(receipt, 'utf8'));
  invalidatePublication(a.directory, receipt, entry); writeFileSync(path, 'divergent external edit\n');
  const saved = writeConversationRecord({ ...record, phase: 'conflict', transactions: [{ id: receipt.split('/').at(-1)!.slice(0, -5), destination: previous.relative, incomingSize: incoming.length }] });
  reconcileConversationRecords(a.directory, nativeId, entry);
  assert.throws(() => assertConversationJobs(a.directory, nativeId), error => {
    assert.ok(error instanceof Error); for (const detail of [a.name, nativeId, saved, path]) assert.ok(error.message.includes(detail));
    assert.match(error.message, /보존합니다\. \(.+\)$/s); return true;
  });
  assert.equal(readFileSync(path, 'utf8'), 'divergent external edit\n'); assert.deepEqual(readFileSync(join(a.directory, savedReceipt.retained)), original);
});

test('a live preparation owner cannot be cleared by another launch', t => {
  const { a, nativeId, record } = fixture(t);
  const saved = writeConversationRecord({ ...record, owner: { pid: process.pid, birth: processBirth(process.pid) } }), before = readFileSync(saved);
  reconcileConversationRecords(a.directory, nativeId, entry);
  assert.throws(() => assertConversationJobs(a.directory, nativeId)); assert.deepEqual(readFileSync(saved), before);
});

test('a changed journal cannot be marked complete using an older observation', t => {
  const { record } = fixture(t), saved = writeConversationRecord(record);
  writeConversationRecord({ ...record, phase: 'publishing' }); const before = readFileSync(saved);
  assert.throws(() => completeConversationRecord(record), /변경/); assert.deepEqual(readFileSync(saved), before);
});
test('a volume-bound abandoned journal survives a persisted device-number change on the same directory', t => {
  const { a, nativeId, record } = fixture(t), saved = writeConversationRecord(record), bytes = JSON.parse(readFileSync(saved, 'utf8'));
  assert.equal(bytes.version, 2); assert.match(bytes.root.volume, /^[a-f0-9-]{36}$/);
  bytes.root.dev = String(BigInt(bytes.root.dev) + 1n); writeFileSync(saved, JSON.stringify(bytes));
  reconcileConversationRecords(a.directory, nativeId, entry);
  assert.equal(existsSync(saved), false); assertConversationJobs(a.directory, nativeId);
});
for (const change of ['foreign-volume', 'different-inode', 'legacy-without-proof'] as const) test(`${change} journal remains preserved and cannot grant recovery authority`, t => {
  const { a, nativeId, record } = fixture(t), saved = writeConversationRecord(record), value = JSON.parse(readFileSync(saved, 'utf8'));
  value.root.dev = String(BigInt(value.root.dev) + 1n);
  if (change === 'foreign-volume') value.root.volume = randomUUID();
  else if (change === 'different-inode') value.root.ino = String(BigInt(value.root.ino) + 1n);
  else { value.version = 1; delete value.root.volume; }
  writeFileSync(saved, JSON.stringify(value)); const before = readFileSync(saved);
  assert.throws(() => reconcileConversationRecords(a.directory, nativeId, entry));
  assert.deepEqual(readFileSync(saved), before);
});

test('atomic writer drafts cannot block an unrelated conversation or mask a real journal', t => {
  const { a, nativeId, record } = fixture(t), journal = writeConversationRecord(record), draft = `${journal}.${randomUUID()}.tmp`;
  writeFileSync(draft, '{"partial":');
  assert.equal(conversationRecords(a.directory).length, 1);
  assert.doesNotThrow(() => assertConversationJobs(a.directory, randomUUID()));
  assert.throws(() => assertConversationJobs(a.directory, nativeId), /이전 준비/);
  reconcileConversationRecords(a.directory, nativeId, entry);
  assert.deepEqual(conversationRecords(a.directory), []);
  assert.equal(readFileSync(draft, 'utf8'), '{"partial":');
  unlinkSync(draft); symlinkSync(journal, draft);
  assert.throws(() => assertConversationJobs(a.directory), /모르는 파일/);
  unlinkSync(draft); writeFileSync(draft + '.other', 'unknown');
  assert.throws(() => conversationRecords(a.directory), /기록/);
});

test('opening the preparation records in Finder does not block a conversation', t => {
  const { a, nativeId, record } = fixture(t), journal = writeConversationRecord(record), finder = join(journal, '../.DS_Store');
  writeFileSync(finder, 'window');
  assert.doesNotThrow(() => assertConversationJobs(a.directory, randomUUID()));
  assert.throws(() => assertConversationJobs(a.directory, nativeId), /이전 준비/);
  assert.equal(conversationRecords(a.directory).length, 1);
  unlinkSync(finder); mkdirSync(finder);
  for (const read of [() => assertConversationJobs(a.directory, randomUUID()), () => conversationRecords(a.directory)])
    assert.throws(read, (error: Error) => error.message.includes('다른 폴더로 옮긴 뒤') && error.message.endsWith(realpathSync(finder)));
});
