import { cachedCollator, formatCompactResetTime, formatFullDateTime, t, displayMessage, useLocale } from './i18n';
import { Fragment, memo, useDeferredValue, useLayoutEffect, useMemo, useRef, useState, type FocusEvent, type KeyboardEvent, type RefObject } from 'react';
import type { Account, AppState, Command, Snapshot, TerminalIntegrationStatus, UsageWindow } from '../shared/types';
import { Icon, ProviderMark } from './icons';
import { dashboardGroups, defaultFilters, recentAccountWork, terminalAccountSelection } from './dashboard-model';
import { accountQuotas, FableHint, LimitHint, pastUsage, quotaLevel, resetNotice, resumeBlock, shortLimitsNote, startSummary, stoppingLimits, unreadMark, UsageState, usedUpLimits, useNow } from './AccountUsage';
import { useAccountChoiceFocus } from './LaunchAccounts';
import { useAccountPages, type ListPlace } from './AccountPages';
import { DistinctText, distinctFrom } from './DistinctText';
import { accountEmail, accountLabels } from '../shared/account-label';
import { awaitsResponse, ended, sessionDisplayName, sessionLabel } from './session-label';
import { resetCredits } from '../shared/reset-credits';
import { scheduleEnableReason } from '../shared/schedule-change';
import { workStartReason } from '../shared/work-availability';
import { visibleUsageWindows, type UsageStatus } from '../shared/usage-status';
import { quotaReading, quotaWindow } from '../shared/usage-windows';
import { NoResults } from './Empty';
import { ServiceFilter } from './ServiceFilter';
import { savedView, saveView } from './view-storage';

const providerLabel = (a: Account) => a.provider === 'claude' ? 'Claude' : 'Codex';
// A narrow column breaks the line after the day, never inside the time.
const resetDate = (d: Date) => formatCompactResetTime(d.getTime()).replace(/\s(?=[AP]M$)/, '\u00a0');

function resolvedDashboardTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

function isDefaultFilters(value: typeof defaultFilters): boolean {
  return value.provider === defaultFilters.provider &&
    value.auth === defaultFilters.auth &&
    value.automation === defaultFilters.automation &&
    value.usage === defaultFilters.usage &&
    value.sort === defaultFilters.sort &&
    value.query === defaultFilters.query;
}

function preventScheduleRepeat(event: KeyboardEvent<HTMLButtonElement>) {
  if (event.repeat && (event.key === ' ' || event.key === 'Enter')) event.preventDefault();
}

function useScheduleSwitch(fallback: () => HTMLElement | null, deps: readonly unknown[]) {
  const focusedSwitch = useRef<{ row: HTMLElement; control: HTMLButtonElement } | null>(null);
  useLayoutEffect(() => {
    const focused = focusedSwitch.current, active = document.activeElement;
    if (!focused || active?.closest('dialog[open]')) return;
    const { row } = focused;
    const control = row.querySelector<HTMLButtonElement>('[role="switch"]');
    if (active !== control && active !== row && active !== document.body) { focusedSwitch.current = null; return; }
    if (!row.isConnected || !control) {
      focusedSwitch.current = null;
      fallback()?.focus();
    } else if (control.disabled) row.focus({ preventScroll: true });
    else if (active === row || control !== focused.control) control.focus({ preventScroll: true });
  }, deps);
  return (event: FocusEvent<HTMLElement>) => {
    if (event.target instanceof HTMLButtonElement && event.target.getAttribute('role') === 'switch')
      focusedSwitch.current = { row: event.currentTarget, control: event.target };
  };
}

