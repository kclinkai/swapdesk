import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, appendFileSync, realpathSync, lstatSync, readdirSync, renameSync, symlinkSync, readlinkSync, mkdtempSync, rmSync, unlinkSync, linkSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, basename, dirname } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { SharedWorkspace } from '../electron/shared-workspace';
import type { StateFileWriter } from '../electron/state-file';
import { workspaceFolders } from '../electron/shared-workspace-files';
import { CliSettings } from '../electron/cli-settings';
import { Controller } from '../electron/controller';
import { account, temporary, profileGuard } from './helpers';
import { directoryIdentity, prepareFilePublication, publicationBinary, readFileReference, readFileSnapshot, rebindLegacyProfilePublications, setFileReferenceGuard } from '../electron/file-publication';
import { spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import type { Account, ManagedSession, SwitchPreview, SwitchOperation } from '../shared/types';
import { DatabaseSync } from 'node:sqlite';
import { parse, stringify, type TomlTable } from 'smol-toml';
import { writeConversationRecord, assertConversationJobs, setConversationMutationGuard } from '../electron/conversation-job-records';
import { mergeWorkspaceFolder, inspectWorkspaceFolder } from '../electron/shared-workspace-files';
import { SharedProfileSettings } from '../electron/shared-profile-settings';
import { Store } from '../electron/store';
import { TerminalIntegration } from '../electron/terminal-integration';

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
test('a missing workspace folder is named with what to do, and works again once it is back', async t => {
  const { workspace, home, a, b } = setup(t), { directory } = await workspace.prepare(a);
  renameSync(directory, join(home, 'trash'));
  await assert.rejects(workspace.prepare(b), { message: `공통 작업 공간의 폴더를 찾을 수 없습니다. 백업에서 다음 위치에 복원한 뒤 다시 시도하세요: ${directory}` });
  renameSync(join(home, 'trash'), directory); await workspace.prepare(b);
});
test('an account joins shared conversations that another tool moved to a disk that is not connected, unless it has the same ones', async t => {
  const { workspace, home, a, b, accounts } = setup(t), work = await workspace.prepare(a), shared = join(work.directory, 'projects/-example'), missing = '/Volumes/swapdesk-test-disk';
  const [file, folder, agents, own] = Array.from({ length: 4 }, () => randomUUID());
  const conversation = (root: string, id: string, project = '-example') => {
    const path = join(root, 'projects', project, `${id}.jsonl`); mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, JSON.stringify({ type: 'user', sessionId: id, cwd: home, uuid: randomUUID(), message: { role: 'user', content: id } }) + '\n'); return path;
  };
  conversation(work.directory, folder); conversation(work.directory, agents); mkdirSync(join(shared, agents));
  const links = [[`${file}.jsonl`], [folder], [agents, 'subagents']].map(parts => { const path = join(shared, ...parts); symlinkSync(join(missing, basename(path)), path); return path; });
  const kept = () => assert.deepEqual(links.map(path => readlinkSync(path)), links.map(path => join(missing, basename(path))));
  conversation(b.directory, own, '-own');
  await workspace.prepare(b); assert.deepEqual((await workspace.inspect(b)).conflicts, []);
  assert.equal(realpathSync(join(b.directory, 'projects')), join(work.directory, 'projects')); assert.match(readFileSync(join(work.directory, 'projects/-own', `${own}.jsonl`), 'utf8'), new RegExp(own)); kept();
  for (const [id, path] of [[file, `-moved/${file}.jsonl`], [folder, `-example/${folder}/tool-results/1.txt`], [agents, `-example/${agents}/subagents/agent-1.jsonl`]]) {
    const c = account(home, { provider: 'claude' }), original = join(c.directory, 'projects', path); accounts.push(c);
    mkdirSync(join(original, '..'), { recursive: true }); if (id === file) conversation(c.directory, id, '-moved'); else writeFileSync(original, 'only copy');
    const before = readFileSync(original, 'utf8');
    await assert.rejects(workspace.prepare(c), /별도 연결이 있습니다/); await assert.rejects(workspace.inspect(c), /별도 연결이 있습니다/);
    assert.equal(readFileSync(original, 'utf8'), before); kept();
  }
});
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

