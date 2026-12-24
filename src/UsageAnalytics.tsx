import { localDay, rollingRange, usageRange, usageFacets, usageFacetScope, usageAccountNames, nameAccounts, type UsageFacets } from './analytics-filters';
import { analyticsLabel } from './analytics-label';
import { t, displayMessage, intlLocale, useLocale, formatCompactResetTime, formatDayRange, formatFullDateTime, formatShortDateTime } from './i18n';
import { accountPageSize, useAccountPages } from './AccountPages';
import { quotaReading, quotaWindow } from '../shared/usage-windows';
import { useAccountChoiceFocus } from './LaunchAccounts';
import { Button } from './Button';
import { Empty, NoResults } from './Empty';
import { Modal } from './Modal';
import { Fragment, createContext, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import type { Command, Snapshot, UsageWindow } from '../shared/types';
import { accountSearchLabels } from '../shared/account-label';
import type { AnalyticsComparison, AnalyticsQuery } from '../shared/analytics-query';
import type { AnalyticsReport, AnalyticsRow } from '../shared/analytics';
import { undatedModel } from '../shared/usage-pricing';
import { Icon } from './icons';
import { awaitsResponse, sessionDisplayName, sessionLabel } from './session-label';
import { UsagePrices, formatPriceVersion } from './UsagePrices';
import { UsageCharts, canFilterUsage, usageGroups, usageAmount as amount, usageExactAmount as exactAmount, unknownCost, type UsageGroup } from './UsageCharts';
import './usage-charts.css';

function isValidCustomRange(q: AnalyticsQuery): boolean {
  if (!Number.isSafeInteger(q.from) || q.from < 0 || !Number.isSafeInteger(q.to) || q.to < 0) return false;
  if (q.to <= q.from) return false;
  if (!q.calendarZone) return q.to - q.from <= 366 * 86400000;
  if (q.calendarZone.length > 100) return false;
  try {
    const date = new Intl.DateTimeFormat('en-CA', { timeZone: q.calendarZone, year: 'numeric', month: '2-digit', day: '2-digit' });
    const dayNumber = (at: number) => {
      if (date.format(at) === date.format(at - 1)) return NaN;
      const parts = Object.fromEntries(date.formatToParts(at).map(part => [part.type, part.value]));
      return Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day)) / 86400000;
    };
    const days = dayNumber(q.to) - dayNumber(q.from);
    return days >= 1 && days <= 366;
  } catch {
    return false;
  }
}
const priorSelection = (key: string) => t("이전 선택 · {0}", [key.slice(0, 12)]);
const emptyFacets: UsageFacets = { projects: [], models: [], devices: [], accounts: [] };
type UsageData = { report: AnalyticsReport | null; facets: UsageFacets };
type ShownQuery = AnalyticsQuery & { priceVersion: string };
type CsvNotice = { state: 'saving' | 'canceled' } | { state: 'saved'; name: string; query: ShownQuery } | { state: 'failed'; message: string };
const initialData: UsageData = { report: null, facets: emptyFacets };

function sameRow(a: AnalyticsRow, b: AnalyticsRow) {
  return a.key === b.key && a.provider === b.provider && a.label === b.label
    && a.costUsd === b.costUsd && a.events === b.events && a.unknownCostEvents === b.unknownCostEvents
    && a.input === b.input && a.output === b.output && a.cacheRead === b.cacheRead
    && a.cacheWrite === b.cacheWrite && a.cacheWrite5m === b.cacheWrite5m
    && a.cacheWrite1h === b.cacheWrite1h && a.cacheWriteUnknown === b.cacheWriteUnknown;
}

function sameRows(a: AnalyticsRow[], b: AnalyticsRow[]) {
  return a.length === b.length && a.every((row, i) => sameRow(row, b[i]));
}

// IPC clones each report. Reuse unchanged row sets, while accepting the new
// query, collection status, prices and any other metadata on every refresh.
function receiveReport(previous: UsageData, next: AnalyticsReport): UsageData {
  const prior = previous.report;
  if (!prior) return { report: next, facets: usageFacets(next) };
  const report = { ...next };
  let sameFacets = true;
  for (const group of ['projects', 'accounts', 'models', 'devices'] as const) {
    if (sameRows(prior[group], next[group])) report[group] = prior[group];
    else sameFacets = false;
  }
  if (sameRows(prior.days, next.days)) report.days = prior.days;
  if (prior.customModels.length === next.customModels.length && prior.customModels.every((key, i) => key === next.customModels[i])) {
    report.customModels = prior.customModels;
  }
  const a = prior.comparison, b = next.comparison;
  if (a && b && a.group === b.group && a.series.length === b.series.length
    && a.series.every(({ total, days }, i) => sameRow(total, b.series[i].total) && sameRows(days, b.series[i].days))) {
    report.comparison = a;
  }
  return { report, facets: sameFacets ? previous.facets : usageFacets(report, previous.facets) };
}

const DETAIL_PAGE_SIZE = 50;
const count = (value: number) => value.toLocaleString(intlLocale());
let cachedTimeZone: string | undefined;
let timeZoneListenerAttached = false;
function resolvedTimeZone(): string {
  if (!timeZoneListenerAttached && typeof document !== 'undefined') {
    timeZoneListenerAttached = true;
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) cachedTimeZone = undefined;
    });
  }
  return (cachedTimeZone ??= Intl.DateTimeFormat().resolvedOptions().timeZone);
}
function stamp(value: number | null) {
  if (value === null) return t("아직 없음");
  return formatFullDateTime(value, resolvedTimeZone());
}
/** The end is exclusive: a range that ends at midnight does not include that day. */
const shownDays = ({ from, to }: Pick<AnalyticsQuery, 'from' | 'to'>) => formatDayRange(from, to - 1);
function resolveRange(period: string, from: string, to: string, now = new Date()) {
  if (period === 'this-month') {
    return rollingRange(new Date(now.getFullYear(), now.getMonth(), 1).getTime(), now);
  }
  if (period === 'last-month') {
    const startDay = localDay(new Date(now.getFullYear(), now.getMonth() - 1, 1));
    const endDay = localDay(new Date(now.getFullYear(), now.getMonth(), 0));
    return usageRange('custom', startDay, endDay, now);
  }
  return usageRange(period, from, to, now);
}
// Only the expanded filter and a selected conversation need the history.
export const UsageSessions = createContext<Snapshot['sessions']>([]);
type Work = Snapshot['sessions'][number];
type WorkSelection = { selected: string; names: ReadonlyMap<string, string>; searched: ReadonlyMap<string, string>; choose: (id: string) => void };

const ShownWork = memo(function ShownWork({ id }: { id: string }) {
  const work = useContext(UsageSessions).find(session => session.kind === 'work' && session.id === id);
  return <>{work?.name && <><bdi>{sessionDisplayName(work)}</bdi> · </>}{id.slice(0, 8)}</>;
});

function projectLabel(row: AnalyticsRow, origin: string) {
  return `${analyticsLabel('projects', row, origin)} · ${row.key.slice(0, 6)}`;
}

