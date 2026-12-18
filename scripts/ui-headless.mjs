import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { expect } from '@playwright/test';
import { calendarTimestamp } from '../shared/calendar-date.ts';
import { unconfirmedResetMessage } from '../shared/reset-credits.ts';
import { withHeadlessUI } from './owned-headless-ui.mjs';
import { storageSelection } from './owned-storage-flow.mjs';

const button = (scope, name) => scope.getByRole('button', { name, exact: true });
const label = (scope, name) => scope.getByLabel(name, { exact: true });
const wait = { timeout: 15000 };

async function settings({ page, snapshot, system }) {
  await expect(page.getByRole('heading', { name: 'Dashboard.', exact: true })).toBeVisible(wait);
  const language = label(page, 'Language / 语言 / 언어');
  await expect(language).toHaveValue('en');
  await expect(page.locator('.welcome-copy:lang(en)')).toBeVisible();
  // The minimum window at 200% zoom must still show each focused setup action.
  const initialSize = page.viewportSize();
  await page.setViewportSize({ width: 490, height: 350 });
  const fitsPage = () => page.locator('.page').evaluate(node => node.scrollWidth === node.clientWidth && !window.scrollX);
  assert.ok(await fitsPage());
  await language.focus();
  const welcome = page.locator('.welcome-panel');
  for (const name of ['Connect your first account', /^Claude Code/, /^Codex/]) {
    await page.keyboard.press('Tab');
    const action = welcome.getByRole('button', { name });
    await expect(action).toBeFocused();
    await expect(action).toBeInViewport({ ratio: 1 });
  }
  await page.keyboard.press('Enter');
  const accountName = label(page.getByRole('dialog'), 'Account name');
  await expect(accountName).toBeFocused();
  await expect(accountName).toBeInViewport({ ratio: 1 });
  await page.keyboard.press('Escape');
  await expect(welcome.getByRole('button', { name: /^Codex/ })).toBeFocused();

  const helpButton = button(page.locator('.topbar'), 'Help');
  await helpButton.press('Enter');
  const help = page.getByRole('dialog'), search = help.getByRole('searchbox');
  await search.fill('zz-no-help-result');
  await button(help, 'Browse all help').press('Enter');
  await expect(search).toBeFocused();
  await expect(search).toBeInViewport({ ratio: 1 });
  await page.keyboard.type('CLI');
  await expect(search).toHaveValue('CLI');
  await search.clear();
  await page.keyboard.press('Escape');
  await expect(helpButton).toBeFocused();

  await page.keyboard.press('Meta+2');
  const filters = page.locator('.page[data-page=accounts] > .filter-bar');
  await filters.locator('button').last().focus();
  await page.keyboard.press('Tab');
  await expect(filters.locator('input')).toBeFocused();
  await expect(filters.locator('input')).toBeInViewport({ ratio: 1 });
  await page.keyboard.press('Tab');
  await expect(page.locator('.empty button')).toBeFocused();
  assert.ok(await fitsPage());
  await page.keyboard.press('Meta+1');
  await page.setViewportSize(initialSize);
  for (const locale of ['zh-CN', 'ko']) {
    await language.selectOption(locale);
    await expect(page.locator('html')).toHaveAttribute('lang', locale);
    await expect(page.locator(`.welcome-copy:lang(${locale})`)).toHaveCSS('word-break', locale === 'ko' ? 'keep-all' : 'normal');
    assert.equal((await snapshot()).settings.language, locale);
  }
  const openSettings = () => page.getByRole('button', { name: /^설정 v/ }).click();
  // Deliver the first controller reply while the window is hidden and the path field has focus.
  await page.evaluate(() => {
    const host = window.invokeController;
    window.invokeController = async (channel, command, ...args) => {
      if (channel !== 'relay:command' || command.type !== 'cliSettings.get') return host(channel, command, ...args);
      window.invokeController = host;
      const read = host(channel, command, ...args);
      await new Promise(resolve => { window.finishInitialSettings = resolve; });
      return read;
    };
  });
  await openSettings();
  const index = page.locator('.settings-index');
  await page.setViewportSize({ width: 980, height: 700 });
  await index.locator('summary').click();
  await index.locator('button[value="cli-paths"]').press('Enter');
  await page.keyboard.press('Tab');
  const path = label(page, 'Claude Code');
  await expect(path).toBeFocused();
  const savedPath = await path.inputValue();
  await path.fill('draft');
  await expect(path).toBeInViewport({ ratio: 1 });
  await page.evaluate(() => window.dispatchRelayEvent({ type: 'visibility', visible: false }));
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await page.evaluate(() => { window.finishInitialSettings(); delete window.finishInitialSettings; });
  await expect(page.locator('.cli-settings form')).toBeVisible();
  await page.evaluate(() => window.dispatchRelayEvent({ type: 'visibility', visible: true }));
  await expect(path).toBeFocused();
  await expect(path).toBeInViewport({ ratio: 1 });
  await expect(path).toHaveValue('draft');
  await path.fill(savedPath);
  await page.setViewportSize(initialSize);
  const shortcut = name => button(index, `${name} 설정 위치로 이동`);
  const jump = async name => {
    await shortcut(name).click();
    await expect(index.locator('[aria-current=location]')).toHaveAccessibleName(`${name} 설정 위치로 이동`);
  };
  const devices = page.locator('.device-settings');
  await jump('기기 연결');
  await expect(devices.locator('summary')).toBeFocused();
  const deviceName = label(devices, '이 기기 이름');
  await deviceName.fill('Unsubmitted test draft');
  await devices.locator('summary').click();
  for (const [name, target] of [
    ['공통 CLI 설정', 'common'], ['앱 언어', 'language'], ['화면', 'appearance'],
    ['앱 업데이트', 'updates'], ['CLI 연결', 'cli-paths'], ['데이터 저장 위치', 'data'], ['Codex 대화 저장 공간', 'conversations'],
    ['Claude 사용량 자동 조회', 'claude-usage'], ['실행과 연결', 'launch'],
  ]) {
    await jump(name);
    await expect(page.locator(`[data-focus="${target}"]`)).toBeFocused();
    if (target === 'conversations') {
      await page.keyboard.press('Enter');
      const dialog = page.getByRole('dialog', { name });
      await expect(dialog.getByText('조회할 저장소가 없습니다.')).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);
      await expect(page.locator('[data-focus=conversations]')).toBeFocused();
    }
  }
  const login = page.getByRole('checkbox', { name: /^Mac 로그인 시 실행/ });
  await login.check();
  await expect(page.locator('.save-draft')).toContainText('변경 1개 · 저장 전');
  await expect(page.locator('.save-draft')).toBeInViewport();
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
  await button(page.locator('nav'), '대시보드').click();
  await expect(page.locator('.page-heading h1')).toBeFocused();
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
  await expect(page.locator('nav [aria-current=page]')).toHaveText('대시보드');
  await openSettings();
  await expect(devices).toHaveJSProperty('open', false);
  await jump('기기 연결');
  await expect(deviceName).toHaveValue('Unsubmitted test draft');
  await button(devices, '기기 편집 취소').click();
  await expect(deviceName).not.toHaveValue('Unsubmitted test draft');
  await expect(login).toBeChecked();
  assert.equal((await snapshot()).settings.launchAtLogin, false);
  await button(page, '설정 저장').click();
  await expect(page.getByText('설정을 저장했습니다.', { exact: true })).toBeVisible(wait);
  assert.equal(system.login, true);
  assert.equal((await snapshot()).settings.launchAtLogin, true);
  const size = page.viewportSize();
  await shortcut('CLI 연결').focus();
  await page.setViewportSize({ width: 980, height: 700 });
  const menu = index.locator('summary');
  await expect(index.locator('details')).toHaveJSProperty('open', true);
  await expect(shortcut('CLI 연결')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(menu).toBeFocused();
  await menu.press('Enter');
  await shortcut('실행과 연결').press('Enter');
  await expect(menu).toContainText('실행과 연결');
  await expect(page.locator('[data-focus=launch]')).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(label(page, '터미널 화면 읽기')).toBeFocused();
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await expect(menu).toContainText('앱 업데이트');
  await expect(menu).toBeInViewport();
  await page.setViewportSize(size);
  await page.evaluate(() => window.scrollTo(0, 0));

  // At a larger zoom, both the window and the shortcut list can clip the last button.
  const updates = shortcut('앱 업데이트');
  await updates.focus();
  await page.setViewportSize({ width: 560, height: 400 });
  await expect(updates).toBeFocused();
  await expect(updates).toBeInViewport({ ratio: 0.95 });
  await page.keyboard.press('Escape');
  await expect(menu).toBeFocused();
  await expect(menu).toBeInViewport();
  await menu.press('Enter');
  await shortcut('실행과 연결').press('Enter');
  await page.keyboard.press('Tab');
  const reader = label(page, '터미널 화면 읽기');
  await expect(reader).toBeFocused();
  await page.setViewportSize(size);
  await expect(reader).toBeFocused();
  await expect(reader).toBeInViewport({ ratio: 0.95 });

  await page.setViewportSize({ width: 490, height: 350 });
  const connected = await snapshot();
  const { publish, hold, reply } = rendererActions(page, connected);
  const unavailable = { ...connected, cliSeparation: { status: 'unavailable', portableRoots: [], linkedAccounts: 0 } };
  await publish(unavailable);
  await expect(devices).toHaveCount(0);
  await button(page.locator('nav'), '활동 기록').press('Enter');
  await publish();
  for (const [name, target] of [['공통 CLI 설정', page.locator('[data-focus=common]')], ['기기 연결', devices.locator('summary')]]) {
    await page.keyboard.press('Meta+k');
    const input = page.getByRole('dialog').getByRole('combobox');
    await input.fill(name);
    await expect(page.getByRole('dialog').getByRole('option', { selected: true }).locator('strong')).toHaveText(name);
    await input.press('Enter');
    await expect(target).toBeFocused();
    await expect(target).toBeInViewport({ ratio: 1 });
    await expect(menu).toContainText(name);
    await expect(devices).toHaveJSProperty('open', name === '기기 연결');
  }
  const panel = page.locator('.cli-settings'), model = label(panel, '모델');
  const save = button(panel, '공통 설정 저장');
  await deviceName.fill('Draft device');
  await model.fill('draft-model');
  await publish(unavailable);
  await expect(panel).toHaveCount(0);
  await expect(devices).toHaveCount(0);
  await expect(page.locator('[data-focus=cli-paths]')).toBeFocused();
  await hold('cliSettings.get');
  await publish();
  await expect(page.locator('[data-focus=common]')).toBeFocused();
  await expect(model).toHaveValue('draft-model');
  await expect(save).toBeDisabled();
  await reply({ revision: 0, defaults: { claude: {}, codex: {} }, accounts: [], observations: {} });
  await expect(save).toBeEnabled();
  await devices.locator('summary').press('Enter');
  await expect(deviceName).toHaveValue('Draft device');
  await deviceName.focus();
  await publish(unavailable);
  await expect(devices).toHaveCount(0);
  await hold('cliSettings.get');
  await publish({ ...connected, devices: { ...connected.devices, name: 'Updated device' } });
  await expect(devices.locator('summary')).toBeFocused();
  await reply({ revision: 1, defaults: { claude: { model: 'new' }, codex: {} }, accounts: [], observations: {} });
  await expect(panel.getByRole('alert')).toBeVisible();
  await expect(model).toHaveValue('draft-model');
  await expect(save).toBeDisabled();
  await devices.locator('summary').press('Enter');
  await expect(deviceName).toHaveValue('Draft device');
  await expect(button(devices, '기기 설정 저장')).toBeDisabled();
  await button(devices, '기기 편집 취소').click();
  await expect(deviceName).toHaveValue('Updated device');
  await expect(button(devices, '기기 설정 저장')).toBeDisabled();
  await deviceName.fill('Updated device edit');
  await expect(button(devices, '기기 설정 저장')).toBeEnabled();
  await button(devices, '기기 편집 취소').click();
  await expect(deviceName).toHaveValue('Updated device');
  await publish();
  await button(panel, '편집 취소·최신 값 불러오기').click();
  await expect(model).toHaveValue('');
  await page.setViewportSize(size);
}

async function account({ page, root, snapshot, system, commands, invoke }) {
  const updates = () => commands.filter(type => type === 'account.update').length;
  await button(page.locator('nav'), '계정 0').click();
  await button(page.locator('header'), '계정 추가').click();
  const dialog = page.getByRole('dialog');
  await expect(label(dialog, '계정 이름')).toBeFocused();
  await button(dialog, 'Codex').click();
  await expect(label(dialog, '계정 이름')).toBeFocused();
  await label(dialog, '계정 이름').fill('Headless');
  await button(dialog, '계정 등록').click();
  const guide = page.getByRole('region', { name: 'Headless 시작 안내' });
  await button(guide, '나중에 하기').click();
  const [registered] = (await snapshot()).accounts;
  assert.equal(registered.directory, join(root, '.codex-headless'));
  const card = page.locator('.account-card');
  await button(card, 'Headless 설정').click();
  await expect(dialog).toContainText('로그인 폴더를 다시 연결할 수 없습니다');
  await expect(dialog.getByText('로그인 폴더 다시 연결', { exact: true })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await button(card, '로그인 연결').click();
  await expect.poll(async () => (await snapshot()).sessions.find(s => s.kind === 'login')?.loginState, wait).toBe('complete');
  const [connected] = (await snapshot()).accounts;
  assert.equal(connected.auth, 'connected');
  assert.equal(connected.usage.resetCount, 3);
  const originalRenewal = new Date(2030, 0, 15, 10, 15, 42, 123).getTime();
  await invoke({ type: 'account.update', id: connected.id, renewalAt: originalRenewal });
  const size = page.viewportSize();
  const trigger = button(card, 'Headless 설정');
  await page.setViewportSize({ width: 980, height: 700 });
  await trigger.focus();
  await expect(trigger).toBeInViewport({ ratio: 1 });
  const initialScroll = await page.evaluate(() => window.scrollY);
  await page.keyboard.press('Meta+k');
  await dialog.getByRole('combobox').fill('Headless');
  await expect(dialog.getByRole('option', { selected: true })).toContainText('Headless');
  await page.setViewportSize({ width: 490, height: 350 });
  await page.keyboard.press('Enter');
  await expect(label(dialog, '표시 이름')).toHaveValue('Headless');
  await expect(dialog.getByText('로그인 폴더 다시 연결', { exact: true })).toBeVisible();
  assert.equal(await page.evaluate(() => window.scrollY), initialScroll);
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
  await expect(trigger).toBeInViewport({ ratio: 1 });
  const position = await page.evaluate(() => window.scrollY);
  await page.keyboard.press('Enter');
  await dialog.evaluate(node => { node.scrollTop = node.scrollHeight; });
  await page.keyboard.press('PageDown');
  await page.keyboard.press('PageDown');
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  assert.equal(await page.evaluate(() => window.scrollY), position);
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
  await expect(trigger).toBeInViewport({ ratio: 1 });
  assert.equal(await page.evaluate(() => window.scrollY), position);
  await page.setViewportSize(size);
  await button(card, 'Headless 설정').click();
  await button(dialog, '이 계정 실행 명령 복사').click();
  await expect.poll(() => system.clipboard).toContain(connected.id);
  await expect(dialog.getByRole('status').filter({ hasText: '명령을 복사했습니다.' })).toBeVisible();
  assert.ok(system.clipboard.includes(join(root, '.swapdesk', 'terminal.json')));
  await expect(label(dialog, '구독 갱신일 · 수동 기록')).toHaveValue('2030-01-15');
  await label(dialog, '표시 이름').fill('Renamed');
  await button(dialog, '설정 저장').click();
  await expect(card.getByRole('heading', { name: 'Renamed', exact: true })).toBeVisible();
  assert.equal(updates(), 2);
  assert.equal((await snapshot()).accounts[0].renewalAt, originalRenewal);
  const search = label(page.locator('.filter-bar'), '계정 검색');
  await search.fill('Renamed');
  await button(card, 'Renamed 설정').press('Enter');
  await label(dialog, '표시 이름').fill('Filtered');
  await button(dialog, '설정 저장').press('Enter');
  await expect(card).toHaveCount(0);
  await expect(search).toBeFocused();
  await expect(search).toHaveValue('Renamed');
  assert.equal(updates(), 3);
  await search.clear();
  await button(card, 'Filtered 설정').press('Enter');
  await label(dialog, '표시 이름').fill('Renamed');
  await button(dialog, '설정 저장').press('Enter');
  await expect(button(card, 'Renamed 설정')).toBeFocused();
  assert.equal(updates(), 4);
  assert.equal((await snapshot()).accounts[0].name, 'Renamed');

  // Reopen the same account before the first IPC arrives, then edit the other field.
  for (const renameFirst of [true, false]) {
    const previous = renameFirst ? 'Renamed' : 'In progress';
    const next = renameFirst ? 'In progress' : 'Renamed';
    const date = renameFirst ? '2030-03-10' : '';
    const open = button(card, previous + ' 설정');
    const name = label(dialog, '표시 이름'), renewal = label(dialog, '구독 갱신일 · 수동 기록');
    const save = button(dialog, '설정 저장');
    await open.click();
    if (renameFirst) await name.fill(next); else await renewal.fill(date);
    await page.evaluate(() => {
      const host = window.invokeController;
      window.invokeController = (channel, command, ...rest) => {
        if (command?.type !== 'account.update') return host(channel, command, ...rest);
        window.invokeController = host;
        return new Promise(resolve => {
          window.finishSavingAccount = () => {
            delete window.finishSavingAccount;
            resolve(host(channel, command, ...rest));
          };
        });
      };
    });
    await save.click();
    await page.waitForFunction(() => !!window.finishSavingAccount);
    await page.keyboard.press('Escape');
    await open.click();
    if (renameFirst) await renewal.fill(date); else await name.fill(next);
    await page.evaluate(() => window.finishSavingAccount());
    await expect(save).toBeEnabled();
    await expect(name).toHaveValue(next);
    await expect(renewal).toHaveValue(date);
    await save.click();
    await expect(dialog).toHaveCount(0);
    const saved = (await snapshot()).accounts[0];
    assert.equal(saved.name, next);
    assert.equal(saved.renewalAt, calendarTimestamp(date));
  }
}

async function quickJump({ page, snapshot, commands }) {
  const dialog = page.getByRole('dialog');
  const zoom = await page.evaluate(() => document.documentElement.style.zoom);
  await page.evaluate(() => { document.documentElement.style.zoom = '2'; });
  await button(page, '빠른 이동').click();
  const search = dialog.getByRole('combobox');
  await expect(search).toBeFocused();
  await expect(dialog).toBeInViewport({ ratio: 1 });
  await expect(button(dialog, '닫기')).toBeInViewport({ ratio: 1 });
  await page.keyboard.press('Escape');
  await expect(button(page, '빠른 이동')).toBeFocused();
  await page.evaluate(zoom => { document.documentElement.style.zoom = zoom; }, zoom);
  await page.keyboard.press('Meta+k');
  const state = await snapshot();
  const { publish } = rendererActions(page, state);
  await search.fill('Renamed');
  await expect(dialog.getByRole('option', { selected: true })).toContainText('Renamed');
  await publish({ ...state, accounts: [{ ...state.accounts[0], name: 'Changed' }],
    recentProjects: [{ cwd: state.home + '/Renamed', lastUsedAt: Date.now() }] });
  await expect(dialog.getByRole('option')).toContainText('/Renamed');
  await page.keyboard.press('Enter');
  await expect(search).toBeFocused();
  await expect(dialog.getByRole('option', { selected: true })).toHaveCount(0);
  await page.keyboard.press('ArrowDown');
  await expect(dialog.getByRole('option', { selected: true })).toContainText('/Renamed');
  await publish();
  await search.fill('Rename');
  await search.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
  await expect(search).toBeFocused();
  await page.keyboard.down('Enter');
  await expect(label(dialog, '표시 이름')).toHaveValue('Renamed');
  await page.keyboard.down('Enter');
  await page.keyboard.up('Enter');
  await expect(label(dialog, '표시 이름')).toBeVisible();
  await page.keyboard.press('Escape');
  const initialCalls = commands.length;
  await page.keyboard.press('Meta+k');
  await search.fill('~/.codex-headless');
  await expect(dialog.locator('[aria-keyshortcuts="Meta+Enter"]')).toBeVisible();
  await page.keyboard.down('Meta');
  await page.keyboard.down('Enter');
  await page.keyboard.up('Meta');
  await expect(label(dialog, '세션 이름')).toBeFocused();
  await page.keyboard.down('Enter');
  await page.keyboard.up('Enter');
  await expect(label(dialog, '세션 이름')).toBeFocused();
  await expect(dialog.locator('.launch-identity code')).toHaveText('~/.codex-headless');
  await page.keyboard.press('Escape');
  assert.ok(!commands.slice(initialCalls).some(type => type === 'session.start' || type === 'terminal.select'));
  await page.keyboard.press('Meta+6');
  await expect(page.locator('.page-heading h1')).toHaveText('리셋권.');
  await button(page.locator('header'), '리셋권 등록').click();
  await expect(label(dialog, '리셋권 이름')).toBeFocused();
  await label(dialog, '리셋권 이름').fill('Test note');
  await button(dialog, '리셋권 등록').click();
  await expect(page.locator('.reset-summary strong')).toHaveText(['3', '1', '0']);
  await expect(page.locator('.credit-card.manual')).toBeFocused();
  await button(page, '사용 완료 표시').click();
  await expect(page.locator('.reset-summary strong')).toHaveText(['3', '0', '0']);
  await expect(page.locator('.credit-card.manual')).toBeFocused();
  assert.equal((await snapshot()).accounts[0].manualCredits[0].status, 'used');
  const credits = label(page, '계정, 이메일, 리셋권 이름 검색');
  await credits.fill('Ｔｅｓｔ Ｎｏｔｅ');
  await expect(page.locator('.credit-card')).toHaveCount(1);
  await expect(page.locator('.credit-card')).toContainText('사용 완료');
  await credits.fill('Renamed');
  await expect(page.locator('.credit-card')).toHaveCount(2);
  await page.locator('.credit-card.manual .credit-account').click();
  await expect(label(dialog, '표시 이름')).toHaveValue('Renamed');
  await page.evaluate(() => window.dispatchRelayEvent({ type: 'show-expiring-credits' }));
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('.credit-card.manual .credit-account')).toBeFocused();
  await expect(credits).toHaveValue('Renamed');
  await credits.fill('unknown-identity');
  await button(page, '전체 보기').click();
  await expect(credits).toHaveValue('');
  await expect(page.locator('.credit-card')).toHaveCount(2);
  await button(page, '빠른 이동').click();
  await search.fill('계정');
  await page.keyboard.press('Enter');
  await expect(page.locator('.page-heading h1')).toHaveText('계정.');
}

