import { hiddenUIEnvironment, installOwnedNetworkInMain, ownedNetworkOptions } from './owned-ui-harness.mjs';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createConnection } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { installMemoryClipboard } from './owned-clipboard.mjs';
import electronExecutable from 'electron';
import { createHash } from 'node:crypto';

const output = resolve('artifacts/ui/dev-shutdown');
mkdirSync(output, { recursive: true });
const project = resolve('.'), results = [];
function birth(pid) {
  const result = spawnSync('/bin/ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8', timeout: 2000 });
  if (result.status !== 0 || !result.stdout.trim()) throw new Error('Owned process birth is unavailable');
  return result.stdout.trim();
}
function group(pid) {
  const result = spawnSync('/bin/ps', ['-p', String(pid), '-o', 'pgid='], { encoding: 'utf8', timeout: 2000 });
  assert.equal(result.status, 0); assert.match(result.stdout.trim(), /^\d+$/); return Number(result.stdout.trim());
}
const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { if (error.code === 'ESRCH') return false; throw error; } };
async function until(check, milliseconds = 60000) {
  const deadline = performance.now() + milliseconds;
  while (!await check()) { assert.ok(performance.now() < deadline, 'Owned dev lifecycle did not reach its expected state'); await delay(25); }
}
function listening() {
  return new Promise((done, fail) => {
    const socket = createConnection({ host: '127.0.0.1', port: 5178 });
    socket.once('connect', () => { socket.destroy(); done(true); });
    socket.once('error', error => { if (error.code === 'ECONNREFUSED') done(false); else fail(error); });
    socket.setTimeout(1000, () => { socket.destroy(); fail(new Error('Could not verify ownership of the development port')); });
  });
}
async function stopHandle(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const finished = new Promise(done => {
    child.once('exit', done);
    child.once('error', error => { if (child.pid === undefined) done(); });
  });
  const wait = async milliseconds => {
    let timer;
    try { return await Promise.race([finished.then(() => true), new Promise(done => { timer = setTimeout(() => done(false), milliseconds); })]); }
    finally { clearTimeout(timer); }
  };
  child.kill('SIGTERM');
  if (!await wait(14000) && child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL');
    assert.equal(await wait(2000), true, 'An owned child did not acknowledge SIGKILL');
  }
}

// The runner polls these files while the fixtures write them, so publish each one whole.
const publish = "const publish=(file,text)=>{fs.writeFileSync(file+'.tmp',text);fs.renameSync(file+'.tmp',file);};";

