import { ownedUIEnvironment, observeOwnedCommands, captureOwnedUIFailure, openOwnedDetails, previewOwnedSwitch } from './owned-ui-harness.mjs';
import { _electron as electron, expect } from '@playwright/test';
import { spawn, execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync, statSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import assert from 'node:assert/strict';
import { installOwnedClipboard, assertOwnedClipboard, cleanupOwnedResources } from './owned-clipboard.mjs';

const output = resolve(process.env.SWAPDESK_TERMINAL_RECOVERY_UI_OUTPUT ?? 'artifacts/ui/terminal-recovery');
mkdirSync(output, { recursive: true });
const results = [];
async function crash(home, point = 'after-file-publication') {
  const argv = ['--import', 'tsx', resolve('tests/fixtures/terminal-transaction-child.ts'), home, resolve('dist-electron/native/terminal-files'), point, 'zsh', 'install'];
  return new Promise((accept, reject) => {
    const child = spawn(process.execPath, argv, { env: process.env, stdio: ['ignore', 'pipe', 'pipe'] }); let stdout = '', stderr = '', timedOut = false;
    child.stdout.on('data', bytes => { stdout += bytes; }); child.stderr.on('data', bytes => { stderr += bytes; });
    const timer = setTimeout(() => { if (child.exitCode === null && child.signalCode === null) { timedOut = true; child.kill('SIGTERM'); } }, 15000);
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', (exit, signal) => { clearTimeout(timer); if (timedOut) reject(new Error('Owned terminal fixture exceeded its deadline')); else accept({ argv: [process.execPath, ...argv], exit, signal, stdout, stderr }); });
  });
}
for (const scenario of ['restore-original', 'keep-current', 'unrecoverable', 'legacy-reboot', 'legacy-profile-reboot']) {
  const legacy = scenario === 'legacy-reboot' || scenario === 'legacy-profile-reboot';
  const action = legacy ? 'keep-current' : scenario;
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'swapdesk-recovery-ui-'))), rc = join(root, '.zshrc'), original = '# OWNED ORIGINAL\n';
  let app, page, failure, fixtureReceipt, rebootProfile; const errors = [];
  const env = ownedUIEnvironment(root);
  const invoke = command => page.evaluate(command => window.relay.invoke(command), command);
  const snapshot = () => invoke({ type: 'snapshot' });
  async function confirmedIntegration(recoveryRequired) {
    // Startup sync can invalidate an earlier read. While checking, installed is false and recoveryRequired is absent.
    let integration;
    await expect.poll(async () => {
      const state = await snapshot();
      integration = state.terminalIntegration;
      return { busy: state.updates.blockers.includes('operations'), checking: !!integration.checking, recoveryRequired: integration.recoveryRequired ?? false };
    }).toEqual({ busy: false, checking: false, recoveryRequired });
    return integration;
  }
  async function launch(recoveryRequired = true) {
    app = await electron.launch({ executablePath: process.env.SWAPDESK_APP, args: process.env.SWAPDESK_APP ? [] : [resolve('.')], env });
    await installOwnedClipboard(app); await observeOwnedCommands(app);
    await app.evaluate(({ app }) => { app.setLoginItemSettings = () => {}; });
    page = await app.firstWindow(); page.setDefaultTimeout(15000); page.on('pageerror', error => errors.push(error.message));
    await expect(page.getByRole('heading', { name: '대시보드.' })).toBeVisible();
    await confirmedIntegration(recoveryRequired);
    if (recoveryRequired) {
      const recovery = page.getByRole('button', { name: '터미널 연동 복구', exact: true });
      await expect(recovery).toBeInViewport(); await recovery.click();
      await expect(page.locator('.terminal-recovery').getByRole('button', { name: '복구 파일 검사', exact: true })).toBeEnabled();
    } else await page.locator('header').getByRole('button', { name: '터미널 연동', exact: true }).click();
  }
  try {
    mkdirSync(join(root, '.swapdesk'), { recursive: true });
    writeFileSync(rc, original, { mode: 0o600 }); chmodSync(rc, 0o640);
    const cli = resolve('tests/fixtures/fake-cli.mjs');
    if (scenario === 'legacy-profile-reboot') rebootProfile = JSON.parse(execFileSync(process.execPath, ['--import', 'tsx', resolve('tests/fixtures/profile-reboot-ui.ts'), root, '100'], { encoding: 'utf8' }));
    writeFileSync(join(root, '.swapdesk/state.json'), JSON.stringify({ version: 1, accounts: rebootProfile ? [rebootProfile] : [], sessions: [], active: rebootProfile ? { claude: rebootProfile.id } : {}, activities: [], settings: { automaticUpdateChecks: false, autoDownloadUpdates: false, claudePath: cli, codexPath: cli, sharedSkills: false, unifiedStatusline: false, accountBanner: false, closeToTray: false } }), { mode: 0o600 });
    fixtureReceipt = await crash(root, legacy ? 'committed' : 'after-file-publication'); assert.equal(fixtureReceipt.signal, 'SIGKILL', JSON.stringify(fixtureReceipt));
    const records = join(root, '.swapdesk/terminal-recovery/transactions'), id = readdirSync(records).find(name => name.endsWith('.intent.json')).slice(0, 36);
    const prepared = JSON.parse(readFileSync(join(records, id, 'prepared.json'), 'utf8')), candidate = JSON.parse(Buffer.from(prepared.candidateConfig.bytes, 'base64').toString('utf8'));
    if (legacy) execFileSync(process.execPath, ['--import', 'tsx', resolve('tests/fixtures/terminal-volume-fixture.ts'), join(root, '.swapdesk'), 'legacy', '100', 'conflict']);
    else { candidate.warning = 'Owned external config conflict'; writeFileSync(join(root, '.swapdesk/terminal.json'), JSON.stringify(candidate), { mode: 0o600 }); }
    const current = readFileSync(rc);
    if (action === 'unrecoverable') { rmSync(rc); mkdirSync(rc); }
    await launch(); const panel = page.locator('.terminal-recovery');
    if (scenario === 'restore-original') {
      await expect(page.getByRole('region', { name: '기본 CLI로 돌아가기', exact: true }).getByRole('button', { name: '기본 CLI로 돌아가기', exact: true })).toBeEnabled();
      await page.getByRole('region', { name: '기본 CLI로 돌아가기', exact: true }).getByRole('button', { name: '기본 CLI로 돌아가기', exact: true }).click();
      await expect.poll(async () => (await snapshot()).terminalIntegration.routing).toBe('native');
      await confirmedIntegration(true);
    }
    const inspected = await invoke({ type: 'terminal.recovery.inspect' }), record = inspected.transactions.find(value => value.id === id);
    assert.ok(record); const inspectedRc = record.files.find(value => value.path === rc);
    if (record.recoverable) await expect(panel.getByRole('button', { name: '현재 파일 유지', exact: true })).toBeInViewport();
    await page.screenshot({ animations: 'disabled', path: join(output, `${scenario}-entry.png`) });
    assert.ok(inspectedRc); await openOwnedDetails(page, '파일 위치·보존 원본·검사 상세'); await expect(panel.getByText(rc, { exact: true })).toBeVisible();
    const retainedBytes = readFileSync(inspectedRc.retained), originalRetained = statSync(inspectedRc.retained);
    const retainedMetadata = value => ({ dev: value.dev, ino: value.ino, mode: value.mode, uid: value.uid, gid: value.gid, nlink: value.nlink });
    const verifyRetained = () => { assert.deepEqual(readFileSync(inspectedRc.retained), retainedBytes); assert.deepEqual(retainedMetadata(statSync(inspectedRc.retained)), retainedMetadata(originalRetained)); };
    assert.equal(retainedBytes.toString('utf8'), original);
    writeFileSync(join(output, `${scenario}-inspection.json`), JSON.stringify(inspected, null, 2));
    const file = panel.locator('.detail-evidence').filter({ has: page.getByText(rc, { exact: true }) });
    await file.scrollIntoViewIfNeeded();
    await page.screenshot({ animations: 'disabled', path: join(output, `${scenario}-inspection.png`) });
    if (action === 'unrecoverable') {
      assert.equal(record.recoverable, false);
      await expect(panel.getByText('안전하게 자동 복구할 수 있는 선택이 없습니다.', { exact: false })).toBeVisible();
      await expect(panel.getByRole('button', { name: '선택한 복구 실행', exact: true })).toHaveCount(0);
      assert.equal(statSync(rc).isDirectory(), true); verifyRetained();
    } else {
      assert.equal(record.recoverable, true); assert.ok(record.choices.includes(action));
      await file.getByRole('button', { name: '현재 파일 경로 복사', exact: true }).click();
      assert.equal(await app.evaluate(({ clipboard }) => clipboard.readText()), rc);
      await file.getByRole('button', { name: '보존 파일 경로 복사', exact: true }).click();
      assert.equal(await app.evaluate(({ clipboard }) => clipboard.readText()), inspectedRc.retained);
      const choice = panel.getByRole('button', { name: action === 'restore-original' ? '보존 원본으로 복구' : '현재 파일 유지', exact: true });
      await choice.scrollIntoViewIfNeeded();
      await page.screenshot({ animations: 'disabled', path: join(output, `${scenario}-choices.png`) });
      await choice.click();
      await expect(panel.getByRole('group', { name: '복구 선택 확인' })).toBeVisible();
      await panel.getByRole('group', { name: '복구 선택 확인' }).scrollIntoViewIfNeeded();
      await page.screenshot({ animations: 'disabled', path: join(output, `${scenario}-confirmation.png`) });
      writeFileSync(rc, Buffer.concat([current, Buffer.from('# AFTER INSPECTION\n')])); const changed = readFileSync(rc);
      await panel.getByRole('button', { name: '선택한 복구 실행', exact: true }).click();
      await expect(panel.getByRole('alert')).toBeVisible(); assert.deepEqual(readFileSync(rc), changed); verifyRetained();
      await panel.getByRole('alert').scrollIntoViewIfNeeded();
      await page.screenshot({ animations: 'disabled', path: join(output, `${scenario}-changed-after-inspection.png`) });
      await panel.getByRole('button', { name: '복구 파일 검사', exact: true }).click();
      await panel.getByRole('button', { name: action === 'restore-original' ? '보존 원본으로 복구' : '현재 파일 유지', exact: true }).click();
      await panel.getByRole('button', { name: '선택한 복구 실행', exact: true }).click();
      await expect(panel.getByText('복구가 필요한 기록이 없습니다.', { exact: true })).toBeVisible();
      await expect(page.getByRole('button', { name: '터미널 연동 복구', exact: true })).toHaveCount(0);
      assert.deepEqual(readFileSync(rc), action === 'restore-original' ? Buffer.from(original) : changed);
      verifyRetained();
      if (action === 'restore-original') assert.equal(statSync(rc).mode & 0o777, 0o640);
      assert.equal((await confirmedIntegration(false)).installed, action === 'keep-current');
      await app.close(); app = null;
      if (rebootProfile) {
        const signedOut = { code: 1, stdout: JSON.stringify({ loggedIn: false, authMethod: 'none', email: null }) };
        writeFileSync(join(rebootProfile.directory, '.fixture-identity-sequence.json'), JSON.stringify([signedOut]), { mode: 0o600 });
      }
      await launch(false);
      assert.equal((await confirmedIntegration(false)).installed, action === 'keep-current');
      assert.deepEqual(readFileSync(rc), action === 'restore-original' ? Buffer.from(original) : changed);
      verifyRetained();
      assert.equal((await invoke({ type: 'terminal.recovery.inspect' })).transactions.length, 0);
      if (rebootProfile) {
        const requests = join(rebootProfile.directory, '.fixture-identity-requests.jsonl');
        await expect.poll(async () => {
          if (!existsSync(requests)) return false;
          return !(await snapshot()).refreshingAccountIds.includes(rebootProfile.id);
        }).toBe(true);
        const saved = JSON.parse(readFileSync(join(root, '.swapdesk/profile-roots.json'), 'utf8')).roots[rebootProfile.id];
        assert.match(saved.volume, /^[a-f0-9-]{36}$/); assert.equal('dev' in saved, false);
        const currentAccount = (await snapshot()).accounts.find(account => account.id === rebootProfile.id);
        assert.equal(currentAccount.auth, 'signed-out'); assert.equal(currentAccount.identity, null);
        assert.equal(currentAccount.authError, '로그인이 필요합니다.');
        assert.equal(existsSync(join(rebootProfile.directory, '.credentials.json')), false);
      }
    }
    assert.deepEqual(errors, []); await page.screenshot({ animations: 'disabled', path: join(output, `${scenario}.png`) });
    results.push({ scenario, action, status: 'pass', fixtureReceipt, clipboard: await assertOwnedClipboard(app), providerTurns: 0 });
  } catch (error) { failure = error; await captureOwnedUIFailure({ app, page, root, output, error, rendererErrors: errors }); results.push({ scenario, action, status: 'fail', error: error.message, fixtureReceipt }); if (page && !page.isClosed()) await page.screenshot({ path: join(output, `${scenario}-failure.png`) }); }
  finally {
    const child = app?.process(); let cleanupError;
    try { await cleanupOwnedResources([() => app?.close()], () => rmSync(root, { recursive: true, force: true }), failure); } catch (error) { cleanupError = error; }
    results.at(-1).cleanup = { rootRemoved: !existsSync(root), exit: child?.exitCode, signal: child?.signalCode, error: cleanupError?.message };
    writeFileSync(join(output, 'result.json'), JSON.stringify(results, null, 2)); if (cleanupError) throw cleanupError;
    assert.equal(existsSync(root), false);
  }
}
console.log(JSON.stringify(results, null, 2)); if (results.some(result => result.status !== 'pass')) process.exitCode = 1;