test('the app and terminal commands that connect accounts at the same time take turns, and closing the app ends its wait', async t => {
  const { home, directory, a, b, guard, workspace } = setup(t), others = Array.from({ length: 3 }, () => new SharedWorkspace(home, directory, entry, guard));
  t.after(() => Promise.all(others.map(other => other.close())));
  for (const item of [a, b]) { mkdirSync(join(item.directory, 'projects/-p'), { recursive: true }); writeFileSync(join(item.directory, 'projects/-p', item.id), item.id); }
  const work = await Promise.all([workspace, ...others].flatMap(item => [item.prepare(a), item.prepare(b)]));
  const shared = join(directory, 'workspaces/claude');
  assert.deepEqual(new Set(work.map(item => item.directory)), new Set([shared]));
  assert.deepEqual(readdirSync(join(shared, 'projects/-p')).sort(), [a.id, b.id].sort());
  const c = account(home), late = new SharedWorkspace(home, directory, entry, profileGuard(home, directory, () => [a, b, c])), { writer } = late as unknown as { writer: StateFileWriter };
  await writer.inTurn(async () => {
    const waiting = assert.rejects(late.prepare(c), /준비를 취소했습니다/);
    await delay(50); await late.close(); await waiting;
  });
  assert.equal(lstatSync(join(c.directory, 'projects'), { throwIfNoEntry: false }), undefined);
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
  const original = join(b.directory, `.swapdesk-workspace-originals-${b.id}`, 'agents/review.md');
  assert.equal(readFileSync(original, 'utf8'), b.id);
  writeFileSync(join(work.directory, 'agents/next.md'), 'edited later'); renameSync(join(work.directory, 'agents/next.md'), join(work.directory, 'agents/review.md'));
  assert.deepEqual((await workspace.inspect(b)).conflicts, [], 'editing the chosen file keeps the choice');
  writeFileSync(original, 'another original');
  const again = await workspace.inspect(b);
  assert.deepEqual(again.conflicts.map(item => item.path), ['agents/review.md']);
  await workspace.resolve(b, again.revision, [{ path: 'agents/review.md', use: 'original' }]);
  appendFileSync(join(work.directory, 'agents/review.md'), ' edited');
  assert.deepEqual((await workspace.inspect(b)).conflicts, [], 'editing the restored original keeps the choice');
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
for (const provider of ['claude', 'codex'] as const) test(`${provider} accounts opened in Finder share their work without a file choice`, async t => {
  const { a, b, workspace } = setup(t, provider), folder = provider === 'claude' ? 'projects/-work' : 'agents/team', top = folder.split('/')[0];
  for (const profile of [a, b]) {
    mkdirSync(join(profile.directory, folder), { recursive: true });
    writeFileSync(join(profile.directory, folder, `${profile.id}.md`), profile.id);
    for (const place of [top, folder]) writeFileSync(join(profile.directory, place, '.DS_Store'), `window ${profile.id}`);
  }
  await workspace.prepare(a); const shared = await workspace.prepare(b);
  for (const profile of [a, b]) assert.equal(readFileSync(join(shared.directory, folder, `${profile.id}.md`), 'utf8'), profile.id);
  const originals = join(b.directory, `.swapdesk-workspace-originals-${b.id}`);
  assert.equal(readFileSync(join(originals, folder, '.DS_Store'), 'utf8'), `window ${b.id}`);
  writeFileSync(join(originals, top, '.DS_Store'), 'reopened in Finder');
  assert.deepEqual((await workspace.inspect(b)).conflicts, []);
  await workspace.prepare(b);
});
test('an account whose folder cannot be shared does not fail another account prepared at the same time', async t => {
  const { a, b, workspace } = setup(t), outside = realpathSync(temporary(t));
  symlinkSync(outside, join(a.directory, 'projects'));
  const [first, second] = await Promise.allSettled([workspace.prepare(a), workspace.prepare(b)]);
  assert.match(String(first.status === 'rejected' && first.reason), /projects/);
  assert.equal(second.status, 'fulfilled', String(second.status === 'rejected' && second.reason));
  assert.equal(realpathSync(join(b.directory, 'projects')), join(workspace.access(b).directory, 'projects'));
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

for (const provider of ['claude', 'codex'] as const) test(`a ${provider} conversation continues in a terminal while another account has a conflict or no folder`, async t => {
  const { workspace, home, directory, a, b, accounts, guard } = setup(t, provider), c = account(home, { provider, name: 'Third' }), id = randomUUID(); accounts.push(c);
  const folder = provider === 'claude' ? 'commands' : 'rules', store = new Store(directory);
  store.state.accounts = accounts; store.state.active[provider] = a.id; store.state.settings.language = 'ko'; store.state.settings[`${provider}Path`] = resolve('tests/fixtures/fake-cli.mjs');
  for (const profile of accounts) {
    profile.email = profile.identity = `${basename(profile.directory)}@example.test`; guard(profile);
    writeFileSync(join(profile.directory, '.fixture-auth.json'), JSON.stringify({ email: profile.email }));
  }
  store.save();
  const own = (profile: Account, conversation: string) => {
    const path = join(profile.directory, provider === 'claude' ? 'projects/-p' : 'sessions', `${provider === 'claude' ? '' : 'rollout-2026-09-27T00-00-00-'}${conversation}.jsonl`);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, provider === 'claude' ? claudeRows(conversation, 'first') : JSON.stringify({ type: 'session_meta', payload: { id: conversation, cwd: home, source: 'cli', originator: 'test' } }) + '\n');
  };
  own(a, id); const { directory: shared } = await workspace.prepare(a);
  const terminal = new TerminalIntegration(home, directory, process.execPath, entry); await terminal.install('zsh', {});
  const resume = () => spawnSync(join(terminal.bin, provider), provider === 'claude' ? ['--resume', id] : ['resume', id], { cwd: home, encoding: 'utf8', input: '', timeout: 30000, env: { HOME: home, PATH: `${dirname(process.execPath)}:/usr/bin:/bin` } });
  const resumed = (state: string) => { const { status, stdout, stderr } = resume(); assert.equal(status, 0, `${state}: ${stderr}`); assert.match(stdout, /Conversation resumed/); };
  resumed('no conflict');
  for (const root of [shared, b.directory]) { mkdirSync(join(root, folder), { recursive: true }); writeFileSync(join(root, folder, 'mine.md'), root); }
  await assert.rejects(workspace.prepare(b), /내용이 다릅니다/); resumed('conflict');
  renameSync(b.directory, `${b.directory}-away`); resumed('missing folder'); renameSync(`${b.directory}-away`, b.directory);
  // This one can hold a newer copy, and nobody has compared it yet.
  own(c, id); renameSync(c.directory, `${c.directory}-away`);
  const { status, stderr } = resume(); assert.equal(status, 1); assert.match(stderr, /Third 계정의 대화 폴더를 확인할 수 없어/);
  await terminal.shutdown();
});

for (const provider of ['claude', 'codex'] as const) test(`a switch to a ${provider} account finishes its interrupted first connection`, async t => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'swapdesk-workspace-test-'))), directory = join(home, '.swapdesk');
  const c = new Controller(home, directory, { openFolder: async () => {}, pickDirectory: async () => null, setLaunchAtLogin: () => {}, copyText: async () => {}, readText: async () => '' }, () => {});
  t.after(async () => { try { await c.shutdown(); } finally { rmSync(home, { recursive: true, force: true }); } });
  const [first, second, third] = Array.from({ length: 3 }, () => account(home, { provider }));
  c.store.state.settings[`${provider}Path`] = resolve('tests/fixtures/fake-cli.mjs');
  for (const profile of [first, second, third]) {
    profile.email = profile.identity = `${basename(profile.directory)}@example.test`;
    writeFileSync(join(profile.directory, '.fixture-auth.json'), JSON.stringify({ email: profile.email }));
    c.store.state.accounts.push(profile);
  }
  c.store.save();
  const until = async (check: () => boolean) => { const deadline = Date.now() + 15000; while (!check()) { assert.ok(Date.now() < deadline, 'work did not settle'); await delay(30); await c.sessions.poll(); } };
  const session = await c.invoke({ type: 'session.start', id: first.id, cwd: home, name: 'Work' }) as ManagedSession, { id } = session;
  await until(() => /TEST TERMINAL/.test(c.sessions.buffers.get(id) ?? ''));
  c.sessions.input(id, 'first prompt\r');
  await until(() => c.sessions.buffers.get(id)!.includes('OK · test reply')); await until(() => session.state === 'idle' && !!session.transcript);
  const preview = (target: Account) => c.invoke({ type: 'session.switch.preview', targetId: target.id, sessionIds: [id] }) as Promise<SwitchPreview>;
  const execute = ({ id: previewId, revision }: SwitchPreview) => c.invoke({ type: 'session.switch.execute', previewId, revision }) as Promise<SwitchOperation>;
  const writer = c.workspace['writer'], write = writer.write.bind(writer);
  const interrupted = async (target: Account) => {
    const shown = await preview(target), { accountId } = session; let writes = 0;
    writer.write = (...args) => { if (++writes === 2) throw new Error('interrupted connection'); write(...args); };
    try { await assert.rejects(execute(shown), /interrupted connection/); } finally { writer.write = write; }
    assert.throws(() => c.workspace.access(target), /완료하지 못했습니다/); assert.equal(session.accountId, accountId);
    return shown;
  };
  const moved = async (target: Account, shown: SwitchPreview) => {
    assert.equal(shown.sessions[0].reason, undefined);
    const operation = await execute(shown); assert.equal(operation.status, 'complete', operation.entries[0].error);
    assert.equal(session.accountId, target.id); assert.ok(c.workspace.available(target));
  };
  await moved(second, await interrupted(second));
  await interrupted(third); await moved(third, await preview(third));
});

