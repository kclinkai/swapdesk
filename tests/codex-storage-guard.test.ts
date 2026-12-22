import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmodSync, linkSync, lstatSync, mkdirSync, readFileSync, renameSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { codexStorageGuard } from '../electron/codex-storage-guard';
import { openStorageGuard, readStorageGuards } from '../electron/codex-storage-guard-io';
import { directoryIdentity, setFileReferenceGuard, setPublicationTransport } from '../electron/file-publication';
import { temporary } from './helpers';

const rollout = (id: string) => 'sessions/2026/01/01/rollout-' + id + '.jsonl';
const receipt = (destination: string) => ({
  version: 1, destination, phase: 'verified', previous: null,
  incoming: { dev: '1', ino: '2', digest: 'a'.repeat(64) },
  retained: join(dirname(destination), '.swapdesk-preserved-' + randomUUID()),
});
function fixture(t: TestContext) {
  const path = join(temporary(t), '.codex');
  mkdirSync(path, { mode: 0o700 });
  const root = directoryIdentity(path);
  function put(relative: string, value: string | object) {
    const file = join(root.path, relative);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value), { mode: 0o600 });
    return file;
  }
  return { root, put, guard: () => codexStorageGuard([root]) };
}

test('an ordinary Codex folder needs no SwapDesk state, and each review reads its own automation targets', t => {
  const { guard, put } = fixture(t), first = randomUUID(), next = randomUUID(), other = randomUUID();
  assert.equal(guard()(first, rollout(first)), undefined);
  put('automations/cron/automation.toml', `kind = "cron"\nprompt = "${other}"`);
  put('automations/a/memory.md', other);
  put('automations/a/automation.toml', `kind = "heartbeat"\nstatus = "PAUSED"\ntarget_thread_id = "${first.toUpperCase()}"`);
  const before = guard();
  assert.equal(before(first, rollout(first)), 'dependent');
  assert.equal(before(next, rollout(first)), 'dependent');
  assert.equal(before(other, rollout(other)), undefined);
  put('automations/a/automation.toml', `[target]\ntype = "thread"\nid = "${next}"`);
  const after = guard();
  assert.equal(after(first, rollout(first)), undefined);
  assert.equal(after(next, rollout(next)), 'dependent');
  assert.equal(after(next, '../' + rollout(next)), 'incomplete');
});

test('verified, displaced and rebound receipts protect a moved rollout without reading the transcripts', t => {
  const { put, guard, root } = fixture(t);
  const current = randomUUID(), displaced = randomUUID(), rebound = randomUUID(), other = randomUUID();
  const folder = '.swapdesk-publications/', volume = randomUUID();
  const receiptId = randomUUID(), file = { ino: '2', digest: 'b'.repeat(64), volume };
  const directory = { path: root.path, ino: root.ino, volume };
  put(folder + receiptId + '.json', receipt(rollout(current)));
  put(folder + '.DS_Store', 'metadata');
  put(folder + randomUUID() + '.json', receipt('config.toml'));
  const prior = receipt(rollout(displaced));
  put('.swapdesk-receipt-' + randomUUID(), { ...prior, version: 2, phase: 'swapped', incoming: { ...prior.incoming, volume } });
  const pin = { version: 1, destination: rollout(current), receipt: file, root: directory, records: directory, adopted: file, retained: null };
  put(folder + receiptId + '.rebind.json', pin);
  put('.swapdesk-pin-' + randomUUID() + '-' + randomUUID(), { ...pin, destination: rollout(rebound) });
  let reads = 0;
  setFileReferenceGuard(streaming => { if (streaming) reads++; });
  try {
    const check = guard(), scanned = reads;
    assert.ok(scanned > 0);
    for (const id of [current, displaced, rebound]) {
      assert.equal(check(other, rollout(id)), 'recovery');
      assert.equal(check(id, 'archived_sessions/renamed.jsonl'), 'recovery');
    }
    for (let i = 0; i < 1000; i++) assert.equal(check(other, rollout(other)), undefined);
    assert.equal(reads, scanned);
  } finally { setFileReferenceGuard(); }
});

test('a journal protects both its logical thread and destinations, without repairing volume bindings or touching its payload', t => {
  const { root, put, guard } = fixture(t), id = randomUUID(), thread = randomUUID(), base = randomUUID(), other = randomUUID();
  const ledger = '.swapdesk-conversation-jobs/' + id + '.json';
  const job = { version: 2, id, provider: 'codex', nativeId: thread, phase: 'publishing',
    root: { ...root, dev: '0', volume: randomUUID() }, transactions: [{ id: randomUUID(), destination: 'archived_sessions/' + base + '.jsonl' }] };
  const path = put(ledger, job), original = readFileSync(path), inode = lstatSync(path).ino;
  const payload = put('.swapdesk-conversation-payloads/' + id + '-' + randomUUID() + '.bin', 'not a receipt');
  const owner = payload + '.' + lstatSync(payload).ino + '.owned';
  linkSync(payload, owner);
  let native = 0;
  setPublicationTransport(() => { native++; throw new Error('unexpected native operation'); });
  try {
    const check = guard();
    assert.equal(check(thread, rollout(other)), 'recovery');
    assert.equal(check(base, rollout(base)), 'recovery');
    assert.equal(check(other, rollout(other)), undefined);
    assert.equal(native, 0);
    assert.deepEqual(readFileSync(path), original);
    assert.equal(lstatSync(path).ino, inode);
    assert.equal(lstatSync(payload).nlink, 2);
    unlinkSync(owner); unlinkSync(payload);
    put(ledger, { ...job, phase: 'complete' });
    assert.equal(guard()(thread, rollout(thread)), undefined);
  } finally { setPublicationTransport(); }
});

