import { memo, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Account, ManagedSession, Provider, Snapshot } from '../shared/types';
import { accountLabels } from '../shared/account-label';
import { dashboardAvailability, reservedStarts } from './dashboard-model';
import { displayMessage, formatShortDateTime, intlLocale, t } from './i18n';
import { sessionDisplayName, sessionLabel, switchedWorkName, workMarkers } from './session-label';
import { startSummary, usedUpLimits, useNow } from './AccountUsage';
import { LaunchTarget, useAccountChoiceFocus } from './LaunchAccounts';
import { folderAccount } from './folder-account';
import { switchEntryResolved } from '../shared/switch-operation';
import { Button } from './Button';
import { Icon, ProviderMark } from './icons';
import { loadTerminal } from './TerminalLoader';

const providerName = (provider: Provider) => provider === 'claude' ? 'Claude Code' : 'Codex';
const preloadTerminal = () => { void loadTerminal(); };

// A decorative illustration, independent from the measured quota bars in the table.
const Routes = memo(function Routes() {
  return <svg className="relay-routes" viewBox="0 0 360 124" fill="none" aria-hidden="true" preserveAspectRatio="xMaxYMid slice">
    <g stroke="currentColor" strokeWidth="1.5">
      <path d="M-4 24H85C142 24 116 84 179 84H364"/>
      <path d="M-4 100H60C126 100 109 37 175 37H364"/>
      <path d="M32 138C102 120 114 62 172 62H364"/>
      <path d="M-4 43H69C135 43 117 105 182 105H364"/>
      <path d="M50 -9C105 -9 119 20 188 20H365"/>
    </g>
    <g stroke="currentColor" strokeWidth="3" strokeLinecap="round">
      <path className="pulse" pathLength="100" d="M-4 24H85C142 24 116 84 179 84H364"/>
      <path className="pulse" pathLength="100" d="M-4 100H60C126 100 109 37 175 37H364"/>
      <path className="pulse" pathLength="100" d="M32 138C102 120 114 62 172 62H364"/>
    </g>
    <g fill="currentColor"><circle cx="197" cy="37" r="4"/><circle cx="247" cy="84" r="4"/><circle cx="306" cy="62" r="5"/></g>
  </svg>;
});

export function FirstConnection({ cli, add, unavailable }: {
  cli: Snapshot['cli']; add: (provider: Provider | 'choose') => void; unavailable?: string;
}) {
  return <section className="welcome-panel">
    <Routes/>
    <div className="welcome-copy">
      <span className="tag accent"><Icon name="link"/>{t("첫 계정 설정")}</span>
      <h2>{t("계정을 연결하고,")}<br/>{t("작업에 집중하세요.")}</h2>
      <p>{t("평소 쓰는 CLI를 선택하고 계정 이름을 지어 주세요. 로그인한 뒤 프로젝트 폴더를 열면 됩니다.")}</p>
      <Button primary icon="plus" disabled={!!unavailable} title={unavailable} onClick={() => add('choose')}>{t("첫 계정 연결하기")}</Button>
    </div>
    <div className="provider-onboarding">
      {(['claude', 'codex'] as const).map(provider =>
        <button key={provider} disabled={!!unavailable} title={unavailable} onClick={() => add(provider)} className="provider-setup">
          <ProviderMark decorative provider={provider}/>
          <div><strong>{providerName(provider)}</strong>
            <span>{cli[provider].available ? cli[provider].version || t("CLI 연결됨") : displayMessage(cli[provider].reason) || t("CLI 설치 필요")}</span>
          </div>
          <Icon name="plus"/>
        </button>)}
      <span className="setup-note"><Icon name="folder"/>{t("계정 이름으로 폴더를 나누어 관리합니다.")}</span>
    </div>
  </section>;
}

function latestWork({ sessions, emptySessions }: Pick<Snapshot, 'sessions' | 'emptySessions'>) {
  const empty = new Set(emptySessions);
  let recent: ManagedSession | undefined;
  for (const session of sessions) {
    if (session.kind !== 'work' || session.archivedAt != null || empty.has(session.id)) continue;
    if (!recent || recent.startedAt <= session.startedAt) recent = session;
  }
  return recent;
}

