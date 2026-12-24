import { memo, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Account, ManagedSession, Provider, Snapshot } from '../shared/types';
import { accountLabels } from '../shared/account-label';
import { dashboardAvailability, latestWork, reservedStarts } from './dashboard-model';
import { displayMessage, formatShortDateTime, intlLocale, t } from './i18n';
import { awaitsResponse, ended, sessionDisplayName, sessionLabel, switchedWorkName, workMarkers } from './session-label';
import { resumeBlock, startSummary, stoppingNote, usedUpNote, useNow } from './AccountUsage';
import { launchAlternatives, LaunchTarget, remainingLimits, useAccountChoiceFocus } from './LaunchAccounts';
import { folderAccount } from './folder-account';
import { switchEntryResolved } from '../shared/switch-operation';
import { ActivityIcon, activityTone } from './ActivityIcon';
import { Button } from './Button';
import { ChooseCli, CliState } from './CliState';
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

export function FirstConnection({ cli, settings, act, add, unavailable }: Pick<Parameters<typeof ChooseCli>[0], 'act' | 'settings'> & {
  cli: Snapshot['cli']; add: (provider: Provider | 'choose') => void; unavailable?: string;
}) {
  // The buttons leave when their CLI is found, and then its card is the next step.
  const cards = useRef<HTMLDivElement>(null), looked = useRef(0);
  const rememberSearch = useAccountChoiceFocus(() => cards.current?.querySelectorAll<HTMLElement>('.provider-setup')[looked.current] ?? null);
  return <section className="welcome-panel">
    <Routes/>
    <div className="welcome-copy">
      <span className="tag accent"><Icon name="link"/>{t("첫 계정 설정")}</span>
      <h2>{t("계정을 추가하고,")}<br/>{t("작업에 집중하세요.")}</h2>
      <p>{t("평소 쓰는 CLI를 선택하고 계정 이름을 지어 주세요. 로그인한 뒤 프로젝트 폴더를 열면 됩니다.")}</p>
      <Button primary icon="plus" disabled={!!unavailable} title={unavailable} onClick={() => add('choose')}>{t("첫 계정 추가하기")}</Button>
    </div>
    <div className="provider-onboarding" ref={cards}>
      {(['claude', 'codex'] as const).map((provider, index) => <div key={provider}>
        <button disabled={!!unavailable} title={unavailable} onClick={() => add(provider)} className="provider-setup">
          <ProviderMark decorative provider={provider}/>
          <div><strong>{providerName(provider)}</strong>
            <span><CliState cli={cli[provider]}>{cli[provider].version || t("CLI 연결됨")}</CliState></span>
          </div>
          {(cli[provider].available || !cli[provider].reason) && <Icon name="plus"/>}
        </button>
        {!cli[provider].available && cli[provider].reason && <div onFocus={event => { looked.current = index; rememberSearch(event); }} onBlur={rememberSearch}>
          <ChooseCli provider={provider} service={providerName(provider)} disabled={!!unavailable} act={act} settings={settings}/></div>}
      </div>)}
      <span className="setup-note"><Icon name="folder"/>{t("계정 이름으로 폴더를 나누어 관리합니다.")}</span>
    </div>
  </section>;
}

