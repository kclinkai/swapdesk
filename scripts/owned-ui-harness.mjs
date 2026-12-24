import { expect } from '@playwright/test';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { closeWithoutQuestion, installOwnedClipboard } from './owned-clipboard.mjs';
import { createRequire } from 'node:module';

const ownedRequire = createRequire(import.meta.url);

export function ownedNetworkOptions(options = {}) {
  return { undiciPath: process.env.SWAPDESK_TEST_UNDICI_PATH || ownedRequire.resolve('undici'), ...options };
}

export async function installOwnedNetworkInMain(_, { undiciPath, allowLoopback = false }) {
  // Inspector evaluation can interrupt fs stat conversion; run fixture I/O on the normal event loop.
  await new Promise(resolve => setImmediate(resolve));
  const fs = process.getBuiltinModule('fs'), root = process.env.SWAPDESK_TEST_ROOT;
  if (!root || !fs.lstatSync(root).isDirectory() || fs.statSync(root).uid !== process.getuid()) throw new Error('Network isolation requires an owned test root');
  const require = process.getBuiltinModule('module').createRequire(undiciPath);
  const { MockAgent, setGlobalDispatcher, getGlobalDispatcher } = require(undiciPath);
  const previous = globalThis.__swapdeskOwnedNetwork;
  const agent = new MockAgent(); agent.disableNetConnect();
  if (allowLoopback) agent.enableNetConnect(host => /^127\.0\.0\.1:\d+$/.test(host));
  setGlobalDispatcher(agent); globalThis.__swapdeskOwnedNetwork = { agent };
  if (getGlobalDispatcher() !== agent || globalThis[Symbol.for('undici.globalDispatcher.1')] !== agent || globalThis[Symbol.for('undici.globalDispatcher.2')] !== agent) throw new Error('Owned Undici dispatcher was not installed');
  await previous?.agent.close();
  return { isolated: true, allowLoopback };
}

export const hiddenUI = process.env.SWAPDESK_TEST_HIDDEN === '1';
const checkedHiddenApps = new WeakSet();

export function hiddenUIEnvironment(root, binary = process.env.SWAPDESK_APP) {
  if (!hiddenUI) return {};
  const info = lstatSync(root);
  if (!info.isDirectory() || info.uid !== process.getuid() || !realpathSync(root).startsWith(realpathSync(tmpdir()) + sep))
    throw new Error('Hidden UI requires an owned temporary directory');
  // An older build ignores the flag and opens a normal window. Refuse it before launch.
  const entry = 'dist-electron/main.cjs';
  const bundles = binary
    ? [ownedRequire('@electron/asar').extractFile(join(dirname(dirname(realpathSync(binary))), 'Resources/app.asar'), entry)]
    : [readFileSync(resolve(entry))];
  if (!binary && process.env.SWAPDESK_RENDERER_BASELINE_ROOT)
    bundles.push(readFileSync(resolve(process.env.SWAPDESK_RENDERER_BASELINE_ROOT, entry)));
  if (bundles.some(bundle => !bundle.includes('SWAPDESK_TEST_HIDDEN') || !bundle.includes('prohibited')))
    throw new Error('Selected Electron build does not support hidden UI tests');
  return { SWAPDESK_TEST_HIDDEN: '1' };
}

async function verifyHiddenUI(instance) {
  await installOwnedClipboard(instance);
  await instance.firstWindow();
  await instance.evaluate(({ app, BrowserWindow }) => {
    const windows = BrowserWindow.getAllWindows(), win = windows[0];
    if (!process.env.SWAPDESK_TEST_ROOT || process.env.SWAPDESK_TEST_HIDDEN !== '1' ||
        windows.length !== 1 || win.isVisible() || win.isFocused() || win.isFocusable() ||
        BrowserWindow.getFocusedWindow() || win.webContents.backgroundThrottling ||
        (process.platform === 'darwin' && app.isActive())) throw new Error('Hidden Electron window isolation failed');
    // The real window stays hidden. Drive only the renderer's foreground work,
    // including after a reload, without changing BrowserWindow.isVisible().
    const contents = win.webContents;
    const foreground = () => contents.send('relay:event', { type: 'visibility', visible: true });
    contents.on('did-finish-load', foreground);
    if (!contents.isLoadingMainFrame() && contents.getURL()) foreground();
  });
  console.log('Hidden Electron fixture: non-focusable window, activation and show guarded. Renderer visibility simulated.');
}

export async function installOwnedNetwork(app, options) {
  const receipt = await app.evaluate(installOwnedNetworkInMain, ownedNetworkOptions(options));
  closeWithoutQuestion(app);
  if (hiddenUI && !checkedHiddenApps.has(app)) {
    await verifyHiddenUI(app);
    checkedHiddenApps.add(app);
  }
  return receipt;
}

