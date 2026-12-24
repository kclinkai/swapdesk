import { _electron as electron, expect } from '@playwright/test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { ownedUIEnvironment, observeOwnedCommands, captureOwnedUIFailure, sendOwnedInput } from './owned-ui-harness.mjs';
import { installOwnedClipboard, cleanupOwnedResources } from './owned-clipboard.mjs';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'swapdesk-common-settings-ui-'))), output = 'artifacts/ui/common-cli-settings';
mkdirSync(output, { recursive: true }); mkdirSync(join(root, '.claude'));
writeFileSync(join(root, '.claude/settings.json'), '{"model":"original-default"}');
writeFileSync(join(root, '.claude.json'), '{"hasCompletedOnboarding":true,"lastOnboardingVersion":"2.1.292"}');
const fixture = resolve('tests/fixtures/fake-cli.mjs'), cli = join(root, 'settings-cli-fixture.mjs');
writeFileSync(cli, `#!${process.execPath}
import {spawnSync} from 'node:child_process';
import {readFileSync,appendFileSync,existsSync} from 'node:fs';
import {join} from 'node:path';
const args=process.argv.slice(2);
if(args.includes('--version')){console.log('2.1.292 (SwapDesk test-only CLI)');process.exit(0);}
const home=process.env.CLAUDE_CONFIG_DIR;
if(home&&!args.includes('--help')&&!args.includes('auth')){
 const file=join(home,'settings.json'),s=existsSync(file)?JSON.parse(readFileSync(file,'utf8')):{};
 appendFileSync(join(home,'.fixture-effective-settings.jsonl'),JSON.stringify({model:s.model,promptCacheTtl:s.promptCacheTtl,subagentPromptCacheTtl:s.subagentPromptCacheTtl})+'\\n');
}
if(args.includes('-p')){console.log('Test-only print invocation');process.exit(0);}
const settingsIndex=args.indexOf('--settings');
if(home&&settingsIndex>=0){
 const raw=args[settingsIndex+1],settings=JSON.parse(raw.trim().startsWith('{')?raw:readFileSync(raw,'utf8'));
 if(settings.statusLine?.command){
  const input={rate_limits:{five_hour:{used_percentage:20,resets_at:Date.parse('2030-03-10T06:30:00Z')/1000},seven_day:{used_percentage:100,resets_at:Date.parse('2030-03-10T07:30:00Z')/1000}}};
  const footer=spawnSync('/bin/sh',['-c',settings.statusLine.command],{input:JSON.stringify(input),env:process.env,encoding:'utf8'});
  if(footer.status!==0){process.stderr.write(footer.stderr);process.exit(2);}
  appendFileSync(join(home,'.fixture-statusline-output.txt'),footer.stdout);process.stdout.write(footer.stdout);
 }
}
const result=spawnSync(process.execPath,[${JSON.stringify(fixture)},...args],{env:process.env,stdio:'inherit'});process.exit(result.status??1);
`, { mode: 0o700 });
const env = ownedUIEnvironment(root, { TZ: 'Asia/Seoul', NO_COLOR: '1' });
let app, page, failure; const errors = [];
const invoke = command => page.evaluate(command => window.relay.invoke(command), command);
async function launch() {
  app = await electron.launch({ executablePath: process.env.SWAPDESK_APP, args: process.env.SWAPDESK_APP ? [] : [resolve('.')], env, timeout: 30000 });
  await installOwnedClipboard(app); await observeOwnedCommands(app);
  page = await app.firstWindow(); page.setDefaultTimeout(12000); page.on('pageerror', e => errors.push(e.message));
  await expect(page.getByRole('heading', { name: '대시보드.' })).toBeVisible();
}
function readWhenCreated(file) {
  try { return readFileSync(file, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
}
function config(account) {
  const text = readWhenCreated(join(account.directory, 'settings.json'));
  return text === undefined ? undefined : JSON.parse(text);
}
function effectiveSettings(account) {
  const text = readWhenCreated(join(account.directory, '.fixture-effective-settings.jsonl'));
  return text ? text.trimEnd().split('\n').map(line => JSON.parse(line)) : [];
}
try {
  await launch(); await invoke({ type: 'settings.update', settings: { claudePath: cli, codexPath: fixture } });
  const a = await invoke({ type: 'account.add', provider: 'claude', name: 'Common A' }), b = await invoke({ type: 'account.add', provider: 'claude', name: 'Common B' });
  await page.getByRole('button', { name: /^설정 v/ }).click();
  const panel = page.getByRole('region', { name: '공통 CLI 설정', exact: true });
  await expect(panel.getByLabel('CLI 설정 적용 범위')).toBeVisible();
  await panel.getByLabel('모델', { exact: true }).fill('sonnet');
  await panel.getByLabel('메인 대화 캐시 기간', { exact: true }).selectOption('5m');
  await panel.getByLabel('서브에이전트 캐시 기간', { exact: true }).selectOption('1h');
  await panel.getByRole('button', { name: '공통 설정 저장', exact: true }).click();
  const saved = panel.getByRole('status').filter({ hasText: '설정을 저장했습니다.' });
  await expect(saved).toBeVisible();
  assert.equal(config(a).subagentPromptCacheTtl, '1h');
  assert.equal(config(b).model, 'sonnet');
  await panel.getByLabel('CLI 설정 적용 범위').selectOption(a.id);
  await panel.getByLabel('모델', { exact: true }).fill('opus');
  await panel.getByLabel('메인 대화 캐시 기간', { exact: true }).selectOption('1h');
  await panel.getByLabel('서브에이전트 캐시 기간', { exact: true }).selectOption('5m');
  await panel.getByRole('button', { name: '계정 예외 저장', exact: true }).click();
  await expect(saved).toBeVisible();
  assert.equal(config(a).model, 'opus');
  assert.equal(config(b).model, 'sonnet');
  await expect(panel.getByText('계정별 예외 적용', { exact: true })).toBeVisible();
  const model = panel.getByLabel('모델', { exact: true });
  await model.fill('');
  await expect(model).toHaveAttribute('placeholder', '상속: sonnet');
  await panel.getByRole('button', { name: '편집 취소·최신 값 불러오기', exact: true }).click();
  await expect(model).toHaveValue('opus');
  await panel.screenshot({ path: join(output, 'settings.png') });
  await page.locator('nav').getByRole('button', { name: /^계정 \d+$/ }).click();
  await page.locator('header').getByRole('button', { name: '계정 추가', exact: true }).click();
  const adding = page.getByRole('dialog');
  await adding.getByRole('button', { name: 'Claude Code', exact: true }).click();
  await adding.getByLabel('계정 이름', { exact: true }).fill('Imported exceptions');
  await adding.getByLabel('초기 설정', { exact: true }).selectOption(a.id);
  await adding.getByRole('button', { name: '계정 추가', exact: true }).click();
  await expect(page.locator('.toast')).toContainText('공통값을 사용합니다: model, promptCacheTtl, subagentPromptCacheTtl');
  await page.screenshot({ path: join(output, 'imported.png') });
  const copied = (await invoke({ type: 'snapshot' })).accounts.find(item => item.name === 'Imported exceptions');
  const importedValues = { model: 'sonnet', promptCacheTtl: '5m', subagentPromptCacheTtl: '1h' };
  assert.deepEqual(config(copied), importedValues);
  const d = await invoke({ type: 'account.add', provider: 'claude', name: 'New inherits' }); assert.equal(config(d).subagentPromptCacheTtl, '1h');
  writeFileSync(join(a.directory, '.fixture-auth.json'), '{}'); await invoke({ type: 'account.refresh', id: a.id });
  const priorSessionReads = effectiveSettings(a).length;
  const session = await invoke({ type: 'session.start', id: a.id, cwd: root, name: 'Common settings work' });
  await expect.poll(() => effectiveSettings(a).slice(priorSessionReads)).toContainEqual({
    model: 'opus', promptCacheTtl: '1h', subagentPromptCacheTtl: '5m',
  });
  const footerFile = join(a.directory, '.fixture-statusline-output.txt');
  await expect.poll(() => readWhenCreated(footerFile) ?? '').toContain('2030-03-10 16:30');
  const footer = readFileSync(footerFile, 'utf8');
  assert.match(footer,/^5hr 80% left \(2030-03-10 15:30\), Weekly 0% left \(2030-03-10 16:30\)$/m);
  assert.match(footer,/Common A/);
  await invoke({ type: 'session.stop', id: session.id });
  writeFileSync(join(b.directory, '.fixture-auth.json'), '{}'); await invoke({ type: 'account.refresh', id: b.id });
  await invoke({ type: 'terminal.install', shell: 'zsh' }); await invoke({ type: 'terminal.select', id: b.id });
  const snapshot = await invoke({ type: 'snapshot' });
  const priorExternalReads = effectiveSettings(b).length;
  const external = spawnSync(join(snapshot.terminalIntegration.bin, 'claude'), ['-p', 'owned settings check'], { env, cwd: root, encoding: 'utf8', timeout: 20000 });
  assert.equal(external.status, 0, external.stderr);
  assert.deepEqual(effectiveSettings(b).slice(priorExternalReads).at(-1), importedValues);
  await app.close(); app = null;
  await launch(); await page.getByRole('button', { name: /^설정 v/ }).click();
  await expect(page.getByRole('region', { name: '공통 CLI 설정' }).getByLabel('모델', { exact: true })).toHaveValue('sonnet');
  const view = await invoke({ type: 'cliSettings.get' }); assert.equal(view.accounts.find(x => x.id === a.id).overrides.model, 'opus');
  assert.deepEqual(view.accounts.find(x => x.id === copied.id).overrides, {});
  assert.deepEqual(config(copied), importedValues);
  const resumed = page.getByRole('region', { name: '공통 CLI 설정' });
  const scope = resumed.getByLabel('CLI 설정 적용 범위');
  const subagentCache = resumed.getByLabel('서브에이전트 캐시 기간', { exact: true });
  await scope.selectOption(copied.id);
  await expect(resumed.getByLabel('메인 대화 캐시 기간', { exact: true })).toHaveValue('');
  await expect(subagentCache).toHaveValue('');
  await expect(resumed.getByRole('checkbox')).toHaveCount(0);
  await scope.selectOption('');
  await resumed.getByLabel('모델', { exact: true }).fill('opus');
  await resumed.getByRole('checkbox', { name: /입력한 항목을 모든 관리 계정에 적용/ }).check();
  const preview = resumed.getByRole('table');
  await expect(preview.locator('tbody')).toHaveCount(1);
  await expect(preview.locator('[scope="rowgroup"]')).toHaveText(a.name);
  await expect(preview.locator('[scope="row"]')).toHaveText(['모델', '메인 대화 캐시 기간', '서브에이전트 캐시 기간']);
  await expect(preview.locator('td')).toHaveText(['opus', 'opus', '1시간', '5분', '5분', '1시간']);
  await subagentCache.selectOption('');
  await expect(preview.locator('td')).toHaveText(['opus', 'opus', '1시간', '5분']);
  const save = resumed.getByRole('button', { name: '공통 설정 저장', exact: true });
  await expect(save).toHaveAccessibleDescription(/예외 2개 · 계정 1개/);
  await save.press('Enter');
  await expect(preview).toHaveCount(0);
  await expect(resumed.getByRole('status').filter({ hasText: '설정을 저장했습니다.' })).toBeFocused();
  const updated = await invoke({ type: 'cliSettings.get' });
  assert.deepEqual(updated.accounts.find(row => row.id === a.id).overrides, { subagentPromptCacheTtl: '5m' });
  assert.equal(config(a).promptCacheTtl, '5m');
  assert.equal(config(a).subagentPromptCacheTtl, '5m');
  await subagentCache.selectOption('1h');
  await resumed.getByRole('checkbox', { name: /입력한 항목을 모든 관리 계정에 적용/ }).check();
  await expect(save).toHaveAccessibleDescription(/예외 1개 · 계정 1개/);
  const profile = join(a.directory, 'settings.json'), original = readFileSync(profile);
  await page.locator('nav').getByRole('button', { name: '대시보드', exact: true }).click();
  // An exception cannot hold a deleted value, so this account has to be checked again.
  const { subagentPromptCacheTtl: _, ...deleted } = config(a);
  writeFileSync(profile, JSON.stringify(deleted));
  await page.getByRole('button', { name: /^설정 v/ }).click();
  await expect(save).toHaveAccessibleDescription(/다시 확인할 계정 1개는 해제 대상에서 제외/);
  writeFileSync(profile, original);
  await save.press('Enter');
  await expect(resumed.getByRole('status').filter({ hasText: '적용되지 않은 계정' })).toBeFocused();
  const partial = await invoke({ type: 'cliSettings.get' });
  assert.deepEqual(partial.accounts.find(row => row.id === a.id).overrides, { subagentPromptCacheTtl: '5m' });
  assert.equal(config(a).subagentPromptCacheTtl, '5m');
  assert.equal(config(b).subagentPromptCacheTtl, '1h');
  const work = async (account, request) => {
    const started = await invoke({ type: 'session.start', id: account.id, cwd: root, name: 'Edited settings' });
    const shows = text => expect.poll(async () => (await invoke({ type: 'session.buffer', id: started.id })).data).toContain(text);
    if (request) { await shows('TEST TERMINAL'); await sendOwnedInput(invoke, started.id, `${request}\r`); await shows('OK · test reply'); }
    await invoke({ type: 'session.stop', id: started.id });
  };
  const edit = (account, value) => writeFileSync(join(account.directory, 'settings.json'), JSON.stringify({ ...config(account), ...value }));
  await work(a); await work(b, 'work to reconnect');
  edit(a, { cleanupPeriodDays: 10, outputStyle: 'Explanatory' }); await work(a);
  edit(b, { cleanupPeriodDays: 20, outputStyle: 'Learning' });
  await page.locator('nav').getByRole('button', { name: /^작업 세션/ }).click();
  const ended = (await invoke({ type: 'snapshot' })).sessions.find(session => session.accountId === b.id && session.kind === 'work');
  await page.locator(`button[data-session-id="${ended.id}"]`).click();
  await page.getByRole('button', { name: '이어가기', exact: true }).click();
  const refused = page.locator('main').getByRole('alert').filter({ hasText: 'cleanupPeriodDays' });
  await refused.getByRole('button', { name: '설정에서 값 고르기', exact: true }).click();
  await expect(resumed.getByRole('group', { name: 'cleanupPeriodDays · settings.json', exact: true })).toBeVisible();
  await page.locator('nav').getByRole('button', { name: '대시보드', exact: true }).click();
  await page.locator('tr', { hasText: b.name }).getByRole('button', { name: /새 작업/ }).click();
  const stopped = page.getByRole('dialog', { name: '새 작업', exact: true });
  const project = join(root, 'typed project'); mkdirSync(project);
  const refusedStart = async () => {
    await stopped.getByLabel('작업 이름', { exact: true }).fill('Typed work'); await stopped.getByLabel('프로젝트 폴더', { exact: true }).fill(project);
    await stopped.getByRole('button', { name: '작업 시작', exact: true }).click();
    await expect(stopped.getByRole('alert')).toContainText('cleanupPeriodDays');
    await stopped.getByRole('button', { name: '설정에서 값 고르기', exact: true }).click();
  };
  await refusedStart();
  // A project chosen meanwhile opens as chosen, not as the window that was put aside.
  await page.getByRole('button', { name: '빠른 이동', exact: true }).click(); await page.getByRole('dialog').getByRole('combobox').fill('최근 프로젝트');
  await page.locator('[data-project]').first().click();
  await expect(stopped.getByLabel('프로젝트 폴더', { exact: true })).toHaveValue(root); await expect(stopped.getByLabel('작업 이름', { exact: true })).toHaveValue('');
  await stopped.getByRole('combobox', { name: '계정', exact: true }).selectOption(b.id);
  await refusedStart();
  // The window is only put aside, whether the user opens it again or finishes the choice.
  const entered = async () => {
    await expect(stopped.getByLabel('작업 이름', { exact: true })).toHaveValue('Typed work'); await expect(stopped.getByLabel('프로젝트 폴더', { exact: true })).toHaveValue(project);
    await expect(stopped.getByRole('combobox', { name: '계정', exact: true })).toHaveValue(b.id);
  };
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.locator('nav').getByRole('button', { name: /^작업 세션/ }).click(); await page.locator('header').getByRole('button', { name: '새 작업', exact: true }).click();
  await entered(); await stopped.getByRole('button', { name: '작업 시작', exact: true }).click();
  await stopped.getByRole('button', { name: '설정에서 값 고르기', exact: true }).click();
  const choice = name => resumed.getByRole('group', { name: `${name} · settings.json`, exact: true }), proceed = resumed.getByRole('button', { name: '선택한 내용으로 계속', exact: true });
  await expect(choice('cleanupPeriodDays').getByRole('radio')).toHaveCount(3);
  await choice('cleanupPeriodDays').getByRole('radio', { name: `${b.name} 계정의 값 20`, exact: true }).check();
  await expect(proceed).toBeDisabled();
  await scope.selectOption(a.id);
  await expect(resumed.getByText(/^현재 적용 값: /)).toContainText('모델 opus');
  await choice('outputStyle').getByRole('radio', { name: /^계정마다 지금 값 유지/ }).check();
  await proceed.click();
  await entered(); await page.screenshot({ path: join(output, 'returned-new-work.png'), animations: 'disabled' });
  await stopped.getByRole('button', { name: '취소', exact: true }).click();
  await expect(resumed.getByRole('status').filter({ hasText: '설정을 저장했습니다.' })).toBeVisible();
  await expect(choice('cleanupPeriodDays')).toHaveCount(0);
  await expect(resumed.getByText('이 계정에서만 유지하는 항목: outputStyle', { exact: true })).toBeVisible();
  await work(b); await work(a);
  assert.deepEqual([a, b].map(account => [config(account).cleanupPeriodDays, config(account).outputStyle]), [[20, 'Explanatory'], [20, 'Learning']]);
  await resumed.getByRole('button', { name: '공통 설정 다시 따르기', exact: true }).click();
  await expect(resumed.getByText(/이 계정에서만 유지하는 항목/)).toHaveCount(0);
  await work(b); assert.equal(config(b).outputStyle, 'Explanatory');
  // Opening the settings shares nothing, so a model changed in one file can still be kept for that account alone.
  await page.locator('nav').getByRole('button', { name: '대시보드', exact: true }).click();
  const others = config(b);
  edit(a, { model: 'haiku' });
  await page.getByRole('button', { name: /^설정 v/ }).click();
  await expect(resumed.getByText(/설정 파일에서 직접 바꾼 값\(model\)/)).toBeVisible();
  assert.deepEqual(config(b), others);
  await scope.selectOption(a.id);
  await page.screenshot({ path: join(output, 'edited-in-file.png'), animations: 'disabled' });
  await resumed.getByRole('button', { name: '이 계정의 현재값을 예외로 유지', exact: true }).click();
  await expect(resumed.getByRole('status').filter({ hasText: '설정을 저장했습니다.' })).toBeVisible();
  await work(a); await work(b);
  assert.deepEqual([config(a).model, config(b).model], ['haiku', others.model]);
  assert.equal(readFileSync(join(root, '.claude/settings.json'), 'utf8'), '{"model":"original-default"}'); assert.deepEqual(errors, []);
  console.log('PASS: common CLI settings UI save, explicit account exception, imported and new profile inheritance after restart, app PTY and managed terminal launcher cache settings while the app is running, settings edited in two accounts settled from the failed launch, and a model edited in one file kept for that account; provider requests 0, owned fixture only.');
} catch (error) { failure = error; await captureOwnedUIFailure({ app, page, root, output, error, rendererErrors: errors }); throw error; }
finally { await cleanupOwnedResources([() => app?.close()], () => rmSync(root, { recursive: true, force: true }), failure); }
