// CLI regression fixtures explicitly use the existing Korean locale.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { syncBuiltinESMExports } from 'node:module';
import fs, { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, appendFileSync, createReadStream, truncateSync, symlinkSync, lstatSync, statSync, renameSync, rmSync, utimesSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import * as pty from 'node-pty';
import { DatabaseSync } from 'node:sqlite';
import { codexChoiceLabels } from '../electron/cli-presentation';
import { codexHistoryRequest, codexResumeId, prepareCodexResume } from '../electron/codex-resume';
import { readCodexRolloutReference, validateCodexRolloutReference } from '../electron/codex-rollout';
import { CodexJsonlScanner } from '../electron/codex-jsonl';
import { CodexHistoryConflict, historySelection } from '../electron/codex-history';
import { copyTranscript } from '../electron/transcripts';
import { Store } from '../electron/store';
import { TerminalIntegration } from '../electron/terminal-integration';
import { SharedWorkspace } from '../electron/shared-workspace';
import { account, temporary, profileGuard, smallPublicationFixtureInput } from './helpers';
import { directoryIdentity, publicationBinary, setFileReferenceGuard, setPublicationTransport } from '../electron/file-publication';
import { enterConversationJob, writeConversationRecord } from '../electron/conversation-job-records';
import { identityCliFixture } from './fixtures/identity-cli';

function rollout(profile: string, id: string, extra = '') {
  const folder = join(profile, 'sessions/2026/09/27'); mkdirSync(folder, { recursive: true });
  const path = join(folder, `rollout-2026-09-27T00-00-00-${id}.jsonl`);
  writeFileSync(path, `${JSON.stringify({ type: 'session_meta', payload: { id } })}\n${extra}`);
  return path;
}
test('a multi-account prefix chain selects the newest Codex history in one comparison pass', t => {
  const home = temporary(t), id = randomUUID(), row = JSON.stringify({ type: 'event_msg', payload: { content: 'x'.repeat(20000) } }) + '\n';
  const records = Array.from({ length: 12 }, (_, i) => {
    const profile = account(home, { provider: 'codex' }).directory, path = rollout(profile, id, row.repeat(12 - i));
    return { path, profile, snapshot: readCodexRolloutReference(profile, path, id).snapshot };
  });
  const selection = historySelection(home, id);
  let chunks = 0;
  setFileReferenceGuard(streaming => { if (streaming) chunks++; });
  try {
    assert.deepEqual(selection.select(id, records, records.at(-1)), records);
    assert.equal(chunks, Math.ceil(records[0].snapshot.size / (64 * 1024)));
  } finally { setFileReferenceGuard(); selection.close(); }
});

test('a verified Codex body can be reused only after full digest, header and execution checks', t => {
  const home = temporary(t), a = account(home, { provider: 'codex' }), b = account(home, { provider: 'codex' });
  const id = randomUUID(), originator = `Codex SwapDesk ${randomUUID()}`, execution = { originator };
  const header = JSON.stringify({ type: 'session_meta', payload: { id, source: 'cli', cwd: home, originator } }) + '\n';
  const row = JSON.stringify({ type: 'response_item', payload: { text: 'x'.repeat(1024 * 1024) }, timestamp: '2026-09-02T12:00:01Z' }) + '\n';
  const source = rollout(a.directory, id), copy = rollout(b.directory, id);
  writeFileSync(source, header + row); writeFileSync(copy, header + row);
  const first = readCodexRolloutReference(a.directory, source, id, false, execution);
  assert.equal(first.timestamp, '2026-09-02T12:00:01Z');
  const parsed = t.mock.method(CodexJsonlScanner.prototype, 'push');
  const second = readCodexRolloutReference(b.directory, copy, id, false, execution);
  assert.equal(second.timestamp, first.timestamp);
  assert.equal(second.snapshot.digest, first.snapshot.digest);
  assert.equal(second.snapshot.root.path, fs.realpathSync(b.directory));
  assert.equal(parsed.mock.calls.reduce((n, call) => n + call.arguments[0].length, 0), Buffer.byteLength(header));
  let chunks = 0;
  setFileReferenceGuard(streaming => { if (streaming && ++chunks === 2) throw new Error('cancelled'); });
  try { assert.throws(() => readCodexRolloutReference(b.directory, copy, id), /cancelled/); }
  finally { setFileReferenceGuard(); }
  assert.throws(() => readCodexRolloutReference(b.directory, copy, randomUUID()), /ID/);
  assert.throws(() => readCodexRolloutReference(b.directory, copy, id, false, { ...execution, originator: 'other' }), /일치/);

  const branch = row.replace('12:00:01Z', '12:00:02Z');
  writeFileSync(copy, header + branch);
  const revised = readCodexRolloutReference(b.directory, copy, id, false, execution);
  assert.equal(revised.snapshot.size, first.snapshot.size);
  assert.notEqual(revised.snapshot.digest, first.snapshot.digest);
  assert.equal(revised.timestamp, '2026-09-02T12:00:02Z');
  writeFileSync(copy, header + branch.slice(0, -2) + '!\n');
  assert.throws(() => readCodexRolloutReference(b.directory, copy, id), /형식/);
  assert.throws(() => validateCodexRolloutReference(revised.snapshot, id), /변경/);
  writeFileSync(copy, header + branch + '{"type":"event_msg"');
  assert.equal(readCodexRolloutReference(b.directory, copy, id).timestamp, '2026-09-02T12:00:02Z');
});

test('Codex resume validates a large instruction header without keeping it as a single buffer', t => {
  const home = temporary(t), a = account(home, { provider: 'codex' }), id = randomUUID(), path = rollout(a.directory, id);
  const header = { type: 'session_meta', payload: { id, base_instructions: 'x'.repeat(9 * 1024 * 1024) } };
  writeFileSync(path, JSON.stringify(header) + '\n'); const before = statSync(path);
  const reference = readCodexRolloutReference(a.directory, path, id);
  assert.equal(reference.metadata.id, id); assert.ok(reference.header.size > 8 * 1024 * 1024);
  prepareCodexResume(home, a, [a], ['resume', id], true);
  assert.equal(statSync(path).ino, before.ino); assert.equal(statSync(path).size, before.size);
});
function paginated(profile: string, id: string, base?: string, offset = 1) {
  const path = rollout(profile, id);
  writeFileSync(path, JSON.stringify({ type: 'session_meta', payload: { id, history_mode: 'paginated', ...(base ? { history_base: { thread_id: base, end_ordinal_exclusive: 1, end_byte_offset: offset } } : {}) } }) + '\n');
  return path;
}

test('Codex refusal checks source logical and physical ancestor jobs before creating history state', t => {
  for (const affected of ['source', 'ancestor physical', 'ancestor logical', 'source uppercase', 'ancestor physical uppercase', 'ancestor logical uppercase'] as const) {
    const home = temporary(t), a = account(home, { provider: 'codex' }), b = account(home, { provider: 'codex' }), id = randomUUID(), physicalId = randomUUID(), logicalId = randomUUID();
    const parent = paginated(a.directory, physicalId), parentMeta = JSON.parse(readFileSync(parent, 'utf8'));
    parentMeta.payload.id = logicalId; writeFileSync(parent, JSON.stringify(parentMeta) + '\n');
    const source = paginated(a.directory, id, physicalId, statSync(parent).size), sourceBytes = readFileSync(source), parentBytes = readFileSync(parent);
    const key = affected.replace(' uppercase', '');
    const idKey = key === 'source' ? id : key === 'ancestor physical' ? physicalId : logicalId;
    const nativeId = affected.endsWith('uppercase') ? idKey.toUpperCase() : idKey;
    const ledger = writeConversationRecord({ version: 1, id: randomUUID(), provider: 'codex', nativeId, root: directoryIdentity(a.directory), phase: 'conflict', transactions: [] }), saved = readFileSync(ledger);
    assert.throws(() => prepareCodexResume(home, b, [a, b], ['resume', id]), /이전 준비|작업 기록/);
    assert.deepEqual(readFileSync(source), sourceBytes); assert.deepEqual(readFileSync(parent), parentBytes); assert.deepEqual(readFileSync(ledger), saved);
    assert.equal(existsSync(join(b.directory, 'sessions')), false); assert.equal(existsSync(join(b.directory, '.swapdesk-publications')), false);
    assert.equal(existsSync(join(home, '.swapdesk', 'codex-history.sqlite')), false);
  }
});

test('Codex refusal retains the current job exemption while protecting another unfinished source job', t => {
  const home = temporary(t), a = account(home, { provider: 'codex' }), b = account(home, { provider: 'codex' }), id = randomUUID(), jobId = randomUUID();
  const source = rollout(a.directory, id);
  writeConversationRecord({ version: 1, id: jobId, provider: 'codex', nativeId: id, root: directoryIdentity(a.directory), phase: 'prepared', transactions: [] });
  enterConversationJob(jobId);
  try { assert.ok(prepareCodexResume(home, b, [a, b], ['resume', id])); }
  finally { enterConversationJob(); }
  assert.deepEqual(readFileSync(join(b.directory, 'sessions/2026/09/27', source.split('/').at(-1)!)), readFileSync(source));
  assert.throws(() => prepareCodexResume(home, b, [a, b], ['resume', id]), /이전 준비|작업 기록/);
});

test('Codex resume rejects late conflicts in an empty target or registered profile, including logical ancestor IDs', t => {
  for (const affected of ['empty target', 'empty registered source', 'ancestor logical elsewhere'] as const) {
    const home = temporary(t), a = account(home, { provider: 'codex' }), b = account(home, { provider: 'codex' }), other = account(home, { provider: 'codex' }), id = randomUUID(), physicalId = randomUUID(), logicalId = randomUUID();
    let parent: string | undefined;
    if (affected === 'ancestor logical elsewhere') {
      parent = paginated(a.directory, physicalId); const meta = JSON.parse(readFileSync(parent, 'utf8')); meta.payload.id = logicalId; writeFileSync(parent, JSON.stringify(meta) + '\n');
    }
    const source = parent ? paginated(a.directory, id, physicalId, statSync(parent).size) : rollout(a.directory, id);
    const sourceBytes = readFileSync(source), parentBytes = parent ? readFileSync(parent) : undefined;
    const profile = affected === 'empty target' ? b : other, nativeId = affected === 'ancestor logical elsewhere' ? logicalId : id;
    let inserted = false, publishes = 0;
    setPublicationTransport((argv, input) => {
      const result = spawnSync(publicationBinary(), argv, { input: smallPublicationFixtureInput(input), encoding: 'utf8' });
      if (!inserted && argv[0] === 'probe' && result.status === 0) {
        inserted = true;
        writeConversationRecord({ version: 1, id: randomUUID(), provider: 'codex', nativeId, root: directoryIdentity(profile.directory), phase: 'conflict', transactions: [] });
      }
      if (argv[0] === 'publish') publishes++;
      return { status: result.status, stdout: result.stdout, stderr: result.stderr, error: result.error };
    });
    try { assert.throws(() => prepareCodexResume(home, b, [a, b, other], ['resume', id]), /이전 준비|작업 기록/); }
    finally { setPublicationTransport(); }
    assert.equal(inserted, true); assert.equal(publishes, 0); assert.deepEqual(readFileSync(source), sourceBytes);
    if (parent) assert.deepEqual(readFileSync(parent), parentBytes);
    assert.equal(existsSync(join(b.directory, 'sessions')), false); assert.equal(existsSync(join(b.directory, 'archived_sessions')), false);
    assert.equal(existsSync(join(b.directory, '.swapdesk-publications')), false);
    assert.throws(() => prepareCodexResume(home, b, [a, b, other], ['resume', id]), /이전 준비|작업 기록/);
  }
});

test('Codex resume refuses an unavailable registered source instead of excluding it from history investigation', t => {
  const home = temporary(t), a = account(home, { provider: 'codex' }), b = account(home, { provider: 'codex' }), missing = account(home, { provider: 'codex' }), id = randomUUID();
  const source = rollout(a.directory, id), bytes = readFileSync(source); rmSync(missing.directory, { recursive: true });
  assert.throws(() => prepareCodexResume(home, b, [a, b, missing], ['resume', id]), /ENOENT|폴더/);
  assert.deepEqual(readFileSync(source), bytes); assert.equal(existsSync(join(b.directory, 'sessions')), false);
  assert.equal(existsSync(join(home, '.swapdesk', 'codex-history.sqlite')), false);
  assert.ok(prepareCodexResume(home, b, [a, b], ['resume', id]));
});

test('Codex refusal validates every root and archived ancestor JSONL body without modifying state', t => {
  const invalid = [Buffer.from('{broken-json}\n'), Buffer.from('null\n'), Buffer.from('[]\n'), Buffer.from('true\n'), Buffer.from('"text"\n'), Buffer.from('{"payload":{}}\n'), Buffer.from([123, 34, 116, 121, 112, 101, 34, 58, 34, 0xff, 34, 125, 10])];
  for (const body of invalid) for (const ancestor of [false, true]) {
    const home = temporary(t), a = account(home, { provider: 'codex' }), b = account(home, { provider: 'codex' }), id = randomUUID(), base = randomUUID();
    const source = ancestor ? paginated(a.directory, id, base, 1) : rollout(a.directory, id), broken = ancestor ? paginated(a.directory, base) : source;
    if (ancestor) { const archived = join(a.directory, 'archived_sessions'); mkdirSync(archived); renameSync(broken, join(archived, broken.split('/').at(-1)!)); }
    const path = ancestor ? join(a.directory, 'archived_sessions', broken.split('/').at(-1)!) : source;
    writeFileSync(path, Buffer.concat([readFileSync(path), body]));
    const before = readFileSync(path), leaf = readFileSync(source);
    assert.throws(() => prepareCodexResume(home, b, [a, b], ['resume', id]), /기록|UTF-8|형식/);
    assert.deepEqual(readFileSync(path), before); assert.deepEqual(readFileSync(source), leaf);
    assert.equal(existsSync(join(b.directory, 'sessions')), false); assert.equal(existsSync(join(b.directory, 'archived_sessions')), false);
    assert.equal(existsSync(join(b.directory, '.swapdesk-publications')), false); assert.equal(existsSync(join(b.directory, 'goals_1.sqlite')), false);
    assert.equal(existsSync(join(home, '.swapdesk', 'codex-history.sqlite')), false);
  }
});

test('Codex streaming history accepts fragmented Unicode and escapes with nested JSON values', t => {
  const home = temporary(t), a = account(home, { provider: 'codex' }), id = randomUUID(), source = rollout(a.directory, id), header = readFileSync(source, 'utf8');
  const prefix = '{"ty\\u0070e":"event_msg","payload":{"type":"agent_message","padding":"', timestamp = '2026-10-03T01:02:03Z';
  for (const fragment of ['한😀', '\\uD83D\\uDE00', '\\n\\t\\"\\\\']) {
    const padding = 'x'.repeat(64 * 1024 - Buffer.byteLength(header + prefix) - 1);
    const row = prefix + padding + fragment + '","values":[null,true,false,-0,1.25e-12,{"label":"nested"}]},"timestamp":"' + timestamp + '"}\n';
    assert.equal(JSON.parse(row).type, 'event_msg'); writeFileSync(source, header + row);
    const result = readCodexRolloutReference(a.directory, source, id);
    assert.equal(result.metadata.id, id); assert.equal(result.timestamp, timestamp); assert.equal(result.snapshot.size, Buffer.byteLength(header + row));
    assert.equal(prepareCodexResume(home, a, [a], ['resume', id]), null);
  }
});

test('Codex streaming history rejects malformed JSON tokens after a fragmented string without rewriting it', t => {
  const home = temporary(t), a = account(home, { provider: 'codex' }), id = randomUUID(), source = rollout(a.directory, id), header = readFileSync(source, 'utf8');
  const prefix = '{"type":"event_msg","padding":"', padding = 'x'.repeat(64 * 1024 - Buffer.byteLength(header + prefix) - 1);
  const invalid = ['","value":01}', '","value":1e+}', '","value":[true,]}', '","value":{"a":false,}}', '\\q"}', '\\u12g4"}', '","type":null}'];
  for (const suffix of invalid) {
    const bytes = Buffer.from(header + prefix + padding + suffix + '\n'); writeFileSync(source, bytes);
    if (suffix.endsWith('null}')) assert.equal(JSON.parse(prefix + padding + suffix).type, null);
    else assert.throws(() => JSON.parse(prefix + padding + suffix), SyntaxError);
    assert.throws(() => prepareCodexResume(home, a, [a], ['resume', id]), /형식/);
    assert.deepEqual(readFileSync(source), bytes); assert.equal(existsSync(join(a.directory, '.swapdesk-publications')), false);
  }
});

test('Codex refusal leaves an existing selection ledger byte-identical when an ancestor body is invalid', t => {
  const home = temporary(t), a = account(home, { provider: 'codex' }), b = account(home, { provider: 'codex' }), id = randomUUID(), base = randomUUID();
  rollout(a.directory, id, '{"type":"future_extension","payload":{"keep":true}}\n');
  prepareCodexResume(home, b, [a, b], ['resume', id]);
  const ledger = join(home, '.swapdesk', 'codex-history.sqlite');
  if (!existsSync(ledger)) {
    mkdirSync(join(home, '.swapdesk'), { recursive: true });
    const db = new DatabaseSync(ledger); db.exec('CREATE TABLE selections (session_id TEXT PRIMARY KEY, ignored TEXT NOT NULL)'); db.close();
  }
  const before = readFileSync(ledger);
  const source = paginated(a.directory, id, base), parent = paginated(a.directory, base); writeFileSync(parent, readFileSync(parent, 'utf8') + '{broken-json}\n');
  rmSync(join(b.directory, 'sessions'), { recursive: true });
  assert.throws(() => prepareCodexResume(home, b, [a, b], ['resume', id]), /기록|형식/);
  assert.deepEqual(readFileSync(ledger), before); assert.equal(existsSync(join(b.directory, 'sessions')), false); assert.ok(existsSync(source));
});

test('Codex history choices publish lazily and refuse a concurrent choice without replacing its saved bytes', t => {
  const home = temporary(t), id = randomUUID(), profiles = [account(home, { provider: 'codex' }), account(home, { provider: 'codex' })];
  const records = profiles.map((profile, index) => {
    const path = rollout(profile.directory, id, JSON.stringify({ type: 'future_extension', payload: { branch: index } }) + '\n');
    return { path, profile: profile.directory, snapshot: readCodexRolloutReference(profile.directory, path, id).snapshot };
  });
  const expected = Object.fromEntries(records.map(record => [record.path, record.snapshot.digest]));
  const first = historySelection(home, id), second = historySelection(home, id), ledger = join(home, '.swapdesk', 'codex-history.sqlite');
  try {
    first.select(id, records, undefined, { path: records[0].path, expected });
    second.select(id, records, undefined, { path: records[1].path, expected });
    assert.equal(existsSync(ledger), false); first.apply();
    const saved = readFileSync(ledger);
    assert.throws(() => second.verify(), /선택 기록.*변경/); assert.throws(() => second.apply(), /선택 기록.*변경/);
    assert.deepEqual(readFileSync(ledger), saved);
  } finally { first.close(); second.close(); }
});

test('an already copied Codex fork restores its transitive history bases, including archived physical rollouts', t => {
  const home = temporary(t), original = join(home, '.codex'), a = account(home, { provider: 'codex' }), b = account(home, { provider: 'codex' });
  const id = randomUUID(), parent = randomUUID(), base = randomUUID();
  const source = paginated(original, id, parent), middle = paginated(b.directory, parent, base);
  const oldest = paginated(original, base), archived = join(original, 'archived_sessions'); mkdirSync(archived);
  const archivedPath = join(archived, oldest.split('/').at(-1)!);
  renameSync(oldest, archivedPath);
  const physical = JSON.parse(readFileSync(archivedPath, 'utf8')); physical.payload.id = randomUUID(); writeFileSync(archivedPath, JSON.stringify(physical) + '\n');
  const target = paginated(a.directory, id, parent), before = readFileSync(target);
  rollout(original, randomUUID());
  assert.ok(prepareCodexResume(home, a, [a, b], ['resume', id]));
  assert.deepEqual(readFileSync(join(a.directory, 'sessions/2026/09/27', middle.split('/').at(-1)!)), readFileSync(middle));
  assert.deepEqual(readFileSync(join(a.directory, 'archived_sessions', archivedPath.split('/').at(-1)!)), readFileSync(archivedPath));
  assert.deepEqual(readFileSync(target), before); assert.deepEqual(readFileSync(source), before);
  assert.equal(prepareCodexResume(home, a, [a, b], ['resume', id]), null);
});

test('a Codex conversation that went back to earlier requests resumes from its newest file and keeps the earlier ones', t => {
  const home = temporary(t), a = account(home, { provider: 'codex' }), b = account(home, { provider: 'codex' }), id = randomUUID();
  const ids = ['019f0000-0000-7000-8000-000000000001', '019f0000-0000-7000-8000-000000000002', '019f0000-0000-7000-8000-000000000003'];
  const name = (rollout: string) => `rollout-2026-09-27T00-00-00-${id}_${rollout}.jsonl`, copied = (rollout: string) => join(b.directory, 'sessions/2026/09/27', name(rollout));
  const back = (profile: string, rollout: string, base?: string) => {
    const path = join(profile, 'sessions/2026/09/27', name(rollout));
    writeFileSync(path, JSON.stringify({ type: 'session_meta', payload: { id, history_mode: 'paginated', ...(base ? { history_base: { thread_id: base, end_ordinal_exclusive: 1, end_byte_offset: 1 } } : {}) } }) + '\n'); return path;
  };
  const first = paginated(a.directory, id), kept = paginated(b.directory, id); appendFileSync(first, '{"type":"event_msg"}\n');
  const files = [first, back(a.directory, ids[1], ids[0]), back(a.directory, ids[0], id)], before = files.map(path => readFileSync(path));
  const resume = (target = b, context = {}) => prepareCodexResume(home, target, [a, b], ['resume', id], false, undefined, {}, undefined, 'global', context);
  assert.equal(resume(a), null, 'one account holds every file');
  // `codex resume` in a terminal passes the file that a work was last connected to.
  for (const path of files) assert.equal(resume(a, { aliases: [{ profile: a.directory, path }] }), null);
  assert.equal(resume()?.destination, copied(ids[1]));
  assert.deepEqual(readFileSync(copied(ids[1])), before[1]); assert.deepEqual(readFileSync(copied(ids[0])), before[2]); assert.deepEqual(readFileSync(kept), before[0]);
  assert.equal(resume(), null);
  // Going back to the first request leaves no reference to the earlier files.
  back(a.directory, ids[2]); assert.equal(resume()?.destination, copied(ids[2])); assert.equal(resume(), null);
  assert.deepEqual(files.map(path => readFileSync(path)), before);
  // Codex opens the file saved in its database, also when another one is newer.
  const state = new DatabaseSync(join(b.directory, 'state_5.sqlite')); t.after(() => state.close());
  state.exec('PRAGMA journal_mode=WAL; CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL)');
  state.prepare('INSERT INTO threads VALUES (?,?)').run(id, kept); appendFileSync(first, '{"type":"event_msg"}\n'); before[0] = readFileSync(first);
  assert.equal(resume()?.destination, kept); assert.deepEqual(readFileSync(kept), before[0]);
  state.prepare('UPDATE threads SET rollout_path=?').run(copied(ids[2])); assert.equal(resume(), null);
  // Two branches of the newest file are still the user's choice.
  appendFileSync(join(a.directory, 'sessions/2026/09/27', name(ids[2])), '{"type":"source"}\n'); appendFileSync(copied(ids[2]), '{"type":"target"}\n');
  assert.throws(() => resume(), CodexHistoryConflict);
});

/** What is left of a state database after a failed disk or an interrupted copy. SQLite calls the first "not a database" and the second "malformed". */
const damagedStates = { 'not a database': () => Buffer.alloc(8192, 0x41), malformed: (saved: Buffer) => Buffer.from(saved).fill(0xff, 100) };
for (const [damage, change] of Object.entries(damagedStates)) for (const owner of ['selected', 'other'] as const) test(`a state database of the ${owner} account that is ${damage} does not keep an earlier request of a Codex conversation from resuming`, t => {
  const home = temporary(t), a = account(home, { provider: 'codex' }), b = account(home, { provider: 'codex' }), id = randomUUID();
  const newest = `rollout-2026-09-27T00-00-00-${id}_019f0000-0000-7000-8000-000000000001.jsonl`, folder = 'sessions/2026/09/27';
  const first = paginated(a.directory, id), kept = paginated(b.directory, id), back = join(a.directory, folder, newest);
  writeFileSync(back, readFileSync(first, 'utf8').replace(/}}\n$/, `,"history_base":{"thread_id":"${id}","end_ordinal_exclusive":1,"end_byte_offset":1}}}\n`));
  const state = join((owner === 'selected' ? b : a).directory, 'state_5.sqlite'), db = new DatabaseSync(state);
  db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL)'); db.prepare('INSERT INTO threads VALUES (?,?)').run(id, owner === 'selected' ? kept : first); db.close();
  const saved = readFileSync(state), resume = () => prepareCodexResume(home, b, [a, b], ['resume', id]);
  // Another failure says nothing about the saved path, so the reason is reported.
  const holder = new DatabaseSync(state); holder.exec('BEGIN EXCLUSIVE');
  try { assert.throws(resume, /어느 기록을 여는지 확인하지 못했습니다.*database is locked/); } finally { holder.close(); }
  assert.ok(!existsSync(join(b.directory, folder, newest)));
  writeFileSync(state, change(saved)); const damaged = readFileSync(state);
  // Codex rebuilds a damaged database and opens the newest file, so that file has to be there.
  assert.equal(resume()?.destination, join(b.directory, folder, newest)); assert.equal(resume(), null);
  assert.deepEqual(readFileSync(join(b.directory, folder, newest)), readFileSync(back)); assert.deepEqual(readFileSync(state), damaged);
});

