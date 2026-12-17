import { hiddenUIEnvironment, installOwnedNetwork, switchOwnedSessions } from './owned-ui-harness.mjs';
import { _electron as electron, expect } from '@playwright/test';
import assert from 'node:assert/strict';
import { closeSync, createReadStream, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { argument, isolatedEnvironment, resolveNativeTarget, selectNativeExecutable, verifyPackagedPreloadSource } from './native-target.mjs';
import { installOwnedClipboard, assertOwnedClipboard } from './owned-clipboard.mjs';

const argv = process.argv.slice(2), target = await resolveNativeTarget(argv);
assert.equal(target.packaged, true, 'This runner requires all explicit package entries');
const providers = (argument(argv, '--providers') ?? 'claude,codex').split(',');
assert.ok(providers.length && new Set(providers).size === providers.length && providers.every(value => ['claude', 'codex'].includes(value)), 'Invalid provider selection');
assert.ok(providers.includes('codex'), 'The shared-history worker check requires Codex; Claude can be included alongside it');
const historyMiB = Number(argument(argv, '--history-mib') ?? 32);
assert.ok(Number.isInteger(historyMiB) && historyMiB >= 16 && historyMiB <= 256, '--history-mib must be an integer from 16 to 256');
const binaries = Object.fromEntries(providers.map(provider => [provider, selectNativeExecutable(argument(argv, `--${provider}`))]));
const output = resolve(argument(argv, '--output') ?? `artifacts/native/packaged-native-${Date.now()}`);
mkdirSync(output, { recursive: true }); assert.ok(!existsSync(join(output, 'receipt.json')), 'Choose a fresh evidence directory');
const root = realpathSync(mkdtempSync(join(tmpdir(), 'swapdesk-packaged-native-'))), data = join(root, '.swapdesk'), project = join(root, 'project');
const starts = join(root, 'native-starts.jsonl'), deviceToken = randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', '');
const evidence = { scope: 'packaged-main-public-ipc-native-offline', before: target, root, native: {}, cases: [], timings: [], cursorReplies: 0, realProviderTurns: 0, metadata: 'owned wrapper responses', sourceFallbacks: 0, osClipboardCalls: 0, defaultCredentialsUsed: false };
let app, page, failure, loopbackPort, completed = false, nativeRequests = 0;
const sessions = [], accounts = [], errors = [], appProcesses = [];
const byProvider = new Map();
const loopback = createServer(async (request, response) => {
  for await (const _chunk of request) { /* Only owned synthetic traffic can reach this server. */ }
  if (request.url?.includes('responses')) nativeRequests++;
  response.writeHead(503, { 'Content-Type': 'application/json' }); response.end('{"error":{"message":"Offline runner refuses model requests"}}');
});
const env = isolatedEnvironment({ ...hiddenUIEnvironment(root, target.runtime), SWAPDESK_TEST_ROOT: root, TMPDIR: root });
const invoke = command => page.evaluate(command => window.relay.invoke(command), command);
const snapshot = () => invoke({ type: 'snapshot' });
const current = async id => (await snapshot()).sessions.find(value => value.id === id);
const lines = file => existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
async function digest(path, maximum) {
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(path, maximum === undefined ? {} : { end: maximum - 1 })) hash.update(bytes);
  return hash.digest('hex');
}
function writeLargeHistory(path, megabytes) {
  const row = JSON.stringify({ timestamp: new Date().toISOString(), type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Owned offline padding ' + 'x'.repeat(65536) }] } }) + '\n';
  const fd = openSync(path, 'a');
  try { for (let size = 0; size < megabytes * 1024 * 1024; size += Buffer.byteLength(row)) writeSync(fd, row); } finally { closeSync(fd); }
}
function wrapper(provider, selected) {
  const file = join(root, `${provider}-offline-wrapper.cjs`);
  const source = `#!${process.execPath}\nconst fs=require('node:fs'),path=require('node:path'),readline=require('node:readline');
const provider=${JSON.stringify(provider)},binary=${JSON.stringify(selected.path)},expectedSha256=${JSON.stringify(selected.sha256)},log=${JSON.stringify(starts)},root=${JSON.stringify(root)};
if(fs.realpathSync(binary)!==binary||require('node:crypto').createHash('sha256').update(fs.readFileSync(binary)).digest('hex')!==expectedSha256)throw Error('Selected native CLI changed before execution');
const args=process.argv.slice(2),profile=process.env[provider==='codex'?'CODEX_HOME':'CLAUDE_CONFIG_DIR'];
if(args.includes('--version')){const versionProfile=path.join(root,provider+'-version');fs.mkdirSync(versionProfile,{recursive:true});require('node:child_process').execFileSync(binary,['--version'],{stdio:'inherit',env:{...process.env,[provider==='codex'?'CODEX_HOME':'CLAUDE_CONFIG_DIR']:versionProfile}});process.exit(0);}
if(args.includes('--help')||args.includes('-h')){const helpProfile=path.join(root,provider+'-help');fs.mkdirSync(helpProfile,{recursive:true});require('node:child_process').execFileSync(binary,args,{stdio:'inherit',timeout:10000,env:{...process.env,[provider==='codex'?'CODEX_HOME':'CLAUDE_CONFIG_DIR']:helpProfile,CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',DISABLE_TELEMETRY:'1',DISABLE_AUTOUPDATER:'1',HTTP_PROXY:'http://127.0.0.1:1',HTTPS_PROXY:'http://127.0.0.1:1',ALL_PROXY:'http://127.0.0.1:1',NO_PROXY:'127.0.0.1,localhost'}});process.exit(0);}
if(!profile||!path.resolve(profile).startsWith(root+'/'))throw Error('Native wrapper requires an owned profile');
const id=path.basename(profile),identity=id+'@example.test';
if(provider==='claude'&&args[0]==='auth'&&args[1]==='status'){console.log(JSON.stringify({loggedIn:true,authMethod:'claude.ai',email:identity,accountUuid:identity,subscriptionType:'max'}));process.exit(0);}
if(provider==='codex'&&args[0]==='app-server'){readline.createInterface({input:process.stdin}).on('line',line=>{const request=JSON.parse(line);if(!Object.hasOwn(request,'id'))return;let result;if(request.method==='initialize')result={userAgent:'owned-offline-metadata'};else if(request.method==='account/read')result={account:{type:'chatgpt',email:identity,accountId:identity,planType:'plus'}};else if(request.method==='account/rateLimits/read')result={rateLimits:{primary:null,secondary:null},rateLimitsByLimitId:null};else if(request.method==='model/list')result={data:[]};else{console.log(JSON.stringify({id:request.id,error:{code:-32601,message:'Owned metadata refuses '+request.method}}));return;}console.log(JSON.stringify({id:request.id,result}));});return;}
if(args.some(value=>['exec','-p','--print','login','--init-only'].includes(value)))throw Error('Offline TUI wrapper refuses model or authentication commands');
const actual=provider==='claude'?[...args,'--strict-mcp-config','--mcp-config','{"mcpServers":{}}','--setting-sources','user']:[...args,'--dangerously-bypass-hook-trust'];
fs.appendFileSync(log,JSON.stringify({provider,pid:process.pid,binary,argv:actual,profile,cwd:process.cwd(),time:Date.now()})+'\\n');
if(!process.execve)throw Error('Native wrapper requires execve');process.execve(binary,[binary,...actual],{...process.env,CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',DISABLE_TELEMETRY:'1',DISABLE_AUTOUPDATER:'1',HTTP_PROXY:'http://127.0.0.1:1',HTTPS_PROXY:'http://127.0.0.1:1',ALL_PROXY:'http://127.0.0.1:1',NO_PROXY:'127.0.0.1,localhost'});\n`;
  writeFileSync(file, source, { mode: 0o700 }); return file;
}
function seed(provider, version) {
  const pair = ['source', 'target'].map(label => {
    const slug = `native-${provider}-${label}`, directory = join(root, `.${provider}-${slug}`); mkdirSync(directory);
    const identity = `${directory.split('/').at(-1)}@example.test`;
    return { id: randomUUID(), provider, name: `Owned ${provider} ${label}`, slug, directory, owned: true, email: identity, identity, plan: provider === 'claude' ? 'max' : 'plus', auth: 'connected', subscription: true, createdAt: Date.now(), renewalAt: null, usage: { windows: [], updatedAt: null, source: 'none', resetCount: null, credits: [] }, schedule: { enabled: false, model: '', nextRunAt: null, lastRunAt: null, lastWindow: null, state: 'off' }, manualCredits: [] };
  });
  for (const account of pair) {
    account.email = account.identity = `${account.directory.split('/').at(-1)}@example.test`;
    if (provider === 'codex') {
      writeFileSync(join(account.directory, 'config.toml'), `model="swapdesk-offline"\nmodel_provider="swapdesk_offline"\napproval_policy="never"\nsandbox_mode="read-only"\n[model_providers.swapdesk_offline]\nname="Owned offline provider"\nbase_url="http://127.0.0.1:${loopbackPort}/v1"\nwire_api="responses"\nrequires_openai_auth=false\n[analytics]\nenabled=false\n[projects.${JSON.stringify(project)}]\ntrust_level="trusted"\n[tui]\nscreen_reader_detection_done = true\n`);
      writeFileSync(join(account.directory, 'auth.json'), '{"OPENAI_API_KEY":"owned-offline-not-a-provider-credential"}\n', { mode: 0o600 });
    } else {
      writeFileSync(join(account.directory, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, lastOnboardingVersion: version.split(' ')[0], oauthAccount: { accountUuid: randomUUID(), emailAddress: account.email, organizationUuid: randomUUID() }, theme: 'dark', projects: { [project]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } } }));
      writeFileSync(join(account.directory, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'owned-offline-not-a-credential', refreshToken: 'owned-offline-not-a-credential', expiresAt: Date.now() + 3600000, scopes: ['user:inference', 'user:profile'], subscriptionType: 'max', rateLimitTier: 'default_claude_max_5x' } }), { mode: 0o600 });
      writeFileSync(join(account.directory, 'settings.json'), '{"disableAllHooks":true,"tui":"default"}');
    }
  }
  const id = randomUUID(), executionId = randomUUID(), turnId = randomUUID(), originator = `Codex SwapDesk ${executionId}`, source = pair[0];
  const folder = provider === 'codex' ? join(source.directory, 'sessions/2026/10/02') : join(source.directory, 'projects', project.replace(/[^a-zA-Z0-9]/g, '-'));
  mkdirSync(folder, { recursive: true });
  const transcript = join(folder, provider === 'codex' ? `rollout-2026-10-02T00-00-00-${id}.jsonl` : `${id}.jsonl`), marker = `Preserved owned ${provider} packaged conversation`, userId = randomUUID();
  const common = { sessionId: id, cwd: project, isSidechain: false, userType: 'external', version: version.split(' ')[0], timestamp: new Date().toISOString() };
  const history = provider === 'codex' ? [
    { type: 'session_meta', payload: { id, timestamp: new Date().toISOString(), cwd: project, originator, cli_version: version.replace(/^codex-cli\s+/, ''), source: 'cli', model_provider: 'swapdesk_offline' } },
    { type: 'event_msg', payload: { type: 'task_started', turn_id: turnId, model_context_window: null, collaboration_mode_kind: 'default' } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Synthetic prior question' }] } },
    { type: 'event_msg', payload: { type: 'user_message', message: 'Synthetic prior question', images: [], local_images: [], text_elements: [] } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: marker }] } },
    { type: 'event_msg', payload: { type: 'agent_message', message: marker } },
    { type: 'event_msg', payload: { type: 'task_complete', turn_id: turnId, last_agent_message: marker } },
  ] : [
    { ...common, type: 'user', uuid: userId, parentUuid: null, message: { role: 'user', content: 'Synthetic prior question' } },
    { ...common, type: 'assistant', uuid: randomUUID(), parentUuid: userId, message: { id: 'owned-fixture-message', type: 'message', role: 'assistant', model: 'claude-haiku-4-5', content: [{ type: 'text', text: marker }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } },
  ];
  writeFileSync(transcript, history.map(row => JSON.stringify(provider === 'codex' ? { timestamp: common.timestamp, ...row } : row)).join('\n') + '\n');
  const session = { id: randomUUID(), kind: 'work', provider, accountId: source.id, name: marker, cwd: project, nativeId: id, transcript, state: 'stopped', startedAt: Date.now(), hasInput: true, ...(provider === 'codex' ? { codexBinding: { version: 1, executionId, originator, status: 'verified' } } : {}) };
  accounts.push(...pair); sessions.push(session); byProvider.set(provider, { pair, session, marker, original: readFileSync(transcript), preserved: new Map() });
  for (const account of pair) for (const name of provider === 'codex' ? ['config.toml', 'auth.json'] : ['settings.json', '.credentials.json']) byProvider.get(provider).preserved.set(join(account.directory, name), readFileSync(join(account.directory, name)));
}
async function launch() {
  app = await electron.launch({ executablePath: target.runtime, args: [], env, timeout: 30000 }); appProcesses.push(app.process());
  await installOwnedClipboard(app); await installOwnedNetwork(app, { allowLoopback: true });
  page = await app.firstWindow(); page.setDefaultTimeout(20000); page.on('pageerror', error => errors.push(error.message));
  await expect(page.getByRole('heading', { name: '대시보드.' })).toBeVisible();
  const expectedPreload = join(dirname(target.launcher), 'preload.cjs');
  const cdp = await app.context().newCDPSession(page), parsed = [], contexts = new Map();
  cdp.on('Runtime.executionContextCreated', ({ context }) => contexts.set(context.id, context));
  cdp.on('Debugger.scriptParsed', value => parsed.push(value));
  try {
    await cdp.send('Runtime.enable');
    const { frameTree } = await cdp.send('Page.getFrameTree');
    await cdp.send('Debugger.enable');
    const preloads = parsed.filter(value => value.url.endsWith('/preload.cjs'));
    assert.deepEqual(preloads.map(value => value.url), [expectedPreload], 'Renderer loaded an unexpected package preload');
    const context = contexts.get(preloads[0].executionContextId);
    assert.ok(context?.name === 'Electron Isolated Context' && context.auxData?.type === 'isolated' && context.auxData.isDefault === false, 'Preload ran outside the Electron isolated context');
    assert.equal(context.auxData.frameId, frameTree.frame.id, 'Preload ran outside the selected main frame');
    const { scriptSource } = await cdp.send('Debugger.getScriptSource', { scriptId: preloads[0].scriptId });
    const preload = verifyPackagedPreloadSource(scriptSource, target.inventory.find(value => value.path === expectedPreload), target.electron);
    (evidence.preloads ??= []).push({ appPid: app.process().pid, path: expectedPreload, ...preload, executionContextId: context.id, frameId: frameTree.frame.id });
  } finally { await cdp.detach(); }
  await app.evaluate(({ app }, expected) => {
    if (app.getAppPath() !== expected.appPath || process.execPath !== expected.runtime) throw Error('Package main selected an unexpected runtime');
    const modules = process.getBuiltinModule('module'), selectedRequire = modules.createRequire(expected.main);
    if (selectedRequire.resolve('node-pty') !== expected.pty.entry) throw Error('Package main resolved an unexpected PTY module');
    const loaded = Object.keys(modules._cache).filter(name => name.includes('/node_modules/node-pty/')).sort();
    if (JSON.stringify(loaded) !== JSON.stringify(expected.pty.loaded)) throw Error('Package main loaded unexpected PTY dependencies');
    const fs = process.getBuiltinModule('fs'), crypto = process.getBuiltinModule('crypto');
    const pty = { entry: expected.pty.entry, loaded, addons: expected.pty.addons.map(value => {
      for (const path of [value.physical, value.helper]) {
        const actual = crypto.createHash('sha256').update(fs.readFileSync(path)).digest('hex');
        if (actual !== expected.inventory.find(value => value.path === path)?.sha256) throw Error('Package main PTY dependency changed: ' + path);
      }
      return value;
    }) };
    app.setLoginItemSettings = () => {};
    globalThis.nativeSmoke = { workers: [], native: [], pty, held: false };
    const threads = process.getBuiltinModule('worker_threads'), OriginalWorker = threads.Worker;
    threads.Worker = class extends OriginalWorker {
      constructor(filename, options) {
        if (!expected.workerPaths.includes(filename)) throw Error('Worker escaped selected package');
        super(filename, options);
        if (filename !== expected.worker) return;
        const record = { filename, ready: false, sqlite: false }; globalThis.nativeSmoke.workers.push(record);
        this.on('message', value => { if (value?.type === 'ready') { record.ready = true; record.sqlite = value.sqlite === true; } });
      }
    };
    const originalPost = OriginalWorker.prototype.postMessage;
    OriginalWorker.prototype.postMessage = function(message, ...rest) {
      if (!globalThis.nativeSmoke.arm || message?.type !== 'job' || message.job?.action !== 'transfer' || message.job.dryRun) return originalPost.call(this, message, ...rest);
      globalThis.nativeSmoke.arm = false; globalThis.nativeSmoke.held = true;
      globalThis.nativeSmoke.release = () => { globalThis.nativeSmoke.held = false; return originalPost.call(this, message, ...rest); };
    };
    const cp = process.getBuiltinModule('child_process');
    for (const method of ['spawn', 'spawnSync']) {
      const original = cp[method];
      cp[method] = function(binary, args, options) {
        const native = /\/(file-publication|terminal-files)$/.test(String(binary));
        if (native && !String(binary).startsWith(expected.nativeDirectory + '/')) throw Error('Native helper escaped selected package');
        const result = original.call(this, binary, args, options);
        if (native) {
          const record = { method, binary: String(binary), argv: [...args], exit: method === 'spawnSync' ? result.status : null }; globalThis.nativeSmoke.native.push(record);
          if (method === 'spawn') result.once('close', code => { record.exit = code; });
        }
        return result;
      };
    }
    process.getBuiltinModule('module').syncBuiltinESMExports();
  }, { appPath: dirname(dirname(target.launcher)), runtime: target.runtime, main: join(dirname(target.launcher), 'main.cjs'), worker: target.worker, workerPaths: target.workerPaths, nativeDirectory: target.nativeDirectory, pty: target.pty, inventory: target.inventory });
  const rendererPath = await app.evaluate(({ BrowserWindow }) => process.getBuiltinModule('url').fileURLToPath(BrowserWindow.getAllWindows()[0].webContents.getURL()));
  assert.equal(rendererPath, join(dirname(dirname(target.launcher)), 'dist/index.html'), 'Renderer escaped selected package');
  const initial = await snapshot(); assert.equal(initial.home, root); assert.equal(initial.dataDirectory, data); assert.equal(initial.appearance.error, undefined);
  if (appProcesses.length === 1) assert.equal(initial.appearance.digest, target.designResolutionDigest, 'Default appearance did not use the selected package receipt');
}
async function readTerminal({ session: { id } }) {
  const state = await snapshot(), session = state.sessions.find(row => row.id === id);
  const buffer = await invoke({ type: 'session.buffer', id });
  // As in the terminal renderer, wait until the new PTY is writable. Never
  // send a reply from a previous generation or replay an answered query.
  if (session?.state !== 'switching' && buffer.generation && buffer.generation === state.terminalGenerations?.[id]) {
    for (const [start, end] of buffer.replyRanges ?? []) {
      for (const _ of buffer.data.slice(start, end).matchAll(/\x1b\[6n/g)) {
        await invoke({ type: 'session.input', id, generation: buffer.generation, data: '\x1b[1;1R' });
        evidence.cursorReplies++;
      }
    }
  }
  return { state: session, buffer, liveGeneration: state.terminalGenerations?.[id] };
}
async function ready(value, run) {
  // A work session keeps earlier PTYs' scrollback, even after it rolls over.
  // Subscribe before launch and only recognize output from the new execution.
  const output = await page.evaluateHandle(({ id, marker }) => {
    let generation = 0, data = '', found = false;
    const unsubscribe = window.relay.subscribe(event => {
      if (!event.generation || event.generation < generation) return;
      if (event.generation !== generation) {
        generation = event.generation; data = ''; found = false;
      }
      if (found) return;
      data += event.data;
      found = data.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/\s/g, '').includes(marker);
      data = found ? '' : data.slice(-160000);
    }, { type: 'terminal', id });
    return { unsubscribe, matches: current => found && generation === current };
  }, { id: value.session.id, marker: value.marker.replace(/\s/g, '') });
  try {
    // The preload waits for stream registration before returning a buffer.
    const previous = await invoke({ type: 'session.buffer', id: value.session.id });
    await run();
    await expect.poll(async () => {
      const { state, buffer, liveGeneration } = await readTerminal(value);
      return state?.state === 'idle' && !!liveGeneration && liveGeneration !== previous.generation &&
        liveGeneration === buffer.generation && await output.evaluate((watch, current) => watch.matches(current), liveGeneration);
    }, { timeout: 40000 }).toBe(true);
  } finally {
    try { await output.evaluate(watch => watch.unsubscribe()); }
    finally { await output.dispose(); }
  }
}
async function restart(value) {
  await ready(value, async () => {
    const deadline = Date.now() + 20000;
    while (true) {
      try { await invoke({ type: 'session.restart', id: value.session.id }); break; }
      catch (error) { if (!/작업.*진행 중|세션 준비/.test(error.message) || Date.now() >= deadline) throw error; await delay(100); }
    }
  });
}
async function switchAccount(account) {
  const deadline = Date.now() + 20000;
  while (true) {
    try { await switchOwnedSessions(invoke, account.id); return; }
    catch (error) {
      const message = error.message.replace(/^page\.evaluate: Error: /, '').replace(/^Error invoking remote method 'relay:command': Error: /, '');
      if ((message !== '작업 상태가 변경되었습니다. 전환 영향을 다시 확인하세요.' && !/작업 완료를 확인하지 못했습니다|작업.*진행 중|세션 준비/.test(error.message)) || Date.now() >= deadline) throw error;
      await delay(100);
    }
  }
}
try {
  mkdirSync(data); mkdirSync(project);
  await new Promise((done, reject) => {
    loopback.once('error', reject);
    loopback.listen(0, '127.0.0.1', () => { loopback.removeListener('error', reject); done(); });
  });
  loopbackPort = loopback.address().port;
  for (const provider of providers) {
    const version = spawnSync(binaries[provider].path, ['--version'], { env: isolatedEnvironment({ [provider === 'codex' ? 'CODEX_HOME' : 'CLAUDE_CONFIG_DIR']: root }), cwd: project, encoding: 'utf8', timeout: 10000 });
    assert.equal(version.error, undefined); assert.equal(version.status, 0);
    assert.match(version.stdout.trim(), provider === 'codex' ? /^codex-cli \d+\.\d+\.\d+/ : /^\d+\.\d+\.\d+.*Claude Code/);
    evidence.native[provider] = { ...binaries[provider], version: version.stdout.trim() };
    seed(provider, version.stdout.trim()); evidence.native[provider].wrapper = wrapper(provider, binaries[provider]);
  }
  writeFileSync(join(data, 'state.json'), JSON.stringify({ version: 1, accounts, sessions, active: Object.fromEntries(providers.map(provider => [provider, byProvider.get(provider).pair[0].id])), activities: [], settings: { automaticUpdateChecks: false, autoDownloadUpdates: false, unifiedStatusline: true, accountBanner: true, sharedSkills: false, claudePath: evidence.native.claude?.wrapper ?? join(root, 'unselected-claude'), codexPath: evidence.native.codex.wrapper, launchAtLogin: false, claudeUsageEnabled: false, closeToTray: true, terminalScreenReaderMode: 'off' } }), { mode: 0o600 });
  writeFileSync(join(data, 'devices.json'), JSON.stringify({ version: 1, id: randomUUID(), name: 'Owned packaged device', enabled: false, address: '', port: 0, peers: [], viewers: [{ id: randomUUID(), name: 'Owned observer', hash: sha256(deviceToken), createdAt: Date.now(), group: true }] }), { mode: 0o600 });
  await launch();
  // Ordinary test profiles fit in the direct status check. Exercise the
  // unpacked large-folder worker in the selected Electron runtime as well.
  const watchWorker = join(dirname(target.worker), 'status-watch-worker.cjs');
  const readyWatch = await app.evaluate(async (_electron, { filename, directory }) => {
    const { Worker } = process.getBuiltinModule('worker_threads');
    const worker = new Worker(filename, { workerData: directory, execArgv: [] });
    let timer;
    try {
      return await new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(Error('Folder watch did not start')), 10000);
        worker.on('message', value => { if (value === true) resolve(true); });
        worker.once('error', reject);
        worker.once('exit', code => reject(Error(`Folder watch exited before ready (${code})`)));
      });
    } finally {
      clearTimeout(timer);
      await worker.terminate();
    }
  }, { filename: watchWorker, directory: project });
  assert.equal(readyWatch, true);
  evidence.cases.push({ scope: 'packaged-status-watch', ready: true, terminated: true });
  for (const provider of providers) {
    const value = byProvider.get(provider); await restart(value);
    assert.equal((await current(value.session.id)).nativeId, value.session.nativeId);
    await invoke({ type: 'session.stop', id: value.session.id }); await restart(value);
    await ready(value, () => switchAccount(value.pair[1]));
    const switched = await current(value.session.id); assert.equal(switched.nativeId, value.session.nativeId); assert.equal(switched.accountId, value.pair[1].id);
    assert.ok(readFileSync(switched.transcript).subarray(0, value.original.length).equals(value.original));
    evidence.cases.push({ provider, nativeId: switched.nativeId, restartSameId: true, switchSameId: true, sourcePrefixPreserved: true });
    await invoke({ type: 'session.stop', id: value.session.id });
  }
  const large = byProvider.get('codex');
  await restart(large);
  const source = (await current(large.session.id)).transcript;
  writeLargeHistory(source, historyMiB);
  const sourceSize = lstatSync(source).size, sourceDigest = await digest(source);
  await delay(2200);
  const addressServer = createServer(); await new Promise(done => addressServer.listen(0, '127.0.0.1', done)); const port = addressServer.address().port; await new Promise(done => addressServer.close(done));
  await invoke({ type: 'devices.configure', enabled: true, name: 'Owned packaged device', address: '127.0.0.1', port });
  await app.evaluate(() => { globalThis.nativeSmoke.arm = true; });
  let switchingDone = false;
  const switching = switchAccount(large.pair[0]).then(() => { switchingDone = true; }); void switching.catch(() => {});
  try {
    await expect.poll(() => app.evaluate(() => globalThis.nativeSmoke.held), { timeout: 60000 }).toBe(true);
    for (let index = 0; index < 3; index++) {
      let began = performance.now(); const state = await snapshot(); evidence.timings.push({ kind: 'snapshot', milliseconds: performance.now() - began }); assert.ok(performance.now() - began < 1000);
      began = performance.now(); const response = await fetch(`http://127.0.0.1:${state.devices.port}/v2/status`, { headers: { Authorization: `Bearer ${deviceToken}` }, signal: AbortSignal.timeout(1000) }); assert.equal(response.status, 200); await response.arrayBuffer(); evidence.timings.push({ kind: 'authenticated-loopback', milliseconds: performance.now() - began });
      assert.equal(switchingDone, false); assert.equal(await app.evaluate(() => globalThis.nativeSmoke.held), true);
    }
  } finally { await app.evaluate(() => globalThis.nativeSmoke.release?.()); }
  await switching; await readTerminal(large); await invoke({ type: 'session.stop', id: large.session.id });
  const copied = await current(large.session.id); assert.equal(copied.nativeId, large.session.nativeId); assert.equal(realpathSync(copied.transcript), realpathSync(source)); assert.equal(await digest(copied.transcript, sourceSize), sourceDigest);
  evidence.cases.push({ provider: large.session.provider, largeHistoryBytes: sourceSize, prefixSha256: sourceDigest, workerHeldBeforeSharedTransfer: true, publicIpcAndAuthenticatedHttpResponsive: true, sameId: true });
  await invoke({ type: 'terminal.install', shell: 'bash' });
  for (const provider of providers) {
    const result = spawnSync(target.runtime, [target.launcher, join(data, 'terminal.json'), provider, '--version'], { env: isolatedEnvironment({ ELECTRON_RUN_AS_NODE: '1' }), cwd: project, encoding: 'utf8', timeout: 10000 });
    assert.equal(result.error, undefined); assert.equal(result.status, 0, result.stderr); assert.equal(result.stdout.trim(), evidence.native[provider].version);
    evidence.cases.push({ provider, scope: 'packaged-standalone-native-version', executable: target.runtime, launcher: target.launcher, exit: result.status });
  }
  await invoke({ type: 'appearance.update', appearance: { mode: 'light', density: 'compact', reduceMotion: true } });
  const appearance = (await snapshot()).appearance;
  assert.equal(appearance.mode, 'light'); assert.equal(appearance.error, undefined);
  evidence.runtime = await app.evaluate(() => ({ workers: globalThis.nativeSmoke.workers, native: globalThis.nativeSmoke.native, pty: globalThis.nativeSmoke.pty }));
  evidence.clipboard = await assertOwnedClipboard(app); await app.close(); app = undefined;
  await launch(); const readback = (await snapshot()).appearance;
  assert.equal(readback.digest, appearance.digest); assert.equal(readback.mode, 'light'); assert.equal(readback.density, 'compact'); assert.equal(readback.reduceMotion, true); assert.equal(readback.error, undefined);
  evidence.cases.push({ scope: 'packaged-design-appearance-public-ipc', savedAndRestarted: true, digest: readback.digest });
  for (const value of byProvider.values()) for (const [path, bytes] of value.preserved) assert.deepEqual(readFileSync(path), bytes);
  assert.equal(nativeRequests, 0, 'No native model request is permitted'); assert.deepEqual(errors, []);
  assert.ok(evidence.runtime.workers.length && evidence.runtime.workers.every(value => value.ready && value.sqlite && value.filename === target.worker));
  assert.ok(evidence.runtime.native.some(value => value.binary === join(target.nativeDirectory, 'file-publication') && value.exit === 0));
  assert.ok(evidence.runtime.native.some(value => value.binary === join(target.nativeDirectory, 'terminal-files') && value.exit === 0));
  evidence.after = await resolveNativeTarget(argv); assert.deepEqual(evidence.after.inventory, evidence.before.inventory);
  for (const provider of providers) assert.deepEqual(selectNativeExecutable(binaries[provider].path), { ...binaries[provider], requestedPath: binaries[provider].path }, 'Selected native CLI changed during evidence collection');
  evidence.starts = lines(starts); assert.ok(providers.every(provider => evidence.starts.filter(value => value.provider === provider).length >= 3));
  evidence.clipboard = await assertOwnedClipboard(app); completed = true;
} catch (error) {
  failure = error;
  evidence.failure = { message: String(error) };
  if (page && !page.isClosed()) {
    try {
      evidence.failure.state = await snapshot();
      evidence.failure.buffers = [];
      for (const session of sessions) {
        const buffer = await invoke({ type: 'session.buffer', id: session.id });
        evidence.failure.buffers.push({ id: session.id, data: buffer.data.slice(-65536), sequence: buffer.sequence });
      }
      await page.screenshot({ animations: 'disabled', path: join(output, 'failure.png') });
    } catch (captureError) { evidence.failure.captureError = String(captureError); }
  }
}
finally {
  const cleanupErrors = [];
  evidence.starts = lines(starts);
  if (app) {
    try { await app.evaluate(() => globalThis.nativeSmoke?.release?.()); } catch { /* Closing an owned app does not require IPC availability. */ }
    try { await app.close(); } catch (error) { cleanupErrors.push(error); }
  }
  loopback.closeAllConnections(); if (loopback.listening) await new Promise(done => loopback.close(done));
  for (const child of appProcesses) if (child.exitCode === null && child.signalCode === null) cleanupErrors.push(new Error('Owned packaged app has not exited'));
  const alive = lines(starts).filter(value => { try { process.kill(value.pid, 0); return true; } catch (error) { if (error.code === 'ESRCH') return false; throw error; } });
  if (alive.length) cleanupErrors.push(new Error('Owned native processes remain alive'));
  evidence.cleanup = { appPids: appProcesses.map(value => value.pid), appsExited: !appProcesses.some(value => value.exitCode === null && value.signalCode === null), nativeProcessesAlive: alive.map(value => value.pid), loopbackClosed: !loopback.listening };
  evidence.realProviderTurns = nativeRequests;
  if (!cleanupErrors.length) { rmSync(root, { recursive: true, force: true }); evidence.cleanup.rootRemoved = !existsSync(root); }
  evidence.completed = completed && !failure && !cleanupErrors.length; evidence.finishedAt = new Date().toISOString();
  writeFileSync(join(output, 'receipt.json'), JSON.stringify(evidence, null, 2) + '\n', { mode: 0o600 });
  if (cleanupErrors.length) throw new AggregateError(failure ? [failure, ...cleanupErrors] : cleanupErrors, 'Packaged native flow cleanup failed');
}
if (failure) throw failure;
console.log(JSON.stringify({ scope: evidence.scope, completed: evidence.completed, providers, realProviderTurns: nativeRequests, sourceFallbacks: 0, osClipboardCalls: 0, receipt: join(output, 'receipt.json') }));
