import { managedWorkReason } from '../shared/settings-availability';
import { localizeMessage } from '../shared/localization';
import { Modal, NoticeIcon, noticeTone, OperationNoticeContext, OperationNoticeDismissContext, type OperationNotice } from './Modal';
import { Empty, NoResults } from './Empty';
import { ServiceFilter } from './ServiceFilter';
import { ConfirmedAccount, RemovalImpact, RemovalTerminal } from './RemovalImpact';
import { RunningWork } from './RunningWork';
import { isRunning } from '../shared/running-work';
import { ResetImpact } from './ResetImpact';
import { accountRemovalScope, prepareAccountRemoval } from '../shared/account-removal';
import { Button } from './Button';
import { CliState } from './CliState';
import { ErrorBoundary } from './ErrorBoundary';
import { FieldError } from './FieldError';
import { completeSnapshot } from './snapshot';
import { WorkspaceConflictPanel } from './WorkspaceConflictPanel';
import { ConflictAction, ConflictContext } from './ConflictAction';
import { AppUpdatesPanel } from './AppUpdatesPanel';
import { ensureLocaleLoaded, formatShortDateTime, intlLocale, isLocaleLoaded, t, displayMessage, useLocale, setLocale } from './i18n';
import { displayPath, setShownHome } from '../shared/display-path';
import { workStartReason } from '../shared/work-availability';
import type { RebuildReport } from '../shared/state-records';
import { RecordProblems } from './RecordProblems';
import { movePausedStarts } from './paused-starts';
import { DEFAULT_CLAUDE_AUTOMATION_MODEL, DEFAULT_CODEX_AUTOMATION_MODEL } from '../shared/provider-defaults';
import { SUGGESTED_MODELS } from '../shared/usage-pricing';
import { LanguageSettings } from './LanguageSettings';
import { ProfilePermissions } from './ProfilePermissions';
import { createElement, Fragment, lazy, memo, Suspense, useCallback, useDeferredValue, useEffect, useId, useMemo, useRef, useState, useLayoutEffect, type ComponentProps, type ComponentType, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import type { Account, AppearanceOptions, Command, CommandResult, ManagedSession, ProfileFolders, ProfileReconnect, Provider, RefreshReport, RemovedLogin, Snapshot, SwitchOperation } from '../shared/types';
import { missingResetOwner, resetCredits, unconfirmedResetMessage } from '../shared/reset-credits';
import { canConfirmReset, pendingResetRowId, sameResetRequest, type ResetRequest } from './reset-model';
import { calendarDate, calendarTimestamp, CALENDAR_DATE_MIN, CALENDAR_DATE_MAX } from '../shared/calendar-date';
import { firstSchedule, scheduleExpectation, scheduleMatches, scheduleEnableReason, shownSchedule, unconfirmedStartStep } from '../shared/schedule-change';
import { StartReview } from './StartReview';
import { AccountCards, savedAccountSort, type AccountCardSort } from './AccountCards';
import type { ListPlace } from './AccountPages';
import { ClockProvider, LimitHint, Meter, accountQuotas, authLabel, pastUsage, resumeBlock, sameLoginNote, shortLimitNote, startSummary, usageTone, useNow } from './AccountUsage';
import { Icon, ProviderMark } from './icons';
import { Navigation, focusPageHeading, navTitle, navigation, type Page } from './Navigation';
import { Onboarding } from './Onboarding';
import { useAccountChoiceFocus } from './LaunchAccounts';
import { SessionWorkspace } from './SessionWorkspace';
import { GeneralSettings, useImmediateSettings } from './GeneralSettings';
import { ResultNote } from './ResultNote';
import { SwitchField } from './SwitchField';
import { CliSettingsPanel } from './CliSettingsPanel';
import { accountEmail, accountLabel, accountLabels, loginEmail, nameKey } from '../shared/account-label';
import { displayEmail, displayEmails, setEmailsHidden } from '../shared/email-display';
import type { QuotaForecast } from '../shared/quota-forecast';
import { confirmationName, operationName, switchTitle } from './operation-name';
import { awaitsResponse, ended, loginInProgress, sessionDisplayName } from './session-label';
import { defaultLoginCommand } from './default-login';
import { accountSearch, dashboardAvailability, terminalAccountSelection, type DashboardFilters } from './dashboard-model';
import { DashboardUpdates, FirstConnection, UnfinishedSwitches, WorkOverview } from './DashboardOverview';
import { InterruptedWork, InterruptedWorkDialog, useReopening } from './InterruptedWork';
import { DashboardAccounts } from './DashboardAccounts';
import { DeviceSettings } from './DeviceSettings';
import { useActionFocus } from './action-focus';
import { Notifications } from './Notifications';
import { RefreshBadge, RefreshResults, refreshReview, settleReview } from './RefreshResults';
import { focusTerminal, prefetchTerminal } from './TerminalLoader';
import { reconcileTerminalInputs } from './terminal-input';
import { slugify } from '../shared/profile-name';
import { usageStatus, usageStatusLabel, visibleUsageWindows } from '../shared/usage-status';
import { codexAccessBlockReason } from '../shared/codex-access';
import { saveView } from './view-storage';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function preloadable<T extends ComponentType<any>>(loader: () => Promise<{ default: T }>) {
  let Loaded: T | undefined;
  let pending: Promise<{ default: T }> | undefined;
  const load = () => pending ??= loader().then(
    mod => { Loaded = mod.default; return mod; },
    error => { pending = undefined; throw error; },
  );
  const Lazy = lazy(load);
  const Component = (props: ComponentProps<T>) => Loaded ? createElement(Loaded, props) : createElement(Lazy, props);
  return Object.assign(Component, { preload: load });
}

const loadUsageAnalytics = () => import('./UsageAnalytics');
const loadHelpCenter = () => import('./HelpCenter');
const loadSettingsLayout = () => import('./SettingsLayout');
const loadQuickJump = () => import('./QuickJump');
const loadResetCredits = () => import('./ResetCredits');
const loadAutomationAccounts = () => import('./AutomationAccounts');
const loadActivityPanel = () => import('./ActivityPanel');
const loadDeviceDashboard = () => import('./DeviceDashboard');
const loadSwitchPanel = () => import('./SwitchPanel');
const loadTerminalIntegration = () => import('./TerminalIntegration');
const loadLaunchSession = () => import('./LaunchSession');
const loadPastConversations = () => import('./PastConversations');

const LazyUsageAnalytics = preloadable(() => loadUsageAnalytics().then(m => ({
  default: function UsageAnalyticsWithSessions({ sessions, ...props }: ComponentProps<typeof m.UsageAnalytics> & { sessions: Snapshot['sessions'] }) {
    return <m.UsageSessions value={sessions}><m.UsageAnalytics {...props}/></m.UsageSessions>;
  },
})));
const LazyHelpCenter = preloadable(() => loadHelpCenter().then(m => ({ default: m.HelpCenter })));
const LazySettingsLayout = preloadable(() => loadSettingsLayout().then(m => ({ default: m.SettingsLayout })));
const LazyQuickJump = preloadable(() => loadQuickJump().then(m => ({ default: m.QuickJump })));
const LazyResetCredits = preloadable(() => loadResetCredits().then(m => ({
  default: m.ResetCredits as ComponentType<ComponentProps<typeof m.ResetCredits> & { act?: (command: Command, success?: string, callerHandlesError?: boolean) => Promise<unknown> }>,
})));
const LazyManualCreditDialog = preloadable(() => loadResetCredits().then(m => ({ default: m.ManualCreditDialog })));
const LazyManualCreditForm = preloadable(() => loadResetCredits().then(m => ({ default: m.ManualCreditForm })));
const LazyAutomationAccounts = preloadable(() => loadAutomationAccounts().then(m => ({ default: m.AutomationAccounts })));
const LazyActivityPanel = preloadable(() => loadActivityPanel().then(m => ({ default: m.ActivityPanel })));
const LazyDeviceDashboard = preloadable(() => loadDeviceDashboard().then(m => ({ default: m.DeviceDashboard })));
const LazySwitchPanel = preloadable(() => loadSwitchPanel().then(m => ({ default: m.SwitchPanel })));
const LazyTerminalIntegration = preloadable(() => loadTerminalIntegration().then(m => ({ default: m.TerminalIntegration })));
const LazyLaunchSession = preloadable(() => loadLaunchSession().then(m => ({ default: m.LaunchSession })));
const LazyPastConversations = preloadable(() => loadPastConversations().then(m => ({ default: m.PastConversations })));

function PageLoading() {
  return <div className="page-loading" role="status" aria-live="polite"><Icon name="refresh"/><span>{t("화면을 불러오고 있습니다.")}</span></div>;
}
function ModalLoading() {
  return <div className="modal-loading" role="status" aria-live="polite"><Icon name="refresh"/><span>{t("화면을 불러오고 있습니다.")}</span></div>;
}

function preventScheduleRepeat(event: KeyboardEvent<HTMLButtonElement>) {
  if (event.repeat && (event.key === ' ' || event.key === 'Enter')) event.preventDefault();
}

function isPostCommitAddWarning(message: string) {
  return message.includes('계정은 추가됐지만') || localizeMessage(message, 'ko').includes('계정은 추가됐지만');
}

function LazyFocusTarget({ target, revision }: { target?: Destination; revision: number }) {
  useLayoutEffect(() => {
    if (!revision || typeof target !== 'string' || target === 'devices' || target === 'active-session') return;
    const element = document.querySelector<HTMLElement>(`.page [data-focus="${target}"]`);
    if (element) {
      element.scrollIntoView({ block: 'center' });
      element.focus({ preventScroll: true });
    }
  }, [target, revision]);
  return null;
}

const scheduleUse = (account: Account) => (account.provider === 'claude'
  ? t("5시간 한도가 리셋될 때마다 {0} 계정에서 짧은 메시지를 자동으로 보냅니다. 보낼 때마다 구독 사용량을 씁니다.", [account.name])
  : t("주간 한도가 리셋될 때마다 {0} 계정에서 짧은 메시지를 자동으로 보냅니다. 보낼 때마다 구독 사용량을 씁니다.", [account.name]))
  + ' ' + t("이 확인은 처음 켤 때만 표시합니다.");
const SCHEDULE_MODEL_PATTERN = /^[a-zA-Z0-9._:-]{1,100}$/;
let strippedDefaultTokens = false;

type Confirmation = { title: string; message: string; command: Command; removalScope?: string; webProfile?: string | null; onSuccess?: () => void; onPending?: (pending: boolean) => void };
type PendingLogin = Pick<ManagedSession, 'id' | 'startedAt'> & { dialog: { navigation: number; launch: number; detail: number; add: number; foreground: number } };
type Destination = 'onboarding' | 'expiring' | 'active-session' | 'language' | 'appearance' | 'common' | 'cli-paths' | 'cli-display' | 'launch' | 'alerts' | 'data' | 'conversations' | 'devices' | 'updates' | { pendingAccount: string; checkAccountFirst?: boolean; recovery?: ResetRequest };
type Toast = OperationNotice & { operation?: string; start?: boolean; recover?: ResetRequest; checked?: Account['pendingRedemption']; credit?: { id: string; label: string }; undo?: () => void };
// Another notice must not replace a failure or the result of a request that used the subscription. A pending reset is kept with its account instead.
const lasting = ({ error, used, recover, checked }: Toast) => (!!error || !!used) && !recover && !checked;
/** The accounts on screen get their new values first. */
const refreshAccounts = (): Command => {
  const shown = [...document.querySelectorAll<HTMLElement>('main [data-account]')].filter(row => { const { top, bottom } = row.getBoundingClientRect(); return bottom > 0 && top < innerHeight; });
  return { type: 'accounts.refresh', first: [...new Set(shown.map(row => row.dataset.account!))].slice(0, 64) };
};
// Nothing depends on a read the user has left.
const inspects = ({ type }: Command) => type === 'snapshot' || /\.(?:inspect|preview)$/.test(type);
type AddDialog = { instanceId: number; initial: Provider | 'choose' };
function resetCheckFailure(account: Account) {
  return missingResetOwner(account) || account.authError || account.usage.error || (account.auth !== 'connected' || account.pendingRedemption?.verifyWorkspace
    ? t("원래 계정과 작업 공간을 확인하세요.") : undefined);
}
const providerName = (provider: Provider) => provider === 'claude' ? 'Claude Code' : 'Codex';
function forecastNote(forecast: QuotaForecast | undefined, now: number) {
  if (!forecast || forecast.fullAt !== null && forecast.fullAt <= now) return;
  const minutes = Math.round(forecast.basis / 60_000), basis = minutes < 60 ? t("{0}분", [minutes]) : t("{0}시간", [Math.round(minutes / 60)]);
  return forecast.fullAt === null ? t("지금 속도면 리셋 전까지 남습니다(최근 {0} 기준 예상)", [basis])
    : t("지금 속도면 {0}쯤 다 씁니다(최근 {1} 기준 예상)", [formatShortDateTime(forecast.fullAt), basis]);
}
const date = (timestamp: number | null | undefined) => timestamp ? formatShortDateTime(timestamp) : t("아직 없음");
// Scroll padding handles subsequent Tab moves. A notice may also appear over an already focused field.
function reserveToast(node: HTMLDivElement | null) {
  if (!node) return;
  const root = document.documentElement;
  // A notice can outlive a change of page. Respect scrolling away from the last field.
  let visible: Element | null = null;
  const track = () => {
    const active = document.activeElement;
    const rect = active?.matches('main :focus-visible') && active.getBoundingClientRect();
    visible = rect && rect.bottom > 0 && rect.top < innerHeight ? active : null;
  };
  const update = (resized: boolean) => {
    root.style.setProperty('--relay-toast-height', `${node.offsetHeight}px`);
    const active = document.activeElement;
    if (!(active instanceof HTMLElement) || !active.matches('main :focus-visible') || node.contains(active)) return;
    const field = active.getBoundingClientRect(), notice = node.getBoundingClientRect();
    const covered = field.bottom > notice.top && field.top < notice.bottom && field.right > notice.left;
    if (active === visible && (covered || resized && (field.top < 0 || field.bottom > window.innerHeight)))
      active.scrollIntoView({ block: field.top < 0 ? 'center' : 'nearest', inline: 'nearest' });
  };
  let previous: HTMLElement | undefined;
  const remember = ({ relatedTarget }: FocusEvent) => {
    if (relatedTarget instanceof Node && node.contains(relatedTarget)) return;
    previous = relatedTarget instanceof HTMLElement ? relatedTarget : undefined;
  };
  const resize = () => update(true);
  const observer = new ResizeObserver(() => update(false));
  node.addEventListener('focusin', remember);
  track();
  observer.observe(node);
  document.addEventListener('focusin', track);
  window.addEventListener('scroll', track, true);
  window.addEventListener('resize', resize);
  return () => {
    observer.disconnect();
    document.removeEventListener('focusin', track);
    window.removeEventListener('scroll', track, true);
    window.removeEventListener('resize', resize);
    node.removeEventListener('focusin', remember);
    root.style.removeProperty('--relay-toast-height');
    if (node.contains(document.activeElement) && previous?.isConnected) previous.focus({ preventScroll: true });
  };
}

// Keep the terminal and unsaved forms mounted; deliver fresh props on the first visible render.
const RetainedPage = memo(function RetainedPage({ visible, children }: { visible: boolean; children: ReactNode }) {
  return <div hidden={!visible} style={{ contentVisibility: visible ? 'visible' : 'hidden' }}>{children}</div>;
}, (previous, next) => !previous.visible && !next.visible);

const ClockedResetCredits = memo(function ClockedResetCredits({ visible = true, ...props }: Omit<ComponentProps<typeof LazyResetCredits>, 'now'> & { visible?: boolean }) {
  const now = useNow();
  const frozen = useRef(now);
  if (visible) frozen.current = now;
  return <LazyResetCredits {...props} now={frozen.current}/>;
});

const ClockedLaunchSession = memo(function ClockedLaunchSession(props: Omit<ComponentProps<typeof LazyLaunchSession>, 'now'>) {
  return <LazyLaunchSession {...props} now={useNow()}/>;
});

function ResetClockGuard({ onTick }: { onTick: (now: number) => void }) {
  const now = useNow();
  const callback = useRef(onTick);
  callback.current = onTick;
  useLayoutEffect(() => { callback.current(now); }, [now]);
  return null;
}

const OverviewPage = memo(function OverviewPage({
  state, activeSessions, selectedSession, setLaunch, readyOnly, toggleReady, setReadyOnly,
  setDetailId, setPage, managedUnavailable, managedReason, remoteView, allDevices, setAllDevices,
  selectLocalDefault, busyAccount, refreshing, busyDevices, toggleSchedule, loginAccount, launchAccount, resumeWork,
  openAdd, act, fire, openDevices, pageVisible, place, guide, reopening,
}: {
  act: (command: Command, success?: string, callerHandlesError?: boolean) => Promise<unknown>;
  guide?: string;
  state: Snapshot; activeSessions: ManagedSession[]; selectedSession: string | null;
  setLaunch: (id: string | null, cwd?: string, suggested?: boolean) => void;
  readyOnly: boolean; toggleReady: () => void; setReadyOnly: (value: boolean) => void;
  setDetailId: (id: string | null, focus?: boolean | DetailFocusSection) => void;
  setPage: (next: Page, target?: Destination) => void;
  managedUnavailable: boolean; managedReason?: string; remoteView: boolean;
  allDevices: boolean; setAllDevices: (value: boolean) => void;
  selectLocalDefault: (a: Account) => void; busyAccount: (id: string, type?: Command['type']) => boolean; refreshing: ReadonlySet<string>; busyDevices: boolean;
  toggleSchedule: (a: Account) => void; loginAccount: (a: Account) => void;
  launchAccount: (a: Account) => void; resumeWork: (id: string) => void;
  openAdd: (initial: AddDialog['initial']) => void; fire: (command: Command, success?: string) => void;
  openDevices: () => void; pageVisible: boolean; place: RefObject<ListPlace<DashboardFilters> | null>; reopening: ReturnType<typeof useReopening>;
}) {
  return <>
    {!managedUnavailable && state.devices.enabled && <div className="segmented device-view-switch" role="group" aria-label={t("대시보드 보기")}><button type="button" aria-pressed={!allDevices} onClick={() => setAllDevices(false)}>{t("이 기기")}</button><button type="button" aria-pressed={allDevices} onClick={() => setAllDevices(true)}>{t("전체 기기")}</button></div>}
    {remoteView && <ErrorBoundary inline resetKey="devices"><Suspense fallback={<PageLoading/>}><LazyDeviceDashboard visible={pageVisible} data={state.devices} terminalIntegration={state.terminalIntegration} accounts={state.accounts} active={state.active} cli={state.cli} select={selectLocalDefault} busy={busyDevices} busyAccount={busyAccount} refresh={() => fire({ type: 'devices.refresh' })} settings={() => { setPage('settings', 'devices'); openDevices(); }}/></Suspense></ErrorBoundary>}
    {!remoteView && <ErrorBoundary inline resetKey="overview">
      {state.accounts.length ? <>
        <UnfinishedSwitches state={state} open={() => setPage('sessions')}/>
        <InterruptedWork state={state} reopening={reopening}/>
        <WorkOverview guide={guide} state={state} active={activeSessions} selected={selectedSession} resume={resumeWork} launch={setLaunch}
          readyOnly={readyOnly} toggleReady={toggleReady} login={loginAccount} details={setDetailId} resets={pendingAccount => setPage('resets', { pendingAccount })}
          usage={() => setPage('usage')} cliSettings={() => setPage('settings', 'cli-paths')}/>
        <DashboardAccounts terminalIntegration={state.terminalIntegration} managedReason={managedReason} accounts={state.accounts} cli={state.cli}
          readyOnly={readyOnly} onReadyOnlyChange={setReadyOnly} place={place}
          active={state.active} select={selectLocalDefault} busy={false} busyAccount={busyAccount} refreshing={refreshing}
          details={setDetailId} toggle={toggleSchedule}
          login={loginAccount} launch={launchAccount} resume={resumeWork} sessions={state.sessions} emptySessions={state.emptySessions} waitingSessions={state.waitingSessions} switchOperations={state.switchOperations}/>
      </> : <FirstConnection cli={state.cli} settings={state.settings} act={act} add={openAdd} unavailable={managedReason}/>}
      <DashboardUpdates state={state} automation={() => setPage('automation')} activity={() => setPage('activity')}/>
    </ErrorBoundary>}
  </>;
});

type DetailFocusSection = 'usage' | 'schedule' | 'workspace';

// Retained pages can hold this action while hidden. Keep its closure independent of App's snapshot.
function useAccountDetails() {
  const [detail, writeDetail] = useState<{ id: string; focusSection?: DetailFocusSection } | null>(null);
  const detailInstance = useRef(0);
  const setDetailId = useCallback((id: string | null, focus?: boolean | DetailFocusSection) => {
    detailInstance.current++;
    const focusSection = focus === true ? 'usage' : focus || undefined;
    writeDetail(id ? { id, focusSection } : null);
  }, []);
  return { detailId: detail?.id ?? null, detailFocus: detail?.focusSection, usageFirst: detail?.focusSection === 'usage', detailInstance, setDetailId };
}

function usePanelControls(act: (command: Command, success?: string, callerHandlesError?: boolean | ((error: unknown) => boolean | undefined)) => Promise<unknown>, managed: boolean) {
  const [terminalSetup, setTerminalSetup] = useState<boolean | 'selection' | 'focus-selection' | 'separation'>(false);
  const [deviceSettingsFocus, setDeviceSettingsFocus] = useState(0);
  // A reconnected panel must not replay a request. A retained one still remembers the previous ID.
  const deviceRequest = useRef(0);
  const openDevices = useCallback(() => setDeviceSettingsFocus(++deviceRequest.current), []);
  useLayoutEffect(() => { if (!managed) setDeviceSettingsFocus(0); }, [managed]);
  const openTerminal = useCallback(() => setTerminalSetup(true), []);
  // Resolve the committed handler when the user acts. In-flight replies keep their original owner.
  const committed = useRef(act);
  useLayoutEffect(() => { committed.current = act; }, [act]);
  const runPanelCommand = useCallback<typeof act>((...args) => committed.current(...args), []);
  return { terminalSetup, setTerminalSetup, deviceSettingsFocus, openDevices, openTerminal, runPanelCommand };
}

// New work keeps what was entered while the settings it needs are chosen on another page.
function useLaunch() {
  const [launch, writeLaunch] = useState<{ id: string; cwd?: string; suggested?: boolean; paused?: boolean } | null>(null);
  const current = useRef(launch), launchInstance = useRef(0);
  const write = (next: typeof launch) => { current.current = next; writeLaunch(next); };
  const pauseLaunch = useCallback((paused: boolean) => { if (current.current) write({ ...current.current, paused }); }, []);
  const setLaunch = useCallback((id: string | null, cwd?: string, suggested?: boolean) => {
    if (suggested && !cwd && current.current?.paused) return pauseLaunch(false);
    launchInstance.current++; write(id ? { id, cwd, suggested } : null);
  }, [pauseLaunch]);
  return { launch, launchInstance, setLaunch, pauseLaunch };
}

function useWorkspaceActions(first: string | undefined, launch: (id: string, cwd?: string, suggested?: boolean) => void, inFlight: Command[]) {
  const startSession = useCallback((id?: string, cwd?: string) => { if (id ?? first) launch((id ?? first)!, cwd, !id); }, [first, launch]);
  const sessionBusyKey = inFlight
    .filter(command => command.type === 'app.restart' || command.type.startsWith('session.'))
    .map(command => 'id' in command ? `${command.type}:${command.id}` : command.type)
    .join(',');
  const busySession = useMemo(() => {
    const restart = inFlight.some(command => command.type === 'app.restart');
    const ids = new Set<string>();
    for (const command of inFlight) {
      if (command.type.startsWith('session.') && 'id' in command && typeof command.id === 'string') ids.add(command.id);
    }
    return (id: string) => restart || ids.has(id);
  }, [sessionBusyKey]);
  return { startSession, busySession };
}

export function App() {
  const [deferredUpdate, setDeferredUpdate] = useState<string | null>(null);
  const [state, writeState] = useState<Snapshot | null>(null);
  const [clockBump, setClockBump] = useState(0);
  const snapshotNow = useMemo(() => Date.now(), [state, clockBump]);
  const stateEvents = useRef(0);
  const language = useLocale();
  const latest = useRef<Snapshot | null>(null);
  const setState = (value: Snapshot) => {
    latest.current = value;
    // Memoized views translate their text only when the state redraws them, so the
    // language file has to arrive first. The savedLanguage effect reports a failed load.
    if (isLocaleLoaded(value.settings.language)) showState(value);
    else void ensureLocaleLoaded(value.settings.language).catch(() => {}).then(() => { if (latest.current === value) showState(value); });
  };
  const showState = (value: Snapshot) => {
    setLocale(value.settings.language); setEmailsHidden(value.settings.hideEmails); setShownHome(value.home); writeState(value);
    setToasts(previous => previous.filter(({ checked, credit, message }) => {
      if (!checked || !credit) return true;
      const account = value.accounts.find(a => a.id === credit.id);
      const pending = account?.pendingRedemption;
      return account && pending && pending.idempotencyKey === checked.idempotencyKey &&
        pending.creditId === checked.creditId && resetCheckFailure(account) === message;
    }));
  };
  const [help, setHelp] = useState<{ query?: string } | null>(null);
  const [jump, setJump] = useState(false);
  const [storage, setStorage] = useState(false);
  const [storageView, setStorageView] = useState<typeof import('./CodexStorage') | 'failed'>();
  const openStorage = useCallback(() => setStorage(true), []);
  const closeStorage = () => {
    setStorage(false);
    if (storageView === 'failed') setStorageView(undefined);
  };
  // Show the panel as soon as its chunk resolves, without the Suspense fallback delay.
  useLayoutEffect(() => {
    if (!storage || storageView) return;
    const pending = new AbortController();
    const { signal } = pending;
    // A late import must not cover a newer task or take its keyboard focus.
    const cancel = (event: Event) => {
      if (event instanceof KeyboardEvent && event.repeat) return;
      pending.abort();
      setStorage(false);
    };
    for (const name of ['keydown', 'pointerdown', 'focusin'])
      document.addEventListener(name, cancel, { capture: true, signal });
    async function load() {
      try {
        const view = await import('./CodexStorage');
        if (!signal.aborted) setStorageView(view);
      } catch {
        if (!signal.aborted) setStorageView('failed');
      }
    }
    void load();
    return () => pending.abort();
  }, [storage, storageView]);
  const openJump = useCallback(() => setJump(true), []);
  const [route, writePage] = useState<{ page: Page; target?: Destination; revision: number }>({ page: 'overview', revision: 0 });
  const { page } = route;
  const navigationRevision = useRef(0);
  // These lists are mounted only while their screen is shown.
  const accountsPlace = useRef<ListPlace | null>(null), dashboardPlace = useRef<ListPlace<DashboardFilters> | null>(null), shownPage = useRef(page);
  const listPlace = (page: Page) => page === 'accounts' ? accountsPlace.current : page === 'overview' ? dashboardPlace.current : null;
  shownPage.current = page;
  const setPage = useCallback((next: Page, target?: Destination) => {
    const left = listPlace(shownPage.current);
    if (left) left.scroll = next === shownPage.current ? 0 : window.scrollY;
    writePage({ page: next, target, revision: ++navigationRevision.current });
    setAddedCredit(undefined);
    if (typeof target === 'object') setToasts(previous =>
      previous.filter(({ credit, error }) => !credit || error || credit.id === target.pendingAccount));
  }, []);
  useLayoutEffect(() => {
    if (!route.revision || route.target === 'devices' || route.target === 'active-session' || typeof route.target === 'object') return;
    const target = route.target && document.querySelector<HTMLElement>(`.page [data-focus="${route.target}"]`);
    if (target) {
      target.scrollIntoView({ block: 'center' });
      target.focus({ preventScroll: true });
    } else {
      focusPageHeading();
      const scroll = listPlace(route.page)?.scroll;
      if (scroll) window.scrollTo(0, scroll);
    }
  }, [route]);
  const visitedPages = useRef(new Set<Page>()); visitedPages.current.add(page);
  const [filter, setFilter] = useState<'all' | Provider>('all');
  const [query, setQuery] = useState('');
  const deferredQuery = useDeferredValue(query);
  const [accountSort, writeAccountSort] = useState<AccountCardSort>(savedAccountSort);
  const setAccountSort = (value: AccountCardSort) => { saveView('accounts.sort', value); writeAccountSort(value); };
  // A rename can remove the last result and unmount AccountCards before its dialog closes.
  const accountSearchInput = useRef<HTMLInputElement>(null);
  const rememberSettings = useAccountChoiceFocus(() => accountSearchInput.current);
  const [windowVisible, setWindowVisible] = useState(true);
  const [requests, setRequests] = useState<Map<number, Command>>(() => new Map());
  const busy = requests.size > 0;
  const inFlight = useMemo(() => [...requests.values()], [requests]);
  const nativePending = inFlight.some(command => command.type === 'terminal.native' || command.type === 'terminal.nativeQuit');
  // Closing the dialog releases focus but keeps the owner of an unfinished shell request.
  const [terminalOwner, setTerminalOwner] = useState<number>();
  const refreshing = useMemo(() => new Set(state?.refreshingAccountIds), [state?.refreshingAccountIds]);
  const accountBusyKey = inFlight
    .filter(command => command.type === 'app.restart' || ('id' in command && typeof command.id === 'string'))
    .map(command => 'id' in command ? `${command.type}:${command.id}` : command.type)
    .join(',');
  const busyAccount = useMemo(() => {
    const restart = inFlight.some(command => command.type === 'app.restart');
    const ids = new Set<string>(state?.refreshingAccountIds);
    for (const command of inFlight) {
      if ('id' in command && typeof command.id === 'string') ids.add(command.id);
    }
    // Without a command type, any request for the account counts.
    return (id: string, type?: Command['type']) => type ? inFlight.some(command => command.type === type && 'id' in command && command.id === id) : restart || ids.has(id);
  }, [accountBusyKey, state?.refreshingAccountIds]);
  const busyFor = (scope: string) => {
    const account = scope.startsWith('account:') ? scope.slice(8) : undefined;
    if (account && refreshing.has(account)) return true;
    return inFlight.some(command => {
      if (command.type === 'app.restart') return true;
      if (account) return 'id' in command && command.id === account;
      if (scope === 'sessions') return command.type.startsWith('session.') && command.type !== 'session.start' && !command.type.startsWith('session.switch.');
      if (scope === 'settings') return /^(settings\.|appearance\.|cliSettings\.|cli\.)/.test(command.type);
      return command.type.startsWith(`${scope}.`);
    });
  };
  const [toasts, setToasts] = useState<Toast[]>([]);
  const toast = toasts.at(-1) ?? null;
  const toastSerial = useRef(0);
  const setToast = useCallback((next: Omit<Toast, 'serial'>) => {
    const added = { ...next, serial: ++toastSerial.current };
    setToasts(previous => [...previous.filter(notice => lasting(notice) && (notice.operation !== next.operation || notice.message !== next.message)), added]);
  }, []);
  const dismissToast = useCallback(() => setToasts(previous => previous.filter(notice => notice !== toast)), [toast]);
  const [toastPaused, setToastPaused] = useState(false);
  const [sessionModalOpen, setSessionModalOpen] = useState(false);
  const [readyOnly, setReadyOnly] = useState(false);
  const toggleReady = useCallback(() => setReadyOnly(value => !value), []);
  const [review, setReview] = useState<ReturnType<typeof refreshReview>>();
  const refreshOwner = useRef(0);
  const [showReview, setShowReview] = useState(false);
  const reopening = useReopening(act), { hide: hideReopening } = reopening;
  // Rows stay put while the results are open.
  const settledReview = review && state && !showReview ? settleReview(review, state.accounts) : review;
  if (settledReview !== review) setReview(settledReview);
  const [add, setAdd] = useState<AddDialog | null>(null);
  const addInstance = useRef(0), addCurrent = useRef<AddDialog | null>(null), addRequest = useRef(0), busyOwner = useRef(0);
  const openAdd = useCallback((initial: AddDialog['initial']) => { const dialog = { instanceId: ++addInstance.current, initial }; addCurrent.current = dialog; setAdd(dialog); }, []);
  const addAccount = useCallback(() => openAdd('choose'), [openAdd]);
  const closeAdd = (instanceId: number) => { if (addCurrent.current?.instanceId === instanceId) { addCurrent.current = null; setAdd(null); } };
  const [dirtySettings, setDirtySettings] = useState<Record<string, boolean>>({});
  const updateDirtySetting = useCallback((section: string, value: boolean) => {
    setDirtySettings(previous => Boolean(previous[section]) === value ? previous : { ...previous, [section]: value });
  }, []);
  const setCommonDirty = useCallback((value: boolean) => updateDirtySetting('common', value), [updateDirtySetting]);
  const setDevicesDirty = useCallback((value: boolean) => updateDirtySetting('devices', value), [updateDirtySetting]);
  const { detailId, detailFocus, usageFirst, detailInstance, setDetailId } = useAccountDetails();
  const { terminalSetup, setTerminalSetup, deviceSettingsFocus, openDevices, openTerminal, runPanelCommand } = usePanelControls(act, state?.cliSeparation.status === 'connected');
  const [allDevices, setAllDevices] = useState(false);
  const { launch, launchInstance, setLaunch, pauseLaunch } = useLaunch();
  const [past, setPast] = useState<{ preferred?: string } | null>(null);
  // New work behind this window comes back with what was entered.
  const openPast = useCallback(() => setPast({}), []);
  const closePast = () => { setPast(null); pauseLaunch(false); };
  const sessionAction = useRef<HTMLSpanElement>(null);
  const [selectedSession, writeSelectedSession] = useState<string | null>(null);
  const setSelectedSession = useCallback((id: string) => { navigationRevision.current++; writeSelectedSession(id); }, []);
  const openCliSettings = useCallback(() => setPage('settings', 'cli-paths'), [setPage]);
  // Also when the account list is already open, it starts again from its first page.
  const [accountsOpened, setAccountsOpened] = useState(0);
  const openAccounts = useCallback(() => { setAccountsOpened(n => n + 1); setPage('accounts'); setFilter('all'); setQuery(''); }, [setPage]);
  const launchRequestOwner = useRef(0);
  const loginRequestOwner = useRef(0);
  const [pendingLogin, setPendingLogin] = useState<PendingLogin | null>(null);
  // The work a login was started from, kept while a failed login is tried again.
  const loginReturn = useRef<{ login: string; work: string } | null>(null);
  const [onboardingId, setOnboardingId] = useState<string | null>(null), [openGuide, setOpenGuide] = useState<string | null>(null);
  // The first running work ends the guide of its account, also when it came from another account.
  if (onboardingId && state?.sessions.some(s => s.kind === 'work' && s.accountId === onboardingId && isRunning(s))) setOnboardingId(null);
  const guidedSession = onboardingId && page === 'sessions'
    ? state?.sessions.find(s => s.id === selectedSession && s.accountId === onboardingId) : undefined;
  const [switchTarget, setSwitchTarget] = useState<{ accountId?: string; sessionId?: string } | null>(null);
  const openSwitch = useCallback((accountId: string) => setSwitchTarget({ accountId }), []);
  const switchWork = useCallback((sessionId: string) => setSwitchTarget({ sessionId }), []);
  const closeSwitch = useCallback(() => setSwitchTarget(null), []);
  const resetInstance = useRef(0);
  const [resetPicker, setResetPicker] = useState<number | null>(null);
  const [addedCredit, setAddedCredit] = useState<string>();
  const recover = toast?.recover;
  const destination = typeof route.target === 'object' ? route.target : undefined;
  const revealCredit = addedCredit ?? (destination && (!destination.recovery || destination.recovery === recover)
    ? pendingResetRowId(destination.pendingAccount) : undefined);
  const showResetPicker = useCallback(() => setResetPicker(++resetInstance.current), []);
  function finishPicker(instance: number, row?: string) {
    if (instance !== resetInstance.current) return;
    resetInstance.current++; setResetPicker(null);
    if (row) setAddedCredit(row);
  }
  const confirming = useRef<Confirmation | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [confirm, setConfirm] = useState<Confirmation | null>(null);
  const foregroundRevision = useRef(0);
  useLayoutEffect(() => { foregroundRevision.current++; }, [help, jump, past, storage, terminalSetup, resetPicker, switchTarget, confirm, showReview, reopening.shown]);
  useEffect(() => {
    if (!window.relay) return;
    return prefetchTerminal();
  }, []);
  useEffect(() => {
    if (!window.relay || typeof window === 'undefined') return;
    let cancelled = false;
    let idleId: number | undefined;
    let timerId: number | undefined;
    const primary = [
      LazyUsageAnalytics, LazySettingsLayout, LazyResetCredits,
      LazyAutomationAccounts, LazyActivityPanel, LazyDeviceDashboard,
    ];
    const secondary = [
      LazyQuickJump, LazyLaunchSession, LazyPastConversations, LazyHelpCenter,
      LazyTerminalIntegration, LazySwitchPanel, LazyManualCreditDialog, LazyManualCreditForm,
    ];
    const queue = [...primary, ...secondary];
    let index = 0;
    const scheduleNext = () => {
      if (cancelled || index >= queue.length) return;
      const run = () => {
        idleId = undefined;
        if (cancelled || index >= queue.length) return;
        const next = queue[index++];
        void next.preload().catch(() => {});
        if (index < queue.length) {
          timerId = window.setTimeout(scheduleNext, index === primary.length ? 400 : 120);
        }
      };
      if (typeof window.requestIdleCallback === 'function') {
        idleId = window.requestIdleCallback(run, { timeout: 2500 });
      } else {
        timerId = window.setTimeout(run, 150);
      }
    };
    timerId = window.setTimeout(scheduleNext, 350);
    return () => {
      cancelled = true;
      if (timerId !== undefined) window.clearTimeout(timerId);
      if (idleId !== undefined && typeof window.cancelIdleCallback === 'function') window.cancelIdleCallback(idleId);
    };
  }, []);
  const menuEventsRef = useRef({
    openSettings: () => {},
    openQuickJump: () => {},
    newSession: () => {},
    openHelp: () => {},
    refreshAll: () => {},
    openSession: (_id: string) => {},
    openAccount: (_id: string) => {},
    showAccounts: () => {},
    showExpiringCredits: () => {},
    openTerminalIntegration: () => {},
  });
  useLayoutEffect(() => reconcileTerminalInputs(state?.terminalGenerations), [state?.terminalGenerations]);
  useEffect(() => {
    if (!window.relay) return;
    let disposed = false, loading = false, refreshAgain = false;
    async function readAll() {
      if (loading) { refreshAgain = true; return; }
      const epoch = stateEvents.current;
      loading = true;
      try {
        const value = await window.relay.invoke({ type: 'snapshot' });
        if (!disposed && epoch === stateEvents.current) setState(value);
      } catch (error) {
        if (!disposed && epoch === stateEvents.current) setToast({ message: (error as Error).message, error: true, operation: 'snapshot' });
      } finally {
        loading = false;
        if (refreshAgain && !disposed) { refreshAgain = false; void readAll(); }
      }
    }
    const unsubscribe = window.relay.subscribe(event => {
      if (event.type === 'state') {
        const next = completeSnapshot(latest.current, event.snapshot);
        if (!next) { void readAll(); return; }
        refreshAgain = false; stateEvents.current++;
        setState(next);
      } else if (event.type === 'visibility') setWindowVisible(event.visible);
      else if (event.type === 'show-expiring-credits') {
        menuEventsRef.current.showExpiringCredits();
      } else if (event.type === 'show-accounts') {
        menuEventsRef.current.showAccounts();
      } else if (event.type === 'open-settings') {
        menuEventsRef.current.openSettings();
      } else if (event.type === 'open-quick-jump') {
        menuEventsRef.current.openQuickJump();
      } else if (event.type === 'new-session') {
        menuEventsRef.current.newSession();
      } else if (event.type === 'open-help') {
        menuEventsRef.current.openHelp();
      } else if (event.type === 'refresh-all') {
        menuEventsRef.current.refreshAll();
      } else if (event.type === 'open-session') {
        menuEventsRef.current.openSession(event.id);
      } else if (event.type === 'open-account') {
        menuEventsRef.current.openAccount(event.id);
      } else if (event.type === 'open-terminal-integration') {
        menuEventsRef.current.openTerminalIntegration();
      }
    }, { type: 'application' });
    void readAll();
    return () => { disposed = true; unsubscribe(); };
  }, []);
  useLayoutEffect(() => {
    const css = state?.appearance.css;
    if (!css) return;
    let sheet = document.getElementById('relay-appearance') as HTMLStyleElement | null;
    if (!sheet) { sheet = document.createElement('style'); sheet.id = 'relay-appearance'; document.head.prepend(sheet); }
    sheet.textContent = css;
    if (strippedDefaultTokens) return;
    // Strip only build-time --dos-* and color-scheme declarations from bundled :root rules so
    // prepended #relay-appearance overrides defaults while preserving --relay-* tokens (e.g. --relay-quota-*).
    let stripped = false;
    for (const styleSheet of Array.from(document.styleSheets)) {
      if (styleSheet.ownerNode === sheet) continue;
      try {
        const rules = styleSheet.cssRules;
        for (let index = rules.length - 1; index >= 0; index--) {
          const rule = rules[index];
          if (rule instanceof CSSStyleRule && rule.selectorText === ':root' &&
              rule.style.getPropertyValue('--dos-space-0') && rule.style.getPropertyValue('color-scheme')) {
            const toRemove: string[] = [];
            for (let propIndex = 0; propIndex < rule.style.length; propIndex++) {
              const prop = rule.style[propIndex];
              if (prop === 'color-scheme' || prop.startsWith('--dos-')) toRemove.push(prop);
            }
            for (const prop of toRemove) rule.style.removeProperty(prop);
            stripped = true;
          }
        }
      } catch (error) {
        // Another origin's rules are unreadable by design.
        if ((error as DOMException).name !== 'SecurityError') console.error('SwapDesk could not apply the theme to a stylesheet:', error);
      }
    }
    if (stripped) strippedDefaultTokens = true;
  }, [state?.appearance.digest, state?.appearance.css]);
  const savedLanguage = state?.settings.language;
  useEffect(() => {
    if (savedLanguage) void ensureLocaleLoaded(savedLanguage).catch(error => setToast({ message: (error as Error).message, error: true, keep: true }));
  }, [savedLanguage]);
  useEffect(() => { setToastPaused(false); }, [toast]);
  useEffect(() => {
    if (!toast || toast.error || toast.used || terminalSetup === 'selection' || toastPaused) return;
    const timer = setTimeout(dismissToast, toast.undo ? 10_000 : 4500);
    return () => clearTimeout(timer);
  }, [toast, terminalSetup, toastPaused]);
  useEffect(() => {
    if (!pendingLogin || !state) return;
    const session = state.sessions.find(s => s.id === pendingLogin.id);
    if (!session || session.startedAt !== pendingLogin.startedAt || !['complete', 'error', 'cancelled'].includes(session.loginState ?? '')) return;
    setPendingLogin(null);
    if (session.loginState === 'complete') {
      const account = state.accounts.find(a => a.id === session.accountId);
      const owner = pendingLogin.dialog;
      if (owner.foreground !== foregroundRevision.current || owner.launch !== launchInstance.current ||
          owner.detail !== detailInstance.current || owner.add !== addInstance.current || owner.navigation !== navigationRevision.current) return;
      const followingLogin = document.activeElement === document.body || document.activeElement?.closest('.session-item.selected, .login-panel');
      if (page === 'sessions' && !followingLogin) return;
      setToast({ message: t("{0} 로그인 완료", [account ? accountLabel(account, state.accounts) : t("계정")]) });
      if (page === 'sessions' && selectedSession === session.id) {
        const from = loginReturn.current?.login === session.id && loginReturn.current.work;
        if (from && state.sessions.some(s => s.id === from)) openWork(from);
        else if (session.accountId !== onboardingId) openAccounts();
      }
    }
  }, [state, page, selectedSession, pendingLogin, onboardingId]);
  const resetChanged = () => t("이전 리셋 요청이 변경되었거나 이미 확인됐습니다. 최신 내역을 확인하세요.");
  function showPendingReset(recovery: ResetRequest) {
    setConfirm(null);
    setPage('resets', { pendingAccount: recovery.id, checkAccountFirst: true, recovery });
  }
  // Leaving the screen only withholds a success message. A caller that shows its own
  // error can pass a function to tell whether it is still showing the request, or
  // nothing for an error it leaves to the app.
  async function act(command: Command, success?: string, callerHandlesError: boolean | ((error: unknown) => boolean | undefined) = false) {
    const owner = ++busyOwner.current;
    const subject = 'sessionId' in command ? command.sessionId : 'id' in command ? command.id
      : command.type === 'session.switch.execute' ? switchTarget?.sessionId : command.type === 'session.switch.retry' ? command.sessionIds[0] : undefined;
    const operation = subject ? `${command.type}:${subject}` : command.type;
    const account = page === 'resets' && (command.type === 'reset.use' || command.type === 'account.refresh')
      ? state?.accounts.find(a => a.id === command.id) : undefined;
    const credit = account && state && (account.pendingRedemption || command.type === 'reset.use')
      ? { id: account.id, label: accountLabel(account, state.accounts) } : undefined;
    if (command.type === 'account.login' || command.type === 'session.restart' && state?.sessions.some(session => session.id === command.id && session.kind === 'login')) loginRequestOwner.current = owner;
    const startsSession = command.type === 'account.login' || command.type === 'session.start';
    const loginTrigger = command.type === 'account.login' ? document.activeElement : null;
    if (startsSession) launchRequestOwner.current = owner;
    const navigationOwner = navigationRevision.current, foreground = foregroundRevision.current;
    const launchOwner = launchInstance.current, detailOwner = detailInstance.current, addOwner = addInstance.current, stateEpoch = stateEvents.current;
    const ownsDialog = () => foreground === foregroundRevision.current && navigationOwner === navigationRevision.current && (!startsSession || launchRequestOwner.current === owner) && launchOwner === launchInstance.current && detailOwner === detailInstance.current && addOwner === addInstance.current;
    if (command.type === 'accounts.refresh') {
      refreshOwner.current = owner;
      setReview(undefined);
    }
    if (terminalSetup && (command.type === 'terminal.install' || command.type === 'terminal.uninstall' ||
        command.type === 'terminal.native' || command.type === 'terminal.nativeQuit' || command.type === 'terminal.recovery.inspect'))
      setTerminalOwner(owner);
    setRequests(previous => new Map(previous).set(owner, command));
    // Starting other work clears the failure on show, but not one from a screen the user had left.
    setToasts(previous => previous.filter((notice, index) =>
      lasting(notice) && notice.operation !== operation && (notice.keep || index < previous.length - 1)));
    const failed = (message: string, extra?: Partial<Toast>) => {
      const { accounts = [], sessions = [] } = latest.current ?? {};
      const target = accounts.find(a => a.id === subject), work = sessions.find(s => s.id === subject);
      const about = () => [operationName(command), !credit && (target ? accountLabel(target, accounts) : work && sessionDisplayName(work))].filter(Boolean).join(' · ');
      setToast({ credit, operation, about, message, accountId: target?.id ?? work?.accountId, error: true, keep: !!callerHandlesError || !ownsDialog(), ...extra });
    };
    try {
      const base = latest.current;
      const provider = command.type === 'account.login' ? base?.accounts.find(account => account.id === command.id)?.provider : undefined;
      const fromWork = page === 'sessions' && base?.sessions.find(session => session.id === selectedSession && session.kind === 'work');
      // One sign-in per service can run. Return to it instead of asking for another.
      const running = provider && base?.sessions.find(session => session.provider === provider && loginInProgress(session));
      const reply = running || await window.relay.invoke(command, base?.sessionCache?.id);
      const result = reply && typeof reply === 'object' && 'sessionCache' in reply ? completeSnapshot(base, reply as Snapshot) : reply;
      if (reply && result === null) throw new Error(t("작업 목록을 다시 확인하세요."));
      const replyOwnsDialog = ownsDialog() && (!loginTrigger || document.activeElement === loginTrigger || document.activeElement === document.body);
      if ((command.type === 'snapshot' || command.type === 'settings.update' || command.type === 'appearance.update' || command.type.startsWith('reset.')) && stateEpoch === stateEvents.current && result && typeof result === 'object' && 'accounts' in result) setState(result as Snapshot);
      if (command.type === 'cliSettings.resolve' && ownsDialog()) pauseLaunch(false);
      if (command.type === 'account.remove' || command.type === 'session.start') setOnboardingId(current => current === command.id ? null : current);
      if (running && running.accountId !== subject) setToast({ message: t("진행 중인 로그인을 먼저 완료하거나 종료해 주세요."), info: true });
      if (startsSession && replyOwnsDialog) { openWork((result as ManagedSession).id); if (command.type === 'session.start') focusTerminal((result as ManagedSession).id); if (detailOwner === detailInstance.current) setDetailId(null); if (launchOwner === launchInstance.current) setLaunch(null); setPast(null); }
      if (command.type === 'account.login' || (command.type === 'session.restart' && (result as ManagedSession).kind === 'login')) { const session = result as ManagedSession; if (command.type === 'account.login') loginReturn.current = fromWork ? { login: session.id, work: fromWork.id } : null; if (loginRequestOwner.current === owner && replyOwnsDialog) setPendingLogin({ id: session.id, startedAt: session.startedAt, dialog: { navigation: navigationRevision.current, launch: launchInstance.current, detail: detailInstance.current, add: addInstance.current, foreground } }); }
      if (command.type === 'reset.use' && result && ownsDialog()) {
        const after = (result as Snapshot).accounts.find(account => account.id === command.id);
        setToast({ credit, message: !after || resetCredits(after).serverCount === null ? t("리셋권 사용은 확인됐지만 남은 리셋권 수를 확인하지 못했습니다.") : t("리셋권 사용을 확인했습니다.") });
      } else if (command.type === 'account.refresh' && page === 'resets' && result) {
        const after = (result as Snapshot).accounts.find(account => account.id === command.id);
        const failure = after && resetCheckFailure(after);
        if (failure) failed(failure, { checked: after.pendingRedemption });
        else if (after && ownsDialog()) {
          if (detailId || after.pendingRedemption) setToast({ credit, message: visibleUsageWindows(after).length
            ? t("계정과 사용량을 조회했습니다. 리셋 요청은 보내지 않았습니다.")
            : t("계정을 조회했지만 현재 사용량은 확인하지 못했습니다. 리셋 요청은 보내지 않았습니다.") });
          else setToast({ credit, message: resetCredits(after).serverCount === null
            ? t("계정을 조회했지만 서버 리셋권 수는 확인하지 못했습니다. 리셋 요청은 보내지 않았습니다.")
            : t("서버 리셋권 수를 확인했습니다. 리셋 요청은 보내지 않았습니다.") });
        }
      } else if (command.type === 'schedule.run' && result) {
        const schedule = (result as Snapshot).accounts.find(a => a.id === command.id)?.schedule;
        if (schedule?.state === 'uncertain' && schedule.error) failed(schedule.error, { unconfirmed: true, start: true });
        else if (!schedule || schedule.state === 'uncertain' || schedule.state === 'error') {
          failed(t("자동 개시가 중단됐습니다. 다시 보내기 전에 이전 결과를 확인하세요."));
        } else {
          const { accounts } = result as Snapshot, target = accounts.find(a => a.id === command.id);
          setToast({ used: true, message: t("개시 결과를 확인했습니다."), keep: !ownsDialog(), about: target && (() => accountLabel(target, accounts)) });
        }
      } else if (command.type === 'record.rebuild') {
        const { unconfirmed } = result as RebuildReport;
        if (unconfirmed.length) failed(t("파일을 다시 만들었지만 폴더를 확인하지 못한 계정이 있습니다: {0}. 계정 상세에서 확인하세요.", [unconfirmed.join(', ')]));
        else if (ownsDialog()) setToast({ message: t("손상된 파일을 보관하고 다시 만들었습니다.") });
      } else if (command.type === 'accounts.refresh' && result && refreshOwner.current === owner) {
        const report = result as RefreshReport;
        const review = refreshReview(report, base?.accounts ?? []);
        if (review) setReview(review);
        else if (ownsDialog()) {
          if (report.results.length) setToast({ message: t("계정 {0}개를 새로고침했습니다.", [report.results.length]) });
          else setToast({ message: t("새로고침한 계정이 없습니다."), error: true });
        }
      } else if ((command.type === 'session.switch.execute' || command.type === 'session.switch.retry' || command.type === 'session.switch.recover') && typeof callerHandlesError === 'function' && !callerHandlesError(undefined)) {
        const { accounts = [], sessions = [] } = latest.current ?? {};
        let operation = result as SwitchOperation | null;
        // Other work of the same switch can still wait while the work that the user continued is done.
        const entry = command.type !== 'session.switch.execute' && operation?.entries.find(entry => entry.sessionId === subject);
        if (operation && entry && ['completed', 'source-restored'].includes(entry.phase)) operation = { ...operation, status: 'complete', entries: [entry] };
        const targetId = operation?.targetId, target = accounts.find(a => a.id === targetId), work = sessions.find(s => s.id === subject);
        if (operation && operation.status !== 'complete') failed(t("계정 전환이 끝나지 않았습니다. 작업 전환 기록에서 이어갈 계정을 고르세요."));
        else setToast({ about: work && (() => sessionDisplayName(work)), message: operation ? switchTitle(operation, target ? accountLabel(target, accounts) : t("제거된 계정")) : t("전환을 취소했습니다.") });
      } else if (success && ownsDialog()) setToast({ message: success,
        undo: command.type === 'reset.mark' && !command.undo ? () => fire({ ...command, undo: true }, t("사용 완료 표시를 되돌렸습니다."))
          : command.type === 'terminal.native' && base ? reapplyTerminalAccounts(base) : undefined });
      return result;
    } catch (error) {
      let readback: Snapshot | undefined;
      // A failed file export changes no app state. Keep recovery for connection
      // conflicts, unavailable storage and failures without a known code.
      if (command.type !== 'analytics.export' || (error as { code?: string })?.code !== 'failed') {
        try {
          const epoch = stateEvents.current;
          const recoveryBase = latest.current;
          const recoveryReply = await window.relay.invoke({ type: 'snapshot' }, recoveryBase?.sessionCache?.id);
          readback = completeSnapshot(recoveryBase, recoveryReply) ?? await window.relay.invoke({ type: 'snapshot' });
          if (epoch === stateEvents.current) setState(readback);
        } catch { /* Keep the last readback if the host is unavailable. */ }
      }
      const shown = typeof callerHandlesError === 'function' ? callerHandlesError(error) : ownsDialog() ? callerHandlesError : inspects(command);
      if (!shown) {
        const message = (error as Error).message.replace(/^Error invoking remote method '[^']+': Error: /, '');
        const code = (error as { code?: string }).code;
        // A bridged Error may retain only its localized message.
        const uncertain = command.type === 'reset.use' && (code ? code === 'uncertain' : displayMessage(message) === t(unconfirmedResetMessage));
        const started = command.type === 'schedule.run' ? (readback ?? latest.current)?.accounts.find(a => a.id === command.id)?.schedule : undefined;
        // A refused repeat keeps the earlier result and its error, but has a reason of its own.
        const start = started?.state === 'uncertain' && !!started.error && displayMessage(started.error) === displayMessage(message);
        let recover: ResetRequest | undefined;
        if (credit && command.type === 'reset.use' && ownsDialog()) {
          const current = latest.current?.accounts.find(a => a.id === command.id);
          const pending = current?.pendingRedemption;
          // A newer state event can supersede a snapshot while retaining the same credit ID.
          const requestKey = command.expectedKey ?? readback?.accounts.find(a => a.id === command.id)?.pendingRedemption?.idempotencyKey;
          if (uncertain && pending && pending.creditId === command.creditId &&
              (!requestKey || pending.idempotencyKey === requestKey)) {
            recover = command.expectedKey ? command : {
              type: 'reset.use', id: command.id, creditId: pending.creditId, expectedKey: pending.idempotencyKey,
            };
            if (!command.expectedKey) showPendingReset(recover);
          } else if (uncertain && (readback || pending || requestKey || !current)) {
            setToast({ message: resetChanged(), info: true });
            throw error;
          }
        }
        failed(message, { recover, unconfirmed: uncertain || start, start, ...(shown === undefined && { keep: !ownsDialog() }) });
      }
      throw error;
    }
    finally { setRequests(previous => { const next = new Map(previous); next.delete(owner); return next; }); }
  }
  /** Another start replaced the result the user confirmed. The account shows the new one, and this confirmation cannot be sent twice. */
  function startedAgain(command: Command) {
    if (command.type !== 'schedule.run' || !command.expected) return false;
    const schedule = latest.current?.accounts.find(a => a.id === command.id)?.schedule;
    return !!schedule && !scheduleMatches(schedule, command.expected);
  }
  function isCurrentConfirmation(current: Confirmation) {
    const { command } = current;
    if (command.type !== 'reset.use' && command.type !== 'account.remove') return true;
    const snapshot = latest.current;
    const account = snapshot?.accounts.find(a => a.id === command.id);
    return command.type === 'reset.use' ? canConfirmReset(account, command)
      : !!snapshot && !!account && !account.pendingRedemption && current.removalScope === accountRemovalScope(snapshot, command.id);
  }
  function dismissOutdated(current: Confirmation) {
    setConfirm(value => value === current ? null : value);
    if (current.command.type === 'reset.use') {
      setToast({ message: recover === current.command ? resetChanged() : t("리셋권 상태가 바뀌어 요청을 보내지 않았습니다. 최신 내역을 확인하세요."), info: true });
    } else if (current.command.type === 'account.remove') {
      setToast({ message: t("계정이나 함께 지워질 기록이 바뀌어 제거하지 않았습니다. 계정 상세에서 다시 확인하세요."), info: true });
    }
  }
  const reconcileResetTimers = (clock: number) => {
    if (confirm && confirming.current !== confirm && !isCurrentConfirmation(confirm)) dismissOutdated(confirm);
    else if (recover && !sameResetRequest(state?.accounts.find(a => a.id === recover.id), recover, clock)) {
      setToast({ message: resetChanged(), info: true });
    }
  };
  useLayoutEffect(() => { reconcileResetTimers(Date.now()); }, [state, confirm, recover]);
  // The control that opened a removed account goes away with it, on every page and only after the dialog has closed.
  const removing = useRef<string | undefined>(undefined);
  const holdRemoval = useActionFocus(!!confirm || !!state?.accounts.some(a => a.id === removing.current), () => document.querySelector<HTMLElement>('.page-heading h1'));
  async function runConfirmation(current: Confirmation) {
    if (confirming.current) return;
    if (!isCurrentConfirmation(current)) { dismissOutdated(current); return; }
    if (current.command.type === 'account.remove') { removing.current = current.command.id; holdRemoval(); }
    confirming.current = current; setSubmitting(true); current.onPending?.(true);
    const close = () => setConfirm(value => value === current ? null : value);
    try {
      await act(current.command);
      current.onSuccess?.(); close();
    } catch {
      removing.current = undefined;
      // Only retry an unresolved redemption in-place if its original key is still current.
      const { command } = current;
      if (!isCurrentConfirmation(current) || command.type === 'reset.use' && !command.expectedKey || startedAgain(command)) close();
    } finally { confirming.current = null; setSubmitting(false); current.onPending?.(false); }
  }
  const fire = useCallback((command: Command, success?: string) => { void runPanelCommand(command, success).catch(() => {}); }, [runPanelCommand]);
  const connected = state?.cliSeparation.status === 'connected';
  // A failed request says why, and the next start of the app tries again.
  useEffect(() => { if (connected) void movePausedStarts(state.accounts, act).catch(() => {}); }, [connected]);
  const openedWorkspace = visitedPages.current.has('sessions');
  const { activeSessions, usageWork, currentRows } = useMemo(() => {
    const sessions = state?.sessions ?? [];
    const activeSessions: ManagedSession[] = [], usageWork: ManagedSession[] = [];
    let currentRows: ManagedSession[] | undefined;
    for (let index = 0; index < sessions.length; index++) {
      const session = sessions[index];
      if (openedWorkspace && session.archivedAt) currentRows ??= sessions.slice(0, index);
      else currentRows?.push(session);
      if (session.kind !== 'work' || session.state === 'stopped' || session.state === 'error') continue;
      if (session.archivedAt == null) activeSessions.push(session);
      if (session.state !== 'switching') usageWork.push(session);
    }
    return { activeSessions, usageWork, currentRows };
  }, [state?.sessions, openedWorkspace]);
  const sessionOptions = useMemo(() => page === 'sessions' && state?.cliSeparation.status === 'connected'
    ? dashboardAvailability(state.accounts, state.cli, state.active) : undefined,
    [page, state?.cliSeparation.status, state?.accounts, state?.cli, state?.active]);
  const accounts = useMemo(() => {
    if (page !== 'accounts' || !state) return [];
    if (filter === 'all' && !deferredQuery) return state.accounts;
    const matches = accountSearch(deferredQuery);
    return state.accounts.filter(a => (filter === 'all' || a.provider === filter) && matches(a));
  }, [page, state?.accounts, filter, deferredQuery]);
  // A search without results takes the list away. Clearing the search starts it again from the top.
  if (page === 'accounts' && !accounts.length) accountsPlace.current = null;
  const openWork = useCallback((id: string) => { setSelectedSession(id); setPage('sessions', 'active-session'); }, [setSelectedSession, setPage]);
  /** Selects the accounts again that new CLIs used before the terminal integration was turned off. */
  const reapplyTerminalAccounts = ({ accounts, active, terminalIntegration }: Snapshot) => {
    const applied = accounts.filter(account => terminalAccountSelection(account, active, terminalIntegration) === 'selected');
    if (!applied.length) return;
    return () => void (async () => {
      try {
        for (const [index, { id }] of applied.entries())
          await runPanelCommand({ type: 'terminal.select', id }, index === applied.length - 1 ? t("터미널 연동을 다시 켰습니다. 새로 실행하는 CLI부터 적용됩니다.") : undefined);
      } catch { /* The notice for the failed command says what happened. */ }
    })();
  };
  const archivedWork = useCallback((ids: string[]) => {
    const undo = async () => {
      try {
        for (let offset = 0; offset < ids.length; offset += 10_000)
          await runPanelCommand({ type: 'session.restoreMany', ids: ids.slice(offset, offset + 10_000) }, t("작업 {0}개를 보관 해제했습니다.", [ids.length]));
      } catch { /* The notice for the failed command says what happened. */ }
    };
    setToast({ message: t("종료된 작업 {0}개를 보관했습니다.", [ids.length]), undo: () => void undo() });
  }, [setToast, runPanelCommand]);
  const switchRequest = useRef(0);
  const switchFromRecords = useCallback((...args: Parameters<typeof runPanelCommand>) => { switchRequest.current = navigationRevision.current; return runPanelCommand(...args); }, [runPanelCommand]);
  const openSwitched = useCallback((id: string, message: string, trigger: Element | null) => {
    // Another screen or terminal can have the keyboard by now.
    if (switchRequest.current !== navigationRevision.current || document.activeElement !== document.body && document.activeElement !== trigger) return false;
    openWork(id); focusTerminal(id); setToast({ message });
  }, [openWork, setToast]);
  const loginAccount = useCallback((a: Account) => fire({ type: a.owned ? 'account.login' : 'account.refresh', id: a.id }), [fire]);
  const launchAccount = useCallback((a: Account) => setLaunch(a.id), [setLaunch]);
  const resumeWork = useCallback((id: string) => {
    openWork(id); focusTerminal(id);
    const current = latest.current, work = current?.sessions.find(session => session.id === id);
    if (!current || !work || !ended(work) || resumeBlock(work, current, Date.now())) return;
    const opened = navigationRevision.current;
    // The work that was opened shows its own error above the terminal.
    const reported = (error: unknown) => opened === navigationRevision.current &&
      displayMessage(latest.current?.sessions.find(session => session.id === id)?.error) === displayMessage((error as Error).message) || undefined;
    void runPanelCommand({ type: 'session.restart', id }, undefined, reported).catch(() => {});
  }, [openWork, runPanelCommand]);
  const refreshAccount = useCallback((id: string) => runPanelCommand({ type: 'account.refresh', id }).then(result => result as Snapshot, () => undefined), [runPanelCommand]);
  const toggleSchedule = useCallback((a: Account) => {
    const command: Command = { type: 'schedule.update', id: a.id, enabled: !a.schedule.enabled, expected: scheduleExpectation(a.schedule) };
    if (a.schedule.state === 'uncertain' && !a.schedule.enabled) setConfirm({ title: t("자동 개시를 다시 켤까요?"), message: t("이전 메시지가 전송됐을 수 있습니다. 사용량에서 새 구간이 시작됐는지 확인한 뒤 다시 켜세요."), command: { ...command, acknowledgeUncertain: true } });
    else if (!a.schedule.enabled && latest.current && firstSchedule(latest.current)) setConfirm({ title: t("자동 개시를 켤까요?"), message: scheduleUse(a), command });
    else fire(command);
  }, [fire]);
  const selectDefaultRef = useRef<(a: Account) => void>(() => {});
  const selectLocalDefault = useCallback((a: Account) => selectDefaultRef.current(a), []);
  const firstSessionAccount = sessionOptions?.first?.id;
  const { startSession, busySession } = useWorkspaceActions(firstSessionAccount, setLaunch, inFlight);
  const shortcutHandlers = useRef({ newSession: () => {}, refreshAll: () => {} });
  shortcutHandlers.current = {
    newSession: () => {
      if (!state || state.cliSeparation.status !== 'connected' || !state.accounts.length) return;
      const ready = dashboardAvailability(state.accounts, state.cli, state.active).first;
      setLaunch((ready ?? state.accounts[0]).id, undefined, true);
    },
    refreshAll: () => {
      if (!state || state.cliSeparation.status !== 'connected' || !state.accounts.length || state.refreshProgress || busyFor('accounts')) return;
      fire(refreshAccounts());
    },
  };
  const onNewSession = useCallback(() => shortcutHandlers.current.newSession(), []);
  const onRefreshAll = useCallback(() => shortcutHandlers.current.refreshAll(), []);
  const dismissOverlays = () => {
    document.querySelector<HTMLElement>('[popover="auto"]:popover-open')?.hidePopover();
    setHelp(null);
    setJump(false);
    setPast(null);
    setShowReview(false);
    setDetailId(null);
    if (!launch?.paused) setLaunch(null);
    setTerminalSetup(false);
    setSwitchTarget(null);
    setResetPicker(null);
    setConfirm(null);
    if (addCurrent.current) closeAdd(addCurrent.current.instanceId);
  };
  const canInterrupt = () => !!latest.current && !submitting && !confirming.current && !storage && !sessionModalOpen
    && !document.querySelector('dialog[open][data-pending], dialog[open][data-dirty], dialog[open] [aria-busy="true"]');
  menuEventsRef.current = {
    openSettings: () => { if (!canInterrupt()) return; dismissOverlays(); setPage('settings'); },
    openQuickJump: () => { if (!canInterrupt()) return; dismissOverlays(); setJump(true); },
    newSession: () => { if (!canInterrupt()) return; dismissOverlays(); onNewSession(); },
    openHelp: () => { if (!canInterrupt()) return; dismissOverlays(); setHelp({}); },
    refreshAll: () => onRefreshAll(),
    openSession: id => {
      if (latest.current && !latest.current.sessions.some(session => session.id === id)) {
        setToast({ message: t("목록에서 제거한 작업의 알림입니다."), info: true });
        return;
      }
      if (!canInterrupt()) return;
      dismissOverlays(); openWork(id);
    },
    openAccount: id => {
      if (latest.current && !latest.current.accounts.some(account => account.id === id)) {
        setToast({ message: t("제거한 계정의 알림입니다. 다시 쓰려면 ‘계정 추가’를 누르세요."), info: true });
        return;
      }
      if (!canInterrupt()) return;
      dismissOverlays(); setDetailId(id, true);
    },
    // Only a click on a notification sends these two.
    showAccounts: () => { if (!canInterrupt()) return; dismissOverlays(); setClockBump(n => n + 1); openAccounts(); },
    showExpiringCredits: () => { if (!canInterrupt()) return; dismissOverlays(); setClockBump(n => n + 1); setPage('resets', 'expiring'); },
    openTerminalIntegration: () => { if (!canInterrupt()) return; dismissOverlays(); setTerminalSetup(true); },
  };
  const deferUpdate = useCallback(() => {
    const version = latest.current?.updates.version ?? null;
    setDeferredUpdate(version);
    setPage('overview');
  }, [setPage]);
  const appearanceState = useMemo(() => state ? { appearance: state.appearance, settings: state.settings } : null, [state?.appearance, state?.settings]);
  const conflictState = useMemo(() => ({ accounts: state?.accounts ?? [], open: (id: string) => setDetailId(id, 'workspace'),
    openSettings: () => { pauseLaunch(true); closeSwitch(); hideReopening(); setDetailId(null); dismissToast(); setPage('settings', 'common'); },
    openPast: (preferred?: string) => { pauseLaunch(true); closeSwitch(); hideReopening(); setDetailId(null); dismissToast(); setPast({ preferred }); } }), [state?.accounts, setDetailId, setPage, dismissToast]);
  const cliSettingsState = useMemo(() => state ? { accounts: state.accounts } : null, [state?.accounts]);
  const generalSettingsState = useMemo(() => state ? {
    accounts: state.accounts, cli: state.cli, cliSeparation: state.cliSeparation, dataDirectory: state.dataDirectory,
    home: state.home, settings: state.settings, settingsApplication: state.settingsApplication, skillLinks: state.skillLinks, terminalIntegration: state.terminalIntegration,
  } : null, [state?.accounts, state?.cli, state?.cliSeparation, state?.dataDirectory, state?.home, state?.settings, state?.settingsApplication, state?.skillLinks, state?.terminalIntegration]);
  if (!window.relay) return <div className="desktop-required"><Icon name="terminal"/><h1>SwapDesk</h1><p>{t("계정에 연결하려면 데스크톱 앱으로 실행해 주세요.")}</p><code>npm run dev</code></div>;
  if (!state) return <div className="desktop-required"><span className="brand-mark"><Icon name="link"/></span><h1>SwapDesk</h1><p>{t("작업 환경을 불러오는 중입니다.")}</p>{toast && <><p role="alert">{displayMessage(toast.message)}</p><Button onClick={() => fire({ type: 'snapshot' })}>{t("다시 불러오기")}</Button></>}</div>;
  const managedUnavailable = state.cliSeparation.status !== 'connected';
  const retainSettings = !managedUnavailable || state.cliSeparation.status === 'unavailable';
  const progress = state.refreshProgress;
  const refreshLabel = progress && t("계정 새로고침 · {0}/{1}개 처리", [progress.processed, progress.total]);
  const remoteView = !managedUnavailable && state.devices.enabled && allDevices;
  const managedReason = managedUnavailable ? displayMessage(managedWorkReason(state.cliSeparation.status)) : undefined;
  const sessionStartReason = sessionOptions?.startReason ? displayMessage(sessionOptions.startReason) : managedReason;
  const detail = detailId === null ? undefined : state.accounts.find(a => a.id === detailId);
  const confirmedReset = confirm?.command.type === 'reset.use' ? confirm.command : undefined;
  const resetAccount = confirmedReset && state.accounts.find(a => a.id === confirmedReset.id);
  const irreversible = confirmedReset && t("사용한 리셋권은 되돌릴 수 없습니다.");
  const reviewRemoval = async () => {
    if (!detail || detail.pendingRedemption) return;
    const owner = detailInstance.current;
    try {
      const [approval, webProfile] = await Promise.all([
        prepareAccountRemoval(state, detail.id),
        window.relay.invoke({ type: 'account.webProfile', id: detail.id }),
      ]);
      if (owner !== detailInstance.current) return;
      setDetailId(null);
      setConfirm({ title: t("계정을 목록에서 제거할까요?"),
        message: t("함께 지워지는 앱 기록은 되살릴 수 없습니다."), ...approval, webProfile });
    } catch {
      if (owner === detailInstance.current) setToast({ message: t("제거할 기록을 확인하지 못했습니다. 계정 상세를 다시 여세요."), error: true });
    }
  };
  const copyReason = detail ? managedReason || (!state.cli[detail.provider].available
    ? displayMessage(state.cli[detail.provider].reason) || t("CLI 실행 파일을 찾지 못했습니다.")
    : detail.auth !== 'connected' ? t("로그인 연결이 필요합니다.")
    : !detail.subscription ? t("지원하는 구독 계정인지 확인하지 못했습니다. 사용량을 다시 확인하거나 로그인 연결을 확인하세요.") : undefined) : undefined;
  const showOnboarding = onboardingId && !managedUnavailable && (page === 'accounts' || page === 'overview' || guidedSession);
  // Recent projects outlive deleted sessions, so either one means that work has started.
  const beforeFirstWork = !state.recentProjects?.length && !state.sessions.some(s => s.kind === 'work');
  // Someone who already works needs only the next step of a new account.
  const fullGuide = beforeFirstWork || openGuide === onboardingId;
  const openOnboarding = () => {
    const { first, blocked } = dashboardAvailability(state.accounts, state.cli, state.active);
    setOnboardingId((first ?? blocked?.account ?? state.accounts[0]).id);
    setPage(page, 'onboarding');
  };
  const terminalScreenReaderMode = state.settings.terminalScreenReaderMode === 'on' || state.settings.terminalScreenReaderMode === 'auto' && state.terminalAccessibilitySupported;
  const title = navTitle(navigation.find(n => n.id === page)!);
  const descriptions: Record<Exclude<Page, 'sessions'>, string> = { overview: t("모든 계정, 하나의 작업 공간."), accounts: t("로그인은 따로, 관리는 한곳에서."), usage: t("기기와 프로젝트별 사용량, 비용, 대화 이력."), automation: t("다음 사용 구간을 미리 준비하세요."), resets: t("사용 한도를 리셋 시각보다 먼저 리셋하는 이용권입니다. Codex가 준 리셋권은 여기서 쓰고, 그 밖의 리셋권은 메모로 적어 둡니다."), activity: t("계정과 작업의 최근 변화를 확인하세요."), settings: t("나에게 맞는 로컬 작업 환경.") };
  selectDefaultRef.current = (a: Account) => {
    if (managedUnavailable) { setTerminalSetup(true); return; }
    const request = ++foregroundRevision.current, navigation = navigationRevision.current, epoch = stateEvents.current;
    const detail = detailInstance.current, launch = launchInstance.current, registration = addInstance.current;
    const current = () => request === foregroundRevision.current && navigation === navigationRevision.current &&
      detail === detailInstance.current && launch === launchInstance.current && registration === addInstance.current;
    const outcome = ({ active, terminalIntegration: status }: Snapshot) => {
      if (active[a.provider] !== a.id) return 'unselected';
      if (status.checking) return 'saved';
      if (!status.installed && !status.registered && !status.recoveryRequired && !status.error) return 'install';
      return terminalAccountSelection(a, active, status);
    };
    void act({ type: 'terminal.select', id: a.id }).then(async result => {
      const reply = result as Snapshot;
      const observed = epoch !== stateEvents.current ? latest.current : null;
      let snapshot = observed ?? reply;
      // Events can describe either side of the selection. Resolve a disagreement before opening setup.
      if (observed && outcome(observed) !== outcome(reply)) {
        const before = stateEvents.current;
        const readback = await act({ type: 'snapshot' }) as Snapshot;
        snapshot = before !== stateEvents.current && latest.current ? latest.current : readback;
      }
      const choice = snapshot.accounts.find(account => account.id === a.id && account.provider === a.provider && account.createdAt === a.createdAt);
      const label = choice ? accountLabel(choice, snapshot.accounts) : a.name;
      const status = choice ? outcome(snapshot) : 'unselected';
      if (!current() && status !== 'inactive') return;
      if (status === 'saved') {
        setToast({ message: label + ' · ' + t("계정 선택을 저장했습니다. 터미널 연동에서 적용 상태를 확인하세요.") });
      } else if (status === 'install') {
        setToast({ message: t("{0} · 계정 선택을 저장했습니다. 적용하려면 터미널 연동을 켜세요.", [label]) });
        setTerminalSetup('selection');
      } else if (status === 'selected') {
        setToast({ message: t("{0} · 계정 선택을 저장했습니다. 이미 열린 셸은 설정 명령을 붙여넣거나 새 터미널을 여세요.", [label]) });
      } else setToast({ message: t("{0} · 계정 선택이 적용되지 않았습니다. 터미널 연동 상태를 확인하세요.", [label]), error: true });
    }).catch(() => {});
  };
  const notice = toast && !(jump || help || storage || add || detail || terminalSetup || launch && !launch.paused || resetPicker || confirm || switchTarget || showReview || reopening.shown || sessionModalOpen) &&
    <div ref={reserveToast} className={`toast ${noticeTone(toast)}`} role={toast.error ? 'alert' : 'status'}
      onMouseEnter={() => setToastPaused(true)}
      onMouseLeave={event => { if (!event.currentTarget.contains(document.activeElement)) setToastPaused(false); }}
      onFocus={() => setToastPaused(true)}
      onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setToastPaused(false); }}>
      <NoticeIcon notice={toast}/>
      <span>{[toast.credit?.label, toast.about?.()].map(label => label && <strong key={label}>{displayEmails(label)} · </strong>)}<span>{displayMessage(toast.message)}{toast.start && <> {t(unconfirmedStartStep)}</>}</span></span>
      {toast.start && toast.accountId && <Button type="button" small onClick={() => { const id = toast.accountId!; dismissToast(); setDetailId(id, 'schedule'); }}>{t("계정 확인")}</Button>}
      {toast.error && <ConflictAction message={toast.message} accountId={toast.accountId}/>}
      {toast.undo && <button type="button" className="button small" onClick={toast.undo}>{t("되돌리기")}</button>}
      <button className="icon-button" aria-label={t("알림 닫기")} title={t("알림 닫기")} onClick={dismissToast}><Icon name="close"/></button>
    </div>;
  const creditNotice = page === 'resets' && toast?.credit && notice
    ? { accountId: toast.credit.id, message: toast.message, error: toast.error, recover: !!recover, fallback: notice } : undefined;
  const hasToast = Boolean((!creditNotice && notice) || (storage && !storageView));
  const zeroAccountOverview = page === 'overview' && !state.accounts.length;
  const showNativeReturn = state.terminalIntegration.installed && state.terminalIntegration.routing !== 'native';
  const storageErrorText = state.storageError ? displayMessage(state.storageError) : undefined;
  const storageHasGuidance = !!storageErrorText && (/보존|다시 시작|preserve|restart|保留|重启/i.test(state.storageError ?? '') || /보존|다시 시작|preserve|restart|保留|重启/i.test(storageErrorText));
  const removal = confirm?.command.type === 'account.remove' ? confirm.command : undefined;
  const confirmedAccount = resetAccount ?? (removal && state.accounts.find(a => a.id === removal.id));
  const removalWork = removal ? state.sessions.filter(session => session.accountId === removal.id) : [];
  const destructiveConfirm = !!confirm && ['account.remove', 'reset.remove', 'reset.use'].includes(confirm.command.type);
  const clockActive = Boolean(windowVisible && state.accounts.length && (['overview', 'accounts', 'sessions', 'automation', 'resets'].includes(page) || detailId || launch || guidedSession || confirm || recover));
  return <ConflictContext.Provider value={conflictState}><OperationNoticeContext.Provider value={toast}><OperationNoticeDismissContext.Provider value={dismissToast}><ClockProvider accounts={state.accounts} active={clockActive} snapshotNow={snapshotNow}>{(confirm || recover) && <ResetClockGuard onTick={reconcileResetTimers}/>}<div className={hasToast ? 'app-shell has-toast' : 'app-shell'} data-reduced-motion={state.appearance.reduceMotion || undefined}>
    <Navigation page={page} navigate={setPage} jump={openJump} accounts={state.accounts.length} running={activeSessions.length} waiting={activeSessions.filter(session => awaitsResponse(session, state.waitingSessions)).length} version={state.appVersion} onNewSession={onNewSession} onRefreshAll={onRefreshAll}/>
    <main className="main">
      <div className="topbar">
        <button className="quick-trigger" onClick={openJump} onPointerEnter={() => void LazyQuickJump.preload().catch(() => {})} onFocus={() => void LazyQuickJump.preload().catch(() => {})} aria-keyshortcuts="Meta+k" aria-label={t("빠른 이동")} title={`${t("메뉴, 계정, 작업 검색")} (⌘K)`}>
          <Icon name="search"/><span>{t("빠른 이동")}</span><kbd aria-hidden="true">⌘K</kbd>
        </button>
        <div className="topbar-right">{state.updates.enabled && ['available', 'ready'].includes(state.updates.status) && state.updates.version !== deferredUpdate && <Button small icon="download" className="topbar-update" onClick={() => setPage('settings', 'updates')}>{t(state.updates.status === 'ready' ? '업데이트 준비됨' : '새 업데이트')}</Button>}{showNativeReturn && <Button small disabled={nativePending} title={t("새로 실행하는 CLI가 원래 CLI 계정을 사용합니다. 실행 중인 CLI는 바뀌지 않습니다.")} onClick={() => fire({ type: 'terminal.native' }, t("터미널 연동을 껐습니다. 새로 실행하는 CLI는 원래 CLI 계정을 사용합니다."))}>{t("터미널 연동 끄기")}</Button>}{beforeFirstWork && !showOnboarding && !managedUnavailable && state.accounts.length > 0 && ['overview', 'accounts'].includes(page) && <Button small icon="info" onClick={openOnboarding}>{t("시작 안내")}</Button>}<Button small icon="help" onPointerEnter={() => void LazyHelpCenter.preload().catch(() => {})} onFocus={() => void LazyHelpCenter.preload().catch(() => {})} onClick={() => setHelp({})}>{t("도움말")}</Button><Notifications state={state} busy={!!busy} act={act} details={setDetailId}/></div></div><div data-page={page} className={`page ${page === 'usage' ? 'usage-page' : page === 'overview' && (state.accounts.length || remoteView) ? 'dashboard-page' : ''}`}><header className="page-heading"><div><h1 tabIndex={-1}>{title}<span className="title-dot">.</span></h1>{page !== 'sessions' && <p>{descriptions[page]}</p>}</div><div className="heading-actions">{['overview', 'accounts'].includes(page) && <><Button icon="terminal" onPointerEnter={() => void LazyTerminalIntegration.preload().catch(() => {})} onFocus={() => void LazyTerminalIntegration.preload().catch(() => {})} onClick={() => setTerminalSetup(true)}>{t("터미널 연동")}</Button>
          {review && <RefreshBadge review={review} accounts={state.accounts} open={() => {
            if (!review.read) setReview({ ...review, read: true });
            setShowReview(true);
          }}/>}
          {!zeroAccountOverview && <>
            <Button icon="refresh" busy={!progress && busyFor('accounts')} className="refresh-accounts"
              disabled={!!progress || managedUnavailable || !state.accounts.length} aria-busy={!!progress}
              aria-label={refreshLabel} title={refreshLabel || managedReason || (!state.accounts.length ? t("계정을 먼저 추가하세요.") : `${t("새로고침")} (⇧⌘R)`)}
              onClick={() => fire(refreshAccounts())}>
              {progress ? <>{progress.processed} / {progress.total}
                <span aria-hidden className="refresh-fill" style={{ transform: `scaleX(${progress.processed / progress.total})` }}/>
              </> : t("새로고침")}
            </Button>
            <Button primary={page === 'accounts' && state.accounts.length > 0 && !showOnboarding} icon="plus" disabled={managedUnavailable} title={managedReason} onClick={() => openAdd('choose')}>{t("계정 추가")}</Button>
          </>}
          {zeroAccountOverview && <LanguageSettings compact language={language} busy={busyFor('settings')} act={runPanelCommand}/>}</>}
        {page === 'sessions' && <><span className="session-action" ref={sessionAction}/>
          {/* The work or login that is open has its own first step below. */}
          <Button primary={state.sessions.some(({ kind, archivedAt }) => kind === 'work' && archivedAt == null) && !state.sessions.some(({ id }) => id === selectedSession) && !showOnboarding} icon="plus" disabled={!sessionOptions?.first} onPointerEnter={() => void LazyLaunchSession.preload().catch(() => {})} onFocus={() => void LazyLaunchSession.preload().catch(() => {})}
            title={sessionStartReason ?? `${t("로그인한 계정에서 새 작업을 시작하세요.")} (⌘N)`} onClick={() => startSession()}>{t("새 작업")}</Button></>}
        {page === 'resets' && <Button primary={state.accounts.length > 0} icon="plus" disabled={managedUnavailable || !state.accounts.length} onPointerEnter={() => void LazyManualCreditDialog.preload().catch(() => {})} onFocus={() => void LazyManualCreditDialog.preload().catch(() => {})} title={managedReason ?? (!state.accounts.length ? t("계정을 먼저 추가하세요.") : undefined)} onClick={showResetPicker}>{t("리셋권 메모 추가")}</Button>}</div></header>
    {state.cliSeparation.status === 'detaching' && (inFlight.some(command => command.type === 'separation.apply')
      ? <section className="info-strip" role="status"><Icon name="refresh"/><p>{t("CLI 연동을 완전히 분리하고 있습니다.")}</p></section>
      : <section className="info-strip warning" role="status"><Icon name="alert"/><p><strong>{t("완전 분리가 끝나지 않았습니다.")}</strong><br/>{t("분리를 마무리하거나 다시 연결할 때까지 계정과 작업을 쓸 수 없습니다.")}{state.cliSeparation.error && <><br/>{displayMessage(state.cliSeparation.error)}</>}</p><Button aria-haspopup="dialog" onClick={() => setTerminalSetup('separation')}>{t("분리 마무리·다시 연결")}</Button></section>)}
    {state.cliSeparation.status === 'detached' && <section className="info-strip" role="status"><Icon name="check"/><p>{t("SwapDesk 연결을 분리했습니다. 앱을 다시 열어도 자동으로 연결하지 않습니다.")}</p><Button onClick={() => setTerminalSetup('separation')}>{t("다시 연결·보존 폴더 확인")}</Button></section>}
    {state.earlierData && !state.accounts.length && <section className="info-strip warning" role="status"><Icon name="alert"/><p><strong>{t("이전 앱 RelayDesk의 폴더가 있습니다.")}</strong><br/>{t("{0}의 계정과 대화는 SwapDesk에 자동으로 나타나지 않으며, SwapDesk는 이 폴더를 바꾸지 않습니다. 대화 원본이 들어 있을 수 있으니 지우지 마세요. 새로 시작하려면 이전에 쓰지 않은 이름으로 계정을 추가하세요. 이전 앱에 연결했던 계정 폴더로는 작업을 시작하지 못할 수 있습니다.", [displayPath(state.earlierData, state.home)])}</p></section>}
    {!state.terminalIntegration.checking && state.terminalIntegration.recoveryRequired && <section className="info-strip warning" role="status"><Icon name="alert"/><p><strong>{t("터미널 연동을 확인해 주세요.")}</strong><br/>{t("계정과 대화는 보존됩니다. 복구 화면에서 계속 사용할 설정을 선택하세요.")}</p><Button onClick={() => setTerminalSetup(true)}>{t("터미널 연동 복구")}</Button></section>}
    {showOnboarding && <Onboarding key={onboardingId} state={state} session={guidedSession} accountId={onboardingId} inFlight={inFlight} busy={busyFor(`account:${onboardingId}`)} act={act} launch={id => setLaunch(id)} openPast={preferred => setPast({ preferred })} close={() => setOnboardingId(null)} openSession={openWork}
      brief={!fullGuide} toggle={beforeFirstWork ? undefined : () => setOpenGuide(fullGuide ? null : onboardingId)} secondary={page === 'overview' && !beforeFirstWork}/>}
    {(storageErrorText || state.cliSeparation.status === 'unavailable') && <div className="info-strip warning" role="alert"><Icon name="alert"/>
      <div style={{ display: 'grid', gap: 'var(--dos-space-4)', flex: 1, minWidth: 0 }}>
        {storageErrorText && <p>{storageErrorText}{!storageHasGuidance && t(" 상태 파일을 보존한 뒤 앱을 종료하고 다시 시작하세요. ")}</p>}
        {state.cliSeparation.status === 'unavailable' && <p>{displayMessage(state.cliSeparation.error)} {t("상태 폴더와 shared-workspace.json 원본을 보존하세요. 폴더 위치와 접근 권한, 파일 손상 여부를 확인하고 복구한 뒤 앱을 다시 시작하세요.")}</p>}
        <div className="row-controls">
          <Button small onClick={() => fire({ type: 'storage.folder' })}>{t("상태 폴더 열기")}</Button>
          <Button small onClick={() => setConfirm({ title: t("앱을 다시 시작할까요?"), message: t("앱에서 실행한 작업이 종료됩니다. 상태 파일을 보존하고 필요한 복구를 완료한 뒤 다시 시작하세요."), command: { type: 'app.restart' } })}>{t("앱 다시 시작")}</Button>
          <Button small onClick={() => fire({ type: 'clipboard.copy', text: state.dataDirectory }, t("상태 폴더 경로를 복사했습니다. Finder의 폴더로 이동에서 여세요."))}>{t("상태 폴더 경로 복사")}</Button>
        </div>
      </div>
    </div>}
    <RecordProblems state={state} busy={busyFor('record')} confirm={setConfirm} openFolder={() => fire({ type: 'storage.folder' })}/>
    {page === 'overview' && <OverviewPage act={runPanelCommand} guide={showOnboarding && beforeFirstWork ? onboardingId : undefined} state={state} activeSessions={activeSessions} selectedSession={selectedSession}
      setLaunch={setLaunch} readyOnly={readyOnly} toggleReady={toggleReady} setReadyOnly={setReadyOnly}
      setDetailId={setDetailId} setPage={setPage} managedUnavailable={managedUnavailable} managedReason={managedReason}
      remoteView={remoteView} allDevices={allDevices} setAllDevices={setAllDevices} selectLocalDefault={selectLocalDefault}
      busyAccount={busyAccount} refreshing={refreshing} busyDevices={busyFor('devices')} toggleSchedule={toggleSchedule} loginAccount={loginAccount}
      launchAccount={launchAccount} resumeWork={resumeWork} openAdd={openAdd} fire={fire} openDevices={openDevices}
      pageVisible={windowVisible && page === 'overview'} place={dashboardPlace} reopening={reopening}/>}
    {page === 'accounts' && <><div className="filter-bar"><ServiceFilter label={t("서비스 필터")} value={filter} onChange={setFilter}/><label className="search-input"><Icon name="search"/><input ref={accountSearchInput} type="search" placeholder={t("이름 또는 이메일 검색")} aria-label={t("계정 검색")} value={query} onChange={event => setQuery(event.target.value)}/></label>{accounts.length > 1 && <label className="account-sort-control"><span>{t("정렬")}</span><select aria-label={t("계정 정렬")} aria-describedby={accountSort === 'quota' ? 'account-sort-basis' : undefined} value={accountSort} onChange={event => setAccountSort(event.target.value as AccountCardSort)}><option value="default">{t("기본순")}</option><option value="name">{t("이름순")}</option><option value="quota">{t("남은 한도 많은 순")}</option><option value="service">{t("서비스별")}</option></select></label>}</div>{accountSort === 'quota' && accounts.length > 1 && <p className="form-help" id="account-sort-basis">{t("제공된 기본 한도 중 가장 적게 남은 비율로 정렬합니다. 모델별 한도는 제외합니다.")}</p>}<ErrorBoundary inline resetKey="accounts">{accounts.length ? <AccountCards rememberSettings={rememberSettings} filters={`${accountsOpened}:${filter}:${deferredQuery}`} place={accountsPlace} sort={accountSort} accounts={accounts} state={state} onboardingId={onboardingId} managedReason={managedReason} busyAccount={busyAccount} details={setDetailId} launch={setLaunch} switchTo={openSwitch} select={selectLocalDefault} fire={fire} refresh={refreshAccount}/> : state.accounts.length ? <NoResults showAll={() => { setFilter('all'); setQuery(''); accountSearchInput.current?.focus(); }}>{t("조건에 맞는 계정이 없습니다.")}</NoResults> : <Empty icon="users" title={t("아직 추가한 계정이 없습니다.")} action={<Button primary icon="plus" disabled={managedUnavailable} title={managedReason} onClick={() => openAdd('choose')}>{t("계정 추가")}</Button>}>{t("계정 이름을 정하고 Claude Code 또는 Codex에 로그인하세요.")}</Empty>}<div className="info-strip"><Icon name="folder"/><p>{t("로그인은 계정별 폴더에 보관하고 설정과 대화는 같은 서비스의 공통 저장소를 사용합니다. 표시 이름을 바꿔도 계정 폴더 경로는 유지됩니다.")}</p></div></ErrorBoundary></>}
    {page === 'automation' && <>
      {managedUnavailable && <p role="status">{managedReason}</p>}
      <ErrorBoundary inline resetKey="automation">{state.accounts.length ? <Suspense fallback={<PageLoading/>}><LazyAutomationAccounts accounts={state.accounts} pausedStarts={state.pausedStarts} cli={state.cli} managedReason={managedReason} busyAccount={busyAccount} details={setDetailId} toggle={toggleSchedule} act={runPanelCommand} first={firstSchedule(state)}/><div className="info-strip"><Icon name="info"/><p>{t("메시지 전송 후 서버의 다음 리셋 시각을 확인합니다. 결과가 불명확하면 중복 전송 없이 멈추고 알려드립니다. 잠자기 중에는 실행되지 않습니다.")}</p></div></Suspense> : <><Empty icon="bolt" title={t("개시할 계정을 먼저 추가하세요.")} action={<Button primary icon="plus" disabled={managedUnavailable} title={managedReason} onClick={() => openAdd('choose')}>{t("계정 추가")}</Button>}>{t("켜면 리셋될 때마다 짧은 메시지를 자동으로 보내며, 보낼 때마다 구독 사용량을 씁니다. 모델과 예약은 계정마다 따로 관리합니다.")}</Empty><div className="info-strip"><Icon name="info"/><p>{t("메시지 전송 후 서버의 다음 리셋 시각을 확인합니다. 결과가 불명확하면 중복 전송 없이 멈추고 알려드립니다. 잠자기 중에는 실행되지 않습니다.")}</p></div></>}</ErrorBoundary>
    </>}
    {openedWorkspace && <RetainedPage visible={page === 'sessions'}>
      <ErrorBoundary inline resetKey={selectedSession}>
        {page === 'sessions' && !managedUnavailable && Boolean(state.switchOperations?.length) && <Suspense fallback={<ModalLoading/>}><LazySwitchPanel state={state} close={() => {}} finish={openSwitched} busy={busyFor('sessions')} act={switchFromRecords}/></Suspense>}
        <SessionWorkspace latestSnapshot={latest} openStorage={openStorage} actionSlot={sessionAction} reveal={route.target === 'active-session' ? route.revision : undefined} state={state}
          pageVisible={page === 'sessions'} guided={!!guidedSession && !managedUnavailable} currentRows={currentRows} busy={busyFor('app')} busySession={busySession}
          selectedSession={selectedSession} select={setSelectedSession} act={runPanelCommand} screenReaderMode={terminalScreenReaderMode}
          details={setDetailId} startReason={sessionStartReason} launch={startSession} openPast={openPast} addAccount={addAccount} openAccounts={openAccounts} openCliSettings={openCliSettings} switchWork={switchWork} archivedWork={archivedWork} onModalChange={setSessionModalOpen}/>
      </ErrorBoundary>
    </RetainedPage>}
    {page === 'resets' && <ErrorBoundary inline resetKey={route.revision}><Suspense fallback={<PageLoading/>}><ClockedResetCredits notice={creditNotice} accounts={state.accounts} expiring={route.target === 'expiring' && !addedCredit} details={setDetailId} confirming={confirm?.command.type === 'reset.use'} busy={managedUnavailable || busyFor('app')} busyAccount={busyAccount} fire={fire} act={runPanelCommand} confirm={setConfirm} register={showResetPicker} connect={() => openAdd('choose')} reveal={revealCredit} checkAccountFirst={typeof route.target === 'object' && route.target.checkAccountFirst} routeRevision={route.revision} key={addedCredit ?? 'resets'}/></Suspense></ErrorBoundary>}
    {visitedPages.current.has('activity') && <RetainedPage visible={page === 'activity'}>
      <ErrorBoundary inline resetKey={page}><Suspense fallback={<PageLoading/>}><LazyActivityPanel accounts={state.accounts} activities={state.activities} visible={windowVisible && page === 'activity'} details={setDetailId}/></Suspense></ErrorBoundary>
    </RetainedPage>}
    {page === 'usage' && managedUnavailable && <p role="status">{managedReason}</p>}
    {!managedUnavailable && visitedPages.current.has('usage') && <RetainedPage visible={page === 'usage'}>
      <ErrorBoundary inline resetKey={page}><Suspense fallback={<PageLoading/>}><LazyUsageAnalytics sessions={state.sessions} accounts={state.accounts} devices={state.devices} convertingUsage={state.convertingUsage} damaged={!!state.recordProblems?.some(item => item.record === 'usage.sqlite')} active={usageWork} waiting={state.waitingSessions} busy={busyFor('analytics')}
        visible={windowVisible && page === 'usage'} connect={openAdd} act={runPanelCommand}/></Suspense></ErrorBoundary>
    </RetainedPage>}
    {visitedPages.current.has('settings') && <RetainedPage visible={page === 'settings'}>
      <ErrorBoundary inline resetKey={page}><Suspense fallback={<PageLoading/>}><LazySettingsLayout visible={windowVisible && page === 'settings'} managed={!managedUnavailable} openDevices={openDevices} dirtySections={dirtySettings}>
        <LanguageSettings language={language} busy={busyFor('settings')} act={runPanelCommand}/>
        {appearanceState && <AppearancePanel state={appearanceState} busy={busyFor('settings')} act={runPanelCommand}/>}
        {retainSettings && <DeviceSettings suspended={managedUnavailable} focusRequest={deviceSettingsFocus} data={state.devices} visible={windowVisible && page === 'settings'}
          busy={busyFor('devices')} onDirtyChange={setDevicesDirty} act={runPanelCommand} terminalInstalled={state.terminalIntegration.installed} terminalSetup={openTerminal}/>}
        {retainSettings && cliSettingsState && <CliSettingsPanel suspended={managedUnavailable} selected={page === 'settings'} windowVisible={windowVisible} state={cliSettingsState} busy={busyFor('settings')} onDirtyChange={setCommonDirty} act={runPanelCommand}/>}
        {generalSettingsState && <GeneralSettings openStorage={openStorage} openTerminal={openTerminal} state={generalSettingsState} busy={busyFor('settings')} act={runPanelCommand}/>}
        <AppUpdatesPanel state={state} openWork={openWork} busy={busyFor('updates')} deferred={Boolean(state.updates.version && state.updates.version === deferredUpdate)} act={runPanelCommand} defer={deferUpdate}/>
      </LazySettingsLayout><LazyFocusTarget target={page === 'settings' ? route.target : undefined} revision={route.revision}/></Suspense></ErrorBoundary>
    </RetainedPage>}
    <footer className="page-footer"><span>SwapDesk <span className="footer-separator">/</span> {t("내 계정, 내 흐름대로.")}</span><span><Icon name="link"/>{t("로그인 분리 · 설정·대화 공유")}</span></footer>
  </div></main>{!creditNotice && notice}
  {review && showReview && <ErrorBoundary inline resetKey="review" onReset={() => setShowReview(false)}><RefreshResults review={review} accounts={state.accounts} home={state.home}
    close={() => setShowReview(false)} details={id => setDetailId(id, true)}/></ErrorBoundary>}
  {jump && <ErrorBoundary inline resetKey="jump" onReset={() => setJump(false)}><Suspense fallback={<ModalLoading/>}><LazyQuickJump state={state} close={() => setJump(false)} choose={target => {
    switch (target.type) {
      case 'page': setPage(target.id); break;
      case 'setting':
        setPage('settings', target.id);
        if (target.id === 'devices') openDevices();
        break;
      case 'account': setDetailId(target.id); break;
      case 'work': openWork(target.id); break;
      case 'launch': setLaunch(target.id, target.cwd, target.suggested); break;
      case 'terminal': setTerminalSetup(true); break;
      case 'terminal-selection': setTerminalSetup('focus-selection'); break;
      case 'separation': setTerminalSetup('separation'); break;
      case 'storage': openStorage(); break;
      case 'past': openPast(); break;
      case 'add': openAdd('choose'); break;
      case 'help': setHelp({ query: target.query }); break;
      case 'switch': switchWork(target.id); break;
      case 'refresh-all': onRefreshAll(); break;
      case 'native-cli': fire({ type: 'terminal.native' }, t("터미널 연동을 껐습니다. 새로 실행하는 CLI는 원래 CLI 계정을 사용합니다.")); break;
    }
  }}/></Suspense></ErrorBoundary>}
  {storage && (storageView === 'failed' ? <Modal title={t("Codex 대화 저장 공간")} close={closeStorage}>
    <p role="alert" className="inline-error">{t("저장 공간 화면을 불러오지 못했습니다. 이 창을 닫고 다시 열어 주세요.")}</p>
  </Modal> : storageView ? <ErrorBoundary inline resetKey="storage" onReset={closeStorage}><storageView.CodexStorage home={state.home} close={closeStorage}/></ErrorBoundary>
    : <div role="status" className="toast">{t("처리 중…")}</div>)}
  {help && <ErrorBoundary inline resetKey="help" onReset={() => setHelp(null)}><Suspense fallback={<ModalLoading/>}><LazyHelpCenter page={page} initialQuery={help.query} close={() => setHelp(null)} navigate={next => { setPage(next); setHelp(null); }}/></Suspense></ErrorBoundary>}
  {add && <ErrorBoundary inline resetKey={add.instanceId} onReset={() => closeAdd(add.instanceId)}><AddAccount key={add.instanceId} cli={state.cli} home={state.home} accounts={state.accounts} initial={add.initial} statusline={state.settings.unifiedStatusline} managedReason={managedReason} close={() => closeAdd(add.instanceId)} submit={async values => {
    const request = ++addRequest.current;
    const current = () => addCurrent.current?.instanceId === add.instanceId && addRequest.current === request;
    try {
      const registered = await act({ type: 'account.add', ...values }, undefined, current) as CommandResult<{ type: 'account.add' } & Command>;
      if (registered.settingsMissing) setToast({ message: t("가져올 설정이 없어 공통 설정으로 추가했습니다.") });
      if (registered.settingsReplaced) setToast({ message: t("가져온 설정 중 공통 설정과 다른 항목은 공통값을 사용합니다: {0}", [registered.settingsReplaced.join(', ')]) });
      if (current()) { closeAdd(add.instanceId); setOnboardingId(registered.id); setFilter('all'); setQuery(''); setPage('accounts', 'onboarding'); }
      else if (!registered.settingsMissing && !registered.settingsReplaced) setToast({ message: t("계정을 추가했습니다.") });
    } catch (error) {
      const message = (error instanceof Error ? error.message : String(error)).replace(/^Error invoking remote method '[^']+': Error: /, '');
      if (isPostCommitAddWarning(message)) {
        if (current()) {
          closeAdd(add.instanceId);
          setFilter('all'); setQuery(''); setPage('accounts');
          setToast({ message, error: true });
        }
        return;
      }
      throw error;
    }
  }} busy={busyFor('account')}/></ErrorBoundary>}
  {detail && <ErrorBoundary inline resetKey={`${detail.id}:${detailInstance.current}`} onReset={() => setDetailId(null)}><AccountDetails loginCommand={detail.owned || detail.auth === 'connected' ? undefined : defaultLoginCommand(detail.provider, state)} firstEnable={firstSchedule(state)} usageFirst={usageFirst} focusSection={detailFocus} home={state.home} cli={state.cli} reviewRedemptions={() => { setDetailId(null); setPage('resets', { pendingAccount: detail.id, checkAccountFirst: true }); }} managedReason={managedReason} copyReason={copyReason} key={`${detail.id}:${detailInstance.current}`} confirm={setConfirm} accounts={state.accounts} launch={() => { setDetailId(null); setLaunch(detail.id); }} terminalSetup={() => { setDetailId(null); setTerminalSetup(true); }} account={detail} close={(() => { const owner = detailInstance.current; return () => { if (owner === detailInstance.current) setDetailId(null); }; })()} busy={busyFor(`account:${detail.id}`)} act={act} remove={() => void reviewRemoval()}/></ErrorBoundary>}
  {(terminalSetup || (terminalOwner !== undefined && requests.has(terminalOwner))) && <Modal visible={!!terminalSetup} title={t("터미널 연동")} description={managedUnavailable ? undefined : t("새 터미널에서 쓸 기본 계정을 여기에서 선택하세요.")} close={() => setTerminalSetup(false)} includeNotice={terminalSetup === 'selection'} wide stickyHeader><ErrorBoundary inline resetKey={String(terminalSetup)} onReset={() => setTerminalSetup(false)}><Suspense fallback={<ModalLoading/>}><LazyTerminalIntegration state={state} nativePending={nativePending} focusSelection={terminalSetup === 'focus-selection'} focusSeparation={terminalSetup === 'separation'} reviewRedemptions={pendingAccount => { setTerminalSetup(false); setPage('resets', { pendingAccount, checkAccountFirst: true }); }} editPaths={() => { setTerminalSetup(false); setPage('settings', 'cli-paths'); }} openWork={id => { setTerminalSetup(false); openWork(id); }} busy={busyFor('terminal') || busyFor('separation')} act={act}/></Suspense></ErrorBoundary></Modal>}
  {switchTarget && !managedUnavailable && <ErrorBoundary inline resetKey={switchTarget.sessionId ?? switchTarget.accountId} onReset={closeSwitch}><Suspense fallback={<ModalLoading/>}><LazySwitchPanel state={state} target={state.accounts.find(a => a.id === switchTarget.accountId)} sessionId={switchTarget.sessionId} close={closeSwitch}
    finish={(id, message) => { closeSwitch(); openWork(id); focusTerminal(id); setToast({ message }); }} openAccount={id => { closeSwitch(); setDetailId(id); }} openCliSettings={() => { closeSwitch(); openCliSettings(); }} openTerminal={() => { setSwitchTarget(null); setTerminalSetup(true); }} busy={busyFor('sessions') || busyFor('terminal')} act={act}/></Suspense></ErrorBoundary>}
  {resetPicker && !managedUnavailable && <ErrorBoundary inline resetKey={resetPicker} onReset={() => finishPicker(resetPicker)}><Suspense fallback={<ModalLoading/>}><LazyManualCreditDialog key={resetPicker} accounts={state.accounts} busyAccount={busyAccount} act={act}
    close={() => finishPicker(resetPicker)} added={row => finishPicker(resetPicker, row)}/></Suspense></ErrorBoundary>}
  {launch && <ErrorBoundary inline resetKey={launchInstance.current} onReset={() => setLaunch(null)}><Suspense fallback={<ModalLoading/>}><ClockedLaunchSession key={launchInstance.current} visible={!launch.paused} cli={state.cli} settings={state.settings} terminalIntegration={state.terminalIntegration} recentProjects={state.recentProjects ?? []} folderAccounts={state.folderAccounts ?? []} accounts={state.accounts} initial={launch.id} suggested={launch.suggested} initialFolder={launch.cwd} home={state.home} close={() => setLaunch(null)} openPast={preferred => { pauseLaunch(true); setPast({ preferred }); }} busyAccount={id => managedUnavailable || busyAccount(id)} act={act}/></Suspense></ErrorBoundary>}
  {reopening.shown && !managedUnavailable && <InterruptedWorkDialog state={state} reopening={reopening} act={act} openWork={openWork}/>}
  {past && !managedUnavailable && <ErrorBoundary inline resetKey="past" onReset={closePast}><Suspense fallback={<ModalLoading/>}><LazyPastConversations accounts={state.accounts} sessions={state.sessions} cli={state.cli} home={state.home} preferred={past.preferred}
    close={closePast} openWork={id => { setLaunch(null); openWork(id); }} busyAccount={busyAccount} act={act}/></Suspense></ErrorBoundary>}
  {confirm && <ErrorBoundary inline resetKey={confirm.title} onReset={() => setConfirm(null)}><Modal title={confirm.title} description={<>{confirmedAccount && <ConfirmedAccount account={confirmedAccount} accounts={state.accounts} home={state.home}/>}{displayMessage(confirm.message)}</>} pending={submitting} close={() => setConfirm(null)}>
    {recover === confirm.command && !submitting && <Button small data-initial-focus onClick={() => showPendingReset(recover)}>{t("확인할 리셋권 보기")}</Button>}
    {removal && <>
      <RunningWork sessions={removalWork} message={t("아래 작업을 종료해야 계정을 제거할 수 있습니다.")} open={id => { setConfirm(null); openWork(id); }}/>
      <RemovalTerminal state={state} id={removal.id} next={removal.nextDefault} disabled={submitting} choose={nextDefault => setConfirm({ ...confirm, command: { ...removal, nextDefault } })}/>
      <RemovalImpact state={state} id={removal.id} webProfile={confirm.webProfile}/>
    </>}
    {confirmedReset && resetAccount && <ResetImpact account={resetAccount} creditId={confirmedReset.creditId}/>}
    {irreversible && <div className="info-strip danger"><Icon name="alert"/><p><strong>{irreversible}</strong></p></div>}
    <div className="modal-actions">
      <Button data-initial-focus disabled={submitting} onClick={() => setConfirm(null)}>{t("취소")}</Button>
      <Button primary danger={destructiveConfirm} aria-description={irreversible} busy={busyFor('id' in confirm.command ? `account:${confirm.command.id}` : confirm.command.type.split('.')[0])}
        disabled={submitting || removalWork.some(isRunning)} onClick={event => { if (event.detail <= 1) void runConfirmation(confirm); }}>
        {confirmationName(confirm.command)}
      </Button>
    </div>
  </Modal></ErrorBoundary>}
  </div></ClockProvider></OperationNoticeDismissContext.Provider></OperationNoticeContext.Provider></ConflictContext.Provider>;
}

