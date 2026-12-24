import { _electron as electron, expect } from '@playwright/test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, realpathSync, existsSync, lstatSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname, relative } from 'node:path';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { ownedUIEnvironment, observeOwnedCommands, captureOwnedUIFailure, sendOwnedInput } from './owned-ui-harness.mjs';
import { installOwnedClipboard, assertOwnedClipboard, cleanupOwnedResources } from './owned-clipboard.mjs';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'swapdesk-separation-ui-')));
const output = resolve(process.env.SWAPDESK_SEPARATION_UI_OUTPUT ?? 'artifacts/ui/cli-separation');
mkdirSync(output, { recursive: true });
const fixture = resolve('tests/fixtures/fake-cli.mjs'), data = join(root, '.swapdesk');
const env = ownedUIEnvironment(root);
let app, page, failure; const errors = [], accounts = [], histories = [], credentials = [], nativeHistories = [], processes = [];
const invoke = command => page.evaluate(command => window.relay.invoke(command), command);
const snapshot = () => invoke({ type: 'snapshot' });
const write = (path, value) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, value, { mode: 0o600 }); };
const bytes = path => readFileSync(path);
const nativeSection = () => page.getByRole('region', { name: '터미널 연동 끄기', exact: true });
const separation = () => page.getByRole('region', { name: '완전 분리·삭제 준비', exact: true });
async function launch() {
  app = await electron.launch({ executablePath: process.env.SWAPDESK_APP, args: process.env.SWAPDESK_APP ? [] : [resolve('.')], env, timeout: 30000 });
  processes.push(app.process()); await installOwnedClipboard(app); await observeOwnedCommands(app);
  await app.evaluate(({ app }) => { app.setLoginItemSettings = () => {}; });
  page = await app.firstWindow(); page.setDefaultTimeout(15000); page.on('pageerror', error => errors.push(error.message));
  await expect(page.getByRole('heading', { name: '대시보드.', exact: true })).toBeVisible();
  assert.equal(realpathSync((await snapshot()).home), root);
}
async function close() { await app.close(); app = null; }
async function panel() { await page.locator('header').getByRole('button', { name: /터미널 연동/ }).click(); }
async function selectTerminalAccounts() {
  for (const provider of ['claude', 'codex']) {
    const account = accounts.find(row => row.provider === provider);
    const select = page.getByLabel(`${provider === 'claude' ? 'Claude' : 'Codex'} 터미널 기본 계정`, { exact: true });
    await select.selectOption(account.id);
    await expect.poll(async () => {
      const state = await snapshot();
      return state.active[provider] === account.id && state.terminalIntegration.routingByProvider?.[provider] === 'managed';
    }).toBe(true);
  }
}
async function nativeVersion(provider, command) {
  const state = await snapshot();
  const result = spawnSync(join(state.terminalIntegration.bin, provider), ['--version'], { env: { ...env, PATH: process.env.PATH }, encoding: 'utf8', timeout: 10000 });
  assert.equal(result.status, 0, result.stderr); assert.match(result.stdout, /SwapDesk test CLI/);
  if (command) assert.ok(!command.includes('ELECTRON_RUN_AS_NODE'));
}
async function separationCommand(button, type, expected) {
  const start = await app.evaluate(() => globalThis.__swapdeskOwnedCommands.length);
  await button.click();
  // Inspection runs a bounded OS writer check. Apply can repeat it after the confirmation.
  await expect.poll(() => app.evaluate((_, { start, type }) => globalThis.__swapdeskOwnedCommands
    .find(record => record.sequence >= start && record.type === type && record.settled)?.status, { start, type }),
    { timeout: type === 'separation.apply' ? 55000 : type === 'separation.inspect' ? 25000 : 15000 }).toBe(expected);
}
async function openSeparation() {
  const summary = page.getByRole('dialog').locator('summary', { hasText: '완전 분리·삭제 준비' });
  if (await summary.count() && !(await summary.evaluate(node => node.closest('details')?.open))) await summary.click();
}
async function preview() {
  await openSeparation();
  await separationCommand(separation().getByRole('button', { name: '분리할 데이터 확인', exact: true }), 'separation.inspect', 'fulfilled');
  await expect(page.getByRole('group', { name: '완전 분리 확인', exact: true })).toBeVisible();
}
const confirmSeparation = expected => separationCommand(page.getByRole('group', { name: '완전 분리 확인', exact: true })
  .getByRole('button', { name: '보존하고 완전 분리', exact: true }), 'separation.apply', expected);
