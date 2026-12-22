import { _electron as electron, expect } from '@playwright/test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, renameSync, realpathSync, existsSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { load } from 'js-yaml';
import { developerSignatureVerified, githubUpdateConfigSchema, DEVELOPER_ID_REQUIREMENT } from '../electron/app-update-policy.ts';
import { join, resolve, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { ownedUIEnvironment, observeOwnedCommands, captureOwnedUIFailure } from './owned-ui-harness.mjs';
import { ownedUpdateApp } from './owned-update-app.mjs';
import { installOwnedClipboard, cleanupOwnedResources } from './owned-clipboard.mjs';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'swapdesk-app-updates-ui-'))), output = resolve('artifacts/ui/app-updates');
mkdirSync(output, { recursive: true });
const cli = resolve('tests/fixtures/fake-cli.mjs'), env = ownedUIEnvironment(root);
const statePath = join(root, '.swapdesk/state.json'), state = JSON.parse(readFileSync(statePath));
Object.assign(state.settings, { claudePath: cli, codexPath: cli, automaticUpdateChecks: false, autoDownloadUpdates: false });
writeFileSync(statePath, JSON.stringify(state));
let fixtureApp;
let updatePlan = { mode: 'current', finish: false };
const plan = patch => {
  updatePlan = { ...updatePlan, ...patch };
  // The updater polls this file from a separate process while the download is active.
  const next = join(root, 'update-plan.tmp');
  writeFileSync(next, JSON.stringify(updatePlan));
  renameSync(next, join(root, 'update-plan.json'));
};
plan({});
let app, page, failure; const errors = [];
const invoke = command => page.evaluate(command => window.relay.invoke(command), command);
const actions = () => existsSync(join(root, 'update-actions.jsonl')) ? readFileSync(join(root, 'update-actions.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line).action) : [];
async function launch() {
  app = await electron.launch({ executablePath: process.env.SWAPDESK_APP, args: process.env.SWAPDESK_APP ? [] : [fixtureApp], env, timeout: 30000 });
  await installOwnedClipboard(app); await observeOwnedCommands(app);
  page = await app.firstWindow(); page.setDefaultTimeout(12000); page.on('pageerror', error => errors.push(error.message));
  await expect(page.getByRole('heading', { name: '대시보드.' })).toBeVisible();
  await page.getByRole('button', { name: /^설정 v/ }).click();
}
try {
  fixtureApp = await ownedUpdateApp(root, 'tests/fixtures/app-updates-main.ts');
  await launch(); let panel = page.getByRole('region', { name: '앱 업데이트', exact: true });
  await expect(panel).toBeVisible();
  if (process.env.SWAPDESK_APP) {
    const appPath = dirname(dirname(dirname(process.env.SWAPDESK_APP))), configFile = join(appPath, 'Contents/Resources/app-update.yml');
    let expectedCapability = false;
    if (existsSync(configFile) && githubUpdateConfigSchema.safeParse(load(readFileSync(configFile, 'utf8'))).success) {
      const signature = spawnSync('/usr/bin/codesign', ['--display', '--verbose=4', appPath], { encoding: 'utf8' });
      expectedCapability = signature.status === 0 && developerSignatureVerified(signature.stdout + signature.stderr);
      if (expectedCapability) execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', '-R', DEVELOPER_ID_REQUIREMENT, appPath], { stdio: 'pipe' });
    }
    await expect.poll(async () => (await invoke({ type: 'snapshot' })).updates.enabled).toBe(expectedCapability);
    if (expectedCapability) await expect(panel.getByRole('button', { name: '업데이트 확인', exact: true })).toBeEnabled();
    else await expect(panel.getByRole('button', { name: '업데이트 확인', exact: true })).toBeDisabled();
    await panel.getByLabel('새 버전 자동 다운로드', { exact: false }).check();
    await expect.poll(() => JSON.parse(readFileSync(statePath)).settings.autoDownloadUpdates).toBe(true);
    await app.close(); app = null; await launch();
    panel = page.getByRole('region', { name: '앱 업데이트', exact: true });
    await expect(panel.getByLabel('새 버전 자동 다운로드', { exact: false })).toBeChecked();
    await panel.screenshot({ path: join(output, 'packaged-unconfigured.png') });
    assert.deepEqual(errors, []); console.log('PASS: actual packaged updater availability gate and preference persistence; no public feed or native installation attempted.');
  } else {
    const check = panel.getByRole('button', { name: '업데이트 확인', exact: true });
    await check.focus(); await page.keyboard.press('Enter');
    await expect(panel.getByText('최신 버전입니다.', { exact: false })).toBeVisible();
    plan({ mode: 'failure' }); await check.click();
    await expect(panel.getByRole('alert')).toContainText(/인터넷 연결.*net::ERR_INTERNET_DISCONNECTED/);
    plan({ mode: 'available' }); await check.click();
    await expect(panel.getByRole('button', { name: '업데이트 다운로드', exact: true })).toBeVisible();
    await panel.getByText('이번 버전의 변경 사항', { exact: true }).click();
    assert.equal(await page.evaluate(() => window.fixtureLeak), undefined);
    await panel.getByRole('button', { name: '업데이트 다운로드', exact: true }).click();
    await expect(panel.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '40');
    await panel.getByRole('button', { name: '다운로드 취소', exact: true }).click();
    await expect(panel.getByRole('progressbar')).toHaveCount(0); assert.equal(actions().filter(action => action === 'cancel').length, 1);
    plan({ downloadFailure: true }); await panel.getByRole('button', { name: '업데이트 다운로드', exact: true }).click();
    await expect(panel.getByRole('alert')).toContainText('저장 공간');
    plan({ downloadFailure: false, finish: true }); await panel.getByRole('button', { name: '업데이트 다운로드', exact: true }).click();
    await expect(panel.getByRole('button', { name: '재시작하여 업데이트', exact: true })).toBeEnabled();
    assert.equal(actions().includes('install'), false);
    await panel.getByRole('button', { name: '나중에', exact: true }).click();
    await expect(page.getByRole('heading', { name: '대시보드.' })).toBeVisible();
    await expect(page.getByRole('button', { name: '업데이트 준비됨', exact: true })).toHaveCount(0);
    assert.equal((await invoke({ type: 'snapshot' })).updates.status, 'ready');
    await page.getByRole('button', { name: /^설정 v/ }).click();
    const account = await invoke({ type: 'account.add', provider: 'claude', name: 'Owned update fixture' });
    writeFileSync(join(account.directory, '.fixture-auth.json'), '{}'); await invoke({ type: 'account.refresh', id: account.id });
    const session = await invoke({ type: 'session.start', id: account.id, cwd: root, name: 'Owned update work' });
    await page.getByRole('button', { name: /^설정 v/ }).click();
    await expect(panel.getByRole('button', { name: '재시작하여 업데이트', exact: true })).toBeDisabled();
    await expect(panel.getByText('앱에서 실행 중인 작업과 로그인을 끝낸 뒤 업데이트하세요.', { exact: false })).toBeVisible();
    await panel.getByRole('button', { name: 'Owned update work 작업 열기', exact: true }).click();
    await expect(page.locator('main')).toContainText('작업 세션');
    await page.getByRole('button', { name: /^설정 v/ }).click();
    await invoke({ type: 'session.stop', id: session.id });
    await expect(panel.getByRole('button', { name: '재시작하여 업데이트', exact: true })).toBeEnabled();
    await panel.getByLabel('새 버전 자동 확인', { exact: false }).check();
    await panel.getByLabel('새 버전 자동 다운로드', { exact: false }).check();
    await expect.poll(() => JSON.parse(readFileSync(statePath)).settings.autoDownloadUpdates).toBe(true);
    await panel.screenshot({ path: join(output, 'ready-dark.png') });
    await invoke({ type: 'appearance.update', appearance: { mode: 'light', density: 'compact', reduceMotion: true } });
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(980, 700));
    await panel.scrollIntoViewIfNeeded(); await panel.screenshot({ path: join(output, 'ready-light-compact.png') });
    assert.equal(await panel.evaluate(element => element.scrollWidth > element.clientWidth), false);
    assert.equal(actions().includes('install'), false);
    await app.close(); app = null;
    plan({ finish: false }); await launch(); panel = page.getByRole('region', { name: '앱 업데이트', exact: true });
    await expect(panel.getByLabel('새 버전 자동 다운로드', { exact: false })).toBeChecked();
    await expect(panel.getByRole('progressbar')).toBeVisible();
    plan({ finish: true }); await expect(panel.getByRole('button', { name: '재시작하여 업데이트', exact: true })).toBeEnabled();
    const authBefore = readFileSync(join(account.directory, '.fixture-auth.json'));
    await panel.getByRole('button', { name: '재시작하여 업데이트', exact: true }).click();
    await expect.poll(() => existsSync(join(root, 'update-install.json'))).toBe(true);
    const installed = JSON.parse(readFileSync(join(root, 'update-install.json')));
    assert.equal(installed.settings.autoDownloadUpdates, true); assert.ok(installed.sessions.every(state => state === 'stopped'));
    assert.deepEqual(readFileSync(join(account.directory, '.fixture-auth.json')), authBefore);
    await app.close().catch(() => {}); app = null;
    assert.deepEqual(errors, []); assert.equal(actions().filter(action => action === 'install').length, 1);
    console.log('PASS: real Electron updater IPC and renderer current/error/retry/progress/cancel/defer, active-session install refusal, persisted preferences after restart, explicit install after owned drain, provider bytes preserved, keyboard and light/dark minimum window; injected test-only transport, provider requests 0, native signed installation not exercised.');
  }
} catch (error) { failure = error; await captureOwnedUIFailure({ app, page, root, output, error, rendererErrors: errors }); throw error; }
finally { await cleanupOwnedResources([() => app?.close()], () => rmSync(root, { recursive: true, force: true }), failure); }