test('starting work records which marketplaces were removed because an earlier version copied their credential', async t => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'swapdesk-workspace-test-'))), directory = join(home, '.swapdesk');
  const c = new Controller(home, directory, { openFolder: async () => {}, pickDirectory: async () => null, setLaunchAtLogin: () => {}, copyText: async () => {}, readText: async () => '' }, () => {});
  t.after(async () => { try { await c.shutdown(); } finally { rmSync(home, { recursive: true, force: true }); } });
  const a = account(home), b = account(home), settings = { theme: 'dark', extraKnownMarketplaces: { team: keyed } };
  c.store.state.accounts.push(a, b); c.store.state.settings.claudePath = resolve('tests/fixtures/fake-cli.mjs');
  for (const profile of [a, b]) {
    profile.email = profile.identity = `${basename(profile.directory)}@example.test`;
    writeFileSync(join(profile.directory, '.fixture-auth.json'), JSON.stringify({ email: profile.email }));
  }
  c.store.save();
  writeFileSync(join(a.directory, 'settings.json'), JSON.stringify(settings));
  prepareFilePublication(b.directory, join(b.directory, 'settings.json'), Buffer.from(JSON.stringify(settings)), null, [], entry, 'config').publish();
  writeFileSync(join(directory, 'shared-profile-settings.json'), JSON.stringify({ version: 1, defaults: { claude: settings }, applied: {} }), { mode: 0o600 });
  for (const profile of [b, a, b]) await c.invoke({ type: 'session.start', id: profile.id, cwd: home, name: 'Work' });
  assert.equal(JSON.parse(readFileSync(join(b.directory, 'settings.json'), 'utf8')).extraKnownMarketplaces, undefined);
  assert.deepEqual(JSON.parse(readFileSync(join(a.directory, 'settings.json'), 'utf8')).extraKnownMarketplaces, { team: keyed });
  const records = c.store.state.activities.filter(activity => activity.title.includes('마켓플레이스'));
  assert.deepEqual(records.map(({ accountId, detail }) => ({ accountId, detail })), [{ accountId: b.id, detail: 'team' }]);
  assert.ok(!readFileSync(join(directory, 'state.json'), 'utf8').includes('synthetic-'));
});

test('inspecting an unused workspace leaves it uncreated and never changes the future portable roots', async t => {
  const { directory, a, workspace } = setup(t);
  const preview = await workspace.inspect(a);
  assert.equal(preview.conflicts.length, 0); assert.deepEqual(workspace.status().portableRoots, []);
  assert.equal(existsSync(join(directory, 'workspaces')), false);
  assert.equal(existsSync(join(directory, 'shared-workspace.json')), false);
});