for (const signal of ['SIGINT', 'SIGTERM']) {
  assert.equal(await listening(), false, 'An existing development server must be left untouched');
  const root = mkdtempSync(join(tmpdir(), 'swapdesk-real-dev-shutdown-'));
  const adapter = join(root, 'owned-adapter.cjs'), cli = join(root, 'owned-claude.cjs'), codexCli = join(root, 'owned-codex.cjs'), ready = join(root, 'renderer-ready.json');
  const versionCalls = join(root, 'fixture-versions.jsonl');
  const main = join(root, 'electron-main.json'), ptyReady = join(root, 'pty-ready.json'), term = join(root, 'pty-term.json'), exited = join(root, 'pty-exited.json'), quit = join(root, 'will-quit.json');
  const childSpawn = join(root, 'owned-electron-spawn.json');
  const childExit = join(root, 'owned-electron-exit.json'), beforeQuit = join(root, 'before-quit.jsonl'), mainExit = join(root, 'main-exit.json');
  const errorFile = join(root, 'adapter-error.txt'), logPath = join(output, `${signal.toLowerCase()}.log`);
  const log = [];
  writeFileSync(cli, `#!${process.execPath}\nconst fs=require('node:fs'),path=require('node:path');${publish}const args=process.argv.slice(2);
    if(args.includes('--version')){fs.appendFileSync(${JSON.stringify(versionCalls)},JSON.stringify({pid:process.pid,executable:process.argv[1],args:['--version']})+'\\n');console.log('2.1.283 (Owned offline fixture)');process.exit(0);}
    if(args.length===1&&args[0]==='--help'){console.log('--resume --session-id --print --model --tools --strict-mcp-config --mcp-config --no-session-persistence --output-format --settings app-server resume login --no-daemon --no-alt-screen');process.exit(0);}
    if(args.join(' ')==='auth login --help'){console.log('--claudeai');process.exit(0);}
    if(args.join(' ')==='auth status --help'){console.log('--json');process.exit(0);}
    if(args.join(' ')==='app-server --help'){console.log('generate-json-schema');process.exit(0);}
    if(args.join(' ')==='exec --help'){console.log('--ephemeral --json --skip-git-repo-check --ignore-user-config --model --sandbox --disable');process.exit(0);}
    if(args[0]==='auth'&&args[1]==='status'){console.log(JSON.stringify({loggedIn:true,authMethod:'oauth_token',accountUuid:'owned-fixture',email:'owned@example.test',subscriptionType:'max'}));process.exit(0);}
    const profile=process.env.CLAUDE_CONFIG_DIR;if(!profile||!profile.startsWith(${JSON.stringify(root)}+'/'))throw Error('Foreign profile refused');
    const id=args[args.indexOf('--session-id')+1];if(!/^[a-f0-9-]{36}$/.test(id))throw Error('Missing owned session ID');
    const folder=path.join(profile,'projects','owned');fs.mkdirSync(folder,{recursive:true});publish(path.join(folder,id+'.jsonl'),JSON.stringify({type:'system',sessionId:id})+'\\n');
    let stopped=false;const stop=()=>{if(stopped)return;stopped=true;publish(${JSON.stringify(term)},JSON.stringify({pid:process.pid}));setTimeout(()=>{publish(${JSON.stringify(exited)},JSON.stringify({pid:process.pid}));process.exit(0);},220);};
    const born=require('node:child_process').spawnSync('/bin/ps',['-p',String(process.pid),'-o','lstart='],{encoding:'utf8',timeout:2000});if(born.status!==0||!born.stdout.trim())throw Error('Owned PTY identity unavailable');
    process.on('SIGTERM',stop);process.on('SIGHUP',stop);publish(${JSON.stringify(ptyReady)},JSON.stringify({pid:process.pid,parentPid:process.ppid,birth:born.stdout.trim(),homeUnchanged:process.env.HOME===${JSON.stringify(process.env.HOME)},id}));console.log('OWNED DELAYED PTY READY');setInterval(()=>{},1000);\n`, { mode: 0o700 });
  writeFileSync(codexCli, readFileSync(cli), { mode: 0o700 });
  mkdirSync(join(root, '.swapdesk'), { mode: 0o700 });
  const seededSettings = { automaticUpdateChecks: false, autoDownloadUpdates: false, unifiedStatusline: false, accountBanner: false, sharedSkills: false, claudePath: cli, codexPath: codexCli, launchAtLogin: false, closeToTray: false, terminalScreenReaderMode: 'auto' };
  writeFileSync(join(root, '.swapdesk/state.json'), JSON.stringify({ version: 1, accounts: [], sessions: [], active: {}, activities: [], settings: seededSettings }) + '\n', { mode: 0o600 });
  writeFileSync(adapter, `const fs=require('node:fs');${publish}let electron;if(process.versions.electron){try{electron=require('electron');}catch{}};
    if(electron?.app&&process.env.SWAPDESK_TEST_ROOT===${JSON.stringify(root)}){
      const {app}=electron;const born=require('node:child_process').spawnSync('/bin/ps',['-p',String(process.pid),'-o','lstart='],{encoding:'utf8',timeout:2000});if(born.status!==0||!born.stdout.trim())throw Error('Owned Electron identity unavailable');publish(${JSON.stringify(main)},JSON.stringify({pid:process.pid,parentPid:process.ppid,birth:born.stdout.trim(),homeUnchanged:process.env.HOME===${JSON.stringify(process.env.HOME)},executable:process.execPath,channelOpen:!!process.channel&&process.connected,packaged:app.isPackaged}));
      // A hidden app blocks the clipboard while it loads, so install the in-memory one afterwards.
      app.whenReady().then(()=>(${installMemoryClipboard.toString()})(electron));app.setLoginItemSettings=()=>{};
      (${installOwnedNetworkInMain.toString()})(electron,${JSON.stringify(ownedNetworkOptions())});
      app.on('before-quit',()=>fs.appendFileSync(${JSON.stringify(beforeQuit)},JSON.stringify({pid:process.pid,time:Date.now()})+'\\n'));
      process.on('exit',code=>publish(${JSON.stringify(mainExit)},JSON.stringify({pid:process.pid,code})));
      app.once('will-quit',()=>publish(${JSON.stringify(quit)},JSON.stringify(globalThis.__swapdeskOwnedClipboard.inspect())));
      let started=false;app.on('browser-window-created',(_event,window)=>window.webContents.once('did-finish-load',()=>{
        if(started)return;started=true;setTimeout(async()=>{try{
          const deadline=Date.now()+5000;let initialVersionCalls=[];for(;;){if(fs.existsSync(${JSON.stringify(versionCalls)}))initialVersionCalls=fs.readFileSync(${JSON.stringify(versionCalls)},'utf8').trim().split('\\n').filter(Boolean).map(line=>JSON.parse(line));if(initialVersionCalls.some(row=>row.executable===${JSON.stringify(cli)})&&initialVersionCalls.some(row=>row.executable===${JSON.stringify(codexCli)}))break;if(Date.now()>deadline)throw Error('Owned initial version probes did not complete');await new Promise(done=>setTimeout(done,20));}
          const result=await window.webContents.executeJavaScript(${JSON.stringify(`(async()=>{
            const invoke=command=>window.relay.invoke(command);
            await invoke({type:'settings.update',settings:{claudePath:cliPlaceholder,codexPath:codexPlaceholder,sharedSkills:false,unifiedStatusline:false,accountBanner:false,closeToTray:false,launchAtLogin:false}});
            await invoke({type:'account.add',provider:'claude',name:'Owned delayed dev'});
            const account=(await invoke({type:'snapshot'})).accounts.find(account=>account.name==='Owned delayed dev');
            await invoke({type:'account.refresh',id:account.id});
            await invoke({type:'session.start',id:account.id,cwd:rootPlaceholder,name:'Owned dev shutdown'});
            const state=await invoke({type:'snapshot'});return {home:state.home,accountId:account.id,sessionId:state.sessions.find(session=>session.name==='Owned dev shutdown').id};
          })()`.replace('cliPlaceholder', JSON.stringify(cli)).replace('codexPlaceholder', JSON.stringify(codexCli)).replace('rootPlaceholder', JSON.stringify(root)))});
          const entry=require('node:path').join(app.getAppPath(),'dist-electron/main.cjs');
          publish(${JSON.stringify(ready)},JSON.stringify({...result,initialVersionCalls,pid:process.pid,mainEntry:entry,mainLoaded:!!require.cache[entry],electron:process.versions.electron}));
        }catch(error){publish(${JSON.stringify(errorFile)},String(error.stack??error));app.exit(1);}},250);
      }));
    }
    if(!process.versions.electron&&process.env.SWAPDESK_TEST_ROOT===${JSON.stringify(root)}&&process.argv[1]===${JSON.stringify(resolve('scripts/dev.mjs'))}){
      const childProcess=require('node:child_process'),original=childProcess.spawn;
      childProcess.spawn=function(command,args,options){
        const owned=command===${JSON.stringify(electronExecutable)}&&Array.isArray(args)&&args.length===1&&args[0]==='.'&&options?.env?.SWAPDESK_TEST_ROOT===${JSON.stringify(root)};
        const actual=owned?['-r',${JSON.stringify(adapter)},...args]:args;
        const actualOptions=owned?{...options,env:{...options.env}}:options;if(owned){delete actualOptions.env.NODE_OPTIONS;delete actualOptions.env.NODE_PATH;}
        const child=original.call(this,command,actual,actualOptions);
        if(owned){publish(${JSON.stringify(childSpawn)},JSON.stringify({parentPid:process.pid,pid:child.pid,executable:command,originalArgv:args,actualArgv:actual,stdio:actualOptions.stdio,detached:actualOptions.detached,environmentKeys:Object.keys(actualOptions.env).sort(),nodeOptionsAbsent:!Object.hasOwn(actualOptions.env,'NODE_OPTIONS'),nodePathAbsent:!Object.hasOwn(actualOptions.env,'NODE_PATH'),homeUnchanged:actualOptions.env.HOME===process.env.HOME}));child.once('exit',(code,signal)=>publish(${JSON.stringify(childExit)},JSON.stringify({pid:child.pid,code,signal})));}
        return child;
      };
      require('node:module').syncBuiltinESMExports();
    }\n`);
  const fixtureEnv = { ...process.env, HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1', ALL_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1,localhost' };
  for (const key of Object.keys(fixtureEnv)) if (/^(ANTHROPIC_|CLAUDE_|CLAUDECODE$|CODEX_|OPENAI_|ELECTRON_|VITE_|SWAPDESK_|NODE_OPTIONS$|NODE_PATH$)/.test(key)) delete fixtureEnv[key];
  const env = { ...fixtureEnv, SWAPDESK_TEST_ROOT: root, ...hiddenUIEnvironment(root), NODE_OPTIONS: `--require ${JSON.stringify(adapter)}` };
  let child, sentinel, mainIdentity, ptyIdentity, failure;
  try {
    sentinel = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { env: fixtureEnv, stdio: 'ignore' });
    child = spawn(process.execPath, [resolve('scripts/dev.mjs')], { cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'] });
    for (const stream of [child.stdout, child.stderr]) stream.on('data', bytes => log.push(bytes));
    const done = new Promise(done => child.once('exit', (code, reason) => done({ code, reason })));
    await until(() => {
      if (!mainIdentity && existsSync(main)) {
        const owned = JSON.parse(readFileSync(main, 'utf8'));
        assert.equal(owned.parentPid, child.pid); assert.equal(owned.executable, electronExecutable);
        if (alive(owned.pid)) { assert.equal(birth(owned.pid), owned.birth); mainIdentity = { pid: owned.pid, birth: owned.birth }; }
      }
      if (!ptyIdentity && mainIdentity && existsSync(ptyReady)) {
        const owned = JSON.parse(readFileSync(ptyReady, 'utf8'));
        assert.equal(owned.parentPid, mainIdentity.pid); assert.equal(birth(mainIdentity.pid), mainIdentity.birth);
        if (alive(owned.pid)) { assert.equal(birth(owned.pid), owned.birth); ptyIdentity = { pid: owned.pid, birth: owned.birth }; }
      }
      if (existsSync(errorFile)) throw new Error(readFileSync(errorFile, 'utf8'));
      if (child.exitCode !== null || child.signalCode !== null) throw new Error('Actual development parent exited before the public IPC flow was ready');
      return existsSync(ready) && existsSync(ptyReady);
    });
    const state = JSON.parse(readFileSync(ready, 'utf8')), mainProcess = JSON.parse(readFileSync(main, 'utf8')), ptyProcess = JSON.parse(readFileSync(ptyReady, 'utf8')), spawned = JSON.parse(readFileSync(childSpawn, 'utf8'));
    assert.equal(state.home, root); assert.ok(state.initialVersionCalls.some(row => row.executable === cli)); assert.ok(state.initialVersionCalls.some(row => row.executable === codexCli)); assert.ok(state.initialVersionCalls.every(row => [cli, codexCli].includes(row.executable))); assert.equal(mainProcess.parentPid, child.pid); assert.equal(ptyProcess.parentPid, mainProcess.pid);
    assert.equal(mainProcess.homeUnchanged, true); assert.equal(ptyProcess.homeUnchanged, true);
    assert.equal(mainProcess.channelOpen, true); assert.equal(mainProcess.packaged, false);
    assert.equal(spawned.parentPid, child.pid); assert.equal(spawned.pid, mainProcess.pid); assert.equal(spawned.executable, electronExecutable);
    assert.deepEqual(spawned.originalArgv, ['.']); assert.deepEqual(spawned.actualArgv, ['-r', adapter, '.']);
    assert.deepEqual(spawned.stdio, ['inherit', 'inherit', 'inherit', 'ipc']); assert.equal(spawned.detached, true);
    assert.equal(spawned.nodeOptionsAbsent, true); assert.equal(spawned.nodePathAbsent, true); assert.equal(spawned.homeUnchanged, true);
    assert.equal(mainProcess.executable, electronExecutable); assert.equal(state.mainEntry, resolve('dist-electron/main.cjs')); assert.equal(state.mainLoaded, true); assert.ok(state.electron);
    const mainDigest = createHash('sha256').update(readFileSync(state.mainEntry)).digest('hex');
    const groups = { parent: group(child.pid), main: group(mainIdentity.pid) }; assert.notEqual(groups.parent, groups.main); assert.equal(groups.main, mainIdentity.pid);
    assert.equal(mainIdentity?.pid, mainProcess.pid); assert.equal(ptyIdentity?.pid, ptyProcess.pid);
    assert.equal(await listening(), true); const before = performance.now(); child.kill(signal);
    let timeout;
    let result;
    try { result = await Promise.race([done, new Promise((_, fail) => { timeout = setTimeout(() => fail(new Error('Actual development parent did not drain within its grace')), 15000); })]); }
    finally { clearTimeout(timeout); }
    assert.equal(result.code, signal === 'SIGINT' ? 130 : 143); assert.equal(result.reason, null); assert.ok(performance.now() - before >= 150);
    assert.equal(alive(mainIdentity.pid), false); assert.equal(alive(ptyIdentity.pid), false); assert.equal(alive(sentinel.pid), true);
    assert.ok(existsSync(term)); assert.ok(existsSync(exited)); assert.ok(existsSync(quit)); assert.equal(await listening(), false);
    const actualExit = JSON.parse(readFileSync(childExit, 'utf8')), processExit = JSON.parse(readFileSync(mainExit, 'utf8'));
    assert.equal(actualExit.pid, mainIdentity.pid); assert.equal(actualExit.code, 0); assert.equal(actualExit.signal, null); assert.equal(processExit.code, 0); assert.ok(existsSync(beforeQuit));
    const saved = JSON.parse(readFileSync(join(root, '.swapdesk/state.json'), 'utf8'));
    assert.equal(saved.sessions.find(session => session.id === state.sessionId).state, 'stopped');
    assert.equal(saved.settings.claudePath, cli); assert.equal(saved.settings.codexPath, codexCli);
    const clipboard = JSON.parse(readFileSync(quit, 'utf8')); assert.equal(clipboard.isolated, true); assert.equal(clipboard.osCalls, 0);
    assert.equal(createHash('sha256').update(readFileSync(state.mainEntry)).digest('hex'), mainDigest);
    results.push({ signal, scope: 'actual-dev-parent-and-Electron-main-with-owned-PTY', parentArgv: [process.execPath, resolve('scripts/dev.mjs')], electronSpawn: spawned, groups, actualElectronExit: actualExit, mainProcessExit: processExit, beforeQuitObserved: true, testAdapterOnlyPreload: true, electronExecutable: mainProcess.executable, electronVersion: state.electron, mainEntry: state.mainEntry, mainSha256: mainDigest, mainRequireCacheConfirmed: true, parentExit: result.code, delayedPTYExitConfirmed: true, savedStoppedReadback: true, portClosed: true, unrelatedOwnedSentinelAlive: true, publicRendererIPC: true, realHomeUnchanged: true, fixtureOnlyCLI: true, initialVersionCalls: state.initialVersionCalls, initialOwnedCLIsPreseeded: true, clipboard, ownedHandlesRemaining: 0 });
  } catch (error) { failure = error; }
  finally {
    const cleanupErrors = [];
    try { writeFileSync(logPath, Buffer.concat(log)); } catch (error) { cleanupErrors.push(error); }
    const handles = await Promise.allSettled([stopHandle(child), stopHandle(sentinel)]);
    for (const result of handles) if (result.status === 'rejected') cleanupErrors.push(result.reason);
    for (const identity of [mainIdentity, ptyIdentity]) try {
      if (identity && alive(identity.pid)) {
        assert.equal(birth(identity.pid), identity.birth, 'A reused PID must be left untouched'); process.kill(identity.pid, 'SIGKILL'); await until(() => !alive(identity.pid), 2000);
      }
    } catch (error) { cleanupErrors.push(error); }
    if (cleanupErrors.length) failure = new AggregateError([...(failure ? [failure] : []), ...cleanupErrors], 'Owned dev lifecycle or cleanup failed');
    if (!failure) rmSync(root, { recursive: true, force: true });
    else console.error(`Owned dev failure evidence preserved at ${root}`);
  }
  if (failure) throw failure;
}
writeFileSync(join(output, 'results.json'), JSON.stringify(results, null, 2) + '\n');
console.log(JSON.stringify({ results, realProviderTurns: 0, remainingOwnedResources: 0 }));
