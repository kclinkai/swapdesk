import { _electron as electron, expect } from '@playwright/test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { captureOwnedUIFailure, installOwnedNetwork, ownedUIEnvironment } from './owned-ui-harness.mjs';
import { cleanupOwnedResources, installOwnedClipboard } from './owned-clipboard.mjs';

// The choice is a native alert. The bootstrap keeps its text and waits for the answer of this script, so nothing appears on the desktop.
if (!process.env.SWAPDESK_APP) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'swapdesk-state-recovery-'))), output = resolve('artifacts/ui/state-recovery');
  const env = ownedUIEnvironment(root), data = join(root, '.swapdesk'), file = join(data, 'state.json'), bootstrap = join(root, 'owned-bootstrap.cjs'), fixture = join(root, 'fake-cli.mjs');
  mkdirSync(output, { recursive: true });
  const cli = readFileSync(resolve('tests/fixtures/fake-cli.mjs'), 'utf8'), marker = "const auth = join(home, '.fixture-auth.json');"; assert.ok(cli.includes(marker));
  writeFileSync(fixture, cli.replace(marker, `${marker}\nif (args[0] === 'exec' || args.includes('-p') && args.includes('--model')) appendFileSync(${JSON.stringify(join(root, 'automatic-starts'))}, 'sent\\n');`), { mode: 0o700 });
  writeFileSync(bootstrap, `const { dialog } = require('electron'), asked = globalThis.ownedDialogs = [];
    const ask = options => new Promise(resolve => asked.push({ options, answer: response => resolve({ response }) }));
    Object.defineProperty(dialog, 'showMessageBox', { get: () => ask, set() {} });
    require(${JSON.stringify(resolve('dist-electron/main.cjs'))});\n`);
  const state = JSON.parse(readFileSync(file, 'utf8'));
  Object.assign(state.settings, { claudePath: fixture, codexPath: fixture, sharedSkills: false, closeToTray: false }); writeFileSync(file, JSON.stringify(state));

  let app, page, failure; const errors = [];
  const invoke = command => page.evaluate(command => window.relay.invoke(command), command);
  const files = () => Object.fromEntries(readdirSync(data, { withFileTypes: true }).filter(entry => entry.isFile() && entry.name.startsWith('state')).map(({ name }) => [name, readFileSync(join(data, name), 'utf8')]));
  const start = async () => { app = await electron.launch({ args: [bootstrap], env, timeout: 30000 }); };
  const show = async () => {
    await installOwnedClipboard(app); await installOwnedNetwork(app);
    page = await app.firstWindow(); page.setDefaultTimeout(15000); page.on('pageerror', error => errors.push(error.message));
    await expect(page.getByRole('heading', { name: '대시보드.', exact: true })).toBeVisible();
  };
  const asked = async number => {
    await expect.poll(() => app.evaluate(() => globalThis.ownedDialogs.length), { timeout: 20000 }).toBe(number);
    return app.evaluate(() => globalThis.ownedDialogs.at(-1).options);
  };
  const answer = response => app.evaluate((_, response) => globalThis.ownedDialogs.at(-1).answer(response), response);
  const close = async () => { await app.close(); app = page = undefined; };
  try {
    await start(); await show();
    for (const provider of ['claude', 'codex']) {
      const { id, directory } = await invoke({ type: 'account.add', provider, name: `Kept ${provider}` });
      writeFileSync(join(directory, '.fixture-auth.json'), '{}'); await invoke({ type: 'account.refresh', id }); await invoke({ type: 'terminal.select', id });
    }
    await invoke({ type: 'terminal.install', shell: 'zsh' }); const shellFile = readFileSync(join(root, '.zshrc'), 'utf8');
    await close();

    // Records next to state.json stop only what they are for, and the window offers to start each one over.
    const damagedRecords = () => readdirSync(data).filter(name => /^(profile-roots|codex-goals|terminal|usage)-damaged-/.test(name)).map(name => name.split('-damaged-')[0]);
    for (const name of ['profile-roots.json', 'codex-goals.sqlite', 'terminal.json', 'usage.sqlite']) writeFileSync(join(data, name), 'damaged '.repeat(600), { mode: 0o600 });
    await start(); await show();
    const notice = name => page.locator('[data-focus="records"]').filter({ hasText: `~/.swapdesk/${name} 파일이 손상되었습니다.` });
    const startable = page.locator('main').getByText(/^CLI 시작 가능/).first().locator('..');
    await expect(notice('profile-roots.json')).toBeVisible(); await expect(notice('usage.sqlite')).toBeVisible({ timeout: 20000 });
    await expect(startable).toContainText(/0\s*\/\s*2/); await page.screenshot({ path: join(output, 'damaged-records.png') });
    const choose = async (name, button) => {
      await notice(name).getByRole('button', { name: '보관하고 다시 만들기', exact: true }).click();
      await page.getByRole('dialog').getByRole('button', { name: button, exact: true }).click();
    };
    await choose('profile-roots.json', '취소'); assert.deepEqual(damagedRecords(), []);
    await choose('profile-roots.json', '보관하고 다시 만들기'); await expect(notice('profile-roots.json')).toHaveCount(0);
    await expect(startable).toContainText(/2\s*\/\s*2/); await expect(notice('usage.sqlite')).toBeVisible(); assert.deepEqual(damagedRecords(), ['profile-roots']);
    await expect(notice('codex-goals.sqlite')).toContainText('새 작업은 시작할 수 있습니다.');
    await choose('codex-goals.sqlite', '보관하고 다시 만들기'); await expect(notice('codex-goals.sqlite')).toHaveCount(0); assert.deepEqual(damagedRecords().sort(), ['codex-goals', 'profile-roots']);
    const terminal = async () => (await invoke({ type: 'snapshot' })).terminalIntegration;
    await expect(notice('terminal.json')).toContainText('원래 CLI 계정으로 실행되고'); assert.equal((await terminal()).installed, false);
    await choose('terminal.json', '보관하고 다시 만들기'); await expect(notice('terminal.json')).toHaveCount(0); assert.deepEqual(damagedRecords().sort(), ['codex-goals', 'profile-roots', 'terminal']);
    await expect.poll(async () => { const { installed, routing } = await terminal(); return { installed, routing }; }).toEqual({ installed: true, routing: 'managed' }); assert.equal(readFileSync(join(root, '.zshrc'), 'utf8'), shellFile);
    await page.locator('nav').getByRole('button', { name: '사용량·비용', exact: true }).click();
    await expect(page.getByText('마지막 수집: 아직 없음')).toBeVisible(); await expect(page.locator('main .inline-error')).toHaveCount(0);
    await choose('usage.sqlite', '보관하고 다시 만들기'); await expect(notice('usage.sqlite')).toHaveCount(0); assert.deepEqual(damagedRecords().sort(), ['codex-goals', 'profile-roots', 'terminal', 'usage']);
    await expect(page.getByText('이 조건에 해당하는 기록이 없습니다.')).toBeVisible(); await expect(page.locator('main .inline-error')).toHaveCount(0);
    await page.screenshot({ path: join(output, 'records-started-over.png') });
    await close();
    const kept = readFileSync(join(data, 'state-copy.json'), 'utf8'); assert.equal(readFileSync(file, 'utf8'), kept);

    // The automatic start was turned on and sent something after the copy was made.
    const later = JSON.parse(kept); Object.assign(later.accounts[0].schedule, { enabled: true, state: 'running' });
    const damaged = JSON.stringify(later).slice(0, -40); writeFileSync(file, damaged);
    const before = files();
    await start(); let text = await asked(1);
    assert.deepEqual([text.buttons, text.defaultId, text.cancelId], [['보관한 상태로 열기', '상태 폴더 열기', 'SwapDesk 종료'], 2, 2]);
    assert.match(text.message, /형식이 깨졌습니다/); assert.match(text.detail, /계정 2개, 작업 0개/); assert.match(text.detail, /자동 개시: Kept claude/); assert.ok(!text.detail.includes(root));
    writeFileSync(join(output, 'choice.txt'), [text.title, text.message, text.detail, text.buttons.join(' | ')].join('\n'));
    assert.deepEqual(files(), before); assert.equal(app.windows().length, 0);
    const quit = app.waitForEvent('close'); await answer(2); await quit; assert.deepEqual(files(), before);

    // A hidden run cannot open Finder. That notice closes and the choice comes back.
    await start(); await asked(1); await answer(1);
    assert.equal((await asked(2)).title, '저장 폴더를 열지 못했습니다.'); await answer(0);
    assert.deepEqual((await asked(3)).buttons, text.buttons); assert.deepEqual(files(), before);
    await answer(0); await show();
    const names = Object.keys(files()).filter(name => name.startsWith('state-damaged-')); assert.equal(names.length, 1); assert.equal(files()[names[0]], damaged);
    await page.locator('nav').getByRole('button', { name: '자동 개시', exact: true }).click();
    await expect(page.getByText('보관한 상태로 열어 자동 개시를 껐습니다.', { exact: false }).first()).toBeVisible();
    await page.screenshot({ path: join(output, 'automatic-starts.png') });
    await page.locator('nav').getByRole('button', { name: '활동 기록' }).click();
    await expect(page.getByText('저장 파일을 읽지 못해 보관한 상태로 열었습니다.').first()).toBeVisible();
    await page.screenshot({ path: join(output, 'activity.png') });
    assert.equal(existsSync(join(root, 'automatic-starts')), false);
    await close();

    for (const name of ['state-copy.json', 'state-copy-previous.json']) rmSync(join(data, name), { force: true });
    writeFileSync(file, ''); await start(); text = await asked(1);
    assert.equal(text.buttons[0], '빈 목록으로 시작'); assert.match(text.detail, /~\/\.claude-kept-claude, ~\/\.codex-kept-codex/);
    writeFileSync(join(output, 'choice-without-copy.txt'), [text.title, text.message, text.detail, text.buttons.join(' | ')].join('\n'));
    await answer(0); await show();
    await page.locator('nav').getByRole('button', { name: /^계정/ }).click(); await page.getByRole('button', { name: '계정 추가', exact: true }).first().click();
    await expect(page.getByLabel('계정 폴더', { exact: true }).locator('option', { hasText: '~/.claude-kept-claude' })).toHaveCount(1);
    await page.screenshot({ path: join(output, 'reconnect.png') });
    assert.deepEqual(errors, []); await close();
    console.log('PASS: damaged account folder and usage records stay until the choice in the window and start over without them; a damaged state changes nothing until the choice, opens the kept state with automatic starts off, and starts empty with the account folders offered; source built main, owned home.');
  } catch (error) { failure = error; await captureOwnedUIFailure({ app, page, root, output, error, rendererErrors: errors }); throw error; }
  finally { await cleanupOwnedResources([() => app?.close()], () => rmSync(root, { recursive: true, force: true }), failure); }
}