test('a damaged receipt or journal with intact references protects only those threads', t => {
  const { put, root, guard } = fixture(t), a = randomUUID(), b = randomUUID(), other = randomUUID(), id = randomUUID();
  put('.swapdesk-publications/' + randomUUID() + '.json', { ...receipt(rollout(a)), incoming: null });
  put('.swapdesk-conversation-jobs/' + id + '.json', { version: 1, id, root, provider: 'codex', nativeId: b, phase: 'prepared', owner: {}, transactions: [] });
  const check = guard();
  assert.equal(check(a, rollout(a)), 'incomplete');
  assert.equal(check(b, rollout(b)), 'incomplete');
  assert.equal(check(other, rollout(other)), undefined);
});

test('unassignable recovery state, missing heartbeat targets and overlong files hold the whole location', t => {
  const { put, root, guard } = fixture(t), thread = randomUUID(), id = randomUUID();
  const cases: [string, string | object][] = [
    ['.swapdesk-conversation-jobs/' + id + '.json', { version: 1, id, root, provider: 'codex', nativeId: null, phase: 'prepared', transactions: [] }],
    ['.swapdesk-conversation-payloads/' + id + '-' + randomUUID() + '.bin', 'orphan'],
    ['.swapdesk-receipt-' + id, '{'],
    ['.swapdesk-publications/' + id + '.json', receipt('../outside')],
    ['.swapdesk-publications/' + id + '.json', { ...receipt('config.toml'), version: 3 }],
    ['.swapdesk-workspace-link-' + id, 'pending'],
    ['automations/a/automation.toml', ''],
    ['automations/a/automation.toml', 'kind = "heartbeat"'],
    ['automations/a/automation.toml', 'thread_id = "invalid"'],
    ['automations/a/automation.toml', Buffer.from([0xff])],
    ['automations/a/automation.toml', Buffer.alloc(512 * 1024 + 1, 32)],
  ];
  for (const [path, value] of cases) {
    const file = put(path, value);
    assert.equal(guard()(thread, rollout(thread)), 'incomplete', path);
    unlinkSync(file);
    assert.equal(guard()(thread, rollout(thread)), undefined, path);
  }
});

test('a damaged automation names its file without the prompt it holds', t => {
  const { put, guard } = fixture(t), thread = randomUUID();
  const file = put('automations/a/automation.toml', 'kind = "cron"\nprompt = "ask owner@example.test a private question\n');
  const protect = guard();
  assert.equal(protect(thread, rollout(thread)), 'incomplete');
  assert.equal(protect.detail(), `대화 보존 기록을 확인하지 못했습니다. (${file})`);
});

test('automation links and unsafe file permissions prevent cleanup', t => {
  const { root, guard, put } = fixture(t), id = randomUUID();
  const file = put('automations/task/automation.toml', 'kind = "cron"'), other = join(root.path, 'other');
  const check = () => guard()(id, rollout(id));
  chmodSync(file, 0o666);
  assert.equal(check(), 'incomplete');
  chmodSync(file, 0o600);
  linkSync(file, other);
  assert.equal(check(), 'incomplete');
  unlinkSync(other);
  renameSync(file, other);
  symlinkSync(other, file);
  assert.equal(check(), 'incomplete');
  assert.equal(readFileSync(other, 'utf8'), 'kind = "cron"');
});

test('a changed root or a reference added during inspection cannot produce a partial index', t => {
  const { root, put, guard } = fixture(t), id = randomUUID();
  put('automations/a/automation.toml', 'kind = "cron"');
  let added = false;
  setFileReferenceGuard(streaming => {
    if (!streaming || added) return;
    added = true;
    put('.swapdesk-receipt-' + randomUUID(), receipt(rollout(id)));
    utimesSync(root.path, 1, 1);
  });
  try { assert.equal(guard()(id, rollout(id)), 'changed'); }
  finally { setFileReferenceGuard(); }
  assert.equal(guard()(id, rollout(id)), 'recovery');
  renameSync(root.path, root.path + '-old');
  mkdirSync(root.path, { mode: 0o700 });
  assert.equal(guard()(id, rollout(id)), 'changed');
});

