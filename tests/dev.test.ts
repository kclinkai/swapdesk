import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { createConnection } from 'node:net';
import { EventEmitter } from 'node:events';
import { temporary } from './helpers';
import { processBirth } from '../electron/external-sessions';

const devModule = pathToFileURL(resolve('scripts/dev.mjs')).href;
const viteModule = import.meta.resolve('vite');
async function until(check: () => boolean) { const end = performance.now() + 5000; while (!check()) { assert.ok(performance.now() < end); await delay(10); } }
function group(pid: number) { const result = spawnSync('/bin/ps', ['-p', String(pid), '-o', 'pgid='], { encoding: 'utf8', timeout: 2000 }); assert.equal(result.status, 0); assert.match(result.stdout.trim(), /^\d+$/); return result.stdout.trim(); }

for (const signal of ['SIGINT', 'SIGTERM'] as const) for (const ignoreQuit of [false, true]) test(`dev ${signal} drains its server and owned IPC child${ignoreQuit ? ' and reports forced shutdown failure' : ''}`, async t => {
  const root = temporary(t), marker = join(root, 'lifecycle.jsonl'), driver = join(root, 'driver.mjs');
  writeFileSync(driver, `import {runDev} from ${JSON.stringify(devModule)};
    import {createServer} from 'node:net';import {spawn,spawnSync} from 'node:child_process';import {appendFileSync} from 'node:fs';
    const marker=${JSON.stringify(marker)};const log=value=>appendFileSync(marker,JSON.stringify(value)+'\\n');
    process.send({type:'fixture.bootstrap-ready'});
    const server=createServer(socket=>socket.end());
    process.exitCode=await runDev({build:async()=>{},grace:${ignoreQuit ? 150 : 1000},forceGrace:1000,
      createServer:async()=>({listen:()=>new Promise(resolve=>server.listen(0,'127.0.0.1',()=>{log({port:server.address().port});resolve();})),close:()=>new Promise(resolve=>server.close(()=>{log({closed:true});resolve();}))}),
      spawn:(command,args,options)=>{log({args,stdio:options.stdio,detached:options.detached});const owned=spawn(process.execPath,['-e',${JSON.stringify(`const fs=require('node:fs');process.on('message',value=>{if(value?.type==='swapdesk.dev.quit'){fs.appendFileSync(${JSON.stringify(marker)},JSON.stringify({quit:true})+'\\n');${ignoreQuit ? '' : 'setTimeout(()=>process.exit(0),200);'}}});process.on('SIGTERM',()=>{});fs.appendFileSync(${JSON.stringify(marker)},JSON.stringify({ready:true,pid:process.pid})+'\\n');setInterval(()=>{},1000);`)}],{stdio:['ignore','ignore','ignore','ipc'],detached:options.detached});const birth=spawnSync('/bin/ps',['-p',String(owned.pid),'-o','lstart='],{encoding:'utf8',env:{...process.env,TZ:'UTC',LC_ALL:'C'},timeout:2000});if(birth.status!==0||!birth.stdout.trim()){owned.kill('SIGKILL');throw Error('Owned child birth unavailable');}process.send({type:'fixture.owned',pid:owned.pid,birth:birth.stdout.trim()});return owned;}});`);
  const sentinel = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
  const child = spawn(process.execPath, [driver], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  const stderr: Buffer[] = []; child.stderr!.on('data', bytes => stderr.push(bytes));
  const exited = new Promise<number | null>(resolve => child.once('exit', code => resolve(code)));
  let ownedPid: number | undefined, ownedBirth: string | undefined;
  child.on('message', value => {
    const message = value as { type?: string; pid?: number; birth?: string };
    if (message?.type === 'fixture.owned' && Number.isInteger(message.pid) && message.birth) { ownedPid = message.pid; ownedBirth = message.birth; }
  });
  t.after(async () => {
    for (const current of [child, sentinel]) if (current.exitCode === null && current.signalCode === null) { const done = new Promise<void>(resolve => current.once('exit', () => resolve())); current.kill('SIGKILL'); await done; }
    if (ownedPid && ownedBirth) { try { if (processBirth(ownedPid) === ownedBirth) process.kill(ownedPid, 'SIGKILL'); } catch {} }
  });
  // Loading the real Vite/Electron module graph is infrastructure, not owned
  // child startup. Begin its unchanged readiness budget after an explicit IPC
  // bootstrap barrier; an exited driver must fail immediately with diagnostics.
  let bootstrapTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      new Promise<void>(resolve => child.on('message', value => { if ((value as { type?: string })?.type === 'fixture.bootstrap-ready') resolve(); })),
      exited.then(code => { throw new Error(`Dev fixture exited before bootstrap (${code}): ${Buffer.concat(stderr).toString()}`); }),
      new Promise<never>((_, reject) => { bootstrapTimer = setTimeout(() => reject(new Error(`Dev fixture module bootstrap stalled: ${Buffer.concat(stderr).toString()}`)), 30000); }),
    ]);
  } finally { clearTimeout(bootstrapTimer); }
  await until(() => {
    assert.equal(child.exitCode, null, `Dev fixture exited before its owned child became ready: ${Buffer.concat(stderr).toString()}`);
    return !!ownedPid && !!ownedBirth && existsSync(marker) && readFileSync(marker, 'utf8').includes('"ready":true');
  });
  const rows = readFileSync(marker, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(rows.find(row => row.args).args, ['.']); assert.deepEqual(rows.find(row => row.stdio).stdio, ['inherit', 'inherit', 'inherit', 'ipc']); assert.equal(rows.find(row => row.detached).detached, true);
  assert.equal(ownedPid, rows.find(row => row.ready).pid); assert.equal(ownedBirth, processBirth(ownedPid!)); const port = rows.find(row => row.port).port;
  assert.notEqual(group(child.pid!), group(ownedPid!));
  const before = performance.now(); child.kill(signal);
  const code = await exited;
  assert.throws(() => process.kill(ownedPid!, 0), 'The owned child must exit before the dev parent returns.');
  assert.equal(code, ignoreQuit ? 1 : signal === 'SIGINT' ? 130 : 143, Buffer.concat(stderr).toString());
  assert.ok(performance.now() - before >= (ignoreQuit ? 100 : 150));
  assert.ok(readFileSync(marker, 'utf8').includes('"quit":true'));
  assert.ok(readFileSync(marker, 'utf8').includes('"closed":true'));
  ownedPid = undefined;
  assert.doesNotThrow(() => process.kill(sentinel.pid!, 0));
  const connected = await new Promise<boolean>(resolve => { const socket = createConnection({ host: '127.0.0.1', port }); socket.on('connect', () => { socket.destroy(); resolve(true); }); socket.on('error', () => resolve(false)); });
  assert.equal(connected, false);
});

