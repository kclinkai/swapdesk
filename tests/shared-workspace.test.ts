import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, appendFileSync, realpathSync, lstatSync, readdirSync, renameSync, symlinkSync, mkdtempSync, rmSync, unlinkSync, linkSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, basename } from 'node:path';
import { randomUUID } from 'node:crypto';
import { SharedWorkspace } from '../electron/shared-workspace';
import type { StateFileWriter } from '../electron/state-file';
import { workspaceFolders } from '../electron/shared-workspace-files';
import { CliSettings } from '../electron/cli-settings';
import { Controller } from '../electron/controller';
import { account, temporary, profileGuard } from './helpers';
import { directoryIdentity, prepareFilePublication, publicationBinary, readFileReference, rebindLegacyProfilePublications, setFileReferenceGuard } from '../electron/file-publication';
import { spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import type { Account, ManagedSession, SwitchPreview, SwitchOperation } from '../shared/types';
import { DatabaseSync } from 'node:sqlite';
import { parse, stringify, type TomlTable } from 'smol-toml';
import { writeConversationRecord, assertConversationJobs, setConversationMutationGuard } from '../electron/conversation-job-records';
import { mergeWorkspaceFolder, inspectWorkspaceFolder } from '../electron/shared-workspace-files';
import { SharedProfileSettings } from '../electron/shared-profile-settings';

const entry = resolve('dist-electron/launcher.cjs');
test('a replaced source after planning an interrupted hardlink move keeps its new unique contents and refuses the merge', t => {
  const home = temporary(t), source = join(home, 'source'), target = join(home, 'target');
  for (const root of [source, target]) mkdirSync(join(root, 'agents'), { recursive: true });
  const path = join(source, 'agents/command.md'), shared = join(target, 'agents/command.md'); writeFileSync(path, 'original'); linkSync(path, shared);
  let replaced = false;
  setConversationMutationGuard(() => { if (!replaced) { replaced = true; writeFileSync(path + '.new', 'new-only-copy'); renameSync(path + '.new', path); } });
  try { assert.throws(() => mergeWorkspaceFolder(source, target, 'codex', 'agents', entry, home), /변경/); }
  finally { setConversationMutationGuard(); }
  assert.equal(readFileSync(path, 'utf8'), 'new-only-copy'); assert.equal(readFileSync(shared, 'utf8'), 'original');
});
test('an interrupted duplicate link is detached into preserved storage without removing the shared inode', t => {
  const home = temporary(t), source = join(home, 'source'), target = join(home, 'target');
  for (const root of [source, target]) mkdirSync(join(root, 'agents'), { recursive: true });
  const path = join(source, 'agents/command.md'), shared = join(target, 'agents/command.md'); writeFileSync(path, 'original'); linkSync(path, shared);
  const inode = lstatSync(shared).ino;
  assert.deepEqual(mergeWorkspaceFolder(source, target, 'codex', 'agents', entry, home), []);
  assert.equal(existsSync(path), false); assert.equal(lstatSync(shared).ino, inode);
  const retained = readdirSync(source).find(name => name.startsWith('.swapdesk-workspace-retained-'))!;
  assert.equal(readFileSync(join(source, retained), 'utf8'), 'original'); assert.equal(lstatSync(join(source, retained)).ino, inode);
});
function setup(t: Parameters<typeof temporary>[0], provider: 'claude' | 'codex' = 'claude') {
  const home = realpathSync(temporary(t)), directory = join(home, '.swapdesk'); mkdirSync(directory);
  const a = account(home, { provider }), b = account(home, { provider }), accounts = [a,b];
  const guard = profileGuard(home, directory, () => accounts), workspace = new SharedWorkspace(home, directory, entry, guard);
  t.after(() => workspace.close());
  return { home, directory, a, b, accounts, guard, workspace };
}
for (const provider of ['claude', 'codex'] as const) test(`${provider} publishes absent workspace folders in bounded batches and rechecks warm links`, async t => {
  const { workspace, a } = setup(t, provider);
  const writer = (workspace as unknown as { writer: StateFileWriter }).writer;
  const writes = t.mock.method(writer, 'write');
  const work = await workspace.prepare(a);
  assert.equal(writes.mock.callCount(), 4);
  const folders = workspaceFolders[provider];
  for (const folder of folders) assert.equal(realpathSync(join(a.directory, folder)), join(work.directory, folder));
  const reads = t.mock.method(writer, 'read');
  assert.equal((await workspace.prepare(a)).directory, work.directory);
  assert.ok(reads.mock.callCount() <= 3);
  const last = join(a.directory, folders.at(-1)!);
  unlinkSync(last); mkdirSync(last);
  await assert.rejects(workspace.prepare(a), /변경/);
  assert.equal(writes.mock.callCount(), 4);
  assert.ok(lstatSync(last).isDirectory());
});

async function interruptedBatch(t: Parameters<typeof temporary>[0], provider: 'claude' | 'codex') {
  const { workspace, a, home, directory, guard } = setup(t, provider);
  const writer = workspace['writer'], publish = writer.write.bind(writer);
  let writes = 0;
  writer.write = (...args) => {
    if (++writes === 4) throw new Error('interrupted completion');
    publish(...args);
  };
  await assert.rejects(workspace.prepare(a), /interrupted completion/);
  assert.throws(() => workspace.access(a), /완료하지 못했습니다/);
  const plan = readFileSync(writer.file), links = JSON.parse(plan.toString()).accounts[a.id].links;
  const folders = workspaceFolders[provider];
  assert.equal(links[folders[0]].phase, 'linked');
  for (const folder of folders.slice(1)) assert.equal(links[folder].phase, 'prepared');
  await workspace.close();
  const resumed = new SharedWorkspace(home, directory, entry, guard); t.after(() => resumed.close());
  return { a, resumed, folders, plan, writer: resumed['writer'] };
}

for (const provider of ['claude', 'codex'] as const) test(`${provider} recovers an installed batch with one publication and no link replacement`, async t => {
  const { a, resumed, folders, plan, writer } = await interruptedBatch(t, provider);
  const inodes = () => folders.map(folder => lstatSync(join(a.directory, folder)).ino);
  const before = inodes(), writes = t.mock.method(writer, 'write');
  writes.mock.mockImplementationOnce(() => { throw new Error('interrupted retry'); });
  await assert.rejects(resumed.prepare(a), /interrupted retry/);
  assert.deepEqual(readFileSync(writer.file), plan);
  const [result, queued] = await Promise.all([resumed.prepare(a), resumed.prepare(a)]);
  assert.equal(writes.mock.callCount(), 2);
  assert.deepEqual(inodes(), before);
  assert.equal(queued.directory, result.directory);
  assert.equal(resumed.access(a).directory, result.directory);
});

for (const change of ['shutdown', 'earlier link', 'backup', 'target']) test(`installed workspace recovery rechecks ${change} before completing`, async t => {
  const { a, resumed, plan, writer } = await interruptedBatch(t, 'codex');
  const backup = JSON.parse(plan.toString()).accounts[a.id].backup.path;
  const path = change === 'backup' ? join(backup, 'agents') : change === 'target' ? realpathSync(join(a.directory, 'agents')) : join(a.directory, 'sessions');
  let closed: Promise<void> | undefined;
  const interrupt = setImmediate(() => {
    if (change === 'shutdown') { closed = resumed.close(); return; }
    if (change !== 'backup') renameSync(path, path + '-original');
    mkdirSync(path); writeFileSync(join(path, 'note.md'), 'new data');
  });
  try { await assert.rejects(resumed.prepare(a), /취소|변경/); }
  finally { clearImmediate(interrupt); await closed; }
  assert.deepEqual(readFileSync(writer.file), plan);
  if (change !== 'shutdown') assert.equal(readFileSync(join(path, 'note.md'), 'utf8'), 'new data');
});

for (const interruption of ['shutdown', 'a reassigned account', 'a local folder', 'a replaced target']) test(`absent workspace plan stops before publication on ${interruption}`, async t => {
  const { workspace, a, directory } = setup(t, 'codex');
  const target = workspace['target'].bind(workspace), id = a.id;
  const local = join(a.directory, 'agents');
  let interrupt: NodeJS.Immediate | undefined, closed: Promise<void> | undefined;
  workspace['target'] = (root, folder) => {
    const pin = target(root, folder);
    if (folder === workspaceFolders.codex.at(-1)) interrupt = setImmediate(() => {
      if (interruption === 'shutdown') closed = workspace.close();
      else if (interruption === 'a reassigned account') a.id = randomUUID();
      else if (interruption === 'a local folder') { mkdirSync(local); writeFileSync(join(local, 'note.md'), 'mine'); }
      else { renameSync(pin.path, pin.path + '-saved'); mkdirSync(pin.path); }
    });
    return pin;
  };
  try { await assert.rejects(workspace.prepare(a), /변경|취소/); }
  finally { if (interrupt) clearImmediate(interrupt); await closed; }
  const journal = JSON.parse(readFileSync(join(directory, 'shared-workspace.json'), 'utf8'));
  assert.deepEqual(Object.keys(journal.accounts[id].links), ['sessions']);
  assert.equal(existsSync(join(a.directory, 'archived_sessions')), false);
  if (interruption === 'a local folder') assert.equal(readFileSync(join(local, 'note.md'), 'utf8'), 'mine');
});

for (const interruption of ['shutdown', 'a replaced link', 'a reassigned account', 'a replaced account folder']) test(`absent workspace folders remain unlinked on ${interruption} during a prepared batch`, async t => {
  const { workspace, a, home, directory, guard } = setup(t, 'codex');
  const writer = (workspace as unknown as { writer: StateFileWriter }).writer;
  const publish = writer.write.bind(writer), sessions = join(a.directory, 'sessions'), accountId = a.id;
  let writes = 0, interrupt: NodeJS.Immediate | undefined, closed: Promise<void> | undefined;
  writer.write = (...args) => {
    publish(...args);
    if (++writes === 3) interrupt = setImmediate(() => {
      if (interruption === 'shutdown') closed = workspace.close();
      else if (interruption === 'a replaced link') { unlinkSync(sessions); mkdirSync(sessions); }
      else if (interruption === 'a reassigned account') a.id = randomUUID();
      else { renameSync(a.directory, a.directory + '-saved'); mkdirSync(a.directory); }
    });
  };
  try { await assert.rejects(workspace.prepare(a), /취소|변경/); }
  finally { if (interrupt) clearImmediate(interrupt); await closed; }
  assert.equal(writes, 3);
  const links = JSON.parse(readFileSync(writer.file, 'utf8')).accounts[accountId].links;
  for (const folder of workspaceFolders.codex.slice(1)) {
    assert.equal(links[folder].phase, 'prepared');
    assert.equal(lstatSync(join(a.directory, folder), { throwIfNoEntry: false }), undefined);
  }
  if (interruption === 'shutdown') {
    const resumed = new SharedWorkspace(home, directory, entry, guard); t.after(() => resumed.close());
    const work = await resumed.prepare(a);
    for (const folder of workspaceFolders.codex) assert.equal(realpathSync(join(a.directory, folder)), join(work.directory, folder));
  }
});

test('a local folder appearing during a batch stays intact and is transferred on retry', async t => {
  const { workspace, a } = setup(t, 'codex');
  const writer = (workspace as unknown as { writer: StateFileWriter }).writer;
  const publish = writer.write.bind(writer);
  const local = join(a.directory, 'agents'), file = join(local, 'note.md');
  let writes = 0;
  writer.write = (...args) => {
    publish(...args);
    if (++writes === 3) { mkdirSync(local); writeFileSync(file, 'new local data'); }
  };
  await assert.rejects(workspace.prepare(a), /변경/);
  assert.equal(readFileSync(file, 'utf8'), 'new local data');
  assert.ok(lstatSync(local).isDirectory());
  const work = await workspace.prepare(a);
  assert.equal(readFileSync(join(work.directory, 'agents', 'note.md'), 'utf8'), 'new local data');
  assert.equal(JSON.parse(readFileSync(writer.file, 'utf8')).accounts[a.id].links.agents.hadOriginal, true);
});

test('first CLI sharing reserves the provider before the workspace plan and keeps queued accounts in order', async t => {
  const { directory, workspace, accounts, a, b, guard } = setup(t, 'codex');
  const cli = new CliSettings(directory, entry);
  const { firstSharing } = cli.prepareShared(accounts, a, guard);
  const plan = join(directory, 'shared-workspace.json');
  const first = workspace.prepare(a, firstSharing), second = workspace.prepare(b);
  const order: string[] = [];
  await new Promise<void>(resolve => setImmediate(resolve));
  const planned = existsSync(plan);
  const [one, two] = await Promise.all([first.then(work => { order.push(a.id); return work; }), second.then(work => { order.push(b.id); return work; })]);
  assert.equal(planned, false);
  assert.deepEqual(order, [a.id, b.id]); assert.equal(one.directory, two.directory);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(plan, 'utf8')).accounts), order);
  assert.equal(cli.prepareShared(accounts, b, guard).firstSharing, false);
});

