import { installOwnedNetwork, ownedUIEnvironment, observeOwnedCommands, captureOwnedUIFailure, openOwnedDetails, previewOwnedSwitch, switchOwnedSessions, rejectedOwnedSwitch } from './owned-ui-harness.mjs';
import { _electron as electron, expect } from '@playwright/test';
import { installOwnedClipboard, cleanupOwnedResources } from './owned-clipboard.mjs';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, realpathSync, existsSync, symlinkSync, unlinkSync, lstatSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'swapdesk-auth-scheduling-ui-')));
const output = resolve(process.env.SWAPDESK_H_OUTPUT ?? 'artifacts/ui/auth-scheduling');
mkdirSync(output, { recursive: true }); mkdirSync(join(root, '.swapdesk'));
symlinkSync(process.execPath, join(root, 'node'));
const fixture = join(root, 'fake-cli.mjs'), data = join(root, '.swapdesk'), stateFile = join(data, 'state.json');
const originalFixture = readFileSync(resolve('tests/fixtures/fake-cli.mjs'), 'utf8');
const fixtureMarker = "const auth = join(home, '.fixture-auth.json');";
assert.ok(originalFixture.includes(fixtureMarker));
writeFileSync(fixture, originalFixture.replace(fixtureMarker, fixtureMarker + `
if (args[0] === 'exec' || args.includes('-p') && args.includes('--model')) appendFileSync(join(home, '.fixture-kickoff-starts.jsonl'), JSON.stringify({ args }) + String.fromCharCode(10));
if ((args.includes('status') || args[0] === 'app-server') && existsSync(join(home, '.fixture-identity-error'))) { console.error('Owned identity failure'); process.exit(2); }
if (args.includes('status') && existsSync(join(home, '.fixture-api-identity'))) { console.log(JSON.stringify({ loggedIn: true, authMethod: 'api_key', email: basename(home) + '@example.test' })); process.exit(0); }
`), { mode: 0o700 });
writeFileSync(stateFile, JSON.stringify({ version: 1, accounts: [], sessions: [], active: {}, activities: [], settings: { automaticUpdateChecks: false, autoDownloadUpdates: false, unifiedStatusline: true, accountBanner: true, sharedSkills: false, claudePath: fixture, codexPath: fixture, launchAtLogin: false, closeToTray: true } }), { mode: 0o600 });
const env = ownedUIEnvironment(root);
let app, page, failure, completed = false; const errors = [], ownedApps = [], pty = {}, schedules = [];
const invoke = command => page.evaluate(command => window.relay.invoke(command), command);
const snapshot = () => invoke({ type: 'snapshot' });
const current = async id => (await snapshot()).accounts.find(a => a.id === id);
const sessionNow = async id => (await snapshot()).sessions.find(s => s.id === id);
const rejected = command => page.evaluate(async command => { try { await window.relay.invoke(command); return ''; } catch (error) { return error.message; } }, command);
const scheduleExpected = schedule => { const { enabled, model, state, nextRunAt, lastRunAt, lastWindow } = schedule; return { enabled, model, state, nextRunAt, lastRunAt, lastWindow }; };
const schedule = async (id, enabled) => invoke({ type: 'schedule.update', id, enabled, expected: scheduleExpected((await current(id)).schedule) });
const overview = () => page.locator('nav').getByRole('button', { name: '대시보드', exact: true }).click();
const accountsPage = () => page.locator('nav').getByRole('button', { name: /^계정 / }).click();
const automationPage = () => page.locator('nav').getByRole('button', { name: '자동 개시', exact: true }).click();
const settingsPage = () => page.getByRole('button', { name: /^설정 v/, exact: true }).click();
const card = name => page.locator('.account-card').filter({ has: page.getByRole('heading', { name, exact: true }) });
const rows = file => existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
async function launch() {
  app = await electron.launch({ executablePath: process.env.SWAPDESK_APP, args: process.env.SWAPDESK_APP ? [] : [resolve('.')], env, timeout: 30000 });
  ownedApps.push({ pid: app.process().pid, executable: app.process().spawnfile, root });
  await installOwnedClipboard(app); await observeOwnedCommands(app); await installOwnedNetwork(app, { allowLoopback: true });
  await app.evaluate(({ app }) => {
    app.setLoginItemSettings = () => {};
  });
  page = await app.firstWindow(); page.setDefaultTimeout(15000); page.on('pageerror', error => errors.push(error.message));
  await expect(page.getByRole('heading', { name: '대시보드.' })).toBeVisible();
  const state = await snapshot(); assert.equal(realpathSync(state.home), root); assert.equal(realpathSync(state.dataDirectory), data);
  assert.equal(state.settings.claudePath, fixture); assert.equal(state.settings.codexPath, fixture);
  writeFileSync(join(output, 'owned-apps.json'), JSON.stringify(ownedApps, null, 2));
}
async function close() {
  if (app) {
    const child = app.process(); await app.close(); app = null;
    Object.assign(ownedApps.find(record => record.pid === child.pid), { closed: true, exitCode: child.exitCode, signal: child.signalCode });
    writeFileSync(join(output, 'owned-apps.json'), JSON.stringify(ownedApps, null, 2));
  }
}
async function authenticate(a) { writeFileSync(join(a.directory, '.fixture-auth.json'), '{}'); await invoke({ type: 'account.refresh', id: a.id }); await expect.poll(async () => (await current(a.id)).auth).toBe('connected'); }
async function uiStart(a) {
  await accountsPage(); await card(a.name).getByRole('button', { name: '새 작업', exact: true }).click();
  await page.getByLabel('프로젝트 폴더', { exact: true }).fill(root); await page.getByRole('button', { name: '작업 시작', exact: true }).click();
  await expect(page.locator('.terminal-panel:visible > div:not([hidden]) .xterm-helper-textarea')).toBeAttached();
  const work = (await snapshot()).sessions.at(-1);
  await expect.poll(async () => (await invoke({ type: 'session.buffer', id: work.id })).data.includes('TEST TERMINAL')).toBe(true);
  await page.locator('.terminal-panel:visible > div:not([hidden]) .xterm-helper-textarea').focus(); await page.keyboard.type('owned synthetic completed turn'); await page.keyboard.press('Enter');
  await expect.poll(async () => { const s = await sessionNow(work.id); return s.state === 'idle' && !!s.transcript && s.codexBinding?.status === 'verified'; }, { timeout: 30000 }).toBe(true);
  return sessionNow(work.id);
}
async function terminalSize(a, nativeId) {
  const file = join(a.directory, '.fixture-session-sizes.jsonl'), count = rows(file).length;
  await page.locator('.terminal-panel:visible > div:not([hidden]) .xterm-helper-textarea').focus(); await page.keyboard.type('/status'); await page.keyboard.press('Enter');
  await expect.poll(() => rows(file).length).toBe(count + 1);
  const actual = rows(file).at(-1); assert.equal(actual.nativeId, nativeId); assert.ok(Number.isInteger(actual.cols) && actual.cols > 0); assert.ok(Number.isInteger(actual.rows) && actual.rows > 0);
  return { cols: actual.cols, rows: actual.rows };
}
async function sameTerminal() { assert.equal(await page.evaluate(() => globalThis.hTerminal === Array.from(document.querySelectorAll('.xterm')).find(node => node.getClientRects().length > 0)), true); }
async function stopThroughUI(id) {
  await page.locator('.terminal-panel:visible > div:not([hidden]) .terminal-toolbar').getByRole('button', { name: '종료', exact: true }).click(); await page.getByRole('dialog').getByRole('button', { name: '작업 종료', exact: true }).click();
  await expect.poll(async () => (await sessionNow(id)).state).toBe('stopped');
}
async function disabledEnableControls(a, backendRejects = true) {
  await automationPage(); await expect(page.getByRole('switch', { name: `${a.name} 자동 개시`, exact: true })).toBeDisabled();
  await overview(); await expect(page.getByRole('switch', { name: `${a.name} ${a.provider === 'claude' ? 'Claude' : 'Codex'} 자동 개시`, exact: true })).toBeDisabled();
  await page.getByRole('button', { name: `${a.name} ${a.provider === 'claude' ? 'Claude' : 'Codex'} 설정`, exact: true }).click();
  await expect(page.getByRole('dialog').getByRole('checkbox', { name: a.provider === 'claude' ? /5시간 자동 개시/ : /주간 자동 개시/ })).toBeDisabled(); await page.getByRole('button', { name: '닫기', exact: true }).click();
  if (backendRejects) assert.match(await rejected({ type: 'schedule.update', id: a.id, enabled: true, expected: scheduleExpected((await current(a.id)).schedule) }), /구독|로그인/);
}
async function offThroughAutomation(a) {
  await automationPage(); const toggle = page.getByRole('switch', { name: `${a.name} 자동 개시`, exact: true }); await expect(toggle).toBeEnabled(); await expect(toggle).toHaveAttribute('aria-checked', 'true'); await toggle.click();
  await expect.poll(async () => (await current(a.id)).schedule.enabled).toBe(false); await expect(toggle).toHaveAttribute('aria-checked', 'false');
}
async function offThroughDetails(a) {
  await overview(); await page.getByRole('button', { name: `${a.name} ${a.provider === 'claude' ? 'Claude' : 'Codex'} 설정`, exact: true }).click();
  const dialog = page.getByRole('dialog'), checkbox = dialog.getByRole('checkbox', { name: a.provider === 'claude' ? /5시간 자동 개시/ : /주간 자동 개시/ });
  await expect(checkbox).toBeEnabled(); await expect(checkbox).toBeChecked(); await checkbox.uncheck(); await dialog.getByRole('button', { name: '설정 저장', exact: true }).click();
  await expect(dialog).toHaveCount(0); await expect.poll(async () => (await current(a.id)).schedule.enabled).toBe(false);
}
async function saveAppearance(mode, density = 'compact', reduceMotion = true) {
  await settingsPage(); const panel = page.locator('.appearance-panel');
  await page.getByLabel('테마', { exact: true }).selectOption(mode); await page.getByLabel('화면 밀도', { exact: true }).selectOption(density); await panel.getByRole('switch', { name: '움직임 줄이기', exact: true }).setChecked(reduceMotion);
  await expect.poll(async () => { const a = (await snapshot()).appearance; return a.mode === mode && a.density === density && a.reduceMotion === reduceMotion && !a.error; }).toBe(true);
  await expect.poll(() => page.evaluate(() => getComputedStyle(document.documentElement).colorScheme)).toBe(mode === 'system' ? 'light dark' : mode);
  const applied = (await snapshot()).appearance;
  assert.equal(await page.evaluate(css => document.getElementById('relay-appearance')?.textContent === css, applied.css), true);
  return applied;
}
const persistedSchedules = ids => JSON.parse(readFileSync(stateFile, 'utf8')).accounts.filter(a => ids.includes(a.id)).map(a => ({ id: a.id, enabled: a.schedule.enabled }));
try {
  await launch(); const baseline = (await snapshot()).appearance; assert.ok(baseline.css); assert.match(baseline.digest, /^sha256:[a-f0-9]{64}$/); assert.equal(baseline.error, undefined);
  const unicodeName = 'a' + '𐐀'.repeat(24), unicode = await invoke({ type: 'account.add', provider: 'codex', name: unicodeName });
  assert.ok(existsSync(unicode.directory)); assert.ok(unicode.directory.includes(unicode.slug)); assert.ok(!unicode.slug.includes('\ufffd')); assert.ok(Array.from(unicode.slug).every(char => { const n = char.codePointAt(0); return n < 0xd800 || n > 0xdfff; }));
  const source = await invoke({ type: 'account.add', provider: 'codex', name: 'H PTY source' }), target = await invoke({ type: 'account.add', provider: 'codex', name: 'H PTY target' });
  for (const a of [source, target]) await authenticate(a);
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1170, 850));
  const work = await uiStart(source); await page.evaluate(() => { globalThis.hTerminal = Array.from(document.querySelectorAll('.xterm')).find(node => node.getClientRects().length > 0); });
  const before = await terminalSize(source, work.nativeId); assert.notDeepEqual(before, { cols: 120, rows: 32 }); pty.before = before;
  const starts = join(source.directory, '.fixture-session-starts.jsonl'), count = rows(starts).length;
  await stopThroughUI(work.id); await sameTerminal(); await page.getByRole('button', { name: '이어가기', exact: true }).click();
  await expect.poll(() => rows(starts).length).toBe(count + 1); await expect.poll(async () => (await sessionNow(work.id)).state).toBe('idle'); await sameTerminal();
  pty.restartStartup = { cols: rows(starts).at(-1).cols, rows: rows(starts).at(-1).rows }; assert.deepEqual(pty.restartStartup, before); assert.deepEqual(await terminalSize(source, work.nativeId), before);
  await switchOwnedSessions(invoke, target.id); await expect.poll(async () => (await sessionNow(work.id)).accountId).toBe(target.id); await expect.poll(async () => (await sessionNow(work.id)).state).toBe('idle'); await sameTerminal();
  const targetStarts = rows(join(target.directory, '.fixture-session-starts.jsonl')); assert.ok(targetStarts.length); pty.switchStartup = { cols: targetStarts.at(-1).cols, rows: targetStarts.at(-1).rows }; assert.deepEqual(pty.switchStartup, before); assert.deepEqual(await terminalSize(target, work.nativeId), before); assert.equal((await sessionNow(work.id)).nativeId, work.nativeId);
  await stopThroughUI(work.id); await sameTerminal(); await page.screenshot({ animations: 'disabled', path: join(output, 'same-terminal-dimensions.png') });
  // Signing in from ended work comes back to it, also after a first try that failed.
  unlinkSync(join(target.directory, '.fixture-auth.json')); await invoke({ type: 'account.refresh', id: target.id });
  const reconnect = page.getByRole('button', { name: '이어가기', exact: true }); await expect(reconnect).toBeDisabled();
  const loginMode = join(target.directory, '.fixture-login-mode'); writeFileSync(loginMode, 'false-success');
  await page.locator('.terminal-panel > div:not([hidden])').getByRole('button', { name: '로그인 연결', exact: true }).click();
  const retryLogin = page.getByRole('button', { name: '다시 로그인', exact: true }); await expect(retryLogin).toBeEnabled(); unlinkSync(loginMode); await retryLogin.click();
  await expect(page.getByText(`${target.name} 로그인 완료`, { exact: true })).toBeVisible();
  await expect(page.locator('.session-item.selected')).toHaveAttribute('data-session-id', work.id); await expect(reconnect).toBeEnabled();
  await page.screenshot({ animations: 'disabled', path: join(output, 'returned-after-login.png') });

  const auto = await invoke({ type: 'account.add', provider: 'codex', name: 'H Authloss automation' }), detail = await invoke({ type: 'account.add', provider: 'codex', name: 'H Authloss detail' }), error = await invoke({ type: 'account.add', provider: 'codex', name: 'H Identity error' });
  for (const a of [auto, detail, error]) { await authenticate(a); await schedule(a.id, true); }
  for (const a of [auto, detail]) { unlinkSync(join(a.directory, '.fixture-auth.json')); await invoke({ type: 'account.refresh', id: a.id }); assert.equal((await current(a.id)).auth, 'signed-out'); assert.equal((await current(a.id)).schedule.enabled, true); }
  writeFileSync(join(error.directory, '.fixture-identity-error'), 'owned failure'); await invoke({ type: 'account.refresh', id: error.id }); assert.equal((await current(error.id)).auth, 'connected'); assert.equal((await current(error.id)).authError, '서비스 로그인 상태나 사용량 조회를 완료하지 못했습니다. 잠시 후 다시 조회하세요.'); assert.equal((await current(error.id)).schedule.enabled, true);
  unlinkSync(join(error.directory, '.fixture-identity-error')); writeFileSync(join(error.directory, '.fixture-account-response.json'), JSON.stringify({ account: { type: 'chatgpt', email: 'confirmed-different@example.test', planType: 'plus' } })); await invoke({ type: 'account.refresh', id: error.id }); assert.equal((await current(error.id)).auth, 'error'); assert.equal((await current(error.id)).schedule.enabled, true);
  await offThroughAutomation(auto); await offThroughDetails(detail); await offThroughAutomation(error);
  for (const a of [auto, detail, error]) { await disabledEnableControls(a); schedules.push(a.id); }
  const claude = await invoke({ type: 'account.add', provider: 'claude', name: 'H Claude' }); await authenticate(claude);
  await schedule(claude.id, true); await offThroughAutomation(claude);
  await schedule(claude.id, true); await offThroughDetails(claude); schedules.push(claude.id);
  const api = await invoke({ type: 'account.add', provider: 'claude', name: 'H Non-subscription' }); await authenticate(api); await schedule(api.id, true); writeFileSync(join(api.directory, '.fixture-api-identity'), 'owned API identity'); await invoke({ type: 'account.refresh', id: api.id }); assert.equal((await current(api.id)).subscription, false); assert.equal((await current(api.id)).schedule.enabled, true); await offThroughDetails(api); await disabledEnableControls(api); schedules.push(api.id);
  assert.ok(persistedSchedules(schedules).every(a => !a.enabled)); await page.screenshot({ animations: 'disabled', path: join(output, 'disabled-enable-guards.png') });
  const unknownAccounts = [];
  for (const name of ['H Unknown automation', 'H Unknown detail']) { const a = await invoke({ type: 'account.add', provider: 'codex', name }); await authenticate(a); await schedule(a.id, true); unknownAccounts.push(a); }

  const appearanceDir = join(data, 'appearance'), sentinel = join(root, 'appearance-sentinel'); writeFileSync(sentinel, 'owned external sentinel', { mode: 0o640 }); symlinkSync(sentinel, join(appearanceDir, 'current.json.tmp'));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(980, 740));
  const light = await saveAppearance('light'); assert.equal(readFileSync(sentinel, 'utf8'), 'owned external sentinel'); assert.ok(lstatSync(join(appearanceDir, 'current.json.tmp')).isSymbolicLink());
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true); await page.screenshot({ animations: 'disabled', path: join(output, 'light-saved.png') });
  const pointerFile = join(appearanceDir, 'current.json'), oldPointer = readFileSync(pointerFile), receiptFile = join(appearanceDir, JSON.parse(oldPointer).generation, 'dev-os-design.receipt.json');
  await close(); const persisted = JSON.parse(readFileSync(stateFile, 'utf8')); for (const a of persisted.accounts) if (unknownAccounts.some(unknown => unknown.id === a.id)) a.auth = 'unknown'; writeFileSync(stateFile, JSON.stringify(persisted), { mode: 0o600 });
  const receipt = JSON.parse(readFileSync(receiptFile, 'utf8')); delete receipt.resolutionDigest; const damaged = JSON.stringify(receipt); writeFileSync(receiptFile, damaged);
  await launch(); const fallback = (await snapshot()).appearance; assert.equal(fallback.mode, baseline.mode); assert.equal(fallback.digest, baseline.digest); assert.equal(fallback.css, baseline.css); assert.equal(fallback.recovery, 'save'); assert.ok(fallback.error);
  assert.deepEqual(readFileSync(pointerFile), oldPointer); assert.equal(readFileSync(receiptFile, 'utf8'), damaged); assert.equal((await current(unicode.id)).slug, unicode.slug); assert.equal((await current(unicode.id)).directory, unicode.directory);
  for (const id of schedules) assert.equal((await current(id)).schedule.enabled, false);
  for (const a of unknownAccounts) { assert.equal((await current(a.id)).auth, 'unknown'); assert.equal((await current(a.id)).schedule.enabled, true); }
  await offThroughAutomation(unknownAccounts[0]); await offThroughDetails(unknownAccounts[1]); for (const a of unknownAccounts) { await disabledEnableControls(a); schedules.push(a.id); } assert.ok(persistedSchedules(schedules).every(a => !a.enabled));
  await settingsPage(); await expect(page.locator('.appearance-panel').getByRole('alert')).toBeVisible(); await expect(page.locator('.appearance-panel').getByRole('button', { name: '화면 설정 저장', exact: true })).toBeEnabled(); await expect.poll(() => page.evaluate(() => getComputedStyle(document.documentElement).colorScheme)).toBe('dark');
  assert.equal(await page.evaluate(css => document.getElementById('relay-appearance')?.textContent === css, fallback.css), true);
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(980, 740)); await page.locator('.appearance-panel').scrollIntoViewIfNeeded(); await page.screenshot({ animations: 'disabled', path: join(output, 'corrupt-theme-recovery.png') });
  // The shown theme can be saved as it is, without choosing another one first.
  const panel = page.locator('.appearance-panel'); await panel.getByRole('button', { name: '화면 설정 저장', exact: true }).click();
  await expect(panel.getByRole('status')).toHaveText('화면 설정을 적용했습니다.'); await expect(panel.getByRole('status')).toBeFocused(); await expect(panel.getByRole('button')).toHaveCount(0);
  assert.equal((await snapshot()).appearance.recovery, undefined); assert.equal((await snapshot()).appearance.mode, fallback.mode);
  const restored = await saveAppearance('light'); assert.equal(restored.digest, light.digest); assert.equal(readFileSync(receiptFile, 'utf8'), damaged); assert.notDeepEqual(readFileSync(pointerFile), oldPointer);
  await saveAppearance('dark'); await saveAppearance('system', 'comfortable', false); await saveAppearance('light');
  const healthyPointer = readFileSync(pointerFile); await close(); unlinkSync(pointerFile); symlinkSync(sentinel, pointerFile);
  await launch(); assert.equal((await snapshot()).appearance.recovery, 'restart'); await settingsPage(); await expect(page.locator('.appearance-panel').getByLabel('테마', { exact: true })).toBeDisabled(); await expect(page.locator('.appearance-panel').getByRole('alert')).toBeVisible(); assert.match(await rejected({ type: 'appearance.update', appearance: { mode: 'light', density: 'compact', reduceMotion: true } }), /테마|원본|변경/); assert.equal(readFileSync(sentinel, 'utf8'), 'owned external sentinel');
  await page.screenshot({ animations: 'disabled', path: join(output, 'unsafe-theme-restart.png') }); await close(); unlinkSync(pointerFile); writeFileSync(pointerFile, healthyPointer, { mode: 0o600 });
  await launch(); const final = (await snapshot()).appearance; assert.equal(final.mode, 'light'); assert.equal(final.density, 'compact'); assert.equal(final.reduceMotion, true); assert.equal(final.error, undefined); assert.equal(final.digest, light.digest);
  for (const id of schedules) assert.equal((await current(id)).schedule.enabled, false);
  assert.deepEqual((await snapshot()).accounts.flatMap(a => rows(join(a.directory, '.fixture-kickoff-starts.jsonl')).map(start => ({ name: a.name, ...start }))), []);
  assert.equal(readFileSync(receiptFile, 'utf8'), damaged); assert.deepEqual(errors, []);
  writeFileSync(join(output, 'result.json'), JSON.stringify({ runtime: await app.evaluate(() => process.versions), packaged: !!process.env.SWAPDESK_APP, pty, sameTerminalDOM: true, unicodeRegistrationAndRestart: true, schedulesOffReadbackAndRestart: schedules.length, appearance: { defaultDigest: baseline.digest, lightDigest: light.digest, corruptFilePreserved: true, explicitSaveRecovery: true, unsafeWriteRefused: true }, fixtureOnly: true, realProviderTurns: 0, clipboardIsolated: true, ownedCleanup: false }, null, 2)); completed = true;
  console.log('PASS: owned Electron host theme save, corrupt light fallback and explicit keyboard recovery/restart, unsafe pointer refusal, same-DOM actual PTY startup dimensions across restart/switch, signed-out/error/Claude schedule disable from automation and details with reenable guards and persisted off, Unicode registration and restart. Fixtures only; provider turns, user credentials, real HOME, rc and OS clipboard untouched.');
} catch (error) { failure = error; await captureOwnedUIFailure({ app, page, root, output, error, rendererErrors: errors }); if (page && !page.isClosed()) await page.screenshot({ animations: 'disabled', path: join(output, 'failure.png') }); throw error; }
finally {
  await cleanupOwnedResources([close], () => rmSync(root, { recursive: true, force: true }), failure);
  if (completed) { const receipt = JSON.parse(readFileSync(join(output, 'result.json'), 'utf8')); receipt.ownedCleanup = !existsSync(root) && ownedApps.every(record => record.closed); writeFileSync(join(output, 'result.json'), JSON.stringify(receipt, null, 2)); assert.equal(receipt.ownedCleanup, true); }
}
