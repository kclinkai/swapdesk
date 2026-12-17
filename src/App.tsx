import { managedWorkReason } from '../shared/settings-availability';
import { localizeMessage } from '../shared/localization';
import { Modal, OperationNoticeContext, OperationNoticeDismissContext, type OperationNotice } from './Modal';
import { Empty } from './Empty';
import { RemovalImpact } from './RemovalImpact';
import { accountRemovalScope, prepareAccountRemoval } from '../shared/account-removal';
import { Button } from './Button';
import { ErrorBoundary } from './ErrorBoundary';
import { completeSnapshot } from './snapshot';
import { WorkspaceConflictPanel } from './WorkspaceConflictPanel';
import { AppUpdatesPanel } from './AppUpdatesPanel';
import { ensureLocaleLoaded, formatShortDateTime, intlLocale, isLocaleLoaded, t, displayMessage, useLocale, setLocale } from './i18n';
import { displayPath } from './display-path';
import { DEFAULT_CLAUDE_AUTOMATION_MODEL, DEFAULT_CODEX_AUTOMATION_MODEL } from '../shared/provider-defaults';
import { SUGGESTED_MODELS } from '../shared/usage-pricing';
import { LanguageSettings } from './LanguageSettings';
import { ProfilePermissions } from './ProfilePermissions';
import { createElement, lazy, memo, Suspense, useCallback, useDeferredValue, useEffect, useId, useMemo, useRef, useState, useLayoutEffect, type ComponentProps, type ComponentType, type KeyboardEvent, type ReactNode } from 'react';
import type { Account, AppearanceOptions, Command, ManagedSession, ProfileReconnect, Provider, RefreshReport, Snapshot } from '../shared/types';
import { missingResetOwner, resetCredits, unconfirmedResetMessage } from '../shared/reset-credits';
import { canConfirmReset, pendingResetRowId, sameResetRequest, type ResetRequest } from './reset-model';
import { calendarDate, calendarTimestamp, CALENDAR_DATE_MIN, CALENDAR_DATE_MAX } from '../shared/calendar-date';
import { scheduleExpectation, scheduleMatches, scheduleEnableReason } from '../shared/schedule-change';
import { AccountCards, type AccountCardSort } from './AccountCards';
import { ClockProvider, Meter, accountQuotas, authLabel, useNow } from './AccountUsage';
import { Icon, ProviderMark } from './icons';
import { Navigation, focusPageHeading, navTitle, navigation, type Page } from './Navigation';
import { Onboarding } from './Onboarding';
import { useAccountChoiceFocus } from './LaunchAccounts';
import { SessionWorkspace } from './SessionWorkspace';
import { GeneralSettings } from './GeneralSettings';
import { CliSettingsPanel } from './CliSettingsPanel';
import { accountLabel, accountLabels } from '../shared/account-label';
import { accountSearch, dashboardAvailability, terminalAccountSelection } from './dashboard-model';
import { DashboardUpdates, FirstConnection, WorkOverview } from './DashboardOverview';
import { DashboardAccounts } from './DashboardAccounts';
import { DeviceSettings } from './DeviceSettings';
import { Notifications } from './Notifications';
import { RefreshBadge, RefreshResults, refreshReview } from './RefreshResults';
import { prefetchTerminal } from './TerminalLoader';
import { reconcileTerminalInputs } from './terminal-input';
import { slugify } from '../shared/profile-name';
import { displayUsageWindows, usageStatus, usageStatusLabel, usageRetryAt } from '../shared/usage-status';
import { codexAccessBlockReason } from '../shared/codex-access';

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
  return message.includes('계정은 등록됐지만') || localizeMessage(message, 'ko').includes('계정은 등록됐지만');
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

const SCHEDULE_MODEL_PATTERN = /^[a-zA-Z0-9._:-]{1,100}$/;
let strippedDefaultTokens = false;

type Confirmation = { title: string; message: string; command: Command; removalScope?: string; onSuccess?: () => void; onPending?: (pending: boolean) => void };
type PendingLogin = Pick<ManagedSession, 'id' | 'startedAt'> & { dialog: { navigation: number; launch: number; detail: number; add: number; foreground: number } };
type Destination = 'onboarding' | 'expiring' | 'active-session' | 'language' | 'appearance' | 'common' | 'cli-paths' | 'cli-display' | 'launch' | 'claude-usage' | 'data' | 'conversations' | 'devices' | 'updates' | { pendingAccount: string; checkAccountFirst?: boolean; recovery?: ResetRequest };
type AddDialog = { instanceId: number; initial: Provider | 'choose' };
function resetCheckFailure(account: Account) {
  return missingResetOwner(account) || account.authError || account.usage.error || (account.auth !== 'connected' || account.pendingRedemption?.verifyWorkspace
    ? t("원래 계정과 작업 공간을 확인하세요.") : undefined);
}
const providerName = (provider: Provider) => provider === 'claude' ? 'Claude Code' : 'Codex';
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

const ClockedLaunchSession = memo(function ClockedLaunchSession({ claudeUsageEnabled, ...props }: Omit<ComponentProps<typeof LazyLaunchSession>, 'context'> & { claudeUsageEnabled: boolean }) {
  const now = useNow();
  const context = useMemo(() => ({ now, claudeUsageEnabled }), [now, claudeUsageEnabled]);
  return <LazyLaunchSession {...props} context={context}/>;
});

function ResetClockGuard({ onTick }: { onTick: (now: number) => void }) {
  const now = useNow();
  const callback = useRef(onTick);
  callback.current = onTick;
  useLayoutEffect(() => { callback.current(now); }, [now]);
  return null;
}

const OverviewPage = memo(function OverviewPage({
  state, activeSessions, selectedSession, openWork, setLaunch, readyOnly, toggleReady, setReadyOnly,
  setDetailId, setPage, managedUnavailable, managedReason, remoteView, allDevices, setAllDevices,
  selectLocalDefault, busyAccount, busyDevices, toggleSchedule, loginAccount, launchAccount, resumeAccount,
  openAdd, fire, openDevices, pageVisible, pageActive,
}: {
  state: Snapshot; activeSessions: ManagedSession[]; selectedSession: string | null;
  openWork: (id: string) => void; setLaunch: (id: string | null, cwd?: string) => void;
  readyOnly: boolean; toggleReady: () => void; setReadyOnly: (value: boolean) => void;
  setDetailId: (id: string | null, focus?: boolean | DetailFocusSection) => void;
  setPage: (next: Page, target?: Destination) => void;
  managedUnavailable: boolean; managedReason?: string; remoteView: boolean;
  allDevices: boolean; setAllDevices: (value: boolean) => void;
  selectLocalDefault: (a: Account) => void; busyAccount: (id: string) => boolean; busyDevices: boolean;
  toggleSchedule: (a: Account) => void; loginAccount: (a: Account) => void;
  launchAccount: (a: Account) => void; resumeAccount: (a: Account, id: string) => void;
  openAdd: (initial: AddDialog['initial']) => void; fire: (command: Command, success?: string) => void;
  openDevices: () => void; pageVisible: boolean; pageActive: boolean;
}) {
  return <>
    {!managedUnavailable && state.devices.enabled && <div className="device-view-switch" role="group" aria-label={t("대시보드 보기")}><button className={`cli-select ${!allDevices ? 'is-selected' : ''}`} aria-pressed={!allDevices} onClick={() => setAllDevices(false)}><Icon name="monitor"/>{t("이 기기")}</button><button className={`cli-select ${allDevices ? 'is-selected' : ''}`} aria-pressed={allDevices} onClick={() => setAllDevices(true)}><Icon name="link"/>{t("전체 기기")}</button></div>}
    {remoteView && <ErrorBoundary inline resetKey="devices"><Suspense fallback={<PageLoading/>}><LazyDeviceDashboard visible={pageVisible} data={state.devices} terminalIntegration={state.terminalIntegration} accounts={state.accounts} active={state.active} cli={state.cli} select={selectLocalDefault} busy={busyDevices} busyAccount={busyAccount} refresh={() => fire({ type: 'devices.refresh' })} settings={() => { setPage('settings', 'devices'); openDevices(); }}/></Suspense></ErrorBoundary>}
    {!remoteView && <ErrorBoundary inline resetKey="overview">
      {state.accounts.length ? <>
        <WorkOverview state={state} active={activeSessions} selected={selectedSession} openSession={openWork} launch={setLaunch}
          readyOnly={readyOnly} toggleReady={toggleReady} details={setDetailId} resets={pendingAccount => setPage('resets', { pendingAccount })}
          usage={() => setPage('usage')} cliSettings={() => setPage('settings', 'cli-paths')}/>
        <DashboardAccounts terminalIntegration={state.terminalIntegration} managedReason={managedReason} accounts={state.accounts} cli={state.cli}
          readyOnly={readyOnly} onReadyOnlyChange={setReadyOnly} pageActive={pageActive}
          active={state.active} select={selectLocalDefault} busy={false} busyAccount={busyAccount}
          claudeUsageEnabled={state.settings.claudeUsageEnabled} details={setDetailId} toggle={toggleSchedule}
          login={loginAccount} launch={launchAccount} resume={resumeAccount} sessions={state.sessions}/>
      </> : <FirstConnection cli={state.cli} add={openAdd} unavailable={managedReason}/>}
      <DashboardUpdates state={state} automation={() => setPage('automation')} activity={() => setPage('activity')}/>
    </ErrorBoundary>}
  </>;
});

type DetailFocusSection = 'usage' | 'schedule';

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