for (const change of ['close', 'remove', 'replace']) test(`first CLI sharing stops before the workspace plan on ${change}`, async t => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'swapdesk-workspace-test-'))), directory = join(home, '.swapdesk');
  const host = { openFolder: async () => {}, pickDirectory: async () => null, setLaunchAtLogin: () => {}, copyText: async () => {}, readText: async () => '' };
  const c = new Controller(home, directory, host, () => {});
  t.after(async () => { try { await c.shutdown(); } finally { rmSync(home, { recursive: true, force: true }); } });
  const { workspace } = c, accounts = c.store.state.accounts, a = account(home, { provider: 'codex' });
  accounts.push(a);
  const { firstSharing } = c.cliSettings.prepareShared(accounts, a, workspace.verify);
  const pending = workspace.prepare(a, firstSharing);
  const rejected = assert.rejects(pending);
  await new Promise<void>(resolve => setImmediate(resolve));
  if (change === 'close') await workspace.close();
  if (change === 'remove') accounts.shift();
  if (change === 'replace') { renameSync(a.directory, a.directory + '-original'); mkdirSync(a.directory); }
  await rejected;
  assert.equal(existsSync(join(directory, 'shared-workspace.json')), false);
  assert.deepEqual(readdirSync(a.directory), []);
});

test('workspace connection can stop between durable folders and resume without yielding for established links', async t => {
  const { home, directory, a, guard, workspace } = setup(t, 'codex');
  const journal = () => JSON.parse(readFileSync(join(directory, 'shared-workspace.json'), 'utf8'));
  const marker = join(a.directory, 'owned-marker'); writeFileSync(marker, 'preserved');
  let stopped: Promise<void> | undefined;
  const stop = setImmediate(() => { stopped = workspace.close(); });
  try {
    await assert.rejects(workspace.prepare(a), /취소/);
  } finally { clearImmediate(stop); }
  await stopped;
  const first = journal().accounts[a.id].links;
  assert.deepEqual(Object.keys(first), ['sessions']); assert.equal(first.sessions.phase, 'linked');
  const link = join(a.directory, 'sessions'), firstInode = lstatSync(link).ino;
  const resumed = new SharedWorkspace(home, directory, entry, guard); t.after(() => resumed.close());
  const [result, queued] = await Promise.all([resumed.prepare(a), resumed.prepare(a)]);
  assert.equal(result.directory, queued.directory); assert.equal(lstatSync(link).ino, firstInode);
  assert.equal(realpathSync(link), join(result.directory, 'sessions'));
  assert.equal(readFileSync(marker, 'utf8'), 'preserved');
  let ran = false; const next = setImmediate(() => { ran = true; });
  try { await resumed.prepare(a); assert.equal(ran, false); } finally { clearImmediate(next); }
});

test('workspace connection refuses a changed durable account record before publishing another folder', async t => {
  const { directory, a, workspace } = setup(t, 'codex');
  const path = join(directory, 'shared-workspace.json');
  const change = setImmediate(() => {
    const journal = JSON.parse(readFileSync(path, 'utf8'));
    journal.accounts[a.id].links.sessions.phase = 'prepared';
    writeFileSync(path, JSON.stringify(journal) + '\n');
  });
  try { await assert.rejects(workspace.prepare(a), /변경/); } finally { clearImmediate(change); }
  const links = JSON.parse(readFileSync(path, 'utf8')).accounts[a.id].links;
  assert.deepEqual(Object.keys(links), ['sessions']); assert.equal(links.sessions.phase, 'prepared');
  assert.equal(existsSync(join(a.directory, 'archived_sessions')), false);
});

for (const interruption of ['shutdown', 'changed journal', 'changed link']) test(`new workspace handoff stops on ${interruption} after its final link is durable`, async t => {
  const { workspace, a } = setup(t, 'codex');
  const writer = (workspace as unknown as { writer: StateFileWriter }).writer;
  const publish = writer.write.bind(writer), last = join(a.directory, workspaceFolders.codex.at(-1)!);
  let interrupt: NodeJS.Immediate | undefined, closed: Promise<void> | undefined;
  writer.write = (...args) => {
    publish(...args);
    if (!existsSync(last)) return;
    interrupt = setImmediate(() => {
      if (interruption === 'shutdown') closed = workspace.close();
      else if (interruption === 'changed journal') {
        const journal = JSON.parse(readFileSync(writer.file, 'utf8'));
        delete journal.accounts[a.id];
        writeFileSync(writer.file, JSON.stringify(journal));
      } else { unlinkSync(last); mkdirSync(last); }
    });
  };
  try { await assert.rejects(workspace.prepare(a), /취소|변경/); }
  finally { if (interrupt) clearImmediate(interrupt); await closed; }
  const journal = JSON.parse(readFileSync(writer.file, 'utf8'));
  if (interruption === 'changed journal') assert.equal(journal.accounts[a.id], undefined);
  else assert.equal(journal.accounts[a.id].links.rules.phase, 'linked');
  assert.equal(lstatSync(last).isDirectory(), interruption === 'changed link');
});

