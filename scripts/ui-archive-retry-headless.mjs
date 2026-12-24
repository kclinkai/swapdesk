// Renderer-only fixture. Commands never reach Electron or provider storage.
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { chromium, expect } from '@playwright/test';

const bundle = await build({
  bundle: true, write: false, jsx: 'automatic', loader: { '.css': 'empty' },
  define: { 'process.env.NODE_ENV': '"production"' },
  stdin: { loader: 'tsx', resolveDir: process.cwd(), contents: `
    import { createRoot } from 'react-dom/client';
    import { useRef, useState } from 'react';
    import { SessionWorkspace } from './src/SessionWorkspace';
    import { setLocale } from './src/i18n';

    setLocale(window.fixture.locale);
    const filtered = window.fixture.mode.startsWith('filter');
    const rows = Array.from({ length: filtered ? 10004 : 10001 }, (_, i) => ({
      id: 'id' + i, accountId: 'a', provider: 'codex', kind: 'work', name: 'work' + i,
      cwd: '/test', startedAt: i, state: 'stopped', nativeId: null, transcript: null, archivedAt: 1,
    }));
    if (filtered) {
      rows[0].accountId = 'b';
      if (window.fixture.mode === 'filter-empty') rows[1].accountId = 'b';
      rows[2].accountId = 'c';
      rows[3].accountId = 'd';
    }
    const profiles = changed => ['a', 'b', 'c', 'd'].map(id => ({
      id, provider: 'codex', name: id, owned: true,
      email: id === 'a' || id === (changed ? 'c' : 'b') ? 'match@example.test' : undefined,
    }));
    const noop = () => {};
    function App() {
      const [sessions, setSessions] = useState(rows);
      const [accounts, setAccounts] = useState(() => profiles(false));
      const latestSnapshot = useRef(null);
      const { calls, mode } = window.fixture;
      window.fixture.remaining = sessions.length;
      const act = async command => {
        if (command.type !== 'session.removeMany') throw Error(command.type);
        calls.push(command.ids);
        const ids = new Set(command.ids);
        const failed = !filtered && (calls.length === 2 || (mode === 'repeat' && calls.length === 3));
        const nextAccounts = filtered ? profiles(true) : accounts;
        if (filtered) {
          await new Promise(resolve => setTimeout(resolve, 0));
          setAccounts(nextAccounts);
        }
        if (!failed || mode === 'published') setSessions(prev => prev.filter(row => !ids.has(row.id)));
        if (failed) throw Error('fixture warning');
        const snapshot = { accounts: nextAccounts, switchOperations: [], sessions: sessions.filter(row => !ids.has(row.id)) };
        // The state event and the command reply need not carry the same account information.
        if (mode === 'filter-retry') {
          latestSnapshot.current = snapshot;
          return { ...snapshot, accounts };
        }
        return snapshot;
      };
      return <SessionWorkspace latestSnapshot={latestSnapshot} state={{ sessions, home: '/test', accounts,
        terminalGenerations: {}, appearance: { digest: 'owned' }, switchOperations: [],
        cliSeparation: { status: 'connected' }, cli: { codex: { available: true } } }}
        busy={false} selectedSession={null} select={noop} act={act} launch={noop} openAccounts={noop} details={noop}/>;
    }
    createRoot(document.querySelector('main')).render(<App/>);
  ` },
});
// The app's stylesheet bounds this list. Without a bound its height depends on the rows it measures.
const blank = '<style>.session-list { height: 480px; overflow-y: auto; }</style><main></main>';
const browser = await chromium.launch({ headless: true });
try {
  for (const mode of ['filter-retry', 'filter-cancel', 'filter-empty']) {
    const page = await browser.newPage();
    await page.setContent(blank);
    await page.evaluate(mode => { window.fixture = { locale: 'ko', mode, calls: [] }; }, mode);
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    const button = name => page.getByRole('button', { name, exact: true });
    const dialog = page.getByRole('dialog');
    await button('보관함').click();
    await page.getByLabel('작업 세션 검색').fill('ＭＡＴＣＨ@');
    const clean = button('검색 결과에서 10002개 정리');
    await clean.click();
    await expect(dialog).toContainText('10002');
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    assert.equal(await page.evaluate(() => window.fixture.calls.length), 0);
    await clean.click();
    await dialog.getByRole('button', { name: '목록에서 제거', exact: true }).click();
    if (mode === 'filter-empty') {
      await expect(dialog).toHaveCount(0);
      await expect(page.getByRole('alert')).toContainText('10000개를 정리했습니다.');
      assert.deepEqual(await page.evaluate(() => window.fixture.calls.map(ids => ids.length)), [10000]);
      await page.close();
      continue;
    }
    await expect(dialog).toContainText('정리 확인 10000개 · 재시도 대상 1개');
    await expect(dialog.getByRole('alert')).toContainText('정리 대상이 바뀌어');
    assert.equal(await page.evaluate(() => window.fixture.calls.length), 1);
    await dialog.getByRole('button', { name: mode === 'filter-cancel' ? '취소' : '목록에서 제거', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    const { calls, remaining } = await page.evaluate(() => window.fixture);
    assert.deepEqual(calls[0], Array.from({ length: 10000 }, (_, i) => 'id' + (10003 - i)));
    assert.deepEqual(calls.slice(1), mode === 'filter-cancel' ? [] : [['id1']]);
    assert.equal(remaining, mode === 'filter-cancel' ? 4 : 3);
    console.log({ mode, sizes: calls.map(ids => ids.length), remaining });
    await page.close();
  }
  for (const [locale, mode, archive, clean, progress] of [
    ['ko', 'repeat', '보관함', '종료된 보관 작업 정리', '정리 확인 10000개 · 재시도 대상 1개'],
    ['en', 'cancel', 'Archive', 'Clean ended archived work', 'Removals confirmed · 10000 · Selected for retry · 1'],
    ['zh-CN', 'retry', '归档', '清理已结束的归档工作', '已确认清理 10000 个 · 待重试 1 个'],
    ['ko', 'published', '보관함', '종료된 보관 작업 정리'],
  ]) {
    const page = await browser.newPage();
    await page.setContent(blank);
    await page.evaluate(value => { window.fixture = value; }, { locale, mode, calls: [] });
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    const button = name => page.getByRole('button', { name, exact: true });
    const dialog = page.getByRole('dialog');
    const confirm = dialog.locator('button.primary');
    await button(archive).click();
    await button(clean).click();
    await expect(dialog).toContainText('10001');
    await confirm.click();
    if (mode === 'published') {
      await expect(dialog).toHaveCount(0);
      await expect(page.getByRole('alert')).toContainText('fixture warning');
    } else {
      await expect(dialog).toContainText(progress);
      await expect(dialog.getByRole('alert')).toContainText('fixture warning');
      assert.equal(await page.evaluate(() => window.fixture.remaining), 1);
      if (mode === 'cancel') {
        await button('Cancel').click();
        await button(clean).click();
        await expect(dialog).toBeVisible();
        await expect(dialog.getByRole('alert')).toHaveCount(0);
        await expect(dialog).not.toContainText(progress);
      }
      if (mode === 'repeat') {
        await confirm.click();
        await expect(dialog).toContainText(progress);
      }
      await confirm.click();
      await expect(dialog).toHaveCount(0);
    }
    const { calls, remaining } = await page.evaluate(() => window.fixture);
    assert.equal(remaining, 0);
    assert.deepEqual(calls.map(ids => ids.length), mode === 'published' ? [10000, 1] : mode === 'repeat' ? [10000, 1, 1, 1] : [10000, 1, 1]);
    assert.equal(new Set(calls.slice(0, 2).flat()).size, 10001);
    for (const ids of calls.slice(2)) assert.deepEqual(ids, calls[1]);
    console.log({ locale, mode, sizes: calls.map(ids => ids.length), remaining });
    await page.close();
  }
} finally { await browser.close(); }
