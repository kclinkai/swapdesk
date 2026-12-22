import { ownedUIEnvironment, observeOwnedCommands, captureOwnedUIFailure, openOwnedDetails, previewOwnedSwitch, sendOwnedInput } from './owned-ui-harness.mjs';
import { _electron as electron, expect } from '@playwright/test';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, realpathSync, existsSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import assert from 'node:assert/strict';
import { installOwnedClipboard, assertOwnedClipboard, cleanupOwnedResources } from './owned-clipboard.mjs';

const output = resolve(process.env.SWAPDESK_RENDERER_OUTPUT ?? 'artifacts/ui/renderer-accessibility');
const fixture = resolve('tests/fixtures/fake-cli.mjs');
const selected = (process.env.SWAPDESK_RENDERER_CASE ?? 'account-add-pending,appearance-save-warning,device-addresses,terminal-screen-reader,renewal-date-range,usage-access-denied,cli-settings-draft,session-start-dialog,login-item-failure,terminal-recovery,login-retry,login-input,login-clipboard,goal-switch,price-history,archived-session-switch,cli-settings-scope').split(',');
mkdirSync(output, { recursive: true });
const results = [];
for (const id of selected) {
  const root = mkdtempSync(join(tmpdir(), `swapdesk-${id.toLowerCase()}-ui-`)), errors = [];
  const env = ownedUIEnvironment(root);
  let developmentServer;
  let app, page, failure, keepLoginFailure = false; const observations = [];
  const invoke = command => page.evaluate(command => window.relay.invoke(command), command);
  const snapshot = () => invoke({ type: 'snapshot' });
  async function launch() {
    const main = process.env.SWAPDESK_RENDERER_BASELINE_ROOT ? join(resolve(process.env.SWAPDESK_RENDERER_BASELINE_ROOT), 'dist-electron/main.cjs') : resolve('dist-electron/main.cjs');
    const bootstrap = join(root, 'owned-renderer-main.cjs');
    writeFileSync(bootstrap, `require('electron').app.once('ready', () => { require('electron').app.setLoginItemSettings = () => { if (${JSON.stringify(keepLoginFailure)}) throw new Error('Owned startup OS apply failure'); }; });\nconst fs = require('node:fs'); const fsyncSyncOrig = fs.fsyncSync, fsyncOrig = fs.fsync;
      const failDirSync = fd => { const warning = globalThis.rendererAppearanceWarning;
        if (warning?.active) { const actual = fs.fstatSync(fd), owned = fs.statSync(warning.directory);
          if (actual.isDirectory() && actual.dev === owned.dev && actual.ino === owned.ino) { warning.active = false; warning.injected++; return Object.assign(new Error('Owned post-publication directory sync failure'), { code: 'EIO' }); } }
        return null; };
      fs.fsyncSync = fd => { const err = failDirSync(fd); if (err) throw err; return fsyncSyncOrig(fd); };
      fs.fsync = (fd, cb) => { const err = failDirSync(fd); if (err) { queueMicrotask(() => cb(err)); return; } return fsyncOrig(fd, cb); };
      require(${JSON.stringify(main)});\n`);
    const args = process.env.SWAPDESK_APP ? [] : [bootstrap];
    app = await electron.launch({ executablePath: process.env.SWAPDESK_APP, args, env, timeout: 30000 });
    await installOwnedClipboard(app); await observeOwnedCommands(app);
    await app.evaluate(({ app, ipcMain }, keepLoginFailure) => {
      app.setLoginItemSettings = () => { if (keepLoginFailure) throw new Error('Owned startup OS apply failure'); };
      const handler = ipcMain._invokeHandlers.get('relay:command');
      if (!handler) throw new Error('Owned runner cannot find the actual IPC owner');
      globalThis.rendererGate = null; globalThis.rendererGates = []; globalThis.rendererCommands = []; globalThis.rendererEvent = null;
      ipcMain.removeHandler('relay:command');
      ipcMain.handle('relay:command', async function (...args) {
        const [event, command] = args;
        globalThis.rendererEvent = event;
        globalThis.rendererCommands.push(command.type);
        const gate = globalThis.rendererGate;
        if (!gate || gate.type !== command.type || gate.used) return Reflect.apply(handler, this, args);
        gate.used = true;
        if (gate.stage === 'before') { gate.entered = true; await new Promise(resolve => { gate.release = resolve; }); }
        if (gate.reject) throw new Error('Owned requested failure');
        const result = await Reflect.apply(handler, this, args);
        gate.applied = true;
        if (gate.stage === 'after') { gate.entered = true; await new Promise(resolve => { gate.release = resolve; }); }
        gate.finished = true; return result;
      });
      globalThis.rendererSnapshot = async (simulateLiveWork = false) => {
        const result = await handler(globalThis.rendererEvent, { type: 'snapshot' });
        if (result?.ok === false) throw new Error(result.error.message);
        const value = result?.ok === true ? result.value : result;
        if (simulateLiveWork) {
          // Exercise the renderer selection limit without starting 65 simultaneous PTYs.
          for (const session of value.sessions) if (session.kind === 'work' && !session.archivedAt) {
            session.state = 'idle'; value.terminalGenerations[session.id] = 1;
          }
        }
        globalThis.rendererEvent.sender.send('relay:event', { type: 'state', snapshot: value });
      };
    }, keepLoginFailure);
    page = await app.firstWindow(); page.setDefaultTimeout(15000); page.on('pageerror', error => { errors.push(error.message); console.error(error.stack); });
    await expect(page.getByRole('heading', { name: '대시보드.' })).toBeVisible();
    assert.equal((await snapshot()).home, root);
  }
  const settings = () => page.getByRole('button', { name: /^설정 v/ }).click();
  async function gate(type, stage = 'after', reject = false) {
    return app.evaluate((_, value) => { const gate = { ...value, entered: false, applied: false, finished: false, used: false }; globalThis.rendererGate = gate; globalThis.rendererGates.push(gate); return globalThis.rendererGates.length - 1; }, { type, stage, reject });
  }
  const entered = () => expect.poll(() => app.evaluate(() => !!globalThis.rendererGate?.entered)).toBe(true);
  const release = index => app.evaluate((_, index) => { (index === undefined ? globalThis.rendererGate : globalThis.rendererGates[index])?.release?.(); }, index);
  const finished = index => expect.poll(() => app.evaluate((_, index) => !!(index === undefined ? globalThis.rendererGate : globalThis.rendererGates[index])?.finished, index)).toBe(true);
  const broadcast = () => app.evaluate(() => globalThis.rendererSnapshot());
  const commands = type => app.evaluate((_, type) => globalThis.rendererCommands.filter(value => value === type).length, type);
  const disk = () => JSON.parse(readFileSync(join(root, '.swapdesk/state.json'), 'utf8'));
  async function add(name) {
    await page.locator('header').getByRole('button', { name: '계정 추가', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Codex', exact: true }).click();
    await page.getByLabel('계정 이름', { exact: true }).fill(name);
    await page.getByRole('button', { name: '계정 등록', exact: true }).click();
  }
  async function restart() { await app.close(); app = null; await launch(); }
  try {
    mkdirSync(join(root, '.swapdesk'), { recursive: true });
    writeFileSync(join(root, '.swapdesk/state.json'), JSON.stringify({ version: 1, accounts: [], sessions: [], active: {}, activities: [], settings: { claudePath: fixture, codexPath: fixture, sharedSkills: false, unifiedStatusline: false, accountBanner: false, closeToTray: false, automaticUpdateChecks: false, autoDownloadUpdates: false } }), { mode: 0o600 });
    if (id === 'cli-settings-scope' && process.env.SWAPDESK_STRICTMODE_UI === '1') {
      if (process.env.SWAPDESK_APP) throw new Error('Development StrictMode requires the source Electron application');
      const { createServer } = await import('vite');
      developmentServer = await createServer({server:{host:'127.0.0.1',port:5178,strictPort:true}});
      await developmentServer.listen(); env.SWAPDESK_DEV_URL = 'http://127.0.0.1:5178';
    }
    await launch();
    if (id === 'account-add-pending') {
      await page.locator('nav').getByRole('button', { name: /^계정 / }).click();
      await gate('account.add'); await add('First registered'); await entered();
      const name = page.getByLabel('계정 이름', { exact: true });
      await expect(name).not.toBeEditable();
      await expect(page.getByRole('dialog').locator('button[type="submit"]')).toBeDisabled();
      await name.focus(); await expect(name).toBeFocused();
      await page.keyboard.press('End'); await page.keyboard.press('x'); await page.keyboard.press('Enter');
      await expect(name).toHaveValue('First registered');
      assert.equal(await commands('account.add'), 1);
      await expect.poll(() => disk().accounts.length).toBe(1);
      await page.getByRole('button', { name: '취소', exact: true }).click();
      await page.locator('header').getByRole('button', { name: '계정 추가', exact: true }).click();
      await expect(name).toBeEditable();
      await name.fill('Second unsaved draft');
      await release(); await finished();
      await expect(page.getByRole('dialog')).toBeVisible();
      await expect(name).toHaveValue('Second unsaved draft');
      await expect(page.getByRole('button', { name: '계정 등록', exact: true })).toBeEnabled();
      await page.keyboard.press('Escape'); await expect(page.getByRole('dialog')).toHaveCount(0);
      await gate('account.add', 'before', true); await add('Failed preserved draft'); await entered(); await release();
      await expect(page.getByRole('dialog').getByRole('alert').first()).toBeVisible();
      await expect(name).toBeEditable();
      await expect(name).toHaveValue('Failed preserved draft');
      await page.getByRole('button', { name: '계정 등록', exact: true }).click();
      await expect(page.getByRole('dialog')).toHaveCount(0);
      assert.deepEqual(disk().accounts.map(account => account.name), ['First registered', 'Failed preserved draft']);
      const first = (await snapshot()).accounts[0]; writeFileSync(join(first.directory, '.fixture-auth.json'), '{}'); await invoke({ type: 'account.refresh', id: first.id });
      const firstGate = await gate('account.add'); await add('Busy first'); await entered(); await page.getByRole('button', { name: '취소', exact: true }).click();
      await page.locator('nav').getByRole('button', { name: /^작업 세션/ }).click(); await page.locator('header').getByRole('button', { name: '새 작업', exact: true }).click();
      await app.evaluate(({ dialog }, root) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [root] }); }, root);
      await gate('directory.pick', 'before'); await page.getByRole('button', { name: '선택', exact: true }).click(); await entered();
      await release(firstGate); await finished(firstGate);
      await expect(page.getByRole('dialog').locator('button[type="submit"]')).toBeDisabled();
      await release(); await finished(); await expect(page.getByRole('dialog').locator('button[type="submit"]')).toBeEnabled();
      await expect(page.getByLabel('프로젝트 폴더', { exact: true })).toHaveValue(root); await page.keyboard.press('Escape');
      await restart(); assert.deepEqual((await snapshot()).accounts.map(account => account.name), ['First registered', 'Failed preserved draft', 'Busy first']);
    } else if (id === 'appearance-save-warning') {
      await settings(); const panel = page.locator('.appearance-panel');
      await page.getByLabel('테마', { exact: true }).selectOption('light');
      await gate('appearance.update'); await panel.getByRole('button', { name: '화면 설정 저장', exact: true }).click(); await entered();
      await expect.poll(async () => (await snapshot()).appearance.mode).toBe('light');
      await page.getByLabel('화면 밀도', { exact: true }).selectOption('spacious');
      await release(); await finished();
      await expect(panel.getByRole('button', { name: '화면 설정 저장', exact: true })).toBeEnabled();
      await expect(page.getByLabel('화면 밀도', { exact: true })).toHaveValue('spacious');
      await expect(panel.getByRole('button', { name: '화면 편집 취소', exact: true })).toBeVisible();
      await panel.getByRole('button', { name: '화면 설정 저장', exact: true }).click();
      await expect.poll(async () => (await snapshot()).appearance.density).toBe('spacious');
      await expect(panel.getByRole('button', { name: '화면 편집 취소', exact: true })).toHaveCount(0);
      await app.evaluate(({ BrowserWindow }) => {
        const contents = BrowserWindow.getAllWindows()[0].webContents, send = contents.send.bind(contents);
        globalThis.rendererHeldStates = [];
        contents.send = (channel, event) => { if (channel === 'relay:event' && event.type === 'state') globalThis.rendererHeldStates.push(event); else send(channel, event); };
        globalThis.rendererFlush = () => { contents.send = send; for (const event of globalThis.rendererHeldStates) send('relay:event', event); globalThis.rendererHeldStates = []; };
      });
      await page.getByLabel('테마', { exact: true }).selectOption('dark');
      await gate('appearance.update', 'before'); await panel.getByRole('button', { name: '화면 설정 저장', exact: true }).click(); await entered(); await release(); await finished();
      await expect(panel.getByRole('button', { name: '화면 설정 저장', exact: true })).toBeDisabled();
      await expect(page.getByLabel('테마', { exact: true })).toHaveValue('dark');
      await app.evaluate(() => globalThis.rendererFlush());
      await invoke({ type: 'appearance.update', appearance: { mode: 'light', density: 'comfortable', reduceMotion: true } });
      await expect(page.getByLabel('테마', { exact: true })).toHaveValue('light');
      await expect(page.getByLabel('화면 밀도', { exact: true })).toHaveValue('comfortable');
      await page.getByLabel('화면 밀도', { exact: true }).selectOption('spacious');
      await gate('appearance.update'); await panel.getByRole('button', { name: '화면 설정 저장', exact: true }).click(); await entered();
      await invoke({ type: 'appearance.update', appearance: { mode: 'system', density: 'comfortable', reduceMotion: false } });
      await expect.poll(async () => (await snapshot()).appearance.mode).toBe('system');
      await expect(page.getByLabel('화면 밀도', { exact: true })).toHaveValue('spacious');
      await release(); await finished();
      await expect(panel.getByRole('button', { name: '화면 설정 저장', exact: true })).toBeDisabled();
      await expect(page.getByLabel('테마', { exact: true })).toHaveValue('system');
      await expect(page.getByLabel('화면 밀도', { exact: true })).toHaveValue('comfortable');
      await page.getByLabel('화면 밀도', { exact: true }).selectOption('spacious');
      await invoke({ type: 'appearance.update', appearance: { mode: 'light', density: 'comfortable', reduceMotion: true } });
      await expect(page.getByLabel('화면 밀도', { exact: true })).toHaveValue('spacious');
      await panel.getByRole('button', { name: '화면 편집 취소', exact: true }).click();
      await expect(page.getByLabel('테마', { exact: true })).toHaveValue('light');
      await expect(page.getByLabel('화면 밀도', { exact: true })).toHaveValue('comfortable');
      if (!process.env.SWAPDESK_APP) {
        await app.evaluate((_, directory) => { globalThis.rendererAppearanceWarning = { active: true, injected: 0, directory }; }, join(root, '.swapdesk/appearance'));
        await page.getByLabel('화면 밀도', { exact: true }).selectOption('spacious');
        await panel.getByRole('button', { name: '화면 설정 저장', exact: true }).click();
        await expect.poll(async () => (await snapshot()).appearance.savedWithWarning).toBe(true);
        assert.equal(await app.evaluate(() => globalThis.rendererAppearanceWarning.injected), 1);
        await expect(panel.getByRole('button', { name: '화면 편집 취소', exact: true })).toHaveCount(0);
        await expect(panel.getByRole('status').filter({ hasText: '저장' })).toBeVisible();
      }
      await page.getByLabel('화면 밀도', { exact: true }).selectOption('compact');
      await gate('appearance.update', 'before', true); await panel.getByRole('button', { name: '화면 설정 저장', exact: true }).click(); await entered(); await release();
      await expect(panel.getByRole('button', { name: '화면 설정 저장', exact: true })).toBeEnabled();
      await expect(page.getByLabel('화면 밀도', { exact: true })).toHaveValue('compact');
      await panel.getByRole('button', { name: '화면 설정 저장', exact: true }).click();
      await expect.poll(async () => (await snapshot()).appearance.density).toBe('compact');
      await expect(panel.getByRole('button', { name: '화면 편집 취소', exact: true })).toHaveCount(0);
      await page.getByLabel('화면 밀도', { exact: true }).selectOption('spacious');
      const committedGate = await gate('appearance.update'); await panel.getByRole('button', { name: '화면 설정 저장', exact: true }).click(); await entered();
      await release(committedGate); await finished(committedGate);
      await expect(panel.getByRole('button', { name: '화면 편집 취소', exact: true })).toHaveCount(0);
      await expect(page.getByLabel('화면 밀도', { exact: true })).toHaveValue('spacious');
      await page.getByLabel('화면 밀도', { exact: true }).selectOption('compact'); await panel.getByRole('button', { name: '화면 설정 저장', exact: true }).click();
      await expect.poll(async () => (await snapshot()).appearance.density).toBe('compact');
      await restart(); assert.equal((await snapshot()).appearance.density, 'compact');
    } else if (id === 'device-addresses') {
      await app.evaluate(() => {
        const os = process.getBuiltinModule('os');
        globalThis.rendererAddresses = ['127.0.0.1', '100.64.0.9'];
        os.networkInterfaces = () => ({ owned: globalThis.rendererAddresses.map(address => ({ address })) });
        process.getBuiltinModule('module').syncBuiltinESMExports();
      });
      await broadcast(); await settings(); const panel = page.locator('.device-settings'); await panel.locator('summary').click();
      await panel.getByLabel('이 기기 이름', { exact: true }).fill('Retained device draft');
      await panel.getByLabel('여러 기기 연결 사용', { exact: false }).check();
      await panel.getByLabel('이 기기 Tailscale IP', { exact: true }).selectOption('100.64.0.9');
      await panel.getByLabel('연결 포트', { exact: true }).fill('48175');
      await page.locator('nav').getByRole('button', { name: /^계정 / }).click();
      await settings();
      await expect(panel.getByLabel('이 기기 이름', { exact: true })).toHaveValue('Retained device draft');
      await expect(panel.getByLabel('연결 포트', { exact: true })).toHaveValue('48175');
      await app.evaluate(() => { globalThis.rendererAddresses.push('100.64.0.10'); }); await broadcast();
      await expect(panel.getByLabel('이 기기 이름', { exact: true })).toHaveValue('Retained device draft');
      await expect(panel.getByLabel('연결 포트', { exact: true })).toHaveValue('48175');
      await expect(panel.getByLabel('여러 기기 연결 사용', { exact: false })).toBeChecked();
      await expect(panel.getByLabel('이 기기 Tailscale IP', { exact: true })).toHaveValue('100.64.0.9');
      await app.evaluate(() => { globalThis.rendererAddresses = ['127.0.0.1', '100.64.0.10']; }); await broadcast();
      await expect(panel.getByLabel('이 기기 Tailscale IP', { exact: true })).toHaveValue('100.64.0.9');
      const count = await commands('devices.configure');
      await panel.getByRole('button', { name: '기기 설정 저장', exact: true }).click();
      await expect(panel.getByRole('alert')).toBeVisible(); assert.equal(await commands('devices.configure'), count);
      await panel.getByLabel('이 기기 Tailscale IP', { exact: true }).selectOption('127.0.0.1');
      await panel.getByLabel('여러 기기 연결 사용', { exact: false }).uncheck();
      await gate('devices.configure', 'before', true); await panel.getByRole('button', { name: '기기 설정 저장', exact: true }).click(); await entered();
      await expect(panel.getByLabel('이 기기 이름', { exact: true })).toBeDisabled(); await release();
      await expect(panel.getByLabel('이 기기 이름', { exact: true })).toBeEnabled();
      await expect(panel.getByLabel('이 기기 이름', { exact: true })).toHaveValue('Retained device draft');
      await panel.getByRole('button', { name: '기기 설정 저장', exact: true }).click();
      await expect.poll(async () => (await snapshot()).devices.name).toBe('Retained device draft');
      const stored = JSON.parse(readFileSync(join(root, '.swapdesk/devices.json'), 'utf8')); assert.equal(stored.port, 48175); assert.equal(stored.address, '127.0.0.1');
      await invoke({ type: 'devices.configure', enabled: false, name: 'New persisted name', address: '127.0.0.1', port: 48176 });
      await expect(panel.getByLabel('이 기기 이름', { exact: true })).toHaveValue('New persisted name');
      await panel.getByLabel('이 기기 이름', { exact: true }).fill('Local newer draft');
      await invoke({ type: 'devices.configure', enabled: false, name: 'Changed while dirty', address: '127.0.0.1', port: 48177 });
      await expect(panel.getByLabel('이 기기 이름', { exact: true })).toHaveValue('Local newer draft');
      await panel.getByRole('button', { name: '기기 편집 취소', exact: true }).click();
      await expect(panel.getByLabel('이 기기 이름', { exact: true })).toHaveValue('Changed while dirty');
      await expect(panel.getByLabel('연결 포트', { exact: true })).toHaveValue('48177');
      await panel.getByLabel('이 기기 이름', { exact: true }).fill('Held earlier save');
      await gate('devices.configure'); await panel.getByRole('button', { name: '기기 설정 저장', exact: true }).click(); await entered();
      await invoke({ type: 'devices.configure', enabled: false, name: 'Latest persisted name', address: '127.0.0.1', port: 48178 });
      await release(); await finished(); await expect(panel.getByLabel('이 기기 이름', { exact: true })).toBeEnabled();
      await expect(panel.getByLabel('이 기기 이름', { exact: true })).toHaveValue('Latest persisted name');
      await expect(panel.getByLabel('연결 포트', { exact: true })).toHaveValue('48178');
      await restart(); assert.equal((await snapshot()).devices.name, 'Latest persisted name');
    } else if (id === 'terminal-screen-reader') {
      const account = await invoke({ type: 'account.add', provider: 'codex', name: 'Accessible terminal' });
      writeFileSync(join(account.directory, '.fixture-auth.json'), '{}'); await invoke({ type: 'account.refresh', id: account.id });
      await settings(); await page.getByLabel('터미널 화면 읽기', { exact: true }).selectOption('on');
      await page.locator('.settings-panel').filter({ has: page.getByRole('heading', { name: 'CLI 연결', exact: true }) }).getByRole('button', { name: '설정 저장', exact: true }).click();
      await expect.poll(() => disk().settings.terminalScreenReaderMode).toBe('on');
      const work = await invoke({ type: 'session.start', id: account.id, cwd: root, name: 'Accessible work' });
      await page.locator('nav').getByRole('button', { name: /^작업 세션/ }).click();
      await page.locator('.session-list button').filter({ has: page.getByText(work.name, { exact: true }) }).click();
      await expect(page.locator('.xterm-accessibility:visible')).toBeAttached();
      await expect.poll(() => page.locator('.xterm-accessibility:visible').innerText()).toContain('TEST TERMINAL');
      const cdp = await page.context().newCDPSession(page), initialTree = await cdp.send('Accessibility.getFullAXTree');
      assert.ok(initialTree.nodes.some(node => node.name?.value?.includes('TEST TERMINAL') && !node.ignored));
      writeFileSync(join(output, 'terminal-screen-reader-initial-accessibility.json'), JSON.stringify(initialTree, null, 2));
      await expect.poll(async () => (await invoke({ type: 'session.buffer', id: work.id })).data).toMatch(/\x1b\]0;Ready[^\x07]*\x07/);
      await sendOwnedInput(invoke, work.id, '/status\r'.repeat(80));
      const sizes = join(account.directory, '.fixture-session-sizes.jsonl'), sizeRows = () => existsSync(sizes) ? readFileSync(sizes, 'utf8').trim().split('\n').filter(Boolean) : [];
      await expect.poll(() => sizeRows().length).toBe(80);
      await page.evaluate(() => { globalThis.rendererTerminal = [...document.querySelectorAll('.xterm')].find(element => element.getClientRects().length); });
      await expect.poll(() => page.evaluate(() => {
        const canvas = [...document.querySelectorAll('.terminal-canvas')].find(element => element.getClientRects().length), key = Object.keys(canvas).find(key => key.startsWith('__reactFiber$'));
        for (let fiber = canvas[key]; fiber; fiber = fiber.return) for (let hook = fiber.memoizedState; hook; hook = hook.next) {
          const terminal = hook.memoizedState?.current;
          if (terminal?.getSelection && terminal?.scrollToLine && terminal?.buffer) { globalThis.rendererOpenedTerminal = terminal; return terminal.buffer.active.baseY; }
        }
        return 0;
      })).toBeGreaterThan(10);
      await expect.poll(() => page.evaluate(() => {
        const buffer = globalThis.rendererOpenedTerminal.buffer.active; let complete = 0;
        for (let line = 0; line < buffer.length; line++) if (buffer.getLine(line).translateToString(true).includes('LOCAL COMMAND COMPLETE')) complete++;
        return complete;
      })).toBe(80);
      const selection = await page.evaluate(() => {
        const terminal = globalThis.rendererOpenedTerminal;
        let line = 0; for (; line < terminal.buffer.active.length; line++) if (terminal.buffer.active.getLine(line).translateToString(true).includes('LOCAL COMMAND COMPLETE')) break;
        terminal.focus(); terminal.select(0, line, 12); terminal.scrollToLine(Math.max(1, terminal.buffer.active.baseY - 4));
        return { text: terminal.getSelection(), position: terminal.getSelectionPosition(), viewportY: terminal.buffer.active.viewportY, baseY: terminal.buffer.active.baseY };
      });
      assert.ok(selection.text.length > 0); assert.ok(selection.viewportY > 0 && selection.viewportY < selection.baseY);
      await expect(page.locator('.xterm-helper-textarea:visible')).toBeFocused();
      const starts = join(account.directory, '.fixture-session-starts.jsonl'), started = readFileSync(starts, 'utf8');
      const original = (await snapshot()).sessions.find(session => session.id === work.id);
      const originalBuffer = await invoke({ type: 'session.buffer', id: work.id });
      await expect.poll(async () => {
        const tree = await cdp.send('Accessibility.getFullAXTree');
        writeFileSync(join(output, 'terminal-screen-reader-scrolled-accessibility.json'), JSON.stringify(tree, null, 2));
        return tree.nodes.some(node => node.name?.value?.includes('LOCAL COMMAND COMPLETE') && !node.ignored);
      }).toBe(true);
      for (const [mode, supported, expected] of [['off', true, false], ['auto', false, false], ['auto', true, true], ['on', false, true]]) {
        await app.evaluate(({ app }, supported) => { app.isAccessibilitySupportEnabled = () => supported; app.emit('accessibility-support-changed', {}, supported); }, supported);
        await invoke({ type: 'settings.update', settings: { terminalScreenReaderMode: mode } });
        await expect(page.locator('.xterm-accessibility:visible')).toHaveCount(expected ? 1 : 0);
        assert.equal(await page.evaluate(() => globalThis.rendererTerminal === [...document.querySelectorAll('.xterm')].find(element => element.getClientRects().length)), true);
        assert.equal(readFileSync(starts, 'utf8'), started);
        assert.equal((await snapshot()).sessions.find(session => session.id === work.id).nativeId, original.nativeId);
        assert.deepEqual(await invoke({ type: 'session.buffer', id: work.id }), originalBuffer);
        assert.deepEqual(await page.evaluate(() => { const terminal = globalThis.rendererOpenedTerminal; return { text: terminal.getSelection(), position: terminal.getSelectionPosition(), viewportY: terminal.buffer.active.viewportY, baseY: terminal.buffer.active.baseY }; }), selection);
        await expect(page.locator('.xterm-helper-textarea:visible')).toBeFocused();
      }
      const inputCount = sizeRows().length;
      await page.locator('.xterm-helper-textarea:visible').focus(); await page.keyboard.type('/status'); await page.keyboard.press('Enter');
      await expect.poll(() => sizeRows().length).toBe(inputCount + 1);
      assert.equal(JSON.parse(sizeRows().at(-1)).nativeId, original.nativeId);
      await expect.poll(async () => (await invoke({ type: 'session.buffer', id: work.id })).sequence).toBeGreaterThan(originalBuffer.sequence);
      await expect.poll(() => page.locator('.xterm-accessibility:visible').innerText()).toContain('LOCAL COMMAND COMPLETE');
      await page.locator('.terminal-canvas:visible').scrollIntoViewIfNeeded();
      await page.screenshot({ animations: 'disabled', path: join(output, 'terminal-screen-reader-terminal-before-stop.png') });
      await invoke({ type: 'session.stop', id: work.id }); await restart(); assert.equal((await snapshot()).settings.terminalScreenReaderMode, 'on');
    } else if (id === 'usage-access-denied') {
      const account = await invoke({ type: 'account.add', provider: 'codex', name: 'Backend denied zero usage' });
      const login = join(account.directory, '.fixture-account-response.json');
      const profile = { type: 'chatgpt', email: 'denied@example.test', planType: 'plus' };
      const workspace = 'owned-account';
      const reset = Math.floor(Date.now() / 1000) + 3600, bucket = { primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: reset }, secondary: { usedPercent: 0, windowDurationMins: 10080, resetsAt: reset } };
      const response = join(account.directory, '.fixture-rate-limits-response.json');
      const current = async () => (await snapshot()).accounts.find(value => value.id === account.id);
      const refresh = async () => {
        await invoke({ type: 'account.refresh', id: account.id });
        return current();
      };
      const enable = ({ enabled, model, state, nextRunAt, lastRunAt, lastWindow }) =>
        invoke({ type: 'schedule.update', id: account.id, enabled: true, expected: { enabled, model, state, nextRunAt, lastRunAt, lastWindow } });
      writeFileSync(login, JSON.stringify({ account: profile }));
      writeFileSync(response, JSON.stringify({ rateLimits: bucket, rateLimitsByLimitId: { codex: bucket }, ordinaryUsageAllowed: false, accountId: workspace, rateLimitResetCredits: { availableCount: 1, credits: null } }));
      const unverified = await refresh();
      assert.equal(unverified.auth, 'error');
      assert.equal(unverified.usage.windows.length, 0);
      assert.equal(unverified.usage.codexAccess, undefined);
      await assert.rejects(enable(unverified.schedule), /구독 계정으로 로그인 상태/);
      assert.equal((await current()).schedule.enabled, false);
      writeFileSync(login, JSON.stringify({ account: profile, workspaceRouting: { chatgptAccountId: workspace } }));
      const denied = await refresh();
      assert.equal(denied.auth, 'connected');
      assert.equal(denied.subscription, true);
      assert.equal(denied.usage.codexAccess.accountId, workspace);
      assert.equal(denied.usage.codexAccess.ordinaryUsageAllowed, false);
      assert.equal(denied.usage.windows.length, 2);
      await enable(denied.schedule);
      const reason = 'Codex가 일반 사용을 허용하지 않았습니다. 사용량을 새로고침하여 허용 상태를 확인하세요.';
      const workCell = () => page.getByRole('row', { name: `${account.name} Codex`, exact: true }).locator('.table-work');
      await workCell().getByRole('group', { name: '새 작업 · 안내', exact: true }).focus();
      await expect(page.getByRole('tooltip')).toHaveText(reason);
      await page.keyboard.press('Escape'); await page.keyboard.press('Tab');
      await expect(workCell().getByRole('button', { name: '새 작업', exact: true })).toBeDisabled();
      await page.getByRole('button', { name: /^알림 · 읽지 않음/ }).click();
      await expect(page.getByRole('region', { name: '알림 목록' }).getByText(reason, { exact: true })).toBeVisible();
      await page.keyboard.press('Escape');
      await page.locator('nav').getByRole('button', { name: /^계정 / }).click();
      await page.getByRole('button', { name: `${account.name} 설정`, exact: true }).click();
      await expect(page.getByRole('dialog').getByRole('status').filter({ hasText: reason })).toBeVisible();
      const verified = await current();
      assert.equal(verified.usage.error, undefined); assert.ok(verified.usage.windows.every(window => window.usedPercent === 0));
      const runs = await commands('schedule.run');
      await page.getByRole('button', { name: '지금 한 번 개시', exact: true }).click();
      await expect(page.getByRole('dialog').getByRole('alert').filter({ hasText: reason })).toBeVisible();
      assert.equal(await commands('schedule.run'), runs + 1);
      assert.equal(existsSync(join(account.directory, '.fixture-kickoff-starts.jsonl')), false);
      const waiting = await current();
      assert.equal(waiting.schedule.nextRunAt, null);
      assert.equal(waiting.schedule.state, 'waiting');
      writeFileSync(response, JSON.stringify({ rateLimits: bucket, rateLimitsByLimitId: { codex: bucket }, ordinaryUsageAllowed: null, accountId: workspace }));
      const unknown = await refresh();
      assert.equal(unknown.usage.error, undefined);
      assert.equal(unknown.usage.codexAccess.ordinaryUsageAllowed, false);
      await restart();
      await workCell().getByRole('group', { name: '새 작업 · 안내', exact: true }).focus();
      await expect(page.getByRole('tooltip')).toHaveText(reason);
      await page.keyboard.press('Escape'); await page.keyboard.press('Tab');
      await expect(workCell().getByRole('button', { name: '새 작업', exact: true })).toBeDisabled();
      await page.getByRole('button', { name: /^알림 · 읽지 않음/ }).click();
      await expect(page.getByRole('region', { name: '알림 목록' }).getByText(reason, { exact: true })).toBeVisible();
      await gate('notifications.read', 'before');
      await page.getByRole('region', { name: '알림 목록' }).locator('article').filter({ hasText: reason })
        .getByRole('button', { name: /^계정 확인 · / }).click();
      await entered();
      await page.keyboard.press('Escape');
      await expect(page.getByRole('region', { name: '알림 목록' })).toBeHidden();
      await page.locator('header').getByRole('button', { name: '계정 추가', exact: true }).click();
      await page.getByLabel('계정 이름', { exact: true }).fill('Retained registration');
      await release(); await finished();
      await expect(page.locator('dialog[open]')).toHaveCount(1);
      await expect(page.getByLabel('계정 이름', { exact: true })).toHaveValue('Retained registration');
      await page.keyboard.press('Escape');
      const restored = await current();
      assert.equal(restored.usage.codexAccess.ordinaryUsageAllowed, false);
      assert.equal(restored.schedule.nextRunAt, null);
      const kickoffStarted = existsSync(join(account.directory, '.fixture-kickoff-starts.jsonl'));
      assert.equal(kickoffStarted, false);
      observations.push({
        unverifiedAuth: unverified.auth, verifiedAuth: denied.auth, usedPercent: verified.usage.windows.map(window => window.usedPercent),
        ordinaryUsageAllowed: denied.usage.codexAccess.ordinaryUsageAllowed, afterUnknown: unknown.usage.codexAccess.ordinaryUsageAllowed,
        afterRestart: restored.usage.codexAccess.ordinaryUsageAllowed, schedule: waiting.schedule.state, kickoffStarted,
      });
    } else if (id === 'renewal-date-range') {
      const account = await invoke({ type: 'account.add', provider: 'codex', name: 'Renewal range' });
      await page.locator('nav').getByRole('button', { name: /^계정 / }).click(); await page.getByRole('button', { name: 'Renewal range 설정', exact: true }).click();
      const input = page.getByLabel('구독 갱신일 · 수동 기록', { exact: true }), submit = page.getByRole('dialog').getByRole('button', { name: '설정 저장', exact: true });
      for (const value of ['1969-12-31', '10000-01-01']) {
        await input.fill(value); const count = await commands('account.update'); await submit.click();
        observations.push({ date: value, updateCalls: (await commands('account.update')) - count, persistedRenewal: disk().accounts.find(value => value.id === account.id).renewalAt });
        await expect(page.getByRole('dialog').getByRole('alert')).toBeVisible(); await expect(input).toBeFocused();
        assert.equal(await commands('account.update'), count); assert.equal(disk().accounts.find(value => value.id === account.id).renewalAt, null);
      }
      await input.fill('2028-02-29'); await input.press('Delete');
      assert.equal(await input.evaluate(element => element.validity.badInput), true, 'Native date field must retain an incomplete keyboard date');
      const invalidCount = await commands('account.update'); await submit.click();
      await expect(page.getByRole('dialog').getByRole('alert')).toBeVisible(); await expect(input).toBeFocused();
      assert.equal(await commands('account.update'), invalidCount); assert.equal(disk().accounts.find(value => value.id === account.id).renewalAt, null);
      await input.fill('2028-02-29'); await submit.click(); await expect(page.getByRole('dialog')).toHaveCount(0);
      const timestamp = disk().accounts.find(value => value.id === account.id).renewalAt; assert.ok(Number.isFinite(timestamp));
      await restart(); await page.locator('nav').getByRole('button', { name: /^계정 / }).click(); await page.getByRole('button', { name: 'Renewal range 설정', exact: true }).click();
      await expect(page.getByLabel('구독 갱신일 · 수동 기록', { exact: true })).toHaveValue('2028-02-29');
      await page.getByRole('button', { name: '닫기', exact: true }).click();
      const future = new Date(0); future.setFullYear(10000, 0, 1); future.setHours(12, 0, 0, 0);
      await invoke({ type: 'account.update', id: account.id, renewalAt: future.getTime() });
      await page.getByRole('button', { name: 'Renewal range 설정', exact: true }).click();
      await expect(page.getByRole('dialog').getByRole('alert')).toBeVisible();
      assert.equal(disk().accounts.find(value => value.id === account.id).renewalAt, future.getTime());
      await page.getByLabel('구독 갱신일 · 수동 기록', { exact: true }).fill('');
      await page.getByRole('dialog').getByRole('button', { name: '설정 저장', exact: true }).click();
      await expect(page.getByRole('dialog')).toHaveCount(0); assert.equal(disk().accounts.find(value => value.id === account.id).renewalAt, null);
    } else if (id === 'cli-settings-draft') {
      await settings();
      const cli = page.getByRole('region', { name: '공통 CLI 설정', exact: true });
      await cli.getByLabel('모델', { exact: true }).fill('retained-cli-draft');
      await cli.getByRole('checkbox', { name: /입력한 항목을 모든 관리 계정에 적용/ }).check();
      await page.locator('nav').getByRole('button', { name: '대시보드', exact: true }).click(); await settings();
      await expect(cli.getByLabel('모델', { exact: true })).toHaveValue('retained-cli-draft');
      await cli.getByRole('button', { name: '편집 취소·최신 값 불러오기', exact: true }).click();
      await expect(cli.getByRole('checkbox', { name: /입력한 항목을 모든 관리 계정에 적용/ })).not.toBeChecked();
      await page.locator('nav').getByRole('button', { name: '사용량·비용', exact: true }).click();
      await expect(page.locator('.analytics .summary-grid')).toBeVisible();
      await page.setViewportSize({ width: 980, height: 700 });
      const summary = await page.locator('.analytics .summary-grid').boundingBox(); assert.ok(summary.y < 550, `summary starts at ${summary.y}`);
      await page.getByText('사용자 단가 조정', { exact: true }).click();
      await page.getByLabel('사용자 단가 모델', { exact: true }).fill('retained-price-draft');
      await page.getByLabel('입력 단가', { exact: true }).fill('42');
      await gate('analytics.get', 'before', true);
      await page.getByLabel('분석 기간', { exact: true }).selectOption('30');
      await entered(); await release();
      await expect(page.locator('.analytics').getByRole('alert').first()).toBeVisible();
      const exportCsv = page.locator('.analytics').getByRole('button', { name: 'CSV 저장', exact: true });
      await expect(exportCsv).toBeDisabled();
      await expect(page.getByLabel('사용자 단가 모델', { exact: true })).toHaveValue('retained-price-draft');
      await expect(page.getByLabel('입력 단가', { exact: true })).toHaveValue('42');
      await page.locator('nav').getByRole('button', { name: '대시보드', exact: true }).click();
      await page.locator('nav').getByRole('button', { name: '사용량·비용', exact: true }).click();
      await expect(page.getByLabel('사용자 단가 모델', { exact: true })).toHaveValue('retained-price-draft');
      await expect(exportCsv).toBeEnabled();
    } else if (id === 'cli-settings-scope') {
      await settings();
      const scopes = page.getByLabel('CLI 설정 적용 범위',{exact:true});
      await expect(scopes).toBeEnabled();
      const a = await invoke({type:'account.add',provider:'codex',name:'Picker account'});
      writeFileSync(join(a.directory,'.fixture-auth.json'),'{}'); await invoke({type:'account.refresh',id:a.id});
      await page.getByRole('group',{name:'공통 설정 서비스',exact:true}).getByRole('button',{name:'Codex',exact:true}).click();
      await expect(scopes.locator('option').filter({hasText:'Picker account'})).toHaveCount(1);
      await page.locator('nav').getByRole('button',{name:/^작업 세션/}).click();
      await page.locator('header').getByRole('button',{name:'새 작업',exact:true}).click();
      const project=join(root,'Owned picker directory');mkdirSync(project);
      await app.evaluate(({dialog},path)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[path]});},project);
      await page.getByRole('dialog').getByRole('button',{name:'선택',exact:true}).click();
      await expect(page.getByLabel('프로젝트 폴더',{exact:true})).toHaveValue(project);
      await page.getByRole('dialog').getByRole('button',{name:'세션 시작',exact:true}).click();
      await expect.poll(async()=>(await snapshot()).sessions.find(item=>item.kind==='work')?.cwd,{timeout:30000}).toBe(realpathSync(project));
      observations.push({developmentStrictMode:!!developmentServer,cliSettingsReady:true,selectedFolderUsed:true});
    } else if (id === 'archived-session-switch') {
      const source = await invoke({type:'account.add',provider:'codex',name:'Archived owner'});
      const target = await invoke({type:'account.add',provider:'codex',name:'Switch owner'});
      for (const account of [source,target]) {
        writeFileSync(join(account.directory,'.fixture-auth.json'),'{}'); await invoke({type:'account.refresh',id:account.id});
      }
      const one = await invoke({type:'session.start',id:source.id,cwd:root,name:'Archive basis'});
      await invoke({type:'session.stop',id:one.id}); await app.close(); app=null;
      const file = join(root,'.swapdesk/state.json'), saved = JSON.parse(readFileSync(file,'utf8'));
      const sample = saved.sessions.find(item=>item.id===one.id);
      const sessions = Array.from({length:10066},(_,i)=>({...sample,id:randomUUID(),name:'Owned '+i,nativeId:null,
        codexBinding:undefined,transcript:null,hasInput:false,state:'stopped',archivedAt:i<10001 ? Date.now() : undefined}));
      const nativeId=randomUUID(), folder=join(source.directory,'sessions');
      const transcript=join(folder,`rollout-${nativeId}.jsonl`);
      const original=JSON.stringify({type:'session_meta',payload:{id:nativeId,cwd:root,source:'cli'}})+'\n';
      mkdirSync(folder,{recursive:true}); writeFileSync(transcript,original,{flag:'wx'});
      Object.assign(sessions[0],{nativeId,transcript});
      saved.sessions=sessions; writeFileSync(file,JSON.stringify(saved)); await launch();
      await page.locator('nav').getByRole('button',{name:/^계정 /}).click();
      const card=page.locator('.account-card').filter({has:page.getByRole('heading',{name:target.name,exact:true})});
      await card.getByRole('button',{name:'작업 가져오기',exact:true}).click();
      const boxes=page.getByRole('dialog').getByRole('checkbox');
      await expect(boxes).toHaveCount(0);
      await expect(page.getByRole('dialog')).toContainText('다른 Codex 계정에서 실행 중인 작업이 없습니다.');
      await app.evaluate(() => globalThis.rendererSnapshot(true));
      await expect(boxes).toHaveCount(65);
      for(let i=0;i<64;i++) await boxes.nth(i).check();
      await expect(boxes.nth(64)).toBeDisabled();
      await boxes.nth(0).uncheck(); await expect(boxes.nth(64)).toBeEnabled();
      await broadcast();
      await expect(boxes).toHaveCount(0);
      await expect(page.getByRole('dialog').getByRole('button',{name:'선택한 작업 전환 확인',exact:true})).toBeDisabled();
      await page.keyboard.press('Escape');
      await page.locator('nav').getByRole('button',{name:/^작업 세션/}).click();
      await page.getByRole('button',{name:'보관함',exact:true}).click();
      assert.ok(await page.locator('.session-item').count()<100);
      const search=page.getByLabel('작업 세션 검색');
      await search.fill('Owned 0'); await expect(page.locator('.session-item')).toHaveCount(1);
      await page.getByRole('button',{name:'검색 결과에서 1개 정리',exact:true}).click();
      await expect(page.getByRole('dialog')).toContainText('검색에 맞는 종료된 보관 세션');
      await expect(page.getByRole('dialog')).toContainText('대화 파일은 남습니다.');
      await page.getByRole('dialog').getByRole('button',{name:'취소',exact:true}).click();
      assert.equal(await commands('session.removeMany'),0);
      await search.fill('');
      await page.getByRole('button',{name:'종료된 보관 세션 정리',exact:true}).click();
      await expect(page.getByRole('dialog')).toContainText('10001');
      await expect(page.getByRole('dialog')).toContainText('대화 파일은 남습니다.');
      await invoke({type:'session.archive',id:sessions[10001].id});
      await page.getByRole('dialog').getByRole('button',{name:'확인',exact:true}).click();
      await expect(page.getByRole('dialog')).toHaveCount(0,{timeout:30000});
      assert.equal(await commands('session.removeMany'),2);
      await restart();
      const retained=(await snapshot()).sessions;
      assert.deepEqual(retained.map(s=>s.id).sort(), sessions.slice(10001).map(s=>s.id).sort());
      assert.equal(readFileSync(transcript,'utf8'),original);
      observations.push({batchRemovals:2,confirmedCount:10001,stoppedCandidates:0,simulatedLiveChoiceLimit:64,newlyArchivedRetained:true,transcriptRetained:true});
    } else if (id === 'goal-switch') {
      const addReady = async name => {
        const a = await invoke({type:'account.add',provider:'codex',name});
        writeFileSync(join(a.directory,'.fixture-auth.json'),'{}');
        const state = await invoke({type:'account.refresh',id:a.id});
        const ready = state.accounts.find(account => account.id === a.id);
        assert.equal(ready.auth,'connected');
        assert.equal(ready.subscription,true);
        return ready;
      };
      const source = await addReady('Goal source');
      // Direct IPC bypasses the dashboard's busy check. Join the startup refresh if it is running.
      const refresh = await invoke({type:'accounts.refresh'});
      assert.deepEqual(refresh.results, [{accountId:source.id,status:'success'}]);
      const task = await invoke({type:'session.start',id:source.id,cwd:root,name:'Goal continuity'});
      await expect.poll(async () => (await invoke({type:'session.buffer',id:task.id})).data).toContain('TEST TERMINAL');
      await sendOwnedInput(invoke, task.id, 'Owned first turn\r');
      let nativeId;
      await expect.poll(async () => {
        const session = (await snapshot()).sessions.find(item=>item.id===task.id);
        nativeId = session.nativeId;
        return !!nativeId && session.codexBinding?.status === 'verified' && session.state === 'idle';
      }, {timeout:30000}).toBe(true);
      const target = await addReady('Goal destination');
      const shared = join(root,'.swapdesk/workspaces/codex');
      const relative = readdirSync(join(shared,'sessions'),{recursive:true}).find(file=>file.endsWith(nativeId+'.jsonl'));
      assert.ok(relative);
      mkdirSync(join(target.directory,'sessions'),{recursive:true});
      writeFileSync(join(target.directory,'sessions','rollout-'+nativeId+'.jsonl'), readFileSync(join(shared,'sessions',relative)));
      const setupGoal = (directory, objective, used) => {
        const path = join(directory,'goals_1.sqlite'), fresh = !existsSync(path), db = new DatabaseSync(path);
        try {
          if (fresh) db.exec(readFileSync(resolve('tests/fixtures/codex-goals.sql'),'utf8'));
          db.prepare('INSERT INTO thread_goals VALUES (?,?,?,?,?,?,?,?,?)').run(nativeId,randomUUID(),objective,'active',50000,used,8,1000,2000);
        } finally { db.close(); }
      };
      setupGoal(shared,'Shared goal objective',40); setupGoal(target.directory,'Selected account objective',51);
      mkdirSync(join(target.directory,'agents'),{recursive:true});
      writeFileSync(join(shared,'agents','goal-review.md'),'shared file');
      writeFileSync(join(target.directory,'agents','goal-review.md'),'private file');
      await page.locator('nav').getByRole('button',{name:/^계정 /}).click();
      await page.getByRole('button',{name:target.name+' 설정',exact:true}).click();
      const panel = page.getByRole('region',{name:'공통 파일 충돌',exact:true});
      await panel.getByRole('button',{name:'공통 파일 충돌 확인',exact:true}).click();
      const apply = panel.getByRole('button',{name:'선택한 내용으로 계속',exact:true});
      await expect(apply).toBeDisabled(); await expect(panel).toContainText('agents/goal-review.md');
      for (const [language, units] of [['en','Tokens 51 / 50,000'], ['zh-CN','令牌 51 / 50,000'], ['ko','토큰 51 / 50,000']]) {
        await invoke({type:'settings.update',settings:{language}});
        const option = page.getByRole('dialog').getByRole('radio',{name:/Selected account objective/});
        await expect(option).toHaveAccessibleName(new RegExp(units));
        await expect(option).toHaveAccessibleName(/goals_1.sqlite/);
      }
      await panel.getByRole('radio',{name:/계정 원본.*Selected account objective/}).check();
      await apply.click();
      await expect(panel).toContainText('확인된 공통 파일 충돌이 없습니다.');
      const readGoal = () => {
        const db = new DatabaseSync(join(shared,'goals_1.sqlite'),{readOnly:true});
        try { return {...db.prepare('SELECT objective,tokens_used FROM thread_goals WHERE thread_id=?').get(nativeId)}; } finally { db.close(); }
      };
      assert.deepEqual(readGoal(),{objective:'Selected account objective',tokens_used:51});
      assert.equal(readFileSync(join(target.directory,'agents','goal-review.md'),'utf8'),'shared file');
      const preview = await invoke({type:'session.switch.preview',targetId:target.id,sessionIds:[task.id]});
      assert.equal(preview.sessions[0].eligible,true,preview.sessions[0].reason);
      await invoke({type:'session.switch.execute',previewId:preview.id,revision:preview.revision});
      await expect.poll(async () => (await invoke({type:'session.buffer',id:task.id})).data).toContain('Conversation resumed.');
      assert.deepEqual(readGoal(),{objective:'Selected account objective',tokens_used:51});
      observations.push({goal:'account',normalFile:'shared',resumed:true});
    } else if (id === 'price-history') {
      const values = input => [{provider:'codex',model:'owned-unit-price',input,output:1,cacheRead:1,cacheWrite5m:1,cacheWrite1h:1}];
      const first = await invoke({type:'analytics.prices.update',expected:0,overrides:values(1)});
      for(let revision=1; revision<130; revision++) await invoke({type:'analytics.prices.update',expected:revision,overrides:values(revision+1)});
      await page.locator('nav').getByRole('button',{name:'사용량·비용',exact:true}).click();
      const versions = page.getByLabel('분석 가격 버전',{exact:true});
      await page.getByRole('button',{name:'이전 가격 버전',exact:true}).click();
      await versions.selectOption(first.activeVersion);
      await expect(versions).toHaveValue(first.activeVersion);
      const receipt = page.getByLabel('표시된 조회 조건',{exact:true});
      await expect(receipt.locator('code')).toHaveText(first.activeVersion);
      await expect(receipt.locator('time[datetime]')).toHaveCount(2);
      const report = await invoke({type:'analytics.get',query:{from:Date.now()-86400000,to:Date.now(),allDevices:false,priceVersion:first.activeVersion}});
      assert.equal(report.priceVersion,first.activeVersion);
      await page.getByText('가격 기준과 수집 범위',{exact:true}).click();
      for (const [provider,name] of [['claude','Claude'],['codex','OpenAI']]) {
        const price = report.prices.find(row => row.provider === provider);
        assert.ok(price?.source.startsWith('https://'));
        await page.getByRole('button',{name:name+' 공식 가격표 주소 복사',exact:true}).click();
        await expect.poll(()=>app.evaluate(({clipboard})=>clipboard.readText())).toBe(price.source);
      }
      observations.push({revisions:130,oldestSelected:true,reportVersion:report.priceVersion,copiedOfficialUrls:2});
    } else if (id === 'login-clipboard') {
      const account = await invoke({ type: 'account.add', provider: 'claude', name: 'Owned login clipboard' });
      writeFileSync(join(account.directory, '.fixture-login-mode'), 'code');
      await page.locator('nav').getByRole('button', { name: /^계정 / }).click();
      await page.locator('.account-card').getByRole('button', { name: '로그인 연결', exact: true }).click();
      const code = page.getByLabel('인증 코드', { exact: true });
      await expect(code).toBeVisible();
      await invoke({ type: 'clipboard.copy', text: 'owned-stale-code' });
      await gate('clipboard.read');
      await page.getByRole('button', {name: '붙여넣기', exact: true}).click(); await entered();
      await code.fill('fixture-pasted-code#state');
      await release(); await finished();
      await expect(code).toHaveValue('fixture-pasted-code#state');
      await page.getByRole('button', { name: '코드 제출', exact: true }).click();
      await expect.poll(() => existsSync(join(account.directory, '.fixture-code-received'))).toBe(true);
      await expect.poll(async () => (await snapshot()).accounts.find(a => a.id === account.id)?.auth).toBe('connected');
      assert.doesNotMatch(readFileSync(join(root, '.swapdesk/state.json'), 'utf8'), /owned-stale-code|fixture-pasted-code#state/);
      observations.push({ lateClipboard: 'discarded', codeAcceptedByFixture: true, persistedCode: false });
    } else if (id === 'login-input') {
      const account = await invoke({ type: 'account.add', provider: 'codex', name: 'Input ownership' });
      await page.locator('nav').getByRole('button', { name: /^계정 / }).click();
      await gate('account.login');
      await page.locator('.account-card').getByRole('button', { name: '로그인 연결', exact: true }).click();
      await entered(); await page.locator('nav').getByRole('button', { name: '활동 기록', exact: true }).click();
      await release(); await finished();
      await expect.poll(async () => (await snapshot()).accounts.find(a => a.id === account.id)?.auth).toBe('connected');
      await expect(page.getByRole('heading', { name: '활동 기록.', exact: true })).toBeVisible();
      await page.locator('nav').getByRole('button', { name: /^작업 세션/ }).click();
      await page.locator('header').getByRole('button', { name: '새 작업', exact: true }).click();
      await page.getByLabel('프로젝트 폴더', { exact: true }).fill(root);
      await page.getByRole('dialog').getByRole('button', { name: '세션 시작', exact: true }).click();
      await expect(page.locator('.xterm-rows:visible')).toContainText('TEST TERMINAL');
      const paste = value => page.locator('.xterm-helper-textarea:visible').evaluate((element, text) => {
        const transfer = new DataTransfer(); transfer.setData('text/plain', text);
        element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
      }, value);
      const messages = ['a'.repeat(50_000), 'b'.repeat(49_999) + '🌊', 'after paste'];
      for (const message of messages) {
        await paste(message); await page.locator('.xterm-helper-textarea:visible').press('Enter');
      }
      const received = () => {
        const dir = join(account.directory, 'sessions');
        return readdirSync(dir, { recursive: true }).filter(file => file.endsWith('.jsonl'))
          .flatMap(file => readFileSync(join(dir, file), 'utf8').trim().split('\n').map(line => JSON.parse(line)))
          .filter(row => row.payload?.type === 'user_message').map(row => row.payload.message);
      };
      await expect.poll(() => received().length, {timeout: 30000}).toBe(messages.length);
      assert.deepEqual(received(), messages);
      await expect(page.getByRole('button', { name: '다시 연결', exact: true })).toHaveCount(0);
      const session = (await snapshot()).sessions.find(s => s.kind === 'work');
      const terminalNode = await page.locator('.xterm:visible').elementHandle();
      await invoke({ type: 'session.stop', id: session.id });
      await expect(page.getByRole('button', { name: '재접속', exact: true })).toBeVisible();
      assert.equal(await terminalNode.evaluate(node => node.isConnected), true);
      const before = await commands('session.input');
      await paste('closed');
      await invoke({ type: 'snapshot' });
      assert.equal(await commands('session.input'), before);
      observations.push({ lateReplyPage: 'activity', pasteLengths: messages.map(value => value.length), stoppedInputCalls: 0 });
    } else if (id === 'session-start-dialog') {
      const account = await invoke({ type: 'account.add', provider: 'codex', name: 'Owned dialogs' });
      const other = await invoke({ type: 'account.add', provider: 'codex', name: 'Alternate launch' });
      for (const item of [account, other]) {
        writeFileSync(join(item.directory, '.fixture-auth.json'), '{}'); await invoke({ type: 'account.refresh', id: item.id });
      }
      await page.locator('nav').getByRole('button', { name: /^작업 세션/ }).click();
      await page.locator('header').getByRole('button', { name: '새 작업', exact: true }).click();
      const choice = page.getByRole('dialog').getByLabel('계정', { exact: true });
      await expect(choice).toHaveValue(account.id);
      await choice.selectOption(other.id);
      const starting = await gate('session.start');
      await page.getByLabel('프로젝트 폴더', { exact: true }).fill(root);
      await page.getByRole('dialog').getByRole('button', { name: '세션 시작', exact: true }).click(); await entered();
      await expect(choice).toBeDisabled();
      await expect(page.getByLabel('세션 이름', { exact: true })).toBeDisabled();
      await expect(page.getByLabel('프로젝트 폴더', { exact: true })).toBeDisabled();
      await expect(page.getByRole('dialog').locator('button[type="submit"]')).toBeDisabled();
      assert.equal(disk().sessions.find(s => s.kind === 'work')?.accountId, other.id);
      await page.keyboard.press('Escape');
      await page.locator('header').getByRole('button', { name: '새 작업', exact: true }).click();
      await choice.selectOption(other.id);
      await page.getByRole('dialog').getByRole('textbox', { name: '세션 이름', exact: true }).fill('Newer launch draft');
      await release(starting); await finished(starting);
      await expect(page.getByRole('dialog').getByRole('textbox', { name: '세션 이름', exact: true })).toHaveValue('Newer launch draft');
      await page.keyboard.press('Escape');
      await page.locator('nav').getByRole('button', { name: /^계정 / }).click(); await page.getByRole('button', { name: 'Owned dialogs 설정', exact: true }).click();
      await page.getByLabel('구독 갱신일 · 수동 기록', { exact: true }).fill('2028-02-29');
      const saving = await gate('account.update');
      await page.getByRole('dialog').getByRole('button', { name: '설정 저장', exact: true }).click(); await entered();
      await expect(page.getByLabel('표시 이름', { exact: true })).toBeDisabled();
      await expect(page.getByLabel('구독 갱신일 · 수동 기록', { exact: true })).toBeDisabled();
      await page.keyboard.press('Escape'); await page.getByRole('button', { name: 'Owned dialogs 설정', exact: true }).click();
      await page.getByLabel('표시 이름', { exact: true }).fill('Newer detail draft');
      await release(saving); await finished(saving);
      await expect(page.getByLabel('표시 이름', { exact: true })).toHaveValue('Newer detail draft');
    } else if (id === 'login-item-failure') {
      await settings();
      let general = page.locator('.settings-panel').filter({ has: page.getByRole('heading', { name: 'CLI 연결', exact: true }) });
      await app.evaluate(({ app }) => { app.setLoginItemSettings = () => { throw new Error('Owned OS apply failure'); }; });
      await general.getByRole('checkbox', { name: 'Mac 로그인 시 실행', exact: true }).check();
      await general.getByRole('button', { name: '설정 저장', exact: true }).click();
      await expect(general.getByRole('button', { name: '저장한 설정 다시 적용', exact: true })).toBeEnabled();
      await expect(general.getByRole('alert').filter({ hasText: 'Owned OS apply failure' })).toBeVisible();
      assert.equal(disk().settings.launchAtLogin, true);
      assert.ok(disk().settingsApplication?.pending.launchAtLogin);
      if (!process.env.SWAPDESK_APP) {
        keepLoginFailure = true; await restart(); await settings();
        general = page.locator('.settings-panel').filter({ has: page.getByRole('heading', { name: 'CLI 연결', exact: true }) });
      } else {
        observations.push({ pendingRestart: 'Not exercised in packaged app; startup OS interception is source-bootstrap only' });
      }
      await expect(general.getByRole('button', { name: '저장한 설정 다시 적용', exact: true })).toBeEnabled();
      const expectedFailure = keepLoginFailure ? 'Owned startup OS apply failure' : 'Owned OS apply failure';
      await expect(general.getByRole('alert').filter({ hasText: expectedFailure })).toBeVisible();
      assert.equal(disk().settingsApplication?.error, expectedFailure);
      assert.ok(disk().settingsApplication?.pending.launchAtLogin);
      const updatesBeforeRetry = await commands('settings.update');
      keepLoginFailure = false;
      await app.evaluate(({ app }) => {
        let openAtLogin = false;
        app.setLoginItemSettings = settings => { openAtLogin = settings.openAtLogin; };
        app.getLoginItemSettings = () => ({ openAtLogin, status: openAtLogin ? 'enabled' : 'not-registered' });
      });
      await general.getByRole('button', { name: '저장한 설정 다시 적용', exact: true }).click();
      await expect(general.getByRole('button', { name: '저장한 설정 다시 적용', exact: true })).toHaveCount(0);
      assert.equal(disk().settings.launchAtLogin, true);
      assert.equal(disk().settingsApplication, undefined);
      assert.equal(await commands('settings.update'), updatesBeforeRetry + 1);
    } else if (id === 'terminal-recovery') {
      const account = await invoke({ type: 'account.add', provider: 'codex', name: 'Recovering terminal' });
      writeFileSync(join(account.directory, '.fixture-auth.json'), '{}'); await invoke({ type: 'account.refresh', id: account.id });
      const work = await invoke({ type: 'session.start', id: account.id, cwd: root, name: 'Recovered work' });
      await gate('session.buffer', 'before', true);
      await page.locator('nav').getByRole('button', { name: /^작업 세션/ }).click();
      await page.locator('.session-list button').filter({ has: page.getByText(work.name, { exact: true }) }).click();
      await entered(); await release();
      await expect(page.locator('.terminal-error').getByRole('button', { name: '다시 연결', exact: true })).toBeVisible();
      await sendOwnedInput(invoke, work.id, '/status\r');
      await page.locator('.terminal-error').getByRole('button', { name: '다시 연결', exact: true }).click();
      await expect(page.locator('.terminal-error')).toHaveCount(0);
      const element = await page.locator('.xterm:visible').elementHandle();
      await page.locator('nav').getByRole('button', { name: '대시보드', exact: true }).click();
      await page.locator('nav').getByRole('button', { name: /^작업 세션/ }).click();
      assert.equal(await page.locator('.xterm:visible').evaluate((node, original) => node === original, element), true);
      const other = await invoke({ type: 'session.start', id: account.id, cwd: root, name: 'Other work' });
      await page.locator('.session-list button').filter({ has: page.getByText(other.name, { exact: true }) }).click();
      await page.locator('.session-list button').filter({ has: page.getByText(work.name, { exact: true }) }).click();
      assert.equal(await page.locator('.xterm:visible').evaluate((node, original) => node === original, element), true);
      for (let index = 0; index < 4; index++) {
        const extra = await invoke({ type: 'session.start', id: account.id, cwd: root, name: `Cache eviction ${index}` });
        await page.locator('.session-list button').filter({ has: page.getByText(extra.name, { exact: true }) }).click();
        await expect(page.locator('.xterm:visible')).toBeVisible();
        await expect.poll(() => page.locator('.xterm').count()).toBe(Math.min(4, index + 3));
      }
      await expect.poll(() => element.evaluate(node => node.isConnected)).toBe(false);
      await page.locator('.session-list button').filter({ has: page.getByText(work.name, { exact: true }) }).click();
      await expect(page.locator('.xterm:visible')).toBeVisible();
      assert.equal(await page.locator('.xterm:visible').evaluate((node, original) => node === original, element), false);
      const released = await page.evaluate(async id => {
        const canvas = [...document.querySelectorAll('.terminal-canvas')].find(element => element.getClientRects().length);
        const key = Object.keys(canvas).find(key => key.startsWith('__reactFiber$'));
        let owner, effect;
        for (let fiber = canvas[key]; fiber && !owner; fiber = fiber.return) {
          for (let hook = fiber.memoizedState; hook; hook = hook.next) {
            const candidate = hook.memoizedState;
            if (candidate?.deps?.[0] === id && typeof candidate.create === 'function') { owner = fiber; effect = candidate; break; }
          }
        }
        if (!effect) throw new Error('Actual Terminal lifecycle effect is unavailable');
        let canvasRef, openedRef;
        for (let hook = owner.memoizedState; hook; hook = hook.next) {
          const reference = hook.memoizedState;
          if (reference?.current === canvas) canvasRef = reference;
          if (reference?.current?.getSelection && reference.current.buffer) openedRef = reference;
        }
        if (!canvasRef || !openedRef) throw new Error('Actual Terminal lifecycle references are unavailable');
        const host = document.createElement('div'); host.style.width = '600px'; host.style.height = '300px'; document.body.append(host);
        const created = [];
        try {
          for (let attempt = 0; attempt < 12; attempt++) {
            host.hidden = attempt % 2 === 1; canvasRef.current = host;
            const cleanup = effect.create(), terminal = openedRef.current;
            terminal.resize(90, 30); terminal.reset(); terminal.write('queued terminal output\r\n'.repeat(1024)); created.push(terminal); cleanup();
            canvasRef.current = canvas;
          }
          await new Promise(resolve => setTimeout(resolve, 50));
          return created.filter(terminal => terminal._core._isDisposed).length;
        } finally { canvasRef.current = canvas; host.remove(); }
      }, work.id);
      assert.equal(released, 12, 'Evicted terminals must release their xterm resources after queued initialization');
    } else if (id === 'login-retry') {
      const account = await invoke({ type: 'account.add', provider: 'claude', name: 'Retried login' });
      const mode = join(account.directory, '.fixture-login-mode'); writeFileSync(mode, 'false-success');
      await page.locator('nav').getByRole('button', { name: /^계정 / }).click();
      await page.getByRole('button', { name: '로그인 연결', exact: true }).click();
      await expect(page.getByRole('heading', { name: '로그인 연결을 확인하지 못했습니다.', exact: true })).toBeVisible();
      const failed = (await snapshot()).sessions.find(session => session.kind === 'login' && session.accountId === account.id);
      writeFileSync(mode, 'code');
      await app.evaluate(() => {
        const sender = globalThis.rendererEvent.sender, send = sender.send.bind(sender);
        globalThis.rendererHeldSnapshots = [];
        globalThis.rendererHoldState = true;
        sender.send = (channel, ...args) => {
          if (globalThis.rendererHoldState && channel === 'relay:event' && args[0]?.type === 'state') { globalThis.rendererHeldSnapshots.push(args[0]); return; }
          return send(channel, ...args);
        };
        globalThis.rendererFlushState = () => {
          globalThis.rendererHoldState = false;
          const latest = globalThis.rendererHeldSnapshots.at(-1);
          if (latest) send('relay:event', latest);
          globalThis.rendererHeldSnapshots = [];
        };
      });
      await gate('session.restart', 'before');
      await page.getByRole('button', { name: '다시 로그인', exact: true }).click(); await entered(); await release(); await finished();
      const restarted = (await snapshot()).sessions.find(session => session.id === failed.id);
      assert.ok(restarted.startedAt > failed.startedAt);
      await expect(page.getByRole('heading', { name: '로그인 연결을 확인하지 못했습니다.', exact: true })).toBeVisible();
      await app.evaluate(() => globalThis.rendererFlushState());
      await expect(page.getByLabel('인증 코드', { exact: true })).toBeVisible();
      await page.getByLabel('인증 코드', { exact: true }).fill('fixture-pasted-code#state');
      await page.getByRole('button', { name: '코드 제출', exact: true }).click();
      await expect(page.getByRole('heading', { name: '계정.', exact: true })).toBeVisible();
      await expect(page.getByText('Retried login 로그인 완료', { exact: true })).toBeVisible();
      assert.equal((await snapshot()).sessions.find(session => session.id === failed.id).loginState, 'complete');
    } else throw new Error(`Unknown renderer case ${id}`);
    assert.deepEqual(errors, []);
    await page.screenshot({ animations: 'disabled', path: join(output, `${id}.png`) });
    results.push({ id, status: 'pass', observations, clipboard: await assertOwnedClipboard(app), fixtureOnly: true, realProviderTurns: 0, voiceOver: 'not run', appearanceWarning: id === 'appearance-save-warning' ? process.env.SWAPDESK_APP ? 'not run in packaged executable' : 'owned actual published-verified' : undefined, baseline: !!process.env.SWAPDESK_RENDERER_BASELINE_ROOT });
  } catch (error) {
    failure = error; await captureOwnedUIFailure({ app, page, root, output, error, rendererErrors: errors }); results.push({ id, status: 'fail', error: error.message, observations, baseline: !!process.env.SWAPDESK_RENDERER_BASELINE_ROOT });
    if (app) { try { results.at(-1).clipboard = await assertOwnedClipboard(app); } catch (error) { results.at(-1).clipboardError = error.message; } }
    if (page && !page.isClosed()) await page.screenshot({ animations: 'disabled', path: join(output, `${id}-failure.png`) });
  } finally {
    const child = app?.process(); let cleanupError;
    try { await cleanupOwnedResources([async () => { if (app) { try { await app.evaluate(() => { for (const gate of globalThis.rendererGates ?? []) gate.release?.(); globalThis.rendererFlush?.(); }); } finally { await app.close(); } } }], () => rmSync(root, { recursive: true, force: true }), failure); }
    catch (error) { cleanupError = error; }
    if (developmentServer) await developmentServer.close();
    results.at(-1).cleanup = { ownedRoot: root, rootRemoved: !existsSync(root), appExitCode: child?.exitCode, appSignal: child?.signalCode, error: cleanupError?.message };
    writeFileSync(join(output, 'result.json'), JSON.stringify(results, null, 2));
    if (cleanupError) throw cleanupError;
    if (existsSync(root)) throw new Error('Owned renderer fixture was not removed');
  }
}
console.log(JSON.stringify(results, null, 2));
if (results.some(result => result.status !== 'pass')) process.exitCode = 1;