type AddValues = Omit<Extract<Command, { type: 'account.add' }>, 'type'>;
function AddAccount({ initial, cli, accounts, home, statusline, close, submit, busy, managedReason }: { initial: Provider | 'choose'; cli: Snapshot['cli']; accounts: Account[]; home: string; statusline: boolean; close: () => void; submit: (values: AddValues) => Promise<void>; busy: boolean; managedReason?: string }) {
  // Without a reason, the check of that CLI has not finished.
  const missing = (service: Provider) => !cli[service].available && !!cli[service].reason;
  const [provider, setProvider] = useState<Provider>(initial !== 'choose' ? initial : missing('claude') && cli.codex.available ? 'codex' : 'claude');
  const [name, setName] = useState(''); const [existing, setExisting] = useState(false); const [settingsSource, setSettingsSource] = useState(''); const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const locked = busy || saving || !!managedReason;
  const labels = accountLabels(accounts);
  const nameInput = useRef<HTMLInputElement>(null), formId = useId();
  const [submittedName, setSubmittedName] = useState<string>();
  let preview = '';
  try { preview = slugify(name); } catch { /* The field says what a name needs. */ }
  // The list has to add emails and folders to tell accounts of one name apart.
  const taken = (value: string) => accounts.some(account => account.provider === provider && nameKey(account.name) === nameKey(value));
  let otherName: string | undefined;
  if (name.trim() && taken(name)) for (let number = 2; !otherName; number++) {
    const ending = ` ${number}`, value = name.trim().slice(0, 80 - ending.length) + ending;
    if (!taken(value)) otherName = value;
  }
  const unusableName = !preview && !!name.trim(), invalidName = !preview && submittedName === name;
  const [folders, setFolders] = useState<ProfileFolders & { provider: Provider; name: string }>(), [folderReads, setFolderReads] = useState(0);
  const [folder, setFolder] = useState(''), [unchosen, setUnchosen] = useState(false);
  const [login, setLogin] = useState<RemovedLogin>(), [loginError, setLoginError] = useState(''), loginRead = useRef(0);
  const folderSelect = useRef<HTMLSelectElement>(null);
  useEffect(() => {
    let current = true;
    if (!managedReason) window.relay.invoke({ type: 'account.folders', provider, ...(preview ? { name } : {}) }).then(
      value => { if (current) setFolders({ ...value as ProfileFolders, provider, name }); },
      failure => { if (current) setError(failure.message); });
    return () => { current = false; };
  }, [provider, name, managedReason, folderReads]);
  const prefix = `${home}/.${provider}-`, own = prefix + preview;
  // Only the controller sees which folders exist, so no name is shown before its answer.
  const created = folders?.provider === provider && folders.name === name ? folders.create : undefined;
  const removed = !existing && folders?.provider === provider ? folders.removed : [];
  const reconnect = removed.find(item => item.id === folder);
  // The name alone does not say whether the folder it left or a new one is meant.
  const undecided = !reconnect && folder !== 'new' && !!preview && removed.some(item => item.directory === own);
  const target = reconnect ? reconnect.directory : undecided ? own : existing ? `${home}/.${provider}` : created ?? `${prefix}…`;
  const readLogin = (id: string) => {
    const request = ++loginRead.current;
    setLogin(undefined); setLoginError('');
    window.relay.invoke({ type: 'account.folders.inspect', id }).then(
      value => { if (request === loginRead.current) setLogin(value as RemovedLogin); },
      failure => { if (request === loginRead.current) setLoginError(failure.message); });
  };
  const chooseFolder = (value: string) => {
    setFolder(value); setUnchosen(false); setSettingsSource(''); setError('');
    const chosen = removed.find(item => item.id === value);
    if (!chosen) return;
    if (!name) setName(chosen.directory.slice(prefix.length));
    readLogin(chosen.id);
  };
  const original = folders?.provider === provider && folders.original;
  const footer = <div className="modal-actions">{error && <p className="inline-error" role="alert">{displayMessage(error)}</p>}<Button type="button" onClick={close}>{t("취소")}</Button><Button type="submit" form={formId} primary icon="plus" disabled={!!managedReason || saving || !!reconnect && !login} busy={busy || saving}>{t("계정 추가")}</Button></div>;
  return <Modal title={t("계정 추가")} description={t("알아보기 쉬운 이름으로 계정을 관리하세요.")} pending={saving} dirty={!!name || existing || !!settingsSource || !!folder} close={() => { if (!savingRef.current) close(); }} footer={footer}><form id={formId} noValidate onSubmit={e => {
    e.preventDefault();
    if (saving || savingRef.current || locked) return;
    setError('');
    if (!preview) { setSubmittedName(name); nameInput.current?.focus(); return; }
    if (undecided) { setUnchosen(true); folderSelect.current?.focus(); return; }
    if (reconnect && !login) return;
    const choice = reconnect && login ? { removed: { id: reconnect.id, revision: login.revision } } : existing ? {} : { directory: created ?? own };
    savingRef.current = true;
    setSaving(true);
    void submit({ provider, name, existing, settingsSource: existing ? undefined : settingsSource || undefined, ...choice }).catch(e => {
      setError(e.message); setFolderReads(count => count + 1);
      if (reconnect) readLogin(reconnect.id);
    }).finally(() => { savingRef.current = false; setSaving(false); });
  }}>
    {managedReason && <p className="form-help" role="status">{managedReason}</p>}
    <div className="provider-picker">{(['claude', 'codex'] as const).map(p => <button type="button" key={p} aria-label={providerName(p)} aria-pressed={provider === p} disabled={locked} onClick={() => { if (provider !== p) { setProvider(p); chooseFolder(''); } if (!name) nameInput.current?.focus(); }}><ProviderMark decorative provider={p}/><strong>{providerName(p)}</strong>{provider === p && <Icon name="check"/>}</button>)}</div>
    {missing(provider) && <p className="form-help" role="status"><CliState service={providerName(provider)} cli={cli[provider]}/> {t("계정을 먼저 추가해도 됩니다.")}</p>}
    <label className="field">{t("계정 이름")}<input ref={nameInput} data-initial-focus required readOnly={saving} disabled={!!managedReason} aria-invalid={invalidName} aria-describedby={invalidName || unusableName ? 'account-name-error' : otherName ? 'account-name-taken' : undefined} maxLength={80} placeholder={t("예: personal-work")} value={name} onChange={e => { setName(e.target.value); setSubmittedName(undefined); }}/></label>
    {invalidName ? <FieldError id="account-name-error">{t("계정 이름에는 글자나 숫자가 하나 이상 필요합니다.")}</FieldError>
      : unusableName && <p id="account-name-error" className="form-help" role="status">{t("계정 이름에는 글자나 숫자가 하나 이상 필요합니다.")}</p>}
    {otherName && <div className="field-note"><p id="account-name-taken" className="form-help" role="status">{t("같은 이름의 {0} 계정이 있습니다. 그대로 추가할 수 있지만 다른 이름이 구분하기 쉽습니다.", [providerName(provider)])}</p>
      <button type="button" className="text-button" disabled={locked} onClick={() => { setName(otherName); nameInput.current?.focus(); }}>{t("‘{0}’ 사용", [otherName])}</button></div>}
    <div className={original ? 'info-strip' : undefined}>{original && <Icon name="info"/>}<div>
      {original && <><strong>{t("이 Mac에 ~/.{0} 폴더가 이미 있습니다.", [provider])}</strong>
        <p>{t("원래 CLI에 로그인해 두었다면 아래를 선택해 다시 로그인하지 않고 쓸 수 있습니다. 선택하지 않으면 새 폴더를 만들고 새로 로그인합니다.")}</p></>}
      <label className="checkbox-field"><input type="checkbox" checked={existing} disabled={locked} onChange={e => { setExisting(e.target.checked); chooseFolder(''); }}/><span>{t("원래 CLI 계정 추가")}<small>{t("지금 쓰는 ~/.{0} 폴더와 그 로그인을 그대로 사용합니다.", [provider])}</small></span></label>
    </div></div>
    {removed.length > 0 && <><label className="field">{t("계정 폴더")}<select ref={folderSelect} aria-label={t("계정 폴더")} aria-invalid={unchosen} aria-describedby={unchosen ? 'account-folder-error' : 'account-folder-help'} disabled={locked} value={reconnect?.id ?? (undecided ? '' : 'new')} onChange={e => chooseFolder(e.target.value)}>
      {undecided && <option value="" disabled>{t("선택하세요")}</option>}
      <option value="new">{t("새 폴더 만들기")}</option>
      {removed.map(item => <option key={item.id} value={item.id}>{t("제거한 계정의 폴더 다시 연결: {0}", [displayPath(item.directory, home)])}</option>)}
    </select><small id="account-folder-help">{t("다시 연결하면 그 폴더의 로그인과 대화를 이어 씁니다. 새 폴더를 만들면 새로 로그인합니다.")}</small></label>
    {unchosen && undecided && <FieldError id="account-folder-error">{t("남아 있는 폴더를 다시 연결할지, 새 폴더를 만들지 선택하세요.")}</FieldError>}</>}
    {!existing && !reconnect && <><label className="field">{t("초기 설정")}<select aria-label={t("초기 설정")} disabled={locked} value={settingsSource} onChange={e => setSettingsSource(e.target.value)}><option value="">{t("공통 설정 사용")}</option><option value="default">{t("기본 ~/.{0} 설정 가져오기", [provider])}</option>{accounts.filter(a => a.provider === provider && a.owned).map(a => <option key={a.id} value={a.id}>{t("{0} 설정 가져오기", [labels.get(a.id)])}</option>)}</select></label>{settingsSource && <p className="form-help">{provider === 'claude' ? t("모델·권한 모드·샌드박스·화면 설정과 허용·거부·확인 규칙을 한 번 복사합니다. .claude.json에 있는 테마·편집 모드와 프로젝트 신뢰, 환경 변수, 훅·MCP는 복사하지 않습니다.") : t("모델·실행 승인·샌드박스·권한 프로필·에이전트 상한·화면 설정을 한 번 복사합니다. 프로젝트 신뢰, 별도 명령 허용 규칙 파일, 사용자 에이전트 역할, 훅·MCP는 복사하지 않습니다.")}{t(" 스킬은 설정의 공유 기능을 따릅니다.")} {t("이미 저장한 공통값은 바뀌지 않고 가져온 값보다 우선합니다. 공통값을 대신 쓴 항목은 추가한 뒤 알려 줍니다. 공통 설정에 없던 일반 설정은 공통 설정에 더해져 다른 계정에도 적용됩니다.")}</p>}</>}
    <div className="folder-preview"><Icon name="folder"/><div><span>{undecided ? t("남아 있는 폴더") : existing || reconnect ? t("사용할 폴더") : t("생성할 폴더")}</span><code>{displayPath(target, home)}</code></div></div>
    {reconnect && (loginError ? <><p className="inline-error" role="alert">{displayMessage(loginError)}</p><Button type="button" small icon="refresh" disabled={locked} onClick={() => readLogin(reconnect.id)}>{t("다시 확인")}</Button></>
      : !login ? <p className="form-help" role="status">{t("이 폴더에 로그인된 계정을 확인하고 있습니다.")}</p>
      : <p className="form-help" role="status">{!login.connected ? t("이 폴더는 로그아웃되어 있습니다. 추가한 뒤 다시 로그인하면 대화를 이어 쓸 수 있습니다.")
        : login.email ? t("로그인된 계정: {0}. 이 계정이 맞으면 추가하세요.", [loginEmail(login)]) : t("로그인되어 있지만 이메일을 확인하지 못했습니다. 이 폴더의 계정이 맞는지 확인하고 추가하세요.")}</p>)}
    <p className="form-help">{t("같은 서비스의 계정끼리 대화와 공통 설정을 함께 사용합니다. 다른 계정의 대화도 이 계정에서 이어갈 수 있습니다. 로그인과 Claude 플러그인은 이 계정 폴더에만 저장합니다.")}</p>
    {existing && <p className="form-help">{provider === 'claude'
      ? t("첫 작업을 시작할 때 이 폴더의 대화·에이전트·명령을 {0} 폴더로 옮기고 원래 자리를 링크로 연결합니다. 원래 CLI에서도 그대로 쓸 수 있습니다. ‘터미널 연동 → 완전 분리·삭제 준비’에서 분리하면 {1} 아래로 다시 옮깁니다.", ['~/.swapdesk/workspaces/claude', '~/.claude'])
      : t("첫 작업을 시작할 때 이 폴더의 대화·에이전트·명령 규칙을 {0} 폴더로 옮기고 원래 자리를 링크로 연결합니다. 원래 CLI에서도 그대로 쓸 수 있습니다. ‘터미널 연동 → 완전 분리·삭제 준비’에서 분리하면 {1} 아래로 다시 옮깁니다.", ['~/.swapdesk/workspaces/codex', '~/.codex'])}</p>}
    {existing && statusline && <p className="form-help">{t("새로 실행하는 CLI에는 SwapDesk 상태줄을 표시합니다. 직접 만든 상태줄을 쓰려면 ‘설정 → CLI 표시와 스킬’에서 ‘공통 상태줄 사용’을 끄세요.")}</p>}
    <p className="form-help">{t("추가한 뒤 로그인과 첫 작업 시작을 안내합니다.")}{created && target === created && created !== own && <> {t("{0} 폴더가 이미 있어 번호를 붙입니다.", [displayPath(own, home)])}</>}</p>
  </form></Modal>;
}
function useAccountField<T>(stored: T, displayed: string) {
  const [draft, setDraft] = useState<{ original: T; value: string }>();
  function edit(value: string) {
    setDraft(previous => value === displayed ? undefined : { original: previous ? previous.original : stored, value });
  }
  return { value: draft?.value ?? displayed, edit, original: draft ? draft.original : stored };
}

