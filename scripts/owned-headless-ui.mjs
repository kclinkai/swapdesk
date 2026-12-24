import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from '@playwright/test';
import { getGlobalDispatcher, MockAgent, setGlobalDispatcher } from 'undici';
import { cleanupOwnedResources } from './owned-clipboard.mjs';
import { Controller, commandSchema } from '../electron/controller.ts';
import { operationError } from '../electron/operation-error.ts';
import { Store } from '../electron/store.ts';
import { saveUsageCsv } from '../electron/usage-csv-file.ts';
import { localizeMessage } from '../shared/localization.ts';
import { parseAppEvent, terminalStreams, unwrapCommandResult } from '../shared/response-schema.ts';
import { storageFixture } from '../tests/fixtures/storage-home.ts';

const origin = 'https://swapdesk.test/';
const fixture = resolve('tests/fixtures/fake-cli.mjs');
const allowed = new Set([
  'snapshot', 'settings.update', 'cliSettings.get', 'account.folders', 'account.folders.inspect', 'account.add', 'account.update', 'account.remove',
  'account.login', 'account.refresh', 'account.webProfile', 'terminal.copyCommand', 'directory.pick', 'reset.add', 'reset.mark',
  'session.prepare', 'session.start', 'session.buffer', 'session.input', 'session.resize', 'session.stop', 'project.recent.remove', 'folder.resolve', 'folder.account.set',
  'analytics.forecast', 'analytics.get', 'analytics.collect', 'analytics.export', 'analytics.prices.get',
  'codexStorage.locations', 'codexStorage.progress', 'link.open',
]);

function checkFixtureCommand(command, root, storage) {
  commandSchema.parse(command);
  const dialogHold = ['codexStorage.touch', 'codexStorage.release'].includes(command.type) && command.view && !command.scan;
  assert.ok(allowed.has(command.type) || dialogHold || (storage && command.type.startsWith('codexStorage.')),
    'Unexpected headless command: ' + command.type);
  if (command.type === 'account.add') {
    assert.equal(command.provider, 'codex');
    assert.ok(!command.existing && !command.settingsSource);
  }
  if (command.type === 'settings.update') {
    for (const key of Object.keys(command.settings)) assert.ok(['language', 'launchAtLogin', 'accountBanner'].includes(key));
  }
  if (['session.start', 'project.recent.remove', 'folder.account.set'].includes(command.type)) assert.equal(command.cwd, root);
  if (command.type === 'folder.resolve') assert.ok(!command.cwd.startsWith('/') || [root + '/', '/mock/'].some(own => (command.cwd + '/').startsWith(own)));
  assert.ok(!command.query?.allDevices);
}

// The compiled preload retains its response validation and subscription filtering.
// Only the two Electron ports are replaced inside this isolated browser context.
function preloadPort(name) {
  if (name !== 'electron') throw new Error('Unexpected preload import');
  const listeners = new Set();
  window.dispatchRelayEvent = event => { for (const fn of listeners) fn(null, event); };
  return {
    contextBridge: { exposeInMainWorld: (key, value) => { window[key] = value; } },
    ipcRenderer: {
      invoke: (...args) => window.invokeController(...args),
      on: (channel, fn) => { if (channel === 'relay:event') listeners.add(fn); },
      removeListener: (channel, fn) => { if (channel === 'relay:event') listeners.delete(fn); },
    },
  };
}