function usePanelControls(act: (command: Command, success?: string, callerHandlesError?: boolean) => Promise<unknown>, managed: boolean) {
  const [terminalSetup, setTerminalSetup] = useState<boolean | 'selection' | 'focus-selection'>(false);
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

function useWorkspaceActions(first: string | undefined, launch: (id: string, cwd?: string) => void, inFlight: Command[]) {
  const startSession = useCallback((id = first, cwd?: string) => { if (id) launch(id, cwd); }, [first, launch]);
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
    latest.current = value; setLocale(value.settings.language); void ensureLocaleLoaded(value.settings.language).catch(() => {}); writeState(value);
    setToast(previous => {
      if (!previous?.checked || !previous.credit) return previous;
      const account = value.accounts.find(a => a.id === previous.credit?.id);
      const pending = account?.pendingRedemption;
      return account && pending && pending.idempotencyKey === previous.checked.idempotencyKey &&
        pending.creditId === previous.checked.creditId && resetCheckFailure(account) === previous.message ? previous : null;
    });
  };
  const [help, setHelp] = useState(false);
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
  const setPage = useCallback((next: Page, target?: Destination) => {
    writePage({ page: next, target, revision: ++navigationRevision.current });
    setAddedCredit(undefined);
    if (typeof target === 'object') setToast(previous =>
      previous?.credit && !previous.error && previous.credit.id !== target.pendingAccount ? null : previous);
  }, []);
  useLayoutEffect(() => {
    if (!route.revision || route.target === 'devices' || route.target === 'active-session' || typeof route.target === 'object') return;
    const target = route.target && document.querySelector<HTMLElement>(`.page [data-focus="${route.target}"]`);
    if (target) {
      target.scrollIntoView({ block: 'center' });
      target.focus({ preventScroll: true });
    } else focusPageHeading();
  }, [route]);
  const visitedPages = useRef(new Set<Page>()); visitedPages.current.add(page);
  const [filter, setFilter] = useState<'all' | Provider>('all');
  const [query, setQuery] = useState('');
  const deferredQuery = useDeferredValue(query);
  const [accountSort, setAccountSort] = useState<AccountCardSort>('default');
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
    return (id: string) => restart || ids.has(id);
  }, [accountBusyKey, state?.refreshingAccountIds]);
  const busyFor = (scope: string) => {
    const account = scope.startsWith('account:') ? scope.slice(8) : undefined;
    if (account && refreshing.has(account)) return true;
    return inFlight.some(command => {
      if (command.type === 'app.restart') return true;
      if (account) return 'id' in command && command.id === account;
      if (scope === 'sessions') return command.type.startsWith('session.') && command.type !== 'session.start';
      if (scope === 'settings') return /^(settings\.|appearance\.|cliSettings\.|cli\.)/.test(command.type);
      return command.type.startsWith(`${scope}.`);
    });
  };
  const [toast, setToast] = useState<(OperationNotice & { recover?: ResetRequest; checked?: Account['pendingRedemption']; credit?: { id: string; label: string } }) | null>(null);
  const dismissToast = useCallback(() => setToast(null), []);
  const [toastPaused, setToastPaused] = useState(false);
  const [sessionModalOpen, setSessionModalOpen] = useState(false);
  const [readyOnly, setReadyOnly] = useState(false);
  const toggleReady = useCallback(() => setReadyOnly(value => !value), []);
  const [review, setReview] = useState<ReturnType<typeof refreshReview>>();
  const refreshOwner = useRef(0);
  const [showReview, setShowReview] = useState(false);
  const [add, setAdd] = useState<AddDialog | null>(null);
  const addInstance = useRef(0), addCurrent = useRef<AddDialog | null>(null), addRequest = useRef(0), busyOwner = useRef(0);
  const openAdd = useCallback((initial: AddDialog['initial']) => { const dialog = { instanceId: ++addInstance.current, initial }; addCurrent.current = dialog; setAdd(dialog); }, []);
  const closeAdd = (instanceId: number) => { if (addCurrent.current?.instanceId === instanceId) { addCurrent.current = null; setAdd(null); } };
  const [dirtySettings, setDirtySettings] = useState<Record<string, boolean>>({});
  const updateDirtySetting = useCallback((section: string, value: boolean) => {
    setDirtySettings(previous => Boolean(previous[section]) === value ? previous : { ...previous, [section]: value });
  }, []);
  const setAppearanceDirty = useCallback((value: boolean) => updateDirtySetting('appearance', value), [updateDirtySetting]);
  const setCommonDirty = useCallback((value: boolean) => updateDirtySetting('common', value), [updateDirtySetting]);
  const setDevicesDirty = useCallback((value: boolean) => updateDirtySetting('devices', value), [updateDirtySetting]);
  const { detailId, detailFocus, usageFirst, detailInstance, setDetailId } = useAccountDetails();
  const { terminalSetup, setTerminalSetup, deviceSettingsFocus, openDevices, openTerminal, runPanelCommand } = usePanelControls(act, state?.cliSeparation.status === 'connected');
  const [allDevices, setAllDevices] = useState(false);
  const [launch, writeLaunch] = useState<{ id: string; cwd?: string } | null>(null);
  const launchInstance = useRef(0);
  const setLaunch = useCallback((id: string | null, cwd?: string) => { launchInstance.current++; writeLaunch(id ? { id, cwd } : null); }, []);
  const sessionAction = useRef<HTMLSpanElement>(null);
  const [selectedSession, writeSelectedSession] = useState<string | null>(null);
  const setSelectedSession = useCallback((id: string) => { navigationRevision.current++; writeSelectedSession(id); }, []);
  const openAccounts = useCallback(() => { setPage('accounts'); setFilter('all'); setQuery(''); }, [setPage]);
  const launchRequestOwner = useRef(0);
  const loginRequestOwner = useRef(0);
  const [pendingLogin, setPendingLogin] = useState<PendingLogin | null>(null);
  const [onboardingId, setOnboardingId] = useState<string | null>(null);
  const guidedSession = onboardingId && page === 'sessions'
    ? state?.sessions.find(s => s.id === selectedSession && s.accountId === onboardingId) : undefined;
  const [switchTarget, setSwitchTarget] = useState<{ targetId: string; sessionId?: string } | null>(null);
  const openSwitch = useCallback((targetId: string, sessionId?: string) => setSwitchTarget({ targetId, sessionId }), []);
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
  useLayoutEffect(() => { foregroundRevision.current++; }, [help, jump, storage, terminalSetup, resetPicker, switchTarget, confirm, showReview]);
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
      LazyQuickJump, LazyLaunchSession, LazyHelpCenter,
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
        if (!disposed && !latest.current) await ensureLocaleLoaded(value.settings.language).catch(() => {});
        if (!disposed && epoch === stateEvents.current) setState(value);
      } catch (error) {
        if (!disposed && epoch === stateEvents.current) setToast({ message: (error as Error).message, error: true });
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
        if (!latest.current && !isLocaleLoaded(next.settings.language)) {
          const targetEpoch = stateEvents.current;
          void ensureLocaleLoaded(next.settings.language).catch(() => {}).then(() => {
            if (!disposed && targetEpoch === stateEvents.current) setState(next);
          });
          return;
        }
        setState(next);
      } else if (event.type === 'visibility') setWindowVisible(event.visible);
      else if (event.type === 'show-expiring-credits' && !document.querySelector('dialog[open]')) {
        document.querySelector<HTMLElement>('[popover="auto"]:popover-open')?.hidePopover();
        setClockBump(n => n + 1);
        setPage('resets', 'expiring');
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
      } catch { /* Ignore unreadable stylesheets. */ }
    }
    if (stripped) strippedDefaultTokens = true;
  }, [state?.appearance.digest, state?.appearance.css]);
  useEffect(() => { setToastPaused(false); }, [toast]);
  useEffect(() => {
    if (!toast || toast.error || terminalSetup === 'selection' || toastPaused) return;
    const timer = setTimeout(() => setToast(null), 4500);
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
      if (session.accountId !== onboardingId && page === 'sessions' && selectedSession === session.id) {
        setPage('accounts'); setFilter('all'); setQuery('');
      }
    }
  }, [state, page, selectedSession, pendingLogin, onboardingId]);
  const resetChanged = () => t("이전 리셋 요청이 변경되었거나 이미 확인됐습니다. 최신 내역을 확인하세요.");
  function showPendingReset(recovery: ResetRequest) {
    setConfirm(null);
    setPage('resets', { pendingAccount: recovery.id, checkAccountFirst: true, recovery });
  }
  async function act(command: Command, success?: string, callerHandlesError = false) {
    const owner = ++busyOwner.current;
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
    setRequests(previous => new Map(previous).set(owner, command)); setToast(null);
    try {
      const base = latest.current;
      const reply = await window.relay.invoke(command, base?.sessionCache?.id);
      const result = reply && typeof reply === 'object' && 'sessionCache' in reply ? completeSnapshot(base, reply as Snapshot) : reply;
      if (reply && result === null) throw new Error(t("세션 목록을 다시 확인하세요."));
      const replyOwnsDialog = ownsDialog() && (!loginTrigger || document.activeElement === loginTrigger || document.activeElement === document.body);
      if ((command.type === 'snapshot' || command.type === 'settings.update' || command.type.startsWith('reset.')) && stateEpoch === stateEvents.current && result && typeof result === 'object' && 'accounts' in result) setState(result as Snapshot);
      if (command.type === 'account.remove' || command.type === 'session.start') setOnboardingId(current => current === command.id ? null : current);
      if (startsSession && replyOwnsDialog) { openWork((result as ManagedSession).id); if (detailOwner === detailInstance.current) setDetailId(null); if (launchOwner === launchInstance.current) setLaunch(null); }
      if (command.type === 'account.login' || (command.type === 'session.restart' && (result as ManagedSession).kind === 'login')) { const session = result as ManagedSession; if (loginRequestOwner.current === owner && replyOwnsDialog) setPendingLogin({ id: session.id, startedAt: session.startedAt, dialog: { navigation: navigationRevision.current, launch: launchInstance.current, detail: detailInstance.current, add: addInstance.current, foreground } }); }
      if (command.type === 'reset.use' && result && ownsDialog()) {
        const after = (result as Snapshot).accounts.find(account => account.id === command.id);
        setToast({ credit, message: !after || resetCredits(after).serverCount === null ? t("리셋권 사용은 확인됐지만 최신 잔량을 확인하지 못했습니다.") : t("리셋권 사용을 확인했습니다.") });
      } else if (command.type === 'account.refresh' && page === 'resets' && result && ownsDialog()) {
        const after = (result as Snapshot).accounts.find(account => account.id === command.id);
        if (after) {
          const failure = resetCheckFailure(after);
          if (failure) setToast({ credit, checked: after.pendingRedemption, message: failure, error: true });
          else if (detailId || after.pendingRedemption) setToast({ credit, message: displayUsageWindows(after, { now: Date.now(), claudeUsageEnabled: (result as Snapshot).settings.claudeUsageEnabled }).length
            ? t("계정과 사용량을 조회했습니다. 리셋 요청은 보내지 않았습니다.")
            : t("계정을 조회했지만 현재 사용량은 확인하지 못했습니다. 리셋 요청은 보내지 않았습니다.") });
          else setToast({ credit, message: resetCredits(after).serverCount === null
            ? t("계정을 조회했지만 서버 잔량은 확인하지 못했습니다. 리셋 요청은 보내지 않았습니다.")
            : t("서버 잔량을 확인했습니다. 리셋 요청은 보내지 않았습니다.") });
        }
      } else if (command.type === 'schedule.run' && result && ownsDialog()) {
        const schedule = (result as Snapshot).accounts.find(a => a.id === command.id)?.schedule;
        if (!schedule || schedule.state === 'uncertain' || schedule.state === 'error') {
          setToast({ message: t("자동 개시가 중단됐습니다. 다시 보내기 전에 이전 결과를 확인하세요."), error: true });
        } else setToast({ message: t("개시 결과를 확인했습니다.") });
      } else if (command.type === 'accounts.refresh' && result && refreshOwner.current === owner) {
        const report = result as RefreshReport;
        const review = refreshReview(report, base?.accounts ?? []);
        if (review) setReview(review);
        else if (ownsDialog()) {
          if (report.results.length) setToast({ message: t("계정 {0}개를 새로고침했습니다.", [report.results.length]) });
          else setToast({ message: t("새로고침한 계정이 없습니다."), error: true });
        }
      } else if (success && ownsDialog()) setToast({ message: success });
      return result;
    } catch (error) {
      const csv = command.type === 'analytics.export';
      let readback: Snapshot | undefined;
      // A failed file export changes no app state. Keep recovery for connection
      // conflicts, unavailable storage and failures without a known code.
      if (!csv || (error as { code?: string })?.code !== 'failed') {
        try {
          const epoch = stateEvents.current;
          const recoveryBase = latest.current;
          const recoveryReply = await window.relay.invoke({ type: 'snapshot' }, recoveryBase?.sessionCache?.id);
          readback = completeSnapshot(recoveryBase, recoveryReply) ?? await window.relay.invoke({ type: 'snapshot' });
          if (epoch === stateEvents.current) setState(readback);
        } catch { /* Keep the last readback if the host is unavailable. */ }
      }
      if (!csv && !callerHandlesError && ownsDialog()) {
        const message = (error as Error).message.replace(/^Error invoking remote method '[^']+': Error: /, '');
        let recover: ResetRequest | undefined;
        if (credit && command.type === 'reset.use') {
          const current = latest.current?.accounts.find(a => a.id === command.id);
          const pending = current?.pendingRedemption;
          // A newer state event can supersede a snapshot while retaining the same credit ID.
          const requestKey = command.expectedKey ?? readback?.accounts.find(a => a.id === command.id)?.pendingRedemption?.idempotencyKey;
          const code = (error as { code?: string }).code;
          // A bridged Error may retain only its localized message.
          const uncertain = code ? code === 'uncertain' : displayMessage(message) === t(unconfirmedResetMessage);
          if (uncertain && pending && pending.creditId === command.creditId &&
              (!requestKey || pending.idempotencyKey === requestKey)) {
            recover = command.expectedKey ? command : {
              type: 'reset.use', id: command.id, creditId: pending.creditId, expectedKey: pending.idempotencyKey,
            };
            if (!command.expectedKey) showPendingReset(recover);
          } else if (uncertain && (readback || pending || requestKey || !current)) {
            setToast({ message: resetChanged() });
            throw error;
          }
        }
        setToast({ credit, message, error: true, recover });
      }
      throw error;
    }
    finally { setRequests(previous => { const next = new Map(previous); next.delete(owner); return next; }); }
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
      setToast({ message: recover === current.command ? resetChanged() : t("리셋권 상태가 바뀌어 요청을 보내지 않았습니다. 최신 내역을 확인하세요.") });
    } else if (current.command.type === 'account.remove') {
      setToast({ message: t("계정이나 함께 지워질 기록이 바뀌어 제거하지 않았습니다. 계정 상세에서 다시 확인하세요.") });
    }
  }
  const reconcileResetTimers = (clock: number) => {
    if (confirm && confirming.current !== confirm && !isCurrentConfirmation(confirm)) dismissOutdated(confirm);
    else if (recover && !sameResetRequest(state?.accounts.find(a => a.id === recover.id), recover, clock)) {
      setToast({ message: resetChanged() });
    }
  };
  useLayoutEffect(() => { reconcileResetTimers(Date.now()); }, [state, confirm, recover]);
  async function runConfirmation(current: Confirmation) {
    if (confirming.current) return;
    if (!isCurrentConfirmation(current)) { dismissOutdated(current); return; }
    confirming.current = current; setSubmitting(true); current.onPending?.(true);
    const close = () => setConfirm(value => value === current ? null : value);
    try {
      await act(current.command);
      current.onSuccess?.(); close();
    } catch {
      // Only retry an unresolved redemption in-place if its original key is still current.
      if (!isCurrentConfirmation(current) || current.command.type === 'reset.use' && !current.command.expectedKey) close();
    } finally { confirming.current = null; setSubmitting(false); current.onPending?.(false); }
  }
  const fire = useCallback((command: Command, success?: string) => { void runPanelCommand(command, success).catch(() => {}); }, [runPanelCommand]);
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
  const openWork = useCallback((id: string) => { setSelectedSession(id); setPage('sessions', 'active-session'); }, [setSelectedSession, setPage]);
  const loginAccount = useCallback((a: Account) => fire({ type: a.owned ? 'account.login' : 'account.refresh', id: a.id }), [fire]);
  const launchAccount = useCallback((a: Account) => setLaunch(a.id), [setLaunch]);
  const resumeAccount = useCallback((_: Account, id: string) => openWork(id), [openWork]);
  const refreshAccount = useCallback((id: string) => runPanelCommand({ type: 'account.refresh', id }).then(result => result as Snapshot, () => undefined), [runPanelCommand]);
  const toggleSchedule = useCallback((a: Account) => {
    const command: Command = { type: 'schedule.update', id: a.id, enabled: !a.schedule.enabled, expected: scheduleExpectation(a.schedule) };
    if (a.schedule.state === 'uncertain' && !a.schedule.enabled) setConfirm({ title: t("자동 개시를 다시 켤까요?"), message: t("이전 메시지가 전송됐을 수 있습니다. 사용량과 대화에서 이전 결과를 확인한 뒤 다시 켜세요."), command: { ...command, acknowledgeUncertain: true } });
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
      setLaunch((ready ?? state.accounts[0]).id);
    },
    refreshAll: () => {
      if (!state || state.cliSeparation.status !== 'connected' || !state.accounts.length || state.refreshProgress || busyFor('accounts')) return;
      fire({ type: 'accounts.refresh' });
    },
  };
  const onNewSession = useCallback(() => shortcutHandlers.current.newSession(), []);
  const onRefreshAll = useCallback(() => shortcutHandlers.current.refreshAll(), []);
  const dismissOverlays = () => {
    document.querySelector<HTMLElement>('[popover="auto"]:popover-open')?.hidePopover();
    setHelp(false);
    setJump(false);
    setShowReview(false);
    setDetailId(null);
    setLaunch(null);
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
    openHelp: () => { if (!canInterrupt()) return; dismissOverlays(); setHelp(true); },
    refreshAll: () => onRefreshAll(),
    openSession: id => { if (!canInterrupt()) return; dismissOverlays(); openWork(id); },
    openTerminalIntegration: () => { if (!canInterrupt()) return; dismissOverlays(); setTerminalSetup(true); },
  };
  const deferUpdate = useCallback(() => {
    const version = latest.current?.updates.version ?? null;
    setDeferredUpdate(version);
    setPage('overview');
  }, [setPage]);
  const appearanceState = useMemo(() => state ? { appearance: state.appearance } : null, [state?.appearance]);
  const cliSettingsState = useMemo(() => state ? { accounts: state.accounts } : null, [state?.accounts]);
  const generalSettingsState = useMemo(() => state ? {
    accounts: state.accounts, cli: state.cli, cliSeparation: state.cliSeparation, dataDirectory: state.dataDirectory,
    home: state.home, settings: state.settings, settingsApplication: state.settingsApplication, skillLinks: state.skillLinks,
  } : null, [state?.accounts, state?.cli, state?.cliSeparation, state?.dataDirectory, state?.home, state?.settings, state?.settingsApplication, state?.skillLinks]);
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
  const reviewRemoval = async () => {
    if (!detail || detail.pendingRedemption) return;
    const owner = detailInstance.current;
    try {
      const approval = await prepareAccountRemoval(state, detail.id);
      if (owner !== detailInstance.current) return;
      setDetailId(null);
      setConfirm({ title: t("계정을 목록에서 제거할까요?"),
        message: t("{0}의 등록을 제거합니다. 이 작업은 되돌릴 수 없습니다.", [accountLabel(detail, state.accounts)]), ...approval });
    } catch {
      if (owner === detailInstance.current) setToast({ message: t("제거할 기록을 확인하지 못했습니다. 계정 상세를 다시 여세요."), error: true });
    }
  };
  const copyReason = detail ? managedReason || (!state.cli[detail.provider].available
    ? displayMessage(state.cli[detail.provider].reason) || t("CLI 실행 파일을 찾지 못했습니다.")
    : detail.auth !== 'connected' ? t("로그인 연결이 필요합니다.")
    : !detail.subscription ? t("지원하는 구독 계정인지 확인하지 못했습니다. 사용량을 다시 확인하거나 로그인 연결을 확인하세요.") : undefined) : undefined;
  const showOnboarding = onboardingId && !managedUnavailable && (page === 'accounts' || page === 'overview' || guidedSession);
  const terminalScreenReaderMode = state.settings.terminalScreenReaderMode === 'on' || state.settings.terminalScreenReaderMode === 'auto' && state.terminalAccessibilitySupported;
  const title = navTitle(navigation.find(n => n.id === page)!);
  const descriptions: Record<Page, string> = { overview: t("모든 계정, 하나의 작업 공간."), accounts: t("로그인은 따로, 관리는 한곳에서."), sessions: t("작업의 흐름을 이어가세요."), usage: t("기기와 프로젝트별 사용량, 비용, 대화 이력."), automation: t("다음 사용 구간을 미리 준비하세요."), resets: t("필요할 때 쓰고, 만료 전에 챙기세요."), activity: t("계정과 작업의 최근 변화를 확인하세요."), settings: t("나에게 맞는 로컬 작업 환경.") };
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
      if (!current()) return;
      const reply = result as Snapshot;
      const observed = epoch !== stateEvents.current ? latest.current : null;
      let snapshot = observed ?? reply;
      // Events can describe either side of the selection. Resolve a disagreement before opening setup.
      if (observed && outcome(observed) !== outcome(reply)) {
        const before = stateEvents.current;
        const readback = await act({ type: 'snapshot' }) as Snapshot;
        if (!current()) return;
        snapshot = before !== stateEvents.current && latest.current ? latest.current : readback;
      }
      const choice = snapshot.accounts.find(account => account.id === a.id && account.provider === a.provider && account.createdAt === a.createdAt);
      const label = choice ? accountLabel(choice, snapshot.accounts) : a.name;
      const status = choice ? outcome(snapshot) : 'unselected';
      if (status === 'saved') {
        setToast({ message: label + ' · ' + t("계정 선택을 저장했습니다. 터미널 연동에서 적용 상태를 확인하세요.") });
      } else if (status === 'install') {
        setToast({ message: t("{0} · 계정 선택을 저장했습니다. 적용하려면 터미널 연동을 설치하세요.", [label]) });
        setTerminalSetup('selection');
      } else if (status === 'selected') {
        setToast({ message: t("{0} · 계정 선택을 저장했습니다. 이미 열린 셸은 설정 명령을 붙여넣거나 새 터미널을 여세요.", [label]) });
      } else setToast({ message: t("{0} · 계정 선택이 적용되지 않았습니다. 터미널 연동 상태를 확인하세요.", [label]), error: true });
    }).catch(() => {});
  };
  const notice = toast && !(jump || help || storage || add || detail || terminalSetup || launch || resetPicker || confirm || switchTarget || showReview || sessionModalOpen) &&
    <div ref={reserveToast} className={`toast ${toast.error ? 'error' : ''}`} role={toast.error ? 'alert' : 'status'}
      onMouseEnter={() => setToastPaused(true)}
      onMouseLeave={event => { if (!event.currentTarget.contains(document.activeElement)) setToastPaused(false); }}
      onFocus={() => setToastPaused(true)}
      onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setToastPaused(false); }}>
      <Icon name={toast.error ? 'alert' : 'check'}/>
      {toast.credit ? <span><strong>{toast.credit.label} · </strong><span>{displayMessage(toast.message)}</span></span>
        : <span>{displayMessage(toast.message)}</span>}
      <button className="icon-button" aria-label={t("알림 닫기")} title={t("알림 닫기")} onClick={() => setToast(null)}><Icon name="close"/></button>
    </div>;
  const creditNotice = page === 'resets' && toast?.credit && notice
    ? { accountId: toast.credit.id, message: toast.message, error: toast.error, recover: !!recover, fallback: notice } : undefined;
  const hasToast = Boolean((!creditNotice && notice) || (storage && !storageView));
  const zeroAccountOverview = page === 'overview' && !state.accounts.length;
  const showNativeReturn = state.terminalIntegration.installed && state.terminalIntegration.routing !== 'native';
  const storageErrorText = state.storageError ? displayMessage(state.storageError) : undefined;
  const storageHasGuidance = !!storageErrorText && (/보존|다시 시작|preserve|restart|保留|重启/i.test(state.storageError ?? '') || /보존|다시 시작|preserve|restart|保留|重启/i.test(storageErrorText));
  const destructiveConfirm = !!confirm && ['account.remove', 'reset.remove', 'session.stop', 'session.remove'].includes(confirm.command.type);
  const clockActive = Boolean(windowVisible && state.accounts.length && (['overview', 'accounts', 'automation', 'resets'].includes(page) || detailId || launch || guidedSession || confirm || recover));
  return <OperationNoticeContext.Provider value={toast}><OperationNoticeDismissContext.Provider value={dismissToast}><ClockProvider accounts={state.accounts} active={clockActive} snapshotNow={snapshotNow}>{(confirm || recover) && <ResetClockGuard onTick={reconcileResetTimers}/>}<div className={hasToast ? 'app-shell has-toast' : 'app-shell'} data-reduced-motion={state.appearance.reduceMotion || undefined}>
    <Navigation page={page} navigate={setPage} jump={openJump} accounts={state.accounts.length} running={activeSessions.length} version={state.appVersion} onNewSession={onNewSession} onRefreshAll={onRefreshAll}/>
    <main className="main">
      <div className="topbar">
        <button className="quick-trigger" onClick={openJump} onPointerEnter={() => void LazyQuickJump.preload().catch(() => {})} onFocus={() => void LazyQuickJump.preload().catch(() => {})} aria-keyshortcuts="Meta+k" aria-label={t("빠른 이동")} title={`${t("메뉴, 계정, 작업 검색")} (⌘K)`}>
          <Icon name="search"/><span>{t("빠른 이동")}</span><kbd aria-hidden="true">⌘K</kbd>
        </button>
        <div className="topbar-right">{state.updates.enabled && ['available', 'ready'].includes(state.updates.status) && state.updates.version !== deferredUpdate && <Button small icon="download" className="topbar-update" onClick={() => setPage('settings', 'updates')}>{t(state.updates.status === 'ready' ? '업데이트 준비됨' : '새 업데이트')}</Button>}{showNativeReturn && <Button small disabled={nativePending} onClick={() => fire({ type: 'terminal.native' }, t("기본 CLI로 돌아갔습니다. 새로 실행하는 CLI부터 적용됩니다."))}>{t("기본 CLI로 돌아가기")}</Button>}<Button small icon="help" onPointerEnter={() => void LazyHelpCenter.preload().catch(() => {})} onFocus={() => void LazyHelpCenter.preload().catch(() => {})} onClick={() => setHelp(true)}>{t("도움말")}</Button><Notifications state={state} busy={!!busy} act={act} details={setDetailId}/></div></div><div data-page={page} className={`page ${page === 'usage' ? 'usage-page' : page === 'overview' && (state.accounts.length || remoteView) ? 'dashboard-page' : ''}`}><header className="page-heading"><div><h1 tabIndex={-1}>{title}<span className="title-dot">.</span></h1><p>{descriptions[page]}</p></div><div className="heading-actions">{['overview', 'accounts'].includes(page) && <><Button icon="terminal" onPointerEnter={() => void LazyTerminalIntegration.preload().catch(() => {})} onFocus={() => void LazyTerminalIntegration.preload().catch(() => {})} onClick={() => setTerminalSetup(true)}>{t("터미널 연동")}</Button>
          {review && <RefreshBadge review={review} open={() => {
            if (!review.read) setReview({ ...review, read: true });
            setShowReview(true);
          }}/>}
          {!zeroAccountOverview && <>
            <Button icon="refresh" busy={!progress && busyFor('accounts')} className="refresh-accounts"
              disabled={!!progress || managedUnavailable || !state.accounts.length} aria-busy={!!progress}
              aria-label={refreshLabel} title={refreshLabel || managedReason || (!state.accounts.length ? t("계정을 먼저 추가하세요.") : `${t("새로고침")} (⇧⌘R)`)}
              onClick={() => fire({ type: 'accounts.refresh' })}>
              {progress ? <>{progress.processed} / {progress.total}
                <span aria-hidden className="refresh-fill" style={{ transform: `scaleX(${progress.processed / progress.total})` }}/>
              </> : t("새로고침")}
            </Button>
            <Button primary={page === 'accounts' && state.accounts.length > 0} icon="plus" disabled={managedUnavailable} title={managedReason} onClick={() => openAdd('choose')}>{t("계정 추가")}</Button>
          </>}
          {zeroAccountOverview && <LanguageSettings compact language={language} busy={busyFor('settings')} act={runPanelCommand}/>}</>}
        {page === 'sessions' && <><span className="session-action" ref={sessionAction}/>
          <Button primary icon="plus" disabled={!sessionOptions?.first} onPointerEnter={() => void LazyLaunchSession.preload().catch(() => {})} onFocus={() => void LazyLaunchSession.preload().catch(() => {})}
            title={sessionStartReason ?? `${t("로그인한 계정에서 새 세션을 시작하세요.")} (⌘N)`} onClick={() => startSession()}>{t("새 세션")}</Button></>}
        {page === 'resets' && <Button primary icon="plus" disabled={managedUnavailable || !state.accounts.length} onPointerEnter={() => void LazyManualCreditDialog.preload().catch(() => {})} onFocus={() => void LazyManualCreditDialog.preload().catch(() => {})} title={managedReason ?? (!state.accounts.length ? t("계정을 먼저 등록하세요.") : undefined)} onClick={showResetPicker}>{t("리셋권 등록")}</Button>}</div></header>
    {state.cliSeparation.status === 'detached' && <section className="info-strip" role="status"><Icon name="check"/><p>{t("SwapDesk 연결을 분리했습니다. 앱을 다시 열어도 자동으로 연결하지 않습니다.")}</p><Button onClick={() => setTerminalSetup(true)}>{t("보존 폴더·계정 명령 확인")}</Button></section>}
    {!state.terminalIntegration.checking && state.terminalIntegration.recoveryRequired && <section className="info-strip warning" role="status"><Icon name="alert"/><p><strong>{t("터미널 연동을 확인해 주세요.")}</strong><br/>{t("계정과 대화는 보존됩니다. 복구 화면에서 계속 사용할 설정을 선택하세요.")}</p><Button onClick={() => setTerminalSetup(true)}>{t("터미널 연동 복구")}</Button></section>}
    {showOnboarding && <Onboarding key={onboardingId} state={state} session={guidedSession} accountId={onboardingId} inFlight={inFlight} busy={busyFor(`account:${onboardingId}`)} act={act} launch={id => setLaunch(id)} close={() => setOnboardingId(null)} settings={() => setPage('settings', 'claude-usage')}/>}
    {(storageErrorText || state.cliSeparation.status === 'unavailable') && <div className="info-strip warning" role="alert"><Icon name="alert"/>
      <div style={{ display: 'grid', gap: 'var(--dos-space-4)', flex: 1, minWidth: 0 }}>
        {storageErrorText && <p>{storageErrorText}{!storageHasGuidance && t(" 상태 파일을 보존한 뒤 앱을 종료하고 다시 시작하세요. ")}</p>}
        {state.cliSeparation.status === 'unavailable' && <p>{managedReason} {t("상태 폴더와 shared-workspace.json 원본을 보존하세요. 폴더 위치와 접근 권한, 파일 손상 여부를 확인하고 복구한 뒤 앱을 다시 시작하세요.")}</p>}
        <div className="row-controls">
          <Button small onClick={() => fire({ type: 'storage.folder' })}>{t("상태 폴더 열기")}</Button>
          <Button small onClick={() => setConfirm({ title: t("앱을 다시 시작할까요?"), message: t("앱에서 실행한 작업이 종료됩니다. 상태 파일을 보존하고 필요한 복구를 완료한 뒤 다시 시작하세요."), command: { type: 'app.restart' } })}>{t("앱 다시 시작")}</Button>
          <Button small onClick={() => fire({ type: 'clipboard.copy', text: state.dataDirectory }, t("상태 폴더 경로를 복사했습니다. Finder의 폴더로 이동에서 여세요."))}>{t("상태 폴더 경로 복사")}</Button>
        </div>
      </div>
    </div>}
    {page === 'overview' && <OverviewPage state={state} activeSessions={activeSessions} selectedSession={selectedSession} openWork={openWork}
      setLaunch={setLaunch} readyOnly={readyOnly} toggleReady={toggleReady} setReadyOnly={setReadyOnly}
      setDetailId={setDetailId} setPage={setPage} managedUnavailable={managedUnavailable} managedReason={managedReason}
      remoteView={remoteView} allDevices={allDevices} setAllDevices={setAllDevices} selectLocalDefault={selectLocalDefault}
      busyAccount={busyAccount} busyDevices={busyFor('devices')} toggleSchedule={toggleSchedule} loginAccount={loginAccount}
      launchAccount={launchAccount} resumeAccount={resumeAccount} openAdd={openAdd} fire={fire} openDevices={openDevices}
      pageVisible={windowVisible && page === 'overview'} pageActive={true}/>}
    {page === 'accounts' && <><div className="filter-bar"><div className="segmented" role="group" aria-label={t("서비스 필터")}>{(['all', 'claude', 'codex'] as const).map(value => <button key={value} type="button" aria-pressed={filter === value} onClick={() => setFilter(value)}>{value === 'all' ? t("전체 계정") : providerName(value)}</button>)}</div><label className="search-input"><Icon name="search"/><input ref={accountSearchInput} type="search" placeholder={t("이름 또는 이메일 검색")} aria-label={t("계정 검색")} value={query} onChange={event => setQuery(event.target.value)}/></label>{accounts.length > 1 && <label className="account-sort-control"><span>{t("정렬")}</span><select aria-label={t("계정 정렬")} value={accountSort} onChange={event => setAccountSort(event.target.value as AccountCardSort)}><option value="default">{t("기본순")}</option><option value="name">{t("이름순")}</option><option value="quota">{t("잔여량 많은 순")}</option><option value="service">{t("서비스별")}</option></select></label>}</div><ErrorBoundary inline resetKey="accounts">{accounts.length ? <AccountCards rememberSettings={rememberSettings} filters={`${filter}:${deferredQuery}`} sort={accountSort} accounts={accounts} state={state} onboardingId={onboardingId} managedReason={managedReason} busyAccount={busyAccount} details={setDetailId} launch={setLaunch} switchTo={openSwitch} select={selectLocalDefault} fire={fire} refresh={refreshAccount}/> : state.accounts.length ? <Empty icon="search" title={t("검색 결과가 없습니다.")} action={<Button onClick={() => { setFilter('all'); setQuery(''); accountSearchInput.current?.focus(); }}>{query && filter === 'all' ? t("검색 지우기") : t("필터 초기화")}</Button>}>{t("조건에 맞는 계정이 없습니다.")}</Empty> : <Empty icon="users" title={t("아직 연결된 계정이 없습니다.")} action={<Button primary icon="plus" disabled={managedUnavailable} title={managedReason} onClick={() => openAdd('choose')}>{t("계정 추가")}</Button>}>{t("계정 이름을 정하고 Claude Code 또는 Codex에 로그인하세요.")}</Empty>}<div className="info-strip"><Icon name="folder"/><p>{t("로그인은 계정별 폴더에 보관하고 설정과 대화는 같은 서비스의 공통 저장소를 사용합니다. 표시 이름을 바꿔도 로그인 폴더 경로는 유지됩니다.")}</p></div></ErrorBoundary></>}
    {page === 'automation' && <>
      {managedUnavailable && <p role="status">{managedReason}</p>}
      <ErrorBoundary inline resetKey="automation">{state.accounts.length ? <Suspense fallback={<PageLoading/>}><LazyAutomationAccounts accounts={state.accounts} claudeUsageEnabled={state.settings.claudeUsageEnabled} managedReason={managedReason} busyAccount={busyAccount} details={setDetailId} toggle={toggleSchedule} act={runPanelCommand}/><div className="info-strip"><Icon name="alert"/><p>{t("메시지 전송 후 서버의 다음 리셋 시각을 확인합니다. 결과가 불명확하면 중복 전송 없이 멈추고 알려드립니다. 잠자기 중에는 실행되지 않습니다.")}</p></div></Suspense> : <><Empty icon="clock" title={t("개시할 계정을 먼저 연결하세요.")} action={<Button primary icon="plus" disabled={managedUnavailable} title={managedReason} onClick={() => openAdd('choose')}>{t("계정 연결")}</Button>}>{t("계정마다 개시 모델과 예약을 따로 관리할 수 있습니다.")}</Empty><div className="info-strip"><Icon name="alert"/><p>{t("메시지 전송 후 서버의 다음 리셋 시각을 확인합니다. 결과가 불명확하면 중복 전송 없이 멈추고 알려드립니다. 잠자기 중에는 실행되지 않습니다.")}</p></div></>}</ErrorBoundary>
    </>}
    {openedWorkspace && <RetainedPage visible={page === 'sessions'}>
      <ErrorBoundary inline resetKey={selectedSession}>
        {page === 'sessions' && !managedUnavailable && Boolean(state.switchOperations?.length) && <Suspense fallback={<ModalLoading/>}><LazySwitchPanel state={state} target={null} close={() => {}} busy={busyFor('sessions')} act={runPanelCommand}/></Suspense>}
        <SessionWorkspace latestSnapshot={latest} openStorage={openStorage} actionSlot={sessionAction} reveal={route.target === 'active-session' ? route.revision : undefined} state={state}
          pageVisible={page === 'sessions'} guided={!!guidedSession && !managedUnavailable} currentRows={currentRows} busy={busyFor('app')} busySession={busySession}
          selectedSession={selectedSession} select={setSelectedSession} act={runPanelCommand} screenReaderMode={terminalScreenReaderMode}
          details={setDetailId} startReason={sessionStartReason} launch={startSession} openAccounts={openAccounts} switchAccount={openSwitch} onModalChange={setSessionModalOpen}/>
      </ErrorBoundary>
    </RetainedPage>}
    {page === 'resets' && <ErrorBoundary inline resetKey={route.revision}><Suspense fallback={<PageLoading/>}><ClockedResetCredits notice={creditNotice} accounts={state.accounts} expiring={route.target === 'expiring' && !addedCredit} details={setDetailId} confirming={confirm?.command.type === 'reset.use'} busy={managedUnavailable || busyFor('app')} busyAccount={busyAccount} fire={fire} act={runPanelCommand} confirm={setConfirm} register={showResetPicker} reveal={revealCredit} checkAccountFirst={typeof route.target === 'object' && route.target.checkAccountFirst} routeRevision={route.revision} key={addedCredit ?? 'resets'}/></Suspense></ErrorBoundary>}
    {visitedPages.current.has('activity') && <RetainedPage visible={page === 'activity'}>
      <ErrorBoundary inline resetKey={page}><Suspense fallback={<PageLoading/>}><LazyActivityPanel accounts={state.accounts} activities={state.activities} home={state.home} visible={windowVisible && page === 'activity'} details={setDetailId}/></Suspense></ErrorBoundary>
    </RetainedPage>}
    {page === 'usage' && managedUnavailable && <p role="status">{managedReason}</p>}
    {!managedUnavailable && visitedPages.current.has('usage') && <RetainedPage visible={page === 'usage'}>
      <ErrorBoundary inline resetKey={page}><Suspense fallback={<PageLoading/>}><LazyUsageAnalytics sessions={state.sessions} accounts={state.accounts} devices={state.devices} active={usageWork} busy={busyFor('analytics')}
        visible={windowVisible && page === 'usage'} act={runPanelCommand}/></Suspense></ErrorBoundary>
    </RetainedPage>}
    {visitedPages.current.has('settings') && <RetainedPage visible={page === 'settings'}>
      <ErrorBoundary inline resetKey={page}><Suspense fallback={<PageLoading/>}><LazySettingsLayout visible={windowVisible && page === 'settings'} managed={!managedUnavailable} openDevices={openDevices} dirtySections={dirtySettings}>
        <LanguageSettings language={language} busy={busyFor('settings')} act={runPanelCommand}/>
        {appearanceState && <AppearancePanel state={appearanceState} busy={busyFor('settings')} onDirtyChange={setAppearanceDirty} act={runPanelCommand}/>}
        {retainSettings && <DeviceSettings suspended={managedUnavailable} focusRequest={deviceSettingsFocus} data={state.devices} visible={windowVisible && page === 'settings'}
          busy={busyFor('devices')} onDirtyChange={setDevicesDirty} act={runPanelCommand} terminalInstalled={state.terminalIntegration.installed} terminalSetup={openTerminal}/>}
        {retainSettings && cliSettingsState && <CliSettingsPanel suspended={managedUnavailable} selected={page === 'settings'} windowVisible={windowVisible} state={cliSettingsState} busy={busyFor('settings')} onDirtyChange={setCommonDirty} act={runPanelCommand}/>}
        {generalSettingsState && <GeneralSettings openStorage={openStorage} state={generalSettingsState} busy={busyFor('settings')} act={runPanelCommand}/>}
        <AppUpdatesPanel state={state} busy={busyFor('updates')} deferred={Boolean(state.updates.version && state.updates.version === deferredUpdate)} act={runPanelCommand} defer={deferUpdate}/>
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
      case 'launch': setLaunch(target.id, target.cwd); break;
      case 'terminal': setTerminalSetup(true); break;
      case 'terminal-selection': setTerminalSetup('focus-selection'); break;
      case 'storage': openStorage(); break;
      case 'add': openAdd('choose'); break;
      case 'help': setHelp(true); break;
      case 'refresh-all': onRefreshAll(); break;
      case 'native-cli': fire({ type: 'terminal.native' }, t("기본 CLI로 돌아갔습니다. 새로 실행하는 CLI부터 적용됩니다.")); break;
    }
  }}/></Suspense></ErrorBoundary>}
  {storage && (storageView === 'failed' ? <Modal title={t("Codex 대화 저장 공간")} close={closeStorage}>
    <p role="alert" className="inline-error">{t("저장 공간 화면을 불러오지 못했습니다. 이 창을 닫고 다시 열어 주세요.")}</p>
  </Modal> : storageView ? <ErrorBoundary inline resetKey="storage" onReset={closeStorage}><storageView.CodexStorage home={state.home} close={closeStorage}/></ErrorBoundary>
    : <div role="status" className="toast">{t("처리 중…")}</div>)}
  {help && <ErrorBoundary inline resetKey="help" onReset={() => setHelp(false)}><Suspense fallback={<ModalLoading/>}><LazyHelpCenter page={page} close={() => setHelp(false)} navigate={next => { setPage(next); setHelp(false); }}/></Suspense></ErrorBoundary>}
  {add && <ErrorBoundary inline resetKey={add.instanceId} onReset={() => closeAdd(add.instanceId)}><AddAccount key={add.instanceId} accounts={state.accounts} initial={add.initial} managedReason={managedReason} close={() => closeAdd(add.instanceId)} submit={async values => {
    const request = ++addRequest.current;
    try {
      const registered = await act({ type: 'account.add', ...values }, undefined, true) as Account;
      if (addCurrent.current?.instanceId === add.instanceId && addRequest.current === request) { closeAdd(add.instanceId); setOnboardingId(registered.id); setFilter('all'); setQuery(''); setPage('accounts', 'onboarding'); }
      else setToast({ message: t("계정을 등록했습니다.") });
    } catch (error) {
      const message = (error instanceof Error ? error.message : String(error)).replace(/^Error invoking remote method '[^']+': Error: /, '');
      if (isPostCommitAddWarning(message)) {
        if (addCurrent.current?.instanceId === add.instanceId && addRequest.current === request) {
          closeAdd(add.instanceId);
          setFilter('all'); setQuery(''); setPage('accounts');
        }
        setToast({ message, error: true });
        return;
      }
      if (addCurrent.current?.instanceId !== add.instanceId || addRequest.current !== request) {
        setToast({ message: message || t("처리하지 못했습니다. 다시 시도하세요."), error: true });
      }
      throw error;
    }
  }} busy={busyFor('account')}/></ErrorBoundary>}
  {detail && <ErrorBoundary inline resetKey={`${detail.id}:${detailInstance.current}`} onReset={() => setDetailId(null)}><AccountDetails usageFirst={usageFirst} focusSection={detailFocus} home={state.home} reviewRedemptions={() => { setDetailId(null); setPage('resets', { pendingAccount: detail.id, checkAccountFirst: true }); }} managedReason={managedReason} copyReason={copyReason} key={`${detail.id}:${detailInstance.current}`} confirm={setConfirm} accounts={state.accounts} terminalSetup={() => { setDetailId(null); setTerminalSetup(true); }} claudeUsageEnabled={state.settings.claudeUsageEnabled} settings={() => { setDetailId(null); setPage('settings', 'claude-usage'); }} account={detail} close={(() => { const owner = detailInstance.current; return () => { if (owner === detailInstance.current) setDetailId(null); }; })()} busy={busyFor(`account:${detail.id}`)} act={act} remove={() => void reviewRemoval()}/></ErrorBoundary>}
  {(terminalSetup || (terminalOwner !== undefined && requests.has(terminalOwner))) && <Modal visible={!!terminalSetup} title={t("터미널 연동")} description={t("터미널에서 쓰는 CLI 계정을 여기에서 선택하세요.")} close={() => setTerminalSetup(false)} includeNotice={terminalSetup === 'selection'} wide stickyHeader><ErrorBoundary inline resetKey={String(terminalSetup)} onReset={() => setTerminalSetup(false)}><Suspense fallback={<ModalLoading/>}><LazyTerminalIntegration state={state} nativePending={nativePending} focusSelection={terminalSetup === 'focus-selection'} reviewRedemptions={pendingAccount => { setTerminalSetup(false); setPage('resets', { pendingAccount, checkAccountFirst: true }); }} editPaths={() => { setTerminalSetup(false); setPage('settings', 'cli-paths'); }} busy={busyFor('terminal') || busyFor('separation')} act={act}/></Suspense></ErrorBoundary></Modal>}
  {switchTarget && !managedUnavailable && <ErrorBoundary inline resetKey={`${switchTarget.targetId}:${switchTarget.sessionId ?? ''}`} onReset={closeSwitch}><Suspense fallback={<ModalLoading/>}><LazySwitchPanel state={state} target={state.accounts.find(a => a.id === switchTarget.targetId) ?? null} initialSessionId={switchTarget.sessionId} close={closeSwitch} openTerminal={() => { setSwitchTarget(null); setTerminalSetup(true); }} busy={busyFor('sessions') || busyFor('terminal')} act={act}/></Suspense></ErrorBoundary>}
  {resetPicker && !managedUnavailable && <ErrorBoundary inline resetKey={resetPicker} onReset={() => finishPicker(resetPicker)}><Suspense fallback={<ModalLoading/>}><LazyManualCreditDialog key={resetPicker} accounts={state.accounts} busyAccount={busyAccount} act={act}
    close={() => finishPicker(resetPicker)} added={row => finishPicker(resetPicker, row)}/></Suspense></ErrorBoundary>}
  {launch && <ErrorBoundary inline resetKey={launchInstance.current} onReset={() => setLaunch(null)}><Suspense fallback={<ModalLoading/>}><ClockedLaunchSession key={launchInstance.current} claudeUsageEnabled={state.settings.claudeUsageEnabled} cli={state.cli} settings={() => { setLaunch(null); setPage('settings', 'cli-paths'); }} recentProjects={state.recentProjects ?? []} accounts={state.accounts} initial={launch.id} initialFolder={launch.cwd} home={state.home} close={() => setLaunch(null)} busyAccount={id => managedUnavailable || busyAccount(id)} act={act}/></Suspense></ErrorBoundary>}
  {confirm && <ErrorBoundary inline resetKey={confirm.title} onReset={() => setConfirm(null)}><Modal title={confirm.title} description={displayMessage(confirm.message)} pending={submitting} close={() => setConfirm(null)}>
    {recover === confirm.command && !submitting && <Button small data-initial-focus onClick={() => showPendingReset(recover)}>{t("확인할 리셋권 보기")}</Button>}
    {confirm.command.type === 'account.remove' && <RemovalImpact state={state} id={confirm.command.id}/>}
    <div className="modal-actions">
      <Button data-initial-focus disabled={submitting} onClick={() => setConfirm(null)}>{t("취소")}</Button>
      <Button primary danger={destructiveConfirm} busy={busyFor('id' in confirm.command ? `account:${confirm.command.id}` : confirm.command.type.split('.')[0])}
        disabled={submitting} onClick={event => { if (event.detail <= 1) void runConfirmation(confirm); }}>
        {confirm.command.type === 'reset.use' && confirm.command.expectedKey ? t("같은 요청 다시 보내기") : t("확인")}
      </Button>
    </div>
  </Modal></ErrorBoundary>}
  </div></ClockProvider></OperationNoticeDismissContext.Provider></OperationNoticeContext.Provider>;
}