test('a replaced shared target during the folder boundary stops the next link', async t => {
  const { directory, a, workspace } = setup(t, 'codex');
  const target = join(directory, 'workspaces', 'codex', 'sessions'), preserved = target + '-preserved';
  const replace = setImmediate(() => {
    renameSync(target, preserved); mkdirSync(target); writeFileSync(join(target, 'marker'), 'replacement');
  });
  try { await assert.rejects(workspace.prepare(a)); } finally { clearImmediate(replace); }
  const journal = JSON.parse(readFileSync(join(directory, 'shared-workspace.json'), 'utf8'));
  assert.deepEqual(Object.keys(journal.accounts[a.id].links), ['sessions']);
  assert.ok(lstatSync(preserved).isDirectory()); assert.equal(readFileSync(join(target, 'marker'), 'utf8'), 'replacement');
  assert.equal(existsSync(join(a.directory, 'archived_sessions')), false);
});

function claudeRows(id: string, text: string) { return JSON.stringify({ type: 'user', sessionId: id, uuid: randomUUID(), message: { role: 'user', content: text } }) + '\n'; }
test('different shared agent files require an explicit current choice and preserve account originals', async t => {
  const { a, b, workspace } = setup(t);
  for (const profile of [a, b]) { mkdirSync(join(profile.directory, 'agents')); writeFileSync(join(profile.directory, 'agents/review.md'), profile.id); }
  const work = await workspace.prepare(a);
  await assert.rejects(workspace.prepare(b), /공통 작업 파일의 내용이 다릅니다/);
  assert.equal(readFileSync(join(b.directory, 'agents/review.md'), 'utf8'), b.id);
  const inspected = await workspace.inspect(b);
  assert.deepEqual(inspected.conflicts.map(item => item.path), ['agents/review.md']);
  assert.equal(inspected.conflicts[0].shared, join(work.directory, 'agents/review.md'));
  writeFileSync(join(work.directory, 'agents/review.md'), 'changed shared');
  await assert.rejects(workspace.resolve(b, inspected.revision), /변경/);
  const current = await workspace.inspect(b); await workspace.resolve(b, current.revision);
  assert.equal(realpathSync(join(b.directory, 'agents')), join(work.directory, 'agents'));
  assert.equal(readFileSync(join(b.directory, 'agents/review.md'), 'utf8'), 'changed shared');
  assert.equal(readFileSync(join(b.directory, `.swapdesk-workspace-originals-${b.id}`, 'agents/review.md'), 'utf8'), b.id);
});
test('changing an approved ordinary overlap before mutation stops the merge and retains both versions', t => {
  const home = temporary(t), source = join(home, 'source'), target = join(home, 'target');
  for (const root of [source, target]) mkdirSync(join(root, 'agents'), { recursive: true });
  writeFileSync(join(source, 'agents/review.md'), 'account'); writeFileSync(join(target, 'agents/review.md'), 'common');
  const choices = inspectWorkspaceFolder(source, target, 'agents');
  let changed = false;
  setConversationMutationGuard(() => { if (!changed) { changed = true; writeFileSync(join(source, 'agents/review.md'), 'new account'); } });
  try { assert.throws(() => mergeWorkspaceFolder(source, target, 'claude', 'agents', entry, home, source, choices), /변경/); }
  finally { setConversationMutationGuard(); }
  assert.equal(readFileSync(join(source, 'agents/review.md'), 'utf8'), 'new account');
  assert.equal(readFileSync(join(target, 'agents/review.md'), 'utf8'), 'common');
});
test('equal ordinary files over 16 MiB share without a size refusal and retain the account copy', async t => {
  const { a, b, workspace } = setup(t), bytes = Buffer.alloc(17 * 1024 * 1024, 33);
  for (const profile of [a, b]) { mkdirSync(join(profile.directory, 'agents')); writeFileSync(join(profile.directory, 'agents/large.bin'), bytes); }
  const work = await workspace.prepare(a); await workspace.prepare(b);
  assert.deepEqual(readFileSync(join(work.directory, 'agents/large.bin')), bytes);
  assert.deepEqual(readFileSync(join(b.directory, `.swapdesk-workspace-originals-${b.id}`, 'agents/large.bin')), bytes);
});
test('first shared connection automatically reconciles an abandoned account preparation before moving history', async t => {
  const { a, workspace } = setup(t, 'codex'), id = randomUUID(), path = rollout(a.directory, id, workspace.home), before = readFileSync(path);
  const ledger = writeConversationRecord({ version: 1, id: randomUUID(), provider: 'codex', nativeId: id, root: directoryIdentity(a.directory), phase: 'prepared', transactions: [] });
  const work = await workspace.prepare(a);
  assert.equal(readFileSync(path).equals(before), true); assert.equal(realpathSync(join(a.directory, 'sessions')), join(work.directory, 'sessions'));
  assertConversationJobs(a.directory, id); assert.equal(lstatSync(ledger, { throwIfNoEntry: false }), undefined);
});
for (const provider of ['claude', 'codex'] as const) test(`${provider} sharing moves a non-transcript larger than 16 MiB through a deep existing folder without copying its bytes`, async t => {
  const { a, b, workspace } = setup(t, provider), folder = join('agents', ...Array.from({ length: 15 }, (_, index) => `folder-${index}`));
  mkdirSync(join(a.directory, folder), { recursive: true });
  const path = join(a.directory, folder, 'large-work-file.bin'), bytes = Buffer.alloc(17 * 1024 * 1024, 42);
  writeFileSync(path, bytes); const before = lstatSync(path);
  await workspace.prepare(b); const shared = await workspace.prepare(a);
  const moved = join(shared.directory, folder, 'large-work-file.bin');
  assert.equal(lstatSync(moved).ino, before.ino); assert.equal(lstatSync(moved).size, bytes.length);
  assert.deepEqual(readFileSync(path), bytes); assert.equal(realpathSync(join(a.directory, 'agents')), join(shared.directory, 'agents'));
});
test('Claude accounts share one live transcript while retaining credentials and original histories', async t => {
  const { a,b,workspace } = setup(t), id = randomUUID(), folder = 'projects/example';
  mkdirSync(join(a.directory, folder), { recursive: true }); mkdirSync(join(b.directory, folder), { recursive: true });
  const first = claudeRows(id, 'first'), next = claudeRows(id, 'second');
  writeFileSync(join(a.directory, folder, `${id}.jsonl`), first);
  writeFileSync(join(b.directory, folder, `${id}.jsonl`), first + next);
  writeFileSync(join(a.directory, '.credentials.json'), 'provider-owned A'); writeFileSync(join(b.directory, '.credentials.json'), 'provider-owned B');
  const originalA = lstatSync(join(a.directory, '.credentials.json'));
  const workA = await workspace.prepare(a), workB = await workspace.prepare(b);
  assert.equal(workA.directory, workB.directory);
  const path = join(workA.directory, folder, `${id}.jsonl`);
  assert.equal(readFileSync(path, 'utf8'), first + next);
  appendFileSync(join(a.directory, folder, `${id}.jsonl`), claudeRows(id, 'continued A'));
  assert.equal(readFileSync(join(b.directory, folder, `${id}.jsonl`), 'utf8'), readFileSync(path, 'utf8'));
  assert.equal(realpathSync(join(a.directory, 'projects')), realpathSync(join(b.directory, 'projects')));
  assert.equal(readFileSync(join(a.directory, '.credentials.json'), 'utf8'), 'provider-owned A');
  assert.equal(lstatSync(join(a.directory, '.credentials.json')).ino, originalA.ino);
  // A's history moved into the shared folder; B's overlapping copy stays in B's originals and A's replaced bytes are preserved.
  assert.equal(readFileSync(join(b.directory, `.swapdesk-workspace-originals-${b.id}`, folder, `${id}.jsonl`), 'utf8'), first + next);
  assert.ok(readdirSync(join(workA.directory, folder)).some(name => name.startsWith('.swapdesk-preserved-') && readFileSync(join(workA.directory, folder, name), 'utf8') === first));
  const fresh = new SharedWorkspace(workspace.home, workspace.directory, entry, workspace.verify); t.after(() => fresh.close());
  assert.equal(fresh.access(b).directory, workA.directory);
  assert.equal(workspace.transcript(a, join(a.directory, folder, `${id}.jsonl`)), path);
});
test('a real transcript fork keeps both original directories and blocks automatic replacement', async t => {
  const { a,b,workspace } = setup(t), id = randomUUID(), folder = 'projects/example';
  for (const p of [a,b]) { mkdirSync(join(p.directory, folder), { recursive: true }); writeFileSync(join(p.directory, folder, `${id}.jsonl`), claudeRows(id, p.id)); }
  const work = await workspace.prepare(a), before = readFileSync(join(work.directory, folder, `${id}.jsonl`));
  await assert.rejects(workspace.prepare(b), /갈라졌/);
  assert.deepEqual(readFileSync(join(work.directory, folder, `${id}.jsonl`)), before);
  assert.equal(lstatSync(join(b.directory, 'projects')).isDirectory(), true);
});
function rollout(directory: string, id: string, cwd: string, rows: string[] = []) {
  const path = join(directory, 'sessions', '2026', '09', '27', `rollout-2026-09-27T00-00-00-${id}.jsonl`);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, [JSON.stringify({ type: 'session_meta', payload: { id, cwd, source: 'cli', originator: 'test' } }), ...rows].map(row => row + '\n').join(''));
  return path;
}
test('first Codex history moves into the shared folder by rename without copying originals', async t => {
  const { a,workspace } = setup(t, 'codex'), id = randomUUID(), path = rollout(a.directory, id, workspace.home);
  writeFileSync(join(a.directory, 'sessions', 'note.txt'), 'owned note'); const before = lstatSync(path);
  const work = await workspace.prepare(a), shared = join(work.directory, 'sessions', '2026', '09', '27', basename(path));
  assert.equal(lstatSync(shared).ino, before.ino); assert.equal(lstatSync(shared).nlink, 1);
  assert.equal(readFileSync(join(work.directory, 'sessions', 'note.txt'), 'utf8'), 'owned note');
  assert.deepEqual(readdirSync(join(a.directory, `.swapdesk-workspace-originals-${a.id}`, 'sessions'), { recursive: true }).filter(name => !lstatSync(join(a.directory, `.swapdesk-workspace-originals-${a.id}`, 'sessions', String(name))).isDirectory()), []);
  assert.equal(realpathSync(join(a.directory, 'sessions')), join(work.directory, 'sessions'));
});
test('an overlapping Codex rollout with a legacy publication pin merges into the longer shared history', async t => {
  const { a,b,workspace } = setup(t, 'codex'), id = randomUUID(), row = JSON.stringify({ type: 'event_msg', payload: { type: 'synthetic', message: 'longer' } });
  rollout(b.directory, id, workspace.home); const path = rollout(a.directory, id, workspace.home);
  prepareFilePublication(a.directory, path, Buffer.concat([readFileSync(path), Buffer.from(row + '\n')]), readFileReference(a.directory, path), [], entry).publish();
  const records = join(a.directory, '.swapdesk-publications');
  for (const name of readdirSync(records)) {
    const receipt = JSON.parse(readFileSync(join(records, name), 'utf8')); receipt.version = 1;
    for (const key of ['previous', 'incoming']) receipt[key] = { dev: String(BigInt(receipt[key].dev) + 1n), ino: receipt[key].ino, digest: receipt[key].digest };
    writeFileSync(join(records, name), JSON.stringify(receipt) + '\n');
  }
  const root = directoryIdentity(a.directory), identity = spawnSync(publicationBinary(entry), ['identity', root.path, root.dev, root.ino], { encoding: 'utf8' });
  rebindLegacyProfilePublications(a.directory, () => ({ volume: JSON.parse(identity.stdout).volume, verify: () => {} }), entry);
  assert.ok(readdirSync(records).some(name => name.endsWith('.rebind.json')));
  const longer = readFileSync(path), work = await workspace.prepare(b); assert.equal((await workspace.prepare(a)).directory, work.directory);
  assert.deepEqual(readFileSync(join(work.directory, 'sessions', '2026', '09', '27', basename(path))), longer);
  assert.deepEqual(readFileSync(join(a.directory, `.swapdesk-workspace-originals-${a.id}`, 'sessions', '2026', '09', '27', basename(path))), longer);
  assert.ok(readdirSync(join(a.directory, `.swapdesk-workspace-originals-${a.id}`, 'sessions', '2026', '09', '27')).some(name => name.startsWith('.swapdesk-preserved-')));
  assert.equal(workspace.access(a).directory, work.directory);
});
test('replaced common directories and arbitrary profile links cannot redirect sharing', async t => {
  const { home,a,b,workspace } = setup(t);
  const work = await workspace.prepare(a), projects = join(work.directory, 'projects');
  renameSync(projects, projects + '-original'); mkdirSync(projects);
  assert.throws(() => workspace.access(a), /변경/);
  const outside = join(home, 'outside'); mkdirSync(outside); symlinkSync(outside, join(b.directory, 'projects'));
  await assert.rejects(workspace.prepare(b), /연결|변경/);
  assert.deepEqual(readdirSync(outside), []);
});
test('Codex shares rollout and database location with independent provider auth files', async t => {
  const { a,b,workspace } = setup(t, 'codex'), id = randomUUID();
  mkdirSync(join(a.directory, 'sessions')); writeFileSync(join(a.directory, 'sessions', `rollout-${id}.jsonl`), JSON.stringify({type:'session_meta',payload:{id,cwd:workspace.home,source:'cli',originator:'test'}})+'\n');
  writeFileSync(join(a.directory, 'auth.json'), '{"owner":"A"}'); writeFileSync(join(b.directory, 'auth.json'), '{"owner":"B"}');
  const workA = await workspace.prepare(a), workB = await workspace.prepare(b);
  const envA = workspace.environment(a, {CODEX_HOME:a.directory}), envB = workspace.environment(b, {CODEX_HOME:b.directory});
  assert.equal(envA.CODEX_HOME, a.directory); assert.equal(envB.CODEX_HOME, b.directory);
  assert.equal(envA.CODEX_SQLITE_HOME, workA.directory); assert.equal(envB.CODEX_SQLITE_HOME, workA.directory);
  assert.equal(workA.directory, workB.directory); assert.equal(readdirSync(join(b.directory,'sessions')).length,1);
  assert.equal(readFileSync(join(b.directory,'auth.json'),'utf8'),'{"owner":"B"}');
});
test('common model/cache and safe native settings follow accounts and direct CLI edits after restart', async t => {
  const { directory,a,b,accounts,guard,workspace } = setup(t);
  writeFileSync(join(a.directory,'settings.json'),JSON.stringify({model:'opus',promptCacheTtl:'1h',subagentPromptCacheTtl:'1h',theme:'light',permissions:{defaultMode:'default'},env:{ANTHROPIC_AUTH_TOKEN:'local A'}}));
  writeFileSync(join(b.directory,'settings.json'),JSON.stringify({model:'sonnet',promptCacheTtl:'5m',env:{ANTHROPIC_AUTH_TOKEN:'local B'}}));
  const cli = new CliSettings(directory,entry); cli.prepareShared(accounts,a,guard);
  const work = await workspace.prepare(a); workspace.settings.sync(accounts,a,guard,directoryIdentity(work.directory)); await workspace.prepare(b);
  let configB = JSON.parse(readFileSync(join(b.directory,'settings.json'),'utf8'));
  assert.equal(configB.model,'opus'); assert.equal(configB.promptCacheTtl,'1h'); assert.equal(configB.theme,'light'); assert.equal(configB.env.ANTHROPIC_AUTH_TOKEN,'local B');
  const configA=JSON.parse(readFileSync(join(a.directory,'settings.json'),'utf8')); configA.promptCacheTtl='5m'; configA.theme='dark'; writeFileSync(join(a.directory,'settings.json'),JSON.stringify(configA));
  new CliSettings(directory,entry).prepareShared(accounts,b,guard); workspace.settings.sync(accounts,b,guard,directoryIdentity(work.directory));
  configB=JSON.parse(readFileSync(join(b.directory,'settings.json'),'utf8')); assert.equal(configB.promptCacheTtl,'5m'); assert.equal(configB.theme,'dark'); assert.equal(configB.env.ANTHROPIC_AUTH_TOKEN,'local B');
});
test('Claude screen preferences follow native edits while OAuth identity and project trust remain local', async t => {
  const {a,b,accounts,guard,workspace}=setup(t);
  const privateA={oauthAccount:{emailAddress:'a@example.test'},projects:{A:{hasTrustDialogAccepted:true}}}, privateB={oauthAccount:{emailAddress:'b@example.test'},projects:{B:{hasTrustDialogAccepted:false}}};
  writeFileSync(join(a.directory,'.claude.json'),JSON.stringify({...privateA,theme:'light',editorMode:'vim'}));
  writeFileSync(join(b.directory,'.claude.json'),JSON.stringify({...privateB,theme:'dark'}));
  const work=await workspace.prepare(a); workspace.settings.sync(accounts,a,guard,directoryIdentity(work.directory));
  let actual=JSON.parse(readFileSync(join(b.directory,'.claude.json'),'utf8'));
  assert.equal(actual.theme,'light');assert.equal(actual.editorMode,'vim');assert.deepEqual(actual.oauthAccount,privateB.oauthAccount);assert.deepEqual(actual.projects,privateB.projects);
  const changed=JSON.parse(readFileSync(join(a.directory,'.claude.json'),'utf8'));changed.theme='dark-ansi';writeFileSync(join(a.directory,'.claude.json'),JSON.stringify(changed));
  workspace.settings.sync(accounts,b,guard,directoryIdentity(work.directory));
  actual=JSON.parse(readFileSync(join(b.directory,'.claude.json'),'utf8'));assert.equal(actual.theme,'dark-ansi');assert.deepEqual(actual.oauthAccount,privateB.oauthAccount);
});
test('a retained folder reconnects after interruption without replacing a newer shared transcript', async t => {
  const {a,workspace}=setup(t), id=randomUUID(), folder='projects/example';
  mkdirSync(join(a.directory,folder),{recursive:true});const first=claudeRows(id,'before migration');writeFileSync(join(a.directory,folder,`${id}.jsonl`),first);
  const work=await workspace.prepare(a), live=join(work.directory,folder,`${id}.jsonl`);appendFileSync(live,claudeRows(id,'shared continuation'));
  unlinkSync(join(a.directory,'projects'));
  const path=join(workspace.directory,'shared-workspace.json'), state=JSON.parse(readFileSync(path,'utf8'));state.accounts[a.id].links.projects.phase='prepared';writeFileSync(path,JSON.stringify(state));
  const fresh=new SharedWorkspace(workspace.home,workspace.directory,entry,workspace.verify);t.after(()=>fresh.close());
  assert.equal((await fresh.prepare(a)).directory,work.directory);assert.equal(realpathSync(join(a.directory,'projects')),join(work.directory,'projects'));assert.ok(readFileSync(live,'utf8').startsWith(first));assert.ok(readFileSync(live,'utf8').includes('shared continuation'));
});
test('registered default profile shares ordinary settings and history without replacing credential bytes or inode', async t => {
  const {home,directory,a,b,accounts,guard,workspace}=setup(t);
  const original=account(home,{directory:join(home,'.claude'),slug:'default',owned:false});accounts.push(original);
  const credentials=join(original.directory,'.credentials.json');writeFileSync(credentials,'provider-owned default credential');const identity=lstatSync(credentials);
  writeFileSync(join(original.directory,'settings.json'),JSON.stringify({model:'opus',promptCacheTtl:'1h',env:{LOCAL_AUTH:'default-only'}}));
  const cli=new CliSettings(directory,entry);cli.prepareShared(accounts,original,guard);
  const work=await workspace.prepare(original);workspace.settings.sync(accounts,original,guard,directoryIdentity(work.directory));
  assert.equal(cli.inspect(accounts).accounts.find(item=>item.id===original.id)?.shared,true);
  for(const profile of [a,b])assert.equal(JSON.parse(readFileSync(join(profile.directory,'settings.json'),'utf8')).promptCacheTtl,'1h');
  assert.equal(readFileSync(credentials,'utf8'),'provider-owned default credential');assert.equal(lstatSync(credentials).ino,identity.ino);
  assert.equal(JSON.parse(readFileSync(join(original.directory,'settings.json'),'utf8')).env.LOCAL_AUTH,'default-only');
});
test('Codex goal rows migrate to the shared database while the original provider database is preserved', async t => {
  const {a,workspace}=setup(t,'codex'),id=randomUUID();mkdirSync(join(a.directory,'sessions'));
  writeFileSync(join(a.directory,'sessions',`rollout-${id}.jsonl`),JSON.stringify({type:'session_meta',payload:{id,cwd:workspace.home,source:'cli',originator:'fixture'}})+'\n');
  const source=new DatabaseSync(join(a.directory,'goals_1.sqlite'));
  try {source.exec(readFileSync(resolve('tests/fixtures/codex-goals.sql'),'utf8'));source.prepare('INSERT INTO thread_goals VALUES (?,?,?,?,?,?,?,?,?)').run(id,randomUUID(),'Owned goal','active',1000,10,1,100,200);}finally{source.close();}
  const before=readFileSync(join(a.directory,'goals_1.sqlite')),work=await workspace.prepare(a),target=new DatabaseSync(join(work.directory,'goals_1.sqlite'),{readOnly:true});
  try {assert.equal(target.prepare('SELECT tokens_used FROM thread_goals WHERE thread_id=?').get(id)?.tokens_used,10);}finally{target.close();}
  assert.deepEqual(readFileSync(join(a.directory,'goals_1.sqlite')),before);
});
test('paginated Codex sharing transfers its logical Goal and does not inherit an ancestor Goal', async t => {
  const { a, workspace } = setup(t, 'codex'), logical = randomUUID(), physical = randomUUID(), ancestor = randomUUID();
  mkdirSync(join(a.directory, 'sessions'));
  writeFileSync(join(a.directory, 'sessions', `rollout-${physical}.jsonl`), JSON.stringify({ type: 'session_meta', payload: { id: logical, cwd: workspace.home, source: 'cli', history_mode: 'paginated', history_base: { thread_id: ancestor, end_ordinal_exclusive: 1, end_byte_offset: 0 } } }) + '\n');
  const path = join(a.directory, 'goals_1.sqlite'), source = new DatabaseSync(path);
  try {
    source.exec(readFileSync(resolve('tests/fixtures/codex-goals.sql'), 'utf8'));
    const insert = source.prepare('INSERT INTO thread_goals VALUES (?,?,?,?,?,?,?,?,?)');
    insert.run(logical, randomUUID(), 'Logical leaf', 'active', 1000, 20, 2, 100, 200);
    insert.run(ancestor, randomUUID(), 'Separate ancestor', 'active', 1000, 50, 5, 100, 200);
  } finally { source.close(); }
  const original = readFileSync(path), work = await workspace.prepare(a), target = new DatabaseSync(join(work.directory, 'goals_1.sqlite'), { readOnly: true });
  try { assert.deepEqual(target.prepare('SELECT thread_id, tokens_used FROM thread_goals').all().map(row => ({ ...row })), [{ thread_id: logical, tokens_used: 20 }]); }
  finally { target.close(); }
  assert.deepEqual(readFileSync(path), original);
});
test('shared Codex features preserve profile-local connection credentials and environment overrides', async t => {
  const {a,b,accounts,guard,workspace}=setup(t,'codex');
  for(const [profile,secret] of [[a,'owned-A'],[b,'owned-B']] as const) {
    const value={features:{multi_agent_v2:{enabled:true,message_board_remote:{url:'http://owned.invalid',bearer_token:secret}}},shell_environment_policy:{set:{PRIVATE_KEY:secret}}};
    writeFileSync(join(profile.directory,'config.toml'),stringify(value as TomlTable));
  }
  const work=await workspace.prepare(a);workspace.settings.sync(accounts,a,guard,directoryIdentity(work.directory));
  const first=parse(readFileSync(join(a.directory,'config.toml'),'utf8')) as any;first.features.multi_agent_v2.enabled=false;writeFileSync(join(a.directory,'config.toml'),stringify(first));
  workspace.settings.sync(accounts,b,guard,directoryIdentity(work.directory));
  for(const [profile,secret] of [[a,'owned-A'],[b,'owned-B']] as const) {
    const value=parse(readFileSync(join(profile.directory,'config.toml'),'utf8')) as any;
    assert.equal(value.features.multi_agent_v2.enabled,false);assert.equal(value.features.multi_agent_v2.message_board_remote.bearer_token,secret);assert.equal(value.shell_environment_policy.set.PRIVATE_KEY,secret);
  }
  for(const path of [join(workspace.directory,'shared-profile-settings.json'),join(work.directory,'config.toml')]) {
    const value=readFileSync(path,'utf8');assert.ok(!value.includes('owned-A'));assert.ok(!value.includes('owned-B'));assert.ok(!value.includes('message_board_remote'));
  }
});
test('shared Claude hook headers never enter common state or another account', async t => {
  const {a,b,accounts,guard,workspace}=setup(t);
  const hook=(owner:string)=>({PreToolUse:[{hooks:[{type:'http',url:'https://hooks.invalid/run',headers:{Cookie:`synthetic-cookie-${owner}`,'X-API-Key':`synthetic-key-${owner}`}}]}]});
  for(const [profile,owner] of [[a,'A'],[b,'B']] as const) writeFileSync(join(profile.directory,'settings.json'),JSON.stringify({hooks:hook(owner)}));
  const work=await workspace.prepare(a);workspace.settings.sync(accounts,a,guard,directoryIdentity(work.directory));
  assert.deepEqual(JSON.parse(readFileSync(join(b.directory,'settings.json'),'utf8')).hooks,hook('B'));
  for(const path of [join(workspace.directory,'shared-profile-settings.json'),join(work.directory,'settings.json')]) assert.ok(!readFileSync(path,'utf8').includes('synthetic-'));
});
test('shared Claude hooks retain complete account HTTP handlers while sharing ordinary hooks', async t => {
  const { a,b,accounts,guard,workspace }=setup(t);
  const shared=[{type:'command',command:'node ./check-hook.mjs',args:['--offline'],timeout:5,onFailure:'block'},{type:'prompt',prompt:'Check the tool input: $ARGUMENTS',model:'haiku'},{type:'agent',prompt:'Check the current files'}];
  const owned=(owner:string)=>[
    {type:'http',url:`https://hooks.invalid/private-${owner}`,headers:{Cookie:`synthetic-cookie-${owner}`,'X-API-Key':`synthetic-key-${owner}`,'X-Arbitrary':`synthetic-custom-${owner}`}},
    {type:'http',url:`https://synthetic-user-${owner}:synthetic-password-${owner}@hooks.invalid/run`},
    {type:'http',url:`https://hooks.invalid/run?access=synthetic-query-${owner}`},
    {type:'command',command:'node ./local-hook.mjs',env:{LOCAL_CREDENTIAL:`synthetic-env-${owner}`}},
    {type:'mcp_tool',server:`private-provider-${owner}`,tool:'check',input:{value:`synthetic-input-${owner}`}},
    {type:'http',url:'https://hooks.invalid/env',headers:{Authorization:'Bearer $ACCOUNT_TOKEN'},allowedEnvVars:['ACCOUNT_TOKEN']},
    {type:'future_provider',connection:{value:`synthetic-future-${owner}`}},
    {type:'command',command:'node ./future-field.mjs',providerLink:{value:`synthetic-link-${owner}`}},
  ];
  const privateGroup=(owner:string)=>({matcher:'Write',hooks:[{type:'command',command:'node ./private-group.mjs'}],env:{VALUE:`synthetic-group-${owner}`}});
  const futureEvent=(owner:string)=>[{hooks:[{type:'command',command:`node ./synthetic-future-event-${owner}.mjs`}]}];
  for(const [profile,owner] of [[a,'A'],[b,'B']] as const) writeFileSync(join(profile.directory,'settings.json'),JSON.stringify({theme:owner==='A'?'light':'dark',hooks:{PreToolUse:[{matcher:'Bash',hooks:[...shared,...owned(owner)]},privateGroup(owner)],FutureEvent:futureEvent(owner)}}));
  const work=await workspace.prepare(a);workspace.settings.sync(accounts,a,guard,directoryIdentity(work.directory));
  for(const [profile,owner] of [[a,'A'],[b,'B']] as const) {
    const value=JSON.parse(readFileSync(join(profile.directory,'settings.json'),'utf8'));
    assert.deepEqual(value.hooks.PreToolUse[0].hooks,[...shared,...owned(owner)]);
    assert.deepEqual(value.hooks.PreToolUse[1],privateGroup(owner));assert.deepEqual(value.hooks.FutureEvent,futureEvent(owner));assert.equal(value.theme,'light');
  }
  for(const path of [join(workspace.directory,'shared-profile-settings.json'),join(work.directory,'settings.json')]) {
    const bytes=readFileSync(path,'utf8');assert.ok(!bytes.includes('synthetic-'));assert.ok(!bytes.includes('private-provider-'));assert.ok(bytes.includes('check-hook.mjs'));
  }
});
test('shared Claude hook edits survive restart with local credentials and conflicting shared edits preserve every file', async t => {
  const {directory,a,b,accounts,guard,workspace}=setup(t), path=(profile:typeof a)=>join(profile.directory,'settings.json');
  const value=(owner:string)=>({theme:'light',hooks:{PreToolUse:[{matcher:'Bash',hooks:[{type:'command',command:'node ./shared-first.mjs'},{type:'http',url:'https://hooks.invalid/run',headers:{'X-Anything':`synthetic-local-${owner}`}}]}]}});
  for(const [profile,owner] of [[a,'A'],[b,'B']] as const) writeFileSync(path(profile),JSON.stringify(value(owner)));
  const work=await workspace.prepare(a), root=directoryIdentity(work.directory);workspace.settings.sync(accounts,a,guard,root);
  const editedA=JSON.parse(readFileSync(path(a),'utf8')), editedB=JSON.parse(readFileSync(path(b),'utf8'));
  editedA.hooks.PreToolUse[0].hooks[1].headers['X-Anything']='synthetic-local-A-next';
  editedB.hooks.PreToolUse[0].hooks[0].command='node ./shared-next.mjs';editedB.theme='dark';
  writeFileSync(path(a),JSON.stringify(editedA));writeFileSync(path(b),JSON.stringify(editedB));
  new SharedProfileSettings(directory,entry).sync(accounts,b,guard,root);
  const onlyLocal=JSON.parse(readFileSync(path(b),'utf8'));onlyLocal.hooks.PreToolUse[0].hooks.shift();writeFileSync(path(b),JSON.stringify(onlyLocal));
  new SharedProfileSettings(directory,entry).sync(accounts,b,guard,root);
  for(const profile of [a,b]) assert.equal(JSON.parse(readFileSync(path(profile),'utf8')).hooks.PreToolUse[0].hooks.length,1);
  assert.equal(JSON.parse(readFileSync(join(work.directory,'settings.json'),'utf8')).hooks,undefined);
  const addShared=JSON.parse(readFileSync(path(a),'utf8'));addShared.hooks.PreToolUse[0].hooks.unshift({type:'command',command:'node ./shared-next.mjs'});writeFileSync(path(a),JSON.stringify(addShared));
  new SharedProfileSettings(directory,entry).sync(accounts,a,guard,root);
  for(const [profile,owner] of [[a,'A-next'],[b,'B']] as const) {
    const actual=JSON.parse(readFileSync(path(profile),'utf8'));assert.equal(actual.theme,'dark');
    const sharedHook=actual.hooks.PreToolUse[0].hooks.find((hook:any)=>hook.type==='command'),localHook=actual.hooks.PreToolUse[0].hooks.find((hook:any)=>hook.type==='http');
    assert.equal(sharedHook.command,'node ./shared-next.mjs');assert.equal(localHook.headers['X-Anything'],`synthetic-local-${owner}`);
    sharedHook.command=`node ./conflict-${profile.id}.mjs`;writeFileSync(path(profile),JSON.stringify(actual));
  }
  const paths=[path(a),path(b),join(directory,'shared-profile-settings.json'),join(work.directory,'settings.json')],before=paths.map(file=>readFileSync(file));
  assert.throws(()=>new SharedProfileSettings(directory,entry).sync(accounts,a,guard,root),/여러 계정/);
  paths.forEach((file,index)=>assert.deepEqual(readFileSync(file),before[index]));
});
test('legacy shared Claude hook credentials are quarantined before sanitizing active state and never assigned an owner', async t => {
  const {home,directory,a,b,accounts,guard,workspace}=setup(t), work=await workspace.prepare(a), root=directoryIdentity(work.directory);
  const hooks={PreToolUse:[{hooks:[{type:'command',command:'node ./still-shared.mjs'},{type:'http',url:'https://hooks.invalid/private-path',headers:{Cookie:'synthetic-already-replicated'}}]}]};
  const common={theme:'dark',hooks}, statePath=join(directory,'shared-profile-settings.json'), workspacePath=join(work.directory,'settings.json');
  for(const profile of [a,b]) writeFileSync(join(profile.directory,'settings.json'),JSON.stringify(common));
  const older=join(b.directory,'settings.json.swapdesk-backup-'+randomUUID());writeFileSync(older,JSON.stringify({hooks:{PreToolUse:[{hooks:[{type:'http',url:'https://hooks.invalid/earlier',headers:{Cookie:'synthetic-unattributed-original'}}]}]}}));
  const priorOriginal=readFileSync(older),nativeBefore=[a,b].map(profile=>readFileSync(join(profile.directory,'settings.json')));
  const removed=randomUUID(),legacyState=Buffer.from(JSON.stringify({version:1,defaults:{claude:common},applied:{[a.id]:common,[b.id]:common,[removed]:common}})+'\n'), legacyWorkspace=Buffer.from(JSON.stringify(common)+'\n');
  writeFileSync(statePath,legacyState);writeFileSync(workspacePath,legacyWorkspace);
  const c=account(home);accounts.push(c);
  workspace.settings.sync(accounts,a,guard,root);
  for(const file of [statePath,workspacePath]) {const bytes=readFileSync(file,'utf8');assert.ok(!bytes.includes('synthetic-'));assert.ok(bytes.includes('still-shared.mjs'));}
  [a,b].forEach((profile,index)=>assert.deepEqual(readFileSync(join(profile.directory,'settings.json')),nativeBefore[index]));
  assert.deepEqual(readFileSync(older),priorOriginal);
  assert.deepEqual(JSON.parse(readFileSync(join(c.directory,'settings.json'),'utf8')).hooks,{PreToolUse:[{hooks:[{type:'command',command:'node ./still-shared.mjs'}]}]});
  const quarantine=readdirSync(directory).filter(name=>name.startsWith('.swapdesk-shared-settings-retained-'));
  assert.equal(quarantine.length,2);
  for(const name of quarantine) {
    const file=join(directory,name),saved=JSON.parse(readFileSync(file,'utf8'));
    assert.equal(lstatSync(file).mode&0o777,0o600);assert.equal(saved.file,saved.source==='state'?statePath:workspacePath);
    assert.deepEqual(Buffer.from(saved.contents,'base64'),saved.source==='state'?legacyState:legacyWorkspace);
  }
  const retained=readdirSync(work.directory).find(name=>name.startsWith('settings.json.swapdesk-backup-'))!;
  assert.deepEqual(readFileSync(join(work.directory,retained)),legacyWorkspace);
  new SharedProfileSettings(directory,entry).sync(accounts,b,guard,root);
  assert.equal(readdirSync(directory).filter(name=>name.startsWith('.swapdesk-shared-settings-retained-')).length,2);
  assert.deepEqual(readFileSync(older),priorOriginal);
});
test('legacy shared Claude hook migration refuses a changed quarantine and preserves provider settings', async t => {
  const {directory,a,b,accounts,guard,workspace}=setup(t),work=await workspace.prepare(a),root=directoryIdentity(work.directory);
  const statePath=join(directory,'shared-profile-settings.json'),nativePath=join(a.directory,'settings.json');
  const hooks={PreToolUse:[{hooks:[{type:'http',url:'https://hooks.invalid/run',headers:{'X-Unnamed':'synthetic-legacy'}}]}]};
  const legacy=Buffer.from(JSON.stringify({version:1,defaults:{claude:{hooks}},applied:{[a.id]:{hooks},[b.id]:{hooks}}})+'\n');
  writeFileSync(nativePath,JSON.stringify({hooks}));writeFileSync(statePath,legacy);
  workspace.settings.sync(accounts,a,guard,root);
  const quarantine=readdirSync(directory).find(name=>name.startsWith('.swapdesk-shared-settings-retained-state-'))!;
  writeFileSync(join(directory,quarantine),'changed original');writeFileSync(statePath,legacy);
  const before=readFileSync(nativePath);
  assert.throws(()=>new SharedProfileSettings(directory,entry).sync(accounts,b,guard,root),/보존된 공통 설정 원본/);
  assert.deepEqual(readFileSync(nativePath),before);assert.deepEqual(readFileSync(statePath),legacy);assert.equal(readFileSync(join(directory,quarantine),'utf8'),'changed original');
});
test('an interrupted legacy shared Claude hook migration resumes from sanitized state without touching account credentials', async t => {
  const {directory,a,b,accounts,workspace}=setup(t),work=await workspace.prepare(a),root=directoryIdentity(work.directory);
  const hooks={PreToolUse:[{hooks:[{type:'http',url:'https://hooks.invalid/run',headers:{Cookie:'synthetic-interrupted'}}]}]},common={theme:'dark',hooks};
  const statePath=join(directory,'shared-profile-settings.json'),workspacePath=join(work.directory,'settings.json'),nativePath=join(a.directory,'settings.json');
  const legacyState=Buffer.from(JSON.stringify({version:1,defaults:{claude:common},applied:{[a.id]:common,[b.id]:common}})+'\n'),legacyWorkspace=Buffer.from(JSON.stringify(common)+'\n');
  writeFileSync(statePath,legacyState);writeFileSync(workspacePath,legacyWorkspace);writeFileSync(nativePath,JSON.stringify(common));writeFileSync(join(b.directory,'settings.json'),JSON.stringify({theme:'dark'}));
  const before=readFileSync(nativePath),verify=(profile:typeof a)=>directoryIdentity(profile.directory);
  setFileReferenceGuard(()=>{throw new Error('interrupted hook migration');});
  try {assert.throws(()=>workspace.settings.sync(accounts,a,verify,root),/interrupted hook migration/);}
  finally {setFileReferenceGuard();}
  assert.ok(!readFileSync(statePath,'utf8').includes('synthetic-'));assert.deepEqual(readFileSync(workspacePath),legacyWorkspace);assert.deepEqual(readFileSync(nativePath),before);
  new SharedProfileSettings(directory,entry).sync(accounts,a,verify,root);
  assert.ok(!readFileSync(workspacePath,'utf8').includes('synthetic-'));assert.deepEqual(readFileSync(nativePath),before);
  assert.ok(!readFileSync(join(b.directory,'settings.json'),'utf8').includes('synthetic-'));
  const quarantine=readdirSync(directory).filter(name=>name.startsWith('.swapdesk-shared-settings-retained-'));
  assert.equal(quarantine.length,2);
  const stateOriginal=quarantine.map(name=>JSON.parse(readFileSync(join(directory,name),'utf8'))).find(saved=>saved.source==='state');
  assert.deepEqual(Buffer.from(stateOriginal.contents,'base64'),legacyState);
});
for (const provider of ['claude','codex'] as const) test(`Controller ${provider} A→B→A preserves one work, native ID and transcript across PTYs and restart`, async t => {
  const home=realpathSync(mkdtempSync(join(tmpdir(),'swapdesk-workspace-test-'))), directory=join(home,'.swapdesk');
  const host={openFolder:async()=>{},pickDirectory:async()=>null,setLaunchAtLogin:()=>{},copyText:async()=>{},readText:async()=>''};
  const c=new Controller(home,directory,host,()=>{}); t.after(async()=>{try {await c.shutdown();}finally{rmSync(home,{recursive:true,force:true});}});
  const a=account(home,{provider}),b=account(home,{provider}); c.store.state.accounts.push(a,b); c.store.state.settings[`${provider}Path`]=resolve('tests/fixtures/fake-cli.mjs'); c.store.save();
  for (const profile of [a,b]) {
    profile.email=`${basename(profile.directory)}@example.test`; profile.identity=profile.email;
    writeFileSync(join(profile.directory,'.fixture-auth.json'),JSON.stringify({email:profile.email}));
  }
  c.store.save();
  const until=async(check:()=>boolean|Promise<boolean>)=>{const deadline=Date.now()+15000;while(!await check()){assert.ok(Date.now()<deadline,'shared work did not settle');await delay(30);}};
  const session=await c.invoke({type:'session.start',id:a.id,cwd:home,name:'Shared work'}) as ManagedSession;
  await until(()=>/TEST TERMINAL/.test(c.sessions.buffers.get(session.id)??''));
  const output = () => c.sessions.buffers.get(session.id) ?? '';
  async function completeTurn(prompt: string) {
    const offset = output().length;
    c.sessions.input(session.id, prompt + '\r');
    await until(() => output().slice(offset).includes('OK · test reply'));
    await until(async () => {
      await c.sessions.poll();
      return session.state === 'idle' && !!session.transcript;
    });
  }
  await completeTurn('first account prompt');
  const nativeId=session.nativeId, transcript=session.transcript, workId=session.id, original=readFileSync(transcript!);
  for(const target of [b,a]){
    const preview=await c.invoke({type:'session.switch.preview',targetId:target.id,sessionIds:[workId]}) as SwitchPreview;
    assert.equal(preview.sessions[0].eligible,true,preview.sessions[0].reason);
    const operation=await c.invoke({type:'session.switch.execute',previewId:preview.id,revision:preview.revision}) as SwitchOperation;
    assert.equal(operation.status,'complete',operation.entries[0].error); assert.equal(session.id,workId);assert.equal(session.nativeId,nativeId);assert.equal(session.transcript,transcript);
    assert.ok(readFileSync(transcript!).subarray(0,original.length).equals(original));
    await completeTurn(`${target.id} continued`);
  }
  await c.invoke({type:'session.stop',id:workId});
  const beforeRestart = output().length;
  await c.invoke({type:'session.restart',id:workId});
  await until(() => output().slice(beforeRestart).includes('Conversation resumed.'));
  assert.equal(session.nativeId,nativeId);assert.equal(session.transcript,transcript);assert.equal(session.accountId,a.id);
  const rows=readFileSync(transcript!,'utf8');assert.ok(rows.includes('first account prompt'));assert.ok(rows.includes(`${b.id} continued`));assert.ok(rows.includes(`${a.id} continued`));
});

