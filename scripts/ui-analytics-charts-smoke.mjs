import { _electron as electron, expect } from '@playwright/test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { hiddenUI, observeOwnedCommands, clickOwnedCommand, ownedUIEnvironment, captureOwnedUIFailure, openOwnedDetails } from './owned-ui-harness.mjs';
const root = mkdtempSync(join(tmpdir(), 'swapdesk-charts-ui-'));
const output = resolve(process.env.SWAPDESK_CHART_OUTPUT ?? 'artifacts/ui/analytics-charts');
mkdirSync(output, { recursive: true });
let app, page, failure;
const errors = [], fixture = resolve('tests/fixtures/fake-cli.mjs');
const invoke = command => page.evaluate(command => window.relay.invoke(command), command);
try {
  app = await electron.launch({ executablePath: process.env.SWAPDESK_APP, args: process.env.SWAPDESK_APP ? [] : [resolve('.')], env: ownedUIEnvironment(root), timeout: 30000 });
  await observeOwnedCommands(app); page = await app.firstWindow(); page.setDefaultTimeout(15000); page.on('pageerror', error => errors.push(error.message));
  await expect(page.getByRole('heading', { name: '대시보드.' })).toBeVisible();
  // App subscribes before requesting the dashboard snapshot. The load-time
  // foreground event can arrive before that subscription exists.
  if (hiddenUI) await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0].webContents.send('relay:event', { type: 'visibility', visible: true });
  });
  await invoke({ type: 'settings.update', settings: { claudePath: fixture, codexPath: fixture } });
  await page.getByRole('navigation', { name: '주 메뉴' }).getByRole('button', { name: '사용량·비용', exact: true }).click();
  await expect(page.getByRole('heading', { name: '이 조건에 해당하는 기록이 없습니다.', exact: true })).toBeVisible();
  await page.locator('.analytics .empty').getByRole('button', { name: '계정 추가', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '계정 추가', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1379, 945));
  await page.screenshot({ path: join(output, 'empty.png') });
  const account = await invoke({ type: 'account.add', provider: 'claude', name: 'Chart fixture' });
  // The newest record is from today, also in the first hour of a day.
  const anchor = Math.max(new Date().setHours(0, 0, 0, 0), Date.now() - 3600000);
  let expectedTokens = 0;
  for (const [index, project] of ['SwapDesk UI', 'Analytics API', 'Reports', 'Documentation'].entries()) {
    const cwd = join(root, project), directory = join(account.directory, 'projects', cwd.replace(/[^a-zA-Z0-9-]/g, '-'));
    mkdirSync(directory, { recursive: true });
    const nativeId = randomUUID();
    const rows = Array.from({ length: 7 }, (_, day) => {
      const scale = [2, 3, 2, 4, 5, 3, 6][day] * (4 - index);
      const usage = { input_tokens: scale * 2000, output_tokens: scale * 400, cache_read_input_tokens: scale * 3000, cache_creation_input_tokens: scale * 1000, cache_creation: { ephemeral_5m_input_tokens: scale * 1000, ephemeral_1h_input_tokens: 0 } };
      expectedTokens += scale * 6400;
      return { type: 'assistant', uuid: randomUUID(), sessionId: nativeId, timestamp: new Date(anchor - (6 - day) * 86400000).toISOString(), cwd, message: { id: randomUUID(), model: day === 3 ? 'fixture-price-unlisted' : 'claude-sonnet-4-6', role: 'assistant', usage } };
    });
    writeFileSync(join(directory, `${nativeId}.jsonl`), rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  }
  const collected = await clickOwnedCommand(app, page.getByRole('button', { name: '지금 수집', exact: true }), 'analytics.collect');
  assert.equal(collected.status, 'fulfilled', collected.message);
  const query = { from: Date.now() - 7 * 86400000, to: Date.now() + 1000, rolling: true, calendarZone: await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone) };
  const report = await invoke({ type: 'analytics.get', query });
  assert.equal(report.total.events, 28);
  assert.equal(report.days.length, 7); assert.equal(report.projects.length, 4); assert.equal(report.days[3].costUsd, null);
  const analytics = page.getByLabel('사용량과 비용 분석', { exact: true });
  const total = analytics.locator('.summary-card').first();
  await expect(total.locator('.summary-value')).toHaveText(/^최소 \$\d/);
  await expect(total).toContainText('구독 청구액이 아니라 API 단가로 환산한 추정입니다. 단가·캐시 조건을 모르는 기록 4개는 금액에 넣지 않았습니다.');
  const trend = page.getByRole('region', { name: '일별 사용 추이', exact: true });
  await expect(trend.getByRole('img')).toBeVisible();
  const dayCost = report.days[6].costUsd;
  const expectedCost = dayCost > 0 && dayCost < 0.01 ? '<$0.01'
    : `$${dayCost.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  await expect(trend.locator('.analytics-trend-readout strong')).toHaveText(expectedCost);
  const range = trend.getByRole('slider', { name: '추이 날짜' });
  await range.focus(); await range.press('Home');
  await expect(range).toHaveAttribute('aria-valuetext', new RegExp(report.days[0].key.replaceAll('-', '\\.')));
  for (let i = 0; i < 3; i++) await range.press('ArrowRight');
  await expect(trend.locator('.analytics-trend-readout strong')).toHaveText('금액 미확인');
  await analytics.getByRole('button', { name: '토큰', exact: true }).click();
  const expectedDay = report.days[3], dayTokens = expectedDay.input + expectedDay.output + expectedDay.cacheRead + expectedDay.cacheWrite5m;
  await expect(trend.locator('.analytics-trend-readout strong')).toHaveText(`${dayTokens.toLocaleString('ko-KR')} 토큰`);
  assert.equal(report.total.input + report.total.output + report.total.cacheRead + report.total.cacheWrite5m, expectedTokens);
  await analytics.getByRole('button', { name: '비용', exact: true }).click();
  await range.press('End');
  const multi=page.getByRole('region',{name:'여러 항목 추이 비교',exact:true});
  await expect(multi.locator('svg .analytics-series')).toHaveCount(3);
  await multi.locator('summary').click();await expect(multi.getByRole('checkbox',{checked:true})).toHaveCount(3);
  await multi.getByRole('checkbox',{checked:false}).check();await expect(multi.locator('svg .analytics-series')).toHaveCount(4);
  const compareDate=multi.getByRole('slider',{name:'비교 날짜',exact:true});await compareDate.focus();await compareDate.press('Home');for(let i=0;i<3;i++)await compareDate.press('ArrowRight');
  await expect(multi.locator('.analytics-series-legend strong').filter({hasText:'금액 미확인'})).toHaveCount(4);
  await analytics.getByRole('button',{name:'토큰',exact:true}).click();await expect(multi.locator('.analytics-series-legend strong').filter({hasText:'토큰'})).toHaveCount(4);
  await multi.getByRole('button',{name:'선택 해제',exact:true}).click();await expect(multi.getByText('비교할 항목을 선택하세요.',{exact:true})).toBeVisible();
  await multi.getByRole('button',{name:'상위 3개 선택',exact:true}).click();await expect(multi.locator('svg .analytics-series')).toHaveCount(3);
  await multi.getByLabel('추이 비교 기준').selectOption('models');await expect(multi.locator('svg .analytics-series')).toHaveCount(2);
  await multi.getByLabel('추이 비교 기준').selectOption('accounts');await expect(multi.locator('.analytics-series-legend')).toContainText('계정 미확인');
  await multi.getByLabel('추이 비교 기준').selectOption('devices');await expect(multi.locator('.analytics-series-legend')).toContainText('이 기기');
  await multi.getByLabel('추이 비교 기준').selectOption('projects');await expect(multi.locator('svg .analytics-series')).toHaveCount(3);
  await analytics.getByRole('button',{name:'비용',exact:true}).click();await compareDate.press('End');
  await multi.screenshot({path:join(output,'comparison-1379.png')});
  await page.screenshot({ path: join(output, 'cost-1379.png') });
  await invoke({ type: 'appearance.update', appearance: { mode: 'light', density: 'comfortable', reduceMotion: true } });
  await expect.poll(() => page.evaluate(() => getComputedStyle(document.documentElement).colorScheme)).toBe('light');
  await expect(trend.getByRole('img')).toBeVisible();
  await page.screenshot({ path: join(output, 'cost-light.png') });
  await invoke({ type: 'appearance.update', appearance: { mode: 'dark', density: 'comfortable', reduceMotion: false } });
  await expect.poll(() => page.evaluate(() => getComputedStyle(document.documentElement).colorScheme)).toBe('dark');
  const comparison = page.getByRole('region', { name: '사용량 비교', exact: true });
  await comparison.getByRole('button').first().click();
  await openOwnedDetails(page, '추가 필터');
  await expect(analytics.getByLabel('분석 프로젝트')).not.toHaveValue('');
  await expect.poll(async () => (await invoke({ type: 'analytics.get', query: { ...query, projectId: await analytics.getByLabel('분석 프로젝트').inputValue() } })).projects.length).toBe(1);
  await analytics.getByRole('button', { name: '필터 초기화', exact: true }).click();
  await comparison.getByLabel('그래프 비교 기준').selectOption('models');
  await expect(comparison.getByText('fixture-price-unlisted', { exact: true })).toBeVisible();
  // For this model the fourth day is absent in every project.
  await analytics.getByLabel('분석 모델').selectOption('claude:claude-sonnet-4-6');
  await expect(comparison.getByText('fixture-price-unlisted', { exact: true })).toHaveCount(0);
  for(const slider of [range, compareDate]) {
    await expect(slider).toHaveAttribute('max','6');
    await slider.press('Home');
    for(let i=0;i<3;i++)await slider.press('ArrowRight');
    await expect(slider).toHaveAttribute('aria-valuetext',new RegExp(report.days[3].key.replaceAll('-', '\\.')));
  }
  await expect(trend.locator('.analytics-trend-readout strong')).toHaveText('기록 없음');
  await expect(multi.locator('.analytics-series-legend strong').filter({hasText:'기록 없음'})).toHaveCount(3);
  await analytics.getByLabel('분석 모델').selectOption('claude:fixture-price-unlisted');
  await expect(trend.getByRole('img')).toHaveCount(0);
  await expect(trend.getByText(/단가가 확인되지 않아/)).toBeVisible();
  await expect(multi.getByRole('img')).toHaveCount(0);
  await expect(multi.getByText(/단가가 확인되지 않아/)).toBeVisible();
  await page.screenshot({ path: join(output, 'unpriced.png') });
  await analytics.getByRole('button', { name: '토큰', exact: true }).click();
  await expect(trend.getByRole('img')).toBeVisible();
  await analytics.getByRole('button', { name: '필터 초기화', exact: true }).click();
  await comparison.getByLabel('그래프 비교 기준').selectOption('projects');
  await expect(comparison.getByRole('button')).toHaveCount(4);
  await analytics.locator('.analytics-details > summary').first().click();
  await expect(analytics.getByRole('region', { name: '상세 사용량' }).getByRole('table')).toBeVisible();
  // Both plots were removed and drawn again above. Pointing at a day must still select that day.
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1680, 945));
  for (const [region, slider] of [[trend, range], [multi, compareDate]]) for (const day of [0, 6]) {
    const plot = region.getByRole('img'); await plot.scrollIntoViewIfNeeded();
    await expect(async () => {
      const [x, y] = await plot.evaluate((svg, day) => {
        const { width, height } = svg.viewBox.baseVal, point = new DOMPoint(12 + day / 6 * (width - 24), height / 2).matrixTransform(svg.getScreenCTM());
        return [point.x, point.y];
      }, day);
      await page.mouse.move(0, 0); await page.mouse.move(x, y);
      await expect(slider).toHaveValue(String(day), { timeout: 500 });
    }).toPass({ timeout: 5000 });
  }
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(980, 700));
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await multi.screenshot({path:join(output,'comparison-980.png')});
  await page.screenshot({ path: join(output, 'tokens-980.png') });
  await analytics.getByLabel('분석 기간').selectOption('custom');
  await analytics.getByLabel('분석 시작일').fill('2020-01-01');
  await expect(analytics.getByRole('alert')).toBeVisible();
  await analytics.getByRole('button', { name: '필터 초기화', exact: true }).click();
  await expect(trend.getByRole('img')).toBeVisible();
  assert.deepEqual(errors, []);
  console.log('PASS: owned native JSONL -> collector -> ledger -> charts; multiple selected project/model/account/device daily series, cost/token values and unknown-price gaps, clear/reset, keyboard dates, filters, detail table, dark/light, minimum window and range-error recovery. Fixture data only; provider requests 0.');
} catch (error) {
  failure = error; await captureOwnedUIFailure({ app, page, root, output, error, rendererErrors: errors }); throw error;
} finally {
  await app?.close(); rmSync(root, { recursive: true, force: true });
}