test('missing, cyclic, conflicting or truncated Codex ancestry fails before publishing any history', t => {
  const home = temporary(t), original = join(home, '.codex'), a = account(home, { provider: 'codex' }), b = account(home, { provider: 'codex' });
  const id = randomUUID(), parent = randomUUID(), base = randomUUID();
  paginated(original, id, parent); const middle = paginated(original, parent, base);
  assert.throws(() => prepareCodexResume(home, a, [a, b], ['resume', id]), /원본.*찾을 수/);
  assert.ok(!existsSync(join(a.directory, 'sessions')));
  const oldest = paginated(original, base, id);
  assert.throws(() => prepareCodexResume(home, a, [a, b], ['resume', id]), /순환/);
  assert.ok(!existsSync(join(a.directory, 'sessions')));
  paginated(original, base); paginated(b.directory, base, parent);
  assert.throws(() => prepareCodexResume(home, a, [a, b], ['resume', id]), /서로 다른 내용/);
  rmSync(join(b.directory, 'sessions'), { recursive: true });
  paginated(original, parent, base, readFileSync(oldest).length + 1);
  assert.throws(() => prepareCodexResume(home, a, [a, b], ['resume', id]), /참조 범위/);
  assert.ok(!existsSync(join(a.directory, 'sessions')));
  paginated(original, parent, base); writeFileSync(oldest, '{"type":');
  assert.throws(() => prepareCodexResume(home, a, [a, b], ['resume', id]), /다 저장되지 않아/);
  writeFileSync(oldest, '{"type":\n{"type":"event_msg"}\n');
  assert.throws(() => prepareCodexResume(home, a, [a, b], ['resume', id]), /다 저장되지 않아/);
  assert.ok(!existsSync(join(a.directory, 'sessions'))); assert.ok(existsSync(middle));
});
test('only explicit local Codex resume IDs prepare a conversation, preserving other command semantics', () => {
  const id = randomUUID();
  for (const args of [['resume', id], ['-p', 'work', 'resume', id], ['exec', 'resume', id], ['resume', '--model', 'gpt', id], ['resume', '--', id], ['-cmodel="resume"', 'resume', id], ['--config=model="resume"', 'resume', id], ['resume', '--', id, '--help']]) assert.equal(codexResumeId(args), id);
  for (const args of [['resume'], ['resume', '--last'], ['resume', 'name'], ['--remote', 'ws://localhost:1', 'resume', id], ['exec', 'prompt', 'resume', id], ['resume', id, '--help'], ['-c', 'resume', id], ['--', 'resume', id]]) assert.equal(codexResumeId(args), null);
});