async function work({ page, root, snapshot, invoke, commands, events }) {
  const [profile] = (await snapshot()).accounts;
  await page.keyboard.press('Meta+3');
  const search = label(page, '작업 세션 검색');
  await search.fill('Does not match the new work');
  await button(page.locator('nav'), '계정 1').click();
  writeFileSync(join(profile.directory, '.fixture-token-usage.json'),
    JSON.stringify({ model: 'gpt-6.1-sol', input: 1000, output: 100, cacheRead: 200 }));
  const launch = button(page.locator('.account-card'), '새 세션');
  const dialog = page.getByRole('dialog');
  const size = page.viewportSize();
  await page.setViewportSize({ width: 490, height: 350 });
  await launch.press('Enter');
  const name = label(dialog, '세션 이름');
  await expect(name).toBeFocused();
  await expect(name).toBeInViewport({ ratio: 1 });
  const close = dialog.locator('.modal-heading button');
  await expect(close).toBeInViewport({ ratio: 1 });
  const target = dialog.locator('.launch-target');
  await expect(target).toBeInViewport({ ratio: 1 });
  await expect(target).toContainText(profile.name);
  await page.keyboard.type('Draft');
  await page.keyboard.press('Tab');
  await expect(dialog.locator('#launch-cwd')).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(name).toBeFocused();
  await expect(name).toHaveValue('Draft');
  await expect(name).toBeInViewport({ ratio: 1 });
  await expect(close).toBeInViewport({ ratio: 1 });
  await expect(target).toBeInViewport({ ratio: 1 });
  await page.keyboard.press('Escape');
  await expect(launch).toBeFocused();
  await page.setViewportSize(size);
  await launch.click();
  await expect(dialog.locator('.launch-identity code')).toHaveText('~/.codex-headless');
  await expect(label(dialog, '세션 이름')).toBeFocused();
  await label(dialog, '세션 이름').fill('Headless work');
  await label(dialog, '프로젝트 폴더').fill(join(root, 'unselected'));
  await button(dialog, '선택').click();
  await expect(label(dialog, '프로젝트 폴더')).toHaveValue(root);
  await button(dialog, '세션 시작').click();
  await expect(dialog).toHaveCount(0, wait);
  const panel = page.locator('.terminal-panel:visible > div:not([hidden])');
  await expect(search).toHaveValue('');
  await expect(page.locator('.session-item.selected')).toBeFocused();
  await expect(panel.locator('.xterm-rows')).toContainText('TEST TERMINAL', wait);
  const session = async () => (await snapshot()).sessions.find(s => s.kind === 'work');
  const current = await session();
  assert.equal(current.accountId, profile.id);
  assert.equal(current.cwd, root);
  const count = events.terminal;
  await panel.locator('.xterm-helper-textarea').focus();
  await page.keyboard.press('Meta+k');
  await expect(dialog).toHaveCount(0);
  await page.keyboard.type('headless turn');
  await page.keyboard.press('Enter');
  await expect(panel.locator('.xterm-rows')).toContainText('OK · test reply', wait);
  await expect.poll(() => events.terminal).toBeGreaterThan(count);
  assert.ok(commands.includes('session.input'));
  await expect.poll(async () => (await session()).codexBinding?.status, wait).toBe('verified');
  const buffer = await invoke({ type: 'session.buffer', id: current.id });
  assert.match(buffer.data, /headless turn/);
  assert.match(buffer.data, /OK · test reply/);
  const back = button(page.locator('header'), '터미널로 이동');
  const from = commands.length;
  await button(page.locator('nav'), '활동 기록').click();
  const viewport = page.viewportSize();
  await page.setViewportSize({ width: 980, height: 700 });
  await page.keyboard.press('Meta+3');
  await expect(back).toHaveAccessibleDescription(`Headless work · ${profile.name} · ~ · #${current.id.slice(-8)}`);
  await page.keyboard.press('Enter');
  await expect(page.locator('.page-heading h1')).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(back).toBeFocused();
  await page.keyboard.down('Enter');
  await page.keyboard.down('Enter');
  await expect(back).toBeFocused();
  await page.keyboard.up('Enter');
  await expect(panel.locator('.xterm-helper-textarea')).toBeFocused();
  await expect(panel.locator('.xterm-helper-textarea')).toBeInViewport();
  const toolbar = panel.locator('.terminal-toolbar');
  await expect(toolbar).toContainText(profile.name);
  await expect(toolbar).toBeInViewport({ ratio: 1 });
  await expect(panel.locator('.xterm-screen')).toBeInViewport({ ratio: 1 });
  const input = panel.locator('.xterm-helper-textarea');
  await input.dispatchEvent('keydown', { key: 'K', code: 'KeyK', metaKey: true, shiftKey: true, isComposing: true });
  await expect(input).toBeFocused();
  await page.keyboard.press('Meta+Shift+k');
  await expect(page.locator('.page-heading h1')).toBeFocused();
  await expect(page.locator('.page-heading h1')).toBeInViewport({ ratio: 1 });
  await page.keyboard.press('Tab');
  await expect(back).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(input).toBeFocused();
  await page.setViewportSize(viewport);
  assert.equal((await invoke({ type: 'session.buffer', id: current.id })).data, buffer.data);
  assert.ok(!commands.slice(from).includes('session.input'));
  await search.fill('No search result');
  await expect(back).toHaveCount(0);
  await expect(panel.locator('.xterm-rows')).toHaveCount(0);
  await expect(button(page, '선택한 작업 보기')).toBeVisible();
  await button(page, '빠른 이동').click();
  await dialog.getByRole('combobox').fill('Headless work');
  await expect(dialog.getByRole('option', { selected: true }).locator('strong')).toHaveText('Headless work');
  await page.keyboard.press('Enter');
  await expect(search).toHaveValue('');
  await expect(page.locator('.session-item.selected')).toBeFocused();
  await search.fill('Headless');
  return current.id;
}

async function usage({ page, csv, invoke, system }, id) {
  const query = { from: Date.now() - 86400000, to: Date.now() + 1, workId: id };
  await expect.poll(async () => (await invoke({ type: 'analytics.collect', query })).total.output, wait).toBe(100);
  await button(page.locator('nav'), '사용량·비용').click();
  const analytics = label(page, '사용량과 비용 분석');
  const period = label(analytics, '분석 기간');
  const save = button(analytics, 'CSV 저장');
  await expect(save).toBeEnabled(wait);
  await period.selectOption('custom');
  await expect(save).toBeEnabled(wait);
  await label(analytics, '분석 시작일').fill('2020-01-01');
  await label(analytics, '분석 종료일').fill('2021-12-31');
  await expect(save).toBeDisabled();
  await expect(button(analytics, '지금 수집')).toBeDisabled();
  await expect(analytics.getByRole('alert')).toContainText('366');
  await period.selectOption('7');
  await expect(save).toBeEnabled(wait);
  await analytics.locator('summary').filter({ hasText: '추가 필터' }).click();
  await label(analytics, '분석 대화').selectOption(id);
  await expect(save).toBeEnabled(wait);
  await expect(label(analytics, '표시된 조회 조건')).toContainText(id.slice(0, 8));
  const size = page.viewportSize();
  await page.setViewportSize({ width: 490, height: 350 });
  await save.focus();
  await save.evaluate(button => window.scrollBy(0, button.getBoundingClientRect().bottom - innerHeight + 6));
  await save.press('Enter');
  await expect.poll(() => existsSync(csv), wait).toBe(true);
  const saved = analytics.getByRole('status').filter({ hasText: basename(csv) });
  await expect(saved).toBeVisible(wait);
  await expect(saved).not.toContainText(dirname(csv));
  await expect(save).toBeFocused();
  await expect(save).toBeInViewport({ ratio: 1 });
  await expect(saved).toBeInViewport({ ratio: 1 });
  await page.setViewportSize(size);
  assert.equal(system.exportWorkId, id);
  const text = readFileSync(csv, 'utf8');
  const bounds = await saved.locator('time').evaluateAll(times => times.map(time => time.dateTime));
  assert.equal(bounds.length, 2);
  assert.ok(text.includes(`"${bounds[0]}","${bounds[1]}"`));
  assert.ok(text.includes(`"${await saved.locator('code').innerText()}"`));
  assert.ok(text.includes(id) && text.includes('"event"') && text.includes('gpt-6.1-sol'));
  assert.ok(!text.includes('headless turn'));
  await priceSelectionDuringSave(page, analytics, invoke);
}

async function priceSelectionDuringSave(page, analytics, invoke) {
  const { hold, reply } = rendererActions(page);
  const original = await invoke({ type: 'analytics.prices.get' });
  const version = label(analytics, '분석 가격 버전');
  const editor = analytics.locator('summary').filter({ hasText: '사용자 단가 조정' });
  await editor.click();
  await label(analytics, '사용자 단가 모델').fill('fixture-model');
  for (const field of ['입력 단가', '출력 단가', '캐시 읽기 단가', '5분 캐시 쓰기 단가', '1시간 캐시 쓰기 단가']) {
    await label(analytics, field).fill('1');
  }
  await hold('analytics.prices.update');
  await button(analytics, '사용자 단가 저장').click();
  await version.selectOption(original.activeVersion);
  await reply({ ...original, revision: original.revision + 1, activeVersion: 'fixture-new-price' });
  await expect(version.locator('option[value=""]')).toContainText('fixture-new-price');
  await expect(version).toHaveValue(original.activeVersion);
  const friendlyVersion = original.activeVersion.startsWith('standard-usd-')
    ? `표준 API 단가 (${original.activeVersion.slice('standard-usd-'.length)})`
    : original.activeVersion;
  await expect(label(analytics, '표시된 조회 조건')).toContainText(friendlyVersion);
  await button(analytics, '최신 단가 불러오기').click();
  await expect(version.locator('option[value=""]')).toContainText(original.activeVersion);
  await version.selectOption('');
  await editor.click();
}

async function resumeAndStop({ page, snapshot, commands }, id) {
  await button(page.locator('nav'), '대시보드').click();
  await button(page.locator('.table-work'), '이어가기').click();
  await expect(label(page, '작업 세션 검색')).toHaveValue('Headless');
  await expect(page.locator('.session-item.selected')).toBeFocused();
  await expect(page.locator('.session-item.selected')).toContainText('Headless work');
  const end = button(page, '종료'), from = commands.length;
  await end.press('Enter');
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(end).toBeFocused();
  await end.press('Enter');
  await button(page.getByRole('dialog'), '확인').focus();
  await page.keyboard.down('Enter');
  await expect.poll(async () => (await snapshot()).sessions.find(s => s.id === id)?.state, wait).toBe('stopped');
  await expect(page.locator('.terminal-panel:visible > div:not([hidden]) > .terminal-toolbar > .tag')).toBeFocused();
  await page.keyboard.down('Enter');
  await page.keyboard.up('Enter');
  await page.keyboard.press('Tab');
  const retry = button(page, '재접속'), original = page.viewportSize();
  await expect(retry).toBeFocused();
  await page.setViewportSize({ width: 490, height: 350 });
  await expect(retry).toBeInViewport({ ratio: 1 });
  await expect(retry).toBeFocused();
  await page.setViewportSize(original);
  assert.ok(!commands.slice(from).some(type => type === 'session.input' || type === 'session.restart'));
  await expect(button(page.locator('header'), '터미널로 이동')).toHaveCount(0);
  const [folder] = (await snapshot()).recentProjects;
  await button(page, '빠른 이동').click();
  const jump = page.getByRole('dialog');
  await jump.getByRole('combobox').fill('최근 프로젝트');
  await expect(jump.getByRole('option').first()).toContainText(folder.cwd);
  await jump.getByRole('combobox').press('Enter');
  await expect(label(jump, '프로젝트 폴더')).toHaveValue(folder.cwd);
  await page.keyboard.press('Escape');
  for (const type of ['account.add', 'account.login', 'account.update', 'directory.pick', 'session.start', 'analytics.export', 'session.stop'])
    assert.equal(commands.filter(c => c === type).length, type === 'account.update' ? 8 : 1, type);
}

async function removeRecentProject({ page, root, snapshot, commands }) {
  const dialog = page.getByRole('dialog');
  await expect(dialog).toHaveCount(0);
  await button(page.locator('header'), '새 세션').click();
  const cwd = label(dialog, '프로젝트 폴더');
  await expect(cwd).toHaveValue(root);
  const state = await snapshot(), { publish, hold, reply } = rendererActions(page, state);
  const extra = join(root, 'Previous'), last = button(dialog.getByRole('listitem'), '목록에서 제거 · ~');
  await publish({ ...state, recentProjects: [{ cwd: extra, lastUsedAt: Date.now() }, ...state.recentProjects] });
  await expect(dialog.getByRole('listitem')).toHaveCount(2);
  await hold('project.recent.remove');
  await dialog.locator('.recent-path').first().focus();
  await page.keyboard.down('Space');
  await page.keyboard.press('Tab');
  await page.keyboard.down('Space');
  await page.keyboard.up('Space');
  assert.equal(await page.evaluate(() => !!window.replyToAction), false);
  await button(dialog, '목록에서 제거 · ~/Previous').click();
  assert.deepEqual(await reply(), { type: 'project.recent.remove', cwd: extra });
  await publish();
  await expect(dialog.getByRole('listitem')).toHaveCount(1);

  // After readback, the same pointer position can cover the next row or Start.
  const secondClick = async target => {
    await expect(target).toBeEnabled();
    await target.hover();
    await page.mouse.down({ clickCount: 2 });
    await page.mouse.up({ clickCount: 2 });
  };
  await hold('project.recent.remove');
  await secondClick(last);
  assert.equal(await page.evaluate(() => !!window.replyToAction), false);
  await last.click();
  const empty = { ...state, recentProjects: [] };
  assert.deepEqual(await reply(empty), { type: 'project.recent.remove', cwd: root });
  await publish(empty);
  await expect(dialog.getByRole('listitem')).toHaveCount(0);
  await expect(cwd).toBeFocused();
  const from = commands.length;
  await secondClick(button(dialog, '세션 시작'));
  await expect(cwd).toBeFocused();
  assert.ok(!commands.slice(from).includes('session.start'));
  await publish();
  await last.press('Enter');
  await expect(dialog.getByRole('listitem')).toHaveCount(0);
  await expect(cwd).toBeFocused();
  await expect(cwd).toHaveValue(root);
  assert.deepEqual((await snapshot()).recentProjects, []);
  assert.equal(commands.filter(type => type === 'project.recent.remove').length, 1);
  assert.ok(existsSync(root));
  await page.keyboard.press('Escape');
}

// Keep replies independent from state events so tests can deliver them in either order.
function rendererActions(page, state) {
  const publish = (value = state) => page.evaluate(snapshot => window.dispatchRelayEvent({ type: 'state', snapshot }), value);
  const hold = type => page.evaluate(type => {
    const host = window.invokeController;
    window.invokeController = (channel, command, ...args) => {
      if (channel !== 'relay:command' || command.type !== type) return host(channel, command, ...args);
      window.invokeController = host;
      return new Promise(resolve => {
        window.replyToAction = (value, error) => {
          delete window.replyToAction;
          resolve(error ? { ok: false, error } : { ok: true, value });
          return command;
        };
      });
    };
  }, type);
  const reply = (value = state) => page.evaluate(value => window.replyToAction(value), value);
  return { publish, hold, reply };
}

async function schedulePresses(page, state) {
  const { publish, hold, reply } = rendererActions(page, state);
  const [account] = state.accounts, now = Date.now();
  account.name = 'Earlier';
  const scheduled = { ...account.schedule, enabled: true, state: 'scheduled', nextRunAt: now + 1000, error: undefined };
  state.accounts = [account, { ...account, id: randomUUID(), name: 'Later', directory: account.directory + '-later',
    schedule: { ...scheduled, nextRunAt: now + 60_000 } }];
  const set = changes => { account.schedule = { ...scheduled, ...changes }; return publish(); };
  const dialog = page.getByRole('dialog');
  for (const pointer of [true, false]) {
    const interrupt = async (control, changes) => {
      await control.focus();
      if (pointer) { await control.hover(); await page.mouse.down(); }
      else await page.keyboard.down('Space');
      await set(changes);
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      if (pointer) await page.mouse.up();
      else { await page.keyboard.down('Space'); await page.keyboard.up('Space'); }
      await expect(control).toBeFocused();
      assert.equal(await page.evaluate(() => !!window.replyToAction), false);
    };
    for (const [shortcut, selector] of [['Meta+1', '.table-auto'], ['Meta+5', '.automation-row']]) {
      await set({});
      await page.keyboard.press(shortcut);
      const toggle = page.locator(selector).first().getByRole('switch');
      await expect(toggle).toBeChecked();
      await hold('schedule.update');
      await interrupt(toggle, { enabled: false, state: 'error', nextRunAt: null });
      await expect(toggle).not.toBeChecked();
      await page.keyboard.down('Space');
      account.usage.updatedAt = Date.now();
      await publish();
      await page.keyboard.up('Space');
      const command = await reply();
      assert.equal(command.id, account.id); assert.equal(command.enabled, true);
      await expect(toggle).toBeEnabled();
    }
    await set({});
    const next = page.locator('.schedule-next');
    await expect(next).toContainText(account.name);
    await interrupt(next, { nextRunAt: now + 120_000 });
    await expect(dialog).toHaveCount(0);
    await expect(next).toContainText('Later');
    await set({ state: 'running' });
    await page.locator('.automation-row .model-chip').first().click();
    const run = button(dialog, '지금 한 번 개시');
    await hold('schedule.run');
    await interrupt(run, { lastRunAt: now, nextRunAt: now + 120_000 });
    await page.keyboard.press('Space');
    assert.equal((await reply()).expected.lastRunAt, now);
    await expect(run).toBeEnabled();
    await page.keyboard.press('Escape');
  }

  // A filtered row can disappear between clicks, exposing another account's switch.
  for (const dashboard of [true, false]) {
    const off = { ...scheduled, enabled: false, state: 'off', nextRunAt: null };
    const later = state.accounts[1];
    later.schedule = dashboard ? off : { ...scheduled, nextRunAt: now + 60_000 };
    await set(dashboard ? off : {});
    await page.keyboard.press(dashboard ? 'Meta+1' : 'Meta+5');
    if (dashboard) {
      await page.locator('.dashboard-filter-options summary').click();
      await label(page, '자동 개시 필터').selectOption('off');
    } else await button(page, '예약됨 2').click();
    const switches = page.locator(dashboard ? '.table-auto' : '.automation-row').getByRole('switch');
    await expect(switches).toHaveCount(2);
    await hold('schedule.update');
    await switches.first().click();
    await set(dashboard ? {} : off);
    assert.equal((await reply()).id, account.id);
    await expect(switches).toHaveCount(1);
    await hold('schedule.update');
    await switches.hover();
    await page.mouse.down({ clickCount: 2 });
    await page.mouse.up({ clickCount: 2 });
    assert.equal(await page.evaluate(() => !!window.replyToAction), false);
    await switches.click();
    const command = await reply();
    assert.equal(command.id, later.id);
    assert.equal(command.enabled, dashboard);
  }
}