for (const failure of ['disconnected', 'nonzero'] as const) test(`dev reports ${failure} owned IPC shutdown as failure`, async t => {
  const { runDev } = await import(devModule), events = new EventEmitter();
  let owned: ReturnType<typeof spawn> | undefined, closed = 0;
  t.after(async () => { if (owned && owned.exitCode === null && owned.signalCode === null) { const done = new Promise<void>(resolve => owned!.once('exit', () => resolve())); owned.kill('SIGKILL'); await done; } });
  const code = await runDev({ events, build: async () => {}, grace: 1500, forceGrace: 500,
    createServer: async () => ({ listen: async () => {}, close: async () => { closed++; } }),
    spawn: (_command: string, _args: string[], options: { detached: boolean }) => {
      const source = `process.on('message',message=>{if(message?.type==='swapdesk.dev.quit')process.exit(7);});process.on('SIGTERM',()=>setTimeout(()=>process.exit(0),20));process.send({ready:true});setInterval(()=>{},1000);`;
      owned = spawn(process.execPath, ['-e', source], { detached: options.detached, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
      owned.once('message', () => { if (failure === 'disconnected') owned!.disconnect(); events.emit('SIGTERM'); });
      return owned;
    },
  });
  assert.equal(code, 1); assert.equal(closed, 1); assert.equal(owned!.exitCode, failure === 'disconnected' ? 0 : 7);
  assert.equal(events.listenerCount('SIGTERM'), 0); assert.equal(events.listenerCount('SIGINT'), 0);
});

for (const expected of [7, 130]) test(`dev preserves natural owned child exit ${expected}`, async t => {
  const { runDev } = await import(devModule); let closed = 0, owned: ReturnType<typeof spawn> | undefined;
  t.after(async () => { if (owned && owned.exitCode === null && owned.signalCode === null) { const done = new Promise<void>(resolve => owned!.once('exit', () => resolve())); owned.kill('SIGKILL'); await done; } });
  const code = await runDev({ events: new EventEmitter(), build: async () => {},
    createServer: async () => ({ listen: async () => {}, close: async () => { closed++; } }),
    spawn: (_command: string, _args: string[], options: { detached: boolean }) => owned = spawn(process.execPath, ['-e', `setTimeout(()=>process.exit(${expected}),40)`], { detached: options.detached, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] }),
  });
  assert.equal(code, expected); assert.equal(closed, 1); assert.equal(owned!.exitCode, expected);
});

test('dev SIGTERM drains its owned IPC child before the actual Vite server can exit the parent', async t => {
  const root = temporary(t), marker = join(root, 'vite-lifecycle.jsonl'), driver = join(root, 'vite-driver.mjs');
  const childSource = String.raw`const fs=require('node:fs');const marker=${JSON.stringify(marker)};const log=value=>fs.appendFileSync(marker,JSON.stringify(value)+'\n');const born=require('node:child_process').spawnSync('/bin/ps',['-p',String(process.pid),'-o','lstart='],{encoding:'utf8',env:{...process.env,TZ:'UTC',LC_ALL:'C'},timeout:2000});if(born.status!==0||!born.stdout.trim())throw Error('Owned child birth unavailable');process.on('message',value=>{if(value?.type==='swapdesk.dev.quit'){log({quit:true,pid:process.pid});setTimeout(()=>{log({exited:true,pid:process.pid});process.exit(0);},220);}});log({ready:true,pid:process.pid,parentPid:process.ppid,birth:born.stdout.trim()});setInterval(()=>{},1000);`;
  writeFileSync(driver, `import {runDev} from ${JSON.stringify(devModule)};import {createServer} from ${JSON.stringify(viteModule)};import {spawn} from 'node:child_process';import {appendFileSync} from 'node:fs';
    const root=${JSON.stringify(root)},marker=${JSON.stringify(marker)},log=value=>appendFileSync(marker,JSON.stringify(value)+'\\n');
    process.exitCode=await runDev({build:async()=>{},grace:1500,forceGrace:500,
      createServer:async()=>{const server=await createServer({configFile:false,root,cacheDir:root+'/vite-cache',logLevel:'silent',appType:'custom',server:{host:'127.0.0.1',port:0,strictPort:true}});const close=server.close.bind(server);server.close=()=>{const result=close();result.then(()=>log({closed:true}));return result;};
        server.listen=()=>new Promise((resolve,reject)=>{server.httpServer.once('error',reject);server.httpServer.listen(0,'127.0.0.1',()=>{server.httpServer.removeListener('error',reject);log({port:server.httpServer.address().port});resolve(server);});});return server;},
      spawn:(_command,_args,options)=>spawn(process.execPath,['-e',${JSON.stringify(childSource)}],{stdio:['ignore','ignore','ignore','ipc'],detached:options.detached})});`);
  const parent = spawn(process.execPath, [driver], { stdio: ['ignore', 'ignore', 'pipe'] });
  const stderr: Buffer[] = []; parent.stderr.on('data', bytes => stderr.push(bytes));
  const finished = new Promise<number | null>(resolve => parent.once('exit', code => resolve(code)));
  let ownedPid: number | undefined, ownedBirth: string | undefined;
  t.after(async () => {
    if (parent.exitCode === null && parent.signalCode === null) { const done = new Promise<void>(resolve => parent.once('exit', () => resolve())); parent.kill('SIGKILL'); await done; }
    if (ownedPid && ownedBirth) {
      const alive = () => { try { process.kill(ownedPid!, 0); return true; } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false; throw error; } };
      if (alive()) { assert.equal(processBirth(ownedPid), ownedBirth, 'A reused process ID must be left untouched'); process.kill(ownedPid, 'SIGKILL'); await until(() => !alive()); }
    }
  });
  await until(() => existsSync(marker) && readFileSync(marker, 'utf8').includes('"ready":true'));
  const rows = readFileSync(marker, 'utf8').trim().split('\n').map(line => JSON.parse(line)), ready = rows.find(row => row.ready);
  ownedPid = ready.pid; ownedBirth = processBirth(ownedPid!); assert.equal(ownedBirth, ready.birth); assert.equal(ready.parentPid, parent.pid);
  const port = rows.find(row => row.port).port; assert.ok(Number.isInteger(port) && port > 0);
  const before = performance.now(); parent.kill('SIGTERM');
  let timer: ReturnType<typeof setTimeout> | undefined, code: number | null;
  try { code = await Promise.race([finished, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('The Vite development parent did not finish bounded shutdown')), 3000); })]); }
  finally { clearTimeout(timer); }
  assert.equal(code, 143, Buffer.concat(stderr).toString());
  assert.ok(performance.now() - before >= 180, 'The Vite handler must not bypass the owned child drain.');
  assert.throws(() => process.kill(ownedPid!, 0), { code: 'ESRCH' });
  const finalRows = readFileSync(marker, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.ok(finalRows.some(row => row.quit && row.pid === ownedPid)); assert.ok(finalRows.some(row => row.exited && row.pid === ownedPid)); assert.ok(finalRows.some(row => row.closed));
  ownedPid = undefined;
  const connected = await new Promise<boolean>(resolve => { const socket = createConnection({ host: '127.0.0.1', port }); socket.on('connect', () => { socket.destroy(); resolve(true); }); socket.on('error', () => resolve(false)); });
  assert.equal(connected, false);
});