test('Codex history selection distinguishes parents, names, prompts and local scope', () => {
  const id = randomUUID(), upper = id.toUpperCase();
  for (const args of [['fork', upper], ['-p', 'name', 'fork', '--', upper]]) {
    assert.equal(codexResumeId(args), null);
    assert.equal(codexHistoryRequest(args)?.protect, id);
  }
  for (const args of [['resume', 'name'], ['exec', 'resume', '--last', id], ['resume', '--all'], ['fork', '--all', '--last']]) {
    assert.equal(codexResumeId(args), null);
    assert.equal(codexHistoryRequest(args)?.protect, 'profile');
  }
  for (const args of [['resume'], ['resume', '--last'], ['exec', 'resume', '--last'], ['--', 'fork', id],
    ['exec', 'fork', id], ['fork', '--remote', 'fixture', id], ['resume', '--cloud', id], ['fork', upper, '-h']])
    assert.equal(codexHistoryRequest(args)?.protect, undefined);
});

test('launcher protects late resume, fork and all-project requests without a confirmed thread', async t => {
  let integration: TerminalIntegration | undefined;
  t.after(() => integration?.shutdown());
  const home = temporary(t), a = account(home, { provider: 'codex', identity: 'fixture-choice-codex' });
  const store = new Store(join(home, '.swapdesk')), cli = join(home, 'fixture');
  writeFileSync(cli, identityCliFixture([a], "console.log('started');"), { mode: 0o700 });
  store.state.accounts = [a]; store.state.active.codex = a.id;
  store.state.settings.codexPath = cli; store.save();
  integration = new TerminalIntegration(home, store.directory, process.execPath, resolve('dist-electron/launcher.cjs'));
  await integration.install('zsh', { codex: cli });
  const id = randomUUID(), launcher = join(integration.bin, 'codex');
  for (const args of [['resume', id], ['fork', id], ['exec', 'resume', '--all', '--last']]) {
    const result = spawnSync(launcher, args, { encoding: 'utf8', cwd: home, timeout: 15000 });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /started/);
  }
  const db = new DatabaseSync(join(store.directory, 'usage.sqlite'), { readOnly: true });
  try {
    const rows = db.prepare(`SELECT e.native, m.value FROM executions e LEFT JOIN metadata m
      ON m.key='codex-storage:'||e.id ORDER BY e.rowid`).all();
    assert.deepEqual(rows.map(row => [row.native, row.value]), [[null, id], [null, id], [null, 'profile']]);
  } finally { db.close(); }
});