async function focusAfterReadback(page, state) {
  const { publish, hold, reply } = rendererActions(page, state);
  const project = folder => join(state.home, folder, 'Workspace');
  state.recentProjects = ['first', 'second', 'third'].map(folder => ({ cwd: project(folder), lastUsedAt: Date.now() }));
  const first = state.accounts[0], dialog = page.getByRole('dialog');
  state.active = {};
  await publish();
  await page.locator('nav').getByRole('button', { name: /^작업 세션/ }).click();
  await button(page.locator('header'), '새 세션').click();
  const compare = button(dialog, `${first.name} · 계정 비교`);
  await compare.click();
  const search = label(dialog, '계정 검색');
  await search.press('ArrowDown');
  await expect(dialog.locator('.launch-option button').first()).toBeFocused();
  first.auth = 'signed-out'; await publish();
  await expect(search).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(compare).toBeFocused();
  await expect(button(dialog, '세션 시작')).toBeDisabled();
  const accounts = state.accounts;
  state.accounts = [accounts.at(-1)]; await publish();
  await expect(label(dialog, '계정')).toBeFocused();
  state.accounts = accounts; await publish();
  await expect(compare).toBeFocused();
  const picker = button(dialog, '선택');
  await hold('directory.pick');
  await picker.press('Enter');
  await expect(picker).toBeDisabled();
  assert.deepEqual(await reply(null), { type: 'directory.pick' });
  await expect(picker).toBeEnabled();
  await expect(picker).toBeFocused();
  await expect(dialog.getByRole('heading', { name: '최근 프로젝트', exact: true })).toBeVisible();
  await expect(dialog.locator('.recent-path .tag')).toHaveText(['first', 'second', 'third']);
  for (const folder of ['first', 'third']) {
    await hold('project.recent.remove');
    await button(dialog, `목록에서 제거 · ~/${folder}/Workspace`).press('Enter');
    const cwd = project(folder);
    state.recentProjects = state.recentProjects.filter(project => project.cwd !== cwd);
    assert.deepEqual(await reply(), { type: 'project.recent.remove', cwd });
    await publish();
    await expect(dialog.getByRole('listitem')).toHaveCount(state.recentProjects.length);
    await expect(dialog.locator('.recent-path').filter({ hasText: '~/second' })).toBeFocused();
    await expect(label(dialog, '프로젝트 폴더')).toHaveValue(project('first'));
  }
  await expect(dialog.locator('.recent-path .tag')).toHaveCount(0);
  await page.keyboard.press('Escape');

  const next = state.accounts[25], automation = page.locator('.automation-list');
  await page.keyboard.press('Meta+5');
  await automation.locator('.schedule-next').click();
  const model = label(dialog, '개시 모델');
  await model.fill('temporary-draft');
  next.schedule.nextRunAt += 1000; await publish();
  await expect(dialog.getByRole('alert')).toContainText('자동 개시 상태가 변경됐습니다');
  await expect(model).toHaveValue('temporary-draft');
  await button(dialog, '예약 편집 취소').press('Enter');
  await expect(model).toBeFocused(); await expect(model).toHaveValue(next.schedule.model);
  await page.keyboard.press('Escape');
  await button(automation, '예약됨 25').click();
  await hold('schedule.update');
  const row = automation.getByRole('group', { name: next.name, exact: true });
  await row.getByRole('switch').press('Space');
  await expect(row).toBeFocused();
  Object.assign(next.schedule, { enabled: false, state: 'off', nextRunAt: null });
  assert.equal((await reply()).id, next.id);
  await expect(row.getByRole('switch')).toBeFocused();
  await publish();
  await expect(button(automation, '예약됨 24')).toBeFocused();
  first.auth = 'connected';
  await publish();
  await button(automation, '확인 필요 1').click();
  await automation.getByRole('switch').press('Space');
  await hold('schedule.update');
  await button(dialog, '확인').click();
  Object.assign(first.schedule, { enabled: true, state: 'scheduled', nextRunAt: Date.now() + 60_000 });
  await publish();
  await expect(dialog.getByRole('status')).toBeFocused();
  const resume = await reply();
  assert.equal(resume.id, first.id); assert.equal(resume.acknowledgeUncertain, true);
  await expect(button(automation, '확인 필요 0')).toBeFocused();

  delete next.pendingRedemption; next.manualCredits = [];
  next.usage = { ...next.usage, resetCount: 2, credits: [], resetCreditDetailsProvided: false };
  await page.keyboard.press('Meta+6');
  const credits = label(page, '계정, 이메일, 리셋권 이름 검색');
  await credits.fill(next.name);
  const refresh = button(page, '사용량 새로고침'), result = page.locator('.credit-card.server');
  for (const order of ['moved', 'event-first', 'reply-first']) {
    next.usage.updatedAt = null; await publish();
    await hold('account.refresh');
    await refresh.press('Enter');
    await expect(page.locator('.credit-card.unknown')).toBeFocused();
    if (order === 'moved') await credits.focus();
    next.usage.updatedAt = Date.now();
    if (order !== 'reply-first') {
      await publish();
      await expect(result).toBeVisible();
      await expect(order === 'moved' ? credits : result).toBeFocused();
    }
    assert.deepEqual(await reply(), { type: 'account.refresh', id: next.id });
    if (order === 'reply-first') {
      await expect(refresh).toBeEnabled();
      await publish();
    }
    await expect(order === 'moved' ? credits : result).toBeFocused();
  }

  await credits.fill('reminder');
  const mark = button(page, '사용 완료 표시').first();
  const [expiring, future] = first.manualCredits;
  await hold('reset.mark');
  await mark.click();
  future.status = 'used';
  assert.deepEqual(await reply(), { type: 'reset.mark', id: first.id, creditId: future.id });
  await expect(page.locator('.credit-card').first()).toContainText(expiring.title);
  await hold('reset.mark');
  await mark.hover();
  await page.mouse.down({ clickCount: 2 });
  await page.mouse.up({ clickCount: 2 });
  assert.equal(await page.evaluate(() => !!window.replyToAction), false);
  await mark.press('Enter');
  expiring.status = 'used';
  assert.deepEqual(await reply(), { type: 'reset.mark', id: first.id, creditId: expiring.id });
}

async function savedTerminalChoice(page, state) {
  const [first] = state.accounts;
  const second = { ...first, id: randomUUID(), directory: first.directory + '-2' };
  state.accounts = [first, second];
  state.active = { codex: second.id };
  Object.assign(state.terminalIntegration, { installed: false, registered: false, checking: false });
  const { publish, hold, reply } = rendererActions(page, state);
  await publish();
  await page.keyboard.press('Meta+1');
  await button(page.locator('header'), '터미널 연동').press('Enter');
  const dialog = page.getByRole('dialog'), choice = label(dialog, 'Codex 터미널 계정');
  const close = button(dialog, '닫기');
  for (const account of [first, second]) {
    await hold('terminal.select');
    await choice.focus();
    await choice.selectOption(account.id);
    await expect(choice).toBeDisabled();
    if (account === second) await close.focus();
    state.active.codex = account.id;
    await publish();
    assert.deepEqual(await reply(), { type: 'terminal.select', id: account.id });
    await expect(choice).toBeEnabled();
    await expect(account === first ? choice : close).toBeFocused();
    await expect(choice).toHaveValue('');
    await expect(choice.locator('option:checked')).toHaveText('미적용');
    await expect(choice).toHaveAccessibleDescription('저장된 선택 · ' + [account.name, 'Codex', account.email, basename(account.directory)].filter(Boolean).join(' · '));
  }
  await page.keyboard.press('Escape');
  const select = page.locator('tr').filter({ has: page.locator('#table-account-' + first.id) }).locator('.cli-select');
  const saved = { ...state, active: { codex: first.id } };
  await hold('terminal.select');
  await select.click();
  await reply({ ...saved, terminalIntegration: { ...state.terminalIntegration, checking: true, registered: true } });
  await expect(page.locator('.toast')).toContainText('터미널 연동에서 적용 상태를 확인하세요.');
  await expect(dialog).toHaveCount(0);

  // The event may describe either the old account or a newer selection.
  for (const readback of [state, saved]) {
    await hold('terminal.select');
    await select.click();
    await publish();
    await hold('snapshot');
    await reply(saved);
    await page.waitForFunction(() => !!window.replyToAction);
    assert.equal((await reply(readback)).type, 'snapshot');
    if (readback === state) {
      await expect(page.locator('.toast')).toContainText('계정 선택이 적용되지 않았습니다.');
      await expect(dialog).toHaveCount(0);
    } else {
      await expect(dialog).toContainText('적용하려면 터미널 연동을 설치하세요.');
      await page.keyboard.press('Escape');
    }
  }
}

async function dashboardChoices(page, state, commands) {
  const start = commands.length, [real] = state.accounts;
  const previousWork = state.sessions.find(session => session.kind === 'work');
  const profile = (name, usedPercent) => ({ ...real, name, id: randomUUID(),
    usage: { ...real.usage, updatedAt: Date.now(), windows: [
      { key: 'codex:secondary:10080', label: '주간', usedPercent, resetsAt: Date.now() + 60_000 },
    ] } });
  state.accounts = [profile('First', 99), profile('Second', 10), { ...profile('Third', 0), auth: 'signed-out' }];
  state.sessions = []; state.active = { [real.provider]: state.accounts[1].id };
  const { publish, hold, reply } = rendererActions(page, state);
  await publish();
  await page.keyboard.press('Meta+1');
  const table = page.locator('.dashboard-accounts');
  const ready = page.locator('.ready-accounts');
  await expect(ready).toContainText('CLI 시작 가능');
  await expect(ready).toContainText('2 / 3');
  await ready.press('Enter');
  await expect(ready).toHaveAttribute('aria-pressed', 'true');
  const rows = table.locator('tbody tr');
  await expect(rows).toHaveCount(2);
  await expect(table.locator('.table-fable')).toHaveCount(0);
  await expect(rows.first().locator('.table-short')).toHaveText('조회 필요');
  const segments = await rows.first().locator('.quota-battery').evaluate(node => {
    const style = getComputedStyle(node, '::before');
    return { mask: style.maskImage, size: parseFloat(style.backgroundSize), unit: parseFloat(style.getPropertyValue('--dos-space-2')) };
  });
  assert.match(segments.mask, /repeating-linear-gradient/);
  assert.ok(Math.abs(segments.size - segments.unit / 10) < .01);
  const sort = table.locator('.weekly-order');
  await sort.press('Enter');
  await expect(rows.first()).toContainText('Second');
  await expect(table.locator('[aria-sort]')).toHaveAttribute('aria-sort', 'descending');
  await sort.press('Space');
  await expect(rows.first()).toContainText('First');
  await expect(table.locator('[aria-sort]')).toHaveAttribute('aria-sort', 'ascending');
  await expect(table.locator('.dashboard-applied button')).toHaveCount(2);
  await button(table, '연결 · CLI 시작 가능 조건 해제').press('Enter');
  await expect(table.locator('summary')).toBeFocused();
  await expect(ready).toHaveAttribute('aria-pressed', 'false');
  await expect(rows).toHaveCount(3);
  await sort.click();
  await expect(button(table, '정렬 · 주간 리셋 가까운 순 조건 해제')).toBeVisible();
  await expect(table.locator('[aria-sort]')).toHaveAttribute('aria-sort', 'ascending');
  await expect(sort).toHaveAttribute('title', '주간 열 정렬 · 같은 이름끼리');
  await sort.click();
  await expect(table.locator('.dashboard-applied')).toHaveCount(0);
  const viewport = page.viewportSize();
  await page.setViewportSize({ width: 1380, height: 940 });
  const cli = rows.nth(1).locator('.cli-select');
  await rows.nth(1).locator('.table-new').focus();
  await page.keyboard.press('Tab');
  await expect(cli).toBeFocused();
  await expect(cli).toBeInViewport({ ratio: 1 });
  await page.setViewportSize({ width: 490, height: 350 });
  await expect(cli).toBeFocused();
  await expect(cli).toBeInViewport({ ratio: 1 });
  await page.setViewportSize({ width: 980, height: 700 });
  await expect(cli).toBeInViewport({ ratio: 1 });
  await page.setViewportSize({ width: 490, height: 350 });
  await expect(cli).toBeInViewport({ ratio: 1 });
  await page.evaluate(() => window.scrollTo(0, 0));
  await expect(cli).not.toBeInViewport();
  await page.setViewportSize({ width: 490, height: 360 });
  await expect(cli).toBeFocused();
  await expect(cli).not.toBeInViewport();
  await page.setViewportSize(viewport);
  const enlarged = await page.addStyleTag({ content: await page.evaluate(() => {
    const root = getComputedStyle(document.documentElement);
    const roles = ['micro','xs','sm','base','lg','xl','2xl','3xl'].map(size => '--dos-text-' + size);
    return ':root{' + roles.map(role => role + ':' + 2 * parseFloat(root.getPropertyValue(role)) + 'px !important').join(';') + '}';
  }) });
  try {
    await page.setViewportSize({ width: 980, height: 700 });
    const first = rows.first();
    const account = first.locator('.table-account');
    const startWork = first.locator('.table-work button').first();
    await account.focus();
    const scroll = table.locator('.quota-scroll');
    await scroll.evaluate(node => {
      node.scrollIntoView({ block: 'center' });
      node.scrollLeft = node.querySelector('.table-account-cell').offsetWidth;
    });
    assert.ok(await scroll.evaluate(node => node.scrollLeft > 0));
    const visible = node => {
      const box = node.getBoundingClientRect();
      return node.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
    };
    assert.ok(await account.evaluate(visible));
    await page.keyboard.press('Tab');
    await expect(startWork).toBeFocused();
    assert.ok(await startWork.evaluate(visible));
    assert.ok(await scroll.evaluate(node => node.offsetWidth === node.parentElement.clientWidth));
  } finally {
    await enlarged.evaluate(node => node.remove());
    await page.setViewportSize(viewport);
  }
  const expectDraft = async (entry, account) => {
    await entry.click();
    const draft = page.locator('.launch-form select');
    await expect(draft).toHaveValue(account.id);
    await page.keyboard.press('Escape');
    await expect(draft).toHaveCount(0);
  };
  const [first, preferred, third] = state.accounts;
  await publish({ ...state, accounts: [{ ...first, subscription: false }, preferred, third],
    sessions: [{ ...previousWork, accountId: first.id }] });
  const hint = rows.first().getByRole('group', { name: '새 작업 · 안내' });
  const reason = hint.getByRole('tooltip');
  await hint.hover();
  await expect(reason).toContainText('지원하는 구독 계정');
  await page.keyboard.press('Escape');
  await expect(reason).toBeHidden();
  await hint.focus();
  await expect(reason).toBeVisible();
  await page.keyboard.press('Tab');
  await expect(button(rows.first(), '이어가기')).toBeFocused();
  await expect(reason).toBeHidden();
  await page.keyboard.press('Shift+Tab');
  await expect(reason).toBeVisible();
  const longReason = '필요한 기능을 지원하지 않습니다. ' + 'project-tools/'.repeat(16);
  const problem = { available: false, path: 'project-tools/codex', version: 'test', unsupported: true, reason: longReason };
  await publish({ ...state, cli: { ...state.cli, [first.provider]: problem }, sessions: [{ ...previousWork, accountId: first.id }] });
  await expect(reason).toContainText('project-tools/');
  await page.setViewportSize({ width: 490, height: 350 });
  await hint.evaluate(node => {
    node.scrollIntoView({ block: 'center', inline: 'nearest' });
    window.scrollBy(0, node.getBoundingClientRect().bottom - innerHeight + 6);
  });
  await hint.focus();
  await hint.press('Escape');
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Tab');
  await expect(hint).toBeFocused();
  await expect(reason).toBeInViewport({ ratio: 1 });
  await expect(reason).toHaveJSProperty('scrollTop', 0);
  assert.ok(await reason.evaluate(node => node.clientHeight >= parseFloat(getComputedStyle(node).lineHeight) * 2));
  await page.setViewportSize(viewport);
  await publish();
  await expect(rows.first().locator('.table-account')).toBeFocused();
  const stopped = (a, status) => ({ ...a, schedule: { ...a.schedule, enabled: false, state: status, error: '조회 실패', nextRunAt: null } });
  await publish({ ...state, accounts: [
    { ...first, schedule: { ...first.schedule, enabled: true, state: 'scheduled', nextRunAt: Date.now() + 7_200_000 } },
    stopped(preferred, 'uncertain'), stopped(third, 'error'),
  ] });
  await expect(rows.first().locator('.table-auto')).toContainText('2시간 후');
  const review = button(table, '결과 점검 · Second Codex 자동 개시 설정');
  await expect(button(table, '실행 오류 · Third Codex 자동 개시 설정')).toBeVisible();
  await review.press('Enter');
  const details = page.getByRole('dialog', { name: 'Second', exact: true });
  await expect(details).toContainText('조회 실패');
  await page.keyboard.press('Escape');
  await expect(review).toBeFocused();
  await table.getByRole('switch', { name: 'Second Codex 자동 개시', exact: true }).press('Enter');
  await expect(page.getByRole('dialog')).toContainText('이전 메시지가 전송됐을 수 있습니다.');
  await page.keyboard.press('Escape');
  assert.ok(!commands.slice(start).some(type => type.startsWith('schedule.')));
  await publish();
  await expectDraft(page.locator('.work-open'), preferred);
  await expectDraft(button(rows.first(), '새 작업'), first);
  const recent = { ...state, sessions: [{ ...previousWork, accountId: first.id }] };
  await publish(recent);
  const another = page.locator('.work-new');
  await expect(another).toContainText(preferred.name);
  await expectDraft(another, preferred);
  const depleted = { ...preferred, usage: { ...preferred.usage, windows: [
    { ...preferred.usage.windows[0], usedPercent: 100, resetsAt: Date.now() + 60_000 },
  ] } };
  const limited = { ...recent, accounts: [first, depleted, third] };
  await publish(limited);
  await expect(another).toHaveAccessibleDescription('주간 0% 남음');
  await expect(another).toContainText('주간 0% 남음');
  await expect(page.locator('.work-open')).not.toContainText('0% 남음');
  await expectDraft(another, preferred);
  await publish({ ...limited, sessions: [] });
  await expect(page.locator('.work-open')).toContainText('주간 0% 남음');
  await expectDraft(page.locator('.work-open'), preferred);
  for (const update of [
    { updatedAt: Date.now() - 7 * 60_000 }, { error: 'offline' },
    { windows: [{ ...depleted.usage.windows[0], resetsAt: Date.now() - 1 }] },
    { windows: [{ ...depleted.usage.windows[0], usedPercent: 99.99 }] },
  ]) {
    await publish({ ...recent, accounts: [first, { ...depleted, usage: { ...depleted.usage, ...update } }, third] });
    await expect(another).toContainText(preferred.name);
    await expect(another).not.toContainText('0% 남음');
    await expect(another).not.toHaveAttribute('aria-description');
  }
  const disabled = { ...depleted, provider: 'claude', usage: { ...depleted.usage, windows: [
    { ...depleted.usage.windows[0], key: 'seven_day' },
  ] } };
  const claude = { ...recent, active: { claude: preferred.id }, accounts: [disabled, first],
    settings: { ...recent.settings, claudeUsageEnabled: false } };
  await publish(claude);
  await expect(another).toContainText(preferred.name);
  await expect(another).not.toContainText('0% 남음');
  const claudeRow = rows.filter({ hasText: preferred.name });
  await expect(claudeRow.locator('.table-weekly')).toHaveText('사용량 조회 꺼짐');
  await publish({ ...claude, settings: { ...claude.settings, claudeUsageEnabled: true } });
  await expect(another).toContainText('주간 0% 남음');
  await expect(claudeRow.locator('.table-fable')).toHaveText('미제공');
  await expect(rows.filter({ hasText: first.name }).locator('.table-fable')).toHaveText('해당 없음');
  const duplicates = [first, preferred].map(account => ({ ...account, name: 'Shared', directory: join(state.home, `.${account.provider}-${account.name}`) }));
  await publish({ ...recent, accounts: duplicates });
  await expect(another.locator('.launch-folder')).toContainText(preferred.name);
  await expect(another).toHaveAccessibleName(/Second/);
  // A refresh can replace the suggestion between keydown and keyup, or while its dialog is open.
  const unavailable = { ...recent, accounts: [first, { ...preferred, subscription: false }, third] };
  const overview = page.locator('.work-overview');
  await another.focus();
  await page.keyboard.down('Space');
  await publish(unavailable);
  await expect(another).toContainText(first.name);
  await page.keyboard.up('Space');
  await expect(overview).toBeFocused();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await publish(recent);
  await expect(another).toContainText(preferred.name);
  await another.press('Enter');
  const draft = page.locator('.launch-form select');
  await expect(draft).toHaveValue(preferred.id);
  await publish(unavailable);
  await expect(page.locator('dialog button[type=submit]')).toBeDisabled();
  await expect(draft).toHaveValue(preferred.id);
  await page.keyboard.press('Escape');
  await expect(overview).toBeFocused();
  const rowStart = button(rows.first(), '새 작업');
  await expect(rowStart).toHaveAccessibleDescription(/First/);
  await rowStart.focus();
  await publish({ ...state, refreshingAccountIds: [first.id] });
  await expect(rows.first().locator('.table-account')).toBeFocused();
  await publish();
  await expect(another).toHaveCount(0);
  const current = { ...previousWork, accountId: first.id, state: 'idle' };
  const twin = { ...current, id: randomUUID(), startedAt: current.startedAt + 1 };
  await publish({ ...state, sessions: [current, twin] });
  const picker = page.locator('.work-others select');
  await expect(picker.locator('option')).toHaveCount(3);
  const choices = await picker.locator('option').allTextContents();
  assert.notEqual(choices[1], choices[2]);
  await picker.selectOption(current.id);
  const target = page.locator(`#terminal-task-${current.id}`);
  await expect(target).toBeVisible();
  await page.keyboard.press('Meta+1');
  const resume = page.locator('.work-open');
  await expect(resume).toContainText(current.id.slice(-8));
  await resume.focus();
  await publish({ ...state, sessions: [{ ...current, state: 'stopped' }, twin] });
  await expect(resume).toContainText('종료됨');
  await page.keyboard.press('Enter');
  await expect(target).toBeVisible();
  await page.keyboard.press('Meta+1');
  await publish();
  await page.keyboard.press('Meta+2');
  const refresh = button(page.locator('.account-list'), 'First 사용량 새로고침');
  const search = label(page.locator('.page[data-page=accounts] > .filter-bar'), '계정 검색');
  for (const result of ['fresh', 'same', 'moved', 'empty']) {
    await hold('account.refresh');
    await refresh.press('Enter');
    await expect(refresh).toBeDisabled();
    await expect(refresh).toBeFocused();
    await page.keyboard.press('Enter');
    if (result === 'moved') await search.focus();
    if (result !== 'same') first.usage.updatedAt = Date.now();
    if (result === 'empty') first.usage.windows = [];
    await publish();
    assert.deepEqual(await reply(), { type: 'account.refresh', id: first.id });
    await expect(refresh).toBeEnabled();
    await expect(result === 'moved' ? search : refresh).toBeFocused();
    if (result === 'fresh') await expect(refresh).toHaveAccessibleDescription('사용량 확인 · First');
    else if (result === 'empty') {
      await expect(refresh).toHaveAccessibleDescription('조회 완료 · 현재 사용량 미확인 · First');
      await expect(refresh).not.toHaveAttribute('data-checked', 'true');
    } else await expect(refresh).not.toHaveAccessibleDescription('사용량 확인 · First');
  }
  await page.locator('nav').getByRole('button', { name: /^작업 세션/ }).click();
  const newSession = button(page.locator('header'), '새 세션');
  await expectDraft(newSession, preferred);
  await label(page, '작업 세션 검색').fill('');
  await expectDraft(button(page.locator('.quiet-empty'), '새 작업 시작'), preferred);
  const failed = { ...previousWork, accountId: first.id, state: 'error', error: 'Missing original' };
  const latest = join(state.home, 'unrelated');
  state.recentProjects = [{ cwd: latest, lastUsedAt: Date.now() }];
  await publish({ ...state, sessions: [failed] });
  await page.locator('.session-item').click();
  await button(page, '새 세션 시작').click();
  await expect(page.locator('.launch-form select')).toHaveValue(first.id);
  await expect(page.locator('#launch-cwd')).toHaveValue(failed.cwd);
  await page.keyboard.press('Escape');
  await newSession.click();
  await expect(page.locator('.launch-form select')).toHaveValue(preferred.id);
  await expect(page.locator('#launch-cwd')).toHaveValue(latest);
  await page.keyboard.press('Escape');
  preferred.auth = 'signed-out';
  await publish();
  await expectDraft(newSession, first);
  first.auth = 'signed-out';
  await publish();
  await expect(newSession).toBeDisabled();
  await expect(button(page.locator('.quiet-empty'), '새 작업 시작')).toHaveCount(0);
  await publish({ ...state, accounts: [], active: {} });
  await expect(page.locator('.session-list .quiet-empty')).toContainText('계정을 먼저 추가하세요.');
  await expect(newSession).toBeDisabled();
  await button(page.locator('.quiet-empty'), '계정으로 이동').click();
  await expect(page.locator('.page')).toHaveAttribute('data-page', 'accounts');
  await page.keyboard.press('Meta+1');
  assert.ok(!commands.slice(start).some(type => ['terminal.select', 'session.start', 'account.refresh'].includes(type)));
}