try {
  for (const provider of ['claude', 'codex']) {
    const native = join(root, `.${provider}`);
    const id = randomUUID(), history = join(native, provider === 'claude' ? 'projects/default' : 'sessions/2026/10/23', `${id}.jsonl`);
    const row = provider === 'claude' ? { type: 'user', sessionId: id, uuid: randomUUID(), message: { role: 'user', content: 'owned native original' } } : { type: 'session_meta', payload: { id, cwd: root, source: 'cli', originator: 'fixture' } };
    write(history, JSON.stringify(row) + '\n'); nativeHistories.push({ path: history, value: bytes(history), ino: lstatSync(history).ino });
    write(join(native, provider === 'codex' ? 'auth.json' : '.credentials.json'), `native-${provider}-credential`);
    write(join(native, 'skills/owned/SKILL.md'), `latest ${provider} skill`);
  }
  write(join(root, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true }));
  await launch();
  await invoke({ type: 'settings.update', settings: { claudePath: fixture, codexPath: fixture, sharedSkills: true, unifiedStatusline: false, accountBanner: false, closeToTray: false } });
  for (const provider of ['claude', 'codex']) {
    for (let index = 0; index < 2; index++) {
      const account = await invoke({ type: 'account.add', provider, name: `Owned ${provider} ${index}` }); accounts.push(account);
      write(join(account.directory, '.fixture-auth.json'), '{}');
      const auth = join(account.directory, provider === 'codex' ? 'auth.json' : '.credentials.json');
      write(auth, `owned-${account.id}`); credentials.push({ path: auth, value: bytes(auth), ino: lstatSync(auth).ino });
      await invoke({ type: 'account.refresh', id: account.id });
      await expect.poll(async () => (await snapshot()).accounts.find(a => a.id === account.id).auth).toBe('connected');
    }
    const account = accounts.find(a => a.provider === provider);
    const session = await invoke({ type: 'session.start', id: account.id, cwd: root, name: `Owned ${provider} latest` });
    await expect.poll(async () => (await invoke({ type: 'session.buffer', id: session.id })).data.includes('TEST TERMINAL')).toBe(true);
    await sendOwnedInput(invoke, session.id, 'owned completed continuation\r');
    await expect.poll(async () => { const work = (await snapshot()).sessions.find(s => s.id === session.id); return work.state === 'idle' && !!work.transcript && (provider === 'claude' || work.codexBinding?.status === 'verified'); }, { timeout: 30000 }).toBe(true);
    await panel();
    await openSeparation();
    await expect(separation().getByRole('button', { name: '분리할 데이터 확인', exact: true })).toBeDisabled();
    await expect(separation().getByRole('button', { name: `${session.name} 작업 열기`, exact: true })).toBeVisible();
    assert.equal((await snapshot()).cliSeparation.status, 'connected');
    await page.getByRole('dialog').getByRole('button', { name: '닫기', exact: true }).first().click();
    await invoke({ type: 'session.stop', id: session.id });
    const stopped = (await snapshot()).sessions.find(s => s.id === session.id);
    const sharedRoot = dirname(realpathSync(join(account.directory, provider === 'codex' ? 'sessions' : 'projects')));
    histories.push({ provider, nativeId: stopped.nativeId, relative: relative(sharedRoot, stopped.transcript), value: bytes(stopped.transcript), ino: lstatSync(stopped.transcript).ino });
  }
  const codex = accounts.find(a => a.provider === 'codex');
  // Resolve the shared sessions link to find the actual current Goal owner.
  const goalRoot = dirname(realpathSync(join(codex.directory, 'sessions')));
  const goalId = histories.find(history => history.provider === 'codex').nativeId;
  const goal = new DatabaseSync(join(goalRoot, 'goals_1.sqlite'));
  try { goal.exec("CREATE TABLE IF NOT EXISTS thread_goals (thread_id TEXT PRIMARY KEY NOT NULL, goal_id TEXT NOT NULL, objective TEXT NOT NULL, status TEXT NOT NULL, token_budget INTEGER, tokens_used INTEGER NOT NULL, time_used_seconds INTEGER NOT NULL, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS thread_goal_continuation_deferrals (thread_id TEXT PRIMARY KEY NOT NULL)"); goal.prepare('INSERT OR REPLACE INTO thread_goals VALUES (?,?,?,?,?,?,?,?,?)').run(goalId, goalId, 'Preserve current Goal', 'paused', 1000, 42, 7, 1, 2); goal.prepare('INSERT OR REPLACE INTO thread_goal_continuation_deferrals VALUES (?)').run(goalId); } finally { goal.close(); }
  const disconnected = accounts.filter(a => a.provider === 'codex')[1];
  rmSync(join(disconnected.directory, '.fixture-auth.json')); await invoke({ type: 'account.refresh', id: disconnected.id });
  await expect.poll(async () => (await snapshot()).accounts.find(a => a.id === disconnected.id).auth).toBe('signed-out');
  await panel();
  await expect(page.getByLabel('Codex 터미널 기본 계정', { exact: true }).locator(`option[value="${disconnected.id}"]`)).toHaveAttribute('disabled', '');
  write(join(disconnected.directory, '.fixture-auth.json'), '{}'); await invoke({ type: 'account.refresh', id: disconnected.id });
  await expect.poll(async () => (await snapshot()).accounts.find(a => a.id === disconnected.id).auth).toBe('connected');
  await page.getByLabel('연동할 셸', { exact: true }).selectOption('zsh');
  await separationCommand(page.getByRole('button', { name: '터미널 연동 켜기', exact: true }), 'terminal.install', 'fulfilled');
  await expect.poll(async () => (await snapshot()).terminalIntegration.installed).toBe(true);
  assert.equal((await snapshot()).terminalIntegration.routing, 'native');
  await selectTerminalAccounts();
  for (const provider of ['claude', 'codex']) {
    const account = accounts.find(row => row.provider === provider);
    const bin = (await snapshot()).terminalIntegration.bin;
    const managed = spawnSync(join(bin, provider), ['--swapdesk-account', account.id, '--version'], { env, encoding: 'utf8', timeout: 10000 });
    assert.equal(managed.status, 0, managed.stderr); assert.match(managed.stdout, /SwapDesk test CLI/);
  }
  const config = join(data, 'terminal.json'), goodConfig = bytes(config);
  await close(); write(config, '{owned broken config'); await launch(); await panel();
  await expect.poll(async () => (await snapshot()).terminalIntegration.error).toContain('터미널 연동 기록이 손상되었습니다');
  await expect(nativeSection().getByRole('button', { name: '터미널 연동 끄기', exact: true })).toBeEnabled();
  await separationCommand(nativeSection().getByRole('button', { name: '터미널 연동 끄기', exact: true }), 'terminal.native', 'fulfilled');
  await expect.poll(async () => (await snapshot()).terminalIntegration.routing).toBe('native');
  for (const provider of ['claude', 'codex']) await nativeVersion(provider);
  assert.equal(readFileSync(config, 'utf8'), '{owned broken config');
  await close(); writeFileSync(config, goodConfig); await launch(); await panel();
  await expect.poll(async () => (await snapshot()).terminalIntegration.routing).toBe('native');
  await separationCommand(page.getByRole('button', { name: /^(터미널 연동 켜기|연동 다시 적용)$/ }), 'terminal.install', 'fulfilled');
  assert.equal((await snapshot()).terminalIntegration.routing, 'native');
  await selectTerminalAccounts();
  await preview();
  const changed = join(accounts[0].directory, 'settings.json');
  const setting = existsSync(changed) ? JSON.parse(readFileSync(changed, 'utf8')) : {}; write(changed, JSON.stringify({ ...setting, theme: 'owned-changed-after-preview' }));
  await confirmSeparation('rejected');
  await expect(page.getByRole('dialog').getByRole('alert').filter({ hasText: /변경|다시/ }).first()).toContainText(/변경|다시/);
  assert.equal((await snapshot()).cliSeparation.status, 'connected');
  await preview(); await confirmSeparation('fulfilled');
  await expect.poll(async () => (await snapshot()).cliSeparation.status).toBe('detached');
  const detached = await snapshot(); assert.equal(detached.cliSeparation.linkedAccounts, histories.length);
  for (const portable of detached.cliSeparation.portableRoots) assert.ok(relative(data, portable.directory).startsWith('..'));
  for (const history of histories) {
    const portable = detached.cliSeparation.portableRoots.find(row => row.provider === history.provider).directory;
    const path = join(portable, history.relative);
    assert.deepEqual(bytes(path), history.value); assert.equal(lstatSync(path).ino, history.ino);
  }
  for (const account of accounts) {
    const row = separation().locator('.detail-evidence').filter({ hasText: account.directory });
    await separationCommand(row.getByRole('button', { name: '앱 없이 계정 실행 명령 복사', exact: true }), 'separation.copyCommand', 'fulfilled');
    const command = await app.evaluate(({ clipboard }) => clipboard.readText());
    assert.ok(command.includes(account.directory)); assert.ok(command.includes(fixture)); assert.ok(command.includes(account.provider === 'codex' ? 'CODEX_HOME=' : 'CLAUDE_CONFIG_DIR=')); assert.ok(!/ELECTRON_RUN_AS_NODE|launcher\.cjs/.test(command));
    assert.equal(readFileSync(join(account.directory, 'skills/owned/SKILL.md'), 'utf8'), `latest ${account.provider} skill`);
  }
  const portableCodex = detached.cliSeparation.portableRoots.find(row => row.provider === 'codex').directory;
  const checkGoal = new DatabaseSync(join(portableCodex, 'goals_1.sqlite'), { readOnly: true });
  try { assert.equal(checkGoal.prepare('SELECT tokens_used FROM thread_goals WHERE thread_id=?').get(goalId).tokens_used, 42); assert.equal(checkGoal.prepare('SELECT status FROM thread_goals WHERE thread_id=?').get(goalId).status, 'paused'); assert.ok(checkGoal.prepare('SELECT thread_id FROM thread_goal_continuation_deferrals WHERE thread_id=?').get(goalId)); } finally { checkGoal.close(); }
  for (const credential of credentials) { assert.deepEqual(bytes(credential.path), credential.value); assert.equal(lstatSync(credential.path).ino, credential.ino); }
  for (const provider of ['claude', 'codex']) {
    assert.equal(readFileSync(join(root, `.${provider}`, provider === 'codex' ? 'auth.json' : '.credentials.json'), 'utf8'), `native-${provider}-credential`);
  }
  for (const history of nativeHistories) { assert.deepEqual(bytes(history.path), history.value); assert.equal(lstatSync(history.path).ino, history.ino); }
  await close(); await launch(); await panel();
  assert.equal((await snapshot()).cliSeparation.status, 'detached');
  assert.deepEqual((await snapshot()).cliSeparation.portableRoots, detached.cliSeparation.portableRoots);
  assert.equal((await snapshot()).terminalIntegration.routing, 'native');
  await expect(separation().getByRole('status')).toContainText('자동으로 연결하지 않습니다');
  await expect(nativeSection()).toContainText('원래 CLI 계정으로 실행됩니다.');
  await expect(page.getByRole('dialog')).not.toContainText(/연동이 돌아옵니다|연동이 계속됩니다|계정을 여기에서 선택하세요/);
  await expect(page.getByRole('button', { name: /^(터미널 연동 켜기|연동 다시 적용)$/ })).toHaveCount(0);
  assert.match(readFileSync(join(root, '.zshrc'), 'utf8'), /SwapDesk/);
  await expect(separation()).toContainText('셸 설정 파일에는 SwapDesk가 추가한 부분이 남아 있습니다.');
  await assertOwnedClipboard(app); await page.screenshot({ animations: 'disabled', path: join(output, 'detached-restart.png') });
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(980, 700));
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  const topbar = await page.locator('.topbar').boundingBox();
  assert.ok(topbar && topbar.x >= 0 && topbar.x + topbar.width <= 980);
  await page.screenshot({ animations: 'disabled', path: join(output, 'detached-restart-980x700.png') });
  await separation().getByRole('button', { name: '셸 연동만 제거', exact: true }).click();
  await expect(page.getByRole('dialog').getByRole('status').filter({ hasText: '이제 앱을 삭제할 수 있습니다.' })).toBeInViewport({ ratio: 1 });
  // The integration created this file, and nothing else was added to it.
  assert.equal(existsSync(join(root, '.zshrc')), false);
  const child = app.process(), exit = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
  await nativeSection().getByRole('button', { name: '터미널 연동 끄고 종료', exact: true }).click();
  let quitTimer;
  const quit = await Promise.race([exit, new Promise((_, reject) => { quitTimer = setTimeout(() => reject(new Error('Native quit did not close the owned Electron process')), 15000); })]).finally(() => clearTimeout(quitTimer));
  assert.equal(quit.code, 0); app = null;
  // The independent shell shim must survive removal of the old application entry.
  const removedEntry = join(root, 'removed-app/launcher.cjs'); assert.equal(existsSync(removedEntry), false);
  if (existsSync(config)) { const old = JSON.parse(readFileSync(config, 'utf8')); write(config, JSON.stringify({ ...old, entry: removedEntry })); }
  const shim = join(data, 'bin/swapdesk-native'); assert.ok(existsSync(shim));
  for (const provider of ['claude', 'codex']) {
    const result = spawnSync(shim, [provider, '--version'], { env, encoding: 'utf8', timeout: 10000 });
    assert.equal(result.status, 0, result.stderr); assert.match(result.stdout, /SwapDesk test CLI/);
  }
  assert.deepEqual(errors, []); assert.ok(processes.every(child => child.exitCode !== null || child.signalCode !== null));
  console.log('PASS: owned Claude/Codex native escape during recovery, durable routing, guarded and stale separation preview, full portable history/Goal/skills and credentials, detached restart, native quit and app-independent shell routing. Fixture providers only; no network or real provider turns.');
} catch (error) { failure = error; await captureOwnedUIFailure({ app, page, root, output, error, rendererErrors: errors }); throw error; }
finally { await cleanupOwnedResources([() => app?.close()], () => rmSync(root, { recursive: true, force: true }), failure); }