test('installed launcher resumes a default-profile ID under the selected account without transferring credentials or other chats', async t => {
  const home = temporary(t), original = join(home, '.codex'), a = account(home, { provider: 'codex', identity: 'fixture-selected-codex' }), id = randomUUID();
  const source = rollout(original, id, '{"type":"response_item","payload":{"role":"user"}}\n'), unrelated = rollout(original, randomUUID());
  const sourceBytes = readFileSync(source); writeFileSync(join(original, 'auth.json'), 'original credential'); writeFileSync(join(a.directory, 'auth.json'), 'selected credential');
  const store = new Store(join(home, '.swapdesk')); store.state.settings.language = 'ko'; store.state.accounts = [a]; store.state.active.codex = a.id;
  const fixture = join(home, 'fixture');
  writeFileSync(fixture, identityCliFixture([a], `const fs=require('fs'),path=require('path');const id=process.argv[3];const files=fs.readdirSync(path.join(process.env.CODEX_HOME,'sessions/2026/09/27'));console.log(JSON.stringify({id,found:files.some(p=>p.endsWith(id+'.jsonl')),profile:process.env.CODEX_HOME}));`), { mode: 0o700 });
  store.state.settings.codexPath = fixture; store.save();
  const integration = new TerminalIntegration(home, store.directory, process.execPath, resolve('dist-electron/launcher.cjs')); await integration.install('zsh', { codex: fixture });
  const result = spawnSync(join(integration.bin, 'codex'), ['resume', id], { encoding: 'utf8', cwd: home });
  assert.equal(result.status, 0, result.stderr); assert.deepEqual(JSON.parse(result.stdout), { id, found: true, profile: a.directory });
  assert.deepEqual(readFileSync(source), sourceBytes); assert.equal(readFileSync(join(a.directory, 'auth.json'), 'utf8'), 'selected credential');
  assert.equal(readFileSync(join(original, 'auth.json'), 'utf8'), 'original credential');
  assert.ok(!existsSync(join(a.directory, 'sessions/2026/09/27', unrelated.split('/').at(-1)!)));
});

for (const megabytes of [0, 257]) test(`installed launcher resumes the same ${megabytes ? 'over-256 MiB' : 'ordinary'} account history after the previous CLI appended its exit record`, { timeout: 180000 }, async t => {
  let integration: TerminalIntegration | undefined;
  t.after(() => integration?.shutdown());
  const home = temporary(t), a = account(home, { provider: 'codex', identity: 'fixture-resumed-codex' }), id = randomUUID(), source = rollout(a.directory, id);
  const row = Buffer.from(JSON.stringify({ type: 'event_msg', payload: { type: 'fixture_padding', content: 'x'.repeat(64 * 1024) } }) + '\n');
  for (let count = 0; count < megabytes * 16; count++) appendFileSync(source, row);
  if (megabytes) {
    appendFileSync(source, '{"type":"response_item","payload":{"type":"function_call_output","output":"');
    const toolOutput = Buffer.alloc(64 * 1024, 'x'); for (let count = 0; count < 9 * 16; count++) appendFileSync(source, toolOutput);
    appendFileSync(source, '한😀\\n\\uD83D\\uDE00"}}\n');
  }
  const retained = join(a.directory, `.swapdesk-workspace-originals-${a.id}`, 'sessions/2026/09/27', source.split('/').at(-1)!);
  const before = statSync(source), credential = join(a.directory, 'auth.json'); writeFileSync(credential, 'fixture selected credential');
  const hash = createHash('sha256'); for await (const bytes of createReadStream(source)) hash.update(bytes);
  const initialDigest = hash.digest('hex');
  if (megabytes) assert.ok(before.size > 256 * 1024 * 1024);
  const store = new Store(join(home, '.swapdesk')); store.state.settings.language = 'ko'; store.state.accounts = [a]; store.state.active.codex = a.id;
  if (!megabytes) store.state.activities = [{ id: randomUUID(), at: 0, level: 'info', title: 'x'.repeat(2 * 1024 * 1024) }];
  const fixture = join(home, 'closed-cli-fixture'), marker = join(home, 'fixture-executions'), exitRecord = '{"type":"event_msg","payload":{"type":"fixture_cli_exit"}}\n';
  const fixtureBody = `const fs=require('node:fs');const args=process.argv.slice(2);if(args[0]!=='resume'||args[1]!==${JSON.stringify(id)})process.exit(2);if(!process.env.CODEX_HOME?.startsWith(${JSON.stringify(join(home,'.codex-'))}))process.exit(3);const file=${JSON.stringify(source)};fs.appendFileSync(${JSON.stringify(marker)},'spawn\\n');fs.appendFileSync(file,${JSON.stringify(exitRecord)});console.log(JSON.stringify({id:args[1],profile:process.env.CODEX_HOME}));`;
  writeFileSync(fixture, identityCliFixture([a], fixtureBody), { mode: 0o700 });
  store.state.settings.codexPath = fixture; store.save();
  integration = new TerminalIntegration(home, store.directory, process.execPath, resolve('dist-electron/launcher.cjs'));
  await integration.install('zsh', { codex: fixture });
  const invoke = () => spawnSync(join(integration.bin, 'codex'), ['resume', id], { encoding: 'utf8', cwd: home, timeout: 90000 });
  let sharedInode = 0;
  for (let iteration = 1; iteration <= 2; iteration++) {
    const result = invoke();
    assert.equal(result.error, undefined); assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { id, profile: a.directory });
    const after = statSync(source); if (iteration === 1) sharedInode = after.ino; assert.equal(after.ino, sharedInode); assert.equal(after.size, before.size + iteration * Buffer.byteLength(exitRecord));
  }
  assert.equal(sharedInode, before.ino); assert.equal(existsSync(retained), false);
  const preserved = createHash('sha256'); for await (const bytes of createReadStream(source, { start: 0, end: before.size - 1 })) preserved.update(bytes);
  assert.equal(preserved.digest('hex'), initialDigest); assert.equal(readFileSync(credential, 'utf8'), 'fixture selected credential');
  assert.equal(existsSync(join(home, '.codex')), false); assert.equal(existsSync(join(a.directory, '.swapdesk-publications')), false);
  const completedSize = statSync(source).size, executions = readFileSync(marker, 'utf8'); assert.equal(executions, 'spawn\nspawn\n');
  if (megabytes) {
    const b = account(home, { provider: 'codex', identity: 'fixture-next-codex' }); store.state.accounts.push(b); store.state.active.codex = b.id; store.save();
    writeFileSync(fixture, identityCliFixture([a, b], fixtureBody), { mode: 0o700 });
    const result = invoke(); assert.equal(result.status, 0, result.stderr); assert.equal(JSON.parse(result.stdout).profile, b.directory);
    assert.equal(statSync(source).ino, sharedInode); assert.equal(statSync(source).size, completedSize + Buffer.byteLength(exitRecord));
    assert.equal(sharedInode, before.ino); assert.equal(existsSync(retained), false);
  }
  const sharedSize = statSync(source).size, sharedExecutions = readFileSync(marker, 'utf8');
  const invalidTails = [
    { bytes: Buffer.from('{broken-json}\n'), expected: /형식/ },
    { bytes: Buffer.concat([Buffer.from('{"type":"event_msg","payload":"'), Buffer.from([0xff]), Buffer.from('"}\n')]), expected: /형식|UTF-8/ },
  ];
  for (const tail of invalidTails) {
    appendFileSync(source, tail.bytes);
    try {
      const refused = invoke(); assert.equal(refused.error, undefined); assert.equal(refused.status, 1); assert.match(refused.stderr, tail.expected);
      assert.equal(readFileSync(marker, 'utf8'), sharedExecutions); assert.equal(statSync(source).size, sharedSize + tail.bytes.length);
    } finally { truncateSync(source, sharedSize); }
  }
  const finalPrefix = createHash('sha256'); for await (const bytes of createReadStream(source, { start: 0, end: before.size - 1 })) finalPrefix.update(bytes);
  assert.equal(finalPrefix.digest('hex'), initialDigest); assert.equal(readFileSync(credential, 'utf8'), 'fixture selected credential');
});