function BlockedActionHint({ id, label, reason, children }: { id: string; label: string; reason: string; children: import('react').ReactNode }) {
  const tooltip = useRef<HTMLDivElement>(null);
  const anchor = `--${id}`;
  const show = () => tooltip.current?.showPopover();
  const hide = () => tooltip.current?.hidePopover();
  useLayoutEffect(() => {
    const popup = tooltip.current!;
    const trigger = popup.parentElement!;
    // Sticky headers and the account column can cover the anchor without clipping it.
    const checkAnchor = () => {
      const box = trigger.getBoundingClientRect();
      if (!trigger.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2))) popup.hidePopover();
    };
    const stop = () => {
      window.removeEventListener('scroll', checkAnchor, true);
      window.removeEventListener('resize', checkAnchor);
    };
    const toggle = () => {
      if (!popup.matches(':popover-open')) return stop();
      popup.scrollTop = 0;
      window.addEventListener('scroll', checkAnchor, true);
      window.addEventListener('resize', checkAnchor);
      checkAnchor();
    };
    popup.addEventListener('toggle', toggle);
    return () => {
      popup.removeEventListener('toggle', toggle);
      stop();
      if (trigger.contains(document.activeElement))
        trigger.closest('tr')?.querySelector<HTMLButtonElement>('.table-account')?.focus({ preventScroll: true });
    };
  }, []);
  return <span className="blocked-action-hint" tabIndex={0} role="group" aria-label={`${label} · ${t("안내")}`} aria-describedby={id} style={{ anchorName: anchor }}
    onMouseEnter={show} onMouseLeave={event => { if (!event.currentTarget.contains(document.activeElement)) hide(); }}
    onFocus={event => { if (!event.currentTarget.contains(event.relatedTarget)) show(); }}
    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) hide(); }} onClick={show}>
    {children}<span className="blocked-action-mark" aria-hidden="true"><Icon name="info"/></span>
    <div ref={tooltip} id={id} className="blocked-action-tooltip" role="tooltip" popover="hint" style={{ positionAnchor: anchor }}>{reason}</div>
  </span>;
}

export function CreditCell({ provider, balance, pending, checkedAt }: {
  provider: Account['provider'];
  balance: { serverCount: number | null; manualCount: number } | null;
  pending?: boolean;
  checkedAt?: string;
}) {
  if (!balance) return <td className="table-credits table-unknown" aria-label={t("기기의 리셋권 수량 확인 필요")}>—</td>;
  const { serverCount, manualCount } = balance;
  const description = provider === 'claude' ? t("미사용 리셋권 메모 {0}개", [manualCount])
    : pending ? t("리셋권 결과 확인 필요 · 메모 {0}개", [manualCount])
    : serverCount === null ? t("서버 수량 확인 필요 · 메모 {0}개", [manualCount])
    : t("서버 확인 {0}개{1}", [serverCount, manualCount ? t(" · 메모 {0}개", [manualCount]) : '']);
  const source = checkedAt ? t("{0} · 기기 확인 {1}", [description, checkedAt]) : description;
  return <td role="cell" className="table-credits" data-label={t("리셋권")} aria-label={source}>
    <span title={source}>
      {provider === 'codex' && (serverCount === null || pending
        ? <span className="table-unknown">{pending ? t("결과 미확인") : '—'}</span>
        : <span className="server-count">{t("{0}개", [serverCount])}</span>)}
      {(provider === 'claude' || manualCount > 0) && <span className={provider === 'claude' ? 'manual-count manual-count-standalone manual-credit-count' : 'manual-count manual-credit-count'}>{manualCount > 0 ? <>{t("메모")}{'\u00A0'}<span>{t("{0}개", [manualCount])}</span></> : t("메모 없음")}</span>}
    </span>
  </td>;
}

