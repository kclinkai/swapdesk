import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { execFileSync, spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { backgroundWorkMenu } from '../electron/background-menu';
import { openClaudeConversation } from '../electron/claude-process';
import { Controller } from '../electron/controller';
import { listBackgroundCommand, stopBackgroundCommand } from '../shared/background-work';
import { unwrapCommandResult } from '../shared/response-schema';
import type { Account, BackgroundWork, ManagedSession, Snapshot } from '../shared/types';
import { setLocale } from '../src/i18n';
import { RemovalImpact } from '../src/RemovalImpact';
import { endMessage } from '../src/SessionWorkspace';
import { account, temporary } from './helpers';

function fixture(t: TestContext) {
  setLocale('ko');
  t.after(() => setLocale('en'));
  let controller: Controller;
  const root = temporary(t, () => controller?.shutdown());
  controller = new Controller(root, join(root, '.swapdesk'), { openFolder: async () => {}, pickDirectory: async () => null,
    setLaunchAtLogin: () => {}, copyText: async () => {}, readText: async () => '' }, () => {});
  const [work, idle] = ['Work', 'Idle'].map(name => account(root, { name, slug: name.toLowerCase() }));
  controller.store.commit({ accounts: [work, idle] });
  /** The record that Claude keeps for each of its processes. This process stands in for a running one. */
  const record = (owner: Account, value: object | string, pid = process.pid) => {
    mkdirSync(join(owner.directory, 'sessions'), { recursive: true });
    writeFileSync(join(owner.directory, 'sessions', `${pid}.json`),
      typeof value === 'string' ? value : JSON.stringify({ pid, sessionId: randomUUID(), startedAt: Date.now(), kind: 'bg', jobId: 'aaaaaaaa', ...value }));
  };
  const read = async () => { await controller.pollBackgroundWork(); return controller.snapshot().backgroundWork; };
  const impact = async () => {
    await controller.pollBackgroundWork();
    return renderToStaticMarkup(createElement(RemovalImpact, { state: controller.snapshot(), id: work.id }));
  };
  return { controller, root, work, idle, record, read, impact };
}

test('only the Claude jobs that still run in the background are counted', async t => {
  // `claude --session-id` takes any ID of this shape.
  const { controller, work, record, read } = fixture(t), nativeId = randomUUID(), original = '11111111-1111-1111-1111-111111111111';
  assert.equal(controller.snapshot().backgroundWork, undefined);
  assert.deepEqual(await read(), []);
  const ended = spawnSync('/usr/bin/true').pid;
  record(work, '{}', ended);
  assert.deepEqual(await read(), [], 'a record from an ended process cannot hide a job');
  record(work, { jobId: 'bbbbbbbb' }, ended);
  record(work, { kind: 'interactive', jobId: undefined });
  assert.deepEqual(await read(), []);
  record(work, { startedAt: 1 });
  assert.deepEqual(await read(), [], 'another program has the PID now');
  record(work, { sessionId: nativeId });
  assert.deepEqual(await read(), [{ accountId: work.id, jobs: [{ id: 'aaaaaaaa', nativeIds: [nativeId] }] }]);
  record(work, { sessionId: original, kind: 'interactive', jobId: undefined, parkedJobId: 'aaaaaaaa' }, ended);
  assert.deepEqual((await read())![0].jobs![0].nativeIds, [nativeId, original]);
  const snapshot = controller.snapshot();
  assert.deepEqual((unwrapCommandResult({ type: 'snapshot' }, { ok: true, value: snapshot }) as Snapshot).backgroundWork, snapshot.backgroundWork);
  rmSync(join(work.directory, 'sessions'), { recursive: true });
  assert.deepEqual(await read(), []);
});

test('following work into the background reads the record of its job again, not every record of the account', async t => {
  const { work, record } = fixture(t), [first, second, third] = Array.from({ length: 3 }, () => randomUUID()), ended = spawnSync('/usr/bin/true').pid;
  const open = async () => (await openClaudeConversation(work.directory, ended, 0, 'aaaaaaaa'))?.moved?.nativeId;
  for (let pid = 1; pid <= 40; pid++) record(work, { kind: 'interactive', jobId: undefined }, 5_000_000 + pid);
  assert.equal(await open(), undefined);
  record(work, { sessionId: first });
  assert.equal(await open(), first);
  record(work, { sessionId: second });
  const reads = t.mock.method(fsp, 'readFile'); syncBuiltinESMExports();
  try { assert.equal(await open(), second); assert.equal(reads.mock.callCount(), 2); }
  finally { reads.mock.restore(); syncBuiltinESMExports(); }
  record(work, { jobId: 'bbbbbbbb' });
  assert.equal(await open(), undefined, 'the process runs another job now');
  // The process that started this test stands in for the one that continues the job.
  record(work, { sessionId: third }, process.ppid);
  assert.equal(await open(), third);
  record(work, { sessionId: third, startedAt: 1 }, process.ppid);
  assert.equal(await open(), undefined, 'another program has the PID now');
});

test('an account that cannot be checked is not reported as having no background work', async t => {
  const { work, idle, record, read, impact } = fixture(t);
  record(work, '{');
  assert.deepEqual(await read(), [{ accountId: work.id }]);
  record(work, { jobId: undefined });
  assert.deepEqual(await read(), [{ accountId: work.id }]);
  assert.match(await impact(), /백그라운드에서 실행 중인지 확인하지 못했습니다/);
  assert.match(await impact(), /claude agents<\/code>/);
  rmSync(idle.directory, { recursive: true });
  assert.deepEqual(await read(), [{ accountId: work.id }, { accountId: idle.id }]);
});

test('removing an account names its background work and how to stop it', async t => {
  const { work, record, impact } = fixture(t);
  assert.doesNotMatch(await impact(), /백그라운드/);
  record(work, {});
  const markup = await impact();
  assert.match(markup, /Claude 작업 1개가 백그라운드에서 실행 중입니다\. 제거해도 계속 실행되며 사용량을 쓸 수 있습니다\./);
  assert.ok(markup.includes('claude stop aaaaaaaa</code>'));
});

test('quitting records the background work that keeps running and how to stop it', async t => {
  const { controller, work, idle, record } = fixture(t);
  record(work, {}); record(idle, '{');
  await controller.shutdown();
  const [running, unchecked] = [work, idle].map(owner => controller.store.state.activities.filter(item => item.accountId === owner.id));
  assert.equal(running.length, 1); assert.equal(unchecked.length, 1);
  assert.match(running[0].title, /백그라운드에서 계속 실행 중이었습니다\. 사용량을 쓸 수 있습니다/);
  assert.equal(running[0].detail, `env CLAUDE_CONFIG_DIR='${work.directory}' claude stop aaaaaaaa`);
  assert.equal(unchecked[0].level, 'error');
  assert.match(unchecked[0].title, /확인하지 못했습니다/);
});

test('ending a session says when Claude keeps its conversation running', () => {
  setLocale('ko');
  const nativeId = randomUUID(), session = { kind: 'work', provider: 'claude', accountId: 'a', nativeId } as ManagedSession;
  const job = (id: string): BackgroundWork => [{ accountId: 'a', jobs: [{ id: 'aaaaaaaa', nativeIds: [randomUUID(), id] }] }];
  const stops = '실행 중인 작업이 중단됩니다. 이 Mac의 대화 파일은 남습니다.';
  assert.match(endMessage(session, job(nativeId)), /종료해도 계속 실행되며 사용량을 쓸 수 있습니다.*\/stop/);
  assert.equal(endMessage(session, job(randomUUID())), stops);
  assert.equal(endMessage(session, []), stops);
  for (const unchecked of [undefined, [{ accountId: 'a' }]]) {
    assert.match(endMessage(session, unchecked), /^실행 중인 작업이 중단됩니다.*확인하지 못했습니다/);
    assert.equal(endMessage({ ...session, provider: 'codex' }, unchecked), stops);
    assert.equal(endMessage({ ...session, kind: 'login' }, unchecked), stops);
  }
  setLocale('en');
});

test('the stop command reaches the CLI of that account folder from any terminal', t => {
  const root = temporary(t), work = account(root, { directory: join(root, "it's") });
  const native = join(root, 'native cli');
  writeFileSync(native, '#!/bin/sh\necho "${CLAUDE_CONFIG_DIR-none} $*"\n', { mode: 0o755 });
  const state = (integration: Partial<Snapshot['terminalIntegration']>) => ({ home: root, terminalIntegration: { installed: false, ...integration } as Snapshot['terminalIntegration'] });
  const nativeCommands = { claude: `'${native}'`, codex: 'codex' };
  const run = (command: string) => execFileSync('/bin/sh', ['-c', command], { encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: '/selected' } }).trim();
  assert.equal(run(stopBackgroundCommand(work, 'aaaaaaaa', state({ installed: true, nativeCommands }))), `${work.directory} stop aaaaaaaa`);
  assert.equal(run(listBackgroundCommand({ directory: join(root, '.claude') }, state({ registered: true, nativeCommands }))), 'none agents');
  assert.match(stopBackgroundCommand(work, 'aaaaaaaa', state({ nativeCommands })), / claude stop aaaaaaaa$/);
});

