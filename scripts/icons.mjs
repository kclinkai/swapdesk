// Rasterize the app's own SVG mark with its resolved design tokens.
import { _electron as electron } from '@playwright/test';
import { installOwnedClipboard, cleanupOwnedResources } from './owned-clipboard.mjs';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { execFileSync } from 'node:child_process';
const root = mkdtempSync(join(tmpdir(), 'swapdesk-icons-'));
const env = { ...process.env, SWAPDESK_TEST_ROOT: root }; delete env.ELECTRON_RUN_AS_NODE; delete env.SWAPDESK_DEV_URL;
let app, failure;
try {
  app = await electron.launch({ args: [resolve('.')], env });
  await installOwnedClipboard(app);
  const page = await app.firstWindow(); await page.locator('.brand-mark svg').waitFor();
  const assets = await page.evaluate(async () => {
    const original = document.querySelector('.brand-mark svg');
    const mark = original.cloneNode(true), styles = getComputedStyle(document.querySelector('.brand-mark'));
    const strokeWidth = parseFloat(getComputedStyle(original).strokeWidth) || 1.75;
    const probe = document.createElement('span'); document.body.append(probe); probe.style.color = 'var(--dos-fill-1)'; const backdrop = getComputedStyle(probe).color; probe.remove();
    const make = async (size, tray = false) => {
      const canvas = document.createElement('canvas'); canvas.width = size; canvas.height = size; const ctx = canvas.getContext('2d');
      if (!tray) {
        ctx.fillStyle = backdrop; ctx.beginPath(); ctx.roundRect(size * .07, size * .07, size * .86, size * .86, size * .22); ctx.fill();
        ctx.fillStyle = styles.backgroundColor; ctx.beginPath(); ctx.roundRect(size * .19, size * .19, size * .62, size * .62, size * .17); ctx.fill();
      }
      const inset = tray ? .05 : .31;
      const drawSize = Math.max(128, Math.ceil(size * (1 - inset * 2)));
      mark.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
      mark.setAttribute('stroke', tray ? 'black' : styles.color);
      mark.setAttribute('stroke-width', String(tray ? 2.05 : strokeWidth));
      mark.setAttribute('width', String(drawSize));
      mark.setAttribute('height', String(drawSize));
      const image = new Image(); image.src = 'data:image/svg+xml;base64,' + btoa(new XMLSerializer().serializeToString(mark)); await image.decode();
      ctx.drawImage(image, size * inset, size * inset, size * (1 - inset * 2), size * (1 - inset * 2));
      return canvas.toDataURL('image/png').split(',')[1];
    };
    const output = [];
    for (const size of [16, 32, 128, 256, 512]) {
      output.push({ name: `icon_${size}x${size}.png`, data: await make(size) });
      output.push({ name: `icon_${size}x${size}@2x.png`, data: await make(size * 2) });
    }
    return { icons: output, tray: await make(18, true), tray2x: await make(36, true) };
  });
  const iconset = join(root, 'SwapDesk.iconset'); mkdirSync(iconset);
  for (const item of assets.icons) writeFileSync(join(iconset, item.name), Buffer.from(item.data, 'base64'));
  writeFileSync('resources/icon.png', Buffer.from(assets.icons.at(-1).data, 'base64'));
  writeFileSync('resources/trayTemplate.png', Buffer.from(assets.tray, 'base64'));
  writeFileSync('resources/trayTemplate@2x.png', Buffer.from(assets.tray2x, 'base64'));
  execFileSync('/usr/bin/iconutil', ['-c', 'icns', iconset, '-o', resolve('resources/icon.icns')]);
  console.log('Generated native app and menu bar icons from the resolved SwapDesk mark.');
} catch (error) { failure = error; throw error; }
finally { await cleanupOwnedResources([() => app?.close()], () => rmSync(root, { recursive: true, force: true }), failure); }