export async function withHeadlessUI(run, { storage = false } = {}) {
  if (process.env.PWDEBUG || process.env.SWAPDESK_APP) throw new Error('Headless UI requires local build outputs and no Playwright inspector.');
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'swapdesk-headless-')));
  const data = join(root, '.swapdesk'), csv = join(root, 'usage.csv');
  const previous = getGlobalDispatcher(), offline = new MockAgent();
  offline.disableNetConnect(); setGlobalDispatcher(offline);
  let controller, browser, polling, failure, stream = 'waiting', delivery = Promise.resolve();
  const detachControllerEvents = async () => {
    stream = 'detached';
    await delivery;
  };
  const errors = [], commands = [], events = { state: 0, terminal: 0 };
  const system = { clipboard: '', openedLinks: [], login: false, exportWorkId: undefined };
  try {
    const conversations = storage ? storageFixture(root) : undefined;
    const codexPath = conversations?.binary ?? fixture;
    const store = new Store(data);
    store.commit({ settings: { ...store.state.settings, codexPath, claudePath: fixture,
      launchAtLogin: false, sharedSkills: false, automaticUpdateChecks: false, autoDownloadUpdates: false } });
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, offline: true, serviceWorkers: 'block' });
    page.setDefaultTimeout(15000);
    page.on('pageerror', error => errors.push(error));
    await page.route('**/*', route => {
      const url = route.request().url();
      if (url === origin) return route.fulfill({ path: 'dist/index.html' });
      if (url.startsWith(origin) && /^assets\/[\w.-]+$/.test(url.slice(origin.length)))
        return route.fulfill({ path: join('dist', url.slice(origin.length)) });
      errors.push(new Error('Unexpected browser request')); return route.abort();
    });
    controller = new Controller(root, data, {
      deviceTestLoopback: true, setLaunchAtLogin: enabled => { system.login = enabled; },
      copyText: async text => { system.clipboard = text; }, readText: async () => system.clipboard,
      openLink: async url => { system.openedLinks.push(url); },
      pickDirectory: async () => root, saveUsageCsv: (text, verify) => saveUsageCsv(csv, text, verify),
      openFolder: async () => { throw new Error('Native folder opening is disabled'); },
    }, event => {
      if (stream !== 'connected') return;
      delivery = delivery.then(async () => {
        parseAppEvent(event);
        await page.evaluate(value => window.dispatchRelayEvent(value), event);
        events[event.type]++;
      }).catch(error => errors.push(error));
    });
    controller.sessions.watchTerminals([]);
    await controller.init();
    controller.analytics.start();
    polling = setInterval(() => {
      if (controller.managedWorkEnabled) void controller.sessions.poll().catch(error => errors.push(error));
    }, 2000);
    for (const [provider, tool] of Object.entries(controller.snapshot().cli)) {
      assert.equal(tool.path, provider === 'codex' ? codexPath : fixture);
      assert.equal(tool.available, true, tool.reason);
    }
    await page.exposeBinding('invokeController', async ({ frame }, channel, command, knownSessions) => {
      try {
        assert.ok(frame === page.mainFrame() && frame.url() === origin);
        if (channel === 'relay:terminal-streams') {
          controller.sessions.watchTerminals(terminalStreams.parse(command));
          return true;
        }
        assert.equal(channel, 'relay:command');
        checkFixtureCommand(command, root, conversations);
        // The terminal reports focus by itself. Everything else sent as input was typed.
        commands.push(command.type === 'session.input' && /^\x1b\[[IO]$/.test(command.data) ? 'session.focus-report' : command.type);
        if (command.type === 'analytics.export') system.exportWorkId = command.query.workId;
        if (command.type === 'snapshot' && stream === 'waiting') stream = 'connected';
        // Some screens show accounts that only the page knows.
        if (command.type === 'session.prepare' && !controller.store.state.accounts.some(account => account.id === command.id)) return { ok: true, value: null };
        const value = await controller.invoke(command, knownSessions);
        return { ok: true, value: unwrapCommandResult(command, { ok: true, value }, knownSessions) };
      } catch (error) {
        errors.push(error);
        const reason = operationError(error);
        return { ok: false, error: { ...reason, message: localizeMessage(reason.message, controller.store.state.settings.language) } };
      }
    });
    const preload = readFileSync('dist-electron/preload.cjs', 'utf8');
    // Wait for the document CSP before Zod chooses its parser, ahead of deferred modules.
    await page.addInitScript({ content: `document.addEventListener('readystatechange', () => {
      if (document.readyState === 'interactive') (function(require){
${preload}
})(${preloadPort});
    });` });
    await page.goto(origin);
    const invoke = command => page.evaluate(c => window.relay.invoke(c), command);
    await run({ page, root, csv, conversations, system, commands, events, invoke, snapshot: () => invoke({ type: 'snapshot' }), detachControllerEvents });
    await detachControllerEvents();
    if (errors.length) throw new AggregateError(errors, 'Headless renderer or controller errors');
    console.log(`Headless Chromium ${browser.version()} + Node Controller: ${commands.length} commands, ${events.state} state and ${events.terminal} terminal events.`);
  } catch (error) {
    failure = errors.length && !(error instanceof AggregateError) ? new AggregateError([error, ...errors], 'Headless UI flow failed') : error;
    throw failure;
  } finally {
    clearInterval(polling);
    await detachControllerEvents();
    await cleanupOwnedResources([() => controller?.shutdown(), () => browser?.close()], async () => {
      setGlobalDispatcher(previous);
      try { await offline.close(); }
      finally { rmSync(root, { recursive: true, force: true }); }
    }, failure);
  }
}