export const WorkOverview = memo(function WorkOverview({ state, now: explicitNow, active, selected, openSession, launch, login, details, resets, usage, cliSettings, readyOnly, toggleReady }: {
  state: Snapshot; now?: number; active: ManagedSession[]; selected: string | null; openSession: (id: string) => void;
  readyOnly: boolean; toggleReady: () => void;
  launch: (accountId: string, cwd?: string, suggested?: boolean) => void; login: (account: Account) => void; details: (id: string) => void; resets: (id: string) => void; usage: () => void; cliSettings: () => void;
}) {
  const now = useNow(explicitNow);
  const { accounts, cli } = state;
  const labels = useMemo(() => accountLabels(accounts), [accounts]);
  const overview = useRef<HTMLElement>(null);
  const rememberChoice = useAccountChoiceFocus(() => overview.current);
  const [focusedWork, setFocusedWork] = useState<string>();
  const [choosing, setChoosing] = useState(false);
  const current = useMemo(() => {
    // Keep the focused target through a background exit, using its latest state.
    const live = active.find(s => s.id === (focusedWork ?? selected));
    if (live) return live;
    const focused = focusedWork && state.sessions.find(s => s.id === focusedWork && s.archivedAt == null);
    return focused || latestWork(active.length ? { sessions: active } : state);
  }, [active, selected, focusedWork, state.sessions, state.emptySessions]);
  useLayoutEffect(() => {
    if (!focusedWork || current?.id === focusedWork) return;
    setFocusedWork(undefined);
  }, [focusedWork, current?.id]);
  const locale = intlLocale();
  const markers = useMemo(() => workMarkers(active, locale), [active, locale]);
  const marker = current && markers.get(current.id);
  const running = current && current.state !== 'stopped' && current.state !== 'error';
  const showPicker = active.length > 1 || choosing;
  const { ready, pending, firstPending, first: proposed, blocked } = useMemo(() => dashboardAvailability(accounts, cli, state.active), [accounts, cli, state.active]);
  if (state.cliSeparation.status !== 'connected' || !accounts.length) return null;
  // The new work window opens with the latest project, and its folder can have an account.
  const assigned = folderAccount(state.folderAccounts ?? [], state.recentProjects?.[0]?.cwd ?? state.home)?.accountId;
  const first = proposed && (accounts.find(account => account.id === assigned) ?? proposed);
  const task = blocked && t(({ cli: 'CLI 연결 확인', login: '로그인 필요', subscription: '구독 확인', identity: '로그인 신원 확인', access: 'Codex 사용 상태 확인' })[blocked.kind]);
  // Only the details explain an account whose login was found but could not be used.
  const resolve = blocked?.kind === 'cli' ? cliSettings
    : blocked?.kind === 'login' && blocked.account.auth !== 'error' ? () => login(blocked.account)
    : () => details((blocked?.account ?? accounts[0]).id);
  // Replace the control if a readback retargets an in-progress key or pointer press.
  const resolution = blocked && `${blocked.kind}:${blocked.account.id}`;
  const target = first ?? accounts[0];
  const targetLabel = labels.get(target.id) ?? target.name;
  const subject = current ? labels.get(current.accountId) ?? t("제거된 계정") : targetLabel;
  const title = current ? sessionDisplayName(current) || sessionLabel(current, state.waitingSessions) : first ? t("새 작업") : task;
  const context = current && sessionLabel(current, state.waitingSessions);
  const action = current ? () => openSession(current.id) : proposed ? () => launch(proposed.id, undefined, true) : resolve;
  const suggested = current && first;
  const hasActions = !!suggested || showPicker;
  const suggestedAction = suggested && `${t("새 작업")} · ${targetLabel}`;
  const exhausted = first && usedUpLimits(first, now).map(limit => t("{0} {1} 남음", [displayMessage(limit.label), '0%'])).join(' · ') || undefined;
  const notice = exhausted && <span className="work-limit" aria-hidden="true">{exhausted}</span>;
  const blockedName = blocked && (labels.get(blocked.account.id) ?? blocked.account.name);
  const attentionAccount = firstPending ? undefined : blocked && blocked.same > 1 ? t("{0} 외 {1}개", [blockedName!, blocked.same - 1]) : blockedName;
  const attention = attentionAccount && `${task} · ${attentionAccount}`;
  return <section ref={overview} onFocus={rememberChoice} onBlur={rememberChoice} tabIndex={-1} className="work-overview" aria-label={t("작업 현황")}>
    <div className="work-launch">
      {/* Side actions leave no room beside the title; a squeezed strip reads as a broken chart. */}
      {!hasActions && <Routes/>}
      <button key={current?.id ?? first?.id ?? resolution} className="work-open" onClick={action}
        onPointerEnter={current || first ? preloadTerminal : undefined}
        onFocus={() => { setFocusedWork(current?.id); if (current || first) preloadTerminal(); }} onBlur={() => setFocusedWork(undefined)}
        aria-description={current ? undefined : exhausted}
        title={[title, subject, context, current?.cwd, marker?.detail, !current && exhausted].filter(Boolean).join(' · ')}>
        <span className="work-symbol"><Icon name={current ? 'terminal' : first ? 'folder' : 'users'}/></span>
        <span className="work-caption">
          <span className={marker ? 'work-marked' : undefined}>{current ? running ? t("계속할 작업") : t("최근 작업 열기") : t("작업 공간")}
            {marker && <> <code className="work-id">{marker.id}</code></>}
          </span>
          <strong>{title}</strong><small>{current ? `${context} · ${subject}` :
            <LaunchTarget account={target} accounts={accounts} label={targetLabel}/>}</small>
          {!current && notice}
        </span>
        {hasActions ? <span className="tag accent">{t("이어가기")}<Icon name="arrow-right"/></span> : <Icon name="arrow-right"/>}
      </button>
      {hasActions && <div className="work-actions">
        {suggested && <Button key={suggested.id} icon="plus" className="work-new" aria-haspopup="dialog"
          onPointerEnter={preloadTerminal} onFocus={preloadTerminal}
          aria-label={suggestedAction} aria-description={exhausted} title={[suggestedAction, exhausted].filter(Boolean).join(' · ')} onClick={() => launch(proposed.id, undefined, true)}>
          {t("새 작업")}<small><LaunchTarget account={suggested} accounts={accounts} label={targetLabel} compact/></small>
          {notice}
        </Button>}
        {showPicker && <label className="work-others">
          <select aria-label={t("실행 중인 작업")} value="" onFocus={() => setChoosing(true)} onBlur={() => setChoosing(false)} onChange={e => { if (e.target.value) openSession(e.target.value); }}>
            <option disabled value="">{t("실행 중인 작업 {0}개", [active.length])}</option>
            {active.map(s => <option key={s.id} value={s.id}>{[markers.get(s.id)?.detail, sessionDisplayName(s), labels.get(s.accountId), sessionLabel(s, state.waitingSessions), s.cwd].filter(Boolean).join(' · ')}</option>)}
          </select>
        </label>}
      </div>}
    </div>
    <div className="work-summary">
      <button className="ready-accounts" type="button" aria-pressed={readyOnly} onClick={toggleReady}
        title={t("CLI와 로그인, 서비스 조건을 충족한 계정만 보기 · 잔여량은 표에서 확인하세요.")}>
        <span className="readiness-ring" aria-hidden="true" style={{ '--ready': `${ready / accounts.length * 100}%` } as React.CSSProperties}><Icon name={readyOnly ? 'check' : 'users'}/></span>
        <span>{t("CLI 시작 가능")}<strong>{ready}<small> / {accounts.length}</small></strong>{readyOnly && <small className="ready-filter-active">{t("적용 중")}</small>}</span>
      </button>
      <button key={firstPending?.id ?? resolution ?? 'usage'} className={firstPending || blocked ? 'attention' : ''}
        aria-label={attention} title={attention && blocked ? `${attention} · ${displayMessage(blocked.reason)}` : undefined}
        onClick={firstPending ? () => resets(firstPending.id) : blocked ? resolve : usage}>
        <Icon name={firstPending ? 'ticket' : blocked ? 'alert' : 'chart'}/>
        <span>{firstPending ? t("리셋 결과 {0}건 확인", [pending])
          : attention ? <><b>{task}</b>{attentionAccount}</> : <>{t("사용량·비용")}<br/><small>{t("일별 비용·토큰 추이 보기")}</small></>}</span>
        <Icon name="chevron"/>
      </button>
    </div>
  </section>;
});

