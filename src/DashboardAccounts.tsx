import { cachedCollator, formatCompactResetTime, formatFullDateTime, formatShortDateTime, t, displayMessage, useLocale } from './i18n';
import { memo, useDeferredValue, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type FocusEvent, type KeyboardEvent } from 'react';
import type { Account, AppState, Snapshot, TerminalIntegrationStatus, UsageWindow } from '../shared/types';
import { Icon, ProviderMark } from './icons';
import { dashboardGroups, defaultFilters, recentAccountWork, terminalAccountSelection } from './dashboard-model';
import { accountQuotas, quotaLevel, quotaReading, startSummary, useNow, type QuotaDisplayStatus } from './AccountUsage';
import { useAccountChoiceFocus } from './LaunchAccounts';
import { useAccountPages } from './AccountPages';
import { accountLabels } from '../shared/account-label';
import { sessionLabel } from './session-label';
import { resetCredits } from '../shared/reset-credits';
import { scheduleEnableReason } from '../shared/schedule-change';
import { workStartReason } from '../shared/work-availability';
import { displayUsageWindows, usageRetryAt, type UsageDisplayContext } from '../shared/usage-status';
import { quotaWindow } from '../shared/usage-windows';
import { ServiceFilter } from './ServiceFilter';

const providerLabel = (a: Account) => a.provider === 'claude' ? 'Claude' : 'Codex';
const resetDate = (d: Date) => formatCompactResetTime(d.getTime());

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
    {children}<span className="blocked-action-mark" aria-hidden="true"><Icon name="alert"/></span>
    <div ref={tooltip} id={id} className="blocked-action-tooltip" role="tooltip" popover="hint" style={{ positionAnchor: anchor }}>{reason}</div>
  </span>;
}

