import { _electron as electron, expect } from '@playwright/test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ownedUIEnvironment, observeOwnedCommands, captureOwnedUIFailure } from './owned-ui-harness.mjs';
import { installOwnedClipboard, cleanupOwnedResources } from './owned-clipboard.mjs';

// Startup fault injection exercises the built main entry; packaged startup has its own install checks.
if (!process.env.SWAPDESK_APP) {
  const root = mkdtempSync(join(tmpdir(), 'swapdesk-bootstrap-recovery-')), output = resolve('artifacts/ui/bootstrap-recovery');
  mkdirSync(output, { recursive: true });
  const bootstrap = join(root, 'owned-bootstrap.cjs');
  const steps = `const steps=globalThis.ownedSteps=[],step=name=>{if(steps.at(-1)!==name)steps.push(name);},children=require('node:child_process');
    for(const name of ['spawn','execFile']){const start=children[name];children[name]=function(...args){step('cli');return Reflect.apply(start,this,args);};}`;
  writeFileSync(bootstrap, `const {app,ipcMain}=require('electron');const handle=ipcMain.handle.bind(ipcMain);${steps}
    app.on('web-contents-created',(_,contents)=>{const send=contents.send.bind(contents);contents.send=(channel,event,...rest)=>{
      if(channel==='relay:event'&&event?.type==='state'&&!globalThis.ownedBootstrapRetried)return;
      return send(channel,event,...rest);
    };});
    ipcMain.handle=(channel,handler)=>handle(channel,async function(...args){
      const command=args[1];
      if(channel==='relay:command'&&command?.type==='snapshot'){
        if(!globalThis.ownedBootstrapRetryAllowed){globalThis.ownedBootstrapFailed=true;return {ok:false,error:{code:'storage',message:'Owned initial snapshot failure',retryable:true}};}
        globalThis.ownedBootstrapRetried=true;
      }
      return Reflect.apply(handler,this,args);
    });require(${JSON.stringify(resolve('dist-electron/main.cjs'))});\n`);
  let app, page, failure; const errors = [];
  try {
    app = await electron.launch({ args: [bootstrap], env: ownedUIEnvironment(root), timeout: 30000 });
    await installOwnedClipboard(app); await observeOwnedCommands(app);
    page = await app.firstWindow(); page.setDefaultTimeout(12000); page.on('pageerror', error => errors.push(error.message));
    await expect(page.getByRole('alert')).toContainText('Owned initial snapshot failure');
    await expect.poll(() => app.evaluate(() => globalThis.ownedSteps), { timeout: 20000 }).toEqual(['cli']);
    await app.evaluate(() => { globalThis.ownedBootstrapRetryAllowed = true; });
    await page.getByRole('button', { name: 'Reload', exact: true }).click();
    await expect(page.getByRole('heading', { name: '대시보드.', exact: true })).toBeVisible();
    assert.equal(await app.evaluate(() => globalThis.ownedBootstrapFailed && globalThis.ownedBootstrapRetried), true); assert.deepEqual(errors, []);
    await app.close(); app = undefined;

    // Another home, because the first one keeps the result of its CLI checks.
    const order = join(root, 'owned-order.cjs'), fresh = join(root, 'fresh');
    mkdirSync(fresh);
    writeFileSync(order, `const {ipcMain}=require('electron');const handle=ipcMain.handle.bind(ipcMain);${steps}
      ipcMain.handle=(channel,handler)=>handle(channel,async function(...args){
        const value=await Reflect.apply(handler,this,args);if(args[1]?.type==='snapshot')step('state');return value;
      });require(${JSON.stringify(resolve('dist-electron/main.cjs'))});\n`);
    app = await electron.launch({ args: [order], env: ownedUIEnvironment(fresh), timeout: 30000 });
    page = await app.firstWindow(); page.setDefaultTimeout(12000); page.on('pageerror', error => errors.push(error.message));
    await expect(page.getByRole('heading', { name: '대시보드.', exact: true })).toBeVisible();
    await expect.poll(() => app.evaluate(() => globalThis.ownedSteps.slice(0, 2)), { timeout: 20000 }).toEqual(['state', 'cli']);
    assert.deepEqual(errors, []);
    console.log('PASS: rejected initial snapshot remains actionable and explicit retry opens the workspace, a page without a state does not hold up the CLI checks, and the first screen comes before them; source built main, owned home.');
  } catch (error) { failure = error; await captureOwnedUIFailure({ app, page, root, output, error, rendererErrors: errors }); throw error; }
  finally { await cleanupOwnedResources([() => app?.close()], () => rmSync(root, { recursive: true, force: true }), failure); }
}