/** Work stopped partway through an account switch cannot reconnect until one of the accounts is chosen. */
export const UnfinishedSwitches = memo(function UnfinishedSwitches({ state, open }: { state: Snapshot; open: () => void }) {
  const labels = useMemo(() => accountLabels(state.accounts), [state.accounts]);
  const unfinished = (state.switchOperations ?? []).filter(operation => operation.status !== 'running')
    .flatMap(({ targetId, entries }) => entries.filter(entry => !switchEntryResolved(entry)).map(entry => ({ targetId, entry })));
  if (state.cliSeparation.status !== 'connected' || !unfinished.length) return null;
  const [{ targetId, entry }] = unfinished, name = (id: string) => labels.get(id) ?? t("제거된 계정");
  return <section className="info-strip warning" role="status" style={{ marginBottom: 'var(--dos-space-8)' }}><Icon name="alert"/>
    <p>{unfinished.length > 1 ? t("계정 전환이 끝나지 않은 작업이 {0}개 있습니다. 작업마다 이어갈 계정을 고르세요.", [unfinished.length])
      : t("‘{0}’ 작업의 계정 전환이 끝나지 않았습니다. 대화는 남아 있습니다. {1} 또는 {2} 중에서 이어갈 계정을 고르세요.", [switchedWorkName(entry.name, state.sessions.find(({ id }) => id === entry.sessionId)), name(entry.source.accountId), name(targetId)])}</p>
    <Button onClick={open}>{t("이어갈 계정 고르기")}</Button>
  </section>;
});

