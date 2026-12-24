// Standalone renderer check. Never loads Electron, the user's HOME or provider files.
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { chromium, expect } from '@playwright/test';

function fixture() {
  const key = n => n.toString(16).padStart(64, '0');
  const now = Date.now();
  let id = 0;
  const uuid = () => '00000000-0000-4000-8000-' + key(++id).slice(-12);
  const target = { id: key(0), accounts: ['Aurora', 'Beacon'], kind: 'shared', path: '/fixture/.codex' };
  const rule = (location, days, kept = []) => ({ location, days, kept, revision: uuid(), enabledAt: days ? now : null });
  const unavailable = { id: key(1), accounts: [], kind: 'unavailable', path: '/fixture/offline', rule: rule(key(1), 30) };
  const locations = [target, unavailable];
  const rows = Array.from({ length: 10012 }, (_, i) => ({
    key: key(i + 10), thread: uuid(), archived: i % 2 === 1, kept: i === 10011, pinLocked: i >= 10010 || undefined,
    modifiedAt: now - (i % 365) * 86400000, project: '/fixture/Projects/' + (i % 2 ? 'Orbit' : 'Atlas'),
    name: i % 2 ? undefined : 'Release ' + i, bytes: 2200000 + 4096 * i, allocatedBytes: 2203648 + 4096 * i,
    reason: i === 10011 ? 'duplicate' : i === 10010 ? 'unrecognized' : undefined,
  }));
  for (let i = 1; i < 50; i += 2) rows[i].name = 'Sprint ' + i;
  rows[101].name = '회의'.normalize('NFD');
  rows[103].project = '/fixture/Projects/회의/Orbit';
  rows[105].project = '/fixture';
  const info = window.info = { calls: [], mode: '' };
  let ticket, release, selectedKey, reviewed;
  const operation = uuid();
  window.relay = { async invoke(command) {
    info.calls.push(command);
    const { type, days, keys } = command;
    switch (type) {
      case 'codexStorage.locations':
        if (info.mode.startsWith('opening-')) {
          if (!command.open && info.mode === 'opening-read-failed') throw new Error('Final receipt unavailable');
          const status = !command.open && info.mode === 'opening-done' ? 'done' : 'uncertain';
          const last = { status, at: now, deleted: status === 'done' ? 1 : 0, skipped: 0,
            bytes: status === 'done' ? 33_566_141 : 0, allocatedBytes: status === 'done' ? 33_570_816 : 0 };
          const current = { ...target, rule: { ...rule(target.id, 30), last } };
          if (info.mode === 'opening-done' && !command.open) target.rule = current.rule;
          const other = { ...unavailable, rule: rule(unavailable.id, 15) };
          return command.open ? { locations: [current, other], view: uuid() } : { locations: [other, current] };
        }
        if (info.mode.startsWith('auto-full-')) {
          const receiptSpaceError = info.mode === 'auto-full-after' ? 'after' : 'before';
          const current = rule(target.id, 30);
          if (info.mode !== 'auto-full-before') current.last = { status: 'uncertain', at: now, deleted: 0, skipped: 0, bytes: 0, allocatedBytes: 0 };
          return { locations: [{ ...target, rule: current, receiptSpaceError }], view: command.open ? uuid() : undefined };
        }
        if (info.mode.startsWith('clock-'))
          return { locations: [{ ...target, rule: rule(target.id, 30), clockIssue: info.mode.slice(6) }], view: command.open ? uuid() : undefined };
        if (info.mode === 'readback-lost') throw new Error('Location readback failed');
        if (info.mode === 'offline-rule') return { locations: [{ ...structuredClone(target), kind: 'unavailable', accounts: [] }] };
        if (info.mode === 'restore' && command.open) target.rule = rule(target.id, 30);
        return { locations: structuredClone(locations), view: command.open ? uuid() : undefined };
      case 'codexStorage.release': return null;
      case 'codexStorage.scan': {
        if (info.mode === 'scanning') await new Promise(resolve => { info.finishScan = resolve; });
        if (info.mode === 'refresh-failed') throw new Error('Synthetic scan error');
        if (info.mode === 'paused') target.rule = { ...rule(target.id, 10), last: {
          status: 'uncertain', at: now, deleted: 0, skipped: 0, bytes: 0, allocatedBytes: 0,
        } };
        const visible = info.mode === 'terminal' || info.mode === 'terminal-check'
          ? rows.slice(0, 3).map(row => ({ ...row, reason: info.mode }))
          : info.mode === 'incomplete' ? rows.map(row => row.reason === 'unrecognized' ? { ...row, thread: undefined } : row) : rows;
        return { scan: uuid(), checkedAt: now, location: structuredClone(target), rows: visible,
          totalAllocatedBytes: visible.reduce((sum, row) => sum + row.allocatedBytes, 0),
          unreadable: 0, issue: info.mode === 'incomplete' ? 'incomplete' : undefined };
      }
      case 'codexStorage.policy': {
        if (info.mode === 'policy-failed') throw new Error('Policy rejected');
        const current = locations.find(item => item.id === command.location);
        if (command.expected !== (current.rule?.revision ?? null)) throw new Error('revision');
        if (info.mode === 'offline-rule' || info.mode === 'missing-row') {
          if (days !== null) throw new Error('Expected a disable request');
          return { locations: [] };
        }
        if (current === unavailable && days === null) locations.splice(locations.indexOf(current), 1);
        else current.rule = rule(current.id, days, current.rule?.kept);
        if (info.mode === 'policy-lost' || info.mode === 'readback-lost') throw new Error('Policy response lost');
        return { locations: structuredClone(locations) };
      }
      case 'codexStorage.keep': {
        if (info.mode === 'keep-failed') throw new Error('Protection rejected');
        if (command.expected !== (target.rule?.revision ?? null)) throw new Error('revision');
        const kept = new Set(target.rule?.kept);
        for (const id of keys) {
          if (rows.find(row => row.key === id)?.pinLocked) throw new Error('locked');
          if (command.keep) kept.add(id); else kept.delete(id);
        }
        target.rule = rule(target.id, target.rule?.days ?? null, [...kept]);
        return { locations: structuredClone(locations) };
      }
      case 'codexStorage.review': {
        if (info.mode === 'cancel-review') {
          await new Promise(resolve => { release = resolve; });
          throw new Error('Review interrupted');
        }
        ticket = uuid(); selectedKey = keys[0];
        reviewed = info.mode === 'all-recent' ? [] : info.mode === 'partial' ? keys.slice(0, 1) : info.mode === 'uncertain' ? keys.slice(0, -1) : keys;
        const selected = new Set(reviewed), included = rows.filter(row => selected.has(row.key));
        return { ticket, keys: reviewed, bytes: included.reduce((sum, row) => sum + row.bytes, 0),
          allocatedBytes: included.reduce((sum, row) => sum + row.allocatedBytes, 0),
          skipped: keys.slice(reviewed.length).map(key => ({ key, reason: info.mode === 'all-recent' ? 'recent' : 'changed' })),
          expiresAt: Date.now() + (info.mode === 'expired' ? -1 : 120000) };
      }
      case 'codexStorage.delete':
        if (command.ticket !== ticket) throw new Error('wrong ticket');
        if (info.mode === 'lost') throw new Error('Lost response');
        if (info.mode === 'full-before') return { receiptSpaceError: 'before', status: 'partial', at: now,
          deleted: 0, deletedKeys: [], skipped: 1, bytes: 0, allocatedBytes: 0, omitted: [{ key: selectedKey, reason: 'failed' }] };
        if (info.mode === 'full-after') {
          const last = { status: 'uncertain', at: now, deleted: 0, skipped: 0, bytes: 0, allocatedBytes: 0 };
          target.rule = { ...rule(target.id, 30), last };
          return { ...last, receiptSpaceError: 'after', deleted: 1, deletedKeys: [selectedKey], bytes: 2200000, allocatedBytes: 2203648, omitted: [] };
        }
        if (info.mode === 'restore') {
          const last = { status: 'uncertain', at: Date.now(), deleted: 0, skipped: 1, bytes: 0, allocatedBytes: 0 };
          target.rule = { ...rule(target.id, 30), last };
          return { ...last, deletedKeys: [], omitted: [{ key: selectedKey, reason: 'restored' }] };
        }
        if (info.mode === 'uncertain') return { status: 'uncertain', at: Date.now(), deleted: 1, deletedKeys: [selectedKey],
          skipped: 2, bytes: 2200000, allocatedBytes: 2203648,
          omitted: [{ key: reviewed[1], reason: 'uncertain' }, { key: reviewed[2], reason: 'unattempted' }] };
        if (['partial', 'partial-delete', 'done'].includes(info.mode)) {
          if (target.rule?.days) target.rule = rule(target.id, target.rule.days, target.rule.kept);
          const omitted = info.mode === 'partial-delete' ? [{ key: reviewed[1], reason: 'active' }] : [];
          return { status: omitted.length ? 'partial' : 'done', at: Date.now(), deleted: 1, deletedKeys: [selectedKey],
            skipped: omitted.length, bytes: 2200000, allocatedBytes: 2203648, omitted };
        }
        await new Promise(resolve => { release = resolve; });
        return { status: 'cancelled', at: Date.now(), deleted: 0, deletedKeys: [], skipped: 1, bytes: 0, allocatedBytes: 0,
          omitted: [{ key: selectedKey, reason: 'cancelled' }] };
      case 'codexStorage.progress':
        if (info.mode === 'opening-progress-failed') throw new Error('Progress unavailable');
        if (info.mode === 'opening-running' || info.mode === 'opening-manual')
          return { phase: 'deleting', location: target.id, total: 1, processed: 0, operation, automatic: info.mode === 'opening-running' };
        if (info.mode === 'scanning') return { phase: 'scanning', scanStep: 'connect', filesFound: rows.length,
          total: 0, processed: 0, operation, automatic: false };
        return release || info.mode === 'automatic'
        ? { phase: info.mode === 'cancel-review' ? 'checking' : 'deleting', location: target.id, total: 1, processed: 0, operation, automatic: info.mode === 'automatic' }
        : { phase: 'idle', total: 0, processed: 0 };
      case 'codexStorage.cancel':
        if (command.operation !== operation) throw new Error('wrong operation');
        if (info.mode === 'automatic') {
          info.mode = '';
          if (info.failPause) {
            info.failPause = false;
            target.rule = rule(target.id, 15);
            throw new Error('Could not save pause');
          }
          target.rule = { ...rule(target.id, 15), last: {
            status: 'paused', at: now, deleted: 0, skipped: 1, bytes: 0, allocatedBytes: 0,
          } };
        } else { release(); release = undefined; }
        return null;
      case 'codexStorage.touch':
        if (info.mode === 'touch-lost') throw new Error('No reply');
        if (info.mode === 'wake-during-auto') { info.mode = 'opening-running'; return false; }
        if (info.mode === 'reply-lost-during-auto') { info.mode = 'opening-running'; throw new Error('No reply'); }
        if (info.mode === 'expired-running') { info.mode = 'automatic'; return false; }
        return info.mode !== 'stale';
      default: throw new Error(type);
    }
  } };
}