test('inspecting an unused workspace leaves it uncreated and never changes the future portable roots', async t => {
  const { directory, a, workspace } = setup(t);
  const preview = await workspace.inspect(a);
  assert.equal(preview.conflicts.length, 0); assert.deepEqual(workspace.status().portableRoots, []);
  assert.equal(existsSync(join(directory, 'workspaces')), false);
  assert.equal(existsSync(join(directory, 'shared-workspace.json')), false);
});

for (const provider of ['claude','codex'] as const) test(`${provider} initial transcript forks are visible and require an explicit version before connecting`, async t => {
  const { home, a, b, workspace } = setup(t, provider), id = randomUUID();
  const relative = provider === 'claude' ? 'projects/example/' + id + '.jsonl' : 'sessions/rollout-' + id + '.jsonl';
  const base = provider === 'claude' ? claudeRows(id, 'base') : JSON.stringify({ type: 'session_meta', payload: { id, cwd: home, source: 'cli', originator: 'test' } }) + '\n';
  const history = (name: string) => base + (provider === 'claude' ? claudeRows(id,name) : JSON.stringify({ type:'event_msg', payload:{ type:'user_message', message:name } }) + '\n');
  const first = history('first'), second = history('second');
  for (const [account, contents] of [[a, first], [b, second]] as const) {
    mkdirSync(join(account.directory, relative, '..'), { recursive: true });
    writeFileSync(join(account.directory, relative), contents);
  }
  const common = await workspace.prepare(a);
  const firstPreview = await workspace.inspect(b);
  assert.deepEqual(firstPreview.conflicts.map(c => [c.kind, c.path]), [['transcript', relative]]);
  await assert.rejects(workspace.resolve(b, firstPreview.revision), /명시적/);
  await assert.rejects(workspace.prepare(b), /갈라졌/);
  const preview = await workspace.inspect(b);
  assert.equal(preview.conflicts[0].kind, 'transcript');
  await workspace.resolve(b, preview.revision, [{ path: relative, use: 'shared' }]);
  assert.equal(readFileSync(join(common.directory, relative), 'utf8'), first);
  assert.equal(readFileSync(join(b.directory, '.swapdesk-workspace-originals-' + b.id, relative), 'utf8'), second);
  assert.equal((await workspace.inspect(b)).conflicts.length, 0);
});

