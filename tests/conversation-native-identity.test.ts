import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { ConversationJobs, runConversationNative, type NativeRunner } from '../electron/conversation-jobs';
import { jobSchema, writeConversationRecord, type ConversationRecord } from '../electron/conversation-job-records';
import { nativeRequestSchema, type NativeRequest, type NativeResponse } from '../electron/conversation-protocol';
import { directoryIdentity, prepareFilePublication, readFileSnapshot } from '../electron/file-publication';
import { temporary } from './helpers';

function fixture(t: Parameters<typeof temporary>[0], provider: 'codex' | 'claude' = 'codex') {
  const home = realpathSync(temporary(t));
  const profiles = ['selected', 'source'].map(name => {
    const directory = join(home, name); mkdirSync(directory);
    return { id: randomUUID(), provider, directory, root: directoryIdentity(directory) };
  });
  const transcript = join(profiles[0].directory, provider === 'codex' ? 'sessions/2026/10/07' : 'projects/owned-project', 'chat.jsonl');
  mkdirSync(join(transcript, '..'), { recursive: true }); writeFileSync(transcript, 'owned conversation\n');
  const job = jobSchema.parse({ version: 1, id: randomUUID(), action: 'resume', home, entry: resolve('dist-electron/launcher.cjs'), account: profiles[0], profiles, roots: profiles.map(profile => profile.root), dryRun: true,
    session: { id: randomUUID(), accountId: profiles[0].id, provider, kind: 'work', cwd: home, nativeId: randomUUID(), transcript } });
  return { home, profiles, job, pending: { job, guard: () => {}, cancel: new SharedArrayBuffer(4) } };
}
function request(jobId: string, path: string, dev?: string, ino?: string): NativeRequest {
  const current = directoryIdentity(path);
  return nativeRequestSchema.parse({ type: 'native', version: 1, id: jobId, requestId: randomUUID(), argv: ['identity', path, dev ?? current.dev, ino ?? current.ino], reply: new SharedArrayBuffer(256 * 1024) });
}
function response(request: NativeRequest): NativeResponse {
  const header = new Int32Array(request.reply, 0, 2);
  assert.equal(Atomics.load(header, 0), 1);
  return JSON.parse(Buffer.from(request.reply, 8, Atomics.load(header, 1)).toString('utf8'));
}
async function invoke(jobs: ConversationJobs, pending: unknown, request: NativeRequest) {
  await (jobs as any).invokeNative(pending, request); return response(request);
}

test('native worker schema admits only exact payload-free identity argv without shortening publication requests', t => {
  const { job } = fixture(t), native = request(job.id, job.account.root.path);
  assert.equal(nativeRequestSchema.safeParse(native).success, true);
  for (const argv of [native.argv.slice(0, 3), [...native.argv, 'unexpected'], [...native.argv, ...Array(7).fill('unused')], ['identity', native.argv[1], '-', native.argv[3]], ['identity', native.argv[1], native.argv[2], '1x'], ['probe', ...native.argv.slice(1)], ['publish', ...native.argv.slice(1)], ['record', ...native.argv.slice(1)]]) {
    assert.equal(nativeRequestSchema.safeParse({ ...native, argv }).success, false, JSON.stringify(argv));
  }
  const payload = { path: join(job.account.root.path, 'payload.bin'), root: job.account.root, dev: '1', ino: '1', size: 0 };
  assert.equal(nativeRequestSchema.safeParse({ ...native, payload }).success, false);
});

for (const provider of ['codex', 'claude'] as const) test(`${provider} identity reads scoped roots and transcript parents in dry runs without publication state`, async t => {
  const { profiles, job, pending } = fixture(t, provider), queried: string[] = [], volume = randomUUID();
  const paths = [profiles[0].root.path, join(job.session.transcript!, '..'), profiles[1].root.path, join(profiles[1].root.path, provider === 'codex' ? 'archived_sessions/owned-parent' : 'projects/source-project')];
  mkdirSync(paths[3], { recursive: true });
  const native: NativeRunner = async (_binary, native) => { queried.push(native.argv[1]); assert.equal(native.payload, undefined); return { status: 0, stdout: JSON.stringify({ ok: true, volume }), stderr: '' }; };
  const jobs = new ConversationJobs(job.entry, native); t.after(() => jobs.close());
  const before = profiles.map(profile => readdirSync(profile.root.path));
  for (const path of paths) assert.deepEqual(await invoke(jobs, pending, request(job.id, path)), { status: 0, stdout: JSON.stringify({ ok: true, volume }), stderr: '' });
  assert.deepEqual(queried, paths); assert.deepEqual(profiles.map(profile => readdirSync(profile.root.path)), before);
  assert.equal(readFileSync(job.session.transcript!, 'utf8'), 'owned conversation\n');
});

