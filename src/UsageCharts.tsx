import { analyticsLabel } from './analytics-label';
import { t, intlLocale, formatChartDate } from './i18n';
import { useCallback, useEffect, useId, useMemo, useRef, useState, type Dispatch, type PointerEvent, type SetStateAction } from 'react';
import type { AnalyticsComparison } from '../shared/analytics-query';
import type { AnalyticsReport, AnalyticsRow } from '../shared/analytics';

export const usageGroups = [
  ['projects', '프로젝트별'], ['accounts', '계정별'], ['models', '모델별'],
  ['devices', '기기별'], ['days', '일별'],
] as const;
export type UsageGroup = typeof usageGroups[number][0];
type Metric = 'cost' | 'tokens';
export const canFilterUsage=(group:UsageGroup,row:AnalyticsRow)=>group!=='days'&&(!['accounts','models'].includes(group)||!row.key.startsWith('unknown:'));

function numberFormats(locale: string) {
  return {
    locale,
    amount: new Intl.NumberFormat(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
    exact: new Intl.NumberFormat(locale, { minimumFractionDigits: 2, maximumFractionDigits: 6 }),
    rate: new Intl.NumberFormat(locale, { minimumFractionDigits: 2, maximumFractionDigits: 12 }),
    small: new Intl.NumberFormat(locale, { maximumSignificantDigits: 2 }),
    compact: new Intl.NumberFormat(locale, { notation: 'compact', maximumFractionDigits: 2 }),
  };
}
let formats: ReturnType<typeof numberFormats> | undefined;
function numbers() {
  const locale = intlLocale();
  if (formats?.locale !== locale) formats = numberFormats(locale);
  return formats;
}
type Priced = Pick<AnalyticsRow, 'costUsd' | 'unknownCostEvents'>;
/** Records without a known price have no amount. No records at all cost nothing. */
export const unknownCost = (row: Priced) => row.costUsd === null && row.unknownCostEvents > 0;
function money(row: Priced, kind: 'amount' | 'exact', smallest: number) {
  if (unknownCost(row)) return t("금액 미확인");
  const cost = row.costUsd ?? 0, tiny = cost > 0 && cost < smallest;
  return `${row.unknownCostEvents ? t("최소 ") : ''}${tiny ? '<' : ''}$${numbers()[kind].format(tiny ? smallest : cost)}`;
}
/** Every amount on the screen has two decimals. An amount below one cent is never shown as zero. */
export const usageAmount = (row: Priced) => money(row, 'amount', 0.01);
/** The precise amount for a tooltip. */
export const usageExactAmount = (row: Priced) => money(row, 'exact', 1e-6);
// A rate multiplied from another can carry a binary rounding error in its last digits.
export const usageRate = (rate: number) => numbers().rate.format(Number(rate.toPrecision(12)));
const tokens = (row: AnalyticsRow) => row.input + row.output + row.cacheRead + row.cacheWrite + row.cacheWrite5m + row.cacheWrite1h + row.cacheWriteUnknown;
/** Several items on one day. An unknown price in any of them leaves only a minimum. */
const together = (rows: AnalyticsRow[]) => rows.reduce((sum, row) => ({
  costUsd: row.costUsd === null ? sum.costUsd : (sum.costUsd ?? 0) + row.costUsd,
  unknownCostEvents: sum.unknownCostEvents + row.unknownCostEvents, tokens: sum.tokens + tokens(row),
}), { costUsd: null as number | null, unknownCostEvents: 0, tokens: 0 });
const value = (row: AnalyticsRow, metric: Metric) => metric === 'cost' ? row.costUsd : tokens(row);
const tokenText = (count: number) => t("{0} 토큰", [count.toLocaleString(intlLocale())]);
const format = (row: AnalyticsRow, metric: Metric) => metric === 'cost' ? usageAmount(row) : tokenText(tokens(row));
const exactTitle = (row: Priced, metric: Metric) => metric === 'cost' && row.costUsd !== null ? usageExactAmount(row) : undefined;
const short = (n: number, metric: Metric) => metric === 'tokens' ? numbers().compact.format(n)
  : '$' + numbers()[n >= 1000 ? 'compact' : n > 0 && n < 0.1 ? 'small' : 'amount'].format(n);
const date = (key: string) => formatChartDate(key);

const SERIES_STYLES = [
  { dash: 'none', legendDash: undefined, shape: 'circle' },
  { dash: '8 4', legendDash: '6 3', shape: 'square' },
  { dash: '2 4', legendDash: '2 3', shape: 'diamond' },
  { dash: '10 4 2 4', legendDash: '6 2.5 1.5 2.5', shape: 'triangle' },
  { dash: '6 3 2 3 2 3', legendDash: '4 2 1.5 2 1.5 2', shape: 'cross' },
  { dash: '4 3', legendDash: '3 2.5', shape: 'hollow' },
] as const;

function seriesMarker(seriesIndex: number, x: number, y: number, r: number, className?: string, key?: number | string) {
  const style = SERIES_STYLES[seriesIndex % SERIES_STYLES.length];
  const s = r * 0.85;
  switch (style.shape) {
    case 'circle':
      return <circle key={key} cx={x} cy={y} r={r} className={className} style={className ? undefined : { fill: 'var(--series-color)' }}/>;
    case 'square':
      return <rect key={key} x={x - s} y={y - s} width={s * 2} height={s * 2} className={className} style={className ? undefined : { fill: 'var(--series-color)' }}/>;
    case 'diamond':
      return <polygon key={key} points={`${x},${y - r} ${x + r},${y} ${x},${y + r} ${x - r},${y}`} className={className} style={className ? undefined : { fill: 'var(--series-color)' }}/>;
    case 'triangle':
      return <polygon key={key} points={`${x},${y - r} ${x + r},${y + s} ${x - r},${y + s}`} className={className} style={className ? undefined : { fill: 'var(--series-color)' }}/>;
    case 'cross':
      return className
        ? <g key={key} className="analytics-series-dot-stroke"><path d={`M${x - s},${y - s} L${x + s},${y + s} M${x + s},${y - s} L${x - s},${y + s}`} className={className} style={{ fill: 'none', strokeLinecap: 'round' }}/></g>
        : <path key={key} d={`M${x - s},${y - s} L${x + s},${y + s} M${x + s},${y - s} L${x - s},${y + s}`} style={{ fill: 'none', stroke: 'var(--series-color)', strokeWidth: 1.8, strokeLinecap: 'round' }}/>;
    case 'hollow':
      return className
        ? <g key={key} className="analytics-series-dot-stroke"><circle cx={x} cy={y} r={r} className={className} style={{ fill: 'var(--dos-fill-1)' }}/></g>
        : <circle key={key} cx={x} cy={y} r={r} style={{ fill: 'var(--dos-fill-1)', stroke: 'var(--series-color)', strokeWidth: 1.75 }}/>;
  }
}

const DEFAULT_PLOT_WIDTH = 640;
const PLOT_HEIGHT = 160;

function usePlotWidth() {
  const [width, setWidth] = useState(DEFAULT_PLOT_WIDTH);
  // The plot can appear long after its panel, or be replaced.
  const plotRef = useCallback((node: HTMLDivElement | null) => {
    if (!node || typeof ResizeObserver !== 'function') return;
    const measure = () => {
      const svg = node.querySelector('svg');
      const rect = svg ? svg.getBoundingClientRect() : node.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const next = Math.max(240, Math.round(rect.width * (PLOT_HEIGHT / rect.height)));
      setWidth(prev => Math.abs(prev - next) >= 4 ? next : prev);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  return [plotRef, width] as const;
}

function useChartPointer(
  scale: { nearest: (position: number) => string },
  chosen: string | undefined,
  setSelected: Dispatch<SetStateAction<string>>,
  plotWidth: number,
) {
  const boxRef = useRef<{ left: number; width: number } | null>(null);
  const rafRef = useRef<number | null>(null);
  const clientXRef = useRef(0);
  const scaleRef = useRef(scale);
  const chosenRef = useRef(chosen);
  const widthRef = useRef(plotWidth);
  scaleRef.current = scale;
  chosenRef.current = chosen;
  widthRef.current = plotWidth;

  useEffect(() => {
    const invalidate = () => { boxRef.current = null; };
    window.addEventListener('resize', invalidate, { passive: true });
    return () => {
      window.removeEventListener('resize', invalidate);
      if (rafRef.current !== null) { cancelAnimationFrame(rafRef.current); rafRef.current = null; }
    };
  }, []);

  const onPointerEnter = useCallback((event: PointerEvent<SVGSVGElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    boxRef.current = { left: rect.left, width: rect.width };
  }, []);

  const onPointerLeave = useCallback(() => {
    boxRef.current = null;
    if (rafRef.current !== null) { cancelAnimationFrame(rafRef.current); rafRef.current = null; }
  }, []);

  const onPointerMove = useCallback((event: PointerEvent<SVGSVGElement>) => {
    clientXRef.current = event.clientX;
    if (!boxRef.current) {
      const rect = event.currentTarget.getBoundingClientRect();
      boxRef.current = { left: rect.left, width: rect.width };
    }
    if (rafRef.current !== null) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
      const box = boxRef.current;
      if (!box || !box.width) return;
      const x = (clientXRef.current - box.left) / box.width * widthRef.current;
      const next = scaleRef.current.nearest(x);
      if (next === chosenRef.current) return;
      setSelected(prev => prev === next ? prev : next);
    });
  }, [setSelected]);

  return { onPointerEnter, onPointerLeave, onPointerMove };
}


// Rows are calendar dates. Spacing them in UTC keeps every day the same width, with or without a price.
const utcDay = 86_400_000;
function chartGeometry(series: { days: AnalyticsRow[] }[], metric: Metric, gradient?: string, plotWidth = DEFAULT_PLOT_WIDTH) {
  let start: string | undefined, end: string | undefined, max = 0, hasPoints = false;
  for (const { days } of series) {
    for (const row of days) {
      if (!start || row.key < start) start = row.key;
      if (!end || row.key > end) end = row.key;
      const amount = value(row, metric);
      if (amount !== null) { hasPoints = true; max = Math.max(max, amount); }
    }
  }
  const innerWidth = Math.max(1, plotWidth - 24);
  const first = start ? Date.parse(start) : 0;
  const indexOf = (key: string) => (Date.parse(key) - first) / utcDay;
  const span = end ? indexOf(end) : 0;
  const at = (day: number) => new Date(first + utcDay * day).toISOString().slice(0, 10);
  const nearest = (position: number) => at(Math.max(0, Math.min(span, Math.round((position - 12) / innerWidth * span))));
  const x = (index: number) => span ? 12 + index / span * innerWidth : plotWidth / 2;
  const select = (selection: string) => {
    const chosen = start && end && selection >= start && selection <= end ? selection : end;
    const index = chosen ? indexOf(chosen) : 0;
    return { chosen, index, cursor: x(index) };
  };

  const plots = series.map(({ days }, seriesIndex) => {
    type Point = { x: number; y: number };
    const points = new Map<string, { row: AnalyticsRow; point?: Point }>();
    const segments: Point[][] = [];
    let previous: number | undefined;
    for (const row of days) {
      const amount = value(row, metric);
      if (amount === null) {
        points.set(row.key, { row });
        continue;
      }
      const day = indexOf(row.key);
      const point = { x: x(day), y: 152 - amount / (max || 1) * 140 };
      points.set(row.key, { row, point });
      if (previous === undefined || day !== previous + 1) segments.push([]);
      segments.at(-1)!.push(point);
      previous = day;
    }
    const dash = SERIES_STYLES[seriesIndex % SERIES_STYLES.length].dash;
    const drawing = segments.map((segment, index) => {
      const from = segment[0];
      if (segment.length === 1) {
        return gradient
          ? <circle key={index} cx={from.x} cy={from.y} r="4" className="analytics-trend-dot"/>
          : seriesMarker(seriesIndex, from.x, from.y, 4, 'analytics-series-dot', index);
      }
      const path = segment.map((point, i) => `${i ? 'L' : 'M'}${point.x},${point.y}`).join(' ');
      if (!gradient) return <path key={index} d={path} className="analytics-series-line" style={{ strokeDasharray: dash }}/>;
      return <g key={index}>
        <path d={`${path} L${segment.at(-1)!.x},152 L${from.x},152 Z`} fill={`url(#${gradient})`}/>
        <path d={path} className="analytics-trend-line"/>
      </g>;
    });
    return { points, drawing };
  });
  return { start, end, span, at, nearest, select, plots, max, hasPoints };
}

export function UsageCharts({ report, group, setGroup, pick, comparison, setComparison, metric }: {
  metric:Metric;setMetric?:(value:Metric)=>void;report: AnalyticsReport; group: UsageGroup; setGroup: (group: UsageGroup) => void;
  pick: (group: UsageGroup, row: AnalyticsRow) => void;
  comparison: AnalyticsComparison; setComparison: (comparison: AnalyticsComparison) => void;
}) {
  const rows = report[group];
  const top = useMemo(() => [...rows]
    .sort((a, b) => (value(b, metric) ?? -1) - (value(a, metric) ?? -1)).slice(0, 6), [rows, metric]);
  const rankMax = top.length ? value(top[0], metric) ?? 0 : 0;
  const title = t(usageGroups.find(([key]) => key === group)![1]);
  return <div className="analytics-charts">
    <TrendChart days={report.days} partial={report.partial} metric={metric}/>
    <section className="panel analytics-ranking" aria-label={t("사용량 비교")}>
      <div className="analytics-section-heading"><div><h2>{metric === 'cost' ? t("비용 비교") : t("토큰 비교")}</h2><p>{t("{0} · 상위 {1}개", [title, top.length])}</p></div><select aria-label={t("그래프 비교 기준")} value={group} onChange={event => setGroup(event.target.value as UsageGroup)}>{usageGroups.map(([key, label]) => <option key={key} value={key}>{t(label)}</option>)}</select></div>
      <div className="analytics-bars">{top.map(row => {
        const n = value(row, metric), selectable = canFilterUsage(group,row);
        const display = format(row, metric), exact = exactTitle(row, metric);
        const contents = <><span className="analytics-bar-heading"><span>{analyticsLabel(group, row, report.origin)}</span><strong title={exact}>{display}</strong></span>{n !== null && <span className="analytics-bar-track"><span className="analytics-bar-fill" style={{ width: `${rankMax ? n / rankMax * 100 : 0}%` }}/></span>}</>;
        return selectable ? <button type="button" key={row.key} className="analytics-bar" onClick={() => pick(group, row)} title={t("{0} · {1} · 클릭하여 필터", [analyticsLabel(group, row, report.origin), exact ?? display])}>{contents}</button> : <div key={row.key} className="analytics-bar" title={exact}>{contents}</div>;
      })}</div>
      <p className="analytics-chart-note">{group === 'days' ? t("날짜별 전체 수치는 상세 내역에서 확인하세요.") : t("항목을 선택하면 해당 기록으로 필터합니다.")}{metric === 'cost' && report.total.unknownCostEvents ? t(" 단가가 확인된 금액만 비교합니다.") : ''}</p>
    </section>
    <ComparisonChart report={report} metric={metric} comparison={comparison} setComparison={setComparison}/>
  </div>;
}

function TrendChart({ days, partial, metric }: {
  days: AnalyticsRow[]; partial: boolean; metric: Metric;
}) {
  const [selected, setSelected] = useState('');
  const [plotRef, plotWidth] = usePlotWidth();
  const gradient = useId().replaceAll(':', '');
  const scale = useMemo(() => chartGeometry([{ days }], metric, gradient, plotWidth), [days, metric, gradient, plotWidth]);
  const { chosen, index, cursor } = scale.select(selected);
  const { max, plots: [plot] } = scale;
  const pointer = useChartPointer(scale, chosen, setSelected, plotWidth);
  const entry = chosen ? plot.points.get(chosen) : undefined;
  const readout = entry ? format(entry.row, metric) : t("기록 없음");
  return (
    <section className="panel analytics-trend" aria-label={t("일별 사용 추이")}>
      <div className="analytics-section-heading"><div><h2>{t("일별 사용 추이")}</h2><p>{t("기간 필터와 같은 현지 날짜 기준입니다.")}</p></div></div>
      <div className="analytics-trend-readout" aria-live="polite"><span>{chosen ? date(chosen) : t("날짜 없음")}</span><strong title={entry && exactTitle(entry.row, metric)}>{readout}</strong></div>
      {scale.hasPoints ? <div ref={plotRef} className="analytics-plot"><div className="analytics-y-axis" aria-hidden="true"><span>{short(max, metric)}</span><span>{short(max / 2, metric)}</span><span>{short(0, metric)}</span></div>
          <svg viewBox={`0 0 ${plotWidth} ${PLOT_HEIGHT}`} role="img" aria-label={t("일별 {0} 추이. 날짜 선택으로 값을 확인하세요.", [metric === 'cost' ? t("API 환산 비용") : t("캐시 포함 전체 토큰")])}
            onPointerEnter={pointer.onPointerEnter} onPointerLeave={pointer.onPointerLeave} onPointerMove={pointer.onPointerMove}>
            <defs><linearGradient id={gradient} x1="0" y1="0" x2="0" y2="1"><stop offset="0%" className="analytics-area-start"/><stop offset="100%" className="analytics-area-end"/></linearGradient></defs>
            {[12, 82, 152].map(y => <line key={y} x1="0" x2={plotWidth} y1={y} y2={y} className="analytics-grid-line"/>)}
            {plot.drawing}
            {chosen && <line x1={cursor} x2={cursor} y1="8" y2="152" className="analytics-cursor-line"/>}
            {entry?.point && <circle cx={entry.point.x} cy={entry.point.y} r="5" className="analytics-selected-dot"/>}
          </svg>
          <div className="analytics-x-axis" aria-hidden="true"><span>{date(days[0].key)}</span>{scale.span > 1 && <span>{date(scale.at(Math.floor(scale.span/2)))}</span>}<span>{days.length > 1 ? date(days.at(-1)!.key) : ''}</span></div>
          <input className="analytics-date-slider" type="range" aria-label={t("추이 날짜")} aria-valuetext={`${chosen!.replaceAll('-', '.')} · ${readout}`} min="0" max={scale.span} value={index} disabled={!scale.span} onChange={event => setSelected(scale.at(Number(event.target.value)))}/>
        </div> : <p className="analytics-chart-unavailable">{t("단가가 확인되지 않아 비용 그래프를 그릴 수 없습니다. ‘토큰’을 선택하면 사용량을 확인할 수 있습니다.")}</p>}
      <p className="analytics-chart-note">{metric === 'cost' ? t("API 환산 USD · 미확인 금액과 기록이 없는 날짜는 연결하지 않습니다.") : t("입력·출력·캐시 토큰 합계 · 기록이 없는 날짜는 연결하지 않습니다.")}{partial ? t(" 수집된 일부 기록 기준입니다.") : ''}</p>
    </section>
  );
}

type Series = NonNullable<AnalyticsReport['comparison']>['series'];
function ComparisonChart({ report, metric, comparison, setComparison }: {
  report: AnalyticsReport; metric: Metric; comparison: AnalyticsComparison; setComparison: (value: AnalyticsComparison) => void;
}) {
  const [open, setOpen] = useState(false);
  const locale = intlLocale();
  const rows = report[comparison.group];
  const series = useMemo(() => report.comparison?.group === comparison.group
    ? report.comparison.series.filter(item => !comparison.keys || comparison.keys.includes(item.total.key))
    : [], [report.comparison, comparison]);
  const options = useMemo(() => {
    const map = new Map(rows.map(row => [row.key, row]));
    for (const item of series) map.set(item.total.key, item.total);
    return map;
  }, [rows, series]);
  const keys = useMemo(() => comparison.keys?.filter(key => options.has(key)) ?? series.map(item => item.total.key),
    [comparison.keys, options, series]);
  const labels = useMemo(() => {
    if (!open) return null;
    const toggle = (key: string) => setComparison({
      ...comparison, keys: keys.includes(key) ? keys.filter(value => value !== key) : [...keys, key].slice(0, 6),
    });
    return [...options.values()].map(row => {
      const checked = keys.includes(row.key);
      return <label key={row.key}>
        <input type="checkbox" checked={checked} disabled={keys.length >= 6 && !checked} onChange={() => toggle(row.key)}/>
        <span>{analyticsLabel(comparison.group, row, report.origin)}</span><small title={exactTitle(row, metric)}>{format(row, metric)}</small>
      </label>;
    });
  }, [open, options, keys, comparison, setComparison, report.origin, metric, locale]);
  return <section className="panel analytics-multi-comparison" aria-label={t("여러 항목 추이 비교")}>
    <div className="analytics-section-heading"><div><h2>{t("여러 항목 추이 비교")}</h2><p>{t("최대 6개 항목 · 같은 기간과 지표로 비교합니다.")}</p></div><select aria-label={t("추이 비교 기준")} value={comparison.group} onChange={event=>setComparison({group:event.target.value as AnalyticsComparison['group']})}>{usageGroups.filter(([key])=>key!=='days').map(([key,label])=><option key={key} value={key}>{t(label)}</option>)}</select></div>
    <details className="analytics-series-picker" onToggle={event => setOpen(event.currentTarget.open)}>
      <summary>{t("비교 항목 선택 · {0}개", [keys.length])}</summary>
      {open && <>
        <div className="analytics-series-actions">
          <button type="button" className="text-button" onClick={() => setComparison({ group: comparison.group })}>{t("상위 3개 선택")}</button>
          <button type="button" className="text-button" onClick={() => setComparison({ ...comparison, keys: [] })}>{t("선택 해제")}</button>
        </div>
        <div className="analytics-series-options">{labels}</div>
      </>}
    </details>
    <ComparisonPlot series={series} metric={metric} group={comparison.group} origin={report.origin}/>
    <p className="analytics-chart-note">{metric==='cost'?t("API 환산 USD · 미확인 금액과 기록이 없는 날짜는 연결하지 않습니다."):t("입력·출력·캐시 토큰 합계 · 기록이 없는 날짜는 연결하지 않습니다.")}</p>
  </section>;
}

function ComparisonPlot({ series, metric, group, origin }: {
  series: Series; metric: Metric; group: AnalyticsComparison['group']; origin: string;
}) {
  const [selected, setSelected] = useState('');
  const [hovered, setHovered] = useState<string>();
  const [focused, setFocused] = useState<string>();
  const [plotRef, plotWidth] = usePlotWidth();
  const scale = useMemo(() => chartGeometry(series, metric, undefined, plotWidth), [series, metric, plotWidth]);
  const active = series.length > 1 ? series.find((item, i) =>
    item.total.key === (hovered ?? focused) && scale.plots[i].drawing.length > 0) : undefined;
  const { chosen, index, cursor } = scale.select(selected);
  const { hasPoints, max, plots } = scale;
  const pointer = useChartPointer(scale, chosen, setSelected, plotWidth);
  if (!chosen) return <p className="analytics-chart-unavailable">{series.length
    ? t("단가가 확인되지 않아 비용 그래프를 그릴 수 없습니다. ‘토큰’을 선택하면 사용량을 확인할 수 있습니다.")
    : t("비교할 항목을 선택하세요.")}</p>;
  const shown = plots.flatMap(plot => plot.points.get(chosen)?.row ?? []), total = together(shown);
  const xAxis = <div className="analytics-x-axis" aria-hidden="true"><span>{date(scale.start!)}</span><span>{scale.span ? date(scale.end!) : ''}</span></div>;
  const dateSlider = <input className="analytics-date-slider" type="range" aria-label={t("비교 날짜")} aria-valuetext={chosen.replaceAll('-', '.')} min="0" max={scale.span} value={index} disabled={!scale.span} onChange={event => setSelected(scale.at(Number(event.target.value)))}/>;
  return <>
      <div className="analytics-trend-readout"><span>{date(chosen)} · {t("비교 항목 합계")}</span><strong title={exactTitle(total, metric)}>{!shown.length ? t("기록 없음") : metric === 'cost' ? usageAmount(total) : tokenText(total.tokens)}</strong></div>
      {hasPoints?<div ref={plotRef} className="analytics-plot"><div className="analytics-y-axis" aria-hidden="true"><span>{short(max,metric)}</span><span>{short(max/2,metric)}</span><span>{short(0,metric)}</span></div>
        <svg viewBox={`0 0 ${plotWidth} ${PLOT_HEIGHT}`} role="img" aria-label={t("선택한 항목의 날짜별 추이 비교")}
          onPointerEnter={pointer.onPointerEnter} onPointerLeave={pointer.onPointerLeave} onPointerMove={pointer.onPointerMove}>
          {[12,82,152].map(height=><line key={height} x1="0" x2={plotWidth} y1={height} y2={height} className="analytics-grid-line"/>)}
          {series.map((item, idx) => {
            const plot = plots[idx], point = plot.points.get(chosen)?.point;
            return <g key={item.total.key} className="analytics-series" data-series={idx} data-key={item.total.key}
              data-highlight={active && active === item}>
              {plot.drawing}
              {point && seriesMarker(idx, point.x, point.y, 5, 'analytics-series-dot')}
            </g>;
          })}
          <line x1={cursor} x2={cursor} y1="8" y2="152" className="analytics-cursor-line"/>
        </svg>
        {xAxis}
        {dateSlider}
      </div>:<>
        <p className="analytics-chart-unavailable">{t("단가가 확인되지 않아 비용 그래프를 그릴 수 없습니다. ‘토큰’을 선택하면 사용량을 확인할 수 있습니다.")}</p>
        {xAxis}
        {dateSlider}
      </>}
      <div className="analytics-series-legend" aria-live="polite">{series.map((item, idx) => {
        const row = plots[idx].points.get(chosen)?.row;
        const label = analyticsLabel(group, item.total, origin);
        const focusable = hasPoints && series.length > 1 && plots[idx].drawing.length > 0;
        const pattern = SERIES_STYLES[idx % SERIES_STYLES.length];
        return <div key={item.total.key} className="analytics-series" data-series={idx}
          role="group" aria-label={label} tabIndex={focusable ? 0 : undefined}
          onFocus={() => setFocused(item.total.key)} onBlur={() => setFocused(undefined)}
          onPointerEnter={() => setHovered(item.total.key)} onPointerLeave={() => setHovered(undefined)}>
          <span className="analytics-series-swatch" aria-hidden="true">
            <svg width="26" height="12" viewBox="0 0 26 12" aria-hidden="true" style={{ display: 'block', overflow: 'visible' }}>
              <line x1="1" y1="6" x2="25" y2="6" style={{ stroke: 'var(--series-color)', strokeWidth: 2, strokeLinecap: 'round', strokeDasharray: pattern.legendDash }}/>
              {seriesMarker(idx, 13, 6, 3.2)}
            </svg>
          </span><span>{label}</span>
          <strong title={row && exactTitle(row, metric)}>{row ? format(row, metric) : t("기록 없음")}</strong>
        </div>;
      })}</div>
  </>;
}
