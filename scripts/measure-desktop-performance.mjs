import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { arch, cpus, release, tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// Run with node --import tsx from the checkout whose source and build are under test.
const root = process.cwd(), mode = process.argv[2];
const load = path => import(pathToFileURL(join(root, path)).href);
const require = createRequire(join(root, 'package.json'));
const { ownedUIEnvironment, installOwnedNetwork } = await load('scripts/owned-ui-harness.mjs');
const { account } = await load('tests/helpers.ts');
const { AppearanceStore } = await load('electron/appearance.ts');
const resources = join(root, 'resources/design'), launcher = join(root, 'dist-electron/launcher.cjs');
const options = { mode: 'light', density: 'compact', reduceMotion: true };
const fixture = join(root, 'tests/fixtures/fake-cli.mjs');
const temporary = () => realpathSync(mkdtempSync(join(tmpdir(), 'swapdesk-performance-')));
const receipt = JSON.parse(readFileSync(join(root, 'dist-electron/build-inputs.json')));
const { productInputs } = await load('scripts/release-inputs.mjs');
const inputs = productInputs({ requireClean: true });
assert.equal(receipt.inputs.digest, inputs.digest, 'Build the checkout again before measuring');
const results = [];
function sample(name, attributes, milliseconds) { results.push({ name, ...attributes, ms: Number(milliseconds.toFixed(2)) }); }
function measure(name, attributes, task) {
  const start = performance.now(), result = task();
  sample(name, attributes, performance.now() - start);
  return result;
}
function seed(home) {
  const env = ownedUIEnvironment(home), path = join(home, '.swapdesk/state.json');
  const state = JSON.parse(readFileSync(path));
  Object.assign(state.settings, { codexPath: fixture, claudePath: fixture, sharedSkills: false, closeToTray: false, claudeUsageEnabled: false });
  writeFileSync(path, JSON.stringify(state));
  return { env, path, state };
}

async function themes() {
  const { Controller } = await load('electron/controller.ts');
  const { _electron: electron } = require('@playwright/test');
  for (let run = 0; run < 4; run++) for (const theme of (run % 2 ? ['corrupt', 'saved', 'default'] : ['default', 'saved', 'corrupt'])) {
    const home = temporary(), { env } = seed(home), data = join(home, '.swapdesk'), directory = join(data, 'appearance');
    let app;
    try {
      if (theme !== 'default') {
        await new AppearanceStore(directory, resources).update(options);
        if (theme === 'corrupt') {
          const { generation } = JSON.parse(readFileSync(join(directory, 'current.json')));
          writeFileSync(join(directory, generation, 'dev-os-design.generated.css'), 'broken');
        }
      }
      const selected = measure('theme verification', { run, theme }, () => new AppearanceStore(directory, resources).value);
      assert.equal(selected.mode, theme === 'saved' ? 'light' : 'dark');
      assert.equal(Boolean(selected.error), theme === 'corrupt');
      const start = performance.now();
      const pending = new Promise(done => setImmediate(() => { sample('next main-loop callback', { run, theme }, performance.now() - start); done(); }));
      const c = measure('Controller construction', { run, theme }, () => new Controller(home, data, { launcherEntry: launcher }, () => {}, resources));
      await pending;
      await c.shutdown();
      const boot = performance.now();
      app = await electron.launch({ args: [root], env, timeout: 30000 });
      await installOwnedNetwork(app);
      const page = await app.firstWindow();
      sample('window observed by harness', { run, theme }, performance.now() - boot);
      await page.locator('.page-heading h1').waitFor({ timeout: 15000 });
      const observed = await page.evaluate(async () => {
        const s = await window.relay.invoke({ type: 'snapshot' });
        const style = document.querySelector('#relay-appearance')?.textContent;
        return { digest: s.appearance.digest, applied: style === s.appearance.css,
          paint: performance.getEntriesByName('first-paint')[0]?.startTime ?? null };
      });
      assert.equal(observed.digest, selected.digest); assert.equal(observed.applied, true);
      sample('verified first page and readback', { run, theme }, performance.now() - boot);
      if (observed.paint !== null) sample('Chromium navigation to first paint', { run, theme }, observed.paint);
    } finally { if (app) await app.close(); rmSync(home, { recursive: true, force: true }); }
  }
}

async function profiles() {
  const { Controller } = await load('electron/controller.ts');
  const home = temporary(), data = join(home, '.swapdesk'); seed(home);
  const controller = new Controller(home, data, { launcherEntry: launcher }, () => {}, resources);
  try {
    const registry = controller.profileRoots;
    const accounts = Array.from({ length: 64 }, () => account(home, { provider: 'codex' }));
    for (const item of accounts) registry.verify(item, accounts);
    for (const n of [1, 8, 32, 64]) {
      const selected = accounts.slice(0, n);
      controller.store.commit({ accounts: selected });
      const refreshed = await controller.sharedSkills.refreshStatus(selected);
      assert.ok(refreshed.every(link => link.status !== 'conflict'));
      for (let run = 0; run < 10; run++) {
        const once = () => {
          const inspect = registry.currentAccessBatch?.(selected) ?? (item => registry.currentAccess(item, selected));
          for (const item of selected) assert.equal(inspect(item).path, item.directory);
        };
        const observations = [
          ['read all verified profiles', once],
          ['skill link status', () => controller.sharedSkills.status(selected)],
          ['complete snapshot', () => controller.snapshot()],
        ];
        for (const [name, visit] of (run % 2 ? observations.reverse() : observations)) {
          if (run) measure(name, { run, n }, visit); else visit();
        }
      }
    }
  } finally { await controller.shutdown(); rmSync(home, { recursive: true, force: true }); }
}

async function terminal() {
  const home = temporary(), binary = require('electron'), entry = join(root, 'dist-electron/statusline.cjs');
  try {
    const cfg = join(home, '.claude.json');
    for (let run = 0; run < 8; run++) for (const mb of (run % 2 ? [8, 0] : [0, 8])) {
      writeFileSync(cfg, JSON.stringify({ theme: 'dark', note: 'x'.repeat(mb * 1024 * 1024) }));
      for (const color of (run % 2 ? [false, true] : [true, false])) {
        const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1', CLAUDE_CONFIG_DIR: home, TERM: 'xterm-256color', NO_COLOR: color ? '' : '1', FORCE_COLOR: color ? '1' : '0' };
        const start = performance.now();
        const text = execFileSync(binary, [entry, Buffer.from('Fixture').toString('base64')], { env, input: '{}', timeout: 15000, encoding: 'utf8' });
        assert.ok(text.includes('Fixture'));
        if (run) sample('statusline process and theme', { run, mb, color }, performance.now() - start);
      }
    }
  } finally { rmSync(home, { recursive: true, force: true }); }
}

async function traceAnalytics({ ipcMain }) {
  await new Promise(resolve => setImmediate(resolve));
  const workers = process.getBuiltinModule('node:worker_threads');
  const start = performance.now(), entries = [];
  const record = (event, data) => entries.push({ at: Math.round(performance.now() - start), event, data });
  let previous = start;
  const timer = setInterval(() => {
    const now = performance.now(), gap = now - previous;
    if (gap > 150) record('main loop gap', Math.round(gap));
    previous = now;
  }, 25);
  timer.unref();
  const OriginalWorker = workers.Worker;
  workers.Worker = class extends OriginalWorker {
    constructor(path, options) {
      super(path, options);
      if (!String(path).endsWith('usage-worker.cjs')) return;
      const task = options?.workerData?.task ?? 'collect';
      record('worker start', task);
      this.on('online', () => record('worker online', task));
      this.on('message', value => record('worker result', { task, ok: value?.ok }));
      this.on('exit', code => record('worker exit', { task, code }));
    }
  };
  const handler = ipcMain._invokeHandlers.get('relay:command');
  ipcMain.removeHandler('relay:command');
  ipcMain.handle('relay:command', async function (...args) {
    const command = args[1];
    const interested = command?.type?.startsWith('analytics.');
    if (interested) record('IPC start', command.type);
    const result = await Reflect.apply(handler, this, args);
    if (interested) record('IPC reply', { command: command.type, ok: result?.ok, error: result?.error?.message });
    return result;
  });
  globalThis.__swapdeskPerformanceTrace = entries;
}

async function navigation(trace = false) {
  const { _electron: electron, expect } = require('@playwright/test');
  const pages = [
    ['계정', '.account-card'], ['작업 세션', '.session-list .session-item'],
    ['사용량·비용', '.analytics .summary-grid'], ['자동 개시', '.automation-row'],
    ['리셋권', '.reset-summary strong'], ['활동 기록', 'section[aria-label="활동 기록"] input[type="search"]'],
    ['설정', 'select[aria-label="CLI 설정 적용 범위"]'], ['대시보드', '.dashboard-accounts tbody tr'],
  ];
  for (const [homeIndex, count] of [1, 1000, 1000, 1].entries()) {
    const home = temporary(), { env, path } = seed(home);
    let app;
    async function open() {
      app = await electron.launch({ args: [root], env, timeout: 30000 });
      await installOwnedNetwork(app);
      const page = await app.firstWindow();
      await expect(page.locator('.page-heading h1')).toHaveText('대시보드.');
      return page;
    }
    try {
      let page = await open();
      const id = await page.evaluate(async () => (await window.relay.invoke({ type: 'account.add', provider: 'codex', name: 'Fixture' })).id);
      await app.close(); app = undefined;
      const state = JSON.parse(readFileSync(path)), started = Date.now() - 86400000;
      const sessions = Array.from({ length: count }, (_, index) => ({
        id: randomUUID(), kind: 'work', provider: 'codex', accountId: id, cwd: home,
        name: 'Stopped ' + String(index).padStart(4, '0'), nativeId: null, transcript: null, state: 'stopped', startedAt: started + index,
      }));
      state.sessions = sessions; writeFileSync(path, JSON.stringify(state));
      page = await open();
      const snapshot = await page.evaluate(() => window.relay.invoke({ type: 'snapshot' }));
      assert.equal(snapshot.sessions.length, count); assert.equal(snapshot.accounts.length, 1);
      assert.equal(realpathSync(snapshot.home), home); assert.equal(snapshot.settings.codexPath, fixture);
      if (trace) await app.evaluate(traceAnalytics);
      for (let round = 0; round < (trace ? 1 : 6); round++) for (const [title, selector] of pages) {
        const times = await page.evaluate(({ title, selector }) => new Promise((accept, reject) => {
          const button = [...document.querySelectorAll('.sidebar button.nav-item')].find(item => item.querySelector('span')?.textContent === title);
          if (!button) return reject(new Error('Missing navigation for ' + title));
          const start = performance.now(); let heading, body;
          const observer = new MutationObserver(inspect);
          const timeout = setTimeout(() => { observer.disconnect(); reject(new Error('No visible content for ' + title + ' ' + selector)); }, 15000);
          function inspect() {
            if (body !== undefined || document.querySelector('.page-heading h1')?.textContent !== title + '.') return;
            heading ??= performance.now() - start;
            const element = document.querySelector(selector);
            if (!element || element.closest('[hidden]') || !element.getClientRects().length) return;
            body = performance.now() - start; observer.disconnect();
            requestAnimationFrame(() => requestAnimationFrame(() => {
              clearTimeout(timeout); accept({ heading, body, frame: performance.now() - start });
            }));
          }
          observer.observe(document.querySelector('.app-shell'), { subtree: true, childList: true, attributes: true, characterData: true });
          button.click(); inspect();
        }), { title, selector });
        for (const [name, value] of Object.entries(times)) sample(name, { homeIndex, count, round, title }, value);
        if (round === 0 && title === '작업 세션') {
          const search = page.getByRole('textbox', { name: '작업 세션 검색' });
          for (const name of [sessions[0].name, sessions.at(-1).name]) {
            await search.fill(name);
            await expect(page.locator('.session-item:visible strong')).toHaveText(name);
          }
          await search.fill('');
        }
      }
      if (trace) {
        results.push({ name: 'analytics trace', homeIndex, count, entries: await app.evaluate(() => globalThis.__swapdeskPerformanceTrace) });
        continue;
      }
      const lastId = sessions.at(-1).id;
      const ipc = await page.evaluate(async id => {
        const values = [];
        for (let run = 0; run <= 16; run++) {
          const types = run % 2 ? ['snapshot', 'session.buffer'] : ['session.buffer', 'snapshot'];
          for (const type of types) {
            const start = performance.now();
            const result = await window.relay.invoke(type === 'session.buffer' ? { type, id } : { type });
            const ms = performance.now() - start;
            if (type === 'session.buffer' && result.data !== '') throw new Error('Unexpected terminal fixture output');
            if (run) values.push({ type, run, ms });
          }
        }
        return values;
      }, lastId);
      for (const { type, run, ms } of ipc) sample(type, { homeIndex, count, run }, ms);
    } finally { if (app) await app.close(); rmSync(home, { recursive: true, force: true }); }
  }
}

async function xterm() {
  const { loginLinks, recentLoginUrls } = await load('src/login-links.ts');
  const { Terminal } = require('@xterm/xterm');
  const url = 'https://example.test/fixture';
  for (const [lines, width] of [[24, 12], [150, 12], [6, 2500]]) {
    const terminal = new Terminal({ allowProposedApi: true, cols: 100, rows: 24 });
    try {
      let cache = new Map();
      const text = Array(lines).fill('x'.repeat(width)).join('\r\n') + '\r\n' + url;
      const start = performance.now();
      await new Promise(done => terminal.write(text, done));
      sample('initial xterm write callback', { lines, width }, performance.now() - start);
      for (let run = 0; run <= 15; run++) {
        const buffer = terminal.buffer.active;
        const scan = () => {
          if (recentLoginUrls) {
            const next = recentLoginUrls(buffer, cache);
            cache = next.lines;
            return next.urls;
          }
          const links = new Set();
          for (let row = Math.max(1, buffer.length - 150); row <= buffer.length; row++)
            for (const link of loginLinks(buffer, row)) links.add(link.text);
          return [...links].slice(-3);
        };
        assert.deepEqual(measure('URL scan', { lines, width, run }, scan), [url]);
      }
    } finally { terminal.dispose(); }
  }
}

async function pty() {
  const { _electron: electron, expect } = require('@playwright/test');
  const home = temporary(), { env } = seed(home), search = 'PTY fixture';
  let app;
  try {
    app = await electron.launch({ args: [root], env, timeout: 30000 });
    await installOwnedNetwork(app);
    const page = await app.firstWindow();
    await expect(page.locator('.page-heading h1')).toHaveText('대시보드.');
    const invoke = command => page.evaluate(payload => window.relay.invoke(payload), command);
    const owner = await invoke({ type: 'account.add', provider: 'codex', name: 'PTY' });
    const login = await invoke({ type: 'account.login', id: owner.id });
    await expect.poll(async () => (await invoke({ type: 'snapshot' })).sessions.find(s => s.id === login.id)?.loginState, { timeout: 30000 }).toBe('complete');
    const session = await invoke({ type: 'session.start', id: owner.id, cwd: home, name: search });
    await expect.poll(async () => (await invoke({ type: 'session.buffer', id: session.id })).data, { timeout: 15000 }).toContain('TEST TERMINAL');
    await page.locator('.sidebar button.nav-item').filter({ hasText: '작업 세션' }).click();
    await page.locator('.session-list .session-item').filter({ hasText: search }).click();
    await expect(page.locator('.xterm-screen:visible')).toBeVisible();
    const { generation } = await invoke({ type: 'session.buffer', id: session.id });
    writeFileSync(join(home, '.claude.json'), JSON.stringify({ theme: 'dark' }));
    for (const visible of [true, false]) {
      if (!visible) await page.locator('.sidebar button.nav-item').filter({ hasText: '대시보드' }).click();
      for (let run = 0; run <= 8; run++) for (const bytes of (run % 2 ? [1, 1024] : [1024, 1])) {
        for (const statusline of (run % 2 ? [true, false] : [false, true])) {
          const processResult = statusline ? new Promise((done, fail) => {
            const child = execFile(require('electron'), [join(root, 'dist-electron/statusline.cjs'), Buffer.from('Fixture').toString('base64')], {
              env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', CLAUDE_CONFIG_DIR: home, TERM: 'xterm-256color' }, timeout: 15000,
            }, (error, stdout) => error ? fail(error) : stdout.includes('Fixture') ? done() : fail(new Error('Missing statusline readback')));
            child.stdin.end('{}');
          }) : Promise.resolve();
          const text = String.fromCharCode(65 + run).repeat(bytes);
          const [elapsed] = await Promise.all([page.evaluate(({ id, text, generation }) => new Promise((accept, reject) => {
            let received = '';
            const timeout = setTimeout(() => { unsubscribe(); reject(new Error('PTY echo timed out')); }, 15000);
            const start = performance.now();
            // Register before the command because its output can arrive before the invoke reply.
            const unsubscribe = window.relay.subscribe(event => {
              if (event.type !== 'terminal' || event.id !== id) return;
              received += event.data;
              if (!received.includes(text)) return;
              clearTimeout(timeout); unsubscribe(); accept(performance.now() - start);
            });
            window.relay.invoke({ type: 'session.input', id, data: text, generation }).catch(error => {
              clearTimeout(timeout); unsubscribe(); reject(error);
            });
          }), { id: session.id, text, generation }), processResult]);
          if (run) sample('PTY input to renderer output', { visible, bytes, statusline, run }, elapsed);
        }
      }
    }
    await invoke({ type: 'session.stop', id: session.id });
  } finally { if (app) await app.close(); rmSync(home, { recursive: true, force: true }); }
}

const scenarios = { theme: themes, profiles, terminal, navigation, trace: () => navigation(true), xterm, pty };
if (!Object.hasOwn(scenarios, mode)) throw new Error('Choose one of ' + Object.keys(scenarios).join(', '));
await scenarios[mode]();
console.log(JSON.stringify({ scenario: mode, commit: inputs.commit, buildInputs: inputs.digest,
  platform: process.platform, arch: arch(), os: release(), cpu: cpus()[0].model, node: process.version,
  electron: require('electron/package.json').version, results }, null, 2));