test('identity approval refuses foreign, traversal, indirect, and non-transcript directories before the runner', async t => {
  const { home, profiles, job, pending } = fixture(t), root = profiles[0].root.path;
  const outside = join(home, 'foreign'), records = join(outside, '.swapdesk-publications'), payloads = join(root, '.swapdesk-conversation-payloads'), projects = join(root, 'projects');
  for (const path of [outside, records, payloads, projects]) mkdirSync(path);
  const sessions = join(root, 'sessions'), linked = join(sessions, 'foreign-link'), alias = join(sessions, 'local-link');
  symlinkSync(outside, linked); symlinkSync(join(sessions, '2026'), alias);
  let invoked = 0; const jobs = new ConversationJobs(job.entry, async () => { invoked++; return { status: 0, stdout: '', stderr: '' }; }); t.after(() => jobs.close());
  for (const path of [home, outside, records, payloads, projects, root + '/sessions/../sessions', root + '//sessions', linked, alias + '/10/07']) {
    const current = directoryIdentity(path === linked ? outside : path);
    const native = nativeRequestSchema.parse({ type: 'native', version: 1, id: job.id, requestId: randomUUID(), argv: ['identity', path, current.dev, current.ino], reply: new SharedArrayBuffer(256 * 1024) });
    assert.ok((await invoke(jobs, pending, native)).error, path);
  }
  const native = request(job.id, sessions);
  const payload = { path: join(payloads, 'unowned.bin'), root: directoryIdentity(payloads), dev: '1', ino: '1', size: 0 };
  assert.ok((await invoke(jobs, pending, { ...native, payload } as NativeRequest)).error);
  assert.equal(invoked, 0);
});

test('identity approval admits a job root publication history folder for legacy pin validation', async t => {
  const { profiles, job, pending } = fixture(t), records = join(profiles[0].root.path, '.swapdesk-publications'); mkdirSync(records);
  let invoked = 0; const jobs = new ConversationJobs(job.entry, async () => { invoked++; return { status: 0, stdout: '{}', stderr: '' }; }); t.after(() => jobs.close());
  assert.equal((await invoke(jobs, pending, request(job.id, records))).error, undefined); assert.equal(invoked, 1);
});
test('identity rejects stale directory and job-root runtime device or inode before the runner', async t => {
  const { job, pending } = fixture(t), sessions = join(job.account.root.path, 'sessions');
  let invoked = 0; const jobs = new ConversationJobs(job.entry, async () => { invoked++; return { status: 0, stdout: '', stderr: '' }; }); t.after(() => jobs.close());
  const current = directoryIdentity(sessions);
  for (const [dev, ino] of [[String(BigInt(current.dev) + 1n), current.ino], [current.dev, String(BigInt(current.ino) + 1n)]]) {
    assert.ok((await invoke(jobs, pending, request(job.id, sessions, dev, ino))).error);
  }
  renameSync(job.account.root.path, job.account.root.path + '-retained'); mkdirSync(sessions, { recursive: true });
  assert.ok((await invoke(jobs, pending, request(job.id, sessions))).error);
  assert.equal(invoked, 0);
});

