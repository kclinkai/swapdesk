import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import fs, { chmodSync, copyFileSync, fsyncSync, fstatSync, statSync, renameSync, mkdirSync, writeFileSync, realpathSync, readFileSync, symlinkSync, rmSync, appendFileSync, existsSync, readdirSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate as nextTurn, setTimeout as delay } from 'node:timers/promises';
import * as pty from 'node-pty';
import { Sessions, sessionProjectDirectory } from '../electron/sessions';
import { volumeAddon } from '../electron/native-volume';
import { SessionActivity } from '../electron/session-activity';
import { SessionSnapshots } from '../electron/session-snapshots';
import { StateFileWriter, StatePublicationError } from '../electron/state-file';
import { SharedWorkspace } from '../electron/shared-workspace';
import { divergedHistory } from '../electron/shared-workspace-files';
import { Providers } from '../electron/providers';
import { Store } from '../electron/store';
import { parseStoredState } from '../electron/state-schema';
import { WorkHistory } from '../electron/work-history';
import { CliSettings } from '../electron/cli-settings';
import { UsageLedger, ledgerBusy } from '../electron/usage-ledger';
import type { Account, ManagedSession, AppState, AppEvent, SwitchOperation } from '../shared/types';
import { account as fixtureAccount, temporary, profileGuard } from './helpers';
import { CodexTranscripts, HEADER_CHUNK, readCodexHeader, newCodexBinding } from '../electron/codex-binding';
import { prepareFilePublication, readFileSnapshot, invalidatePublication } from '../electron/file-publication';
import { terminalBufferLimit } from '../shared/terminal-control';
import { parseAppEvent } from '../shared/response-schema';
import { localizeMessage } from '../shared/localization';
import { boundedTerminalSize } from '../shared/terminal-size';
import { execFileSync, spawn } from 'node:child_process';

function readState(store: Store) { return parseStoredState(JSON.parse(readFileSync(store.file, 'utf8'))); }

function account(root: string, overrides: Partial<Account> = {}) {
  const current = fixtureAccount(root, overrides);
  current.identity ??= `${basename(current.directory)}@example.test`;
  writeFileSync(join(current.directory, '.fixture-auth.json'), '{}');
  return current;
}

