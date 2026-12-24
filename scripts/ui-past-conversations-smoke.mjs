import { verifyDevelopmentBuild } from './release-inputs.mjs';
import { captureOwnedUIFailure, installOwnedNetwork, ownedUIEnvironment, sendOwnedInput } from './owned-ui-harness.mjs';
import { _electron as electron, expect } from '@playwright/test';
import { installOwnedClipboard, cleanupOwnedResources } from './owned-clipboard.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

if (!process.env.SWAPDESK_APP) verifyDevelopmentBuild();
const root = realpathSync(mkdtempSync(join(tmpdir(), 'swapdesk-past-conversations-ui-'))), output = 'artifacts/ui/past-conversations';
mkdirSync(output, { recursive: true });
const env = ownedUIEnvironment(root), fixture = resolve('tests/fixtures/fake-cli.mjs'), rendererErrors = [];
let app, page, failure;
const invoke = command => page.evaluate(command => window.relay.invoke(command), command);
const snapshot = () => invoke({ type: 'snapshot' });
const dialog = () => page.locator('dialog[open]');
const line = value => JSON.stringify(value) + '\n';
function save(directory, folder, name, daysAgo, ...lines) {
  mkdirSync(join(directory, folder), { recursive: true });
  const path = join(directory, folder, name), at = Date.now() / 1000 - daysAgo * 86400;
  writeFileSync(path, lines.map(line).join('')); utimesSync(path, at, at);
}
function claude(directory, cwd, request, daysAgo) {
  const sessionId = randomUUID(), base = { sessionId, cwd };
  save(directory, join('projects', cwd.replace(/[^a-zA-Z0-9-]/g, '-')), `${sessionId}.jsonl`, daysAgo,
    { ...base, type: 'user', rowSource: 'human', turnOrigin: { kind: 'human' }, message: { content: request } },
    { ...base, type: 'assistant', message: { content: [{ type: 'text', text: 'Done' }], stop_reason: 'end_turn' } });
  return sessionId;
}
function codex(directory, cwd, request, daysAgo) {
  const id = randomUUID();
  save(directory, 'sessions/2026/12/01', `rollout-2026-12-01T00-00-00-${id}.jsonl`, daysAgo,
    { type: 'session_meta', payload: { id, cwd, source: 'cli', originator: 'codex_cli_rs' } }, { type: 'event_msg', payload: { type: 'user_message', message: request } });
  return id;
}
async function find(text) {
  await dialog().getByRole('searchbox', { name: '이전 대화 검색' }).fill(text);
  const rows = dialog().locator('.past-conversation'); await expect(rows).toHaveCount(1); await expect(rows).toContainText(text);
  await rows.getByRole('button', { name: text }).click();
  return rows;
}