test('dev closing during held startup prevents a later child and closes a created server', async () => {
  const { runDev } = await import(devModule), events = new EventEmitter();
  let release!: () => void, entered!: () => void, closed = 0, listens = 0, spawns = 0;
  const gate = new Promise<void>(resolve => { release = resolve; }), waiting = new Promise<void>(resolve => { entered = resolve; });
  const running = runDev({ events, build: async () => {}, createServer: async () => { entered(); await gate; return { listen: async () => { listens++; }, close: async () => { closed++; } }; }, spawn: () => { spawns++; throw new Error('Unexpected spawn'); } });
  await waiting; events.emit('SIGTERM'); release();
  assert.equal(await running, 143); assert.equal(spawns, 0); assert.equal(listens, 0); assert.equal(closed, 1);
  assert.equal(events.listenerCount('SIGINT'), 0); assert.equal(events.listenerCount('SIGTERM'), 0);
});

test('dev closes a server created after the startup shutdown deadline', async () => {
  const { runDev } = await import(devModule), events = new EventEmitter();
  let release!: () => void, entered!: () => void, closed = 0, spawns = 0;
  const gate = new Promise<void>(resolve => { release = resolve; }), waiting = new Promise<void>(resolve => { entered = resolve; });
  const running = runDev({ events, grace: 25, forceGrace: 25, build: async () => {}, createServer: async () => { entered(); await gate; return { listen: async () => { throw new Error('Unexpected listen'); }, close: async () => { closed++; } }; }, spawn: () => { spawns++; throw new Error('Unexpected spawn'); } });
  await waiting; events.emit('SIGTERM');
  assert.equal(await running, 1); assert.equal(closed, 0); assert.equal(spawns, 0);
  release(); await until(() => closed === 1);
  assert.equal(spawns, 0); assert.equal(events.listenerCount('SIGTERM'), 0);
});

