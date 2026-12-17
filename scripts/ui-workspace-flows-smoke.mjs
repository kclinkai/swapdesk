import { _electron as electron, expect } from '@playwright/test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync, realpathSync, statSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ownedUIEnvironment, observeOwnedCommands, restartOwnedSession, captureOwnedUIFailure, previewOwnedSwitch } from './owned-ui-harness.mjs';
import { installOwnedClipboard, cleanupOwnedResources } from './owned-clipboard.mjs';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'swapdesk-workspace-flows-'))), output = resolve('artifacts/ui/workspace-flows');
const fixture = resolve('tests/fixtures/fake-cli.mjs'), project = join(root, 'Readable Project');
mkdirSync(output, { recursive: true }); mkdirSync(project);
let app, page, failure; const errors = [];
const invoke = command => page.evaluate(command => window.relay.invoke(command), command);
const snapshot = () => invoke({ type: 'snapshot' });
const settings = () => page.getByRole('button', { name: /^설정 v/ }).click();
const accountPage = () => page.locator('nav').getByRole('button', { name: /^계정 / }).click();
const sourceCard = () => page.locator('.account-card').filter({ has: page.getByRole('heading', { name: 'First connected', exact: true }) });
async function submit(button, type) {
  const before = await app.evaluate(() => globalThis.__swapdeskOwnedCommands.length);
  const began = performance.now();
  await button.click();
  let receipt;
  await expect.poll(async () => {
    receipt = await app.evaluate((_, { before, type }) => globalThis.__swapdeskOwnedCommands.find(record =>
      record.sequence >= before && record.type === type), { before, type });
    return receipt?.settled;
  }, { timeout: 30000 }).toBe(true);
  console.log(`${type} settled (${receipt.status}) after ${Math.round(performance.now() - began)}ms`);
  return receipt;
}
async function started(name) {
  await page.getByRole('dialog').getByLabel('세션 이름', { exact: true }).fill(name);
  await page.getByRole('dialog').getByLabel('프로젝트 폴더', { exact: true }).fill(project);
  const receipt = await submit(page.getByRole('dialog').getByRole('button', { name: '세션 시작', exact: true }), 'session.start');
  assert.equal(receipt.status, 'fulfilled', receipt.message);
  await expect(page.locator('.xterm-helper-textarea:visible')).toBeAttached();
  await expect.poll(async () => (await snapshot()).sessions.find(session => session.name === name)?.state).toBe('idle');
  await page.locator('.xterm-helper-textarea:visible').focus(); await page.keyboard.type(`Completed owned ${name}`); await page.keyboard.press('Enter');
  await expect(page.locator('.xterm-rows:visible')).toContainText('OK · test reply');
  await expect.poll(async () => { const session = (await snapshot()).sessions.find(session => session.name === name); return session?.state === 'idle' && !!session.nativeId && session.codexBinding?.status === 'verified'; }).toBe(true);
  return (await snapshot()).sessions.find(session => session.name === name);
}
async function executePreview(region) {
  const receipt = await submit(region.getByRole('button', { name: '확인한 작업 전환 실행', exact: true }), 'session.switch.execute');
  const check = page.getByRole('dialog').getByRole('button', { name: '선택한 작업 전환 확인', exact: true });
  if (receipt.status === 'fulfilled') {
    await expect(check).toBeDisabled();
    await expect(page.getByRole('dialog').getByRole('checkbox', { checked: true })).toHaveCount(0);
  } else await expect(check).toBeEnabled();
  return receipt;
}
try {
  const env = ownedUIEnvironment(root);
  app = await electron.launch({ executablePath: process.env.SWAPDESK_APP, args: process.env.SWAPDESK_APP ? [] : [resolve('.')], env, timeout: 30000 });
  await installOwnedClipboard(app); await observeOwnedCommands(app);
  await app.evaluate(({ app }) => { app.setLoginItemSettings = () => {}; });
  page = await app.firstWindow(); page.setDefaultTimeout(15000); page.on('pageerror', error => { errors.push(error.message); console.error(error.stack); });
  await expect(page.getByRole('heading', { name: '대시보드.', exact: true })).toBeVisible();
  await invoke({ type: 'settings.update', settings: { claudePath: fixture, codexPath: fixture } });
  await accountPage(); await page.locator('header').getByRole('button', { name: '계정 추가', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Codex', exact: true }).click();
  await page.getByRole('dialog').getByLabel('계정 이름', { exact: true }).fill('First connected');
  await page.getByRole('dialog').getByRole('button', { name: '계정 등록', exact: true }).click();
  const onboarding = page.getByRole('region', { name: 'First connected 시작 안내', exact: true });
  await expect(onboarding).toBeVisible(); await onboarding.getByRole('button', { name: '로그인 시작', exact: true }).click();
  await expect.poll(async () => (await snapshot()).accounts.find(account => account.name === 'First connected')?.auth).toBe('connected');
  const source = (await snapshot()).accounts.find(account => account.name === 'First connected');
  const oldId = randomUUID(), oldJob = randomUUID();
  mkdirSync(join(source.directory, 'sessions'), { recursive: true }); mkdirSync(join(source.directory, '.swapdesk-conversation-jobs'), { recursive: true });
  const sourceRoot = statSync(source.directory);
  const initialJournal = join(source.directory, '.swapdesk-conversation-jobs', `${oldJob}.json`);
  writeFileSync(initialJournal, JSON.stringify({ version: 1, id: oldJob, provider: 'codex', nativeId: oldId, root: { requested: source.directory, path: realpathSync(source.directory), dev: String(sourceRoot.dev), ino: String(sourceRoot.ino) }, phase: 'prepared', transactions: [] }));
  writeFileSync(join(source.directory, 'sessions', `rollout-${oldId}.jsonl`), JSON.stringify({ type: 'session_meta', payload: { id: oldId, cwd: project, source: 'cli', originator: 'unrelated owned fixture', base_instructions: 'x'.repeat(9 * 1024 * 1024) } }) + '\n');
  await expect.poll(async () => (await snapshot()).active.codex).toBe(source.id);
  assert.equal((await snapshot()).active.codex, source.id, 'The first connected account becomes the missing default');
  assert.equal((await snapshot()).sessions.filter(session => session.kind === 'work').length, 0);
  writeFileSync(join(source.directory, '.fixture-usage-error'), 'owned fixture rate limit');
  await onboarding.getByRole('button', { name: '사용량 확인', exact: true }).click();
  await expect(onboarding.getByRole('status').filter({ hasText: /조회 실패/ })).toBeVisible();
  const launch = onboarding.getByRole('button', { name: '프로젝트 선택하고 작업 시작', exact: true });
  await expect(launch).toBeEnabled(); await launch.click();
  const first = await started('First work');
  const paste = await page.locator('.xterm-helper-textarea:visible').evaluate(async element => {
    const transfer = new DataTransfer(); transfer.setData('text/plain', 'x'.repeat(10_000));
    const started = performance.now();
    element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
    await window.relay.invoke({ type: 'snapshot' });
    return performance.now() - started;
  });
  assert.ok(paste < 2000, `10k paste blocked snapshot for ${paste}ms`);
  await page.keyboard.press('Control+u');
  console.log(`10k Electron paste + snapshot: ${paste.toFixed(1)}ms (owned fixture)`);
  assert.equal(existsSync(initialJournal), false);
  await page.getByRole('button', { name: '원본 대화 이어가기 명령 복사', exact: true }).click();
  await expect.poll(() => app.evaluate(({ clipboard }) => clipboard.readText())).toContain(first.nativeId);
  const knownSourceCommand = await app.evaluate(({ clipboard }) => clipboard.readText());
  assert.ok(knownSourceCommand.includes(`--swapdesk-source-account '${source.id}'`));
  assert.ok(knownSourceCommand.includes(`--swapdesk-account '${source.id}'`));
  assert.equal((await snapshot()).active.codex, source.id);
  assert.equal((await snapshot()).recentProjects[0].cwd, project);
  await accountPage(); await sourceCard().getByRole('button', { name: '새 세션', exact: true }).click();
  await expect(page.getByRole('dialog').getByLabel('프로젝트 폴더', { exact: true })).toHaveValue(project);
  await expect(page.getByRole('dialog').getByRole('heading', { name: '최근 프로젝트', exact: true })).toBeVisible();
  const second = await started('Second work');
  await page.getByLabel('작업 세션 검색', { exact: true }).fill('no such owned work');
  await expect(page.getByText('선택한 세션이 현재 필터에 포함되지 않습니다. 터미널은 선택한 작업에 유지됩니다.', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '선택한 작업 보기', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '선택한 작업 보기', exact: true }).click();
  await expect(page.getByLabel('작업 세션 검색', { exact: true })).toHaveValue('');
  // A stale settings draft survives navigation without overwriting independently changed fields.
  await settings();
  const general = page.locator('form.settings-panel').filter({ has: page.getByRole('heading', { name: 'CLI 연결', exact: true }) });
  const base = (await snapshot()).settings;
  const background = general.getByRole('checkbox', { name: '창을 닫아도 백그라운드에서 실행', exact: false });
  await background.setChecked(!base.closeToTray); await page.locator('nav').getByRole('button', { name: '대시보드', exact: true }).click();
  await invoke({ type: 'settings.update', settings: { accountBanner: !base.accountBanner }, expected: { accountBanner: base.accountBanner } });
  await settings(); await expect.poll(() => background.isChecked()).toBe(!base.closeToTray);
  await general.getByRole('button', { name: '설정 저장', exact: true }).click();
  await expect.poll(async () => (await snapshot()).settings.closeToTray).toBe(!base.closeToTray);
  assert.equal((await snapshot()).settings.accountBanner, !base.accountBanner);
  await general.getByLabel('Codex', { exact: true }).fill(join(root, 'unsaved-cli'));
  await invoke({ type: 'settings.update', settings: { codexPath: join(root, 'external-cli') }, expected: { codexPath: fixture } });
  await expect(general.getByRole('alert').filter({ hasText: /편집 중인 설정/ })).toBeVisible();
  await expect(general.getByRole('button', { name: '설정 저장', exact: true })).toBeDisabled();
  await expect(general.getByLabel('Codex', { exact: true })).toHaveValue(join(root, 'unsaved-cli'));
  await general.getByRole('button', { name: '편집 취소', exact: true }).click();
  await expect(general.getByLabel('Codex', { exact: true })).toHaveValue(join(root, 'external-cli'));
  await invoke({ type: 'settings.update', settings: { codexPath: fixture }, expected: { codexPath: join(root, 'external-cli') } });
  // Preview is explicit, and neither a blocked selection nor choosing a default silently transfers work.
  const target = await invoke({ type: 'account.add', provider: 'codex', name: 'Switch destination' });
  writeFileSync(join(target.directory, '.fixture-auth.json'), '{}'); await invoke({ type: 'account.refresh', id: target.id });
  await accountPage();
  const targetCard = page.locator('.account-card').filter({ has: page.getByRole('heading', { name: target.name, exact: true }) });
  const sharedAgent = join(source.directory, 'agents', 'review.md');
  writeFileSync(sharedAgent, 'shared agent'); mkdirSync(join(target.directory, 'agents'), { recursive: true });
  writeFileSync(join(target.directory, 'agents', 'review.md'), 'account agent');
  await targetCard.getByRole('button', { name: '새 세션', exact: true }).click();
  const blockedLaunch = page.getByRole('dialog');
  await blockedLaunch.getByLabel('세션 이름', { exact: true }).fill('Conflicted work');
  await blockedLaunch.getByLabel('프로젝트 폴더', { exact: true }).fill(project);
  await blockedLaunch.getByRole('button', { name: '세션 시작', exact: true }).click();
  await expect(blockedLaunch.getByRole('alert')).toContainText('공통 작업 파일의 내용이 다릅니다');
  assert.equal((await snapshot()).sessions.some(session => session.name === 'Conflicted work'), false);
  await blockedLaunch.getByRole('button', { name: '취소', exact: true }).click();
  await targetCard.getByRole('button', { name: `${target.name} 설정`, exact: true }).click();
  const fileChoice = page.getByRole('dialog');
  await fileChoice.getByRole('button', { name: '공통 파일 충돌 확인', exact: true }).click();
  await expect(fileChoice.getByRole('region', { name: '공통 파일 충돌', exact: true })).toContainText('agents/review.md');
  await fileChoice.getByRole('button', { name: '공통본 사용 및 원본 보존', exact: true }).click();
  await expect(fileChoice.getByText('확인된 공통 파일 충돌이 없습니다.', { exact: true })).toBeVisible();
  assert.equal(readFileSync(join(target.directory, 'agents/review.md'), 'utf8'), 'shared agent');
  assert.equal(readFileSync(join(target.directory, `.swapdesk-workspace-originals-${target.id}`, 'agents/review.md'), 'utf8'), 'account agent');
  await fileChoice.getByRole('button', { name: '닫기', exact: true }).first().click();
  await targetCard.getByRole('button', { name: '앱 세션 전환', exact: true }).click();
  const switchDialog = page.getByRole('dialog');
  await expect(switchDialog.getByRole('button', { name: '선택한 작업 전환 확인', exact: true })).toBeDisabled();
  assert.ok((await snapshot()).sessions.filter(session => [first.id, second.id].includes(session.id)).every(session => session.accountId === source.id));
  const preview = await previewOwnedSwitch(page); await expect(preview).toContainText('전환 가능');
  assert.ok((await snapshot()).sessions.filter(session => [first.id, second.id].includes(session.id)).every(session => session.accountId === source.id));
  assert.equal((await snapshot()).active.codex, source.id);
  await app.evaluate(({ app }, { directory, nativeId }) => {
    const require = process.getBuiltinModule('module').createRequire(process.getBuiltinModule('path').join(app.getAppPath(),'package.json'));
    const pty = require('node-pty').native, original = pty.fork;
    pty.fork = function(binary, args, env, ...options) {
      if (env?.includes(`CODEX_HOME=${directory}`) && args?.[0] === 'resume' && args[1] === nativeId) {
        pty.fork = original; globalThis.workspaceStartFailure = true;
        throw new Error('Owned second-work PTY start failure');
      }
      return original.call(this, binary, args, env, ...options);
    };
  }, { directory: target.directory, nativeId: second.nativeId });
  const execution = await executePreview(preview);
  if (execution.status === 'rejected') {
    assert.equal(execution.message, '작업 상태가 변경되었습니다. 전환 영향을 다시 확인하세요.');
    assert.equal((await snapshot()).switchOperations.length, 0);
    assert.ok((await snapshot()).sessions.filter(session=>[first.id,second.id].includes(session.id)).every(session=>session.accountId===source.id));
    const refreshed = await previewOwnedSwitch(page);
    const confirmed = await executePreview(refreshed);
    assert.equal(confirmed.status, 'fulfilled', confirmed.message);
  }
  await expect.poll(async () => (await snapshot()).switchOperations.at(-1)?.status).toBe('recovery-required');
  assert.equal(await app.evaluate(() => globalThis.workspaceStartFailure), true);
  const operation = (await snapshot()).switchOperations.at(-1);
  assert.equal(operation.entries.find(entry => entry.sessionId === first.id).phase, 'completed');
  assert.equal(operation.entries.find(entry => entry.sessionId === second.id).phase, 'recovery-required');
  assert.equal((await snapshot()).sessions.find(session => session.id === first.id).accountId, target.id);
  assert.equal((await snapshot()).sessions.find(session => session.id === second.id).accountId, target.id);
  for (const original of [first,second]) {
    const current=(await snapshot()).sessions.find(session=>session.id===original.id);
    assert.equal(current.nativeId,original.nativeId); assert.equal(current.transcript,original.transcript);
  }
  assert.equal((await snapshot()).active.codex, source.id);
  const targetStarts = readFileSync(join(target.directory, '.fixture-session-starts.jsonl'));
  await switchDialog.getByRole('button', { name: /^기존 계정으로 복구 · Second work · .+ · First connected$/ }).click();
  await expect.poll(async () => (await snapshot()).switchOperations.at(-1)?.status).toBe('complete');
  assert.equal((await snapshot()).switchOperations.at(-1).entries.find(entry => entry.sessionId === second.id).phase, 'source-restored');
  assert.deepEqual(readFileSync(join(target.directory, '.fixture-session-starts.jsonl')), targetStarts, 'Recovering the failed work must not restart the completed target');
  assert.equal((await snapshot()).active.codex, source.id);
  await switchDialog.getByRole('button', { name: '닫기', exact: true }).last().click();
  // Archived/removed metadata never removes the provider conversation.
  await invoke({ type: 'session.stop', id: second.id });
  await page.locator('nav').getByRole('button', { name: /작업 세션/ }).click();
  await page.locator('.session-list').getByRole('button').filter({ hasText: 'Second work' }).click();
  const transcript = (await snapshot()).sessions.find(session => session.id === second.id).transcript;
  const bytes = readFileSync(transcript);
  await page.getByRole('button', { name: '보관', exact: true }).click();
  await expect.poll(async () => !!(await snapshot()).sessions.find(session => session.id === second.id).archivedAt).toBe(true);
  await page.getByRole('button', { name: '보관함', exact: true }).click();
  await page.locator('.session-list').getByRole('button').filter({ hasText: 'Second work' }).click();
  await page.getByRole('button', { name: '보관 해제', exact: true }).click();
  await expect.poll(async () => !!(await snapshot()).sessions.find(session => session.id === second.id).archivedAt).toBe(false);
  await page.getByRole('button', { name: '작업', exact: true }).click();
  await page.locator('.session-list').getByRole('button').filter({ hasText: 'Second work' }).click();
  await page.getByRole('button', { name: '목록에서 제거', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: '확인', exact: true }).click();
  await expect.poll(async () => (await snapshot()).sessions.some(session => session.id === second.id)).toBe(false);
  assert.deepEqual(readFileSync(transcript), bytes); assert.ok(existsSync(project));
  await accountPage(); await sourceCard().getByRole('button', { name: '새 세션', exact: true }).click();
  const recentPath = project.replace(root, '~');
  const recent = page.getByRole('dialog').getByRole('listitem').filter({ hasText: recentPath });
  await recent.getByRole('button', { name: `목록에서 제거 · ${recentPath}`, exact: true }).press('Enter');
  await expect(recent).toHaveCount(0);
  const cwd = page.getByRole('dialog').getByLabel('프로젝트 폴더', { exact: true });
  await expect(cwd).toBeFocused();
  await expect(cwd).toHaveValue(project);
  await expect.poll(async () => (await snapshot()).recentProjects.length).toBe(0); assert.ok(existsSync(project));
  await page.getByRole('dialog').getByRole('button', { name: '취소', exact: true }).click();
  await app.close();
  const stateFile = join(root, '.swapdesk', 'state.json'), persistedBytes = readFileSync(stateFile), persisted = JSON.parse(persistedBytes.toString('utf8'));
  const savedWork = persisted.sessions.find(session => session.id === first.id), sharedRoot = realpathSync(join(root, '.swapdesk', 'workspaces', 'codex'));
  const rootIdentity = statSync(sharedRoot), interruptedId = randomUUID();
  mkdirSync(join(sharedRoot, '.swapdesk-conversation-jobs'), { recursive: true });
  const interrupted = join(sharedRoot, '.swapdesk-conversation-jobs', `${interruptedId}.json`);
  writeFileSync(interrupted, JSON.stringify({ version: 1, id: interruptedId, provider: 'codex', nativeId: savedWork.nativeId, root: { requested: sharedRoot, path: sharedRoot, dev: String(rootIdentity.dev), ino: String(rootIdentity.ino) }, phase: 'prepared', transactions: [] }));
  writeFileSync(stateFile, Buffer.concat([persistedBytes, Buffer.alloc(2 * 1024 * 1024, 32)]));
  app = await electron.launch({ executablePath: process.env.SWAPDESK_APP, args: process.env.SWAPDESK_APP ? [] : [resolve('.')], env, timeout: 30000 });
  await installOwnedClipboard(app); await observeOwnedCommands(app);
  await app.evaluate(({ app }) => { app.setLoginItemSettings = () => {}; });
  page = await app.firstWindow(); page.setDefaultTimeout(15000); page.on('pageerror', error => { errors.push(error.message); console.error(error.stack); });
  await expect(page.getByRole('heading', { name: '대시보드.', exact: true })).toBeVisible();
  await page.locator('nav').getByRole('button', { name: /작업 세션/ }).click();
  await page.locator('.session-list').getByRole('button').filter({ hasText: 'First work' }).click();
  await expect.poll(async () => ['success', 'error'].includes((await invoke({ type: 'accounts.refresh' })).results.find(result => result.accountId === savedWork.accountId)?.status)).toBe(true);
  assert.equal(existsSync(interrupted), true);
  await restartOwnedSession(app, page, first.id);
  await expect.poll(async () => (await snapshot()).sessions.find(session => session.id === first.id)?.state, { timeout: 12000 }).toBe('idle');
  assert.equal(existsSync(interrupted), false);
  assert.equal((await snapshot()).sessions.find(session => session.id === first.id).nativeId, first.nativeId);
  assert.equal((await snapshot()).storageCapacity.maxBytes, null);
  await page.screenshot({ path: join(output, 'recovered-conversation.png'), animations: 'disabled' });
  assert.deepEqual(errors, []);
  console.log('PASS: first registration→login→usage failure→project→work, shared transcript/native ID on account switch, explicit preview/default isolation, partial PTY-start recovery without completed-work replay, recent project reuse/removal, session filter owner, archive/restore/remove original preservation and field-wise settings draft/conflict/cancel. Owned fixture providers only.');
} catch (error) { failure = error; await captureOwnedUIFailure({ app, page, root, output, error, rendererErrors: errors }); throw error; }
finally { await cleanupOwnedResources([() => app?.close()], () => rmSync(root, { recursive: true, force: true }), failure); }