const bundle = await build({
  stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import { CodexStorage } from './src/CodexStorage';
    import { setLocale } from './src/i18n';
    import './src/design/dev-os-design.generated.css';
    import '@fontsource-variable/bricolage-grotesque/wght.css';
    import '@fontsource-variable/plus-jakarta-sans/wght.css';
    import './src/styles.css';
    import './src/motion.css';
    setLocale(window.language);
    function Host() {
      const [open, show] = React.useState(false);
      return <div className="app-shell"><button onClick={() => show(true)}>Open</button>
        {open && <CodexStorage home="/fixture" close={() => show(false)}/>}</div>;
    }
    createRoot(document.body).render(<React.StrictMode><Host/></React.StrictMode>);
  ` },
  jsx: 'automatic', loader: { '.woff2': 'dataurl' }, bundle: true, write: false, outdir: 'out',
});
const browser = await chromium.launch({ headless: true });
try {
  for (const language of ['en', 'ko', 'zh-CN']) {
    const page = await browser.newPage({ offline: true, serviceWorkers: 'block', viewport: { width: 1380, height: 940 } });
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on('pageerror', error => errors.push(error));
    await page.clock.install();
    await page.evaluate(fixture);
    await page.evaluate(locale => { window.language = document.documentElement.lang = locale; }, language);
    for (const file of bundle.outputFiles.filter(f => f.path.endsWith('.css'))) await page.addStyleTag({ content: file.text });
    await page.addScriptTag({ content: bundle.outputFiles.find(f => f.path.endsWith('.js')).text });
    const dialog = page.getByRole('dialog'), opener = page.getByRole('button', { name: 'Open', exact: true });
    const button = name => dialog.getByRole('button', { name, exact: true });
    const mode = value => page.evaluate(v => { window.info.mode = v; }, value);
    const commands = type => page.evaluate(type => window.info.calls.filter(c => c.type === 'codexStorage.' + type), type);
    const fits = async () => assert.ok(await dialog.evaluate(el => el.scrollWidth === el.clientWidth));
    const tabTo = async selector => {
      for (let i = 0; i < 80; i++) {
        await page.keyboard.press('Tab');
        const stop = await dialog.evaluate((root, selector) => {
          const active = document.activeElement;
          if (!active || !root.contains(active)) return {};
          const box = active.getBoundingClientRect();
          const clipped = [root, active.closest('.cs-rows')].some(parent => {
            if (!parent || !active.matches('input,button,select,summary')) return false;
            const bounds = parent.getBoundingClientRect();
            return box.top < bounds.top - 1 || box.bottom > bounds.bottom + 1 ||
              box.left < bounds.left - 1 || box.right > bounds.right + 1;
          });
          return { clipped, tag: active.tagName, name: active.textContent?.slice(0, 40), reached: active.matches(selector) };
        }, selector);
        assert.ok(!stop.clipped, JSON.stringify(stop));
        if (stop.reached) return;
      }
      assert.fail('Tab did not reach ' + selector);
    };
    await opener.click();
    await dialog.locator('.cs-target').first().waitFor();
    const offline = dialog.locator('.cs-target').last();
    await expect(offline).toBeDisabled();
    const unavailable = await offline.locator('strong').innerText();
    await mode('scanning');
    await dialog.locator('.cs-target').first().click();
    await expect(dialog.getByRole('status')).toContainText('Codex CLI');
    await expect(dialog.getByRole('status')).toContainText('10,012');
    await expect(dialog.getByRole('progressbar')).toHaveCount(0);
    await expect(dialog.locator('.cs-scanning')).toBeVisible();
    const motion = () => dialog.locator('.cs-scanning').evaluate(el => getComputedStyle(el, '::after').animationName);
    assert.equal(await motion(), 'cs-sweep');
    await page.emulateMedia({ reducedMotion: 'reduce' });
    assert.equal(await motion(), 'none');
    await page.evaluate(() => { window.info.mode = ''; window.info.finishScan(); });
    await expect(dialog.locator('.cs-entry')).toHaveCount(24);
    assert.equal((await commands('locations')).length, 1);
    assert.equal((await commands('scan')).length, 1);
    assert.equal((await commands('release')).length, 0);
    await fits();
    await page.setViewportSize({ width: 490, height: 350 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await fits();
    await page.keyboard.press('Control+f');
    const search = dialog.getByRole('searchbox');
    await expect(search).toBeFocused();
    const scheduleNote = dialog.locator('.cs-source + small');
    const otherChecks = await scheduleNote.innerText();
    const expiry = { en: '30 minutes', ko: '30분', 'zh-CN': '30 分钟' }[language];
    await expect(scheduleNote).toContainText(expiry);
    await search.fill('Atlas');
    await dialog.locator('.cs-entry input:enabled').first().check();
    await search.press('Escape');
    await expect(search).toHaveValue('');
    await expect(search).toBeFocused();
    await expect(dialog.locator('.cs-actions .primary')).toBeDisabled();
    assert.equal((await commands('release')).length, 0);
    const bulk = dialog.locator('.cs-browser .cs-line input');
    await bulk.check();
    await page.keyboard.press('Tab');
    await expect(dialog.locator('.cs-jump')).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(dialog.locator('.cs-actions .primary')).toBeFocused();
    assert.equal((await commands('review')).length, 0);
    await expect(dialog.locator('.cs-bar')).toHaveCSS('animation-name', 'none');
    const check = dialog.locator('.cs-entry input:enabled').first();
    if (language === 'en') {
      await expect(dialog.locator('.cs-actions strong')).toContainText('10,000');
      await expect(dialog.locator('.cs-entry input:disabled')).toHaveCount(2);
      await expect(dialog.locator('.cs-pin')).toHaveText(['Protected', 'Unprotected']);
      await expect(dialog.locator('.cs-entry:has(.cs-pin) button')).toHaveCount(0);
    }
    const pager = dialog.locator('.cs-browser .account-pages'), jump = pager.getByRole('spinbutton');
    await jump.press('End');
    await expect(jump).toHaveValue('418');
    await expect(pager.getByRole('status')).toHaveText('10,009–10,012 / 10,012');
    await expect(dialog.locator('.cs-entry input:disabled:not(:checked)')).toHaveCount(4);
    await fits();
    await dialog.locator('.cs-actions .primary').click();
    const approval = dialog.getByRole('spinbutton');
    await approval.press('End');
    await expect(approval).toHaveValue('417');
    await expect(dialog.locator('.account-pages:visible [role=status]')).toHaveText('9,985–10,000 / 10,000');
    await expect(dialog.locator('.button.danger')).toBeDisabled();
    await page.keyboard.press('Escape');
    await expect(jump).toHaveValue('418');
    const typePage = async value => {
      await jump.focus();
      await jump.selectText();
      await page.keyboard.type(value);
    };
    // Typing an invalid page must not commit a valid prefix as a new destination.
    await typePage('419');
    await page.keyboard.press('Tab');
    await expect(jump).toHaveValue('418');
    await expect(pager.getByRole('status')).toHaveText('10,009–10,012 / 10,012');
    await typePage('415');
    await jump.press('Enter');
    await expect(pager.getByRole('status')).toHaveText('9,937–9,960 / 10,012');
    await typePage('416');
    await jump.press('Escape');
    await expect(jump).toBeFocused();
    await expect(jump).toHaveValue('415');
    await jump.dispatchEvent('keydown', { key: 'End', isComposing: true });
    await expect(jump).toHaveValue('415');
    await pager.getByRole('button').last().press('Enter');
    await expect(jump).toHaveValue('416');
    await typePage('417');
    await page.keyboard.press('Tab');
    await expect(jump).toHaveValue('417');
    await expect(dialog.locator('.cs-entry input:checked')).toHaveCount(18);
    await jump.press('Home');
    await expect(jump).toHaveValue('1');
    await expect(bulk).toBeChecked();

    await jump.press('End');
    await dialog.locator('.cs-actions button').first().press('Enter');
    await expect(dialog.locator('.cs-entry input:enabled')).toHaveCount(4);
    const last = dialog.locator('.cs-entry').last();
    const lastID = await last.locator('code').getAttribute('title');
    await last.locator('input').check();
    if (language === 'en') {
      // Preserve the selection on the last page when protecting a selected row on the first.
      const space = dialog.locator('.cs-summary strong').last();
      const lastSize = await last.locator('.cs-size strong').innerText();
      await jump.press('Home');
      await check.check();
      await expect(space).toHaveText('45.4 MB');
      const order = dialog.locator('.cs-filters select').last();
      await expect(bulk).toHaveAccessibleName(/Replace selection/);
      await order.selectOption('oldest');
      await order.selectOption('size');
      await expect(space).toHaveText('45.4 MB');
      const pin = dialog.locator('.cs-entry:has(input:checked) button').first();
      await pin.click();
      await expect(space).toHaveText(lastSize);
      await dialog.locator('.cs-entry button').filter({ hasText: 'Unprotect' }).first().click();
      await button('Unprotect').click();
      await expect(space).toHaveText(lastSize);
      await jump.press('End');
      await expect(last.locator('input')).toBeChecked();
    }
    await dialog.locator('.cs-actions .primary').click();
    await expect(dialog.locator('.cs-rows:visible .cs-owner code')).toHaveAttribute('title', lastID);
    await expect(scheduleNote).toHaveText(otherChecks);
    await expect(dialog.locator('.button.danger')).toBeDisabled();
    await page.keyboard.press('Escape');
    await expect(jump).toHaveValue('418');
    await expect(last.locator('input')).toBeChecked();
    assert.equal((await commands('delete')).length, 0);

    if (language === 'en') {
      const order = dialog.locator('.cs-filters select').last();
      await expect(bulk).toHaveAccessibleName(/Replace selection/);
      await bulk.click();
      await expect(last.locator('input')).not.toBeChecked();
      await expect(bulk).toBeChecked();
      await order.selectOption('oldest');
      await expect(bulk).toHaveAccessibleName(/Replace selection/);
      await expect(bulk).toBeChecked({ indeterminate: true });
      await jump.press('End');
      await expect(last.locator('input')).toBeChecked();
      await bulk.click();
      await expect(last.locator('input')).not.toBeChecked();
      await expect(bulk).toHaveAccessibleName(/Select the first/);
      await bulk.click();
      await expect(dialog.locator('.cs-actions .primary')).toBeDisabled();
      await order.selectOption('size');
    }

    // Both directions used to lose focus when the other arrow was still disabled.
    await search.fill('Sprint');
    await dialog.locator('.cs-filters select').first().selectOption('eligible');
    await bulk.check();
    await pager.getByRole('button').last().press('Enter');
    await expect(jump).toBeFocused();
    await expect(jump).toBeInViewport({ ratio: 1 });
    await pager.getByRole('button').first().press('Enter');
    await expect(jump).toBeFocused();
    await expect(jump).toBeInViewport({ ratio: 1 });
    await jump.press('End');
    await expect(dialog.locator('.cs-entry')).toHaveCount(1);
    await dialog.locator('.cs-entry button').click();
    await expect(pager).toHaveCount(0);
    await expect(dialog.locator('.cs-entry input:checked')).toHaveCount(24);
    await dialog.locator('.cs-actions button').first().press('Enter');
    await expect(dialog.locator('.cs-rows')).toBeFocused();
    await dialog.locator('.cs-filters select').first().selectOption('all');
    if (language === 'ko') {
      await search.fill('회의');
      await expect(dialog.locator('.cs-entry')).toHaveCount(2);
      await expect(dialog.locator('.cs-actions .primary')).toBeDisabled();
      await search.fill('~/Projects/회의/Orbit'.normalize('NFD'));
      await expect(dialog.locator('.cs-entry')).toHaveCount(1);
      await expect(dialog.locator('.cs-owner small span')).toHaveText('~/Projects/회의/Orbit');
    }
    await search.fill('~');
    await expect(dialog.locator('.cs-owner small span')).toHaveText('~');
    await search.fill('Atlas');
    await expect(bulk).not.toBeChecked();
    await dialog.locator('.cs-browser .cs-days input').fill('90');
    await check.check();
    await tabTo('.cs-actions .primary');
    await page.keyboard.press('Enter');
    await expect(dialog.locator('.button.danger')).toBeDisabled();
    assert.deepEqual((await commands('review')).map(c => [c.keys.length, c.days]), [[10000, undefined], [1, undefined], [1, 90]]);
    await expect(dialog.locator('#cs-consent code')).toHaveText('~/.codex');
    await expect(dialog.locator('.button.danger')).toHaveAttribute('aria-describedby', 'cs-consent');
    if (language === 'en') {
      await expect(dialog).toContainText('Minimum days since last edit · 90');
      await expect(dialog).toContainText('Archived conversations included · 0');
    }
    await fits();
    await page.keyboard.press('Escape');
    await expect(check).toBeChecked();
    // A period check can find newer activity in every selected file.
    await mode('all-recent');
    await jump.fill('2');
    await jump.press('Enter');
    await check.check();
    await dialog.locator('.cs-browser .cs-actions .primary').click();
    await expect(dialog.locator('.cs-exclusions summary')).toContainText('2');
    await expect(dialog.getByRole('alert')).toHaveCount(0);
    await expect(dialog.locator('.button.danger, #cs-consent')).toHaveCount(0);
    const excluded = dialog.locator('.cs-note[role=status]');
    await expect(excluded).toContainText('2');
    await fits();
    await page.clock.fastForward(120_001);
    await expect(excluded).toBeVisible();
    const returnToList = { en: 'Keep selection and return to list', ko: '선택을 유지하고 목록으로 돌아가기', 'zh-CN': '保留选择并返回列表' };
    await button(returnToList[language]).click();
    await expect(jump).toHaveValue('2');
    await expect(check).toBeChecked();
    await expect(search).toHaveValue('Atlas');
    await expect(dialog.locator('.cs-browser .cs-days input')).toHaveValue('90');
    await check.uncheck();
    await jump.press('Home');
    await expect(check).toBeChecked();
    assert.equal((await commands('delete')).length, 0);
    await mode('');
    await dialog.locator('.cs-source .button').first().click();
    await fits();
    await expect(dialog.locator('.button.danger')).toBeDisabled();
    const preview = dialog.locator('.cs-preview');
    await preview.locator('summary').click();
    await fits();
    if (language === 'ko') {
      await preview.getByRole('searchbox').fill('~/Projects/회의/Orbit');
      await expect(preview.locator('.cs-owner small span')).toHaveText('~/Projects/회의/Orbit');
    }
    await preview.getByRole('searchbox').fill('~');
    await expect(preview.locator('.cs-owner small span')).toHaveText('~');
    await preview.getByRole('searchbox').fill('Orbit');
    await expect(preview.locator('.cs-entry')).toHaveCount(24);
    await expect(preview.locator('.cs-entry').first().locator('.cs-time strong')).toBeVisible();
    await dialog.locator('.checkbox-field input').check();
    await preview.getByRole('searchbox').press('Escape');
    await expect(preview.getByRole('searchbox')).toBeFocused();
    await expect(preview.getByRole('searchbox')).toHaveValue('');
    await expect(dialog.locator('.checkbox-field input')).not.toBeChecked();
    await expect(dialog.locator('.button.danger')).toBeDisabled();
    await dialog.locator('.checkbox-field input').check();
    await preview.getByRole('searchbox').fill('Release 10000');
    await expect(preview.locator('.cs-entry')).toHaveCount(1);
    await expect(dialog.locator('.checkbox-field input')).not.toBeChecked();
    await expect(dialog.locator('.checkbox-field input')).toHaveAttribute('aria-describedby', 'cs-consent');
    await expect(dialog.locator('.button.danger')).toBeDisabled();
    await dialog.locator('.button.danger').evaluate(el => el.scrollIntoView({ block: 'end' }));
    await expect(dialog.locator('#cs-consent')).toBeInViewport({ ratio: 1 });
    await expect(dialog.locator('#cs-consent')).toContainText('7,490');
    await expect(dialog.locator('#cs-consent code')).toHaveText('~/.codex');
    await fits();
    await preview.locator('.cs-entry button').click();
    await expect(preview.getByRole('searchbox')).toBeFocused();
    await expect(preview.getByRole('searchbox')).toBeInViewport({ ratio: 1 });
    await preview.getByRole('searchbox').fill('Orbit');
    await tabTo('.cs-sheet .cs-actions button');
    await page.keyboard.press('Escape');
    assert.equal((await commands('delete')).length + (await commands('policy')).length, 0);
    if (language === 'en') {
      await page.setViewportSize({ width: 1380, height: 940 });
      // An unrelated pin must not drop a pending selection, scroll or keyboard focus.
      const other = dialog.locator('.cs-browser .cs-entry').nth(11).getByRole('button');
      await other.evaluate(el => el.scrollIntoView({ block: 'center' }));
      const listTop = () => dialog.locator('.cs-browser .cs-rows').evaluate(el => el.scrollTop);
      const offset = await listTop();
      assert.ok(offset > 0);
      await other.click();
      await expect(other).toBeFocused();
      assert.equal(await listTop(), offset);
      await expect(check).toBeChecked();
      await other.click();
      await button('Unprotect').click();
      await expect(other).toBeFocused();
      assert.equal(await listTop(), offset);
      await expect(check).toBeChecked();
      await button('Protect selection').click();
      await dialog.locator('.cs-entry button').filter({ hasText: 'Unprotect' }).first().click();
      await button('Unprotect').click();
      await check.check();
      await button('Auto-delete off').click();
      const days = dialog.locator('.cs-sheet .cs-days input');
      await days.fill('100');
      await expect(dialog).toContainText('first check may run shortly');
      await dialog.locator('.checkbox-field input').check();
      await preview.locator('summary').click();
      await preview.getByRole('searchbox').fill('Orbit');
      const candidate = preview.locator('.cs-entry').nth(11);
      const id = await candidate.locator('code').textContent();
      await candidate.getByRole('button').click();
      await expect(preview.getByRole('searchbox')).toHaveValue('Orbit');
      await expect(preview).not.toContainText(id);
      await expect(days).toHaveValue('100');
      await expect(dialog.locator('.checkbox-field input')).not.toBeChecked();
      await button('Cancel').click();
      await expect(check).toBeChecked();
      assert.equal((await commands('policy')).length, 0);
      await button('Auto-delete off').click();
      for (const value of ['0', '1.5', '3651', '1e2', '']) {
        await days.fill(value);
        await expect(button('Turn on auto-delete')).toBeDisabled();
      }
      await days.fill('1');
      await dialog.locator('.checkbox-field input').check();
      await days.fill('3650');
      await expect(button('Turn on auto-delete')).toBeDisabled();
      await dialog.locator('.checkbox-field input').check();
      await button('Turn on auto-delete').click();
      await expect(button('Auto-delete on · 3650 d')).toBeFocused();
      await expect(dialog.locator('.cs-note')).toContainText('Entire location · 0 currently eligible');
      await expect(dialog).toContainText('even in menu bar mode');
      await expect(check).toBeChecked();
      await button('Auto-delete on · 3650 d').click();
      await button('Turn off auto-delete').click();
      await expect(button('Auto-delete off')).toBeVisible();
      assert.deepEqual((await commands('policy')).map(c => c.days), [3650, null]);
      await expect(check).toBeChecked();
      await button('Review deletion').click();
      await expect(dialog).toContainText('two minutes');
      await dialog.locator('.checkbox-field input').check();
      const beforeExpiry = await commands('review'), scans = await commands('scan'), deletions = await commands('delete');
      await button('Delete permanently').focus();
      await page.keyboard.down('Space');
      await page.clock.fastForward(120_001);
      await expect(dialog.getByRole('alert')).toContainText('expired');
      await page.keyboard.up('Space');
      assert.deepEqual(await commands('scan'), scans);
      assert.deepEqual(await commands('delete'), deletions);
      await expect(dialog.getByRole('alert')).toBeFocused();
      assert.deepEqual(await commands('review'), beforeExpiry);
      await mode('cancel');
      await button('Review same selection').click();
      await expect(dialog.locator('.checkbox-field input')).not.toBeChecked();
      const renewed = await commands('review');
      assert.equal(renewed.length, beforeExpiry.length + 1);
      assert.deepEqual(renewed.at(-1), beforeExpiry.at(-1));
      await dialog.locator('.checkbox-field input').check();
      await button('Delete permanently').click();
      await page.keyboard.press('Escape');
      await expect(dialog.getByRole('progressbar')).toBeVisible();
      await button('Stop').click();
      await expect(dialog.getByRole('status')).toHaveText('Manual deletion stopped');
      await dialog.locator('summary').click();
      await expect(dialog.locator('.cs-exclusions .cs-entry')).toHaveCount(1);
      await mode('partial');
      await button('Scan again').click();
      const nextPage = button('Next page of conversations');
      await check.check();
      await nextPage.click();
      await expect(nextPage).toBeFocused();
      await check.check();
      await button('Review deletion').click();
      await expect(dialog.locator('summary')).toContainText('Changed since scan');
      await expect(dialog).toContainText('No age limit');
      await expect(dialog).toContainText('Archived conversations included · 1');
      await dialog.locator('.checkbox-field input').check();
      await button('Delete permanently').click();
      await expect(dialog.getByRole('status')).toHaveText('Partially completed');
      await expect(dialog).toContainText('Deleted 1 · Skipped 1');
      await mode('refresh-failed');
      await button('Scan again').click();
      await expect(dialog.getByRole('alert')).toContainText('Synthetic scan error');
      await expect(dialog).toContainText('Deleted 1 · Skipped 1');
      await mode('uncertain');
      await button('Scan again').click();
      for (let i = 0; i < 4; i++) await dialog.locator('.cs-entry input:enabled').nth(i).check();
      await button('Review deletion').click();
      await dialog.locator('.checkbox-field input').check();
      await button('Delete permanently').click();
      await expect(dialog).toContainText('Confirmed deletions · 1');
      await expect(dialog).not.toContainText('Skipped 3');
      await expect(dialog.locator('summary')).toHaveText([
        'Excluded during review · Changed since scan 1', 'Deletion details · Not verified 1 · Deletion not requested 1',
      ]);
      await mode('incomplete');
      await button('Scan again').click();
      await expect(dialog).toContainText('Confirmed deletions · 1');
      await expect(dialog.getByRole('alert')).toContainText('Scan again before retrying');
      await expect(dialog.getByRole('alert')).toContainText('Could not finish the scan');
      await mode('lost');
      await button('Scan again').click();
      await check.check();
      await button('Review deletion').click();
      await dialog.locator('.checkbox-field input').check();
      await button('Delete permanently').click();
      await expect(dialog.getByRole('alert')).toContainText('Lost response');
      await mode('touch-lost');
      await page.clock.fastForward(600_001);
      await expect(dialog.getByRole('alert')).toContainText('Scheduled deletion may run');
      await expect(button('Scan again')).toHaveCount(0);
      await mode('');
      await button('Recheck hold').click();
      await expect(button('Scan again')).toBeEnabled();
      await mode('stale');
      await page.clock.fastForward(1_860_001);
      await expect(dialog.getByRole('alert')).toContainText('expired');
      await expect(dialog.getByRole('alert')).toContainText('Lost response');
      const expiredView = (await commands('touch')).at(-1).view;
      await mode('');
      await page.clock.fastForward(600_001);
      assert.notEqual((await commands('touch')).at(-1).view, expiredView);
      await mode('refresh-failed');
      await button('Scan again').click();
      await expect(dialog.getByRole('alert')).toContainText('Synthetic scan error');
      await expect(dialog.getByRole('alert')).toContainText('Lost response');
      await expect(dialog.locator('.cs-folder')).toContainText('Aurora');
      await expect(button('Scan again')).toBeEnabled();
      assert.equal((await commands('delete')).length, 4);
      await mode('automatic');
      await button('Reload locations').click();
      await expect(dialog.getByText(/Auto-delete is running/)).toBeVisible();
      await expect(dialog.locator('.cs-folder')).toContainText('Aurora');
      await page.evaluate(() => { window.info.failPause = true; });
      await button('Pause auto-delete').click();
      await expect(dialog.getByRole('alert')).toContainText('Scheduled deletion may run');
      await expect(button('Auto-delete paused · 15 d')).toHaveCount(0);
      await mode('automatic');
      await button('Reload locations').click();
      await button('Pause auto-delete').click();
      await button('Auto-delete paused · 15 d').click();
      await expect(dialog).toContainText('You paused auto-delete');
      await button('Scan for candidates').click();
      await expect(button('Resume auto-delete')).toBeDisabled();
      await button('Turn off auto-delete').click();
      await button('Change location').click();
      await button('Auto-delete on · 30 d').click();
      await button('Turn off auto-delete').click();
      await mode('paused');
      await dialog.locator('.cs-target').first().click();
      await button('Auto-delete paused · 10 d').click();
      await expect(dialog.getByRole('alert')).toContainText('could not be verified');
      await expect(dialog).toContainText('Final deletion count and size are unknown');
      await expect(dialog).not.toContainText('Deleted 0');
      await expect(button('Resume auto-delete')).toBeDisabled();
      await dialog.locator('.checkbox-field input').check();
      await button('Resume auto-delete').click();
      await expect(button('Auto-delete on · 10 d')).toBeVisible();
      await expect(dialog.locator('.cs-pin')).toHaveText(['Protected', 'Unprotected']);
      await check.check();
      await page.clock.fastForward(600_001);
      await expect(check).toBeChecked();
      assert.ok((await commands('touch')).at(-1).scan);
      await mode('stale');
      await page.clock.fastForward(600_001);
      await expect(dialog.getByRole('alert')).toContainText('expired');
      await button('Reload locations').click();
      await mode('incomplete');
      await dialog.locator('.cs-target').first().click();
      await expect(dialog.locator('.cs-pin')).toHaveText(['Protected', 'Protection unknown']);
      await expect(bulk).toBeDisabled();
      await expect(button('Review deletion')).toBeDisabled();
    }
    await page.keyboard.press('Escape');
    await expect(opener).toBeFocused();
    const released = (await commands('release')).map(c => c.scan ?? c.view);
    assert.equal(new Set(released).size, released.length);
    assert.equal(released.length, language === 'en' ? 5 : 1);
    if (language === 'en') {
      // A failed pin or an interrupted review must not release the hold on auto-delete.
      await mode('keep-failed');
      await opener.click();
      await dialog.locator('.cs-target').first().click();
      await search.fill('Atlas');
      await check.check();
      await button('Protect selection').click();
      const warning = dialog.locator('.cs-recovery');
      await expect(warning).toContainText('Protection rejected');
      await expect(warning).toContainText('Auto-delete on · 10 d');
      await expect(warning).toBeFocused();
      await expect(check).toBeChecked();
      await mode('policy-failed');
      await button('Auto-delete on · 10 d').click();
      await button('Turn off auto-delete').click();
      await expect(warning).toContainText('Policy rejected');
      await expect(warning).toContainText('Auto-delete on · 10 d');
      await expect(check).toBeChecked();
      await button('Review deletion').click();
      await expect(button('Delete permanently')).toBeDisabled();
      await page.clock.fastForward(120_001);
      await mode('cancel-review');
      await button('Review same selection').click();
      await button('Stop').click();
      await expect(warning).toContainText('Review interrupted');
      await expect(check).toBeChecked();
      await expect(search).toHaveValue('Atlas');
      await mode('touch-lost');
      await page.clock.fastForward(600_001);
      await expect(warning).toContainText('still active');
      assert.equal((await commands('release')).length, released.length);
      await mode('');
      await button('Recheck hold').click();
      await expect(check).toBeChecked();
      await mode('policy-lost');
      await button('Auto-delete on · 10 d').click();
      await dialog.locator('.cs-days:visible input').fill('25');
      await dialog.locator('.checkbox-field input').check();
      await button('Change auto-delete period').click();
      await expect(warning).toContainText('Policy response lost');
      await expect(warning).toContainText('Auto-delete on · 25 d');
      assert.equal((await commands('release')).length, released.length);
      await button('Scan again').click();
      await expect(button('Auto-delete on · 25 d')).toBeVisible();
      assert.equal((await commands('release')).length, released.length + 1);
      await page.keyboard.press('Escape');
      await expect(opener).toBeFocused();
      assert.equal((await commands('release')).length, released.length + 2);
      await mode('');
      await opener.click();
      const target = dialog.locator('.cs-target').first();
      await target.click();
      await dialog.locator('.cs-browser .cs-days input').fill('60');
      await check.check();
      await button('Change location').click();
      await expect(target).toBeVisible();
      await expect(dialog).toContainText('when switching locations');
      const closed = (await commands('release')).filter(c => c.view);
      await page.clock.fastForward(600_001);
      const latest = (await commands('touch')).at(-1);
      assert.ok(latest.view && !latest.scan);
      assert.ok(!closed.some(c => c.view === latest.view));
      await target.click();
      await expect(check).not.toBeChecked();
      await expect(dialog.locator('.cs-browser .cs-days input')).toHaveValue('');
      await page.keyboard.press('Escape');
      await expect(opener).toBeFocused();
      assert.equal((await commands('release')).at(-1).view, latest.view);

      await opener.click();
      await target.click();
      await button('Auto-delete on · 25 d').click();
      await dialog.locator('.cs-days:visible input').fill('30');
      await dialog.locator('.checkbox-field input').check();
      await mode('readback-lost');
      await button('Change auto-delete period').click();
      await expect(warning).toContainText('Policy response lost');
      const failedReadback = (await commands('touch')).at(-1);
      assert.ok(failedReadback.view && failedReadback.view !== latest.view);
      await button('Reload locations').click();
      await expect(warning).toContainText('Location readback failed');
      await page.clock.fastForward(600_001);
      assert.equal((await commands('touch')).at(-1).view, failedReadback.view);
      assert.ok(!(await commands('release')).some(c => c.view === failedReadback.view));
      await mode('');
      await button('Reload locations').click();
      await expect(button('Auto-delete on · 30 d')).toBeVisible();
      await page.keyboard.press('Escape');

      await opener.click();
      await mode('touch-lost');
      await page.clock.fastForward(600_001);
      await expect(warning).toContainText('Scheduled deletion may run');
      await mode('');
      await button('Recheck hold').click();
      await target.click();
      await check.check();
      await button('Auto-delete on · 30 d').click();
      await dialog.locator('.cs-days:visible input').fill('20');
      await dialog.locator('.checkbox-field input').check();
      await mode('touch-lost');
      await page.clock.fastForward(600_001);
      await expect(warning).toContainText('Scheduled deletion may run');
      await expect(dialog.locator('.button.danger:enabled')).toHaveCount(0);
      await expect(dialog).not.toContainText('Checks for all locations wait');
      await mode('');
      await button('Recheck hold').click();
      await expect(check).toBeChecked();
      await page.clock.fastForward(560_000);
      await button('Review deletion').click();
      await dialog.locator('.checkbox-field input').check();
      await mode('touch-lost');
      await page.clock.fastForward(41_000);
      await expect(warning).toContainText('Scheduled deletion may run');
      await expect(dialog.locator('.button.danger:enabled')).toHaveCount(0);
      await mode('');
      await button('Recheck hold').click();
      await expect(check).toBeChecked();
      await button('Review deletion').click();
      await expect(button('Delete permanently')).toBeDisabled();
      await mode('expired-running');
      await page.clock.setSystemTime(new Date(await page.evaluate(() => Date.now() + 1_860_001)));
      await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
      await button('Pause auto-delete').click();
      await expect(button('Auto-delete paused · 15 d')).toBeVisible();
      assert.equal((await commands('delete')).length, 4);
      await page.keyboard.press('Escape');

      await mode('restore');
      await opener.click();
      const scansBeforePolicy = await commands('scan');
      for (const [failure, status] of [['policy-failed', 'Auto-delete on · 30 d'], ['policy-lost', 'Auto-delete off']]) {
        await button('Auto-delete on · 30 d').click();
        await mode(failure);
        await button('Turn off auto-delete').click();
        await expect(warning).toContainText(status);
        if (failure === 'policy-failed') await expect(warning).toContainText('Scheduled deletion may run');
        await mode('restore');
        await button('Reload locations').click();
        await expect(button('Auto-delete on · 30 d')).toBeVisible();
      }
      assert.deepEqual(await commands('scan'), scansBeforePolicy);
      await target.click();
      await check.check();
      await button('Review deletion').click();
      const header = dialog.locator('.cs-heading button'), held = await commands('release');
      const cancel = [await dialog.locator('h2').innerText(), await button('Cancel').innerText()].join(' · ');
      await expect(header).toHaveAccessibleName(cancel);
      await expect(header).toHaveAttribute('title', cancel);
      await dialog.locator('.checkbox-field input').check();
      await header.click();
      await expect(check).toBeChecked();
      assert.deepEqual(await commands('release'), held);
      await button('Review deletion').click();
      await expect(button('Delete permanently')).toBeDisabled();
      await dialog.locator('.checkbox-field input').check();
      const priorScans = await commands('scan'), reads = await commands('locations');
      await button('Delete permanently').click();
      await expect(dialog.getByRole('alert')).toContainText('Auto-delete is paused for this location');
      await expect(dialog.locator('summary')).toContainText('File restored 1');
      await expect(dialog).toContainText('Confirmed deletions · 0');
      await expect(dialog.locator('.cs-space')).toHaveCount(0);
      assert.deepEqual(await commands('scan'), priorScans);
      assert.deepEqual((await commands('locations')).slice(reads.length), [{ type: 'codexStorage.locations' }]);
      await mode('opening-progress-failed');
      await button('Reload locations').click();
      await expect(dialog.getByRole('alert')).toContainText('Auto-delete status unknown');
      await expect(dialog.getByRole('alert')).not.toContainText('Auto-delete is paused for this location');
      await expect(dialog.locator('summary')).toContainText('File restored 1');
      await mode('restore');
      await button('Scan again').click();
      await expect(button('Auto-delete paused · 30 d')).toBeVisible();
      await expect(dialog).not.toContainText('Checks for all locations wait');
      await expect(check).not.toBeChecked();
      await page.keyboard.press('Escape');
    }
    await page.setViewportSize({ width: 490, height: 350 });
    await mode('terminal');
    await opener.click();
    await dialog.locator('.cs-target').first().click();
    const hint = dialog.locator('#cs-terminal-help'), refresh = dialog.locator('[aria-describedby="cs-terminal-help"]');
    const reasons = dialog.locator('.cs-entry .cs-reason');
    const before = await commands('delete');
    let first;
    for (const next of ['terminal-check', '']) {
      await expect(dialog.locator('.cs-entry input:disabled')).toHaveCount(3);
      await expect(bulk).toBeDisabled();
      await expect(dialog.locator('.cs-actions .primary')).toBeDisabled();
      await expect(reasons.first()).not.toHaveText(unavailable);
      const current = [await reasons.first().innerText(), await hint.innerText()];
      assert.ok(current.every(Boolean));
      if (first) assert.ok(current.every((value, i) => value !== first[i]));
      first = current;
      await fits();
      await tabTo('[aria-describedby="cs-terminal-help"]');
      await expect(refresh).toBeFocused();
      await mode(next);
      await page.keyboard.press('Enter');
    }
    await expect(hint).toHaveCount(0);
    await expect(bulk).toBeEnabled();
    await expect(check).not.toBeChecked();
    assert.deepEqual(await commands('delete'), before);
    await page.keyboard.press('Escape');
    const [enabled, paused, unknown] = {
      en: ['Auto-delete on · 30 d', 'Auto-delete paused · 30 d', 'Auto-delete status unknown'],
      ko: ['자동 삭제 켜짐 · 30일', '자동 삭제 일시 중지 · 30일', '자동 삭제 상태 미확인'],
      'zh-CN': ['自动删除已开启 · 30 天', '自动删除已暂停 · 30 天', '自动删除状态未确认'],
    }[language];
    const folder = dialog.locator('.cs-locations .cs-line').filter({ hasText: 'Aurora' });
    const scans = await commands('scan');
    for (const opening of ['opening-done', 'opening-progress-failed', 'opening-read-failed', 'opening-manual', 'opening-running']) {
      await mode(opening);
      const count = (await commands('locations')).length, releases = await commands('release');
      await opener.click();
      if (opening === 'opening-running') {
        await expect(dialog.getByRole('progressbar')).toBeVisible();
        await expect(dialog.locator('.cs-stop button')).toBeInViewport({ ratio: 1 });
        await expect(folder).toHaveCount(0);
        assert.equal((await commands('locations')).length, count + 1);
        await mode('opening-uncertain');
        await expect(folder.getByRole('button', { name: paused })).toBeVisible();
      } else if (opening === 'opening-done') {
        await expect(folder.getByRole('button', { name: enabled })).toBeVisible();
        assert.deepEqual((await commands('locations')).slice(count),
          [{ type: 'codexStorage.locations', open: true }, { type: 'codexStorage.locations' }]);
        await folder.getByRole('button', { name: enabled }).click();
        const history = dialog.locator('.cs-sheet .cs-note').filter({ hasText: '33.57 MB' });
        await expect(history).toContainText({ en: 'Size on disk', ko: '디스크 사용 크기', 'zh-CN': '占用磁盘空间' }[language]);
        await expect(history).toContainText('APFS');
        await fits();
        await page.keyboard.press('Escape');
        await expect(folder.getByRole('button', { name: enabled })).toBeFocused();
      } else {
        await expect(dialog.getByRole('alert')).toContainText(unknown);
        await expect(folder).toHaveCount(0);
      }
      assert.deepEqual(await commands('release'), releases);
      await page.keyboard.press('Escape');
      await expect(opener).toBeFocused();
    }
    assert.deepEqual(await commands('scan'), scans);
    assert.deepEqual(await commands('delete'), before);
    const [scope, stop, off, disabled] = {
      en: ['Stopping this deletion leaves auto-delete on.', 'Stop', 'Turn off auto-delete', 'Auto-delete off'],
      ko: ['이번 삭제를 중지해도 자동 삭제 예약은 유지됩니다.', '중지', '자동 삭제 끄기', '자동 삭제 꺼짐'],
      'zh-CN': ['停止本次删除不会关闭自动删除。', '停止', '关闭自动删除', '自动删除已关闭'],
    }[language];
    for (const scenario of ['success', 'policy-error', 'readback-lost', 'offline-rule', 'missing-row']) {
      const lost = scenario === 'readback-lost';
      await mode('restore');
      await opener.click();
      await folder.locator('.cs-target').click();
      await check.check();
      await dialog.locator('.cs-actions .primary').click();
      await expect(scheduleNote).toContainText(enabled);
      await expect(scheduleNote).toContainText({
        en: 'Scheduled deletion may run', ko: '예약된 자동 삭제가 실행될 수 있습니다', 'zh-CN': '可能会执行计划的自动删除',
      }[language]);
      await expect(scheduleNote).toBeInViewport({ ratio: 1 });
      await dialog.locator('.checkbox-field input').check();
      await mode('cancel');
      const reads = (await commands('locations')).length;
      const scanned = await commands('scan'), held = await commands('release');
      const previous = (await commands('policy')).length;
      await dialog.locator('.cs-actions .button.danger').click();
      await expect(dialog.getByRole('progressbar')).toBeVisible();
      await expect(dialog).toContainText(scope);
      await expect(button(stop)).toBeInViewport({ ratio: 1 });
      await fits();
      if (lost || scenario === 'offline-rule') await mode(scenario);
      await button(stop).click();
      const alert = dialog.getByRole('alert');
      await expect(alert).toContainText(lost ? unknown : enabled);
      assert.deepEqual((await commands('locations')).slice(reads), [{ type: 'codexStorage.locations' }]);
      assert.equal((await commands('policy')).length, previous);
      await expect(dialog.locator('summary')).toHaveCount(1);
      if (lost) await expect(button(off)).toHaveCount(0);
      else if (scenario === 'success') {
        await expect(button(off)).toBeInViewport({ ratio: 1 });
        const deleted = await commands('delete');
        for (const interrupted of ['wake-during-auto', 'reply-lost-during-auto']) {
          await mode(interrupted);
          await page.clock.fastForward(1_860_001);
          await expect(dialog.getByRole('progressbar')).toBeVisible();
          await expect(dialog.locator('.cs-stop button')).toBeInViewport({ ratio: 1 });
          await expect(dialog.locator('summary')).toHaveCount(1);
          await expect(button(off)).toHaveCount(0);
          await expect(alert).not.toContainText(enabled);
          await expect(alert).not.toContainText({
            en: 'Auto-delete is paused for this location', ko: '이 위치의 자동 삭제는 일시 중지 상태입니다', 'zh-CN': '此位置的自动删除已暂停',
          }[language]);
          await mode('opening-done');
          await expect(button(off)).toBeVisible();
          await expect(alert).toContainText(enabled);
        }
        assert.deepEqual(await commands('delete'), deleted);
        assert.equal((await commands('policy')).length, previous);
        await mode('');
        await button(off).click();
        await expect(alert).toHaveCount(0);
        await expect(dialog.locator('.cs-note')).toHaveText(disabled);
        await expect(dialog.locator('summary')).toHaveCount(1);
        await expect(button(off)).toHaveCount(0);
        const changes = (await commands('policy')).slice(previous);
        assert.equal(changes.length, 1);
        assert.equal(changes[0].location, '0'.repeat(64));
        assert.equal(changes[0].days, null);
      } else if (scenario === 'offline-rule' || scenario === 'missing-row') {
        await mode(scenario);
        await button(off).click();
        if (scenario === 'offline-rule') {
          await expect(dialog.locator('.cs-note')).toHaveText(disabled);
          await expect(alert).toHaveCount(0);
        } else {
          await expect(alert).toContainText(enabled);
          await expect(button(off)).toBeVisible();
        }
        await expect(dialog.locator('summary')).toHaveCount(1);
        assert.equal((await commands('policy')).length, previous + 1);
      } else {
        for (const [attempt, state] of [['policy-failed', enabled], ['policy-lost', disabled]]) {
          await mode(attempt);
          await button(off).click();
          await expect(alert).toContainText(state);
          await expect(alert).toContainText(attempt === 'policy-failed' ? 'Policy rejected' : 'Policy response lost');
          await expect(dialog.locator('summary')).toHaveCount(1);
        }
        await expect(button(off)).toHaveCount(0);
        assert.deepEqual((await commands('policy')).slice(previous).map(c => c.days), [null, null]);
      }
      await fits();
      assert.deepEqual(await commands('scan'), scanned);
      assert.deepEqual(await commands('release'), held);
      await page.keyboard.press('Escape');
      await expect(opener).toBeFocused();
    }
    const lowSpace = { en: 'Not enough disk space', ko: '저장 공간이 부족', 'zh-CN': '磁盘空间不足' }[language];
    for (const stage of ['before', 'paused', 'after']) {
      await mode('auto-full-' + stage);
      await opener.click();
      await expect(folder).toContainText(lowSpace);
      await expect(folder).toContainText(stage === 'before' ? enabled : paused);
      const retry = { en: 'may retry', ko: '다시 시도할 수 있습니다', 'zh-CN': '可能会自动重试' }[language];
      if (stage === 'before') await expect(folder).toContainText(retry);
      else await expect(folder).not.toContainText(retry);
      await fits();
      await page.keyboard.press('Escape');
    }
    const skipped = {
      ahead: { en: 'more than a day ahead', ko: '하루 넘게 빠릅니다', 'zh-CN': '快一天以上' },
      unconfirmed: { en: 'once account usage is read', ko: '계정 사용량을 조회하면', 'zh-CN': '读取账号用量后' },
    };
    for (const issue of ['ahead', 'unconfirmed']) {
      await mode('clock-' + issue);
      await opener.click();
      await expect(folder).toContainText(enabled);
      await expect(folder).toContainText(skipped[issue][language]);
      await fits();
      await page.keyboard.press('Escape');
    }
    for (const stage of ['before', 'after']) {
      await mode('restore');
      await opener.click();
      await folder.locator('.cs-target').click();
      await check.check();
      await dialog.locator('.cs-actions .primary').click();
      await dialog.locator('.checkbox-field input').check();
      await mode('full-' + stage);
      await dialog.locator('.cs-actions .button.danger').click();
      await expect(dialog.getByRole('alert')).toContainText(lowSpace);
      await expect(dialog.locator('#cs-count')).toContainText(stage === 'before' ? '0' : '1');
      await expect(dialog.locator('.cs-space')).toHaveCount(stage === 'before' ? 0 : 1);
      await expect(button(off)).toHaveCount(stage === 'before' ? 1 : 0);
      await fits();
      await page.keyboard.press('Escape');
    }
    for (const outcome of ['partial', 'partial-delete', 'done']) {
      await mode('restore');
      await opener.click();
      await folder.locator('.cs-target').click();
      await check.check();
      if (outcome !== 'done') await dialog.locator('.cs-entry input:enabled').nth(1).check();
      await mode(outcome);
      await dialog.locator('.cs-actions .primary').click();
      await dialog.locator('.checkbox-field input').check();
      const reads = (await commands('locations')).length, previous = (await commands('policy')).length;
      const deletions = (await commands('delete')).length;
      await dialog.locator('.cs-actions .button.danger').click();
      await expect(dialog.getByRole('alert')).toContainText(enabled);
      await expect(dialog.locator('#cs-count')).toBeInViewport({ ratio: 1 });
      await expect(button(off)).toBeInViewport({ ratio: 1 });
      await expect(dialog.locator('summary')).toHaveCount(outcome === 'done' ? 0 : 1);
      assert.deepEqual((await commands('locations')).slice(reads), [{ type: 'codexStorage.locations' }]);
      assert.equal((await commands('policy')).length, previous);
      await fits();
      await button(off).click();
      await expect(dialog.locator('.cs-note')).toHaveText(disabled);
      await expect(dialog.locator('summary')).toHaveCount(outcome === 'done' ? 0 : 1);
      assert.deepEqual((await commands('policy')).slice(previous).map(c => c.days), [null]);
      assert.equal((await commands('delete')).length, deletions + 1);
      await page.keyboard.press('Escape');
      await expect(opener).toBeFocused();
    }
    if (language === 'en') {
      await page.setViewportSize({ width: 1380, height: 940 });
      await mode('restore');
      await opener.click();
      await folder.locator('.cs-target').click();
      const list = dialog.locator('.cs-browser');
      const consent = dialog.locator('.checkbox-field input');
      const writes = (await commands('keep')).length, settings = await commands('policy'), deletions = await commands('delete');
      // The next row slides under the cursor when protection hides a candidate.
      const protect = async panel => {
        await panel.getByRole('spinbutton').fill('2');
        const row = panel.locator('.cs-entry').nth(6);
        const id = await row.locator('code').getAttribute('title');
        const count = (await commands('keep')).length;
        await row.locator('button').dblclick({ delay: 60 });
        await expect(panel.locator(`code[title="${id}"]`)).toHaveCount(0);
        assert.equal((await commands('keep')).length, count + 1);
      };
      // Place the second press on a new control even when fonts change its position.
      const secondPress = async control => {
        await control.hover();
        await page.mouse.down({ clickCount: 2 });
        await page.mouse.up({ clickCount: 2 });
      };
      const filter = list.locator('select').first();
      await filter.selectOption('eligible');
      await protect(list);
      await button('Next page of conversations').dblclick({ delay: 60 });
      await expect(jump).toHaveValue('4');
      await button(enabled).click();
      await preview.locator('summary').click();
      await protect(preview);
      await dialog.locator('.cs-sheet .cs-days input').fill('45');
      await secondPress(consent);
      await expect(consent).not.toBeChecked();
      await consent.check();
      await secondPress(button('Change auto-delete period'));
      assert.deepEqual(await commands('policy'), settings);
      await page.keyboard.press('Escape');
      await filter.selectOption('kept');
      const unprotect = list.locator('.cs-entry button').first();
      await unprotect.focus();
      await page.keyboard.down('Enter');
      const confirm = dialog.locator('.cs-actions .button.danger');
      await confirm.focus();
      await page.keyboard.down('Enter');
      await page.keyboard.up('Enter');
      await secondPress(confirm);
      assert.equal((await commands('keep')).length, writes + 2);
      await confirm.press('Space');
      await expect(list.locator('.cs-entry button')).toHaveCount(1);
      const changes = (await commands('keep')).slice(writes);
      assert.deepEqual(changes.map(c => c.keep), [true, true, false]);
      await filter.selectOption('eligible');
      await check.check();
      await button('Review deletion').click();
      await secondPress(consent);
      await expect(consent).not.toBeChecked();
      await consent.check();
      await secondPress(button('Delete permanently'));
      assert.deepEqual(await commands('delete'), deletions);
      await page.keyboard.press('Escape');
      await page.keyboard.press('Escape');
    }
    assert.deepEqual(errors, []);
    await page.close();
    console.log(language, 'Codex storage renderer passed');
  }
} finally { await browser.close(); }