function setup(t: Parameters<typeof temporary>[0], provider: ManagedSession['provider'] = 'codex') {
  const owners: Sessions[] = [];
  t.after(async () => {
    const failures: unknown[] = [];
    for (const owner of owners) {
      try { await owner.shutdown(); } catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError(failures, 'Owned session fixture cleanup failed');
  });
  const root = realpathSync(temporary(t)), store = new Store(join(root, 'app')), a = account(root, { provider });
  store.state.accounts.push(a);
  store.state.settings.codexPath = resolve('tests/fixtures/fake-cli.mjs');
  store.state.settings.claudePath = resolve('tests/fixtures/fake-cli.mjs');
  const executionId = randomUUID(), originator = `Codex SwapDesk ${executionId}`;
  const session: ManagedSession = { id: randomUUID(), kind: 'work', provider: 'codex', accountId: a.id, name: 'work', cwd: root, nativeId: null, transcript: null, state: 'stopped', startedAt: Date.now(), codexBinding: { version: 1, executionId, originator, status: 'pending' } };
  store.state.sessions.push(session);
  const sessions = new Sessions(store, new Providers(root, () => store.state.settings, profileGuard(root, store.directory, () => store.state.accounts)), () => {}, () => {}, () => {});
  owners.push(sessions);
  const directory = join(a.directory, 'sessions'); mkdirSync(directory);
  function rollout(marker = originator, padding = '') {
    const id = randomUUID(), path = join(directory, `rollout-${id}.jsonl`);
    writeFileSync(path, JSON.stringify({ type: 'session_meta', payload: { id, cwd: root, source: 'cli', originator: marker, base_instructions: padding } }) + '\n');
    return { id, path };
  }
  return { root, store, a, session, sessions, rollout, originator, owners };
}

async function switchSelected(sessions: Sessions, target: ReturnType<typeof account>) {
  const ids = sessions.store.state.sessions.filter(session => session.kind === 'work' && session.provider === target.provider && sessions.terminals.has(session.id) && session.accountId !== target.id).map(session => session.id);
  const preview = await sessions.switchPreview(target, ids), operation = await sessions.switchExecute(preview.id, preview.revision);
  if (operation && operation.status !== 'complete') throw new Error(operation.entries.find(entry => entry.error)?.error ?? '일부 작업 전환을 완료하지 못했습니다.');
  return ids.length;
}

async function until(check: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 10000;
  while (!await check()) { assert.ok(Date.now() < deadline, 'PTY state did not settle'); await delay(25); }
}
function fixture(t: Parameters<typeof temporary>[0], mode = '', provider: ManagedSession['provider'] = 'codex') {
  const context = setup(t, provider); context.store.state.sessions = [];
  context.store.state.settings.codexPath = resolve('tests/fixtures/fake-cli.mjs');
  if (mode) writeFileSync(join(context.a.directory, '.fixture-session-mode'), mode);
  return context;
}

for (const ignoreTerm of [false, true]) test(`shutdown waits for owned PTY exit and saves the unfinished login${ignoreTerm ? ' after forced termination' : ''}`, async t => {
  const { root, store, a, sessions } = fixture(t, '', 'claude');
  const binary = join(root, 'owned-delayed-login'), marker = join(root, 'owned-term');
  writeFileSync(binary, `#!${process.execPath}\nconst fs=require('node:fs');const stop=()=>{fs.writeFileSync(${JSON.stringify(marker)},'term');${ignoreTerm ? '' : 'setTimeout(()=>process.exit(0),220);'}};process.on('SIGTERM',stop);process.on('SIGHUP',stop);console.log('OWNED READY');setInterval(()=>{},1000);\n`, { mode: 0o700 });
  store.state.settings.claudePath = binary;
  let afterLogin = 0; t.mock.method(sessions, 'afterLogin', () => { afterLogin++; });
  const sentinel = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
  t.after(async () => { if (sentinel.exitCode === null && sentinel.signalCode === null) { const done = new Promise<void>(resolve => sentinel.once('exit', () => resolve())); sentinel.kill(); await done; } });
  const login = await sessions.start(a, root, 'owned login', 'login');
  await until(() => /OWNED READY/.test(sessions.buffers.get(login.id) ?? ''));
  const before = performance.now(), closing = sessions.shutdown();
  await delay(40); assert.equal(sessions.terminals.has(login.id), true);
  await closing;
  assert.ok(performance.now() - before >= (ignoreTerm ? 900 : 150));
  assert.equal(sessions.shutdown(), closing);
  assert.equal(existsSync(marker), true); assert.equal(sessions.terminals.size, 0); assert.equal((sessions as any).executions.size, 0);
  assert.equal(login.state, 'stopped'); assert.equal(login.loginState, 'waiting'); assert.equal(afterLogin, 0);
  const saved = readState(store).sessions.find(s => s.id === login.id)!;
  // Only the next start can read whether the CLI saved this login.
  assert.equal(saved.state, 'stopped'); assert.equal(saved.loginState, 'waiting');
  assert.doesNotThrow(() => process.kill(sentinel.pid!, 0));
  await assert.rejects(sessions.start(a, root, 'late'), /종료/);
});

test('Codex binds filesystem aliases and reopens a saved project with the previous spelling', async t => {
  const { root, a, sessions } = fixture(t);
  const project = join(root, '한글Project');
  mkdirSync(project);
  const alias = [project.normalize('NFD'), join(root, '한글project')].find(path => existsSync(path) && realpathSync.native(path) === project);
  if (!alias) return t.skip('Volume distinguishes both Unicode and case variants');
  const session = await sessions.start(a, alias, 'alias');
  await until(() => !!sessions.buffers.get(session.id)?.includes('TEST TERMINAL'));
  await sessions.stop(session.id);
  assert.equal(session.cwd, project);
  assert.ok(session.nativeId);
  const { nativeId, transcript } = session;
  session.cwd = alias; // A saved session from before native path canonicalization.
  a.name = 'Renamed';
  await sessions.restart(session.id);
  await until(() => !!sessions.buffers.get(session.id)?.includes('Conversation resumed.'));
  assert.equal(session.nativeId, nativeId);
  assert.equal(session.transcript, transcript);
});

for (const [provider, change, before, after] of [
  ['claude', 'case', 'MyProject', 'myproject'],
  ['codex', 'Unicode form', '한글프로젝트'.normalize('NFD'), '한글프로젝트'.normalize('NFC')],
] as const) test(`${provider} work reconnects and switches after only the ${change} of its folder name changes`, async t => {
  const { root, a, store, sessions } = fixture(t, '', provider), target = account(root, { provider }); store.state.accounts.push(target);
  const project = join(root, before), renamed = join(root, after); mkdirSync(project);
  if (!existsSync(renamed)) return t.skip('Volume keeps both spellings apart');
  const session = await sessions.start(a, project, 'spelling'), output = () => sessions.buffers.get(session.id) ?? '';
  await until(() => output().includes('TEST TERMINAL'));
  await sessions.input(session.id, 'saved project turn\r');
  await until(async () => { await sessions.poll(); return session.state === 'idle' && !!session.transcript && readFileSync(session.transcript, 'utf8').includes('saved project turn'); });
  const { nativeId } = session;
  renameSync(project, `${project}-between`); renameSync(`${project}-between`, renamed); assert.ok(readdirSync(root).includes(after));
  assert.deepEqual((await sessions.switchPreview(target, [session.id])).sessions.map(row => row.reason), [undefined]);
  await sessions.stop(session.id); await sessions.restart(session.id); await until(() => output().includes('Conversation resumed.'));
  await until(async () => { await sessions.poll(); return session.state === 'idle'; });
  await switchSelected(sessions, target);
  assert.deepEqual([session.accountId, session.nativeId, session.error], [target.id, nativeId, undefined]);
});

for (const provider of ['claude', 'codex'] as const) test(`${provider} restart refuses a moved project even after the old path becomes a link`, async t => {
  const { root, a, sessions } = fixture(t, '', provider);
  const project = join(root, 'project'), other = join(root, 'other');
  mkdirSync(project); mkdirSync(other);
  const session = await sessions.start(a, project, 'move');
  await until(() => !!sessions.buffers.get(session.id)?.includes('TEST TERMINAL'));
  await sessions.input(session.id, 'saved project turn\r');
  await until(() => !!sessions.buffers.get(session.id)?.includes('test reply'));
  await sessions.stop(session.id);
  const starts = join(a.directory, '.fixture-session-starts.jsonl'), before = readFileSync(starts);
  const original = readFileSync(session.transcript!);
  renameSync(project, project + '-moved');
  await assert.rejects(sessions.restart(session.id), /기존 프로젝트 폴더/);
  renameSync(project + '-moved', project);
  const conversation = (sessions as any).conversation.bind(sessions);
  t.mock.method(sessions as any, 'conversation', async (...args: any[]) => {
    const result = await conversation(...args);
    if (args[0] === 'resume') {
      renameSync(project, project + '-moved');
      symlinkSync(other, project);
    }
    return result;
  });
  await assert.rejects(sessions.restart(session.id), /기존 프로젝트 폴더/);
  assert.equal(realpathSync(project), other);
  await assert.rejects(sessions.restart(session.id), /기존 프로젝트 폴더/);
  assert.equal(sessions.terminals.size, 0);
  assert.deepEqual(readFileSync(starts), before);
  assert.deepEqual(readFileSync(session.transcript!), original);
});

for (const provider of ['claude', 'codex'] as const) test(`${provider} work whose project folder disappears while it runs keeps its conversation and names the folder`, async t => {
  const { root, a, sessions } = fixture(t, '', provider);
  const project = join(root, 'project'); mkdirSync(project);
  const session = await sessions.start(a, project, 'gone');
  await until(() => !!sessions.buffers.get(session.id)?.includes('TEST TERMINAL'));
  sessions.input(session.id, 'saved before the move\r');
  await until(() => !!sessions.buffers.get(session.id)?.includes('test reply'));
  renameSync(project, project + '-moved');
  await until(async () => { await sessions.poll(); return !!session.transcript; });
  const { nativeId, transcript } = session;
  await sessions.poll();
  assert.equal(session.error, undefined, 'the conversation itself is intact');
  await sessions.stop(session.id);
  assert.equal(session.error, undefined);
  await assert.rejects(sessions.restart(session.id), /기존 프로젝트 폴더/);
  renameSync(project + '-moved', project);
  await sessions.restart(session.id);
  await until(() => !!sessions.buffers.get(session.id)?.includes('Conversation resumed.'));
  assert.deepEqual([session.nativeId, session.transcript, session.error], [nativeId, transcript, undefined]);
});

function claudeFolders(t: Parameters<typeof temporary>[0], mode = '') {
  const context = fixture(t, mode, 'claude'), { sessions, root, a } = context;
  const [project, other] = ['project', 'other'].map(name => { const path = join(root, name); mkdirSync(path); return path; });
  const output = (s: ManagedSession) => sessions.buffers.get(s.id) ?? '';
  const opened = async (name: string) => { const s = await sessions.start(a, project, name); await until(() => /TEST TERMINAL/.test(output(s))); return s; };
  const say = async (s: ManagedSession, text: string) => { sessions.input(s.id, `${text}\r`); await until(async () => { await sessions.poll(); return s.state === 'idle' && !!sessions['activities'].get(s.id)?.safe && !!s.transcript && readFileSync(s.transcript, 'utf8').includes(text); }); };
  const cd = async (s: ManagedSession, folder: string) => { const seen = output(s).split('FOLDER CHANGED').length; sessions.input(s.id, `/cd ${folder}\r`); await until(() => output(s).split('FOLDER CHANGED').length > seen); };
  const starts = () => readFileSync(join(a.directory, '.fixture-session-starts.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  return { ...context, project, other, output, opened, say, cd, starts };
}

test('Claude work follows /cd into another folder and reconnects there', async t => {
  const { sessions, store, a, root, project, other, output, opened, say, cd, starts } = claudeFolders(t), target = account(root, { provider: 'claude' }); store.state.accounts.push(target);
  writeFileSync(join(a.directory, '.fixture-token-usage.json'), JSON.stringify({ model: 'claude-opus-5-6', input: 10, output: 1, cacheRead: 0 }));
  const s = await opened('moves'); await say(s, 'first topic'); const first = { id: s.nativeId, transcript: s.transcript! };
  await cd(s, other); await sessions.poll();
  assert.equal(existsSync(first.transcript), false); assert.equal(s.nativeId, first.id); assert.match(readFileSync(s.transcript!, 'utf8'), /first topic/);
  assert.equal(s.cwd, other); assert.equal(s.error, undefined); assert.equal(readState(store).sessions[0].cwd, other);
  await say(s, 'second topic'); assert.equal((await sessions.switchPreview(target, [s.id])).sessions[0].reason, undefined);
  await sessions.stop(s.id); assert.equal(s.state, 'stopped'); assert.equal(s.error, undefined);
  await sessions.restart(s.id); await until(() => /Conversation resumed/.test(output(s)));
  assert.equal(starts().at(-1).cwd, other); await say(s, 'third topic'); assert.equal(s.nativeId, first.id); await sessions.stop(s.id);
  const ledger = new UsageLedger(store.directory); t.after(() => ledger.close());
  const executions = ledger.executions().filter(value => value.workId === s.id).sort((x, y) => x.startedAt - y.startedAt);
  assert.deepEqual(executions.map(value => [value.nativeId, value.project]), [[first.id, basename(project)], [first.id, basename(other)], [first.id, basename(other)]]);
  assert.ok(executions.every(value => value.endedAt !== null));
});

test('Claude work that ends right after /cd keeps its conversation and the new folder', async t => {
  const { sessions, other, output, opened, say, cd, starts } = claudeFolders(t);
  const s = await opened('quick end'); await say(s, 'first topic'); await cd(s, other);
  await sessions.stop(s.id); assert.equal(s.state, 'stopped'); assert.equal(s.error, undefined); assert.equal(s.cwd, other);
  await sessions.restart(s.id); await until(() => /Conversation resumed/.test(output(s))); assert.equal(starts().at(-1).cwd, other);
});

test('Claude work follows /cd before the first request of a conversation', async t => {
  const { sessions, project, other, opened, say, cd } = claudeFolders(t, 'unsaved');
  const s = await opened('unused'); await cd(s, other); await until(async () => { await sessions.poll(); return s.cwd === other; });
  await say(s, 'first topic'); assert.equal(s.cwd, other); assert.equal(s.error, undefined);
  sessions.input(s.id, '/clear\r'); await until(async () => { await sessions.poll(); return !readFileSync(s.transcript!, 'utf8').includes('first topic'); });
  await cd(s, project); await until(async () => { await sessions.poll(); return s.cwd === project; }); await say(s, 'second topic');
});

test('Claude work follows /cd between folders that keep their conversations in one place', async t => {
  const { sessions, root, output, opened, say, cd, starts } = claudeFolders(t), folders = ['결제', '주문'].map(name => { const path = join(root, name); mkdirSync(path); return path; });
  const s = await opened('names'); await say(s, 'first topic'); await cd(s, folders[0]); await until(async () => { await sessions.poll(); return s.cwd === folders[0]; });
  const { transcript } = s; await cd(s, folders[1]); await until(async () => { await sessions.poll(); return s.cwd === folders[1]; });
  assert.equal(s.transcript, transcript); await sessions.stop(s.id); await sessions.restart(s.id); await until(() => /Conversation resumed/.test(output(s))); assert.equal(starts().at(-1).cwd, folders[1]);
});

test('Claude work that ends right after /cd between folders that keep their conversations in one place reconnects in the last one', async t => {
  const { sessions, root, output, opened, say, cd, starts } = claudeFolders(t), folders = ['결제', '주문', '배송'].map(name => { const path = join(root, name); mkdirSync(path); return path; });
  const s = await opened('quick names'); await say(s, 'first topic'); await cd(s, folders[0]); await until(async () => { await sessions.poll(); return s.cwd === folders[0]; });
  const { transcript } = s; await cd(s, folders[1]); await sessions.stop(s.id);
  assert.equal(s.state, 'stopped'); assert.equal(s.error, undefined); assert.equal(s.transcript, transcript); assert.equal(s.cwd, folders[1]);
  await sessions.restart(s.id); await until(() => /Conversation resumed/.test(output(s))); assert.equal(starts().at(-1).cwd, folders[1]); await sessions.stop(s.id);
  // Claude does not record a folder that the app started it in, so the last one in the file is from before.
  await sessions.restart(s.id, sessionProjectDirectory(folders[2]), undefined, undefined, true); await until(() => /Conversation resumed/.test(output(s)));
  await say(s, 'second topic'); await sessions.stop(s.id); assert.equal(s.transcript, transcript); assert.equal(s.cwd, folders[2]);
});

test('Claude work that enters a worktree keeps its project folder and conversation', async t => {
  const { sessions, project, output, opened, say, starts } = claudeFolders(t);
  const s = await opened('worktree'); await say(s, 'first topic'); const first = { id: s.nativeId, transcript: s.transcript };
  await say(s, 'Use a worktree'); assert.notEqual(s.transcript, first.transcript);
  for (let n = 0; n < 3; n++) await sessions.poll();
  assert.equal(s.cwd, project); assert.equal(s.error, undefined); await say(s, 'second topic');
  await sessions.stop(s.id); assert.equal(s.state, 'stopped'); assert.equal(s.cwd, project);
  await sessions.restart(s.id); await until(() => /Conversation resumed/.test(output(s)));
  assert.equal(starts().at(-1).cwd, project); assert.equal(s.nativeId, first.id); await say(s, 'third topic'); assert.equal(s.cwd, project);
});

test('Claude work whose saved file is gone names every copy of its conversation instead of choosing one', async t => {
  const { sessions, a, other, opened, say } = claudeFolders(t), s = await opened('copies'); await say(s, 'first topic');
  const { transcript } = s, copies = ['one', 'two'].map(name => { const path = join(a.directory, 'projects', name, basename(transcript!)); mkdirSync(dirname(path)); writeFileSync(path, readFileSync(transcript!)); return path; });
  rmSync(transcript!); let failure = ''; await assert.rejects(sessions.poll(), (error: Error) => { failure = error.message; return true; });
  assert.equal(s.transcript, transcript); assert.notEqual(s.cwd, other);
  for (const path of copies) assert.ok(failure.includes(path), failure);
  assert.doesNotMatch(localizeMessage(failure, 'en'), /[가-힣]/); assert.doesNotMatch(localizeMessage(failure, 'zh-CN'), /[가-힣]/);
  rmSync(copies[0]); await sessions.poll(); assert.equal(s.transcript, copies[1], 'the only file left is the conversation');
});

test('Claude work that opened the conversation of another work keeps its own and names the other one', async t => {
  const { sessions, store, root, output, opened, say, starts } = claudeFolders(t), target = account(root, { provider: 'claude' }); store.state.accounts.push(target);
  const one = await opened('one'); await say(one, 'one topic'); const saved = { nativeId: one.nativeId, transcript: one.transcript, error: one.error };
  const two = await opened('two'); await say(two, 'two topic'); const own = two.nativeId!, reason = async () => (await sessions.switchPreview(target, [two.id])).sessions[0].reason;
  const resume = async (id: string) => { const seen = output(two).split('CONVERSATION RESUMED').length; sessions.input(two.id, `/resume ${id}\r`); await until(() => output(two).split('CONVERSATION RESUMED').length > seen); };
  await resume(one.nativeId!); await sessions.poll(); assert.equal(two.nativeId, own); assert.match(two.error!, /다른 작업 ‘one’의 대화/);
  sessions.input(two.id, 'asked in one\r'); await until(() => readFileSync(one.transcript!, 'utf8').includes('asked in one'));
  for (let n = 0; n < 3; n++) await sessions.poll();
  assert.equal(two.nativeId, own); assert.equal(await reason(), two.error); assert.match(two.error!, /‘one’/); assert.deepEqual({ nativeId: one.nativeId, transcript: one.transcript, error: one.error }, saved);
  await resume(own); await sessions.poll(); assert.equal(two.error, undefined); await say(two, 'two again'); assert.equal(await reason(), undefined, 'the requests kept by the other work do not hold this one');
  // No regular check runs between the request and the end.
  await resume(one.nativeId!); sessions.input(two.id, 'last in one\r'); await until(() => readFileSync(one.transcript!, 'utf8').includes('last in one'));
  sessions.input(two.id, '\x03'); await until(() => two.state === 'stopped');
  assert.equal(two.nativeId, own); assert.match(two.error!, /‘one’/); assert.equal(readState(store).sessions.find(item => item.id === two.id)!.error, two.error);
  await sessions.restart(two.id); await until(() => /Conversation resumed/.test(output(two))); assert.equal(starts().at(-1).args[1], two.transcript); assert.equal(two.nativeId, own); assert.equal(two.error, undefined);
  await resume(one.nativeId!); await sessions.poll(); assert.match(two.error!, /‘one’/);
  sessions.input(two.id, '/clear\r'); await until(async () => { await sessions.poll(); return two.nativeId !== own; }); assert.notEqual(two.nativeId, one.nativeId); assert.equal(two.error, undefined); await say(two, 'new topic');
  await sessions.stop(two.id); await sessions.stop(one.id);
  const ledger = new UsageLedger(store.directory); t.after(() => ledger.close());
  assert.ok(ledger.executions().every(value => value.endedAt !== null));
});

for (const [background, asks] of [['runs', true], ['runs', false], ['has ended', true]] as const) test(`Claude work that went back to the conversation from before the background stays there while the background process ${background}${asks ? '' : ' and nothing was asked'}`, async t => {
  const { sessions, a, output, opened, say, starts } = claudeFolders(t), s = await opened('back'); await say(s, 'first topic'); const first = s.nativeId!;
  sessions.input(s.id, '\x1b[D'); await until(() => /MOVED TO THE BACKGROUND/.test(output(s))); await say(s, 'in background'); const copy = s.nativeId!; assert.notEqual(copy, first);
  sessions.input(s.id, `/resume ${first}\r`); await until(async () => { await sessions.poll(); return s.nativeId === first; }); if (asks) await say(s, 'back in the first');
  const jobs = readdirSync(join(a.directory, 'sessions')).map(name => join(a.directory, 'sessions', name)).filter(path => JSON.parse(readFileSync(path, 'utf8')).kind === 'bg'); assert.equal(jobs.length, 1);
  if (background === 'has ended') rmSync(jobs[0]);
  sessions.input(s.id, '\x03'); await until(() => s.state === 'stopped'); assert.equal(s.nativeId, first); assert.equal(s.error, undefined);
  await sessions.restart(s.id); await until(() => /Conversation (?:resumed|attached)/.test(output(s))); assert.equal(s.nativeId, first);
  assert.deepEqual(starts().at(-1).args.slice(0, 2), background === 'runs' ? ['attach', copy.slice(0, 8)] : ['--resume', s.transcript]);
  await say(s, 'last topic'); assert.equal(s.nativeId, first); assert.equal(readFileSync(s.transcript!, 'utf8').includes('back in the first'), asks);
});

test('Claude work that opened the conversation of another work keeps its own folder', async t => {
  const { sessions, store, project, other, output, opened, say, cd, starts } = claudeFolders(t);
  const one = await opened('one'); await say(one, 'one topic'); await sessions.stop(one.id); const two = await opened('two'); await say(two, 'two topic'); const own = two.nativeId;
  sessions.input(two.id, `/resume ${one.nativeId}\r`); await until(() => /CONVERSATION RESUMED/.test(output(two))); await cd(two, other);
  for (let n = 0; n < 4; n++) { await sessions.poll(); assert.equal(two.cwd, project); }
  assert.equal(two.nativeId, own); assert.match(two.error!, /‘one’/); await sessions.stop(two.id);
  assert.equal(two.cwd, project); assert.equal(readState(store).sessions.find(item => item.id === two.id)!.cwd, project);
  await sessions.restart(two.id); await until(() => /Conversation resumed/.test(output(two))); assert.equal(starts().at(-1).cwd, project); assert.equal(starts().at(-1).args[1], two.transcript);
  await sessions.restart(one.id); await until(() => /Conversation resumed/.test(output(one))); assert.equal(starts().at(-1).cwd, other); assert.equal(one.cwd, other);
});

test('Claude work that ends right after a request in its own conversation no longer names the other one', async t => {
  const { sessions, store, output, opened, say } = claudeFolders(t), one = await opened('one'); await say(one, 'one topic'); await sessions.stop(one.id);
  const two = await opened('two'); await say(two, 'two topic'); const own = two.nativeId!;
  const resume = async (id: string) => { const seen = output(two).split('CONVERSATION RESUMED').length; sessions.input(two.id, `/resume ${id}\r`); await until(() => output(two).split('CONVERSATION RESUMED').length > seen); };
  await resume(one.nativeId!); await sessions.poll(); assert.match(two.error!, /‘one’/);
  // No regular check runs between the return and the end.
  await resume(own); sessions.input(two.id, 'two again\r'); await until(() => readFileSync(two.transcript!, 'utf8').includes('two again'));
  sessions.input(two.id, '\x03'); await until(() => two.state === 'stopped'); assert.equal(two.nativeId, own); assert.equal(two.error, undefined);
  const ledger = new UsageLedger(store.directory); t.after(() => ledger.close());
  assert.deepEqual(ledger.executions().filter(value => value.workId === two.id).sort((x, y) => x.startedAt - y.startedAt).map(value => value.nativeId), [own, one.nativeId, own]);
});

test('Claude work whose background process stays in the folder before the move says how to bring it along', async t => {
  const { sessions, store, root, project, output, opened, say, cd } = claudeFolders(t), moved = join(root, 'moved');
  const s = await opened('moved'); await say(s, 'first topic');
  sessions.input(s.id, '/background second topic\r'); await until(() => s.state === 'stopped'); const { nativeId } = s;
  renameSync(project, moved); await assert.rejects(sessions.restart(s.id), /기존 프로젝트 폴더/);
  const reconnect = async () => { await sessions.restart(s.id, sessionProjectDirectory(moved), undefined, undefined, true); await until(() => /Conversation attached/.test(output(s))); };
  await reconnect(); assert.match(s.error!, /\/cd ~\/moved$/); for (const language of ['en', 'zh-CN'] as const) assert.doesNotMatch(localizeMessage(s.error!, language), /[가-힣]/);
  for (let n = 0; n < 4; n++) await sessions.poll();
  assert.equal(s.cwd, moved, 'the folder that the user chose stays'); assert.match(s.error!, /\/cd ~\/moved$/); assert.equal(readState(store).sessions[0].error, s.error);
  await sessions.stop(s.id); assert.equal(s.error, undefined, 'a later reconnection checks the process again'); await reconnect(); assert.match(s.error!, /\/cd ~\/moved$/);
  await cd(s, moved); await until(async () => { await sessions.poll(); return !s.error; }); assert.equal(s.cwd, moved); assert.equal(s.nativeId, nativeId); assert.match(readFileSync(s.transcript!, 'utf8'), /second topic/);
  await say(s, 'third topic'); await sessions.stop(s.id); await sessions.restart(s.id); await until(() => /Conversation attached/.test(output(s)));
  for (let n = 0; n < 3; n++) await sessions.poll(); assert.equal(s.error, undefined); assert.equal(s.cwd, moved);
});

test('a state that could not be saved while work opened is mentioned until it is saved, and never once the work has ended', async t => {
  const { sessions, store, root, opened, say, output } = claudeFolders(t), s = await opened('full disk'), { writer } = store as unknown as { writer: StateFileWriter }; let full = false;
  await say(s, 'first topic');
  const error = new StatePublicationError('not-published', Object.assign(new Error('ENOSPC: fixture full disk'), { code: 'ENOSPC' }));
  const { writeAfterFileSync } = StateFileWriter.prototype;
  t.mock.method(writer, 'writeAfterFileSync', (...args: Parameters<typeof writeAfterFileSync>) => full ? Promise.resolve(args[3]({ error })) : writeAfterFileSync.apply(writer, args));
  const reopen = async () => { await sessions.stop(s.id); full = true; await sessions.restart(s.id); await until(() => /Conversation resumed/.test(output(s))); assert.match(s.error!, /상태 저장에 문제가 있습니다/); };
  await reopen();
  const blocked = t.mock.method(writer, 'write', () => { throw error; });
  await assert.rejects(sessions.poll()); assert.match(s.error!, /상태 저장에 문제가 있습니다/);
  blocked.mock.restore(); full = false;
  await sessions.poll(); assert.equal(s.error, undefined); assert.equal(readState(store).sessions[0].error, undefined);
  await reopen(); full = false; const { error: sentence } = s;
  await sessions.stop(s.id); assert.equal(s.state, 'stopped'); assert.equal(s.error, undefined); assert.equal(readState(store).sessions[0].error, undefined);
  // Versions through 0.3.38 saved it with the work.
  const earlier = join(root, 'earlier'), saved = readState(store); mkdirSync(earlier); saved.sessions[0].error = sentence;
  writeFileSync(join(earlier, 'state.json'), JSON.stringify(saved), { mode: 0o600 });
  assert.equal(new Store(earlier).state.sessions[0].error, undefined);
});

for (const choice of ['saved folder', 'chosen folder'] as const) test(`Claude work moved by /cd while the app was closed reconnects in the ${choice === 'saved folder' ? 'folder of its conversation' : 'folder that the user chose'}`, async t => {
  const { sessions, root, project, other, output, opened, say, starts } = claudeFolders(t), s = await opened('outside'); await say(s, 'first topic'); await sessions.stop(s.id);
  const chosen = join(root, 'chosen'); mkdirSync(chosen);
  const moved = join(dirname(dirname(s.transcript!)), other.replace(/[^a-zA-Z0-9-]/g, '-'), basename(s.transcript!)); mkdirSync(dirname(moved)); renameSync(s.transcript!, moved);
  appendFileSync(moved, JSON.stringify({ type: 'relocated', sessionId: s.nativeId, relocatedCwd: other }) + '\n');
  if (choice === 'saved folder') await sessions.restart(s.id); else { renameSync(project, `${project}-moved`); await sessions.restart(s.id, sessionProjectDirectory(chosen), undefined, undefined, true); }
  await until(() => /Conversation resumed/.test(output(s)));
  assert.equal(s.transcript, moved); assert.equal(s.cwd, choice === 'saved folder' ? other : chosen); assert.equal(starts().at(-1).cwd, s.cwd);
  await sessions.poll(); await sessions.poll(); assert.equal(s.cwd, starts().at(-1).cwd);
});

function codexFolders(t: Parameters<typeof temporary>[0], mode = '') {
  const context = fixture(t, mode), { sessions, root, a } = context;
  const [project, other] = ['project', 'other'].map(name => { const path = join(root, name); mkdirSync(path); return path; });
  const output = (s: ManagedSession) => sessions.buffers.get(s.id) ?? '', text = (s: ManagedSession) => s.transcript ? readFileSync(s.transcript, 'utf8') : '';
  const opened = async (name: string) => { const s = await sessions.start(a, project, name); await until(() => /TEST TERMINAL/.test(output(s))); return s; };
  const say = async (s: ManagedSession, request: string) => { sessions.input(s.id, `${request}\r`); await until(async () => { await sessions.poll(); return s.state === 'idle' && !!sessions['activities'].get(s.id)?.safe && text(s).includes(request); }); };
  const command = async (s: ManagedSession, line: string) => { const pattern = /NEW CONVERSATION|CONVERSATION RESUMED/g, seen = output(s).match(pattern)?.length ?? 0; sessions.input(s.id, `${line}\r`); await until(() => (output(s).match(pattern)?.length ?? 0) > seen); };
  const starts = () => readFileSync(join(a.directory, '.fixture-session-starts.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const translated = (message: string) => { for (const language of ['en', 'zh-CN'] as const) assert.doesNotMatch(localizeMessage(message, language).replace(/[‘“「].*?[’”」]/g, ''), /[가-힣]/); };
  return { ...context, project, other, output, text, opened, say, command, starts, translated };
}

test('Codex work follows /cd into the new conversation and its folder', async t => {
  const { sessions, store, root, project, other, output, opened, say, command, starts } = codexFolders(t), target = account(root, { provider: 'codex' }); store.state.accounts.push(target);
  const s = await opened('moves'); await say(s, 'first topic'); const first = s.nativeId!;
  await command(s, `/cd ${other}`); await sessions.poll(); assert.equal(s.nativeId, first, 'an unused conversation has no file to resume'); assert.equal(s.error, undefined);
  await say(s, 'second topic'); assert.notEqual(s.nativeId, first); assert.equal(s.codexBinding?.status, 'verified'); assert.equal(s.error, undefined);
  await sessions.poll(); assert.equal(s.cwd, other); assert.equal(readState(store).sessions[0].cwd, other);
  assert.equal((await sessions.switchPreview(target, [s.id])).sessions[0].reason, undefined);
  const second = s.nativeId!; await sessions.stop(s.id); await sessions.restart(s.id); await until(() => /Conversation resumed/.test(output(s)));
  const { args, cwd } = starts().at(-1); assert.deepEqual(args.slice(0, 2), ['resume', second]); assert.equal(args[args.indexOf('-C') + 1], other); assert.equal(cwd, other);
  // Codex keeps its current folder here, although the header of this conversation names the first one.
  await command(s, `/resume ${first}`); await say(s, 'third topic'); assert.equal(s.nativeId, first); assert.equal(s.cwd, other);
  await sessions.stop(s.id);
  const ledger = new UsageLedger(store.directory); t.after(() => ledger.close());
  const last = ledger.executions().filter(value => value.workId === s.id).sort((x, y) => x.startedAt - y.startedAt);
  assert.deepEqual(last.map(value => value.nativeId).filter((id, n, all) => id !== all[n - 1]), [first, second, first]);
  assert.equal(last[0].project, basename(project)); assert.equal(last.at(-1)!.project, basename(other)); assert.ok(last.every(value => value.endedAt !== null));
});

test('Codex work follows /cd before its first request', async t => {
  const { sessions, other, opened, say, command } = codexFolders(t), s = await opened('unused');
  await command(s, `/cd ${other}`); await say(s, 'first topic'); await sessions.poll();
  assert.equal(s.codexBinding?.status, 'verified'); assert.equal(s.error, undefined); assert.equal(s.cwd, other);
});

test('Codex work that ends right after the first request in another folder reconnects there', async t => {
  const { sessions, a, other, output, text, opened, say, command, starts } = codexFolders(t), s = await opened('quick end');
  await say(s, 'first topic'); const first = s.nativeId; await command(s, `/cd ${other}`); sessions.input(s.id, 'second topic\r');
  // No regular check runs between the request and the end.
  await until(() => readdirSync(join(a.directory, 'sessions')).some(name => /second topic/.test(readFileSync(join(a.directory, 'sessions', name), 'utf8'))));
  await sessions.stop(s.id); assert.notEqual(s.nativeId, first); assert.match(text(s), /second topic/); assert.equal(s.cwd, other); assert.equal(s.error, undefined);
  await sessions.restart(s.id); await until(() => /Conversation resumed/.test(output(s))); assert.equal(starts().at(-1).cwd, other);
});

test('Codex work that opened the conversation of another work keeps its own and names the other one', async t => {
  const { sessions, store, root, a, output, text, opened, say, command, starts, translated } = codexFolders(t), target = account(root, { provider: 'codex' }); store.state.accounts.push(target);
  const one = await opened('one'); await say(one, 'one topic'); await sessions.stop(one.id); const saved = structuredClone(one);
  const two = await opened('two'); await say(two, 'two topic'); const own = two.nativeId!, reason = async () => (await sessions.switchPreview(target, [two.id])).sessions[0].reason;
  await command(two, `/resume ${one.nativeId}`); await until(async () => { await sessions.poll(); return !!two.error; });
  assert.match(two.error!, /다른 작업 ‘one’의 대화/); translated(two.error!);
  sessions.input(two.id, 'asked in one\r'); await until(() => text(one).includes('asked in one'));
  for (let n = 0; n < 3; n++) await sessions.poll();
  assert.equal(two.nativeId, own); assert.equal(await reason(), two.error); assert.match(two.error!, /‘one’/); assert.deepEqual(one, saved);
  await command(two, `/resume ${own}`); await until(async () => { await sessions.poll(); return !two.error; });
  await sessions.poll(); assert.equal(await reason(), undefined, 'the requests kept by the other work do not hold this one');
  await say(two, 'two again'); assert.equal(await reason(), undefined); assert.equal(sessions.workHistoryError, undefined);
  await command(two, `/resume ${one.nativeId}`); await sessions.stop(two.id);
  assert.equal(two.state, 'stopped'); assert.equal(two.nativeId, own); assert.match(two.error!, /‘one’/); assert.equal(readState(store).sessions.find(item => item.id === two.id)!.error, two.error);
  await sessions.restart(two.id); await until(() => /Conversation resumed/.test(output(two))); assert.deepEqual(starts().at(-1).args.slice(0, 2), ['resume', own]); assert.equal(two.error, undefined);
  await command(two, `/resume ${one.nativeId}`); await until(async () => { await sessions.poll(); return !!two.error; });
  await command(two, '/new'); await until(async () => { await sessions.poll(); return !two.error; }); await say(two, 'new topic'); assert.notEqual(two.nativeId, own); assert.notEqual(two.nativeId, one.nativeId);
  await sessions.stop(two.id);
  const ledger = new UsageLedger(store.directory); t.after(() => ledger.close()); const executions = ledger.executions();
  assert.ok(executions.every(value => value.endedAt !== null));
  assert.deepEqual(executions.filter(value => value.workId === two.id).sort((x, y) => x.startedAt - y.startedAt).slice(0, 4).map(value => value.nativeId), [own, one.nativeId, own, one.nativeId]);
  const requests = readdirSync(join(a.directory, 'sessions')).filter(name => name.endsWith('.jsonl')).flatMap(name => readFileSync(join(a.directory, 'sessions', name), 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter((row, _, [header]) => { row.nativeId = header.payload.id; return row.payload.type === 'user_message'; }));
  assert.deepEqual(requests.map(row => row.payload.message).sort(), ['asked in one', 'new topic', 'one topic', 'two again', 'two topic']);
  for (const { nativeId, timestamp, payload } of requests)
    assert.equal(ledger.resolve({ provider: 'codex', nativeId, parentNativeId: null, at: Date.parse(timestamp), attribution: 'unknown', project: '' } as unknown as Parameters<UsageLedger['resolve']>[0]).workId, payload.message === 'one topic' ? one.id : two.id, payload.message);
});

for (const provider of ['claude', 'codex'] as const) test(`${provider} work that opened the conversation of another work names it as it is now`, async t => {
  const { sessions, output, opened, say } = provider === 'claude' ? claudeFolders(t) : codexFolders(t), one = await opened('one'); await say(one, 'one topic'); await sessions.stop(one.id);
  const two = await opened('two'); await say(two, 'two topic'); const own = two.nativeId, checked = async () => { for (let n = 0; n < 3; n++) await sessions.poll(); };
  sessions.input(two.id, `/resume ${one.nativeId}\r`); await until(() => /CONVERSATION RESUMED/.test(output(two))); await until(async () => { await sessions.poll(); return !!two.error; });
  sessions.rename(one.id, '결제 정리'); await checked(); assert.match(two.error!, /다른 작업 ‘결제 정리’의 대화/); assert.equal(two.nativeId, own);
  sessions.remove(one.id); await checked();
  // Claude work follows a conversation that no other work holds. Codex work needs its own execution marker in it.
  if (provider === 'claude') { assert.equal(two.nativeId, one.nativeId); assert.equal(two.error, undefined); }
  else { assert.equal(two.nativeId, own); assert.match(two.error!, /이 작업에서 시작하지 않은 대화/); }
});

test('Codex work without a conversation of its own says why the one it opened is not connected', async t => {
  const { sessions, store, text, opened, say, command, translated } = codexFolders(t, 'unsaved'), one = await opened('one'); await say(one, 'one topic'); await sessions.stop(one.id);
  const two = await opened('two'); await command(two, `/resume ${one.nativeId}`); sessions.input(two.id, 'asked in one\r'); await until(() => text(one).includes('asked in one'));
  for (let n = 0; n < 3; n++) { await sessions.poll(); assert.match(two.error ?? '', /다른 작업 ‘one’의 대화/); }
  await until(async () => { await sessions.poll(); return two.state === 'idle'; });
  assert.equal(two.nativeId, null); await sessions.stop(two.id); assert.match(two.error!, /‘one’/); translated(two.error!);
  await assert.rejects(sessions.restart(two.id), /다른 작업 ‘one’의 대화/); assert.match(readState(store).sessions.find(item => item.id === two.id)!.error!, /‘one’/);
});

test('Codex work that opened a conversation from outside the app says how to continue it', async t => {
  const { sessions, a, project, opened, say, command, translated } = codexFolders(t), id = randomUUID();
  const s = await opened('own'); await say(s, 'own topic'); const own = s.nativeId;
  writeFileSync(join(a.directory, 'sessions', `rollout-${id}.jsonl`), JSON.stringify({ type: 'session_meta', payload: { id, cwd: project, source: 'cli', originator: 'codex_cli_rs' } }) + '\n');
  await command(s, `/resume ${id}`); await until(async () => { await sessions.poll(); return !!s.error; });
  assert.equal(s.nativeId, own); assert.match(s.error!, /이 작업에서 시작하지 않은 대화.*대화 이어가기 명령 복사/); translated(s.error!);
});

test('Codex work continued in a moved folder follows /new there', async t => {
  const { root, sessions, a } = fixture(t);
  const project = join(root, 'project'), moved = join(root, 'moved'); mkdirSync(project);
  const s = await sessions.start(a, project, 'moved'), output = () => sessions.buffers.get(s.id) ?? '';
  const say = async (text: string) => { sessions.input(s.id, `${text}\r`); await until(async () => { await sessions.poll(); return !!sessions['activities'].get(s.id)?.safe && !!s.transcript && readFileSync(s.transcript, 'utf8').includes(text); }); };
  await until(() => /TEST TERMINAL/.test(output())); await say('before the move');
  const first = s.nativeId; await sessions.stop(s.id);
  renameSync(project, moved);
  await sessions.restart(s.id, sessionProjectDirectory(moved), undefined, undefined, true);
  await until(() => /Conversation resumed/.test(output())); await say('after the move');
  assert.equal(s.nativeId, first); assert.equal(s.cwd, moved);
  sessions.input(s.id, '/new\r'); await until(() => /NEW CONVERSATION/.test(output()));
  await say('new topic');
  assert.notEqual(s.nativeId, first); assert.equal(s.codexBinding?.status, 'verified'); assert.equal(s.error, undefined);
  await sessions.stop(s.id);
});

for (const change of ['close', 'remove', 'replace', 'unchanged']) test(`Codex restart rechecks discovery before resume on ${change}`, async t => {
  const { store, a, session, sessions, rollout } = setup(t);
  const original = rollout();
  session.nativeId = original.id; session.codexBinding!.status = 'verified';
  if (change === 'unchanged') session.transcript = original.path;
  store.save();
  let ran = false, next: NodeJS.Immediate | undefined;
  const actions: string[] = [];
  t.mock.method(sessions as any, 'conversation', async (action: string) => {
    actions.push(action);
    if (action === 'resume') throw new Error('resume reached');
    next = setImmediate(() => {
      ran = true;
      if (change === 'close') sessions.beginClosing();
      if (change === 'remove') store.commit({ accounts: [], sessions: [] });
      if (change === 'replace') { renameSync(a.directory, a.directory + '-original'); mkdirSync(a.directory); }
    });
    return { nativeId: original.id, transcript: original.path, codexBinding: session.codexBinding };
  });
  try {
    await assert.rejects(sessions.restart(session.id), change === 'unchanged' ? /resume reached/ : /종료|계정|변경|폴더/);
    assert.equal(ran, change !== 'unchanged');
    assert.deepEqual(actions, change === 'unchanged' ? ['discover', 'resume'] : ['discover']);
    assert.equal(sessions.terminals.size, 0);
    if (change === 'remove') assert.deepEqual(readState(store).sessions, []);
    else assert.equal(readState(store).sessions[0].transcript, original.path);
  } finally { if (next) clearImmediate(next); }
});

test('closing blocks a prepared restart from spawning or mutating after shutdown', async t => {
  const { store, a, session, sessions, rollout } = setup(t);
  store.state.settings.codexPath = resolve('tests/fixtures/fake-cli.mjs');
  const original = rollout(); session.nativeId = original.id; session.transcript = original.path; session.codexBinding!.status = 'verified'; store.save();
  let release!: () => void, entered!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; }), waiting = new Promise<void>(resolve => { entered = resolve; });
  t.mock.method(sessions as any, 'conversation', async () => { entered(); await held; return { nativeId: original.id, transcript: original.path, codexBinding: session.codexBinding }; });
  const restarting = sessions.restart(session.id), rejected = assert.rejects(restarting, /종료/);
  await waiting; sessions.beginClosing(); await sessions.shutdown();
  const saved = readFileSync(store.file), before = JSON.stringify(session);
  release(); await rejected;
  assert.equal(sessions.terminals.size, 0); assert.equal(JSON.stringify(session), before); assert.deepEqual(readFileSync(store.file), saved);
  assert.equal(existsSync(join(a.directory, '.fixture-session-starts.jsonl')), false);
  assert.throws(() => sessions.input(session.id, 'late\r'), /종료/);
});

test('shutdown reports final state publication failure without an unhandled exit callback', async t => {
  const { root, store, a, sessions, owners } = fixture(t, '', 'claude');
  const binary = join(root, 'owned-login-exit');
  writeFileSync(binary, `#!${process.execPath}\nprocess.on('SIGTERM',()=>setTimeout(()=>process.exit(0),30));console.log('OWNED READY');setInterval(()=>{},1000);\n`, { mode: 0o700 });
  store.state.settings.claudePath = binary;
  const login = await sessions.start(a, root, 'owned login', 'login');
  await until(() => /OWNED READY/.test(sessions.buffers.get(login.id) ?? ''));
  owners.splice(owners.indexOf(sessions), 1);
  t.mock.method(store, 'save', () => { throw new Error('Owned final persistence failure'); });
  await assert.rejects(sessions.shutdown(), /persistence/);
  assert.equal(sessions.terminals.size, 0); assert.equal((sessions as any).executions.size, 0);
  assert.equal(login.error, 'Owned final persistence failure');
  await sessions.jobs.close();
});

for (const mode of ['', 'modern', 'mixed']) test(`Codex ${mode || 'legacy'} public input receipts permit repeated padded turns and switching`, async t => {
  const { root, store, a, sessions } = fixture(t, mode), target = account(root, { provider: 'codex' });
  store.state.accounts.push(target);
  const session = await sessions.start(a, root, 'input receipts');
  await until(() => /TEST TERMINAL/.test(sessions.buffers.get(session.id) ?? ''));
  for (const input of ['  repeated prompt  ', '\u00a0repeated prompt\u3000', '\uFEFFpreserve BOM\uFEFF']) {
    sessions.input(session.id, `${input}\r`);
    await until(async () => { await sessions.poll(); return session.state === 'idle' && (sessions as any).activities.get(session.id)?.safe; });
  }
  const id = session.nativeId, source = session.transcript!, history = readFileSync(source);
  assert.ok(history.toString().includes('\uFEFFpreserve BOM\uFEFF'));
  if (!mode) {
    const messages = history.toString().split('\n').filter(Boolean).map(line => JSON.parse(line)).filter(row => row.payload?.type === 'user_message');
    assert.equal(messages[0].payload.turn_id, undefined); assert.equal(messages[1].payload.turn_id, undefined);
    assert.equal(messages[0].payload.message, 'repeated prompt'); assert.equal(messages[1].payload.message, 'repeated prompt');
  }
  await switchSelected(sessions, target);
  assert.equal(session.accountId, target.id); assert.equal(session.nativeId, id);
  assert.deepEqual(readFileSync(session.transcript!), history); assert.deepEqual(readFileSync(source), history);
});
for (const provider of ['codex', 'claude'] as const) {
  test(`${provider} drafts refuse all session switches without stopping PTYs or publishing destination history`, async t => {
    const { sessions, store, a, root } = fixture(t, '', provider);
    store.state.settings.claudePath = resolve('tests/fixtures/fake-cli.mjs');
    const target = account(root, { provider }); store.state.accounts.push(target);
    store.state.active[provider] = a.id;
    const first = await sessions.start(a, root, 'first'), second = await sessions.start(a, root, 'draft');
    await until(() => [first, second].every(s => /TEST TERMINAL/.test(sessions.buffers.get(s.id) ?? '')));
    for (const s of [first, second]) sessions.input(s.id, 'saved turn\r');
    await until(async () => { await sessions.poll(); return [first, second].every(s => s.state === 'idle' && s.hasInput && !!s.transcript); });
    const terminals = [first, second].map(s => sessions.terminals.get(s.id)), nativeIds = [first.nativeId, second.nativeId];
    const history = [first, second].map(s => readFileSync(s.transcript!));
    let stops = 0; const stop = sessions.stop.bind(sessions);
    sessions.stop = async (...args) => { stops++; return stop(...args); };
    sessions.input(second.id, 'valuable unsubmitted draft'); await sessions.poll();
    try {
      await assert.rejects(switchSelected(sessions, target), /입력/);
      assert.equal(stops, 0); assert.equal(store.state.active[provider], a.id);
      for (let i = 0; i < 2; i++) {
        const s = [first, second][i];
        assert.equal(s.accountId, a.id); assert.equal(s.nativeId, nativeIds[i]); assert.equal(sessions.terminals.get(s.id), terminals[i]);
        assert.deepEqual(readFileSync(s.transcript!), history[i]);
      }
      assert.ok(!existsSync(join(target.directory, provider === 'codex' ? 'sessions' : 'projects')));
      assert.ok(!readFileSync(store.file, 'utf8').includes('valuable unsubmitted draft'));
    } finally { sessions.stop = stop; }
    sessions.input(second.id, '\x7f'.repeat('valuable unsubmitted draft'.length));
    await switchSelected(sessions, target); assert.equal(first.accountId, target.id); assert.equal(second.accountId, target.id);
    assert.deepEqual([first.nativeId, second.nativeId], nativeIds);
  });
}

for (const issue of ['cross-id source', 'malformed target duplicate', 'divergent target duplicate', 'system-only source'] as const) test(`Claude ${issue} refuses the entire switch before stopping or publishing any session`, async t => {
  const { sessions, store, a, root } = fixture(t, '', 'claude');
  store.state.settings.claudePath = resolve('tests/fixtures/fake-cli.mjs');
  const target = account(root); store.state.accounts.push(target); store.state.active.claude = a.id;
  const first = await sessions.start(a, root, 'valid'), second = await sessions.start(a, root, 'invalid');
  await until(() => [first, second].every(s => /TEST TERMINAL/.test(sessions.buffers.get(s.id) ?? '')));
  sessions.input(first.id, 'saved turn\r'); if (issue !== 'system-only source') sessions.input(second.id, 'saved turn\r');
  await until(async () => { await sessions.poll(); return [first, second].every(s => s.state === 'idle' && (sessions as any).activities.get(s.id)?.safe); });
  let duplicate: string | undefined;
  if (issue === 'cross-id source') appendFileSync(second.transcript!, JSON.stringify({ type: 'system', sessionId: randomUUID() }) + '\n');
  else if (issue.includes('target')) {
    const folder = join(target.directory, 'projects', 'other-project'); mkdirSync(folder, { recursive: true });
    duplicate = join(folder, `${second.nativeId}.jsonl`);
    writeFileSync(duplicate, issue === 'malformed target duplicate' ? '{broken}\n' : readFileSync(second.transcript!, 'utf8').replace('saved turn', 'different turn'));
  }
  await sessions.poll();
  const terminals = [first, second].map(s => sessions.terminals.get(s.id)), history = [first, second].map(s => readFileSync(s.transcript!));
  const duplicateBytes = duplicate ? readFileSync(duplicate) : undefined, stop = sessions.stop.bind(sessions);
  let stops = 0; sessions.stop = async (...args) => { stops++; return stop(...args); };
  try {
    await assert.rejects(switchSelected(sessions, target), /세션 ID|읽을 수|형식|갈라|아직 메시지를 보내지 않아/);
    assert.equal(stops, 0); assert.equal(store.state.active.claude, a.id);
    for (const [i, s] of [first, second].entries()) {
      assert.equal(s.accountId, a.id); assert.equal(sessions.terminals.get(s.id), terminals[i]);
      assert.deepEqual(readFileSync(s.transcript!), history[i]);
      assert.equal(existsSync(join(target.directory, s.transcript!.slice(a.directory.length))), false);
    }
    if (duplicate) assert.deepEqual(readFileSync(duplicate), duplicateBytes);
    assert.equal(existsSync(join(target.directory, '.swapdesk-conversation-jobs')), false);
    assert.equal(existsSync(join(target.directory, '.swapdesk-publications')), false);
    sessions.input(first.id, '/status\r'); await until(() => /LOCAL COMMAND COMPLETE/.test(sessions.buffers.get(first.id) ?? ''));
  } finally { sessions.stop = stop; }
});

for (const provider of ['claude', 'codex'] as const) test(`${provider} PTY restart retains its latest live and stopped terminal dimensions`, async t => {
  const { sessions: unused, store, a, root, owners } = fixture(t, '', provider); await unused.shutdown();
  store.state.settings.claudePath = resolve('tests/fixtures/fake-cli.mjs');
  const starts: { cols?: number; rows?: number }[] = [];
  const factory: typeof pty.spawn = (command, args, options) => { starts.push({ cols: options?.cols, rows: options?.rows }); return pty.spawn(command, args, options); };
  const sessions = new Sessions(store, unused.providers, () => {}, () => {}, () => {}, unused.launcherEntry, factory); owners.push(sessions);
  const records = (kind: 'starts' | 'sizes') => {
    // The child can create the file before its first append reaches the reader.
    const file = join(a.directory, `.fixture-session-${kind}.jsonl`);
    return existsSync(file) ? readFileSync(file, 'utf8').split('\n').slice(0, -1) : [];
  };
  const session = await sessions.start(a, root, 'sized');
  await until(() => /TEST TERMINAL/.test(sessions.buffers.get(session.id) ?? ''));
  sessions.input(session.id, 'completed turn\r');
  await until(async () => { await sessions.poll(); return session.state === 'idle' && (sessions as any).activities.get(session.id)?.safe; });
  assert.deepEqual(starts[0], { cols: 120, rows: 32 });
  sessions.resize(session.id, 107, 37);
  assert.equal(sessions.terminals.get(session.id)?.cols, 107); assert.equal(sessions.terminals.get(session.id)?.rows, 37);
  await until(async () => {
    sessions.input(session.id, '/status\r'); await delay(25);
    const row = records('sizes').at(-1);
    if (row === undefined) return false;
    const size = JSON.parse(row); return size.cols === 107 && size.rows === 37;
  });
  await sessions.stop(session.id); await sessions.restart(session.id);
  assert.deepEqual(starts[1], { cols: 107, rows: 37 });
  await until(() => records('starts').length >= 2);
  let actual = JSON.parse(records('starts').at(-1)!);
  assert.deepEqual({ cols: actual.cols, rows: actual.rows }, { cols: 107, rows: 37 });
  await sessions.stop(session.id); sessions.resize(session.id, 83, 24); await sessions.restart(session.id);
  assert.deepEqual(starts[2], { cols: 83, rows: 24 });
  await until(() => records('starts').length >= 3);
  actual = JSON.parse(records('starts').at(-1)!);
  assert.deepEqual({ cols: actual.cols, rows: actual.rows }, { cols: 83, rows: 24 });
  const liveFailure = new Error('ioctl(2) failed, EBADF');
  t.mock.method(sessions.terminals.get(session.id)!, 'resize', () => { throw liveFailure; });
  assert.throws(() => sessions.resize(session.id, 99, 23), error => error === liveFailure);
  await sessions.stop(session.id); await sessions.restart(session.id);
  assert.deepEqual(starts[3], { cols: 99, rows: 23 });
  for (const [cols, rows] of [[0, 1], [1, 0], [1001, 1], [1, 1001], [NaN, 1], [1.5, 1]]) assert.throws(() => sessions.resize(session.id, cols, rows), /크기/);
  sessions.resize(session.id, 1, 1000); assert.equal(sessions.terminals.get(session.id)?.cols, 1); assert.equal(sessions.terminals.get(session.id)?.rows, 1000);
  const bounded = boundedTerminalSize(5000, 0); sessions.resize(session.id, bounded.cols, bounded.rows);
  assert.equal(sessions.terminals.get(session.id)?.cols, 1000); assert.equal(sessions.terminals.get(session.id)?.rows, 1);
  await sessions.stop(session.id);
  store.commit({ sessions: store.state.sessions.filter(s => s !== session) }, () => { store.state.sessions = store.state.sessions.filter(s => s !== session); sessions.forget([session]); });
  assert.equal((sessions as any).dimensions.has(session.id), false);
  assert.throws(() => sessions.resize(session.id, 90, 30), /작업을 찾을 수 없/); assert.equal((sessions as any).dimensions.has(session.id), false);
});

test('Codex work is ready as soon as the CLI says so, before its conversation is read', async t => {
  const { sessions, a, root } = fixture(t);
  const session = await sessions.start(a, root, 'ready');
  await until(() => session.state === 'idle');
  // The CLI creates the file of a new conversation with its first request.
  assert.equal(session.transcript, null);
  assert.equal((sessions as any).activities.get(session.id)?.safe, false);
  sessions.input(session.id, 'first request\r');
  await until(async () => { await sessions.poll(); return !!session.transcript && session.state === 'idle'; });
  await sessions.stop(session.id);
  await sessions.restart(session.id);
  await until(() => session.state === 'idle');
});

test('a startup paste waits for the actual PTY mode and keeps earlier UTF-8 input exactly once', async t => {
  const { sessions, a, root } = fixture(t, 'defer-raw');
  const session = await sessions.start(a, root, 'startup'), { id } = session;
  await until(() => !!sessions.buffers.get(id)?.includes('Preparing terminal'));
  const terminal = sessions.terminals.get(id)!, writes = t.mock.method(terminal, 'write');
  const mode = () => volumeAddon()!.terminalInputMode!((terminal as pty.IPty & { fd: number }).fd);
  const canonical = mode();
  assert.ok(canonical && canonical.limit === 1024 && canonical.cr);
  const first = '한'.repeat(250), rest = '👩‍💻e\u0301'.repeat(24);
  assert.equal(sessions.input(id, first), true);
  const held = sessions.input(id, rest + '\r');
  assert.ok(held instanceof Promise);
  assert.equal(sessions.input(id, rest + '\r'), false);
  assert.equal(sessions.input(id, '\r'), false);
  await delay(30);
  assert.equal(writes.mock.callCount(), 1);
  assert.equal(session.hasInput, undefined);
  writeFileSync(join(a.directory, '.fixture-enable-raw'), '');
  assert.equal(await held, true);
  assert.equal(mode(), 0);
  assert.equal(writes.mock.callCount(), 2);
  assert.equal(session.hasInput, true);
  await until(async () => { await sessions.poll(); return !!session.transcript && session.state === 'idle'; });
  const events = readFileSync(session.transcript!, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(events.filter(e => e.payload?.type === 'user_message').map(e => e.payload.message), [first + rest]);
});

test('a canonical UTF-8 correction matches the actual receipt before an account switch', async t => {
  const { sessions, store, a, root } = fixture(t, 'defer-raw'), target = account(root, { provider: 'codex' });
  store.state.accounts.push(target);
  const session = await sessions.start(a, root, 'startup correction'), { id } = session;
  await until(() => !!sessions.buffers.get(id)?.includes('Preparing terminal'));
  const generation = sessions.liveGenerations()[id];
  for (const input of ['가'.repeat(341), '\x15', 'e\u0301', '\x7f', 'ä👩‍💻', '\x7f', '🌊한', '\x7f', '글\r']) {
    assert.equal(sessions.input(id, input, generation), true);
  }
  assert.equal((await sessions.switchPreview(target, [id])).sessions[0].eligible, false);
  writeFileSync(join(a.directory, '.fixture-enable-raw'), '');
  await until(() => !!sessions.buffers.get(id)?.includes('OK · test reply'));
  await sessions.poll('direct');
  const events = readFileSync(session.transcript!, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(events.filter(e => e.payload?.type === 'user_message').map(e => e.payload.message), ['eä👩‍🌊글']);
  assert.equal((await sessions.switchPreview(target, [id])).sessions[0].eligible, true);
});

test('a conflicting canonical key blocks switching across rejected edits until the actual line clears', async t => {
  const { sessions, store, a, root } = fixture(t, 'defer-raw'), target = account(root, { provider: 'codex' });
  store.state.accounts.push(target);
  const { id } = await sessions.start(a, root, 'uncertain startup edit');
  await until(() => !!sessions.buffers.get(id)?.includes('Preparing terminal'));
  const generation = sessions.liveGenerations()[id], tracker: SessionActivity = (sessions as any).activities.get(id);
  const input = (data: string) => sessions.input(id, data, generation);
  assert.equal(input('A'), true); assert.equal(input('\b'), true);
  assert.equal(tracker.inputState, 'unknown');
  assert.match((await sessions.switchPreview(target, [id])).sessions[0].reason!, /입력 상태/);
  assert.equal(sessions.input(id, '\x15', generation + 1), false);
  const binding = volumeAddon()!;
  const missing = t.mock.method(binding as Required<typeof binding>, 'terminalInputMode', () => null);
  assert.throws(() => input('x'.repeat(255)), /입력 모드/);
  missing.mock.restore();
  const failed = t.mock.method(sessions.terminals.get(id)!, 'write', () => { throw new Error('fixture write failure'); });
  assert.throws(() => input('\x15'), /fixture write failure/);
  failed.mock.restore();
  assert.equal(tracker.inputState, 'unknown');
  assert.equal(input('\x15'), true); assert.equal(tracker.inputState, 'empty');
  assert.equal(input('A'), true); assert.equal(input('\b'), true); assert.equal(input('B\r'), true);
  assert.equal(tracker.busy, true);
  writeFileSync(join(a.directory, '.fixture-enable-raw'), '');
  await until(() => !!sessions.buffers.get(id)?.includes('OK · test reply'));
  await sessions.poll();
  assert.equal((await sessions.switchPreview(target, [id])).sessions[0].eligible, true);
});

test('a changed paste mode refuses even short unwrapped lines before any byte is sent', async t => {
  const { sessions, a, root } = fixture(t, 'defer-raw');
  const session = await sessions.start(a, root, 'multiline startup'), { id } = session;
  await until(() => !!sessions.buffers.get(id)?.includes('Preparing terminal'));
  const writes = t.mock.method(sessions.terminals.get(id)!, 'write');
  const generation = sessions.liveGenerations()[id];
  const held = sessions.input(id, 'first\rsecond', generation, true);
  assert.ok(held instanceof Promise);
  writeFileSync(join(a.directory, '.fixture-enable-brackets'), '');
  await assert.rejects(held, { code: 'conflict', retryable: false, message: /여러 줄/ });
  assert.match(sessions.buffer(id).data, /\x1b\[\?2004h/);
  assert.equal(writes.mock.callCount(), 0);
  assert.equal(session.hasInput, undefined);
  writeFileSync(join(a.directory, '.fixture-enable-raw'), '');
  await until(() => !!sessions.buffers.get(id)?.includes('TEST TERMINAL'));
  assert.equal(sessions.input(id, '\x1b[200~first\rsecond\x1b[201~', generation), true);
  assert.equal(writes.mock.callCount(), 1);
});

test('a Claude draft set aside with Ctrl+S blocks an account switch until it is sent', async t => {
  const { sessions, store, a, root } = fixture(t, '', 'claude'), target = account(root, { provider: 'claude' });
  store.state.accounts.push(target);
  const session = await sessions.start(a, root, 'stashed draft'), { id } = session;
  const idle = () => until(async () => { await sessions.poll(); return session.state === 'idle' && !(sessions as any).activities.get(id).busy; });
  const row = async () => (await sessions.switchPreview(target, [id])).sessions[0];
  await until(() => !!sessions.buffers.get(id)?.includes('TEST TERMINAL'));
  sessions.input(id, 'question\r'); await idle(); assert.equal((await row()).eligible, true);
  for (const key of ['draft', '\x13']) { sessions.input(id, key); assert.match((await row()).reason!, /전송하지 않은 입력/); }
  sessions.input(id, 'another question\r'); await idle();
  assert.match((await row()).reason!, /전송하지 않은 입력/);
  sessions.input(id, '\r'); await idle(); assert.equal((await row()).eligible, true);
  const rows = readFileSync(session.transcript!, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(rows.filter(item => item.type === 'user').map(item => item.message.content), ['question', 'another question', 'draft']);
});

test('clearing a Claude line counts as an empty input only when the draft fits the terminal width', async t => {
  const { sessions, store, a, root } = fixture(t, '', 'claude'), target = account(root, { provider: 'claude' });
  store.state.accounts.push(target);
  const session = await sessions.start(a, root, 'wide draft', 'work', undefined, { cols: 160, rows: 32 }), { id } = session;
  const row = async () => (await sessions.switchPreview(target, [id])).sessions[0];
  await until(() => !!sessions.buffers.get(id)?.includes('TEST TERMINAL'));
  sessions.input(id, 'question\r'); await until(async () => { await sessions.poll(); return (await row()).eligible; });
  for (const key of ['가'.repeat(60), '\x15']) sessions.input(id, key);
  assert.equal((await row()).eligible, true);
  sessions.resize(id, 100, 32);
  for (const key of ['가'.repeat(60), '\x15']) sessions.input(id, key);
  assert.match((await row()).reason!, /Ctrl\+C/);
});

test('a refused switch says how to settle the input, and doing so allows it', async t => {
  for (const provider of ['claude', 'codex'] as const) {
    const { sessions, store, a, root } = fixture(t, '', provider), target = account(root, { provider });
    store.state.accounts.push(target);
    const session = await sessions.start(a, root, 'keyboard only'), { id } = session;
    const row = async () => { await sessions.poll(); return (await sessions.switchPreview(target, [id])).sessions[0]; };
    const press = (...keys: string[]) => { for (const key of keys) assert.equal(sessions.input(id, key), true); };
    const eligible = () => until(async () => (await row()).eligible);
    await until(() => !!sessions.buffers.get(id)?.includes('TEST TERMINAL'));
    press('question', '\r'); await eligible();
    press('\t'); assert.equal((await row()).eligible, provider === 'codex', 'Claude may have accepted its suggestion');
    press('\x1b[A');
    assert.match((await row()).reason!, /글자를 하나 입력하고 Ctrl\+C를 한 번/); press('x', '\x03'); assert.equal((await row()).eligible, true, provider);
    press('\x1b[A', '\x1b[B');
    assert.match((await row()).reason!, /새 질문을 보내면/); press('\x7f'.repeat(40), 'next question', '\r', 'typed ahead', '\x7f'.repeat(11)); await eligible();
    const sent = readFileSync(session.transcript!, 'utf8').trim().split('\n').map(line => JSON.parse(line)).flatMap(item => item.type === 'user' ? [item.message.content] : item.payload?.type === 'user_message' ? [item.payload.message] : []);
    assert.deepEqual(sent, ['question', 'next question']);
    const preview = await sessions.switchPreview(target, [id]); await sessions.switchExecute(preview.id, preview.revision);
    assert.equal(sessions.get(id).accountId, target.id);
    await sessions.stop(id);
  }
});

test('a held input cannot cross an account switch or be replayed after shutdown', async t => {
  const { sessions, store, a, root } = fixture(t), target = account(root, { provider: 'codex' });
  store.state.accounts.push(target);
  const session = await sessions.start(a, root, 'held input'), { id } = session;
  await until(() => !!sessions.buffers.get(id)?.includes('TEST TERMINAL'));
  assert.equal(sessions.input(id, 'original\r'), true);
  await until(async () => { await sessions.poll(); return session.state === 'idle' && !!session.transcript; });
  const preview = await sessions.switchPreview(target, [id]);
  assert.equal(preview.sessions[0].eligible, true);
  const binding = volumeAddon()!;
  t.mock.method(binding as Required<typeof binding>, 'terminalInputMode', () => ({ limit: 1024, cr: true, lf: true }));
  const writes = t.mock.method(sessions.terminals.get(id)!, 'write');
  const previous = sessions.liveGenerations()[id], paste = 'x'.repeat(1200) + '\r';
  const held = sessions.input(id, paste, previous);
  assert.throws(() => sessions.holdSwitchInput({ type: 'session.switch.execute', previewId: preview.id, revision: preview.revision }), /터미널 입력을 확인/);
  assert.equal((sessions as any).executions.get(id).inputWait.signal.aborted, false);
  const switching = sessions.switchExecute(preview.id, preview.revision);
  assert.equal(await held, false);
  assert.equal((await switching)?.status, 'complete');
  assert.equal(session.accountId, target.id);
  assert.equal(writes.mock.callCount(), 0);
  const next = t.mock.method(sessions.terminals.get(id)!, 'write');
  assert.equal(sessions.input(id, 'tail\r', previous), false);
  const closing = sessions.input(id, paste, sessions.liveGenerations()[id]);
  sessions.beginClosing();
  assert.equal(await closing, false);
  assert.equal(next.mock.callCount(), 0);
});

test('the live PTY controls full-line edits and releases width data on mode change and stop', async t => {
  const { sessions, a, root } = fixture(t, '', 'claude');
  writeFileSync(join(a.directory, '.fixture-login-mode'), 'pending');
  const { id } = await sessions.start(a, root, 'line editing', 'login');
  await until(() => !!sessions.buffers.get(id)?.includes('Paste code'));
  const terminal = sessions.terminals.get(id)!;
  const binding = volumeAddon()!;
  const mode = binding.terminalInputMode!((terminal as pty.IPty & { fd: number }).fd);
  assert.ok(mode && mode.utf8 && mode.flush && mode.limit === 1024);
  assert.deepEqual([mode.erase, mode.kill, mode.interrupt, mode.literal], [127, 21, 3, 22]);
  const writes = t.mock.method(terminal, 'write', () => {});
  const execution = (sessions as any).executions.get(id);
  for (const key of ['\x7f', '\x15', '\x03']) {
    assert.equal(sessions.input(id, '한'.repeat(341)), true);
    assert.equal(sessions.input(id, key), true);
    assert.equal(execution.line?.bytes ?? 0, key === '\x7f' ? 1020 : 0);
    assert.equal(sessions.input(id, '가\r'), true);
    assert.equal(execution.line, undefined);
  }
  assert.equal(writes.mock.callCount(), 9);
  assert.equal(sessions.input(id, '가'), true);
  const before = execution.line;
  assert.ok(before.widths && before.expiry);
  const changed = t.mock.method(binding as Required<typeof binding>, 'terminalInputMode', () => 0);
  assert.equal(sessions.input(id, '\x15'), true);
  assert.equal(execution.line, undefined);
  assert.equal(before.widths, 0);
  assert.equal(before.expiry, undefined);
  changed.mock.restore();
  assert.equal(sessions.input(id, '나'), true);
  const ending = execution.line;
  assert.ok(ending.widths && ending.expiry);
  await sessions.stop(id);
  assert.equal(ending.widths, 0);
  assert.equal(ending.expiry, undefined);
});

test('canonical input keeps room for Enter and rejects the whole frame on timeout or unavailable mode', async t => {
  const { sessions, a, root } = fixture(t, '', 'claude');
  const mode = join(a.directory, '.fixture-login-mode');
  writeFileSync(mode, 'pending');
  const { id } = await sessions.start(a, root, 'pending', 'login');
  await until(() => !!sessions.buffers.get(id)?.includes('Paste code'));
  const generation = sessions.liveGenerations()[id], terminal = sessions.terminals.get(id)!;
  const writes = t.mock.method(terminal, 'write', () => {});
  const binding = volumeAddon()!;
  const status = t.mock.method(binding as Required<typeof binding>, 'terminalInputMode');
  await delay(60);
  assert.equal(status.mock.callCount(), 0);
  assert.equal(sessions.input(id, '가'.repeat(341)), true);
  assert.equal(sessions.input(id, '\r'), true);
  assert.equal(sessions.input(id, 'x'.repeat(1023) + '\r'), true);
  const paste = '\x1b[200~' + 'x'.repeat(1012) + '\x1b[201~';
  const held = sessions.input(id, paste, generation);
  assert.ok(held instanceof Promise);
  assert.throws(() => sessions.submitLoginCode(id, 'fixture', generation), /잘릴/);
  await assert.rejects(held, { code: 'conflict', retryable: false, message: /잘릴/ });
  assert.throws(() => sessions.submitLoginCode(id, '가'.repeat(342), generation), /잘릴/);
  const polls = status.mock.callCount();
  await delay(60);
  assert.equal(status.mock.callCount(), polls);
  status.mock.mockImplementation(() => null);
  assert.throws(() => sessions.input(id, paste), /입력 모드/);
  status.mock.mockImplementation(() => { throw new Error('unavailable'); });
  assert.throws(() => sessions.input(id, paste), /입력 모드/);
  assert.equal(writes.mock.callCount(), 3);
  assert.equal(sessions.input(id, 'short\r'), true);
  status.mock.restore();
  const legacy = t.mock.property(binding, 'terminalInputMode', undefined);
  try {
    assert.throws(() => sessions.input(id, paste), /입력 모드/);
    assert.throws(() => sessions.submitLoginCode(id, '가'.repeat(342), generation), /입력 모드/);
  } finally { legacy.mock.restore(); }
  const cancelled = sessions.input(id, paste, generation);
  await sessions.stop(id);
  assert.equal(await cancelled, false);
  writeFileSync(mode, 'code');
  await sessions.restart(id);
  await until(() => !!sessions.buffers.get(id)?.includes('Paste code'));
  assert.equal(sessions.input(id, paste, generation), false);
  assert.equal(writes.mock.callCount(), 4);
  sessions.submitLoginCode(id, 'fixture-pasted-code#state', sessions.liveGenerations()[id]);
  await until(() => existsSync(join(a.directory, '.fixture-code-received')));
});

test('a closed login TTY retains the viewport and refuses input before node-pty reports exit', { timeout: 15_000 }, async t => {
  const { sessions, a, root } = fixture(t, '', 'claude');
  const mode = join(a.directory, '.fixture-login-mode');
  writeFileSync(mode, 'code');
  const { id } = await sessions.start(a, root, 'login', 'login');
  await until(() => !!sessions.buffers.get(id)?.includes('Paste code'));
  const generation = sessions.liveGenerations()[id];
  const checkClose = (current: number) => new Promise<void>((resolve, reject) => {
    const terminal = sessions.terminals.get(id) as pty.IPty & { on(event: 'close', fn: () => void): void };
    terminal.on('close', () => {
      try {
        assert.equal(sessions.terminals.get(id), terminal);
        sessions.resize(id, 92, 26);
        assert.equal(sessions.input(id, 'late', current), false);
        assert.throws(() => sessions.submitLoginCode(id, 'late', current), /로그인 세션이 없습니다/);
        assert.equal(sessions.buffer(id).generation, undefined);
        assert.equal(sessions.liveGenerations()[id], undefined);
        resolve();
      } catch (error) { reject(error); }
    });
  });
  const failed = checkClose(generation);
  sessions.submitLoginCode(id, 'invalid-fixture-code', generation);
  await failed;
  await until(() => sessions.get(id).loginState === 'error');
  writeFileSync(mode, 'pending');
  await sessions.restart(id);
  const replacement = sessions.terminals.get(id)!;
  assert.deepEqual([replacement.cols, replacement.rows], [92, 26]);
  const current = sessions.liveGenerations()[id];
  assert.equal(current, generation + 1);
  const liveFailure = new Error('owned write failure');
  t.mock.method(replacement, 'write', () => { throw liveFailure; });
  assert.equal(sessions.input(id, 'old', generation), false);
  assert.throws(() => sessions.submitLoginCode(id, 'old', generation), /로그인 세션이 없습니다/);
  assert.throws(() => sessions.input(id, 'live', current), error => error === liveFailure);
  assert.throws(() => sessions.submitLoginCode(id, 'live', current), error => error === liveFailure);
  await Promise.all([checkClose(current), sessions.stop(id)]);
  assert.equal(sessions.get(id).loginState, 'cancelled');
});

test('two PTY switches prepare each selected profile once per request and recheck identity before each spawn', async t => {
  const { root, store, a, sessions } = fixture(t, '', 'claude');
  const target = account(root); store.state.accounts.push(target);
  const workspace = new SharedWorkspace(root, store.directory, sessions.launcherEntry, profile => sessions.providers.verify(profile));
  Object.defineProperty(sessions, 'workspace', { value: workspace });
  const rows = [await sessions.start(a, root, 'first'), await sessions.start(a, root, 'second')];
  await until(() => rows.every(row => /TEST TERMINAL/.test(sessions.buffers.get(row.id) ?? '')));
  for (const row of rows) sessions.input(row.id, 'completed turn\r');
  await until(async () => { await sessions.poll(); return rows.every(row => (sessions as any).activities.get(row.id)?.safe); });
  const prepare = t.mock.method(workspace, 'prepare');
  const preview = await sessions.switchPreview(target, rows.map(row => row.id));
  assert.deepEqual(preview.sessions.map(row => row.reason), [undefined, undefined]);
  assert.equal(prepare.mock.callCount(), 0);
  assert.equal(existsSync(join(target.directory, `.swapdesk-workspace-originals-${target.id}`)), false);
  const identity = t.mock.method(sessions.providers, 'assertExecutionIdentity');
  const switched = await sessions.switchExecute(preview.id, preview.revision, async () => { await workspace.prepare(target); });
  assert.equal(switched?.status, 'complete');
  assert.deepEqual(prepare.mock.calls.map(call => call.arguments[0].id), [target.id, a.id]);
  assert.deepEqual(identity.mock.calls.map(call => call.arguments[0].id), [target.id, target.id]);
  assert.ok(rows.every(row => row.accountId === target.id && sessions.terminals.has(row.id)));
});

test('independent work sessions and login retry retain their own dimensions and forget removes them', async t => {
  const { sessions, store, a, root } = fixture(t, '', 'claude'); store.state.settings.claudePath = resolve('tests/fixtures/fake-cli.mjs');
  const target = account(root); store.state.accounts.push(target);
  const first = await sessions.start(a, root, 'wide'), second = await sessions.start(a, root, 'narrow');
  await until(() => [first, second].every(s => /TEST TERMINAL/.test(sessions.buffers.get(s.id) ?? '')));
  for (const session of [first, second]) sessions.input(session.id, 'completed turn\r');
  await until(async () => { await sessions.poll(); return [first, second].every(s => s.state === 'idle' && (sessions as any).activities.get(s.id)?.safe); });
  sessions.resize(first.id, 170, 29); sessions.resize(second.id, 83, 24);
  await switchSelected(sessions, target);
  assert.equal(sessions.terminals.get(first.id)?.cols, 170); assert.equal(sessions.terminals.get(first.id)?.rows, 29);
  assert.equal(sessions.terminals.get(second.id)?.cols, 83); assert.equal(sessions.terminals.get(second.id)?.rows, 24);
  await until(() => {
    const file = join(target.directory, '.fixture-session-starts.jsonl'); if (!existsSync(file)) return false;
    const sizes = readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    return [[first, 170, 29], [second, 83, 24]].every(([session, cols, rows]) => sizes.some(size => size.args.some((arg: string) => arg.includes((session as ManagedSession).nativeId!)) && size.cols === cols && size.rows === rows));
  });
  writeFileSync(join(a.directory, '.fixture-login-mode'), 'pending');
  const login = await sessions.start(a, root, 'login', 'login');
  sessions.resize(login.id, 91, 21); await sessions.stop(login.id); await sessions.restart(login.id);
  assert.equal(sessions.terminals.get(login.id)?.cols, 91); assert.equal(sessions.terminals.get(login.id)?.rows, 21);
  await sessions.stop(login.id);
  store.commit({ sessions: store.state.sessions.filter(s => s !== login) }, () => { store.state.sessions = store.state.sessions.filter(s => s !== login); sessions.forget([login]); });
  assert.equal((sessions as any).dimensions.has(login.id), false);
});
test('removed account objects cannot register work or login PTYs or restart saved sessions', async t => {
  const { sessions, store, a, root, session } = setup(t), accounts = store.state.accounts; store.state.accounts = [];
  try {
    for (const kind of ['work', 'login'] as const) await assert.rejects(sessions.start(a, root, 'Removed', kind), /등록 정보/);
    await assert.rejects(sessions.restart(session.id), /계정을 찾을 수/);
    assert.equal(store.state.sessions.length, 1); assert.equal(sessions.terminals.size, 0);
  } finally { store.state.accounts = accounts; }
});

test('Claude managed restart refuses an incomplete publication without spawning or deleting conversation bytes', async t => {
  const { sessions, store, a, root } = fixture(t, '', 'claude'); store.state.settings.claudePath = resolve('tests/fixtures/fake-cli.mjs');
  const s = await sessions.start(a, root, 'Claude recovery'); await until(async () => { await sessions.poll(); return s.state === 'idle' && !!s.transcript; });
  await sessions.stop(s.id);
  const path = s.transcript!, old = readFileSnapshot(a.directory, path)!;
  const bytes = Buffer.concat([old.bytes, Buffer.from(JSON.stringify({ type: 'system', sessionId: s.nativeId }) + '\n')]);
  const receipt = prepareFilePublication(a.directory, path, bytes, old).publish()!; invalidatePublication(a.directory, receipt);
  await assert.rejects(sessions.restart(s.id), /중단|충돌/);
  assert.equal(sessions.terminals.size, 0); assert.deepEqual(readFileSync(path), bytes); assert.equal(s.accountId, a.id);
});

test('Claude restart discovers an unpersisted original and never starts a missing conversation', async t => {
  const { store, a, root, owners, sessions: previousOwner } = fixture(t, '', 'claude');
  store.state.settings.claudePath = resolve('tests/fixtures/fake-cli.mjs');
  const id = randomUUID(), directory = join(a.directory, 'projects', 'owned'); mkdirSync(directory, { recursive: true });
  const path = join(directory, `${id}.jsonl`), bytes = JSON.stringify({ type: 'user', sessionId: id, message: { role: 'user', content: 'synthetic turn' } }) + '\n';
  writeFileSync(path, bytes);
  const s: ManagedSession = { id: randomUUID(), kind: 'work', provider: 'claude', accountId: a.id, name: 'Recovered', cwd: root, nativeId: id, transcript: null, hasInput: true, state: 'stopped', startedAt: Date.now() };
  store.state.sessions.push(s); store.save();
  await previousOwner.shutdown();
  const restored = new Store(store.directory), session = restored.state.sessions.find(item => item.id === s.id)!;
  const sessions = new Sessions(restored, new Providers(root, () => restored.state.settings, profileGuard(root, restored.directory, () => restored.state.accounts)), () => {}, () => {}, () => {}); owners.push(sessions);
  await sessions.restart(session.id);
  assert.equal(session.transcript, path); assert.equal(session.nativeId, id);
  await sessions.stop(session.id);
  assert.ok(readFileSync(path, 'utf8').startsWith(bytes));
  rmSync(path);
  session.transcript = null;
  for (const hasInput of [true, false, undefined]) {
    session.hasInput = hasInput;
    await assert.rejects(sessions.restart(session.id), /원본|기록/);
    assert.equal(sessions.terminals.size, 0); assert.equal(session.nativeId, id);
  }
});

test('managed Claude restart refuses divergent, foreign, linked and malformed originals before spawning', async t => {
  const { sessions, store, a, root } = fixture(t, '', 'claude'); store.state.settings.claudePath = resolve('tests/fixtures/fake-cli.mjs');
  const id = randomUUID(), s: ManagedSession = { id: randomUUID(), kind: 'work', provider: 'claude', accountId: a.id, name: 'Rejected original', cwd: root, nativeId: id, transcript: null, hasInput: true, state: 'stopped', startedAt: Date.now() };
  store.state.sessions.push(s);
  const directory = join(a.directory, 'projects', 'first'), duplicate = join(a.directory, 'projects', 'second');
  mkdirSync(directory, { recursive: true }); mkdirSync(duplicate);
  const path = join(directory, `${id}.jsonl`), second = join(duplicate, `${id}.jsonl`), bytes = JSON.stringify({ type: 'user', sessionId: id, message: { role: 'user', content: 'first' } }) + '\n';
  writeFileSync(path, bytes); writeFileSync(second, bytes.replace('first', 'divergent'));
  await assert.rejects(sessions.restart(s.id), /갈라/); assert.equal(sessions.terminals.size, 0); assert.equal(readFileSync(path, 'utf8'), bytes);
  rmSync(second); writeFileSync(path, bytes + '{broken}\n'); await assert.rejects(sessions.restart(s.id), /형식/); assert.equal(sessions.terminals.size, 0);
  const foreign = account(root), outside = join(foreign.directory, `${id}.jsonl`); writeFileSync(outside, bytes);
  rmSync(path); s.transcript = outside; await assert.rejects(sessions.restart(s.id), /밖/);
  s.transcript = path; symlinkSync(outside, path); await assert.rejects(sessions.restart(s.id), /기록|파일/);
  assert.equal(sessions.terminals.size, 0); assert.equal(readFileSync(outside, 'utf8'), bytes); assert.equal(s.nativeId, id);
});

test('local commands, menu cancellation and empty Enter preserve idle and allow same-ID transfer', async t => {
  const { sessions, store, a, root } = fixture(t), target = account(root, { provider: 'codex' }); store.state.accounts.push(target);
  const s = await sessions.start(a, root, 'local'); await until(() => /TEST TERMINAL/.test(sessions.buffers.get(s.id) ?? ''));
  sessions.input(s.id, 'first turn\r'); await until(async () => { await sessions.poll(); return s.state === 'idle' && !!s.transcript; });
  const id = s.nativeId;
  for (const data of ['/status\r', '/diff\r', '/model\r', '\x1b', '\r', '  \r']) {
    sessions.input(s.id, data); await sessions.poll(); assert.equal(s.state, 'idle');
  }
  await switchSelected(sessions, target); assert.equal(s.accountId, target.id); assert.equal(s.nativeId, id);
});
test('a session that starts work after preflight stays alive when earlier sessions have already moved', async t => {
  const { sessions, store, a, root } = fixture(t), target = account(root, { provider: 'codex' }); store.state.accounts.push(target);
  store.state.active.codex = a.id;
  const first = await sessions.start(a, root, 'first'), second = await sessions.start(a, root, 'second'), third = await sessions.start(a, root, 'third');
  await until(async () => { await sessions.poll(); return [first, second, third].every(s => s.state === 'idle'); });
  const terminal = sessions.terminals.get(second.id)!, lastTerminal = sessions.terminals.get(third.id)!;
  const nativeId = second.nativeId, path = second.transcript!, before = readFileSync(path);
  const stop = sessions.stop.bind(sessions);
  let entered!: () => void, release!: () => void;
  const waiting = new Promise<void>(r => { entered = r; }), gate = new Promise<void>(r => { release = r; });
  sessions.stop = async (id, switching) => { if (id === first.id && switching) { entered(); await gate; } return stop(id, switching); };
  let kills = 0; const kill = terminal.kill.bind(terminal);
  terminal.kill = signal => { kills++; kill(signal); };
  const switching = switchSelected(sessions, target);
  try {
    await waiting;
    const turn = randomUUID();
    appendFileSync(path, JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', turn_id: turn } }) + '\n');
    await sessions.discover(second, a); assert.equal(second.state, 'busy');
    release();
    await assert.rejects(switching, /응답 또는 도구 실행/);
    assert.equal(kills, 0); assert.equal(sessions.terminals.get(second.id), terminal); assert.notEqual(sessions.terminals.get(third.id), lastTerminal);
    assert.equal(first.accountId, target.id); assert.equal(second.accountId, a.id); assert.equal(third.accountId, target.id);
    assert.equal(second.nativeId, nativeId); assert.equal(second.state, 'busy'); assert.ok(readFileSync(path).subarray(0, before.length).equals(before));
    assert.equal(readState(store).active.codex, a.id);
    appendFileSync(path, JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete', turn_id: turn } }) + '\n');
    await sessions.poll(); const operation = store.state.switchOperations!.at(-1)!;
    const movedThird = sessions.terminals.get(third.id);
    await sessions.switchRetry(operation.id, [second.id], operation.revision);
    assert.equal(second.accountId, target.id); assert.equal(third.accountId, target.id); assert.equal(sessions.terminals.get(third.id), movedThird); assert.equal(store.state.active.codex, a.id);
  } finally { release(); terminal.kill = kill; sessions.stop = stop; await switching.catch(() => {}); }
});
test('delayed native start, active local commands and a late prior completion cannot permit any switch stop', async t => {
  const { sessions, store, a, root } = fixture(t, 'delayed'), target = account(root, { provider: 'codex' }); store.state.accounts.push(target);
  const s = await sessions.start(a, root, 'delayed'); await until(() => /TEST TERMINAL/.test(sessions.buffers.get(s.id) ?? '')); await sessions.poll();
  const terminal = sessions.terminals.get(s.id), path = s.transcript!;
  sessions.input(s.id, 'delayed work\r');
  await assert.rejects(switchSelected(sessions, target)); assert.equal(sessions.terminals.get(s.id), terminal);
  await until(() => /SUBMISSION ACCEPTED/.test(sessions.buffers.get(s.id) ?? ''));
  writeFileSync(join(a.directory, '.fixture-start-turn'), 'go');
  await until(async () => { await sessions.poll(); return readFileSync(path, 'utf8').includes('task_started'); });
  // A completed older turn and more than the former 64 KiB tail must not hide the active start.
  appendFileSync(path, JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete', turn_id: randomUUID() } }) + '\n');
  appendFileSync(path, JSON.stringify({ type: 'response_item', payload: { type: 'message', text: 'x'.repeat(90000) } }) + '\n');
  sessions.input(s.id, '/status\r'); await sessions.poll(); assert.equal(s.state, 'busy');
  await assert.rejects(switchSelected(sessions, target)); assert.equal(sessions.terminals.get(s.id), terminal); assert.ok(!existsSync(join(target.directory, 'sessions')));
  writeFileSync(join(a.directory, '.fixture-complete-turn'), 'go');
  await until(async () => { await sessions.poll(); return s.state === 'idle'; });
  await switchSelected(sessions, target); assert.equal(s.accountId, target.id);
});
test('Claude local input and chained completion preserve an active newer turn until its own reply completes', async t => {
  const { sessions, store, a, root } = fixture(t, 'delayed', 'claude');
  store.state.settings.claudePath = resolve('tests/fixtures/fake-cli.mjs');
  const target = account(root); store.state.accounts.push(target);
  const s = await sessions.start(a, root, 'Claude activity'); await until(() => /TEST TERMINAL/.test(sessions.buffers.get(s.id) ?? '')); await sessions.poll();
  sessions.input(s.id, '/status\r'); await sessions.poll(); assert.equal(s.state, 'idle');
  sessions.input(s.id, 'actual work\r'); const terminal = sessions.terminals.get(s.id);
  await assert.rejects(switchSelected(sessions, target)); assert.equal(sessions.terminals.get(s.id), terminal);
  writeFileSync(join(a.directory, '.fixture-start-turn'), 'go');
  await until(async () => { await sessions.poll(); return readFileSync(s.transcript!, 'utf8').includes('actual work'); });
  appendFileSync(s.transcript!, JSON.stringify({ type: 'assistant', uuid: randomUUID(), parentUuid: randomUUID(), message: { stop_reason: 'end_turn' } }) + '\n');
  appendFileSync(s.transcript!, JSON.stringify({ type: 'system', subtype: 'turn_duration', parentUuid: randomUUID() }) + '\n');
  await sessions.poll(); assert.equal(s.state, 'busy'); await assert.rejects(switchSelected(sessions, target));
  writeFileSync(join(a.directory, '.fixture-complete-turn'), 'go');
  await until(async () => { await sessions.poll(); return s.state === 'idle'; });
  const id = s.nativeId; await switchSelected(sessions, target); assert.equal(s.nativeId, id); assert.equal(s.accountId, target.id);
});
test('unreadable or truncated activity blocks every stop and recovers through owned restart', async t => {
  const { sessions, store, a, root } = fixture(t), target = account(root, { provider: 'codex' }); store.state.accounts.push(target);
  const s = await sessions.start(a, root, 'readback'); await until(async () => { await sessions.poll(); return s.state === 'idle'; });
  sessions.input(s.id, 'complete work\r'); await until(async () => { await sessions.poll(); return s.state === 'idle'; });
  const terminal = sessions.terminals.get(s.id), path = s.transcript!, bytes = readFileSync(path, 'utf8');
  writeFileSync(path, bytes.split('\n')[0] + '\n');
  await assert.rejects(switchSelected(sessions, target), /완료를 확인/); assert.equal(sessions.terminals.get(s.id), terminal);
  assert.ok(!existsSync(join(target.directory, 'sessions')));
  await sessions.stop(s.id); await sessions.restart(s.id);
  await until(async () => { await sessions.poll(); return s.state === 'idle'; });
  await switchSelected(sessions, target); assert.equal(s.accountId, target.id);
});

for (const provider of ['codex', 'claude'] as const) test(`${provider} work continues and changes accounts after a CLI stopped while it saved a row`, async t => {
  const { sessions, store, a, root } = fixture(t, '', provider), target = account(root, { provider }); store.state.accounts.push(target);
  const settled = async (s: ManagedSession) => { for (let n = 0; n < 2; n++) await sessions.poll(); await until(async () => { await sessions.poll(); return s.state === 'idle' && !!sessions['activities'].get(s.id)?.safe; }); };
  const say = async (s: ManagedSession, request: string) => { sessions.input(s.id, request + '\r'); await until(() => readFileSync(s.transcript!, 'utf8').includes(request)); await settled(s); };
  const s = await sessions.start(a, root, 'unfinished row'); await until(async () => { await sessions.poll(); return s.state === 'idle' && !!s.transcript; });
  await say(s, 'first request'); await sessions.stop(s.id);
  const row = Buffer.from(JSON.stringify({ type: provider === 'claude' ? 'assistant' : 'event_msg', sessionId: s.nativeId, payload: {}, text: '쓰다 만 답' }));
  appendFileSync(s.transcript!, row.subarray(0, row.length - 4));
  const cut = readFileSync(s.transcript!);
  await sessions.restart(s.id); await settled(s);
  assert.deepEqual(readFileSync(s.transcript!), cut, 'the app never edits the conversation');
  await say(s, 'second request'); await sessions.stop(s.id); await sessions.restart(s.id); await settled(s); await say(s, 'third request');
  await switchSelected(sessions, target); assert.equal(s.accountId, target.id); await settled(s); await say(s, 'fourth request');
  const bytes = readFileSync(s.transcript!); assert.deepEqual(bytes.subarray(0, cut.length), cut); assert.equal(bytes[cut.length], 10);
});

test('a session whose conversation file became unreadable reports it instead of staying busy without a reason', async t => {
  const { sessions, store, a, root } = fixture(t), target = account(root, { provider: 'codex' }); store.state.accounts.push(target);
  const s = await sessions.start(a, root, 'lost activity'); await until(async () => { await sessions.poll(); return s.state === 'idle'; });
  sessions.input(s.id, 'complete work\r'); await until(async () => { await sessions.poll(); return s.state === 'idle' && !!s.transcript; });
  const path = s.transcript!, bytes = readFileSync(path);
  appendFileSync(path, JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', turn_id: 'active' } }) + '\n');
  await until(async () => { await sessions.poll(); return s.state === 'busy'; });
  const preview = async () => (await sessions.switchPreview(target, [s.id])).sessions[0].reason;
  assert.match((await preview())!, /끝난 후 전환/);

  writeFileSync(path, bytes);
  await sessions.poll(); await sessions.poll();
  assert.match(s.error ?? '', /작업 상태를 확인하지 못했습니다/);
  assert.equal(readState(store).sessions.find(row => row.id === s.id)?.error, s.error);
  assert.match((await preview())!, /완료를 확인하지 못했습니다/);
  await sessions.stop(s.id); assert.equal(s.error, undefined);
  await sessions.restart(s.id); await until(async () => { await sessions.poll(); return s.state === 'idle'; });
  assert.equal(s.error, undefined);
});

test('a project folder without read permission is not reported as missing', async t => {
  if (process.getuid?.() === 0) return t.skip('root ignores folder permissions');
  const { sessions, a, root } = fixture(t), locked = join(root, 'locked'); mkdirSync(locked); chmodSync(locked, 0);
  try { await assert.rejects(sessions.start(a, locked, 'locked'), /프로젝트 폴더를 읽을 수 없습니다\..*열 권한이 없습니다\./); }
  finally { chmodSync(locked, 0o700); }
  assert.deepEqual(sessions['store'].state.sessions, [], 'nothing opens a terminal that can only close again');
  const parent = join(realpathSync(temporary(t)), 'parent'), project = join(parent, 'project'); mkdirSync(project, { recursive: true });
  chmodSync(parent, 0);
  try { assert.throws(() => sessionProjectDirectory(project, true), /읽을 수 없습니다\..*열 권한이 없습니다\./); }
  finally { chmodSync(parent, 0o700); }
  assert.throws(() => sessionProjectDirectory(join(project, 'missing'), true), /복원한 뒤/);
});

test('a new external rollout at the same cwd cannot bind an app session', async t => {
  const { session, sessions, a, rollout } = setup(t); rollout('codex_cli_rs');
  await sessions.discover(session, a);
  assert.equal(session.nativeId, null); assert.equal(session.transcript, null);
});

test('a complete long metadata line binds its original native conversation', async t => {
  const { session, sessions, a, rollout } = setup(t), owned = rollout(undefined, '가'.repeat(24000));
  await sessions.discover(session, a);
  assert.equal(session.nativeId, owned.id); assert.equal(session.transcript, owned.path);
});

test('foreign files before and after owned files do not prevent two independent bindings', async t => {
  const { store, session, sessions, a, rollout } = setup(t);
  const foreign = rollout('external');
  const header = JSON.parse(readFileSync(foreign.path, 'utf8')); header.payload.cwd = '/missing-foreign-cwd';
  writeFileSync(foreign.path, JSON.stringify(header) + '\n{bad trailing event\n');
  const owned = rollout(), other: ManagedSession = { ...session, id: randomUUID(), codexBinding: newCodexBinding() };
  store.state.sessions.push(other); const second = rollout(other.codexBinding!.originator); rollout('external-later');
  await Promise.all([sessions.discover(session, a), sessions.discover(other, a), sessions.poll()]);
  assert.equal(session.nativeId, owned.id); assert.equal(other.nativeId, second.id);
  assert.equal(readState(store).sessions[1].nativeId, second.id);
});

test('an already bound conversation keeps its original when another execution marker appears elsewhere', async t => {
  const { session, sessions, a, rollout } = setup(t), original = rollout();
  await sessions.discover(session, a); rollout();
  await sessions.discover(session, a);
  assert.equal(session.nativeId, original.id); assert.equal(session.transcript, original.path);
  assert.equal(session.codexBinding?.status, 'verified'); assert.equal(sessions.terminals.size, 0);
});

test('unrelated broken or incomplete records cannot block an exact execution marker', async t => {
  const { session, sessions, a, rollout } = setup(t), owned = rollout(), bad = join(a.directory, 'sessions', 'broken.jsonl');
  for (const content of ['{broken\n', '{unfinished']) {
    writeFileSync(bad, content); await sessions.discover(session, a);
    assert.equal(session.codexBinding?.status, 'verified'); assert.equal(session.nativeId, owned.id);
    assert.equal(readFileSync(bad, 'utf8'), content); assert.equal(sessions.terminals.size, 0);
  }
  rmSync(bad); await sessions.discover(session, a); assert.equal(session.nativeId, owned.id);
});

test('cache invalidates replaced, deleted and linked files without adopting replacement history', async t => {
  const { session, sessions, a, rollout, root } = setup(t), owned = rollout();
  await sessions.discover(session, a);
  const next = rollout(); rmSync(owned.path); await sessions.discover(session, a);
  assert.equal(session.nativeId, owned.id); assert.equal(session.codexBinding?.status, 'blocked');
  rmSync(next.path); const outside = join(root, 'outside.jsonl'); writeFileSync(outside, '{}\n'); symlinkSync(outside, owned.path);
  await assert.rejects(sessions.restart(session.id)); assert.equal(readFileSync(outside, 'utf8'), '{}\n');
});

test('a conversation archived in Codex says so and continues after it is unarchived', async t => {
  const { session, sessions, a, rollout, store } = setup(t), owned = rollout(); await sessions.discover(session, a);
  const kept = join(a.directory, 'archived_sessions', basename(owned.path)); mkdirSync(dirname(kept), { recursive: true }); renameSync(owned.path, kept);
  await assert.rejects(sessions.restart(session.id), (error: Error) => error.message.startsWith('Codex에서 보관한 대화입니다.') && error.message.endsWith(kept));
  const blocked = readState(store).sessions[0]; assert.deepEqual([blocked.nativeId, blocked.transcript], [owned.id, owned.path]);
  renameSync(kept, owned.path); await sessions.restart(session.id); assert.equal(session.nativeId, owned.id); assert.equal(session.error, undefined);
});

test('a Codex file that may not be read says so and reconnects once it may', async t => {
  const { session, sessions, a, rollout } = setup(t), owned = rollout(); await sessions.discover(session, a);
  chmodSync(owned.path, 0);
  try { await assert.rejects(sessions.restart(session.id), (error: Error) => error.message.includes('열 권한이 없습니다') && error.message.endsWith(owned.path)); }
  finally { chmodSync(owned.path, 0o600); }
  await sessions.restart(session.id); assert.equal(session.nativeId, owned.id); assert.equal(session.error, undefined);
});

test('a missing bound Codex file keeps its listing and reconnects when restored', async t => {
  const { session, sessions, a, rollout, root, store } = setup(t);
  const owned = rollout(), saved = join(root, 'preserved.jsonl');
  await sessions.discover(session, a);
  renameSync(owned.path, saved);
  await assert.rejects(sessions.restart(session.id), /저장된 위치에서 원본 대화 파일을 찾을 수 없습니다/);
  const blocked = readState(store).sessions[0];
  assert.equal(blocked.nativeId, owned.id);
  assert.equal(blocked.transcript, owned.path);
  assert.equal(blocked.codexBinding?.status, 'blocked');
  assert.equal(sessions.terminals.size, 0);
  for (const language of ['ko', 'en', 'zh-CN'] as const) {
    const message = localizeMessage(blocked.error, language);
    assert.ok(message.endsWith(owned.path));
    if (language !== 'ko') assert.notEqual(message, blocked.error);
    assert.equal(localizeMessage(message, 'ko'), blocked.error);
  }
  symlinkSync(join(root, 'unavailable'), owned.path);
  await assert.rejects(sessions.restart(session.id), /대화 헤더/);
  rmSync(owned.path);
  renameSync(saved, owned.path);
  await sessions.restart(session.id);
  await until(() => sessions.buffers.get(session.id)?.includes('Conversation resumed.') ?? false);
  assert.equal(session.nativeId, owned.id);
  assert.equal(session.codexBinding?.status, 'verified');
  assert.equal(session.error, undefined);
  await sessions.stop(session.id);
});

test('header reader streams chunk-split UTF-8 and instructions beyond the old 8 MiB boundary', async t => {
  const HEADER_LIMIT = 8 * 1024 * 1024;
  const { a, rollout } = setup(t), owned = rollout();
  const initial = JSON.parse(readFileSync(owned.path, 'utf8'));
  const empty = JSON.stringify(initial), start = empty.indexOf('"base_instructions":"') + '"base_instructions":"'.length;
  initial.payload.base_instructions = ' '.repeat(HEADER_CHUNK - start - 1) + '가'.repeat(5000);
  const raw = JSON.stringify(initial); assert.equal(Buffer.from(raw)[HEADER_CHUNK - 1], 0xea); writeFileSync(owned.path, raw + '\r\n');
  assert.equal((await readCodexHeader(a.directory, owned.path)).kind, 'complete');
  const base = JSON.parse(raw); base.payload.base_instructions = '';
  const blank = JSON.stringify(base); base.payload.base_instructions = 'x'.repeat(HEADER_LIMIT - Buffer.byteLength(blank));
  const exact = JSON.stringify(base); assert.equal(Buffer.byteLength(exact), HEADER_LIMIT);
  writeFileSync(owned.path, exact); assert.equal((await readCodexHeader(a.directory, owned.path)).kind, 'pending');
  writeFileSync(owned.path, exact + '\n'); assert.equal((await readCodexHeader(a.directory, owned.path)).kind, 'complete');
  base.payload.base_instructions += 'x'.repeat(2 * 1024 * 1024);
  writeFileSync(owned.path, JSON.stringify(base) + '\n'); assert.equal((await readCodexHeader(a.directory, owned.path)).kind, 'complete');
});

test('header reader distinguishes unfinished, malformed, invalid UTF-8 and unsafe files', async t => {
  const { a, rollout, root } = setup(t), owned = rollout();
  for (const [content, kind] of [['{', 'pending'], ['{\n', 'malformed'], [Buffer.from([0xff, 10]), 'malformed']] as const) {
    writeFileSync(owned.path, content); assert.equal((await readCodexHeader(a.directory, owned.path)).kind, kind);
  }
  const outside = join(root, 'outside'); writeFileSync(outside, '{}\n'); rmSync(owned.path); symlinkSync(outside, owned.path);
  assert.equal((await readCodexHeader(a.directory, owned.path)).kind, 'unsafe');
  assert.equal((await readCodexHeader(a.directory, outside)).kind, 'unsafe');
  assert.equal((await readCodexHeader(a.directory, join(root, 'missing.jsonl'))).kind, 'unsafe');
  assert.equal((await readCodexHeader(a.directory, join(a.directory, 'sessions', 'absent', 'missing.jsonl'))).kind, 'unsafe');
});

test('a Codex conversation that grows while it is read is still recognized', async t => {
  const root = temporary(t), directory = join(root, '.codex-a'), path = join(directory, 'sessions', 'rollout.jsonl'), id = randomUUID();
  mkdirSync(join(directory, 'sessions'), { recursive: true });
  const first = `${JSON.stringify({ type: 'session_meta', payload: { id, cwd: root, source: 'cli', originator: 'x' } })}\n`;
  const kinds = new Set<string>();
  for (let round = 0; round < 5; round++) {
    writeFileSync(path, first); let reading = true;
    const header = readCodexHeader(directory, path).finally(() => { reading = false; });
    while (reading) { appendFileSync(path, '{"type":"event_msg"}\n'); await nextTurn(); }
    kinds.add((await header).kind);
  }
  assert.deepEqual([...kinds], ['complete']);
  // A replaced or rewritten file is another history, not a longer one.
  for (const change of [() => { writeFileSync(`${path}.new`, `${first}${first}`); renameSync(`${path}.new`, path); }, () => writeFileSync(path, first.replace('"x"', '"y"'))]) {
    writeFileSync(path, first); let reading = true;
    const header = readCodexHeader(directory, path).finally(() => { reading = false; });
    while (reading) { change(); await nextTurn(); }
    assert.notEqual((await header).kind, 'complete');
  }
});

test('deep unrelated directories do not block the owned conversation', async t => {
  const { session, sessions, a, rollout } = setup(t); rollout();
  const directory = join(a.directory, 'sessions', ...Array.from({ length: 8 }, (_, i) => String(i))); mkdirSync(directory, { recursive: true });
  await sessions.discover(session, a); assert.equal(session.codexBinding?.status, 'verified'); assert.ok(session.nativeId);
});

test('more than six thousand directory entries still find the owned conversation', async t => {
  const { session, sessions, a, rollout } = setup(t); rollout();
  for (let i = 0; i < 6001; i++) writeFileSync(join(a.directory, 'sessions', `other-${i}.txt`), '');
  await sessions.discover(session, a); assert.equal(session.codexBinding?.status, 'verified');
});

test('an account with more than six thousand Codex conversations is read again only after a change, and the next check finds every change', async t => {
  const root = realpathSync(temporary(t)), profile = join(root, '.codex-a'), december = join(profile, 'sessions', '2026', '12'), { originator } = newCodexBinding();
  const line = (id: string, marker: string) => `${JSON.stringify({ type: 'session_meta', payload: { id, cwd: root, source: 'cli', originator: marker } })}\n`;
  const write = (day: string, marker = 'codex_cli_rs') => {
    const id = randomUUID(), path = join(december, day, `rollout-${id}.jsonl`);
    mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, line(id, marker)); return path;
  };
  const created = Date.now(), clock = Date.now, others = ['01', '02'].flatMap(day => Array.from({ length: 3050 }, () => write(day)));
  let now = () => created; t.mock.method(Date, 'now', () => now());
  const calls = [...(['open', 'readdir', 'lstat', 'realpath'] as const).map(name => t.mock.method(fsp, name).mock), t.mock.method(fs, 'lstatSync').mock]; syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const transcripts = new CodexTranscripts();
  const check = async (marker = originator) => {
    for (const call of calls) call.resetCalls();
    const { candidates, others, incomplete } = await transcripts.scan(profile, marker), counts = calls.map(call => call.callCount()), [open, readdir] = counts;
    const own = candidates.filter(({ header }) => header.kind === 'complete' && header.meta.originator === marker && header.meta.cwd === root).map(({ path }) => path).sort();
    return { own, others: others.map(({ id }) => id), incomplete, open, readdir, all: counts.reduce((sum, count) => sum + count) };
  };
  await check();
  assert.equal((await check()).readdir, 5, 'a change in the same step of a coarse clock would not show in the times of a folder that changed just now');
  now = () => clock() + 10_000; await check();
  const quiet = await check();
  assert.equal(new Set(quiet.others).size, others.length); assert.equal(quiet.incomplete, false);
  assert.deepEqual([quiet.open, quiet.readdir], [0, 0]);
  assert.ok(quiet.all <= 10, `${quiet.all} file calls for ${others.length} unchanged conversations in 5 folders`);

  const first = write('01', originator), found = await check(); assert.deepEqual(found.own, [first]);
  assert.equal(found.open, 1, 'the other conversations in the changed folder are not read again');
  assert.deepEqual((await check()).own, [first]);
  const other = newCodexBinding().originator, theirs = write('02', other); assert.deepEqual((await check()).own, [first]);
  assert.deepEqual((await check(other)).own, [theirs], 'a conversation seen while looking for another work belongs to its own work');
  const broken = join(december, '02', 'rollout-broken.jsonl'); writeFileSync(broken, '{broken\n'); await check(); assert.equal((await check()).open, 1);
  writeFileSync(broken, line(randomUUID(), originator)); assert.deepEqual((await check()).own, [first, broken].sort()); rmSync(broken);
  const nextDay = write('03', originator); assert.deepEqual((await check()).own, [first, nextDay].sort());
  const moved = `${others[0]}.new`; writeFileSync(moved, line(randomUUID(), originator)); renameSync(moved, others[0]);
  assert.deepEqual((await check()).own, [first, nextDay, others[0]].sort());
  rmSync(first); rmSync(others[0]); assert.deepEqual((await check()).own, [nextDay]);
  // Adding or rewriting lines leaves the folder as it was.
  const started = join(december, '02', 'rollout-started.jsonl'), whole = line(randomUUID(), originator);
  writeFileSync(started, whole.slice(0, 40)); assert.deepEqual((await check()).own, [nextDay]); assert.deepEqual((await check()).own, [nextDay]);
  appendFileSync(started, whole.slice(40)); assert.deepEqual((await check()).own, [nextDay, started].sort());
  writeFileSync(started, line(randomUUID(), 'codex_cli_rs')); assert.deepEqual((await check()).own, [nextDay]);
  const outside = join(root, 'outside'); renameSync(join(december, '03'), outside); symlinkSync(outside, join(december, '03'));
  for (let round = 0; round < 2; round++) { const linked = await check(); assert.deepEqual(linked.own, []); assert.equal(linked.incomplete, true); }
});

test('pending and legacy persisted sessions refuse restart without spawning or erasing history', async t => {
  const { store, session, sessions } = setup(t); store.save();
  await assert.rejects(sessions.restart(session.id));
  const legacy = { ...session, id: randomUUID(), nativeId: randomUUID(), transcript: '/preserved/history', codexBinding: undefined };
  store.state.sessions.push(legacy); store.save(); await sessions.shutdown(); const loaded = new Store(store.directory), restored = loaded.state.sessions[1];
  const resumed = new Sessions(loaded, sessions.providers, () => {}, () => {}, () => {});
  await assert.rejects(resumed.restart(restored.id), /대화 이어가기/);
  assert.equal(restored.nativeId, legacy.nativeId); assert.equal(restored.transcript, legacy.transcript); assert.equal(resumed.terminals.size, 0);
});

test('malformed binding stays blocked across Store readback and cannot mint provenance', async t => {
  const { store, session, sessions, rollout } = setup(t); const owned = rollout(); session.nativeId = owned.id; session.transcript = owned.path;
  session.codexBinding!.originator = 'corrupt'; store.save(); await sessions.shutdown(); const loaded = new Store(store.directory), restored = loaded.state.sessions[0];
  const resumed = new Sessions(loaded, sessions.providers, () => {}, () => {}, () => {});
  await assert.rejects(resumed.restart(restored.id)); assert.equal(restored.codexBinding!.originator, 'corrupt');
  assert.equal(restored.codexBinding!.status, 'blocked'); assert.equal(restored.nativeId, owned.id);
  const raw = JSON.parse(readFileSync(store.file, 'utf8')); raw.sessions[0].codexBinding.originator = `Codex SwapDesk ${raw.sessions[0].codexBinding.executionId}`; raw.sessions[0].codexBinding.status = 'unexpected';
  writeFileSync(store.file, JSON.stringify(raw)); const invalid = new Store(store.directory);
  const rejected = new Sessions(invalid, sessions.providers, () => {}, () => {}, () => {});
  await assert.rejects(rejected.restart(session.id)); assert.equal(invalid.state.sessions[0].codexBinding?.invalid, true);
});

test('owned PTYs persist markers before spawn and first submitted input before write', async t => {
  const { sessions, store, a, root } = fixture(t, 'pending');
  const first = await sessions.start(a, root, 'first'), second = await sessions.start(a, root, 'second');
  await until(() => /TEST TERMINAL/.test(sessions.buffers.get(second.id) ?? '') && /TEST TERMINAL/.test(sessions.buffers.get(first.id) ?? ''));
  const starts = readFileSync(join(a.directory, '.fixture-session-starts.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const saved = readState(store);
  assert.deepEqual(new Set(starts.map(s => s.originator)), new Set(saved.sessions.map(s => s.codexBinding?.originator)));
  const terminal = sessions.terminals.get(first.id)!, write = terminal.write.bind(terminal);
  let durableAtWrite = false;
  terminal.write = data => { durableAtWrite = readState(store).sessions[0].hasInput === true; write(data); };
  sessions.input(first.id, 'submitted\r'); assert.equal(readState(store).sessions[0].hasInput, true);
  assert.equal(durableAtWrite, true);
  await sessions.stop(first.id); sessions.input(first.id, 'ignored\r'); await assert.rejects(sessions.restart(first.id));
  await sessions.stop(second.id); sessions.input(second.id, 'ignored\r'); assert.equal(second.hasInput, undefined);
});

test('a pending persisted marker locates an existing long rollout before native resume', async t => {
  const { store, sessions, a, root, owners } = fixture(t, 'long'); const started = await sessions.start(a, root, 'native');
  await until(() => /TEST TERMINAL/.test(sessions.buffers.get(started.id) ?? '')); await sessions.stop(started.id);
  const id = started.nativeId; assert.ok(id); started.codexBinding!.status = 'pending'; store.save();
  await sessions.shutdown();
  const loaded = new Store(store.directory), restored = loaded.state.sessions[0], resumed = new Sessions(loaded, sessions.providers, () => {}, () => {}, () => {});
  owners.push(resumed); await resumed.restart(restored.id);
  await until(() => /Conversation resumed/.test(resumed.buffers.get(restored.id) ?? ''));
  const starts = readFileSync(join(a.directory, '.fixture-session-starts.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(starts[1].args.slice(0, 2), ['resume', id]); assert.equal(starts[1].originator, starts[0].originator);
  assert.equal(restored.codexBinding?.status, 'verified');
});

test('one unverified live session stops the entire account switch before any PTY or copy changes', async t => {
  const { store, sessions, a, root } = fixture(t); const target = account(root, { provider: 'codex' }); store.state.accounts.push(target);
  const first = await sessions.start(a, root, 'first'); await until(() => /TEST TERMINAL/.test(sessions.buffers.get(first.id) ?? '')); await sessions.discover(first, a);
  writeFileSync(join(a.directory, '.fixture-session-mode'), 'pending'); const second = await sessions.start(a, root, 'second'); await until(() => /TEST TERMINAL/.test(sessions.buffers.get(second.id) ?? ''));
  const terminal = sessions.terminals.get(first.id), bytes = readFileSync(first.transcript!);
  await assert.rejects(switchSelected(sessions, target)); assert.equal(sessions.terminals.get(first.id), terminal); assert.ok(sessions.terminals.has(second.id));
  assert.equal(first.accountId, a.id); assert.ok(!existsSync(join(target.directory, 'sessions'))); assert.deepEqual(readFileSync(first.transcript!), bytes);
});

test('same-ID round trip resumes additional history and divergent history refuses all stops', async t => {
  const { store, sessions, a, root } = fixture(t); const target = account(root, { provider: 'codex' }); store.state.accounts.push(target);
  const s = await sessions.start(a, root, 'round trip'); await until(() => /TEST TERMINAL/.test(sessions.buffers.get(s.id) ?? '')); await sessions.discover(s, a);
  const id = s.nativeId, marker = s.codexBinding!.originator, original = s.transcript!;
  await switchSelected(sessions, target); await until(async () => { await sessions.poll(); return s.state === 'idle'; });
  assert.ok(sessions.input(s.id, 'round trip history\r'));
  await until(async () => {
    if (!sessions.buffer(s.id).data.includes('OK · test reply')) return false;
    await sessions.discover(s, target);
    return s.state === 'idle';
  });
  await switchSelected(sessions, a); await until(async () => { await sessions.poll(); return s.state === 'idle'; });
  assert.equal(s.nativeId, id); assert.equal(s.codexBinding!.originator, marker); assert.match(readFileSync(original, 'utf8'), /round trip history/);
  const targetPath = join(target.directory, 'sessions', original.split('/').at(-1)!); appendFileSync(targetPath, '{"type":"event_msg","payload":{"type":"synthetic","branch":"divergent"}}\n');
  const terminal = sessions.terminals.get(s.id); await assert.rejects(switchSelected(sessions, target), /다른 내용/); assert.equal(sessions.terminals.get(s.id), terminal);
});

test('concurrent poll, exit and restart finish discovery before replacing the execution', async t => {
  const { sessions, a, root } = fixture(t, 'long'), s = await sessions.start(a, root, 'race');
  await until(() => /TEST TERMINAL/.test(sessions.buffers.get(s.id) ?? ''));
  const firstPoll = sessions.poll(); assert.equal(sessions.poll(), firstPoll);
  await sessions.stop(s.id); const id = s.nativeId; assert.ok(id); assert.equal(s.codexBinding?.status, 'verified');
  await sessions.restart(s.id); await firstPoll; await sessions.poll();
  assert.equal(s.nativeId, id); assert.equal(s.accountId, a.id); assert.ok(sessions.terminals.has(s.id));
});

test('malformed destination metadata refuses a switch before stopping its source', async t => {
  const { sessions, store, a, root } = fixture(t), target = account(root, { provider: 'codex' }); store.state.accounts.push(target);
  const s = await sessions.start(a, root, 'destination'); await until(() => /TEST TERMINAL/.test(sessions.buffers.get(s.id) ?? ''));
  await sessions.discover(s, a); mkdirSync(join(target.directory, 'sessions')); writeFileSync(join(target.directory, 'sessions', `rollout-${s.nativeId}.jsonl`), '{broken\n');
  const terminal = sessions.terminals.get(s.id); await assert.rejects(switchSelected(sessions, target), /손상|형식/);
  assert.equal(sessions.terminals.get(s.id), terminal); assert.equal(s.accountId, a.id);
});

test('owned metadata must have a valid UUID, CLI source and matching cwd', async t => {
  for (const replacement of [{ id: 'invalid' }, { source: 'exec' }, { cwd: '/nonexistent-owned-cwd' }]) await t.test(JSON.stringify(replacement), async t => {
    const { session, sessions, a, rollout } = setup(t), owned = rollout(), header = JSON.parse(readFileSync(owned.path, 'utf8'));
    Object.assign(header.payload, replacement); writeFileSync(owned.path, JSON.stringify(header) + '\n');
    await sessions.discover(session, a); assert.equal(session.codexBinding?.status, 'blocked'); assert.equal(session.nativeId, null);
  });
});

test('late callbacks cannot refill purged caches across repeated owned session lifetimes', async t => {
  const { store, a, root, sessions: unused, owners } = fixture(t, '', 'claude'); await unused.shutdown();
  store.state.settings.claudePath = resolve('tests/fixtures/fake-cli.mjs');
  const callbacks: { data?: (data: string) => void; exit?: (result: { exitCode: number }) => void }[] = [];
  const factory = (() => {
    const callback: typeof callbacks[number] = {}; callbacks.push(callback);
    return { onData: (fn: typeof callback.data) => { callback.data = fn; }, onExit: (fn: typeof callback.exit) => { callback.exit = fn; }, kill: () => callback.exit?.({ exitCode: 0 }), write: () => {}, resize: () => {} };
  }) as unknown as ConstructorParameters<typeof Sessions>[6];
  const sessions = new Sessions(store, unused.providers, () => {}, () => {}, () => {}, unused.launcherEntry, factory); owners.push(sessions);
  for (let i = 0; i < 3; i++) {
    const session = await sessions.start(a, root, `owned-${i}`, 'login'), old = callbacks.at(-1)!;
    old.data?.('owned output'); await sessions.stop(session.id); assert.ok(sessions.buffers.get(session.id)?.includes('owned output'));
    store.commit({ sessions: store.state.sessions.filter(s => s !== session) }, () => { store.state.sessions = store.state.sessions.filter(s => s !== session); sessions.forget([session]); });
    const saved = readFileSync(store.file); old.data?.('late data'); old.exit?.({ exitCode: 1 }); await delay(25);
    assert.deepEqual(readFileSync(store.file), saved);
    for (const key of ['buffers', 'sequences', 'generations', 'activities', 'discoveries', 'executions', 'dimensions']) assert.equal((sessions as any)[key].has(session.id), false);
  }
});

test('switch preview and execution wait for unchanged activity readback and own background polling', async t => {
  const { sessions, store, a, root } = fixture(t), target = account(root, { provider: 'codex' }); store.state.accounts.push(target);
  const first = await sessions.start(a, root, 'first readback'), second = await sessions.start(a, root, 'second readback');
  sessions.input(first.id, 'first saved turn\r'); sessions.input(second.id, 'second saved turn\r');
  const records = [first, second], trackers = (sessions as any).activities;
  await until(async () => { await sessions.poll(); return records.every(record => record.state === 'idle' && trackers.get(record.id)?.safe); });
  const originalConversation = (sessions as any).conversation.bind(sessions);
  let reads = 0, hold: { entered: () => void; wait: Promise<void> } | undefined;
  const tracker = trackers.get(first.id), originalRead = tracker.read.bind(tracker);
  t.mock.method(tracker, 'read', async (...args: Parameters<typeof originalRead>) => {
    reads++; const pending = originalRead(...args), active = hold;
    if (active) { active.entered(); await active.wait; }
    return pending;
  });
  t.mock.method(sessions as any, 'conversation', async (...args: any[]) => {
    if (args[0] === 'transfer' && args[4]) { const before = reads; await sessions.poll(); assert.equal(reads, before, 'Switch preflight owns the selected provider readback'); }
    return originalConversation(...args);
  });
  const heldPoll = async () => {
    let release!: () => void, entered!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; }), ready = new Promise<void>(resolve => { entered = resolve; });
    hold = { entered, wait }; const polling = sessions.poll(); await ready;
    assert.equal(tracker.safe, false); assert.equal(tracker.inputState, 'empty');
    return { polling, release: () => { hold = undefined; release(); } };
  };
  const before = records.map(record => structuredClone(record));
  const pendingPreview = await heldPoll(); let previewSettled = false;
  const previewing = sessions.switchPreview(target, records.map(record => record.id)).finally(() => { previewSettled = true; });
  try { await delay(10); assert.equal(previewSettled, false); assert.deepEqual(records, before); }
  finally { pendingPreview.release(); await pendingPreview.polling; }
  const preview = await previewing; assert.ok(preview.sessions.every(row => row.eligible));
  const pendingExecution = await heldPoll(); let executionSettled = false;
  const executing = sessions.switchExecute(preview.id, preview.revision).finally(() => { executionSettled = true; });
  try { await delay(10); assert.equal(executionSettled, false); assert.deepEqual(records, before); }
  finally { pendingExecution.release(); await pendingExecution.polling; }
  const operation = await executing; assert.equal(operation?.status, 'complete', operation?.entries.find(entry => entry.error)?.error);
  assert.ok(records.every(record => record.accountId === target.id));
});

for (const change of ['draft input', 'new receipt'] as const) test(`switch execution still rejects ${change} while waiting for activity readback`, async t => {
  const { sessions, store, a, root } = fixture(t), target = account(root, { provider: 'codex' }); store.state.accounts.push(target);
  const session = await sessions.start(a, root, 'readback change'); sessions.input(session.id, 'saved turn\r');
  const tracker = (sessions as any).activities.get(session.id);
  await until(async () => { await sessions.poll(); return session.state === 'idle' && tracker.safe; });
  const preview = await sessions.switchPreview(target, [session.id]); assert.equal(preview.sessions[0].eligible, true);
  const before = structuredClone(session), terminal = sessions.terminals.get(session.id), original = tracker.read.bind(tracker);
  let release!: () => void, entered!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; }), ready = new Promise<void>(resolve => { entered = resolve; });
  const mock = t.mock.method(tracker, 'read', async (...args: Parameters<typeof original>) => { const pending = original(...args); entered(); await held; return pending; });
  const polling = sessions.poll(); await ready;
  if (change === 'draft input') sessions.input(session.id, 'new unsent input');
  else appendFileSync(session.transcript!, JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete' } }) + '\n');
  const executing = sessions.switchExecute(preview.id, preview.revision), rejected = assert.rejects(executing, /작업 상태가 변경/);
  try { await delay(10); assert.equal(store.state.switchOperations?.length ?? 0, 0); }
  finally { release(); await polling; mock.mock.restore(); }
  await rejected; assert.equal(sessions.terminals.get(session.id), terminal); assert.equal(session.accountId, a.id);
  assert.deepEqual(session, before);
  if (change === 'new receipt') assert.equal(tracker.safe, true);
});

test('preview rechecks earlier selected work after a later preflight observes new input', async t => {
  const { sessions, store, a, root } = fixture(t), target = account(root, { provider: 'codex' }); store.state.accounts.push(target);
  const first = await sessions.start(a, root, 'first preview'), second = await sessions.start(a, root, 'second preview');
  await until(async () => { await sessions.poll(); return [first, second].every(record => record.state === 'idle' && (sessions as any).activities.get(record.id)?.safe); });
  const original = (sessions as any).conversation.bind(sessions);
  t.mock.method(sessions as any, 'conversation', async (...args: any[]) => {
    const result = await original(...args);
    if (args[0] === 'transfer' && args[1].id === second.id && args[4]) sessions.input(first.id, 'unsent after first preflight');
    return result;
  });
  const preview = await sessions.switchPreview(target, [first.id, second.id]);
  assert.equal(preview.sessions[0].eligible, false); assert.match(preview.sessions[0].reason!, /입력/);
  await assert.rejects(sessions.switchExecute(preview.id, preview.revision), /입력/);
  assert.equal(store.state.switchOperations?.length ?? 0, 0); assert.ok([first, second].every(record => record.accountId === a.id));
});

test('work that ends with the app is listed until it starts again or is archived', async t => {
  const { root, store, a, sessions, owners } = fixture(t, '', 'claude'), works: ManagedSession[] = [];
  for (const name of ['kept', 'again', 'stopped']) {
    const session = await sessions.start(a, root, name); works.push(session);
    await until(() => session.state === 'idle'); sessions.input(session.id, 'hello\r');
    await until(async () => { await sessions.poll(); return !!session.transcript && session.state === 'idle'; });
  }
  const [kept, again, stopped] = works.map(({ id }) => id), listed = () => parseStoredState(JSON.parse(readFileSync(store.file, 'utf8'))).interruptedWork?.sort();
  await sessions.stop(stopped); assert.equal(listed(), undefined);
  await sessions.shutdown();
  assert.deepEqual(listed(), [kept, again].sort());

  const reopened = new Store(store.directory);
  const owner = new Sessions(reopened, new Providers(root, () => reopened.state.settings, profileGuard(root, reopened.directory, () => reopened.state.accounts)), () => {}, () => {}, () => {}); owners.push(owner);
  assert.deepEqual([...reopened.state.interruptedWork!].sort(), [kept, again].sort());
  await owner.restart(again); assert.deepEqual(listed(), [kept]);
  // Opening it sends nothing: the conversation has only the message from before.
  await until(() => owner.get(again).state === 'idle');
  assert.equal(readFileSync(owner.get(again).transcript!, 'utf8').split('"type":"user"').length, 2);

  // The app disappears without a save. The next start finds what was still running.
  const crashed = join(root, 'crashed'); mkdirSync(crashed); copyFileSync(store.file, join(crashed, 'state.json'));
  const next = new Store(crashed); assert.deepEqual([...next.state.interruptedWork!].sort(), [kept, again].sort());
  next.state.sessions.find(({ id }) => id === kept)!.archivedAt = Date.now(); next.save();
  assert.deepEqual(new Store(crashed).state.interruptedWork, [again]);
  await owner.stop(again); assert.deepEqual(listed(), [kept]);
});

test('durable switch preview rejects stale state, preserves default and deduplicates execute across restart', async t => {
  const { sessions, store, a, root } = fixture(t), target = account(root, { provider: 'codex' }); store.state.accounts.push(target); store.state.active.codex = a.id;
  const empty = await sessions.switchPreview(target, []); assert.equal(await sessions.switchExecute(empty.id, empty.revision), null);
  const session = await sessions.start(a, root, 'durable'); await until(async () => { await sessions.poll(); return session.state === 'idle'; });
  const stale = await sessions.switchPreview(target, [session.id]); sessions.input(session.id, 'draft');
  await assert.rejects(sessions.switchExecute(stale.id, stale.revision), /상태가 변경/);
  sessions.input(session.id, '\x15');
  const preview = await sessions.switchPreview(target, [session.id]); assert.equal(preview.sessions[0].eligible, true);
  const operation = (await sessions.switchExecute(preview.id, preview.revision))!;
  assert.equal(operation.status, 'complete'); assert.equal(operation.entries[0].phase, 'completed'); assert.equal(store.state.active.codex, a.id);
  const terminal = sessions.terminals.get(session.id);
  assert.deepEqual(await sessions.switchExecute(preview.id, preview.revision), operation); assert.equal(sessions.terminals.get(session.id), terminal);
  assert.deepEqual(await sessions.switchRetry(operation.id, [session.id], 1), operation);
  await sessions.shutdown();
  const reopened = new Store(store.directory), owner = new Sessions(reopened, sessions.providers, () => {}, () => {}, () => {});
  assert.deepEqual(await owner.switchExecute(preview.id, preview.revision), operation);
  await owner.shutdown();
});

for (const provider of ['claude', 'codex'] as const) {
  const ended = async (t: Parameters<typeof temporary>[0]) => {
    const context = fixture(t, '', provider), { sessions, store, a, root } = context;
    const target = account(root, { provider }); store.state.accounts.push(target); store.state.active[provider] = a.id;
    const session = await sessions.start(a, root, 'ended work');
    await until(() => !!sessions.buffers.get(session.id)?.includes('TEST TERMINAL'));
    sessions.input(session.id, 'keep this request\r');
    await until(async () => { await sessions.poll(); return session.state === 'idle' && !!(sessions as any).activities.get(session.id)?.safe; });
    await sessions.stop(session.id);
    assert.equal(session.state, 'stopped');
    return { ...context, target, session };
  };

  test(`${provider} work that ended continues its conversation on another account without starting on the old one`, async t => {
    const { sessions, store, a, target, session } = await ended(t);
    const { nativeId } = session, starts = () => [a, target].map(({ directory }) => {
      const log = join(directory, '.fixture-session-starts.jsonl');
      return existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').length : 0;
    });
    assert.deepEqual(starts(), [1, 0]);
    const preview = await sessions.switchPreview(target, [session.id]);
    assert.deepEqual(preview.sessions.map(row => [row.eligible, row.reason]), [[true, undefined]]);
    assert.equal(sessions.terminals.size, 0); assert.equal(session.state, 'stopped');
    const operation = (await sessions.switchExecute(preview.id, preview.revision))!;
    assert.equal(operation.status, 'complete');
    assert.equal(session.accountId, target.id); assert.equal(session.nativeId, nativeId);
    await until(() => !!sessions.buffers.get(session.id)?.includes('Conversation resumed.'));
    assert.deepEqual(starts(), [1, 1]);
    assert.match(readFileSync(session.transcript!, 'utf8'), /keep this request/);
    assert.equal(store.state.active[provider], a.id);
  });

  test(`${provider} work that ended keeps the checks of a running switch`, async t => {
    const { sessions, store, a, target, session } = await ended(t);
    const refused = async (reason: RegExp) => {
      const preview = await sessions.switchPreview(target, [session.id]);
      assert.equal(preview.sessions[0].eligible, false); assert.match(preview.sessions[0].reason!, reason);
      await assert.rejects(sessions.switchExecute(preview.id, preview.revision), reason);
      assert.equal(session.accountId, a.id); assert.equal(session.state, 'stopped'); assert.equal(sessions.terminals.size, 0);
      assert.equal(store.state.switchOperations?.length ?? 0, 0);
    };
    const changed = await sessions.switchPreview(target, [session.id]);
    await sessions.restart(session.id);
    assert.throws(() => sessions.holdSwitchInput({ type: 'session.switch.execute', previewId: changed.id, revision: changed.revision }), /상태가 변경/);
    await assert.rejects(sessions.switchExecute(changed.id, changed.revision), /상태가 변경/);
    await sessions.stop(session.id);

    sessions.archive(session.id); await refused(/보관/); sessions.restore(session.id);

    const path = session.transcript!, copy = join(target.directory, relative(a.directory, path));
    mkdirSync(dirname(copy), { recursive: true });
    const lines = readFileSync(path, 'utf8').trimEnd().split('\n');
    writeFileSync(copy, [...lines.slice(0, -1), lines.at(-1)!.replace('}', ',"another":"branch"}')].join('\n') + '\n');
    await refused(/갈라|다른 내용/);
    rmSync(copy);

    rmSync(path); await refused(/원본 대화 파일을 찾을 수 없습니다/);
  });
}

test('Claude skips its account dialog only while resuming conversations the user moved to another account', async t => {
  const { root, store, a, sessions, owners } = fixture(t, '', 'claude'), target = account(root);
  store.state.accounts.push(target);
  const log = join(root, 'launches.jsonl'), binary = join(root, 'recording-claude');
  writeFileSync(binary, `#!${process.execPath}
const args = process.argv.slice(2);
if (args.includes('--resume') || args.includes('--session-id') || args.includes('login') || args[0] === '-p')
  require('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify([args[0], process.env.CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG ?? null]) + '\\n');
if (args[0] === '-p') console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false }));
else import(${JSON.stringify(pathToFileURL(resolve('tests/fixtures/fake-cli.mjs')).href)});
`, { mode: 0o700 });
  store.state.settings.claudePath = binary; store.save();
  let read = 0;
  const rows = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  // A saved conversation can read as ready before the relaunched CLI writes its row.
  const launches = async (count: number) => {
    await until(() => rows().length >= read + count);
    const all = rows(), added = all.slice(read);
    read = all.length; return added;
  };
  let owner = sessions;
  const ready = (id: string) => until(async () => { await owner.poll(); return !!(owner as any).activities.get(id)?.safe && owner.store.state.sessions.find(row => row.id === id)!.state === 'idle'; });
  const reconnect = async (id: string) => { await owner.stop(id); await owner.restart(id); await ready(id); };
  const reopen = async () => {
    await owner.shutdown();
    const next = new Store(store.directory);
    owner = new Sessions(next, new Providers(root, () => next.state.settings, profileGuard(root, next.directory, () => next.state.accounts)), () => {}, () => {}, () => {});
    owners.push(owner);
  };

  const moved = await sessions.start(a, root, 'moved'), kept = await sessions.start(a, root, 'kept');
  for (const { id } of [moved, kept]) { await until(() => /TEST TERMINAL/.test(sessions.buffers.get(id) ?? '')); sessions.input(id, 'saved turn\r'); await ready(id); }
  const login = await sessions.start(a, root, 'login', 'login');
  await until(() => !sessions.terminals.has(login.id));
  await sessions.providers.kickoff(a);
  assert.deepEqual(await launches(4), [['--session-id', null], ['--session-id', null], ['auth', null], ['-p', null]]);

  const preview = await sessions.switchPreview(target, [moved.id]);
  const operation = (await sessions.switchExecute(preview.id, preview.revision))!;
  assert.equal(operation.status, 'complete'); await ready(moved.id);
  assert.deepEqual(await launches(1), [['--resume', '1']]);
  await reconnect(moved.id); await reconnect(kept.id);
  assert.deepEqual(await launches(2), [['--resume', '1'], ['--resume', null]]);

  // A state file from 0.3.31 records the move only in the switch history.
  await owner.shutdown();
  const saved = JSON.parse(readFileSync(store.file, 'utf8'));
  for (const row of saved.sessions) delete row.switched;
  writeFileSync(store.file, JSON.stringify(saved));
  await reopen();
  // The history keeps only recent results, but the conversation stays owned by its first account.
  for (let index = 0; index < 20; index++) owner.store.commitSwitch({ ...operation, id: randomUUID(), previewId: randomUUID(), updatedAt: Date.now() + index + 1, entries: operation.entries.map(entry => ({ ...entry, sessionId: kept.id, phase: 'source-restored', target: undefined })) });
  await reopen();
  assert.equal(owner.store.state.switchOperations!.some(item => item.entries.some(entry => entry.sessionId === moved.id)), false);
  await owner.restart(moved.id); await ready(moved.id); await owner.restart(kept.id); await ready(kept.id);
  assert.deepEqual(await launches(2), [['--resume', '1'], ['--resume', null]]);
});

test('removing one stopped session preserves its switched peer and result across restart', async t => {
  const { sessions, store, a, root } = fixture(t), target = account(root, { provider: 'codex' });
  store.state.accounts.push(target);
  const first = await sessions.start(a, root, 'one'), second = await sessions.start(a, root, 'two');
  const ids = [first.id, second.id];
  await until(async () => { await sessions.poll(); return [first, second].every(session => session.state === 'idle'); });
  const preview = await sessions.switchPreview(target, ids);
  const operation = (await sessions.switchExecute(preview.id, preview.revision))!;
  assert.equal(operation.status, 'complete');
  await Promise.all(ids.map(id => sessions.stop(id)));
  await sessions.restart(second.id);
  sessions.remove(first.id);
  assert.ok(sessions.terminals.has(second.id));
  await sessions.shutdown();
  const reopened = new Store(store.directory);
  assert.deepEqual(reopened.state.sessions.map(row => [row.id, row.accountId]), [[second.id, target.id]]);
  assert.deepEqual(reopened.state.switchOperations, [{ ...operation, entries: [operation.entries[1]] }]);
  reopened.removeSession(second.id);
  assert.deepEqual(new Store(store.directory).state.switchOperations, []);
});

test('target spawn failure retains durable recovery and resumes the prepared target without repeating completed sessions', async t => {
  const { sessions, store, a, root } = fixture(t), target = account(root, { provider: 'codex' }); store.state.accounts.push(target);
  const first = await sessions.start(a, root, 'first durable'), second = await sessions.start(a, root, 'second durable');
  await until(async () => { await sessions.poll(); return [first, second].every(session => session.state === 'idle'); });
  const original = (sessions as any).spawn.bind(sessions);
  const mock = t.mock.method(sessions as any, 'spawn', async (session: ManagedSession, owner: typeof a, resume: boolean) => { if (owner.id === target.id && session.id === second.id) throw new Error('fixture target spawn failure'); return original(session, owner, resume); });
  const preview = await sessions.switchPreview(target, [first.id, second.id]); const operation = (await sessions.switchExecute(preview.id, preview.revision))!;
  assert.equal(operation.status, 'recovery-required'); assert.deepEqual(operation.entries.map(entry => entry.phase), ['completed', 'recovery-required']);
  assert.ok(operation.entries[1].target); assert.equal(second.accountId, target.id); assert.equal(sessions.terminals.has(second.id), false);
  assert.notEqual(second.state, 'starting');
  await sessions.stop(first.id); await sessions.restart(first.id);
  await assert.rejects(sessions.restart(second.id), /계정 전환이 끝나지 않았습니다/);
  const firstTerminal = sessions.terminals.get(first.id); mock.mock.restore();
  const recovered = await sessions.switchRecover(operation.id, second.id, 'target', operation.revision);
  assert.equal(recovered.status, 'complete'); assert.equal(sessions.terminals.get(first.id), firstTerminal); assert.ok(sessions.terminals.has(second.id));
  assert.deepEqual(await sessions.switchRecover(operation.id, second.id, 'target', operation.revision), recovered);
});

test('source recovery remains available when target authentication expires and preserves both histories', async t => {
  const { sessions, store, a, root } = fixture(t), target = account(root, { provider: 'codex' }); store.state.accounts.push(target);
  const session = await sessions.start(a, root, 'source rescue');
  await until(async () => { await sessions.poll(); return session.state === 'idle'; });
  sessions.input(session.id, 'saved before failure\r'); await until(async () => { await sessions.poll(); return session.state === 'idle'; });
  const sourcePath = session.transcript!, sourceBytes = readFileSync(sourcePath);
  const original = (sessions as any).spawn.bind(sessions);
  const mock = t.mock.method(sessions as any, 'spawn', async (item: ManagedSession, owner: typeof a, resume: boolean) => { if (owner.id === target.id) throw new Error('fixture target failure'); return original(item, owner, resume); });
  const starts: AppState[] = [];
  const writer = (store as any).writer, write = writer.write.bind(writer);
  t.mock.method(writer, 'write', (bytes: Buffer, expected: Buffer | null) => {
    write(bytes, expected);
    const saved = readState(store);
    if (saved.switchOperations?.[0].entries[0].phase === 'target-starting') starts.push(saved);
  });
  const preview = await sessions.switchPreview(target, [session.id]), operation = (await sessions.switchExecute(preview.id, preview.revision))!;
  const targetPath = operation.entries[0].target!.transcript!, targetBytes = readFileSync(targetPath);
  mock.mock.restore(); target.auth = 'signed-out'; target.subscription = false; store.save();
  const recovered = await sessions.switchRecover(operation.id, session.id, 'source', operation.revision);
  assert.equal(recovered.status, 'complete'); assert.equal(recovered.entries[0].phase, 'source-restored'); assert.equal(session.accountId, a.id);
  assert.deepEqual(starts.map(saved => saved.sessions[0].accountId), [target.id, a.id]);
  for (const [index, saved] of starts.entries()) {
    const row = saved.sessions[0], entry = saved.switchOperations![0].entries[0];
    assert.equal(row.state, 'stopped');
    const { accountId, nativeId, transcript, codexBinding } = row;
    assert.deepEqual({ accountId, nativeId, transcript, codexBinding }, index ? entry.source : entry.target);
    const directory = join(root, 'interrupted-' + index);
    new Store(directory).commit(saved);
    const restarted = new Store(directory);
    assert.equal(restarted.state.sessions[0].accountId, row.accountId);
    assert.equal(restarted.state.switchOperations![0].entries[0].phase, 'recovery-required');
  }
  assert.deepEqual(readFileSync(sourcePath), sourceBytes); assert.deepEqual(readFileSync(targetPath), targetBytes); assert.ok(sessions.terminals.has(session.id));
});

test('archived work requires explicit restore before restart and metadata removal preserves provider history', async t => {
  const { sessions, store, a, root } = fixture(t), session = await sessions.start(a, root, 'archive');
  await until(async () => { await sessions.poll(); return session.state === 'idle'; }); await sessions.stop(session.id);
  const path = session.transcript!, bytes = readFileSync(path);
  sessions.archive(session.id); await assert.rejects(sessions.restart(session.id), /보관 해제/); assert.equal(sessions.terminals.has(session.id), false);
  sessions.restore(session.id); assert.equal(session.archivedAt, undefined); await sessions.restart(session.id); await sessions.stop(session.id);
  sessions.remove(session.id); assert.equal(store.state.sessions.some(item => item.id === session.id), false); assert.deepEqual(readFileSync(path), bytes);
});

test('a stopped session remembers its project through a rename and same-path replacement until the app restarts', async t => {
  const { root, a, store, sessions, owners } = fixture(t, '', 'claude');
  const cwd = join(root, 'project'); mkdirSync(cwd);
  const session = await sessions.start(a, cwd, 'same path'), { id } = session;
  await until(() => !!sessions.buffers.get(id)?.includes('TEST TERMINAL'));
  await sessions.input(id, 'keep this project\r');
  await until(async () => { await sessions.poll(); return session.state === 'idle' && !!session.transcript && readFileSync(session.transcript, 'utf8').includes('keep this project'); });
  await sessions.stop(id);
  const starts = join(a.directory, '.fixture-session-starts.jsonl'), before = readFileSync(starts);
  renameSync(cwd, cwd + '-original'); mkdirSync(cwd);
  await assert.rejects(sessions.restart(id), /기존 프로젝트 폴더/);
  assert.equal(sessions.terminals.has(id), false);
  assert.deepEqual(readFileSync(starts), before);
  renameSync(cwd, cwd + '-replacement'); renameSync(cwd + '-original', cwd);
  await sessions.restart(id);
  assert(sessions.terminals.has(id));
  await sessions.shutdown();
  renameSync(cwd, cwd + '-original'); mkdirSync(cwd);
  const reopened = new Sessions(new Store(store.directory), sessions.providers, () => {}, () => {}, () => {}); owners.push(reopened);
  await reopened.restart(id); await until(() => !!reopened.buffers.get(id)?.includes('Conversation resumed.'));
  assert.equal(reopened.get(id).cwd, cwd);
});

test('work follows its own disk when macOS renumbers it, and not another disk in its place', async t => {
  const { root, a, sessions } = fixture(t, '', 'claude'), mount = join(root, 'Disk'), elsewhere = join(root, 'Elsewhere'), cwd = join(mount, 'project');
  const disk = (...args: string[]) => execFileSync('/usr/bin/hdiutil', args, { stdio: ['ignore', 'ignore', 'pipe'] });
  const attach = (name: string, at: string) => disk('attach', join(root, `${name}.dmg`), '-nobrowse', '-mountpoint', at), detach = (at: string) => disk('detach', at, '-force');
  const mounted = (at: string) => statSync(at).dev !== statSync(root).dev;
  for (const path of [mount, elsewhere]) mkdirSync(path);
  try {
    for (const name of ['other', 'own']) {
      disk('create', '-size', '10m', '-fs', 'APFS', '-volname', name, join(root, `${name}.dmg`)); attach(name, mount); mkdirSync(cwd);
      if (name === 'other') detach(mount);
    }
    const before = statSync(cwd), session = await sessions.start(a, cwd, 'disk'), output = () => sessions.buffers.get(session.id) ?? '';
    await until(() => output().includes('TEST TERMINAL')); await sessions.input(session.id, 'saved project turn\r'); await until(() => output().includes('test reply'));
    await sessions.stop(session.id); detach(mount);
    attach('other', mount); assert.equal(statSync(cwd).ino, before.ino);
    await assert.rejects(sessions.restart(session.id), /기존 프로젝트 폴더/);
    detach(mount); attach('other', elsewhere); attach('own', mount);
    if (statSync(cwd).dev === before.dev) return t.skip('macOS gave the disk its earlier number');
    await sessions.restart(session.id); await until(() => output().includes('Conversation resumed.')); await sessions.stop(session.id);
  } finally { for (const at of [mount, elsewhere]) if (mounted(at)) detach(at); }
});

test('a project replacement before stop or during switch retry leaves the original PTY usable', async t => {
  const { root, a, store, sessions } = fixture(t, '', 'claude');
  const target = account(root, { provider: 'claude' }); store.state.accounts.push(target);
  const cwd = join(root, 'project'); mkdirSync(cwd);
  const session = await sessions.start(a, cwd, 'original'), { id } = session;
  await until(() => !!sessions.buffers.get(id)?.includes('TEST TERMINAL'));
  await sessions.input(id, 'first\r');
  await until(async () => { await sessions.poll(); return session.state === 'idle' && (sessions as any).activities.get(id)?.safe; });
  const preview = await sessions.switchPreview(target, [id]), terminal = sessions.terminals.get(id);
  const move = () => { renameSync(cwd, cwd + '-original'); mkdirSync(cwd); };
  const stop = sessions.stop.bind(sessions);
  const delayed = t.mock.method(sessions, 'stop', async (...args: Parameters<typeof stop>) => { move(); return stop(...args); });
  const operation = (await sessions.switchExecute(preview.id, preview.revision))!;
  delayed.mock.restore();
  assert.equal(operation.entries[0].phase, 'failed');
  assert.match(operation.entries[0].error!, /기존 프로젝트 폴더/);
  assert.equal(sessions.terminals.get(id), terminal);
  renameSync(cwd, cwd + '-replacement'); renameSync(cwd + '-original', cwd);
  await assert.rejects(sessions.switchRetry(operation.id, [id], operation.revision, async () => move()), /기존 프로젝트 폴더/);
  const kept = await sessions.switchRecover(operation.id, id, 'source', operation.revision);
  assert.equal(kept.entries[0].phase, 'source-restored');
  assert.equal(sessions.terminals.get(id), terminal);
  assert.equal(existsSync(join(target.directory, '.fixture-session-starts.jsonl')), false);
  await sessions.input(id, 'original still running\r');
  await until(() => readFileSync(session.transcript!, 'utf8').includes('original still running'));
});

test('a swapped project after source exit holds target startup and recovery until the original returns', async t => {
  const { root, a, store, sessions } = fixture(t);
  const target = account(root, { provider: 'codex' }); store.state.accounts.push(target);
  const cwd = join(root, 'project'); mkdirSync(cwd);
  const session = await sessions.start(a, cwd, 'recovery'), { id } = session;
  await until(async () => { await sessions.poll(); return session.state === 'idle' && !!session.transcript; });
  const preview = await sessions.switchPreview(target, [id]);
  const verify = sessions.providers.assertExecutionIdentity.bind(sessions.providers);
  const delayed = t.mock.method(sessions.providers, 'assertExecutionIdentity', async (...args: Parameters<typeof verify>) => {
    const result = await verify(...args);
    if (args[0] === target) { renameSync(cwd, cwd + '-original'); mkdirSync(cwd); }
    return result;
  });
  const operation = (await sessions.switchExecute(preview.id, preview.revision))!;
  delayed.mock.restore();
  assert.equal(operation.status, 'recovery-required');
  assert.match(operation.entries[0].error!, /기존 프로젝트 폴더/);
  await assert.rejects(sessions.switchRecover(operation.id, id, 'target', operation.revision), /기존 프로젝트 폴더/);
  assert.equal(sessions.terminals.has(id), false);
  assert.equal(existsSync(join(target.directory, '.fixture-session-starts.jsonl')), false);
  renameSync(cwd, cwd + '-replacement'); renameSync(cwd + '-original', cwd);
  const restored = await sessions.switchRecover(operation.id, id, 'source', operation.revision);
  assert.equal(restored.entries[0].phase, 'source-restored');
  assert.equal(session.accountId, a.id);
  assert.ok(sessions.terminals.has(id));
});

test('durable intent precedes stop and source recovery does not require an unused missing target root', async t => {
  const { sessions, store, a, root } = fixture(t), target = account(root, { provider: 'codex' }); store.state.accounts.push(target);
  const session = await sessions.start(a, root, 'intent'); await until(async () => { await sessions.poll(); return session.state === 'idle'; });
  const originalStop = sessions.stop.bind(sessions), originalConversation = (sessions as any).conversation.bind(sessions);
  t.mock.method(sessions, 'stop', async (id: string, switching = false) => {
    if (switching) { const persisted = JSON.parse(readFileSync(store.file, 'utf8')).switchOperations.at(-1); assert.equal(persisted.entries[0].source.accountId, a.id); assert.equal(persisted.entries[0].phase, 'planned'); }
    return originalStop(id, switching);
  });
  const mock = t.mock.method(sessions as any, 'conversation', (...args: any[]) => {
    if (args[0] === 'transfer' && !args[4]) {
      const disk = JSON.parse(readFileSync(store.file, 'utf8')); assert.equal(disk.switchOperations.at(-1).entries[0].phase, 'source-stopped');
      throw new Error('fixture preparation interruption');
    }
    return originalConversation(...args);
  });
  const preview = await sessions.switchPreview(target, [session.id]), operation = (await sessions.switchExecute(preview.id, preview.revision))!;
  assert.equal(operation.entries[0].phase, 'recovery-required'); assert.equal(session.accountId, a.id); mock.mock.restore();
  rmSync(target.directory, { recursive: true });
  const recovered = await sessions.switchRecover(operation.id, session.id, 'source', operation.revision);
  assert.equal(recovered.status, 'complete'); assert.equal(session.accountId, a.id); assert.ok(sessions.terminals.has(session.id));
});

test('a switch stores each recovery state once before the next process or history change', async t => {
  const { sessions, store, a, root } = fixture(t), target = account(root, { provider: 'codex' });
  store.state.accounts.push(target);
  const session = await sessions.start(a, root, 'one save per step');
  await until(async () => { await sessions.poll(); return session.state === 'idle' && !!session.transcript; });
  const preview = await sessions.switchPreview(target, [session.id]);
  const saved: string[] = [], writer = (store as any).writer, write = writer.write.bind(writer);
  t.mock.method(writer, 'write', (bytes: Buffer, expected: Buffer | null) => {
    write(bytes, expected);
    const { sessions: [row], switchOperations } = readState(store), [entry] = switchOperations![0].entries;
    saved.push([entry.phase, row.accountId === target.id ? 'target' : 'source', entry.target?.accountId === target.id].join(' '));
    if (entry.phase === 'source-stopped' || entry.phase === 'target-starting') assert.equal(row.state, 'stopped');
  });
  const operation = (await sessions.switchExecute(preview.id, preview.revision))!;
  assert.equal(operation.status, 'complete');
  assert.deepEqual(saved, ['planned source false', 'source-stopped source false', 'target-starting target true', 'completed target true']);
});

for (const phase of ['source-stopped', 'target-starting'] as const) for (const action of ['source', 'target'] as const)
  test(`an app that dies before ${phase} is saved recovers the work to its ${action} account`, async t => {
    const { sessions, store, a, root, owners } = fixture(t), target = account(root, { provider: 'codex' });
    store.state.accounts.push(target);
    const session = await sessions.start(a, root, 'interrupted');
    await until(async () => { await sessions.poll(); return session.state === 'idle' && !!session.transcript; });
    const source = session.transcript!, native = session.nativeId, bytes = readFileSync(source);
    const preview = await sessions.switchPreview(target, [session.id]);
    const writer = (store as any).writer, write = writer.write.bind(writer);
    t.mock.method(writer, 'write', (bytes: Buffer, expected: Buffer | null) => {
      if (parseStoredState(JSON.parse(bytes.toString())).switchOperations?.[0]?.entries[0].phase === phase)
        throw new StatePublicationError('publication-unknown', new Error('owned interruption'));
      return write(bytes, expected);
    });
    await assert.rejects(sessions.switchExecute(preview.id, preview.revision), { publication: 'publication-unknown' });
    assert.equal(sessions.terminals.size, 0);
    assert.equal(readState(store).switchOperations![0].entries[0].phase, phase === 'source-stopped' ? 'planned' : 'source-stopped');

    const reopened = new Store(store.directory);
    const next = new Sessions(reopened, new Providers(root, () => reopened.state.settings, profileGuard(root, reopened.directory, () => reopened.state.accounts)), () => {}, () => {}, () => {});
    owners.push(next);
    const [row] = reopened.state.sessions, [operation] = reopened.state.switchOperations!;
    assert.equal(row.state, 'stopped');
    assert.equal(row.accountId, a.id);
    assert.equal(operation.entries[0].phase, 'recovery-required');
    const recovered = await next.switchRecover(operation.id, row.id, action, operation.revision);
    assert.equal(recovered.status, 'complete');
    assert.equal(row.accountId, action === 'source' ? a.id : target.id);
    assert.equal(row.nativeId, native);
    assert.ok(next.terminals.has(row.id));
    assert.deepEqual(readFileSync(source).subarray(0, bytes.length), bytes);
    assert.deepEqual(readFileSync(row.transcript!).subarray(0, bytes.length), bytes);
  });

test('an interrupted transfer can retry the destination after source sign-out without overwriting a new branch', async t => {
  const { sessions, store, a, root } = fixture(t), target = account(root, { provider: 'codex' });
  store.state.accounts.push(target);
  const session = await sessions.start(a, root, 'unprepared destination');
  await until(async () => { await sessions.poll(); return session.state === 'idle' && !!session.transcript; });
  const original = (sessions as any).conversation.bind(sessions);
  const interrupted = t.mock.method(sessions as any, 'conversation', (...args: any[]) => {
    if (args[0] === 'transfer' && !args[4]) throw new Error('fixture transfer interrupted');
    return original(...args);
  });
  const preview = await sessions.switchPreview(target, [session.id]);
  const operation = (await sessions.switchExecute(preview.id, preview.revision))!;
  interrupted.mock.restore();
  assert.equal(operation.entries[0].phase, 'recovery-required');
  assert.equal(operation.entries[0].target, undefined);
  const source = session.transcript!, native = session.nativeId, sourceBytes = readFileSync(source);
  a.auth = 'signed-out'; a.subscription = false; store.save();
  await assert.rejects(sessions.switchRecover(operation.id, session.id, 'source', operation.revision), /구독 계정/);
  const destination = join(target.directory, 'sessions', basename(source));
  mkdirSync(join(target.directory, 'sessions'), { recursive: true });
  const separate = Buffer.concat([sourceBytes, Buffer.from('{"type":"event_msg","payload":{"type":"synthetic","branch":"different"}}\n')]);
  writeFileSync(destination, separate);
  const recover = (revision: number) => sessions.switchRecover(operation.id, session.id, 'target', revision);
  await assert.rejects(recover(operation.revision), /다른 내용/);
  assert.equal(sessions.terminals.has(session.id), false);
  assert.equal(session.accountId, a.id);
  assert.deepEqual(readFileSync(destination), separate);
  const retry = readState(store).switchOperations!.at(-1)!;
  assert.equal(retry.entries[0].phase, 'recovery-required');
  assert.equal(retry.entries[0].target, undefined);
  renameSync(destination, join(root, 'preserved-branch'));
  await assert.rejects(recover(operation.revision), /변경/);
  assert.equal(sessions.terminals.has(session.id), false);
  const recovered = await recover(retry.revision);
  assert.equal(recovered.status, 'complete');
  assert.equal(session.accountId, target.id);
  assert.equal(session.nativeId, native);
  assert.equal(recovered.entries[0].target?.nativeId, native);
  assert.deepEqual(readFileSync(source), sourceBytes);
  assert.deepEqual(readFileSync(join(root, 'preserved-branch')), separate);
  assert.ok(sessions.terminals.has(session.id));
});

test('project and session publication failure prevents any owned PTY spawn', async t => {
  const { sessions, store, a, root } = fixture(t);
  const original = store.commit.bind(store);
  t.mock.method(store, 'commit', (patch: Parameters<Store['commit']>[0], apply?: Parameters<Store['commit']>[1]) => {
    if (patch.sessions?.length && patch.sessions.length > store.state.sessions.length) {
      assert.equal(patch.recentProjects?.[0]?.cwd, root);
      throw new Error('fixture state capacity publication failure');
    }
    return original(patch, apply);
  });
  await assert.rejects(sessions.start(a, root, 'capacity'), /capacity/);
  assert.equal(sessions.terminals.size, 0); assert.equal(store.state.sessions.length, 0); assert.deepEqual(store.state.recentProjects, []);
});

test('only successfully spawned work enters recent projects and project reservations always release', async t => {
  const { sessions, store, a, root } = fixture(t);
  store.state.settings.codexPath = join(root, 'missing-cli');
  await assert.rejects(sessions.start(a, root, 'failed start'));
  assert.deepEqual(store.state.recentProjects, []); assert.equal(store.capacity().reservedBytes, 0);
  store.state.settings.codexPath = resolve('tests/fixtures/fake-cli.mjs');
  const session = await sessions.start(a, root, 'successful start');
  assert.equal((store.state.recentProjects as AppState['recentProjects'])?.[0].cwd, root); assert.equal(store.capacity().reservedBytes, 0);
  await sessions.stop(session.id);
});

test('completed login retention excludes active execution and pending identity confirmation', async t => {
  const { sessions, store, a, root } = fixture(t);
  const records: ManagedSession[] = Array.from({ length: 26 }, (_, index) => ({ id: randomUUID(), kind: 'login', provider: 'codex', accountId: a.id, cwd: root, name: `login ${index}`, nativeId: null, transcript: null, state: 'stopped', loginState: 'error', startedAt: index + 1 }));
  const active: ManagedSession = { ...records[0], id: randomUUID(), name: 'still exiting', startedAt: 0 };
  const checking: ManagedSession = { ...records[0], id: randomUUID(), name: 'checking identity', loginState: 'checking', startedAt: 0 };
  store.commit({ sessions: [...records, active, checking] });
  const executions = (sessions as any).executions as Map<string, unknown>; executions.set(active.id, {});
  sessions.buffers.set(records[0].id, 'obsolete'); sessions.buffers.set(active.id, 'protected');
  try {
    sessions.trimLogins();
    assert.equal(store.state.sessions.length, 22); assert.ok(store.state.sessions.includes(active)); assert.ok(store.state.sessions.includes(checking));
    assert.equal(sessions.buffers.has(records[0].id), false); assert.equal(sessions.buffers.get(active.id), 'protected');
    assert.equal(store.state.sessions.filter(session => session.kind === 'login' && session.loginState === 'error' && session.id !== active.id).length, 20);
  } finally { executions.delete(active.id); checking.loginState = 'cancelled'; }
});

for (const outcome of ['cancelled', 'error', 'checking', 'signal'] as const) test(`login ${outcome} dispatches identity confirmation only for successful natural exit`, async t => {
  const { sessions, store, a, root } = fixture(t, '', 'claude');
  const binary = join(root, `owned-login-${outcome}`);
  writeFileSync(binary, `#!${process.execPath}\nconsole.log('OWNED LOGIN READY');${outcome === 'cancelled' ? "setInterval(()=>{},1000);" : outcome === 'signal' ? "setTimeout(()=>process.kill(process.pid, 'SIGTERM'), 180);" : `setTimeout(()=>process.exit(${outcome === 'error' ? 1 : 0}),180);`}\n`, { mode: 0o700 });
  store.state.settings.claudePath = binary;
  let callbacks = 0;
  t.mock.method(sessions, 'afterLogin', (session: ManagedSession) => { callbacks++; assert.equal(session.loginState, 'checking'); });
  const session = await sessions.start(a, root, 'owned login', 'login');
  await until(() => /OWNED LOGIN READY/.test(sessions.buffers.get(session.id) ?? ''));
  if (outcome === 'cancelled') await sessions.stop(session.id);
  else await until(() => !(sessions as any).executions.has(session.id));
  if (outcome === 'error' || outcome === 'signal') {
    const failed = readFileSync(store.file);
    await sessions.stop(session.id);
    assert.equal(session.state, 'error');
    assert.ok(readFileSync(store.file).equals(failed));
  }
  assert.equal(session.loginState, outcome === 'signal' ? 'error' : outcome); assert.equal(callbacks, outcome === 'checking' ? 1 : 0);
  assert.equal(sessions.terminals.has(session.id), false);
  assert.equal((sessions as any).executions.has(session.id), false);
});

function changeFixtureIdentity(current: Account, identity = 'different-fixture-account') {
  writeFileSync(join(current.directory, current.provider === 'claude' ? '.fixture-identity-response.json' : '.fixture-account-response.json'), JSON.stringify(current.provider === 'claude'
    ? { code: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', accountUuid: identity }) }
    : { account: { type: 'chatgpt', accountId: identity } }));
}

for (const provider of ['claude', 'codex'] as const) {
  test(`${provider} changed login refuses a new work session before publishing metadata or starting a PTY`, async t => {
    const { sessions, store, a, root } = fixture(t, '', provider);
    store.save(); const before = readFileSync(store.file), expected = a.identity;
    changeFixtureIdentity(a);
    await assert.rejects(sessions.start(a, root, 'must not start'), /계정/);
    assert.equal(store.state.sessions.length, 0); assert.equal(sessions.terminals.size, 0);
    assert.deepEqual(readFileSync(store.file), before); assert.equal(a.identity, expected);
    assert.equal(existsSync(join(a.directory, '.fixture-session-starts.jsonl')), false);
  });

  test(`${provider} login changed during restart preparation prevents the replacement PTY`, async t => {
    const { sessions, store, a, root } = fixture(t, '', provider);
    const session = await sessions.start(a, root, 'restart identity');
    await until(async () => { await sessions.poll(); return session.state === 'idle' && !!session.transcript; });
    sessions.input(session.id, 'saved identity test turn\r');
    await until(async () => { await sessions.poll(); return session.state === 'idle' && !!session.transcript && readFileSync(session.transcript, 'utf8').includes('saved identity test turn'); });
    await sessions.stop(session.id);
    const starts = readFileSync(join(a.directory, '.fixture-session-starts.jsonl'));
    const conversation = (sessions as any).conversation.bind(sessions);
    t.mock.method(sessions as any, 'conversation', async (...args: any[]) => {
      const result = await conversation(...args);
      if (args[0] === 'resume') changeFixtureIdentity(a);
      return result;
    });
    await assert.rejects(sessions.restart(session.id), /계정/);
    assert.equal(sessions.terminals.size, 0); assert.equal(session.accountId, a.id);
    assert.deepEqual(readFileSync(join(a.directory, '.fixture-session-starts.jsonl')), starts);
    assert.equal(readState(store).accounts[0].identity, a.identity);
  });

  test(`${provider} login changed during target preparation blocks switch spawn and retains durable source recovery`, async t => {
    const { sessions, store, a, root } = fixture(t, '', provider), target = account(root, { provider });
    store.state.accounts.push(target);
    const session = await sessions.start(a, root, 'switch identity');
    await until(async () => { await sessions.poll(); return session.state === 'idle' && !!session.transcript; });
    sessions.input(session.id, 'saved identity test turn\r');
    await until(async () => { await sessions.poll(); return session.state === 'idle' && !!session.transcript && readFileSync(session.transcript, 'utf8').includes('saved identity test turn'); });
    const conversation = (sessions as any).conversation.bind(sessions);
    t.mock.method(sessions as any, 'conversation', async (...args: any[]) => {
      const result = await conversation(...args);
      if (args[0] === 'transfer' && !args[4]) changeFixtureIdentity(target);
      return result;
    });
    const preview = await sessions.switchPreview(target, [session.id]);
    const operation = (await sessions.switchExecute(preview.id, preview.revision))!;
    assert.equal(operation.status, 'recovery-required'); assert.equal(operation.entries[0].source.accountId, a.id);
    assert.equal(sessions.terminals.size, 0); assert.equal(existsSync(join(target.directory, '.fixture-session-starts.jsonl')), false);
    assert.equal(readState(store).switchOperations!.at(-1)!.status, 'recovery-required');
  });
}

test('bulk archive removal publishes once and preserves all metadata when any selected session is protected', t => {
  const { sessions, store, session } = setup(t);
  const records = [session, { ...session, id: randomUUID() }, { ...session, id: randomUUID() }];
  for (const item of records) item.archivedAt = Date.now();
  store.commit({ sessions: records });
  let commits = 0, changes = 0;
  const commit = store.commit.bind(store);
  t.mock.method(store, 'commit', (...args: Parameters<Store['commit']>) => { commits++; return commit(...args); });
  t.mock.method(sessions, 'changed', () => { changes++; });
  sessions.buffers.set(records[0].id, 'retained until publication');
  (sessions as any).restarting.add(records[1].id);
  assert.throws(() => sessions.removeMany(records.map(item => item.id)));
  assert.equal(commits, 0); assert.equal(store.state.sessions.length, 3); assert.ok(sessions.buffers.has(records[0].id));
  (sessions as any).restarting.delete(records[1].id);
  sessions.removeMany(records.map(item => item.id));
  assert.equal(commits, 1); assert.equal(changes, 1); assert.equal(store.state.sessions.length, 0);
  assert.equal(sessions.buffers.size, 0); assert.equal(readState(store).sessions.length, 0);
});

test('polling publishes verified session changes after a sync warning and retries unpublished state on the next poll', async t => {
  const { sessions, store, session, rollout } = setup(t);
  const archived = Array.from({ length: 128 }, () => ({ ...session, id: randomUUID(), archivedAt: 2 }));
  session.state = 'busy';
  store.commit({ sessions: [...archived, session] });
  const cache = new SessionSnapshots();
  const read = () => structuredClone(cache.project(store.state, sessions.snapshotSessions(), 'broadcast'));
  let displayed = read();
  const changed = t.mock.method(sessions, 'changed', () => { displayed = read(); });
  const saved = () => readState(store).sessions.at(-1)!;
  const transcript = rollout(), activity = new SessionActivity('codex');
  activity.output('\x1b]0;Ready\x07');
  (sessions as any).activities.set(session.id, activity);
  let fail: 'file' | 'directory' | undefined;
  t.mock.method((store as any).writer.io, 'fsyncSync', (fd: number) => {
    if (fail === (fstatSync(fd).isDirectory() ? 'directory' : 'file')) throw new Error('owned sync failure');
    fsyncSync(fd);
  });
  sessions.terminals.set(session.id, {} as pty.IPty);
  try {
    fail = 'directory';
    await assert.rejects(sessions.poll(), (error: AggregateError) => error.errors[0].publication === 'published-verified');
    assert.equal(saved().transcript, transcript.path);
    assert.equal(session.transcript, transcript.path);
    assert.equal(displayed.sessions.at(-1)?.transcript, transcript.path);
    assert.equal(displayed.sessionCache?.omitted, false);

    fail = 'file';
    for (let i = 0; i < 2; i++) {
      await assert.rejects(sessions.poll(), (error: AggregateError) => error.errors[0].publication === 'not-published');
      assert.equal(session.state, 'busy');
      assert.equal(saved().state, 'busy');
      assert.equal(displayed.sessions.at(-1)?.state, 'busy');
    }
    fail = undefined;
    await sessions.poll();
    assert.equal(session.state, 'idle');
    assert.equal(saved().state, 'idle');
    assert.equal(displayed.sessions.at(-1)?.state, 'idle');

    fail = 'directory';
    activity.output('\x1b]0;Working\x07');
    await assert.rejects(sessions.poll(), (error: AggregateError) => error.errors[0].publication === 'published-verified');
    assert.equal(session.state, 'busy');
    assert.equal(saved().state, 'busy');
    assert.equal(displayed.sessions.at(-1)?.state, 'busy');
    await sessions.poll();
    assert.equal(changed.mock.callCount(), 3);
  } finally { fail = undefined; sessions.terminals.clear(); }
});

test('session metadata reports a storage fault if publication cannot be confirmed', t => {
  const { store, sessions, session } = setup(t);
  store.save();
  const changed = t.mock.method(sessions, 'changed');
  t.mock.method((store as any).writer, 'write', () => { throw new StatePublicationError('publication-unknown', new Error('owned failure')); });
  assert.throws(() => sessions.archive(session.id), { publication: 'publication-unknown' });
  assert.equal(session.archivedAt, undefined);
  assert.equal(store.writable, false);
  assert.equal(changed.mock.callCount(), 1);
});

test('a poll drains more sessions than the worker queue can hold and continues after one discovery fails', async t => {
  const { sessions, store, a, root } = setup(t, 'claude');
  const folder = join(a.directory, 'projects', 'test');
  mkdirSync(folder, { recursive: true });
  const active = Array.from({ length: 20 }, (_, index) => {
    const nativeId = randomUUID();
    const session: ManagedSession = { id: randomUUID(), nativeId, transcript: null, kind: 'work', provider: 'claude', accountId: a.id, cwd: root, name: String(index), state: 'idle', startedAt: Date.now() };
    writeFileSync(join(folder, nativeId + '.jsonl'), JSON.stringify({ type: 'user', sessionId: nativeId, message: { role: 'user', content: 'fixture' } }) + '\n');
    sessions.terminals.set(session.id, {} as pty.IPty);
    return session;
  });
  store.commit({ sessions: active });
  const discover = sessions.discover.bind(sessions);
  const mock = t.mock.method(sessions, 'discover', async (session: ManagedSession, account: Account) => {
    if (active.indexOf(session) < 2) throw new Error('temporary read failure');
    return discover(session, account);
  });
  try {
    await assert.rejects(sessions.poll(), /^AggregateError: 0: temporary read failure\n1: temporary read failure$/);
    assert.equal(active[0].transcript, null);
    assert.ok(active.slice(2).every(session => session.transcript));
    mock.mock.restore(); await sessions.poll();
    assert.ok(active.every(session => session.transcript));
  } finally { sessions.terminals.clear(); }
});

test('repeat discovery binds the same work execution only once and an old exit error does not poison shutdown', async t => {
  const { sessions, a, root } = fixture(t);
  const bind = t.mock.method(WorkHistory.prototype, 'bind');
  const session = await sessions.start(a, root, 'discovery');
  await until(async () => { await sessions.poll(); return !!session.nativeId; });
  await sessions.poll(); await sessions.poll();
  assert.equal(bind.mock.callCount(), 1);
  const failure = t.mock.method(sessions, 'discover', async () => { throw new Error('fixture exit read failure'); });
  await sessions.stop(session.id);
  failure.mock.restore();
  assert.match(session.error!, /^작업은 종료됐지만 .* \(fixture exit read failure\)$/);
  assert.equal(sessions.terminals.has(session.id), false);
  await sessions.stop(session.id);
  assert.equal(session.state, 'stopped');
  assert.equal(readState(sessions.store).sessions.find(item => item.id === session.id)?.state, 'stopped');
  await sessions.shutdown();
});

test('a lost execution record stays reported after another session starts, until it and a failed link are saved', async t => {
  const { sessions, store, a, root } = fixture(t), ledger = join(store.directory, 'usage.sqlite');
  writeFileSync(ledger, 'damaged ledger'); const lost = await sessions.start(a, root, 'lost record'); rmSync(ledger);
  const kept = await sessions.start(a, root, 'kept record');
  assert.ok(sessions.terminals.has(lost.id) && sessions.terminals.has(kept.id));
  assert.match(sessions.workHistoryError ?? '', /실행 이력을 저장하지 못했습니다/);
  const reports = () => readState(store).activities.filter(event => /이력/.test(event.title)).map(event => [event.accountId, event.detail!.split(':')[0]]);
  assert.deepEqual(reports(), [[a.id, 'lost record']]);

  renameSync(ledger, ledger + '.kept'); mkdirSync(ledger);
  await until(async () => { await sessions.poll(); return !!kept.nativeId; }); await sessions.poll();
  assert.match(sessions.workHistoryError!, /연결하지 못했습니다/);
  assert.deepEqual(reports(), [[a.id, 'kept record'], [a.id, 'lost record']]);
  rmSync(ledger, { recursive: true }); renameSync(ledger + '.kept', ledger);
  await sessions.poll();
  assert.equal(sessions.workHistoryError, undefined, 'both records are saved once the ledger can be written');
});

for (const provider of ['claude', 'codex'] as const) test(`${provider} work that stopped and reconnected while its history could not be saved gives only later requests to its account`, async t => {
  const { sessions, store, a, root } = fixture(t, '', provider), files = ['usage.sqlite', 'usage-endings.json'].map(name => join(store.directory, name));
  const work = await sessions.start(a, root, 'full disk'), { id } = work;
  await until(async () => { await sessions.poll(); return (sessions as any).activities.get(id).safe; }); sessions.input(id, 'before\r');
  await until(async () => { await sessions.poll(); return !!work.transcript && readFileSync(work.transcript, 'utf8').includes('before') && (sessions as any).activities.get(id).safe; });
  const used = Date.now(); await delay(5);
  for (const file of files) { if (existsSync(file)) renameSync(file, file + '.kept'); mkdirSync(file); }
  await sessions.stop(id); const stopped = Date.now(); await delay(5);
  await sessions.restart(id); await sessions.poll(); const unsaved = Date.now();
  assert.match(sessions.workHistoryError!, /이력을 저장하지 못했습니다/);
  for (const file of files) { rmSync(file, { recursive: true }); if (existsSync(file + '.kept')) renameSync(file + '.kept', file); }
  await delay(5); await sessions.poll(); const saved = Date.now();
  assert.equal(sessions.workHistoryError, undefined);
  const ledger = new UsageLedger(store.directory); t.after(() => ledger.close());
  const owner = (at: number) => ledger.resolve({ provider, nativeId: work.nativeId, parentNativeId: null, at, attribution: 'unknown', project: '' } as unknown as Parameters<UsageLedger['resolve']>[0]).accountId ?? null;
  assert.deepEqual([used, stopped + 1, unsaved, saved].map(owner), [a.id, null, null, a.id]);
  await sessions.stop(id); assert.deepEqual(ledger.executions(id).map(run => run.endedAt !== null), [true, true]);
});

for (const provider of ['claude', 'codex'] as const) test(`imported default ${provider} login cannot start or resume an owned PTY`, async t => {
  const { sessions, store, root } = fixture(t, '', provider);
  const profile = fixtureAccount(root, { provider, slug: 'default', owned: false, directory: join(root, '.' + provider) });
  const credential = join(profile.directory, provider === 'codex' ? 'auth.json' : '.credentials.json');
  writeFileSync(credential, 'original fixture credential');
  store.commit({ accounts: [profile] });
  await assert.rejects(sessions.start(profile, root, 'login', 'login'), /원래 CLI/);
  assert.equal(store.state.sessions.length, 0);
  const old: ManagedSession = { id: randomUUID(), nativeId: null, transcript: null, accountId: profile.id, provider, kind: 'login', name: 'old', state: 'stopped', cwd: root, startedAt: Date.now(), loginState: 'cancelled' };
  store.commit({ sessions: [old] }); await assert.rejects(sessions.restart(old.id), /원래 CLI/);
  assert.equal(readFileSync(credential, 'utf8'), 'original fixture credential'); assert.equal(sessions.terminals.size, 0);
});

test('startup reconciles confirmed terminal switch rows and exposes interrupted recoveries without starting a PTY', t => {
  const { store, root, a, session, rollout } = setup(t);
  const target = account(root, { provider: 'codex' });
  store.state.accounts.push(target);
  const data = rollout(); session.nativeId = data.id; session.transcript = data.path; session.codexBinding!.status = 'verified';
  const source = { accountId: a.id, nativeId: data.id, transcript: data.path, codexBinding: session.codexBinding };
  for (const phase of ['completed', 'source-restored', 'target-starting', 'mismatch'] as const) {
    const op: SwitchOperation = {
      id: randomUUID(), previewId: randomUUID(), provider: a.provider, targetId: target.id, revision: 3,
      status: phase === 'target-starting' ? 'recovery-required' : 'running', createdAt: 100, updatedAt: 100,
      entries: [{ sessionId: session.id, name: session.name, source, target: { ...source, accountId: target.id }, phase: phase === 'mismatch' ? 'completed' : phase }],
    };
    session.accountId = phase === 'completed' ? target.id : a.id;
    const directory = join(root, phase);
    new Store(directory).commit({ accounts: [a, target], sessions: [session], switchOperations: [op] });
    const reopened = new Store(directory), saved = reopened.state.switchOperations![0];
    const pending = phase === 'mismatch' || phase === 'target-starting';
    assert.equal(reopened.state.sessions[0].state, 'stopped');
    assert.equal(saved.status, pending ? 'recovery-required' : 'complete');
    assert.equal(reopened.referencesSession(session.id), pending);
    assert.equal(saved.entries[0].phase, pending ? 'recovery-required' : phase);
    assert.equal(saved.revision, 4);
    assert.deepEqual(new Store(directory).state.switchOperations![0], saved);
  }
});

for (const failure of ['file', 'directory', 'unknown'] as const) test(`switch start keeps one durable account and stops before spawn on ${failure} failure`, async t => {
  const { sessions, store, a, root } = fixture(t), target = account(root, { provider: 'codex' });
  store.state.accounts.push(target);
  const session = await sessions.start(a, root, 'atomic start');
  await until(async () => { await sessions.poll(); return session.state === 'idle'; });
  const preview = await sessions.switchPreview(target, [session.id]);
  const writer = (store as any).writer, write = writer.write.bind(writer);
  let startingRevision = 0, syncing = false;
  const attempts: ManagedSession[] = [];
  t.mock.method(writer.io, 'fsyncSync', (fd: number) => {
    if (syncing && fstatSync(fd).isDirectory() === (failure === 'directory')) throw new Error('owned sync failure');
    fsyncSync(fd);
  });
  t.mock.method(writer, 'write', (bytes: Buffer, expected: Buffer | null) => {
    const candidate = parseStoredState(JSON.parse(bytes.toString()));
    const operation = candidate.switchOperations?.[0];
    if (operation?.entries[0].phase !== 'target-starting') return write(bytes, expected);
    attempts.push(candidate.sessions[0]); startingRevision = operation.revision;
    if (failure === 'unknown') throw new StatePublicationError('publication-unknown', new Error('owned failure'));
    syncing = true;
    try { return write(bytes, expected); } finally { syncing = false; }
  });
  const spawn = t.mock.method(sessions as any, 'spawn');
  const result = sessions.switchExecute(preview.id, preview.revision);
  if (failure === 'unknown') {
    await assert.rejects(result, { publication: 'publication-unknown' });
    assert.equal(store.writable, false);
    assert.equal(readState(store).switchOperations![0].entries[0].phase, 'source-stopped');
  } else {
    const operation = (await result)!;
    assert.equal(operation.entries[0].phase, 'recovery-required');
    assert.equal(operation.revision, startingRevision + (failure === 'directory' ? 1 : 0));
    assert.deepEqual(readState(store).switchOperations![0], operation);
  }
  assert.deepEqual(attempts.map(row => [row.accountId, row.state]), [[target.id, 'stopped']]);
  assert.equal(spawn.mock.callCount(), 0);
  assert.equal(store.state.sessions[0], session);
  assert.equal(session.accountId, failure === 'directory' ? target.id : a.id);
  const reopened = new Store(store.directory);
  assert.equal(reopened.state.sessions[0].accountId, session.accountId);
  assert.equal(reopened.state.switchOperations![0].entries[0].phase, 'recovery-required');
});

for (const readback of [true, false]) test(`source recovery stops after directory sync failure with ${readback ? 'confirmed' : 'unknown'} replacement`, async t => {
  const { sessions, store, a, root } = fixture(t), target = account(root, { provider: 'codex' });
  store.state.accounts.push(target);
  const session = await sessions.start(a, root, 'source replacement');
  await until(async () => { await sessions.poll(); return session.state === 'idle'; });
  const preview = await sessions.switchPreview(target, [session.id]);
  const spawn = t.mock.method(sessions as any, 'spawn', async () => { throw new Error('owned target failure'); });
  const failed = (await sessions.switchExecute(preview.id, preview.revision))!;
  assert.equal(session.accountId, target.id);
  assert.equal(failed.entries[0].phase, 'recovery-required');
  assert.equal(spawn.mock.callCount(), 1);
  const { io } = (store as any).writer;
  const open = io.openSync.bind(io);
  let injected = false;
  t.mock.method(io, 'fsyncSync', (fd: number) => {
    if (!injected && fstatSync(fd).isDirectory()) {
      injected = true;
      throw new Error('owned directory sync failure');
    }
    fsyncSync(fd);
  });
  t.mock.method(io, 'openSync', (...args: unknown[]) => {
    if (!readback && injected && args[0] === store.file) throw new Error('owned readback failure');
    return open(...args);
  });
  await assert.rejects(sessions.switchRecover(failed.id, session.id, 'source', failed.revision),
    { publication: readback ? 'published-verified' : 'publication-unknown' });
  assert.ok(injected);
  assert.equal(spawn.mock.callCount(), 1);
  const saved = readState(store);
  assert.equal(saved.sessions[0].accountId, a.id);
  assert.equal(saved.switchOperations![0].entries[0].phase, readback ? 'recovery-required' : 'target-starting');
  assert.equal(saved.switchOperations![0].revision, failed.revision + (readback ? 2 : 1));
  assert.equal(store.writable, readback);
  assert.equal(session.accountId, readback ? a.id : target.id);
  const reopened = new Store(store.directory);
  assert.equal(reopened.state.sessions[0].accountId, a.id);
  assert.equal(reopened.state.switchOperations![0].entries[0].phase, 'recovery-required');
});

for (const phase of ['source-stopped', 'target-starting', 'completed'] as const)
  test(`persistent ENOSPC at ${phase} exposes switch recovery without republishing or duplicating a PTY`, async t => {
    const { sessions, store, a, root } = fixture(t), target = account(root, { provider: 'codex' });
    store.state.accounts.push(target);
    const session = await sessions.start(a, root, 'interrupted');
    const peer = phase === 'source-stopped' ? await sessions.start(a, root, 'untouched') : undefined;
    await until(async () => { await sessions.poll(); return session.state === 'idle' && (!peer || peer.state === 'idle'); });
    const preview = await sessions.switchPreview(target, peer ? [session.id, peer.id] : [session.id]);
    const source = session.transcript!, bytes = readFileSync(source);
    const commit = store.commitSwitch.bind(store), io = (store as any).writer.io;
    let blocked = false, writes = 0, previous: Buffer | undefined;
    t.mock.method(store, 'commitSwitch', (...args: Parameters<Store['commitSwitch']>) => {
      if (!previous && args[0].entries[0].phase === phase) {
        previous = readFileSync(store.file);
        blocked = true;
      }
      commit(...args);
    });
    const write = io.writeSync;
    t.mock.method(io, 'writeSync', (fd: number, buffer: Buffer, offset: number, length: number, position: number) => {
      if (!blocked) return write(fd, buffer, offset, length, position);
      if (!writes++) return write(fd, buffer, offset, Math.min(length, 8), position);
      throw Object.assign(new Error('ENOSPC fixture'), { code: 'ENOSPC' });
    });
    try { await assert.rejects(sessions.switchExecute(preview.id, preview.revision), /^Error: 디스크에 남은 공간이 없습니다\./); }
    finally { blocked = false; }
    assert.ok(writes >= 3);
    assert.deepEqual(readFileSync(store.file), previous);
    assert.deepEqual(readFileSync(source), bytes);
    const durable = readState(store).switchOperations![0], current = store.state.switchOperations![0];
    assert.equal(durable.status, 'running');
    assert.equal(current.status, 'recovery-required');
    assert.equal(current.revision, durable.revision + 1);
    assert.equal(current.entries[0].phase, 'recovery-required');
    assert.deepEqual(current.entries[0].source, durable.entries[0].source);
    assert.deepEqual(current.entries[0].target, durable.entries[0].target);
    const live = sessions.terminals.get(session.id);
    assert.equal(!!live, phase === 'completed');
    assert.deepEqual(await sessions.switchExecute(preview.id, preview.revision), current);
    await assert.rejects(sessions.switchRecover(current.id, session.id, 'source', durable.revision), /변경/);
    if (live) {
      for (const side of ['source', 'target'] as const)
        await assert.rejects(sessions.switchRecover(current.id, session.id, side, current.revision), /먼저 종료/);
      assert.equal(sessions.terminals.get(session.id), live);
      await sessions.stop(session.id);
    }
    const restored = await sessions.switchRecover(current.id, session.id, 'source', current.revision);
    assert.equal(restored.entries[0].phase, 'source-restored');
    assert.equal(session.accountId, a.id);
    if (peer) {
      assert.equal(restored.entries[1].phase, 'failed');
      const terminal = sessions.terminals.get(peer.id);
      assert.ok(terminal);
      await sessions.switchRecover(restored.id, peer.id, 'source', restored.revision);
      assert.equal(sessions.terminals.get(peer.id), terminal);
    }
    assert.equal(readState(store).switchOperations![0].status, 'complete');
  });

for (const directorySync of [false, true]) test(`switch commits the last row and status together across ${directorySync ? 'directory' : 'file'} sync failure`, async t => {
  const { sessions, store, a, root } = fixture(t), target = account(root, { provider: 'codex' });
  store.state.accounts.push(target);
  const session = await sessions.start(a, root, 'committed');
  await until(async () => { await sessions.poll(); return session.state === 'idle'; });
  const preview = await sessions.switchPreview(target, [session.id]);
  let final = false, injected = false;
  const commit = store.commitSwitch.bind(store);
  t.mock.method(store, 'commitSwitch', (...args: Parameters<Store['commitSwitch']>) => {
    const [operation] = args;
    final = operation.entries[0].phase === 'completed';
    assert.equal(operation.status === 'complete', final);
    commit(...args);
  });
  t.mock.method((store as any).writer.io, 'fsyncSync', (fd: number) => {
    if (final && !injected && fstatSync(fd).isDirectory() === directorySync) { injected = true; throw new Error('owned sync failure'); }
    fsyncSync(fd);
  });
  const operation = await sessions.switchExecute(preview.id, preview.revision, async () => {
    assert.equal(sessions.snapshotSessions()[0].state, 'switching');
    assert.equal(session.state, 'idle');
    assert.throws(() => sessions.input(session.id, 'blocked'), /전환/);
  });
  assert.ok(injected); assert.equal(operation?.status, 'complete');
  const execution = sessions.terminals.get(session.id); assert.ok(execution);
  assert.deepEqual(await sessions.switchExecute(preview.id, preview.revision), operation);
  assert.equal(sessions.terminals.get(session.id), execution);
  await sessions.shutdown();
  const reopened = new Store(store.directory);
  assert.equal(reopened.referencesSession(session.id), false);
  assert.equal(reopened.state.sessions[0].accountId, target.id);
});

// Claude Code can take more than a second after its first output to refuse a conversation.
for (const late of [0, 900]) test(`a resume error ${late ? 'long after the first output' : 'at once'} allows target recovery without an unused original folder in a verified common workspace`, async t => {
  const { sessions, store, a, root } = fixture(t, '', 'claude');
  const target = account(root, { provider: 'claude' }); store.state.accounts.push(target);
  const workspace = new SharedWorkspace(root, store.directory, sessions.launcherEntry, profile => sessions.providers.verify(profile));
  Object.defineProperty(sessions, 'workspace', { value: workspace });
  const fixturePath = resolve('tests/fixtures/fake-cli.mjs'), failing = join(root, 'refuse-resume.mjs');
  writeFileSync(failing, `#!${process.execPath}\nif (process.argv[2] === "--resume") { console.error("resume refused"); await new Promise(resolve => setTimeout(resolve, ${late})); process.exit(7); }\nawait import(${JSON.stringify(pathToFileURL(fixturePath).href)});\n`, { mode: 0o700 });
  store.state.settings.claudePath = failing;
  const session = await sessions.start(a, root, 'common history');
  await until(() => !!sessions.buffer(session.id).data.includes('TEST TERMINAL'));
  sessions.input(session.id, 'sample turn\r');
  await until(async () => { await sessions.poll(); return session.state === 'idle' && !!session.transcript && sessions.buffer(session.id).data.includes('OK · test reply'); });
  const path = session.transcript!, bytes = readFileSync(path);
  const preview = await sessions.switchPreview(target, [session.id]);
  const operation = (await sessions.switchExecute(preview.id, preview.revision))!;
  assert.equal(operation.status, 'recovery-required'); assert.equal(session.state, 'error');
  assert.match(session.error!, /7/); assert.equal(sessions.terminals.size, 0);
  store.state.settings.claudePath = fixturePath;
  renameSync(a.directory, a.directory + '-moved');
  const restored = await sessions.switchRecover(operation.id, session.id, 'target', operation.revision);
  assert.equal(restored.status, 'complete'); assert.equal(session.accountId, target.id);
  assert.ok(sessions.terminals.has(session.id)); assert.deepEqual(readFileSync(path), bytes);
});

test('a stopped session can be read and removed while scrollback compression waits', async t => {
  const { sessions, store, a, root } = fixture(t, '', 'claude');
  const { id } = await sessions.start(a, root, 'scrollback');
  await until(() => !!sessions.buffers.get(id)?.includes('\x1b]0;Ready\x07'));
  sessions.buffers.append(id, 'output'.repeat(30_000));
  const data = sessions.buffer(id).data;
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const compact = t.mock.method(sessions.buffers, 'compact', () => held);
  try {
    await sessions.stop(id);
    assert.equal(compact.mock.callCount(), 1);
    assert.equal(readState(store).sessions[0].state, 'stopped');
    assert.equal(sessions.buffer(id).data, data);
    sessions.remove(id);
    assert.equal(sessions.buffers.has(id), false);
  } finally { release(); }
});

for (const mode of ['delayed exit', 'restored but still running', 'still interactive', 'reopened'] as const)
  test(`stopping Claude after terminal restoration waits for a real PTY exit: ${mode}`, async t => {
    const { sessions, a, root } = fixture(t, '', 'claude');
    let output!: (data: string) => void, exit!: (result: { exitCode: number }) => void, signals = 0;
    t.mock.method(sessions as any, 'spawnTerminal', () => ({
      onData(fn: typeof output) { output = fn; }, onExit(fn: typeof exit) { exit = fn; },
      kill() { signals++; }, write() {}, resize() {},
    }));
    const { id } = await sessions.start(a, root, 'closing');
    output('\x1b[?2004h');
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let settled = false;
    try {
      const first = sessions.stop(id), second = sessions.stop(id);
      const done = Promise.allSettled([first, second]).then(result => { settled = true; return result; });
      output('Resume this session with:');
      if (mode !== 'still interactive') { output('\x1b[?20'); output('04l'); }
      if (mode === 'reopened') output('\x1b[?2004h');
      t.mock.timers.tick(5000);
      await new Promise<void>(resolve => setImmediate(resolve));
      const restoring = mode === 'delayed exit' || mode === 'restored but still running';
      assert.equal(settled, !restoring);
      assert.equal(signals, 1);
      assert.ok(sessions.liveGenerations()[id]);
      if (restoring) {
        assert.equal(sessions.input(id, 'blocked', 1), false);
        t.mock.timers.tick(2500);
        if (mode === 'delayed exit') exit({ exitCode: 143 });
        else t.mock.timers.tick(2500);
      }
      const results = await done;
      for (const result of results) {
        assert.equal(result.status, mode === 'delayed exit' ? 'fulfilled' : 'rejected');
        if (result.status === 'rejected') assert.match(result.reason.message, /작업 종료를 확인하지/);
      }
      assert.equal(signals, 1);
    } finally {
      t.mock.timers.reset();
      if (sessions.terminals.has(id)) exit({ exitCode: 0 });
    }
  });

test('a switch timeout after PTY exit waits for final discovery before permitting retry', async t => {
  const { sessions, store, a, root } = fixture(t, '', 'claude');
  const target = account(root, { provider: 'claude' }); store.state.accounts.push(target);
  const session = await sessions.start(a, root, 'finishing'), { id } = session;
  await until(() => !!sessions.buffers.get(id)?.includes('TEST TERMINAL'));
  sessions.input(id, 'completed turn\r');
  await until(async () => { await sessions.poll(); return session.state === 'idle' && (sessions as any).activities.get(id)?.safe; });
  const preview = await sessions.switchPreview(target, [id]);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const discover = sessions.discover.bind(sessions);
  t.mock.method(sessions, 'discover', async (...args: Parameters<typeof discover>) => {
    if (!sessions.terminals.has(id)) await held;
    return discover(...args);
  });
  try {
    const operation = (await sessions.switchExecute(preview.id, preview.revision))!;
    assert.equal(operation.status, 'partial');
    assert.match(operation.entries[0].error!, /작업 종료 처리/);
    const retry = () => sessions.switchRetry(operation.id, [id], operation.revision);
    await assert.rejects(retry(), /작업 종료 처리/);
    await assert.rejects(sessions.switchRecover(operation.id, id, 'source', operation.revision), /작업 종료 처리/);
    await assert.rejects(sessions.restart(id), /계정 전환이 끝나지 않았습니다/);
    assert.throws(() => sessions.remove(id), /처리가 끝난/);
    assert.throws(() => sessions.assertRemovable(a.id), /전환 복구/);
    assert.equal(session.accountId, a.id);
    assert.equal(sessions.terminals.has(id), false);
    assert.notEqual(readState(store).sessions[0].state, 'stopped');
    const stopped = sessions.stop(id);
    release(); await stopped;
    assert.equal(session.state, 'stopped');
    assert.equal(readState(store).sessions[0].state, 'stopped');
    assert.equal((await retry()).status, 'complete');
    assert.equal(session.accountId, target.id);
    assert(sessions.terminals.has(id));
  } finally { release(); }
});

test('a confirmed turn after a timed-out switch exposes a later CLI failure', async t => {
  const { sessions, store, a, root } = fixture(t, '', 'claude');
  const target = account(root, { provider: 'claude' }); store.state.accounts.push(target);
  const binary = join(root, 'late-stop.mjs'), failure = join(root, 'fail-now');
  writeFileSync(binary, `#!${process.execPath}
import { existsSync } from 'node:fs';
process.on('SIGTERM', () => {});
await import(${JSON.stringify(pathToFileURL(resolve('tests/fixtures/fake-cli.mjs')).href)});
setInterval(() => { if (existsSync(${JSON.stringify(failure)})) process.exit(17); }, 20);
`, { mode: 0o700 });
  store.state.settings.claudePath = binary;
  const end = t.mock.method(WorkHistory.prototype, 'end');
  const session = await sessions.start(a, root, 'continued work'), { id } = session;
  await until(() => !!sessions.buffers.get(id)?.includes('TEST TERMINAL'));
  const generation = sessions.liveGenerations()[id];
  const turn = async (text: string) => {
    assert.equal(await sessions.input(id, text + '\r', generation), true);
    await until(async () => {
      await sessions.poll();
      return session.state === 'idle' && (sessions as any).activities.get(id)?.safe && readFileSync(session.transcript!, 'utf8').includes(text);
    });
  };
  await turn('first');
  const preview = await sessions.switchPreview(target, [id]);
  const operation = (await sessions.switchExecute(preview.id, preview.revision))!;
  assert.equal(operation.status, 'partial');
  assert.match(operation.entries[0].error!, /작업 종료를 확인하지/);
  const kept = await sessions.switchRecover(operation.id, id, 'source', operation.revision);
  assert.equal(kept.entries[0].phase, 'source-restored');
  await turn('second');
  writeFileSync(failure, '');
  await until(() => ['error', 'stopped'].includes(session.state));
  assert.equal(session.state, 'error');
  assert.match(session.error!, /17/);
  assert.equal(end.mock.calls[0].arguments[1], 'interrupted');
});

for (const receipt of ['new', 'old input', 'draft', 'duplicate', 'after exit', 'changed', 'shutdown'] as const) test('a late PTY failure before the next poll checks receipts: ' + receipt, async t => {
  const { sessions, store, a, root } = fixture(t, '', 'claude');
  const id = randomUUID(), nativeId = randomUUID(), folder = join(a.directory, 'projects', 'owned');
  const path = join(folder, nativeId + '.jsonl'), original = randomUUID();
  const turn = (uuid: string) => JSON.stringify({ type: 'user', uuid, sessionId: nativeId, message: { role: 'user', content: 'again' } }) + '\n';
  mkdirSync(folder, { recursive: true }); writeFileSync(path, turn(original));
  store.state.sessions.push({ id, kind: 'work', provider: 'claude', accountId: a.id, name: 'late exit', cwd: root, nativeId, transcript: path, hasInput: true, state: 'stopped', startedAt: Date.now() });
  let exit!: (result: { exitCode: number }) => void, signals = 0;
  t.mock.method(sessions as any, 'spawnTerminal', () => ({
    onData() {}, onExit(fn: typeof exit) { exit = fn; }, write() {}, resize() {},
    kill() { if (++signals > 1) exit({ exitCode: 0 }); },
  }));
  const session = await sessions.restart(id);
  const ledger = new UsageLedger(store.directory);
  t.after(() => ledger.close());
  const read = t.mock.method(SessionActivity.prototype, 'read');
  if (receipt === 'old input') assert.equal(sessions.input(id, 'again\r', 1), true);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const stop = assert.rejects(sessions.stop(id), /작업 종료를 확인하지/);
    assert.equal(sessions.input(id, 'blocked\r', 1), false);
    t.mock.timers.tick(5000); await stop;
  } finally { t.mock.timers.reset(); }
  if (receipt !== 'old input') assert.equal(sessions.input(id, receipt === 'draft' ? 'again' : 'again\r', 1), true);
  if (receipt !== 'after exit') appendFileSync(path, turn(receipt === 'duplicate' || receipt === 'changed' ? original : randomUUID()));
  exit({ exitCode: 17 });
  const before = ledger.executions(id)[0];
  assert.equal(before.state, 'stopped'); assert.ok(before.endedAt);
  assert.equal(sessions.input(id, 'blocked\r', 1), false);
  if (receipt === 'after exit' || receipt === 'changed') appendFileSync(path, turn(randomUUID()));
  if (receipt === 'shutdown') await sessions.shutdown();
  else await sessions.stop(id);
  assert.equal(signals, 1);
  const failed = receipt === 'new';
  assert.equal(session.state, failed ? 'error' : 'stopped');
  if (failed) assert.match(session.error!, /17/);
  assert.equal(readState(store).sessions[0].state, session.state);
  assert.deepEqual(ledger.executions(id), [{ ...before, state: failed ? 'interrupted' : 'stopped' }]);
  assert.equal(read.mock.callCount(), failed || receipt === 'duplicate' || receipt === 'changed' ? 1 : 0);
});

test('work history records the common settings applied before another provider changes them', async t => {
  const { sessions, root, a, store } = fixture(t);
  const settings = new CliSettings(store.directory);
  const before = settings.effective(a).revision;
  let exit!: (result: { exitCode: number }) => void;
  t.mock.method(sessions as any, 'spawnTerminal', () => {
    settings.seedDefaults('claude', { model: 'other' });
    return {
      onData() {}, onExit(fn: typeof exit) { exit = fn; }, kill() { exit({ exitCode: 0 }); },
    };
  });
  const { id } = await sessions.start(a, root, 'run before edit');
  assert.equal(settings.effective(a).revision, before + 1);
  await sessions.stop(id);
  const ledger = new UsageLedger(store.directory);
  try { assert.deepEqual(ledger.executions(id).map(run => run.settingsRevision), [before]); }
  finally { ledger.close(); }
});

test('a late receipt updates only the same managed cutoff across busy journal replays', t => {
  const root = temporary(t), owner = account(root), ledger = new UsageLedger(root), history = new WorkHistory(root);
  t.after(() => ledger.close());
  const start = (external = false) => ledger.start({ id: randomUUID(), nativeId: randomUUID(), cwd: root, provider: 'claude', startedAt: 1000 }, owner, 1, external);
  const first = start(), reverse = start(), other = start(), external = start(true);
  ledger.end(other.id, 'stopped', 1100); ledger.end(external.id, 'stopped', 1200);
  ledger.db.exec('BEGIN IMMEDIATE');
  try {
    for (const state of ['stopped', 'interrupted', 'interrupted'] as const) assert.throws(() => history.end(first.id, state, 1200), ledgerBusy);
    assert.throws(() => history.end(reverse.id, 'stopped', 1200), ledgerBusy);
  } finally { ledger.db.exec('ROLLBACK'); }
  history.end(reverse.id, 'interrupted', 1200);
  ledger.recoverEndings();
  assert.deepEqual(ledger.executions(first.workId), [{ ...first, endedAt: 1200, state: 'interrupted' }]);
  assert.deepEqual(ledger.executions(reverse.workId), [{ ...reverse, endedAt: 1200, state: 'interrupted' }]);
  const revision = ledger.localReportRevision();
  ledger.end(first.id, 'stopped', 1200); ledger.end(first.id, 'interrupted', 1200);
  ledger.end(other.id, 'interrupted', 1200); ledger.end(external.id, 'interrupted', 1200);
  assert.deepEqual(ledger.localReportRevision(), revision);
  assert.deepEqual(ledger.executions(other.workId), [{ ...other, endedAt: 1100, state: 'stopped' }]);
  assert.deepEqual(ledger.executions(external.workId), [{ ...external, endedAt: 1200, state: 'stopped' }]);
  assert.equal(ledger.hasDeferredEndings(), false); assert.equal(ledger.hasPendingReconciliation(), false);
});

test('keeping the original live session resolves a failed switch without a second PTY or target login', async t => {
  const { sessions, store, a, root } = fixture(t), target = account(root, { provider: 'codex' }); store.state.accounts.push(target);
  const session = await sessions.start(a, root, 'retained');
  await until(async () => { await sessions.poll(); return session.state === 'idle'; });
  const original = sessions.terminals.get(session.id);
  const preview = await sessions.switchPreview(target, [session.id]);
  const stopping = t.mock.method(sessions, 'stop', async () => { throw new Error('owned stop failure'); });
  const operation = (await sessions.switchExecute(preview.id, preview.revision))!;
  stopping.mock.restore();
  const reservation = sessions.holdSwitchInput({ type: 'session.switch.retry', operationId: operation.id, revision: operation.revision, sessionIds: [session.id] })!;
  try {
    assert.throws(() => sessions.input(session.id, 'late'), /계정 전환 중/);
    reservation.check();
    const generations = (sessions as any).generations as Map<string, number>;
    const generation = generations.get(session.id)!;
    generations.set(session.id, generation + 1);
    try { assert.throws(() => reservation.check(), /상태가 변경/); }
    finally { generations.set(session.id, generation); }
  } finally { reservation.release(); }
  assert.equal(operation.status, 'partial'); target.auth = 'signed-out'; target.subscription = false;
  const recovered = await sessions.switchRecover(operation.id, session.id, 'source', operation.revision);
  assert.equal(recovered.status, 'complete'); assert.equal(recovered.entries[0].phase, 'source-restored');
  assert.equal(sessions.terminals.get(session.id), original); assert.equal(session.accountId, a.id);
});

test('a running PTY remains selectable after running-state storage failure and concurrent stops signal it once', async t => {
  const { sessions, store, a, root } = fixture(t);
  const session = await sessions.start(a, root, 'already started');
  await until(() => !!sessions.buffers.get(session.id)?.includes('Ready'));
  sessions.input(session.id, 'hello\r');
  await until(() => !!sessions.buffers.get(session.id)?.includes('test reply'));
  await sessions.stop(session.id);
  t.mock.method(store, 'saveRunning', () => Promise.reject(new Error('owned state write failure')));
  await sessions.restart(session.id);
  assert.match(session.error!, /실행 중/);
  const terminal = sessions.terminals.get(session.id)!;
  const kill = t.mock.method(terminal, 'kill');
  await Promise.all([sessions.stop(session.id), sessions.stop(session.id)]);
  assert.equal(kill.mock.callCount(), 1); assert.equal(session.state, 'stopped');
});

test('registration warnings do not leave a pending login and verified removals purge every owned cache', async t => {
  const { sessions, store, a, root } = fixture(t, '', 'claude');
  let inject = true;
  t.mock.method((store as any).writer.io, 'fsyncSync', (fd: number) => {
    if (inject && fstatSync(fd).isDirectory()) { inject = false; throw new Error('owned directory sync failure'); }
    fsyncSync(fd);
  });
  await assert.rejects(sessions.start(a, root, 'login attempt', 'login'), { publication: 'published-verified' });
  const session = store.state.sessions[0];
  assert.equal(session.loginState, 'error'); assert.equal(sessions.terminals.size, 0);
  for (const action of ['single', 'many', 'trim']) {
    const count = action === 'trim' ? 21 : 1;
    const rows = Array.from({ length: count }, (_, i) => ({ ...session, id: randomUUID(), archivedAt: 1, startedAt: i }));
    store.commit({ sessions: rows });
    const id = rows[0].id;
    sessions.buffers.set(id, 'a'.repeat(160_000)); sessions.sequences.set(id, 99);
    inject = true;
    assert.throws(() => action === 'single' ? sessions.remove(id) : action === 'many' ? sessions.removeMany([id]) : sessions.trimLogins(), { publication: 'published-verified' });
    assert.ok(!inject); assert.ok(!sessions.buffers.has(id)); assert.ok(!sessions.sequences.has(id)); assert.equal(store.state.sessions.length, count - 1);
  }
});

for (const directorySync of [false, true]) test(`login verification survives one ${directorySync ? 'directory' : 'file'} save failure without duplicate callbacks`, async t => {
  const { sessions, store, a, root } = fixture(t, '', 'claude');
  const binary = join(root, 'owned-exit');
  writeFileSync(binary, `#!${process.execPath}\nprocess.exit(0)\n`, { mode: 0o700 });
  store.state.settings.claudePath = binary;
  let callbacks = 0, injected = false;
  t.mock.method(sessions, 'afterLogin', () => { callbacks++; });
  t.mock.method((store as any).writer.io, 'fsyncSync', (fd: number) => {
    if (!injected && store.state.sessions[0]?.loginState === 'checking' && fstatSync(fd).isDirectory() === directorySync) {
      injected = true; throw new Error('owned check failure');
    }
    fsyncSync(fd);
  });
  const session = await sessions.start(a, root, 'owned login', 'login');
  await until(() => !(sessions as any).executions.has(session.id));
  assert.ok(injected); assert.equal(callbacks, 1);
  assert.equal(session.loginState, 'checking'); assert.equal(readState(store).sessions[0].loginState, 'checking');
});

test('synchronous echo observers see each device request before replying and preserve a pending draft', async t => {
  const { sessions, a, root } = fixture(t);
  let output!: (data: string) => void, exit!: (result: { exitCode: number }) => void;
  const writes: string[] = [], requests: string[][] = [];
  const socket = { destroyed: false };
  t.mock.method(sessions as any, 'spawnTerminal', () => ({
    _socket: socket,
    onData(fn: typeof output) { output = fn; }, onExit(fn: typeof exit) { exit = fn; },
    kill() { exit({ exitCode: 0 }); }, write(data: string) { writes.push(data); }, resize() {},
  }));
  t.mock.method(sessions, 'emit', (event: AppEvent) => {
    if (event.type !== 'terminal' || !event.data.endsWith('n')) return;
    const { data, replyRanges } = sessions.buffer(event.id);
    requests.push((replyRanges ?? []).map(([start, end]) => data.slice(start, end)));
    sessions.input(event.id, event.data.endsWith('5n') ? '\x1b[0n' : '\x1b[1;1R', event.generation);
  });
  const { id } = await sessions.start(a, root, 'echo');
  sessions.buffer(id);
  // The size limit seals the old packet before the new echo is published.
  const status = '\x1b[5n';
  output('x'.repeat(terminalBufferLimit - status.length) + status);
  sessions.input(id, 'draft');
  output('\x1b[6n');
  assert.deepEqual(requests, [[status], ['\x1b[6n']]);
  assert.equal(sessions.buffer(id).replyRanges, undefined);
  // A late Enter must not submit the draft in the gap before the close event.
  socket.destroyed = true;
  assert.equal(sessions.input(id, '\r'), false);
  assert.equal(sessions.get(id).hasInput, undefined);
  assert.deepEqual(writes, ['draft', '\x1b[0n', '\x1b[1;1R']);
  assert.equal((sessions as any).activities.get(id).inputState, 'draft');
  await sessions.stop(id);
});

test('hidden PTYs batch redraws but flush split queries, first echoes and restored output in order', async t => {
  const { sessions, a, root } = fixture(t);
  let output!: (data: string) => void, exit!: (result: { exitCode: number }) => void;
  const packets: Extract<AppEvent, { type: 'terminal' }>[] = [];
  t.mock.method(sessions as any, 'spawnTerminal', () => ({
    onData(fn: typeof output) { output = fn; }, onExit(fn: typeof exit) { exit = fn; },
    kill() { exit({ exitCode: 0 }); }, write() {}, resize() {},
  }));
  t.mock.method(sessions, 'emit', (event: AppEvent) => {
    parseAppEvent(event);
    if (event.type === 'terminal') packets.push(event);
  });
  sessions.watchTerminals([]);
  const { id } = await sessions.start(a, root, 'hidden');
  sessions.watchTerminals([id]);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    sessions.setWindowVisible(false);
    output('first'); t.mock.timers.tick(10); output(' second\x1b[');
    assert.equal(packets.length, 0);
    output('6n');
    assert.equal(packets[0].data, 'first second\x1b[6n');
    output('normal'); output('\x1b]10;?\x1b');
    assert.equal(packets.length, 1, 'An older pending request must not disable batching');
    output('\\');
    assert.equal(packets[1].data, 'normal\x1b]10;?\x1b\\');
    assert.ok(sessions.input(id, 'a', 1)); output('echo');
    assert.equal(packets[2].data, 'echo');
    output('timer'); t.mock.timers.tick(64);
    assert.equal(packets[3].data, 'timer');
    const burst = Array.from({ length: 321 }, (_, i) => String(i) + '기'.repeat(1020));
    burst.forEach(output);
    sessions.setWindowVisible(true);
    assert.equal(packets.slice(4).map(packet => packet.data).join(''), burst.join(''));
    assert.ok(packets.every((packet, i) => packet.data.length <= terminalBufferLimit && (!i || packet.sequence === packets[i - 1].sequence + 1)));
    assert.equal(sessions.buffer(id).data, burst.join('').slice(-terminalBufferLimit));
    const restored = packets.length;
    output('visible'); t.mock.timers.tick(10);
    assert.equal(packets[restored].data, 'visible');
    sessions.setWindowVisible(false);
    output('shutdown'); sessions.beginClosing(); sessions.setWindowVisible(true);
    t.mock.timers.tick(128);
    assert.equal(packets.length, restored + 1);
  } finally { t.mock.timers.reset(); }
});

test('retained tabs batch independently and flush on promotion, query, echo and exit', async t => {
  const { sessions, a, root } = fixture(t);
  const pushes: ((data: string) => void)[] = [];
  const packets: Extract<AppEvent, { type: 'terminal' }>[] = [];
  t.mock.method(sessions as any, 'spawnTerminal', () => {
    let exit: (result: { exitCode: number }) => void;
    return {
      onData(fn: (data: string) => void) { pushes.push(fn); }, onExit(fn: typeof exit) { exit = fn; },
      kill() { exit({ exitCode: 0 }); }, write() {}, resize() {},
    };
  });
  t.mock.method(sessions, 'emit', (event: AppEvent) => { if (event.type === 'terminal') packets.push(event); });
  sessions.watchTerminals([]);
  const first = (await sessions.start(a, root, 'visible')).id;
  const second = (await sessions.start(a, root, 'retained')).id;
  const initial = sessions.buffer(second);
  const background = { id: second, background: true } as const;
  const delivered = (id: string) => packets.filter(event => event.id === id).map(event => event.data);
  sessions.watchTerminals([first, background]);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    pushes[1]('one'); pushes[0]('A'); t.mock.timers.tick(10);
    pushes[1](' two'); pushes[0]('B'); t.mock.timers.tick(10);
    assert.deepEqual(delivered(first), ['A', 'B']); assert.deepEqual(delivered(second), []);
    t.mock.timers.tick(44); assert.deepEqual(delivered(second), ['one two']);
    pushes[1]('split\x1b['); pushes[1]('5n');
    assert.equal(delivered(second).at(-1), 'split\x1b[5n');
    assert.equal(sessions.input(second, 'a'), true);
    pushes[1]('echo'); assert.equal(delivered(second).at(-1), 'echo');
    pushes[1]('about to show');
    sessions.watchTerminals([first, background, second]);
    assert.equal(delivered(second).at(-1), 'about to show');
    pushes[1]('shown'); t.mock.timers.tick(10);
    assert.equal(delivered(second).at(-1), 'shown');
    pushes[1]('about to hide'); sessions.watchTerminals([first, background]);
    pushes[1]('before snapshot');
    const snapshot = sessions.buffer(second);
    t.mock.timers.tick(80);
    assert.deepEqual(delivered(second), ['one two', 'split\x1b[5n', 'echo', 'about to show', 'shown', 'about to hide', 'before snapshot']);
    assert.equal(snapshot.data, initial.data + delivered(second).join(''));
    assert.equal(snapshot.sequence, initial.sequence + delivered(second).length);
    pushes[1]('last');
  } finally { t.mock.timers.reset(); }
  await sessions.stop(second);
  assert.equal(delivered(second).at(-1), 'last');
  assert.deepEqual(packets.filter(event => event.id === second).map(event => event.sequence - initial.sequence), [1, 2, 3, 4, 5, 6, 7, 8]);
});

test('a reconnected work starts without the terminal modes that the ended CLI left on', async t => {
  const { sessions, a, root } = fixture(t, '', 'claude');
  const terms: { data?: (data: string) => void; exit?: (result: { exitCode: number }) => void }[] = [];
  t.mock.method(sessions as any, 'spawnTerminal', () => {
    const term: typeof terms[number] = {}; terms.push(term);
    return { cols: 120, rows: 32, onData: (fn: typeof term.data) => { term.data = fn; }, onExit: (fn: typeof term.exit) => { term.exit = fn; },
      kill: () => term.exit?.({ exitCode: 0 }), write() {}, resize() {} };
  });
  const { id } = await sessions.start(a, root, 'focus reports', 'login');
  terms[0].data!('\x1b[?1004h\x1b[?1000hfirst');
  await sessions.stop(id);
  await sessions.restart(id);
  // A login clears its earlier output, so the reset is the first thing the open view receives.
  assert.equal(sessions.buffer(id).data, '\x1b[?1004l\x1b[?1000l');
  await sessions.stop(id);
});

test('a full-screen CLI draws its screen again only when its first drawing is no longer retained', async t => {
  const { sessions, a, root } = fixture(t, '', 'claude');
  const sizes: number[][] = [], terms: { data?: (data: string) => void; exit?: (result: { exitCode: number }) => void }[] = [];
  t.mock.method(sessions as any, 'spawnTerminal', () => {
    const term: typeof terms[number] = {}; terms.push(term);
    return { cols: 120, rows: 32, onData: (fn: typeof term.data) => { term.data = fn; }, onExit: (fn: typeof term.exit) => { term.exit = fn; },
      kill: () => term.exit?.({ exitCode: 0 }), write() {}, resize: (cols: number, rows: number) => { sizes.push([cols, rows]); } };
  });
  const { id } = await sessions.start(a, root, 'full screen', 'login');
  const push = terms[0].data!, settled = () => delay(80);
  sessions.resize(id, 100, 40); sizes.length = 0;
  push('\x1b[?1049h\x1b[?25l');
  assert.equal(sessions.replay(id).modes, undefined); await settled();
  assert.deepEqual(sizes, []);
  push('x'.repeat(terminalBufferLimit));
  assert.match(sessions.replay(id).modes!, /\?1049h/); sessions.replay(id);
  assert.deepEqual(sizes, [[100, 39]]); await settled();
  assert.deepEqual(sizes, [[100, 39], [100, 40]]);
  // A window resized meanwhile keeps its new size.
  sessions.replay(id); sessions.resize(id, 90, 30); await settled();
  assert.deepEqual(sizes.slice(2), [[100, 39], [90, 30], [90, 30]]);
  sizes.length = 0; push('\x1b[?1049l');
  sessions.replay(id); await settled();
  assert.deepEqual(sizes, []);
  push('\x1b[?1049h' + 'x'.repeat(terminalBufferLimit)); sessions.replay(id);
  await sessions.stop(id); await settled();
  assert.deepEqual(sizes, [[90, 29]]);
});

test('only observed PTYs emit, snapshots seal bursts, and replacements retain independent generations', async t => {
  const { sessions, a, root } = fixture(t, '', 'claude');
  const received: { data: string; sequence: number; generation?: number }[] = [];
  const terms: { data?: (data: string) => void; exit?: (result: { exitCode: number }) => void }[] = [];
  t.mock.method(sessions, 'emit', (event: AppEvent) => { if (event.type === 'terminal') received.push(event); });
  t.mock.method(sessions as any, 'spawnTerminal', () => {
    const term: typeof terms[number] = {}; terms.push(term);
    return { onData: (fn: typeof term.data) => { term.data = fn; }, onExit: (fn: typeof term.exit) => { term.exit = fn; },
      kill: () => term.exit?.({ exitCode: 0 }), write() {}, resize() {} };
  });
  const tick = () => delay(20);
  sessions.watchTerminals([]);
  const login = await sessions.start(a, root, 'stream', 'login'), id = login.id;
  const push = terms[0].data!;
  push('\x1b[?20'); push('04h'); push('초기');
  sessions.watchTerminals([id]);
  const before = sessions.buffer(id);
  assert.match(before.data, /\x1b\[\?2004h초기$/); assert.equal(received.length, 0);
  push('\ud83d'); push('\ude00'); push('\x1b['); push('c');
  const middle = sessions.buffer(id);
  assert.equal(middle.sequence, before.sequence + 1);
  assert.deepEqual(middle.replyRanges, [[middle.data.length - 3, middle.data.length]]);
  assert.equal(received[0].data, '😀\x1b[c');
  push('한'); push('글'); await tick();
  assert.equal(received.length, 2); assert.equal(received[1].sequence, middle.sequence + 1);
  assert.equal(received[1].generation, 1); assert.equal(received[1].data, '한글');
  sessions.setWindowVisible(false);
  push('before unload'); sessions.watchTerminals([]); push(' hidden'); await tick();
  assert.equal(received.length, 2); assert.match(sessions.buffer(id).data, /before unload hidden$/);
  sessions.watchTerminals(null);
  const large = '작업👩‍💻'.repeat(20_000);
  push(large); push(large); push('at exit');
  await sessions.stop(id);
  assert.equal(received.slice(2).map(packet => packet.data).join(''), large + large + 'at exit');
  assert.equal(sessions.buffer(id).data, (large + large + 'at exit').slice(-160_000));
  await sessions.restart(id);
  push('stale'); terms[1].data!('fresh'); sessions.setWindowVisible(true);
  assert.equal(received.at(-1)?.generation, 2);
  assert.match(received.at(-1)!.data, /fresh$/);
  assert.doesNotMatch(sessions.buffer(id).data, /stale|at exit/);
  const sent = received.length;
  assert.ok(sessions.input(id, 'a', 2));
  terms[1].data!('echo');
  assert.equal(received.length, sent + 1, 'An input echo bypasses the redraw timer');
  await sessions.stop(id); sessions.remove(id);
  assert.throws(() => sessions.buffer(id));
  assert.equal((sessions as any).outputPackets.size, 0);
});

test('start and restart preserve original spawn failure when error-state save fails and pass COLORFGBG in PTY env', async t => {
  let theme: 'light' | 'dark' | undefined = 'light';
  let sessions!: Sessions;
  const root = temporary(t, () => sessions?.shutdown()), store = new Store(root), a = account(root);
  store.state.settings.claudePath = resolve('tests/fixtures/fake-cli.mjs');
  store.commit({ accounts: [a] });
  const providers = new Providers(root, () => store.state.settings, profileGuard(root, store.directory, () => store.state.accounts));
  providers.identity = async () => ({ connected: true, subscription: true, email: a.email, identity: a.identity, plan: a.plan });
  const envs: Array<Record<string, string>> = [];
  let failSpawn = false;
  sessions = new Sessions(store, providers, () => {}, () => {}, () => {}, resolve('dist-electron/launcher.cjs'), (_file, _args, options) => {
    envs.push({ ...(options.env as Record<string, string>) });
    if (failSpawn) throw new Error('primary spawn error');
    let exit: ((e: { exitCode: number }) => void) | undefined;
    return {
      pid: 999999,
      onData: () => ({ dispose() {} }),
      onExit: (fn: (e: { exitCode: number }) => void) => { exit = fn; return { dispose() {} }; },
      kill: () => exit?.({ exitCode: 0 }),
      write() {},
      resize() {},
    } as any;
  }, undefined, undefined, () => theme);

  const first = await sessions.start(a, root, 'theme-light');
  assert.equal(envs.at(-1)?.COLORFGBG, '0;15');
  await sessions.stop(first.id);
  t.mock.method(sessions as any, 'conversation', async () => ({ nativeId: first.nativeId, transcript: first.transcript ?? '/owned/transcript.jsonl' }));
  theme = 'dark';
  await sessions.restart(first.id);
  assert.equal(envs.at(-1)?.COLORFGBG, '15;0');
  await sessions.stop(first.id);

  // When both spawn and error-state save fail, the primary spawn failure is preserved.
  failSpawn = true;
  const originalSave = store.save.bind(store);
  const saveMock = t.mock.method(store, 'save', () => { throw new Error('secondary save failure'); });
  try {
    await assert.rejects(sessions.start(a, root, 'fail-start'), /primary spawn error/);
    await assert.rejects(sessions.restart(first.id), /primary spawn error/);
    store.storageError = 'disk unavailable';
    await assert.rejects(sessions.restart(first.id), /primary spawn error/);
  } finally {
    store.storageError = undefined;
    saveMock.mock.restore();
    store.save = originalSave;
  }
});

test('prepareTransfers skips the second transfer preflight when workspace.prepare made no changes', async t => {
  const { root, store, a, sessions } = fixture(t, '', 'claude');
  const target = account(root); store.state.accounts.push(target);
  const workspace = new SharedWorkspace(root, store.directory, sessions.launcherEntry, profile => sessions.providers.verify(profile));
  Object.defineProperty(sessions, 'workspace', { value: workspace });
  await workspace.prepare(a);
  await workspace.prepare(target);
  const session = await sessions.start(a, root, 'already-linked');
  await until(() => /TEST TERMINAL/.test(sessions.buffers.get(session.id) ?? ''));
  sessions.input(session.id, 'completed turn\r');
  await until(async () => { await sessions.poll(); return (sessions as any).activities.get(session.id)?.safe; });
  const preview = await sessions.switchPreview(target, [session.id]);
  let dryRunTransfers = 0;
  const originalConversation = (sessions as any).conversation.bind(sessions);
  t.mock.method(sessions as any, 'conversation', (...args: unknown[]) => {
    if (args[0] === 'transfer' && args[4] === true) dryRunTransfers++;
    return originalConversation(...args);
  });
  const switched = await sessions.switchExecute(preview.id, preview.revision, async () => { await workspace.prepare(target); });
  assert.equal(switched?.status, 'complete');
  assert.equal(dryRunTransfers, 1);
});

for (const folder of ['sessions', 'archived_sessions']) test(`a fork kept in the ${folder} of an unconnected Codex account refuses only that conversation`, async t => {
  const { root, store, a, sessions } = fixture(t);
  a.name = '개인';
  const other = account(root, { provider: 'codex', name: '회사' }); store.state.accounts.push(other);
  const workspace = new SharedWorkspace(root, store.directory, sessions.launcherEntry, profile => sessions.providers.verify(profile));
  t.after(() => workspace.close());
  Object.defineProperty(sessions, 'workspace', { value: workspace });
  await workspace.prepare(a);
  const [forked, unrelated] = [await sessions.start(a, root, 'forked'), await sessions.start(a, root, 'unrelated')];
  for (const session of [forked, unrelated]) {
    await until(() => /TEST TERMINAL/.test(sessions.buffers.get(session.id) ?? ''));
    sessions.input(session.id, `${session.name} turn\r`);
  }
  await until(async () => { await sessions.poll(); return [forked, unrelated].every(session => session.state === 'idle' && session.transcript && /OK · test reply/.test(sessions.buffer(session.id).data)); });
  for (const session of [forked, unrelated]) await sessions.stop(session.id);
  const shared = realpathSync(forked.transcript!), copy = join(other.directory, folder, basename(shared));
  const header = readFileSync(shared, 'utf8').split('\n')[0];
  mkdirSync(join(other.directory, folder), { recursive: true });
  writeFileSync(copy, header + '\n' + JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'other branch' } }) + '\n');
  const originals = [shared, copy].map(path => readFileSync(path));

  await assert.rejects(workspace.prepare(other), /갈라졌/);
  await sessions.restart(unrelated.id);
  await until(() => /Conversation resumed/.test(sessions.buffers.get(unrelated.id) ?? ''));
  await assert.rejects(sessions.restart(forked.id), folder === 'sessions' ? { message: `회사: ${divergedHistory(relative(other.directory, copy)).message}` } : /보관/);
  assert.equal(sessions.terminals.has(forked.id), false);
  assert.deepEqual([shared, copy].map(path => readFileSync(path)), originals);
});

for (const [provider, sameFolder] of [['codex', true], ['claude', true], ['claude', false]] as const) test(`switching a forked ${provider} conversation${sameFolder ? '' : ' in another project folder'} names the account whose conflict check can settle it`, async t => {
  const { root, store, a, sessions } = fixture(t, '', provider);
  a.name = '개인';
  const target = account(root, { provider, name: '회사' }); store.state.accounts.push(target);
  const workspace = new SharedWorkspace(root, store.directory, sessions.launcherEntry, profile => sessions.providers.verify(profile));
  t.after(() => workspace.close());
  Object.defineProperty(sessions, 'workspace', { value: workspace });
  await workspace.prepare(a);
  const session = await sessions.start(a, root, 'forked');
  await until(() => /TEST TERMINAL/.test(sessions.buffers.get(session.id) ?? ''));
  assert.ok(sessions.input(session.id, 'first turn\r'));
  await until(async () => { await sessions.poll(); return session.state === 'idle' && !!session.transcript && /OK · test reply/.test(sessions.buffer(session.id).data); });
  const directory = workspace.access(a).directory, shared = realpathSync(session.transcript!), inside = relative(realpathSync(directory), shared);
  const copy = join(target.directory, sameFolder ? inside : join('projects', 'elsewhere', basename(shared))), rows = readFileSync(shared, 'utf8').trimEnd().split('\n');
  mkdirSync(dirname(copy), { recursive: true });
  writeFileSync(copy, [...rows.slice(0, -1), rows.at(-1)!.replace(/\}$/, ',"branch":"other"}')].join('\n') + '\n');
  const originals = [shared, copy].map(path => readFileSync(path));

  const { sessions: [row] } = await sessions.switchPreview(target, [session.id]);
  assert.equal(row.eligible, false);
  assert.equal(row.reason, `회사: ${divergedHistory(relative(target.directory, copy)).message}`);
  const inspection = await workspace.inspect(target), choose = (use: 'original' | 'shared') => workspace.resolve(target, inspection.revision, [{ path: relative(target.directory, copy), use }], path => sessions.workUsing(path));
  assert.deepEqual(inspection.conflicts.map(({ path }) => path), [relative(target.directory, copy)]);
  await assert.rejects(choose('original'), /forked.*종료/);
  assert.ok(sessions.terminals.has(session.id));
  assert.deepEqual([shared, copy].map(path => readFileSync(path)), originals);
  await choose('shared');
  assert.deepEqual((await sessions.switchPreview(target, [session.id])).sessions.map(({ eligible, reason }) => [eligible, reason]), [[true, undefined]]);
  assert.deepEqual([shared, join(inspection.originals!, relative(target.directory, copy))].map(path => readFileSync(path)), originals);
});

test('initial dimensions clamp safely, sequence 1 flushes immediately, and duplicate recent project writes are skipped within 10s', async t => {
  const { root, store, a, sessions } = fixture(t, '', 'claude');
  store.state.settings.accountBanner = false;
  const sizes: Array<{ cols?: number; rows?: number }> = [];
  const packets: Extract<AppEvent, { type: 'terminal' }>[] = [];
  const pushes: Array<(data: string) => void> = [];
  t.mock.method(sessions as any, 'spawnTerminal', (_file: string, _args: string[], options: { cols?: number; rows?: number }) => {
    sizes.push({ cols: options.cols, rows: options.rows });
    let exit: ((e: { exitCode: number }) => void) | undefined;
    return {
      pid: 999998,
      onData: (fn: (data: string) => void) => { pushes.push(fn); },
      onExit: (fn: (e: { exitCode: number }) => void) => { exit = fn; },
      kill: () => exit?.({ exitCode: 0 }),
      write() {},
      resize() {},
    };
  });
  t.mock.method(sessions, 'emit', (event: AppEvent) => { if (event.type === 'terminal') packets.push(event); });
  const commitPatches: Array<Parameters<Store['commit']>[0]> = [];
  const originalCommit = store.commit.bind(store);
  t.mock.method(store, 'commit', (patch: Parameters<Store['commit']>[0], apply?: Parameters<Store['commit']>[1]) => {
    commitPatches.push(patch);
    return originalCommit(patch, apply);
  });
  const otherDir = join(root, 'other-project'); mkdirSync(otherDir);

  const first = await sessions.start(a, root, 'initial-sized', 'work', undefined, { cols: 999, rows: 2 });
  assert.deepEqual(sizes[0], { cols: 500, rows: 5 });
  assert.equal(commitPatches.length, 1);
  assert.equal(commitPatches[0].recentProjects?.[0]?.cwd, root);
  // First visible packet (sequence === 1) flushes synchronously with zero timer wait.
  pushes[0]('immediate-first-frame');
  assert.equal(packets.length, 1);
  assert.equal(packets[0].sequence, 1);
  assert.equal(packets[0].data, 'immediate-first-frame');

  // Same top project within 10 seconds skips duplicate recentProjects patch while still committing once.
  const second = await sessions.start(a, root, 'same-project-fast', 'work', undefined, { cols: 142, rows: 38 });
  assert.deepEqual(sizes[1], { cols: 142, rows: 38 });
  assert.equal(commitPatches.length, 2);
  assert.equal(commitPatches[1].recentProjects, undefined);

  // Different project still records atomically in the single commit.
  const third = await sessions.start(a, otherDir, 'other-project', 'work', undefined, { cols: 10, rows: 400 });
  assert.deepEqual(sizes[2], { cols: 20, rows: 200 });
  assert.equal(commitPatches.length, 3);
  assert.equal(commitPatches[2].recentProjects?.[0]?.cwd, otherDir);

  await sessions.stop(first.id);
  await sessions.stop(second.id);
  await sessions.stop(third.id);
});

test('archiveMany bulk-archives ended work sessions in one commit and skips active, login, archived and missing IDs', async t => {
  const { root, store, a, sessions } = fixture(t, '', 'claude');
  const active = await sessions.start(a, root, 'still-running');
  const ended1: ManagedSession = { id: randomUUID(), kind: 'work', provider: 'claude', accountId: a.id, cwd: root, name: 'ended-1', nativeId: null, transcript: null, state: 'stopped', startedAt: 1 };
  const ended2: ManagedSession = { id: randomUUID(), kind: 'work', provider: 'claude', accountId: a.id, cwd: root, name: 'ended-2', nativeId: null, transcript: null, state: 'error', startedAt: 2 };
  const alreadyArchived: ManagedSession = { id: randomUUID(), kind: 'work', provider: 'claude', accountId: a.id, cwd: root, name: 'archived', nativeId: null, transcript: null, state: 'stopped', startedAt: 3, archivedAt: 123 };
  const login: ManagedSession = { id: randomUUID(), kind: 'login', provider: 'claude', accountId: a.id, cwd: root, name: 'login', nativeId: null, transcript: null, state: 'stopped', startedAt: 4, loginState: 'complete' };
  store.commit({ sessions: [...store.state.sessions, ended1, ended2, alreadyArchived, login] });

  let commits = 0;
  const origCommit = store.commit.bind(store);
  t.mock.method(store, 'commit', (...args: Parameters<Store['commit']>) => { commits++; return origCommit(...args); });

  const count = sessions.archiveMany([active.id, ended1.id, ended2.id, ended1.id, alreadyArchived.id, login.id, randomUUID()]);
  assert.equal(count, 2);
  assert.equal(commits, 1);
  assert.ok(ended1.archivedAt && ended2.archivedAt);
  assert.equal(active.archivedAt, undefined);
  assert.equal(alreadyArchived.archivedAt, 123);
  assert.equal(login.archivedAt, undefined);
  assert.equal(sessions.archiveMany([ended1.id, active.id]), 0);
  assert.equal(commits, 1);

  // Undo names the same work. Work archived earlier and left out of it stays archived.
  assert.equal(sessions.archiveMany([active.id, ended1.id, ended2.id, login.id, randomUUID()], false), 2);
  assert.equal(commits, 2);
  assert.ok(![ended1, ended2, active].some(session => 'archivedAt' in session));
  assert.equal(alreadyArchived.archivedAt, 123);
  assert.ok(readState(store).sessions.every(session => (session.archivedAt === 123) === (session.id === alreadyArchived.id)));
  await sessions.stop(active.id);
});

test('ended inactive session buffers evict in LRU order while preserving active and watched sessions', t => {
  const { sessions, store, a, root } = fixture(t, '', 'claude');
  const activeId = randomUUID(), watchedId = randomUUID();
  const endedIds = Array.from({ length: 70 }, () => randomUUID());
  const rows: ManagedSession[] = [activeId, watchedId, ...endedIds].map((id, i) => ({
    id, kind: 'work', provider: 'claude', accountId: a.id, cwd: root, name: `s-${i}`, nativeId: null, transcript: null, state: 'stopped', startedAt: i,
  }));
  store.commit({ sessions: rows });
  sessions.terminals.set(activeId, {} as pty.IPty);
  sessions.buffers.set(activeId, 'active-data');
  sessions.buffers.set(watchedId, 'watched-data');
  for (const id of endedIds) sessions.buffers.set(id, `ended-${id}`);
  // Touch endedIds[0] so it becomes MRU and survives LRU eviction while endedIds[1..6] evict.
  assert.equal(sessions.buffers.get(endedIds[0]), `ended-${endedIds[0]}`);
  sessions.watchTerminals([watchedId]);
  try {
    assert.equal(sessions.buffers.has(activeId), true);
    assert.equal(sessions.buffers.has(watchedId), true);
    assert.equal(sessions.buffers.has(endedIds[0]), true);
    assert.equal(sessions.buffers.has(endedIds[1]), false);
    assert.equal(sessions.buffers.size, 66); // 2 protected + 64 inactive cap
  } finally { sessions.terminals.clear(); }
});

test('sessions.restart verifies identity once, settingsRevision skips CliSettings read, stop tolerates exited PTY kill errors, and WorkHistory reuses and reopens on inode swap', async t => {
  const { sessions, store, a, root } = fixture(t, '', 'claude');
  writeFileSync(join(a.directory, '.credentials.json'), '{}', { mode: 0o600 });
  const providers = (sessions as unknown as { providers: Providers }).providers;
  const assertId = t.mock.method(providers, 'assertExecutionIdentity');

  // 1. Passing settingsRevision with prepared=true records the revision without requiring cli-settings.json on disk.
  const prepared = await sessions.start(a, root, 'prepared-rev', 'work', true, undefined, 42);
  assert.equal(assertId.mock.callCount(), 0, 'prepared start trusts caller identity check');
  await until(() => !!sessions.buffers.get(prepared.id)?.includes('Ready'));
  sessions.input(prepared.id, 'hello\r');
  await until(() => !!sessions.buffers.get(prepared.id)?.includes('test reply'));
  const ledgerCheck = new UsageLedger(store.directory);
  try {
    const exec = ledgerCheck.executions().find(row => row.workId === prepared.id);
    assert.ok(exec);
    assert.equal(exec.settingsRevision, 42);
  } finally {
    ledgerCheck.close();
  }

  // 2. stop() tolerates terminal.kill() throwing on an already-exited PTY.
  const term = sessions.terminals.get(prepared.id)!;
  const origKill = term.kill.bind(term);
  let threw = false;
  t.mock.method(term, 'kill', (sig?: string) => {
    if (!threw) {
      threw = true;
      origKill(sig);
      throw new Error('ESRCH: process already exited');
    }
    return origKill(sig);
  });
  await sessions.stop(prepared.id);
  assert.equal(threw, true);
  assert.equal(prepared.state, 'stopped');

  // 3. Unprepared restart calls assertExecutionIdentity at most ONCE (not 2x or 3x).
  assertId.mock.resetCalls();
  await sessions.restart(prepared.id);
  assert.equal(assertId.mock.callCount(), 1, 'unprepared restart must verify execution identity only once');
  await sessions.stop(prepared.id);

  // 4. Prepared restart with settingsRevision skips assertExecutionIdentity completely.
  assertId.mock.resetCalls();
  await sessions.restart(prepared.id, true, undefined, 43);
  assert.equal(assertId.mock.callCount(), 0, 'prepared restart must skip redundant identity verification');
  await sessions.stop(prepared.id);

  // 5. WorkHistory reuses its warm SQLite connection and automatically reopens if usage.sqlite is replaced with a new inode.
  const history = new WorkHistory(store.directory);
  t.after(() => history.close());
  const work1: ManagedSession = { id: randomUUID(), kind: 'work', provider: 'claude', accountId: a.id, cwd: root, name: 'w1', nativeId: null, transcript: null, state: 'idle', startedAt: Date.now() };
  const exec1 = history.start(work1, a, 7);
  const firstHandle = (history as unknown as { cached?: { ledger: UsageLedger; ino: bigint } }).cached;
  assert.ok(firstHandle);
  history.end(exec1, 'stopped', Date.now());
  const secondHandle = (history as unknown as { cached?: { ledger: UsageLedger; ino: bigint } }).cached;
  assert.equal(secondHandle?.ledger, firstHandle.ledger, 'WorkHistory should reuse the warm UsageLedger connection');

  // Replace usage.sqlite with a brand new inode while WorkHistory is open.
  const dbPath = join(store.directory, 'usage.sqlite');
  const replacementDir = join(root, 'replacement-db');
  mkdirSync(replacementDir, { recursive: true });
  const freshLedger = new UsageLedger(replacementDir);
  freshLedger.close();
  rmSync(dbPath + '-wal', { force: true });
  rmSync(dbPath + '-shm', { force: true });
  renameSync(join(replacementDir, 'usage.sqlite'), dbPath);

  const work2: ManagedSession = { id: randomUUID(), kind: 'work', provider: 'claude', accountId: a.id, cwd: root, name: 'w2', nativeId: null, transcript: null, state: 'idle', startedAt: Date.now() };
  const exec2 = history.start(work2, a, 8);
  const reopenedHandle = (history as unknown as { cached?: { ledger: UsageLedger; ino: bigint } }).cached;
  assert.ok(reopenedHandle && reopenedHandle.ledger !== firstHandle.ledger && reopenedHandle.ino !== firstHandle.ino);
  history.end(exec2, 'stopped', Date.now());
  history.close();
  assert.equal((history as unknown as { cached?: unknown }).cached, undefined);

  const verifyDb = new UsageLedger(store.directory);
  try {
    assert.ok(verifyDb.executions().some(row => row.id === exec2 && row.state === 'stopped'));
  } finally {
    verifyDb.close();
  }
});

test('Claude work follows /clear to the new conversation and keeps the usage history of both', async t => {
  const { sessions, store, a, root } = fixture(t, '', 'claude');
  const s = await sessions.start(a, root, 'clear'), output = () => sessions.buffers.get(s.id) ?? '';
  await until(() => /TEST TERMINAL/.test(output()));
  sessions.input(s.id, 'first topic\r'); await until(async () => { await sessions.poll(); return s.state === 'idle' && !!sessions['activities'].get(s.id)?.safe; });
  const first = { id: s.nativeId!, transcript: s.transcript! };
  sessions.input(s.id, '/clear\r'); await until(async () => { await sessions.poll(); return s.nativeId !== first.id; });
  assert.notEqual(s.transcript, first.transcript); assert.equal(existsSync(first.transcript), true);
  assert.equal(sessions['activities'].get(s.id)!.safe, true, 'the new conversation has no unfinished request');
  sessions.input(s.id, 'second topic\r');
  await until(async () => { await sessions.poll(); return !!sessions['activities'].get(s.id)?.safe && readFileSync(s.transcript!, 'utf8').includes('second topic'); });
  const second = s.nativeId!;
  // The saved conversation alone makes the work idle, even before the new CLI has started.
  await sessions.stop(s.id); await sessions.restart(s.id); await until(async () => { await sessions.poll(); return s.state === 'idle' && /Conversation resumed/.test(output()); });
  const starts = readFileSync(join(a.directory, '.fixture-session-starts.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line).args);
  assert.deepEqual(starts.at(-1).slice(0, 2), ['--resume', s.transcript]); assert.equal(s.nativeId, second);
  await sessions.stop(s.id);
  const ledger = new UsageLedger(store.directory); t.after(() => ledger.close());
  const executions = ledger.executions().filter(value => value.workId === s.id).sort((x, y) => x.startedAt - y.startedAt);
  assert.deepEqual(executions.map(value => value.nativeId), [first.id, second, second]);
  assert.ok(executions.every(value => value.endedAt !== null)); assert.ok(executions[0].endedAt! <= executions[1].startedAt);
});

for (const [lock, outcome] of [['a writer', 'released'], ['a writer', 'held at exit'], ['every connection', 'released'], ['every connection', 'held at exit']] as const) {
  test(`usage history of /clear while the ledger is locked for ${lock}: ${outcome}`, async t => {
    const { sessions, store, a, root } = fixture(t, '', 'claude');
    const s = await sessions.start(a, root, 'clear');
    await until(() => /TEST TERMINAL/.test(sessions.buffers.get(s.id) ?? ''));
    sessions.input(s.id, 'first topic\r'); await until(async () => { await sessions.poll(); return s.state === 'idle' && !!sessions['activities'].get(s.id)?.safe; });
    const first = s.nativeId!, reports = () => readState(store).activities.filter(event => /이력/.test(event.title)).map(event => event.title);
    sessions['workHistory'].close();
    const holder = new DatabaseSync(join(store.directory, 'usage.sqlite'));
    if (lock === 'every connection') holder.exec('PRAGMA locking_mode=EXCLUSIVE');
    holder.exec('BEGIN IMMEDIATE');
    const release = () => { holder.exec('ROLLBACK'); holder.close(); };
    try {
      sessions.input(s.id, '/clear\r'); await until(async () => { await sessions.poll(); return s.nativeId !== first; }); await sessions.poll();
      assert.equal(sessions.workHistoryError, undefined); assert.deepEqual(reports(), []);
      if (outcome === 'held at exit') await sessions.stop(s.id);
    } finally { release(); }
    if (outcome === 'released') { await sessions.poll(); await sessions.stop(s.id); }
    const ledger = new UsageLedger(store.directory); t.after(() => ledger.close());
    // Usage collection adds what was saved outside the locked ledger. A lock released before the exit leaves nothing to add.
    if (outcome === 'held at exit') ledger.recoverEndings();
    const saved = ledger.executions().filter(value => value.workId === s.id).sort((x, y) => x.startedAt - y.startedAt);
    assert.ok(saved.every(value => value.endedAt !== null));
    // Only a ledger that cannot even be read until the exit loses the second conversation, and that is reported.
    const lost = lock === 'every connection' && outcome === 'held at exit';
    assert.deepEqual(saved.map(value => value.nativeId), lost ? [first] : [first, s.nativeId]);
    assert.deepEqual(reports(), lost ? ['대화와 실행 이력을 연결하지 못했습니다. 사용량 귀속이 불완전할 수 있습니다.'] : []);
  });
}

test('Claude work follows /resume into a conversation with history and ignores a record left by an older process', async t => {
  const { sessions, store, a, root } = fixture(t, '', 'claude');
  const s = await sessions.start(a, root, 'resume'), settled = () => !!sessions['activities'].get(s.id)?.safe;
  const say = async (text: string) => { sessions.input(s.id, `${text}\r`); await until(async () => { await sessions.poll(); return settled() && readFileSync(s.transcript!, 'utf8').includes(text); }); };
  await until(() => /TEST TERMINAL/.test(sessions.buffers.get(s.id) ?? '')); await say('first topic');
  const first = { id: s.nativeId!, transcript: s.transcript! };
  // A request withdrawn before its reply leaves no end in the older conversation.
  appendFileSync(first.transcript, JSON.stringify({ type: 'user', uuid: randomUUID(), timestamp: new Date().toISOString(), turnOrigin: 'human', message: { role: 'user', content: 'withdrawn' } }) + '\n');
  const registry = join(a.directory, 'sessions', `${sessions.terminals.get(s.id)!.pid}.json`), current = JSON.parse(readFileSync(registry, 'utf8'));
  writeFileSync(registry, JSON.stringify({ ...current, sessionId: randomUUID(), startedAt: s.startedAt - 1, sessionSince: Date.now() }));
  await sessions.poll(); assert.equal(s.nativeId, first.id, 'an older process with the same PID is not followed'); writeFileSync(registry, JSON.stringify(current));
  sessions.input(s.id, '/clear\r'); await until(async () => { await sessions.poll(); return s.nativeId !== first.id; }); await say('second topic');
  sessions.input(s.id, `/resume ${first.id}\r`); await until(async () => { await sessions.poll(); return s.nativeId === first.id; });
  assert.equal(s.transcript, first.transcript);
  await until(async () => { await sessions.poll(); return settled(); });
  assert.equal(s.state, 'idle', 'the older conversation is history, not running work'); await say('back to first');
  await sessions.stop(s.id);
  const ledger = new UsageLedger(store.directory); t.after(() => ledger.close());
  assert.ok(ledger.executions().filter(value => value.workId === s.id).every(value => value.endedAt !== null));
});

for (const asked of [true, false]) test(`Claude work stays with a conversation moved to the background ${asked ? 'after' : 'before'} its first request`, async t => {
  const { sessions, store, a, root } = fixture(t, asked ? '' : 'unsaved', 'claude'), target = account(root, { provider: 'claude' }); store.state.accounts.push(target);
  const s = await sessions.start(a, root, 'background'), output = () => sessions.buffers.get(s.id) ?? '';
  const settled = async () => { await sessions.poll(); return s.state === 'idle' && !!sessions['activities'].get(s.id)?.safe; };
  const say = async (text: string) => { sessions.input(s.id, `${text}\r`); await until(async () => await settled() && !!s.transcript && readFileSync(s.transcript, 'utf8').includes(text)); };
  const blocked = async () => (await sessions.switchPreview(target, [s.id])).sessions[0].reason;
  await until(() => /TEST TERMINAL/.test(output())); const first = s.nativeId!;
  if (asked) await say('first topic');
  sessions.input(s.id, '\x1b[D'); await until(() => /MOVED TO THE BACKGROUND/.test(output()));
  if (asked) { await until(settled); assert.match(await blocked() ?? '', /백그라운드/, 'the background process can keep working with this account'); }
  await say('second topic'); assert.notEqual(s.nativeId, first); const moved = s.nativeId!;
  if (asked) assert.match(readFileSync(s.transcript!, 'utf8'), /first topic/);
  assert.match(await blocked() ?? '', /백그라운드/);
  await sessions.stop(s.id); assert.match(await blocked() ?? '', /백그라운드/, 'closing the work leaves the background process running');
  await sessions.restart(s.id); await until(() => /Conversation attached/.test(output())); await until(settled);
  const starts = () => readFileSync(join(a.directory, '.fixture-session-starts.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line).args);
  assert.deepEqual(starts().at(-1).slice(0, 2), ['attach', moved.slice(0, 8)]);
  await say('third topic'); assert.equal(s.nativeId, moved);
  sessions.input(s.id, '/clear\r'); await until(async () => { await sessions.poll(); return s.nativeId !== moved; }); await say('fourth topic');
  const last = s.nativeId!; assert.match(await blocked() ?? '', /백그라운드/);
  sessions.input(s.id, '/stop\r'); await until(() => /BACKGROUND STOPPED/.test(output())); await until(settled);
  await switchSelected(sessions, target); assert.equal(s.accountId, target.id); assert.equal(s.nativeId, last); assert.match(readFileSync(s.transcript!, 'utf8'), /fourth topic/);
  await sessions.stop(s.id);
  const ledger = new UsageLedger(store.directory); t.after(() => ledger.close());
  const executions = ledger.executions().filter(value => value.workId === s.id).sort((x, y) => x.startedAt - y.startedAt);
  assert.deepEqual(executions.filter(value => value.accountId === a.id).map(value => value.nativeId), [first, moved, moved, last]);
  assert.ok(executions.every(value => value.endedAt !== null));
});

test('Claude work that ended by moving to the background continues that conversation', async t => {
  const { sessions, a, root } = fixture(t, '', 'claude');
  const s = await sessions.start(a, root, 'background'), output = () => sessions.buffers.get(s.id) ?? '';
  await until(() => /TEST TERMINAL/.test(output()));
  sessions.input(s.id, 'first topic\r'); await until(async () => { await sessions.poll(); return s.state === 'idle' && !!sessions['activities'].get(s.id)?.safe; });
  const first = s.nativeId!;
  sessions.input(s.id, '/background second topic\r'); await until(() => s.state === 'stopped');
  await sessions.restart(s.id); await until(() => /Conversation attached/.test(output()));
  assert.notEqual(s.nativeId, first); assert.match(readFileSync(s.transcript!, 'utf8'), /first topic[^]*second topic/);
});

test('Claude work whose first input moves to the background continues that conversation', async t => {
  const { sessions, store, a, root } = fixture(t, 'unsaved', 'claude'), target = account(root, { provider: 'claude' }); store.state.accounts.push(target);
  const s = await sessions.start(a, root, 'background'), output = () => sessions.buffers.get(s.id) ?? '';
  await until(() => /TEST TERMINAL/.test(output())); const first = s.nativeId!;
  sessions.input(s.id, '/background first topic\r'); await until(() => s.state === 'stopped');
  assert.notEqual(s.nativeId, first); assert.equal(readState(store).sessions[0].nativeId, s.nativeId);
  const jobs = join(a.directory, 'jobs'); await until(() => !readFileSync(join(jobs, readdirSync(jobs)[0], 'state.json'), 'utf8').includes(first));
  assert.match((await sessions.switchPreview(target, [s.id])).sessions[0].reason ?? '', /백그라운드/);
  await sessions.restart(s.id); await until(() => /Conversation attached/.test(output()));
  await until(async () => { await sessions.poll(); return !!s.transcript; }); assert.match(readFileSync(s.transcript!, 'utf8'), /first topic/);
});

test('Claude work that ended without a request is not linked to another background conversation', async t => {
  const { sessions, a, root } = fixture(t, 'unsaved', 'claude');
  const s = await sessions.start(a, root, 'ended'); await until(() => /TEST TERMINAL/.test(sessions.buffers.get(s.id) ?? '')); const first = s.nativeId!;
  // Another terminal of the same account and folder started this one while the work was open.
  mkdirSync(join(a.directory, 'jobs/abcd1234'), { recursive: true });
  writeFileSync(join(a.directory, 'jobs/abcd1234/state.json'), JSON.stringify({ sessionId: randomUUID(), movedFromSessionId: randomUUID(), cwd: root, createdAt: new Date().toISOString() }));
  await sessions.stop(s.id); assert.equal(s.nativeId, first); assert.equal(s.transcript, null);
});

test('records left behind by a stopped background process do not hold a Claude conversation', async t => {
  const { sessions, store, a, root } = fixture(t, '', 'claude'), target = account(root, { provider: 'claude' }); store.state.accounts.push(target);
  const s = await sessions.start(a, root, 'leftover'); await until(() => /TEST TERMINAL/.test(sessions.buffers.get(s.id) ?? ''));
  sessions.input(s.id, 'first topic\r'); await until(async () => { await sessions.poll(); return s.state === 'idle' && !!sessions['activities'].get(s.id)?.safe; });
  await sessions.stop(s.id);
  // After a restart of the Mac, the process ID in the record can belong to another program.
  writeFileSync(join(a.directory, 'sessions', `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: s.nativeId, startedAt: Date.now() - 86_400_000, kind: 'bg', jobId: 'abcd1234' }));
  assert.equal((await sessions.switchPreview(target, [s.id])).sessions[0].reason, undefined);
});

test('Codex work follows /new once the new conversation has a request and keeps the usage history of both', async t => {
  const { sessions, store, a, root } = fixture(t);
  const s = await sessions.start(a, root, 'new'), settled = () => !!sessions['activities'].get(s.id)?.safe;
  const say = async (text: string) => { sessions.input(s.id, `${text}\r`); await until(async () => { await sessions.poll(); return settled() && !!s.transcript && readFileSync(s.transcript, 'utf8').includes(text); }); };
  await until(() => /TEST TERMINAL/.test(sessions.buffers.get(s.id) ?? '')); await say('first topic');
  const first = { id: s.nativeId!, transcript: s.transcript! };
  sessions.input(s.id, '/new\r'); await until(() => /NEW CONVERSATION/.test(sessions.buffers.get(s.id) ?? ''));
  await sessions.poll(); await sessions.poll(); assert.equal(s.nativeId, first.id, 'an unused conversation has no file to resume'); assert.equal(settled(), false);
  await say('second topic'); assert.notEqual(s.nativeId, first.id); assert.equal(s.codexBinding?.status, 'verified');
  const second = s.nativeId!; await sessions.stop(s.id); await sessions.restart(s.id);
  await until(async () => { await sessions.poll(); return s.state === 'idle' && /Conversation resumed/.test(sessions.buffers.get(s.id) ?? ''); }); assert.equal(s.nativeId, second);
  const starts = readFileSync(join(a.directory, '.fixture-session-starts.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line).args);
  assert.deepEqual(starts.at(-1).slice(0, 2), ['resume', second]); await sessions.stop(s.id);
  const ledger = new UsageLedger(store.directory); t.after(() => ledger.close());
  const executions = ledger.executions().filter(value => value.workId === s.id).sort((x, y) => x.startedAt - y.startedAt);
  assert.deepEqual(executions.map(value => value.nativeId), [first.id, second, second]); assert.ok(executions.every(value => value.endedAt !== null));
});

test('Codex work follows its conversation after going back to an earlier request, also when it reconnects or changes accounts', async t => {
  const { sessions, store, a, root } = fixture(t), b = account(root, { provider: 'codex' }); store.state.accounts.push(b);
  const s = await sessions.start(a, root, 'back'), output = () => sessions.buffers.get(s.id) ?? '', settled = async () => { await sessions.poll(); return !!sessions['activities'].get(s.id)?.safe; };
  const requests = () => readFileSync(s.transcript!, 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(row => row.payload?.type === 'user_message').map(row => row.payload.message);
  const say = async (text: string) => { sessions.input(s.id, `${text}\r`); await until(settled); assert.equal(requests().at(-1), text); };
  const back = async () => { for (const key of ['\x1b', '\x1b']) { sessions.input(s.id, key); await delay(50); } const seen = output().split('CONVERSATION REVERTED').length; sessions.input(s.id, '\r'); await until(() => output().split('CONVERSATION REVERTED').length > seen); sessions.input(s.id, 'x'); sessions.input(s.id, '\x03'); };
  await until(() => /TEST TERMINAL/.test(output())); await say('first'); await say('second');
  const native = s.nativeId, first = s.transcript!, original = readFileSync(first);
  await back(); await say('third'); assert.notEqual(s.transcript, first); assert.deepEqual(requests(), ['third']); assert.equal(s.nativeId, native);
  const second = s.transcript!; await back(); await say('fourth'); assert.notEqual(s.transcript, second); await say('fifth'); assert.deepEqual(requests(), ['fourth', 'fifth']);
  const current = s.transcript!; await sessions.stop(s.id); await sessions.restart(s.id); await until(() => settled()); assert.equal(s.transcript, current); await say('sixth');
  // Nothing was asked after this one, so only the reconnection can notice it.
  await back(); await sessions.stop(s.id); assert.equal(s.transcript, current); await sessions.restart(s.id); await until(() => settled()); assert.notEqual(s.transcript, current); await say('seventh');
  const last = s.transcript!, bytes = readFileSync(last), preview = await sessions.switchPreview(b, [s.id]); assert.equal(preview.sessions[0].reason, undefined);
  const operation = await sessions.switchExecute(preview.id, preview.revision); assert.equal(operation?.status, 'complete', JSON.stringify(operation));
  assert.equal(s.accountId, b.id); assert.equal(s.nativeId, native); assert.deepEqual(readFileSync(s.transcript!).subarray(0, bytes.length), bytes); assert.deepEqual(readFileSync(first), original);
  await until(settled); await say('eighth'); await sessions.stop(s.id);
  const ledger = new UsageLedger(store.directory); t.after(() => ledger.close());
  assert.ok(ledger.executions().filter(value => value.workId === s.id).every(value => value.nativeId === native && value.endedAt !== null));
});

/** The official Codex saves here which file of a conversation it wrote last. */
function codexState(directory: string, id: string, path: string) {
  const db = new DatabaseSync(join(directory, 'state_5.sqlite'));
  try {
    db.exec('PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL)');
    db.prepare('INSERT INTO threads VALUES (?,?) ON CONFLICT(id) DO UPDATE SET rollout_path=excluded.rollout_path').run(id, path);
  } finally { db.close(); }
}

test('Codex work reconnects to the file that Codex saved as current, not to one that another terminal started later', async t => {
  const { sessions, a, root } = fixture(t), s = await sessions.start(a, root, 'kept'), settled = async () => { await sessions.poll(); return !!sessions['activities'].get(s.id)?.safe; };
  const say = async (text: string) => { sessions.input(s.id, `${text}\r`); await until(settled); assert.ok(readFileSync(s.transcript!, 'utf8').includes(text)); };
  await until(() => /TEST TERMINAL/.test(sessions.buffers.get(s.id) ?? '')); await say('first');
  const kept = s.transcript!, header = JSON.parse(readFileSync(kept, 'utf8').split('\n', 1)[0]);
  const other = join(dirname(kept), `rollout-${s.nativeId}_ffffffff-0000-7000-8000-000000000001.jsonl`);
  writeFileSync(other, JSON.stringify({ ...header, payload: { ...header.payload, history_base: { thread_id: s.nativeId, end_ordinal_exclusive: 1, end_byte_offset: 1 } } }) + '\n');
  await say('second'); codexState(a.directory, s.nativeId!, kept);
  await sessions.stop(s.id); await sessions.restart(s.id); await until(settled); assert.equal(s.transcript, kept); await say('third');
  codexState(a.directory, s.nativeId!, other); await sessions.stop(s.id); await sessions.restart(s.id); await until(settled); assert.equal(s.transcript, other); await say('fourth');
  codexState(a.directory, s.nativeId!, kept); await sessions.stop(s.id); await sessions.restart(s.id); await until(settled); assert.equal(s.transcript, kept);
  codexState(a.directory, s.nativeId!, join(dirname(kept), 'removed.jsonl')); await sessions.stop(s.id); await sessions.restart(s.id); await until(settled); assert.equal(s.transcript, other);
});

test('Codex work with several files reconnects and changes accounts when a state database is damaged', async t => {
  const { sessions, store, a, root } = fixture(t), b = account(root, { provider: 'codex' }); store.state.accounts.push(b);
  const s = await sessions.start(a, root, 'damaged'), settled = async () => { await sessions.poll(); return !!sessions['activities'].get(s.id)?.safe; };
  const say = async (text: string) => { sessions.input(s.id, `${text}\r`); await until(settled); assert.ok(readFileSync(s.transcript!, 'utf8').includes(text)); };
  await until(() => /TEST TERMINAL/.test(sessions.buffers.get(s.id) ?? '')); await say('first');
  const kept = s.transcript!, header = JSON.parse(readFileSync(kept, 'utf8').split('\n', 1)[0]), newest = join(dirname(kept), `rollout-${s.nativeId}_ffffffff-0000-7000-8000-000000000001.jsonl`);
  writeFileSync(newest, JSON.stringify({ ...header, payload: { ...header.payload, history_base: { thread_id: s.nativeId, end_ordinal_exclusive: 1, end_byte_offset: 1 } } }) + '\n');
  await sessions.stop(s.id); for (const { directory } of [a, b]) writeFileSync(join(directory, 'state_5.sqlite'), Buffer.alloc(8192, 0x41));
  const early = await sessions.switchPreview(b, [s.id]); assert.equal(early.sessions[0].reason, undefined);
  // Codex rebuilds the database and opens the newest file.
  await sessions.restart(s.id); await until(settled); assert.equal(s.transcript, newest); await say('second');
  const preview = await sessions.switchPreview(b, [s.id]); assert.equal(preview.sessions[0].reason, undefined);
  assert.equal((await sessions.switchExecute(preview.id, preview.revision))?.status, 'complete'); await until(settled);
  assert.equal(s.accountId, b.id); assert.equal(basename(s.transcript!), basename(newest)); await say('third'); await sessions.stop(s.id);
});

test('a switch is refused when Codex in the selected account would open an earlier file of the conversation', async t => {
  const { sessions, store, a, root } = fixture(t), b = account(root, { provider: 'codex' }), c = account(root, { provider: 'codex' }); store.state.accounts.push(b, c);
  const s = await sessions.start(a, root, 'separate'), output = () => sessions.buffers.get(s.id) ?? '', settled = async () => { await sessions.poll(); return !!sessions['activities'].get(s.id)?.safe; };
  const say = async (text: string) => { sessions.input(s.id, `${text}\r`); await until(settled); };
  const move = async (to: Account) => { const preview = await sessions.switchPreview(to, [s.id]); assert.equal(preview.sessions[0].reason, undefined); assert.equal((await sessions.switchExecute(preview.id, preview.revision))?.status, 'complete'); await until(settled); };
  await until(() => /TEST TERMINAL/.test(output())); await say('first'); await move(b); codexState(b.directory, s.nativeId!, s.transcript!); const earlier = s.transcript!, bytes = readFileSync(earlier);
  await move(a); await say('second');
  for (const key of ['\x1b', '\x1b']) { sessions.input(s.id, key); await delay(50); } sessions.input(s.id, '\r'); await until(() => output().includes('CONVERSATION REVERTED'));
  sessions.input(s.id, 'x'); sessions.input(s.id, '\x03'); await say('second again'); const current = s.transcript!;
  const refused = await sessions.switchPreview(b, [s.id]); assert.match(refused.sessions[0].reason ?? '', /이전 기록/);
  assert.deepEqual(readFileSync(earlier), bytes); assert.equal(s.accountId, a.id); assert.equal(s.transcript, current);
  // Codex has not saved this conversation in the third account, so it opens the file that arrives.
  await move(c); assert.equal(basename(s.transcript!), basename(current)); await say('third'); assert.match(readFileSync(s.transcript!, 'utf8'), /second again[^]*third/);
});

test('Codex work connects the newest file of a conversation that went back to an earlier request before the first check', async t => {
  const { sessions, a, root } = fixture(t), s = await sessions.start(a, root, 'early'), folder = join(a.directory, 'sessions');
  const answered = (text: string) => readdirSync(folder).some(name => { const file = readFileSync(join(folder, name), 'utf8'); return file.includes(text) && file.includes('task_complete'); });
  await until(() => /TEST TERMINAL/.test(sessions.buffers.get(s.id) ?? '')); sessions.input(s.id, 'first topic\r'); await until(() => answered('first topic'));
  for (const key of ['\x1b', '\x1b']) { sessions.input(s.id, key); await delay(50); } sessions.input(s.id, '\r');
  await until(() => readdirSync(folder).length === 2); sessions.input(s.id, 'x'); sessions.input(s.id, '\x03'); sessions.input(s.id, 'current topic\r'); await until(() => answered('current topic'));
  await sessions.poll(); assert.equal(s.error, undefined); assert.equal(s.codexBinding?.status, 'verified'); assert.match(readFileSync(s.transcript!, 'utf8'), /current topic/);
  sessions.input(s.id, 'next topic\r'); await until(async () => { await sessions.poll(); return !!sessions['activities'].get(s.id)?.safe; }); assert.match(readFileSync(s.transcript!, 'utf8'), /next topic/);
});

for (const provider of ['claude', 'codex'] as const) test(`${provider} work connects the current conversation when a new one was opened before the first check`, async t => {
  const { sessions, a, root } = fixture(t, '', provider), output = () => sessions.buffers.get(s.id) ?? '';
  const s = await sessions.start(a, root, 'early'), submit = async (text: string, seen: RegExp) => { sessions.input(s.id, `${text}\r`); await until(() => seen.test(output())); };
  await until(() => /TEST TERMINAL/.test(output()));
  if (provider === 'codex') { sessions.input(s.id, 'first topic\r'); await until(() => readdirSync(join(a.directory, 'sessions')).some(name => readFileSync(join(a.directory, 'sessions', name), 'utf8').includes('task_complete'))); }
  await submit(provider === 'claude' ? '/clear' : '/new', /NEW CONVERSATION/);
  sessions.input(s.id, 'current topic\r');
  await until(async () => { await sessions.poll(); return !!sessions['activities'].get(s.id)?.safe && !!s.transcript && readFileSync(s.transcript, 'utf8').includes('current topic'); });
  assert.equal(s.error, undefined); const current = s.transcript;
  await sessions.stop(s.id); await sessions.restart(s.id); await until(async () => { await sessions.poll(); return s.state === 'idle'; }); assert.equal(s.transcript, current);
});

for (const provider of ['claude', 'codex'] as const) for (const end of ['CLI exits', 'work is stopped', 'app quits'] as const) test(`${provider} work reopens a new conversation when the ${end} right after its first request`, async t => {
  const { sessions, store, a, root } = fixture(t, '', provider);
  const s = await sessions.start(a, root, 'quick end'), output = () => sessions.buffers.get(s.id) ?? '';
  await until(() => /TEST TERMINAL/.test(output()));
  sessions.input(s.id, 'first topic\r'); await until(async () => { await sessions.poll(); return s.state === 'idle' && !!sessions['activities'].get(s.id)?.safe; });
  const first = s.nativeId!, history = readdirSync(dirname(s.transcript!)).length;
  sessions.input(s.id, provider === 'claude' ? '/clear\r' : '/new\r'); await until(() => /NEW CONVERSATION/.test(output()));
  // No regular check runs between the request and the end.
  sessions.input(s.id, 'second topic\r');
  await until(() => readdirSync(dirname(s.transcript!)).length > history && readdirSync(dirname(s.transcript!)).some(name => readFileSync(join(dirname(s.transcript!), name), 'utf8').includes('second topic')));
  assert.equal(s.nativeId, first);
  if (end === 'CLI exits') { sessions.input(s.id, '\x03'); await until(() => s.state === 'stopped'); }
  else if (end === 'work is stopped') await sessions.stop(s.id);
  else await sessions.shutdown();
  assert.notEqual(s.nativeId, first); assert.match(readFileSync(s.transcript!, 'utf8'), /second topic/);
  assert.equal(readState(store).sessions[0].nativeId, s.nativeId); assert.equal(s.error, undefined);
  const ledger = new UsageLedger(store.directory); t.after(() => ledger.close());
  const executions = ledger.executions().filter(value => value.workId === s.id).sort((x, y) => x.startedAt - y.startedAt);
  assert.deepEqual(executions.map(value => value.nativeId), [first, s.nativeId]); assert.ok(executions.every(value => value.endedAt !== null));
});

test('a Claude conversation record that cannot be read is reported by the regular check and does not stop a request', async t => {
  if (process.getuid?.() === 0) return t.skip('root can read every file');
  const { sessions, a, root } = fixture(t, '', 'claude');
  const s = await sessions.start(a, root, 'unreadable'); await until(() => /TEST TERMINAL/.test(sessions.buffers.get(s.id) ?? ''));
  const record = join(a.directory, 'sessions', `${sessions.terminals.get(s.id)!.pid}.json`);
  chmodSync(record, 0);
  assert.equal(sessions.input(s.id, 'first topic\r'), true);
  await until(() => !!s.transcript || /OK · test reply/.test(sessions.buffers.get(s.id) ?? ''));
  await assert.rejects(sessions.poll(), (error: AggregateError) => (error.errors[0] as NodeJS.ErrnoException).code === 'EACCES');
  chmodSync(record, 0o600); await sessions.poll(); await sessions.stop(s.id);
});

test('Claude work that returned to an earlier conversation keeps it when the CLI exits', async t => {
  const { sessions, a, root } = fixture(t, '', 'claude');
  const s = await sessions.start(a, root, 'returned'), settled = async () => { await sessions.poll(); return s.state === 'idle' && !!sessions['activities'].get(s.id)?.safe; };
  await until(() => /TEST TERMINAL/.test(sessions.buffers.get(s.id) ?? ''));
  sessions.input(s.id, 'first topic\r'); await until(settled); const first = s.nativeId!;
  sessions.input(s.id, '/clear\r'); await until(async () => await settled() && s.nativeId !== first);
  sessions.input(s.id, 'second topic\r'); await until(settled);
  sessions.input(s.id, `/resume ${first}\r`); await until(async () => await settled() && s.nativeId === first);
  sessions.input(s.id, '\x03'); await until(() => s.state === 'stopped');
  assert.equal(s.nativeId, first);
});

for (const provider of ['claude', 'codex'] as const) test(`${provider} work without a name takes the start of its first request, and a typed name replaces it`, async t => {
  const { sessions, store, a, root } = fixture(t, '', provider);
  const s = await sessions.start(a, root, '새 작업'), settled = () => !!sessions['activities'].get(s.id)?.safe;
  const say = async (text: string) => { sessions.input(s.id, `${text}\r`); await until(async () => { await sessions.poll(); return settled() && !!s.transcript && readFileSync(s.transcript, 'utf8').includes(text); }); };
  await until(() => /TEST TERMINAL/.test(sessions.buffers.get(s.id) ?? '')); await sessions.poll();
  assert.equal(s.name, '새 작업', 'nothing has been asked yet');
  const started = s.startedAt, secret = `sk-ant-${'x'.repeat(24)}`;
  await say(`결제   화면 고쳐 줘 ${secret} 그리고 장바구니와 주문 내역도 함께 살펴보고 시험을 추가해 줘`);
  assert.equal(s.name, '결제 화면 고쳐 줘 [숨김] 그리고 장바구니와 주문 내역도 함께 살펴보고…');
  assert.ok(s.usedAt! >= started);
  assert.equal(readState(store).sessions[0].name, s.name);
  const named = s.name; await say('두 번째 요청'); assert.equal(s.name, named, 'later requests keep the name');
  sessions['historyFailed']('test', s, '기록하지 못했습니다.', new Error('locked'));
  assert.equal(store.state.activities[0].detail, `${basename(root)}: locked`, 'saved activity names the folder');
  sessions.rename(s.id, '새 작업'); await say('세 번째 요청');
  assert.equal(s.name, '새 작업', 'a name the user typed is never replaced');
  await sessions.stop(s.id);
});

test('work saved without a name is named from its conversation once, without touching other work', async t => {
  const { sessions, store, a, root } = fixture(t, '', 'claude');
  const directory = join(a.directory, 'projects', 'saved'); mkdirSync(directory, { recursive: true });
  const row = (name: string, rows: object[] | null): ManagedSession => {
    const id = randomUUID(), nativeId = randomUUID(), transcript = join(directory, `${nativeId}.jsonl`);
    if (rows) writeFileSync(transcript, rows.map(value => JSON.stringify({ sessionId: nativeId, ...value }) + '\n').join(''));
    return { id, kind: 'work', provider: 'claude', accountId: a.id, name, cwd: root, nativeId, transcript, state: 'stopped', startedAt: 1 };
  };
  const user = (content: string, extra = {}) => ({ type: 'user', uuid: randomUUID(), message: { role: 'user', content }, ...extra });
  const rows = [
    row('New work', [user('Caveat', { isMeta: true }), user('<command-name>/clear</command-name>\n<command-args></command-args>'), user('fix the login page')]),
    row('新建工作', [user('<command-name>/review</command-name>\n<command-args>12</command-args>', { turnOrigin: 'human' })]),
    row('Checkout', [user('private text')]), row('새 작업', null), row('새 작업', [user('note', { rowSource: 'local' })]),
  ];
  store.state.sessions = rows; store.save();
  await sessions.checkSavedWork();
  assert.deepEqual(rows.map(item => item.name), ['fix the login page', '/review 12', 'Checkout', '새 작업', '새 작업']);
  assert.deepEqual(readState(store).sessions.map(item => item.name), rows.map(item => item.name));
});

for (const provider of ['claude', 'codex'] as const) test(`${provider} work that ended before its first request is reported as having no conversation`, async t => {
  const { sessions, a, root } = fixture(t, 'unsaved', provider), output = (s: ManagedSession) => sessions.buffers.get(s.id) ?? '';
  const [unused, used] = [await sessions.start(a, root, 'unused'), await sessions.start(a, root, 'used')];
  await until(() => [unused, used].every(s => /TEST TERMINAL/.test(output(s)))); await sessions.poll();
  assert.deepEqual(sessions.emptySessions(), [], 'running work can still get its first request');
  sessions.input(used.id, 'hello\r'); await until(() => /OK · test reply/.test(output(used)));
  await sessions.stop(unused.id); await sessions.stop(used.id);
  assert.deepEqual(sessions.emptySessions(), [unused.id]);
  sessions['withoutConversation'].clear(); await sessions.checkSavedWork(); assert.deepEqual(sessions.emptySessions(), [unused.id], 'the next app start finds it again');
  unused.archivedAt = 1; sessions['withoutConversation'].clear(); await sessions.checkSavedWork(); assert.deepEqual(sessions.emptySessions(), [], 'archived work is not offered, and an archive can hold thousands of rows');
  delete unused.archivedAt; await sessions.checkSavedWork();
  await assert.rejects(sessions.restart(unused.id)); assert.deepEqual(sessions.emptySessions(), [unused.id]);
  await sessions.restart(used.id); await sessions.stop(used.id); assert.deepEqual(sessions.emptySessions(), [unused.id]);
  sessions.remove(unused.id); assert.deepEqual(sessions.emptySessions(), []);
});

test('saved work is reported as having no conversation only after its files were read', async t => {
  const { sessions, store, a, root } = fixture(t, '', 'claude');
  const directory = join(a.directory, 'projects', 'saved'); mkdirSync(directory, { recursive: true });
  const row = (name: string, rows: string | null, extra: Partial<ManagedSession> = {}): ManagedSession => {
    const nativeId = randomUUID(), transcript = join(directory, `${nativeId}.jsonl`);
    if (rows !== null) writeFileSync(transcript, rows.replaceAll('ID', nativeId));
    return { id: randomUUID(), kind: 'work', provider: 'claude', accountId: a.id, name, cwd: root, nativeId, transcript, state: 'stopped', startedAt: 1, ...extra };
  };
  const opened = '{"type":"system","sessionId":"ID"}\n', asked = '{"type":"user","sessionId":"ID","message":{"role":"user","content":"hello"}}\n';
  const empty = [
    row('opened only', opened), row('renamed', opened, { autoName: false }), row('without its last newline', opened.trimEnd()), row('never saved', null, { transcript: null }),
  ], other = [
    row('asked', opened + asked), row('found without a saved path', opened + asked, { transcript: null }), row('/clear only', '{"type":"user","sessionId":"ID","message":{"role":"user","content":"/clear"}}\n'),
    row('deleted', null), row('cut off', opened + asked.slice(0, 40)), row('damaged', '{broken}\n'),
    row('archived, so not offered and not read', opened, { archivedAt: 2 }),
  ];
  store.state.sessions = [...empty, ...other]; store.save();
  await sessions.checkSavedWork();
  assert.deepEqual(sessions.emptySessions(), empty.map(item => item.id));
});

test('quitting saves the conversation of every running work, beyond the preparation queue', async t => {
  const { sessions, store, a, root } = fixture(t, '', 'claude'), all: ManagedSession[] = [];
  for (let n = 0; n < 20; n++) all.push(await sessions.start(a, root, `work ${n}`));
  await until(() => all.every(s => /TEST TERMINAL/.test(sessions.buffers.get(s.id) ?? '')));
  for (const s of all) sessions.input(s.id, 'hello\r');
  await until(() => all.every(s => /OK · test reply/.test(sessions.buffers.get(s.id) ?? '')));
  await sessions.shutdown();
  const saved = readState(store).sessions; assert.equal(saved.length, 20);
  assert.deepEqual(saved.map(s => [s.error, !!s.transcript]), saved.map(() => [undefined, true]));
});

for (const provider of ['claude', 'codex'] as const) test(`${provider} work that asks for approval is reported as waiting until it is answered`, async t => {
  const { sessions, a, root } = fixture(t, '', provider);
  let notices = 0; const changed = (sessions as any).changed; (sessions as any).changed = () => { notices++; changed(); };
  const s = await sessions.start(a, root, 'asks'), output = () => sessions.buffers.get(s.id) ?? '';
  await until(() => /TEST TERMINAL/.test(output())); sessions.input(s.id, 'Ask before running\r');
  await until(() => /Would you like to run/.test(output()));
  await until(async () => { await sessions.poll(); return sessions.waitingSessions().length > 0; });
  assert.deepEqual(sessions.waitingSessions(), [s.id]); await sessions.poll(); assert.equal(s.state, 'busy');
  const asked = notices; await sessions.poll(); assert.equal(notices, asked, 'an unchanged question is not a change');
  sessions.input(s.id, 'y'); await until(() => /OK · test reply/.test(output()));
  await until(async () => { await sessions.poll(); return s.state === 'idle'; });
  assert.deepEqual(sessions.waitingSessions(), []); assert.ok(notices > asked);
  const [started] = readFileSync(join(a.directory, '.fixture-session-starts.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line).args);
  assert.equal(started.includes('tui.notifications=["approval-requested","plan-mode-prompt"]'), provider === 'codex');
  sessions.input(s.id, 'Ask before running\r'); await until(async () => { await sessions.poll(); return sessions.waitingSessions().length > 0; });
  await sessions.stop(s.id); assert.deepEqual(sessions.waitingSessions(), [], 'stopped work waits for nobody');
});