function workerEntry(t: TestContext, body = `
  const project = require('node:module').createRequire(require('node:path').join(process.cwd(), 'package.json'));
  project('tsx/cjs');
  project('./electron/codex-storage-guard-io.ts').serveStorageGuard();
`) {
  const entry = join(temporary(t), 'codex-storage-worker.cjs');
  writeFileSync(entry, body);
  return entry;
}

test('worker rechecks both shared and account metadata at each deletion handoff', async t => {
  const shared = fixture(t), account = fixture(t), roots = [shared.root, account.root], entry = workerEntry(t);
  const a = randomUUID(), b = randomUUID(), c = randomUUID(), signal = new AbortController().signal;
  const files = [a, b, c].map(id => ({ id, relative: rollout(id) }));
  const ref = '.swapdesk-publications/' + randomUUID() + '.json';
  shared.put(ref, receipt(rollout(a)));
  const listed = await readStorageGuards(roots, files, signal, entry);
  assert.deepEqual([...listed], [[rollout(a), 'recovery']]);
  const guard = openStorageGuard(roots, signal, entry);
  try {
    assert.equal(await guard.check(c, rollout(c)), undefined);
    shared.put('session_index.jsonl', 'first');
    const replacement = shared.put('temporary-index', 'second');
    renameSync(replacement, join(shared.root.path, 'session_index.jsonl'));
    assert.equal(await guard.check(a, rollout(a)), 'recovery');
    account.put('automations/a/automation.toml', `thread_id = "${b}"`);
    assert.equal(await guard.check(b, rollout(b)), 'dependent');
    account.put('automations/a/automation.toml', `thread_id = "${c}"`);
    assert.equal(await guard.check(c, rollout(c)), 'dependent');
    shared.put(ref, receipt(rollout(b)));
    assert.equal(await guard.check(b, rollout(b)), 'recovery');
    shared.put('.swapdesk-receipt-' + randomUUID(), '{');
    assert.equal(await guard.check(a, rollout(a)), 'incomplete');
  } finally { await guard.close(); }
  await assert.rejects(guard.check(c, rollout(c)));
});

test('shared profiles match the logical ID, physical ID and normalized path in profile order', async t => {
  const shared = fixture(t), first = fixture(t), last = fixture(t);
  const logical = randomUUID(), physical = randomUUID(), other = randomUUID();
  const path = 'archived_sessions/기록.jsonl', moved = path.normalize('NFD');
  first.put('automations/a/automation.toml', `thread_id = "${physical}"`);
  last.put('.swapdesk-receipt-' + randomUUID(), receipt(rollout(logical)));
  last.put('.swapdesk-receipt-' + randomUUID(), receipt(path));
  const roots = [shared.root, first.root, last.root];
  const files = [
    { id: logical, relative: rollout(physical) },
    { id: other, relative: moved },
    { id: logical.toUpperCase(), relative: rollout(other) },
    { id: other, relative: 'sessions/../' + moved },
    { id: other, relative: rollout(randomUUID()) },
  ];
  const reasons = await readStorageGuards(roots, files, new AbortController().signal, workerEntry(t));
  assert.deepEqual(files.map(file => reasons.get(file.relative)),
    ['dependent', 'recovery', 'recovery', 'incomplete', undefined]);
});

test('worker errors, invalid replies and cancellation cannot clear a pending item', async t => {
  const { root } = fixture(t), id = randomUUID(), files = [{ id, relative: rollout(id) }];
  for (const body of [
    'throw new Error("fixture")',
    'process.exit(0)',
    'require("node:worker_threads").parentPort.once("message", m => require("node:worker_threads").parentPort.postMessage({id:m.id, reasons:[]}))',
  ]) {
    await assert.rejects(readStorageGuards([root], files, new AbortController().signal, workerEntry(t, body)));
  }
  const abort = new AbortController();
  const guard = openStorageGuard([root], abort.signal, workerEntry(t, 'require("node:worker_threads").parentPort.on("message",()=>{})'));
  const pending = guard.check(id, rollout(id));
  abort.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  await guard.close();
  await assert.rejects(readStorageGuards([root], files, abort.signal, workerEntry(t)), { name: 'AbortError' });
});

test('a cancelled post-removal check has a bounded wait for a stalled peer worker', async t => {
  const { root } = fixture(t), peer = fixture(t), id = randomUUID();
  const abort = new AbortController();
  const script = workerEntry(t, 'require("node:worker_threads").parentPort.on("message",()=>{})');
  const guard = openStorageGuard([root], abort.signal, script, [peer.root]);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const pending = guard.afterRemoval({ id, relative: rollout(id) }, Promise.resolve(false));
    abort.abort();
    t.mock.timers.tick(3000);
    await assert.rejects(pending, { name: 'AbortError' });
    await assert.rejects(guard.check(id, rollout(id)), { name: 'AbortError' });
  } finally { await guard.close(); }
});