/** `guide` is the account whose setup guide is open. Its next step and its first work are offered there, not here. */
export const WorkOverview = memo(function WorkOverview({ guide, state, now: explicitNow, active, selected, resume, launch, login, details, resets, usage, cliSettings, readyOnly, toggleReady }: {
  guide?: string; state: Snapshot; now?: number; active: ManagedSession[]; selected: string | null; resume: (id: string) => void;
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
    const focused = focusedWork && state.sessions.find(s => s.id === focusedWork && s.archivedAt == null);
    if (focused) return focused;
    const latest = active.length ? latestWork(active, undefined, state.waitingSessions) : latestWork(state.sessions, state.emptySessions);
    const open = active.find(s => s.id === selected);
    return open && (awaitsResponse(open, state.waitingSessions) || !latest || !awaitsResponse(latest, state.waitingSessions)) ? open : latest;
  }, [active, selected, focusedWork, state.sessions, state.emptySessions, state.waitingSessions]);
  useLayoutEffect(() => {
    if (!focusedWork || current?.id === focusedWork) return;
    setFocusedWork(undefined);
  }, [focusedWork, current?.id]);
  const locale = intlLocale();
  const markers = useMemo(() => workMarkers(active, formatShortDateTime), [active, locale]);
  const marker = current && markers.get(current.id);
  const asks = current && awaitsResponse(current, state.waitingSessions);
  const worker = current && accounts.find(account => account.id === current.accountId), spent = worker && stoppingNote(worker, now);
  const blockedResume = current && ended(current) ? resumeBlock(current, state, now) : undefined;
  const showPicker = active.length > 1 || choosing;
  const { ready, pending, firstPending, first: proposed, blocked } = useMemo(() => dashboardAvailability(accounts, cli, state.active), [accounts, cli, state.active]);
  if (state.cliSeparation.status !== 'connected' || !accounts.length) return null;
  // The new work window opens with the latest project, and its folder can have an account.
  const assigned = folderAccount(state.folderAccounts ?? [], state.recentProjects?.[0]?.cwd ?? state.home)?.accountId;
  const first = proposed && (accounts.find(account => account.id === assigned) ?? proposed);
  const task = blocked && t(({ cli: 'CLI 연결 확인', login: '로그인 필요', subscription: '구독 확인', identity: '로그인 신원 확인', access: 'Codex 사용 상태 확인', record: '손상된 앱 기록 확인', folder: '계정 폴더 확인' })[blocked.kind]);
  // Only the details explain an account whose login was found but could not be used.
  const resolve = blocked?.kind === 'cli' ? cliSettings
    : blocked?.kind === 'record' ? () => document.querySelector<HTMLElement>('.page [data-focus="records"]')?.focus()
    : blocked?.kind === 'login' && blocked.account.auth !== 'error' ? () => login(blocked.account)
    : () => details((blocked?.account ?? accounts[0]).id);
  // Replace the control if a readback retargets an in-progress key or pointer press.
  const resolution = blocked && `${blocked.kind}:${blocked.account.id}`;
  const target = first ?? accounts[0];
  const targetLabel = labels.get(target.id) ?? target.name;
  const subject = current ? labels.get(current.accountId) ?? t("제거된 계정") : targetLabel;
  const title = current ? sessionDisplayName(current) || sessionLabel(current, state.waitingSessions) : first ? t("새 작업") : task;
  const context = current && sessionLabel(current, state.waitingSessions);
  const action = current ? () => resume(current.id) : proposed ? () => launch(proposed.id, undefined, true) : resolve;
  const suggested = current && first;
  const suggestedAction = suggested && `${t("새 작업")} · ${targetLabel}`;
  const exhausted = first && usedUpNote(first, now);
  // The default account stays as the user set it. Another one is only offered.
  const roomy = first && exhausted ? launchAlternatives(first, accounts, now, cli, id => state.refreshingAccountIds.includes(id))?.best : undefined;
  const roomyName = roomy && labels.get(roomy.account.id);
  const hasActions = !!suggested || !!roomy;
  const notice = exhausted && <span className="work-limit" aria-hidden="true">{exhausted}</span>;
  const blockedName = blocked && (labels.get(blocked.account.id) ?? blocked.account.name);
  const attentionAccount = firstPending ? undefined : blocked && blocked.same > 1 ? t("{0} 외 {1}개", [blockedName!, blocked.same - 1]) : blockedName;
  const attention = attentionAccount && `${task} · ${attentionAccount}`;
  // Only the name gives way in a narrow card, because the number of other accounts stands nowhere else.
  const attentionName = attentionAccount && blocked!.same > 1 ? <><span className="attention-name">{blockedName}</span>{attentionAccount.replace(blockedName!, '').trim()}</> : attentionAccount;
  return <section ref={overview} onFocus={rememberChoice} onBlur={rememberChoice} tabIndex={-1} className="work-overview" aria-label={t("작업 현황")}>
    {!guide && <div className="work-launch">
      {/* Side actions leave no room beside the title; a squeezed strip reads as a broken chart. */}
      {!hasActions && !showPicker && <Routes/>}
      <button key={current?.id ?? first?.id ?? resolution} className="work-open" onClick={action}
        onPointerEnter={current || first ? preloadTerminal : undefined}
        onFocus={() => { setFocusedWork(current?.id); if (current || first) preloadTerminal(); }} onBlur={() => setFocusedWork(undefined)}
        aria-description={current ? blockedResume : exhausted}
        title={[title, subject, context, current?.cwd, marker?.detail, current ? blockedResume : exhausted].filter(Boolean).join(' · ')}>
        <span className="work-symbol"><Icon name={current ? 'terminal' : first ? 'plus' : 'users'}/></span>
        <span className="work-caption">
          <span className={marker ? 'work-marked' : undefined}>
            {asks ? <span className="tag warning"><Icon name="alert"/>{context}</span> : current ? ended(current) ? t("최근 작업") : t("계속할 작업") : t("작업 공간")}
            {marker && <> <code className="work-id">{marker.id}</code></>}
          </span>
          <strong>{title}</strong><small>{current ? <>{!asks && `${context} · `}{spent && <><span className="work-spent">{spent}</span> · </>}{subject}</> :
            <LaunchTarget account={target} accounts={accounts} label={targetLabel}/>}</small>
          {!current && notice}
        </span>
        {current && (hasActions || showPicker) ? <span className="tag accent">{t("이어가기")}<Icon name="arrow-right"/></span> : <Icon name="arrow-right"/>}
      </button>
      {showPicker && <label className="work-others">
        <select aria-label={t("실행 중인 작업")} value="" onFocus={() => setChoosing(true)} onBlur={() => setChoosing(false)} onChange={e => { if (e.target.value) resume(e.target.value); }}>
          <option disabled value="">{t("실행 중인 작업 {0}개", [active.length])}</option>
          {active.map(s => <option key={s.id} value={s.id}>{[markers.get(s.id)?.detail, sessionDisplayName(s), labels.get(s.accountId), sessionLabel(s, state.waitingSessions), s.cwd].filter(Boolean).join(' · ')}</option>)}
        </select>
      </label>}
      {hasActions && <div className="work-actions">
        {/* The default account has nothing left, so the one that can answer comes first. */}
        {roomy && <Button key={`roomy-${roomy.account.id}`} small className="work-roomy" aria-haspopup="dialog"
          onPointerEnter={preloadTerminal} onFocus={preloadTerminal}
          aria-label={`${t("여유 있는 계정으로 새 작업")} · ${roomyName}`} aria-description={remainingLimits(roomy)} title={[t("여유 있는 계정으로 새 작업"), roomyName, remainingLimits(roomy)].join(' · ')} onClick={() => launch(roomy.account.id)}>
          {t("여유 있는 계정")}<small>{roomyName}</small><small className="work-remaining">{remainingLimits(roomy)}</small>
        </Button>}
        {suggested && <Button key={suggested.id} small icon="plus" className="work-new" aria-haspopup="dialog"
          onPointerEnter={preloadTerminal} onFocus={preloadTerminal}
          aria-label={suggestedAction} aria-description={exhausted} title={[suggestedAction, exhausted].filter(Boolean).join(' · ')} onClick={() => launch(proposed.id, undefined, true)}>
          {t("새 작업")}<small><LaunchTarget account={suggested} accounts={accounts} label={targetLabel} compact/></small>
          {notice}
        </Button>}
      </div>}
    </div>}
    <div className="work-summary">
      <button className="ready-accounts" type="button" aria-pressed={readyOnly} onClick={toggleReady}
        title={t("CLI와 로그인, 서비스 조건을 충족한 계정만 보기 · 남은 한도는 표에서 확인하세요.")}>
        <span className="readiness-ring" aria-hidden="true" style={{ '--ready': `${ready / accounts.length * 100}%` } as React.CSSProperties}><Icon name={readyOnly ? 'check' : 'users'}/></span>
        <span>{t("CLI 시작 가능")}<strong>{ready}<small> / {accounts.length}</small></strong>{readyOnly && <small className="ready-filter-active">{t("적용 중")}</small>}</span>
      </button>
      {/* The large card already offers this step when no account can start work. */}
      {(firstPending || (guide ? blocked?.account.id !== guide : current || first)) && <button key={firstPending?.id ?? resolution ?? 'usage'} className={firstPending || blocked ? 'attention' : ''}
        aria-label={attention} title={attention && blocked ? `${attention} · ${displayMessage(blocked.reason)}` : undefined}
        onClick={firstPending ? () => resets(firstPending.id) : blocked ? resolve : usage}>
        <Icon name={firstPending ? 'ticket' : blocked ? 'alert' : 'chart'}/>
        <span>{firstPending ? t("리셋 결과 {0}건 확인", [pending])
          : attention ? <><b>{task}</b>{attentionName}</> : <>{t("사용량·비용")}<br/><small>{t("일별 비용·토큰 추이 보기")}</small></>}</span>
        <Icon name="chevron"/>
      </button>}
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
  return <section className="info-strip warning" role="status"><Icon name="alert"/>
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
        <span className="right-label" title={start?.hint}>{start?.text ?? start?.label}</span>
      </div>)}</div> : <div className="quiet-empty"><Icon name="bolt"/><p>{t("예정된 자동 개시가 없습니다.")}</p>
        <button className="text-button" onClick={automation}>{t("자동 개시 알아보기")}<Icon name="arrow-right"/></button></div>}
    </section>}
    <section className="panel">
      <div className="section-heading"><h2>{t("최근 활동")}</h2><button className="text-button" onClick={activity}>{t("전체 보기")}<Icon name="arrow-right"/></button></div>
      {state.activities.length ? state.activities.slice(0, 3).map(event => {
        const ownerName = event.accountId ? labels.get(event.accountId) : undefined;
        return <div className="activity-row" key={event.id}>
          <ActivityIcon tone={activityTone(event)}/>
          <div><strong>{displayMessage(event.title)}</strong>
            {event.level === 'error' && event.detail && <p>{displayMessage(event.detail)}</p>}
            <p>{ownerName ? `${ownerName} · ` : ''}{formatShortDateTime(event.at)}</p></div>
        </div>;
      }) : <div className="quiet-empty"><Icon name="history"/><p>{t("첫 계정을 추가하면 활동이 여기에 표시됩니다.")}</p></div>}
    </section>
  </div>;
});