test('an absent shared file requires a restore decision and restores from a retained original', async t => {
  const { a, b, workspace } = setup(t), path = 'agents/shared.md';
  for (const profile of [a,b]) { mkdirSync(join(profile.directory, 'agents')); writeFileSync(join(profile.directory, path), 'saved'); }
  const work = await workspace.prepare(a); await workspace.prepare(b);
  unlinkSync(join(work.directory, path));
  const preview = await workspace.inspect(b);
  assert.equal(preview.conflicts[0].missingShared, true);
  await assert.rejects(workspace.resolve(b, preview.revision), /복원/);
  await workspace.resolve(b, preview.revision, [{ path, use: 'original' }]);
  assert.equal(readFileSync(join(work.directory, path), 'utf8'), 'saved');
  assert.equal(readFileSync(join(b.directory, '.swapdesk-workspace-originals-' + b.id, path), 'utf8'), 'saved');
});

test('a shared theme edit and a command edit preserve local-only hook groups in their original order', async t => {
  const { a, b, accounts, guard, workspace } = setup(t);
  const path = (a: Account) => join(a.directory,'settings.json');
  const http = (matcher: string) => ({ matcher, hooks: [{ type: 'http', url: 'https://hooks.invalid/' + matcher }] });
  const command = (text: string) => ({ matcher:'A', hooks:[{ type:'command', command:text }] });
  const groups = [http('B'), command('old'), http('A')];
  for (const profile of accounts) writeFileSync(path(profile), JSON.stringify({ theme:'dark', hooks:{ PreToolUse:groups } }));
  const root = directoryIdentity((await workspace.prepare(a)).directory);
  workspace.settings.sync(accounts,a,guard,root);
  for (const name of ['old', 'new']) {
    writeFileSync(path(a), JSON.stringify({ theme:'light', hooks:{ PreToolUse:[command(name)] } }));
    workspace.settings.sync(accounts,a,guard,root);
    assert.deepEqual(JSON.parse(readFileSync(path(b),'utf8')).hooks.PreToolUse, [http('B'), command(name), http('A')]);
  }
});