async function magnifiedTopbar(page, state) {
  const { publish } = rendererActions(page, state);
  const viewport = page.viewportSize(), zoom = await page.evaluate(() => document.documentElement.style.zoom);
  const top = page.locator('.topbar'), controls = top.getByRole('button');
  const activeRouting = { ...state.terminalIntegration, installed: true, routing: 'managed' };
  await publish({ ...state, settings: { ...state.settings, language: 'en' },
    terminalIntegration: activeRouting,
    updates: { ...state.updates, enabled: false } });
  await page.setViewportSize({ width: 490, height: 350 });
  await expect(controls).toHaveCount(4);
  await expect(controls.first()).toHaveAccessibleName('Quick jump');
  await page.keyboard.press('Meta+1');
  const actions = page.locator('[data-page=overview] .page-heading .heading-actions > button');
  await expect(actions).toHaveCount(3);
  for (const row of [controls, actions]) {
    assert.ok(await row.evaluateAll(buttons => {
      const boxes = buttons.map(button => button.getBoundingClientRect());
      return Math.max(...boxes.map(box => box.top)) < Math.min(...boxes.map(box => box.bottom)) &&
        boxes.every(box => box.left >= 0 && box.right <= innerWidth && box.height >= 32);
    }));
  }
  await publish({ ...state, settings: { ...state.settings, language: 'en' },
    terminalIntegration: activeRouting,
    updates: { ...state.updates, enabled: true, unavailableReason: null, status: 'available', version: '1.0.0' } });
  await expect(controls).toHaveCount(5);
  await controls.first().focus();
  for (let index = 0; index < 5; index++) {
    if (index) await page.keyboard.press('Tab');
    await expect(controls.nth(index)).toBeFocused();
    await expect(controls.nth(index)).toBeInViewport({ ratio: 1 });
  }
  await page.setViewportSize({ width: 980, height: 700 });
  await page.evaluate(() => { document.documentElement.style.zoom = '2'; });
  await page.keyboard.press('Enter');
  await expect(top.locator('.notification-panel')).toBeInViewport({ ratio: 1 });
  await page.keyboard.press('Escape');
  await expect(top.locator('.notification-trigger')).toBeFocused();
  await page.evaluate(zoom => { document.documentElement.style.zoom = zoom; }, zoom);
  await page.setViewportSize(viewport);
}

