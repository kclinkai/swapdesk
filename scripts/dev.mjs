import { spawn as spawnProcess } from 'node:child_process';
import { createServer as createViteServer } from 'vite';
import { pathToFileURL } from 'node:url';
import electronExecutable from 'electron';

export async function runDev({ build = () => import('./build.mjs'), createServer = createViteServer, spawn = spawnProcess, events = process, env = process.env, grace = 12000, forceGrace = 1000, reportError = error => process.stderr.write(`${error.stack ?? error}\n`) } = {}) {
  let server, child, exited = false, closing = false, requestedCode, shutdown, serverClosed, childCode, childSignal, childError = false, signalRequested = false, startupError = false;
  let complete;
  const completed = new Promise(resolve => { complete = resolve; });
  const request = (code, bySignal = false) => { if (closing) return; closing = true; requestedCode = code; signalRequested = bySignal; if (server) closeServer(); complete(code); };
  const interrupt = () => request(130, true), terminate = () => request(143, true);
  events.on('SIGINT', interrupt); events.on('SIGTERM', terminate);
  const closeServer = () => {
    if (serverClosed) return serverClosed;
    if (!server) return Promise.resolve();
    // Vite removes its forced process-exit signal handler before close() first yields.
    try { serverClosed = Promise.resolve(server.close()); }
    catch (error) { serverClosed = Promise.reject(error); }
    void serverClosed.catch(() => {});
    return serverClosed;
  };
  let childDone = Promise.resolve();
  const startup = (async () => {
    await build(); if (closing) return;
    server = await createServer(); if (closing) { await closeServer(); return; }
    await server.listen(); if (closing) { await closeServer(); return; }
    const childEnv = { ...env, SWAPDESK_DEV_URL: 'http://127.0.0.1:5178' }; delete childEnv.ELECTRON_RUN_AS_NODE;
    child = spawn(electronExecutable, ['.'], { stdio: ['inherit', 'inherit', 'inherit', 'ipc'], detached: true, env: childEnv });
    childDone = new Promise(resolve => {
      const done = (code, signal = null) => { if (exited) return; exited = true; childCode = code; childSignal = signal; resolve(); request(code ?? 1); };
      child.on('error', () => { childError = true; if (child.pid === undefined) done(1); else request(1); });
      child.once('exit', done);
    });
  })().catch(error => { reportError(error); startupError = true; request(1); });
  const wait = (promise, milliseconds) => new Promise(resolve => {
    const timer = setTimeout(() => resolve(false), Math.max(0, milliseconds));
    promise.then(() => { clearTimeout(timer); resolve(true); }, () => { clearTimeout(timer); resolve(false); });
  });
  const cleanup = () => {
    if (shutdown) return shutdown;
    shutdown = (async () => {
      const deadline = performance.now() + grace;
      let ok = await wait(startup, deadline - performance.now()) && !startupError;
      if (child && !exited) {
        let delivered = false;
        if (typeof child.send === 'function') {
          if (child.connected) delivered = await wait(new Promise((resolve, reject) => {
            try { child.send({ type: 'swapdesk.dev.quit' }, error => error ? reject(error) : resolve()); }
            catch (error) { reject(error); }
          }), deadline - performance.now());
          if (!delivered) ok = false;
        }
        if (!delivered) { try { child.kill('SIGTERM'); } catch { ok = false; } }
        if (!await wait(childDone, deadline - performance.now())) {
          ok = false;
          try { if (!exited) child.kill('SIGKILL'); } catch { ok = false; }
          if (!await wait(childDone, forceGrace)) ok = false;
        }
      }
      if (child && (childError || signalRequested && childCode !== 0 || childSignal !== null)) ok = false;
      if (server) {
        try { if (!await wait(closeServer(), Math.max(0, deadline + forceGrace - performance.now()))) ok = false; }
        catch { ok = false; }
      }
      events.removeListener('SIGINT', interrupt); events.removeListener('SIGTERM', terminate);
      return ok;
    })(); return shutdown;
  };
  try { await completed; const ok = await cleanup(); return ok ? requestedCode ?? 1 : 1; }
  finally { await cleanup(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await runDev();
