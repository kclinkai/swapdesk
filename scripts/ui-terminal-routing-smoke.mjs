import { _electron as electron, expect } from '@playwright/test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, renameSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { ownedUIEnvironment, observeOwnedCommands, clickOwnedCommand, captureOwnedUIFailure } from './owned-ui-harness.mjs';
import { installOwnedClipboard, cleanupOwnedResources } from './owned-clipboard.mjs';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'swapdesk-routing-ui-'))), directory = join(root, '.swapdesk');
const output = 'artifacts/ui/terminal-routing'; mkdirSync(output, { recursive: true });
const old = join(root, 'homebrew/bin/codex'), current = join(root, '.nvm/versions/node/v24.22.1/bin/codex');
const source = readFileSync(resolve('tests/fixtures/fake-cli.mjs'), 'utf8').replace('#!/usr/bin/env node', `#!${process.execPath}`);
const cli = (path, version) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, source.replace('2.1.354 (SwapDesk test CLI)', version), { mode: 0o700 }); };
cli(old, 'Old CLI'); cli(current, 'Updated CLI');
const env = ownedUIEnvironment(root, { PATH: `${dirname(old)}:${dirname(process.execPath)}:/usr/bin:/bin` });
const stateFile = join(directory, 'state.json'), state = JSON.parse(readFileSync(stateFile, 'utf8'));
Object.assign(state.settings, { claudePath: old, codexPath: old, sharedSkills: false, unifiedStatusline: false, accountBanner: false, closeToTray: false });
writeFileSync(stateFile, JSON.stringify(state));
let app, page, failure; const errors = [];
const invoke = command => page.evaluate(command => window.relay.invoke(command), command);
const snapshot = () => invoke({ type: 'snapshot' });
const config = () => JSON.parse(readFileSync(join(directory, 'terminal.json'), 'utf8'));
const route = () => readFileSync(join(directory, 'terminal-routing-codex'), 'utf8');
const settings = () => page.getByRole('button', { name: /^설정 v/ }).click();
async function launch() {
  app = await electron.launch({ executablePath: process.env.SWAPDESK_APP, args: process.env.SWAPDESK_APP ? [] : [resolve('.')], env, timeout: 30000 });
  await installOwnedClipboard(app); await observeOwnedCommands(app);
  page = await app.firstWindow(); page.setDefaultTimeout(15000); page.on('pageerror', error => errors.push(error.message));
  await expect(page.getByRole('heading', { name: '대시보드.' })).toBeVisible();
  await expect.poll(async () => (await snapshot()).cli.codex.available).toBe(true);
}
async function savePath(path) {
  await page.locator('form.settings-panel').getByLabel('Codex', { exact: true }).fill(path);
  const before = await app.evaluate(() => globalThis.__swapdeskOwnedCommands.length);
  await page.locator('form.settings-panel').filter({ has: page.getByRole('heading', { name: 'CLI 연결', exact: true }) }).getByRole('button', { name: '설정 저장', exact: true }).click();
  let result;
  await expect.poll(async () => {
    result = await app.evaluate((_, before) => globalThis.__swapdeskOwnedCommands.find(record => record.sequence >= before && record.type === 'settings.update'), before);
    return result?.settled;
  }).toBe(true);
  assert.equal(result.status, 'fulfilled', result.message);
}
const version = () => {
  const result = spawnSync(join(directory, 'bin/codex'), ['--version'], { cwd: root, env: { ...env, CODEX_HOME: join(root, '.codex'), PATH: `${join(directory, 'bin')}:${dirname(current)}:/usr/bin:/bin` }, encoding: 'utf8', timeout: 15000 });
  assert.equal(result.status, 0, result.stderr); return result.stdout.trim();
};
try {
  await launch();
  const accounts = {};
  for (const provider of ['claude', 'codex']) {
    const account = await invoke({ type: 'account.add', provider, name: `Routing ${provider}` });
    writeFileSync(join(account.directory, '.fixture-auth.json'), '{}');
    await invoke({ type: 'account.refresh', id: account.id });
    await invoke({ type: 'terminal.select', id: account.id });
    accounts[provider] = account;
  }
  await page.locator('header').getByRole('button', { name: '터미널 연동', exact: true }).click();
  const installed = await clickOwnedCommand(app, page.getByRole('button', { name: '터미널 연동 켜기', exact: true }), 'terminal.install', { waitForEnabled: false });
  assert.equal(installed.status, 'fulfilled', installed.message);
  await app.close(); app = undefined;
  assert.equal(route().split('\n')[0], 'native');
  await launch();
  await expect.poll(async () => (await snapshot()).terminalIntegration.routing).toBe('managed');
  await page.locator('header').getByRole('button', { name: '터미널 연동', exact: true }).click();
  await invoke({ type: 'terminal.native' });
  await page.getByRole('button', { name: '닫기', exact: true }).click(); await settings();
  const launcher = join(directory, 'bin/codex'), original = readFileSync(launcher), oldConfig = readFileSync(join(directory, 'terminal.json'));
  const edited = Buffer.concat([original, Buffer.from('# owned user edit\n')]);
  writeFileSync(launcher, edited);
  await savePath(current);
  await expect(page.locator('form.settings-panel').getByRole('alert')).toBeVisible();
  await expect(page.getByText('설정을 저장했습니다.', { exact: true })).toHaveCount(0);
  assert.deepEqual((await snapshot()).settingsApplication.pending, { codexPath: current });
  assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).settings.codexPath, current);
  assert.deepEqual(readFileSync(join(directory, 'terminal.json')), oldConfig);
  await page.screenshot({ animations: 'disabled', path: join(output, 'pending-path.png') });
  await app.close(); app = undefined; await launch(); await settings();
  // The saved alert and the first CLI result can precede init's automatic retry.
  // Keep the conflict in place until that operation has finished.
  await expect.poll(async () => (await snapshot()).updates.blockers).not.toContain('operations');
  await expect(page.locator('form.settings-panel').getByRole('alert')).toBeVisible();
  const pending = await snapshot();
  assert.deepEqual(pending.settingsApplication.pending, { codexPath: current });
  assert.deepEqual(pending.active, { claude: accounts.claude.id, codex: accounts.codex.id });
  assert.deepEqual(readFileSync(launcher), edited);
  assert.deepEqual(readFileSync(join(directory, 'terminal.json')), oldConfig);
  writeFileSync(launcher, original);
  const retry = page.getByRole('button', { name: '저장한 설정 다시 적용', exact: true });
  const retried = await clickOwnedCommand(app, retry, 'settings.update', { waitForEnabled: false });
  assert.equal(retried.status, 'fulfilled', retried.message);
  await expect(retry).toHaveCount(0);
  await expect.poll(async () => (await snapshot()).settingsApplication).toBe(undefined);
  const saved = JSON.parse(readFileSync(stateFile, 'utf8'));
  assert.equal(saved.settingsApplication, undefined); assert.equal(saved.settings.codexPath, current);
  assert.deepEqual(saved.active, pending.active);
  assert.equal(config().providers.codex, current); assert.equal(route(), `native\n${current}\n`);
  assert.equal(version(), 'Updated CLI');
  await page.locator('nav').getByRole('button', { name: '대시보드', exact: true }).click();
  await page.locator('header').getByRole('button', { name: '터미널 연동', exact: true }).click();
  const reapplied = await clickOwnedCommand(app, page.getByRole('button', { name: '연동 다시 적용', exact: true }), 'terminal.install');
  assert.equal(reapplied.status, 'fulfilled', reapplied.message);
  assert.equal((await snapshot()).terminalIntegration.routing, 'native'); assert.equal(route(), `native\n${current}\n`);
  assert.equal(config().providers.codex, current);
  await page.screenshot({ animations: 'disabled', path: join(output, 'reapplied-path.png') });
  await invoke({ type: 'terminal.native' }); await page.getByRole('button', { name: '닫기', exact: true }).click();
  await settings(); await savePath('');
  assert.equal(route(), `native\n${old}\nautomatic\n`); assert.equal(version(), 'Updated CLI');
  cli(current, 'Updated CLI 2'); assert.equal(version(), 'Updated CLI 2');
  await savePath(old); assert.equal(version(), 'Old CLI');
  for (const account of Object.values(accounts)) await invoke({ type: 'terminal.select', id: account.id });
  await page.locator('nav').getByRole('button', { name: '대시보드', exact: true }).click();
  const selection = (provider, device = false) => page.getByRole('button', { name: `${device ? 'Owned routing device ' : ''}${accounts[provider].name} ${provider === 'claude' ? 'Claude' : 'Codex'} · 터미널 기본 계정으로 선택`, exact: true });
  const applied = async (provider, selected, device = false) => {
    await expect(selection(provider, device)).toHaveText(selected ? '선택됨' : '터미널에 적용');
    await expect(selection(provider, device)).toHaveAttribute('aria-pressed', String(selected));
    await expect(selection(provider, device)).toBeEnabled();
  };
  await applied('claude', true); await applied('codex', true);
  const native = await clickOwnedCommand(app, page.locator('.topbar').getByRole('button', { name: '터미널 연동 끄기', exact: true }), 'terminal.native', { waitForEnabled: false });
  assert.equal(native.status, 'fulfilled', native.message);
  await applied('claude', false); await applied('codex', false);
  await page.screenshot({ animations: 'disabled', path: join(output, 'dashboard-native-routing.png') });
  const selectedCodex = await clickOwnedCommand(app, selection('codex'), 'terminal.select');
  assert.equal(selectedCodex.status, 'fulfilled', selectedCodex.message);
  await applied('claude', false); await applied('codex', true);
  assert.deepEqual((await snapshot()).terminalIntegration.routingByProvider, { claude: 'native', codex: 'managed' });
  const port = await new Promise((resolvePort, reject) => {
    const server = createServer(); server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(error => error ? reject(error) : resolvePort(port)); });
  });
  await invoke({ type: 'devices.configure', enabled: true, name: 'Owned routing device', address: '127.0.0.1', port });
  await page.getByRole('button', { name: '전체 기기', exact: true }).click();
  await applied('claude', false, true); await applied('codex', true, true);
  await page.screenshot({ animations: 'disabled', path: join(output, 'dashboard-device-mixed-routing.png') });
  await app.close(); app = undefined; await launch();
  await applied('claude', false); await applied('codex', true);
  assert.deepEqual((await snapshot()).active, { claude: accounts.claude.id, codex: accounts.codex.id });
  assert.deepEqual((await snapshot()).terminalIntegration.routingByProvider, { claude: 'native', codex: 'managed' });
  await page.getByRole('button', { name: '전체 기기', exact: true }).click();
  await applied('claude', false, true); await applied('codex', true, true);
  const selectedClaude = await clickOwnedCommand(app, selection('claude', true), 'terminal.select');
  assert.equal(selectedClaude.status, 'fulfilled', selectedClaude.message);
  await applied('claude', true, true); await applied('codex', true, true);
  assert.deepEqual((await snapshot()).terminalIntegration.routingByProvider, { claude: 'managed', codex: 'managed' });
  await page.screenshot({ animations: 'disabled', path: join(output, 'dashboard-device-applied-routing.png') });
  const damaged = join(directory, 'terminal-routing-claude'), repair = page.getByRole('button', { name: '터미널 연동 복구', exact: true });
  const recoveryRequired = async () => !!(await snapshot()).terminalIntegration.recoveryRequired;
  writeFileSync(damaged, 'damaged');
  await expect.poll(recoveryRequired).toBe(true);
  await repair.click();
  const cause = page.locator('.terminal-recovery').getByRole('alert');
  await expect(cause).toContainText('~/.swapdesk/terminal-routing-claude');
  await page.screenshot({ animations: 'disabled', path: join(output, 'unreadable-route.png') });
  renameSync(damaged, `${damaged}.moved`);
  await expect.poll(recoveryRequired).toBe(false);
  await expect(cause).toHaveCount(0);
  await page.getByRole('button', { name: '닫기', exact: true }).click();
  await expect(repair).toHaveCount(0);
  await applied('claude', false, true); await applied('codex', true, true);
  const reselected = await clickOwnedCommand(app, selection('claude', true), 'terminal.select');
  assert.equal(reselected.status, 'fulfilled', reselected.message);
  await applied('claude', true, true);
  assert.deepEqual(errors, []);
  console.log('PASS: ordinary app restart restores managed routing while explicit native persists; local and device dashboards show native selections as not applied, reselect only the chosen provider and preserve mixed routing across restart; an unreadable route names its file and can be reselected after it is moved; CLI path failure remains visible and pending after restart; retry and terminal reapply persist the new path; automatic native routing follows terminal updates; explicit paths stay pinned. Fixture CLI only; provider turns 0.');
} catch (error) {
  failure = error; await captureOwnedUIFailure({ app, page, root, output, error, rendererErrors: errors }); throw error;
} finally {
  await cleanupOwnedResources([() => app?.close()], () => rmSync(root, { recursive: true, force: true }), failure);
}