function QueryRange({ query }: { query: ShownQuery }) {
  const friendlyVersion = formatPriceVersion(query.priceVersion);
  return <>{t("조회 시작")} <time dateTime={new Date(query.from).toISOString()}>{stamp(query.from)}</time>
    {' · '}{t("조회 종료(미포함)")} <time dateTime={new Date(query.to).toISOString()}>{stamp(query.to)}</time>
    {' · '}{t("가격 버전")} {friendlyVersion !== query.priceVersion ? <><span title={query.priceVersion}>{friendlyVersion}</span> (<code>{query.priceVersion}</code>)</> : <code>{query.priceVersion}</code>}</>;
}

function workContext(work: Work, names: WorkSelection['names']) {
  const project = work.cwd.split('/').filter(Boolean).at(-1) ?? '/';
  return [project, names.get(work.accountId), work.id.slice(0, 8)].filter(Boolean).join(' · ');
}

function sameLabels(previous: WorkSelection['names'], next: WorkSelection['names']) {
  if (previous === next) return true;
  if (previous.size !== next.size) return false;
  for (const [id, name] of next) if (previous.get(id) !== name) return false;
  return true;
}

const WorkFilter = memo(function WorkFilter({ selected, names, searched, choose }: WorkSelection) {
  useLocale();
  const sessions = useContext(UsageSessions);
  const [open, setOpen] = useState(false);
  const restore = useRef(false);
  // Transfer focus across the native selector and the search button only if this filter owned it at removal.
  const control = useCallback((node: HTMLElement | null) => {
    if (!node) return;
    if (restore.current && document.activeElement === document.body) node.focus();
    return () => { restore.current = open || document.activeElement === node; };
  }, [open]);
  const works = useMemo(() => sessions.filter(s => s.kind === 'work'), [sessions]);
  const workNameCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const work of works) counts.set(sessionDisplayName(work), (counts.get(sessionDisplayName(work)) ?? 0) + 1);
    return counts;
  }, [works]);
  const current = selected && works.find(s => s.id === selected);
  const value = current ? `${sessionDisplayName(current)} · ${workContext(current, names)}` : selected ? t("이전 대화 ") + selected.slice(0, 8) : t("전체");
  const many = works.length > accountPageSize || open;
  return <>
    <label>{t("대화")}
      {many ? <button ref={control} type="button" className="launch-selector" aria-haspopup="dialog" aria-label={`${t("분석 대화")} · ${value} · ${t("검색")}`}
        title={value} onClick={() => setOpen(true)}>
        <strong>{value}</strong><span>{t("검색")}<Icon name="search"/></span>
      </button> : <select ref={control} aria-label={t("분석 대화")} title={selected ? value : undefined} value={selected} onChange={event => choose(event.target.value)}>
        <option value="">{t("전체")}</option>
        {works.map(work => <option key={work.id} value={work.id}>{sessionDisplayName(work)}
          {(workNameCounts.get(sessionDisplayName(work)) ?? 0) > 1 && ` · ${workContext(work, names)}`}
        </option>)}
        {selected && !current && <option value={selected}>{value}</option>}
      </select>}
    </label>
    {open && <WorkPicker works={works} names={names} searched={searched} selected={selected} value={value}
      choose={id => { choose(id); setOpen(false); }} close={() => setOpen(false)}/>}
  </>;
}, (previous, next) => {
  if (previous.selected !== next.selected || previous.choose !== next.choose) return false;
  // A usage refresh replaces the maps even when every account label is unchanged.
  return sameLabels(previous.names, next.names) && sameLabels(previous.searched, next.searched);
});

function WorkPicker({ works, selected, value, names, searched, choose, close }: WorkSelection & { works: Work[]; value: string; close: () => void }) {
  const [query, setQuery] = useState('');
  const search = useRef<HTMLInputElement>(null);
  const remember = useAccountChoiceFocus(() => search.current);
  const term = query.normalize('NFKC').trim().toLowerCase();
  const rows = useMemo(() => works.slice().reverse(), [works]);
  const index = useMemo(() => term ? rows.map(work =>
    `${sessionDisplayName(work)} ${work.cwd} ${names.get(work.accountId) ?? ''} ${searched.get(work.accountId) ?? ''} ${work.provider} ${work.id}`.normalize('NFKC').toLowerCase()
  ) : null, [rows, names, searched, !!term]);
  const matches = useMemo(() => {
    if (!index) return rows;
    const terms = term.split(/\s+/);
    return rows.filter((_, i) => terms.every(part => index[i].includes(part)));
  }, [rows, index, term]);
  // Only typing can arm Enter for a unique match. A readback may remove the focused row.
  const direct = useRef<string | undefined>(undefined);
  useLayoutEffect(() => { direct.current = matches.length === 1 ? matches[0].id : undefined; }, [query]);
  const { groups, pager, scroll } = useAccountPages([{ key: '', accounts: matches }], term, term ? undefined : selected,
    { previous: t("이전 검색 결과"), page: t("대화 페이지"), next: t("다음 검색 결과") });
  useLayoutEffect(() => {
    if (!term) scroll.current?.querySelector('[aria-pressed=true]')?.scrollIntoView({ block: 'nearest' });
  }, [selected, term]);
  const move = (event: KeyboardEvent) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key === 'Enter' && event.target === search.current && !event.repeat && matches.length) {
      event.preventDefault();
      if (matches.length === 1 && direct.current === matches[0].id) choose(matches[0].id);
      else scroll.current?.querySelector('button')?.focus();
      return;
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const buttons = Array.from(scroll.current?.querySelectorAll('button') ?? []);
    const index = buttons.findIndex(button => button === event.target);
    if (index < 0 && event.target !== search.current) return;
    event.preventDefault();
    const next = index + (event.key === 'ArrowDown' ? 1 : -1);
    if (next < 0) search.current?.focus();
    else buttons[next]?.focus();
  };
  return <Modal wide title={t("분석 대화")} close={close}>
    <div className="launch-compare" onFocus={remember} onKeyDown={move}>
      <div className="filter-bar">
        <label className="search-input"><Icon name="search"/><input ref={search} data-initial-focus type="search" autoComplete="off"
          aria-label={t("대화 검색")} placeholder={t("이름, 프로젝트, 계정, 대화 ID 검색")} value={query} onChange={event => setQuery(event.target.value)}/></label>
        <span className="launch-reading" role="status">{t("검색 결과 {0}개", [count(matches.length)])}</span>
        {pager}
      </div>
      <div className="launch-results analytics-work-results" ref={scroll}>
        {!matches.length && <NoResults showAll={() => { setQuery(''); search.current?.focus(); }}>{t("검색 결과가 없습니다.")}</NoResults>}
        {groups[0]?.accounts.map(work => <button type="button" key={work.id} aria-pressed={work.id === selected}
          title={`${work.cwd} · ${work.id}`} onClick={() => choose(work.id)}>
          <Icon name={work.id === selected ? 'check' : 'terminal'}/>
          <span><strong>{sessionDisplayName(work)}</strong><small>{workContext(work, names)}</small></span>
          <time>{stamp(work.startedAt)}</time>
        </button>)}
      </div>
      <div className="modal-actions">
        <span className="launch-current" title={value}>{t("선택됨")} · {value}</span>
        <Button type="button" onClick={() => choose('')}>{t("전체 대화")}</Button>
      </div>
    </div>
  </Modal>;
}

