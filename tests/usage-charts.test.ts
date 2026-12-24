import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { analyticsReportSchema, type AnalyticsRow } from '../shared/analytics';
import { UsageCharts, usageAmount, usageExactAmount } from '../src/UsageCharts';
import { setLocale, t } from '../src/i18n';

const row = (key: string, costUsd: number | null): AnalyticsRow => ({
  key, label: key, provider: 'claude', events: 1, unknownCostEvents: costUsd === null ? 1 : 0,
  costUsd, input: 1, output: 2, cacheRead: 3, cacheWrite: 4, cacheWrite5m: 5, cacheWrite1h: 6, cacheWriteUnknown: 7,
});

function render(days: AnalyticsRow[], metric: 'cost' | 'tokens', projects = [row('Example', 3)]) {
  const report = analyticsReportSchema.parse({
    total: projects[0], projects, days, origin: '00000000-0000-4000-8000-000000000001', partial: false,
    collectedAt: null, collecting: false, unknownAttributionEvents: 0, priceVersion: 'test',
    accounts: [], devices: [], models: [], remote: [], prices: [], customModels: [], executions: [], quotaSamples: [],
    comparison: { group: 'projects', series: [{ total: projects[0], days }] },
  });
  return renderToStaticMarkup(createElement(UsageCharts, {
    metric, report, comparison: { group: 'projects' }, group: 'projects',
    setGroup() {}, setMetric() {}, setComparison() {}, pick() {},
  }));
}

test('both UTC charts break lines at absent days and unknown prices, but include zero values and all token classes', () => {
  const days = [
    row('2026-03-07', 1), row('2026-03-08', 2), row('2026-03-09', null), row('2026-03-10', 0),
    row('2026-03-12', 3), row('2026-03-13', 4),
  ];
  const cost = render(days, 'cost'), tokens = render(days, 'tokens');
  for (const chart of ['trend', 'series']) {
    const paths = (html: string) => html.match(new RegExp('class="analytics-' + chart + '-line"', 'g'))?.length;
    assert.equal(paths(cost), 2);
    assert.equal(paths(tokens), 2);
    const singleton = new RegExp('cy="152" r="4" class="analytics-' + chart + '-dot"');
    assert.match(cost, singleton);
    assert.doesNotMatch(tokens, singleton);
  }
  assert.equal((cost.match(/type="range"[^>]*max="6"/g) ?? []).length, 2);
  assert.ok(tokens.includes(t("{0} 토큰", ['28'])));
});

test('unpriced costs never become zero and the closed picker does not mount hundreds of checkboxes', () => {
  const projects = Array.from({ length: 500 }, (_, i) => row('Project ' + i, null));
  const days = [row('2026-10-25', null)];
  const cost = render(days, 'cost', projects);
  assert.equal((cost.match(/class="analytics-bar"/g) ?? []).length, 6);
  assert.doesNotMatch(cost, /type="checkbox"|role="img"|$0.00/);
  const tokens = render(days, 'tokens', projects);
  assert.equal((tokens.match(/role="img"/g) ?? []).length, 2);
  assert.equal((tokens.match(/type="range"[^>]*disabled/g) ?? []).length, 2);
});

test('amounts keep two decimals without showing a known cost as zero, and tooltips keep the precise value', () => {
  try {
    for (const locale of ['ko', 'en', 'zh-CN'] as const) {
      setLocale(locale);
      const partial = { ...row('2026-10-25', 0.0000001), unknownCostEvents: 1 }, unknown = row('2026-10-25', null);
      for (const [cost, shown, exact] of [[0, '$0.00', '$0.00'], [2, '$2.00', '$2.00'], [19.584321, '$19.58', '$19.584321'], [5.876, '$5.88', '$5.876'],
        [0.004523, '<$0.01', '$0.004523'], [0.0099999, '<$0.01', '$0.01'], [1234.5, '$1,234.50', '$1,234.50']] as const) {
        assert.equal(usageAmount(row('2026-10-25', cost)), shown);
        assert.equal(usageExactAmount(row('2026-10-25', cost)), exact);
      }
      assert.equal(usageAmount(partial), t("최소 ") + '<$0.01');
      assert.equal(usageExactAmount(partial), t("최소 ") + '<$0.000001');
      assert.equal(usageAmount(unknown), t("금액 미확인"));
      assert.equal(usageExactAmount(unknown), t("금액 미확인"));
      assert.equal(usageAmount({ ...unknown, unknownCostEvents: 0 }), '$0.00');
    }
  } finally { setLocale('en'); }
});

test('comparison bars show 2-decimal summary with exact title, axes sit inside plots, and 6 series use distinct patterns and markers', () => {
  const days = [row('2026-03-07', 1.23456), row('2026-03-08', 5.87321)];
  const projects = Array.from({ length: 6 }, (_, i) => row(`Project ${i}`, 10 + i + 0.12345));
  const report = analyticsReportSchema.parse({
    total: projects[0], projects, days, origin: '00000000-0000-4000-8000-000000000001', partial: false,
    collectedAt: null, collecting: false, unknownAttributionEvents: 0, priceVersion: 'test',
    accounts: [], devices: [], models: [], remote: [], prices: [], customModels: [], executions: [], quotaSamples: [],
    comparison: { group: 'projects', series: projects.map((total, i) => ({ total, days: days.map(d => ({ ...d, costUsd: (d.costUsd ?? 0) + i })) })) },
  });
  const html = renderToStaticMarkup(createElement(UsageCharts, {
    metric: 'cost', report, comparison: { group: 'projects' }, group: 'projects',
    setGroup() {}, setMetric() {}, setComparison() {}, pick() {},
  }));
  assert.ok(html.includes('>$15.12</strong>'));
  assert.ok(html.includes('$15.12345'));
  // Both TrendChart and ComparisonPlot place x-axis and date slider inside .analytics-plot
  assert.equal((html.match(/<div class="analytics-plot">[\s\S]*?<\/svg><div class="analytics-x-axis"/g) ?? []).length, 2);
  assert.equal((html.match(/class="analytics-date-slider"/g) ?? []).length, 2);
  // 6 distinct dash patterns on series lines
  const dashes = [...html.matchAll(/class="analytics-series-line" style="stroke-dasharray:([^"]+)"/g)].map(m => m[1]);
  assert.equal(dashes.length, 6);
  assert.equal(new Set(dashes).size, 6);
  // 6 legend SVG swatches with zero extra role="img"
  assert.equal((html.match(/class="analytics-series-swatch"[^>]*><svg /g) ?? []).length, 6);
  assert.equal((html.match(/role="img"/g) ?? []).length, 2);
  // Distinct marker elements (circle, rect, polygon, path) appear in chart series
  assert.match(html, /<rect [^>]*class="analytics-series-dot"/);
  assert.match(html, /<polygon [^>]*class="analytics-series-dot"/);
  assert.match(html, /<path [^>]*class="analytics-series-dot"/);
  // Metric segmented toggle is lifted out of TrendChart to UsageAnalytics
  assert.doesNotMatch(html, /class="segmented"/);
  // Ranking subtitle uses clean parameterized count without double spaces
  assert.doesNotMatch(html, / {2}·/);
});
