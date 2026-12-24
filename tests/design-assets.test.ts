import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Icon, ICON_NAMES, ProviderMark, type IconName } from '../src/icons';
import palette from '../shared/terminal-palette.json';
import { terminalColor } from '../electron/terminal-colors';

const hexToRgb = (hex: string) => [1, 3, 5].map(start => parseInt(hex.slice(start, start + 2), 16));
const luminance = (rgb: number[]) => rgb
  .map(v => v / 255)
  .map(v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
  .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
const contrast = (a: string, b: string) => {
  const la = luminance(hexToRgb(a)), lb = luminance(hexToRgb(b));
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
};

test('canonical design profiles stay byte-identical and match generated CSS, receipts, and bundle', () => {
  const canonical = readFileSync('.dev-os/design/profile.json');
  const packaged = readFileSync('resources/design/profile.json');
  assert.equal(canonical.equals(packaged), true);

  const resolved = JSON.parse(execFileSync(
    process.execPath,
    ['resources/design/scripts/dev-os-design-resolve.mjs', '--profile-stdin', '--emit-json'],
    { input: canonical, encoding: 'utf8', maxBuffer: 2 * 1024 * 1024 },
  ));
  assert.equal(readFileSync('src/design/dev-os-design.generated.css', 'utf8'), resolved.css);
  assert.deepEqual(JSON.parse(readFileSync('src/design/dev-os-design.receipt.json', 'utf8')), resolved.receipt);
  assert.deepEqual(JSON.parse(readFileSync('resources/design/dev-os-design.bundle.json', 'utf8')), resolved);

  const quotaReceipt = JSON.parse(readFileSync('src/design/quota-colors.receipt.json', 'utf8'));
  const profile = JSON.parse(canonical.toString('utf8'));
  for (const [role, hue] of Object.entries({ 'quota-low': 'ember', 'quota-full': 'cobalt', 'provider-claude': 'ember', 'provider-claude-bg': 'ember', 'provider-codex': 'violet', 'provider-codex-bg': 'violet' })) {
    const variant = structuredClone(profile);
    variant.axes['accent-hue'] = hue;
    const quotaResolved = JSON.parse(execFileSync(
      process.execPath,
      ['resources/design/scripts/dev-os-design-resolve.mjs', '--profile-stdin', '--emit-json'],
      { input: JSON.stringify(variant), encoding: 'utf8', maxBuffer: 2 * 1024 * 1024 },
    ));
    assert.equal(quotaReceipt[role]?.resolutionDigest, quotaResolved.receipt.resolutionDigest);
  }

  const quotaCss = readFileSync('src/design/quota-colors.generated.css', 'utf8');
  assert.match(quotaCss, /^html \{$/m);
  assert.doesNotMatch(quotaCss, /^:root \{$/m);
  assert.match(quotaCss, /--relay-quota-low:\s*light-dark\(/);
  assert.match(quotaCss, /--relay-quota-full:\s*light-dark\(/);

  const mainTsx = readFileSync('src/main.tsx', 'utf8');
  const stylesImport = mainTsx.indexOf("import './styles.css'");
  const quotaImport = mainTsx.indexOf("import './design/quota-colors.generated.css'");
  assert.ok(stylesImport >= 0 && quotaImport > stylesImport, 'quota-colors.generated.css must be imported after styles.css');
});

test('src/icons.tsx matches the declared relay icon namespace and ProviderMark size variants', () => {
  const profile = JSON.parse(readFileSync('.dev-os/design/profile.json', 'utf8'));
  const declared = [...profile.namespaces[0].icons].sort();
  const implemented = [...ICON_NAMES].sort();
  assert.deepEqual(implemented, declared);

  for (const expected of ['chart', 'copy', 'switch', 'sliders', 'sort', 'arrow-up', 'arrow-down'] as const) {
    assert.equal(declared.includes(expected), true);
  }

  for (const name of declared as IconName[]) {
    const html = renderToStaticMarkup(createElement(Icon, { name }));
    assert.match(html, /viewBox="0 0 24 24"/);
    assert.match(html, /stroke-linecap="round"/);
    assert.match(html, /stroke-linejoin="round"/);
    assert.match(html, /<path d="[^"]+"/);
  }

  assert.match(renderToStaticMarkup(createElement(Icon, { name: 'sliders' })), /a2\.25 2\.25/);
  assert.match(renderToStaticMarkup(createElement(Icon, { name: 'history' })), /A9 9 0 1 1/);
  const iconsScript = readFileSync('scripts/icons.mjs', 'utf8');
  assert.match(iconsScript, /mark\.setAttribute\('stroke-width'/);

  const defaultClaude = renderToStaticMarkup(createElement(ProviderMark, { provider: 'claude' }));
  assert.match(defaultClaude, /^<span class="provider-mark claude" role="img" aria-label="Claude Code">/);
  const mdCodex = renderToStaticMarkup(createElement(ProviderMark, { provider: 'codex', size: 'md' }));
  assert.match(mdCodex, /^<span class="provider-mark codex" role="img" aria-label="Codex">/);
  const smClaude = renderToStaticMarkup(createElement(ProviderMark, { provider: 'claude', size: 'sm', decorative: true }));
  assert.match(smClaude, /^<span class="provider-mark claude provider-mark-sm" aria-hidden="true">/);
  const lgCodex = renderToStaticMarkup(createElement(ProviderMark, { provider: 'codex', size: 'lg' }));
  assert.match(lgCodex, /^<span class="provider-mark codex provider-mark-lg" role="img" aria-label="Codex">/);
});

test('terminal palette preserves compatibility keys and enforces WCAG AA contrast for desktopAnsi', () => {
  assert.equal(typeof palette.source, 'string');
  assert.equal(typeof palette.dark.model, 'string');
  assert.equal(typeof palette.light.model, 'string');
  assert.equal(typeof palette.ansi.model, 'number');
  assert.match(terminalColor('claude', 'model', 'dark'), /^\x1b\[0;38;2;/);
  assert.match(terminalColor('claude', 'model', 'light'), /^\x1b\[0;38;2;/);

  const ansiKeys = [
    'black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white',
    'brightBlack', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan', 'brightWhite',
  ] as const;

  for (const mode of ['dark', 'light'] as const) {
    const theme = palette.desktopAnsi[mode];
    const surface = mode === 'dark' ? '#090909' : '#f8f8f8';
    assert.equal(theme.background, surface);
    assert.ok(contrast(theme.foreground, surface) >= 4.5, `${mode}.foreground contrast`);
    assert.ok(contrast(theme.cursor, surface) >= 4.5, `${mode}.cursor contrast`);
    assert.ok(contrast(theme.cursorAccent, theme.cursor) >= 4.5, `${mode}.cursorAccent vs cursor`);
    assert.ok(contrast(theme.selectionForeground, theme.selectionBackground) >= 4.5, `${mode}.selection contrast`);

    for (const key of ansiKeys) {
      assert.match(theme[key], /^#[0-9a-f]{6}$/);
      if (mode === 'dark' && key === 'black') continue;
      const ratio = contrast(theme[key], surface);
      assert.ok(ratio >= 4.5, `${mode}.${key} (${theme[key]}) contrast ${ratio.toFixed(2)} < 4.5`);
    }
  }
});