export function FableHint() {
  const id = useId();
  const tooltip = useRef<HTMLDivElement>(null);
  const anchor = `--fable-hint-${id.replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const tip = t("Fable은 Claude 계정에서 별도로 제공되는 추가 사용량 한도입니다.");
  const show = () => tooltip.current?.showPopover();
  const hide = () => tooltip.current?.hidePopover();
  return <span className="fable-heading">
    <span>Fable</span>
    <button type="button" className="fable-hint-btn" aria-label={`Fable · ${t("안내")}`} aria-describedby={id}
      style={{ anchorName: anchor } as React.CSSProperties}
      onMouseEnter={show} onMouseLeave={event => { if (document.activeElement !== event.currentTarget) hide(); }}
      onFocus={show} onBlur={hide} onClick={show}>
      <Icon name="help"/>
    </button>
    <div ref={tooltip} id={id} className="blocked-action-tooltip" role="tooltip" popover="hint" style={{ positionAnchor: anchor } as React.CSSProperties}>{tip}</div>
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
  const description = provider === 'claude' ? t("사용 가능한 수동 등록 리셋권 {0}개", [manualCount])
    : pending ? t("리셋권 결과 확인 필요 · 수동 {0}개", [manualCount])
    : serverCount === null ? t("서버 수량 확인 필요 · 수동 등록 {0}개", [manualCount])
    : t("서버 확인 {0}개{1}", [serverCount, manualCount ? t(" · 수동 등록 {0}개", [manualCount]) : '']);
  const source = checkedAt ? t("{0} · 기기 확인 {1}", [description, checkedAt]) : description;
  return <td role="cell" className="table-credits" data-label={t("리셋권")} aria-label={source}>
    <span title={source}>
      {provider === 'codex' && (serverCount === null || pending
        ? <span className="table-unknown">{pending ? t("결과 미확인") : '—'}</span>
        : <span className="server-count">{t("{0}개", [serverCount])}</span>)}
      {(provider === 'claude' || manualCount > 0) && <span className={provider === 'claude' ? 'manual-count manual-count-standalone manual-credit-count' : 'manual-count manual-credit-count'}>{t("수동")}{'\u00A0'}<span>{t("{0}개", [manualCount])}</span></span>}
    </span>
  </td>;
}

export function Quota({ window: w, now, absent = t("조회 필요"), absentTitle, expectedLabel, status, onInspect }: {
  window?: UsageWindow; now: number; absent?: string; absentTitle?: string; expectedLabel?: string; status?: QuotaDisplayStatus; onInspect?: () => void;
}) {
  if (!w || w.resetsAt !== null && w.resetsAt <= now) {
    const isError = status === 'error';
    const isCooldown = status === 'cooldown';
    const statusClass = isError ? 'table-quota-error' : isCooldown ? 'table-quota-cooldown' : 'table-unknown';
    const content = <>{(isError || isCooldown) && <Icon name={isError ? 'alert' : 'clock'} className={`quota-urgency-icon ${isError ? 'danger' : 'warning'}`}/>}{absent}</>;
    if (onInspect && (isError || isCooldown || absentTitle)) {
      return <button type="button" className={`table-quota-status ${statusClass}`} title={absentTitle || undefined}
        aria-label={absentTitle ? `${absent} · ${absentTitle}` : absent} onClick={onInspect}>{content}</button>;
    }
    return <span className={statusClass} title={absentTitle || undefined}>{content}</span>;
  }
  const { remaining, percent } = quotaReading(w.usedPercent);
  const label = displayMessage(w.label);
  const level = quotaLevel(remaining);
  const reset = w.resetsAt === null ? null : new Date(w.resetsAt);
  const resetIn = w.resetsAt === null ? null : w.resetsAt - now;
  const urgency = resetIn !== null && resetIn > 0 ? resetIn <= 10 * 60_000 ? 'imminent' : resetIn <= 60 * 60_000 ? 'soon' : null : null;
  const resetHint = urgency === 'imminent' ? t(" · 10분 이내 리셋") : urgency === 'soon' ? t(" · 1시간 이내 리셋") : '';
  const resetFull = reset ? formatFullDateTime(reset.getTime()) : '';
  const resetAnnouncement = reset ? t("{0} 리셋: {1}{2}", [label, resetFull, resetHint]) : '';
  return <span className="table-quota" title={t("{0} · {1} 남음", [label, percent])}>{expectedLabel && label !== expectedLabel && <span className="quota-window-label">{label}</span>}<span className={`quota-reading quota-${level}`}>
    <strong aria-label={t("{0} {1} 남음", [label, percent])}>{percent}</strong>
    <span className="quota-battery" aria-hidden="true" style={{ '--segments': remaining / 10 } as React.CSSProperties}/>
  </span>{reset ? <time className={urgency ? `reset-${urgency}` : undefined} dateTime={reset.toISOString()} title={resetAnnouncement} aria-label={resetAnnouncement}>{urgency && <Icon name={urgency === 'imminent' ? 'alert' : 'clock'} className="quota-urgency-icon"/>}{resetDate(reset)}</time> : <span className="table-unknown" title={t("{0} 리셋 시각 미제공", [label])}>—</span>}</span>;
}

export function sortGroupsByShort(
  groups: { key: string; accounts: Account[] }[],
  sort: 'short' | 'short-most',
  context: UsageDisplayContext,
) {
  const shortNameOrder = cachedCollator({ numeric: true });
  const shortRanks = new Map<string, number>();
  const ranked = groups.map(group => {
    let groupRank = Infinity;
    for (const account of group.accounts) {
      const short = quotaWindow(account.provider, displayUsageWindows(account, context), 'short');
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
  'short-most': '5시간 잔여 많은 순',
  short: '5시간 잔여 적은 순',
  'weekly-most': '주간 잔여 많은 순',
  weekly: '주간 잔여 적은 순',
};
const fields: { key: 'auth' | 'automation' | 'usage' | 'sort'; label: string; name: string; options: Record<string, string> }[] = [
  { key: 'auth', label: '연결', name: '연결 상태 필터', options: { all: '전체 연결', ready: 'CLI 시작 가능', connected: '연결됨', attention: '연결 필요' } },
  { key: 'automation', label: '자동 개시', name: '자동 개시 필터', options: { all: '전체', on: '켜짐', off: '꺼짐', attention: '확인 필요' } },
  { key: 'usage', label: '잔여량', name: '잔여량 필터', options: { all: '전체 잔여량', low: '20% 이하', unknown: '주간 조회 필요' } },
  { key: 'sort', label: '정렬', name: '계정 정렬', options: sortLabels },
];

export const DashboardAccounts = memo(function DashboardAccounts({ overview, readyOnly: readyOnlyProp, onReadyOnlyChange, pageActive, accounts, active, select, now: explicitNow, busy, claudeUsageEnabled, details, toggle, login, launch, resume, sessions, cli, busyAccount, managedReason, terminalIntegration }: {
  overview?: (readyOnly: boolean, toggleReady: () => void) => React.ReactNode;
  readyOnly?: boolean;
  onReadyOnlyChange?: (value: boolean) => void;
  pageActive?: boolean;
  accounts: Account[]; managedReason?: string; cli?: Snapshot['cli']; busyAccount?: (id: string) => boolean; now?: number; busy: boolean; claudeUsageEnabled: boolean;
  active: AppState['active']; select: (account: Account) => void; terminalIntegration?: TerminalIntegrationStatus;
  details: (id: string, focusSection?: 'usage' | 'schedule') => void; toggle: (a: Account) => void; login: (a: Account) => void; launch: (a: Account) => void; resume: (a: Account, sessionId: string) => void; sessions: import('../shared/types').ManagedSession[];
}) {
  useLocale();
  const now = useNow(explicitNow);
  const [filters, setFilters] = useState(() => readyOnlyProp ? { ...defaultFilters, auth: 'ready' } : defaultFilters);
  const prevReadyProp = useRef(readyOnlyProp);
  if (readyOnlyProp !== undefined && readyOnlyProp !== prevReadyProp.current) {
    prevReadyProp.current = readyOnlyProp;
    const nextAuth = readyOnlyProp ? 'ready' : (filters.auth === 'ready' ? 'all' : filters.auth);
    if (nextAuth !== filters.auth) setFilters(previous => ({ ...previous, auth: nextAuth }));
  }
  const [filtersOpen, setFiltersOpen] = useState(false);
  const detailsRef = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    if (pageActive !== false) return;
    if (detailsRef.current?.open) detailsRef.current.open = false;
    setFiltersOpen(false);
    prevReadyProp.current = false;
    onReadyOnlyChange?.(false);
    setFilters(previous => isDefaultFilters(previous) ? previous : defaultFilters);
  }, [pageActive]);
  const deferredQuery = useDeferredValue(filters.query);
  const effectiveFilters = useMemo(
    () => deferredQuery === filters.query ? filters : { ...filters, query: deferredQuery },
    [filters, deferredQuery],
  );
  const context = { now, claudeUsageEnabled };
  const sorted = useMemo(() => {
    const baseFilters = effectiveFilters.sort === 'short' || effectiveFilters.sort === 'short-most' ? { ...effectiveFilters, sort: 'name' } : effectiveFilters;
    const base = dashboardGroups(accounts, baseFilters, { now, claudeUsageEnabled, cli, managedUnavailable: !!managedReason });
    return effectiveFilters.sort === 'short' || effectiveFilters.sort === 'short-most'
      ? sortGroupsByShort(base, effectiveFilters.sort, { now, claudeUsageEnabled })
      : base;
  }, [accounts, effectiveFilters, now, claudeUsageEnabled, cli, managedReason]);
  const { groups, count, pager, scroll } = useAccountPages(sorted, effectiveFilters);
  // Use the full filter result so the columns stay aligned across pages.
  const showFable = sorted.some(group => group.accounts.some(a => a.provider === 'claude'));
  const labels = useMemo(() => accountLabels(accounts, 'provider'), [accounts]);
  const recentWork = useMemo(() => recentAccountWork(sessions), [sessions]);
  const timeZone = resolvedDashboardTimeZone();
  const set = (key: keyof typeof filters, value: string) => {
    if (key === 'auth') {
      const nextReady = value === 'ready';
      prevReadyProp.current = nextReady;
      onReadyOnlyChange?.(nextReady);
    }
    setFilters(previous => ({ ...previous, [key]: value }));
  };
  const resetFilters = () => {
    prevReadyProp.current = false;
    onReadyOnlyChange?.(false);
    setFilters(previous => isDefaultFilters(previous) ? previous : defaultFilters);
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
  const rememberSwitch = useScheduleSwitch(() => summary.current, [groups, busy, busyAccount, managedReason, claudeUsageEnabled]);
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
    <div className="dashboard-tools">
      <ServiceFilter label={t("서비스 필터")} value={filters.provider} onChange={value => set('provider', value)}/>
      <label className="dashboard-search search-input"><Icon name="search"/><input ref={search} aria-label={t("대시보드 계정 검색")} type="search" placeholder={t("이름 또는 이메일 검색")} value={filters.query} onChange={e => set('query', e.target.value)}/></label>
      {pager}
      <span className="account-count" aria-live="polite">{t("{0} / {1}개 계정", [count, accounts.length])}</span>
    </div>
    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0 var(--dos-space-4)', marginBottom: 'var(--dos-space-4)' }}>
      <details ref={detailsRef} className="dashboard-filter-options" style={{ marginBottom: 0, flex: filtersOpen ? '1 0 100%' : '0 1 auto' }}
        onToggle={e => setFiltersOpen(e.currentTarget.open)}>
        <summary ref={summary} style={{ width: 'fit-content' }}>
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
      <span className="quota-timezone" style={filtersOpen ? { marginTop: 'var(--dos-space-3)' } : undefined}>{t("남은 사용량 · 리셋 일시 ({0})", [timeZone])}</span>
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
      }}><table className="quota-table" role="table"><colgroup><col className="account-column"/><col className="work-column"/><col className="cli-column"/><col className="credits-column"/><col className="auto-column"/><col className="quota-column"/><col className="quota-column"/>{showFable && <col className="quota-column"/>}</colgroup><thead><tr><th scope="col">{t("계정")}</th><th scope="col">{t("작업")}</th><th scope="col">{t("새 CLI 기본 계정")}</th><th scope="col">{t("리셋권")}</th><th scope="col">{t("자동 개시")}</th><th scope="col" aria-sort={shortOrder}>
        <button type="button" className="short-order" aria-label={shortSortAction} title={shortSortAction} onClick={() => set('sort', nextShortSort)}>
          {t("5시간")}<span aria-hidden="true" className={!shortOrder ? 'sort-arrow-idle' : undefined}><Icon name={shortOrder === 'descending' ? 'arrow-down' : shortOrder === 'ascending' ? 'arrow-up' : 'sort'}/></span>
        </button>
      </th><th scope="col" aria-sort={weekOrder}>
        <button type="button" className="weekly-order" aria-label={sortAction} title={sortAction} onClick={() => set('sort', nextSort)}>
          {t("주간")}<span aria-hidden="true" className={!weekOrder ? 'sort-arrow-idle' : undefined}><Icon name={filters.sort === 'reset' ? 'clock' : weekOrder === 'descending' ? 'arrow-down' : weekOrder === 'ascending' ? 'arrow-up' : 'sort'}/></span>
        </button>
      </th>{showFable && <th scope="col" title={t("Claude 일부 요금제에서 제공되는 추가 한도입니다.")}><FableHint/></th>}</tr></thead>{groups.map(group => <tbody role="rowgroup" key={group.key}>{group.accounts.map(a => {
      const label = labels.get(a.id) ?? a.name;
      const identity = label === a.name ? `${a.name} ${providerLabel(a)}` : label;
      const recent = recentWork.get(a.id);
      const reason = managedReason || displayMessage(workStartReason(a, cli));
      const connected = !reason, rowBusy = busy || !!busyAccount?.(a.id);
      const selection = terminalAccountSelection(a, active, terminalIntegration), selected = selection === 'selected';
      const { short, weekly, fable, absent, fableAbsent, status: quotaStatus } = accountQuotas(a, context);
      const paused = a.provider === 'claude' && a.schedule.enabled && !claudeUsageEnabled;
      const start = startSummary(a.schedule, paused, now);
      const disabledReason = managedReason || displayMessage(scheduleEnableReason(a, claudeUsageEnabled));
      const startDescription = [start && `auto-state-${a.id}`, !a.schedule.enabled && disabledReason && `auto-reason-${a.id}`].filter(Boolean).join(' ');
      const exhausted = !!weekly && weekly.usedPercent >= 100;
      const choiceFocus = {
        onBlur: rememberChoice,
        onFocus(event: React.FocusEvent) { choiceRow.current = a.id; rememberChoice(event); },
      };
      const workAction = <button className="button small table-new" aria-haspopup="dialog" disabled={rowBusy || !!reason} aria-description={identity} aria-describedby={reason ? `work-reason-${a.id}` : undefined}
        onClick={() => launch(a)}>{t("새 작업")}</button>;
      const workControl = reason ? <BlockedActionHint id={`work-reason-${a.id}`} label={t("새 작업")} reason={reason}>{workAction}</BlockedActionHint> : workAction;
      const resumeControl = recent && <button key={recent.id} className="button small" disabled={!!managedReason} title={managedReason || `${recent.name} · ${sessionLabel(recent)} · ${recent.cwd} · #${recent.id}`} onClick={() => resume(a, recent.id)}>{t("이어가기")}</button>;
      const recentRunning = !!recent && recent.state !== 'stopped' && recent.state !== 'error';
      const autoAction = <button key={String(a.schedule.enabled)} onKeyDown={preventScheduleRepeat} className="toggle" role="switch" aria-label={t("{0} 자동 개시", [identity])} aria-checked={a.schedule.enabled} aria-describedby={startDescription || undefined} disabled={rowBusy || !!managedReason || (!a.schedule.enabled && !!disabledReason)} title={a.schedule.enabled ? t("자동 개시 끄기") : disabledReason || t("리셋 후 자동 개시 켜기")} onClick={event => { if (event.detail <= 1) toggle(a); }}><span/></button>;
        const retry = usageRetryAt(a.usage, now);
        const absentTitle = a.provider === 'claude' && !claudeUsageEnabled ? undefined
          : displayMessage(a.usage.error ?? a.authError) || (retry ? t("{0} 이후 다시 조회하세요.", [formatShortDateTime(retry)]) : undefined);
        return <tr role="row" key={a.id} aria-label={identity} className={[exhausted && 'weekly-exhausted', selected && 'cli-selected'].filter(Boolean).join(' ')} aria-description={[exhausted && t("{0} 사용량 소진", [displayMessage(weekly.label)]), selected && t("새 CLI에 적용할 계정")].filter(Boolean).join(' ') || undefined}>
        <th scope="row" role="rowheader" className="table-account-cell" {...choiceFocus}><button id={`table-account-${a.id}`} className="table-account" title={t("{0} 상세 정보", [label])} onClick={() => details(a.id)} aria-label={t("{0} 설정", [identity])}><ProviderMark decorative provider={a.provider}/><span className="table-identity"><strong title={a.name}>{a.name}</strong><span className="table-email" title={a.email ?? undefined}>{a.email ?? '—'}</span>{label !== a.name && <span className="profile-folder">{a.directory.split('/').filter(Boolean).at(-1)}</span>}{a.auth === 'signed-out' && <span className="table-login-needed">{t("로그인 필요")}</span>}</span></button></th>
        <td role="cell" className="table-work" {...choiceFocus}>{a.auth === 'connected' ? <div className="login-actions">{recentRunning ? <>{resumeControl}{workControl}</> : <>{workControl}{resumeControl}</>}</div> : <button className="button small" disabled={rowBusy || !!managedReason} title={managedReason ?? (!a.owned ? t("기본 계정의 로그인은 원래 CLI에서 갱신한 뒤 계정을 새로고침하세요.") : undefined)} onClick={() => login(a)}>{a.owned ? t("로그인 연결") : t("계정 상태 다시 확인")}</button>}</td>
        <td role="cell" className="table-cli" {...choiceFocus} data-label={t("새 CLI 기본 계정")}><button className={`cli-select ${selected ? 'is-selected' : ''}`} aria-label={t("{0} CLI 계정 선택", [identity])} aria-pressed={selected} disabled={!connected} aria-disabled={rowBusy || undefined} aria-busy={rowBusy} title={!connected ? reason : selection !== 'unselected' ? t("이 계정을 선택하면 설치된 터미널 연동이 다시 켜집니다. 실행 중인 CLI의 계정은 바뀌지 않습니다.") : t("터미널 연동에 사용할 계정 선택")} onKeyDown={e => { if (e.repeat && e.key === 'Enter') e.preventDefault(); }}
            onClick={rowBusy ? undefined : () => select(a)}>{rowBusy ? <Icon name="refresh"/> : selected && <Icon name="check"/>}{selected ? t("선택됨") : selection === 'inactive' ? t("미적용") : selection === 'saved' ? t("저장된 선택") : t("선택")}</button></td>
        <CreditCell provider={a.provider} balance={resetCredits(a, now)} pending={!!a.pendingRedemption}/>
        <td role="cell" className="table-auto" onFocus={rememberSwitch} tabIndex={-1} data-label={t("자동 개시")}>
          {!a.schedule.enabled && disabledReason ? <BlockedActionHint id={`auto-reason-${a.id}`} label={t("자동 개시")} reason={disabledReason}>{autoAction}</BlockedActionHint> : autoAction}
          {start && (start.warning ? <button type="button" className="start-summary" aria-haspopup="dialog" id={`auto-state-${a.id}`}
            aria-label={`${start.label} · ${t("{0} 자동 개시 설정", [identity])}`}
            title={paused ? t("Claude 사용량 조회를 먼저 켜세요.") : displayMessage(a.schedule.error) || start.text || start.label}
            onClick={() => details(a.id, 'schedule')}>{start.label}<Icon name="chevron"/></button>
            : <span className="start-summary" id={`auto-state-${a.id}`}>{start.label}</span>)}
        </td>
        <td role="cell" className="table-short" data-label={t("5시간")}><Quota window={short} now={now} absent={absent} absentTitle={absentTitle} status={quotaStatus} onInspect={() => details(a.id, 'usage')} expectedLabel={t("5시간")}/></td>
        <td role="cell" className="table-weekly" data-label={t("주간")}><Quota window={weekly} now={now} absent={absent} absentTitle={absentTitle} status={quotaStatus} onInspect={() => details(a.id, 'usage')} expectedLabel={t("주간")}/></td>
        {showFable && <td role="cell" className="table-fable" data-label="Fable"><Quota window={fable} now={now} absent={fableAbsent} absentTitle={fableAbsent === absent ? absentTitle : undefined} status={fableAbsent === absent ? quotaStatus : 'unknown'} onInspect={fableAbsent === absent ? () => details(a.id, 'usage') : undefined} expectedLabel="Fable"/></td>}
      </tr>;
    })}</tbody>)}</table></div></div> : <div className="quiet-empty"><Icon name="search"/><p>{t("조건에 맞는 계정이 없습니다.")}</p><button className="button small" onClick={() => { resetFilters(); search.current?.focus(); }}>{t("전체 계정 보기")}</button></div>}
    <p className="table-caption">{t("계정을 선택하면 설치된 터미널 연동이 다시 켜지고 새 CLI에 적용됩니다. 실행 중인 CLI의 계정은 바뀌지 않습니다.")}</p>
  </section></>;
});