async function noticeActions(page, state) {
  const { publish, hold, reply } = rendererActions(page, state);
  const [codex] = state.accounts;
  const claude = { ...codex, provider: 'claude', id: randomUUID(), directory: join(state.home, '.claude-notice') };
  state.accounts.push(claude);
  state.activities = [claude, codex, { id: randomUUID(), provider: 'codex' }].map(owner => ({
    id: randomUUID(), at: Date.now(), accountId: owner.id, provider: owner.provider, level: 'error', title: 'Probe',
  }));
  state.notifications = [claude, codex].map(owner => ({
    id: randomUUID(), at: Date.now(), accountId: owner.id, kind: 'auth', message: 'Probe', read: false, dismissed: false,
  }));
  await magnifiedTopbar(page, state);
  await publish();
  await page.keyboard.press('Meta+7');
  const service = label(page, '활동 서비스'), account = label(page, '활동 계정');
  await account.selectOption(claude.id);
  await service.selectOption('codex');
  await expect(account).toHaveValue('all');
  await expect(account.locator('option')).toHaveCount(3);
  const rows = page.getByRole('region', { name: '활동 기록', exact: true }).locator('.activity-row.full');
  await expect(rows).toHaveCount(2);
  const action = rows.locator('button');
  await expect(action).toHaveAccessibleName(/계정 상세 열기.*Codex/);
  await action.focus();
  const event = state.activities[1];
  event.title = 'Probe 2'; event.at -= 60_000;
  await publish();
  await expect(rows.first().locator('strong')).toHaveText(event.title);
  await expect(rows.first().locator('time')).toHaveAttribute('datetime', new Date(event.at).toISOString());
  await expect(action).toBeFocused();
  event.accountId = state.activities[2].accountId;
  await publish();
  await expect(action).toHaveCount(0);
  event.accountId = codex.id;
  await publish();
  await action.press('Enter');
  const detailCode = page.getByRole('dialog').locator('.detail-evidence code');
  await expect(detailCode).toHaveText(`~/${basename(codex.directory)}`);
  await expect(detailCode).toHaveAttribute('title', codex.directory);
  await page.keyboard.press('Escape');
  await expect(action).toBeFocused();
  await page.keyboard.press('Meta+8');
  const bell = page.locator('.notification-trigger');
  await bell.press('Enter');
  const check = page.locator('.notification-item-actions button');
  await expect(check.first()).toHaveAccessibleName(/계정 확인.*Claude Code/);
  await expect(check.last()).toHaveAccessibleName(/계정 확인.*Codex/);
  const erase = page.locator('.notification-item-heading button');
  const remaining = { ...state, notifications: state.notifications.slice(1) };
  await hold('notifications.dismiss');
  await check.first().focus();
  await page.keyboard.down('Space');
  await page.keyboard.press('Tab');
  await expect(erase.last()).toBeFocused();
  await page.keyboard.down('Space');
  await page.keyboard.up('Space');
  assert.equal(await page.evaluate(() => !!window.replyToAction), false);
  await erase.first().click();
  await publish(remaining);
  assert.deepEqual((await reply(remaining)).ids, [state.notifications[0].id]);
  await expect(erase).toHaveCount(1);
  await expect(erase).toBeEnabled();
  await hold('notifications.dismiss');
  await erase.hover();
  await page.mouse.down({ clickCount: 2 });
  await page.mouse.up({ clickCount: 2 });
  assert.equal(await page.evaluate(() => !!window.replyToAction), false);
  await expect(page.locator('.notification-item-heading strong')).toBeFocused();
  await erase.press('Enter');
  assert.deepEqual((await reply(remaining)).ids, [state.notifications[1].id]);

  const bulk = page.locator('.notification-actions'), clear = button(bulk, '전체 삭제'), read = button(bulk, '모두 읽음');
  await hold('notifications.dismiss');
  await expect(clear).toBeEnabled();
  await clear.hover();
  await page.mouse.down();
  await publish({ ...state, notifications: [] });
  await expect(clear).toBeDisabled();
  await publish({ ...state, notifications: [state.notifications[0]] });
  await expect(clear).toBeEnabled();
  await page.mouse.up();
  assert.equal(await page.evaluate(() => !!window.replyToAction), false);
  await clear.click();
  assert.deepEqual((await reply()).ids, [state.notifications[0].id]);
  await hold('notifications.read');
  await expect(read).toBeEnabled();
  await read.focus();
  await page.keyboard.down('Space');
  await publish();
  await expect(check).toHaveCount(2);
  await page.keyboard.up('Space');
  assert.deepEqual((await reply()).ids, [state.notifications[0].id]);
  await expect(check.first()).toBeEnabled();
  await hold('notifications.read');
  await check.first().press('Enter');
  const [removed] = state.notifications.splice(0, 1);
  state.accounts.pop();
  codex.name = 'Renamed Codex';
  await publish();
  await expect(check).toHaveCount(1);
  assert.deepEqual((await reply()).ids, [removed.id]);
  await expect(page.locator('.notification-panel [role=alert]')).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(button(page, '알림 목록 닫기')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(bell).toBeFocused();
  await page.keyboard.press('Meta+7');
  await expect(service).toHaveValue('codex');
  await expect(action).toHaveCount(1);
  await expect(action).toHaveAccessibleName('계정 상세 열기 · ' + codex.name);
  await action.press('Enter');
  await expect(page.getByRole('dialog')).toHaveAccessibleName(codex.name);
  await page.keyboard.press('Escape');
  await expect(action).toBeFocused();

  const added = Array.from({ length: 48 }, (_, i) => ({
    ...codex, id: randomUUID(), name: 'Notice ' + i, directory: codex.directory + '-' + i,
  }));
  const large = { ...state, accounts: [codex, ...added], notifications: [...state.notifications, ...added.map(owner => ({
    ...state.notifications[0], id: randomUUID(), accountId: owner.id,
  }))] };
  await publish(large);
  await bell.press('Enter');
  const list = page.locator('.notification-list'), more = list.locator(':scope > button');
  const headings = list.locator('article strong');
  await more.press('Enter');
  await expect(headings.nth(24)).toBeFocused();
  await expect(headings.nth(24)).toBeInViewport({ ratio: 1 });
  await page.keyboard.press('Tab');
  await expect(list.locator('article').nth(24).getByRole('button').first()).toBeFocused();
  await more.press('Enter');
  await expect(headings.nth(48)).toBeFocused();
  await check.last().focus();
  await publish({ ...large, notifications: large.notifications.slice(0, -1) });
  await expect(headings).toHaveCount(48);
  await expect(headings.last()).toBeFocused();
  await publish({ ...large, notifications: [] });
  await expect(button(page, '알림 목록 닫기')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(bell).toBeFocused();

  await publish({ ...state, notifications: [{ ...state.notifications[0], read: true }] });
  await bell.press('Enter');
  await check.click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toHaveAccessibleName(codex.name);
  await expect(button(dialog, '닫기')).toBeFocused();
  await page.mouse.move(4, 4);
  await page.mouse.down({ clickCount: 2 });
  await page.mouse.up({ clickCount: 2 });
  await expect(dialog).toBeVisible();
  await expect(button(dialog, '닫기')).toBeFocused();
  await page.mouse.click(4, 4);
  await expect(dialog).toHaveCount(0);
  await expect(bell).toBeFocused();
  await publish();
}

async function settingsReadback(page, state) {
  const { publish, hold, reply } = rendererActions(page, state);
  const mode = label(page, '터미널 화면 읽기'), form = page.locator('form').filter({ has: mode });
  const save = button(form, '설정 저장');
  state.settings.terminalScreenReaderMode = 'auto';
  await publish();
  await page.keyboard.press('Meta+8');
  await mode.selectOption('on');
  const owner = state.accounts[0], links = state.skillLinks;
  const login = form.getByRole('checkbox', { name: /^Mac 로그인 시 실행/ });
  state.skillLinks = [{ accountId: owner.id, status: 'conflict', error: 'Checking shared skills' }];
  state.settings.launchAtLogin = !state.settings.launchAtLogin;
  await publish();
  await expect(form.getByText(owner.name + ': Checking shared skills', { exact: true })).toBeVisible();
  await expect(login).toBeChecked({ checked: state.settings.launchAtLogin });
  await expect(mode).toHaveValue('on');
  await expect(save).toBeEnabled();
  state.skillLinks = links;
  state.settings.launchAtLogin = !state.settings.launchAtLogin;
  await page.keyboard.press('Meta+1');
  await expect(mode).toBeHidden();
  state.settings.terminalScreenReaderMode = 'off';
  await publish();
  await page.keyboard.press('Meta+8');
  await expect(mode).toHaveValue('on');
  await expect(save).toBeDisabled();
  await button(form, '편집 취소').click();
  await expect(mode).toHaveValue('off');
  await mode.selectOption('on');
  await hold('settings.update');
  await save.click();
  await expect(mode).toBeDisabled();
  await page.keyboard.press('Meta+1');
  await expect(page.locator('.page-heading h1')).toBeFocused();
  state.settings.terminalScreenReaderMode = 'on';
  await publish();
  assert.deepEqual(await reply(), { type: 'settings.update', settings: { terminalScreenReaderMode: 'on' }, expected: { terminalScreenReaderMode: 'off' } });
  await expect(page.locator('nav [aria-current=page]')).toHaveText('대시보드');
  await expect(page.locator('.page-heading h1')).toBeFocused();
  await page.keyboard.press('Meta+8');
  await expect(mode).toHaveValue('on');
  await expect(mode).toBeEnabled();
  await expect(save).toBeDisabled();

  const devices = page.locator('.device-settings');
  const viewers = [1, 2].map(i => ({ id: randomUUID(), name: 'Viewer ' + i, createdAt: Date.now() }));
  const peers = [1, 2].map(i => ({ id: randomUUID(), name: 'Peer ' + i, address: '100.64.0.' + i, port: 48171 }));
  await publish({ ...state, devices: { ...state.devices, enabled: true, viewers, peers } });
  const opened = await devices.evaluate(panel => panel.open);
  if (!opened) await devices.locator('summary').press('Enter');
  for (const [items, type] of [[viewers, 'devices.revoke'], [peers, 'devices.remove']]) {
    const [first, next] = items.map(item => button(devices, item.name + ' 연결 해제'));
    await expect(first).toBeEnabled();
    await hold(type);
    await first.focus();
    await page.keyboard.down('Space');
    await page.keyboard.press('Tab');
    await expect(next).toBeFocused();
    await page.keyboard.down('Space');
    await page.keyboard.up('Space');
    assert.equal(await page.evaluate(() => !!window.replyToAction), false);
    await next.hover();
    await page.mouse.down({ clickCount: 2 });
    await page.mouse.up({ clickCount: 2 });
    assert.equal(await page.evaluate(() => !!window.replyToAction), false);
    await next.press('Enter');
    assert.deepEqual(await reply(), { type, id: items[1].id });
  }
  await pairingReadback(page, { ...state, devices: { ...state.devices, enabled: true, listening: true, viewers, peers } });
  if (!opened) await devices.locator('summary').press('Enter');
  await publish();
}

async function pairingReadback(page, state) {
  const size = page.viewportSize(), devices = page.locator('.device-settings');
  await page.setViewportSize({ width: 490, height: 350 });
  const { publish, hold, reply } = rendererActions(page, state);
  await publish();
  const address = '100.64.1.3', ip = label(devices, '상대 기기 Tailscale IP'), port = label(devices, '상대 기기 포트');
  const code = label(devices, '상대 기기 연결 코드'), join = button(devices, '기기 연결');
  const jump = button(devices, '이전 연결로 이동'), again = button(devices, '기기 연결 다시 확인');
  const cancel = button(devices, '연결 대기 취소'), stay = button(devices, '계속 대기');
  const title = devices.getByRole('heading', { name: '이전 기기 연결의 결과를 확인하세요.' });
  const rejected = async pendingPair => {
    await hold('devices.add');
    await join.press('Enter');
    await page.waitForFunction(() => !!window.replyToAction);
    await hold('snapshot');
    const command = await page.evaluate(() => window.replyToAction(null, {
      code: 'failed', retryable: true, message: '기기 연결 결과를 확인할 수 없습니다.',
    }));
    assert.equal(command.address, address);
    assert.equal(command.port, 49313);
    await page.waitForFunction(() => !!window.replyToAction);
    state.devices.pendingPair = pendingPair;
    await reply();
    await expect(pendingPair ? cancel : join).toBeEnabled();
  };
  await ip.fill(address);
  await port.fill('49313');
  await code.fill('invalid');
  await rejected(undefined);
  await expect(code).toHaveValue('invalid');
  const name = label(devices, '이 기기 이름');
  await name.focus();
  state.devices.pendingPair = { attempt: randomUUID(), address, port: 49313, requiresPairing: false, expiresAt: null };
  await publish();
  await expect(code).toHaveValue('');
  await expect(name).toBeFocused();
  await cancel.press('Enter');
  await expect(stay).toBeFocused();
  state.devices.pendingPair.attempt = randomUUID();
  await publish();
  await expect(stay).toHaveCount(0);
  delete state.devices.pendingPair;
  await publish();
  await expect(code).toBeEnabled();
  for (const requiresPairing of [false, true]) {
    const attempt = randomUUID();
    await ip.fill(address);
    await code.fill('fixture');
    await rejected({ attempt, requiresPairing, address, port: 49313, expiresAt: null });
    for (const control of [ip, port, code, join]) await expect(control).toBeDisabled();
    await expect(code).toHaveValue('');
    await expect(jump).toBeInViewport({ ratio: 1 });
    await jump.press('Enter');
    await expect(title).toBeFocused();
    await expect(title).toBeInViewport({ ratio: 1 });
    await page.keyboard.press('Tab');
    if (!requiresPairing) {
      await expect(again).toBeFocused();
      await page.keyboard.press('Tab');
    } else await expect(again).toHaveCount(0);
    await expect(cancel).toBeFocused();
    await cancel.press('Enter');
    await expect(stay).toBeFocused();
    await expect(stay).toBeInViewport({ ratio: 1 });
    if (requiresPairing) {
      await hold('devices.cancelPair');
      await button(devices, '이 기기에서 대기 취소').press('Enter');
    } else {
      await stay.press('Enter');
      await expect(cancel).toBeFocused();
      await hold('devices.resumePair');
      await again.press('Enter');
    }
    await page.waitForFunction(() => !!window.replyToAction);
    delete state.devices.pendingPair;
    await publish();
    assert.deepEqual(await reply(), requiresPairing ? { type: 'devices.cancelPair', attempt } : { type: 'devices.resumePair' });
    await expect(join).toBeEnabled();
    await expect(ip).toHaveValue(requiresPairing ? address : '');
    await expect(port).toHaveValue('49313');
    await expect(code).toHaveValue('');
    await expect(jump).toHaveCount(0);
  }
  await page.setViewportSize(size);
}

async function usageReadback(page, state) {
  const { publish } = rendererActions(page, state);
  const analytics = label(page, '사용량과 비용 분석');
  const showing = async work => {
    await expect(label(analytics, '표시된 조회 조건')).toContainText(work.id.slice(0, 8), wait);
    await expect(button(analytics, 'CSV 저장')).toBeEnabled(wait);
    await expect(button(analytics, '지금 수집')).toBeEnabled(wait);
  };
  const previous = state.sessions.find(session => session.kind === 'work');
  const current = { ...previous, id: randomUUID(), name: 'Current project', state: 'busy' };
  const switching = { ...current, id: randomUUID(), name: 'Switch in progress', state: 'switching' };
  state.sessions = [current, switching];
  await publish();
  await page.keyboard.press('Meta+4');
  const options = label(page, '분석 대화');
  await expect(options).toHaveValue(previous.id);
  await expect(options.locator('option:checked')).toHaveText('이전 대화 ' + previous.id.slice(0, 8));
  await expect(button(page, current.name)).toBeVisible();
  await expect(button(page, switching.name)).toHaveCount(0);
  await expect(options.locator('option')).toHaveCount(4);
  state.sessions.push({ ...previous, name: 'Renamed conversation' });
  await publish();
  await expect(options.locator('option:checked')).toHaveText('Renamed conversation');
  await showing(previous);
  await button(page, current.name).click();
  await expect(options).toHaveValue(current.id);
  await showing(current);
  const earlier = { ...previous, id: randomUUID(), name: 'Migration', cwd: state.home + '/Amber', archivedAt: Date.now() };
  const later = { ...earlier, id: randomUUID(), cwd: state.home + '/Topaz' };
  state.sessions.push(earlier, later);
  await publish();
  for (const item of [earlier, later]) {
    const option = options.locator(`option[value="${item.id}"]`);
    await expect(option).toContainText(item.cwd.split('/').at(-1));
    await expect(option).toContainText(item.id.slice(0, 8));
  }
  await options.focus();
  state.sessions.push(...Array.from({ length: 24 }, (_, i) => ({ ...earlier, id: randomUUID(), name: 'Draft ' + i })));
  await publish();
  const open = page.getByRole('button', { name: /^분석 대화 · / });
  const picker = page.getByRole('dialog', { name: '분석 대화' }), search = label(picker, '대화 검색');
  const results = picker.locator('.analytics-work-results button');
  await expect(open).toBeFocused();
  await open.press('Enter');
  await expect(search).toBeFocused();
  await expect(label(picker, '대화 페이지')).toHaveValue('1');
  await button(picker, '이전 검색 결과').click();
  await expect(results).toHaveCount(24);
  await search.fill('ＭＩＧＲＡＴＩＯＮ');
  await expect(results).toHaveCount(2);
  const reader = state.accounts.find(item => item.id === earlier.accountId);
  const cached = { ...state, sessionCache: { id: randomUUID(), size: state.sessions.length, omitted: false },
    accounts: state.accounts.map(item => item === reader ? { ...item, name: 'Atlas reference' } : item) };
  const reuse = name => publish({ ...cached, sessions: [], sessionCache: { ...cached.sessionCache, omitted: true },
    accounts: state.accounts.map(item => item === reader ? { ...item, name } : item) });
  await publish(cached);
  await search.fill('Migration Amber Atlas reference');
  await expect(results).toHaveCount(1);
  await reuse('Renamed reader');
  await expect(results).toHaveCount(0);
  await search.fill('Migration Amber Renamed reader');
  await expect(results).toContainText('Renamed reader');
  await reuse(reader.name);
  await expect(results).toHaveCount(0);
  await search.fill('Migration');
  await expect(results).toHaveCount(2);
  await search.press('ArrowDown');
  await expect(results.first()).toBeFocused();
  state.sessions = state.sessions.filter(item => item !== later);
  await publish();
  await expect(search).toBeFocused();
  await search.press('Enter');
  await expect(results).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(open).toBeFocused();
  await expect(open).toContainText(current.name);
  await open.press('Enter');
  await search.fill('Migration Amber');
  await search.press('Enter');
  await expect(open).toBeFocused();
  await expect(open).toContainText(earlier.id.slice(0, 8));
  await showing(earlier);
  state.sessions = state.sessions.filter(item => item !== earlier);
  await publish();
  await expect(open).toContainText('이전 대화 ' + earlier.id.slice(0, 8));
  await button(page, current.name).click();
  await showing(current);
}

async function unavailableWorkspace(page, state) {
  const { publish, hold, reply } = rendererActions(page, state);
  state.cliSeparation = { status: 'unavailable', portableRoots: [], linkedAccounts: 0, error: 'Probe' };
  await publish();
  await page.keyboard.press('Meta+1');
  const recovery = page.getByRole('alert').filter({ hasText: 'shared-workspace.json' });
  await expect(button(recovery, '상태 폴더 열기')).toBeVisible();
  await button(recovery, '앱 다시 시작').press('Enter');
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await button(page.locator('header'), '터미널 연동').click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('alert').filter({ hasText: 'shared-workspace.json' })).toBeVisible();
  await expect(button(dialog, '분리할 데이터 확인')).toHaveCount(0);
  await expect(button(dialog, '기본 CLI로 돌아가기')).toBeEnabled();
  state.cliSeparation.status = 'detaching';
  await publish();
  await expect(button(dialog, '분리할 데이터 확인')).toBeVisible();

  state.cliSeparation = { status: 'connected', portableRoots: [], linkedAccounts: 1 };
  state.skillLinks = [{ accountId: state.accounts[0].id, status: 'shared' }];
  await publish();
  const openTerminal = button(page.locator('header'), '터미널 연동');
  const reopen = async () => {
    await page.keyboard.press('Escape');
    await expect(openTerminal).toBeFocused();
    await openTerminal.press('Enter');
    await expect(button(dialog, '닫기')).toBeFocused();
  };
  const openSeparation = async () => {
    const summary = dialog.locator('summary', { hasText: '완전 분리·삭제 준비' });
    if (await summary.count() && !(await summary.evaluate(node => node.closest('details')?.open))) await summary.click();
  };
  const inspectFiles = button(dialog, '복구 파일 검사');
  const reviewData = button(dialog, '분리할 데이터 확인');
  const shell = label(dialog, '연동할 셸');
  for (const [type, action, progress] of [
    ['terminal.install', '터미널 연동 켜기', '셸 연동을 설치하고 있습니다.'],
    ['terminal.uninstall', '셸 연동만 제거', '셸 연동을 제거하고 있습니다.'],
  ]) {
    await publish({ ...state, terminalIntegration: { ...state.terminalIntegration, installed: type === 'terminal.uninstall', shells: [] } });
    await openSeparation();
    await hold(type);
    await button(dialog, action).press('Enter');
    await page.waitForFunction(() => !!window.replyToAction);
    await expect(inspectFiles).toBeDisabled();
    await expect(reviewData).toBeDisabled();
    const status = dialog.getByRole('status').filter({ hasText: progress });
    await expect(status).toBeVisible();
    await expect(dialog.locator('h3:focus')).toHaveCount(1);
    await reopen();
    await expect(status).toBeVisible();
    await expect(button(dialog, action)).toBeDisabled();
    await shell.focus();
    const installing = type === 'terminal.install', selected = await shell.inputValue();
    const applied = { ...state, terminalIntegration: { ...state.terminalIntegration,
      installed: installing, registered: installing, shells: installing ? [selected] : [] } };
    assert.equal((await reply(applied)).type, type);
    await expect(inspectFiles).toBeEnabled();
    await expect(status).toHaveCount(0);
    await publish(applied);
    const complete = dialog.getByRole('status').filter({ hasText: installing ? '셸 설정 파일을 설치했습니다.' : '셸 연동을 제거했습니다.' });
    await expect(complete).toBeVisible();
    await publish({ ...state, terminalIntegration: { ...applied.terminalIntegration, checking: true, installed: false, shells: [] } });
    await expect(complete).toHaveCount(0);
    await publish(applied);
    await expect(complete).toBeVisible();
    await publish({ ...state, terminalIntegration: { ...applied.terminalIntegration, registered: true,
      installed: false, shells: [selected], error: 'Fixture launcher changed' } });
    await expect(complete).toHaveCount(0);
    await expect(dialog.getByRole('alert')).toHaveText('Fixture launcher changed');
    await expect(dialog).toContainText('설정 파일만 확인된 셸: ' + selected);
    await expect(button(dialog, '현재 터미널 설정 명령 복사')).toBeDisabled();
    await publish(applied);
    await expect(dialog.getByRole('alert')).toHaveCount(0);
    await expect(complete).toHaveCount(0);
    await expect(shell).toBeFocused();
  }
  for (const [type, action] of [
    ['terminal.native', '기본 CLI로 돌아가기'], ['terminal.nativeQuit', '기본 CLI로 돌리고 종료'],
  ]) {
    await hold(type);
    await button(dialog, action).press('Enter');
    await page.waitForFunction(() => !!window.replyToAction);
    await expect(dialog.getByRole('heading', { name: '기본 CLI로 돌아가기' })).toBeFocused();
    await reopen();
    await expect(button(dialog, '기본 CLI로 돌아가기')).toBeDisabled();
    await expect(button(dialog, '기본 CLI로 돌리고 종료')).toBeDisabled();
    assert.equal((await reply(type === 'terminal.nativeQuit' ? null : state)).type, type);
    await expect(button(dialog, action)).toBeEnabled();
    await expect(button(dialog, '닫기')).toBeFocused();
  }
  await publish();
  const required = { ...state, terminalIntegration: { ...state.terminalIntegration, recoveryRequired: true } };
  const pending = { ...state, terminalIntegration: { ...state.terminalIntegration, checking: true } };
  const transaction = { id: randomUUID(), phase: 'conflict', recoverable: true, choices: ['keep-current'], files: [] };
  await hold('terminal.recovery.inspect');
  await publish(required);
  await page.waitForFunction(() => !!window.replyToAction);
  await reopen();
  await expect(dialog.getByRole('status').filter({ hasText: '복구 파일을 확인하고 있습니다.' })).toBeVisible();
  await expect(reviewData).toBeDisabled();
  const manual = { ...transaction, recoverable: false, choices: [], error: 'Fixture settings unreadable' };
  assert.deepEqual(await reply({ revision: 'a'.repeat(64), transactions: [manual] }), { type: 'terminal.recovery.inspect' });
  const panel = dialog.locator('.terminal-recovery');
  await expect(panel).toContainText('보존 파일을 직접 확인하세요');
  await expect(panel).not.toContainText('아래에서 계속 사용할 설정을 선택하세요.');
  await expect(panel).not.toContainText('지금 설정으로 계속 쓰려면');
  await expect(button(panel, '현재 파일 유지')).toHaveCount(0);
  await expect(button(panel, '보존 원본으로 복구')).toHaveCount(0);
  await panel.locator('summary').click();
  await expect(panel.getByText(manual.error)).toBeVisible();
  await hold('terminal.recovery.inspect');
  await inspectFiles.press('Enter');
  await page.waitForFunction(() => !!window.replyToAction);
  assert.deepEqual(await reply({ revision: 'b'.repeat(64), transactions: [transaction] }), { type: 'terminal.recovery.inspect' });
  await expect(panel).not.toContainText('‘보존 원본으로 복구’를 선택하세요.');
  await button(dialog, '현재 파일 유지').press('Enter');
  const confirmation = dialog.getByRole('group', { name: '복구 선택 확인' });
  const resolve = button(confirmation, '선택한 복구 실행');
  await expect(resolve).toBeEnabled();
  await resolve.focus();
  await publish(pending);
  await expect(dialog.getByText('셸 설정 파일을 확인하고 있습니다.')).toBeVisible();
  await expect(resolve).toBeVisible();
  await expect(resolve).toBeDisabled();
  await expect(confirmation).toBeFocused();
  await publish(required);
  await expect(resolve).toBeEnabled();
  await publish(pending);
  await publish();
  await expect(confirmation).toHaveCount(0);
  await expect(button(dialog, '현재 파일 유지')).toHaveCount(0);
  await expect(dialog.getByRole('alert').filter({ hasText: '선택한 기록은 더 이상 복구 목록에 없습니다.' })).toBeVisible();
  const checking = { ...state, skillLinks: [{ accountId: state.accounts[0].id, status: 'conflict', checking: true }] };
  const review = dialog.getByRole('group', { name: '완전 분리 확인' });
  const apply = button(review, '보존하고 완전 분리');
  const result = { ...state.cliSeparation, revision: 'a'.repeat(64) };
  const inspect = async () => {
    await openSeparation();
    await hold('separation.inspect');
    await button(dialog, '분리할 데이터 확인').click();
  };
  await inspect();
  await expect(inspectFiles).toBeDisabled();
  await expect(dialog.getByRole('status').filter({ hasText: '분리할 데이터를 확인하고 있습니다.' })).toBeVisible();
  await publish(checking);
  assert.deepEqual(await reply(result), { type: 'separation.inspect' });
  await expect(apply).toBeDisabled();
  await publish();
  await expect(apply).toBeEnabled();
  await apply.focus();
  await publish({ ...state, terminalIntegration: { ...state.terminalIntegration, checking: true } });
  await expect(apply).toBeDisabled();
  await expect(review).toBeFocused();
  await publish();
  await expect(apply).toBeEnabled();
  await apply.focus();
  await publish({ ...state, skillLinks: [{ accountId: state.accounts[0].id, status: 'local' }] });
  await expect(review).toHaveCount(0);
  await expect(dialog.getByRole('heading', { name: '완전 분리·삭제 준비' })).toBeFocused();
  await publish();
  await expect(review).toHaveCount(0);
  await inspect();
  await publish({ ...state, settings: { ...state.settings, launchAtLogin: !state.settings.launchAtLogin } });
  await expect(dialog.getByRole('alert').filter({ hasText: '분리할 데이터를 다시 확인하세요.' })).toBeVisible();
  await publish();
  assert.deepEqual(await reply(result), { type: 'separation.inspect' });
  await expect(button(dialog, '분리할 데이터 확인')).toBeEnabled();
  await expect(review).toHaveCount(0);
  await page.keyboard.press('Escape');
}

async function jumpWorkReadback(page, state) {
  const { publish } = rendererActions(page, state);
  const first = state.accounts[0], work = state.sessions.find(session => session.kind === 'work');
  work.name = 'Readback project';
  while (state.sessions.length < 128) state.sessions.push({ ...work, id: randomUUID(), archivedAt: Date.now() });
  state.sessionCache = { id: randomUUID(), size: state.sessions.length, omitted: false };
  const reuse = () => publish({ ...state, sessions: [], sessionCache: { ...state.sessionCache, omitted: true } });
  await publish();
  await button(page, '빠른 이동').click();
  const search = page.locator('.jump-dialog input'), row = page.getByRole('option');
  await search.fill(work.name);
  await expect(row).toContainText(first.name);
  first.name = 'New / name';
  await reuse();
  await expect(row).toContainText(first.name);
  state.accounts.push({ ...first, id: randomUUID(), directory: join(state.home, '.codex-other') });
  await reuse();
  await expect(row).toContainText('.codex-headless');
  first.directory = join(state.home, '.codex-renamed');
  state.settings.language = 'en';
  await reuse();
  await expect(row).toContainText('Ended');
  await search.fill('Readback .codex-renamed');
  await expect(row).toContainText(work.name);
  state.accounts.pop();
  await reuse();
  await expect(row).toHaveCount(0);
  await search.fill(work.name);
  work.state = 'busy';
  const baseId = state.sessionCache.id;
  state.sessionCache.id = randomUUID();
  await publish({ ...state, sessions: [work], sessionCache: { ...state.sessionCache, omitted: true,
    change: { baseId, id: work.id, index: state.sessions.indexOf(work) } } });
  await expect(row).toContainText('Working');
  await page.keyboard.press('Escape');
}

async function jumpFocusReadback(page, state) {
  const { publish } = rendererActions(page, state);
  const first = state.accounts[0], other = { ...first, id: randomUUID(), name: 'Backup', directory: join(state.home, '.codex-backup') };
  state.accounts.push(other);
  state.active = { codex: first.id };
  const projects = Array.from({ length: 12 }, (_, i) => ({ cwd: join(state.home, 'Project ' + i), lastUsedAt: Date.now() - i }));
  state.recentProjects = projects;
  await publish();
  await button(page, '빠른 이동').click();
  const dialog = page.locator('.jump-dialog'), search = dialog.getByRole('combobox'), selected = dialog.getByRole('option', { selected: true });
  await search.fill('최근 프로젝트');
  await search.press('PageDown');
  await expect(selected).toContainText('Project 8');
  state.recentProjects = projects.slice(1);
  await publish();
  await expect(selected).toHaveAttribute('aria-posinset', '8');
  const size = page.viewportSize();
  await expect(selected).toBeInViewport({ ratio: 1 });
  await page.setViewportSize({ width: 490, height: 320 });
  await expect(search).toBeFocused();
  await expect(search).toBeInViewport({ ratio: 1 });
  await expect(selected).toContainText('Project 8');
  await expect(selected).toBeInViewport({ ratio: 1 });
  await expect(button(page, '다음 검색 결과')).toBeInViewport({ ratio: 1 });
  await page.setViewportSize(size);
  state.recentProjects = projects.filter((_, i) => i !== 8);
  await publish();
  await expect(selected).toHaveCount(0);
  state.recentProjects = projects;
  await publish();
  await expect(dialog.getByRole('option').first()).toHaveAttribute('aria-setsize', '12');
  await search.press('Enter');
  await expect(search).toBeFocused();
  await expect(selected).toHaveCount(0);
  await search.press('ArrowDown');
  await expect(selected).toContainText('Project 0');
  state.active.codex = other.id;
  await publish();
  await expect(selected).toHaveCount(0);
  state.active.codex = first.id;
  await publish();
  await expect(selected).toHaveCount(0);
  await search.press('ArrowDown');
  await button(page, '다음 검색 결과').focus();
  state.recentProjects = projects.slice(0, 8);
  await publish();
  await expect(search).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(selected).toContainText('Project 1');
  await search.fill('~/.codex-headless');
  await page.locator('.jump-footer [aria-keyshortcuts="Meta+Enter"]').focus();
  first.auth = 'signed-out';
  await publish();
  await expect(search).toBeFocused();
  await page.keyboard.press('Meta+Enter');
  await expect(search).toBeFocused();
  await page.keyboard.press('Escape');
}

async function jumpDuplicateWork(page, state) {
  const { publish } = rendererActions(page, state);
  const first = state.sessions.find(session => session.kind === 'work');
  first.name = 'Same work';
  const second = { ...first, id: randomUUID(), startedAt: first.startedAt - 3600000 };
  state.sessions.push(...Array.from({ length: 7 }, (_, i) => ({
    ...first, id: randomUUID(), cwd: join(state.home, 'Separate ' + i),
  })), second);
  await publish();
  await button(page, '빠른 이동').click();
  const dialog = page.locator('.jump-dialog'), search = dialog.getByRole('combobox');
  const options = dialog.getByRole('option'), selected = dialog.getByRole('option', { selected: true });
  const owner = state.accounts.find(account => account.id === first.accountId);
  owner.directory = join(state.home, 'Same', 'work', '.codex-headless');
  await publish();
  await search.fill('Ｓａｍｅ   WORK');
  await expect(selected.locator('strong')).toHaveText(first.name);
  await expect(options.first()).toHaveAttribute('aria-setsize', '10');
  await search.fill(first.name);
  await expect(selected).toContainText('#' + first.id.slice(-8));
  const date = () => selected.locator('small').evaluate(node => node.textContent.split(' · #')[0]);
  const previous = await date();
  await expect(options.nth(1)).not.toContainText('#');
  await search.press('PageDown');
  await expect(selected).toContainText('#' + second.id.slice(-8));
  assert.notEqual(await date(), previous);
  await search.fill('#' + second.id.slice(-8));
  await expect(options).toHaveCount(1);
  second.id = randomUUID().slice(0, -8) + first.id.slice(-8);
  await publish();
  await search.fill(first.name);
  await expect(selected).toContainText('#' + first.id);
  await search.press('PageDown');
  await expect(selected).toContainText('#' + second.id);
  await search.fill('#' + first.id.slice(-8));
  await expect(options).toHaveCount(2);
  await expect(selected).toHaveCount(0);
  await search.press('Enter');
  await expect(search).toBeFocused();
  await search.press('ArrowDown');
  await expect(selected).toContainText('#' + first.id);
  await search.press('ArrowDown');
  await expect(selected).toContainText('#' + second.id);

  const separate = state.sessions.find(row => row.name === first.name && row.cwd !== first.cwd);
  await search.fill('#' + separate.id.slice(-8));
  await expect(selected).toContainText('#' + separate.id);
  const archived = { ...first, id: randomUUID(), state: 'stopped', archivedAt: Date.now() };
  const late = '#' + archived.id.slice(-8);
  const name = 'Issue' + late;
  const marker = '#' + separate.id.slice(-8);
  state.sessions.push({ ...first, id: randomUUID(), name }, { ...first, id: randomUUID(), name: marker }, { ...first, id: randomUUID(), name: late });
  await publish();
  await search.fill(name);
  await expect(options).toHaveCount(1);
  await expect(selected.locator('strong')).toHaveText(name);
  await search.fill(marker);
  await expect(options).toHaveCount(2);
  await expect(selected).toContainText('#' + separate.id);
  await search.fill(late);
  await expect(selected.locator('strong')).toHaveText(late);
  state.sessions.push(archived);
  await publish();
  await expect(selected).toHaveCount(0);
  await search.press('Enter');
  await expect(search).toBeFocused();
  await search.press('ArrowDown');
  await expect(selected).toContainText('#' + archived.id);
  await search.fill('#' + archived.id);
  await expect(selected).toContainText('#' + archived.id);
  await expect(selected).toContainText('보관함');
  await page.keyboard.press('Escape');
}

async function jumpRecentProjects(page, state) {
  const { publish } = rendererActions(page, state);
  const first = state.accounts[0], work = state.sessions.find(session => session.kind === 'work');
  const other = { ...first, id: randomUUID(), name: 'Second', directory: join(state.home, '.codex-second') };
  state.accounts.push(other);
  state.active = { codex: first.id };
  state.recentProjects = ['north', 'south'].map(folder => ({ cwd: join(state.home, folder, 'Atlas'), lastUsedAt: Date.now() }));
  for (let i = 0; i < 8; i++) {
    state.sessions.push({ ...work, id: randomUUID(), name: 'Prior work ' + i, cwd: state.recentProjects[0].cwd });
  }
  await publish();
  await button(page, '빠른 이동').click();
  const dialog = page.locator('.jump-dialog'), search = dialog.getByRole('combobox');
  const projects = button(dialog, '최근 프로젝트'), selected = dialog.getByRole('option', { selected: true });
  const size = await selected.getAttribute('aria-setsize');
  assert.ok(Number(size) > 8);
  await projects.click();
  await expect(selected).toHaveAttribute('aria-setsize', '2');
  await search.press('ArrowDown');
  await expect(selected).toHaveAttribute('aria-posinset', '2');
  await projects.click();
  await expect(selected).toHaveAttribute('aria-posinset', '1');
  await expect(selected).toHaveAttribute('aria-setsize', size);
  await search.press('PageDown');
  await expect(selected).toHaveAttribute('aria-posinset', '9');
  await expect(selected).toHaveAttribute('aria-setsize', size);
  await search.press('Escape');
  await button(page, '빠른 이동').click();
  await projects.click();
  await search.fill('north');
  await search.fill('');
  await search.press('ArrowDown');
  await expect(selected).toContainText('south');
  await projects.click();
  await expect(selected).toContainText('south');
  await expect(selected).toHaveAttribute('aria-posinset', size);
  await search.press('Escape');
  await button(page, '빠른 이동').click();
  await projects.click();
  await search.fill('south');
  await expect(selected).toContainText('south');
  await projects.click();
  await expect(selected).toContainText('south');
  await search.press('Escape');
  await button(page, '빠른 이동').click();
  await search.fill('Atlas');
  await expect(selected).toContainText('Prior work 0');
  await expect(dialog.locator('[data-project]')).toHaveCount(0);
  await search.press('Tab');
  await expect(projects).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(search).toBeFocused();
  await expect(search).toHaveValue('Atlas');
  await expect(dialog.locator('[data-project] strong')).toHaveText(['Atlas · north · 새 작업', 'Atlas · south · 새 작업']);
  await search.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
  await expect(projects).toHaveAttribute('aria-pressed', 'true');
  await projects.click();
  await expect(search).toBeFocused();
  await expect(search).toHaveValue('Atlas');
  await expect(selected).toContainText('Prior work 0');
  await search.fill('최근 프로젝트 Atlas');
  await projects.click();
  await search.press('ArrowDown');
  await expect(selected).toContainText('south');
  state.active.codex = other.id;
  await publish();
  await expect(selected).toHaveCount(0);
  await search.press('Enter');
  await expect(search).toBeFocused();
  await search.press('ArrowDown');
  await search.press('Enter');
  await expect(page.locator('#launch-cwd')).toHaveValue(state.recentProjects[0].cwd);
  await expect(page.locator('.launch-identity code')).toHaveText('~/.codex-second');
  await page.keyboard.press('Escape');
}

async function reconnectFocus(page, state, commands) {
  const { publish, hold, reply } = rendererActions(page, state);
  const selected = state.sessions.find(s => s.kind === 'work');
  const restarting = { ...selected, state: 'starting', startedAt: Date.now() };
  const account = state.accounts.find(a => a.id === selected.accountId);
  const panel = page.locator('.terminal-panel:visible > div:not([hidden])');
  const group = panel.locator(':scope > [role=group]');
  const retry = button(panel, '재접속'), search = label(page, '작업 세션 검색');
  const size = page.viewportSize(), from = commands.length;
  await page.setViewportSize({ width: 490, height: 350 });
  for (const leave of [false, true]) {
    await publish();
    await retry.focus();
    await expect(retry).toBeInViewport({ ratio: 1 });
    await hold('session.restart');
    await page.keyboard.down('Enter');
    await expect(group).toBeFocused();
    await page.keyboard.down('Enter');
    if (leave) await search.focus();
    await publish({ ...state, sessions: state.sessions.map(s => s === selected ? restarting : s) });
    const restarted = await reply(restarting);
    assert.equal(restarted.type, 'session.restart');
    assert.equal(restarted.id, selected.id);
    assert.ok(Number.isInteger(restarted.cols) && restarted.cols >= 20 && Number.isInteger(restarted.rows) && restarted.rows >= 5);
    await expect(button(panel, '종료')).toBeEnabled();
    await page.keyboard.up('Enter');
    await expect(leave ? search : group).toBeFocused();
    if (!leave) {
      await expect(group).toHaveAccessibleDescription(`${selected.name} ${account.name} · ~`);
      await expect(panel.locator('.terminal-identity')).toBeInViewport({ ratio: 1 });
      await expect(group).toBeInViewport();
      await page.keyboard.press('Tab');
      await expect(group.locator('.xterm:focus-within')).toBeVisible();
    }
  }
  assert.ok(!commands.slice(from).includes('session.input'));
  await page.setViewportSize(size);
  await publish();
}

async function retainedTerminal(page, state) {
  const { publish, hold, reply } = rendererActions(page, state);
  const selected = state.sessions.find(session => session.kind === 'work');
  const terminal = await page.locator('.terminal-panel > div:not([hidden]) .xterm').elementHandle();
  state.sessions.push(...Array.from({ length: 128 }, () => ({
    ...selected, id: randomUUID(), name: 'Older project', archivedAt: Date.now(),
  })));
  await publish();
  const search = label(page, '작업 세션 검색');
  await search.fill(selected.name);
  await expect(page.locator('.session-item.selected')).toContainText(selected.name);
  await hold('session.archive');
  await button(page, '보관').press('Enter');
  await expect(search).toBeFocused();
  selected.archivedAt = Date.now();
  await publish();
  assert.deepEqual(await reply(), { type: 'session.archive', id: selected.id });
  await expect(search).toBeFocused();
  await expect(search).toHaveValue(selected.name);
  await expect(page.locator('.session-item')).toHaveCount(0);
  await expect(page.locator('.terminal-panel .xterm:visible')).toHaveCount(0);
  await button(page, '선택한 작업 보기').click();
  const revealed = page.locator('.session-list.windowed .session-item.selected');
  await expect(revealed).toBeFocused();
  await expect(revealed).toBeInViewport({ ratio: 0.99 });
  await search.fill(selected.name);
  await hold('session.restore');
  await button(page, '보관 해제').press('Space');
  await expect(search).toBeFocused();
  await expect(search).toHaveValue(selected.name);
  delete selected.archivedAt;
  await publish();
  assert.deepEqual(await reply(), { type: 'session.restore', id: selected.id });
  await expect(search).toBeFocused();
  await expect(page.locator('.session-item')).toHaveCount(0);
  await expect(button(page, '선택한 작업 보기')).toBeVisible();
  await button(page, '작업').click();
  await expect(page.locator('.session-item.selected')).toContainText(selected.name);
  await search.clear();
  assert.ok(await terminal.evaluate(node => node.isConnected && !!node.getClientRects().length));
  await terminal.dispose();
}

async function launchCliReadback(page, state, start) {
  const { hold, reply, publish } = rendererActions(page, state);
  const dialog = page.getByRole('dialog'), error = dialog.getByRole('alert');
  const other = { ...state.accounts[0], id: randomUUID(), provider: 'claude', name: 'Alternate', directory: join(state.home, '.claude-alternate') };
  const pending = { ...state, accounts: [...state.accounts, other], cli: { claude: state.cli.codex, codex: { available: false, path: '' } } };
  const reject = async (message, lookup) => {
    await hold('snapshot');
    const command = await page.evaluate(([message, lookup]) => (lookup ?? window.replyToAction)(null,
      { code: 'failed', retryable: true, message }), [message, lookup]);
    await page.waitForFunction(() => !!window.replyToAction);
    await reply(pending);
    return command;
  };
  await start.click();
  await publish(pending);
  const find = button(dialog, 'CLI 다시 찾기');
  await hold('cli.refresh');
  await find.click();
  await reject('CLI 확인 실패');
  await expect(error).toHaveText('CLI 확인 실패');
  await hold('cli.refresh');
  await find.click();
  const lookup = await page.evaluateHandle(() => window.replyToAction);
  await label(dialog, '계정').selectOption(other.id);
  await hold('session.start');
  await button(dialog, '세션 시작').click();
  assert.equal((await reject('작업 시작 실패')).id, other.id);
  await expect(error).toHaveText('작업 시작 실패');
  // Wait for the late failure's recovery snapshot to render before checking the newer error.
  other.name = 'After lookup';
  await reject('이전 CLI 확인 실패', lookup);
  await lookup.dispose();
  await expect(dialog.locator('.launch-target')).toContainText(other.name);
  await expect(error).toHaveText('작업 시작 실패');
  await page.keyboard.press('Escape');
  await publish();
}

async function firstSetup(page, state) {
  const { hold, reply, publish } = rendererActions(page, state);
  const [source] = state.accounts;
  const profile = { ...source, id: randomUUID(), name: 'New profile', slug: 'new-profile',
    directory: join(state.home, '.codex-new-profile'), auth: 'unknown', email: null,
    usage: { source: 'none', updatedAt: null, windows: [], resetCount: null, credits: [] } };
  delete state.sessionCache;
  await page.keyboard.press('Meta+2');
  await button(page.locator('header'), '계정 추가').click();
  const dialog = page.getByRole('dialog');
  await button(dialog, 'Codex').click();
  await label(dialog, '계정 이름').fill(profile.name);
  await hold('account.add');
  await button(dialog, '계정 등록').click();
  await reply(profile);
  await expect(page.locator('.page-heading h1')).toBeFocused();
  state.accounts.push(profile); await publish();
  const guide = page.getByRole('region', { name: 'New profile 시작 안내' });
  const step = guide.locator('[data-focus=onboarding]');
  await expect(step).toBeFocused();
  await page.keyboard.press('Tab');
  const login = button(guide, '로그인 시작');
  await expect(login).toBeFocused();
  const size = page.viewportSize();
  await page.setViewportSize({ width: 490, height: 350 });
  const installed = state.cli.codex;
  for (const eventFirst of [true, false]) {
    state.cli.codex = { available: false, path: '' };
    await publish();
    const find = button(guide, 'CLI 다시 찾기');
    if (eventFirst) {
      const choose = button(guide, '실행 파일 선택');
      for (const [action, type] of [[choose, 'cli.choose'], [find, 'cli.refresh']]) {
        await hold(type);
        await action.press('Enter');
        await page.waitForFunction(() => !!window.replyToAction);
        await page.keyboard.press('Meta+3');
        await expect(guide).toHaveCount(0);
        await page.keyboard.press('Meta+2');
        await expect(guide).toContainText('처리 중…');
        await expect(find).toBeDisabled();
        await expect(choose).toBeDisabled();
        assert.equal((await reply(action === choose ? null : state)).type, type);
        await expect(action).toBeEnabled();
      }
    }
    await find.focus();
    await find.evaluate(node => node.scrollIntoView({ block: 'start' }));
    await expect(find).toBeInViewport({ ratio: 1 });
    await hold('cli.refresh');
    await page.keyboard.press('Enter');
    await expect(find).toBeDisabled();
    state.cli.codex = installed;
    if (eventFirst) await publish();
    await reply();
    if (!eventFirst) {
      await expect(find).toBeEnabled();
      await publish();
    }
    await expect(login).toBeEnabled();
    await expect(step).toBeFocused();
    await expect(step).toBeInViewport({ ratio: 1 });
    await expect(login).toBeInViewport({ ratio: 1 });
    await page.keyboard.press('Tab');
    await expect(login).toBeFocused();
  }
  await page.setViewportSize(size);
  await hold('account.login');
  await page.keyboard.press('Enter');
  const session = { id: randomUUID(), accountId: profile.id, name: 'New profile 로그인', provider: 'codex',
    kind: 'login', cwd: profile.directory, nativeId: null, transcript: null, state: 'stopped', loginState: 'checking', startedAt: Date.now() };
  state.sessions.push(session); await publish(); await reply(session);
  await expect(page.locator('.session-item.selected')).toBeFocused();
  await expect(button(guide, '로그인 시작')).toHaveCount(0);
  await expect(button(page.locator('header'), '터미널로 이동')).toHaveCount(0);
  profile.auth = 'connected'; profile.usage = { ...source.usage, updatedAt: Date.now(), windows: [
    { key: 'codex:primary:300', label: '5시간', usedPercent: 12, resetsAt: Date.now() + 3_600_000 },
    { key: 'codex:secondary:10080', label: '주간', usedPercent: 84, resetsAt: Date.now() + 86_400_000 },
  ] };
  await publish();
  const start = button(guide, '프로젝트 선택하고 작업 시작');
  await expect(start).toHaveCount(0);
  session.loginState = 'complete'; await publish();
  await expect(step).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(step).toBeFocused();
  await expect(guide.getByRole('progressbar', { name: '주간 남은 사용량' })).toHaveAttribute('aria-valuenow', '16');
  await page.keyboard.press('Tab');
  await expect(button(guide, '사용량 확인')).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(start).toBeFocused();
  profile.usage.updatedAt -= 10 * 60_000; await publish();
  await expect(guide.getByRole('progressbar')).toHaveCount(0);
  await expect(start).toBeFocused();

  await launchCliReadback(page, state, start);
  const row = page.locator('.session-item.selected');
  const retryLogin = async () => {
    profile.auth = 'signed-out'; await publish();
    await hold('account.login');
    await button(guide, '로그인 시작').press('Enter');
    const retry = { ...session, id: randomUUID(), loginState: 'checking' };
    state.sessions.push(retry); await publish(); await reply(retry);
    await expect(row).toBeFocused();
    return async () => {
      profile.auth = 'connected'; retry.loginState = 'complete'; await publish();
      await expect(start).toBeVisible();
    };
  };
  await page.setViewportSize({ width: 490, height: 350 });
  const complete = await retryLogin();
  await complete();
  await expect(step).toBeFocused();
  await expect(step).toBeInViewport({ ratio: 1 });
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await expect(start).toBeFocused();
  await expect(start).toBeInViewport({ ratio: 1 });

  const afterScroll = await retryLogin();
  const position = await page.evaluate(() => window.scrollY);
  await page.evaluate(() => window.scrollBy(0, -60));
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeLessThan(position);
  await afterScroll();
  await expect(row).toBeFocused();
  await page.setViewportSize(size);

  const afterSearch = await retryLogin();
  const search = label(page, '작업 세션 검색');
  await page.setViewportSize({ width: 653, height: 467 });
  await page.evaluate(() => window.scrollTo(0, 0));
  await search.focus();
  await page.keyboard.type('New');
  await expect(search).toBeInViewport({ ratio: 1 });
  await afterSearch();
  await expect(search).toBeFocused();
  await expect(search).toHaveValue('New');
  await expect(search).toBeInViewport({ ratio: 1 });
  await page.setViewportSize(size);
  await search.clear();
  await button(guide, '나중에 하기').click();
  await expect(page.locator('.page-heading h1')).toBeFocused();
}

async function lostResetReply(page, state) {
  const target = state.accounts[25], dialog = page.getByRole('dialog');
  const { publish, hold, reply } = rendererActions(page, state);
  const viewport = page.viewportSize();
  await page.setViewportSize({ width: 490, height: 350 });
  const credit = { id: randomUUID(), source: 'server', resetType: 'codexRateLimits', status: 'available', expiresAt: null, title: 'QA unique pass' };
  delete target.pendingRedemption;
  target.usage = { ...target.usage, source: 'codex', updatedAt: Date.now(), resetCount: 1, resetCreditDetailsProvided: true, credits: [credit] };
  await publish();
  await button(page, '서버 리셋권').press('Enter');
  const search = label(page, '계정, 이메일, 리셋권 이름 검색');
  await search.fill(credit.title);
  const card = page.locator(`article.pending[data-account="${target.id}"]`);
  const check = button(card, '계정만 조회');
  const loseReply = async (retry, beforeReadback) => {
    await button(retry ? card : page, retry ? '이전 요청 확인' : '리셋권 사용').press('Enter');
    await hold('reset.use');
    await button(dialog, retry ? '같은 요청 다시 보내기' : '확인').press('Enter');
    await expect(dialog.getByRole('status')).toBeVisible();
    await hold('snapshot');
    const request = await page.evaluate(message => window.replyToAction(null, {
      code: 'uncertain', retryable: false, message,
    }), unconfirmedResetMessage);
    assert.equal(request.id, target.id);
    assert.equal(request.expectedKey, target.pendingRedemption?.idempotencyKey);
    target.pendingRedemption ??= { idempotencyKey: randomUUID(), creditId: credit.id };
    await page.waitForFunction(() => !!window.replyToAction);
    const readback = structuredClone(state);
    await beforeReadback?.();
    await reply(readback);
  };
  for (const retry of [false, true]) {
    await loseReply(retry);
    if (retry) {
      const review = button(dialog, '확인할 리셋권 보기');
      await expect(review).toBeFocused();
      await expect(review).toBeInViewport({ ratio: 1 });
      await page.keyboard.press('Enter');
    }
    await expect(dialog).toHaveCount(0);
    await expect(search).toHaveValue('');
    await expect(label(page, '리셋권 페이지')).toHaveValue('1');
    await expect(check).toBeFocused();
    await expect(check).toBeInViewport({ ratio: 1 });
    await expect(page.getByRole('alert')).toHaveCount(1);
    await expect(card.getByRole('alert')).toContainText(target.name);
    await expect(page.locator('.toast')).toHaveCount(0);
    await hold('account.refresh');
    await page.keyboard.press('Enter');
    assert.deepEqual(await reply(), { type: 'account.refresh', id: target.id });
    await expect(check).toBeEnabled();
  }
  const changed = async () => {
    target.pendingRedemption = { ...target.pendingRedemption, idempotencyKey: randomUUID() };
    await publish();
  };
  const expectChanged = async () => {
    await expect(dialog).toHaveCount(0);
    await expect(page.locator('.toast')).toContainText('이전 리셋 요청이 변경되었거나 이미 확인됐습니다.');
    await expect(card.getByRole('alert')).toHaveCount(0);
    await expect(page.locator('[data-revealed]')).toHaveCount(0);
  };
  // The same account and credit can have a different pending request.
  await loseReply(true);
  await expect(button(dialog, '확인할 리셋권 보기')).toBeFocused();
  await changed();
  await expectChanged();
  await loseReply(true, changed);
  await expectChanged();
  await loseReply(true);
  await button(dialog, '확인할 리셋권 보기').press('Enter');
  await expect(check).toBeFocused();
  await publish({ ...state, accounts: state.accounts.filter(a => a.id !== target.id) });
  await expectChanged();
  await expect(page.locator('.page-heading h1')).toBeFocused();
  await page.setViewportSize(viewport);
}

async function pendingResetDestination({ page, snapshot, commands, detachControllerEvents }) {
  // Isolate the renderer-only scenarios from later single-account analytics updates.
  const state = await snapshot();
  await detachControllerEvents();
  await retainedTerminal(page, structuredClone(state));
  await reconnectFocus(page, structuredClone(state), commands);
  await jumpWorkReadback(page, structuredClone(state));
  await jumpFocusReadback(page, structuredClone(state));
  await jumpDuplicateWork(page, structuredClone(state));
  await jumpRecentProjects(page, structuredClone(state));
  await usageReadback(page, structuredClone(state));
  await settingsReadback(page, structuredClone(state));
  await unavailableWorkspace(page, structuredClone(state));
  await noticeActions(page, structuredClone(state));
  await savedTerminalChoice(page, structuredClone(state));
  await schedulePresses(page, structuredClone(state));
  await dashboardChoices(page, structuredClone(state), commands);
  await firstSetup(page, structuredClone(state));
  const [real] = state.accounts;
  const names = Array.from({ length: 26 }, (_, i) => `Separate ${i + 1}`);
  state.accounts = [...names.map((name, i) => ({
    ...real, id: randomUUID(), name, slug: `extra-${i}`, directory: `${real.directory}-${i}`,
    schedule: { ...real.schedule, enabled: i !== 0, state: i ? 'scheduled' : 'uncertain',
      nextRunAt: i ? Date.now() + (30 - i) * 60_000 : null, error: undefined },
    pendingRedemption: { idempotencyKey: randomUUID() },
  })), { ...real, schedule: { ...real.schedule, enabled: false, state: 'off', nextRunAt: null } }];
  state.accounts[24].usage = { ...real.usage, updatedAt: Date.now(), windows: [
    { key: 'codex:primary:60', label: '1시간', usedPercent: 2, resetsAt: null },
    { key: 'codex:secondary:1440', label: '24시간', usedPercent: 7, resetsAt: null },
  ] };
  state.accounts[25].usage = { ...real.usage, updatedAt: Date.now(), windows: [
    { key: 'codex:primary:60', label: '1시간', usedPercent: 42, resetsAt: null },
    { key: 'codex:secondary:1440', label: '24시간', usedPercent: 85, resetsAt: null },
  ] };
  state.accounts[0].manualCredits = [
    { id: randomUUID(), title: 'Expiring reminder', source: 'manual', status: 'available', expiresAt: Date.now() + 3_600_000 },
    { id: randomUUID(), title: 'Future reminder', source: 'manual', status: 'available', expiresAt: Date.now() + 90_000_000 },
  ];
  await reviewedArchive(page, structuredClone(state));
  await focusAfterReadback(page, structuredClone(state));
  await cliApplicationStatus(page, structuredClone(state));
  const { publish, hold, reply } = rendererActions(page, state);
  await publish();
  await page.keyboard.press('Meta+2');
  const cards = page.locator('.account-list'), grid = await cards.locator('.account-grid').elementHandle();
  const filters = page.locator('.page[data-page=accounts] > .filter-bar'), search = label(filters, '계정 검색');
  const pages = label(cards, '계정 페이지');
  await button(cards, '다음 계정 페이지').click();
  await expect(pages).toHaveValue('1');
  await search.fill(names.at(-1));
  await expect(cards.locator('.account-card')).toHaveCount(1);
  await expect(cards.locator('h3')).toHaveText(names.at(-1));
  await search.clear();
  await expect(pages).toHaveValue('0');
  await expect(search).toBeFocused();
  await button(cards, '다음 계정 페이지').click();
  await button(filters, 'Codex').press('Enter');
  await expect(pages).toHaveValue('0');
  await expect(button(filters, 'Codex')).toBeFocused();
  assert.ok(await grid.evaluate(node => node.isConnected));
  await button(filters, '전체 계정').click();
  const dialog = page.getByRole('dialog');
  await page.keyboard.press('Meta+1');
  const table = page.locator('.dashboard-accounts'), scroll = table.locator('.quota-scroll');
  const dashboardSearch = label(table, '대시보드 계정 검색');
  const scrollDown = () => page.evaluate(() => { scrollTo(0, document.documentElement.scrollHeight); return scrollY > 0; });
  const tableTop = () => scroll.evaluate(node => Math.round(node.getBoundingClientRect().top));
  await dashboardSearch.fill('no-match-here');
  await button(table, '전체 계정 보기').press('Enter');
  await expect(dashboardSearch).toHaveValue('');
  await expect(dashboardSearch).toBeFocused();
  // The page is the only vertical scroller: the table never scrolls inside it and its headings stay at the top of the window.
  assert.equal(await scroll.evaluate(node => node.scrollHeight - node.clientHeight), 0);
  assert.ok(await scrollDown());
  assert.ok(await tableTop() < 0);
  await expect.poll(() => table.locator('thead th').first().evaluate(node => Math.round(node.getBoundingClientRect().top))).toBe(0);
  await dashboardSearch.fill('Separate');
  assert.ok(await scrollDown());
  await button(table, '다음 계정 페이지').click();
  await expect(label(table, '계정 페이지')).toHaveValue('1');
  await expect.poll(tableTop).toBeGreaterThanOrEqual(0);
  const pageAccount = state.accounts[24];
  const accountRow = table.getByRole('row', { name: /^Separate 25\b/ });
  const cliChoice = accountRow.locator('.cli-select');
  const signedOut = { ...state, accounts: state.accounts.map(a => a === pageAccount ? { ...a, auth: 'signed-out' } : a) };
  await cliChoice.focus();
  await expect(cliChoice).toBeFocused();
  await publish(signedOut);
  await expect(accountRow.locator('.table-account')).toBeFocused();
  await publish();
  await expect(cliChoice).toBeEnabled();
  await cliChoice.focus();
  // Keep the owner of the active work when the second page of matches disappears.
  await publish({ ...state, accounts: [...state.accounts.slice(0, 24), real] });
  await expect(accountRow).toHaveCount(0);
  await expect(table.locator('summary')).toBeFocused();
  await publish();
  await dashboardSearch.clear();
  await expect(label(table, '계정 페이지')).toHaveValue('0');
  const refresh = page.locator('.refresh-accounts');
  await hold('accounts.refresh');
  await refresh.click();
  await publish({ ...state, refreshingAccountIds: [state.accounts[0].id], refreshProgress: { processed: 7, total: state.accounts.length } });
  await expect(refresh).toBeDisabled();
  await expect(refresh).toHaveAccessibleName('계정 새로고침 · 7/27개 처리');
  const newWork = n => button(page.getByRole('row', { name: new RegExp(`^Separate ${n}\\b`) }), '새 작업');
  await expect(newWork(1)).toBeDisabled();
  await expect(newWork(2)).toBeEnabled();
  await publish();
  await reply({ results: state.accounts.map(({ id }) => ({ accountId: id, status: 'success' })) });
  await expect(refresh).toBeEnabled();
  await expect(newWork(1)).toBeEnabled();
  await expect(refresh).toHaveAccessibleName('새로고침');
  const badge = page.locator('.refresh-badge'), mark = commands.length;
  await hold('accounts.refresh');
  await refresh.press('Enter');
  await reply({ results: state.accounts.map(({ id }, i) => ({
    accountId: id, ...(i === 26 ? { status: 'skipped', reason: 'busy' } : { status: i === 25 ? 'error' : 'success' }),
  })) });
  await expect(badge).toHaveText('확인 필요 2개');
  await refresh.focus();
  await page.keyboard.press('Shift+Tab');
  await expect(badge).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(dialog).toHaveAccessibleName('계정 새로고침 결과');
  await expect(dialog.locator('.refresh-row')).toHaveCount(2);
  await expect(dialog.locator('.refresh-row').first()).toContainText('Separate 26');
  await expect(dialog.locator('.refresh-row').last()).toContainText('조회 당시 다른 작업이 진행 중이었습니다.');
  await dialog.locator('.refresh-row').last().press('Enter');
  await expect(dialog).toHaveAccessibleName(real.name);
  await expect(button(dialog, '사용량 새로고침')).toBeInViewport({ ratio: 1 });
  await page.keyboard.press('Escape');
  await expect(badge).toHaveText('조회 결과');
  await expect(badge).toBeFocused();
  assert.deepEqual(commands.slice(mark), []);
  await hold('accounts.refresh');
  await refresh.click();
  await reply({ results: state.accounts.map(({ id }) => ({ accountId: id, status: 'success' })) });
  await expect(badge).toHaveCount(0);
  await expect(refresh).toBeEnabled();
  const initialCalls = commands.length;
  await newWork(1).click();
  await label(dialog, '세션 이름').fill('Plan B');
  await label(dialog, '프로젝트 폴더').fill('/mock/launch-comparison');
  await dialog.locator('.launch-selector').click();
  const compare = label(dialog, '계정 검색');
  await expect(compare).toBeFocused();
  await expect(dialog.locator('.launch-option')).toHaveCount(24);
  await button(dialog, '다음 계정 페이지').click();
  await expect(dialog.locator('.launch-option')).toHaveCount(3);
  await expect(dialog.locator('.launch-current')).toContainText('Separate 1');
  const rank = button(dialog, '잔여율 높은 순');
  await rank.press('Enter');
  await expect(rank).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => dialog.evaluate(element => element.scrollHeight - element.clientHeight)).toBeLessThanOrEqual(1);
  await expect(dialog.locator('.launch-option')).toHaveCount(24);
  await expect(dialog.locator('.launch-option').first()).toContainText('Separate 25');
  await expect(dialog.locator('.launch-option[data-selected]')).toContainText('Separate 1');
  const choice = button(dialog, 'Separate 25 작업 계정 선택');
  await compare.press('ArrowDown');
  await expect(choice).toBeFocused();
  const reranked = structuredClone(state);
  for (const account of reranked.accounts.slice(0, 14)) {
    account.usage = { ...state.accounts[24].usage, windows: state.accounts[24].usage.windows.map(w => ({ ...w, usedPercent: 1 })) };
  }
  await publish(reranked);
  await expect(dialog.locator('.launch-option').nth(14)).toContainText('Separate 25');
  await expect(choice).toBeFocused();
  await expect(choice).toBeInViewport({ ratio: 1 });
  await dialog.locator('.launch-results').evaluate(list => new Promise(done => {
    list.addEventListener('scroll', () => done(), { once: true });
    list.scrollTop = 0;
  }));
  await publish({ ...reranked, refreshingAccountIds: [reranked.accounts[0].id] });
  await expect(choice).not.toBeInViewport();
  await publish();
  await expect(dialog.locator('.launch-option').first()).toContainText('Separate 25');
  await rank.press('Space');
  await expect(dialog.locator('.launch-option').first()).toContainText('Separate 1');
  await compare.fill('~/.codex-headless-25');
  await expect(dialog.locator('.launch-option')).toHaveCount(1);
  await expect(dialog.locator('.launch-option .meter-label > span:first-child')).toHaveText(['1시간', '24시간']);
  await compare.fill('Ｓｅｐａｒａｔｅ ２６');
  await expect(dialog.locator('.launch-option')).toHaveCount(1);
  await compare.press('ArrowDown');
  await expect(dialog.locator('.launch-option button')).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await expect(compare).toBeFocused();
  await compare.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(dialog.locator('.launch-selector')).toContainText('Separate 26');
  await expect(dialog.locator('.launch-quotas .meter-label > span:first-child')).toHaveText(['1시간', '24시간']);
  await expect(dialog.locator('.launch-selector')).toBeFocused();
  await expect(label(dialog, '세션 이름')).toHaveValue('Plan B');
  await expect(label(dialog, '프로젝트 폴더')).toHaveValue('/mock/launch-comparison');
  await dialog.locator('.launch-selector').click();
  await page.keyboard.press('Escape');
  await expect(dialog.locator('.launch-selector')).toContainText('Separate 26');
  await page.keyboard.press('Escape');
  assert.ok(!commands.slice(initialCalls).some(type => type === 'session.start' || type === 'terminal.select'));
  await page.keyboard.press('Meta+5');
  const automation = page.locator('.automation-list');
  await expect(automation.locator('.schedule-next')).toContainText(names.at(-1));
  await automation.locator('.schedule-next').click();
  await expect(label(dialog, '표시 이름')).toHaveValue(names.at(-1));
  const inspectFolder = button(dialog, '연결 폴더 검사');
  const missingOwner = structuredClone(state);
  Object.assign(missingOwner.accounts[25], { identity: null, email: null });
  for (const [language, message, action] of [
    ['en', 'The sign-in folder can’t be reconnected', 'Reconnect sign-in folder'],
    ['zh-CN', '无法重新连接登录目录', '重新连接登录目录'],
    ['ko', '로그인 폴더를 다시 연결할 수 없습니다', '로그인 폴더 다시 연결'],
  ]) {
    missingOwner.settings.language = language;
    await publish(missingOwner);
    await expect(dialog).toContainText(message);
    await expect(dialog.getByText(action, { exact: true })).toHaveCount(0);
  }
  await expect(button(dialog, '목록에서 제거')).toBeDisabled();
  await button(dialog, '터미널 기본 계정 선택').click();
  await expect(dialog).toContainText('이전 요청을 보낼 계정을 확인할 수 없습니다');
  await button(dialog, '확인할 리셋권 보기').click();
  const blocked = page.locator('article.pending').filter({ hasText: names.at(-1) });
  await expect(blocked).toContainText('내역 확인만으로 보류가 해제되지는 않습니다');
  await expect(button(blocked, '이전 요청 확인')).toBeDisabled();
  await expect(button(blocked, '계정 상세 열기')).toBeFocused();
  await page.keyboard.press('Meta+5');
  await automation.locator('.schedule-next').click();
  const emailOnly = structuredClone(missingOwner);
  emailOnly.accounts[25].email = 'owner@example.test';
  await publish(emailOnly);
  await dialog.getByText('로그인 폴더 다시 연결', { exact: true }).click();
  await expect(inspectFolder).toBeEnabled();
  await publish();
  const initialViewport = page.viewportSize();
  await page.setViewportSize({ width: 490, height: 350 });
  for (const moved of [false, true]) {
    await hold('account.reconnect.preview');
    await inspectFolder.press('Enter');
    await expect(inspectFolder).toBeDisabled();
    if (moved) await label(dialog, '표시 이름').focus();
    await hold('snapshot');
    const command = await page.evaluate(() => window.replyToAction(null, {
      code: 'auth', retryable: false, message: '복원한 폴더를 확인하세요.',
    }));
    assert.equal(command.id, state.accounts[25].id);
    await page.waitForFunction(() => !!window.replyToAction);
    await reply();
    await expect(inspectFolder).toHaveAccessibleDescription('복원한 폴더를 확인하세요.');
    await expect(dialog.getByRole('alert').filter({ hasText: '복원한 폴더를 확인하세요.' })).toHaveCount(1);
    await expect(moved ? label(dialog, '표시 이름') : inspectFolder).toBeFocused();
    if (!moved) await expect(inspectFolder).toBeInViewport({ ratio: 1 });
  }
  const owner = state.accounts[25], reconnect = button(dialog, '확인한 폴더 다시 연결');
  const warning = 'Codex 조회 제한(429)으로 폴더 연결을 보류했습니다. 리셋 요청 번호는 유지됩니다. 잠시 후 ‘연결 폴더 검사’를 다시 누르세요.';
  await hold('account.reconnect.preview');
  await inspectFolder.press('Enter');
  await expect(inspectFolder).toBeDisabled();
  const revision = 'a'.repeat(64);
  assert.equal((await reply({ directory: owner.directory, identity: owner.name, revision })).id, owner.id);
  await expect(reconnect).toBeEnabled();
  await hold('account.reconnect.apply');
  await reconnect.press('Enter');
  await expect(reconnect).toBeDisabled();
  await hold('snapshot');
  const applied = await page.evaluate(message => window.replyToAction(null, { code: 'failed', retryable: true, message }), warning);
  assert.deepEqual(applied, { type: 'account.reconnect.apply', id: owner.id, revision });
  await page.waitForFunction(() => !!window.replyToAction);
  await reply();
  await expect(reconnect).toHaveCount(0);
  await expect(inspectFolder).toHaveAccessibleDescription(warning);
  await expect(inspectFolder).toBeFocused();
  await expect(inspectFolder).toBeInViewport({ ratio: 1 });
  await expect(dialog.getByRole('alert').filter({ hasText: warning })).toBeInViewport({ ratio: 1 });
  await page.setViewportSize(initialViewport);
  await page.keyboard.press('Escape');
  await button(automation, '확인 필요 1').click();
  await expect(automation.locator('.automation-row')).toHaveCount(1);
  await expect(automation.locator('.automation-row')).toContainText('결과 확인 필요');
  await button(automation, '예약됨 25').click();
  await expect(automation.locator('.automation-row').first()).toContainText(names.at(-1));
  await label(automation, '계정 검색').fill(names.at(-2));
  await expect(automation.locator('.automation-row')).toHaveCount(1);
  await page.locator('.notification-trigger').click();
  await expect(page.locator('.notification-panel')).toBeVisible();
  await page.evaluate(() => window.dispatchRelayEvent({ type: 'show-expiring-credits' }));
  await expect(page.locator('.notification-panel')).toBeHidden();
  await expect(page.locator('.page-heading h1')).toBeFocused();
  await expect(button(page, '곧 만료')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.credit-card')).toHaveCount(1);
  await expect(page.locator('.credit-card')).toContainText('Expiring reminder');
  const reviewLastReset = async () => {
    await button(page, '빠른 이동').click();
    await dialog.getByRole('combobox').fill(names.at(-1));
    await page.keyboard.press('Enter');
    await button(dialog, '확인할 리셋권 보기').click();
    await expect(label(page, '리셋권 페이지')).toHaveValue('1');
  };
  await page.keyboard.press('Meta+1');
  await page.locator('.work-summary .attention').press('Enter');
  const firstPending = page.locator('article.pending').first();
  await expect(firstPending).toHaveAttribute('data-account', state.accounts[0].id);
  await expect(button(firstPending, '이전 요청 확인')).toBeFocused();
  await reviewLastReset();
  const card = page.locator('article.pending').filter({ hasText: names.at(-1) });
  await expect(button(card, '계정만 조회')).toBeFocused();
  await hold('account.refresh');
  await page.keyboard.press('Enter');
  const emptyUsage = structuredClone(state);
  emptyUsage.accounts[25].usage = { ...emptyUsage.accounts[25].usage, updatedAt: Date.now(), windows: [], resetCount: null, credits: [] };
  assert.deepEqual(await reply(emptyUsage), { type: 'account.refresh', id: state.accounts[25].id });
  await expect(card.getByRole('status')).toContainText('현재 사용량은 확인하지 못했습니다');
  await button(card, '이전 요청 확인').press('Enter');
  await expect(dialog).toContainText(names.at(-1));
  await expect(dialog).toContainText('차감될 수 있습니다');
  await expect(button(dialog, '취소')).toBeFocused();
  await expect(button(dialog, '같은 요청 다시 보내기')).toBeEnabled();
  await page.keyboard.press('Escape');
  await hold('account.refresh');
  await button(card, '계정만 조회').press('Enter');
  const failedCheck = structuredClone(state);
  failedCheck.accounts[25].authError = '로그인이 필요합니다.';
  assert.equal((await reply(failedCheck)).id, state.accounts[25].id);
  await expect(card.getByRole('alert')).toBeVisible();
  await expect(page.locator('.toast')).toHaveCount(0);
  const originalSize = page.viewportSize();
  await page.setViewportSize({ width: 490, height: 350 });
  await page.keyboard.press('Meta+2');
  const notice = page.locator('.toast[role=alert]');
  await expect(notice).toContainText(names.at(-1));
  await filters.locator('button').last().focus();
  await page.keyboard.press('Tab');
  await expect(search).toBeFocused();
  await expect.poll(() => search.evaluate(el => el.getBoundingClientRect().bottom <= document.querySelector('.toast').getBoundingClientRect().top)).toBe(true);
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await expect(search).not.toBeInViewport();
  await page.setViewportSize({ width: 490, height: 360 });
  await expect(search).toBeFocused();
  await expect(search).not.toBeInViewport();
  await filters.locator('button').last().focus();
  await page.keyboard.press('Tab');
  await expect(search).toBeInViewport({ ratio: 1 });
  await notice.getByRole('button').click();
  await expect(search).toBeFocused();
  await page.setViewportSize(originalSize);
  await reviewLastReset();
  await hold('account.refresh');
  await button(card, '계정만 조회').press('Enter');
  await publish(failedCheck);
  await reply(failedCheck);
  await expect(card.getByRole('alert')).toBeVisible();
  await publish({ ...failedCheck, accounts: failedCheck.accounts.slice(0, -1) });
  await expect(card.getByRole('alert')).toBeVisible();
  // Background readback restores the account without resolving the pending request.
  await publish();
  await expect(card.getByRole('alert')).toHaveCount(0);
  await expect(button(card, '계정만 조회')).toHaveAccessibleDescription(/Separate 26.*사용하지 않습니다/);
  await expect(button(card, '이전 요청 확인')).toHaveAccessibleDescription(/Separate 26.*차감될 수 있습니다/);
  await button(card, '이전 요청 확인').press('Enter');
  // Resolve entirely inside the temporary browser. The host refuses reset.use.
  await expect(dialog).toHaveAccessibleDescription(/Separate 26.*차감될 수 있습니다/);
  await page.setViewportSize({ width: 490, height: 350 });
  await hold('reset.use');
  await button(dialog, '같은 요청 다시 보내기').press('Enter');
  await expect(dialog.getByRole('status')).toBeVisible();
  await hold('snapshot');
  const rejected = await page.evaluate(() => window.replyToAction(null, {
    code: 'auth', retryable: false, message: '로그인 계정이나 작업 공간이 이전 리셋 요청과 일치하지 않아 기존 연결을 유지했습니다. 원래 계정과 작업 공간으로 다시 로그인한 뒤 같은 요청 번호로 확인하세요.',
  }));
  assert.equal(rejected.expectedKey, state.accounts[25].pendingRedemption.idempotencyKey);
  await page.waitForFunction(() => !!window.replyToAction);
  await reply();
  await expect(dialog.getByRole('alert')).toBeVisible();
  await expect(button(dialog, '취소')).toBeFocused();
  await expect(button(dialog, '취소')).toBeInViewport({ ratio: 1 });
  await expect(button(dialog, '확인할 리셋권 보기')).toHaveCount(0);
  await page.setViewportSize(originalSize);
  await hold('reset.use');
  // A second click can land on the newly opened dialog or on a retry after a quick failure.
  const resend = button(dialog, '같은 요청 다시 보내기');
  await resend.hover();
  await page.mouse.down({ clickCount: 2 });
  await page.mouse.up({ clickCount: 2 });
  assert.equal(await page.evaluate(() => !!window.replyToAction), false);
  await resend.click();
  await expect(dialog.getByRole('status')).toContainText('취소할 수 없습니다');
  await expect(button(dialog, '취소')).toBeDisabled();
  await expect(button(dialog, '닫기')).toBeDisabled();
  await page.keyboard.press('Escape');
  await page.mouse.click(2, 2);
  await expect(dialog).toBeVisible();
  const request = await reply(await snapshot());
  assert.equal(request.id, state.accounts[25].id);
  assert.equal(request.expectedKey, state.accounts[25].pendingRedemption.idempotencyKey);
  await expect(dialog).toHaveCount(0);
  await lostResetReply(page, structuredClone(state));
  assert.ok(!commands.includes('reset.use'));
}

async function cliApplicationStatus(page, state) {
  const { publish, hold, reply } = rendererActions(page, state);
  const last = state.accounts.at(-1);
  last.name = state.accounts[0].name;
  state.accounts[1].owned = false;
  await publish();
  const panel = page.getByRole('region', { name: '공통 CLI 설정', exact: true });
  const accounts = state.accounts.map(({ id, provider, name, owned }) => ({ id, provider, name, owned, applied: owned, effective: {}, overrides: {} }));
  const observations = Object.fromEntries(accounts.filter(a => a.owned).map(a => [a.id, 'a'.repeat(64)]));
  const view = { revision: 1, accounts, observations, defaults: { claude: {}, codex: {} } };
  await hold('cliSettings.get');
  await page.getByRole('button', { name: /^설정 v/ }).click();
  await expect(panel.getByText('설정을 확인하고 있습니다.', { exact: true })).toBeVisible();
  await reply(view);
  await button(panel, 'Codex').click();
  await label(panel, '모델').fill('shared');
  await hold('cliSettings.update');
  await button(panel, '공통 설정 저장').press('Enter');
  await expect(button(panel, '저장 중…')).toHaveAttribute('aria-busy', 'true');
  await expect(panel.getByRole('status')).toBeFocused();
  await expect(panel.getByRole('status')).toContainText('Codex 공통 설정을 저장하고 있습니다.');
  await expect(panel.getByRole('list', { name: '저장 전 계정별 적용 상태' })).toBeVisible();
  view.revision++;
  view.defaults.codex = { model: 'shared' };
  Object.assign(accounts.at(-1), { applied: false, error: '프로필에 적용되지 않은 값이 있습니다. 다시 적용하거나 계정별 예외를 확인하세요.' });
  await reply(view);
  await expect(panel.getByRole('status').filter({ hasText: '적용되지 않은 계정' })).toBeFocused();
  const rows = panel.getByRole('list', { name: '계정별 적용 상태' }).getByRole('listitem');
  await expect(rows).toHaveCount(24);
  await expect(rows.first()).toContainText(last.directory.split('/').at(-1));
  await expect(rows.first()).toContainText('미적용');
  await expect(rows.first()).toBeInViewport();
  await page.keyboard.press('Tab');
  const all = button(panel, `전체 ${accounts.length}`);
  await expect(all).toBeFocused();
  const pager = label(panel, '적용 상태 페이지');
  await button(panel, '다음 적용 상태 페이지').press('Enter');
  await expect(pager).toBeFocused();
  await expect(rows).toHaveCount(accounts.length - 24);
  const unapplied = button(panel, '미적용 1');
  await unapplied.click();
  await expect(unapplied).toBeFocused();
  await expect(rows).toHaveCount(1);
  await expect(button(panel, '연결 대기 1')).toBeVisible();
  const check = button(panel, '최신 적용 상태 확인');
  await hold('cliSettings.get');
  await check.press('Enter');
  await expect(check).toBeFocused();
  await reply(view);
  await expect(check).toBeEnabled();
  await page.keyboard.press('Tab');
  const retry = button(panel, '모든 Codex 관리 계정에 다시 적용');
  await expect(retry).toBeFocused();
  await hold('cliSettings.update');
  await retry.press('Enter');
  await unapplied.focus();
  view.revision++;
  accounts.at(-1).applied = true;
  delete accounts.at(-1).error;
  const command = await reply(view);
  assert.equal(command.provider, 'codex');
  assert.equal(command.applyAll, false);
  assert.deepEqual(command.values, { model: 'shared' });
  await expect(all).toBeFocused();
  await expect(rows).toHaveCount(24);

  await label(panel, 'CLI 설정 적용 범위').selectOption(last.id);
  await label(panel, '모델').fill('override');
  await hold('cliSettings.account');
  await button(panel, '계정 예외 저장').click();
  await expect(panel.getByRole('status')).toContainText('Codex 계정 예외를 저장하고 있습니다.');
  await page.keyboard.press('Meta+2');
  const search = label(page.locator('.page[data-page=accounts] > .filter-bar'), '계정 검색');
  await search.fill('continued work');
  view.revision++;
  Object.assign(accounts.at(-1), { applied: false, overrides: { model: 'override' }, effective: { model: 'override' } });
  assert.equal((await reply(view)).id, last.id);
  await expect(page.locator('.cli-settings > [role=status]')).toContainText('적용되지 않은 계정');
  await expect(search).toBeFocused();
  await expect(search).toHaveValue('continued work');
  await search.clear();
  for (const recovered of [false, true]) {
    await hold('cliSettings.get');
    await page.getByRole('button', { name: /^설정 v/ }).click();
    await expect(panel.getByText('설정을 확인하고 있습니다.', { exact: true })).toBeVisible();
    accounts.at(-1).applied = recovered;
    await reply(view);
    await expect(panel.getByRole('status')).toContainText(recovered ? '저장 당시 적용되지 않은 계정' : '설정은 저장됐습니다.');
    await expect(label(panel, '모델')).toHaveValue('override');
    await expect(page.locator('.page-heading h1')).toBeFocused();
    await page.keyboard.press('Meta+1');
  }
  await expect(panel).toBeHidden();
  await cliInspectionQueue(page, panel, state, view);
}

async function cliInspectionQueue(page, panel, state, view) {
  const { publish } = rendererActions(page, state);
  // Hold every read, including unexpected ones, before it reaches the fixture controller.
  await page.evaluate(() => {
    const host = window.invokeController;
    const reads = window.cliReads = { host, calls: 0, replies: [] };
    window.invokeController = (channel, command, ...rest) => {
      if (channel !== 'relay:command' || command.type !== 'cliSettings.get') return host(channel, command, ...rest);
      reads.calls++;
      return new Promise(resolve => reads.replies.push(resolve));
    };
  });
  const calls = n => expect.poll(() => page.evaluate(() => window.cliReads.calls)).toBe(n);
  const frame = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))));
  const visibility = async visible => { await page.evaluate(visible => window.dispatchRelayEvent({ type: 'visibility', visible }), visible); await frame(); };
  const answer = async (value = view) => {
    await page.evaluate(result => window.cliReads.replies.shift()(result), value
      ? { ok: true, value } : { ok: false, error: { code: 'storage', message: 'Controlled read failure', retryable: true } });
    await frame();
  };
  const open = async () => { await page.keyboard.press('Meta+8'); await expect(panel).toBeVisible(); };
  const leave = async () => { await button(page.locator('nav'), '대시보드').click(); await expect(panel).toBeHidden(); };
  const model = label(panel, '모델');
  await open(); await calls(1);
  for (let index = 0; index < 2; index++) { await leave(); await open(); }
  await calls(1); await expect(model).toBeDisabled();
  const older = structuredClone(view);
  older.accounts.at(-1).overrides.model = 'intermediate';
  await answer(older); await calls(2);
  await expect(model).toBeDisabled(); await expect(model).toHaveValue('override');
  await answer(); await expect(model).toBeEnabled();

  await model.fill('draft'); await leave(); await open(); await calls(3);
  state.accounts[0].name = 'New display name';
  await publish(); await model.fill('continued draft');
  await leave(); await answer(older); await calls(3);
  await open(); await calls(4); await expect(model).toHaveValue('continued draft');
  await answer(null);
  await expect(panel.getByRole('alert')).toContainText('Controlled read failure');
  await expect(model).toHaveValue('continued draft');
  await button(panel, '편집 취소·최신 값 불러오기').evaluate(control => { control.click(); control.click(); });
  await calls(5); await expect(model).toBeDisabled();
  await answer(); await expect(model).toHaveValue('override');

  await visibility(false); await visibility(true); await calls(5);
  await visibility(false);
  state.accounts[0].name = 'Renamed in background';
  await publish(); await frame();
  state.accounts[0].name = 'New display name';
  await publish(); await frame(); await calls(5);
  await visibility(true); await calls(6);
  state.accounts[0].name = 'Renamed again';
  await publish(); await frame(); await visibility(false);
  await answer(); await calls(6);
  await visibility(true); await calls(7);
  state.accounts[0].name = 'Latest account';
  await publish(); await frame(); await answer(null); await calls(8);
  await expect(model).toBeDisabled(); await expect(panel.getByRole('alert')).toHaveCount(0);
  await answer(); await expect(model).toBeEnabled();

  // A new registration with the same name must not inherit a retained inspection.
  const scope = label(panel, 'CLI 설정 적용 범위');
  const removed = state.accounts[2], replacement = { ...removed, id: randomUUID(), directory: removed.directory + '-new' };
  await scope.selectOption(removed.id);
  await leave();
  state.accounts[2] = replacement;
  state.accounts[3].name = 'Renamed profile';
  await publish(); await open(); await calls(9);
  const status = panel.getByRole('list', { name: '계정별 적용 상태' });
  await expect(scope.locator('option:checked')).toHaveText('제거된 계정');
  await expect(status).not.toContainText(removed.name);
  await expect(status).toContainText(state.accounts[3].name);
  await answer(null);
  await expect(panel.getByRole('alert')).toContainText('Controlled read failure');
  await expect(scope.locator('option:checked')).toHaveText('제거된 계정');
  await expect(panel.getByText(/^현재 적용 값/)).toHaveCount(0);
  await expect(button(panel, '계정 예외 저장')).toBeDisabled();
  await leave(); await open(); await calls(10);
  const refreshed = structuredClone(view);
  refreshed.accounts[2].id = replacement.id;
  refreshed.accounts[3].name = state.accounts[3].name;
  delete refreshed.observations[removed.id];
  await answer(refreshed);
  await expect(scope).toHaveValue('');
  await scope.selectOption(replacement.id);
  await expect(status.getByRole('listitem').first()).toContainText(replacement.name);
  await expect(status.getByRole('listitem').first()).toContainText('공통 설정 적용');
  await leave();
  await page.evaluate(() => { window.invokeController = window.cliReads.host; delete window.cliReads; });
}