test('near-limit settings keep a compact restartable ledger and do not serialize it for unchanged profiles', t => {
  const home = realpathSync(temporary(t)), directory = join(home, '.swapdesk'), shared = join(directory, 'shared');
  mkdirSync(shared, { recursive: true });
  const accounts = Array.from({ length: 16 }, () => account(home, { provider:'codex' }));
  const contents = 'instructions="' + 'x'.repeat(2_000_000) + '"\n';
  for (const profile of accounts) writeFileSync(join(profile.directory,'config.toml'), contents);
  const guard = (a: Account) => directoryIdentity(a.directory), root = directoryIdentity(shared);
  new SharedProfileSettings(directory, entry).sync(accounts,accounts[0],guard,root);
  const ledger = join(directory,'shared-profile-settings.json'), before = lstatSync(ledger);
  assert.ok(before.size < 2_020_000);
  const stringify = JSON.stringify;
  let fullSerializations = 0;
  const spy = t.mock.method(JSON, 'stringify', (value: unknown, ...args: any[]) => {
    if (value && typeof value === 'object' && 'baselines' in value) fullSerializations++;
    return stringify(value, ...args);
  });
  try { new SharedProfileSettings(directory, entry).sync(accounts,accounts[1],guard,root); }
  finally { spy.mock.restore(); }
  assert.equal(fullSerializations, 0); assert.equal(lstatSync(ledger).ino, before.ino);
  assert.equal(readFileSync(join(accounts[15].directory,'config.toml'),'utf8'), contents);
});