try {
  app = await electron.launch({ executablePath: process.env.SWAPDESK_APP, args: process.env.SWAPDESK_APP ? [] : [resolve('.')], env });
  await installOwnedClipboard(app); await installOwnedNetwork(app);
  page = await app.firstWindow(); page.setDefaultTimeout(12000); page.on('pageerror', error => rendererErrors.push(error.message));
  await expect(page.getByRole('heading', { name: '대시보드.' })).toBeVisible();
  await invoke({ type: 'settings.update', settings: { claudePath: fixture, codexPath: fixture } });
  const accounts = [];
  for (const [provider, name] of [['claude', '개인'], ['claude', '회사'], ['codex', '스튜디오']]) {
    const account = await invoke({ type: 'account.add', provider, name }); accounts.push(account);
    writeFileSync(join(account.directory, '.fixture-auth.json'), '{}'); await invoke({ type: 'account.refresh', id: account.id });
  }
  const project = join(root, 'shop'), moved = join(root, 'moved'); mkdirSync(project); mkdirSync(moved);

  // Work that is removed from the list keeps its conversation.
  const work = await invoke({ type: 'session.start', id: accounts[0].id, cwd: project, name: '새 작업' });
  await sendOwnedInput(invoke, work.id, 'Find the slow checkout step\r');
  await expect.poll(async () => (await snapshot()).sessions[0]?.transcript).toBeTruthy();
  await invoke({ type: 'session.stop', id: work.id }); await expect.poll(async () => (await snapshot()).sessions[0].state).toBe('stopped');
  const { transcript, nativeId } = (await snapshot()).sessions[0]; await invoke({ type: 'session.remove', id: work.id });
  const shared = transcript.slice(0, transcript.indexOf('/projects/'));
  // Claude also records the folder, which the test CLI leaves out.
  writeFileSync(transcript, readFileSync(transcript, 'utf8').trim().split('\n').map(row => line({ ...JSON.parse(row), cwd: project })).join(''));
  claude(shared, join(root, 'gone'), 'Write the invoice template', 40);
  for (let i = 0; i < 55; i++) claude(shared, project, `Tidy file ${i}`, 60 + i);
  const outside = codex(accounts[2].directory, project, 'Translate the old posts', 3);

  // An empty work list opens them directly, and closing returns to the same button.
  await page.keyboard.press('Meta+3');
  const fromList = page.locator('.session-list').getByRole('button', { name: '이전 대화 열기' });
  await fromList.press('Enter'); await expect(dialog()).toContainText('최근 대화 50개를 보여 줍니다.');
  await page.screenshot({ animations: 'disabled', path: `${output}/from-empty-list.png` });
  await page.keyboard.press('Escape'); await expect(dialog()).toHaveCount(0); await expect(fromList).toBeFocused();
  await page.screenshot({ animations: 'disabled', path: `${output}/empty-list.png` });

  await page.keyboard.press('Meta+n');
  await dialog().getByLabel('작업 이름').fill('결제 확인');
  await dialog().getByRole('button', { name: '이전 대화 열기' }).click();
  await expect(dialog()).toContainText('최근 대화 50개를 보여 줍니다.');
  await dialog().getByRole('button', { name: '더 보기' }).click(); await expect(dialog()).toContainText('대화 58개');
  // Wherever the chosen conversation is in the list, the next step is in view, also in the smallest window.
  const rows = dialog().locator('.past-conversation'), next = dialog().getByRole('button', { name: '새 작업으로 이어가기' });
  for (const [width, height] of [[1380, 940], [980, 700]]) {
    await app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setContentSize(...size), [width, height]);
    for (const index of [2, 28, 57]) { await rows.nth(index).locator('> button').click(); await expect(next).toBeInViewport({ ratio: 1 }); }
    await rows.nth(56).locator('> button').focus(); await page.keyboard.press('ArrowUp'); await page.keyboard.press('Enter');
    await expect(rows.nth(55).locator('> button')).toBeFocused(); await expect(next).toBeInViewport({ ratio: 1 });
    await page.keyboard.press('Enter'); await expect(next).toHaveCount(0);
  }
  await dialog().getByLabel('마지막으로 바뀐 때').selectOption('7'); await expect(dialog()).toContainText('대화 2개');
  await dialog().getByRole('button', { name: 'Codex', exact: true }).click(); await expect(dialog()).toContainText('대화 1개');
  await dialog().getByRole('button', { name: '전체', exact: true }).click();
  // While a year is being typed, the field holds a date of the first centuries.
  await dialog().getByLabel('마지막으로 바뀐 때').selectOption('custom');
  const from = dialog().getByLabel('시작일'), to = dialog().getByLabel('종료일');
  const type = async (field, year) => { await field.fill(''); await field.focus(); await page.keyboard.type(year); await page.keyboard.press('Tab'); await page.keyboard.type('1201'); };
  await type(from, '26'); await expect(from).toHaveValue('0026-12-01'); await expect(dialog()).toContainText('최근 대화 50개를 보여 줍니다.');
  await type(to, '202'); await expect(to).toHaveValue('0202-12-01'); await expect(dialog()).toContainText('조건에 맞는 대화가 없습니다.');
  await expect(dialog().getByRole('alert')).toHaveCount(0);
  // A year takes four digits, so the month follows without another key.
  await to.fill(''); await from.focus(); await to.focus(); await page.keyboard.type('20261201'); await expect(to).toHaveValue('2026-12-01');
  await from.fill(''); await to.fill(''); await dialog().getByLabel('마지막으로 바뀐 때').selectOption('all');
  // Closing returns to the new work that was being prepared.
  await page.keyboard.press('Escape'); await expect(dialog().getByLabel('작업 이름')).toHaveValue('결제 확인');
  await dialog().getByRole('button', { name: '이전 대화 열기' }).click();

  const unlinked = await find('Translate the old posts');
  await expect(unlinked).toContainText('앱 밖에서 시작한 Codex 대화에는'); await expect(unlinked.getByRole('button', { name: '새 작업으로 이어가기' })).toHaveCount(0);
  await unlinked.getByRole('button', { name: '대화 이어가기 명령 복사' }).click();
  await expect.poll(() => invoke({ type: 'clipboard.read' })).toContain(outside);
  await expect(unlinked.getByRole('button', { name: '대화 이어가기 명령 복사' })).toBeFocused();

  const lost = await find('Write the invoice template');
  await expect(lost.getByRole('alert')).toContainText('프로젝트 폴더를 찾지 못했습니다'); await expect(lost.getByRole('button', { name: '새 작업으로 이어가기' })).toBeDisabled();
  await app.evaluate(({ dialog }, path) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] }); }, moved);
  await lost.getByRole('button', { name: '선택' }).click(); await expect(lost.getByRole('button', { name: '새 작업으로 이어가기' })).toBeEnabled();
  // Reading the list keeps nothing.
  assert.doesNotMatch(readFileSync(join(root, '.swapdesk/state.json'), 'utf8'), /invoice template|old posts|Tidy file/);

  const removed = await find('Find the slow checkout step');
  await removed.getByLabel('계정').selectOption({ label: '회사' });
  await expect(removed).toContainText('지금까지의 대화 기록 전체가 회사 계정과 그 조직에 전달됩니다.');
  await page.screenshot({ animations: 'disabled', path: `${output}/selected.png` });
  await removed.getByRole('button', { name: '새 작업으로 이어가기' }).click();
  await expect(dialog()).toHaveCount(0); await expect(page.getByRole('heading', { name: '작업 세션.' })).toBeVisible();
  const [opened, ...others] = (await snapshot()).sessions;
  assert.deepEqual([opened.nativeId, opened.transcript, opened.accountId, opened.cwd, opened.name, others.length], [nativeId, transcript, accounts[1].id, project, 'Find the slow checkout step', 0]);
  await expect(page.locator('.terminal-panel:visible .xterm-rows')).toContainText('Conversation resumed.');

  await page.locator('.quick-trigger').click(); await dialog().getByRole('combobox').fill('이전 대화'); await page.keyboard.press('Enter');
  const linked = await find('Find the slow checkout step'); await expect(linked).toContainText('앱에 있는 작업');
  await linked.getByRole('button', { name: '작업 열기' }).click(); await expect(dialog()).toHaveCount(0);
  assert.deepEqual(rendererErrors, []);
  console.log('Past conversations UI scenario passed');
} catch (error) {
  failure = error;
  if (page) await captureOwnedUIFailure({ app, page, root, output, error, rendererErrors });
  throw error;
} finally {
  await cleanupOwnedResources([() => app?.close()], () => rmSync(root, { recursive: true, force: true }), failure);
}
