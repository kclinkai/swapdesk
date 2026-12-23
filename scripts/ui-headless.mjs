import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { expect } from '@playwright/test';
import { calendarTimestamp } from '../shared/calendar-date.ts';
import { unconfirmedResetMessage } from '../shared/reset-credits.ts';
import { scheduleExpectation } from '../shared/schedule-change.ts';
import { claudeUnanswered, claudeUnreported, projectUnavailable } from '../shared/operation-error.ts';
import { withHeadlessUI } from './owned-headless-ui.mjs';
import { storageSelection } from './owned-storage-flow.mjs';

const button = (scope, name) => scope.getByRole('button', { name, exact: true });
const label = (scope, name) => scope.getByLabel(name, { exact: true });
const wait = { timeout: 15000 };

// The saved state reaches the window before the reply. Collect every alert shown until the save ends.
async function alertsWhileSaving(page, type, save) {
  await page.evaluate(type => {
    const host = window.invokeController;
    window.invokeController = async (channel, command, ...rest) => {
      const reply = await host(channel, command, ...rest);
      if (channel !== 'relay:command' || command.type !== type) return reply;
      window.invokeController = host;
      window.dispatchRelayEvent({ type: 'state', snapshot: reply.value });
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return reply;
    };
    const seen = new Set(), collect = () => { for (const node of document.querySelectorAll('main [role=alert], dialog [role=alert]')) seen.add(node.textContent); };
    const observer = new MutationObserver(collect);
    observer.observe(document.body, { childList: true, subtree: true });
    window.finishAlerts = () => { observer.disconnect(); delete window.finishAlerts; return [...seen]; };
  }, type);
  await save();
  return page.evaluate(() => window.finishAlerts());
}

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
    if (locale === 'zh-CN') assert.doesNotMatch(await page.locator('main').evaluate(node => {
      const copy = node.cloneNode(true);
      for (const select of copy.querySelectorAll('select')) select.remove();
      return copy.textContent;
    }), /[가-힣]/);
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
    ['알림', 'alerts'], ['실행과 연결', 'launch'],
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
  assert.deepEqual(await alertsWhileSaving(page, 'settings.update', async () => {
    await button(page, '설정 저장').click();
    await expect(page.getByText('설정을 저장했습니다.', { exact: true })).toBeVisible(wait);
  }), []);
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
  for (const [name, target, query = name] of [['공통 CLI 설정', page.locator('[data-focus=common]')], ['알림', page.locator('[data-focus=alerts]')],
    ['알림', page.locator('[data-focus=alerts]'), '한도 알림'], ['기기 연결', devices.locator('summary')]]) {
    await page.keyboard.press('Meta+k');
    const input = page.getByRole('dialog').getByRole('combobox');
    await input.fill(query);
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

  // Opening another screen from here asks before it drops an unsaved edit.
  const model = label(dialog, '개시 모델'), discard = dialog.getByRole('status').filter({ hasText: '저장하지 않은 변경 사항이 있습니다.' });
  const openTerminal = button(dialog, '터미널 기본 계정 선택');
  await button(card, 'Renamed 설정').click();
  const originalModel = await model.inputValue();
  await model.fill('unsaved-model');
  await openTerminal.click();
  await button(discard, '취소').click();
  await expect(model).toHaveValue('unsaved-model');
  await openTerminal.click();
  await button(discard, '닫기').click();
  await expect(dialog).toHaveAccessibleName('터미널 연동');
  await page.keyboard.press('Escape');
  await button(card, 'Renamed 설정').click();
  await expect(model).toHaveValue(originalModel);
  await model.fill('saved-model');
  assert.deepEqual(await alertsWhileSaving(page, 'account.update', async () => {
    await button(dialog, '설정 저장').click();
    await expect(dialog).toHaveCount(0);
  }), []);
  assert.equal((await snapshot()).accounts[0].schedule.model, 'saved-model');
  await invoke({ type: 'account.update', id: connected.id, schedule: { expected: scheduleExpectation((await snapshot()).accounts[0].schedule), model: originalModel } });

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
  await expect(label(dialog, '작업 이름')).toBeFocused();
  await page.keyboard.down('Enter');
  await page.keyboard.up('Enter');
  await expect(label(dialog, '작업 이름')).toBeFocused();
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
  for (const words of ['앱 삭제', '제거', '분리', 'uninstall', 'delete app', '卸载', '删除应用']) {
    await search.fill(words);
    await expect(dialog.getByRole('option').filter({ hasText: '완전 분리·삭제 준비' })).toBeVisible();
  }
  await search.fill('앱 삭제');
  await dialog.getByRole('option').filter({ hasText: '완전 분리·삭제 준비' }).click();
  await expect(dialog.getByRole('heading', { name: '완전 분리·삭제 준비' })).toBeFocused();
  await expect(button(dialog, '분리할 데이터 확인')).toBeInViewport();
  await page.keyboard.press('Escape');
  await button(page, '빠른 이동').click();
  await search.fill('CLI 기본 계정 선택');
  await dialog.getByRole('option').filter({ hasText: 'CLI 기본 계정 선택' }).click();
  await expect(dialog.getByRole('region', { name: '터미널 기본 계정' }).locator('select:focus, h3:focus')).toHaveCount(1);
  await page.keyboard.press('Escape');
  await button(page, '빠른 이동').click();
  await search.fill('계정');
  await page.keyboard.press('Enter');
  await expect(page.locator('.page-heading h1')).toHaveText('계정.');
  // A limit notification opens the account it names, but never drops an unsaved edit.
  const notified = (await snapshot()).accounts[0], openAccount = () => page.evaluate(id => window.dispatchRelayEvent({ type: 'open-account', id }), notified.id);
  await openAccount();
  await expect(dialog).toHaveAccessibleName(notified.name);
  await expect(dialog.getByRole('heading', { name: '서버에서 제공한 사용량' })).toBeInViewport();
  await label(dialog, '표시 이름').fill('Unsaved');
  await openAccount();
  await expect(label(dialog, '표시 이름')).toHaveValue('Unsaved');
  await page.keyboard.press('Escape');
  await button(dialog.getByRole('status'), '닫기').click();
  await expect(dialog).toHaveCount(0);
  await button(page.locator('header'), '계정 추가').click();
  await label(dialog, '계정 이름').fill('Unsaved');
  await openAccount();
  await expect(label(dialog, '계정 이름')).toHaveValue('Unsaved');
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  // The account of an earlier notification may be off the list. The open dialog stays and says so.
  const removed = '제거한 계정의 알림입니다. 다시 쓰려면 ‘계정 추가’에서 등록하세요.', openRemoved = () => page.evaluate(id => window.dispatchRelayEvent({ type: 'open-account', id }), randomUUID());
  await openAccount();
  await expect(dialog).toHaveAccessibleName(notified.name);
  await openRemoved();
  await expect(dialog).toHaveAccessibleName(notified.name);
  await expect(dialog.locator('.modal-feedback')).toHaveText(removed);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await openRemoved();
  await expect(page.locator('.toast')).toHaveText(removed);
}

// The first account starts with the service whose CLI is installed.
async function firstService({ page, snapshot }) {
  const state = await snapshot(), { publish } = rendererActions(page, state), dialog = page.getByRole('dialog');
  const missing = { available: false, path: '', reason: 'CLI를 찾지 못했습니다. 설치한 뒤 다시 찾거나 실행 파일을 선택하세요.' };
  const note = service => `${service} · ${missing.reason} 계정을 먼저 등록해도 됩니다.`;
  await page.keyboard.press('Meta+1');
  const chosen = async (cli, service, message) => {
    await publish({ ...state, cli: { ...state.cli, ...cli } });
    await button(page, '첫 계정 연결하기').click();
    await expect(dialog.locator('.provider-picker [aria-pressed=true]')).toHaveAccessibleName(service);
    await expect(dialog.getByRole('status')).toHaveText(message ? [message] : []);
  };
  await chosen({ claude: missing }, 'Codex');
  await button(dialog, 'Claude Code').click();
  await expect(dialog.getByRole('status')).toHaveText(note('Claude Code'));
  await page.keyboard.press('Escape');
  await chosen({ codex: missing }, 'Claude Code');
  await page.keyboard.press('Escape');
  await chosen({ claude: missing, codex: missing }, 'Claude Code', note('Claude Code'));
  await page.keyboard.press('Escape');
  // A check that has not finished says nothing about the installation.
  await chosen({ claude: { available: false, path: '' } }, 'Claude Code');
  await page.keyboard.press('Escape');
  await publish();
}

async function work({ page, root, snapshot, invoke, commands, events }) {
  const [profile] = (await snapshot()).accounts;
  await page.keyboard.press('Meta+3');
  const search = label(page, '작업 세션 검색');
  await search.fill('Does not match the new work');
  await button(page.locator('nav'), '계정 1').click();
  writeFileSync(join(profile.directory, '.fixture-token-usage.json'),
    JSON.stringify({ model: 'gpt-6.1-sol', input: 1000, output: 100, cacheRead: 200 }));
  const launch = button(page.locator('.account-card'), '새 작업');
  const dialog = page.getByRole('dialog');
  const size = page.viewportSize();
  await page.setViewportSize({ width: 490, height: 350 });
  await launch.press('Enter');
  const name = label(dialog, '작업 이름');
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
  await expect(label(dialog, '작업 이름')).toBeFocused();
  await label(dialog, '작업 이름').fill('Headless work');
  // A folder name can end in a space. A picked one is sent as it is.
  const folder = label(dialog, '프로젝트 폴더'), { hold, reply } = rendererActions(page);
  // Without a recent project, the first work never starts in the whole home folder by itself.
  await expect(folder).toHaveValue('');
  await expect(dialog).toContainText('프로젝트 폴더를 먼저 선택하거나 입력하세요.');
  await expect(button(dialog, '작업 시작')).toBeDisabled();
  const requested = async () => {
    await hold('session.start');
    await button(dialog, '작업 시작').click();
    const { cwd, typedCwd } = await page.evaluate(() => window.replyToAction(null, { code: 'failed', message: 'Not started', retryable: true }));
    return { cwd, typedCwd };
  };
  await hold('directory.pick');
  await button(dialog, '선택').click();
  await reply(join(root, 'Space '));
  await expect(folder).toHaveValue(join(root, 'Space '));
  assert.deepEqual(await requested(), { cwd: join(root, 'Space '), typedCwd: undefined });
  await folder.fill(' ~/Typed ');
  assert.deepEqual(await requested(), { cwd: join(root, 'Typed '), typedCwd: true });
  await folder.fill(join(root, 'unselected'));
  await button(dialog, '선택').click();
  await expect(label(dialog, '프로젝트 폴더')).toHaveValue(root);
  await button(dialog, '작업 시작').click();
  await expect(dialog).toHaveCount(0, wait);
  const panel = page.locator('.terminal-panel:visible > div:not([hidden])');
  await expect(search).toHaveValue('');
  const input = panel.locator('.xterm-helper-textarea');
  await expect(input).toBeFocused(wait);
  await expect(panel.locator('.xterm-rows')).toContainText('TEST TERMINAL', wait);
  const session = async () => (await snapshot()).sessions.find(s => s.kind === 'work');
  const current = await session();
  assert.equal(current.accountId, profile.id);
  assert.equal(current.cwd, root);
  const count = events.terminal;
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
  await analytics.locator('summary').filter({ hasText: '공식 API 단가 보기' }).click();
  const rates = analytics.getByRole('region', { name: '공식 API 단가 보기', exact: true }).locator('td');
  await expect(rates.filter({ hasText: '$' }).first()).toBeVisible();
  assert.deepEqual((await rates.allTextContents()).filter(text => /\.\d{7}/.test(text)), []);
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
  await expect(page.locator('.terminal-panel:visible > div:not([hidden]) .xterm-helper-textarea')).toBeFocused();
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
    assert.equal(commands.filter(c => c === type).length, type === 'account.update' ? 10 : 1, type);
}