async function reviewedArchive(page, state) {
  const { publish, hold, reply } = rendererActions(page, state);
  const [first, second, other] = state.accounts;
  first.email = 'first@archive.test';
  second.email = 'second@archive.test';
  other.email = 'other@example.test';
  const rows = [first, second, other].map(account => ({
    id: randomUUID(), kind: 'work', name: 'Archive', provider: account.provider, accountId: account.id,
    cwd: state.home, nativeId: null, transcript: null, state: 'stopped', startedAt: 1, archivedAt: 2,
  }));
  const history = Array.from({ length: 128 }, (_, index) => ({ ...rows[0], id: randomUUID(), name: 'Archived item ' + index }));
  state.sessions.push(...rows, ...history);
  await publish();
  await page.locator('nav').getByRole('button', { name: /^작업 세션/ }).click();
  await button(page, '보관함').click();
  const search = label(page, '작업 세션 검색'), dialog = page.getByRole('dialog');
  await search.fill(first.email);
  await page.locator('.session-item').first().focus();
  await publish({ ...state, accounts: state.accounts.map(a => a.id === first.id ? { ...a, email: 'changed@example.test' } : a) });
  await expect(page.locator('.session-item')).toHaveCount(0);
  await expect(search).toBeFocused();
  await expect(search).toHaveValue(first.email);
  await publish();
  await search.fill('Archived item');
  const list = page.locator('.session-list.windowed'), entries = list.locator('.session-item');
  await entries.first().press('End');
  await expect(entries.last()).toBeFocused();
  await expect(entries.last()).toContainText(history[0].name);
  // The same keyboard target survives both sides of the virtual list threshold.
  const oldest = page.locator('.session-item').filter({ hasText: history[0].name });
  const showCount = count => publish({ ...state, sessions: state.sessions.slice(0, state.sessions.length - history.length + count) });
  for (const count of [80, 81, history.length]) {
    await showCount(count);
    await expect(page.locator('.session-list.windowed')).toHaveCount(count > 80 ? 1 : 0);
    await expect(oldest).toBeFocused();
    await expect(oldest).toBeInViewport({ ratio: 0.99 });
  }
  await showCount(80);
  await expect(oldest).toBeInViewport({ ratio: 0.99 });
  const plain = page.locator('.session-list:not(.windowed)');
  const reading = await plain.evaluate(node => new Promise(resolve => {
    node.addEventListener('scroll', () => requestAnimationFrame(() => resolve(node.scrollTop)), { once: true });
    node.scrollTop = Math.round(node.scrollHeight / 2);
  }));
  await showCount(81);
  await expect(list).toHaveJSProperty('scrollTop', reading);
  await expect(oldest).toHaveCount(0);
  await showCount(history.length);
  await entries.first().press('End');
  await expect(oldest).toBeFocused();
  const offset = await list.evaluate(node => node.scrollTop);
  assert.ok(offset > 0);
  await page.keyboard.press('Meta+1');
  await expect(search).toBeHidden();
  await publish();
  await page.keyboard.press('Meta+3');
  await expect(search).toHaveValue('Archived item');
  await expect(page.locator('.page-heading h1')).toBeFocused();
  await expect(list).toHaveJSProperty('scrollTop', offset);
  await entries.last().focus();
  await search.evaluate(input => {
    document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }));
    input.focus();
    return new Promise(resolve => requestAnimationFrame(() => resolve()));
  });
  await expect(search).toBeFocused();
  state.sessions.splice(-history.length);
  await publish();
  await search.fill('@archive.test');
  const clear = button(page, '검색 결과에서 2개 정리');
  await clear.focus();
  for (const target of [button(dialog, '취소'), clear]) {
    await page.keyboard.down('Enter');
    await expect(target).toBeFocused();
    await page.keyboard.down('Enter');
    await page.keyboard.up('Enter');
    await expect(target).toBeFocused();
  }
  await clear.click();
  first.email = 'first@example.test';
  other.email = 'other@archive.test';
  await publish();
  await expect(dialog).toContainText('1개');
  await expect(dialog).toHaveAccessibleDescription(await dialog.locator('p').first().innerText());
  first.email = 'first@archive.test';
  await publish();
  await expect(page.getByText('검색 결과에서 3개 정리', { exact: true })).toBeAttached();
  await hold('session.removeMany');
  const approve = button(dialog, '확인');
  await approve.hover();
  await page.mouse.down({ clickCount: 2 });
  await page.mouse.up({ clickCount: 2 });
  assert.equal(await page.evaluate(() => !!window.replyToAction), false);
  await approve.click();
  assert.deepEqual(await reply(), { type: 'session.removeMany', ids: [rows[1].id] });
  await expect(dialog).toHaveCount(0);
  await button(page, '검색 결과에서 3개 정리').click();
  for (const row of rows) delete row.archivedAt;
  await publish();
  await expect(dialog).toHaveCount(0);
  await search.fill('');
  await button(page, '작업').click();
}