for (const provider of ['claude','codex'] as const) for (const use of ['shared', 'original'] as const) test(`${provider} initial transcript forks are visible and require an explicit version before connecting with the ${use} one`, async t => {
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
  assert.deepEqual([preview.conflicts[0].copies?.shared?.request, preview.conflicts[0].copies?.original.request], ['first', 'second']);
  await workspace.resolve(b, preview.revision, [{ path: relative, use }]);
  assert.equal(readFileSync(join(common.directory, relative), 'utf8'), use === 'shared' ? first : second);
  assert.equal(readFileSync(join(preview.originals!, relative), 'utf8'), second);
  const folder = join(common.directory, relative, '..'), preserved = readdirSync(folder).filter(name => name.startsWith('.swapdesk-preserved-'));
  assert.deepEqual(preserved.map(name => readFileSync(join(folder, name), 'utf8')), use === 'shared' ? [] : [first]);
  assert.equal((await workspace.inspect(b)).conflicts.length, 0);
  const current = join(common.directory, relative), row = history('continued').slice(base.length);
  appendFileSync(current, row);
  assert.deepEqual((await workspace.inspect(b)).conflicts, [], 'continuing the chosen conversation keeps the choice');
  // Another file in its place, or none, needs a new decision.
  writeFileSync(current + '.next', history('replaced')); renameSync(current + '.next', current);
  assert.deepEqual((await workspace.inspect(b)).conflicts.map(item => item.path), [relative]);
  unlinkSync(current);
  assert.deepEqual((await workspace.inspect(b)).conflicts.map(item => item.missingShared), [true]);
  assert.equal(readFileSync(join(preview.originals!, relative), 'utf8'), second);
});