export function Quota({ window: w, now, absent = t("조회 필요"), absentTitle, past, expectedLabel, status, checking, onInspect }: {
  window?: UsageWindow; now: number; absent?: string; absentTitle?: string; past?: string; expectedLabel?: string; status?: UsageStatus; checking?: boolean; onInspect?: () => void;
}) {
  const progress = checking && <Icon name="refresh" className="quota-checking"/>;
  if (!w || w.resetsAt !== null && w.resetsAt <= now) {
    const mark = unreadMark(status), statusClass = mark?.className ?? 'table-unknown';
    const content = past ? <span>{mark?.icon}{absent}{progress}<small className="quota-past">{past}</small></span> : <>{mark?.icon}{absent}{progress}</>;
    if (onInspect && (mark?.icon || absentTitle)) {
      return <button type="button" className={`table-quota-status ${statusClass}`} title={absentTitle || undefined}
        aria-label={absentTitle ? `${absent} · ${absentTitle}` : absent} onClick={onInspect}>{content}</button>;
    }
    return <span className={statusClass} title={absentTitle || undefined}>{content}</span>;
  }
  const { remaining, percent } = quotaReading(w.usedPercent);
  const label = displayMessage(w.label);
  const level = quotaLevel(remaining);
  const reset = w.resetsAt === null ? null : new Date(w.resetsAt);
  const resetHint = resetNotice(w.resetsAt, now);
  const resetFull = reset ? formatFullDateTime(reset.getTime()) : '';
  const resetAnnouncement = reset ? t("{0} 리셋: {1}{2}", [label, resetFull, resetHint]) : '';
  return <span className="table-quota" title={t("{0} · {1} 남음", [label, percent])}>{expectedLabel && label !== expectedLabel && <span className="quota-window-label">{label}</span>}<span className={`quota-reading quota-${level}`}>
    <strong aria-label={t("{0} {1} 남음", [label, percent])}>{level === 'empty' && <Icon name="alert" className="quota-urgency-icon"/>}{percent}{progress}</strong>
    <span className="quota-battery" aria-hidden="true" style={{ '--segments': remaining / 10 } as React.CSSProperties}/>
  </span>{reset ? <time className={resetHint ? 'reset-near' : undefined} dateTime={reset.toISOString()} title={resetAnnouncement} aria-label={resetAnnouncement}>{resetHint && <Icon name="clock" className="quota-urgency-icon"/>}{resetDate(reset)}</time> : <span className="table-unknown" title={t("{0} 리셋 시각 미제공", [label])}>—</span>}</span>;
}

export function sortGroupsByShort(
  groups: { key: string; accounts: Account[] }[],
  sort: 'short' | 'short-most',
  now: number,
) {
  const shortNameOrder = cachedCollator({ numeric: true });
  const shortRanks = new Map<string, number>();
  const ranked = groups.map(group => {
    let groupRank = Infinity;
    for (const account of group.accounts) {
      const short = quotaWindow(account.provider, visibleUsageWindows(account, now), 'short');
      if (!short) continue;
      const remaining = Math.max(0, Math.min(100, 100 - short.usedPercent));
      const rank = sort === 'short' ? remaining : -remaining;
      shortRanks.set(account.id, rank);
      groupRank = Math.min(groupRank, rank);
    }
    return { key: group.key, accounts: group.accounts.slice(), rank: groupRank };
  });
  const rank = (account: Account) => shortRanks.get(account.id) ?? Infinity;
  return ranked
    .sort((a, b) => a.rank - b.rank || shortNameOrder.compare(a.key, b.key))
    .map(({ key, accounts }) => ({
      key,
      accounts: accounts.sort((a, b) => rank(a) - rank(b)
        || a.provider.localeCompare(b.provider) || a.createdAt - b.createdAt || a.id.localeCompare(b.id)),
    }));
}

const sortLabels: Record<string, string> = {
  name: '같은 이름끼리',
  reset: '주간 리셋 가까운 순',
  'short-most': '5시간 한도 많이 남은 순',
  short: '5시간 한도 적게 남은 순',
  'weekly-most': '주간 한도 많이 남은 순',
  weekly: '주간 한도 적게 남은 순',
};
const savedFilters = () => {
  const sort = savedView('dashboard.sort');
  return sort && Object.hasOwn(sortLabels, sort) ? { ...defaultFilters, sort } : defaultFilters;
};
const fields: { key: 'auth' | 'automation' | 'usage' | 'sort'; label: string; name: string; options: Record<string, string> }[] = [
  { key: 'auth', label: '연결', name: '연결 상태 필터', options: { all: '전체 연결', ready: 'CLI 시작 가능', connected: '연결됨', attention: '연결 필요' } },
  { key: 'automation', label: '자동 개시', name: '자동 개시 필터', options: { all: '전체', on: '켜짐', off: '꺼짐', attention: '확인 필요' } },
  { key: 'usage', label: '남은 한도', name: '남은 한도 필터', options: { all: '남은 한도 전체', low: '20% 이하', unknown: '주간 조회 필요' } },
  { key: 'sort', label: '정렬', name: '계정 정렬', options: sortLabels },
];