test('resuming back and forth retains appended history and refuses divergent records', t => {
  const home = temporary(t), sourceProfile = join(home, '.codex'), a = account(home, { provider: 'codex' }), b = account(home, { provider: 'codex' }), id = randomUUID();
  const source = rollout(sourceProfile, id), initial = readFileSync(source);
  const first = prepareCodexResume(home, a, [a, b], ['resume', id])!; assert.equal(statSync(first.destination).mode & 0o777, 0o600);
  writeFileSync(first.destination, Buffer.concat([initial, Buffer.from('{"type":"later"}\n')]));
  const second = prepareCodexResume(home, b, [a, b], ['resume', id])!;
  writeFileSync(second.destination, readFileSync(second.destination, 'utf8') + '{"type":"latest"}\n');
  prepareCodexResume(home, a, [a, b], ['resume', id]); assert.deepEqual(readFileSync(first.destination), readFileSync(second.destination));
  assert.deepEqual(readFileSync(source), initial);
  writeFileSync(second.destination, Buffer.concat([initial, Buffer.from('{"type":"conflict"}\n')]));
  const before = readFileSync(first.destination); assert.throws(() => prepareCodexResume(home, a, [a, b], ['resume', id]), /서로 다른 내용/); assert.deepEqual(readFileSync(first.destination), before);
  writeFileSync(second.destination, Buffer.concat([initial, Buffer.from('{"type":"conf')]));
  assert.throws(() => prepareCodexResume(home, a, [a, b], ['resume', id]), /서로 다른 내용/); assert.deepEqual(readFileSync(first.destination), before);
});

test('Codex resumes a conversation whose last row was left unfinished and carries that row to the other account', t => {
  const home = temporary(t), a = account(home, { provider: 'codex' }), b = account(home, { provider: 'codex' }), id = randomUUID();
  const source = rollout(a.directory, id), good = readFileSync(source), row = Buffer.from('{"type":"event_msg","payload":{"type":"agent_message","message":"쓰다 만 답"}}');
  const continued = Buffer.from('\n{"type":"event_msg","payload":{"type":"user_message"}}\n');
  let last = good;
  for (const tail of [row.subarray(0, 20), row.subarray(0, row.length - 6), row, Buffer.concat([row, continued])]) {
    last = Buffer.concat([good, tail]); writeFileSync(source, last);
    const resumed = prepareCodexResume(home, b, [a, b], ['resume', id])!;
    assert.deepEqual(readFileSync(resumed.destination), last); assert.deepEqual(readFileSync(source), last);
    prepareCodexResume(home, a, [a, b], ['resume', id]); assert.deepEqual(readFileSync(source), last);
  }
});

test('a linked folder of old sessions only refuses the conversations that are behind it', t => {
  const home = temporary(t), a = account(home, { provider: 'codex' }), b = account(home, { provider: 'codex' }), own = randomUUID(), moved = randomUUID(), returned = randomUUID();
  const source = rollout(a.directory, own), other = rollout(a.directory, returned), sessions = join(a.directory, 'sessions'), outside = join(home, 'disk/2025/12/01');
  mkdirSync(outside, { recursive: true }); symlinkSync(join(home, 'disk/2025'), join(sessions, '2025')); symlinkSync('2026', join(sessions, 'current'));
  symlinkSync(join(home, 'unplugged'), join(sessions, '2024')); symlinkSync(join(home, 'disk'), join(home, 'disk/2025/again'));
  writeFileSync(join(outside, `rollout-2025-12-01T00-00-00-${moved}.jsonl`), readFileSync(source, 'utf8').replaceAll(own, moved));
  // Codex can have gone back to an earlier request of a conversation and continued it there.
  writeFileSync(join(outside, `rollout-2025-12-01T00-00-00-${returned}_${randomUUID()}.jsonl`), readFileSync(other));
  prepareCodexResume(home, a, [a, b], ['resume', own]);
  assert.deepEqual(readFileSync(prepareCodexResume(home, b, [a, b], ['resume', own])!.destination), readFileSync(source));
  for (const [id, name] of [[moved, `${moved}.jsonl`], [returned, returned]]) for (const target of [a, b]) assert.throws(() => prepareCodexResume(home, target, [a, b], ['resume', id]),
    (error: Error) => error.message.startsWith(`링크로 연결된 대화 폴더는 이어서 쓸 수 없습니다: ${sessions}/2025/12/01/`) && error.message.includes(name));
});

test('an escaping destination symlink or mismatched rollout ID never overwrites a file', t => {
  const home = temporary(t), a = account(home, { provider: 'codex' }), id = randomUUID(), original = join(home, '.codex');
  const source = rollout(original, id), foreign = join(home, 'outside'); mkdirSync(foreign); symlinkSync(foreign, join(a.directory, 'sessions'));
  assert.throws(() => prepareCodexResume(home, a, [a], ['resume', id]), /계정 밖/);
  assert.ok(!existsSync(join(foreign, '2026')));
  rmSync(join(a.directory, 'sessions'));
  writeFileSync(source, JSON.stringify({ type: 'session_meta', payload: { id: randomUUID() } }) + '\n');
  assert.throws(() => prepareCodexResume(home, a, [a], ['resume', id]), /일치하지/);
});

test('an explicit branch choice preserves both originals and follows only that branch across account switches', t => {
  const home = temporary(t), a = account(home, { provider: 'codex' }), b = account(home, { provider: 'codex' }), c = account(home, { provider: 'codex' });
  const id = randomUUID(), original = rollout(join(home, '.codex'), id, '{"type":"response_item","payload":{"type":"message","role":"user","content":"original branch"}}\n');
  const source = rollout(a.directory, id, '{"type":"response_item","payload":{"type":"message","role":"user","content":"selected branch"}}\n');
  const before = [original, source].map(path => readFileSync(path));
  let conflict: CodexHistoryConflict;
  try { prepareCodexResume(home, b, [a,b,c], ['resume', id]); assert.fail(); }
  catch (error) { assert.ok(error instanceof CodexHistoryConflict); conflict = error; }
  assert.equal(conflict.choices.length, 2); assert.ok(conflict.choices.every(choice => !choice.replacesDestination));
  assert.ok(!existsSync(join(b.directory, 'sessions')));
  const prepared = prepareCodexResume(home, b, [a,b,c], ['resume',id], false, undefined, { [id]: { path: source, expected: conflict.expected } })!;
  assert.deepEqual(readFileSync(prepared.destination), before[1]);
  assert.deepEqual([original, source].map(path => readFileSync(path)), before);
  assert.equal(prepareCodexResume(home, b, [a,b,c], ['resume',id]), null);
  writeFileSync(prepared.destination, Buffer.concat([before[1], Buffer.from('{"type":"response_item","payload":{"role":"assistant"}}\n')]));
  const next = prepareCodexResume(home, c, [a,b,c], ['resume', id])!;
  assert.deepEqual(readFileSync(next.destination), readFileSync(prepared.destination));
  prepareCodexResume(home, a, [a,b,c], ['resume',id]);
  assert.deepEqual(readFileSync(source), readFileSync(next.destination));
  assert.deepEqual(readFileSync(original), before[0]);
  writeFileSync(original, Buffer.concat([before[0], Buffer.from('{"type":"later"}\n')]));
  assert.throws(() => prepareCodexResume(home, c, [a,b,c], ['resume',id]), CodexHistoryConflict);
  assert.deepEqual(readFileSync(next.destination), readFileSync(source));
});

