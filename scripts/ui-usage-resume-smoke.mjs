import { ownedUIEnvironment, observeOwnedCommands, captureOwnedUIFailure, openOwnedDetails, previewOwnedSwitch } from './owned-ui-harness.mjs';
import { _electron as electron, expect } from '@playwright/test';
import { installOwnedClipboard, cleanupOwnedResources } from './owned-clipboard.mjs';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'swapdesk-usage-resume-ui-')));
const output = process.env.SWAPDESK_REVIEW_OUTPUT ?? 'artifacts/ui/usage-resume';
mkdirSync(join(output, 'ui'), { recursive: true });
const env = ownedUIEnvironment(root);
let app, page, failure; const errors = [];
const invoke = command => page.evaluate(command => window.relay.invoke(command), command);
const snapshot = () => invoke({ type: 'snapshot' });
const expected = s => { const { enabled, model, state, nextRunAt, lastRunAt, lastWindow } = s; return { enabled, model, state, nextRunAt, lastRunAt, lastWindow }; };
async function launch() {
  app = await electron.launch({ executablePath: process.env.SWAPDESK_APP, args: process.env.SWAPDESK_APP ? [] : [resolve('.')], env, timeout: 30000 });
  await installOwnedClipboard(app); await observeOwnedCommands(app);
  page = await app.firstWindow(); page.setDefaultTimeout(12000); page.on('pageerror', e => errors.push(e.message));
  await expect(page.getByRole('heading', { name: '대시보드.' })).toBeVisible();
}
const freePort = () => new Promise(resolve => { const server = createServer(); server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(() => resolve(port)); }); });
const current = async id => (await snapshot()).accounts.find(a => a.id === id);
async function accountPage() { const state = await snapshot(); await page.locator('nav').getByRole('button', { name: `계정 ${state.accounts.length}`, exact: true }).click(); }
const attempts = directory => existsSync(join(directory, '.fixture-kickoff-starts.jsonl')) ? readFileSync(join(directory, '.fixture-kickoff-starts.jsonl'), 'utf8').trim().split('\n').length : 0;
try {
  await launch();
  await invoke({ type: 'settings.update', settings: { claudePath: resolve('tests/fixtures/fake-cli.mjs'), codexPath: resolve('tests/fixtures/fake-cli.mjs') } });
  const a = await invoke({ type: 'account.add', provider: 'codex', name: 'Schedule' });
  writeFileSync(join(a.directory, '.fixture-auth.json'), '{}'); await invoke({ type: 'account.refresh', id: a.id });
  await invoke({ type: 'schedule.update', id: a.id, expected: expected((await current(a.id)).schedule), enabled: true });
  await accountPage(); await page.getByRole('button', { name: 'Schedule 설정', exact: true }).click();
  writeFileSync(join(a.directory, '.fixture-kickoff-error'), 'enabled');
  await page.getByRole('button', { name: '지금 한 번 개시', exact: true }).click();
  await expect.poll(async () => (await current(a.id)).schedule.state).toBe('uncertain');
  const stopped = (await current(a.id)).schedule;
  await page.getByRole('button', { name: '지금 한 번 개시', exact: true }).click();
  const retry = page.getByRole('dialog', { name: '개시 메시지를 다시 보낼까요?', exact: true });
  await expect(retry).toBeVisible();
  await retry.getByRole('button', { name: '취소', exact: true }).click();
  await expect(retry).toHaveCount(0);
  assert.equal(attempts(a.directory), 1);
  assert.deepEqual((await current(a.id)).schedule, stopped);
  await page.getByLabel('표시 이름', { exact: true }).fill('Renamed'); await page.getByRole('button', { name: '설정 저장', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0); assert.deepEqual((await current(a.id)).schedule, stopped); assert.equal(attempts(a.directory), 1);
  await page.getByRole('button', { name: 'Renamed 설정', exact: true }).click();
  await page.getByRole('checkbox', { name: '주간 자동 개시', exact: false }).check();
  await page.getByRole('button', { name: '설정 저장', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '자동 개시를 다시 켤까요?', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: 'Renamed', exact: true })).toBeVisible();
  assert.equal((await current(a.id)).schedule.enabled, false);
  await page.getByRole('button', { name: '예약 편집 취소', exact: true }).click(); await expect(page.getByRole('button', { name: '설정 저장', exact: true })).toBeDisabled(); await page.getByRole('button', { name: '취소', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.locator('nav').getByRole('button', { name: '자동 개시', exact: true }).click();
  await page.getByRole('switch', { name: 'Renamed 자동 개시', exact: true }).click();
  await expect(page.getByRole('dialog')).toBeVisible(); await page.getByRole('button', { name: '취소', exact: true }).click();
  assert.equal((await current(a.id)).schedule.enabled, false);
  await page.getByRole('switch', { name: 'Renamed 자동 개시', exact: true }).click(); await page.getByRole('dialog').getByRole('button', { name: '자동 개시 켜기', exact: true }).click();
  await expect.poll(async () => (await current(a.id)).schedule.enabled).toBe(true);
  await accountPage(); await page.getByRole('button', { name: 'Renamed 설정', exact: true }).click();
  await page.getByLabel('표시 이름', { exact: true }).fill('Must not partially save'); await page.getByLabel('개시 모델', { exact: true }).fill('gpt-6-sol');
  await invoke({ type: 'schedule.update', id: a.id, expected: expected((await current(a.id)).schedule), enabled: false });
  await page.getByRole('button', { name: '설정 저장', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(1); assert.equal((await current(a.id)).name, 'Renamed');
  await page.getByRole('button', { name: '예약 편집 취소', exact: true }).click();
  await page.getByLabel('표시 이름', { exact: true }).fill('Renamed'); await expect(page.getByRole('button', { name: '설정 저장', exact: true })).toBeDisabled(); await page.getByRole('button', { name: '취소', exact: true }).click(); await expect(page.getByRole('dialog')).toHaveCount(0);
  rmSync(join(a.directory, '.fixture-kickoff-error'));
  const future = Math.floor(Date.now() / 1000) + 3600;
  const rate = (usedPercent, duration, resetsAt = future) => ({ usedPercent, windowDurationMins: duration, resetsAt });
  const limitsFile = join(a.directory, '.fixture-rate-limits.json');
  writeFileSync(limitsFile, JSON.stringify({ review: { primary: rate(97, 300), secondary: rate(98, 10080) }, codex: { primary: rate(100, 300, null), secondary: rate(0, 10080, future - 7200) } }));
  await invoke({ type: 'account.refresh', id: a.id });
  await invoke({ type: 'schedule.update', id: a.id, expected: expected((await current(a.id)).schedule), enabled: true });
  assert.equal((await current(a.id)).schedule.state, 'waiting');
  await page.getByRole('button', { name: 'Renamed 설정', exact: true }).click(); await page.getByRole('button', { name: '지금 한 번 개시', exact: true }).click();
  await expect(page.getByRole('button', { name: '지금 한 번 개시', exact: true })).toBeEnabled();
  await expect(page.getByRole('alert')).toContainText('리셋');
  assert.equal(attempts(a.directory), 1); assert.equal((await current(a.id)).schedule.state, 'waiting');
  await page.screenshot({ animations: 'disabled', path: join(output, 'ui/unknown-reset.png') });
  await page.getByRole('button', { name: '닫기', exact: true }).click();
  writeFileSync(limitsFile, JSON.stringify({ review: { primary: rate(97, 300), secondary: rate(98, 10080) }, codex: { primary: rate(12, 300), secondary: rate(34, 10080) } }));
  await invoke({ type: 'account.refresh', id: a.id }); assert.equal((await current(a.id)).schedule.state, 'scheduled');
  const card = page.locator('.account-card').filter({ has: page.getByRole('heading', { name: 'Renamed', exact: true }) });
  await expect(card.locator('.meters')).toContainText('88%'); await expect(card.locator('.meters')).toContainText('66%'); await expect(card.locator('.meters')).not.toContainText('3%');
  await invoke({ type: 'devices.configure', enabled: true, name: 'Owned Mac', address: '127.0.0.1', port: await freePort() });
  await page.locator('nav').getByRole('button', { name: '대시보드', exact: true }).click(); await page.getByRole('button', { name: '전체 기기', exact: true }).click();
  await expect(page.locator('.device-dashboard')).toContainText('88%'); await expect(page.locator('.device-dashboard')).toContainText('66%');
  await page.getByRole('tab', { name: '기기별 보기', exact: true }).click();
  await expect(page.getByRole('region', { name: '기기별 미선택 프로필', exact: true })).toContainText('88%');
  await invoke({ type: 'terminal.select', id: a.id });
  await expect(page.getByRole('region', { name: '기기별 사용 프로필', exact: true })).toContainText('66%');
  await page.screenshot({ animations: 'disabled', path: join(output, 'ui/basic-buckets.png') });
  const claude = await invoke({ type: 'account.add', provider: 'claude', name: 'Original' });
  writeFileSync(join(claude.directory, '.fixture-auth.json'), '{}'); await invoke({ type: 'account.refresh', id: claude.id });
  const id = randomUUID(), directory = join(claude.directory, 'projects', 'owned'); mkdirSync(directory, { recursive: true });
  const path = join(directory, `${id}.jsonl`), bytes = JSON.stringify({ type: 'user', sessionId: id, message: { role: 'user', content: 'synthetic original' } }) + '\n'; writeFileSync(path, bytes);
  await app.close(); app = null;
  const file = join(root, '.swapdesk/state.json'), saved = JSON.parse(readFileSync(file, 'utf8'));
  const session = { id: randomUUID(), kind: 'work', provider: 'claude', accountId: claude.id, name: 'Original conversation', cwd: root, nativeId: id, transcript: null, hasInput: true, state: 'stopped', startedAt: Date.now() };
  const unused = { ...session, id: randomUUID(), name: 'Unused work', nativeId: randomUUID(), hasInput: false, startedAt: session.startedAt + 1 };
  saved.sessions.push(session, unused); writeFileSync(file, JSON.stringify(saved));
  await launch();
  const reconnect = page.getByRole('button', { name: '이어가기', exact: true }), openWork = name => page.locator('.session-list button').filter({ has: page.getByText(name, { exact: true }) }).click();
  await expect(page.locator('.work-open strong')).toHaveText(session.name);
  await expect(page.locator('main').getByRole('button', { name: '이어가기', exact: true })).toHaveAttribute('title', new RegExp(`^${session.name} `));
  await page.locator('nav').getByRole('button', { name: '작업 세션', exact: true }).click(); await openWork(unused.name);
  const empty = page.locator('.terminal-panel > div:not([hidden])');
  await expect(empty).toContainText('이어갈 대화가 없습니다. 새 작업을 시작하세요.'); await expect(empty).not.toContainText('대화는 남아 있어'); await expect(reconnect).toBeDisabled();
  await page.screenshot({ animations: 'disabled', path: join(output, 'ui/unused-work.png') });
  await empty.getByRole('button', { name: '새 작업 시작', exact: true }).click();
  await expect(page.locator('#launch-cwd')).toHaveValue(unused.cwd); await expect(page.getByRole('dialog').getByRole('combobox', { name: '계정', exact: true })).toHaveValue(claude.id);
  // The app translates the reason before this window reads it. A refused folder is explained at its own field.
  for (const [language, start, reason] of [['en', 'Start work', 'Select an existing project folder.'], ['ko', '작업 시작', '존재하는 프로젝트 폴더를 선택하세요.']]) {
    await invoke({ type: 'settings.update', settings: { language } });
    const folder = page.locator('#launch-cwd'); await folder.fill(join(root, 'missing-' + language));
    await page.getByRole('dialog').getByRole('button', { name: start, exact: true }).click();
    await expect(folder).toHaveAccessibleDescription(reason); await expect(folder).toBeFocused(); await expect(page.locator('.modal-feedback')).toHaveCount(0);
  }
  await page.keyboard.press('Escape');
  await expect.poll(async () => {
    try { await invoke({ type: 'account.refresh', id: claude.id }); return true; }
    catch (error) {
      const message = String(error?.message ?? error).split('\n', 1)[0].replace(/^page\.evaluate: Error: /, '').replace(/^Error invoking remote method 'relay:command': Error: /, '');
      if (message !== '이 계정의 작업이 진행 중입니다. 잠시 기다려 주세요.') throw error;
      return false;
    }
  }).toBe(true);
  await page.locator('nav').getByRole('button', { name: '작업 세션', exact: true }).click();
  await openWork(session.name);
  await page.getByRole('button', { name: '이어가기', exact: true }).click();
  await expect.poll(async () => (await snapshot()).sessions.find(s => s.id === session.id).state).toBe('idle');
  const canonical = (await snapshot()).sessions.find(s => s.id === session.id).transcript;
  assert.equal(canonical, realpathSync(path)); assert.equal(readFileSync(canonical, 'utf8'), bytes);
  // The saved conversation already ends idle, so the state can be shown before the CLI has written its start.
  const startsFile = join(claude.directory, '.fixture-session-starts.jsonl'); await expect.poll(() => existsSync(startsFile)).toBe(true);
  const starts = readFileSync(startsFile, 'utf8'); assert.ok(JSON.parse(starts.trim()).args.includes(canonical));
  await invoke({ type: 'session.stop', id: session.id }); rmSync(path);
  await page.getByRole('button', { name: '이어가기', exact: true }).click(); await expect(page.locator('.terminal-panel:visible > div:not([hidden]) .terminal-error')).toContainText('원본 대화');
  assert.equal(readFileSync(startsFile, 'utf8'), starts);
  const missing = page.locator('.terminal-panel:visible > div:not([hidden])');
  for (const name of ['이전 대화 열기', '새 작업 시작']) { const box = await missing.getByRole('button', { name, exact: true }).boundingBox(); assert.ok(box.height >= 24 && box.width >= 24); }
  // The message names the window that finds another conversation, and its button opens it.
  await missing.getByRole('button', { name: '이전 대화 열기', exact: true }).click();
  await expect(page.getByRole('dialog').getByRole('heading', { name: '이전 대화 열기', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(980, 740));
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ animations: 'disabled', path: join(output, 'ui/claude-original-missing.png') });
  assert.deepEqual(errors, []);
  console.log('PASS: stale detail save, explicit uncertain activation, atomic conflict, unknown reset wait/recovery, basic bucket cards/device tabs, persisted Claude original and missing-original recovery. Owned fixture home only.');
} catch (error) {
  failure = error; await captureOwnedUIFailure({ app, page, root, output, error, rendererErrors: errors });
  if (page && !page.isClosed()) await page.screenshot({ animations: 'disabled', path: join(output, 'ui/failure.png') });
  throw error;
} finally { await cleanupOwnedResources([() => app?.close()], () => rmSync(root, { recursive: true, force: true }), failure); }
