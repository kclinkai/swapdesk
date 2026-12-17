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
  writeFileSync(bootstrap, `const {app,ipcMain}=require('electron');const handle=ipcMain.handle.bind(ipcMain);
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
    await app.evaluate(() => { globalThis.ownedBootstrapRetryAllowed = true; });
    await page.getByRole('button', { name: 'Reload', exact: true }).click();
    await expect(page.getByRole('heading', { name: '대시보드.', exact: true })).toBeVisible();
    assert.equal(await app.evaluate(() => globalThis.ownedBootstrapFailed && globalThis.ownedBootstrapRetried), true); assert.deepEqual(errors, []);
    console.log('PASS: rejected initial snapshot remains actionable and explicit retry opens the workspace; source built main, owned home.');
  } catch (error) { failure = error; await captureOwnedUIFailure({ app, page, root, output, error, rendererErrors: errors }); throw error; }
  finally { await cleanupOwnedResources([() => app?.close()], () => rmSync(root, { recursive: true, force: true }), failure); }
}
