import { clickOwnedCommand, installOwnedNetwork, ownedUIEnvironment, observeOwnedCommands, captureOwnedUIFailure, openOwnedDetails, ownedSwitchButton, previewOwnedSwitch, sendOwnedInput } from './owned-ui-harness.mjs';
import { _electron as electron, expect } from '@playwright/test';
import { installOwnedClipboard, cleanupOwnedResources } from './owned-clipboard.mjs';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, realpathSync, existsSync, statSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:net';
import { parse } from 'smol-toml';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'swapdesk-provider-settings-ui-')));
const output = process.env.SWAPDESK_OCTOBER_OUTPUT ?? 'artifacts/ui/provider-settings';
mkdirSync(output, { recursive: true });
const env = ownedUIEnvironment(root);
const fixture = resolve('tests/fixtures/fake-cli.mjs'), stateFile = join(root, '.swapdesk/state.json');
let app, page, failure; const errors = [];
const invoke = command => page.evaluate(command => window.relay.invoke(command), command);
const snapshot = () => invoke({ type: 'snapshot' });
const current = async id => (await snapshot()).accounts.find(a => a.id === id);
const rejected = command => page.evaluate(async command => { try { await window.relay.invoke(command); return ''; } catch (error) { return error.message; } }, command);
const freePort = () => new Promise(resolve => { const server = createServer(); server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(() => resolve(port)); }); });
const accountPage = async () => { await page.locator('nav').getByRole('button', { name: `계정 ${(await snapshot()).accounts.length}`, exact: true }).click(); };
const overview = () => page.locator('nav').getByRole('button', { name: '대시보드', exact: true }).click();
const settingsPage = () => page.getByRole('button', { name: /^설정 v/, exact: true }).click();
const card = name => page.locator('.account-card').filter({ has: page.getByRole('heading', { name, exact: true }) });
async function launch() {
  app = await electron.launch({ executablePath: process.env.SWAPDESK_APP, args: process.env.SWAPDESK_APP ? [] : [resolve('.')], env, timeout: 30000 });
  await installOwnedClipboard(app); await observeOwnedCommands(app);
  await installOwnedNetwork(app, { allowLoopback: true });
  page = await app.firstWindow(); page.setDefaultTimeout(12000); page.on('pageerror', error => errors.push(error.message));
  await expect(page.getByRole('heading', { name: '대시보드.' })).toBeVisible();
}
// The limits that the test CLI reports. Without limits, Claude Code could not read them.
async function claudeReports(account, answered) {
  const resets_at = new Date(Date.now() + 3600000).toISOString(), limit = (kind, percent, scope = null) => ({ kind, group: 'weekly', percent, resets_at, scope });
  writeFileSync(join(account.directory, '.fixture-usage.json'), JSON.stringify({ extra_usage: null, limits: answered ? [
    limit('session', 90), limit('weekly_all', 90), limit('weekly_scoped', 95, { model: { id: null, display_name: 'Fable' }, surface: null }),
    limit('weekly_scoped', 100, { model: null, surface: { display_name: 'Cowork' } }),
  ] : null }));
  await invoke({ type: 'account.refresh', id: account.id });
}
try {
  mkdirSync(join(root, '.claude')); mkdirSync(join(root, '.codex'));
  const claudeSettings = { model: 'haiku', permissions: { defaultMode: 'acceptEdits', allow: ['Read'], deny: ['Bash(rm:*)'], ask: ['Write'] }, sandbox: { enabled: true }, env: { FIXTURE_ONLY: 'excluded' }, hooks: { Stop: [] } };
  const claudeSource = JSON.stringify(claudeSettings), codexSource = 'approval_policy="never"\nsandbox_mode="read-only"\n[agents]\nmax_threads=13\nmax_depth=2\n';
  writeFileSync(join(root, '.claude/settings.json'), claudeSource); writeFileSync(join(root, '.codex/config.toml'), codexSource);
  await launch(); await invoke({ type: 'settings.update', settings: { claudePath: fixture, codexPath: fixture } });
  await accountPage();
  for (const [name, provider] of [['Claude Cache', 'Claude Code'], ['Codex Source', 'Codex']]) {
    await page.locator('header').getByRole('button', { name: '계정 추가', exact: true }).click();
    const dialog = page.getByRole('dialog'); await dialog.getByRole('button', { name: provider, exact: true }).click();
    await page.getByLabel('계정 이름', { exact: true }).fill(name); await page.getByLabel('초기 설정', { exact: true }).selectOption('default');
    const help = dialog.locator('.form-help').first();
    await expect(help).toContainText(provider === 'Codex' ? '별도 명령 허용 규칙 파일' : '허용·거부·확인 규칙');
    await help.scrollIntoViewIfNeeded(); await page.screenshot({ animations: 'disabled', path: join(output, provider === 'Codex' ? 'copy-codex.png' : 'copy-claude.png') });
    await dialog.getByRole('button', { name: '계정 추가', exact: true }).click(); await expect(dialog).toHaveCount(0);
  }
  const claude = (await snapshot()).accounts.find(a => a.provider === 'claude'), source = (await snapshot()).accounts.find(a => a.provider === 'codex');
  assert.deepEqual(JSON.parse(readFileSync(join(claude.directory, 'settings.json'), 'utf8')), { model: 'haiku', permissions: claudeSettings.permissions, sandbox: claudeSettings.sandbox });
  assert.equal(parse(readFileSync(join(source.directory, 'config.toml'), 'utf8')).approval_policy, 'never');
  assert.equal(parse(readFileSync(join(source.directory, 'config.toml'), 'utf8')).agents.max_threads, 13);
  assert.equal(readFileSync(join(root, '.claude/settings.json'), 'utf8'), claudeSource); assert.equal(readFileSync(join(root, '.codex/config.toml'), 'utf8'), codexSource);
  const target = await invoke({ type: 'account.add', provider: 'codex', name: 'Codex Target' });
  writeFileSync(join(target.directory, 'config.toml'), '[agents]\nmax_threads=7\n');
  for (const a of [claude, source, target]) { writeFileSync(join(a.directory, '.fixture-auth.json'), '{}'); await invoke({ type: 'account.refresh', id: a.id }); }
  const copiedConfig = readFileSync(join(source.directory, 'config.toml'));
  let targetConfig = readFileSync(join(target.directory, 'config.toml'));
  for (const a of [source, target, source]) {
    await invoke({ type: 'terminal.select', id: a.id });
    assert.equal((await snapshot()).active.codex, a.id);
    assert.deepEqual(readFileSync(join(source.directory, 'config.toml')), copiedConfig);
    assert.deepEqual(readFileSync(join(target.directory, 'config.toml')), targetConfig);
  }
  const readSupportedCli = join(root, `codex-read-supported-${'long-executable-path-'.repeat(8)}.cjs`), variableLimits = join(source.directory, '.fixture-rate-limits.json');
  writeFileSync(readSupportedCli, `#!${process.execPath}
const cp=require('node:child_process'),args=process.argv.slice(2),fixture=${JSON.stringify(fixture)};
if(args.includes('--no-daemon')){process.stderr.write("error: unexpected argument '--no-daemon' found\\n");process.exit(2);}
if(args.includes('--help')){const r=cp.spawnSync(process.execPath,[fixture,...args],{env:process.env,encoding:'utf8'});process.stdout.write(r.stdout.replaceAll('--no-daemon',''));process.stderr.write(r.stderr);process.exit(r.status??1);}
const child=cp.spawn(process.execPath,[fixture,...args],{env:process.env,stdio:'inherit'});child.on('exit',code=>process.exit(code??1));process.on('SIGTERM',()=>child.kill('SIGTERM'));
`, { mode: 0o700 });
  const reset = Math.floor(Date.now() / 1000) + 3600;
  writeFileSync(variableLimits, JSON.stringify({ codex: { primary: { usedPercent: 42, windowDurationMins: 60, resetsAt: reset }, secondary: { usedPercent: 85, windowDurationMins: 1440, resetsAt: reset } } }));
  const layoutSession = await invoke({ type: 'session.start', id: source.id, cwd: root, name: 'Owned compact table' });
  // Only work with a conversation offers to continue it.
  await expect.poll(async () => (await snapshot()).sessions[0].state).toBe('idle');
  await sendOwnedInput(invoke, layoutSession.id, 'kept conversation\r');
  await expect.poll(async () => { const [work] = (await snapshot()).sessions; return work.state === 'idle' && !!work.nativeId; }).toBe(true);
  await invoke({ type: 'session.stop', id: layoutSession.id });
  targetConfig = readFileSync(join(target.directory, 'config.toml'));
  await invoke({ type: 'account.refresh', id: source.id }); await overview();
  const accountRow = () => page.getByRole('row', { name: 'Codex Source Codex', exact: true });
  // The page slides in, and the bounds of a moving row carry rounding noise. The computed height is the laid out one.
  const tableGeometry = () => accountRow().evaluate(row => ({ height: getComputedStyle(row).height, columns: Array.from(row.cells, cell => cell.getBoundingClientRect().width), scrollWidth: row.closest('.quota-scroll').scrollWidth }));
  const availableGeometry = await tableGeometry();
  await invoke({ type: 'settings.update', settings: { codexPath: readSupportedCli } });
  assert.equal((await snapshot()).cli.codex.unsupported, true);
  await invoke({ type: 'account.refresh', id: source.id });
  const readable = await current(source.id);
  assert.equal(readable.auth, 'connected'); assert.equal(readable.authError, undefined); assert.equal(readable.usage.error, undefined);
  assert.equal((await snapshot()).cli.codex.unsupported, true);
  await overview(); const readableRow = page.getByRole('row', { name: 'Codex Source Codex', exact: true });
  await expect(readableRow.locator('.table-short')).toContainText('1시간'); await expect(readableRow.getByLabel('1시간 58% 남음', { exact: true })).toBeVisible();
  await expect(readableRow.locator('.table-weekly')).toContainText('24시간'); await expect(readableRow.getByLabel('24시간 15% 남음', { exact: true })).toBeVisible();
  const unavailableReason = (await snapshot()).cli.codex.reason;
  assert.ok(unavailableReason.includes(readSupportedCli)); assert.ok(unavailableReason.length > 200);
  await expect(readableRow.locator('.table-work').getByRole('button', { name: '새 작업', exact: true })).toBeDisabled();
  await expect(readableRow.getByRole('button', { name: '이어가기', exact: true })).toBeEnabled();
  const workHint = readableRow.getByRole('group', { name: '새 작업 · 안내', exact: true }), workTooltip = page.locator(`#work-reason-${source.id}`);
  const inlineGeometry = () => readableRow.evaluate(row => {
    const box = element => { const bounds = element.getBoundingClientRect(); return { left: bounds.left, right: bounds.right, top: bounds.top, bottom: bounds.bottom, centerY: bounds.top + bounds.height / 2 }; };
    const hint = row.querySelector('.table-work .blocked-action-hint');
    return { action: box(hint.querySelector('button')), warning: box(hint.querySelector('.blocked-action-mark')), resume: box(row.querySelector('.table-work .login-actions > button')), cell: box(row.querySelector('.table-work')) };
  });
  // In a narrow window the new work goes below the recent one, which leaves the width to the names of the accounts.
  const assertPlaces = (geometry, stacked) => {
    // The browser computes both centers from fractions of a pixel, so the last digits can differ.
    const aligned = (a, b) => assert.ok(Math.abs(a.centerY - b.centerY) < 0.01, `${a.centerY} ${b.centerY}`);
    aligned(geometry.action, geometry.warning);
    if (stacked) assert.ok(geometry.action.top >= geometry.resume.bottom);
    else { aligned(geometry.action, geometry.resume); assert.ok(geometry.action.left >= geometry.resume.right); }
    assert.ok(geometry.warning.left >= geometry.action.right);
    assert.ok(geometry.resume.left >= geometry.cell.left && geometry.action.left >= geometry.cell.left && geometry.warning.right <= geometry.cell.right);
  };
  const blockedInlineGeometry = await inlineGeometry(); assertPlaces(blockedInlineGeometry);
  await expect(workTooltip).toBeHidden(); await workHint.hover(); await expect(workTooltip).toBeVisible(); await expect(workTooltip).toHaveText(unavailableReason.replace(root + '/', '~/'));
  const blockedGeometry = await tableGeometry(); assert.deepEqual(blockedGeometry, availableGeometry);
  const tooltipBounds = await workTooltip.boundingBox(), viewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
  assert.ok(tooltipBounds.x >= 0 && tooltipBounds.y >= 0 && tooltipBounds.x + tooltipBounds.width <= viewport.width && tooltipBounds.y + tooltipBounds.height <= viewport.height);
  // A hint covers nothing, so the shortcuts keep working under it.
  await page.keyboard.press('Meta+2'); await expect(page.locator('nav [aria-current="page"]')).toHaveText(/계정/); await overview();
  await page.mouse.move(0, 0); await expect(workTooltip).toBeHidden();
  await workHint.focus(); await expect(workTooltip).toBeVisible(); await expect(workHint).toBeFocused(); await page.keyboard.press('Escape'); await expect(workTooltip).toBeHidden(); await page.keyboard.press('Tab');
  const { mode, density, reduceMotion } = (await snapshot()).appearance;
  const originalBounds = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getBounds());
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(980, 700));
  const minimumInlineGeometry = {};
  for (const mode of ['dark', 'light']) {
    await invoke({ type: 'appearance.update', appearance: { mode, density, reduceMotion } });
    await workHint.focus(); await expect(workTooltip).toBeVisible();
    minimumInlineGeometry[mode] = await inlineGeometry(); assertPlaces(minimumInlineGeometry[mode], true);
    await page.screenshot({ animations: 'disabled', path: join(output, `compact-table-${mode}-minimum.png`) });
    await page.keyboard.press('Escape'); await page.keyboard.press('Tab');
  }
  await invoke({ type: 'appearance.update', appearance: { mode, density, reduceMotion } });
  await app.evaluate(({ BrowserWindow }, bounds) => BrowserWindow.getAllWindows()[0].setBounds(bounds), originalBounds);
  const targetAuth = join(target.directory, '.fixture-auth.json'); rmSync(targetAuth); await invoke({ type: 'account.refresh', id: target.id });
  const autoHint = page.getByRole('row', { name: 'Codex Target Codex', exact: true }).getByRole('group', { name: '자동 개시 · 안내', exact: true });
  const autoInlineGeometry = await autoHint.evaluate(hint => {
    const action = hint.querySelector('button').getBoundingClientRect(), warning = hint.querySelector('.blocked-action-mark').getBoundingClientRect(), cell = hint.closest('td').getBoundingClientRect();
    return { actionCenterY: action.top + action.height / 2, warningCenterY: warning.top + warning.height / 2, actionRight: action.right, warningLeft: warning.left, warningRight: warning.right, cellRight: cell.right };
  });
  assert.equal(autoInlineGeometry.actionCenterY, autoInlineGeometry.warningCenterY);
  assert.ok(autoInlineGeometry.warningLeft >= autoInlineGeometry.actionRight && autoInlineGeometry.warningRight <= autoInlineGeometry.cellRight);
  await autoHint.focus(); await expect(page.locator(`#auto-reason-${target.id}`)).toBeVisible(); await page.keyboard.press('Escape'); await page.keyboard.press('Tab');
  await page.screenshot({ animations: 'disabled', path: join(output, 'codex-readable-usage.png') });
  writeFileSync(targetAuth, '{}'); await invoke({ type: 'account.refresh', id: target.id });
  await accountPage(); await expect(card('Codex Source').getByRole('progressbar', { name: '1시간 · 남은 한도', exact: true })).toHaveAttribute('aria-valuenow', '58');
  await expect(card('Codex Source').getByRole('progressbar', { name: '24시간 · 남은 한도', exact: true })).toHaveAttribute('aria-valuenow', '15');
  assert.match(await rejected({ type: 'session.start', id: source.id, cwd: root, name: 'Unsupported interactive fixture' }), /지원하지/);
  assert.equal((await snapshot()).sessions.length, 1);
  await invoke({ type: 'session.remove', id: layoutSession.id }); assert.equal((await snapshot()).sessions.length, 0);
  assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).accounts.find(a => a.id === source.id).usage.windows[0].usedPercent, 42);
  rmSync(variableLimits); await invoke({ type: 'settings.update', settings: { codexPath: fixture } }); await invoke({ type: 'account.refresh', id: source.id });
  const oldFile = readFileSync(stateFile), oldRenewal = (await current(source.id)).renewalAt;
  assert.match(await rejected({ type: 'account.update', id: source.id, renewalAt: 1e16 }), /renewalAt|시각|입력/);
  assert.deepEqual(readFileSync(stateFile), oldFile); assert.equal((await current(source.id)).renewalAt, oldRenewal);
  const goodUsage = (await current(source.id)).usage, creditsFile = join(source.directory, '.fixture-reset-credits.json');
  writeFileSync(creditsFile, JSON.stringify({ availableCount: 1, credits: [{ id: 'fixture-credit', grantedAt: Math.floor(Date.now() / 1000), resetType: 'codexRateLimits', status: 'invalid-fixture-status' }] }));
  await accountPage(); await card('Codex Source').getByRole('button', { name: 'Codex Source 사용량 새로고침', exact: true }).click();
  await page.getByRole('button', { name: /^알림 · 읽지 않음/ }).click();
  await expect(page.getByRole('region', { name: '알림 목록' }).locator('article').filter({ hasText: 'Codex Source' })).toContainText('사용량');
  await page.keyboard.press('Escape');
  const failedUsage = (await current(source.id)).usage; assert.deepEqual(failedUsage.windows, goodUsage.windows); assert.equal(failedUsage.resetCount, goodUsage.resetCount);
  await app.close(); app = null; await launch(); assert.equal((await snapshot()).accounts.length, 3);
  assert.equal((await snapshot()).active.codex, source.id);
  assert.deepEqual(readFileSync(join(source.directory, 'config.toml')), copiedConfig);
  assert.deepEqual(readFileSync(join(target.directory, 'config.toml')), targetConfig);
  await expect.poll(async () => (await current(source.id)).usage.error).toContain('사용량');
  rmSync(creditsFile);
  await expect.poll(async () => {
    try { await invoke({ type: 'account.refresh', id: source.id }); return true; }
    catch (error) {
      const message = String(error?.message ?? error).split('\n', 1)[0].replace(/^page\.evaluate: Error: /, '').replace(/^Error invoking remote method 'relay:command': Error: /, '');
      if (message !== '이 계정의 작업이 진행 중입니다. 잠시 기다려 주세요.') throw error;
      return false;
    }
  }).toBe(true);
  assert.equal((await current(source.id)).usage.error, undefined);
  assert.equal(statSync(stateFile).mode & 0o777, 0o600);

  await accountPage(); await card('Codex Source').getByRole('button', { name: '새 작업', exact: true }).click();
  await page.getByLabel('프로젝트 폴더', { exact: true }).fill(root); await page.getByRole('button', { name: '작업 시작', exact: true }).click();
  await expect(page.locator('.terminal-panel:visible > div:not([hidden]) .xterm-helper-textarea')).toBeAttached();
  await page.locator('.terminal-panel:visible > div:not([hidden]) .xterm-helper-textarea').focus(); await page.keyboard.type('synthetic completed turn'); await page.keyboard.press('Enter');
  await expect.poll(async () => (await snapshot()).sessions.find(s => s.kind === 'work' && s.nativeId)?.state).toBe('idle');
  const work = (await snapshot()).sessions.find(s => s.kind === 'work'), starts = join(source.directory, '.fixture-session-starts.jsonl'), beforeStarts = readFileSync(starts);
  const targetSessions = join(target.directory, 'sessions');
  assert.equal(existsSync(targetSessions), false);
  const draft = 'unsubmitted fixture draft'; await page.locator('.terminal-panel:visible > div:not([hidden]) .xterm-helper-textarea').focus(); await page.keyboard.type(draft);
  await accountPage(); await card('Codex Target').getByRole('button', { name: '작업 가져오기', exact: true }).click();
  const blockedPreview = await previewOwnedSwitch(page);
  await expect(blockedPreview).toContainText('아직 전송하지 않은 입력');
  await expect(ownedSwitchButton(page)).toBeDisabled();
  await expect(page.getByRole('dialog').getByRole('button', { name: '다시 확인', exact: true })).toBeEnabled();
  await page.getByRole('dialog').getByRole('button', { name: '닫기', exact: true }).last().click();
  assert.equal((await snapshot()).sessions.find(s => s.id === work.id).accountId, source.id); assert.deepEqual(readFileSync(starts), beforeStarts);
  assert.equal(existsSync(targetSessions), false); assert.equal(readFileSync(stateFile, 'utf8').includes(draft), false);
  await page.locator('nav').getByRole('button', { name: /작업 세션/ }).click(); await page.locator('.terminal-panel:visible > div:not([hidden]) .xterm-helper-textarea').focus();
  for (const _ of draft) await page.keyboard.press('Backspace');
  await accountPage(); await card('Codex Target').getByRole('button', { name: '작업 가져오기', exact: true }).click();
  await previewOwnedSwitch(page);
  const previousOperations = new Set(((await snapshot()).switchOperations ?? []).map(operation => operation.id));
  await ownedSwitchButton(page).click();
  // A finished switch closes the dialog and returns to the work's terminal.
  await expect(page.locator('.toast')).toContainText('전환 완료 · Codex Target');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.locator('.terminal-panel:visible > div:not([hidden]) .terminal-identity')).toContainText('Codex Target');
  const switched = await snapshot();
  const operation = switched.switchOperations?.find(item => !previousOperations.has(item.id) && item.targetId === target.id && item.entries.some(entry => entry.sessionId === work.id));
  assert.equal(operation?.status, 'complete');
  assert.equal(operation.entries.find(entry => entry.sessionId === work.id).phase, 'completed');
  const transferred = switched.sessions.find(session => session.id === work.id);
  assert.equal(transferred.accountId, target.id);
  assert.equal(transferred.nativeId, work.nativeId);
  assert.equal(realpathSync(targetSessions), realpathSync(join(source.directory, 'sessions')));
  assert.equal((await snapshot()).sessions.find(s => s.id === work.id).nativeId, work.nativeId); await invoke({ type: 'session.stop', id: work.id });

  writeFileSync(join(root, '.zshrc'), '# owned user setting\n');
  await accountPage(); await page.locator('header').getByRole('button', { name: '터미널 연동', exact: true }).click(); await page.getByLabel('연동할 셸', { exact: true }).selectOption('zsh');
  const installed = await clickOwnedCommand(app, page.getByRole('button', { name: '터미널 연동 켜기', exact: true }), 'terminal.install', { timeout: 15000, waitForEnabled: false });
  console.log(`terminal.install settled (${installed.status}) after ${installed.elapsedMs}ms`);
  assert.equal(installed.status, 'fulfilled', installed.message);
  await openOwnedDetails(page, '터미널 연동 끄기');
  await expect(page.getByRole('button', { name: '셸 연동만 제거', exact: true })).toBeVisible();
  assert.equal(await app.evaluate(() => globalThis.__swapdeskOwnedCommands.filter(command => command.type === 'terminal.install').length), 1);
  const rc = join(root, '.zshrc'), goodRc = readFileSync(rc, 'utf8');
  const changedRc = goodRc.replace(/# >>> SwapDesk[^\n]*/, '$&\n# owned block edit') + '# concurrent user setting\n'; assert.notEqual(changedRc, goodRc); writeFileSync(rc, changedRc);
  await page.getByRole('button', { name: '셸 연동만 제거', exact: true }).click(); await expect(page.getByRole('alert')).toContainText('~/.zshrc 2번째 줄에 있는 SwapDesk 연동 설정이 앱이 만든 내용과 달라 그대로 두었습니다.');
  assert.equal(readFileSync(rc, 'utf8'), changedRc);
  writeFileSync(rc, goodRc + '# concurrent user setting\n'); await page.getByRole('button', { name: '셸 연동만 제거', exact: true }).click();
  await expect.poll(async () => (await snapshot()).terminalIntegration.installed).toBe(false); assert.match(readFileSync(rc, 'utf8'), /concurrent user setting/);
  await page.getByRole('button', { name: '닫기', exact: true }).click();

  writeFileSync(join(claude.directory, '.credentials.json'), 'fixture-only', { mode: 0o600 });
  await claudeReports(claude, true);
  await overview(); await expect(page.getByRole('row', { name: 'Claude Cache Claude', exact: true })).toContainText('10%');
  const unavailableIdentity = join(claude.directory, '.fixture-identity-response.json');
  writeFileSync(unavailableIdentity, JSON.stringify({ code: 1, stdout: JSON.stringify({ loggedIn: false, authMethod: 'none', configDirectory: claude.directory }) }));
  await invoke({ type: 'account.refresh', id: claude.id });
  assert.equal((await current(claude.id)).auth, 'connected');
  assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).accounts.find(a => a.id === claude.id).auth, 'connected');
  await expect(page.getByRole('row', { name: 'Claude Cache Claude', exact: true }).getByRole('button', { name: '새 작업', exact: true })).toBeVisible();
  await expect(page.getByRole('row', { name: 'Claude Cache Claude', exact: true })).toContainText('조회 실패');
  const credentialFile = join(claude.directory, '.credentials.json'), credentialBytes = readFileSync(credentialFile);
  writeFileSync(credentialFile, '{}');
  await invoke({ type: 'account.refresh', id: claude.id });
  await expect(page.getByRole('row', { name: 'Claude Cache Claude', exact: true })).toContainText('로그인 필요');
  assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).accounts.find(a => a.id === claude.id).auth, 'signed-out');
  await accountPage(); await expect(card(claude.name).getByRole('button', { name: '로그인 연결', exact: true })).toBeVisible();
  await overview();
  writeFileSync(credentialFile, credentialBytes);
  rmSync(unavailableIdentity); await invoke({ type: 'account.refresh', id: claude.id });
  assert.equal((await current(claude.id)).authError, undefined);
  assert.deepEqual((await current(claude.id)).usage.windows.map(w => w.key), ['five_hour', 'seven_day', 'seven_day_fable']);
  await expect(page.getByRole('row', { name: 'Claude Cache Claude', exact: true })).toContainText('10%');
  let cache = (await current(claude.id)).usage.windows;
  await openOwnedDetails(page, '필터 및 정렬');
  await page.getByLabel('남은 한도 필터', { exact: true }).selectOption('low'); await expect(page.getByRole('row', { name: 'Claude Cache Claude', exact: true })).toBeVisible();
  await claudeReports(claude, false);
  const claudeRow = page.getByRole('row', { name: 'Claude Cache Claude', exact: true }); await expect(claudeRow).toHaveCount(0);
  await openOwnedDetails(page, '필터 및 정렬');
  await page.getByLabel('남은 한도 필터', { exact: true }).selectOption('unknown'); await expect(claudeRow).toBeVisible();
  // The last reading stays only with its time and without a gauge, so it cannot pass for the balance.
  await expect(claudeRow).toContainText(/\d{1,2}:\d{2}에 10% 남음/); await expect(claudeRow).not.toContainText(/(?<!에 )\b10%/); await expect(claudeRow.locator('.quota-battery')).toHaveCount(0);
  await openOwnedDetails(page, '필터 및 정렬');
  await page.getByLabel('남은 한도 필터', { exact: true }).selectOption('all'); await page.getByLabel('계정 정렬', { exact: true }).selectOption('weekly');
  const rows = await page.locator('tbody tr').all(); assert.equal(await rows.at(-1).getAttribute('aria-label'), 'Claude Cache Claude');
  await page.getByRole('button', { name: 'Claude Cache Claude 설정', exact: true }).click(); await expect(page.getByRole('dialog').getByRole('progressbar')).toHaveCount(0);
  await expect(page.getByRole('dialog')).toContainText(/에 확인한 값: .*10%/); await page.getByRole('button', { name: '닫기', exact: true }).click();
  assert.deepEqual((await current(claude.id)).usage.windows, cache);
  await claudeReports(claude, true); await expect(claudeRow).toContainText('10%');
  await app.close(); app = null;
  const rootsFile = join(root, '.swapdesk/profile-roots.json'), roots = JSON.parse(readFileSync(rootsFile, 'utf8'));
  const savedRoot = roots.roots[claude.id]; assert.match(savedRoot.volume, /^[a-f0-9-]{36}$/);
  const { volume, ...legacyRoot } = savedRoot;
  roots.roots[claude.id] = { ...legacyRoot, dev: String(BigInt(statSync(claude.directory).dev) + 1n) };
  writeFileSync(rootsFile, JSON.stringify(roots) + '\n');
  // Convert only this owned fixture's publication chain into the pre-reboot format.
  const recordsDirectory = join(root, '.swapdesk/.swapdesk-publications');
  const registryReceipts = readdirSync(recordsDirectory).filter(name => name.endsWith('.json')).map(name => {
    const path = join(recordsDirectory, name); return { path, receipt: JSON.parse(readFileSync(path, 'utf8')) };
  }).filter(record => record.receipt.destination === 'profile-roots.json');
  const registryDigests = new Map([[String(statSync(rootsFile).ino), createHash('sha256').update(readFileSync(rootsFile)).digest('hex')]]);
  for (const { receipt } of registryReceipts) if (receipt.previous) {
    const retained = join(root, '.swapdesk', receipt.retained);
    registryDigests.set(String(statSync(retained).ino), createHash('sha256').update(readFileSync(retained)).digest('hex'));
  }
  for (const { path, receipt } of registryReceipts) {
    receipt.version = 1;
    for (const key of ['previous', 'incoming']) if (receipt[key]) {
      const saved = receipt[key]; assert.ok(registryDigests.has(saved.ino));
      receipt[key] = { dev: String(BigInt(saved.dev) + 1n), ino: saved.ino, digest: registryDigests.get(saved.ino) };
    }
    writeFileSync(path, JSON.stringify(receipt) + '\n');
  }
  const beforeReconnectSettings = readFileSync(join(claude.directory, 'settings.json'));
  await launch(); await expect.poll(async () => (await current(claude.id)).authError).toMatch(/계정 폴더가 변경/);
  assert.equal((await current(claude.id)).auth, 'connected'); assert.match((await current(claude.id)).authError, /계정 폴더가 변경/);
  await overview(); await page.getByRole('button', { name: 'Claude Cache Claude 설정', exact: true }).click();
  const reconnectDialog = page.getByRole('dialog');
  await openOwnedDetails(page, '계정 폴더 다시 연결');
  await reconnectDialog.getByRole('button', { name: '연결 폴더 검사', exact: true }).click();
  await expect(reconnectDialog.getByRole('button', { name: '확인한 폴더 다시 연결', exact: true })).toBeVisible();
  await reconnectDialog.getByRole('button', { name: '확인한 폴더 다시 연결', exact: true }).click();
  await expect.poll(async () => (await current(claude.id)).authError).toBeUndefined();
  const repairedRoot = JSON.parse(readFileSync(rootsFile, 'utf8')).roots[claude.id];
  assert.equal(repairedRoot.volume, volume); assert.equal('dev' in repairedRoot, false);
  assert.deepEqual(readFileSync(join(claude.directory, 'settings.json')), beforeReconnectSettings);
  await reconnectDialog.getByRole('button', { name: '닫기', exact: true }).click();
  const beforeReconnectRestartUsage = (await current(claude.id)).usage.updatedAt;
  await app.close(); app = null; await launch();
  await expect.poll(async () => (await current(claude.id)).usage.updatedAt).toBeGreaterThan(beforeReconnectRestartUsage);
  // The new value is shown just before its check ends, and another one is refused until then.
  await expect.poll(async () => (await snapshot()).refreshingAccountIds).not.toContain(claude.id);
  assert.equal((await current(claude.id)).authError, undefined); assert.equal((await current(claude.id)).auth, 'connected');
  cache = (await current(claude.id)).usage.windows;
  await claudeReports(claude, false); await invoke({ type: 'devices.configure', enabled: true, name: 'Owned Mac', address: '127.0.0.1', port: await freePort() });
  assert.deepEqual((await snapshot()).devices.devices.find(d => d.local).data.accounts.find(a => a.id === claude.id).windows, []);
  await invoke({ type: 'devices.configure', enabled: false, name: 'Owned Mac', address: '127.0.0.1', port: (await snapshot()).devices.port });
  const devicesFile = join(root, '.swapdesk/devices.json'), goodDevices = readFileSync(devicesFile), deviceId = (await snapshot()).devices.id;
  await app.close(); app = null;
  const corrupt = '{"version":999,"ownedFixture":"preserve-original"}'; writeFileSync(devicesFile, corrupt, { mode: 0o600 });
  await launch(); await expect.poll(async () => (await snapshot()).devices.configStatus).toBe('invalid');
  assert.deepEqual((await current(claude.id)).usage.windows, cache);
  await settingsPage(); await page.locator('.device-settings summary').click();
  await expect(page.getByRole('button', { name: '기기 설정 저장', exact: true })).toBeDisabled(); await expect(page.getByLabel('이 기기 이름', { exact: true })).toBeDisabled();
  const notice = page.locator('#device-config-status'); await expect(notice).toContainText(/백업.*복원.*다시 시작/);
  assert.match(await rejected({ type: 'devices.configure', enabled: false, name: 'Do not overwrite', address: '', port: 48171 }), /기기 설정 파일/);
  assert.equal(readFileSync(devicesFile, 'utf8'), corrupt);
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(980, 740));
  for (const mode of ['dark', 'light']) {
    await invoke({ type: 'appearance.update', appearance: { mode, density: 'comfortable', reduceMotion: false } });
    await notice.scrollIntoViewIfNeeded(); await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ animations: 'disabled', path: join(output, `device-recovery-${mode}.png`) });
  }
  await notice.evaluate(element => element.closest('details').querySelector('summary').focus()); await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(() => document.activeElement?.hasAttribute('disabled')), false);
  await overview(); await expect(page.getByRole('row', { name: 'Codex Source Codex', exact: true })).toBeVisible();
  await app.close(); app = null; assert.equal(readFileSync(devicesFile, 'utf8'), corrupt);
  writeFileSync(devicesFile, goodDevices); await launch(); assert.equal((await snapshot()).devices.id, deviceId); assert.equal((await snapshot()).devices.configStatus, 'ready');
  await settingsPage(); await page.locator('.device-settings summary').click(); await expect(page.getByRole('button', { name: '기기 설정 저장', exact: true })).toBeDisabled(); await page.getByLabel('이 기기 이름', { exact: true }).fill('Restored device'); await expect(page.getByRole('button', { name: '기기 설정 저장', exact: true })).toBeEnabled();
  assert.deepEqual(errors, []);
  const result = { profileVolumeReconnectAndRestart: true, codexAgentLimitsCopiedAndPreserved: true, codexReadCapabilityIndependent: true, codexProviderPeriodsVisible: true, unsupportedInteractiveStillBlocked: true, compactActions: { availableGeometry, blockedGeometry, blockedInlineGeometry, minimumInlineGeometry, autoInlineGeometry, reasonLength: unavailableReason.length, hoverAndFocus: true, escapeDismissal: true, tooltipBounds, minimumWindow: { width: 980, height: 700, modes: ['dark', 'light'] } }, invalidIpcPreservedState: true, malformedUsageRestarted: true, draftPreservedAndCleared: true, shellEditPreserved: true, claudeProjectionAndCacheRestarted: true, devicesOriginalPreservedAndRestored: true, providerCopyReadback: true, rendererErrors: errors, ownedHomeRemovedInFinally: true, realProviderRequests: 0 };
  writeFileSync(join(output, 'summary.json'), JSON.stringify(result, null, 2) + '\n');
  console.log('PASS: IPC, error recovery, same-ID draft transfer, shell edits, Claude display policy, provider copy, corrupt devices preservation and restart. Owned fixture home; real provider requests 0.');
} catch (error) {
  failure = error; await captureOwnedUIFailure({ app, page, root, output, error, rendererErrors: errors });
  if (page && !page.isClosed()) await page.screenshot({ animations: 'disabled', path: join(output, 'failure.png') });
  throw error;
} finally { await cleanupOwnedResources([() => app?.close()], () => rmSync(root, { recursive: true, force: true }), failure); }
