import { _electron as electron, expect } from '@playwright/test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { hiddenUI, installOwnedNetwork, ownedUIEnvironment, captureOwnedUIFailure } from './owned-ui-harness.mjs';
import { cleanupOwnedResources } from './owned-clipboard.mjs';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'swapdesk-background-ui-'))), output = resolve('artifacts/ui/background');
mkdirSync(output, { recursive: true });
const env = ownedUIEnvironment(root), stateFile = join(root, '.swapdesk/state.json'), state = JSON.parse(readFileSync(stateFile, 'utf8'));
state.settings = { ...state.settings, claudePath: resolve('tests/fixtures/fake-cli.mjs'), codexPath: resolve('tests/fixtures/fake-cli.mjs'), closeToTray: false };
writeFileSync(stateFile, JSON.stringify(state), { mode: 0o600 });
if (process.env.SWAPDESK_APP) env.SWAPDESK_DEV_URL = 'http://127.0.0.1:5178';
const shaderCaches = ['GPUCache', 'GraphiteDawnCache', 'DawnGraphiteCache', 'DawnWebGPUCache'].map(name => join(root, 'electron-data', name));
for (const path of shaderCaches) { mkdirSync(path, { recursive: true }); writeFileSync(join(path, 'data_0'), 'left by an earlier version'); }
let app, page, failure; const errors = [], samples = [];
const launch = async () => {
  app = await electron.launch({ executablePath: process.env.SWAPDESK_APP, args: process.env.SWAPDESK_APP ? [] : [resolve('.')], env });
  await installOwnedNetwork(app);
};
try {
  await launch(); page = await app.firstWindow(); page.setDefaultTimeout(15000); page.on('pageerror', error => errors.push(error.message));
  await expect(page.getByRole('heading', { name: '대시보드.' })).toBeVisible();
  await expect.poll(() => shaderCaches.filter(path => existsSync(path)), { message: 'Shader caches must not stay on disk' }).toEqual([]);
  const policy = await page.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute('content');
  const directives = Object.fromEntries(policy.split(';').map(item => item.trim().split(/\s+/)).map(([name, ...sources]) => [name, sources]));
  for (const name of ['frame-src', 'form-action']) assert.deepEqual(directives[name], ["'none'"]);
  assert.deepEqual(directives['connect-src'], ["'self'"]);
  await app.evaluate(({ ipcMain, BrowserWindow }, simulated) => {
    if (!process.env.SWAPDESK_TEST_ROOT) throw new Error('Background probe requires an owned root');
    // The dashboard has subscribed now. Establish the simulated foreground
    // before testing its first query, independently of when the document loaded.
    if (simulated) BrowserWindow.getAllWindows()[0].webContents.send('relay:event', { type: 'visibility', visible: true });
    const original = ipcMain._invokeHandlers.get('relay:command');
    globalThis.__backgroundProbe = { active: 0, maximum: 0, requests: 0, slow: true };
    ipcMain.removeHandler('relay:command');
    ipcMain.handle('relay:command', async function (...args) {
      const command = args[1];
      if (command?.type !== 'analytics.get') return Reflect.apply(original, this, args);
      const probe = globalThis.__backgroundProbe; probe.requests++; probe.active++; probe.maximum = Math.max(probe.maximum, probe.active);
      try { if (probe.slow) await new Promise(resolve => setTimeout(resolve, 6500)); return await Reflect.apply(original, this, args); }
      finally { probe.active--; }
    });
  }, hiddenUI);
  const probe = () => app.evaluate(() => globalThis.__backgroundProbe);
  await page.getByRole('navigation', { name: '주 메뉴' }).getByRole('button', { name: '사용량·비용', exact: true }).click();
  await expect.poll(probe).toMatchObject({ active: 1, maximum: 1, requests: 1 });
  await delay(11000);
  assert.equal((await probe()).maximum, 1, 'Slow analytics requests must not overlap');
  const setVisible = visible => app.evaluate(({ BrowserWindow }, { visible, hiddenUI }) => {
    const win = BrowserWindow.getAllWindows()[0];
    if (visible) globalThis.__backgroundProbe.slow = false;
    if (hiddenUI) win.webContents.send('relay:event', { type: 'visibility', visible });
    else if (visible) win.show();
    else win.hide();
  }, { visible, hiddenUI });
  await setVisible(false);
  await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible())).toBe(false);
  await expect.poll(async () => (await probe()).active).toBe(0);
  const hiddenRequests = (await probe()).requests;
  await delay(7000); assert.equal((await probe()).requests, hiddenRequests, 'Hidden windows must stop analytics polling');
  await setVisible(true);
  await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible())).toBe(!hiddenUI);
  await expect.poll(async () => (await probe()).requests).toBeGreaterThan(hiddenRequests);
  await expect(page.getByText('이 조건에 해당하는 기록이 없습니다.', { exact: true }).first()).toBeVisible();
  await page.getByRole('button', { name: '대시보드', exact: true }).click();
  const metrics = () => app.evaluate(({ app }) => app.getAppMetrics().map(({ pid, type, cpu, memory }) => ({ pid, type, cpuPercent: cpu.percentCPUUsage, workingSetKB: memory.workingSetSize })));
  await metrics();
  for (let index = 0; index < 4; index++) { await delay(15000); samples.push({ at: Date.now(), processes: await metrics() }); }
  if (process.platform === 'darwin') {
    // The drawing process must stay small while the screen keeps changing, as it does during terminal output.
    const gpu = samples.at(-1).processes.find(item => item.type === 'GPU').pid, used = [];
    await page.evaluate(() => {
      const line = Object.assign(document.createElement('p'), { id: 'fixture-redraw' }); document.querySelector('.page-heading').append(line);
      line.dataset.timer = String(setInterval(() => { line.textContent = String(performance.now()); }, 100));
    });
    for (let index = 0; index < 20; index++) {
      await delay(150);
      used.push(Number(/phys_footprint:\s*(\d+)/.exec(execFileSync('/usr/bin/footprint', ['-p', String(gpu), '-f', 'bytes'], { encoding: 'utf8' }))?.[1]) / 1048576);
    }
    await page.evaluate(() => { const line = document.querySelector('#fixture-redraw'); clearInterval(Number(line.dataset.timer)); line.remove(); });
    assert.ok(used.every(value => value > 0 && value < 300), `Redrawing one line kept ${Math.max(...used).toFixed(0)} MB in the GPU process`);
  }
  const invoke = command => page.evaluate(command => window.relay.invoke(command), command);
  const account = await invoke({ type: 'account.add', provider: 'codex', name: 'Window recovery' });
  writeFileSync(join(account.directory, '.fixture-auth.json'), '{}');
  await invoke({ type: 'account.refresh', id: account.id });
  const session = await invoke({ type: 'session.start', id: account.id, cwd: root, name: 'Renderer recovery PTY' });
  const starts = join(account.directory, '.fixture-session-starts.jsonl');
  await expect.poll(() => existsSync(starts)).toBe(true);
  const originalStarts = readFileSync(starts, 'utf8'), { pid } = JSON.parse(originalStarts.trim());
  assert.ok(Number.isInteger(pid) && pid > 1);
  process.kill(pid, 0);
  const usageButton = page.getByRole('navigation', { name: '주 메뉴' }).getByRole('button', { name: '사용량·비용', exact: true });
  await usageButton.focus();
  const appDocument = page.url(), localHelp = join(root, 'local-help.html');
  writeFileSync(localHelp, '<!doctype html><title>Local help</title>');
  const helpUrl = pathToFileURL(localHelp).href;
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0].webContents.once('will-frame-navigate', event => {
      globalThis.__observedDocumentNavigation = { url: event.url, blocked: event.defaultPrevented };
    });
  });
  await page.evaluate(url => { const link = document.createElement('a'); link.href = url; link.click(); }, helpUrl);
  await expect.poll(() => app.evaluate(() => globalThis.__observedDocumentNavigation)).toEqual({ url: helpUrl, blocked: true });
  await expect.poll(() => app.evaluate(({ BrowserWindow }) => {
    const contents = BrowserWindow.getAllWindows()[0].webContents;
    return { url: contents.getURL(), loading: contents.isLoadingMainFrame() };
  })).toEqual({ url: appDocument, loading: false });
  assert.equal(await page.evaluate(() => document.activeElement?.textContent?.trim()), '사용량·비용');
  // Electron cancels before a document commits. Send the key to the focused menu
  // without Playwright waiting for the canceled navigation before dispatch.
  const requestsBeforeKey = (await probe()).requests;
  await page.keyboard.press('Enter');
  await expect.poll(() => page.evaluate(() => document.querySelector('.analytics')?.checkVisibility())).toBe(true);
  await expect.poll(async () => (await probe()).requests).toBeGreaterThan(requestsBeforeKey);

  assert.equal(new URL(appDocument).protocol, 'file:');
  assert.equal((await invoke({ type: 'snapshot' })).sessions.find(work => work.id === session.id)?.accountId, account.id);
  await invoke({ type: 'settings.update', settings: { closeToTray: true } });
  // Only the timers started by closing the window run early.
  const closeWindow = async (reopen = false) => {
    await app.evaluate(({ app, BrowserWindow }, reopen) => {
      const original = globalThis.setTimeout;
      globalThis.setTimeout = (callback, ms, ...args) => original(callback, Math.min(ms, 200), ...args);
      try { BrowserWindow.getAllWindows()[0].close(); } finally { globalThis.setTimeout = original; }
      if (reopen) app.emit('activate', {}, true);
    }, reopen);
    await delay(1500);
    return app.evaluate(({ app, BrowserWindow }) => ({ loaded: !BrowserWindow.getAllWindows()[0].webContents.isCrashed(), renderers: app.getAppMetrics().filter(item => item.type === 'Tab').length }));
  };
  assert.deepEqual(await closeWindow(), { loaded: true, renderers: 1 }, 'Closing the window must keep a page the user has used');
  assert.equal(await page.evaluate(() => document.querySelector('.analytics')?.checkVisibility()), true);

  await app.evaluate(({ BrowserWindow }) => new Promise(resolve => {
    const contents = BrowserWindow.getAllWindows()[0].webContents;
    contents.once('render-process-gone', () => resolve(true));
    contents.forcefullyCrashRenderer();
  }));
  await app.evaluate(({ app }) => { app.emit('activate', {}, true); });
  await expect.poll(() => app.evaluate(async ({ BrowserWindow }) => {
    const contents = BrowserWindow.getAllWindows()[0].webContents;
    if (contents.isCrashed() || contents.isLoading()) return false;
    return contents.executeJavaScript("window.relay?.invoke({ type: 'snapshot' }).then(value => typeof value.appVersion === 'string')").catch(() => false);
  }), { timeout: 15000 }).toBe(true);
  const recovered = await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.getAllWindows()[0].webContents.executeJavaScript(
    `window.relay.invoke({type:'snapshot'}).then(snapshot => snapshot.sessions.find(session => session.id === ${JSON.stringify(id)}))`
  ), session.id);
  assert.equal(recovered.accountId, account.id);
  assert.ok(['starting', 'idle', 'busy'].includes(recovered.state));
  assert.equal(readFileSync(starts, 'utf8'), originalStarts);
  process.kill(pid, 0);
  assert.deepEqual(await closeWindow(), { loaded: false, renderers: 0 }, 'Closing the window must release a page that received no input');
  process.kill(pid, 0);
  await app.evaluate(({ app }) => { app.emit('activate', {}, true); });
  const heading = () => app.evaluate(({ BrowserWindow }) => {
    const contents = BrowserWindow.getAllWindows()[0].webContents;
    return contents.isCrashed() || contents.isLoading() ? '' : contents.executeJavaScript("document.querySelector('.page-heading h1')?.textContent ?? ''").catch(() => '');
  });
  await expect.poll(heading, { timeout: 15000 }).toBe('대시보드.');
  await app.evaluate(({ BrowserWindow }) => {
    const contents = BrowserWindow.getAllWindows()[0].webContents;
    contents.sendInputEvent({ type: 'mouseMove', x: 600, y: 400 });
    contents.sendInputEvent({ type: 'keyDown', keyCode: 'W', modifiers: ['meta'] });
  });
  assert.deepEqual(await closeWindow(), { loaded: false, renderers: 0 }, 'Moving the pointer or closing with the keyboard must not count as using the page');
  await app.evaluate(({ app }) => { app.emit('activate', {}, true); });
  await expect.poll(heading, { timeout: 15000 }).toBe('대시보드.');
  assert.deepEqual(await closeWindow(true), { loaded: true, renderers: 1 }, 'A window opened again in time must keep its page');
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Tab' }));
  assert.deepEqual(await closeWindow(), { loaded: true, renderers: 1 }, 'One key press must keep the page');
  const observed = await probe();
  // Quitting asks only while work is answering or waiting for a reply. A logout, a restart or a signal is never held up.
  const relay = command => app.evaluate(({ BrowserWindow }, command) => BrowserWindow.getAllWindows()[0].webContents.executeJavaScript(`window.relay.invoke(${JSON.stringify(command)})`), command);
  const answer = async id => {
    const buffer = () => relay({ type: 'session.buffer', id });
    await expect.poll(async () => (await buffer()).data, { timeout: 15000 }).toContain('\x1b]0;Ready');
    await relay({ type: 'session.input', id, generation: (await buffer()).generation, data: 'Keep answering\r' });
    await expect.poll(async () => (await relay({ type: 'snapshot' })).sessions.find(work => work.id === id).state, { timeout: 15000 }).toBe('busy');
  };
  // Without an answer the app stays open, so an unexpected question fails the wait for its exit.
  const holdQuestion = () => app.evaluate(({ dialog, BrowserWindow }) => {
    const [window] = BrowserWindow.getAllWindows(), hide = window.hide.bind(window), question = globalThis.__quitQuestion = { asked: [], hides: 0 };
    window.hide = () => { question.hides++; hide(); };
    dialog.showMessageBox = (parent, { message, buttons, cancelId, signal }) => new Promise(resolve => {
      question.asked.push({ message, buttons, owned: parent === window });
      question.answer = response => resolve({ response, checkboxChecked: false });
      signal.addEventListener('abort', () => question.answer(cancelId));
    });
  });
  const question = () => app.evaluate(() => { const { asked, hides } = globalThis.__quitQuestion; return { asked: asked.length, hides, last: asked.at(-1) }; });
  const exits = async trigger => {
    const closed = app.waitForEvent('close', { timeout: 20000 });
    await trigger(); await closed; app = null;
  };
  const quit = () => app.evaluate(({ app }) => { setImmediate(() => app.quit()); });
  await app.evaluate(({ app }) => { app.emit('activate', {}, true); });
  await expect.poll(heading, { timeout: 15000 }).toBe('대시보드.');
  writeFileSync(join(account.directory, '.fixture-session-mode'), 'delayed');
  const answering = await relay({ type: 'session.start', id: account.id, cwd: root, name: 'Answering work' });
  await answer(answering.id); await holdQuestion();
  await quit(); await expect.poll(question).toMatchObject({ asked: 1, hides: 0, last: { owned: true, message: '작업 1개가 답변 중이거나 응답을 기다리고 있습니다. 종료할까요?', buttons: ['종료', '메뉴 막대에 두기', '취소'] } });
  await quit(); await delay(300);
  await app.evaluate(() => { globalThis.__quitQuestion.answer(2); }); await delay(300);
  assert.deepEqual([(await question()).asked, (await question()).hides], [1, 0], 'A second request must not ask again, and Cancel must leave the window');
  await quit(); await expect.poll(async () => (await question()).asked).toBe(2);
  await app.evaluate(() => { globalThis.__quitQuestion.answer(1); });
  await expect.poll(async () => (await question()).hides).toBe(1);
  process.kill(pid, 0);
  await quit(); await expect.poll(async () => (await question()).asked).toBe(3);
  await exits(() => app.evaluate(({ powerMonitor }) => { setImmediate(() => powerMonitor.emit('shutdown')); }));
  const [interrupted] = JSON.parse(readFileSync(stateFile, 'utf8')).activities;
  assert.deepEqual([interrupted.title, interrupted.detail], ['앱을 종료해 답변 중이거나 응답을 기다리던 작업이 중단됐습니다.', `Answering work: ${root}`]);
  for (const stop of ['idle', 'answer', 'SIGTERM', 'shutdown']) {
    await launch(); await app.firstWindow(); await expect.poll(heading, { timeout: 15000 }).toBe('대시보드.');
    writeFileSync(join(account.directory, '.fixture-session-mode'), stop === 'idle' ? '' : 'delayed');
    let id;
    // The app checks its accounts as it opens and starts no work meanwhile.
    await expect(async () => { ({ id } = await relay({ type: 'session.start', id: account.id, cwd: root, name: `Work before ${stop}` })); }).toPass({ timeout: 20000 });
    if (stop !== 'idle') await answer(id);
    else await expect.poll(async () => (await relay({ type: 'snapshot' })).sessions.find(work => work.id === id).state, { timeout: 15000 }).toBe('idle');
    await holdQuestion();
    if (stop === 'answer') { await quit(); await expect.poll(async () => (await question()).asked).toBe(1); }
    await exits(stop === 'idle' ? quit : stop === 'answer' ? () => app.evaluate(() => { setImmediate(() => globalThis.__quitQuestion.answer(0)); }) : stop === 'SIGTERM' ? () => app.process().kill('SIGTERM')
      : () => app.evaluate(({ app, powerMonitor }) => { setImmediate(() => { powerMonitor.emit('shutdown'); app.quit(); }); }));
  }
  assert.deepEqual(errors, []);
  const visibility = hiddenUI ? 'simulated renderer visibility (window always hidden)' : 'native window hide/show';
  writeFileSync(join(output, 'result.json'), JSON.stringify({ status: 'pass', visibility, probe: observed, idleSeconds: 60, samples, activePtySurvivedRendererRecovery: true, providerTurns: 0 }, null, 2));
  console.log(`PASS: slow analytics requests do not overlap; ${visibility} stops and refreshes polling; 60-second owned idle resource samples saved; closing the window releases an unused page and keeps a used one; quitting asks only about work that is answering or waiting; provider requests 0.`);
} catch (error) {
  failure = error; await captureOwnedUIFailure({ app, page, root, output, error, rendererErrors: errors }); throw error;
} finally { await cleanupOwnedResources([() => app?.close()], () => rmSync(root, { recursive: true, force: true }), failure); }
