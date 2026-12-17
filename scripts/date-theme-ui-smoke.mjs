import { verifyDevelopmentBuild } from './release-inputs.mjs';
import { installOwnedNetwork, ownedUIEnvironment, sendOwnedInput } from './owned-ui-harness.mjs';
import { _electron as electron, expect } from '@playwright/test';
import { installOwnedClipboard, cleanupOwnedResources } from './owned-clipboard.mjs';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const options = process.argv.slice(2);
if (options.length > 1 || options.some(option => !['--date-only', '--theme-only'].includes(option))) {
  throw new Error('Choose either --date-only or --theme-only, or omit both to run both checks.');
}
if (!process.env.SWAPDESK_APP) verifyDevelopmentBuild();
const completed = [];
const root = mkdtempSync(join(tmpdir(), 'swapdesk-date-theme-ui-'));
const fixture = resolve('tests/fixtures/fake-cli.mjs');
const env = ownedUIEnvironment(root, { TZ: 'America/Los_Angeles' });
mkdirSync('artifacts/ui/date-theme', { recursive: true });
let app, page, failure;
const invoke = command => page.evaluate(command => window.relay.invoke(command), command);
const snapshot = () => invoke({ type: 'snapshot' });
const launch = async () => {
  app = await electron.launch({ executablePath: process.env.SWAPDESK_APP, args: process.env.SWAPDESK_APP ? [] : [resolve('.')], env });
  await installOwnedClipboard(app); await installOwnedNetwork(app);
  page = await app.firstWindow(); page.setDefaultTimeout(12000);
  const cdp = await page.context().newCDPSession(page); await cdp.send('Emulation.setTimezoneOverride', { timezoneId: 'America/Los_Angeles' });
  await expect(page.getByRole('heading', { name: '대시보드.' })).toBeVisible();
};
async function themeCheck(kind) {
  const terminal = page.locator('.terminal-panel:visible > div:not([hidden]) .xterm'); await expect(terminal).toBeVisible();
  if (kind === 'work') {
    const session = (await snapshot()).sessions.at(-1);
    await sendOwnedInput(invoke, session.id, '/status\r'.repeat(80));
    await expect.poll(async () => (await invoke({ type: 'session.buffer', id: session.id })).data.split('LOCAL COMMAND COMPLETE').length).toBeGreaterThanOrEqual(81);
    await page.locator('.terminal-panel:visible > div:not([hidden]) .xterm-viewport').evaluate(element => { element.scrollTop = 0; });
    await expect.poll(() => page.locator('.terminal-panel:visible > div:not([hidden]) .xterm-rows').innerText()).toContain('LOCAL COMMAND COMPLETE');
  }
  const box = await page.locator('.terminal-panel:visible > div:not([hidden]) .xterm-screen').boundingBox();
  await page.mouse.move(box.x + 8, box.y + 8); await page.mouse.down(); await page.mouse.move(box.x + 120, box.y + 8, { steps: 8 }); await page.mouse.up();
  await expect(page.locator('.terminal-panel:visible > div:not([hidden]) .xterm-selection > div').first()).toBeVisible();
  const selected = await page.locator('.terminal-panel:visible > div:not([hidden]) .xterm-selection').evaluate(element => element.innerHTML);
  const scroll = await page.locator('.terminal-panel:visible > div:not([hidden]) .xterm-viewport').evaluate(element => element.scrollTop);
  await page.evaluate(() => { window.themeTerminal = Array.from(document.querySelectorAll('.xterm')).find(node => node.getClientRects().length > 0); window.themeTerminalText = Array.from(document.querySelectorAll('.xterm-rows')).find(node => node.getClientRects().length > 0)?.textContent; });
  const snapshotBefore = await snapshot(), session = snapshotBefore.sessions.at(-1), starts = join(snapshotBefore.accounts.find(a => a.id === session.accountId).directory, '.fixture-session-starts.jsonl');
  let startup;
  try { startup = readFileSync(starts, 'utf8'); } catch {}
  const theme = async () => page.locator('.terminal-panel:visible > div:not([hidden]) .xterm-viewport').evaluate(element => getComputedStyle(element).backgroundColor);
  const expectColor = async () => {
    const fill = await page.evaluate(() => { const node = document.createElement('span'); node.style.color = 'var(--dos-fill-0)'; document.body.append(node); const color = getComputedStyle(node).color; node.remove(); return color; });
    // Canvas is painted from the same role, converting OKLCH to RGB.
    const expected = await page.evaluate(fill => { const canvas=document.createElement('canvas'), context=canvas.getContext('2d'); context.fillStyle=fill; context.fillRect(0,0,1,1); const rgb=context.getImageData(0,0,1,1).data; return `rgb(${rgb[0]}, ${rgb[1]}, ${rgb[2]})`; }, fill);
    await expect.poll(theme).toBe(expected);
  };
  await invoke({ type: 'appearance.update', appearance: { mode: 'system', density: 'comfortable', reduceMotion: false } });
  await page.emulateMedia({ colorScheme: 'dark' }); await expectColor(); const dark = await theme();
  await page.emulateMedia({ colorScheme: 'light' }); await expectColor(); assert.notEqual(await theme(), dark);
  await page.screenshot({ animations: 'disabled', path: `artifacts/ui/date-theme/${kind}-system-light.png` });
  await page.emulateMedia({ colorScheme: 'dark' }); await expectColor(); assert.equal(await theme(), dark);
  for (const mode of ['light', 'dark']) {
    await invoke({ type: 'appearance.update', appearance: { mode, density: 'comfortable', reduceMotion: false } }); await expectColor(); const fixed = await theme();
    await page.emulateMedia({ colorScheme: mode === 'light' ? 'dark' : 'light' }); await expectColor(); assert.equal(await theme(), fixed);
  }
  assert.equal(await page.evaluate(() => window.themeTerminal === Array.from(document.querySelectorAll('.xterm')).find(node => node.getClientRects().length > 0)), true, 'theme must preserve the XTerm instance DOM');
  assert.equal(await page.evaluate(() => window.themeTerminalText === Array.from(document.querySelectorAll('.xterm-rows')).find(node => node.getClientRects().length > 0)?.textContent), true, 'theme must preserve the visible buffer');
  assert.equal(await page.locator('.terminal-panel:visible > div:not([hidden]) .xterm-viewport').evaluate(element => element.scrollTop), scroll);
  assert.equal(await page.locator('.terminal-panel:visible > div:not([hidden]) .xterm-selection').evaluate(element => element.innerHTML), selected);
  const after = (await snapshot()).sessions.find(s => s.id === session.id); assert.equal(after.nativeId, session.nativeId); assert.equal(after.accountId, session.accountId);
  if (startup !== undefined) assert.equal(readFileSync(starts, 'utf8'), startup, 'theme must not spawn another PTY');
}
try {
  await launch(); await invoke({ type: 'settings.update', settings: { claudePath: fixture, codexPath: fixture } });
  const codex = await invoke({ type: 'account.add', provider: 'codex', name: 'Renewal' });
  await page.getByRole('button', { name: '계정 1', exact: true }).click();
  if (options[0] !== '--theme-only') {
    const dialog = page.getByRole('dialog'), save = dialog.getByRole('button', { name: '설정 저장', exact: true });
    await page.getByRole('button', { name: 'Renewal 설정', exact: true }).click();
    await page.getByLabel('구독 갱신일 · 수동 기록').fill('2026-09-30');
    await save.click(); await expect(dialog).toHaveCount(0);
    // Reopening keeps the saved day; an unchanged form cannot be saved again.
    for (let i = 0; i < 2; i++) {
      await page.getByRole('button', { name: 'Renewal 설정', exact: true }).click();
      await expect(page.getByLabel('구독 갱신일 · 수동 기록')).toHaveValue('2026-09-30');
      await expect(save).toBeDisabled();
      await dialog.getByRole('button', { name: '닫기', exact: true }).click(); await expect(dialog).toHaveCount(0);
    }
    const timestamp = (await snapshot()).accounts.find(a => a.id === codex.id).renewalAt;
    assert.equal(await page.evaluate(timestamp => new Date(timestamp).getDate(), timestamp), 30);
    await app.close(); app = null; await launch(); await page.getByRole('button', { name: '계정 1', exact: true }).click();
    await page.getByRole('button', { name: 'Renewal 설정', exact: true }).click(); await expect(page.getByLabel('구독 갱신일 · 수동 기록')).toHaveValue('2026-09-30');
    await page.screenshot({ animations: 'disabled', path: 'artifacts/ui/date-theme/calendar-restart-la.png' }); await page.getByRole('button', { name: '닫기', exact: true }).click();
    completed.push('LA date save/reopen/restart');
  }
  if (options[0] !== '--date-only') {
    await page.locator('.account-card').getByRole('button', { name: '로그인 연결', exact: true }).click();
    await expect.poll(async () => (await snapshot()).accounts.find(a => a.id === codex.id).auth).toBe('connected');
    await expect(page.locator('.account-card')).toBeVisible();
    await page.locator('.account-card').getByRole('button', { name: '새 세션', exact: true }).click(); await page.getByLabel('프로젝트 폴더').fill(root);
    await page.getByRole('button', { name: '세션 시작', exact: true }).click(); await expect.poll(async () => (await snapshot()).sessions.at(-1).state).toBe('idle');
    await themeCheck('work');
    const work = (await snapshot()).sessions.at(-1); await invoke({ type: 'session.stop', id: work.id });
    const claude = await invoke({ type: 'account.add', provider: 'claude', name: 'Login' }); writeFileSync(join(claude.directory, '.fixture-login-mode'), 'pending');
    await page.locator('nav').getByRole('button', { name: '계정 2', exact: true }).click();
    await page.locator('.account-card').filter({ has: page.getByRole('heading', { name: 'Login', exact: true }) }).getByRole('button', { name: '로그인 연결', exact: true }).click();
    await expect(page.getByRole('button', { name: '로그인 주소 복사', exact: true })).toBeVisible(); await themeCheck('login');
    await expect(page.getByRole('button', { name: '로그인 주소 복사', exact: true })).toBeVisible();
    await invoke({ type: 'session.stop', id: (await snapshot()).sessions.at(-1).id });
    completed.push('live work/login terminal themes, stable PTY and XTerm identity');
  }
  console.log(`PASS: ${completed.join(' and ')}. Fixture-only owned home.`);
} catch (error) { failure = error; if (page && !page.isClosed()) await page.screenshot({ animations: 'disabled', path: 'artifacts/ui/date-theme/failure.png' }); throw error; }
finally { await cleanupOwnedResources([() => app?.close()], () => rmSync(root, { recursive: true, force: true }), failure); }
