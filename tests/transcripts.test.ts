import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs, { mkdirSync, writeFileSync, readFileSync, existsSync, symlinkSync, appendFileSync, fstatSync, lstatSync, realpathSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { copyTranscript } from '../electron/transcripts';
import { validateClaudeTransfer, managedClaudeResume } from '../electron/claude-resume';
import { directoryIdentity, publicationBinary, setPublicationTransport } from '../electron/file-publication';
import { writeConversationRecord } from '../electron/conversation-job-records';
import type { ManagedSession } from '../shared/types';
import { account, temporary, smallPublicationFixtureInput } from './helpers';

test('Codex refusal validates the exact transfer source before dry-run or publication, including same-profile no-ops', t => {
  for (const body of ['{broken-json}\n', 'null\n', '[]\n', '{"payload":{}}\n']) for (const dryRun of [true, false]) {
    const root = temporary(t), a = account(root, { provider: 'codex' }), b = account(root, { provider: 'codex' }), id = randomUUID();
    const source = join(a.directory, 'sessions', `rollout-${id}.jsonl`); mkdirSync(join(source, '..'), { recursive: true });
    const bytes = JSON.stringify({ type: 'session_meta', payload: { id } }) + '\n' + body; writeFileSync(source, bytes);
    const session = { provider: 'codex', nativeId: id, transcript: source } as ManagedSession;
    assert.throws(() => copyTranscript(session, a, b, dryRun), /기록|형식/);
    assert.throws(() => copyTranscript(session, a, a, dryRun), /기록|형식/);
    assert.equal(readFileSync(source, 'utf8'), bytes); assert.equal(existsSync(join(b.directory, 'sessions')), false);
    assert.equal(existsSync(join(b.directory, '.swapdesk-publications')), false);
  }
});

test('Codex refusal inspects other destination records before creating a duplicate logical conversation', t => {
  for (const body of ['{broken-json}\n', '{"type":"future_extension","payload":{"saved":true}}\n']) {
    const root = temporary(t), a = account(root, { provider: 'codex' }), b = account(root, { provider: 'codex' }), id = randomUUID();
    const source = join(a.directory, 'sessions', 'source', `rollout-${id}.jsonl`), destination = join(b.directory, 'sessions', 'other', `rollout-${id}.jsonl`);
    const header = JSON.stringify({ type: 'session_meta', payload: { id } }) + '\n';
    for (const path of [source, destination]) mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(source, header); writeFileSync(destination, header + body);
    const session = { provider: 'codex', nativeId: id, transcript: source } as ManagedSession;
    for (const dryRun of [true, false]) assert.throws(() => copyTranscript(session, a, b, dryRun), /기록|형식|여러|다른/);
    assert.equal(readFileSync(source, 'utf8'), header); assert.equal(readFileSync(destination, 'utf8'), header + body);
    assert.equal(existsSync(join(b.directory, 'sessions', 'source')), false); assert.equal(existsSync(join(b.directory, '.swapdesk-publications')), false);
  }
});

test('Codex transfer checks source and target physical and logical job IDs before publication', t => {
  for (const affected of ['source logical', 'source physical', 'target logical', 'target physical'] as const) {
    const root = temporary(t), a = account(root, { provider: 'codex' }), b = account(root, { provider: 'codex' }), logicalId = randomUUID(), physicalId = randomUUID();
    const source = join(a.directory, 'sessions', `rollout-${physicalId}.jsonl`); mkdirSync(join(source, '..'), { recursive: true });
    const bytes = JSON.stringify({ type: 'session_meta', payload: { id: logicalId } }) + '\n'; writeFileSync(source, bytes);
    const profile = affected.startsWith('source') ? a : b, nativeId = affected.endsWith('logical') ? logicalId : physicalId;
    const ledger = writeConversationRecord({ version: 1, id: randomUUID(), provider: 'codex', nativeId, root: directoryIdentity(profile.directory), phase: 'conflict', transactions: [] }), saved = readFileSync(ledger);
    const session = { provider: 'codex', nativeId: logicalId, transcript: source } as ManagedSession;
    for (const dryRun of [true, false]) assert.throws(() => copyTranscript(session, a, b, dryRun), /이전 준비|작업 기록/);
    assert.equal(readFileSync(source, 'utf8'), bytes); assert.deepEqual(readFileSync(ledger), saved);
    assert.equal(existsSync(join(b.directory, 'sessions')), false); assert.equal(existsSync(join(b.directory, '.swapdesk-publications')), false);
  }
});

test('validated Codex transfers preserve unknown object records and exact append history through A → B → A', t => {
  const root = temporary(t), a = account(root, { provider: 'codex' }), b = account(root, { provider: 'codex' }), id = randomUUID();
  const source = join(a.directory, 'sessions', `rollout-${id}.jsonl`); mkdirSync(join(source, '..'), { recursive: true });
  const bytes = JSON.stringify({ type: 'session_meta', payload: { id, future_metadata: { retained: true } } }) + '\r\n' + JSON.stringify({ type: 'future_extension', payload: { text: '원문\t  유지' } }) + '\n';
  writeFileSync(source, bytes);
  const session = { provider: 'codex', nativeId: id, transcript: source } as ManagedSession;
  const target = copyTranscript(session, a, b, true)!; assert.equal(existsSync(target), false);
  assert.equal(copyTranscript(session, a, b), target); assert.equal(readFileSync(target, 'utf8'), bytes);
  const continuation = JSON.stringify({ type: 'future_extension', payload: { saved: '추가' } }) + '\n'; appendFileSync(target, continuation); session.transcript = target;
  assert.equal(copyTranscript(session, b, a), source); assert.equal(readFileSync(source, 'utf8'), bytes + continuation); assert.equal(readFileSync(target, 'utf8'), bytes + continuation);
});

test('a destination continuation appended during inspection is preserved and stops transfer', t => {
  const root = temporary(t), a = account(root), b = account(root);
  for (const profile of [a, b]) mkdirSync(join(profile.directory, 'sessions'));
  const source = join(a.directory, 'sessions/chat.jsonl'), destination = join(b.directory, 'sessions/chat.jsonl');
  writeFileSync(source, 'common\nsource continuation\n'); writeFileSync(destination, 'common\n');
  const identity = lstatSync(destination), read = fs.readSync;
  let appended = false;
  const mock = t.mock.method(fs, 'readSync', (fd: number, ...args: any[]) => {
    const result = (read as any)(fd, ...args);
    const current = fstatSync(fd);
    if (!appended && current.dev === identity.dev && current.ino === identity.ino) {
      appendFileSync(destination, 'destination continuation\n'); appended = true;
    }
    return result;
  });
  syncBuiltinESMExports();
  try { assert.throws(() => copyTranscript({ transcript: source } as ManagedSession, a, b), /변경|작성 중|다른 내용/); }
  finally { mock.mock.restore(); syncBuiltinESMExports(); }
  assert.ok(appended); assert.equal(readFileSync(destination, 'utf8'), 'common\ndestination continuation\n');
});

test('A → B → A preserves both source history and appended conversation', t => {
  const root = temporary(t), a = account(root), b = account(root);
  mkdirSync(join(a.directory, 'sessions')); const original = join(a.directory, 'sessions/chat.jsonl'); writeFileSync(original, 'first\n');
  const session = { transcript: original } as ManagedSession;
  const copied = copyTranscript(session, a, b)!; assert.equal(readFileSync(original, 'utf8'), 'first\n');
  writeFileSync(copied, 'first\nsecond\n'); session.transcript = copied;
  assert.equal(copyTranscript(session, b, a), original); assert.equal(readFileSync(original, 'utf8'), 'first\nsecond\n');
  writeFileSync(original, 'conflicting branch\n');
  assert.throws(() => copyTranscript(session, b, a), /다른 내용/); assert.equal(readFileSync(original, 'utf8'), 'conflicting branch\n');
});
test('preflight does not write files; credentials and escaping symlinks cannot be copied', t => {
  const root = temporary(t), a = account(root), b = account(root);
  mkdirSync(join(a.directory, 'sessions')); const path = join(a.directory, 'sessions/chat.jsonl'); writeFileSync(path, 'history');
  const session = { transcript: path } as ManagedSession;
  const target = copyTranscript(session, a, b, true)!; assert.equal(existsSync(target), false);
  assert.throws(() => copyTranscript({ transcript: join(a.directory, 'auth.json') } as ManagedSession, a, b), /저장 위치/);
  const outside = join(root, 'outside'); mkdirSync(outside); symlinkSync(outside, join(b.directory, 'sessions'));
  assert.throws(() => copyTranscript(session, a, b), /폴더 밖/); assert.equal(existsSync(join(outside, 'chat.jsonl')), false);
});

test('Claude transfer validates its incoming destination while preserving a longer compatible target history', t => {
  const root = temporary(t), a = account(root), b = account(root), id = randomUUID();
  const source = join(a.directory, 'projects', 'project', `${id}.jsonl`), destination = join(b.directory, 'projects', 'project', `${id}.jsonl`), duplicate = join(b.directory, 'projects', 'other', `${id}.jsonl`);
  for (const path of [source, destination, duplicate]) mkdirSync(join(path, '..'), { recursive: true });
  const header = JSON.stringify({ type: 'system', sessionId: id }) + '\n', bytes = header + JSON.stringify({ type: 'user', sessionId: id, message: { role: 'user', content: 'saved' } }) + '\n';
  writeFileSync(source, bytes); writeFileSync(destination, header); writeFileSync(duplicate, bytes + header);
  const validate = (snapshot: Parameters<typeof validateClaudeTransfer>[0], target: string) => validateClaudeTransfer(snapshot, b, id, target);
  assert.equal(copyTranscript({ transcript: source }, a, b, true, undefined, validate), destination);
  assert.equal(readFileSync(destination, 'utf8'), header);
  assert.equal(copyTranscript({ transcript: source }, a, b, false, undefined, validate), destination);
  assert.equal(readFileSync(destination, 'utf8'), bytes); assert.equal(readFileSync(source, 'utf8'), bytes);
  assert.equal(managedClaudeResume(b, id, destination), realpathSync(duplicate)); assert.equal(readFileSync(duplicate, 'utf8'), bytes + header);
});

for (const changed of ['source', 'target duplicate'] as const) test(`Claude ${changed} changed after validation cannot be published`, t => {
  const root = temporary(t), a = account(root), b = account(root), id = randomUUID();
  const source = join(a.directory, 'projects', 'project', `${id}.jsonl`), duplicate = join(b.directory, 'projects', 'other', `${id}.jsonl`), destination = join(b.directory, 'projects', 'project', `${id}.jsonl`);
  for (const path of [source, duplicate]) mkdirSync(join(path, '..'), { recursive: true });
  const bytes = JSON.stringify({ type: 'user', sessionId: id, message: { role: 'user', content: 'saved' } }) + '\n';
  writeFileSync(source, bytes); writeFileSync(duplicate, bytes);
  let appended = false;
  setPublicationTransport((args, input) => {
    if (!appended && args[0] === 'probe') { appendFileSync(changed === 'source' ? source : duplicate, JSON.stringify({ type: 'system', sessionId: id }) + '\n'); appended = true; }
    const result = spawnSync(publicationBinary(), args, { input: smallPublicationFixtureInput(input), encoding: 'utf8' });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr, error: result.error };
  });
  try { assert.throws(() => copyTranscript({ transcript: source }, a, b, false, undefined, (snapshot, target) => validateClaudeTransfer(snapshot, b, id, target)), /변경/); }
  finally { setPublicationTransport(); }
  assert.ok(appended); assert.equal(existsSync(destination), false);
  assert.ok(readFileSync(source, 'utf8').startsWith(bytes)); assert.ok(readFileSync(duplicate, 'utf8').startsWith(bytes));
  assert.equal(existsSync(join(b.directory, '.swapdesk-publications')), false);
});