test('branch choices reject changed sources and divergent destinations; dry runs do not remember a choice', t => {
  const home = temporary(t), a = account(home, { provider: 'codex' }), b = account(home, { provider: 'codex' });
  const id = randomUUID(), first = rollout(a.directory, id, '{"type":"first"}\n'), second = rollout(join(home, '.codex'), id, '{"type":"second"}\n');
  const conflict = (target = b) => { try { prepareCodexResume(home, target, [a,b], ['resume',id]); assert.fail(); } catch (error) { assert.ok(error instanceof CodexHistoryConflict); return error; } };
  const initial = conflict(), before = readFileSync(first);
  const choice = { [id]: { path: first, expected: initial.expected } };
  prepareCodexResume(home, b, [a,b], ['resume',id], true, undefined, choice);
  assert.ok(!existsSync(join(b.directory, 'sessions'))); assert.ok(conflict());
  writeFileSync(first, Buffer.concat([before, Buffer.from('{"type":"new"}\n')]));
  assert.throws(() => prepareCodexResume(home, b, [a,b], ['resume',id], false, undefined, choice), /선택하는 동안/);
  assert.ok(!existsSync(join(b.directory, 'sessions')));
  const targetConflict = conflict(a);
  assert.equal(targetConflict.choices.find(c => c.path === second)?.replacesDestination, true);
  assert.throws(() => prepareCodexResume(home, a, [a,b], ['resume',id], false, undefined, { [id]: { path:second, expected:targetConflict.expected } }), /덮어쓰지/);
  assert.equal(readFileSync(first,'utf8'), before.toString()+'{"type":"new"}\n');
});

test('an explicitly confirmed divergent branch preserves the destination before continuing the selected history', t => {
  const home = temporary(t), target = account(home, { provider: 'codex' }), id = randomUUID();
  const source = rollout(join(home, '.codex'), id, '{"type":"response_item","timestamp":"2026-11-05T00:00:00Z","payload":{"role":"user","content":"latest branch"}}\n');
  const destination = rollout(target.directory, id, '{"type":"response_item","timestamp":"2026-09-28T00:00:00Z","payload":{"role":"user","content":"older branch"}}\n');
  const sourceBytes = readFileSync(source), previous = readFileSync(destination), previousInode = statSync(destination).ino;
  let conflict: CodexHistoryConflict;
  try { prepareCodexResume(home, target, [target], ['resume', id]); assert.fail(); }
  catch (error) { assert.ok(error instanceof CodexHistoryConflict); conflict = error; }
  const resolution = { [id]: { path: source, expected: conflict.expected, replaceDivergent: true } };
  prepareCodexResume(home, target, [target], ['resume', id], true, undefined, resolution);
  assert.deepEqual(readFileSync(destination), previous);
  appendFileSync(source, '{"type":"event_msg","payload":{"type":"changed_after_selection"}}\n');
  assert.throws(() => prepareCodexResume(home, target, [target], ['resume', id], false, undefined, resolution), /선택하는 동안/);
  assert.deepEqual(readFileSync(destination), previous); writeFileSync(source, sourceBytes);
  const result = prepareCodexResume(home, target, [target], ['resume', id], false, undefined, resolution)!;
  assert.equal(result.destination, destination); assert.deepEqual(readFileSync(destination), sourceBytes); assert.deepEqual(readFileSync(source), sourceBytes);
  const records = join(target.directory, '.swapdesk-publications');
  const receipt = JSON.parse(readFileSync(join(records, readdirSync(records).find(name => name.endsWith('.json'))!), 'utf8'));
  const retained = join(target.directory, receipt.retained);
  assert.deepEqual(readFileSync(retained), previous); assert.equal(statSync(retained).ino, previousInode);
  assert.equal(prepareCodexResume(home, target, [target], ['resume', id]), null);
});

test('divergent physical history ancestors remain protected without publishing the leaf', t => {
  const home = temporary(t), a = account(home, { provider:'codex' }), b = account(home, { provider:'codex' }), id = randomUUID(), parent = randomUUID();
  const root = paginated(a.directory, id, parent), selected = paginated(a.directory, parent), rejected = paginated(join(home,'.codex'), parent);
  writeFileSync(selected, readFileSync(selected,'utf8')+'{"type":"selected"}\n');
  writeFileSync(rejected, readFileSync(rejected,'utf8')+'{"type":"other"}\n');
  const before = [root,selected,rejected].map(path=>readFileSync(path));
  assert.throws(()=>prepareCodexResume(home,b,[a,b],['resume',id]),/참조.*서로 다른 내용/);
  assert.ok(!existsSync(join(b.directory,'sessions')));
  assert.deepEqual([root,selected,rejected].map(path=>readFileSync(path)),before);
});

test('installed launcher orders real conversation activity before file size, modification time and resume metadata, then remembers the choice', async t => {
  const home = temporary(t), a = account(home, { provider:'codex', name:'Branch account', identity:'fixture-branch-codex' }), b = account(home, { provider:'codex', identity:'fixture-target-codex' }), id=randomUUID();
  const first=rollout(join(home,'.codex'),id,JSON.stringify({timestamp:'2026-09-28T08:00:00Z',type:'response_item',payload:{type:'message',role:'user',content:'Older conversation '.repeat(30)}})+'\n'+JSON.stringify({timestamp:'2026-09-28T23:00:00Z',type:'event_msg',payload:{type:'thread_settings_applied'}})+'\n');
  const second=rollout(a.directory,id,JSON.stringify({timestamp:'2026-09-28T20:00:00Z',type:'response_item',payload:{type:'message',role:'user',content:'Most recent conversation'}})+'\n');
  utimesSync(first,new Date('2026-09-29'),new Date('2026-09-29'));
  try { prepareCodexResume(home,b,[a,b],['resume',id]); assert.fail(); } catch(error) {
    assert.ok(error instanceof CodexHistoryConflict);
    assert.equal(error.choices.find(c=>c.path===first)?.timestamp,'2026-09-28T08:00:00Z');
    assert.equal(error.choices.find(c=>c.path===second)?.timestamp,'2026-09-28T20:00:00Z');
  }
  const original=readFileSync(first), selected=readFileSync(second);
  const store=new Store(join(home,'.swapdesk')); store.state.settings.language = 'ko'; store.state.accounts=[a,b];store.state.active.codex=b.id;
  const cli=join(home,'fixture'); writeFileSync(cli,identityCliFixture([a,b],`console.log('CODEX_STARTED');`),{mode:0o700});store.state.settings.codexPath=cli;store.save();
  const integration=new TerminalIntegration(home,store.directory,process.execPath,resolve('dist-electron/launcher.cjs'));await integration.install('zsh',{codex:cli});
  const invoke=(answer:string)=>new Promise<{code:number;output:string}>((done,reject)=>{
    const terminal=pty.spawn(join(integration.bin,'codex'),['resume',id],{cwd:home,cols:160,rows:30,env:process.env as Record<string,string>});let output='',answered=false;
    const timer=setTimeout(()=>{terminal.kill();reject(new Error('History choice timed out'));},8000);
    terminal.onData(data=>{output+=data;if(!answered&&/Enter[:：]/.test(output)){answered=true;terminal.write(answer);}});
    terminal.onExit(event=>{clearTimeout(timer);done({code:event.exitCode,output});});
  });
  for (const [language, heading, prompt] of [
    ['en', 'The same session has divergent conversations.', 'Number to continue'],
    ['zh-CN', '同一会话的对话已分叉', '输入继续的编号'],
    ['ko', '같은 세션의 대화가 서로 다르게 이어졌습니다.', '이어갈 번호'],
  ] as const) {
    const current = new Store(store.directory); current.state.settings.language = language; current.save();
    const cancelled = await invoke('\r');
    assert.equal(cancelled.code, 1, cancelled.output); assert.doesNotMatch(cancelled.output, /CODEX_STARTED/);
    assert.ok(cancelled.output.includes(heading), cancelled.output); assert.ok(cancelled.output.includes(prompt), cancelled.output);
    assert.ok(cancelled.output.includes('Branch account'), cancelled.output);
  }
  assert.equal(existsSync(join(b.directory,'sessions/2026/09/27',second.split('/').at(-1)!)),false);
  assert.deepEqual(readFileSync(second),selected);
  assert.equal(lstatSync(join(a.directory,'sessions')).isSymbolicLink(),false);
  const automatic=spawnSync(join(integration.bin,'codex'),['resume',id],{cwd:home,encoding:'utf8'});assert.equal(automatic.status,1);assert.match(automatic.stderr,/일반 터미널/);
  const chosen=await invoke('1\r');assert.equal(chosen.code,0,chosen.output);assert.match(chosen.output,/Branch account/);assert.match(chosen.output,/CODEX_STARTED/);
  const target=join(b.directory,'sessions/2026/09/27',second.split('/').at(-1)!);assert.deepEqual(readFileSync(target),selected);
  const repeated=spawnSync(join(integration.bin,'codex'),['resume',id],{cwd:home,encoding:'utf8'});assert.equal(repeated.status,0,repeated.stderr);assert.match(repeated.stdout,/CODEX_STARTED/);
  assert.deepEqual(readFileSync(first),original);assert.deepEqual(readFileSync(second),selected);
  appendFileSync(first, JSON.stringify({ timestamp: '2026-11-05T00:00:00Z', type: 'response_item', payload: { type: 'message', role: 'user', content: 'New work on the default branch' } }) + '\n');
  const selectedDefault = await invoke('1\r'); assert.equal(selectedDefault.code, 0, selectedDefault.output); assert.match(selectedDefault.output, /CODEX_STARTED/);
  assert.deepEqual(readFileSync(target), readFileSync(first));
  const afterSelection = spawnSync(join(integration.bin, 'codex'), ['resume', id], { cwd: home, encoding: 'utf8' });
  assert.equal(afterSelection.status, 0, afterSelection.stderr); assert.match(afterSelection.stdout, /CODEX_STARTED/);
});