async function reviewedRemoval({ page, snapshot, commands }) {
  const state = await snapshot();
  const { publish } = rendererActions(page, state);
  const [profile] = state.accounts;
  const dialog = page.getByRole('dialog');
  const review = async () => {
    await page.keyboard.press('Meta+k');
    const search = dialog.getByRole('combobox');
    await search.fill(profile.name);
    await search.press('Enter');
    await button(dialog, '목록에서 제거').click();
    const impactCode = dialog.locator('.removal-impact code');
    await expect(impactCode).toHaveText(`~/${basename(profile.directory)}`);
    await expect(impactCode).toHaveAttribute('title', profile.directory);
    await expect(button(dialog, '취소')).toBeFocused();
  };
  await publish();
  await review();
  const changed = structuredClone(state);
  changed.sessions.find(s => s.accountId === profile.id && s.kind === 'work').id = randomUUID();
  await publish(changed);
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText(/계정이나 함께 지워질 기록이 바뀌어/)).toBeVisible();
  assert.ok(!commands.includes('account.remove'));
  await publish();
  await review();
  await button(dialog, '확인').click();
  await expect(dialog).toHaveCount(0);
  assert.equal(commands.filter(type => type === 'account.remove').length, 1);
  const after = await snapshot();
  assert.deepEqual(after.accounts, []);
  assert.deepEqual(after.sessions, []);
  assert.ok(existsSync(profile.directory));
}