/** Launch arguments that give one process another Mac language. */
export const macLanguage = tag => ['-AppleLanguages', `(${tag})`];

export function ownedUIEnvironment(root, extra = {}, language = 'ko') {
  if (!root) throw new Error('Electron fixture requires an owned test root');
  const hidden = hiddenUIEnvironment(root);
  // Existing functional fixtures explicitly use Korean. Fresh-install locale
  // checks pass null and name the language of the Mac with macLanguage.
  const file = join(root, '.swapdesk', 'state.json');
  if (language && !existsSync(file)) {
    mkdirSync(join(root, '.swapdesk'), {recursive:true, mode:0o700});
    writeFileSync(file, JSON.stringify({version:2,accounts:[],sessions:[],active:{},activities:[],settings:{language,automaticUpdateChecks:false,autoDownloadUpdates:false},notifications:[],switchOperations:[],recentProjects:[]}), {mode:0o600});
  }
  // The app looks here first for the browser of an account's web window, so a test never opens the browser of this Mac.
  const browser = join(root, 'Applications/Google Chrome.app/Contents/MacOS');
  mkdirSync(browser, { recursive: true });
  writeFileSync(join(browser, 'Google Chrome'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const env = { ...process.env, ...extra, ...hidden, SWAPDESK_TEST_ROOT: root };
  delete env.ELECTRON_RUN_AS_NODE; delete env.SWAPDESK_DEV_URL;
  return env;
}

export async function observeOwnedCommands(app) {
  await installOwnedNetwork(app);
  await expect.poll(() => app.evaluate(({ ipcMain }) => ipcMain._invokeHandlers.has('relay:command')), { timeout: 15000 }).toBe(true);
  await app.evaluate(observeOwnedCommandsInMain);
}

export function observeOwnedCommandsInMain({ ipcMain }) {
  if (!process.env.SWAPDESK_TEST_ROOT) throw new Error('IPC observation requires an owned test root');
  if (globalThis.__swapdeskOwnedCommands) return;
  const handler = ipcMain._invokeHandlers.get('relay:command');
  if (!handler) throw new Error('Owned IPC handler is unavailable');
  const records = []; globalThis.__swapdeskOwnedCommands = records;
  ipcMain.removeHandler('relay:command');
  ipcMain.handle('relay:command', async function (...args) {
    const command = args[1];
    // The terminal reports focus on its own when the CLI asks for it, so that is not typed input.
    const type = command?.type === 'session.input' && /^\x1b\[[IO]$/.test(command.data) ? 'session.focus-report' : command?.type;
    const record = { sequence: records.length, type, settled: false };
    if (command?.type === 'session.restart') record.sessionId = command.id;
    records.push(record);
    const started = performance.now();
    Object.defineProperty(record, 'started', { value: started });
    try { const result = await Reflect.apply(handler, this, args);
      record.status = result?.ok === false ? 'rejected' : 'fulfilled';
      if (result?.ok === false) record.message = result.error?.message;
      if (record.type === 'codexStorage.scan' && result?.ok) {
        const { issue, rows, unreadable } = result.value;
        const counts = {};
        for (const row of rows) {
          const reason = row.reason ?? (row.kept ? 'kept' : row.pinLocked ? 'locked' : 'eligible');
          counts[reason] = (counts[reason] ?? 0) + 1;
        }
        record.scan = { issue: issue ?? null, unreadable, counts };
      }
      return result; }
    catch (error) { record.status = 'rejected'; record.message = error?.message; throw error; }
    finally { record.elapsedMs = Math.round(performance.now() - started); record.settled = true; }
  });
}

export async function clickOwnedCommand(app, button, type, { timeout = 5000, waitForEnabled = true, sessionId } = {}) {
  const before = await app.evaluate(() => globalThis.__swapdeskOwnedCommands.length);
  const element = waitForEnabled ? await button.elementHandle() : null;
  if (waitForEnabled && !element) throw new Error('Owned command button is unavailable');
  await button.click();
  let receipt;
  await expect.poll(async () => {
    receipt = await app.evaluate((_, { before, type, sessionId }) => globalThis.__swapdeskOwnedCommands.find(record =>
      record.sequence >= before && record.type === type && (sessionId === undefined || record.sessionId === sessionId)), { before, type, sessionId });
    return receipt?.settled === true;
  }, { timeout }).toBe(true);
  if (element) await expect.poll(() => element.evaluate(button => button.isConnected && !button.disabled), { timeout }).toBe(true);
  return receipt;
}

export async function restartOwnedSession(app, page, sessionId) {
  const button = page.getByRole('button', { name: '이어가기', exact: true });
  const receipt = await clickOwnedCommand(app, button, 'session.restart', { timeout: 30000, waitForEnabled: false, sessionId });
  expect(receipt.status, receipt.message).toBe('fulfilled');
}

function redact(value) {
  if (typeof value === 'string') return value.replace(/Bearer\s+\S+/gi, 'Bearer [redacted]').replace(/https?:\/\/[^\s"<>]+/g, url => url.split(/[?#]/)[0]).replace(/\b(?:sk-ant-|sk-)[A-Za-z0-9_-]+/g, '[redacted]');
  if (Array.isArray(value)) return value.map(redact);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => !/token|credential|authorization|secret|oauth|codechallenge/i.test(key)).map(([key, item]) => [key, redact(item)]));
}

async function evidenceWithin(promise) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Owned failure evidence readback exceeded 2 seconds')), 2000); })]); }
  finally { clearTimeout(timer); }
}

export async function captureOwnedUIFailure({ app, page, root, output, error, rendererErrors = [] }) {
  mkdirSync(output, { recursive: true });
  const evidence = { error: error?.message, rendererErrors, journals: [] };
  const journals = join(root, '.swapdesk/terminal-recovery/transactions');
  try {
    evidence.journals = readdirSync(journals).filter(name => /^[a-f0-9-]{36}\.intent\.json$/.test(name)).map(name => {
      try { const id = name.slice(0, 36), record = JSON.parse(readFileSync(join(journals, name), 'utf8'));
        const phase = JSON.parse(readFileSync(join(journals, id, 'journal.json'), 'utf8'));
        return { file: name, id, phase: phase.phase, action: record.action, publication: phase.publication, step: phase.step, error: phase.error }; }
      catch (error) { return { file: name, readError: error.message }; }
    });
  } catch (error) { if (error.code !== 'ENOENT') evidence.journalError = error.message; }
  if (app) {
    try {
      evidence.commands = await evidenceWithin(app.evaluate(() => {
        const now = performance.now();
        return globalThis.__swapdeskOwnedCommands?.map(record => record.settled ? record
          : { ...record, pendingMs: Math.round(now - record.started) });
      }));
    } catch (error) { evidence.mainError = error.message; }
  }
  if (page && !page.isClosed()) {
    try {
      evidence.snapshot = await evidenceWithin(page.evaluate(async () => {
        const state = await window.relay.invoke({ type: 'snapshot' });
        return { active: state.active, storageError: state.storageError, storageCapacity: state.storageCapacity, terminalIntegration: state.terminalIntegration,
          accounts: state.accounts.map(a => ({ id: a.id, provider: a.provider, auth: a.auth, authError: a.authError, usageError: a.usage?.error, scheduleState: a.schedule?.state })),
          switchOperations: state.switchOperations?.map(op => ({ status: op.status, phases: op.entries.map(entry => entry.phase) })),
          sessions: state.sessions.map(s => ({ id: s.id, accountId: s.accountId, state: s.state, error: s.error })) };
      }));
    } catch (error) { evidence.snapshotError = error.message; }
  }
  writeFileSync(join(output, 'failure-evidence.json'), JSON.stringify(redact(evidence), null, 2));
}

export async function switchOwnedSessions(invoke, targetId, sessionIds) {
  if (!sessionIds) {
    const state = await invoke({ type: 'snapshot' }), target = state.accounts.find(account => account.id === targetId);
    if (!target) throw new Error('Owned switch target is missing');
    sessionIds = state.sessions.filter(session => session.kind === 'work' && session.provider === target.provider && session.accountId !== targetId && ['starting', 'idle', 'busy', 'switching'].includes(session.state)).map(session => session.id);
  }
  const preview = await invoke({ type: 'session.switch.preview', targetId, sessionIds });
  const result = await invoke({ type: 'session.switch.execute', previewId: preview.id, revision: preview.revision });
  if (result && result.status !== 'complete') throw new Error(result.entries.find(entry => entry.error)?.error ?? `Owned session switch requires recovery (${result.status})`);
  return result;
}
export async function rejectedOwnedSwitch(invoke, targetId, sessionIds) {
  try { await switchOwnedSessions(invoke, targetId, sessionIds); return ''; } catch (error) { return error.message; }
}

export async function openOwnedDetails(page, label) {
  const summary = page.locator('summary').filter({ hasText: label });
  if (!await summary.evaluate(element => element.parentElement.open)) await summary.click();
}

/** The button of a valid preview. It names the account and takes the place of the button that made the preview. */
export const ownedSwitchButton = page => page.getByRole('dialog').getByRole('button', { name: / 계정으로 가져오기$/ });

export async function previewOwnedSwitch(page) {
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  for (const checkbox of await dialog.getByRole('checkbox').all()) await checkbox.check();
  await dialog.getByRole('button', { name: '가져올 내용 보기', exact: true }).click();
  const preview = dialog.getByRole('region', { name: '가져올 작업 미리보기', exact: true });
  await expect(preview).toBeVisible();
  return preview;
}

export async function assertOwnedDashboardGeometry(app, page, widths = [980, 1121, 1200, 1380]) {
  for (const width of widths) {
    await app.evaluate(({ BrowserWindow }, width) => BrowserWindow.getAllWindows()[0].setSize(width, 740), width);
    const panel = page.locator('.quota-scroll');
    await expect(panel).toBeVisible();
    await expect(panel.locator('thead')).toBeVisible();
    const tableLayout = await panel.locator('table').evaluate(node => ({ table: getComputedStyle(node).display, row: getComputedStyle(node.querySelector('tbody tr')).display }));
    expect(tableLayout.table, `${width}px accounts retain a comparison table`).toBe('table');
    expect(tableLayout.row, `${width}px account is one aligned table row`).toBe('table-row');
    await expect.poll(() => panel.evaluate(node => node.scrollWidth - node.clientWidth), { message: `${width}px dashboard must not require horizontal scrolling` }).toBeLessThanOrEqual(1);
    for (const quota of await panel.locator('.table-quota').all()) {
      await expect(quota.locator('strong')).toBeVisible();
      await expect(quota.locator('.quota-battery')).toBeVisible();
      const gauge = await quota.locator('.quota-battery').evaluate(node => {
        const style = getComputedStyle(node, '::before');
        const unit = parseFloat(style.getPropertyValue('--dos-space-2'));
        const gap = parseFloat(style.getPropertyValue('--dos-space-1'));
        return { cells: (parseFloat(style.width) + gap) / (unit + gap), mask: style.maskImage };
      });
      expect(gauge.cells).toBeCloseTo(10);
      expect(gauge.mask).toContain('repeating-linear-gradient');
      const reset = quota.locator('time');
      if (await reset.count()) await expect(reset).toBeVisible();
      const bounds = await quota.evaluate(node => {
        const cell = node.closest('td').getBoundingClientRect();
        return [...node.querySelectorAll('strong, .quota-battery, time, .quota-window-label')].map(item => {
          const rect = item.getBoundingClientRect();
          return rect.left >= cell.left && rect.right <= cell.right;
        });
      });
      expect(bounds.every(Boolean), `${width}px quota percent, gauge and reset fit their column`).toBe(true);
    }
    for (const work of await panel.locator('.table-work .login-actions').all()) {
      const lines = await work.evaluate(node => [...node.querySelectorAll('button')].map(button => {
        const rect = button.getBoundingClientRect(), range = document.createRange();
        range.selectNodeContents(button);
        return { top: rect.top, textLines: range.getClientRects().length };
      }));
      // Up to 1120px the buttons go below each other, and the names of the accounts take the width.
      expect(new Set(lines.map(line => line.top)).size, `${width}px work button rows`).toBe(width <= 1120 ? lines.length : 1);
      expect(lines.every(line => line.textLines === 1), `${width}px work button labels remain on one line`).toBe(true);
    }
    const actions = panel.locator('tbody tr button');
    for (const action of await actions.all()) {
      await action.scrollIntoViewIfNeeded();
      await expect(action).toBeVisible();
      const bounds = await action.evaluate(node => {
        const rect = node.getBoundingClientRect(), host = node.closest('.quota-scroll').getBoundingClientRect();
        const cell = node.closest('th, td').getBoundingClientRect();
        return { left: rect.left, right: rect.right, width: rect.width, hostLeft: host.left, hostRight: host.right, viewport: innerWidth, cellLeft: cell.left, cellRight: cell.right };
      });
      expect(bounds.width, `${width}px action has a target`).toBeGreaterThanOrEqual(24);
      expect(bounds.left, `${width}px action left`).toBeGreaterThanOrEqual(Math.max(0, bounds.hostLeft, bounds.cellLeft) - 1);
      expect(bounds.right, `${width}px action right`).toBeLessThanOrEqual(Math.min(bounds.viewport, bounds.hostRight, bounds.cellRight) + 1);
    }
  }
}

export async function sendOwnedInput(invoke, id, data) {
  const { generation } = await invoke({ type: 'session.buffer', id });
  return invoke({ type: 'session.input', id, data, generation });
}