for (const change of ['none', 'directory', 'root', 'cancel', 'authorization'] as const) test(change === 'none' ? 'successful identity read preserves its existing publication ledger' : `identity ${change} change during execution refuses readback and preserves the publication ledger`, async t => {
  const { job, pending } = fixture(t), sessions = join(job.account.root.path, 'sessions');
  const record: ConversationRecord = { version: 1, id: job.id, provider: 'codex', nativeId: job.session.nativeId, root: job.account.root, phase: 'prepared', transactions: [] };
  const ledger = writeConversationRecord(record), originalLedger = readFileSync(ledger), originalRecord = JSON.stringify(record);
  let authorized = true, invoked = 0;
  pending.guard = () => { if (!authorized) throw new Error('job changed'); };
  const jobs = new ConversationJobs(job.entry, async () => {
    invoked++;
    if (change === 'directory') { renameSync(sessions, sessions + '-retained'); mkdirSync(sessions); writeFileSync(join(sessions, 'foreign.txt'), 'foreign directory'); }
    if (change === 'root') { renameSync(job.account.root.path, job.account.root.path + '-retained'); mkdirSync(sessions, { recursive: true }); }
    if (change === 'cancel') Atomics.store(new Int32Array(pending.cancel), 0, 1);
    if (change === 'authorization') authorized = false;
    return { status: 0, stdout: JSON.stringify({ ok: true, volume: randomUUID() }), stderr: '' };
  }); t.after(() => jobs.close());
  const result = await invoke(jobs, { ...pending, record }, request(job.id, sessions));
  if (change === 'none') assert.equal(result.status, 0); else assert.ok(result.error);
  assert.equal(invoked, 1);
  assert.equal(JSON.stringify(record), originalRecord);
  assert.deepEqual(readFileSync(change === 'root' ? join(job.account.root.path + '-retained', '.swapdesk-conversation-jobs', `${job.id}.json`) : ledger), originalLedger);
  if (change === 'directory') assert.equal(readFileSync(join(sessions, 'foreign.txt'), 'utf8'), 'foreign directory');
});

test('cancelled identity request refuses before runner', async t => {
  const { job, pending } = fixture(t); Atomics.store(new Int32Array(pending.cancel), 0, 1);
  let invoked = 0; const jobs = new ConversationJobs(job.entry, async () => { invoked++; return { status: 0, stdout: '', stderr: '' }; }); t.after(() => jobs.close());
  assert.ok((await invoke(jobs, pending, request(job.id, job.account.root.path))).error); assert.equal(invoked, 0);
});

test('public conversation worker reads version 2 retained history without publishing and refuses changed retained bytes', async t => {
  const { job } = fixture(t, 'claude'), id = job.session.nativeId!, parent = join(job.session.transcript!, '..'), path = join(parent, `${id}.jsonl`);
  renameSync(job.session.transcript!, path); job.session.transcript = path;
  writeFileSync(path, JSON.stringify({ type: 'user', sessionId: id, uuid: randomUUID(), message: { role: 'user', content: 'owned fixture conversation' } }) + '\n');
  const previous = readFileSnapshot(job.account.root.path, path)!, incoming = Buffer.concat([previous.bytes, Buffer.from(JSON.stringify({ type: 'system', sessionId: id }) + '\n')]);
  const receipt = prepareFilePublication(job.account.root.path, path, incoming, previous).publish()!;
  const originalReceipt = readFileSync(receipt), saved = JSON.parse(originalReceipt.toString('utf8')), retained = join(job.account.root.path, saved.retained);
  assert.equal(saved.version, 2); assert.ok(saved.previous.volume); assert.deepEqual(readFileSync(retained), previous.bytes);
  const requests: NativeRequest[] = [], jobs = new ConversationJobs(job.entry, async (binary, native, options) => { requests.push(native); return runConversationNative(binary, native, options); });
  t.after(() => jobs.close());
  const { version: _version, id: _id, ...request } = job;
  assert.deepEqual(await jobs.run(request, () => {}), { nativeId: id, transcript: path });
  assert.ok(requests.length > 0, 'Version 2 retained history must query its directory volume through the worker.');
  assert.ok(requests.every(native => native.argv[0] === 'identity' && native.argv[1] === parent && !native.payload));
  assert.deepEqual(readFileSync(receipt), originalReceipt); assert.deepEqual(readFileSync(path), incoming); assert.deepEqual(readFileSync(retained), previous.bytes);
  assert.equal(existsSync(join(job.account.root.path, '.swapdesk-conversation-jobs')), false);
  assert.equal(existsSync(join(job.account.root.path, '.swapdesk-conversation-payloads')), false);
  appendFileSync(retained, JSON.stringify({ type: 'system', sessionId: id, message: 'foreign retained append' }) + '\n');
  const changed = readFileSync(retained);
  await assert.rejects(jobs.run(request, () => {}), /보존된 원본.*추가/);
  assert.deepEqual(readFileSync(retained), changed); assert.deepEqual(readFileSync(receipt), originalReceipt); assert.deepEqual(readFileSync(path), incoming);
});
