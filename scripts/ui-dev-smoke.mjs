import { installOwnedNetwork, ownedUIEnvironment } from './owned-ui-harness.mjs';
import { createServer } from 'vite';
import { _electron as electron, expect } from '@playwright/test';
import { installOwnedClipboard, cleanupOwnedResources } from './owned-clipboard.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
const root = mkdtempSync(join(tmpdir(), 'swapdesk-dev-'));
let server, app, failure;
try {
  server = await createServer(); await server.listen();
  const env = ownedUIEnvironment(root, { SWAPDESK_DEV_URL: 'http://127.0.0.1:5178' }); env.SWAPDESK_DEV_URL = 'http://127.0.0.1:5178';
  app = await electron.launch({ args: [resolve('.')], env });
  await installOwnedClipboard(app); await installOwnedNetwork(app);
  const page = await app.firstWindow(), errors = []; page.on('pageerror', e => errors.push(e.message));
  await expect(page.getByRole('heading', { name: '대시보드.' })).toBeVisible();
  await expect(page.getByRole('button', { name: '첫 계정 연결하기', exact: true })).toBeVisible();
  if (errors.length) throw new Error(errors.join('\n'));
  console.log('PASS: loopback Vite development app loads with React refresh and the Electron bridge.');
} catch (error) { failure = error; throw error; }
finally { await cleanupOwnedResources([() => app?.close(), () => server?.close()], () => rmSync(root, { recursive: true, force: true }), failure); }