test('owned Codex resume validates source and target without consulting unrelated default history', t => {
  const home = temporary(t), source = account(home, { provider: 'codex' }), target = account(home, { provider: 'codex' }), id = randomUUID();
  const path = rollout(source.directory, id, '{"type":"event_msg","payload":{"type":"task_complete"}}\n'), original = readFileSync(path);
  const unrelated = join(home, '.codex'); symlinkSync(source.directory, unrelated);
  assert.throws(() => prepareCodexResume(home, target, [source, target], ['resume', id]), /폴더/);
  const result = prepareCodexResume(home, target, [source, target], ['resume', id], false, undefined, {}, undefined, 'owned');
  assert.ok(result); assert.deepEqual(readFileSync(result.destination), original); assert.deepEqual(readFileSync(path), original);
  const fork = Buffer.from(original.toString().replace('task_complete', 'different_history'));
  writeFileSync(result.destination, fork);
  assert.throws(() => prepareCodexResume(home, target, [source, target], ['resume', id], false, undefined, {}, undefined, 'owned'), /갈라|기록|대화/);
  assert.deepEqual(readFileSync(result.destination), fork); assert.deepEqual(readFileSync(path), original);
});

test('owned Codex resume refuses missing ancestry rather than searching outside bound profiles', t => {
  const home = temporary(t), source = account(home, { provider: 'codex' }), target = account(home, { provider: 'codex' }), id = randomUUID(), ancestor = randomUUID();
  const defaults = join(home, '.codex'); mkdirSync(defaults); const parent = paginated(defaults, ancestor);
  const path = paginated(source.directory, id, ancestor, statSync(parent).size), original = readFileSync(path);
  assert.throws(() => prepareCodexResume(home, target, [source, target], ['resume', id], false, undefined, {}, undefined, 'owned'), /원본 기록/);
  assert.deepEqual(readFileSync(path), original); assert.equal(existsSync(join(target.directory, 'sessions')), false);
});

test('resume refuses stale or divergent active history until the other Codex archive is restored', t => {
  for (const divergent of [false, true]) {
    const home = temporary(t), id = randomUUID(), accountA = account(home, { provider: 'codex' }), target = account(home, { provider: 'codex' });
    const accounts = [accountA, target], defaults = join(home, '.codex');
    const first = '{"type":"first"}\n', later = (divergent ? '' : first) + '{"type":"later"}\n';
    const active = rollout(accountA.directory, id, first), restored = rollout(defaults, id, later);
    const archived = join(defaults, 'archived_sessions', restored.split('/').at(-1)!);
    mkdirSync(join(defaults, 'archived_sessions')); renameSync(restored, archived);
    const before = [active, archived].map(path => readFileSync(path));
    for (const destination of [accountA, target]) for (const dryRun of [true, false]) {
      assert.throws(() => prepareCodexResume(home, destination, accounts, ['resume', id], dryRun),
        (error: Error) => error.message.includes(archived) && error.message.includes('보관 해제'));
    }
    assert.deepEqual([active, archived].map(path => readFileSync(path)), before);
    assert(!existsSync(join(target.directory, 'sessions')));
    assert(!existsSync(join(target.directory, 'archived_sessions')));
    renameSync(archived, restored);
    if (divergent) assert.throws(() => prepareCodexResume(home, target, accounts, ['resume', id]), CodexHistoryConflict);
    else assert.deepEqual(readFileSync(prepareCodexResume(home, target, accounts, ['resume', id])!.destination), before[1]);
  }
});

test('two files of one conversation in an account are named with what to do', t => {
  const home = temporary(t), id = randomUUID(), a = account(home, { provider: 'codex' }), b = account(home, { provider: 'codex' });
  const source = rollout(a.directory, id), copies = [a, b].map(({ directory }) => join(directory, 'sessions/2026/01/02', source.split('/').at(-1)!));
  const session = { transcript: source, provider: 'codex' as const, nativeId: id };
  const names = (...paths: string[]) => (error: Error) => error.message.includes('이어갈 파일 하나만 남기고') && paths.every(path => error.message.includes(path));
  for (const copy of copies) { mkdirSync(join(copy, '..'), { recursive: true }); writeFileSync(copy, readFileSync(source)); }
  assert.throws(() => prepareCodexResume(home, a, [a], ['resume', id]), names(source, copies[0]));
  assert.throws(() => copyTranscript(session, a, a, true), names(source, copies[0]));
  assert.throws(() => copyTranscript(session, a, b, true), names(source, copies[1]));
  for (const copy of copies) rmSync(copy);
  assert.equal(prepareCodexResume(home, a, [a], ['resume', id]), null);
  assert.equal(copyTranscript(session, a, b, true), join(b.directory, 'sessions/2026/09/27', source.split('/').at(-1)!));
});

test('additional archived prefixes do not rescan the entire active Codex history', t => {
  const home = temporary(t), id = randomUUID(), target = account(home, { provider: 'codex' });
  const row = JSON.stringify({ type: 'response_item', payload: { text: 'a'.repeat(8000) } }) + '\n';
  rollout(target.directory, id, row.repeat(32));
  const profiles = Array.from({ length: 5 }, (_, i) => {
    const profile = account(home, { provider: 'codex' });
    const path = rollout(profile.directory, id, row.repeat(i + 1));
    mkdirSync(join(profile.directory, 'archived_sessions'));
    renameSync(path, join(profile.directory, 'archived_sessions', `rollout-${id}.jsonl`));
    return profile;
  });
  const chunks = (count: number) => {
    let reads = 0;
    setFileReferenceGuard(streaming => { if (streaming) reads++; });
    try { assert.equal(prepareCodexResume(home, target, [target, ...profiles.slice(0, count)], ['resume', id]), null); }
    finally { setFileReferenceGuard(); }
    return reads;
  };
  // Each extra archive fits in one chunk per validation pass.
  assert.equal(chunks(5) - chunks(1), 8);
});

test('another account archive is evidence only and does not displace a chosen Codex branch', t => {
  const home = temporary(t), id = randomUUID(), a = account(home, { provider: 'codex' }), b = account(home, { provider: 'codex' });
  const other = account(home, { provider: 'codex' }), profiles = [a, b, other, { ...other, id: randomUUID() }];
  const divergent = '{"type":"alternate"}\n', source = rollout(other.directory, id, divergent);
  const archive = join(other.directory, 'archived_sessions', source.split('/').at(-1)!);
  mkdirSync(join(other.directory, 'archived_sessions')); renameSync(source, archive);
  const resume = () => prepareCodexResume(home, b, profiles, ['resume', id]);
  assert.equal(resume(), null);
  assert(!existsSync(join(b.directory, 'archived_sessions')));
  const chosen = rollout(a.directory, id, '{"type":"chosen"}\n');
  assert.throws(resume, /보관 해제/);
  rollout(join(home, '.codex'), id, divergent + '{"type":"longer"}\n');
  let conflict: CodexHistoryConflict;
  try { resume(); assert.fail(); } catch (error) { assert(error instanceof CodexHistoryConflict); conflict = error; }
  assert.equal(conflict.choices.length, 2);
  const saved = prepareCodexResume(home, b, profiles, ['resume', id], false, undefined, { [id]: { path: chosen, expected: conflict.expected } })!;
  assert.deepEqual(readFileSync(saved.destination), readFileSync(chosen));
  assert.equal(resume(), null);
  appendFileSync(archive, '{"type":"new"}\n');
  assert.throws(resume, /보관 해제/);
});