function AddAccount({ initial, accounts, close, submit, busy, managedReason }: { initial: Provider | 'choose'; accounts: Account[]; close: () => void; submit: (values: { provider: Provider; name: string; existing: boolean; settingsSource?: string }) => Promise<void>; busy: boolean; managedReason?: string }) {
  const [provider, setProvider] = useState<Provider>(initial === 'choose' ? 'claude' : initial);
  const [name, setName] = useState(''); const [existing, setExisting] = useState(false); const [settingsSource, setSettingsSource] = useState(''); const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const locked = busy || saving || !!managedReason;
  const labels = accountLabels(accounts);
  const nameInput = useRef<HTMLInputElement>(null);
  const [invalidName, setInvalidName] = useState(false);
  let preview = '';
  try { preview = slugify(name); } catch { /* Show the name error only after submission. */ }
  return <Modal title={t("계정 연결")} description={t("알아보기 쉬운 이름으로 계정을 관리하세요.")} pending={saving} close={() => { if (!savingRef.current) close(); }}><form noValidate onSubmit={e => {
    e.preventDefault();
    if (saving || savingRef.current || locked) return;
    setError('');
    if (!preview) { setInvalidName(true); nameInput.current?.focus(); return; }
    savingRef.current = true;
    setSaving(true);
    void submit({ provider, name, existing, settingsSource: existing ? undefined : settingsSource || undefined }).catch(e => setError(e.message)).finally(() => { savingRef.current = false; setSaving(false); });
  }}>
    {managedReason && <p className="form-help" role="status">{managedReason}</p>}
    <div className="provider-picker">{(['claude', 'codex'] as const).map(p => <button type="button" key={p} aria-label={providerName(p)} aria-pressed={provider === p} disabled={locked} onClick={() => { if (provider !== p) { setProvider(p); setSettingsSource(''); } if (!name) nameInput.current?.focus(); }}><ProviderMark decorative provider={p}/><strong>{providerName(p)}</strong>{provider === p && <Icon name="check"/>}</button>)}</div>
    <label className="field">{t("계정 이름")}<input ref={nameInput} data-initial-focus required readOnly={saving} disabled={!!managedReason} aria-invalid={invalidName} aria-describedby={invalidName ? 'account-name-error' : undefined} maxLength={80} placeholder={t("예: personal-work")} value={name} onChange={e => { setName(e.target.value); setInvalidName(false); }}/></label>
    {invalidName && <p id="account-name-error" className="inline-error" role="alert">{t("폴더 이름으로 사용할 수 있는 계정 이름을 입력하세요.")}</p>}
    <label className="checkbox-field"><input type="checkbox" checked={existing} disabled={locked} onChange={e => { setExisting(e.target.checked); setSettingsSource(''); }}/><span>{t("현재 기본 CLI 계정 연결")}<small>{t("기존 기본 폴더를 사용합니다.")}</small></span></label>
    {!existing && <><label className="field">{t("초기 설정")}<select aria-label={t("초기 설정")} disabled={locked} value={settingsSource} onChange={e => setSettingsSource(e.target.value)}><option value="">{t("공통 설정 사용")}</option><option value="default">{t("기본 ~/.{0} 설정 가져오기", [provider])}</option>{accounts.filter(a => a.provider === provider && a.owned).map(a => <option key={a.id} value={a.id}>{t("{0} 설정 가져오기", [labels.get(a.id)])}</option>)}</select></label>{!settingsSource && <p className="form-help">{t("같은 서비스의 공통 설정과 대화를 사용합니다. 로그인은 이 계정 폴더에 저장합니다.")}</p>}{settingsSource && <p className="form-help">{provider === 'claude' ? t("모델·권한 모드·샌드박스·화면 설정과 허용·거부·확인 규칙을 한 번 복사합니다. 로그인, 대화, 프로젝트 신뢰, 환경 변수, 훅·MCP는 제외됩니다.") : t("모델·실행 승인·샌드박스·권한 프로필·에이전트 상한·화면 설정을 한 번 복사합니다. 로그인, 대화, 프로젝트 신뢰, 별도 명령 허용 규칙 파일, 사용자 에이전트 역할, 훅·MCP는 제외됩니다.")}{t(" 스킬은 설정의 공유 기능을 따릅니다.")} {t("같은 서비스에 기존 계정이 있으면 가져오기로 공통값을 변경하지 않습니다. 이미 저장한 공통값이 우선합니다.")}</p>}</>}
    <div className="folder-preview"><Icon name="folder"/><div><span>{existing ? t("연결할 폴더") : t("생성할 폴더")}</span><code>~/.{provider}{existing ? '' : `-${preview || 'account'}`}</code></div></div>
    <p className="form-help">{t("등록 후 로그인과 첫 작업 시작을 안내합니다. 이름이 겹치면 폴더에 번호가 붙습니다.")}</p>
    <div className="modal-actions">{error && <p className="inline-error" role="alert">{displayMessage(error)}</p>}<Button type="button" onClick={close}>{t("취소")}</Button><Button type="submit" primary icon="plus" disabled={!!managedReason || saving} busy={busy || saving}>{t("계정 등록")}</Button></div>
  </form></Modal>;
}
function useAccountField<T>(stored: T, displayed: string) {
  const [draft, setDraft] = useState<{ original: T; value: string }>();
  function edit(value: string) {
    setDraft(previous => value === displayed ? undefined : { original: previous ? previous.original : stored, value });
  }
  return { value: draft?.value ?? displayed, edit, original: draft ? draft.original : stored };
}