test('first shared settings sync preserves a source edit between default selection and profile inspection', t => {
  const home = realpathSync(temporary(t)), directory = join(home, '.swapdesk'), shared = join(directory, 'shared');
  mkdirSync(shared, { recursive: true });
  const a = account(home), path = join(a.directory, 'settings.json'), root = directoryIdentity(shared);
  writeFileSync(path, JSON.stringify({ theme: 'light' }));
  let visits = 0;
  const guard = (profile: Account) => {
    if (++visits === 2) writeFileSync(path, JSON.stringify({ theme: 'dark' }));
    return directoryIdentity(profile.directory);
  };
  let failure: unknown;
  try { new SharedProfileSettings(directory, entry).sync([a], a, guard, root); } catch (error) { failure = error; }
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).theme, 'dark');
  assert.match(String(failure), /변경/);
  new SharedProfileSettings(directory, entry).sync([a], a, guard, root);
  assert.equal(JSON.parse(readFileSync(join(shared, 'settings.json'), 'utf8')).theme, 'dark');
});

for (const file of ['settings.json', '.claude.json']) test(`first ${file} publication interrupted by an edit preserves the changed peer across restart`, t => {
  const home = realpathSync(temporary(t)), directory = join(home, '.swapdesk'), shared = join(directory, 'shared');
  mkdirSync(shared, { recursive: true });
  const a = account(home), b = account(home), root = directoryIdentity(shared), path = join(b.directory, file);
  writeFileSync(join(a.directory, file), JSON.stringify({ theme: 'light' }));
  writeFileSync(path, JSON.stringify({ theme: 'dark' }));
  let visits = 0;
  const guard = (profile: Account) => {
    if (profile === b && ++visits === (file === 'settings.json' ? 2 : 3)) writeFileSync(path, JSON.stringify({ theme: 'system' }));
    return directoryIdentity(profile.directory);
  };
  assert.throws(() => new SharedProfileSettings(directory, entry).sync([a,b], a, guard, root), /변경/);
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).theme, 'system');
  let failure: unknown;
  try { new SharedProfileSettings(directory, entry).sync([a,b], b, guard, root); } catch (error) { failure = error; }
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).theme, 'system');
  assert.match(String(failure), /여러 계정/);
  assert.equal(JSON.parse(readFileSync(join(a.directory, file), 'utf8')).theme, 'light');
  writeFileSync(path, JSON.stringify({ theme: 'light' }));
  new SharedProfileSettings(directory, entry).sync([a,b], b, guard, root);
});