test('an absent shared file requires a restore decision and restores from a retained original', async t => {
  const { a, b, workspace } = setup(t), path = 'agents/shared.md';
  for (const profile of [a,b]) { mkdirSync(join(profile.directory, 'agents')); writeFileSync(join(profile.directory, path), 'saved'); }
  const work = await workspace.prepare(a); await workspace.prepare(b);
  unlinkSync(join(work.directory, path));
  const preview = await workspace.inspect(b);
  assert.equal(preview.conflicts[0].missingShared, true); assert.deepEqual(Object.keys(preview.conflicts[0].copies!), ['original']);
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

function separateLaunches(t: Parameters<typeof temporary>[0], provider: 'claude' | 'codex') {
  const { directory, a, b } = setup(t, provider), shared = join(directory, 'shared'); mkdirSync(shared);
  const root = directoryIdentity(shared), ledger = join(directory, 'shared-profile-settings.json');
  const path = (x: Account) => join(x.directory, provider === 'claude' ? 'settings.json' : 'config.toml');
  // A terminal command only synchronizes its own account.
  const launch = (x: Account) => new SharedProfileSettings(directory, entry).sync([x], x, y => directoryIdentity(y.directory), root);
  return { a, b, ledger, shared, launch, write: (x: Account, contents: string) => writeFileSync(path(x), contents), read: (x: Account) => readFileSync(path(x), 'utf8') };
}
for (const start of ['key added later', 'different key order'] as const) test(`one account's Codex edits reach an untouched account after ${start}`, t => {
  const { a, b, launch, write, read } = separateLaunches(t, 'codex');
  if (start === 'key added later') { write(a, '[tui]\nnotifications = true\n'); launch(a); launch(b); }
  else write(b, '[tui]\ntheme = "one"\nnotifications = true\n');
  for (const theme of ['one', 'two', 'three']) {
    write(a, `[tui]\nnotifications = true\ntheme = "${theme}"\n`);
    launch(a); launch(b); launch(b);
    assert.deepEqual({ ...parse(read(b)).tui as object }, { notifications: true, theme });
  }
});
test('one account\'s Claude marketplace edits reach an account that keeps its own marketplace header', t => {
  const { a, b, launch, write, read } = separateLaunches(t, 'claude');
  const settings = (token: string, repo?: string) => JSON.stringify({ extraKnownMarketplaces: {
    team: { source: { source: 'url', url: 'https://plugins.invalid/m.json', headers: { Authorization: token } } },
    ...(repo ? { other: { source: { source: 'github', repo } } } : {}),
  } });
  write(a, settings('a')); write(b, settings('b')); launch(a); launch(b);
  for (const repo of ['x/one', 'x/two', 'x/three']) {
    write(a, settings('a', repo)); launch(a); launch(b); launch(b);
    assert.deepEqual(JSON.parse(read(b)), JSON.parse(settings('b', repo)));
  }
});
test('a Claude marketplace with a header stays whole in its own account and out of the others', t => {
  const { a, b, ledger, launch, write, read } = separateLaunches(t, 'claude');
  const settings = (marketplaces: object) => JSON.stringify({ extraKnownMarketplaces: marketplaces });
  const own = { source: { source: 'url', url: 'https://plugins.invalid/m.json', headers: { Authorization: 'Bearer synthetic-b' } } };
  const github = (repo: string) => ({ source: { source: 'github', repo } });
  write(a, settings({ common: github('x/common') })); launch(a);
  write(b, settings({ own })); launch(b);
  assert.deepEqual(JSON.parse(read(b)).extraKnownMarketplaces, { own, common: github('x/common') });
  launch(b); launch(a);
  assert.deepEqual(JSON.parse(read(a)).extraKnownMarketplaces, { common: github('x/common') });
  // Both accounts can still edit the shared marketplaces.
  write(a, settings({ common: github('x/common'), fromA: github('x/a') })); launch(a); launch(b);
  assert.deepEqual(JSON.parse(read(b)).extraKnownMarketplaces, { own, common: github('x/common'), fromA: github('x/a') });
  write(b, settings({ own, fromA: github('x/a') })); launch(b); launch(a);
  assert.deepEqual(JSON.parse(read(a)).extraKnownMarketplaces, { fromA: github('x/a') });
  assert.ok(!readFileSync(ledger, 'utf8').includes('synthetic-'));
});
test('removing a shared Claude marketplace leaves another account\'s own header with a working entry', t => {
  const { a, b, launch, write, read } = separateLaunches(t, 'claude');
  const team = (token: string) => ({ source: { source: 'url', url: 'https://plugins.invalid/m.json', headers: { Authorization: token } } });
  for (const account of [a, b]) { write(account, JSON.stringify({ extraKnownMarketplaces: { team: team(account.id) } })); launch(account); }
  write(a, '{}'); launch(a);
  for (let time = 0; time < 2; time++) { launch(b); launch(a); }
  assert.deepEqual(JSON.parse(read(a)), {});
  assert.deepEqual(JSON.parse(read(b)), { extraKnownMarketplaces: { team: team(b.id) } });
});
const plugin = (source: object, more = {}) => ({ source: { source: 'settings', name: 'team', plugins: [{ name: 'tool', source, ...more }] } });
for (const [place, team] of [
  ['a request header', { source: { source: 'url', url: 'https://plugins.invalid/m.json', headers: { 'X-Api-Key': 'synthetic-key' } } }],
  ['a header of a listed plugin', plugin({ source: 'archive', url: 'https://plugins.invalid/tool.zip', headers: { 'X-Api-Key': 'synthetic-key' } })],
  ['a header of a listed plugin\'s server', plugin({ source: 'npm', package: 'tool' }, { mcpServers: { tool: { type: 'http', url: 'https://plugins.invalid/mcp', headers: { 'X-Api-Key': 'synthetic-key' } } } })],
  ['a user name and password in a Git address', { source: { source: 'git', url: 'https://user:synthetic-key@git.invalid/team/plugins.git' } }],
  ['a token as the user name of a Git address', { source: { source: 'git', url: 'https://synthetic-key@git.invalid/team/plugins.git' } }],
  ['a token in the query of an address', { source: { source: 'url', url: 'https://plugins.invalid/m.json?private_token=synthetic-key' } }],
  ['a password in a package registry address', plugin({ source: 'npm', package: 'tool', registry: 'https://user:synthetic-key@npm.invalid/' })],
] as const) test(`the first Claude account keeps a marketplace with ${place} to itself`, t => {
  const { a, b, ledger, shared, launch, write, read } = separateLaunches(t, 'claude');
  const common = { source: { source: 'git', url: 'ssh://git@git.invalid/team/common.git' } };
  const permissions = { allow: ['Bash(npm test:*)'], defaultMode: 'plan' }, statusLine = { type: 'command', command: 'node ./status.mjs' };
  const first = { theme: 'dark', permissions, statusLine, enabledPlugins: { 'tool@team': true }, extraKnownMarketplaces: { team, common } };
  write(a, JSON.stringify(first)); launch(a);
  const { extraKnownMarketplaces: _, ...rest } = first;
  for (let run = 0; run < 2; run++) {
    launch(b); launch(a);
    assert.deepEqual(JSON.parse(read(a)), first);
    assert.deepEqual(JSON.parse(read(b)), { ...rest, extraKnownMarketplaces: { common } });
  }
  for (const file of [ledger, join(shared, 'settings.json')]) assert.ok(!readFileSync(file, 'utf8').includes('synthetic-'), file);
  // The second account can use the same name with its own credential.
  const own = JSON.parse(JSON.stringify(team).replaceAll('synthetic-key', 'synthetic-second'));
  write(b, JSON.stringify({ ...rest, theme: 'light', extraKnownMarketplaces: { team: own } })); launch(b); launch(a); launch(b);
  assert.deepEqual(JSON.parse(read(a)), { ...first, theme: 'light', extraKnownMarketplaces: { team } });
  assert.deepEqual(JSON.parse(read(b)), { ...rest, theme: 'light', extraKnownMarketplaces: { team: own } });
  assert.ok(!readFileSync(ledger, 'utf8').includes('synthetic-'));
});
test('a header added to a shared Claude marketplace stays in that account and leaves the shared entry usable', t => {
  const { a, b, ledger, launch, write, read } = separateLaunches(t, 'claude');
  const team = { source: { source: 'url', url: 'https://plugins.invalid/m.json' } }, own = { source: { ...team.source, headers: { 'X-Api-Key': 'synthetic-key' } } };
  const settings = (entry: object, theme = 'dark') => ({ theme, extraKnownMarketplaces: { team: entry } });
  for (const account of [a, b]) { write(account, JSON.stringify(settings(team))); launch(account); }
  write(a, JSON.stringify(settings(own))); launch(a); launch(b);
  assert.deepEqual([a, b].map(account => JSON.parse(read(account))), [settings(own), settings(team)]);
  write(b, JSON.stringify(settings(team, 'light'))); launch(b); launch(a);
  assert.deepEqual([a, b].map(account => JSON.parse(read(account))), [settings(own, 'light'), settings(team, 'light')]);
  write(b, JSON.stringify({ theme: 'light' })); launch(b); launch(a); launch(b);
  assert.deepEqual([a, b].map(account => JSON.parse(read(account))), [settings(own, 'light'), { theme: 'light' }]);
  assert.ok(!readFileSync(ledger, 'utf8').includes('synthetic-'));
});
test('an account with its own Claude marketplace follows later shared changes, also under the same name', t => {
  const { a, b, ledger, launch, write, read } = separateLaunches(t, 'claude');
  const own = { source: { source: 'url', url: 'https://plugins.invalid/m.json', headers: { 'X-Api-Key': 'synthetic-key' } } };
  const github = (repo: string) => ({ source: { source: 'github', repo } }), save = (account: Account, marketplaces: object) => { write(account, JSON.stringify({ extraKnownMarketplaces: marketplaces })); launch(account); };
  const marketplaces = (account: Account) => JSON.parse(read(account)).extraKnownMarketplaces;
  save(a, { team: own }); launch(b);
  save(b, { team: github('x/team'), other: github('x/other') }); launch(a);
  assert.deepEqual(marketplaces(a), { team: own, other: github('x/other') });
  save(a, { team: own, mine: github('x/mine') }); launch(b);
  assert.deepEqual(marketplaces(b), { team: github('x/team'), mine: github('x/mine') });
  assert.ok(!readFileSync(ledger, 'utf8').includes('synthetic-'));
  save(a, { team: github('x/public'), mine: github('x/mine') }); launch(b);
  assert.deepEqual(marketplaces(b), { team: github('x/public'), mine: github('x/mine') });
});
test('a shared Codex permission profile that extends an account\'s own one reaches that account without a false conflict', t => {
  const { a, b, ledger, launch, write, read } = separateLaunches(t, 'codex');
  const shared = 'default_permissions = "work"\n[permissions.base.network]\nenabled = true\n[permissions.work]\nextends = "base"\n';
  const own = '[permissions.base.network]\nenabled = true\nproxy_url = "http://user:synthetic-key@127.0.0.1:8080"\n';
  write(a, shared); launch(a); write(b, own); launch(b);
  write(a, shared + '[permissions.extra.network]\nenabled = false\n'); launch(a); launch(b);
  const { default_permissions: selected, permissions } = parse(read(b)) as { default_permissions: string; permissions: Record<string, unknown> };
  assert.equal(selected, 'work');
  assert.deepEqual(JSON.parse(JSON.stringify(permissions)), { ...JSON.parse(JSON.stringify(parse(own).permissions)), work: { extends: 'base' }, extra: { network: { enabled: false } } });
  assert.ok(!(readFileSync(ledger, 'utf8') + read(a)).includes('synthetic-'));
});
test('a Codex permission profile with a credential stays whole in its account with the settings that select it', t => {
  const { a, b, ledger, shared, launch, write, read } = separateLaunches(t, 'codex');
  const table = (text: string) => JSON.parse(JSON.stringify(parse(text)));
  const common = '[permissions.common.network]\nenabled = true\n', multi = '[features.multi_agent_v2]\nenabled = true\n';
  const first = `default_permissions = "derived"\nnotify = ["node", "notify.mjs"]\n[permissions.derived]\nextends = "guarded"\n[permissions.guarded.network]\nenabled = true\n[permissions.guarded.network.mitm.hooks.api]\nhost = "api.invalid"\nmethods = ["GET"]\npath_prefixes = ["/"]\naction = ["add"]\nheaders = { "X-Api-Key" = ["synthetic-key"] }\n[permissions.guarded.network.mitm.actions.add]\ninject_request_headers = [{ name = "X-Api-Key", secret_env_var = "API_KEY" }]\n${common}[features.network_proxy]\nenabled = true\nproxy_url = "http://user:synthetic-key@127.0.0.1:3128"\n${multi}`;
  const rest = `notify = ["node", "notify.mjs"]\n${common}${multi}`;
  write(a, first); launch(a);
  for (let run = 0; run < 2; run++) {
    launch(b); launch(a);
    assert.equal(read(a), first);
    assert.deepEqual(table(read(b)), table(rest));
  }
  for (const file of [ledger, join(shared, 'config.toml')]) assert.ok(!readFileSync(file, 'utf8').includes('synthetic-'), file);
  // Ordinary permission edits still reach both accounts.
  write(b, 'default_permissions = "common"\n' + rest.replace('enabled = true', 'enabled = false')); launch(b); launch(a);
  assert.deepEqual(table(read(a)), table(first.replace(common, common.replace('true', 'false'))));
  write(a, read(a).replace('"derived"', '":read-only"')); launch(a); launch(b);
  assert.equal(table(read(b)).default_permissions, ':read-only');
});
test('an unreadable shared settings record is reported without quoting it', t => {
  const { a, ledger, launch, write } = separateLaunches(t, 'claude');
  write(a, '{}'); launch(a);
  writeFileSync(ledger, '{"version":1,"defaults":{"claude":{"X-Api-Key":synthetic-key"}}}');
  assert.throws(() => launch(a), error => error instanceof Error && error.message.includes(ledger) && !error.message.includes('synthetic-key'));
});
// Earlier ledgers hashed each table in the key order of its source.
const orderedDigest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
// Version 0.3.31 shared every header except Authorization and hashed settings in the key order of their source.
function sharedByEarlierVersion(t: Parameters<typeof temporary>[0], provider: 'claude' | 'codex', first: Record<string, unknown>, second = first) {
  const launches = separateLaunches(t, provider), { a, b, ledger, shared, write } = launches;
  const print = (value: object) => provider === 'claude' ? JSON.stringify(value) : stringify(value as TomlTable);
  const hashes = (value: object) => Object.fromEntries(Object.entries(value).map(([key, item]) => [key, orderedDigest(item)]));
  const name = provider === 'claude' ? 'settings.json' : 'config.toml';
  write(a, print(first)); writeFileSync(join(shared, name), print(first));
  writeFileSync(ledger, JSON.stringify({ version: 1, defaults: { [provider]: first }, applied: {}, baselines: { [a.id]: hashes(first), [b.id]: hashes(second) } }), { mode: 0o600 });
  const publish = (x: Account, value: object) => prepareFilePublication(x.directory, join(x.directory, name), Buffer.from(print(value)), readFileSnapshot(x.directory, join(x.directory, name), true), [], entry, 'config').publish();
  const clean = () => { for (const file of [ledger, join(shared, name)]) assert.ok(!readFileSync(file, 'utf8').includes('synthetic-'), file); };
  return { ...launches, publish, clean };
}
const keyed = { source: { source: 'url', url: 'https://plugins.invalid/m.json', headers: { 'X-Api-Key': 'synthetic-key' } } };
const github = (repo: string) => ({ source: { source: 'github', repo } });
for (const [state, now, then, edit] of [
  ['both accounts were up to date', { team: keyed, common: github('x/common') }, undefined, {}],
  ['the second account had not started since another change', { team: keyed, common: github('x/common'), later: github('x/later') }, { team: keyed, common: github('x/common') }, {}],
  ['the first account changed a marketplace before the update', { team: keyed, common: github('x/common') }, undefined, { mine: github('x/mine') }],
  ['the first account added a second marketplace before the update', { team: keyed }, undefined, { mine: github('x/mine') }],
] as const) for (const order of ['first', 'second'] as const) test(`a marketplace credential shared by an earlier version leaves the record and the other account when ${state} and the ${order} account starts`, t => {
  const settings = (marketplaces: object) => ({ theme: 'dark', extraKnownMarketplaces: marketplaces });
  const { a, b, shared, launch, write, read, publish, clean } = sharedByEarlierVersion(t, 'claude', settings(now), settings(then ?? now));
  write(b, JSON.stringify({ theme: 'light' })); publish(b, settings(then ?? now));
  if (Object.keys(edit).length) write(a, JSON.stringify(settings({ ...now, ...edit })));
  const accounts = order === 'first' ? [a, b] : [b, a];
  const removed = [launch(accounts[0])]; clean();
  for (let run = 0; run < 2; run++) for (const account of accounts) removed.push(launch(account));
  assert.deepEqual(removed.flat(), ['team']);
  const { team, ...rest } = { ...now, ...edit };
  assert.deepEqual(JSON.parse(read(a)), settings({ team, ...rest }));
  assert.deepEqual(JSON.parse(read(b)), settings(rest));
  assert.ok(!readdirSync(join(shared, '..')).some(name => name.includes('-retained-')));
  clean();
});
for (const [origin, prepare] of [
  ['typed in that account', ({ b, write }, value) => write(b, JSON.stringify(value))],
  ['in a file that account changed afterwards', ({ b, write, publish }, value) => { publish(b, { ...value, theme: 'light' }); write(b, JSON.stringify(value)); }],
  ['in place of that account\'s own credential', ({ b, write, publish }, value) => { write(b, JSON.stringify(value).replace('synthetic-key', 'synthetic-second')); publish(b, value); }],
] as [string, (sharing: ReturnType<typeof sharedByEarlierVersion>, value: object) => void][]) test(`a marketplace credential ${origin} stays there while an earlier shared record is cleaned`, t => {
  const settings = { theme: 'dark', extraKnownMarketplaces: { team: keyed, common: github('x/common') } };
  const sharing = sharedByEarlierVersion(t, 'claude', settings), { a, b, launch, read, clean } = sharing;
  prepare(sharing, settings);
  for (let run = 0; run < 2; run++) { launch(b); launch(a); }
  for (const account of [a, b]) assert.deepEqual(JSON.parse(read(account)), settings);
  clean();
});
test('an earlier shared record in the oldest format loses its marketplace credential and keeps only hooks in the preserved original', t => {
  const hooks = { PreToolUse: [{ hooks: [{ type: 'command', command: 'node ./shared.mjs' }, { type: 'http', url: 'https://hooks.invalid/run' }] }] };
  const settings = { hooks, extraKnownMarketplaces: { team: keyed, common: github('x/common') } };
  const { a, b, ledger, launch, write, read, clean } = sharedByEarlierVersion(t, 'claude', settings);
  writeFileSync(ledger, JSON.stringify({ version: 1, defaults: { claude: settings }, applied: { [a.id]: settings, [b.id]: settings } }));
  write(b, JSON.stringify(settings));
  launch(a); launch(b); launch(a);
  for (const account of [a, b]) assert.deepEqual(JSON.parse(read(account)), settings);
  clean();
  const directory = join(ledger, '..'), preserved = readdirSync(directory).filter(name => name.includes('-retained-state-'));
  assert.equal(preserved.length, 1);
  const contents = Buffer.from(JSON.parse(readFileSync(join(directory, preserved[0]), 'utf8')).contents, 'base64').toString();
  assert.ok(contents.includes('hooks.invalid')); assert.ok(!contents.includes('synthetic-'));
});
test('a Codex permission profile shared by an earlier version stays usable in every account that has it', t => {
  const guarded = { network: { enabled: true, mitm: { hooks: { api: { host: 'api.invalid', methods: ['GET'], path_prefixes: ['/'], action: ['add'], headers: { 'X-Api-Key': ['synthetic-key'] } } }, actions: { add: { strip_request_headers: ['X-Api-Key'] } } } } };
  const settings = { default_permissions: 'guarded', personality: 'friendly', permissions: { guarded, common: { network: { enabled: true } } } };
  const { a, b, launch, read, publish, clean, write } = sharedByEarlierVersion(t, 'codex', settings);
  publish(b, settings);
  const table = (account: Account) => JSON.parse(JSON.stringify(parse(read(account))));
  launch(b); clean(); launch(a); launch(b);
  for (const account of [a, b]) assert.deepEqual(table(account), settings);
  write(a, read(a).replace('friendly', 'pragmatic')); launch(a); launch(b);
  for (const account of [a, b]) assert.deepEqual(table(account), { ...settings, personality: 'pragmatic' });
  clean();
});
for (const [change, saved, common, untouched, expected] of [
  ['a changed value', { notifications: true, theme: 'one' }, { notifications: true, theme: 'two' }, 'theme = "one"\nnotifications = true', { notifications: true, theme: 'two' }],
  ['a removed key', { alternate_screen: 'auto', theme: 'one', notifications: true }, { alternate_screen: 'auto', notifications: true }, 'notifications = true\ntheme = "one"\nalternate_screen = "auto"', { alternate_screen: 'auto', notifications: true }],
  ['a reordered source', { theme: 'one', notifications: true, alternate_screen: 'auto' }, { alternate_screen: 'never', theme: 'one', notifications: true }, 'notifications = true\ntheme = "one"\nalternate_screen = "auto"', { alternate_screen: 'never', theme: 'one', notifications: true }],
  ['a nested table', { theme: 'one', keymap: { b: 'x', a: 'y' } }, { theme: 'two', keymap: { b: 'x', a: 'y' } }, 'keymap = { a = "y", b = "x" }\ntheme = "one"', { theme: 'two', keymap: { b: 'x', a: 'y' } }],
] as const) test(`an account blocked by an earlier ledger starts again after ${change}`, t => {
  const { a, b, ledger, launch, write, read } = separateLaunches(t, 'codex');
  writeFileSync(ledger, JSON.stringify({ version: 1, defaults: { codex: { tui: common } }, applied: {}, baselines: { [a.id]: { tui: orderedDigest(common) }, [b.id]: { tui: orderedDigest(saved) } } }), { mode: 0o600 });
  write(a, stringify({ tui: common })); write(b, `[tui]\n${untouched}\n`);
  launch(b);
  assert.deepEqual(JSON.parse(JSON.stringify(parse(read(b)).tui)), expected);
  write(b, read(b).replace(/theme = "\w+"/, '').replace('[tui]', '[tui]\ntheme = "mine"')); launch(b); launch(a);
  assert.equal((parse(read(a)).tui as TomlTable).theme, 'mine');
});
for (const format of ['earlier', 'current'] as const) test(`different edits in two accounts stay refused with ${format} baselines`, t => {
  const { a, b, ledger, launch, write, read } = separateLaunches(t, 'codex');
  const table = (theme: string) => `[tui]\nnotifications = true\ntheme = "${theme}"\n`;
  write(a, table('one')); write(b, table('one')); launch(a); launch(b);
  if (format === 'earlier') {
    const state = JSON.parse(readFileSync(ledger, 'utf8'));
    for (const id of [a.id, b.id]) state.baselines[id].tui = orderedDigest({ notifications: true, theme: 'one' });
    writeFileSync(ledger, JSON.stringify(state));
  }
  write(a, table('from A')); launch(a);
  write(b, table('from B'));
  for (let attempt = 0; attempt < 2; attempt++) assert.throws(() => launch(b), /다르게 편집/);
  assert.equal(read(a), table('from A')); assert.equal(read(b), table('from B'));
});
for (const [change, rewrite] of [
  ['an HTTP hook', (hook: object) => ({ matcher: 'Bash', hooks: [{ type: 'http', url: 'https://hooks.invalid/guard' }] })],
  ['a hook with a new field', (hook: object) => ({ matcher: 'Bash', hooks: [{ ...hook, newField: true }] })],
  ['a group with a new field', (hook: object) => ({ matcher: 'Bash', hooks: [hook], newField: true })],
] as const) test(`a shared hook rewritten as ${change} stays in the other accounts`, async t => {
  const { directory, a, b, guard, workspace } = setup(t), path = (profile: Account) => join(profile.directory, 'settings.json');
  const read = (profile: Account) => JSON.parse(readFileSync(path(profile), 'utf8'));
  const guardHook = { type: 'command', command: 'node ./guard.mjs' }, shared = { PreToolUse: [{ matcher: 'Bash', hooks: [guardHook] }] };
  for (const profile of [a, b]) writeFileSync(path(profile), JSON.stringify({ theme: 'light', hooks: shared }));
  const root = directoryIdentity((await workspace.prepare(a)).directory), settings = () => new SharedProfileSettings(directory, entry);
  const start = (profile: Account) => settings().sync([profile], profile, guard, root);
  start(a); start(b);
  const own = { PreToolUse: [rewrite(guardHook)] };
  writeFileSync(path(a), JSON.stringify({ theme: 'dark', hooks: own }));
  for (let run = 0; run < 2; run++) {
    start(a); start(b);
    assert.deepEqual(read(b), { theme: 'dark', hooks: shared });
    assert.deepEqual(read(a).hooks, own);
    assert.deepEqual([...settings().localAccounts().hooks], [a.id]);
  }
  const next = { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'node ./next.mjs' }] }] };
  writeFileSync(path(b), JSON.stringify({ theme: 'dark', hooks: next }));
  start(b); start(a); start(a);
  assert.deepEqual(read(a).hooks, own);
  // Without its own hooks the account follows the shared ones, and an ordinary deletion is shared again.
  writeFileSync(path(a), JSON.stringify({ theme: 'dark' }));
  start(a); start(b);
  for (const profile of [a, b]) assert.deepEqual(read(profile), { theme: 'dark', hooks: next });
  assert.equal(settings().localAccounts().hooks.size, 0);
  writeFileSync(path(a), JSON.stringify({ theme: 'dark' }));
  start(a); start(b);
  assert.deepEqual(read(b), { theme: 'dark' });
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