async function removeRecentProject({ page, root, snapshot, commands }) {
  const dialog = page.getByRole('dialog');
  await expect(dialog).toHaveCount(0);
  await button(page.locator('header'), '새 작업').click();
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
  await secondClick(button(dialog, '작업 시작'));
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
  state.scheduleUsed = true;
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

async function firstScheduleEnable(page, state) {
  const { publish, hold, reply } = rendererActions(page, state);
  const [account] = state.accounts;
  account.name = 'First schedule';
  const off = { ...account.schedule, enabled: false, state: 'off', nextRunAt: null, error: undefined };
  const dialog = page.getByRole('dialog', { name: '자동 개시를 켤까요?', exact: true });
  const waiting = () => page.evaluate(() => !!window.replyToAction);
  for (const [shortcut, selector] of [['Meta+1', '.table-auto'], ['Meta+5', '.automation-row']]) {
    delete state.scheduleUsed;
    account.schedule = { ...off };
    await publish();
    await page.keyboard.press(shortcut);
    const toggle = page.locator(selector).getByRole('switch');
    await hold('schedule.update');
    await toggle.click();
    await expect(dialog).toContainText(`주간 한도가 리셋될 때마다 ${account.name} 계정에서 짧은 메시지를 자동으로 보냅니다. 보낼 때마다 구독 사용량을 씁니다.`);
    await button(dialog, '취소').click();
    await expect(dialog).toHaveCount(0);
    await expect(toggle).not.toBeChecked();
    assert.equal(await waiting(), false);
    await toggle.click();
    await button(dialog, '확인').click();
    Object.assign(state, { scheduleUsed: true });
    account.schedule = { ...off, enabled: true, state: 'waiting' };
    assert.equal((await reply()).enabled, true);
    await publish();
    await expect(dialog).toHaveCount(0);
    await expect(toggle).toBeChecked();
    account.schedule = { ...off };
    await publish();
    await hold('schedule.update');
    await toggle.click();
    assert.equal((await reply()).enabled, true);
    await expect(dialog).toHaveCount(0);
  }
  delete state.scheduleUsed;
  await publish();
  await page.locator('.automation-row .model-chip').click();
  const details = page.getByRole('dialog', { name: account.name, exact: true });
  await details.getByRole('checkbox', { name: /주간 자동 개시/ }).check();
  await hold('account.update');
  await button(details, '설정 저장').click();
  await expect(dialog).toContainText('구독 사용량을 씁니다.');
  await button(dialog, '취소').click();
  await expect(details.getByRole('checkbox', { name: /주간 자동 개시/ })).toBeChecked();
  assert.equal(await waiting(), false);
  await button(details, '설정 저장').click();
  await button(dialog, '확인').click();
  assert.equal((await reply()).schedule.enabled, true);
  await expect(page.getByRole('dialog')).toHaveCount(0);
}

/** Claude reports no 5-hour limit. That is normal, so nothing about starts looks like a problem. */
async function unreportedShortReset(page, state) {
  const { publish } = rendererActions(page, state);
  const [account] = state.accounts, reason = '이 계정에는 5시간 한도가 없어 자동 개시가 필요 없습니다.';
  Object.assign(state, { scheduleUsed: true, sessions: [], active: {} });
  Object.assign(account, { name: 'Unreported reset', provider: 'claude', usage: { ...account.usage, source: 'claude', error: undefined, updatedAt: Date.now(), windows: [{ key: 'seven_day', label: '주간', usedPercent: 56, resetsAt: Date.now() + 172800000 }] } });
  account.schedule = { ...account.schedule, enabled: false, state: 'off', nextRunAt: null, lastRunAt: null, error: undefined };
  await publish();
  await page.keyboard.press('Meta+1');
  const toggle = selector => page.locator(selector).getByRole('switch', { name: /^Unreported reset/ });
  await expect(toggle('.table-auto')).toBeDisabled();
  await expect(toggle('.table-auto')).toHaveAttribute('title', new RegExp(reason));
  // An earlier start that failed changes nothing here either.
  for (const left of [{ enabled: false, state: 'off' }, { enabled: false, state: 'uncertain' }, { enabled: false, state: 'error' }, { enabled: true, state: 'waiting' }]) {
    Object.assign(account.schedule, left); await publish();
    await page.keyboard.press('Meta+1');
    const cell = page.locator('tr', { has: page.locator('.table-account', { hasText: account.name }) }).locator('.table-auto');
    await expect(cell.locator('.start-summary')).toHaveText('필요 없음');
    await expect(cell.locator('.blocked-action-mark, button.start-summary, .icon')).toHaveCount(0);
    await page.keyboard.press('Meta+2');
    const card = page.locator('.account-card', { hasText: account.name });
    await expect(card.locator('.card-meta')).toContainText('자동 개시 필요 없음');
    await expect(card.locator('.start-warning')).toHaveCount(0);
    await page.keyboard.press('Meta+5');
    const row = page.locator('.automation-row', { hasText: account.name });
    await expect(row.getByText(reason, { exact: true })).toHaveCount(1);
    await expect(row.locator('.table-account')).toContainText('5시간 한도 없음');
    await expect(row).not.toContainText(/확인 필요|실행 중단|대기/);
    await expect(row.locator('.inline-error')).toHaveCount(0);
  }
  Object.assign(account.schedule, { enabled: false, state: 'off' }); await publish();
  await page.keyboard.press('Meta+5');
  await expect(toggle('.automation-row')).toBeDisabled();
  await expect(page.locator('.automation-row')).toContainText(reason);
  await page.locator('.automation-row .model-chip').click();
  const details = page.getByRole('dialog', { name: account.name, exact: true });
  await expect(details).toContainText(reason);
  await expect(details.getByRole('checkbox', { name: /5시간 자동 개시/ })).toBeDisabled();
  await expect(button(details, '지금 한 번 개시')).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(details).toHaveCount(0);
}

async function signedOutAccount(page, state) {
  const { publish, hold, reply } = rendererActions(page, state);
  const [account] = state.accounts, checked = Date.now();
  const missing = '로그인이 필요합니다.';
  Object.assign(account, { name: 'Signed out', auth: 'signed-out', authError: missing });
  account.usage = { ...account.usage, updatedAt: checked, error: missing };
  state.sessions = [];
  await publish();
  await page.keyboard.press('Meta+1');
  const row = page.locator('.dashboard-accounts tbody tr');
  await expect(row.locator('.table-weekly')).toHaveText('로그인 필요');
  await expect(page.locator('.dashboard-accounts')).not.toContainText('조회 실패');
  const login = async control => {
    await hold('account.login');
    await control.click();
    await page.waitForFunction(() => !!window.replyToAction);
    const session = { id: randomUUID(), accountId: account.id, name: 'Signed out 로그인', provider: account.provider,
      kind: 'login', cwd: account.directory, nativeId: null, transcript: null, state: 'stopped', loginState: 'checking', startedAt: Date.now() };
    state.sessions = [session];
    await publish();
    assert.deepEqual(await reply(session), { type: 'account.login', id: account.id });
    await expect(page.locator('.session-item.selected')).toContainText('Signed out');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    state.sessions = [];
    await publish();
  };
  await login(page.locator('.work-summary .attention'));
  const details = page.getByRole('dialog', { name: account.name, exact: true });
  const open = async () => { await page.keyboard.press('Meta+1'); await button(row, 'Signed out Codex 설정').click(); };
  await open();
  await expect(details).toContainText('로그인이 필요합니다. 로그인하면 사용량을 조회합니다.');
  await expect(details).not.toContainText('조회 실패');
  await expect(details).not.toContainText('아직 확인하지 못했습니다');
  const signIn = button(details, '로그인 연결');
  await expect(signIn).toBeInViewport({ ratio: 1 });
  await login(signIn);

  // A failed read after an earlier success must not say that usage was never read.
  Object.assign(account, { auth: 'connected', authError: undefined });
  account.usage.error = 'network error';
  await publish();
  await open();
  await expect(details).toContainText('조회 실패');
  await expect(details).toContainText('지금 표시할 잔여량이 없습니다.');
  await expect(details).toContainText('마지막으로 성공한 사용량 조회: ');
  await expect(details).not.toContainText('아직 확인하지 못했습니다');
  await expect(signIn).toHaveCount(0);
  await page.keyboard.press('Escape');
  // Details still explain a login that was found but could not be used.
  Object.assign(account, { auth: 'error', authError: '등록한 계정과 다른 로그인입니다.' });
  await publish();
  await page.locator('.work-summary .attention').click();
  await expect(details).toContainText('등록한 계정과 다른 로그인입니다.');
  await page.keyboard.press('Escape');
}

async function reopenSetupGuide(page, state) {
  const { publish } = rendererActions(page, state);
  const [account] = state.accounts;
  Object.assign(account, { name: 'Unfinished', auth: 'connected', authError: undefined });
  Object.assign(state, { sessions: [], recentProjects: [] });
  await publish();
  const reopen = button(page.locator('.topbar'), '시작 안내');
  const guide = page.getByRole('region', { name: 'Unfinished 시작 안내' });
  for (const shortcut of ['Meta+1', 'Meta+2']) {
    await page.keyboard.press(shortcut);
    await expect(guide).toHaveCount(0);
    await reopen.press('Enter');
    await expect(guide.getByRole('status', { name: 'Unfinished · 3단계 중 3단계 · 첫 작업 시작' })).toBeFocused();
    await expect(reopen).toHaveCount(0);
    await button(guide, '나중에 하기').press('Enter');
    await expect(page.locator('.page-heading h1')).toBeFocused();
    await expect(reopen).toBeVisible();
  }
  // The guide ends with the first work, even after its record is deleted.
  state.recentProjects = [{ cwd: account.directory, lastUsedAt: Date.now() }];
  await publish();
  await expect(reopen).toHaveCount(0);
}

async function focusAfterReadback(page, state) {
  const { publish, hold, reply } = rendererActions(page, state);
  const project = folder => join(state.home, folder, 'Workspace');
  state.recentProjects = ['first', 'second', 'third'].map(folder => ({ cwd: project(folder), lastUsedAt: Date.now() }));
  const first = state.accounts[0], dialog = page.getByRole('dialog');
  state.active = {};
  await publish();
  await page.locator('nav').getByRole('button', { name: /^작업 세션/ }).click();
  await button(page.locator('header'), '새 작업').click();
  const compare = button(dialog, `${first.name} · 계정 비교`);
  await compare.click();
  const search = label(dialog, '계정 검색');
  await search.press('ArrowDown');
  await expect(dialog.locator('.launch-option button').first()).toBeFocused();
  first.auth = 'signed-out'; await publish();
  await expect(search).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(compare).toBeFocused();
  await expect(button(dialog, '작업 시작')).toBeDisabled();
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
  // A saved account that an installed integration does not use shows how to apply it.
  const apply = dialog.getByRole('region', { name: '터미널 기본 계정' }).getByText('계정을 선택하면 설치된 터미널 연동이 다시 켜지고 새 CLI에 적용됩니다.');
  await expect(apply).toHaveCount(0);
  const connected = { ...state.terminalIntegration, installed: true, registered: true, routing: 'native', routingByProvider: { claude: 'native', codex: 'native' } };
  await publish({ ...state, terminalIntegration: connected });
  await expect(apply).toBeVisible();
  await publish({ ...state, terminalIntegration: { ...connected, routing: 'mixed', routingByProvider: { claude: 'native', codex: 'managed' } } });
  await expect(apply).toHaveCount(0);
  await publish();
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
  await expect(rows.first().locator('.table-short')).toHaveText('5시간 한도 없음');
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
  const reported = { ...depleted, provider: 'claude', usage: { ...depleted.usage, source: 'claude', windows: [
    { ...depleted.usage.windows[0], key: 'seven_day' },
  ] } };
  const claude = { ...recent, active: { claude: preferred.id }, accounts: [reported, first] };
  await publish({ ...claude, accounts: [{ ...reported, usage: { ...reported.usage, windows: [], source: 'none', updatedAt: null } }, first] });
  await expect(another).toContainText(preferred.name);
  await expect(another).not.toContainText('0% 남음');
  const claudeRow = rows.filter({ hasText: preferred.name });
  await expect(claudeRow.locator('.table-weekly')).toHaveText('조회 필요');
  await publish(claude);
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
  const newSession = button(page.locator('header'), '새 작업');
  await expectDraft(newSession, preferred);
  await label(page, '작업 세션 검색').fill('');
  await expectDraft(button(page.locator('.quiet-empty'), '새 작업 시작'), preferred);
  const failed = { ...previousWork, accountId: first.id, state: 'error', error: 'Missing original' };
  const latest = join(state.home, 'unrelated');
  state.recentProjects = [{ cwd: latest, lastUsedAt: Date.now() }];
  await publish({ ...state, sessions: [failed] });
  await page.locator('.session-item').click();
  await button(page, '새 작업 시작').click();
  await expect(page.locator('.launch-form select')).toHaveValue(first.id);
  await expect(page.locator('#launch-cwd')).toHaveValue(failed.cwd);
  await page.keyboard.press('Escape');
  await newSession.click();
  await expect(page.locator('.launch-form select')).toHaveValue(preferred.id);
  await expect(page.locator('#launch-cwd')).toHaveValue(latest);
  await page.keyboard.press('Escape');
  // A missing folder is no reason to leave the conversation. Nothing changes until the chosen folder is confirmed.
  const missing = { ...failed, cwd: join(state.home, 'project'), state: 'stopped', error: projectUnavailable }, moved = join(state.home, 'moved');
  const gone = { ...state, sessions: [missing] }, { park, fail } = failLater(page, gone);
  await publish(gone);
  const panel = page.locator('.terminal-panel > div:not([hidden])');
  await expect(button(panel, '새 작업 시작')).toHaveCount(0);
  await expect(panel.getByRole('alert')).toContainText('기존 프로젝트 폴더가 원래 위치에 없습니다.');
  await hold('session.restart');
  await button(panel, '재접속').click();
  await park('folder');
  assert.deepEqual(await fail('folder', projectUnavailable), { type: 'session.restart', id: failed.id });
  await expect(page.locator('main [role=alert]')).toHaveCount(1);
  const from = commands.length;
  for (const path of [null, moved]) {
    await hold('directory.pick');
    await button(panel, '새 위치 고르기').click();
    assert.deepEqual(await reply(path), { type: 'directory.pick' });
    if (!path) await expect(page.getByRole('dialog')).toHaveCount(0);
  }
  const move = page.getByRole('dialog');
  await expect(move.locator('code')).toHaveText(['~/project', '~/moved']);
  assert.ok(!commands.slice(from).includes('session.restart'));
  await hold('session.restart');
  await button(move, '재접속해서 이어가기').click();
  assert.deepEqual(await reply({ ...missing, cwd: moved, state: 'idle', error: undefined }), { type: 'session.restart', id: failed.id, cwd: moved });
  await expect(move).toHaveCount(0);
  // Its own account cannot reconnect, but another one can continue the work once the folder is right.
  const owner = state.accounts.find(item => item.id === failed.accountId), { auth } = owner;
  owner.auth = 'signed-out';
  await publish(gone);
  await expect(button(panel, '재접속')).toBeDisabled();
  await hold('directory.pick');
  await button(panel, '새 위치 고르기').click();
  await reply(moved);
  await hold('session.relocate');
  await button(move, '위치 변경').click();
  assert.deepEqual(await reply({ ...gone, sessions: [{ ...missing, cwd: moved, error: undefined }] }), { type: 'session.relocate', id: failed.id, cwd: moved });
  await expect(move).toHaveCount(0);
  owner.auth = auth;
  // An interrupted switch continues from its history, also in the new location.
  await publish({ ...gone, switchOperations: [{
    id: randomUUID(), previewId: randomUUID(), targetId: preferred.id, provider: failed.provider, revision: 1, createdAt: 1, updatedAt: 1, status: 'recovery-required',
    entries: [{ sessionId: failed.id, name: failed.name, source: { accountId: failed.accountId, nativeId: null, transcript: null }, phase: 'recovery-required' }],
  }] });
  await expect(button(panel, '재접속')).toBeDisabled();
  await hold('directory.pick');
  await button(panel, '새 위치 고르기').click();
  await reply(moved);
  await expect(move).toContainText('작업 전환 기록에서 계정을 고르면 새 위치에서 이어집니다.');
  await hold('session.relocate');
  await button(move, '위치 변경').click();
  assert.deepEqual(await reply(gone), { type: 'session.relocate', id: failed.id, cwd: moved });
  await expect(move).toHaveCount(0);
  await publish({ ...state, sessions: [failed] });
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

async function wholeTableHeadings(page, state) {
  const { publish } = rendererActions(page, state);
  const size = page.viewportSize(), [account] = state.accounts;
  const now = Date.now(), evening = new Date(now + 5 * 86_400_000).setHours(22, 58), limit = (key, label, resetsAt) => ({ key, label, usedPercent: 40, resetsAt });
  Object.assign(state, { settings: { ...state.settings, language: 'en' }, accounts: [
    { ...account, usage: { ...account.usage, source: 'codex', updatedAt: now, windows: [limit('codex:primary:300', '5시간', now + 50 * 60_000), limit('codex:secondary:10080', '주간', evening)] } },
    { ...account, id: randomUUID(), provider: 'claude', name: 'Claude', slug: 'claude', directory: account.directory.replace('codex', 'claude'),
      usage: { ...account.usage, source: 'claude', updatedAt: now, windows: [limit('seven_day', '주간', evening), limit('seven_day_fable', 'Fable', evening)] } }] });
  await publish();
  await page.keyboard.press('Meta+1');
  const headings = page.locator('.dashboard-accounts thead th');
  for (const width of [980, 1130, 1280]) {
    await page.setViewportSize({ width, height: 700 });
    await expect(headings.nth(4)).toHaveText('Automatic starts');
    await expect(headings.last()).toContainText('Fable');
    assert.deepEqual(await headings.evaluateAll(cells => cells.flatMap(cell => {
      const text = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT), split = [];
      while (text.nextNode()) for (const { 0: word, index } of text.currentNode.data.matchAll(/\S+/g)) {
        if (!text.currentNode.parentElement.checkVisibility()) continue;
        const range = document.createRange();
        range.setStart(text.currentNode, index); range.setEnd(text.currentNode, index + word.length);
        const box = range.getBoundingClientRect(), edge = cell.getBoundingClientRect();
        if (range.getClientRects().length > 1 || box.left < edge.left - 0.5 || box.right > edge.right + 0.5) split.push(word);
      }
      return split;
    })), [], `${width}`);
    // Every reset shows its whole time.
    const resets = page.locator('.dashboard-accounts .table-quota time');
    await expect(resets).toHaveCount(4);
    assert.deepEqual(await resets.evaluateAll(times => times.filter(time => time.scrollWidth > time.clientWidth).map(time => time.textContent)), [], `${width}`);
  }
  await page.setViewportSize(size);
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

  // Checks that failed for several accounts in one round are one alert. One failure keeps its reason and its button.
  const owners = Array.from({ length: 10 }, (_, i) => ({ ...codex, provider: 'claude', id: randomUUID(), name: 'Claude ' + i, directory: join(state.home, '.claude-failed-' + i) }));
  const failed = (count, message = claudeUnreported) => ({ ...state, accounts: [codex, ...owners], notifications: owners.slice(0, count).map(owner => ({
    id: randomUUID(), at: Date.now(), accountId: owner.id, kind: 'usage', message, read: false, dismissed: false,
  })) });
  await publish(failed(1));
  await bell.press('Enter');
  const row = list.locator('article');
  await expect(row).toHaveText(/Claude 0 · 사용량 조회 확인/);
  await expect(row).toContainText(claudeUnreported);
  await expect(check).toHaveCount(1);
  await publish(failed(10));
  await expect(bell).toHaveAccessibleName('알림 · 읽지 않음 1개');
  await expect(row).toHaveCount(1);
  await expect(row).toContainText('계정 10개 · 사용량 조회 확인');
  await expect(row).toContainText('인터넷 연결을 확인한 뒤 전체 새로고침(⇧⌘R)을 실행하세요.');
  await expect(row).toContainText(owners.map(owner => owner.name).join(' · '));
  await expect(row).not.toContainText('이 계정으로 다시 로그인하세요');
  await page.screenshot({ animations: 'disabled', path: 'artifacts/ui/headless-failed-checks.png' });
  // A macOS question stops every check, so its answer stays the advice.
  await publish(failed(10, claudeUnanswered));
  await expect(row).toHaveCount(1);
  await expect(row).toContainText(claudeUnanswered);
  await expect(row).not.toContainText('인터넷 연결');
  await publish({ ...failed(0) });
  await expect(row).toHaveCount(0);
  await expect(bell).toHaveAccessibleName('알림');
  await page.keyboard.press('Escape');
  await publish();
}

async function savedSettingsFocus(page, state) {
  const { publish, hold, reply } = rendererActions(page, state);
  const refuse = () => page.evaluate(() => { window.replyToAction(undefined, { code: 'failed', message: 'Refused', retryable: true }); });
  Object.assign(state.settings, { terminalScreenReaderMode: 'auto' });
  Object.assign(state.appearance, { density: 'comfortable' });
  await publish();
  await page.keyboard.press('Meta+8');
  const mode = label(page, '터미널 화면 읽기'), density = label(page, '화면 밀도'), devices = page.locator('.device-settings');
  if (!await devices.evaluate(panel => panel.open)) await devices.locator('summary').press('Enter');
  const forms = [
    { form: page.locator('form').filter({ has: mode }), save: '설정 저장', type: 'settings.update', result: '설정을 저장했습니다.',
      edit: () => mode.selectOption('on'), saved: () => { state.settings.terminalScreenReaderMode = 'on'; } },
    { form: page.locator('.appearance-panel'), save: '화면 설정 저장', type: 'appearance.update', result: '화면 설정을 적용했습니다.',
      edit: () => density.selectOption('compact'), saved: () => { state.appearance.density = 'compact'; } },
    { form: devices.locator('form').first(), save: '기기 설정 저장', type: 'devices.configure', result: '기기 연결 설정을 저장했습니다.',
      edit: () => label(devices, '이 기기 이름').fill('Desk'), saved: () => { state.devices.name = 'Desk'; } },
  ];
  for (const { form, save, type, result, edit, saved } of forms) {
    const submit = button(form, save), message = form.locator('[data-result]').filter({ hasText: result });
    await edit();
    // A refused save can be repeated from the same button.
    await hold(type);
    await submit.press('Enter');
    await expect(form.locator('button[aria-busy=true]')).toBeVisible();
    // The app reads the devices again after a refused device command.
    if (type === 'devices.configure') await hold('snapshot');
    await refuse();
    if (type === 'devices.configure') { await page.waitForFunction(() => !!window.replyToAction); await reply(); }
    await expect(form.getByRole('alert')).toContainText('Refused');
    await expect(submit).toBeFocused();
    // A finished save has nothing left to press, so its result takes focus.
    await hold(type);
    await page.keyboard.press('Enter');
    saved();
    await publish();
    await reply();
    await expect(submit).toBeDisabled();
    await expect(message).toBeFocused();
    await expect(message).toBeInViewport({ ratio: 0.99 });
    // Someone who moved on while it was saving stays where they are.
    state.settings.terminalScreenReaderMode = 'auto'; state.appearance.density = 'comfortable'; state.devices.name = 'Home';
    await publish();
    await edit();
    await expect(message).toHaveCount(0);
    await hold(type);
    await submit.press('Enter');
    const elsewhere = page.locator('nav [aria-keyshortcuts="Meta+1"]');
    await elsewhere.focus();
    saved();
    await publish();
    await reply();
    await expect(submit).toBeDisabled();
    await expect(elsewhere).toBeFocused();
  }
  // A search for the CLI leaves its button enabled again.
  const search = button(forms[0].form, 'CLI 다시 찾기');
  await hold('cli.refresh');
  await search.press('Enter');
  await expect(search).toBeDisabled();
  await reply();
  await expect(search).toBeFocused();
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
    const review = item => devices.getByRole('group', { name: item.name + ' 연결 해제' });
    await first.press('Enter');
    await expect(review(items[0])).toContainText('남');
    await button(review(items[0]), '취소').press('Enter');
    await expect(review(items[0])).toHaveCount(0);
    await expect(first).toBeFocused();
    await first.press('Enter');
    await next.press('Enter');
    await expect(review(items[0])).toHaveCount(0);
    const confirm = button(review(items[1]), '연결 해제');
    await next.focus();
    await page.keyboard.press('Tab');
    await page.keyboard.down('Space');
    await page.keyboard.press('Tab');
    await expect(confirm).toBeFocused();
    await page.keyboard.down('Space');
    await page.keyboard.up('Space');
    assert.equal(await page.evaluate(() => !!window.replyToAction), false);
    await confirm.hover();
    await page.mouse.down({ clickCount: 2 });
    await page.mouse.up({ clickCount: 2 });
    assert.equal(await page.evaluate(() => !!window.replyToAction), false);
    await confirm.press('Enter');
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
    await expect(dialog).toContainText(installing ? '~/.zshrc에서 SwapDesk가 추가한 부분만 지워' : '연동을 켜면 ~/.zshrc에 SwapDesk 설정을 추가합니다.');
    const complete = dialog.getByRole('status').filter({ hasText: installing ? '셸 설정 파일을 설치했습니다.' : '셸 연동을 제거했습니다.' });
    await expect(complete).toBeVisible();
    if (installing) {
      // Only services with a registered account are listed.
      assert(state.accounts.every(account => account.provider === 'codex'));
      await expect(complete).toContainText('Codex: 지금은 기본 CLI로 실행됩니다.');
      await expect(complete).not.toContainText('Claude Code');
      await publish({ ...applied, active: { ...state.active, codex: state.accounts[0].id },
        terminalIntegration: { ...applied.terminalIntegration, routing: 'mixed', routingByProvider: { claude: 'native', codex: 'managed' } } });
      await expect(complete).toContainText(`새 터미널부터 이 계정을 사용합니다: Codex · ${state.accounts[0].name}`);
      await expect(complete).not.toContainText('지금은 기본 CLI로 실행됩니다.');
    }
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
  // The question arrives without a changed work entry, so only the waiting list can refresh it.
  state.waitingSessions = [work.id];
  await reuse();
  await expect(row).toContainText('Needs your response');
  delete state.waitingSessions;
  await reuse();
  await expect(row).toContainText('Working');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Meta+3');
  const listed = page.locator(`.session-item[data-session-id="${work.id}"]`), filter = page.getByLabel('Search work sessions', { exact: true });
  await expect(listed).toBeVisible();
  await filter.fill('needs your response'); await expect(listed).toHaveCount(0);
  state.waitingSessions = [work.id];
  await reuse();
  await expect(listed).toBeVisible();
  await filter.fill('');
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
  first.usedAt = first.startedAt + 1;
  const second = { ...first, id: randomUUID(), startedAt: first.startedAt - 3600000, usedAt: undefined };
  state.sessions.push(...Array.from({ length: 7 }, (_, i) => ({
    ...first, id: randomUUID(), cwd: join(state.home, 'Separate ' + i), usedAt: undefined,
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
    state.sessions.push({ ...work, id: randomUUID(), name: 'Prior work ' + i, cwd: state.recentProjects[0].cwd, startedAt: Date.now() + i });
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
  await expect(selected).toContainText('Prior work 7');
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
  await expect(selected).toContainText('Prior work 7');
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

async function folderDefaults(page, state) {
  const { publish, hold, reply, park, fail } = failLater(page, state);
  const [first] = state.accounts, dialog = page.getByRole('dialog');
  const second = { ...first, id: randomUUID(), name: 'Second', directory: join(state.home, '.codex-second') };
  const team = join(state.home, 'team'), app = join(team, 'app'), teammate = join(state.home, 'teammate');
  const account = label(dialog, '계정'), folder = label(dialog, '프로젝트 폴더'), reading = dialog.locator('.folder-default [role=status]');
  const set = button(dialog, '선택한 계정을 이 폴더의 기본으로 지정'), tag = dialog.getByText('폴더 기본 계정', { exact: true }), once = dialog.getByText('이번 작업만', { exact: true });
  const recent = path => dialog.locator('.recent-path').filter({ hasText: path }).click();
  const open = () => button(page.locator('header'), '새 작업').click();
  state.accounts.push(second);
  state.active = { codex: first.id };
  state.recentProjects = [app, teammate].map(cwd => ({ cwd, lastUsedAt: Date.now() }));
  state.folderAccounts = [{ cwd: team, accountId: second.id }];
  await publish();
  await page.keyboard.press('Meta+3');
  await open();
  await expect(account).toHaveValue(second.id);
  await expect(tag).toBeVisible();
  await expect(reading).toHaveText('상위 폴더 ~/team의 기본 계정 · Second');
  await expect(set).toHaveCount(0);
  await recent('~/teammate');
  await expect(account).toHaveValue(first.id);
  await expect(tag).toHaveCount(0);
  await expect(reading).toHaveCount(0);
  await folder.fill('~/team/other');
  await expect(account).toHaveValue(second.id);

  // A link is known only after the app reads the folder. Nothing starts with the earlier account.
  await hold('folder.resolve');
  await folder.fill('~/link');
  await expect(account).toHaveValue(first.id);
  await button(dialog, '작업 시작').click();
  await expect(button(dialog, '창만 닫기')).toBeVisible();
  assert.deepEqual(await reply(app), { type: 'folder.resolve', cwd: join(state.home, 'link') });
  await expect(account).toHaveValue(second.id);
  await expect(reading).toHaveText('상위 폴더 ~/team의 기본 계정 · Second');
  await expect(button(dialog, '작업 시작')).toBeEnabled();
  await hold('session.start');
  await button(dialog, '작업 시작').click();
  await park('startWork');
  const started = await fail('startWork', 'Not started');
  assert.deepEqual([started.id, started.cwd], [second.id, join(state.home, 'link')]);

  // The user's own choice stays when the folder changes.
  await recent('~/teammate');
  await account.selectOption(second.id);
  await recent('~/team/app');
  await account.selectOption(first.id);
  await recent('~/teammate');
  await recent('~/team/app');
  await expect(account).toHaveValue(first.id);
  await expect(tag).toHaveCount(0);
  await expect(reading).toHaveText('상위 폴더 ~/team의 기본 계정 · Second');
  await expect(once).toBeVisible();
  await hold('folder.account.set');
  await set.press('Enter');
  const parent = state.folderAccounts;
  state.folderAccounts = [...parent, { cwd: app, accountId: first.id }];
  assert.deepEqual(await reply(), { type: 'folder.account.set', id: first.id, cwd: app });
  await publish();
  await expect(reading).toHaveText(`이 폴더의 기본 계정 · ${first.name}`);
  await expect(set).toHaveCount(0);
  await expect(tag).toBeVisible();
  await expect(once).toHaveCount(0);
  const clear = button(dialog, '~/team/app 기본 계정 지정 해제');
  await expect(clear).toBeFocused();
  await hold('folder.account.clear');
  await page.keyboard.press('Enter');
  state.folderAccounts = parent;
  assert.deepEqual(await reply(), { type: 'folder.account.clear', cwd: app });
  await publish();
  await expect(reading).toHaveText('상위 폴더 ~/team의 기본 계정 · Second');
  await expect(button(dialog, '~/team 기본 계정 지정 해제')).toBeFocused();
  await page.keyboard.press('Escape');

  // An assigned account that cannot start stays selected with its reason.
  second.auth = 'signed-out'; await publish();
  await open();
  await expect(account).toHaveValue(second.id);
  await expect(button(dialog, '작업 시작')).toBeDisabled();
  await expect(button(dialog, '작업 시작')).toHaveAccessibleDescription(/로그인/);
  await page.keyboard.press('Escape');
  second.auth = 'connected'; await publish();

  await page.keyboard.press('Meta+1');
  const suggested = page.locator('.work-new');
  await expect(suggested).toHaveAccessibleName('새 작업 · Second');
  await suggested.click();
  await expect(account).toHaveValue(second.id);
  await page.keyboard.press('Escape');

  // Work opened from an account uses that account in every folder.
  await page.keyboard.press('Meta+2');
  await button(page.locator('.account-card').filter({ has: page.getByRole('heading', { name: first.name, exact: true }) }), '새 작업').click();
  await expect(folder).toHaveValue(app);
  await expect(account).toHaveValue(first.id);
  await recent('~/teammate');
  await recent('~/team/app');
  await expect(account).toHaveValue(first.id);
  await page.keyboard.press('Escape');

  // A narrow dialog has room for the whole service and account name in its heading.
  const size = page.viewportSize();
  Object.assign(first, { provider: 'claude', name: 'me', email: null });
  state.cli.claude = state.cli.codex; state.sessions = []; state.active = {}; state.folderAccounts = [];
  await publish();
  await page.setViewportSize({ width: 700, height: 700 });
  await button(page.locator('.account-card').filter({ has: page.getByRole('heading', { name: 'me', exact: true }) }), '새 작업').click();
  const target = dialog.locator('.modal-heading .launch-target');
  await expect(target).toHaveText('Claude Code · me');
  await expect.poll(() => target.locator('> *').evaluateAll(parts => parts.filter(part => part.scrollWidth > part.clientWidth).map(part => part.textContent))).toEqual([]);
  await page.keyboard.press('Escape');
  await page.setViewportSize(size);
}

async function similarAccounts(page, state) {
  const { publish, hold, reply } = rendererActions(page, state);
  const [first] = state.accounts, dialog = page.getByRole('dialog'), viewport = page.viewportSize();
  const nav = index => page.locator('nav').getByRole('button').nth(index - 1).click();
  const profile = (name, slug, rest = {}) => ({ ...first, id: randomUUID(), provider: 'claude', name, slug, directory: join(state.home, `.claude-${slug}`), email: `${slug}@example.com`, identity: slug, manualCredits: [], ...rest });
  const quarter = number => `Company shared account for the frontend checkout renewal project (until 2026 Q${number})`;
  const organization = name => ({ email: 'kim@example.com', organization: { id: name, name } });
  state.accounts = [profile('work', 'work', organization('Company Korea')), profile('work', 'work-2', organization('Company Japan')), profile(quarter(3), 'q3'),
    profile(quarter(4), 'company-shared-account-for-the-frontend-checkout-renewal-project-until-2026-q4'),
    profile(quarter(4), 'company-shared-account-for-the-frontend-checkout-renewal-project-until-2026-q4', { provider: 'codex', directory: join(state.home, '.codex-company-shared-account-for-the-frontend-checkout-renewal-project-until-2026-q4') })];
  const [korea, japan, third, fourth] = state.accounts;
  const cwd = join(state.home, 'dev/customer projects/checkout renewal/frontend repository/packages/web-application');
  const work = state.sessions.find(session => session.kind === 'work');
  const now = Date.now();
  state.sessions = [korea, japan, third, fourth].map((account, index) => ({ ...work, id: randomUUID(), provider: 'claude', accountId: account.id, name: `Work ${index + 1}`, cwd, state: 'stopped', startedAt: now - index }));
  state.terminalGenerations = {}; state.switchOperations = []; state.active = { claude: japan.id }; state.folderAccounts = [];
  state.recentProjects = [{ cwd, lastUsedAt: Date.now() }]; state.settings.hideEmails = false; state.cli.claude = state.cli.codex;
  await publish();
  // Each part of the name that tells it apart is inside the box that cuts the rest off.
  const readable = async (texts, ...endings) => {
    await expect(texts).toHaveCount(endings.length);
    await expect.poll(() => texts.evaluateAll(nodes => nodes.map(node => {
      const end = node.querySelector('.distinct-text > span:last-child'), box = node.getBoundingClientRect(), part = end?.getBoundingClientRect();
      return end && end.scrollWidth <= end.clientWidth && part.right <= box.right + 1 && part.left >= box.left ? end.textContent : null;
    }))).toEqual(endings);
  };
  for (const [width, height] of [[980, 700], [1920, 1080]]) {
    await page.setViewportSize({ width, height });
    await nav(1);
    await readable(page.locator('.table-identity strong').filter({ hasText: 'Company shared' }), 'Q3)', 'Q4)', 'Q4)');
    await nav(2);
    await readable(page.locator('.account-card-title').filter({ hasText: 'Company shared' }), 'Q3)', 'Q4)', 'Q4)');
    await nav(5);
    const rows = page.locator('.automation-row');
    await readable(rows.locator('strong').filter({ hasText: 'Company shared' }), 'Q3)', 'Q4)', 'Q4)');
    const heights = await rows.evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().height));
    assert.ok(Math.max(...heights) - heights[0] < 2, `Repeated long names made a row taller: ${heights}`);
    await expect(rows.filter({ hasText: 'Company Korea · kim@example.com' })).toHaveCount(1);
    await nav(3);
    const items = page.locator('.session-item');
    await expect(items.nth(0)).toContainText('work · Company Korea · work · Claude Code');
    await expect(items.nth(1)).toContainText('work-2 · Company Japan · work · Claude Code');
    await expect(items.nth(3)).toContainText(`Claude Code · ${quarter(4)}`);
    await readable(items.filter({ hasText: 'Company shared' }).locator('.session-state > span'), 'Q3)', 'Q4)');
    if (width === 1920) {
      await readable(items.locator('small:last-child'), ...Array(4).fill('/web-application'));
      assert.ok((await items.first().boundingBox()).width > 300, 'The work list kept its narrow width in a wide window.');
    }
  }
  await page.setViewportSize({ width: 980, height: 700 });
  await nav(1);
  await page.locator('.work-new').click();
  await expect(dialog.locator('.launch-identity')).toContainText('Claude Code · Company Japan · kim@example.com');
  const folder = page.locator('#launch-cwd'), offset = () => folder.evaluate(input => input.scrollLeft + input.clientWidth >= input.scrollWidth - 1 ? 'end' : input.scrollLeft ? 'middle' : 'start');
  await expect(label(dialog, '작업 이름')).toBeFocused();
  await expect.poll(offset).toBe('end');
  await folder.focus();
  await expect.poll(offset).toBe('end');
  await page.keyboard.press('ArrowUp');
  await expect.poll(offset).toBe('start');
  await folder.press('Tab');
  await expect.poll(offset).toBe('end');
  await button(dialog, '계정 비교').click();
  const cards = dialog.locator('.launch-option');
  await expect(cards.filter({ hasText: 'Company Korea' }).locator('strong').first()).toHaveText('work');
  await page.keyboard.press('Escape');
  await expect.poll(offset).toBe('end');
  // An earlier start can fail while its window is open again. The way to the settings puts the comparison aside as well.
  await hold('session.start');
  await button(dialog, '작업 시작').click();
  await page.waitForFunction(() => !!window.replyToAction);
  await page.keyboard.press('Escape');
  await page.locator('.work-new').click();
  await button(dialog, '계정 비교').click();
  await hold('snapshot');
  await page.evaluate(() => window.replyToAction(null, { code: 'failed', message: '공통 CLI 설정에서 사용할 값을 고르세요', retryable: true }));
  await page.waitForFunction(() => !!window.replyToAction);
  await reply();
  await button(dialog, '설정에서 값 고르기').click();
  await expect(page.locator('main').getByRole('heading', { level: 1 })).toHaveText('설정.');
  await expect(dialog).toHaveCount(0);
  await nav(1);
  await page.locator(`[id="table-account-${fourth.id}"]`).click();
  await expect(dialog.getByRole('heading', { level: 2 })).toHaveText(quarter(4));
  await expect(dialog.locator('.modal-heading')).toContainText(`Claude Code · ${fourth.email}`);
  await page.keyboard.press('Escape');
  await page.setViewportSize(viewport);
}

async function hiddenEmails(page, state) {
  const { publish, hold, reply } = rendererActions(page, state);
  const [first] = state.accounts, dialog = page.getByRole('dialog'), now = Date.now();
  const nav = index => page.locator('nav').getByRole('button').nth(index - 1).click();
  // Typed text stays in its field. Everything else on the page is checked, including tooltips and accessible names.
  const readable = () => page.evaluate(() => [...document.querySelectorAll('body *')].flatMap(node => [
    ...[...node.childNodes].filter(child => child.nodeType === Node.TEXT_NODE).map(child => child.data),
    ...[...node.attributes].filter(({ name }) => name !== 'value').map(({ value }) => value),
  ]).filter(text => /secret\.\w+@/.test(text)));
  const concealed = async (...shown) => {
    for (const locator of shown) await expect(locator).toBeVisible();
    await expect.poll(readable).toEqual([]);
  };
  const email = name => `secret.${name}@example.com`, masked = 's***@example.com';
  Object.assign(first, { name: 'Shared name', email: email('one'), identity: email('one') });
  const second = { ...first, id: randomUUID(), directory: join(state.home, '.codex-second'), slug: 'second', email: email('two'), identity: email('two'), manualCredits: [],
    usage: { ...first.usage, source: 'codex', updatedAt: now, resetCount: 1, resetCreditDetailsProvided: true,
      credits: [{ id: randomUUID(), title: 'Codex 리셋권', source: 'server', resetType: 'codexRateLimits', status: 'available', expiresAt: null }] } };
  const failing = { ...first, id: randomUUID(), name: 'Failing', directory: join(state.home, '.codex-failing'), slug: 'failing', email: email('three'),
    auth: 'error', authError: `Sign in again as ${email('three')}` };
  state.accounts = [first, second, failing];
  state.active = { codex: first.id };
  state.settings.hideEmails = true;
  state.activities = [{ id: randomUUID(), at: now, accountId: second.id, provider: 'codex', level: 'error', title: '로그인 연결을 확인하지 못했습니다.', detail: `No access for ${email('two')}` }];
  state.notifications = [{ id: randomUUID(), accountId: second.id, kind: 'auth', message: `No access for ${email('two')}`, at: now, read: false, dismissed: false }];
  state.recentProjects = [{ cwd: state.home, lastUsedAt: now }];
  const work = state.sessions.find(session => session.kind === 'work');
  state.sessions.push({ ...work, id: randomUUID(), name: 'Second work', accountId: second.id, startedAt: now },
    { ...work, id: randomUUID(), name: 'Shared name 로그인', kind: 'login', loginState: 'complete', accountId: second.id, startedAt: now });
  const profile = (account, id = account.id) => ({ id, provider: 'codex', name: account.name, email: account.email, identity: account.identity,
    auth: 'connected', selected: false, usageAt: null, windows: [] });
  const device = (name, local, accounts) => ({ id: randomUUID(), name, local, online: true, fetchedAt: now,
    data: { version: 1, id: randomUUID(), name, at: now, observation: 'complete', accounts, work: [] } });
  const other = { ...second, email: email('four'), identity: email('four') };
  state.devices = { ...state.devices, enabled: true, devices: [device('This Mac', true, [profile(first), profile(second)]),
    device('Other Mac', false, [profile(other, 'other-profile-00000001')])] };
  await publish();

  await nav(1);
  const table = page.locator('.dashboard-accounts');
  await concealed(table.getByText(masked).first(), table.getByText('.codex-second', { exact: true }));
  const find = label(page, '대시보드 계정 검색');
  await find.fill('secret.two@');
  await expect(table.getByRole('row').filter({ hasText: masked })).toHaveCount(1);
  await find.clear();
  await button(page, '전체 기기').click();
  const devices = page.locator('.device-dashboard');
  await concealed(devices.getByText('.codex-second', { exact: true }), devices.getByText('#00000001', { exact: true }));
  await devices.getByRole('tab', { name: '기기별 보기' }).click();
  await concealed(devices.getByText('.codex-second', { exact: true }), devices.getByText(masked).first());
  await label(devices, '기기 현황 검색').fill('secret.four@');
  await expect(devices.locator('.device-account')).toHaveCount(1);
  await label(devices, '기기 현황 검색').clear();
  await devices.getByRole('tab', { name: '계정별 보기' }).click();
  await button(page, '이 기기').click();

  await nav(2);
  const cards = page.locator('.account-card');
  await concealed(cards.getByText(masked, { exact: true }).first());
  await expect(cards).toHaveCount(3);
  await label(page, '계정 검색').fill('secret.two@');
  await expect(cards).toHaveCount(1);
  await expect(cards).toHaveAccessibleName(`Shared name · Codex · ${masked} · .codex-second`);
  await label(page, '계정 검색').clear();
  await button(cards.filter({ hasText: '.codex-headless' }), `Shared name · Codex · ${masked} · .codex-headless 설정`).click();
  await dialog.locator('summary', { hasText: '로그인 폴더 다시 연결' }).click();
  await hold('account.reconnect.preview');
  await button(dialog, '연결 폴더 검사').click();
  await reply({ revision: 'revision', directory: first.directory, identity: first.email });
  await concealed(dialog.getByText(masked, { exact: true }));
  await page.keyboard.press('Escape');

  await nav(3);
  const search = label(page, '작업 세션 검색');
  await button(page, '로그인 포함').click();
  await search.fill('secret.two@');
  await expect(page.locator('.session-item')).toHaveCount(2);
  await concealed(page.locator('.session-item').filter({ hasText: 'Second work' }));
  await page.locator('.session-item').filter({ hasText: 'Shared name 로그인' }).click();
  await concealed(page.locator('.login-result').getByText(`${masked} 계정으로 연결됐습니다`).first());
  await search.clear();
  await button(page.getByRole('group', { name: '작업 세션' }), '작업').click();
  await button(page.locator('header'), '새 작업').click();
  await concealed(dialog.locator('.launch-identity').getByText(masked));
  await button(dialog, '계정 비교').click();
  await label(dialog, '계정 검색').fill('secret.two@');
  await expect(dialog.locator('.launch-option')).toHaveCount(1);
  await concealed(dialog.locator('.launch-option').getByText(masked).first());
  await button(dialog, '취소').click();
  await expect(dialog).toHaveAccessibleName('새 작업');
  await page.keyboard.press('Escape');

  for (const index of [4, 5, 6]) { await nav(index); await concealed(page.locator('.page-heading h1')); }
  await page.keyboard.press('Meta+8');
  await concealed(page.getByRole('checkbox', { name: '이메일 가리기' }));
  await expect(page.getByRole('checkbox', { name: '이메일 가리기' })).toBeChecked();
  await nav(7);
  await concealed(page.locator('.activity-account'), page.getByText(`No access for ${masked}`));
  await label(page, '활동 검색').fill(email('two'));
  await expect(page.locator('.activity-row')).toHaveCount(1);
  await label(page, '활동 검색').clear();
  await nav(6);
  await label(page, '계정, 이메일, 리셋권 이름 검색').fill(email('two'));
  await expect(page.locator('.credit-card')).toHaveCount(1);
  await button(page, '리셋권 사용').click();
  await concealed(dialog.getByText(new RegExp(`Codex · s\\*\\*\\*@example\\.com · .*\\.codex-second`)));
  await page.keyboard.press('Escape');
  await label(page, '계정, 이메일, 리셋권 이름 검색').clear();

  await nav(1);
  await button(page.locator('header'), '터미널 연동').click();
  await concealed(dialog.locator('select').first());
  await page.keyboard.press('Escape');
  await page.locator('.notification-trigger').click();
  await concealed(page.locator('.notification-item').getByText(`No access for ${masked}`));
  await page.keyboard.press('Escape');
  await button(page, '빠른 이동').click();
  await dialog.getByRole('combobox').fill(email('two'));
  await expect(dialog.getByRole('option', { selected: true })).toContainText(`Codex · ${masked} · ~/.codex-second`);
  await concealed();
  await page.keyboard.press('Escape');

  // Failures can repeat an email that came from a CLI.
  await hold('accounts.refresh');
  await button(page.locator('header'), '새로고침').click();
  await reply({ results: state.accounts.map(({ id, email }) => ({ accountId: id, status: 'error', error: `No access for ${email}` })) });
  await page.locator('.refresh-badge').click();
  await expect(dialog.locator('.refresh-row')).toHaveCount(3);
  await concealed(dialog.getByText(`No access for ${masked}`).first());
  await page.keyboard.press('Escape');
  await hold('accounts.refresh');
  await button(page.locator('header'), '새로고침').click();
  await reply({ results: state.accounts.map(({ id }) => ({ accountId: id, status: 'success' })) });
  await expect(page.locator('.refresh-badge')).toHaveCount(0);

  // The setting changes every page, including one that stayed open in the background.
  state.settings.hideEmails = false;
  await publish();
  await expect(table.getByText(email('two'), { exact: true })).toBeVisible();
  await nav(7);
  await expect(page.locator('.activity-account')).toContainText(email('two'));
  await expect(page.getByText(`No access for ${email('two')}`)).toBeVisible();
}

// The first request stays unanswered while the user goes elsewhere.
function failLater(page, state) {
  const { publish, hold, reply } = rendererActions(page, state);
  const park = name => page.evaluate(name => { window[name] = window.replyToAction; delete window.replyToAction; }, name);
  const fail = async (name, message, code = 'conflict') => {
    if (code !== 'failed') await hold('snapshot');
    const command = await page.evaluate(({ name, error }) => window[name](undefined, error), { name, error: { code, message, retryable: true } });
    if (code !== 'failed') {
      await page.waitForFunction(() => !!window.replyToAction);
      await reply();
    }
    return command;
  };
  // These sessions exist only in the renderer.
  const terminal = (id, data = '') => page.evaluate(({ id, data }) => {
    const host = window.invokeController;
    window.invokeController = (channel, command, ...args) => command?.id !== id ? host(channel, command, ...args)
      : command.type === 'session.buffer' ? Promise.resolve({ ok: true, value: { data, sequence: 1 } })
      : command.type === 'session.resize' ? Promise.resolve({ ok: true, value: null }) : host(channel, command, ...args);
  }, { id, data });
  return { publish, hold, reply, park, fail, terminal };
}

async function failureAfterLeaving(page, state) {
  Object.assign(state.terminalIntegration, { installed: true, registered: true, checking: false, routing: 'managed' });
  const { publish, hold, reply, park, fail } = failLater(page, state);
  await publish();
  await page.keyboard.press('Meta+1');
  const native = button(page.locator('.topbar'), '기본 CLI로 돌아가기'), toast = page.locator('.toast');
  await hold('terminal.native');
  await native.click();
  await park('native');
  await page.keyboard.press('Meta+2');
  await fail('native', 'Routing is still on');
  await expect(toast).toHaveAttribute('role', 'alert');
  await expect(toast).toContainText('기본 CLI로 돌아가기');
  await expect(toast).toContainText('Routing is still on');
  // A result the user did not wait for is only reported when it failed.
  await hold('terminal.native');
  await native.click();
  await page.keyboard.press('Meta+1');
  await reply();
  await expect(native).toBeEnabled();
  await expect(toast).toHaveCount(0);
}

async function failureOfAnotherSession(page, state) {
  const first = state.sessions.find(session => session.kind === 'work');
  const second = { ...first, id: randomUUID(), name: 'Second work' };
  first.name = 'First work';
  state.sessions = [first, second];
  state.sessionCache = { id: randomUUID(), size: 2, omitted: false };
  const { publish, hold, park, fail, terminal } = failLater(page, state);
  await terminal(second.id);
  await publish();
  await page.keyboard.press('Meta+3');
  const sessions = page.locator('.page[data-page=sessions]'), toast = page.locator('.toast');
  const row = work => sessions.locator(`.session-item[data-session-id="${work.id}"]`);
  const panel = sessions.locator('.terminal-panel > div:not([hidden])');
  await row(first).click();
  await button(panel, '작업 이름 변경').click();
  await label(panel, '작업 이름 변경').fill('Renamed work');
  await hold('session.rename');
  await page.keyboard.press('Enter');
  await park('rename');
  await row(second).click();
  await hold('session.folder');
  await button(panel, 'Finder에서 열기').click();
  await park('folder');
  assert.equal((await fail('rename', 'The name was not saved')).id, first.id);
  await expect(toast).toHaveAttribute('role', 'alert');
  for (const text of ['작업 이름 변경', 'First work', 'The name was not saved']) await expect(toast).toContainText(text);
  // The second session shows its own failure in place, not the other one's.
  await expect(sessions.locator('.inline-error')).toHaveCount(0);
  assert.equal((await fail('folder', 'The folder is missing')).sessionId, second.id);
  await expect(sessions.locator('.inline-error')).toContainText('The folder is missing');
  await expect(toast).toContainText('The name was not saved');
  await button(toast, '알림 닫기').click();
  await expect(toast).toHaveCount(0);
}

async function failureAfterClosingTerminal(page, state) {
  const [first] = state.accounts;
  const second = { ...first, id: randomUUID(), name: 'Second account', directory: first.directory + '-2' };
  state.accounts = [first, second];
  state.active = { codex: first.id };
  Object.assign(state.terminalIntegration, { installed: true, registered: true, checking: false, routing: 'managed' });
  const { publish, hold, park, fail } = failLater(page, state);
  await publish();
  await page.keyboard.press('Meta+1');
  await button(page.locator('header'), '터미널 연동').click();
  const dialog = page.getByRole('dialog'), toast = page.locator('.toast');
  await hold('terminal.select');
  await label(dialog, 'Codex 터미널 계정').selectOption(second.id);
  await park('select');
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await fail('select', 'The selection was not saved');
  await expect(toast).toHaveAttribute('role', 'alert');
  for (const text of ['터미널 기본 계정 선택', second.name, 'The selection was not saved']) await expect(toast).toContainText(text);
  await button(toast, '알림 닫기').click();
}

async function overlappingFailures(page, state) {
  const [first] = state.accounts;
  const second = { ...first, id: randomUUID(), name: 'Second account', directory: first.directory + '-2' };
  first.name = 'First account';
  state.accounts = [first, second];
  const { publish, hold, reply, park, fail } = failLater(page, state);
  await publish();
  await page.keyboard.press('Meta+2');
  const toast = page.locator('.toast');
  const refresh = account => page.locator('.account-card').filter({ hasText: account.name }).getByRole('button', { name: /새로고침/ });
  for (const [name, account] of [['first', first], ['second', second]]) {
    await hold('account.refresh');
    await refresh(account).click();
    await park(name);
  }
  await page.keyboard.press('Meta+1');
  await fail('first', 'First reason');
  await expect(toast).toContainText('First reason');
  await fail('second', 'Second reason');
  await expect(toast).toContainText('Second account');
  await expect(toast).toContainText('Second reason');
  await button(toast, '알림 닫기').click();
  await expect(toast).toContainText('First account');
  await expect(toast).toContainText('First reason');
  // Another operation leaves it in place; repeating the same one replaces it.
  await page.keyboard.press('Meta+2');
  await hold('account.refresh');
  await refresh(second).click();
  await expect(toast).toContainText('First reason');
  await reply();
  await expect(toast).toContainText('First reason');
  await hold('account.refresh');
  await refresh(first).click();
  await expect(toast).toHaveCount(0);
  await reply();
  await expect(refresh(first)).toBeEnabled();
  await expect(toast).toHaveCount(0);
}

async function failureAfterFiltering(page, state) {
  const { publish, hold, park, fail } = failLater(page, state);
  await publish();
  await page.keyboard.press('Meta+4');
  const analytics = label(page, '사용량과 비용 분석'), save = button(analytics, 'CSV 저장'), toast = page.locator('.toast');
  for (const leave of [
    () => label(analytics, '분석 기간').selectOption('30'),
    () => page.keyboard.press('Meta+1'),
  ]) {
    await expect(save).toBeEnabled(wait);
    await expect(save).not.toHaveAttribute('aria-disabled');
    await hold('analytics.export');
    await save.click();
    await park('csv');
    await leave();
    await fail('csv', 'The disk is full', 'failed');
    await expect(toast).toHaveAttribute('role', 'alert');
    await expect(toast).toContainText('CSV 저장');
    await expect(toast).toContainText('The disk is full');
    await button(toast, '알림 닫기').click();
  }
  await page.keyboard.press('Meta+4');
  await expect(save).toBeEnabled(wait);
  await expect(save).not.toHaveAttribute('aria-disabled');
  await hold('analytics.export');
  await save.click();
  await park('csv');
  await fail('csv', 'The disk is full', 'failed');
  await expect(analytics.getByRole('alert')).toContainText('The disk is full');
  await expect(toast).toHaveCount(0);
}

async function terminalCopyFailure(page, state) {
  const url = 'https://swapdesk.test/docs';
  const work = { ...state.sessions.find(session => session.kind === 'work'), id: randomUUID(), name: 'Copy work' };
  state.sessions = [work];
  state.sessionCache = { id: randomUUID(), size: 1, omitted: false };
  const { publish, hold, reply, park, fail, terminal } = failLater(page, state);
  await terminal(work.id, url + '\r\n');
  await publish();
  await page.keyboard.press('Meta+3');
  await page.locator(`.session-item[data-session-id="${work.id}"]`).click();
  const panel = page.locator('.terminal-panel > div:not([hidden])'), line = panel.locator('.xterm-rows > div').first();
  await expect(line).toContainText(url);
  const follow = async () => {
    await line.scrollIntoViewIfNeeded();
    const { x, y, height } = await line.boundingBox();
    await page.mouse.move(x + 40, y + height * 4);
    await page.mouse.move(x + 40, y + height / 2);
    await expect(panel.locator('.xterm-cursor-pointer')).toHaveCount(1);
    await page.mouse.click(x + 40, y + height / 2);
  };
  for (const [copy, failed, copied] of [
    [() => button(panel, '화면 출력 복사').click(), '터미널 출력을 복사하지 못했습니다.', '터미널 출력을 복사했습니다.'],
    [follow, '주소를 복사하지 못했습니다.', '주소를 복사했습니다.'],
  ]) {
    await hold('clipboard.copy');
    await copy();
    await park('copy');
    assert.equal((await fail('copy', 'The clipboard is unavailable', 'failed')).text.trim(), url);
    await expect(panel.getByRole('alert')).toContainText(failed);
    await hold('clipboard.copy');
    await copy();
    await reply(null);
    await expect(panel.getByRole('status').filter({ hasText: copied })).toBeVisible();
    await expect(panel.getByRole('alert')).toHaveCount(0);
  }
}

async function externalResume(page, state) {
  const work = { ...state.sessions.find(session => session.kind === 'work'), id: randomUUID(), name: 'Shared work', nativeId: randomUUID(), state: 'idle' };
  state.sessions = [work];
  state.sessionCache = { id: randomUUID(), size: 1, omitted: false };
  const { publish, hold, reply, terminal } = failLater(page, state);
  await terminal(work.id);
  const panel = page.locator('.terminal-panel > div:not([hidden])'), copy = button(panel, '원본 대화 이어가기 명령 복사'), toast = page.locator('.toast');
  await publish();
  await page.keyboard.press('Meta+3');
  await page.locator(`.session-item[data-session-id="${work.id}"]`).click();
  for (const status of ['idle', 'busy', 'stopped']) {
    const running = status !== 'stopped';
    work.state = status;
    await publish();
    await expect(copy).toHaveAccessibleDescription(running ? /외부 터미널에서 이어 쓰기 전에 이 작업을 종료하세요/ : /앱 작업과 새 CLI 기본 계정은 바뀌지 않습니다/);
    await hold('terminal.copyCommand');
    await copy.click();
    assert.equal((await reply(null)).nativeId, work.nativeId);
    await expect(toast).toContainText(running ? '이 작업을 종료한 뒤 외부 터미널에 붙여넣으세요.' : '복사했습니다. 외부 터미널에 붙여넣으세요.');
    await button(toast, '알림 닫기').click();
  }
}

async function limitedWorkSwitch(page, state) {
  const reading = (usedPercent, updatedAt = Date.now()) => ({ ...state.accounts[0].usage, source: 'claude', updatedAt, error: undefined, windows: [
    { key: 'five_hour', label: '5시간', usedPercent, resetsAt: Date.now() + 3600000 }, { key: 'seven_day', label: '주간', usedPercent: 40, resetsAt: Date.now() + 86400000 }] });
  const [source, target] = ['Limited', 'Available'].map(name => ({ ...state.accounts[0], id: randomUUID(), provider: 'claude', name, email: null,
    directory: join(state.home, '.claude-' + name), auth: 'connected', authError: undefined, subscription: true, usage: reading(100) }));
  const work = { ...state.sessions.find(session => session.kind === 'work'), id: randomUUID(), accountId: source.id, provider: 'claude', name: 'Waiting work', state: 'idle' };
  Object.assign(state, { accounts: [...state.accounts, source, target], sessions: [work], sessionCache: { id: randomUUID(), size: 1, omitted: false },
    terminalGenerations: { [work.id]: 1 }, cli: { ...state.cli, claude: { ...state.cli.codex } } });
  const { publish, hold, reply, terminal } = failLater(page, state);
  await terminal(work.id);
  await publish();
  await page.keyboard.press('Meta+3');
  await page.locator(`.session-item[data-session-id="${work.id}"]`).click();
  await button(page.locator('.terminal-panel > div:not([hidden])'), '다른 계정으로 전환').click();
  const dialog = page.getByRole('dialog'), preview = dialog.getByRole('region', { name: '전환 미리보기' });
  const refusal = '같은 서비스의 다른 계정에 있고 보관하지 않은 작업만 전환할 수 있습니다.';
  const check = async (eligible = true) => {
    await hold('session.switch.preview');
    await button(dialog, '선택한 작업 전환 확인').press('Enter');
    await reply({ id: randomUUID(), revision: 'r1', targetId: target.id, expiresAt: Date.now() + 60000, sessions: [
      { id: work.id, name: work.name, cwd: work.cwd, accountId: source.id, state: work.state, eligible, ...(eligible ? {} : { reason: refusal }) }] });
    await expect(preview).toContainText(eligible ? '전환 가능' : refusal);
    // The result takes focus, so the next stop is the action it allows.
    await expect(preview).toBeFocused();
    await expect(preview).toHaveAccessibleDescription(new RegExp(eligible ? '전환 가능' : refusal));
    await expect(preview).toBeInViewport({ ratio: 0.99 });
    await page.keyboard.press('Tab');
    await expect(button(dialog, eligible ? '확인한 작업 전환 실행' : '닫기').last()).toBeFocused();
  };
  const notice = preview.getByText(/리셋 뒤 자동으로 이어가지 않으니 전환한 뒤 다시 요청하세요/);
  await check();
  await expect(notice).toBeVisible();
  // Without a current reading of a used-up limit there is nothing certain to say.
  for (const usage of [reading(99), reading(100, Date.now() - 3600000), { ...reading(100), error: 'Unavailable' }]) {
    source.usage = usage;
    await publish();
    await expect(notice).toHaveCount(0);
    await expect(preview).toContainText('전환 가능');
  }
  source.usage = reading(100);
  await publish();
  await expect(notice).toBeVisible();
  await check(false);
  await expect(notice).toHaveCount(0);
  await page.keyboard.press('Escape');
  // Ended work says the same before it reconnects, without holding the button.
  work.state = 'stopped';
  state.terminalGenerations = {};
  source.usage = reading(100);
  await publish();
  const panel = page.locator('.terminal-panel > div:not([hidden])'), reconnect = button(panel, '재접속');
  await reconnect.focus();
  await expect(reconnect).toHaveAccessibleDescription(/^5시간 한도가 소진된 계정입니다\. 재접속해도 리셋 전에는 응답을 받지 못합니다\. 5시간 리셋: \S/);
  source.usage = reading(100, Date.now() - 3600000);
  await publish();
  await expect(panel).not.toContainText('한도가 소진된');
  // The notice leaves when the limit resets, before any new reading arrives.
  source.usage = reading(100);
  source.usage.windows[0].resetsAt = Date.now() + 2500;
  await publish();
  await expect(panel).toContainText('5시간 한도가 소진된');
  await expect(panel).not.toContainText('한도가 소진된');
  source.usage = reading(100);
  await publish();
  await hold('session.restart');
  await reconnect.press('Enter');
  assert.deepEqual(await reply(), { type: 'session.restart', id: work.id });
}

async function spokenNames(page, state) {
  const [first] = state.accounts, second = { ...first, id: randomUUID(), name: 'Second', email: 'second@example.test', directory: first.directory + '-second' };
  const signedOut = { ...second, id: randomUUID(), name: 'Signed out', auth: 'signed-out', directory: first.directory + '-out' };
  state.accounts.push(second, signedOut);
  const work = { ...state.sessions.find(session => session.kind === 'work'), id: randomUUID(), name: 'Spoken work', state: 'idle' };
  Object.assign(state, { sessions: [work], sessionCache: { id: randomUUID(), size: 1, omitted: false }, terminalGenerations: { [work.id]: 1 } });
  const { publish, terminal } = failLater(page, state);
  await terminal(work.id);
  await publish();
  await page.keyboard.press('Meta+2');
  for (const [account, names] of [[first, ['새 작업', '작업 가져오기']], [second, ['새 작업', '작업 가져오기']], [signedOut, ['로그인 연결']]]) {
    const card = page.getByRole('article', { name: account.name, exact: true });
    for (const name of names) await expect(button(card, name)).toHaveAccessibleDescription(new RegExp(`^${account.name}( · |$)`));
  }
  await page.keyboard.press('Meta+1');
  await expect(page.getByRole('table', { name: '계정 사용량 표', exact: true })).toBeVisible();
  await page.keyboard.press('Meta+3');
  await page.locator('.session-item').click();
  const input = page.locator('.terminal-panel > div:not([hidden]) .xterm-helper-textarea');
  await expect(input).toHaveAccessibleName('터미널 입력');
  for (const [language, name] of [['zh-CN', '终端输入'], ['en', 'Terminal input']]) {
    await publish({ ...state, settings: { ...state.settings, language } });
    await expect(input).toHaveAccessibleName(name);
  }
  await publish();
  await expect(input).toHaveAccessibleName('터미널 입력');
}

async function limitForecast(page, state) {
  const account = state.accounts[0], HOUR = 3_600_000, now = Date.now(), dialog = page.getByRole('dialog');
  const limit = (key, label, usedPercent, hours) => ({ key, label, usedPercent, resetsAt: now + hours * HOUR });
  Object.assign(account, { auth: 'connected', authError: undefined, subscription: true, usage: { ...account.usage, source: 'codex', updatedAt: now, error: undefined,
    windows: [limit('codex:primary:300', '5시간', 70, 3), limit('codex:secondary:10080', '주간', 32, 90)] } });
  const { publish, hold, reply } = rendererActions(page, state);
  await publish();
  await page.keyboard.press('Meta+1');
  await hold('analytics.forecast');
  await page.locator('#table-account-' + account.id).click();
  assert.deepEqual(await reply([{ key: 'codex:primary:300', basis: 40 * 60_000, fullAt: now + HOUR }, { key: 'codex:secondary:10080', basis: 24 * HOUR, fullAt: null }]),
    { type: 'analytics.forecast', id: account.id });
  const [short, weekly] = [0, 1].map(index => dialog.locator('.meter').nth(index));
  await expect(short).toContainText(/지금 속도면 .+쯤 다 씁니다\(최근 40분 기준 예상\)/);
  await expect(weekly).toContainText('지금 속도면 리셋 전까지 남습니다(최근 24시간 기준 예상)');
  // The next read replaces the estimate, and one without enough history removes it.
  await hold('analytics.forecast');
  account.usage = { ...account.usage, updatedAt: now + 1 };
  await publish();
  await page.waitForFunction(() => !!window.replyToAction);
  await reply([]);
  await expect(dialog).not.toContainText('지금 속도면');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Meta+3');
}

async function failedAssets(page, state) {
  const { publish } = rendererActions(page, state);
  const toast = page.locator('.toast');
  await page.route('**/assets/messages-zh-*.js', route => route.abort('failed'));
  await publish({ ...state, settings: { ...state.settings, language: 'zh-CN' } });
  await expect(toast).toHaveAttribute('role', 'alert');
  await expect(toast).toContainText('无法加载中文');
  await page.unroute('**/assets/messages-zh-*.js');
  await publish();
  await toast.getByRole('button').click();
  await page.route('**/assets/HelpCenter-*.js', route => route.abort('failed'));
  await button(page.locator('.topbar'), '도움말').click();
  const failure = page.getByRole('alert').filter({ hasText: '화면을 표시하는 중 문제가 발생했습니다.' });
  await expect(failure).toContainText(/HelpCenter-.*\.js/);
  await page.unroute('**/assets/HelpCenter-*.js');
}

async function failedRecoveryCheck(page, state) {
  Object.assign(state.terminalIntegration, { installed: true, registered: true, checking: false, recoveryRequired: true });
  const { publish, hold, reply, park, fail } = failLater(page, state);
  await publish();
  await hold('terminal.recovery.inspect');
  await button(page, '터미널 연동 복구').click();
  await page.waitForFunction(() => !!window.replyToAction);
  await reply({ revision: 'r1', transactions: [{ id: 'record', phase: 'conflict', recoverable: true, choices: ['restore-original', 'keep-current'], files: [] }] });
  const dialog = page.getByRole('dialog');
  await button(dialog, '현재 파일 유지').click();
  await hold('terminal.recovery.resolve');
  await button(dialog, '선택한 복구 실행').click();
  await park('resolve');
  await hold('terminal.recovery.inspect');
  await fail('resolve', 'The record is locked');
  await page.waitForFunction(() => !!window.replyToAction);
  await park('inspect');
  await fail('inspect', 'The files are unreadable');
  await expect(dialog.getByRole('alert')).toContainText('The record is locked');
  await expect(dialog.getByRole('alert')).toContainText('The files are unreadable');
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
    assert.deepEqual(await reply(restarting), { type: 'session.restart', id: selected.id });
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

  // Picking the executable here keeps what was typed for the new work.
  await label(dialog, '작업 이름').fill('Kept name');
  const choose = button(dialog, '실행 파일 선택');
  await hold('cli.choose');
  await choose.click();
  await expect(find).toBeDisabled();
  await hold('settings.update');
  assert.deepEqual(await reply('/opt/codex'), { type: 'cli.choose', provider: 'codex' });
  await page.waitForFunction(() => !!window.replyToAction);
  await hold('cli.refresh');
  assert.deepEqual(await reply(pending), { type: 'settings.update', settings: { codexPath: '/opt/codex' }, expected: { codexPath: state.settings.codexPath } });
  await page.waitForFunction(() => !!window.replyToAction);
  const found = { ...pending, cli: { ...pending.cli, codex: state.cli.codex } };
  await publish(found);
  assert.equal((await reply(found)).type, 'cli.refresh');
  await expect(choose).toHaveCount(0);
  await expect(label(dialog, '작업 이름')).toHaveValue('Kept name');

  // A signed-out default account shows the command to run.
  const native = { ...found, accounts: [...state.accounts.map(account => ({ ...account, owned: false, auth: 'signed-out' })), other] };
  await publish(native);
  await expect(dialog.locator('code').filter({ hasText: /^codex login$/ })).toBeVisible();
  await hold('clipboard.copy');
  await button(dialog, '로그인 명령 복사').click();
  assert.deepEqual(await reply(null), { type: 'clipboard.copy', text: 'codex login' });
  await expect(button(dialog, '계정 상태 다시 확인')).toBeVisible();
  await publish(pending);

  await hold('cli.refresh');
  await find.click();
  await reject('CLI 확인 실패');
  await expect(error).toHaveText('CLI 확인 실패');
  await hold('cli.refresh');
  await find.click();
  const lookup = await page.evaluateHandle(() => window.replyToAction);
  await label(dialog, '계정').selectOption(other.id);
  await label(dialog, '프로젝트 폴더').fill(state.home);
  await hold('session.start');
  await button(dialog, '작업 시작').click();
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
        await expect(guide.getByRole('alert')).toHaveCount(action === find ? 1 : 0);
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
    await expect(guide.getByRole('alert')).toHaveCount(0);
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
  const card = page.getByRole('article', { name: profile.name, exact: true });
  await expect(button(guide, '로그인 화면으로 이동')).toHaveCount(0);
  for (const back of [button(guide, '로그인 화면으로 이동'), button(card, '로그인 연결')]) {
    await page.keyboard.press('Meta+2');
    await back.press('Enter');
    await expect(page.locator('.session-item.selected')).toBeFocused();
  }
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
  const credit = { id: randomUUID(), source: 'server', resetType: 'codexRateLimits', status: 'available', expiresAt: Date.now() + 5 * 86_400_000, title: 'QA unique pass' };
  delete target.pendingRedemption;
  target.usage = { ...target.usage, source: 'codex', updatedAt: Date.now(), resetCount: 1, resetCreditDetailsProvided: true, credits: [credit],
    windows: [{ key: 'codex:secondary:10080', label: '주간', usedPercent: 88, resetsAt: Date.now() + 2.5 * 3_600_000 }] };
  await publish();
  await button(page, '서버 리셋권').press('Enter');
  const search = label(page, '계정, 이메일, 리셋권 이름 검색');
  await search.fill(credit.title);
  const card = page.locator(`article.pending[data-account="${target.id}"]`);
  const check = button(card, '계정만 조회');
  const loseReply = async (retry, beforeReadback) => {
    await button(retry ? card : page, retry ? '이전 요청 확인' : '리셋권 사용').press('Enter');
    await expect(dialog.getByRole('listitem')).toHaveText([
      '리셋 대상: Codex 사용 한도. 어느 구간이 리셋되는지는 서비스가 알려 주지 않습니다.',
      /^주간 12% 남음 · 2시간 \d+분 후 리셋$/, /^만료: .*\d/, ...(retry ? [] : ['이 계정의 리셋권: 1개'])]);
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
    await expect(label(page, '리셋권 페이지').first()).toHaveValue('1');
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
  // Accounts that exist only in the renderer have no saved reads.
  await page.evaluate(ids => {
    const host = window.invokeController;
    window.invokeController = (channel, command, ...args) => command?.type === 'analytics.forecast' && !ids.includes(command.id)
      ? Promise.resolve({ ok: true, value: [] }) : host(channel, command, ...args);
  }, state.accounts.map(account => account.id));
  await retainedTerminal(page, structuredClone(state));
  await reconnectFocus(page, structuredClone(state), commands);
  for (const flow of [failureAfterLeaving, failureOfAnotherSession, failureAfterClosingTerminal, overlappingFailures, failureAfterFiltering, terminalCopyFailure, externalResume, limitedWorkSwitch, spokenNames, limitForecast, failedRecoveryCheck])
    await flow(page, structuredClone(state));
  await jumpWorkReadback(page, structuredClone(state));
  await jumpFocusReadback(page, structuredClone(state));
  await jumpDuplicateWork(page, structuredClone(state));
  await jumpRecentProjects(page, structuredClone(state));
  await folderDefaults(page, structuredClone(state));
  await hiddenEmails(page, structuredClone(state));
  await similarAccounts(page, structuredClone(state));
  await usageReadback(page, structuredClone(state));
  await savedSettingsFocus(page, structuredClone(state));
  await settingsReadback(page, structuredClone(state));
  await unavailableWorkspace(page, structuredClone(state));
  await noticeActions(page, structuredClone(state));
  await savedTerminalChoice(page, structuredClone(state));
  await firstScheduleEnable(page, structuredClone(state));
  await unreportedShortReset(page, structuredClone(state));
  await signedOutAccount(page, structuredClone(state));
  await reopenSetupGuide(page, structuredClone(state));
  await wholeTableHeadings(page, structuredClone(state));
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
  // The control below a long list opens the next page and leads back to its top.
  const pageBelow = async (scope, item) => {
    const [above, below] = [0, 1].map(index => label(scope, '계정 페이지').nth(index));
    await expect(above).toHaveValue('0');
    for (const [name, value] of [['다음 계정 페이지', '1'], ['이전 계정 페이지', '0']]) {
      await button(scope, name).nth(1).press('Enter');
      await expect(below).toHaveValue(value);
      await expect(above).toHaveValue(value);
      await expect(above).toBeFocused();
      await expect(above).toBeInViewport({ ratio: 1 });
      await expect(item.first()).toBeInViewport();
    }
    await below.selectOption('1');
    await expect(above).toBeFocused();
    await above.selectOption('0');
    await expect(below).toHaveValue('0');
  };
  await pageBelow(cards, cards.locator('.account-card'));
  const pages = label(cards, '계정 페이지').first();
  await button(cards, '다음 계정 페이지').first().click();
  await expect(pages).toHaveValue('1');
  await search.fill(names.at(-1));
  await expect(cards.locator('.account-card')).toHaveCount(1);
  await expect(cards.locator('h3')).toHaveText(names.at(-1));
  await search.clear();
  await expect(pages).toHaveValue('0');
  await expect(search).toBeFocused();
  await button(cards, '다음 계정 페이지').first().click();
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
  await pageBelow(table, table.locator('tbody tr'));
  assert.ok(await scrollDown());
  await button(table, '다음 계정 페이지').first().click();
  await expect(label(table, '계정 페이지').first()).toHaveValue('1');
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
  await expect(label(table, '계정 페이지').first()).toHaveValue('0');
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
  assert.deepEqual(commands.slice(mark), ['analytics.forecast']);
  await hold('accounts.refresh');
  await refresh.click();
  await reply({ results: state.accounts.map(({ id }) => ({ accountId: id, status: 'success' })) });
  await expect(badge).toHaveCount(0);
  await expect(refresh).toBeEnabled();
  const initialCalls = commands.length;
  await newWork(1).click();
  await label(dialog, '작업 이름').fill('Plan B');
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
  await expect(label(dialog, '작업 이름')).toHaveValue('Plan B');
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
  // One approval covers every folder replaced by the same restore and shows what stays unconnected.
  const mismatch = '폴더의 로그인 계정이 원래 등록된 계정과 일치하지 않습니다. 기존 등록 기록을 보존했습니다.';
  await hold('account.reconnect.preview');
  await inspectFolder.press('Enter');
  await reply({ directory: owner.directory, identity: owner.name, revision, terminal: true,
    shared: [{ directory: '/Users/test/.swapdesk/workspaces/codex', conversations: 12, missing: 2 }],
    accounts: [{ name: names[0] }, { name: names[1], error: mismatch }] });
  await expect(dialog).toContainText('기록된 대화 12개 중 2개가 이 폴더에 없습니다');
  await expect(dialog.getByRole('listitem').filter({ hasText: names[1] })).toContainText(mismatch);
  await expect(reconnect).toBeDisabled();
  await dialog.getByRole('checkbox', { name: '복원한 폴더의 출처와 내용을 확인했습니다.' }).check();
  await hold('account.reconnect.apply');
  await reconnect.press('Enter');
  await hold('snapshot');
  const approved = await page.evaluate(() => window.replyToAction(null, { code: 'failed', retryable: true, message: '폴더나 등록 정보가 변경됐습니다. 다시 확인하세요.' }));
  assert.deepEqual(approved, { type: 'account.reconnect.apply', id: owner.id, revision, acceptBackup: true });
  await page.waitForFunction(() => !!window.replyToAction);
  await reply();
  await expect(reconnect).toHaveCount(0);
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
  // An alert about the limits of several accounts opens their list, also when an earlier search hid them.
  const listed = () => page.locator('.page:not([hidden]) .account-card').count();
  await page.evaluate(() => window.dispatchRelayEvent({ type: 'show-accounts' }));
  await expect(page.locator('.page-heading h1')).toHaveText('계정.');
  const all = await listed();
  await label(page, '계정 검색').fill('unknown-identity'); await expect.poll(listed).toBe(0);
  await page.evaluate(() => window.dispatchRelayEvent({ type: 'show-accounts' }));
  await expect(page.locator('.page-heading h1')).toBeFocused(); await expect.poll(listed).toBe(all);
  await page.evaluate(() => window.dispatchRelayEvent({ type: 'show-expiring-credits' }));
  const reviewLastReset = async () => {
    await button(page, '빠른 이동').click();
    await dialog.getByRole('combobox').fill(names.at(-1));
    await page.keyboard.press('Enter');
    await button(dialog, '확인할 리셋권 보기').click();
    await expect(label(page, '리셋권 페이지').first()).toHaveValue('1');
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

const rowDate = row => row.locator('.session-state').evaluate(node => node.lastChild.textContent);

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
  // One Tab passes the list, and coming back finds the row that was used last.
  const inList = () => page.evaluate(() => !!document.activeElement.closest('.session-list'));
  for (const count of [history.length, 80]) {
    await showCount(count);
    const row = index => page.locator(`.session-item[data-session-id="${history[count - 1 - index].id}"]`);
    await button(page, `검색 결과에서 ${count}개 정리`).focus();
    await page.keyboard.press('Tab');
    assert.ok(await inList());
    await page.keyboard.press('Home');
    await expect(row(0)).toBeFocused();
    for (let step = 1; step < 4; step++) { await page.keyboard.press('ArrowDown'); await expect(row(step)).toBeFocused(); }
    const third = row(3);
    await expect(page.locator('.session-item[tabindex="0"]')).toHaveCount(1);
    await page.keyboard.press('Tab');
    assert.ok(!await inList());
    await page.keyboard.press('Shift+Tab');
    await expect(third).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    assert.ok(!await inList());
  }
  await showCount(history.length);
  // Every phrase on a row finds it, and the cleanup counts the rows on screen.
  for (const phrase of ['~', await rowDate(entries.first())]) {
    await search.fill(phrase);
    await expect(button(page, `검색 결과에서 ${rows.length + history.length}개 정리`)).toBeVisible();
  }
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

async function reviewedRemoval({ page, root, invoke, snapshot, commands }) {
  await invoke({ type: 'folder.account.set', id: (await snapshot()).accounts[0].id, cwd: root });
  const state = await snapshot();
  const { publish, hold, reply } = rendererActions(page, state);
  const [profile] = state.accounts;
  const dialog = page.getByRole('dialog');
  const webProfile = join(root, '.swapdesk/browser-profiles', profile.id);
  const review = async (...kept) => {
    await page.keyboard.press('Meta+k');
    const search = dialog.getByRole('combobox');
    await search.fill(profile.name);
    await search.press('Enter');
    await button(dialog, '목록에서 제거').click();
    const impactCode = dialog.locator('.removal-impact code');
    await expect(impactCode).toHaveText(kept.map(path => path.replace(root, '~')));
    assert.deepEqual(await impactCode.evaluateAll(nodes => nodes.map(node => node.title)), kept);
    await expect(button(dialog, '취소')).toBeFocused();
  };
  await publish();
  await review(profile.directory);
  await expect(dialog).toHaveAccessibleDescription(/함께 지워지는 앱 기록은 되살릴 수 없습니다\.$/);
  await expect(dialog.locator('.removal-impact')).toContainText('폴더 기본 계정 지정 1개');
  const changed = structuredClone(state);
  changed.sessions.find(s => s.accountId === profile.id && s.kind === 'work').id = randomUUID();
  await publish(changed);
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText(/계정이나 함께 지워질 기록이 바뀌어/)).toBeVisible();
  assert.ok(!commands.includes('account.remove'));
  await publish();
  mkdirSync(webProfile, { recursive: true });
  const running = structuredClone(state), work = running.sessions.find(s => s.accountId === profile.id && s.kind === 'work');
  work.state = 'idle';
  await publish(running);
  await review(profile.directory, webProfile);
  await expect(button(dialog, '목록에서 제거')).toBeDisabled();
  await button(dialog, `${work.name} 작업 열기`).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('main')).toContainText('작업 세션');
  const applied = structuredClone(state), spare = { ...structuredClone(profile), id: randomUUID(), name: 'Spare' };
  applied.accounts.push(spare);
  applied.active = { [profile.provider]: profile.id };
  applied.terminalIntegration = { ...applied.terminalIntegration, installed: true, routing: 'managed', routingByProvider: { claude: 'managed', codex: 'managed' } };
  await publish(applied);
  await review(profile.directory, webProfile);
  const next = dialog.getByRole('combobox', { name: '제거한 뒤 사용할 계정' });
  await expect(next).toHaveValue('');
  await expect(dialog).toContainText('기본 CLI와 그 로그인으로 실행됩니다');
  await next.selectOption(spare.id);
  await expect(dialog).toContainText('선택한 계정을 적용합니다');
  await button(dialog, '취소').click();
  await publish();
  await review(profile.directory, webProfile);
  await button(dialog, '목록에서 제거').click();
  await expect(dialog).toHaveCount(0);
  assert.equal(commands.filter(type => type === 'account.remove').length, 1);
  const after = await snapshot();
  assert.deepEqual(after.accounts, []);
  assert.deepEqual(after.sessions, []);
  assert.deepEqual(after.folderAccounts, []);
  assert.ok(existsSync(profile.directory) && existsSync(webProfile));
  // Leave the published fixture for the saved state.
  await page.reload();
  await expect(page.locator('nav')).toBeVisible();
  await page.keyboard.press('Meta+7');
  await expect(page.locator('.activity-row').filter({ hasText: '계정을 목록에서 제거했습니다.' })).toContainText(`${profile.name} · 제거된 계정 (`);

  // The same name asks which folder is meant, and nothing is registered before the answer.
  const added = () => commands.filter(type => type === 'account.add').length, before = added();
  const left = profile.directory.replace(root, '~'), shown = dialog.locator('.folder-preview');
  await page.keyboard.press('Meta+2');
  await button(page.locator('header'), '계정 추가').click();
  await button(dialog, profile.provider === 'codex' ? 'Codex' : 'Claude Code').click();
  await label(dialog, '계정 이름').fill(profile.slug);
  const folder = label(dialog, '로그인 폴더');
  await expect(folder).toHaveValue('');
  await button(dialog, '계정 등록').click();
  await expect(dialog.getByRole('alert')).toHaveText('남아 있는 폴더를 다시 연결할지, 새 폴더를 만들지 선택하세요.');
  await expect(folder).toBeFocused();
  assert.equal(added(), before);
  await folder.selectOption('new');
  await expect(shown).toHaveText(`생성할 폴더${left}-2`);
  // The same email can belong to two organizations.
  await hold('account.folders.inspect');
  await folder.selectOption(profile.id);
  await reply({ revision: '0'.repeat(64), connected: true, email: profile.email, organization: { id: 'org', name: 'Company' } });
  await expect(dialog.getByRole('status')).toHaveText(`로그인된 계정: Company · ${profile.email}. 이 계정이 맞으면 등록하세요.`);
  await folder.selectOption('new');
  await folder.selectOption(profile.id);
  await expect(shown).toHaveText(`연결할 폴더${left}`);
  await expect(dialog.getByRole('status')).toHaveText(`로그인된 계정: ${profile.email}. 이 계정이 맞으면 등록하세요.`);
  await button(dialog, '계정 등록').click();
  await expect(dialog).toHaveCount(0);
  const { accounts } = await snapshot();
  assert.deepEqual(accounts.map(account => [account.id, account.directory, account.email, account.auth]), [[profile.id, profile.directory, profile.email, 'connected']]);
  assert.ok(!existsSync(`${profile.directory}-2`));

  // Only a folder name that the controller chose is shown.
  const unnamed = `생성할 폴더~/.${profile.provider}-…`;
  await button(page.locator('header'), '계정 추가').click();
  await button(dialog, profile.provider === 'codex' ? 'Codex' : 'Claude Code').click();
  const name = label(dialog, '계정 이름'), needed = '계정 이름에는 글자나 숫자가 하나 이상 필요합니다.';
  await expect(shown).toHaveText(unnamed);
  await expect(dialog.getByRole('status')).toHaveCount(0);
  await name.fill('🎉🎉');
  await expect(dialog.getByRole('status')).toHaveText(needed);
  await expect(name).toHaveAccessibleDescription(needed);
  await expect(shown).toHaveText(unnamed);
  await name.press('Enter');
  await expect(dialog.getByRole('alert')).toHaveText(needed);
  await expect(name).toBeFocused();
  await hold('account.folders');
  await name.fill(profile.slug);
  await expect(dialog.getByRole('alert')).toHaveCount(0);
  await expect(shown).toHaveText(unnamed);
  await reply({ create: `${profile.directory}-2`, removed: [] });
  await expect(shown).toHaveText(`생성할 폴더${left}-2`);
  await expect(dialog).toContainText(`${left} 폴더가 이미 있어 번호를 붙입니다.`);
  await button(dialog, '취소').click();
}

async function concurrentTerminals({ page, root, invoke, commands, detachControllerEvents }) {
  const account = await invoke({ type: 'account.add', provider: 'codex', name: 'Terminals' });
  assert.equal(account.directory, join(root, '.codex-terminals'));
  writeFileSync(join(account.directory, '.fixture-auth.json'), '{}');
  await invoke({ type: 'account.refresh', id: account.id });
  const tasks = [];
  for (let index = 0; index < 5; index++) {
    const session = await invoke({ type: 'session.start', id: account.id, cwd: root, name: 'Headless terminal ' + index });
    const buffer = () => invoke({ type: 'session.buffer', id: session.id });
    await expect.poll(async () => (await buffer()).data, wait).toMatch(/\x1b\]0;Ready[^\x07]*\x07/);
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

  // The CLI set its modes once, before the output that is still retained.
  writeFileSync(join(account.directory, '.fixture-session-mode'), 'terminal-modes');
  const long = await invoke({ type: 'session.start', id: account.id, cwd: root, name: 'Long output' });
  await expect.poll(async () => (await invoke({ type: 'session.buffer', id: long.id })).data, wait).toContain('MODES SET');
  const longItem = page.locator('.session-item').filter({ hasText: long.name });
  await longItem.click();
  await expect(panel.locator('.xterm-rows')).toContainText('MODES SET');
  await expect(panel.locator('.xterm')).toHaveClass(/enable-mouse-events/);
  const reports = commands.filter(type => type === 'session.focus-report').length;
  await panel.locator('.xterm-helper-textarea').focus();
  await expect.poll(() => commands.filter(type => type === 'session.focus-report').length).toBe(reports + 1);
  await expect(panel.locator('.xterm-cursor')).toHaveCount(0);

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

  // The wheel may still turn when a terminal opens. Its history arrives with a reset, and
  // xterm has no row height from there to the next frame.
  for (const task of tasks.slice(0, 4)) await pick(task);
  await page.evaluate(() => {
    const known = new Set(document.querySelectorAll('.xterm'));
    window.turning = setInterval(() => {
      const opened = [...document.querySelectorAll('.terminal-panel .xterm')].find(element => !known.has(element));
      opened?.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 8 }));
    });
  });
  await page.locator('.session-item').filter({ hasText: session.name }).click();
  await expect.poll(text).toContain('(1399)');
  await page.evaluate(() => clearInterval(window.turning));
  await panel.locator('.xterm-screen').hover();
  await page.mouse.wheel(0, -600);
  await expect.poll(text).not.toContain('(1399)');
  await page.mouse.wheel(0, 6000);
  await expect.poll(text).toContain('(1399)');

  // Deliver queued events in one turn without sending test output to the PTY.
  // Reuse one string to cross xterm's 50M limit without allocating 50M characters.
  await detachControllerEvents();
  const latest = await read();
  // Leaving hides the terminal and the browser drops the place of its thumb. That is no
  // scroll, so the work keeps its place on return and when the next output arrives.
  let arrived = latest.sequence;
  const top = () => viewport.evaluate(element => Math.round(element.scrollTop));
  for (const reading of [false, true]) for (const leave of [() => pick(tasks[0]), () => page.locator('nav [aria-keyshortcuts="Meta+1"]').click()]) {
    const place = await viewport.evaluate(async (element, reading) => {
      const row = element.closest('.xterm').querySelector('.xterm-rows > div').clientHeight;
      element.scrollTop = reading ? row * Math.floor(element.scrollHeight / row / 2) : element.scrollHeight;
      await new Promise(resolve => setTimeout(resolve, 100));
      return Math.round(element.scrollTop);
    }, reading);
    assert.ok(place > 0);
    await leave();
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    await sessions.click();
    await page.locator('.session-item').filter({ hasText: session.name }).click();
    await expect.poll(top).toBe(place);
    const shown = await text();
    await page.evaluate(event => window.dispatchRelayEvent(event), { type: 'terminal', id: session.id, generation: latest.generation, sequence: ++arrived, data: '\r\nBACK' + arrived });
    await expect.poll(height).toBeGreaterThan(place);
    await page.waitForTimeout(100);
    if (reading) assert.deepEqual([await top(), await text()], [place, shown]);
    else await expect.poll(text).toContain('BACK' + arrived);
  }
  await viewport.evaluate(element => { element.scrollTop = element.scrollHeight; });
  // One jump up must hold while output arrives in every frame. xterm moves
  // the thumb back to its own row before Chromium reports the jump.
  const streamed = await viewport.evaluate(async (element, { id, generation, sequence }) => {
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), held = [];
    const output = setInterval(() => window.dispatchRelayEvent({ type: 'terminal', id, generation, sequence: ++sequence, data: '\r\nline' }), 4);
    for (let i = 0; i < 5; i++) {
      element.scrollTop = element.scrollHeight; await sleep(100);
      element.scrollTop -= 400; await sleep(100);
      held.push(element.scrollHeight - element.clientHeight - element.scrollTop > 300);
    }
    clearInterval(output);
    element.scrollTop = element.scrollHeight; await sleep(100);
    return { sequence, held };
  }, { id: session.id, generation: latest.generation, sequence: arrived });
  assert.deepEqual(streamed.held, Array(5).fill(true));
  await hold('session.buffer');
  const packet = await page.evaluate(({ id, generation, sequence }) => {
    const data = 'x'.repeat(160_000);
    for (let i = 0; i < 315; i++) window.dispatchRelayEvent({ type: 'terminal', id, generation, sequence: ++sequence, data });
    return { type: 'terminal', id, generation, sequence };
  }, { id: session.id, generation: latest.generation, sequence: streamed.sequence });
  await page.waitForFunction(() => !!window.replyToAction);
  await page.evaluate(event => window.dispatchRelayEvent({ ...event, sequence: event.sequence + 1, data: '\r\nAFTER-BURST' }), packet);
  assert.equal((await reply({ sequence: packet.sequence, generation: packet.generation, data: 'x'.repeat(160_000) })).id, session.id);
  await expect.poll(text).toMatch(/xAFTER-BURST$/);
  await expect(panel.locator('.terminal-error')).toHaveCount(0);

  const fullHeight = await height();
  // Scroll to the top in the frame where new output moves the thumb.
  await viewport.evaluate(element => new MutationObserver((_, observer) => { observer.disconnect(); element.scrollTop = 0; })
    .observe(element, { attributes: true, subtree: true, attributeFilter: ['style'] }));
  await page.evaluate(event => window.dispatchRelayEvent({ ...event, sequence: event.sequence + 2, data: '\r\n'.repeat(80) }), packet);
  await expect.poll(height).toBeGreaterThan(fullHeight);
  await expect.poll(text).toMatch(/^x+$/);
  await expect(viewport).toHaveJSProperty('scrollTop', 0);
  await viewport.evaluate(element => { element.scrollTop = element.scrollHeight; });
  await expect.poll(text).toBe('');

  // A shorter reconnect snapshot clamps scrollTop. Send a new line after the
  // browser has clamped the thumb but before it delivers the scroll event.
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

  // Each new line drops the oldest one from a full scrollback. Reading back must
  // move by the wheel steps only, not by the lines that arrive meanwhile.
  const [moved, last] = await viewport.evaluate(async (element, event) => {
    const rows = element.closest('.xterm').querySelector('.xterm-rows'), frame = () => new Promise(requestAnimationFrame);
    const settle = async () => { for (let i = 0; i < 20; i++) await frame(); };
    const top = () => Number(/L(\d{5})/.exec(rows.textContent)?.[1]);
    let line = 0;
    const send = count => window.dispatchRelayEvent({ ...event, sequence: ++event.sequence,
      data: Array.from({ length: count }, () => '\r\nL' + String(line++).padStart(5, '0')).join('') });
    const wheel = lines => element.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true,
      deltaY: lines * rows.firstElementChild.getBoundingClientRect().height }));
    send(3400); await settle(); wheel(-600); await settle();
    const before = top();
    for (let i = 0; i < 10; i++) { send(20); await new Promise(done => setTimeout(done)); wheel(-3); await frame(); }
    await settle(); return [top() - before, event.sequence];
  }, { ...gap, sequence: gap.sequence + 1 });
  assert.equal(moved, -30);

  // Widening joins wrapped lines, and the browser moves the shorter scroll area by itself.
  // Output that arrives around that late scroll event must still be followed to its end.
  await viewport.evaluate(element => { element.scrollTop = element.scrollHeight; });
  let sequence = last;
  for (const [first, next] of [[1, 0], [40, 40]]) {
    await page.setViewportSize({ width: 980, height: 760 });
    await expect.poll(width).toBe(narrow);
    await page.evaluate(event => window.dispatchRelayEvent(event), { ...gap, sequence: ++sequence, data: '\r\n' + ('w'.repeat(80) + '\r\n').repeat(200) + 'NARROW' });
    await expect.poll(text).toMatch(/NARROW$/);
    await expect.poll(() => viewport.evaluate(element => element.scrollTop + element.clientHeight - element.scrollHeight)).toBe(0);
    await viewport.evaluate((element, { event, first, next }) => {
      let sent = 0;
      const send = count => window.dispatchRelayEvent({ ...event, sequence: ++event.sequence, data: Array.from({ length: count }, () => '\r\nF' + ++sent).join('') });
      const observer = new MutationObserver(() => {
        observer.disconnect(); send(first);
        if (next) window.addEventListener('scroll', () => setTimeout(() => send(next)), { capture: true, once: true });
      });
      observer.observe(element, { attributes: true, subtree: true, attributeFilter: ['style'] });
    }, { event: { ...gap, sequence }, first, next });
    await page.setViewportSize({ width: 1320, height: 760 });
    await expect.poll(text).toMatch(new RegExp('F' + (first + next) + '$'));
    sequence += next ? 2 : 1;
  }

  // A taller window shortens the scroll range and the browser moves the thumb. In a lower window
  // it must not move the thumb back by itself, because that reads as a person's scroll.
  const send = data => page.evaluate(event => window.dispatchRelayEvent(event), { ...gap, sequence: ++sequence, data });
  const shown = async () => (await text()).match(/H\d{3}/g)?.at(-1);
  await send(Array.from({ length: 300 }, (_, n) => '\r\nH' + String(n).padStart(3, '0')).join(''));
  for (const reading of [false, true]) {
    await page.setViewportSize({ width: 1320, height: 700 });
    await expect.poll(shown).toBe('H299');
    await viewport.evaluate((element, reading) => { element.scrollTop = element.scrollHeight / (reading ? 2 : 1); }, reading);
    if (reading) await expect.poll(shown).not.toBe('H299');
    const place = await shown();
    for (const height of [860, 600]) {
      const rows = await panel.locator('.xterm-rows > div').count();
      await page.setViewportSize({ width: 1320, height });
      await expect.poll(() => panel.locator('.xterm-rows > div').count()).not.toBe(rows);
      await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
      assert.equal(await shown(), place);
    }
  }
  await viewport.evaluate(element => { element.scrollTop = element.scrollHeight; });
  await expect(panel.locator('.terminal-error')).toHaveCount(0);
  await input.press('q');
  await expect.poll(echo).toBe(prefix + draft + 'v한글x' + history + 'q');

  // Leaving ends a composition. Its syllable must reach this work once: when the browser ends the
  // composition before the blur, when hiding the terminal only blurs it, and when the ⌘ of a
  // shortcut made xterm send the syllable already. A deleted syllable must not arrive.
  const other = tasks[0], untouched = (await other.buffer()).data;
  const ime = await page.context().newCDPSession(page);
  const compose = async text => {
    await ime.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length });
    // xterm records the end of the syllable in a timer.
    await page.evaluate(() => new Promise(done => setTimeout(done)));
  };
  let sent = prefix + draft + 'v한글x' + history + 'q';
  for (const [syllable, leave] of [
    ['가', () => pick(other)],
    ['나', () => page.evaluate(name => [...document.querySelectorAll('.session-item')].find(item => item.textContent.includes(name)).click(), other.session.name)],
    ['다', () => page.keyboard.press('Meta+1')],
    ['', async () => { await compose('라'); await compose(''); await pick(other); }],
  ]) {
    await input.focus();
    await page.keyboard.type('a');
    if (syllable) await compose(syllable);
    await leave();
    await expect(page.locator('.composition-view.active')).toHaveCount(0);
    await sessions.click();
    await page.locator('.session-item').filter({ hasText: session.name }).click();
    await input.focus();
    await page.keyboard.type('b');
    sent += 'a' + syllable + 'b';
    await expect.poll(echo).toBe(sent);
  }
  await ime.detach();
  assert.equal((await other.buffer()).data, untouched);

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

  // A CLI starts with an estimated size. Report the real one even when it equals xterm's default.
  const fitted = () => panel.locator('.xterm-screen').evaluate(screen => {
    const measure = screen.parentElement.querySelector('.xterm-char-measure-element'), { width, height } = screen.getBoundingClientRect();
    const rows = screen.querySelector('.xterm-rows').children.length, cell = measure.getBoundingClientRect().width / measure.textContent.length;
    return { cols: Math.round(width / cell), rows, cell, line: height / rows };
  });
  const isDefault = ({ cols, rows }) => cols === 80 && rows === 24;
  await expect.poll(async () => {
    const { cols, rows, cell, line } = await fitted(), { width, height } = page.viewportSize();
    if (isDefault({ cols, rows })) return true;
    await page.setViewportSize({ width: Math.round(width + (80 - cols) * cell), height: Math.round(height + (24 - rows) * line) });
    return false;
  }, wait).toBe(true);
  const estimated = await invoke({ type: 'session.start', id: account.id, cwd: root, name: 'Default size', cols: 71, rows: 20 });
  await expect.poll(async () => (await invoke({ type: 'session.buffer', id: estimated.id })).data, wait).toContain('\x1b]0;Ready');
  await rendererActions(page, await invoke({ type: 'snapshot' })).publish();
  await page.evaluate(() => {
    const host = window.invokeController;
    window.reportedSizes = [];
    window.invokeController = (channel, command, ...rest) => {
      if (command?.type === 'session.resize') window.reportedSizes.push(command);
      return host(channel, command, ...rest);
    };
  });
  await pick({ session: estimated });
  assert.ok(isDefault(await fitted()));
  await expect.poll(() => page.evaluate(() => window.reportedSizes)).toEqual([{ type: 'session.resize', id: estimated.id, cols: 80, rows: 24 }]);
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
  await firstService(ui);
  await account(ui);
  await quickJump(ui);
  const id = await work(ui);
  await usage(ui, id);
  await resumeAndStop(ui, id);
  await removeRecentProject(ui);
  await pendingResetDestination(ui);
  await ui.page.reload();
  await failedAssets(ui.page, await ui.snapshot());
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