export const DashboardAccounts = memo(function DashboardAccounts({ overview, readyOnly: readyOnlyProp, onReadyOnlyChange, place, accounts, active, select, now: explicitNow, busy, details, toggle, login, launch, resume, sessions, emptySessions, waitingSessions, switchOperations, cli, busyAccount, refreshing, managedReason, terminalIntegration }: {
  overview?: (readyOnly: boolean, toggleReady: () => void) => React.ReactNode;
  readyOnly?: boolean;
  onReadyOnlyChange?: (value: boolean) => void;
  place?: RefObject<ListPlace<typeof defaultFilters> | null>;
  accounts: Account[]; managedReason?: string; cli?: Snapshot['cli']; busyAccount?: (id: string, type?: Command['type']) => boolean; refreshing?: ReadonlySet<string>; now?: number; busy: boolean;
  active: AppState['active']; select: (account: Account) => void; terminalIntegration?: TerminalIntegrationStatus;
  details: (id: string, focusSection?: 'usage' | 'schedule') => void; toggle: (a: Account) => void; login: (a: Account) => void; launch: (a: Account) => void; resume: (sessionId: string) => void; sessions: Snapshot['sessions'];
} & Partial<Pick<Snapshot, 'emptySessions' | 'waitingSessions' | 'switchOperations'>>) {
  useLocale();
  const now = useNow(explicitNow);
  const [filters, setFilters] = useState(() => place?.current?.filters ?? (readyOnlyProp ? { ...savedFilters(), auth: 'ready' } : savedFilters()));
  const prevReadyProp = useRef(readyOnlyProp);
  if (readyOnlyProp !== undefined && readyOnlyProp !== prevReadyProp.current) {
    prevReadyProp.current = readyOnlyProp;
    const nextAuth = readyOnlyProp ? 'ready' : (filters.auth === 'ready' ? 'all' : filters.auth);
    if (nextAuth !== filters.auth) setFilters(previous => ({ ...previous, auth: nextAuth }));
  }
  const [filtersOpen, setFiltersOpen] = useState(false);
  const deferredQuery = useDeferredValue(filters.query);
  const effectiveFilters = useMemo(
    () => deferredQuery === filters.query ? filters : { ...filters, query: deferredQuery },
    [filters, deferredQuery],
  );
  const sorted = useMemo(() => {
    const baseFilters = effectiveFilters.sort === 'short' || effectiveFilters.sort === 'short-most' ? { ...effectiveFilters, sort: 'name' } : effectiveFilters;
    const base = dashboardGroups(accounts, baseFilters, { now, cli, managedUnavailable: !!managedReason });
    return effectiveFilters.sort === 'short' || effectiveFilters.sort === 'short-most'
      ? sortGroupsByShort(base, effectiveFilters.sort, now)
      : base;
  }, [accounts, effectiveFilters, now, cli, managedReason]);
  const { groups, count, pager, pagerBelow, scroll } = useAccountPages(sorted, effectiveFilters, null, undefined, place);
  // Use the full filter result so the columns stay aligned across pages.
  const showFable = sorted.some(group => group.accounts.some(a => a.provider === 'claude'));
  const shortNote = shortLimitsNote(accounts, now);
  const labels = useMemo(() => accountLabels(accounts, 'provider'), [accounts]);
  const names = useMemo(() => accounts.map(account => account.name), [accounts]);
  const recentWork = useMemo(() => recentAccountWork(sessions, emptySessions, waitingSessions), [sessions, emptySessions, waitingSessions]);
  const timeZone = resolvedDashboardTimeZone();
  const set = (key: keyof typeof filters, value: string) => {
    if (key === 'auth') {
      const nextReady = value === 'ready';
      prevReadyProp.current = nextReady;
      onReadyOnlyChange?.(nextReady);
    }
    if (key === 'sort') saveView('dashboard.sort', value);
    setFilters(previous => ({ ...previous, [key]: value }));
  };
  const resetFilters = () => {
    saveView('dashboard.sort', defaultFilters.sort);
    prevReadyProp.current = false;
    onReadyOnlyChange?.(false);
    setFilters(previous => isDefaultFilters(previous) ? previous : defaultFilters);
    // Nothing is left to reset, so the button that was pressed turns off or leaves.
    search.current?.focus();
  };
  const search = useRef<HTMLInputElement>(null);
  const summary = useRef<HTMLElement>(null);
  const revealFocus = useRef<() => void>(null);
  useLayoutEffect(() => {
    const page = summary.current?.closest<HTMLElement>('.dashboard-page');
    if (!page) return;
    // A manually scrolled control can be behind a sticky column but still intersect the table.
    let visible: Element | null = null;
    let rafId: number | null = null;
    const inView = (target: Element) => {
      const { top, bottom, left, right } = target.getBoundingClientRect();
      return top >= 0 && bottom <= innerHeight && left >= 0 && right <= innerWidth
        && target.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2));
    };
    const track = () => {
      const focus = document.activeElement;
      visible = focus?.matches(':is(button, input, select, summary):focus-visible')
        && focus.closest('.work-overview, .dashboard-accounts') && inView(focus) ? focus : null;
    };
    const trackOnScroll = () => {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        track();
      });
    };
    const reveal = () => {
      if (!visible || visible !== document.activeElement || !document.hasFocus() || !visible.matches(':focus-visible')) return;
      if (!inView(visible)) visible.scrollIntoView({ block: 'center', inline: 'nearest' });
    };
    revealFocus.current = reveal;
    page.addEventListener('focusin', track);
    window.addEventListener('scroll', trackOnScroll, { capture: true, passive: true });
    window.addEventListener('resize', reveal);
    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      revealFocus.current = null;
      page.removeEventListener('focusin', track);
      window.removeEventListener('scroll', trackOnScroll, true);
      window.removeEventListener('resize', reveal);
    };
  }, []);
  // A usage update can move the focused account to the other end of the table.
  useLayoutEffect(() => {
    if (scroll.current?.contains(document.activeElement)) revealFocus.current?.();
  }, [sorted]);
  const integrated = terminalIntegration?.installed || terminalIntegration?.registered;
  const rememberSwitch = useScheduleSwitch(() => summary.current, [groups, busy, busyAccount, managedReason]);
  const choiceRow = useRef<string | null>(null);
  const rememberChoice = useAccountChoiceFocus(() => document.getElementById(`table-account-${choiceRow.current}`) ?? summary.current);
  const applied = fields.filter(({ key }) => filters[key] !== defaultFilters[key]);
  const readyOnly = filters.auth === 'ready';
  const shortOrder = filters.sort === 'short-most' ? 'descending' : filters.sort === 'short' ? 'ascending' : undefined;
  const nextShortSort = shortOrder === 'descending' ? 'short' : shortOrder === 'ascending' ? 'name' : 'short-most';
  const shortSortAction = t("5시간 열 정렬 · {0}", [t(sortLabels[nextShortSort])]);
  const weekOrder = filters.sort === 'weekly-most' ? 'descending' : filters.sort === 'weekly' || filters.sort === 'reset' ? 'ascending' : undefined;
  const nextSort = filters.sort === 'weekly-most' ? 'weekly' : filters.sort === 'weekly' ? 'reset' : filters.sort === 'reset' ? 'name' : 'weekly-most';
  const sortAction = t("주간 열 정렬 · {0}", [t(sortLabels[nextSort])]);
  return <>{overview?.(readyOnly, () => set('auth', readyOnly ? 'all' : 'ready'))}
  <section className="dashboard-accounts" aria-label={t("계정 사용량 표")}>
    <div className="filter-bar">
      <ServiceFilter label={t("서비스 필터")} value={filters.provider} onChange={value => set('provider', value)}/>
      <label className="dashboard-search search-input"><Icon name="search"/><input ref={search} aria-label={t("대시보드 계정 검색")} type="search" placeholder={t("이름 또는 이메일 검색")} value={filters.query} onChange={e => set('query', e.target.value)}/></label>
      <details className="dashboard-filter-options" onToggle={e => setFiltersOpen(e.currentTarget.open)}>
        <summary ref={summary}>
          <span className="filter-label"><Icon name="chevron"/>{t("필터 및 정렬")}
            {applied.length > 0 && <span className="filter-count">{applied.length}</span>}
          </span>
        </summary>
        <div className="dashboard-filters">
        {fields.map(({ key, label, name, options }) => <label key={key}>{t(label)}
          <select aria-label={t(name)} value={filters[key]} onChange={e => set(key, e.target.value)}>
            {Object.entries(options).map(([value, option]) => <option key={value} value={value}>{t(option)}</option>)}
          </select>
        </label>)}
        <button type="button" className="text-button" disabled={isDefaultFilters(filters)} title={isDefaultFilters(filters) ? t("초기화할 필터가 없습니다.") : undefined} onClick={resetFilters}>{t("필터 초기화")}</button>
      </div></details>
      {pager}
      <div className="table-legend">
        <span className="account-count" aria-live="polite">{t("{0} / {1}개 계정", [count, accounts.length])}</span>
        <span className="quota-timezone">{t("남은 한도 · 리셋 시각 ({0})", [timeZone])}</span>
      </div>
    </div>
    {!filtersOpen && applied.length > 0 && <div className="dashboard-applied" role="group" aria-label={t("적용 중인 조건")}>
      {applied.map(({ key, label, options }) => {
        const description = [t(label), t(options[filters[key]])].join(' · ');
        return <button type="button" key={key} aria-label={t("{0} 조건 해제", [description])}
          onClick={() => { set(key, defaultFilters[key]); summary.current?.focus({ preventScroll: true }); }}>
          {description}<Icon name="close"/>
        </button>;
      })}
    </div>}
    {count ? <div className="quota-frame"><div className="quota-scroll" ref={scroll} tabIndex={0} role="region" aria-label={t("계정별 사용량과 자동 개시")}
      onFocus={event => {
        // A button behind the sticky account column is still inside the scrollport.
        if (!event.currentTarget.scrollLeft || !event.target.matches(':focus-visible') || !event.target.closest('td')) return;
        const nearest = { block: 'nearest', inline: 'nearest', container: 'nearest' } as const;
        event.target.scrollIntoView(nearest);
      }}><table className="quota-table" role="table" aria-label={t("계정 사용량 표")}><colgroup><col className="account-column"/><col className="work-column"/><col className="cli-column"/><col className="credits-column"/><col className="auto-column"/><col className="quota-column"/><col className="quota-column"/>{showFable && <col className="quota-column"/>}</colgroup><thead><tr><th scope="col">{t("계정")}</th><th scope="col">{t("작업")}</th><th scope="col">{t("터미널 기본 계정")}</th><th scope="col">{t("리셋권")}</th><th scope="col">{t("자동 개시")}</th><th scope="col" aria-sort={shortOrder}>
        <LimitHint label={t("5시간")} tip={shortNote}>
          <button type="button" className="short-order" aria-label={shortSortAction} title={shortSortAction} onClick={() => set('sort', nextShortSort)}>
            {t("5시간")}<span aria-hidden="true" className={!shortOrder ? 'sort-arrow-idle' : undefined}><Icon name={shortOrder === 'descending' ? 'arrow-down' : shortOrder === 'ascending' ? 'arrow-up' : 'sort'}/></span>
          </button>
        </LimitHint>
      </th><th scope="col" aria-sort={weekOrder}>
        <button type="button" className="weekly-order" aria-label={sortAction} title={sortAction} onClick={() => set('sort', nextSort)}>
          {t("주간")}<span aria-hidden="true" className={!weekOrder ? 'sort-arrow-idle' : undefined}><Icon name={filters.sort === 'reset' ? 'clock' : weekOrder === 'descending' ? 'arrow-down' : weekOrder === 'ascending' ? 'arrow-up' : 'sort'}/></span>
        </button>
      </th>{showFable && <th scope="col" title={t("Claude 일부 요금제에서 제공되는 추가 한도입니다.")}><FableHint/></th>}</tr></thead>{groups.map(group => <tbody role="rowgroup" key={group.key}>{group.accounts.map(a => {
      const label = labels.get(a.id) ?? a.name;
      const identity = label === a.name ? `${a.name} ${providerLabel(a)}` : label;
      const recent = recentWork.get(a.id);
      const reason = managedReason || displayMessage(workStartReason(a, cli));
      const connected = !reason, rowBusy = busy || !!busyAccount?.(a.id), selecting = !!busyAccount?.(a.id, 'terminal.select'), checking = !!refreshing?.has(a.id);
      const selection = terminalAccountSelection(a, active, terminalIntegration), selected = selection === 'selected';
      const { short, weekly, fable, absent, past, fableOffered, status: quotaStatus } = accountQuotas(a, now);
      const start = startSummary(a, now, cli);
      const disabledReason = managedReason || displayMessage(scheduleEnableReason(a));
      const unneeded = !!start?.hint && !start.tone;
      const startDescription = [start && `auto-state-${a.id}`, !a.schedule.enabled && disabledReason && !unneeded && `auto-reason-${a.id}`].filter(Boolean).join(' ');
      const usedUp = usedUpLimits(a, now);
      const choiceFocus = {
        onBlur: rememberChoice,
        onFocus(event: React.FocusEvent) { choiceRow.current = a.id; rememberChoice(event); },
      };
      const workAction = <button className="button small table-new" aria-haspopup="dialog" disabled={rowBusy || !!reason} aria-description={identity} aria-describedby={reason ? `work-reason-${a.id}` : undefined}
        onClick={() => launch(a)}>{t("새 작업")}</button>;
      const workControl = reason ? <BlockedActionHint id={`work-reason-${a.id}`} label={t("새 작업")} reason={reason}>{workAction}</BlockedActionHint> : workAction;
      const asks = !!recent && awaitsResponse(recent, waitingSessions);
      const blockedResume = recent && ended(recent) ? resumeBlock(recent, { accounts, cli, switchOperations }, now) : undefined;
      const resumeControl = recent && <button key={recent.id} className={`button small${ended(recent) ? '' : ' card-primary-action'}`} disabled={!!managedReason} aria-description={blockedResume}
        title={managedReason || [sessionDisplayName(recent), sessionLabel(recent, waitingSessions), recent.cwd, `#${recent.id}`, blockedResume].filter(Boolean).join(' · ')} onClick={() => resume(recent.id)}>{t("이어가기")}</button>;
      const autoAction = <button key={String(a.schedule.enabled)} onKeyDown={preventScheduleRepeat} className="toggle" role="switch" aria-label={t("{0} 자동 개시", [identity])} aria-checked={a.schedule.enabled} aria-describedby={startDescription || undefined} disabled={rowBusy || !!managedReason || (!a.schedule.enabled && !!disabledReason)} title={a.schedule.enabled ? t("자동 개시 끄기") : disabledReason || t("리셋 후 자동 개시 켜기")} onClick={event => { if (event.detail <= 1) toggle(a); }}><span/></button>;
        const email = accountEmail(a, accounts);
        const absentTitle = [displayMessage(a.usage.error ?? a.authError), pastUsage(a, now)].filter(Boolean).join(' ') || undefined;
        return <tr role="row" key={a.id} aria-label={identity} data-account={a.id} className={[stoppingLimits(a, now).length > 0 && 'limit-exhausted', selected && 'cli-selected'].filter(Boolean).join(' ')} aria-description={[...usedUp.map(limit => t("{0} 사용량 소진", [displayMessage(limit.label)])), selected && t("터미널 기본 계정")].filter(Boolean).join(' ') || undefined}>
        <th scope="row" role="rowheader" className="table-account-cell" {...choiceFocus}><button id={`table-account-${a.id}`} className="table-account" title={t("{0} 상세 정보", [label])} onClick={() => details(a.id)} aria-label={t("{0} 설정", [identity])}><ProviderMark decorative provider={a.provider}/><span className="table-identity"><strong title={a.name}><DistinctText text={a.name} from={distinctFrom(a.name, names)}/></strong><span className="table-email" title={email ?? undefined}>{email ? email.split(/(?=@)/).map((part, index) => <Fragment key={index}>{index > 0 && <wbr/>}{part}</Fragment>) : '—'}</span>{label !== a.name && <span className="profile-folder">{a.directory.split('/').filter(Boolean).at(-1)}</span>}{a.auth === 'signed-out' && <UsageState status="signed-out"/>}</span></button></th>
        <td role="cell" className="table-work" {...choiceFocus}>{a.auth === 'connected' ? <><div className="login-actions">{resumeControl}{workControl}</div>{asks && <span className="table-waiting"><Icon name="alert"/>{sessionLabel(recent, waitingSessions)}</span>}</> : <button className="button small" disabled={rowBusy || !!managedReason} title={managedReason ?? (!a.owned ? t("이 계정은 원래 CLI에서 로그인합니다. 터미널에서 로그인한 뒤 ‘계정 상태 다시 확인’을 누르세요.") : undefined)} onClick={() => login(a)}>{a.owned ? t("로그인 연결") : t("계정 상태 다시 확인")}</button>}</td>
        <td role="cell" className="table-cli" {...choiceFocus} data-label={t("터미널 기본 계정")}><button className={`cli-select ${selected ? 'is-selected' : ''}`} aria-label={t("{0} · 터미널 기본 계정으로 선택", [identity])} aria-pressed={selected} disabled={!connected} aria-disabled={rowBusy || undefined} aria-busy={selecting} title={!connected ? reason : selection !== 'unselected' ? t("이 계정을 선택하면 설치된 터미널 연동이 다시 켜집니다. 실행 중인 CLI의 계정은 바뀌지 않습니다.") : t("터미널 기본 계정으로 선택")} onKeyDown={e => { if (e.repeat && e.key === 'Enter') e.preventDefault(); }}
            onClick={rowBusy ? undefined : () => select(a)}>{selecting ? <Icon name="refresh"/> : selected && <Icon name="check"/>}{selected ? t("선택됨") : selection === 'inactive' ? t("터미널에 적용") : selection === 'saved' ? t("적용 확인 중") : t("선택")}</button></td>
        <CreditCell provider={a.provider} balance={resetCredits(a, now)} pending={!!a.pendingRedemption}/>
        <td role="cell" className="table-auto" onFocus={rememberSwitch} tabIndex={-1} data-label={t("자동 개시")}>
          {!a.schedule.enabled && disabledReason && !unneeded ? <BlockedActionHint id={`auto-reason-${a.id}`} label={t("자동 개시")} reason={disabledReason}>{autoAction}</BlockedActionHint> : autoAction}
          {start && (start.tone ? <button type="button" className={`start-summary ${start.tone}`} aria-haspopup="dialog" id={`auto-state-${a.id}`}
            aria-label={`${start.label} · ${t("{0} 자동 개시 설정", [identity])}`}
            title={start.hint || displayMessage(a.schedule.error) || start.text || start.label}
            onClick={() => details(a.id, 'schedule')}>{start.label}<Icon name="chevron"/></button>
            : <span className={`start-summary${unneeded ? ' is-unneeded' : ''}`} id={`auto-state-${a.id}`} title={start.hint || start.text}>{start.label}</span>)}
        </td>
        <td role="cell" className="table-short" data-label={t("5시간")} aria-busy={checking}><Quota checking={checking} window={short} now={now} absent={absent.short} past={past.short} absentTitle={absentTitle} status={quotaStatus} onInspect={() => details(a.id, 'usage')} expectedLabel={t("5시간")}/></td>
        <td role="cell" className="table-weekly" data-label={t("주간")} aria-busy={checking}><Quota checking={checking} window={weekly} now={now} absent={absent.weekly} past={past.weekly} absentTitle={absentTitle} status={quotaStatus} onInspect={() => details(a.id, 'usage')} expectedLabel={t("주간")}/></td>
        {showFable && <td role="cell" className="table-fable" data-label="Fable"><Quota window={fable} now={now} absent={absent.fable} past={past.fable} absentTitle={fableOffered ? absentTitle : undefined} status={fableOffered ? quotaStatus : 'unknown'} onInspect={fableOffered ? () => details(a.id, 'usage') : undefined} expectedLabel="Fable"/></td>}
      </tr>;
    })}</tbody>)}</table></div></div> : <NoResults showAll={resetFilters}>{t("조건에 맞는 계정이 없습니다.")}</NoResults>}
    {pagerBelow}
    {!managedReason && (integrated || !terminalIntegration?.checking) && <p className="table-caption">{integrated
      ? t("계정을 선택하면 설치된 터미널 연동이 다시 켜지고 새 CLI에 적용됩니다. 실행 중인 CLI의 계정은 바뀌지 않습니다.")
      : t("계정을 선택해도 터미널 연동을 켜야 새 터미널에 적용됩니다. 실행 중인 CLI의 계정은 바뀌지 않습니다.")}</p>}
  </section></>;
});