export const DashboardUpdates = memo(function DashboardUpdates({ state, now: explicitNow, automation, activity }: { state: Snapshot; now?: number; automation: () => void; activity: () => void }) {
  const now = useNow(explicitNow);
  const upcoming = useMemo(() => state.cliSeparation.status === 'connected'
    ? reservedStarts(state.accounts).slice(0, 3) : [],
  [state.accounts, state.cliSeparation.status]);
  const labels = useMemo(() => accountLabels(state.accounts, 'provider'), [state.accounts]);
  if (!state.accounts.length && !state.activities.length) return null;
  return <div className="bottom-grid">
    {state.accounts.length > 0 && <section className="panel">
      <div className="section-heading"><h2>{t("자동 개시 일정")}</h2><button className="text-button" onClick={automation}>{t("일정 관리")}<Icon name="arrow-right"/></button></div>
      {upcoming.length ? <div className="schedule-preview">{upcoming.map(a => ({ a, start: startSummary(a, now, state.cli) })).map(({ a, start }) => <div className="list-row" key={a.id}>
        <span className="timeline-dot" aria-hidden="true"/><div><strong>{labels.get(a.id)}</strong><p>{providerName(a.provider)} · {a.schedule.model}</p></div>
        <span className="right-label" title={start?.hint}>{start?.label}</span>
      </div>)}</div> : <div className="quiet-empty"><Icon name="clock"/><p>{t("예정된 자동 개시가 없습니다.")}</p>
        <button className="text-button" onClick={automation}>{t("자동 개시 알아보기")}<Icon name="arrow-right"/></button></div>}
    </section>}
    <section className="panel">
      <div className="section-heading"><h2>{t("최근 활동")}</h2><button className="text-button" onClick={activity}>{t("전체 보기")}<Icon name="arrow-right"/></button></div>
      {state.activities.length ? state.activities.slice(0, 3).map(event => {
        const ownerName = event.accountId ? labels.get(event.accountId) : undefined;
        return <div className="activity-row" key={event.id}>
          <span className={`activity-icon ${event.level}`}><Icon name={event.level === 'error' ? 'alert' : event.level === 'success' ? 'check' : 'activity'}/></span>
          <div><strong>{displayMessage(event.title)}</strong>
            {event.level === 'error' && event.detail && <p>{displayMessage(event.detail)}</p>}
            <p>{ownerName ? `${ownerName} · ` : ''}{formatShortDateTime(event.at)}</p></div>
        </div>;
      }) : <div className="quiet-empty"><Icon name="history"/><p>{t("첫 계정을 연결하면 활동이 여기에 표시됩니다.")}</p></div>}
    </section>
  </div>;
});