test('dev reports a startup rejection that arrives after a signal request', async () => {
  const { runDev } = await import(devModule), events = new EventEmitter();
  let release!: () => void, entered!: () => void; const reported: Error[] = [];
  const gate = new Promise<void>(resolve => { release = resolve; }), waiting = new Promise<void>(resolve => { entered = resolve; });
  const running = runDev({ events, reportError: (error: Error) => reported.push(error), build: async () => {}, createServer: async () => { entered(); await gate; throw new Error('Owned startup failed'); }, spawn: () => { throw new Error('Unexpected spawn'); } });
  await waiting; events.emit('SIGINT'); release();
  assert.equal(await running, 1); assert.equal(reported[0]?.message, 'Owned startup failed'); assert.equal(events.listenerCount('SIGINT'), 0); assert.equal(events.listenerCount('SIGTERM'), 0);
});

test('dev spawn failure closes its server and returns a failure code', async () => {
  const { runDev } = await import(devModule); let closed = 0;
  const code = await runDev({ events: new EventEmitter(), build: async () => {}, createServer: async () => ({ listen: async () => {}, close: async () => { closed++; } }), spawn: () => spawn('/swapdesk-test-missing-executable', [], { stdio: 'ignore' }) });
  assert.equal(code, 1); assert.equal(closed, 1);
});