test('the menus show what keeps running after Quit without exposing the request', t => {
  const root = temporary(t), work = account(root, { name: 'Work' }), idle = account(root, { name: 'Idle' }), nativeId = randomUUID();
  const session = { kind: 'work', nativeId, name: '비밀 요청', autoName: true, cwd: '/projects/shop' } as ManagedSession;
  const copied: string[][] = [];
  const menu = (value: BackgroundWork | undefined) => backgroundWorkMenu(value, [work, idle], [session], 'ko', (owner, job) => { copied.push([owner.id, job]); });
  assert.deepEqual(menu(undefined), []);
  assert.deepEqual(menu([]), []);
  assert.deepEqual(menu([{ accountId: 'removed', jobs: [{ id: 'cccccccc', nativeIds: [nativeId] }] }]), []);
  const [running, unchecked, ...rest] = menu([{ accountId: work.id, jobs: [{ id: 'aaaaaaaa', nativeIds: [nativeId] }, { id: 'bbbbbbbb', nativeIds: [randomUUID()] }] }, { accountId: idle.id }]);
  assert.deepEqual(rest, []);
  assert.equal(running.label, '종료해도 계속 실행되는 Claude 작업 2개');
  const items = running.submenu as Electron.MenuItemConstructorOptions[];
  assert.deepEqual(items.slice(1).map(item => item.label), ['멈추는 명령 복사 · shop · Work', '멈추는 명령 복사 · bbbbbbbb · Work']);
  assert.match(items[0].label!, /사용량을 쓸 수 있습니다/);
  items[2].click!(undefined!, undefined, undefined!);
  assert.deepEqual(copied, [[work.id, 'bbbbbbbb']]);
  assert.equal(unchecked.label, 'Idle 계정의 백그라운드 Claude 작업을 확인하지 못했습니다.');
});