const rowTokens = (row: AnalyticsRow) => row.input + row.output + row.cacheRead + row.cacheWrite + row.cacheWrite5m + row.cacheWrite1h + row.cacheWriteUnknown;

function needsMetricFetch(report: AnalyticsReport | null, comparison: AnalyticsComparison, metric: 'cost' | 'tokens') {
  if (!report) return true;
  if ([report.projects, report.accounts, report.models, report.devices, report.days].some(rows => rows.length >= 500)) return true;
  if (comparison.keys) return false;
  const rows = report[comparison.group];
  if (rows.length <= 3) return false;
  const loaded = new Set(report.comparison?.series.map(item => item.total.key) ?? []);
  const top = [...rows]
    .sort((a, b) => ((metric === 'cost' ? b.costUsd : rowTokens(b)) ?? -1) - ((metric === 'cost' ? a.costUsd : rowTokens(a)) ?? -1))
    .slice(0, 3);
  return top.some(row => !loaded.has(row.key));
}

type Props=Pick<Snapshot, 'accounts' | 'devices' | 'convertingUsage'> & {/** The notice above every page explains it. */damaged:boolean;active:Snapshot['sessions'];waiting?:Snapshot['waitingSessions'];busy:boolean;visible:boolean;connect:(initial:'choose')=>void;act:(command:Command,success?:string,callerHandlesError?:boolean|(()=>boolean))=>Promise<unknown>};
export function UsageAnalytics({accounts,devices,convertingUsage,damaged,active,waiting,busy,visible,connect,act}:Props) {
  const [{ report, facets }, setData] = useState(initialData);
  const locale = intlLocale();
  const [error,setError]=useState(''),[loading,setLoading]=useState(false);
  // A date that was not chosen stays today, also after midnight.
  const today = localDay(new Date());
  const [period,setPeriod]=useState('7'),[chosen,setChosen]=useState<{from?:string;to?:string}>({}),[provider,setProvider]=useState(''),[account,setAccount]=useState(''),[project,setProject]=useState(''),[model,setModel]=useState(''),[origin,setOrigin]=useState(''),[work,setWork]=useState(''),[allDevices,setAllDevices]=useState(false);
  const [debounced, setDebounced] = useState(chosen);
  useEffect(() => {
    if (period !== 'custom') {
      setDebounced(chosen);
      return;
    }
    const timer = setTimeout(() => setDebounced(chosen), 250);
    return () => clearTimeout(timer);
  }, [period, chosen]);
  const { from = today, to = today } = chosen;
  const facetScope=useRef(''),serial=useRef(0),mounted=useRef(true),pending=useRef<number|null>(null);
  const refreshTimer=useRef<ReturnType<typeof setTimeout>>(undefined);
  const activeCountRef = useRef(active.length);
  activeCountRef.current = active.length;
  const lastPollIntervalRef = useRef(30_000);
  const csvRequest = useRef<CsvNotice>(undefined);
  const [csv, setCsv] = useState<CsvNotice>(), [copyError, setCopyError] = useState('');
  const exportPending = useRef(false);
  const exportArea = useRef<HTMLDivElement>(null), moreFilters = useRef<HTMLElement>(null);
  const exportFocused = useRef(false);
  const exportScroll = useRef(0);
  useLayoutEffect(() => {
    const area = exportArea.current;
    const button = area?.querySelector<HTMLButtonElement>('[data-csv-export]') ?? null;
    if (!visible || !csv || csv.state === 'saving' || !button || !area) return;
    if (exportFocused.current) {
      exportFocused.current = false;
      if (document.activeElement === document.body && !button.disabled) {
        button.focus({ preventScroll: true });
      }
    }
    if (document.activeElement !== button || window.scrollY !== exportScroll.current) return;
    const box = button.getBoundingClientRect();
    if (box.bottom <= 0 || box.top >= window.innerHeight) return;
    // Reveal the outcome only while the user is still at Save. A long
    // filename can be taller than the window, so keep the action in view.
    const region = area.getBoundingClientRect();
    if (region.bottom <= window.innerHeight && box.top >= 0) return;
    if (region.height <= window.innerHeight) area.scrollIntoView({ block: 'nearest' });
    else button.scrollIntoView({ block: 'center' });
  }, [csv, visible]);
  const [priceVersion,setPriceVersion]=useState(''),[priceRevision,setPriceRevision]=useState(0);
  const [shownQuery,setShownQuery]=useState<ShownQuery|null>(null),[shownKey,setShownKey]=useState('');
  const [expanded,setExpanded]=useState({filters:false,usage:false,executions:false,quotas:false});
  const [metric,setMetric]=useState<'cost'|'tokens'>('cost');
  const [fetchMetric,setFetchMetric]=useState<'cost'|'tokens'>('cost');
  const [group,setGroup]=useState<UsageGroup>('projects');
  const [comparison,setComparison]=useState<AnalyticsComparison>({group:'projects'});
  const switchMetric = useCallback((next: 'cost' | 'tokens') => {
    setMetric(next);
    if (needsMetricFetch(report, comparison, next)) setFetchMetric(next);
  }, [report, comparison]);
  const scopeKey = allDevices ? JSON.stringify([devices.enabled, devices.peers.map(p => p.id).sort(), devices.devices.filter(d => !d.local).map(d => d.id).sort()]) : 'local';
  const lastScope = useRef(scopeKey);
  const scopeChanged = scopeKey !== lastScope.current;
  const resetting = scopeChanged && !!(account || origin || project || work || model || comparison.keys?.length);
  useLayoutEffect(() => {
    if (!scopeChanged) return;
    lastScope.current = scopeKey;
    serial.current++;
    setData(initialData); setShownQuery(null); setShownKey('');
    setAccount(''); setOrigin(''); setProject(''); setWork(''); setModel('');
    setComparison(current => current.keys?.length ? { group: current.group } : current);
  }, [scopeKey]);
  const queryFrom = period === 'custom' ? debounced.from ?? today : '';
  const queryTo = period === 'custom' ? debounced.to ?? today : '';
  const filterKey = JSON.stringify([period, queryFrom, queryTo, provider, account, project, model, origin, work, scopeKey, priceVersion, priceRevision, fetchMetric, comparison]);
  function query(): AnalyticsQuery {
    return {
      ...resolveRange(period, queryFrom, queryTo), allDevices, comparison, rankBy: fetchMetric,
      ...(provider === 'claude' || provider === 'codex' ? { provider } : {}),
      ...(account ? { accountId: account } : {}), ...(project ? { projectId: project } : {}),
      ...(model ? { model: model.slice(model.indexOf(':') + 1) } : {}),
      ...(origin ? { origin } : {}), ...(work ? { workId: work } : {}),
      ...(priceVersion ? { priceVersion } : {}),
    };
  }
  const invalidRange = useMemo(() => period === 'custom' && !isValidCustomRange(query()), [period, queryFrom, queryTo]);
  async function load(collect = false) {
    if (!visible || document.hidden || pending.current === serial.current) return;
    clearTimeout(refreshTimer.current);
    const request = ++serial.current, requestedQuery = query();
    pending.current = request;
    setLoading(true);
    let nextReport: AnalyticsReport | null = null;
    try {
      const next = await window.relay.invoke({ type: collect ? 'analytics.collect' : 'analytics.get', query: requestedQuery });
      if (!mounted.current || request !== serial.current) return;
      nextReport = next;
      setShownQuery({ ...requestedQuery, priceVersion: next.priceVersion });
      setShownKey(filterKey);
      setError('');
      const scope = usageFacetScope(next.remote);
      const preserve = facetScope.current === scope;
      facetScope.current = scope;
      setData(previous => receiveReport(preserve ? previous : initialData, next));
    } catch (failure) {
      if (mounted.current && request === serial.current) setError((failure as Error).message);
    } finally {
      // Only the displayed query schedules its next read, including after a
      // manual collection. A superseded reply must not delay this view.
      if (mounted.current && request === serial.current) {
        pending.current = null;
        setLoading(false);
        const fastPoll = Boolean(nextReport?.collecting || nextReport?.pending || activeCountRef.current > 0);
        const delay = fastPoll ? 5000 : 30_000;
        lastPollIntervalRef.current = delay;
        if (!document.hidden) refreshTimer.current = setTimeout(() => {
          if (request === serial.current) void load();
        }, delay);
      }
    }
  }
  const hasActiveWork = active.length > 0;
  useEffect(() => {
    if (!visible || document.hidden || resetting || invalidRange || !hasActiveWork || pending.current !== null) return;
    if (lastPollIntervalRef.current <= 5000) return;
    const request = serial.current;
    clearTimeout(refreshTimer.current);
    lastPollIntervalRef.current = 5000;
    refreshTimer.current = setTimeout(() => {
      if (request === serial.current) void load();
    }, 5000);
  }, [hasActiveWork, visible, resetting, invalidRange]);
  useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;serial.current++;};},[]);
  // Leaving and returning to the same filters retires the original request.
  useLayoutEffect(() => {
    setCsv(undefined);
    return () => { csvRequest.current = undefined; };
  }, [filterKey, visible]);
  useEffect(() => {
    setError(''); setCopyError('');
    if (resetting || !visible) return;
    if (invalidRange) {
      setLoading(false);
      setError("시작일과 종료일을 확인하세요. 최대 366일까지 조회할 수 있습니다.");
      return;
    }
    const visibilityChanged = () => {
      if (document.hidden) clearTimeout(refreshTimer.current);
      else void load();
    };
    void load();
    document.addEventListener('visibilitychange', visibilityChanged);
    return () => {
      serial.current++;
      clearTimeout(refreshTimer.current);
      document.removeEventListener('visibilitychange', visibilityChanged);
    };
  }, [filterKey, visible, resetting, invalidRange, damaged]);
  const [detailLimit, setDetailLimit] = useState(DETAIL_PAGE_SIZE);
  useEffect(() => { setDetailLimit(DETAIL_PAGE_SIZE); }, [group, filterKey]);
  const reset = () => { setAllDevices(false); setProvider(''); setAccount(''); setProject(''); setModel(''); setOrigin(''); setWork(''); setPeriod('7'); };
  const costs = useMemo(() => new Map(report?.activeWorkCosts?.map(row => [row.workId, row.total])), [report]);
  const accountNames = useMemo(() => usageAccountNames(accounts, facets.accounts, devices.devices), [accounts, facets.accounts, devices.devices, locale]);
  const namesKey = JSON.stringify([...accountNames]);
  const namedReport = useMemo(() => report && nameAccounts(report, accountNames), [report, namesKey]);
  const searchedAccounts = useMemo(() => accountSearchLabels(accounts), [accounts]);
  const accountProviders = useMemo(() => {
    const map = new Map<string, 'claude' | 'codex'>();
    for (const row of facets.accounts) if (row.provider === 'claude' || row.provider === 'codex') map.set(row.key, row.provider);
    for (const item of accounts) map.set(item.id, item.provider);
    return map;
  }, [accounts, facets.accounts]);
  const pick = useCallback((kind: UsageGroup, row: AnalyticsRow) => {
    if (!canFilterUsage(kind, row)) return;
    if (kind === 'projects') setProject(row.key);
    if (kind === 'accounts') {
      setAccount(row.key);
      const nextProvider = row.provider ?? accountProviders.get(row.key);
      if (nextProvider) setModel(current => current && !current.startsWith(`${nextProvider}:`) ? '' : current);
    }
    if (kind === 'models') {
      const nextProvider = row.provider!;
      setProvider(nextProvider);
      setModel(row.key);
      setAccount(current => current && accountProviders.get(current) !== nextProvider ? '' : current);
    }
    if (kind === 'devices') setOrigin(row.key);
  }, [accountProviders]);
  const filteredAccountNames = useMemo(() => {
    if (!provider) return accountNames;
    return new Map([...accountNames].filter(([key]) => accountProviders.get(key) === provider));
  }, [accountNames, accountProviders, provider]);
  const accountOptions = useMemo(() => [...filteredAccountNames].map(([key, label]) => <option key={key} value={key}>{label}</option>), [filteredAccountNames]);
  const models = useMemo(() => facets.models.filter(row => !row.key.startsWith('unknown:') && (!provider || row.provider === provider)), [facets.models, provider]);
  const knownModels = useMemo(() => facets.models
    .filter((row): row is AnalyticsRow & { provider: 'claude' | 'codex' } => !row.key.startsWith('unknown:') && (row.provider === 'claude' || row.provider === 'codex'))
    .map(row => ({ provider: row.provider, model: row.key.slice(row.key.indexOf(':') + 1) })), [facets.models]);
  const missingAccount = account && !filteredAccountNames.has(account);
  const missingProject = project && !facets.projects.some(row => row.key === project);
  const missingOrigin = origin && !facets.devices.some(row => row.key === origin);
  const missingModel = model && !models.some(row => row.key === model);
  const missing = missingAccount || missingProject || missingOrigin || missingModel;
  // The button that clears a condition disappears with it, and the one that clears them all is then disabled.
  const keepFilterFocus = () => moreFilters.current?.focus({ preventScroll: true });
  const clearMissing = () => {
    if (missingAccount) setAccount('');
    if (missingProject) setProject('');
    if (missingOrigin) setOrigin('');
    if (missingModel) setModel('');
  };
  const charts = useMemo(() => namedReport?.total.events
    ? <UsageCharts metric={metric} report={namedReport} group={group} setGroup={setGroup}
        pick={pick} comparison={comparison} setComparison={setComparison}/>
    : null, [namedReport, group, metric, comparison, pick, locale]);
  const detailRows = namedReport?.[group], customModels = report?.customModels;
  const remainingDetailRows = detailRows ? Math.max(0, detailRows.length - detailLimit) : 0;
  const details = useMemo(() => {
    if (!expanded.usage || !detailRows || !customModels) return null;
    const priced = new Set(customModels);
    return detailRows.slice(0, detailLimit).map(row => {
      const label = analyticsLabel(group, row, report?.origin ?? '');
      return <tr key={row.key}>
        <th scope="row">{(priced.has(row.key) || priced.has(undatedModel(row.key))) && <span className="tag accent">{t("사용자 단가")}</span>}
          {canFilterUsage(group, row) ? <button className="text-button" onClick={() => pick(group, row)}>{label}</button> : label}
        </th>
        <td title={row.costUsd === null ? undefined : exactAmount(row)}>{row.costUsd !== null && row.unknownCostEvents > 0 && <small>{t("{0}개 금액 미확인", [count(row.unknownCostEvents)])} · </small>}{amount(row)}</td>
        <td>{count(row.input)}</td><td>{count(row.output)}</td><td>{count(row.cacheRead)}</td>
        <td>{count(row.cacheWrite + row.cacheWrite5m + row.cacheWrite1h + row.cacheWriteUnknown)}</td>
        <td>{count(row.events)}</td>
      </tr>;
    });
  }, [expanded.usage, detailRows, detailLimit, customModels, group, report?.origin, pick, locale]);
  const executions = expanded.executions ? namedReport?.executions : undefined;
  const quotaSamples = expanded.quotas ? namedReport?.quotaSamples : undefined;
  // Local timestamps can change with the system time zone before a new report arrives.
  const historyTimeZone = executions || quotaSamples ? resolvedTimeZone() : undefined;
  const executionRows = useMemo(() => executions?.map(execution =>
    <div className="activity-row full" key={execution.id}>
      <span className="activity-icon info"><Icon name="terminal"/></span>
      <div>
        <button className="text-button" onClick={() => setWork(execution.workId)}>{`${execution.project} · ${execution.accountName}`}</button>
        <p>{t("{0} · 공통 설정 v{1}", [execution.provider === 'claude' ? 'Claude Code' : 'Codex', execution.settingsRevision])} · {execution.external ? t("연동 터미널") : t("앱 작업")} · {execution.state === 'running' ? t("실행 시작 기록") : execution.state === 'stopped' ? t("종료됨") : t("기록 중단")}</p>
        <small>{t("작업 ID {0}", [execution.workId.slice(0, 8)])}{execution.nativeId ? t(" · 원래 대화 {0}", [execution.nativeId.slice(0, 8)]) : t(" · 대화 식별 확인 중")}</small>
      </div>
      <time>{stamp(execution.startedAt)}{execution.endedAt && <> → {stamp(execution.endedAt)}</>}</time>
    </div>
  ), [executions, locale, historyTimeZone]);
  const quotaTable = useMemo(() => {
    if (!quotaSamples?.length || !historyTimeZone) return null;
    const limit = (window: UsageWindow) => <><strong>{quotaReading(window.usedPercent).percent}</strong> <small>{window.resetsAt === null ? t("리셋 시각 확인 필요") : formatCompactResetTime(window.resetsAt, historyTimeZone)}</small></>;
    const rows = quotaSamples.map(sample => {
      const main = (['short', 'weekly', 'fable'] as const).map(kind => quotaWindow(sample.provider, sample.windows, kind));
      return { sample, main, others: sample.windows.filter(window => !main.includes(window)) };
    });
    const heads = [t("5시간 / 리셋"), t("주간 / 리셋"), ...(rows.some(row => row.main[2]) ? [t("Fable / 리셋")] : [])];
    const hasOthers = rows.some(row => row.others.length);
    return <div className="analytics-scroll" role="region" aria-label={t("한도 조회 이력")} tabIndex={0}><table className="quota-table quota-history">
      <thead><tr><th scope="col">{t("계정")}</th>{heads.map(head => <th scope="col" key={head}>{head}</th>)}{hasOthers && <th scope="col">{t("다른 한도 / 리셋")}</th>}<th scope="col">{t("조회 시각")}</th></tr></thead>
      <tbody>{rows.map(({ sample, main, others }, index) => <tr key={`${sample.accountId}:${sample.at}:${index}`}>
        <th scope="row">{sample.accountName}</th>
        {sample.status === 'ready' ? <>
          {heads.map((head, column) => { const window = main[column]; return <td key={head}>{window ? limit(window) : <span className="table-unknown" title={t("미제공")}>—</span>}</td>; })}
          {hasOthers && <td>{others.map(window => <div key={window.key}>{displayMessage(window.label)} {limit(window)}</div>)}</td>}
        </> : <td className="table-unknown" colSpan={heads.length + Number(hasOthers)}>{sample.status === 'failed' ? t("조회 실패") : t("미확인")}</td>}
        <td><time dateTime={new Date(sample.at).toISOString()} title={stamp(sample.at)}>{formatCompactResetTime(sample.at, historyTimeZone)}</time></td>
      </tr>)}</tbody>
    </table></div>;
  }, [quotaSamples, locale, historyTimeZone]);
  const matches = !!shownQuery && !!report && shownKey === filterKey && !error && !invalidRange;
  const saving = csv?.state === 'saving';
  const exportBusy = busy || loading || saving;
  const connected = devices.enabled && (devices.peers.length > 0 || devices.devices.some(device => !device.local));
  const deviceToggle = <label className="analytics-device-toggle"><input type="checkbox" checked={allDevices} onChange={e => setAllDevices(e.target.checked)}/><span>{t("연결한 기기의 기록 포함")}</span></label>;
  const hasActiveFilters = period !== '7' || !!provider || !!account || !!project || !!model || !!origin || !!work || allDevices;
  const exportQuery = useMemo(() => shownQuery ? { ...shownQuery, rankBy: metric } : null, [shownQuery, metric]);
  const exportCsv = async () => {
    if (!matches || !exportQuery || exportBusy || exportPending.current) return;
    exportPending.current = true;
    const button = exportArea.current?.querySelector<HTMLButtonElement>('[data-csv-export]') ?? null;
    exportFocused.current = !!button && document.activeElement === button;
    exportScroll.current = window.scrollY;
    const request = { state: 'saving' } as const;
    csvRequest.current = request;
    setCsv(request);
    let notice: CsvNotice;
    try {
      const path = await act({ type: 'analytics.export', query: exportQuery }, undefined, () => csvRequest.current === request);
      const name = typeof path === 'string' ? path.slice(path.lastIndexOf('/') + 1) : '';
      if (path !== null && !name) throw new Error('앱 응답 형식을 확인하지 못했습니다. 다시 시도하세요.');
      // The displayed rolling window can advance while the save dialog is open.
      notice = path === null ? { state: 'canceled' } : { state: 'saved', name, query: exportQuery };
    } catch (failure) { notice = { state: 'failed', message: (failure as Error).message }; }
    finally { exportPending.current = false; }
    if (csvRequest.current === request) setCsv(notice);
  };
  const shownAccount = shownQuery?.accountId;
  const shownProject = shownQuery?.projectId && facets.projects.find(row => row.key === shownQuery.projectId);
  const shownDevice = shownQuery?.origin && facets.devices.find(row => row.key === shownQuery.origin);
  const shownPrice = shownQuery && formatPriceVersion(shownQuery.priceVersion);
  const service = shownQuery?.provider;
  const shownService = service ? service === 'claude' ? 'Claude Code' : 'Codex' : t("전체");
  const displayAccount = shownAccount ? accountNames.get(shownAccount) ?? priorSelection(shownAccount) : t("전체");
  const csvTooltip = t("CSV에는 저장을 누른 시점의 기간·필터·가격 버전이 적용됩니다. 조회 후 기록이 바뀌면 합계가 달라질 수 있습니다.");
  const appliedChips: Array<{ key: string; label: string; clear: () => void }> = [];
  if (period !== '7') {
    const custom = usageRange('custom', from, to);
    const periodLabel = period === 'today' ? t("오늘")
      : period === '30' ? t("최근 30일")
      : period === 'this-month' ? t("이번 달")
      : period === 'last-month' ? t("지난 달")
      : custom.to > custom.from ? shownDays(custom) : t("기간 지정");
    appliedChips.push({ key: 'period', label: `${t("기간")} · ${periodLabel}`, clear: () => setPeriod('7') });
  }
  if (provider) {
    appliedChips.push({ key: 'provider', label: `${t("서비스")} · ${provider === 'claude' ? 'Claude Code' : 'Codex'}`, clear: () => { setProvider(''); setModel(''); } });
  }
  if (account) {
    appliedChips.push({ key: 'account', label: `${t("계정")} · ${accountNames.get(account) ?? priorSelection(account)}`, clear: () => setAccount('') });
  }
  if (project) {
    const projectRow = facets.projects.find(row => row.key === project);
    appliedChips.push({ key: 'project', label: `${t("프로젝트")} · ${projectRow ? projectLabel(projectRow, report?.origin ?? '') : priorSelection(project)}`, clear: () => setProject('') });
  }
  if (model) {
    appliedChips.push({ key: 'model', label: `${t("모델")} · ${model.slice(model.indexOf(':') + 1)}`, clear: () => setModel('') });
  }
  if (origin) {
    const deviceRow = facets.devices.find(row => row.key === origin);
    appliedChips.push({ key: 'origin', label: `${t("기기")} · ${deviceRow ? analyticsLabel('devices', deviceRow, report?.origin ?? '') : priorSelection(origin)}`, clear: () => setOrigin('') });
  }
  if (work) {
    appliedChips.push({ key: 'work', label: `${t("대화")} · ${work.slice(0, 8)}`, clear: () => setWork('') });
  }
  if (allDevices) {
    appliedChips.push({ key: 'allDevices', label: t("연결한 기기의 기록 포함"), clear: () => setAllDevices(false) });
  }
  return <div className="analytics" aria-label={t("사용량과 비용 분석")}>
    <section className="analytics-controls" aria-label={t("분석 조건")}>
      <div className="analytics-export" ref={exportArea}>
        <div className="analytics-filters analytics-filters-primary">
          <label>{t("기간")}<select aria-label={t("분석 기간")} value={period} onChange={e => setPeriod(e.target.value)}><option value="today">{t("오늘")}</option><option value="7">{t("최근 7일")}</option><option value="30">{t("최근 30일")}</option><option value="this-month">{t("이번 달")}</option><option value="last-month">{t("지난 달")}</option><option value="custom">{t("기간 지정")}</option></select></label>{period === 'custom' && <><label>{t("시작일")}<input aria-label={t("분석 시작일")} lang={locale} type="date" value={from} onChange={e => { const from = e.target.value; setChosen(value => ({ ...value, from })); }}/></label><label>{t("종료일")}<input aria-label={t("분석 종료일")} lang={locale} type="date" value={to} onChange={e => { const to = e.target.value; setChosen(value => ({ ...value, to })); }}/></label></>}
          <label>{t("서비스")}<select aria-label={t("분석 서비스")} value={provider} onChange={e => { const next = e.target.value; setProvider(next); setModel(''); if (next && account && accountProviders.get(account) !== next) setAccount(''); }}><option value="">{t("전체")}</option><option value="claude">Claude Code</option><option value="codex">Codex</option></select></label>
          <label>{t("계정")}<select aria-label={t("분석 계정")} value={account} onChange={e => {
            const next = e.target.value;
            setAccount(next);
            const nextProvider = next ? accountProviders.get(next) : undefined;
            if (nextProvider && model && !model.startsWith(`${nextProvider}:`)) setModel('');
          }}>
            <option value="">{t("전체")}</option>
            {missingAccount && <option value={account}>{priorSelection(account)}</option>}
            {accountOptions}
          </select></label>
          <div className="analytics-actions heading-actions">
            <button type="button" className="text-button" disabled={!hasActiveFilters}
              title={!hasActiveFilters ? t("초기화할 필터가 없습니다.") : undefined} onClick={() => { reset(); keepFilterFocus(); }}>{t("필터 초기화")}</button>
            <Button type="button" small icon="download" busy={saving} data-csv-export disabled={!matches} aria-disabled={exportBusy || undefined}
              title={!matches ? t("내보낼 사용량 기록이 없습니다.") : csvTooltip} aria-description={csvTooltip} onClick={() => void exportCsv()}>{t("CSV 저장")}</Button>
            <Button type="button" small icon="refresh" disabled={loading || busy || invalidRange} aria-busy={loading || !!report?.collecting || undefined} onClick={() => void load(true)}>{t("지금 수집")}</Button>
          </div>
        </div>
        <p role="status" aria-atomic="true">
          {saving && t("저장 중…")}
          {csv?.state === 'saved' && <>
            <span className="saved">{t("CSV 저장 완료")} · <bdi>{csv.name}</bdi></span><br/>
            <QueryRange query={csv.query}/>
          </>}
          {csv?.state === 'canceled' && t("CSV 저장을 취소했습니다.")}
        </p>
        {csv?.state === 'failed' && <p role="alert" className="inline-error">{t("CSV 저장 실패 · {0}", [displayMessage(csv.message)])}</p>}
        {connected && deviceToggle}
        <details className="analytics-advanced" onToggle={event => { const filters = event.currentTarget.open; setExpanded(value => ({ ...value, filters })); }}>
          <summary ref={moreFilters}>{t("추가 필터")}{(project || model || origin || work || allDevices && !connected) ? ` · ${t("적용 중")}` : ''}</summary>
          {expanded.filters && visible && <>
            <div className="analytics-filters">
              <label>{t("프로젝트")}<select aria-label={t("분석 프로젝트")} value={project} onChange={e => setProject(e.target.value)}>
                <option value="">{t("전체")}</option>
                {missingProject && <option value={project}>{priorSelection(project)}</option>}
                {facets.projects.map(row => <option key={row.key} value={row.key}>{projectLabel(row, report?.origin ?? '')}</option>)}
              </select></label>
              <label>{t("모델")}<select aria-label={t("분석 모델")} value={model} onChange={e => {
                const key = e.target.value;
                setModel(key);
                if (key) {
                  const nextProvider = key.slice(0, key.indexOf(':'));
                  setProvider(nextProvider);
                  if (account && accountProviders.get(account) !== nextProvider) setAccount('');
                }
              }}>
                <option value="">{t("전체")}</option>
                {missingModel && <option value={model}>{t("이전 선택 · {0}", [model.slice(model.indexOf(':') + 1)])}</option>}
                {models.map(row => <option key={row.key} value={row.key}>{row.provider === 'claude' ? 'Claude' : 'Codex'} · {row.key.slice(row.key.indexOf(':') + 1)}</option>)}
              </select></label>
              <label>{t("기기")}<select aria-label={t("분석 기기")} value={origin} onChange={e => setOrigin(e.target.value)}>
                <option value="">{t("전체")}</option>
                {missingOrigin && <option value={origin}>{priorSelection(origin)}</option>}
                {facets.devices.map(row => <option key={row.key} value={row.key}>{analyticsLabel('devices', row, report?.origin ?? '')}</option>)}
              </select></label>
              <WorkFilter selected={work} names={accountNames} searched={searchedAccounts} choose={setWork}/>
            </div>
            {!connected && deviceToggle}
          </>}
        </details>
        {missing && <div className="row-controls analytics-missing">
          <small className="table-unknown" role="status">{t("현재 목록에 없는 이전 선택도 조회 조건에 포함됩니다.")}</small>
          <button type="button" className="text-button" onClick={() => { clearMissing(); keepFilterFocus(); }}>{t("목록에 없는 조건만 해제")}</button>
        </div>}
      </div>
      {appliedChips.length > 0 && <div className="dashboard-applied analytics-applied" role="group" aria-label={t("적용 중인 조건")}>
        {appliedChips.map(chip => <button type="button" key={chip.key} aria-label={t("{0} 조건 해제", [chip.label])} onClick={() => { chip.clear(); keepFilterFocus(); }}>
          {chip.label}<Icon name="close"/>
        </button>)}
      </div>}
    </section>
    {report&&shownKey!==filterKey&&<p className="form-help" role="status">{t("이전 조건의 결과를 표시하고 있습니다. 새 조건의 조회 상태를 확인하세요.")}</p>}{report&&shownKey===filterKey&&error&&<p className="form-help" role="status">{t("마지막으로 확인한 결과를 표시하고 있습니다.")}</p>}{error&&!damaged&&<p role="alert" className="inline-error">{displayMessage(error)}</p>}
    {!loading && !matches && error && <p className="form-help">{t("조회가 완료되면 해당 조건으로 CSV를 저장할 수 있습니다.")}</p>}
    {copyError && <p role="alert" className="inline-error">{displayMessage(copyError)}</p>}
    <div className="analytics-status">
      <div className="analytics-status-main">
        <div className="row-controls" role="status">
          <span>{convertingUsage?t("사용량 기록을 새 형식으로 정리하고 있습니다. 몇 분 걸릴 수 있으며 그동안에도 작업할 수 있습니다."):loading||report?.collecting||report?.pending?t("사용량을 확인하고 있습니다."):t("마지막 수집: {0}", [report?.collectedAt ? formatShortDateTime(report.collectedAt, resolvedTimeZone()) : t("아직 없음")])}</span>
          {!convertingUsage&&report?.remaining&&<span aria-live="off">{t("남은 기록 파일 {0}개", [count(report.remaining)])}</span>}
          {(report?.loss || report?.partial && !report.pending)&&<span className="analytics-partial"><Icon name="alert"/>{t("일부 기록 확인 필요")}</span>}
        </div>
        {report?.problems?.map(({path, reason}) => <p className="form-help" key={path}><bdi>{path}</bdi> · {displayMessage(reason)}</p>)}
        {shownQuery && report && <p aria-label={t("표시된 조회 조건")}>
          {t("서비스")} {shownService} · {t("계정")} <bdi>{displayAccount}</bdi>
          {shownQuery.projectId && <> · {t("프로젝트")} <bdi>{shownProject ? projectLabel(shownProject, report.origin) : priorSelection(shownQuery.projectId)}</bdi></>}
          {shownQuery.model && <> · {t("모델")} <bdi>{shownQuery.model}</bdi></>}
          {shownQuery.origin ? <> · {t("기기")} <bdi>{shownDevice ? analyticsLabel('devices', shownDevice, report.origin) : priorSelection(shownQuery.origin)}</bdi></>
            : shownQuery.allDevices && <> · {t("연결한 기기의 기록 포함")}</>}
          {shownQuery.workId && <> · {t("대화")} <ShownWork id={shownQuery.workId}/></>}
          {' · '}{t("기간")} {shownDays(shownQuery)}
          {priceVersion && <> · {shownPrice !== shownQuery.priceVersion ? shownPrice : report.customModels.length ? t("사용자 단가") : t("공식 단가")}</>}
        </p>}
      </div>
      {report && <div className="segmented" role="group" aria-label={t("그래프 지표")}>
        <button type="button" aria-pressed={metric === 'cost'} onClick={() => switchMetric('cost')}>{t("비용")}</button>
        <button type="button" aria-pressed={metric === 'tokens'} onClick={() => switchMetric('tokens')}>{t("토큰")}</button>
      </div>}
    </div>
    {report&&<>{report.error&&!damaged&&<p className="inline-error" role="alert">{displayMessage(report.error)}</p>}
      <div className="summary-grid" data-metric={metric}><article className="summary-card"><div className="summary-label">{t("API 환산 비용 · USD")}</div><div className={`summary-value ${unknownCost(report.total)?'analytics-unknown-value':''}`} title={report.total.costUsd !== null ? exactAmount(report.total) : undefined}>{amount(report.total)}</div><p>{t("구독 청구액이 아니라 API 단가로 환산한 추정입니다.")}{!!report.customPricedEvents&&<> {t("사용자 단가 {0}건을 적용했습니다.",[count(report.customPricedEvents)])}</>}{!!report.total.unknownCostEvents&&<> {t("단가·캐시 조건을 모르는 기록 {0}개는 금액에 넣지 않았습니다.", [count(report.total.unknownCostEvents)])}</>}</p></article><article className="summary-card"><div className="summary-label">{t("입력 / 출력 토큰")}</div><div className="summary-value"><span className="summary-number">{count(report.total.input)}</span><wbr/><span className="summary-number"><span className="summary-sep">/</span>{count(report.total.output)}</span></div><p>{t("캐시 읽기·쓰기를 제외한 토큰")}</p></article><article className="summary-card"><div className="summary-label">{t("캐시 읽기 / 쓰기 토큰")}</div><div className="summary-value"><span className="summary-number">{count(report.total.cacheRead)}</span><wbr/><span className="summary-number"><span className="summary-sep">/</span>{count(report.total.cacheWrite+report.total.cacheWrite5m+report.total.cacheWrite1h+report.total.cacheWriteUnknown)}</span></div><p style={{ fontVariantNumeric: 'tabular-nums' }}>{t("쓰기 내역")}{([['Codex', report.total.cacheWrite], [t("{0}분", [5]), report.total.cacheWrite5m], [t("{0}시간", [1]), report.total.cacheWrite1h], [t("기간 미확인"), report.total.cacheWriteUnknown]] as const).map(([name, tokens]) => <Fragment key={name}> · <span className="summary-number">{name} {count(tokens)}</span></Fragment>)}</p></article></div>
      {charts ?? <Empty icon="chart" title={t("이 조건에 해당하는 기록이 없습니다.")} action={!accounts.length && <Button primary icon="plus" disabled={busy} onClick={() => connect('choose')}>{t("계정 추가")}</Button>}>
        {t("앱이 실행 중이면 자동으로 수집합니다. 큰 과거 기록은 순차 반영되며 최근 기간과 계정 필터를 확인하세요.")} {t("기록하지 않는 CLI 버전의 토큰 사용량은 확인할 수 없습니다.")}
      </Empty>}
      <section className="panel"><h2>{t("현재 실행 중인 프로젝트")}</h2>{!!active.length&&<p className="form-help">{t("금액은 작업 하나가 아니라 그 프로젝트 전체를 선택한 기간과 필터로 더한 값입니다.")}</p>}{active.map(session=>{const row = costs.get(session.id);return <div className="activity-row full" key={session.id}><span className="activity-icon info"><Icon name="terminal"/></span><div><button className="text-button" onClick={()=>setWork(session.id)}>{sessionDisplayName(session)}</button><p>{t("이 기기 · ")}{session.cwd.split('/').filter(Boolean).at(-1)??t("프로젝트")} · {accountNames.get(session.accountId)??t("계정 확인 중")} · {awaitsResponse(session, waiting) ? <span className="usage-state warning"><Icon name="alert"/>{sessionLabel(session, waiting)}</span> : sessionLabel(session, waiting)}</p></div><div style={{ textAlign: 'end' }}><strong title={row && row.costUsd !== null ? exactAmount(row) : undefined}>{row ? amount(row) : row === null ? t("이 조건의 수집 기록 없음") : t("조회 필요")}</strong>{row && <small>{t("프로젝트 합계")}</small>}</div></div>;})}{!active.length&&<p className="quiet-empty">{t("이 앱에서 실행 중인 대화가 없습니다.")}</p>}</section>
      {!!report.unknownAttributionEvents&&<p className="form-help">{t("{0}개 기록은 실행 계정을 확인하지 못했습니다. 대화 복사·과거 기록을 현재 선택 계정의 사용량으로 바꾸지 않습니다.", [count(report.unknownAttributionEvents)])}</p>}
      {report.remote.map(device=><p className="form-help" key={device.id}>{device.name} · {{ready:t("수집 완료"),offline:t("오프라인 · 이전 기록"),unsupported:t("분석 지원 버전으로 업데이트 필요"),partial:t("일부 기록 · 이어서 수집"),revoked:t("연결 권한 해제")}[device.status]} · {t("원본 수집 {0} · 수신 {1}",[stamp(device.collectedAt??null),stamp(device.fetchedAt)])}</p>)}
      <section className="panel analytics-details-group" aria-label={t("상세 기록")}>
        {!!report.total.events&&<details open={expanded.usage} className="analytics-details" onToggle={event=>{const open=event.currentTarget.open;setExpanded(value=>({...value,usage:open}));}}><summary><h2>{t("상세 내역 · ")}{t(usageGroups.find(([key])=>key===group)![1])}</h2></summary><div className="analytics-scroll" role="region" aria-label={t("상세 사용량")} tabIndex={0}><table className="quota-table analytics-table"><thead><tr><th scope="col">{t(usageGroups.find(([key])=>key===group)![1])}</th>{[t("API 환산 USD"), t("입력"), t("출력"), t("캐시 읽기"), t("캐시 쓰기"), t("기록 수")].map(name => <th scope="col" className="table-number" key={name}>{name}</th>)}</tr></thead><tbody>{details}</tbody></table></div>{remainingDetailRows > 0 && <div className="analytics-more"><Button type="button" small onClick={() => setDetailLimit(limit => limit + DETAIL_PAGE_SIZE)}>{t("더 보기 ({0}개 남음)", [count(remainingDetailRows)])}</Button></div>}</details>}
        <details className="analytics-details" onToggle={event=>{const open=event.currentTarget.open;setExpanded(value=>({...value,executions:open}));}}><summary><h2>{t("대화 실행 이력")}</h2><span>{t("{0}개 항목", [count(report.executions.length)])}</span></summary><p className="form-help">{t("이 기기의 기간·서비스·계정·프로젝트·대화 조건에 맞는 최신 실행 100개까지 표시합니다. 같은 대화를 이어가거나 계정을 전환해도 실행마다 사용 계정과 설정 버전을 따로 기록합니다. 캐시 공유 여부는 서비스 정책에 따릅니다.")}</p>{executionRows}{!report.executions.length&&<p>{t("이 기간의 실행 이력이 없습니다.")}</p>}</details>
        <details className="analytics-details" onToggle={event=>{const open=event.currentTarget.open;setExpanded(value=>({...value,quotas:open}));}}><summary><h2>{t("한도 조회 이력")}</h2><span>{report.quotaTruncated?t("최신 {0}개",[count(report.quotaSamples.length)]):t("{0}개 항목",[count(report.quotaSamples.length)])}</span></summary><p className="form-help">{t("이 기기에서 조회한 당시 한도입니다. 기간·서비스·계정 조건으로 표시합니다.")} {report.quotaTruncated&&t("최신 {0}개만 표시합니다. 이전 기록은 조회 기간을 좁혀 확인하세요.",[count(report.quotaSamples.length)])}</p>{quotaTable}{!report.quotaSamples.length&&<p>{t("계정 사용량을 새로고침하면 조회 이력이 쌓입니다.")}</p>}</details>
        <details className="analytics-details"><summary><h2>{t("가격 기준과 수집 범위")}</h2></summary>{shownQuery && <p aria-label={t("정확한 조회 범위")}><QueryRange query={shownQuery}/></p>}<p>{t("조회한 가격 버전으로 전체 기간의 API 환산 비용을 계산합니다. 모델·문맥·캐시 단가가 불확실한 금액은 미확인으로 표시합니다.")}</p>{report.prices.map(price=><p key={price.provider}><span title={price.version}>{formatPriceVersion(price.version)}</span> · {stamp(price.effectiveAt)} · <button type="button" className="text-button" onClick={()=>void act({type:'clipboard.copy',text:price.source},t("공식 가격표 주소를 복사했습니다."),true).then(() => setCopyError('')).catch(failure => setCopyError((failure as Error).message))}>{t("{0} 공식 가격표 주소 복사",[price.provider==='claude'?'Claude':'OpenAI'])}</button></p>)}</details>
      </section>
    </>}
    <UsagePrices damaged={damaged} busy={busy} act={act} knownModels={knownModels} selectedOverrides={report?.priceVersion===priceVersion?report.selectedOverrides:undefined} version={priceVersion} select={setPriceVersion} changed={()=>setPriceRevision(value=>value+1)}/>
  </div>;
}