async function concurrentTerminals({ page, root, invoke, detachControllerEvents }) {
  const account = await invoke({ type: 'account.add', provider: 'codex', name: 'Terminals' });
  assert.equal(account.directory, join(root, '.codex-terminals'));
  writeFileSync(join(account.directory, '.fixture-auth.json'), '{}');
  await invoke({ type: 'account.refresh', id: account.id });
  const tasks = [];
  for (let index = 0; index < 5; index++) {
    const session = await invoke({ type: 'session.start', id: account.id, cwd: root, name: 'Headless terminal ' + index });
    const buffer = () => invoke({ type: 'session.buffer', id: session.id });
    await expect.poll(async () => (await buffer()).data, wait).toContain('\x1b]0;Ready\x07');
    const text = Array.from({ length: 26 }, (_, n) => `[${index}-${n}한😀]`).join('');
    tasks.push({ session, buffer, before: await buffer(), text });
  }
  const resizeListeners = async () => {
    const inspector = await page.context().newCDPSession(page);
    try {
      const { result } = await inspector.send('Runtime.evaluate', { expression: 'window' });
      const { listeners } = await inspector.send('DOMDebugger.getEventListeners', { objectId: result.objectId, depth: 0 });
      return listeners.filter(listener => listener.type === 'resize').length;
    } finally { await inspector.detach(); }
  };
  const sessions = page.locator('nav [aria-keyshortcuts="Meta+3"]');
  const panel = page.locator('.terminal-panel:visible > div:not([hidden])');
  const pick = async ({ session }) => {
    const item = page.locator('.session-item').filter({ hasText: session.name });
    await item.click();
    await expect(item).toBeFocused();
    await expect(panel.locator('.terminal-toolbar strong')).toHaveText(session.name);
    await expect(panel.locator('.xterm-rows')).toContainText('TEST TERMINAL');
  };
  await sessions.click();
  for (const task of tasks.slice(0, 4)) await pick(task);
  await expect(page.locator('.terminal-panel .xterm')).toHaveCount(4);
  const retainedListeners = await resizeListeners();
  await page.locator('nav [aria-keyshortcuts="Meta+1"]').click();
  await page.setViewportSize({ width: 980, height: 760 });
  await Promise.all(tasks.map(async ({ session, buffer, before, text }) => {
    await invoke({ type: 'session.input', id: session.id, generation: before.generation, data: text });
    await expect.poll(async () => (await buffer()).data, wait).toBe(before.data + text);
  }));
  await sessions.click();
  // The last two selections exercise eviction and replay beyond the four retained xterms.
  for (const index of [3, 2, 1, 0, 4, 3]) {
    const task = tasks[index];
    await pick(task);
    const screen = panel.locator('.xterm-screen');
    await expect.poll(() => screen.evaluate(element => {
      const frame = element.closest('.terminal-canvas').getBoundingClientRect(), content = element.getBoundingClientRect();
      return content.right <= frame.right && content.bottom <= frame.bottom;
    })).toBe(true);
    const displayed = async () => {
      const visible = (await panel.locator('.xterm-rows').textContent()).replace(/\s+/g, '');
      return visible.slice(visible.indexOf('['));
    };
    await expect.poll(displayed).toBe(task.text);
    await expect(panel.locator('.terminal-error')).toHaveCount(0);
    const input = panel.locator('.xterm-helper-textarea');
    await input.focus();
    await page.keyboard.type('v' + index);
    task.text += 'v' + index;
    await expect(input).toBeFocused();
    await expect.poll(async () => (await task.buffer()).data).toBe(task.before.data + task.text);
    await expect.poll(displayed).toBe(task.text);
  }
  await expect(page.locator('.terminal-panel .xterm')).toHaveCount(4);
  assert.equal(await resizeListeners(), retainedListeners, 'Replacing a retained terminal leaked a window resize listener');

  // Only the middle query has already been answered when this terminal opens.
  writeFileSync(join(account.directory, '.fixture-session-mode'), 'terminal-queries');
  const session = await invoke({ type: 'session.start', id: account.id, cwd: root, name: 'Reply replay' });
  const read = () => invoke({ type: 'session.buffer', id: session.id });
  await expect.poll(async () => (await read()).data, wait).toContain('\x1b[>0c');
  const before = await read();
  await invoke({ type: 'session.input', id: session.id, generation: before.generation, data: '\x1b[?1;2c' });
  const echo = async () => (await read()).data.slice(before.data.length);
  await expect.poll(echo).toBe('[?1;2c');
  await pick({ session });
  await expect.poll(echo).toBe('[?1;2c[0n[>0;276;0c');
  assert.equal((await read()).replyRanges, undefined);
  for (const task of tasks.slice(0, 4)) await pick(task);
  await pick({ session });
  await expect(panel.locator('.terminal-error')).toHaveCount(0);
  const input = panel.locator('.xterm-helper-textarea');
  await input.press('z');
  const prefix = '[?1;2c[0n[>0;276;0cz';
  await expect.poll(echo).toBe(prefix);

  // Narrow the active terminal with a wrapped draft, then type while its
  // readback is in flight. No part of the prompt or device reply may repeat.
  const width = () => panel.locator('.xterm-screen').evaluate(element => element.clientWidth);
  const narrow = await width();
  await page.setViewportSize({ width: 1320, height: 760 });
  await expect.poll(width).toBeGreaterThan(narrow);
  const draft = Array.from({ length: 40 }, (_, n) => '[' + n + '한]').join('');
  const text = async () => (await panel.locator('.xterm-rows').textContent()).replace(/\s+/g, '');
  await invoke({ type: 'session.input', id: session.id, generation: before.generation, data: draft });
  await expect.poll(text).toContain(prefix + draft);
  const saved = await read();
  const { hold, reply } = rendererActions(page);
  await hold('session.buffer');
  await page.setViewportSize({ width: 980, height: 760 });
  await page.waitForFunction(() => !!window.replyToAction);
  await input.press('v');
  const keyboard = await page.context().newCDPSession(page);
  try {
    await keyboard.send('Input.imeSetComposition', { text: '한', selectionStart: 1, selectionEnd: 1 });
    await keyboard.send('Input.insertText', { text: '한글' });
  } finally { await keyboard.detach(); }
  await expect.poll(echo).toBe(prefix + draft + 'v한글');
  assert.equal((await reply(saved)).id, session.id);
  await expect.poll(text).toContain(prefix + draft + 'v한글');
  await input.press('x');
  await expect.poll(echo).toBe(prefix + draft + 'v한글x');
  await expect(panel.locator('.terminal-error')).toHaveCount(0);

  // Read midway through a wrapped line, narrow the terminal and check the
  // same passage is still visible after replay. The PTY must see it once.
  await page.setViewportSize({ width: 1320, height: 760 });
  await expect.poll(width).toBeGreaterThan(narrow);
  const history = Array.from({ length: 1400 }, (_, n) => '(' + String(n).padStart(4, '0') + ')').join('');
  await invoke({ type: 'session.input', id: session.id, generation: before.generation, data: history });
  await expect.poll(text).toContain('(1399)');
  const viewport = panel.locator('.xterm-viewport');
  const height = () => viewport.evaluate(element => element.scrollHeight);
  const wideHeight = await height();
  await viewport.evaluate(element => { element.scrollTop = (element.scrollHeight - element.clientHeight) / 2; });
  await expect.poll(text).not.toContain('(1399)');
  const passage = (await text()).match(/\(\d{4}\)/)?.[0];
  assert.ok(passage);
  // Scroll as soon as the reflowed history and reading position are visible,
  // before the browser delivers xterm's own scroll event on the next frame.
  const replay = await viewport.evaluateHandle((element, { wideHeight, passage }) => {
    const terminal = element.closest('.xterm'), rows = terminal.querySelector('.xterm-rows');
    const result = { restored: false };
    const observer = new MutationObserver(() => {
      if (element.scrollHeight <= wideHeight + element.clientHeight / 2 ||
          !rows.textContent.replace(/\s+/g, '').includes(passage)) return;
      observer.disconnect();
      result.restored = true;
      element.scrollTop = element.scrollHeight;
    });
    observer.observe(terminal, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['style'] });
    return result;
  }, { wideHeight, passage });
  await page.setViewportSize({ width: 980, height: 760 });
  await expect.poll(() => replay.evaluate(result => result.restored)).toBe(true);
  await replay.dispose();
  await expect.poll(text).toContain('(1399)');
  await expect.poll(echo).toBe(prefix + draft + 'v한글x' + history);

  // Deliver queued events in one turn without sending test output to the PTY.
  // Reuse one string to cross xterm's 50M limit without allocating 50M characters.
  await detachControllerEvents();
  const latest = await read();
  await hold('session.buffer');
  const packet = await page.evaluate(({ id, generation, sequence }) => {
    const data = 'x'.repeat(160_000);
    for (let i = 0; i < 315; i++) window.dispatchRelayEvent({ type: 'terminal', id, generation, sequence: ++sequence, data });
    return { type: 'terminal', id, generation, sequence };
  }, { id: session.id, generation: latest.generation, sequence: latest.sequence });
  await page.waitForFunction(() => !!window.replyToAction);
  await page.evaluate(event => window.dispatchRelayEvent({ ...event, sequence: event.sequence + 1, data: '\r\nAFTER-BURST' }), packet);
  assert.equal((await reply({ sequence: packet.sequence, generation: packet.generation, data: 'x'.repeat(160_000) })).id, session.id);
  await expect.poll(text).toMatch(/xAFTER-BURST$/);
  await expect(panel.locator('.terminal-error')).toHaveCount(0);

  // A shorter reconnect snapshot clamps scrollTop. Send a new line after the
  // browser has clamped the thumb but before it delivers the scroll event.
  const fullHeight = await height();
  await page.evaluate(event => window.dispatchRelayEvent({ ...event, sequence: event.sequence + 2, data: '\r\n'.repeat(80) }), packet);
  await expect.poll(height).toBeGreaterThan(fullHeight);
  await hold('session.buffer');
  const gap = { ...packet, sequence: packet.sequence + 4 };
  await page.evaluate(event => window.dispatchRelayEvent({ ...event, data: 'x' }), gap);
  await page.waitForFunction(() => !!window.replyToAction);
  await viewport.evaluate((element, event) => {
    const expanded = element.scrollHeight;
    const watcher = new MutationObserver(() => {
      if (element.scrollHeight >= expanded || element.scrollHeight <= element.clientHeight) return;
      watcher.disconnect();
      window.dispatchRelayEvent({ ...event, sequence: event.sequence + 1, data: '\r\nAFTER-CLAMP' });
    });
    watcher.observe(element, { attributes: true, subtree: true, attributeFilter: ['style'] });
  }, gap);
  assert.equal((await reply({ sequence: gap.sequence, generation: gap.generation, data: 'x'.repeat(160_000) })).id, session.id);
  await expect.poll(text).toMatch(/xAFTER-CLAMP$/);
  await expect(panel.locator('.terminal-error')).toHaveCount(0);
  await input.press('q');
  await expect.poll(echo).toBe(prefix + draft + 'v한글x' + history + 'q');

  // A fresh renderer can retry the stylesheet without restarting the PTY.
  await page.reload();
  await sessions.click();
  await page.route('**/assets/Terminal-*.css', route => route.abort('failed'), { times: 1 });
  await page.locator('.session-item').filter({ hasText: tasks[0].session.name }).click();
  const retry = panel.locator('.terminal-error[role="alert"] button');
  await retry.focus(); await retry.press('Enter');
  await expect(panel.locator('.xterm-rows')).toContainText('TEST TERMINAL');
  await expect(input).toBeFocused();
  assert.equal((await tasks[0].buffer()).generation, tasks[0].before.generation);
}

async function storageFirstLoad({ page, commands }) {
  await expect(page.getByRole('heading', { name: 'Dashboard.', exact: true })).toBeVisible(wait);
  await page.keyboard.press('Meta+3');
  const entry = button(page.locator('.session-notice'), 'Codex conversation storage');
  const sheet = '**/assets/CodexStorage-*.css';
  await page.route(sheet, route => route.abort('failed'), { times: 1 });
  await entry.press('Enter');
  await expect(page.getByRole('dialog').getByRole('alert')).toContainText('Could not load conversation storage');
  await page.keyboard.press('Escape');
  await expect(entry).toBeFocused();

  // Keep the local stylesheet in flight while the user returns to session search.
  let resume;
  const held = new Promise(resolve => { resume = resolve; });
  await page.route(sheet, async route => { await held; await route.fallback(); }, { times: 1 });
  const requested = page.waitForRequest(sheet);
  const search = page.locator('.page[data-page=sessions] .filter-bar input');
  try {
    await entry.click();
    await requested;
    await search.fill('New task');
  } finally { resume(); }
  await page.waitForFunction(() => [...document.styleSheets].some(s => s.href?.includes('/CodexStorage-')));
  await expect(page.locator('.toast')).toHaveCount(0);
  await expect(search).toBeFocused();
  await expect(search).toHaveValue('New task');
  assert.ok(!commands.includes('codexStorage.locations'));
  await search.clear();
  await entry.focus();
  await page.keyboard.press('Meta+1');
}

await withHeadlessUI(async ui => {
  await settings(ui);
  await account(ui);
  await quickJump(ui);
  const id = await work(ui);
  await usage(ui, id);
  await resumeAndStop(ui, id);
  await removeRecentProject(ui);
  await pendingResetDestination(ui);
  await ui.page.reload();
  await expect(ui.page.locator('html[lang=ko] .dashboard-accounts:lang(ko)')).toBeVisible();
  await expect(ui.page.locator('.notification-trigger')).toHaveAccessibleName(/^알림/);
  await reviewedRemoval(ui);
  assert.ok(ui.events.state > 0);
});
await withHeadlessUI(concurrentTerminals);
await withHeadlessUI(async ui => {
  await storageFirstLoad(ui);
  await storageSelection({ ...ui, commands: () => ui.commands });
}, { storage: true });
console.log('PASS: built renderer and preload, three languages, retained settings, owned Codex login, CSV, session stop, five concurrent PTYs after a hidden resize, and mixed device replies on a sixth PTY. Electron IPC and OS UI were not exercised.');