test('direct resume preserves the target archive and leaves its child resumable', t => {
  const home = temporary(t), a = account(home, { provider: 'codex' }), b = account(home, { provider: 'codex' });
  const id = randomUUID(), childId = randomUUID(), source = paginated(a.directory, id), previous = paginated(b.directory, id);
  const archive = previous.replace('/sessions/', '/archived_sessions/');
  mkdirSync(join(archive, '..'), { recursive: true }); renameSync(previous, archive);
  paginated(b.directory, childId, id);
  for (const key of [childId, id, childId]) assert.equal(prepareCodexResume(home, b, [a, b], ['resume', key]), null);
  assert.deepEqual(readFileSync(archive), readFileSync(source)); assert.equal(existsSync(previous), false);
  writeFileSync(previous, readFileSync(source));
  assert.equal(prepareCodexResume(home, b, [a, b], ['resume', childId]), null);
  appendFileSync(previous, '{"type":"active-followup"}\n');
  assert.equal(prepareCodexResume(home, b, [a, b], ['resume', childId]), null);
  assert.deepEqual(readFileSync(archive), readFileSync(source));
  appendFileSync(archive, '{"type":"divergent-archive"}\n');
  const before = [previous, archive].map(path => readFileSync(path));
  assert.throws(() => prepareCodexResume(home, b, [a, b], ['resume', childId]), /여러 개/);
  assert.deepEqual([previous, archive].map(path => readFileSync(path)), before);
});

test('installed launcher compares a registered alternate physical root before choosing a UUID branch', async t => {
  const home = temporary(t), a = account(home, { provider: 'codex', identity: 'source' }), b = account(home, { provider: 'codex', identity: 'target' });
  const id = randomUUID(), executionId = randomUUID(), originator = `Codex SwapDesk ${executionId}`;
  const alias = rollout(a.directory, randomUUID()), destination = rollout(b.directory, id);
  const header = JSON.stringify({ type: 'session_meta', payload: { source: 'cli', cwd: home, id, originator } }) + '\n';
  writeFileSync(alias, header + '{"type":"source"}\n'); writeFileSync(destination, header + '{"type":"target"}\n');
  const store = new Store(join(home, '.swapdesk')), cli = join(home, 'fixture');
  writeFileSync(cli, identityCliFixture([a, b], "console.log('STARTED_FROM_STORED_UUID')"), { mode: 0o700 });
  store.state.settings.language = 'ko'; store.state.settings.codexPath = cli;
  store.state.accounts = [a, b]; store.state.active.codex = b.id;
  store.state.sessions.push({
    id: randomUUID(), provider: 'codex', accountId: a.id, name: 'Stored', kind: 'work', cwd: home,
    nativeId: id, transcript: alias, startedAt: Date.now(), state: 'stopped',
    codexBinding: { version: 1, executionId, originator, status: 'verified' },
  });
  store.save();
  const integration = new TerminalIntegration(home, store.directory, process.execPath, resolve('dist-electron/launcher.cjs'));
  await integration.install('zsh', { codex: cli });
  const run = () => spawnSync(join(integration.bin, 'codex'), ['resume', id], { cwd: home, encoding: 'utf8' });
  const declined = run();
  assert.equal(declined.status, 1); assert.match(declined.stderr, /서로 다른 내용/); assert.doesNotMatch(declined.stdout, /STARTED_FROM_STORED_UUID/);
  assert.equal(readFileSync(destination, 'utf8'), header + '{"type":"target"}\n');
  writeFileSync(destination, header);
  for (let i = 0; i < 2; i++) {
    const result = run(); assert.equal(result.status, 0, result.stderr); assert.match(result.stdout, /STARTED_FROM_STORED_UUID/);
    assert.deepEqual(readFileSync(destination), readFileSync(alias));
  }
});

test('installed launcher resumes other conversations while an account keeps an undecided fork', async t => {
  const home = fs.realpathSync(temporary(t)), a = account(home, { provider: 'codex', identity: 'fixture-forked' }), b = account(home, { provider: 'codex', identity: 'fixture-selected' });
  const id = randomUUID(), unrelated = randomUUID(), row = (text: string) => JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: text } }) + '\n';
  rollout(b.directory, id, row('first')); rollout(b.directory, unrelated, row('other work'));
  const fork = rollout(a.directory, id, row('second')), original = readFileSync(fork);
  const store = new Store(join(home, '.swapdesk')), cli = join(home, 'fixture');
  writeFileSync(cli, identityCliFixture([a, b], "console.log('CODEX_STARTED')"), { mode: 0o700 });
  store.state.settings.codexPath = cli; store.state.accounts = [a, b]; store.state.active.codex = b.id; store.save();
  const entry = resolve('dist-electron/launcher.cjs'), integration = new TerminalIntegration(home, store.directory, process.execPath, entry);
  await integration.install('zsh', { codex: cli });
  const workspace = new SharedWorkspace(home, store.directory, entry, profileGuard(home, store.directory, () => [a, b]));
  t.after(() => workspace.close());
  await workspace.prepare(b); await assert.rejects(workspace.prepare(a), /갈라졌/);
  const result = spawnSync(join(integration.bin, 'codex'), ['resume', unrelated], { cwd: home, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr); assert.match(result.stdout, /CODEX_STARTED/);
  assert.equal(spawnSync(join(integration.bin, 'codex'), ['resume', id], { cwd: home, encoding: 'utf8' }).status, 1);
  assert.deepEqual(readFileSync(fork), original);
});

test('unchanged ancestry shares each directory traversal across all rollout IDs', t => {
  const home = temporary(t), a = account(home, { provider: 'codex' }), first = randomUUID();
  paginated(a.directory, first);
  let last = first;
  for (let i = 1; i < 12; i++) {
    const id = randomUUID(); paginated(a.directory, id, last); last = id;
  }
  const read = fs.readdirSync, folder = join(a.directory, 'sessions');
  const realpath = fs.realpathSync, sibling = join(folder, 'unrelated');
  mkdirSync(sibling);
  let scans = 0, resolutions = 0;
  const mock = t.mock.method(fs, 'readdirSync', (...args: any[]) => {
    if (args[0] === folder) scans++;
    return (read as any)(...args);
  });
  const paths = t.mock.method(fs, 'realpathSync', (...args: any[]) => {
    if (args[0] === sibling) resolutions++;
    return (realpath as any)(...args);
  });
  syncBuiltinESMExports();
  try {
    for (const dryRun of [true, false]) {
      scans = 0; prepareCodexResume(home, a, [a], ['resume', first], dryRun);
      const single = scans; assert.ok(single > 0);
      scans = resolutions = 0; prepareCodexResume(home, a, [a], ['resume', last], dryRun);
      assert.equal(scans, single);
      assert.equal(resolutions, scans * 2, 'check each unrelated folder once before and once after scanning');
    }
  } finally { mock.mock.restore(); paths.mock.restore(); syncBuiltinESMExports(); }
});

test('Codex terminal choices label a shared root independently of account order', t => {
  const home = temporary(t), a = account(home, { provider: 'codex', name: 'first' }), b = account(home, { provider: 'codex', name: 'second' });
  const shared = { ...b, directory: a.directory };
  for (const [locale, label] of [['en', 'Shared version'], ['ko', '공통본'], ['zh-CN', '共享版本']] as const) {
    for (const accounts of [[a, shared], [shared, a]]) assert.equal(codexChoiceLabels(home, accounts, locale)(a.directory), label);
  }
});

test('Codex exec value options never select an output file as the conversation', t => {
  const id = randomUUID(), file = randomUUID();
  for (const option of [['--output-schema', file], ['-o', file], ['--output-last-message', file], ['--thread-source', 'cli'], ['--cyber-access-program', 'standard']]) {
    assert.equal(codexResumeId(['exec', ...option, 'resume', id]), id);
    assert.equal(codexResumeId(['e', 'resume', ...option, id]), id);
    assert.equal(codexResumeId(['exec', 'resume', ...option]), null);
    assert.equal(codexResumeId([...option, 'exec', 'resume', id]), null);
  }
  for (const option of ['-o' + file, '-o=' + file, '--output-schema=' + file, '--output-last-message=' + file]) {
    assert.equal(codexResumeId(['exec', 'resume', option, id]), id);
  }
  assert.equal(codexResumeId(['exec', '--color', 'always', 'resume', id]), id);
  assert.equal(codexResumeId(['exec', 'resume', '--color', 'always', id]), null);
  assert.equal(codexResumeId(['exec', 'resume', '-o', file, '--', id]), id);
  assert.equal(codexResumeId(['exec', 'resume', '--', '-o', file, id]), null);
  assert.equal(codexResumeId(['exec', 'resume', id, '--output-schema', file]), id);
  const home = temporary(t), selected = account(home, { provider: 'codex' }), original = join(home, '.codex');
  const source = rollout(original, id), unrelated = rollout(original, file);
  const result = prepareCodexResume(home, selected, [selected], ['exec', 'resume', '-o', file, id]);
  assert.ok(result); assert.equal(result.id, id);
  assert.deepEqual(readFileSync(result.destination), readFileSync(source));
  assert.equal(existsSync(join(selected.directory, 'sessions/2026/09/27', unrelated.split('/').at(-1)!)), false);
});