function AccountDetails({ usageFirst, focusSection, home, reviewRedemptions, managedReason, copyReason, accounts, account: a, now: explicitNow, close, busy, act, remove, claudeUsageEnabled, settings, terminalSetup, confirm }: { usageFirst?: boolean; focusSection?: DetailFocusSection; home: string; reviewRedemptions: () => void; managedReason?: string; copyReason?: string; confirm: (value: Confirmation) => void; accounts: Account[]; terminalSetup: () => void; claudeUsageEnabled: boolean; settings: () => void; account: Account; now?: number; close: () => void; busy: boolean; act: (c: Command, s?: string, callerHandlesError?: boolean) => Promise<unknown>; remove: () => void }) {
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
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const managedUnavailable = !!managedReason;
  const locked = managedUnavailable || saving;
  const nameInput = useRef<HTMLInputElement>(null);
  const renewalInput = useRef<HTMLInputElement>(null);
  const scheduleModel = useRef<HTMLInputElement>(null);
  const usageSectionRef = useRef<HTMLDivElement>(null);
  const scheduleSectionRef = useRef<HTMLDivElement>(null);
  const rememberRun = useAccountChoiceFocus(() => document.getElementById('schedule-run'));
  const [nameError, setNameError] = useState('');
  const [modelError, setModelError] = useState('');
  const [renewalError, setRenewalError] = useState(() => { try { calendarTimestamp(calendarDate(a.renewalAt)); return ''; } catch (error) { return (error as Error).message; } });
  const [scheduleBase, setScheduleBase] = useState(() => scheduleExpectation(a.schedule));
  const scheduleDirty = model !== scheduleBase.model || enabled !== scheduleBase.enabled;
  const scheduleConflict = scheduleDirty && !scheduleMatches(a.schedule, scheduleBase);
  const dirty = name.value !== a.name || renewal.value !== calendarDate(a.renewalAt) || renewalBadInput || scheduleDirty;
  useEffect(() => {
    if (!dirty && confirmDiscard) setConfirmDiscard(false);
  }, [dirty, confirmDiscard]);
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
  const requestClose = () => {
    if (saving || savingRef.current) { close(); return; }
    if (dirty) {
      if (confirmDiscard) close();
      else setConfirmDiscard(true);
      return;
    }
    close();
  };
  useEffect(() => {
    if (!scheduleDirty) { setModel(a.schedule.model); setEnabled(a.schedule.enabled); setScheduleBase(scheduleExpectation(a.schedule)); }
  }, [a.schedule, scheduleDirty]);
  const [reconnect, setReconnect] = useState<ProfileReconnect | null>(null);
  const [acceptBackup, setAcceptBackup] = useState(false);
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
  const windows = displayUsageWindows(a, { now, claudeUsageEnabled }), usageDisabled = a.provider === 'claude' && !claudeUsageEnabled;
  const { status: quotaStatus } = accountQuotas(a, { now, claudeUsageEnabled });
  const accessReason = codexAccessBlockReason(a);
  const fire = (c: Command, s?: string) => { void act(c, s).catch(() => {}); };
  const runExpectation = scheduleExpectation(a.schedule);
  function runOnce() {
    const command = { type: 'schedule.run' as const, id: a.id, expected: runExpectation };
    if (a.schedule.state !== 'uncertain') { fire(command); return; }
    confirm({
      title: t("개시 메시지를 다시 보낼까요?"),
      message: t("이전 메시지가 전송됐을 수 있습니다. 사용량과 대화를 확인한 뒤 한 번 더 보낼 때만 확인하세요."),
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
    if (command.schedule && enabled && scheduleBase.state === 'uncertain') {
      confirm({ title: t("자동 개시를 다시 켤까요?"), message: t("이전 전송 결과를 사용량과 대화에서 확인한 뒤 다시 켜세요."), command: { ...command, schedule: { ...command.schedule, acknowledgeUncertain: true } }, onSuccess: close, onPending: value => { savingRef.current = value; setSaving(value); } }); return;
    }
    savingRef.current = true;
    setSaving(true);
    try { await act(command, t("계정 설정을 저장했습니다.")); savingRef.current = false; close(); } catch { savingRef.current = false; setSaving(false); }
  }
  const status = usageStatus(a, now);
  const retryAt = usageRetryAt(a.usage, now);
  const scheduleReason = scheduleEnableReason(a, claudeUsageEnabled);
  const usageRefreshTitle = managedReason || (retryAt ? displayMessage(a.usage.error) || t("조회 대기 중입니다. 안내된 시각 이후 자동으로 다시 확인합니다.") : undefined);
  const runDisabledTitle = managedReason || displayMessage(scheduleReason) || undefined;
  const removeDisabledTitle = managedReason || (a.pendingRedemption ? t("리셋 결과가 확인되지 않았습니다. 등록 이메일과 로그인 폴더를 확인하고 원래 계정과 작업 공간으로 로그인하세요. 리셋권 화면에서 먼저 ‘계정만 조회’를 누르세요.") : undefined);
  const modelSuggestions = [...new Set(SUGGESTED_MODELS[a.provider])];
  const usage = <>
    <div ref={usageSectionRef} tabIndex={-1} data-focus="detail-usage" className="detail-section compact">
      <div className="section-heading">
        <h3>{t("서버에서 제공한 사용량")}</h3>
        <div className="row-controls">
          {a.provider === 'claude' && !claudeUsageEnabled && <Button type="button" small onClick={settings}>{t("사용량 조회 켜기")}</Button>}
          <Button type="button" small icon="refresh" disabled={busy || locked || !!retryAt} title={usageRefreshTitle} onClick={() => fire({ type: 'account.refresh', id: a.id })}>{t("사용량 새로고침")}</Button>
        </div>
      </div>
      {accessReason && <p className="inline-error" role="status">{displayMessage(accessReason)}</p>}
      {status !== 'ready' && <p className="inline-error">{displayMessage(usageStatusLabel[status])}{t(" · 이전 사용량을 현재 잔여량으로 표시하지 않습니다.")}</p>}
      {(a.authError || a.usage.error) && <p className="inline-error">{displayMessage(a.authError ?? a.usage.error)}</p>}
      {windows.length ? windows.map(w => <Meter key={w.key} window={w} label={displayMessage(w.label)} now={now} status={quotaStatus}/>) : <p>{usageDisabled ? t("설정에서 Claude 사용량 조회를 켜면 잔여량을 표시합니다.") : retryAt ? t("조회 대기 중입니다. 안내된 시각 이후 자동으로 다시 확인합니다.") : t("사용량을 아직 확인하지 못했습니다. 새로고침으로 조회하세요.")}</p>}
    </div>
    <div className="detail-evidence" style={{ marginTop: 'var(--dos-space-5)', paddingTop: 'var(--dos-space-4)' }}>
      <code title={a.directory}>{displayPath(a.directory, home)}</code>
      <span>{t("마지막 사용량 조회: ")}{date(a.usage.updatedAt)}{a.usage.updatedAt && now - a.usage.updatedAt > 300000 ? t(" · 새로고침 권장") : ''}</span>
    </div>
  </>;
  const footer = confirmDiscard ? <div role="status" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 'var(--dos-space-4)' }}>
    <span>{t("저장하지 않은 변경 사항이 있습니다. 저장하지 않고 닫을까요?")}</span>
    <div className="row-controls">
      <Button type="button" small autoFocus onClick={() => setConfirmDiscard(false)}>{t("취소")}</Button>
      <Button type="button" small primary danger onClick={close}>{t("닫기")}</Button>
    </div>
  </div> : <div className="modal-actions" style={{ marginTop: 0 }}>
    <button type="button" className="text-button danger danger-text" disabled={busy || locked || !!a.pendingRedemption} title={removeDisabledTitle} onClick={remove}>{t("목록에서 제거")}</button>
    <Button type="button" disabled={saving} onClick={requestClose}>{t("취소")}</Button>
    <Button primary type="submit" form={formId} disabled={locked || !dirty} busy={busy || saving}>{t("설정 저장")}</Button>
  </div>;
  return <Modal title={accountLabel(a, accounts)} description={`${providerName(a.provider)} · ${a.email ?? authLabel(a)}`} pending={saving} allowCloseWhilePending dirty={dirty} close={requestClose} wide stickyHeader footer={footer}>
    {a.pendingRedemption && <p className="form-help" role="status">{displayMessage(missingResetOwner(a)) || t("리셋 결과가 확인되지 않았습니다. 등록 이메일과 로그인 폴더를 확인하고 원래 계정과 작업 공간으로 로그인하세요. 리셋권 화면에서 먼저 ‘계정만 조회’를 누르세요.")} <Button small disabled={busy || locked} onClick={reviewRedemptions}>{t("확인할 리셋권 보기")}</Button></p>}
    {usage}
    <div className="detail-toolbar detail-section compact" style={{ flexDirection: 'column', gap: 'var(--dos-space-4)' }}>
      <div style={{ display: 'grid', gap: 'var(--dos-space-2)' }}>
        <small style={{ color: 'var(--dos-text-muted)', fontSize: 'var(--dos-text-xs)', fontWeight: 'var(--dos-weight-medium)' }}>{t("기본 작업")}</small>
        <div className="row-controls" style={{ flexWrap: 'wrap' }}>
          <Button type="button" small icon="copy" disabled={busy || locked || !!copyReason} title={copyReason} onClick={() => fire({ type: 'terminal.copyCommand', id: a.id }, t("실행 명령을 복사했습니다. 원하는 터미널에 붙여넣으세요."))}>{t("이 계정 실행 명령 복사")}</Button>
          <Button type="button" small icon="history" disabled={busy || locked || !!copyReason} title={copyReason} onClick={() => fire({ type: 'terminal.copyCommand', id: a.id, resume: true }, t("이 계정의 대화 목록을 여는 명령을 복사했습니다. 원하는 터미널에 붙여넣으세요."))}>{t("대화 이어가기 명령 복사")}</Button>
          <Button type="button" small icon="terminal" onClick={terminalSetup}>{t("터미널 기본 계정 선택")}</Button>
        </div>
      </div>
      <div style={{ display: 'grid', gap: 'var(--dos-space-2)' }}>
        <small style={{ color: 'var(--dos-text-muted)', fontSize: 'var(--dos-text-xs)', fontWeight: 'var(--dos-weight-medium)' }}>{t("관리 및 인증")}</small>
        <div className="row-controls" style={{ flexWrap: 'wrap' }}>
          <Button type="button" small icon="folder" onClick={() => fire({ type: 'account.folder', id: a.id })}>{t("폴더 열기")}</Button>
          <Button type="button" small icon="external" disabled={busy || locked} title={t("웹 창은 CLI와 별도로 로그인합니다. 계정별 브라우저 프로필을 사용하며 Chrome·Brave·Arc·Edge 등 Chromium 브라우저가 필요합니다.")} onClick={() => fire({ type: 'account.usagePage', id: a.id })}>{t("계정별 웹 창")}</Button>
          <Button type="button" small icon="link" disabled={busy || locked} onClick={() => fire({ type: a.owned ? 'account.login' : 'account.refresh', id: a.id })} title={!a.owned ? t("기본 계정의 로그인은 원래 CLI에서 갱신한 뒤 계정을 새로고침하세요.") : undefined}>{a.owned ? t("다시 로그인") : t("계정 상태 다시 확인")}</Button>
        </div>
      </div>
    </div>
    <form id={formId} noValidate onSubmit={save} className="detail-section compact"><h3 style={{ marginBottom: 'var(--dos-space-5)' }}>{t("기본")}</h3><div className="form-grid"><label className="field">{t("표시 이름")}<input ref={nameInput} required maxLength={80} disabled={locked} value={name.value} aria-invalid={!!nameError} aria-describedby={nameError ? "account-detail-name-error" : undefined} onChange={e => { name.edit(e.target.value); setNameError(''); }}/>{nameError && <p id="account-detail-name-error" className="inline-error" role="alert">{nameError}</p>}</label><label className="field">{t("구독 갱신일 · 수동 기록")}<input disabled={locked} ref={renewalInput} lang={intlLocale()} aria-label={t("구독 갱신일 · 수동 기록")} type="date" min={CALENDAR_DATE_MIN} max={CALENDAR_DATE_MAX} value={renewal.value} aria-invalid={!!renewalError} aria-describedby={renewalError ? "renewal-error" : undefined} onInput={e => setRenewalBadInput(e.currentTarget.validity.badInput)} onChange={e => { renewal.edit(e.target.value); setRenewalBadInput(e.currentTarget.validity.badInput); setRenewalError(''); }}/><small>{t("달력 아이콘으로 선택하거나 표시된 날짜 형식에 맞춰 입력하세요.")}</small>{renewalError && <p id="renewal-error" className="inline-error" role="alert">{displayMessage(renewalError)}</p>}</label></div><div ref={scheduleSectionRef} className="detail-section compact"><h3><Icon name="clock"/>{t("자동 개시")}</h3><p>{t("리셋 후 짧은 대화를 전송하고 다음 리셋 시각을 확인합니다.")}</p><label className="field">{t("개시 모델")}<input className="input-mono" required maxLength={100} list={modelListId} ref={scheduleModel} disabled={locked} value={model} aria-invalid={!!modelError} aria-describedby={modelError ? "schedule-model-error" : undefined} onChange={e => { setModel(e.target.value); setModelError(''); }} placeholder={a.provider === 'claude' ? DEFAULT_CLAUDE_AUTOMATION_MODEL : DEFAULT_CODEX_AUTOMATION_MODEL}/><datalist id={modelListId}>{modelSuggestions.map(item => <option key={item} value={item}/>)}</datalist>{modelError && <p id="schedule-model-error" className="inline-error" role="alert">{modelError}</p>}</label><label className="checkbox-field"><input type="checkbox" checked={enabled} disabled={busy || locked || (!enabled && !!scheduleReason)} onChange={e => setEnabled(e.target.checked)}/><span>{a.provider === 'claude' ? t("5시간 자동 개시") : t("주간 자동 개시")}<small>{displayMessage(scheduleReason) || (a.schedule.enabled ? t("다음 예약: {0}", [date(a.schedule.nextRunAt)]) : t("예약 없음"))}</small></span></label>{a.schedule.error && <p className="inline-error">{displayMessage(a.schedule.error)}</p>}{scheduleConflict && <p className="inline-error" role="alert">{t("자동 개시 상태가 변경됐습니다. 예약 편집을 취소하고 최신 상태에서 다시 설정하세요.")}</p>}<div className="row-controls">{scheduleDirty && <Button type="button" small disabled={locked} onClick={() => { setModel(a.schedule.model); setEnabled(a.schedule.enabled); setScheduleBase(scheduleExpectation(a.schedule)); setModelError(''); scheduleModel.current?.focus(); }}>{t("예약 편집 취소")}</Button>}<Button key={JSON.stringify(runExpectation)} id="schedule-run" onKeyDown={preventScheduleRepeat} onFocus={rememberRun} onBlur={rememberRun} type="button" small icon="play" disabled={busy || locked || !!scheduleReason} title={runDisabledTitle} onClick={runOnce}>{t("지금 한 번 개시")}</Button></div><p className="form-help">{t("저장된 개시 모델({0})로 메시지 1회를 전송하며 구독 사용량이 소모됩니다.", [a.schedule.model])}</p></div></form>
    {managedUnavailable ? <p role="status" className="form-help">{managedReason}</p> : <div className="detail-section compact"><WorkspaceConflictPanel accountId={a.id} busy={busy || locked} act={act} onPending={setSaving}/></div>}
    {a.owned && !managedUnavailable && (!a.identity?.trim() && !a.email?.trim()
      ? <p className="form-help">{t("저장된 계정 ID와 이메일이 모두 없어 로그인 폴더를 다시 연결할 수 없습니다.")}</p>
      : <details className="detail-section compact">
      <summary>{t("로그인 폴더 다시 연결")}</summary>
      <p className="form-help">{t("등록된 폴더를 읽고 기존 계정 신원과 일치하는지 확인합니다. 로그인 파일을 교체하거나 삭제하지 않습니다.")}</p>
      <Button small disabled={busy || locked} aria-describedby={reconnectError ? 'reconnect-error' : undefined} onClick={() => {
        setReconnect(null); setAcceptBackup(false); setReconnectError('');
        void act({ type: 'account.reconnect.preview', id: a.id }, undefined, true).then(value => setReconnect(value as ProfileReconnect)).catch(failure => setReconnectError(failure.message));
      }}>{t("연결 폴더 검사")}</Button>
      {reconnect && <div><code title={reconnect.directory}>{displayPath(reconnect.directory, home)}</code><p>{reconnect.identity}</p>{a.provider === 'codex' && a.email && a.identity === a.email && a.usage.codexAccess?.accountId && <p className="form-help">{t("같은 이메일과 작업 공간에서 고유 계정 ID가 확인되면 다시 연결할 때 해당 ID를 사용합니다.")}</p>}
        {reconnect.backup && <>
          <p className="form-help">{t("작업 공간 보관 폴더가 바뀌었습니다. 파일 {0}개 중 공통본과 다르거나 공통본이 없는 파일이 {1}개입니다.", [reconnect.backup.files, reconnect.backup.differences])}</p>
          <code title={reconnect.backup.directory}>{displayPath(reconnect.backup.directory, home)}</code>
          <label className="checkbox-field"><input type="checkbox" checked={acceptBackup} disabled={busy || locked} onChange={event => setAcceptBackup(event.target.checked)}/>
            <span>{t("보관 사본의 출처와 내용을 확인했습니다. 공통 파일을 교체하지 않고 이 사본을 다시 연결합니다.")}</span></label>
        </>}
        <Button small disabled={busy || locked || !!reconnect.backup && !acceptBackup}
          title={managedReason || (reconnect.backup && !acceptBackup ? t("보관 사본의 출처와 내용을 확인했습니다. 공통 파일을 교체하지 않고 이 사본을 다시 연결합니다.") : undefined)}
          onClick={() => {
          setReconnectError('');
          void act({ type: 'account.reconnect.apply', id: a.id, revision: reconnect.revision, ...(reconnect.backup ? { acceptBackup } : {}) }, t("기존 로그인 폴더 연결을 확인했습니다."), true)
            .then(() => setReconnect(null)).catch(failure => { setReconnect(null); setReconnectError(failure.message); });
        }}>{t("확인한 폴더 다시 연결")}</Button>
      </div>}
      {reconnectError && <div id="reconnect-error" ref={reconnectAlert} className="inline-error" role="alert">{displayMessage(reconnectError)}</div>}
    </details>)}
    {a.owned && !managedUnavailable && <details className="detail-section compact"><summary>{t("다른 계정의 실행 권한 가져오기")}</summary><ProfilePermissions account={a} accounts={accounts} busy={busy || locked} act={act}/></details>}
    <details className="detail-section compact"><summary>{t("리셋권 수동 등록")}</summary><ErrorBoundary inline><Suspense fallback={<ModalLoading/>}><LazyManualCreditForm account={a} busy={busy || locked} act={act} onSaving={setSaving}/></Suspense></ErrorBoundary></details>
  </Modal>;
}
const AppearancePanel = memo(function AppearancePanel({ state, busy, onDirtyChange, act }: { state: Pick<Snapshot, 'appearance'>; busy: boolean; onDirtyChange?: (dirty: boolean) => void; act: (c: Command, s?: string, callerHandlesError?: boolean) => Promise<unknown> }) {
  const options = (value: AppearanceOptions): AppearanceOptions => ({ mode: value.mode, density: value.density, reduceMotion: value.reduceMotion });
  const matches = (first: AppearanceOptions, second: AppearanceOptions) => first.mode === second.mode && first.density === second.density && first.reduceMotion === second.reduceMotion;
  const [draft, setDraft] = useState(() => options(state.appearance));
  const [dirty, setDirty] = useState(false), [saving, setSaving] = useState(false), [error, setError] = useState('');
  useEffect(() => {
    onDirtyChange?.(dirty);
    return () => { onDirtyChange?.(false); };
  }, [dirty, onDirtyChange]);
  const current = useRef(draft), revision = useRef(0), request = useRef(0), saved = useRef(draft), observedRevision = useRef(0);
  const editing = useRef(false), submitting = useRef(false);
  useEffect(() => {
    observedRevision.current++; saved.current = options(state.appearance);
    if (!editing.current && !submitting.current) { current.current = saved.current; setDraft(saved.current); }
  }, [state.appearance.mode, state.appearance.density, state.appearance.reduceMotion, state.appearance.digest]);
  useEffect(() => () => { request.current++; }, []);
  const edit = (next: Partial<AppearanceOptions>) => {
    current.current = { ...current.current, ...next }; revision.current++; editing.current = true;
    setDraft(current.current); setDirty(true); setError('');
  };
  const cancel = () => { current.current = saved.current; revision.current++; editing.current = false; setDraft(saved.current); setDirty(false); setError(''); };
  async function save(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (submitting.current) return;
    const submitted = { ...current.current }, submittedRevision = revision.current, owner = ++request.current;
    const observed = observedRevision.current;
    submitting.current = true; setSaving(true); setError('');
    const acknowledge = (committed: Snapshot) => {
      if (request.current !== owner || !matches(committed.appearance, submitted) || committed.appearance.error && !committed.appearance.savedWithWarning) return;
      if (observedRevision.current === observed) saved.current = options(committed.appearance);
      if (revision.current === submittedRevision) { current.current = saved.current; editing.current = false; setDraft(saved.current); setDirty(false); }
    };
    try { acknowledge(await act({ type: 'appearance.update', appearance: submitted }, t("화면 설정을 적용했습니다."), true) as Snapshot); }
    catch (failure) {
      const caughtMessage = failure instanceof Error ? failure.message.replace(/^Error invoking remote method '[^']+': Error: /, '') : '';
      try {
        const snapshot = await window.relay.invoke({ type: 'snapshot' }) as Snapshot;
        if (snapshot.appearance.savedWithWarning) acknowledge(snapshot);
        else if (!snapshot.appearance.error && request.current === owner) {
          setError(caughtMessage || t("저장된 화면 설정을 확인하지 못했습니다. 다시 저장하거나 앱을 다시 시작하세요."));
        }
      } catch {
        if (request.current === owner) setError(caughtMessage || t("저장된 화면 설정을 확인하지 못했습니다. 다시 저장하거나 앱을 다시 시작하세요."));
      }
    } finally { if (request.current === owner) { submitting.current = false; setSaving(false); } }
  }
  const restartRequired = state.appearance.recovery === 'restart';
  return <form className="settings-panel panel appearance-panel" onSubmit={save}><h2 data-focus="appearance" tabIndex={-1}>{t("화면")}</h2><p>{t("편안하게 머물 수 있는 작업 공간으로 조절하세요.")}</p><div className="form-grid"><label className="field">{t("테마")}<select aria-label={t("테마")} value={draft.mode} onChange={e => edit({ mode: e.target.value as AppearanceOptions['mode'] })}><option value="dark">{t("다크")}</option><option value="light">{t("라이트")}</option><option value="system">{t("시스템 설정")}</option></select></label><label className="field">{t("화면 밀도")}<select aria-label={t("화면 밀도")} value={draft.density} onChange={e => edit({ density: e.target.value as AppearanceOptions['density'] })}><option value="compact">{t("촘촘하게")}</option><option value="comfortable">{t("편안하게")}</option><option value="spacious">{t("여유롭게")}</option></select></label></div><label className="checkbox-field"><input type="checkbox" checked={draft.reduceMotion} onChange={e => edit({ reduceMotion: e.target.checked })}/><span>{t("움직임 줄이기")}</span></label>{dirty && <p className="form-help" role="status">{t("아직 저장하지 않은 화면 설정이 있습니다.")}</p>}{state.appearance.error && <p className="inline-error" role={state.appearance.savedWithWarning ? "status" : "alert"}>{displayMessage(state.appearance.error)}</p>}{error && <p className="inline-error" role="alert">{displayMessage(error)}</p>}{state.appearance.recovery === "save" && <p className="form-help">{t("기본 화면을 적용했습니다. 원하는 화면 설정을 저장하면 복구됩니다.")}</p>}{restartRequired && <div className="detail-section"><p className="form-help">{t("안내된 원본과 저장 폴더를 복구한 뒤 앱을 다시 시작하세요. 다시 시작하면 앱에서 실행한 작업이 종료됩니다.")}</p><Button type="button" small onClick={() => { void act({ type: 'storage.folder' }).catch(() => {}); }}>{t("상태 폴더 열기")}</Button><Button type="button" small onClick={() => { void act({ type: 'app.restart' }).catch(() => {}); }}>{t("앱 다시 시작")}</Button></div>}<div className="modal-actions">{dirty && <Button type="button" disabled={saving} onClick={cancel}>{t("화면 편집 취소")}</Button>}<Button primary type="submit" disabled={restartRequired || (!dirty && state.appearance.recovery !== 'save')} busy={busy || saving}>{t("화면 설정 저장")}</Button></div></form>;
});