function AccountDetails({ loginCommand, usageFirst, focusSection, home, cli, reviewRedemptions, managedReason, copyReason, accounts, account: a, now: explicitNow, close, busy, act, remove, launch, terminalSetup, confirm, firstEnable }: { loginCommand?: string; firstEnable: boolean; usageFirst?: boolean; focusSection?: DetailFocusSection; home: string; cli: Snapshot['cli']; reviewRedemptions: () => void; managedReason?: string; copyReason?: string; confirm: (value: Confirmation) => void; accounts: Account[]; launch: () => void; terminalSetup: () => void; account: Account; now?: number; close: () => void; busy: boolean; act: (c: Command, s?: string, callerHandlesError?: boolean) => Promise<unknown>; remove: () => void }) {
  const now = useNow(explicitNow);
  const formId = useId();
  const modelListId = useId();
  const [createdAt] = useState(a.createdAt);
  const name = useAccountField(a.name, a.name);
  const renewal = useAccountField(a.renewalAt, calendarDate(a.renewalAt));
  const [renewalBadInput, setRenewalBadInput] = useState(false);
  const [model, setModel] = useState(a.schedule.model); const [enabled, setEnabled] = useState(a.schedule.enabled);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [discard, setDiscard] = useState<{ next: () => void } | null>(null);
  const managedUnavailable = !!managedReason;
  const locked = managedUnavailable || saving;
  const nameInput = useRef<HTMLInputElement>(null);
  const renewalInput = useRef<HTMLInputElement>(null);
  const scheduleModel = useRef<HTMLInputElement>(null);
  const usageSectionRef = useRef<HTMLDivElement>(null);
  const scheduleSectionRef = useRef<HTMLDivElement>(null);
  const runResult = () => scheduleSectionRef.current?.querySelector<HTMLElement>('[data-result]') ?? null;
  const holdRun = useActionFocus(busy), rememberRun = useAccountChoiceFocus(runResult);
  const [nameError, setNameError] = useState('');
  const [modelError, setModelError] = useState('');
  const [renewalError, setRenewalError] = useState(() => { try { calendarTimestamp(calendarDate(a.renewalAt)); return ''; } catch (error) { return (error as Error).message; } });
  const [scheduleBase, setScheduleBase] = useState(() => scheduleExpectation(a.schedule));
  const scheduleDirty = model !== scheduleBase.model || enabled !== scheduleBase.enabled;
  const scheduleConflict = !saving && scheduleDirty && !scheduleMatches(a.schedule, scheduleBase);
  const dirty = name.value !== a.name || renewal.value !== calendarDate(a.renewalAt) || renewalBadInput || scheduleDirty;
  useEffect(() => {
    if (!dirty && discard) setDiscard(null);
  }, [dirty, discard]);
  useLayoutEffect(() => {
    const target = focusSection ?? (usageFirst ? 'usage' : undefined);
    if (target === 'usage' && usageSectionRef.current) {
      usageSectionRef.current.scrollIntoView({ block: 'start' });
      usageSectionRef.current.focus({ preventScroll: true });
    } else if (target === 'schedule') {
      scheduleSectionRef.current?.scrollIntoView({ block: 'center' });
      scheduleModel.current?.focus({ preventScroll: true });
    }
  }, []);
  // Every action that closes this dialog asks before it drops an unsaved edit.
  const leave = (next: () => void) => {
    if (dirty && !saving && !savingRef.current) setDiscard({ next });
    else next();
  };
  const requestClose = () => { if (discard) close(); else leave(close); };
  useEffect(() => {
    if (!scheduleDirty) { setModel(a.schedule.model); setEnabled(a.schedule.enabled); setScheduleBase(scheduleExpectation(a.schedule)); }
  }, [a.schedule, scheduleDirty]);
  const [reconnect, setReconnect] = useState<ProfileReconnect | null>(null);
  const [acceptBackup, setAcceptBackup] = useState(false);
  const approval = reconnect?.shared || reconnect?.accounts ? t("복원한 폴더의 출처와 내용을 확인했습니다. 파일을 교체하지 않고 이 폴더들을 다시 연결합니다.")
    : reconnect?.backup ? t("보관 사본의 출처와 내용을 확인했습니다. 공통 파일을 교체하지 않고 이 사본을 다시 연결합니다.") : undefined;
  const [reconnectError, setReconnectError] = useState('');
  const reconnectAlert = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const alert = reconnectAlert.current;
    const retry = alert?.closest('details[open]')?.querySelector<HTMLButtonElement>('button');
    if (!alert || !retry) return;
    if (document.activeElement === document.body) retry.focus({ preventScroll: true });
    if (document.activeElement !== retry) return;
    retry.scrollIntoView({ block: 'nearest' });
    alert.scrollIntoView({ block: 'nearest' });
  }, [reconnectError]);
  const windows = visibleUsageWindows(a, now);
  const { absent, status: quotaStatus } = accountQuotas(a, now);
  const accessReason = codexAccessBlockReason(a);
  const startReason = managedReason || displayMessage(workStartReason(a, cli)) || undefined;
  const fire = (c: Command, s?: string) => { void act(c, s).catch(() => {}); };
  const login = () => { if (a.owned) leave(() => fire({ type: 'account.login', id: a.id })); else fire({ type: 'account.refresh', id: a.id }); };
  const runExpectation = scheduleExpectation(a.schedule);
  function runOnce() {
    const command = { type: 'schedule.run' as const, id: a.id, expected: runExpectation };
    if (a.schedule.state !== 'uncertain') { holdRun(); fire(command); return; }
    confirm({
      title: t("개시 메시지를 다시 보낼까요?"),
      message: t("이전 메시지가 전송됐을 수 있습니다. 사용량에서 새 구간이 시작됐는지 확인한 뒤 한 번 더 보낼 때만 개시하세요."),
      command: { ...command, acknowledgeUncertain: true },
    });
  }
  async function save(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving || savingRef.current || busy || locked) return;
    const trimmedName = name.value.trim();
    if (!trimmedName || trimmedName.length > 80) {
      setNameError(t("표시 이름을 입력하세요."));
      nameInput.current?.focus();
      return;
    }
    setNameError('');
    if (!SCHEDULE_MODEL_PATTERN.test(model)) {
      setModelError(t("개시 모델은 영문, 숫자, ., _, :, -만 1~100자로 입력하세요."));
      scheduleModel.current?.focus();
      return;
    }
    setModelError('');
    let renewalAt: number | null;
    try {
      if (renewalInput.current?.validity.badInput) throw new Error(t("올바른 갱신일을 입력하세요."));
      renewalAt = calendarTimestamp(renewal.value); setRenewalError('');
    } catch (error) { setRenewalError((error as Error).message); renewalInput.current?.focus(); return; }
    if (!event.currentTarget.reportValidity()) return;
    const command: Extract<Command, { type: 'account.update' }> = {
      type: 'account.update', id: a.id, expected: { createdAt, name: name.original, renewalAt: renewal.original },
    };
    if (name.value !== a.name) command.name = trimmedName;
    if (renewal.value !== calendarDate(a.renewalAt)) command.renewalAt = renewalAt;
    if (scheduleDirty) command.schedule = { expected: scheduleBase, ...(model !== scheduleBase.model ? { model } : {}), ...(enabled !== scheduleBase.enabled ? { enabled } : {}) };
    const onPending = (value: boolean) => { savingRef.current = value; setSaving(value); };
    if (command.schedule && enabled && scheduleBase.state === 'uncertain') {
      confirm({ title: t("자동 개시를 다시 켤까요?"), message: t("이전 메시지가 전송됐을 수 있습니다. 사용량에서 새 구간이 시작됐는지 확인한 뒤 다시 켜세요."), command: { ...command, schedule: { ...command.schedule, acknowledgeUncertain: true } }, onSuccess: close, onPending }); return;
    }
    if (command.schedule?.enabled && firstEnable) { confirm({ title: t("자동 개시를 켤까요?"), message: scheduleUse(a), command, onSuccess: close, onPending }); return; }
    savingRef.current = true;
    setSaving(true);
    try { await act(command, t("계정 설정을 저장했습니다.")); savingRef.current = false; close(); } catch { savingRef.current = false; setSaving(false); }
  }
  const [forecasts, setForecasts] = useState<QuotaForecast[]>([]);
  const [forecastError, setForecastError] = useState('');
  const measured = windows.length > 0;
  useEffect(() => {
    if (!measured) return;
    let current = true;
    void window.relay.invoke({ type: 'analytics.forecast', id: a.id }).then(
      value => { if (current) { setForecasts(value); setForecastError(''); } },
      failure => { if (current) { setForecasts([]); setForecastError(failure.message); } });
    return () => { current = false; };
  }, [a.id, a.usage.updatedAt, measured]);
  const status = usageStatus(a, now), statusClass = ({ danger: 'inline-error', warning: 'inline-warning', success: 'form-help', muted: 'form-help' })[usageTone[status]], issue = a.authError ?? a.usage.error, past = pastUsage(a, now), shortNote = shortLimitNote(a, now);
  const scheduleReason = scheduleEnableReason(a), scheduleError = shownSchedule(a).error;
  const runDisabledTitle = managedReason || displayMessage(scheduleReason) || undefined;
  const removeDisabledTitle = managedReason || (a.pendingRedemption ? t("리셋 결과가 확인되지 않았습니다. 이 계정의 이메일과 계정 폴더를 확인하고 원래 계정과 작업 공간으로 로그인하세요. 리셋권 화면에서 먼저 ‘계정만 조회’를 누르세요.") : undefined);
  const modelSuggestions = [...new Set(SUGGESTED_MODELS[a.provider])];
  const usage = <>
    <div ref={usageSectionRef} tabIndex={-1} data-focus="detail-usage" className="detail-section compact">
      <div className="section-heading">
        <h3>{t("서버에서 제공한 사용량")}</h3>
        <div className="row-controls">
          {status === 'signed-out' && a.owned && <Button type="button" small primary icon="link" disabled={busy || locked} onClick={login}>{t("로그인 연결")}</Button>}
          <Button type="button" small icon="refresh" disabled={busy || locked} title={managedReason} onClick={() => fire({ type: 'account.refresh', id: a.id })}>{t("사용량 새로고침")}</Button>
        </div>
      </div>
      {accessReason && <p className="inline-error" role="status">{displayMessage(accessReason)}</p>}
      {status === 'signed-out' ? <p className="form-help" role="status">{t("로그인이 필요합니다.")} {a.owned && t("로그인하면 사용량을 조회합니다.")}</p>
        : status !== 'ready' && status !== 'unknown' && <p className={statusClass}>{displayMessage(usageStatusLabel[status])}{t(" · 이전 사용량을 현재 남은 한도로 표시하지 않습니다.")}</p>}
      {issue && !(status === 'signed-out' && issue === '로그인이 필요합니다.') && <p className={statusClass}>{displayMessage(issue)}</p>}
      {forecastError && <p className="inline-error" role="status">{t("한도 소진 시각을 예상하지 못했습니다.")} {displayMessage(forecastError)}</p>}
      {shortNote && <Meter label={t("5시간")} labelNode={<LimitHint label={t("5시간")} tip={shortNote}/>} now={now} absent={absent.short}/>}
      {windows.length ? windows.map(w => <Meter key={w.key} window={w} label={displayMessage(w.label)} now={now} status={quotaStatus} note={forecastNote(forecasts.find(item => item.key === w.key), now)}/>) : status !== 'signed-out' && <p>{a.usage.updatedAt === null ? t("사용량을 아직 확인하지 못했습니다. 새로고침으로 조회하세요.") : t("지금 표시할 남은 한도가 없습니다. 새로고침으로 다시 조회하세요.")}</p>}
      {past && <p className="form-help">{past}</p>}
      {a.provider === 'claude' && status !== 'signed-out' && <p className="form-help">{a.usage.source === 'claude-work' && status === 'ready' ? t("실행 중인 작업의 응답에서 받은 5시간·주간 한도입니다. 다른 한도는 다음 조회에서 확인합니다.") : t("공식 Claude Code가 이 계정의 로그인으로 확인합니다. 조회할 때 메시지는 보내지 않습니다.")}</p>}
    </div>
    <div className="detail-evidence" style={{ marginTop: 'var(--dos-space-5)', paddingTop: 'var(--dos-space-4)' }}>
      <code title={a.directory}>{displayPath(a.directory, home)}</code>
      <span>{t("마지막으로 성공한 사용량 조회: ")}{date(a.usage.updatedAt)}{a.usage.updatedAt && now - a.usage.updatedAt > 300000 ? t(" · 새로고침 권장") : ''}</span>
    </div>
  </>;
  const footer = discard ? <div role="status" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 'var(--dos-space-4)' }}>
    <span>{t("저장하지 않은 변경 사항이 있습니다. 저장하지 않고 닫을까요?")}</span>
    <div className="row-controls">
      <Button type="button" small autoFocus onClick={() => setDiscard(null)}>{t("취소")}</Button>
      <Button type="button" small primary danger onClick={() => { setDiscard(null); discard.next(); }}>{t("닫기")}</Button>
    </div>
  </div> : <div className="modal-actions">
    <button type="button" className="text-button danger danger-text" disabled={busy || locked || !!a.pendingRedemption} title={removeDisabledTitle} onClick={() => leave(remove)}>{t("목록에서 제거")}</button>
    <Button type="button" disabled={saving} onClick={requestClose}>{t("취소")}</Button>
    <Button primary type="submit" form={formId} disabled={locked || !dirty} busy={busy || saving}>{t("설정 저장")}</Button>
  </div>;
  const sameLogin = sameLoginNote(a, accounts);
  return <Modal title={a.name} description={`${providerName(a.provider)} · ${accountEmail(a, accounts) ?? authLabel(a)}`} pending={saving} allowCloseWhilePending returnFocus dirty={dirty} close={requestClose} wide stickyHeader footer={footer}>
    {a.pendingRedemption && <p className="form-help" role="status">{displayMessage(missingResetOwner(a)) || t("리셋 결과가 확인되지 않았습니다. 이 계정의 이메일과 계정 폴더를 확인하고 원래 계정과 작업 공간으로 로그인하세요. 리셋권 화면에서 먼저 ‘계정만 조회’를 누르세요.")} <Button small disabled={busy || locked} onClick={() => leave(reviewRedemptions)}>{t("확인할 리셋권 보기")}</Button></p>}
    {sameLogin && <p className="form-help">{sameLogin}</p>}
    {usage}
    <div className="detail-toolbar detail-section compact" style={{ flexDirection: 'column', gap: 'var(--dos-space-7)' }}>
      <div>
        <h3>{t("작업과 터미널")}</h3>
        <div className="row-controls" style={{ flexWrap: 'wrap' }}>
          <Button type="button" small className="card-primary-action" icon="plus" disabled={busy || locked || !!startReason} title={startReason} onClick={() => leave(launch)}>{t("새 작업")}</Button>
          <Button type="button" small className="quiet" icon="copy" disabled={busy || locked || !!copyReason} title={copyReason} onClick={() => fire({ type: 'terminal.copyCommand', id: a.id },t("실행 명령을 복사했습니다. 원하는 터미널에 붙여넣으세요."))}>{t("이 계정 실행 명령 복사")}</Button>
          <Button type="button" small className="quiet" icon="copy" disabled={busy || locked || !!copyReason} title={copyReason} onClick={() => fire({ type: 'terminal.copyCommand', id: a.id, resume: true }, t("이 계정의 대화 목록을 여는 명령을 복사했습니다. 원하는 터미널에 붙여넣으세요."))}>{t("대화 이어가기 명령 복사")}</Button>
          <Button type="button" small className="quiet" icon="terminal" onClick={() => leave(terminalSetup)}>{t("터미널 기본 계정 선택")}</Button>
        </div>
      </div>
      <div>
        <h3>{t("관리 및 인증")}</h3>
        <div className="row-controls" style={{ flexWrap: 'wrap' }}>
          <Button type="button" small className="quiet" icon="folder" onClick={() => fire({ type: 'account.folder', id: a.id })}>{t("폴더 열기")}</Button>
          <Button type="button" small className="quiet" icon="external" disabled={busy || locked} title={t("웹 창은 CLI와 별도로 로그인합니다. 계정별 브라우저 프로필을 사용하며 Chrome·Brave·Arc·Edge 등 Chromium 브라우저가 필요합니다.")} onClick={() => fire({ type: 'account.usagePage', id: a.id })}>{t("계정별 웹 창")}</Button>
          <Button type="button" small className="quiet" icon="link" disabled={busy || locked} onClick={login} title={!a.owned ? t("이 계정은 원래 CLI에서 로그인합니다. 터미널에서 로그인한 뒤 ‘계정 상태 다시 확인’을 누르세요.") : undefined}>{a.owned ? t("다시 로그인") : t("계정 상태 다시 확인")}</Button>
          {loginCommand && <Button type="button" small className="quiet" icon="copy" onClick={() => fire({ type: 'clipboard.copy', text: loginCommand }, t("로그인 명령을 복사했습니다. 터미널에 붙여넣으세요."))}>{t("로그인 명령 복사")}</Button>}
        </div>
        {loginCommand && <p className="form-help">{t("이 계정은 원래 CLI에서 로그인합니다. 터미널에서 아래 명령으로 로그인한 뒤 ‘계정 상태 다시 확인’을 누르세요.")}<br/><code>{loginCommand}</code></p>}
      </div>
    </div>
    <form id={formId} noValidate onSubmit={save} className="detail-section compact"><h3 style={{ marginBottom: 'var(--dos-space-5)' }}>{t("기본 정보")}</h3><div className="form-grid"><label className="field">{t("표시 이름")}<input ref={nameInput} required maxLength={80} disabled={locked} value={name.value} aria-invalid={!!nameError} aria-describedby={nameError ? "account-detail-name-error" : undefined} onChange={e => { name.edit(e.target.value); setNameError(''); }}/>{nameError && <FieldError id="account-detail-name-error">{nameError}</FieldError>}</label><label className="field">{t("구독 갱신일 · 수동 기록")}<input disabled={locked} ref={renewalInput} lang={intlLocale()} aria-label={t("구독 갱신일 · 수동 기록")} type="date" min={CALENDAR_DATE_MIN} max={CALENDAR_DATE_MAX} value={renewal.value} aria-invalid={!!renewalError} aria-describedby={renewalError ? "renewal-error" : undefined} onInput={e => setRenewalBadInput(e.currentTarget.validity.badInput)} onChange={e => { renewal.edit(e.target.value); setRenewalBadInput(e.currentTarget.validity.badInput); setRenewalError(''); }}/><small>{t("달력 아이콘으로 선택하거나 표시된 날짜 형식에 맞춰 입력하세요.")}</small>{renewalError && <FieldError id="renewal-error">{displayMessage(renewalError)}</FieldError>}</label></div><div ref={scheduleSectionRef} className="detail-section compact"><h3><Icon name="bolt"/>{t("자동 개시")}</h3><p>{t("리셋될 때마다 짧은 메시지를 보내며 구독 사용량을 씁니다. 보낸 뒤 다음 리셋 시각을 확인합니다.")}</p><label className="field">{t("개시 모델")}<input className="input-mono" required maxLength={100} list={modelListId} ref={scheduleModel} disabled={locked} value={model} aria-invalid={!!modelError} aria-describedby={modelError ? "schedule-model-error" : undefined} onChange={e => { setModel(e.target.value); setModelError(''); }} placeholder={a.provider === 'claude' ? DEFAULT_CLAUDE_AUTOMATION_MODEL : DEFAULT_CODEX_AUTOMATION_MODEL}/><datalist id={modelListId}>{modelSuggestions.map(item => <option key={item} value={item}/>)}</datalist>{modelError && <FieldError id="schedule-model-error">{modelError}</FieldError>}</label><label className="checkbox-field"><input type="checkbox" checked={enabled} disabled={busy || locked || (!enabled && !!scheduleReason)} onChange={e => setEnabled(e.target.checked)}/><span>{a.provider === 'claude' ? t("5시간 자동 개시") : t("주간 자동 개시")}<small data-result={!scheduleError && scheduleReason ? '' : undefined} tabIndex={-1}>{displayMessage(scheduleReason) || startSummary(a, now, cli)?.hint || (a.schedule.enabled ? t("다음 예약: {0}", [date(a.schedule.nextRunAt)]) : t("예약 없음"))}</small></span></label><StartReview account={a} disabled={busy || locked} title={managedReason} refresh={() => act({ type: 'account.refresh', id: a.id })}/>{scheduleConflict && <p className="inline-error" role="alert">{t("자동 개시 상태가 변경됐습니다. 예약 편집을 취소하고 최신 상태에서 다시 설정하세요.")}</p>}<div className="row-controls">{scheduleDirty && <Button type="button" small disabled={locked} onClick={() => { setModel(a.schedule.model); setEnabled(a.schedule.enabled); setScheduleBase(scheduleExpectation(a.schedule)); setModelError(''); scheduleModel.current?.focus(); }}>{t("예약 편집 취소")}</Button>}<Button key={JSON.stringify(runExpectation)} id="schedule-run" data-result={scheduleError || scheduleReason ? undefined : ''} onKeyDown={preventScheduleRepeat} onFocus={rememberRun} onBlur={rememberRun} type="button" small icon="bolt" disabled={busy || locked || !!scheduleReason} title={runDisabledTitle} onClick={runOnce}>{t("지금 한 번 개시")}</Button></div><p className="form-help">{t("저장된 개시 모델({0})로 메시지 1회를 전송하며 구독 사용량이 소모됩니다.", [a.schedule.model])}</p></div></form>
    {managedUnavailable ? <p role="status" className="form-help">{managedReason}</p> : <div className="detail-section compact"><WorkspaceConflictPanel accountId={a.id} inspectNow={focusSection === 'workspace'} busy={busy || locked} act={act} onPending={setSaving}/></div>}
    {!managedUnavailable && (a.owned && !a.identity?.trim() && !a.email?.trim()
      ? <p className="form-help">{t("저장된 계정 ID와 이메일이 모두 없어 계정 폴더를 다시 연결할 수 없습니다.")}</p>
      : <details className="detail-section compact">
      <summary>{t("계정 폴더 다시 연결")}</summary>
      <p>{t("등록된 폴더를 읽고 기존 계정 신원과 일치하는지 확인합니다. 로그인 파일을 교체하거나 삭제하지 않습니다.")}</p>
      <Button small disabled={busy || locked} aria-describedby={reconnectError ? 'reconnect-error' : undefined} onClick={() => {
        setReconnect(null); setAcceptBackup(false); setReconnectError('');
        void act({ type: 'account.reconnect.preview', id: a.id }, undefined, true).then(value => setReconnect(value as ProfileReconnect)).catch(failure => setReconnectError(failure.message));
      }}>{t("연결 폴더 검사")}</Button>
      {reconnect && <div><code title={reconnect.directory}>{displayPath(reconnect.directory, home)}</code><p>{displayEmail(reconnect.identity)}</p>{a.provider === 'codex' && a.email && a.identity === a.email && a.usage.codexAccess?.accountId && <p className="form-help">{t("같은 이메일과 작업 공간에서 고유 계정 ID가 확인되면 다시 연결할 때 해당 ID를 사용합니다.")}</p>}
        {reconnect.backup && <>
          <p className="form-help">{t("작업 공간 보관 폴더가 바뀌었습니다. 파일 {0}개 중 공통본과 다르거나 공통본이 없는 파일이 {1}개입니다.", [reconnect.backup.files, reconnect.backup.differences])}</p>
          <code title={reconnect.backup.directory}>{displayPath(reconnect.backup.directory, home)}</code>
        </>}
        {reconnect.shared?.map(shared => <Fragment key={shared.directory}>
          <p className="form-help">{t("공통 작업 공간 폴더가 바뀌었습니다. SwapDesk에 기록된 대화 {0}개 중 {1}개가 이 폴더에 없습니다.", [shared.conversations, shared.missing])}</p>
          <code title={shared.directory}>{displayPath(shared.directory, home)}</code>
        </Fragment>)}
        {reconnect.accounts && <>
          <p className="form-help">{t("함께 바뀐 다른 계정도 확인했습니다. 오류가 표시된 계정은 그대로 둡니다.")}</p>
          <ul>{reconnect.accounts.map((account, index) => <li key={index}>{account.name}{account.error && <p className="inline-error">{displayMessage(account.error)}</p>}</li>)}</ul>
        </>}
        {reconnect.terminal && <p className="form-help">{t("터미널 연동도 복원한 파일에 다시 연결합니다. 이전 복구 기록은 보존합니다.")}</p>}
        {approval && <label className="checkbox-field"><input type="checkbox" checked={acceptBackup} disabled={busy || locked} onChange={event => setAcceptBackup(event.target.checked)}/><span>{approval}</span></label>}
        <Button small disabled={busy || locked || !!approval && !acceptBackup}
          title={managedReason || (approval && !acceptBackup ? approval : undefined)}
          onClick={() => {
          setReconnectError('');
          void act({ type: 'account.reconnect.apply', id: a.id, revision: reconnect.revision, ...(approval ? { acceptBackup } : {}) }, t("기존 계정 폴더 연결을 확인했습니다."), true)
            .then(() => setReconnect(null)).catch(failure => { setReconnect(null); setReconnectError(failure.message); });
        }}>{t("확인한 폴더 다시 연결")}</Button>
      </div>}
      {reconnectError && <div id="reconnect-error" ref={reconnectAlert} className="inline-error" role="alert">{displayMessage(reconnectError)}</div>}
    </details>)}
    {a.owned && !managedUnavailable && <details className="detail-section compact"><summary>{t("다른 계정의 실행 권한 가져오기")}</summary><ProfilePermissions account={a} accounts={accounts} busy={busy || locked} act={act}/></details>}
    <details className="detail-section compact"><summary>{t("리셋권 메모 추가")}</summary><ErrorBoundary inline><Suspense fallback={<ModalLoading/>}><LazyManualCreditForm account={a} busy={busy || locked} act={act} onSaving={setSaving}/></Suspense></ErrorBoundary></details>
  </Modal>;
}
const AppearancePanel = memo(function AppearancePanel({ state, busy, act }: { state: Pick<Snapshot, 'appearance' | 'settings'>; busy: boolean; act: (c: Command, s?: string, callerHandlesError?: boolean) => Promise<unknown> }) {
  const [draft, setDraft] = useState<Partial<AppearanceOptions>>(), [error, setError] = useState(''), [notice, setNotice] = useState('');
  const wanted = useRef<Partial<AppearanceOptions>>(undefined);
  const holdFocus = useActionFocus(!!draft);
  const { appearance } = state, { option } = useImmediateSettings({ state, busy, act });
  const shown = { ...appearance, ...draft }, restartRequired = appearance.recovery === 'restart';
  const control = { disabled: restartRequired || busy && !draft, 'aria-busy': !!draft || undefined };
  async function save(change: Partial<AppearanceOptions> = {}) {
    // Only the choices are sent. The values on this page can be older than the saved ones.
    const saving = wanted.current;
    wanted.current = { ...saving, ...change };
    setDraft(wanted.current); setError(''); setNotice('');
    if (saving) return false;
    try {
      // A choice made while an earlier one is saved goes next, so the last choice wins.
      for (let sent: Partial<AppearanceOptions> | undefined; sent !== wanted.current;) {
        sent = wanted.current!;
        await act({ type: 'appearance.update', appearance: sent }, undefined, true);
      }
      return true;
    } catch (failure) { setError(failure instanceof Error ? failure.message : t("처리하지 못했습니다. 다시 시도하세요.")); return false; }
    finally { wanted.current = undefined; setDraft(undefined); }
  }
  async function recover(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (appearance.recovery !== 'save' || busy || draft) return;
    holdFocus();
    if (await save()) setNotice(t("화면 설정을 적용했습니다."));
  }
  return <form className="settings-panel panel appearance-panel" onSubmit={recover}><h2 data-focus="appearance" tabIndex={-1}>{t("화면")}</h2><p>{t("고르는 대로 바로 적용하고 다음 실행에도 유지합니다.")}</p>
    <div className="form-grid">
      <label className="field">{t("테마")}<select aria-label={t("테마")} {...control} value={shown.mode} onChange={e => void save({ mode: e.target.value as AppearanceOptions['mode'] })}><option value="dark">{t("다크")}</option><option value="light">{t("라이트")}</option><option value="system">{t("시스템 설정")}</option></select></label>
      <label className="field">{t("화면 밀도")}<select aria-label={t("화면 밀도")} {...control} value={shown.density} onChange={e => void save({ density: e.target.value as AppearanceOptions['density'] })}><option value="compact">{t("촘촘하게")}</option><option value="comfortable">{t("편안하게")}</option><option value="spacious">{t("여유롭게")}</option></select></label>
    </div>
    <SwitchField {...control} label={t("움직임 줄이기")} checked={shown.reduceMotion} onChange={reduceMotion => void save({ reduceMotion })}/>
    {option('trayQuota', t("메뉴 막대에 남은 한도 표시"), t("새 터미널에서 사용할 계정의 5시간·주간 한도 중 더 적게 남은 값을 아이콘 옆에 표시합니다."))}
    {option('hideEmails', t("이메일 가리기"), t("앱과 메뉴 막대에서 계정 이메일을 a***@example.com처럼 표시합니다. 직접 지은 이름, 터미널 안의 출력, 복사하거나 내보낸 자료는 가리지 않습니다."))}
    {appearance.error && <p className="inline-error" role={appearance.savedWithWarning ? "status" : "alert"} data-result tabIndex={-1}>{displayMessage(appearance.error)}</p>}
    {error && displayMessage(error) !== displayMessage(appearance.error) && <p className="inline-error" role="alert" data-result tabIndex={-1}>{displayMessage(error)}</p>}
    {notice && <ResultNote>{displayMessage(notice)}</ResultNote>}
    {appearance.recovery === 'save' && <><p className="form-help">{t("지금 화면을 그대로 저장하거나 다른 값을 고르면 복구됩니다.")}</p><div className="modal-actions"><Button primary type="submit" busy={busy || !!draft}>{t("화면 설정 저장")}</Button></div></>}
    {restartRequired && <div className="detail-section"><p className="form-help">{t("안내된 원본과 저장 폴더를 복구한 뒤 앱을 다시 시작하세요. 다시 시작하면 앱에서 실행한 작업이 종료됩니다.")}</p><Button type="button" small onClick={() => { void act({ type: 'storage.folder' }).catch(() => {}); }}>{t("상태 폴더 열기")}</Button><Button type="button" small onClick={() => { void act({ type: 'app.restart' }).catch(() => {}); }}>{t("앱 다시 시작")}</Button></div>}
  </form>;
});
