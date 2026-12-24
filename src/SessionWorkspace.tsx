import { createPortal } from 'react-dom';
import { managedWorkReason } from '../shared/settings-availability';
import { backgroundJobs } from '../shared/background-work';
import { displayPath } from '../shared/display-path';
import { basicLimits, stoppingLimits, useNow } from './AccountUsage';
import { quotaReading } from '../shared/usage-windows';
import { t, displayMessage, formatCompactResetTime, formatLastUsed, formatShortDateTime, intlLocale, useLocale } from './i18n';
import { memo, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { Account, Command, ManagedSession, Snapshot, UsageWindow } from '../shared/types';
import { keyboardTaken, useActionFocus } from './action-focus';
import { Button } from './Button';
import { NoResults } from './Empty';
import { DistinctText, distinctFrom } from './DistinctText';
import { remainingLimits } from './LaunchAccounts';
import { ConflictAction } from './ConflictAction';
import { Icon, ProviderMark } from './icons';
import { LoginSession } from './LoginSession';
import { confirmationName } from './operation-name';
import { Modal } from './Modal';
import { focusTerminal, loadTerminal, TerminalLoader, TerminalShortcut } from './TerminalLoader';
import { accountFolderHint, accountLabels, accountOrganization } from '../shared/account-label';
import { reconcileTerminalInputs } from './terminal-input';
import { switchReferences } from '../shared/switch-operation';
import { ended, lastUsed, newestFirst, sessionDisplayName, sessionLabel as label, sessionTone, shownState, workIdMatcher, workMarkerIds } from './session-label';
import { workStartBlock, workStartReason } from '../shared/work-availability';
import { projectUnavailable } from '../shared/operation-error';

const preloadTerminal = () => { void loadTerminal(); };
const escapeSessionId = (value: string) => typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
  ? CSS.escape(value) : value.replace(/["\\]/g, '\\$&');

// A held Enter can follow focus both into the dialog and back to its opener.
function preventConfirmationRepeat(event: React.KeyboardEvent) {
  if (event.key === 'Enter' && event.repeat && !event.nativeEvent.isComposing) event.preventDefault();
}

type SessionConfirmation = {
  title: string; message: string;
  command: Extract<Command, { type: 'session.stop' | 'session.remove' | 'session.restart' | 'session.relocate' }> | null;
  folders?: { from: string; to: string };
  ids?: string[];
  confirmedRemovals?: number;
};

// A removal can be visible in readback even when the command reported a
// directory sync warning. Never expand a retry to newly archived sessions.
export function reconcileSessionConfirmation(current: SessionConfirmation, eligible: Pick<ReadonlySet<string>, 'has'>) {
  if (current.command) return eligible.has(current.command.id) ? current : null;
  if (!current.ids?.length) return null;
  if (current.ids.every(id => eligible.has(id))) return current;
  const ids = current.ids.filter(id => eligible.has(id));
  return ids.length ? { ...current, ids } : null;
}

const failureMessage = (error: unknown) => error instanceof Error ? error.message : t("작업을 완료하지 못했습니다. 다시 시도해 주세요.");

type SessionView = 'work' | 'all' | 'archived';

/** `about` names work that has left the list since. */
type Failure = { message: string; at: number; about?: string };

function FailureNotice({ failure: { message, about }, accountId, close, className = '' }: { failure: Failure; accountId?: string; close: () => void; className?: string }) {
  return <div className={`inline-error screen-error ${className}`} role="alert">
    <p>{about && <strong>{about} · </strong>}{displayMessage(message)}</p>
    <ConflictAction message={message} accountId={accountId}/>
    <button type="button" className="icon-button" aria-label={t("오류 닫기")} title={t("오류 닫기")} onClick={close}><Icon name="close"/></button>
  </div>;
}

const serviceName = (session: ManagedSession) => session.provider === 'claude' ? 'Claude Code' : 'Codex';
// A row of finished work shows when it was last used instead of its state.
const shownDate = (session: ManagedSession, now: number) => session.kind === 'work' && session.state === 'stopped' ? formatLastUsed(lastUsed(session), now) : undefined;

/** Search finds work by every phrase on its row, and by the full folder path. */
export function sessionSearchText(accountsById: ReadonlyMap<string, Snapshot['accounts'][number]>, labels: ReadonlyMap<string, string>, home: string, now: number, waiting?: readonly string[]) {
  const statuses = new Map<string, string>();
  return (session: ManagedSession) => {
    const account = accountsById.get(session.accountId);
    const state = session.kind === 'login' && session.loginState ? 'login:' + session.loginState : shownState(session, waiting);
    if (!statuses.has(state)) statuses.set(state, label(session, waiting));
    const identity = labels.get(session.accountId);
    return [sessionDisplayName(session), session.cwd, displayPath(session.cwd, home), account ? account.name : t("제거된 계정"), account?.email, serviceName(session), shownDate(session, now), statuses.get(state), identity !== account?.name ? identity : ''].join(' ').normalize('NFKC').toLocaleLowerCase();
  };
}

function matchSession(needle: string) {
  // A displayed ID can outlive the duplicate that made it visible.
  const byId = workIdMatcher(needle);
  return (session: ManagedSession, text: string) => text.includes(needle) || (session.kind === 'work' && byId?.(session.id));
}

function canClean(session: ManagedSession, referenced: ReadonlySet<string>) {
  return session.archivedAt && ended(session) && session.loginState !== 'checking' && !referenced.has(session.id);
}

// A command reply can arrive before React commits the matching state event.
function narrowPending(pending: Set<string>, snapshot: Snapshot, needle: string) {
  const { referenced } = switchReferences(snapshot.switchOperations);
  const matches = matchSession(needle);
  const text = needle && sessionSearchText(new Map(snapshot.accounts.map(a => [a.id, a])), accountLabels(snapshot.accounts), snapshot.home, Date.now(), snapshot.waitingSessions);
  const missing = new Set(pending);
  for (const session of snapshot.sessions) {
    if (!missing.has(session.id) || !canClean(session, referenced)) continue;
    if (!text || matches(session, text(session))) missing.delete(session.id);
  }
  for (const id of missing) pending.delete(id);
}

// Zoom can reflow the toolbar while the same button still has keyboard focus.
function keepReconnectVisible(button: HTMLButtonElement) {
  if (!button.matches(':focus-visible')) return;
  const held = new AbortController(), options = { signal: held.signal, passive: true };
  let scroll = window.scrollY;
  const stop = () => { observer.disconnect(); held.abort(); };
  const reveal = () => {
    if (document.activeElement !== button || document.hidden || !document.hasFocus() ||
        keyboardTaken()) return stop();
    const bounds = button.getBoundingClientRect();
    if (bounds.top < 0 || bounds.bottom > window.innerHeight)
      button.scrollIntoView({ block: 'center', inline: 'nearest' });
    scroll = window.scrollY;
  };
  const observer = new ResizeObserver(reveal);
  observer.observe(button.closest('.terminal-toolbar') ?? button);
  window.addEventListener('resize', reveal, options);
  window.addEventListener('scroll', () => { if (window.scrollY !== scroll) stop(); }, options);
  for (const event of ['blur', 'wheel']) window.addEventListener(event, stop, options);
  document.addEventListener('visibilitychange', stop, options);
  button.addEventListener('blur', stop, options);
}

// The observer can outlive several history revisions while the search and tab stay the same.
function useSessionViewport(virtual: boolean, view: SessionView, needle: string) {
  const list = useRef<HTMLDivElement>(null);
  const plainTop = useRef<number | null>(null);
  const [viewport, setViewport] = useState({ top: 0, height: 0, row: 1 });
  function measure() {
    const el = list.current;
    if (!el) return;
    if (!virtual) { plainTop.current = el.scrollTop; return; }
    const row = el.querySelector<HTMLElement>('.session-item')?.offsetHeight;
    if (!row || !el.clientHeight) return;
    const top = Math.floor((plainTop.current ?? el.scrollTop) / row), height = el.clientHeight;
    setViewport(previous => previous.top === top && previous.height === height && previous.row === row ? previous : { top, height, row });
  }
  useLayoutEffect(() => {
    plainTop.current = null;
    if (list.current) list.current.scrollTop = 0;
  }, [view, needle]);
  useLayoutEffect(() => {
    measure();
    if (!list.current || !virtual) return;
    const observer = new ResizeObserver(measure); observer.observe(list.current);
    return () => observer.disconnect();
  }, [virtual, view, needle]);
  useLayoutEffect(() => {
    // When a plain list grows, replacing its rows can clamp the browser's
    // scroll position. Restore it once the spacers use the measured height.
    const el = list.current;
    if (!virtual || !el || plainTop.current === null || viewport.top !== Math.floor(plainTop.current / viewport.row) ||
        viewport.row !== el.querySelector<HTMLElement>('.session-item')?.offsetHeight) return;
    el.scrollTop = plainTop.current;
    plainTop.current = null;
    measure();
  }, [virtual, viewport]);
  function measureSelection() {
    plainTop.current = null;
    measure();
  }
  return { list, viewport, measure, measureSelection };
}

function TerminalReturn({ slot, panel, session, account, home, marker }: {
  slot: React.RefObject<HTMLSpanElement | null>; panel: React.RefObject<HTMLDivElement | null>;
  session: ManagedSession; account: string; home: string; marker?: string;
}) {
  const name = sessionDisplayName(session), title = `${name} · ${account} · ${displayPath(session.cwd, home)} · ${marker ?? '#' + session.id.slice(-8)}`;
  const [container, setContainer] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => { setContainer(slot.current); }, [slot]);
  const button = useRef<HTMLButtonElement>(null);
  const pressed = useRef<string | null>(null);
  useLayoutEffect(() => {
    const trigger = button.current;
    return () => {
      if (trigger === document.activeElement) trigger?.closest('header')?.querySelector('h1')?.focus({ preventScroll: true });
    };
  }, [container]);
  const focus = () => {
    if (document.hidden || !document.hasFocus() || keyboardTaken()) return;
    const work = panel.current;
    const group = work?.querySelector<HTMLElement>(':scope > [role=group]');
    if (!work || !group?.getClientRects().length) return;
    const input = !group.querySelector(':scope > .terminal-error') && group.querySelector('textarea');
    // Keep the target and the prompt together. Prioritize the prompt when they cannot fit.
    const bounds = work.getBoundingClientRect();
    const screen = group.querySelector('.xterm-screen') ?? group;
    if (bounds.height <= window.innerHeight) work.scrollIntoView({ block: 'center' });
    else if (screen.getBoundingClientRect().bottom - bounds.top <= window.innerHeight) work.scrollIntoView({ block: 'start' });
    else group.scrollIntoView({ block: 'center' });
    (input || group).focus();
  };
  return container && createPortal(<button ref={button} className="button terminal-return" title={title}
    aria-label={t("터미널로 이동")} aria-description={title} onClick={focus}
    onBlur={() => { pressed.current = null; }}
    onKeyDown={event => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      // Transfer on release so holding Enter cannot submit a waiting prompt.
      event.preventDefault();
      if (!event.repeat) pressed.current = event.nativeEvent.isComposing || event.metaKey || event.altKey || event.ctrlKey ? null : event.key;
    }}
    onKeyUp={event => {
      if (pressed.current !== event.key) return;
      pressed.current = null;
      if (!event.nativeEvent.isComposing && event.currentTarget === document.activeElement) focus();
    }}>
    <Icon name="terminal"/><span>{t("터미널로 이동")}</span><small>{name}</small><Icon name="arrow-right"/>
  </button>, container);
}

const limitNames = (limits: UsageWindow[]) => limits.map(limit => displayMessage(limit.label)).join(' · ');

/** Running work gets its warning in this line, because another line would resize the terminal. */
function WorkLimits({ account, running }: { account: Account; running: boolean }) {
  const now = useNow(), limits = basicLimits(account, now), stopping = running ? stoppingLimits(account, now) : [];
  if (!stopping.length) return limits && <span>{remainingLimits(limits)}</span>;
  const text = [...new Set([...stopping, limits?.short, limits?.weekly])].filter(limit => !!limit).map(limit => {
    const left = [displayMessage(limit.label), quotaReading(limit.usedPercent).percent];
    return stopping.includes(limit) && limit.resetsAt !== null ? t("{0} {1} 남음 · 리셋 {2}", [...left, formatCompactResetTime(limit.resetsAt)]) : t("{0} {1} 남음", left);
  }).join(' · ');
  return <span className="usage-state warning" title={`${t("{0} 한도가 소진된 계정입니다. 리셋 전에는 응답을 받지 못합니다.", [limitNames(stopping)])} ${text}`}>
    <Icon name="alert" className="quota-urgency-icon"/>{text}
  </span>;
}

// The clock ends this state when the limit resets.
function LimitedAccount({ account, children }: { account?: Account; children: (limited: boolean) => ReactNode }) {
  const now = useNow();
  return children(!!account && stoppingLimits(account, now).length > 0);
}

// The clock removes this notice when the limit resets.
/** The same search and paths as in the settings, where the work is waiting for the CLI. */
export function FindCli({ find, openSettings, holdFocus }: {
  find: () => Promise<unknown>; openSettings: () => void; holdFocus?: (event: React.MouseEvent<HTMLButtonElement>) => void;
}) {
  const [finding, setFinding] = useState(false), searching = useRef(false), controls = useRef<HTMLDivElement>(null);
  const holdButton = useActionFocus(finding);
  useEffect(() => { searching.current = finding; }, [finding]);
  // The CLI it finds removes these buttons. The keyboard then goes on with the first control in their place.
  useLayoutEffect(() => () => {
    const place = controls.current?.parentElement, active = document.activeElement;
    if (!controls.current?.contains(active) && !(searching.current && active === document.body)) return;
    queueMicrotask(() => {
      if (document.activeElement === document.body) place?.querySelector<HTMLElement>('button:enabled, select:enabled, input:enabled')?.focus();
    });
  }, []);
  return <div ref={controls} className="row-controls" style={{ flexWrap: 'wrap' }}>
    <Button small icon="refresh" busy={finding} onClick={event => {
      holdFocus?.(event); holdButton(); setFinding(true);
      void find().finally(() => setFinding(false));
    }}>{t("CLI 다시 찾기")}</Button>
    <Button small icon="settings" onClick={openSettings}>{t("설정 열기")}</Button>
  </div>;
}

function ReconnectLimit({ id, account }: { id: string; account: Account }) {
  const limits = stoppingLimits(account, useNow());
  if (!limits.length) return null;
  const resets = limits.flatMap(({ label, resetsAt }) => resetsAt === null ? [] : [t("{0} 리셋: {1}{2}", [displayMessage(label), formatCompactResetTime(resetsAt), ''])]);
  return <div className="terminal-error terminal-limit"><Icon name="alert"/><p id={id}>
    {t("{0} 한도가 소진된 계정입니다. 이어가도 리셋 전에는 응답을 받지 못합니다.", [limitNames(limits)])}{resets.length > 0 && ` ${resets.join(' · ')}`}
  </p></div>;
}

type WorkspaceProps = {
  latestSnapshot?: React.RefObject<Snapshot | null>;
  openStorage?: () => void;
  actionSlot?: React.RefObject<HTMLSpanElement | null>;
  guided?: boolean; reveal?: number; startReason: string | undefined;
  state: Pick<Snapshot, 'accounts' | 'appearance' | 'backgroundWork' | 'cli' | 'cliSeparation' | 'emptySessions' | 'home' | 'sessions' | 'switches' | 'switchOperations' | 'terminalGenerations' | 'waitingSessions'>;
  busy: boolean; busySession?: (id: string) => boolean; selectedSession: string | null; select: (id: string) => void;
  act: (command: Command, success?: string, callerHandlesError?: boolean | (() => boolean)) => Promise<unknown>; screenReaderMode: boolean; launch: (accountId?: string, cwd?: string) => void; openPast: () => void; addAccount: () => void; openAccounts: () => void; openCliSettings: () => void; details: (accountId: string) => void;
  switchWork?: (sessionId: string) => void;
  archivedWork?: (ids: string[]) => void;
  onModalChange?: (open: boolean) => void;
};

export function mountedSessionIds(selected: string | null, visited: readonly string[], sessions: ReadonlyMap<string, ManagedSession>, generations: Snapshot['terminalGenerations']) {
  const ids = [...new Set([...(selected ? [selected] : []), ...visited])].filter(id => sessions.has(id));
  // Keep the selected terminal first. At capacity, prefer retaining a live
  // Claude sign-in form over a terminal that can be rebuilt from its buffer.
  if (ids.length > 4) {
    for (let i = ids.length - 1; i > 0; i--) {
      const session = sessions.get(ids[i])!;
      if (session.kind === 'login' && session.provider === 'claude' && session.loginState === 'waiting' &&
          !ended(session) && generations?.[session.id] !== undefined) continue;
      ids.splice(i, 1);
      break;
    }
  }
  return ids.slice(0, 4);
}

export function endMessage({ kind, provider, accountId, nativeId }: ManagedSession, work: Snapshot['backgroundWork']) {
  const jobs = kind === 'work' && provider === 'claude' ? backgroundJobs(work, accountId) : [];
  if (nativeId && jobs?.some(job => job.nativeIds.includes(nativeId)))
    return t("이 대화는 Claude가 백그라운드에서 실행하고 있습니다. 작업을 종료해도 계속 실행되며 사용량을 쓸 수 있습니다. 멈추려면 먼저 대화에 /stop을 입력하세요.");
  const stops = t("실행 중인 작업이 중단됩니다. 이 Mac의 대화 파일은 남습니다.");
  return jobs ? stops : `${stops} ${t("백그라운드에서 실행 중인 Claude 작업이 있는지는 확인하지 못했습니다. 있으면 이 작업을 종료해도 계속 실행됩니다.")}`;
}

function useWorkspaceSelection() {
  const [view, setView] = useState<SessionView>('work');
  const [confirmation, setConfirmation] = useState<SessionConfirmation | null>(null);
  const [visited, setVisited] = useState<string[]>([]);
  return { view, setView, confirmation, setConfirmation, visited, setVisited };
}

export function SessionWorkspace({ state, currentRows, pageVisible = true, ...props }: WorkspaceProps & {
  currentRows?: ManagedSession[]; pageVisible?: boolean;
}) {
  const selection = useWorkspaceSelection();
  const { view, confirmation, visited } = selection;
  const { selectedSession } = props;
  // A selected or mounted terminal may belong to the archive, even on the work tab.
  const sessions = useMemo(() => {
    if (!currentRows || view === 'archived' || confirmation) return state.sessions;
    const required = new Set(visited);
    if (selectedSession) required.add(selectedSession);
    for (let index = currentRows.length - 1; index >= 0 && required.size; index--) required.delete(currentRows[index].id);
    return required.size ? state.sessions : currentRows;
  }, [currentRows, state.sessions, view, confirmation, visited, selectedSession]);
  const { accounts, appearance, backgroundWork, cli, cliSeparation, emptySessions, home, switches, switchOperations, terminalGenerations, waitingSessions } = state;
  const workspaceState = useMemo(
    () => ({ accounts, appearance, backgroundWork, cli, cliSeparation, emptySessions, home, sessions, switches, switchOperations, terminalGenerations, waitingSessions }),
    [accounts, appearance, backgroundWork, cli, cliSeparation, emptySessions, home, sessions, switches, switchOperations, terminalGenerations, waitingSessions],
  );
  return <WorkspaceContent {...props} {...selection} pageVisible={pageVisible} state={workspaceState}/>;
}

const WorkspaceContent = memo(function WorkspaceContent({
  state, latestSnapshot, busy, busySession, selectedSession, reveal, guided, pageVisible, actionSlot, openStorage, select, act, screenReaderMode, startReason, launch, openPast, addAccount, openAccounts, openCliSettings, details, switchWork, archivedWork, onModalChange,
  view, setView, confirmation, setConfirmation, visited, setVisited,
}: WorkspaceProps & ReturnType<typeof useWorkspaceSelection> & { pageVisible: boolean }) {
  useLocale();
  const baseBusy = busy;
  const managedReason = state.cliSeparation.status !== 'connected' ? displayMessage(managedWorkReason(state.cliSeparation.status)) : undefined;
  // Without an account that can start work, the reason comes from the first one.
  const cliBlocked = !!startReason && !managedReason && !!state.accounts[0] && workStartBlock(state.accounts[0], state.cli)?.kind === 'cli';
  const [query, setQuery] = useState('');
  const deferredQuery = useDeferredValue(query);
  const search = useRef<HTMLInputElement>(null);
  // Kept by work, so that other work does not show it. The empty key is for what belongs to no work.
  const [failures, setFailures] = useState<ReadonlyMap<string, Failure>>(() => new Map());
  const setFailure = (work: string, failure?: Failure) => setFailures(previous => {
    if (!failure && !previous.has(work)) return previous;
    const next = new Map(previous);
    if (failure) next.set(work, failure); else next.delete(work);
    return next;
  });
  const [modalError, setModalError] = useState<Failure | null>(null);
  const [archiving, setArchiving] = useState(false);
  const archivingRef = useRef(false);
  const [renaming, setRenaming] = useState<{ id: string; value: string } | null>(null);
  const restoreRenameFocus = useRef<string | null>(null);
  useEffect(() => {
    if (renaming && (renaming.id !== selectedSession || managedReason)) { restoreRenameFocus.current = null; setRenaming(null); }
  }, [selectedSession, renaming, managedReason]);
  useLayoutEffect(() => {
    const targetId = restoreRenameFocus.current;
    if (renaming || !targetId) return;
    restoreRenameFocus.current = null;
    activePanel.current?.querySelector<HTMLButtonElement>(`button[data-rename-trigger="${escapeSessionId(targetId)}"]`)?.focus({ preventScroll: true });
  }, [renaming]);
  const confirmationTrigger = useRef<{ trigger: Element | null; status: HTMLElement | null; keyboard: boolean } | null>(null);
  function openConfirmation(next: SessionConfirmation) {
    const trigger = document.activeElement;
    confirmationTrigger.current = {
      trigger,
      status: next.command?.type === 'session.stop'
        ? trigger?.closest('.terminal-toolbar')?.querySelector<HTMLElement>('.tag') ?? null
        : next.folders ? activePanel.current?.querySelector<HTMLElement>('.terminal-toolbar .tag') ?? null : null,
      keyboard: !!trigger?.matches(':focus-visible'),
    };
    setModalError(null);
    setConfirmation(next);
  }
  // The work on screen, or null while another page is open.
  const shown = useRef<string | null>(null);
  useLayoutEffect(() => reconcileTerminalInputs(state.terminalGenerations), [state.terminalGenerations]);
  const { sessionsById, current, archived, latestActive, activeCount, markers } = useMemo(() => {
    const sessionsById = new Map<string, ManagedSession>(), current: ManagedSession[] = [], archived: ManagedSession[] = [];
    const active: ManagedSession[] = [];
    // Later rows come first among equal times.
    for (const session of [...state.sessions].reverse().sort(newestFirst)) {
      sessionsById.set(session.id, session);
      (session.archivedAt ? archived : current).push(session);
      if (session.kind === 'work' && session.archivedAt == null && !ended(session)) active.push(session);
    }
    return { sessionsById, current, archived, latestActive: active[0], activeCount: active.length, markers: workMarkerIds(active) };
  }, [state.sessions]);
  const accountsById = useMemo(() => new Map(state.accounts.map(account => [account.id, account])), [state.accounts]);
  const labels = useMemo(() => accountLabels(state.accounts), [state.accounts]);
  // Only resolve visible accounts. Usage-only refreshes keep the same names.
  const nameKeys = useMemo(() => JSON.stringify(state.accounts.map(a => [a.id, a.name, labels.get(a.id)])), [state.accounts, labels]);
  const rowNames = useMemo(() => new Map<string, { text: string; from?: number }>(), [nameKeys]);
  // The part that differs comes first, because the end of this line is cut off.
  const rowName = (account: Snapshot['accounts'][number]) => {
    let row = rowNames.get(account.id);
    if (!row) {
      const repeated = labels.get(account.id) !== account.name, provider = account.provider === 'claude' ? 'Claude Code' : 'Codex';
      const folder = repeated && accountFolderHint(account, state.accounts);
      const start = [repeated && (folder || provider), folder && accountOrganization(account, state.accounts)].filter(Boolean).map(part => `${part} · `).join('');
      const from = folder ? undefined : distinctFrom(account.name, state.accounts.map(other => other.name));
      row = { text: start + account.name + (folder ? ` · ${provider}` : ''), from: from && start.length + from };
      rowNames.set(account.id, row);
    }
    return row;
  };
  const { pending, referenced } = useMemo(() => switchReferences(state.switchOperations), [state.switchOperations]);
  const mountedIds = mountedSessionIds(selectedSession, visited, sessionsById, state.terminalGenerations);
  useEffect(() => {
    setVisited(previous => previous.join('\0') === mountedIds.join('\0') ? previous : mountedIds);
  }, [selectedSession, state.sessions]);
  const dialogOpen = !!confirmation;
  useEffect(() => {
    onModalChange?.(dialogOpen);
    return () => { if (dialogOpen) onModalChange?.(false); };
  }, [dialogOpen, onModalChange]);
  const completedCommand = useRef<Command | null>(null);
  useEffect(() => {
    if (!dialogOpen) return;
    const saved = confirmationTrigger.current;
    const trigger = saved?.trigger ?? document.activeElement;
    const command = confirmation?.command;
    // Stop and Remove can disappear before or after the command completes.
    const status = saved?.status ?? (command?.type === 'session.stop'
      ? trigger?.closest('.terminal-toolbar')?.querySelector<HTMLElement>('.tag') ?? null : null);
    const keyboard = saved?.keyboard ?? !!trigger?.matches(':focus-visible');
    let left = false;
    const cancelReturn = () => { left = true; };
    window.addEventListener('blur', cancelReturn);
    return () => {
      window.removeEventListener('blur', cancelReturn);
      confirmationTrigger.current = null;
      const target = (command && completedCommand.current === command) || !trigger?.isConnected
        ? status ?? search.current : trigger;
      completedCommand.current = null;
      if (!left && target instanceof HTMLElement && target.getClientRects().length && !document.hidden && document.hasFocus() &&
          (document.activeElement === document.body || document.activeElement === trigger) && !keyboardTaken())
        target.focus({ preventScroll: target === status && !keyboard });
    };
  }, [dialogOpen]);
  /** Runs a command for this work. An empty ID is for what belongs to no work. */
  const run = async (work: string, command: Command, success?: string): Promise<boolean> => {
    const selectedConfirmation = confirmation, inModal = selectedConfirmation?.command === command;
    const target = sessionsById.get(work), about = target && sessionDisplayName(target);
    if (inModal || !work) setModalError(null);
    setFailure(work);
    try {
      // The app names the work of a failure that is not on screen.
      await act(command, success, () => inModal || shown.current !== null && (!work || shown.current === work));
      if (inModal) completedCommand.current = command;
      setConfirmation(current => current === selectedConfirmation ? null : current);
      return true;
    } catch (error) {
      const failure = { message: failureMessage(error), at: Date.now(), about };
      const latest = latestSnapshot?.current;
      if (inModal) setModalError(failure);
      else setFailure(!latest || latest.sessions.some(session => session.id === work) ? work : '', failure);
      return false;
    }
  };
  const picking = useRef(false);
  const chooseFolder = async ({ id, cwd: from }: ManagedSession, canRestart: boolean, interrupted: boolean) => {
    if (picking.current) return;
    picking.current = true;
    setFailure(id);
    try {
      const to = await act({ type: 'directory.pick' }, undefined, true);
      const folders = { from, to: String(to) };
      if (to && shown.current === id) openConfirmation(canRestart ? {
        title: t("새 위치에서 이어갈까요?"),
        message: t("이 작업의 프로젝트 폴더를 바꾸고 이어갑니다. 같은 대화가 계속되고, CLI는 이제 새 위치의 파일을 읽고 고칩니다. 같은 프로젝트가 맞는지 확인하세요."),
        command: { type: 'session.restart', id, cwd: folders.to }, folders,
      } : {
        title: t("프로젝트 폴더를 새 위치로 바꿀까요?"),
        message: interrupted
          ? t("계정 전환이 끝나지 않아 폴더만 바꿉니다. 대화는 그대로 남습니다. 같은 프로젝트가 맞는지 확인하세요. 바꾼 뒤 작업 전환 기록에서 계정을 고르면 새 위치에서 이어집니다.")
          : t("지금은 이 계정에서 이어갈 수 없어 폴더만 바꿉니다. 대화는 그대로 남습니다. 같은 프로젝트가 맞는지 확인하세요. 바꾼 뒤 ‘다른 계정으로 전환’을 누르면 새 위치에서 이어집니다."),
        command: { type: 'session.relocate', id, cwd: folders.to }, folders,
      });
    } catch (failure) {
      setFailure(id, { message: failureMessage(failure), at: Date.now() });
    } finally { picking.current = false; }
  };
  const archiveEndedWork = async () => {
    if (archivingRef.current || busy || !!managedReason || !endedWorkIds.length) return;
    archivingRef.current = true;
    setArchiving(true);
    setFailure(''); setModalError(null);
    const ids = [...endedWorkIds];
    let archivedCount = 0;
    try {
      for (let offset = 0; offset < ids.length; offset += 10_000) {
        const batch = ids.slice(offset, offset + 10_000);
        await act({ type: 'session.archiveMany', ids: batch }, undefined, true);
        archivedCount += batch.length;
      }
    } catch (failure) {
      setFailure('', { message: failureMessage(failure), at: Date.now() });
    } finally {
      if (archivedCount) archivedWork?.(ids.slice(0, archivedCount));
      archivingRef.current = false;
      setArchiving(false);
    }
  };
  const now = Date.now(), needle = deferredQuery.normalize('NFKC').trim().toLocaleLowerCase(), locale = intlLocale();
  const rows = view === 'archived' ? archived : current;
  const pastMarkers = useMemo(() => workMarkerIds(rows.filter(session => session.kind === 'work' && ended(session))), [rows]);
  const markerFor = (session: ManagedSession) => {
    if (session.kind !== 'work') return;
    return ended(session) ? pastMarkers(session) : markers(session);
  };
  const selectedLogin = view === 'work' ? selectedSession : null;
  // A fresh usage snapshot should not re-index the archive. For duplicate
  // account names the qualified label also contains the sign-in folder.
  // Reuse indexed rows between searches, then release them when leaving an unfiltered list.
  const searching = !!needle, retainIndex = pageVisible || searching;
  const searchAccounts = useMemo(() => retainIndex ? JSON.stringify(state.accounts.map(a => [a.id, labels.get(a.id), a.email])) : '', [retainIndex, state.accounts, labels]);
  // Session deltas replace changed objects and retain untouched archive entries.
  const waitingWork = retainIndex ? state.waitingSessions?.join() : undefined;
  // The date on a row changes its form at midnight.
  const today = new Date(now).toDateString();
  const indexed = useMemo(() => ({ entries: new WeakMap<ManagedSession, string>() }), [locale, searchAccounts, waitingWork, state.home, today]);
  // A previous render can still hold this cache after the list is hidden.
  useEffect(() => () => { indexed.entries = new WeakMap(); }, [indexed]);
  const terms = useMemo(() => {
    if (!searching) return;
    const text = sessionSearchText(accountsById, labels, state.home, now, state.waitingSessions);
    return rows.map(session => {
      const cached = indexed.entries.get(session);
      if (cached !== undefined) return cached;
      const value = text(session);
      indexed.entries.set(session, value);
      return value;
    });
  }, [rows, indexed, searching]);
  const visible = useMemo(() => {
    if (!terms && view !== 'work') return rows;
    const matches = matchSession(needle);
    return rows.filter((session, index) => {
      if (view === 'work' && session.kind === 'login' && ended(session) && session.id !== selectedLogin) return false;
      return !terms || matches(session, terms[index]);
    });
  }, [rows, terms, view, selectedLogin, needle]);
  const virtual = visible.length > 80;
  const { list, viewport, measure, measureSelection } = useSessionViewport(virtual, view, needle);
  const start = virtual ? Math.min(Math.max(0, viewport.top - 8), Math.max(0, visible.length - 1)) : 0;
  const end = virtual ? Math.min(visible.length, start + (viewport.height ? Math.ceil(viewport.height / viewport.row) + 17 : 32)) : visible.length;
  const selected = selectedSession ? sessionsById.get(selectedSession) : undefined;
  const selectedIndex = useMemo(() => selected ? visible.indexOf(selected) : -1, [visible, selected]);
  const selectedVisible = selectedIndex >= 0;
  useLayoutEffect(() => { shown.current = pageVisible ? selectedVisible && selectedSession || '' : null; });
  // The large terminal hides the menus and the list, so it ends with the work it shows.
  const [expanded, setExpanded] = useState(false);
  const expandable = pageVisible && selectedVisible && selected?.kind === 'work' && !guided, wide = expanded && expandable;
  if (expanded && !expandable) setExpanded(false);
  useEffect(() => {
    if (!expandable) return;
    const toggle = (event: KeyboardEvent) => {
      if (event.key !== 'Enter' || !event.metaKey || !event.shiftKey || event.ctrlKey || event.altKey || event.isComposing || event.keyCode === 229 ||
          keyboardTaken()) return;
      // The terminal would send this Enter to the CLI.
      event.preventDefault(); event.stopPropagation();
      if (!event.repeat) setExpanded(value => !value);
    };
    window.addEventListener('keydown', toggle, true);
    return () => window.removeEventListener('keydown', toggle, true);
  }, [expandable]);
  useLayoutEffect(() => {
    // The keyboard goes on in the terminal when its place is hidden.
    if (wide && !document.activeElement?.closest('.terminal-panel, .topbar, dialog'))
      activePanel.current?.querySelector<HTMLElement>(':scope > [role=group]')?.focus({ preventScroll: true });
  }, [wide]);
  const hasOtherAccount = ({ provider, accountId }: Pick<ManagedSession, 'provider' | 'accountId'>) => state.accounts.some(a => a.provider === provider && a.id !== accountId);
  const canSwitch = selected && selectedVisible ? hasOtherAccount(selected) : state.accounts.some(({ id, provider }) => hasOtherAccount({ provider, accountId: id }));
  // Tab enters the list at one row. The arrow keys, Home and End move between rows.
  const [lastRow, setLastRow] = useState<string>();
  const mounted = visible.slice(start, end);
  const tabRow = [lastRow, selectedSession].find(id => id && mounted.some(session => session.id === id))
    ?? mounted[virtual ? Math.min(Math.max(0, viewport.top - start), mounted.length - 1) : 0]?.id;
  const activePanel = useRef<HTMLDivElement>(null);
  const live = pageVisible && selectedVisible && !guided && !managedReason && !baseBusy && selected?.kind === 'work' &&
    !selected.archivedAt && (selected.state === 'idle' || selected.state === 'busy') && !busySession?.(selected.id) &&
    !referenced.has(selected.id) && state.terminalGenerations?.[selected.id];
  const activeLabel = live && selected ? labels.get(selected.accountId) : undefined;
  const handled = useRef(0);
  const revealSelection = useRef<string | undefined>(undefined);
  const loginFocus = useRef<{
    id: string; item: HTMLButtonElement | HTMLInputElement; scroll: number; list?: number;
    top: number; width: number; height: number; zoom: number;
  } | null>(null);
  // Content that changes its height scrolls the window too. While the guide waits, the wheel, a key or a press already
  // cancels for the login row. Elsewhere a scroll itself has to count, as with a screen reader, which sends no input.
  const scrolledAway = ({ item, scroll }: NonNullable<typeof loginFocus.current>) =>
    window.scrollY !== scroll && (!guided || screenReaderMode || item instanceof HTMLInputElement);
  function rememberLoginFocus(item: HTMLButtonElement | HTMLInputElement) {
    loginFocus.current = selected?.kind === 'login' ? {
      id: selected.id, item, scroll: window.scrollY, list: list.current?.scrollTop, top: item.getBoundingClientRect().top,
      width: window.innerWidth, height: window.innerHeight, zoom: item.currentCSSZoom,
    } : null;
  }
  // Keep keyboard focus on the same job when a history update moves it
  // outside the mounted window. A deliberate scroll away cancels this.
  const focusedRow = useRef<{ id: string; index: number; virtual: boolean } | null>(null);
  function scrollList() {
    const item = document.activeElement;
    if (focusedRow.current && item instanceof HTMLButtonElement && list.current?.contains(item)) {
      const bounds = item.getBoundingClientRect(), box = list.current.getBoundingClientRect();
      if (bounds.bottom <= box.top || bounds.top >= box.bottom) focusedRow.current = null;
    } else focusedRow.current = null;
    measure();
  }
  useLayoutEffect(() => {
    const el = list.current, row = focusedRow.current;
    if (!el || !row || !pageVisible || (reveal && handled.current !== reveal)) return;
    if (row.virtual === virtual && visible[row.index]?.id === row.id) return;
    const index = visible.findIndex(session => session.id === row.id);
    if (index < 0) {
      focusedRow.current = null;
      // A status or account update can remove the focused search result.
      if (needle && document.activeElement === document.body) search.current?.focus();
      return;
    }
    const items = el.querySelectorAll<HTMLButtonElement>('.session-item');
    if (virtual && viewport.row !== items[0]?.offsetHeight) return;
    const item = el.querySelector<HTMLButtonElement>(`.session-item[data-session-id="${escapeSessionId(row.id)}"]`) ?? items[index - start];
    if (!item && virtual && items.length) {
      el.scrollTop = index * items[0].offsetHeight;
      measureSelection();
      return;
    }
    if (!item) return;
    if (document.activeElement === document.body) item.focus({ preventScroll: true });
    focusedRow.current = { id: row.id, index, virtual };
    const nearest = { block: 'nearest', container: 'nearest' } as const;
    if (document.activeElement === item) item.scrollIntoView(nearest);
    measureSelection();
  }, [visible, virtual, start, viewport.row, pageVisible, reveal, needle]);
  // An explicit launch can arrive before its snapshot. Reveal it once and then
  // leave subsequent search or archive changes under the user's control.
  useLayoutEffect(() => {
    if (!pageVisible || selected?.id !== revealSelection.current) revealSelection.current = undefined;
    if (!list.current || (!revealSelection.current && (!reveal || handled.current === reveal))) return;
    if (!selected) {
      const waiting = new AbortController();
      const cancel = () => { if (reveal) handled.current = reveal; waiting.abort(); };
      for (const event of ['focusin', 'keydown', 'pointerdown']) document.addEventListener(event, cancel, { signal: waiting.signal });
      return () => waiting.abort();
    }
    if (Boolean(selected.archivedAt) !== (view === 'archived')) {
      setView(selected.archivedAt ? 'archived' : 'work');
      return;
    }
    if (selectedIndex < 0 && needle) { setQuery(''); return; }
    if (wide) {
      revealSelection.current = undefined;
      if (reveal) handled.current = reveal;
      activePanel.current?.querySelector<HTMLElement>(':scope > [role=group]')?.focus({ preventScroll: true });
      return;
    }
    const item = list.current.querySelector<HTMLButtonElement>('.session-item.selected');
    if (!item && virtual && selectedIndex >= 0) {
      const row = list.current.querySelector<HTMLElement>('.session-item')?.offsetHeight;
      if (row) {
        list.current.scrollTop = selectedIndex * row;
        measureSelection();
      }
      return;
    }
    if (!item) return;
    revealSelection.current = undefined;
    if (reveal) handled.current = reveal;
    item.focus({ preventScroll: true });
    item.scrollIntoView({ block: selected.kind === 'login' ? 'center' : 'nearest' });
    measureSelection();
    // The terminal shortcut mounts in a second layout pass and can wrap the header.
    if (activeLabel && actionSlot?.current && !actionSlot.current.firstChild) {
      queueMicrotask(() => {
        if (document.activeElement === item && item.getBoundingClientRect().bottom > window.innerHeight)
          item.scrollIntoView({ block: 'center' });
      });
    }
    rememberLoginFocus(item);
  }, [reveal, selected, view, selectedIndex, needle, virtual, start, end, pageVisible]);
  // The setup guide above the list can grow when the provider confirms sign-in.
  const loginAuth = selected?.kind === 'login' && accountsById.get(selected.accountId)?.auth;
  const loginComplete = loginAuth === 'connected' && selected?.loginState === 'complete';
  useLayoutEffect(() => {
    const row = loginFocus.current;
    if (!row) return;
    const bounds = row.item.getBoundingClientRect();
    const editing = row.item instanceof HTMLInputElement;
    if (!pageVisible || document.hidden || !document.hasFocus() || document.activeElement !== row.item ||
        keyboardTaken() || selected?.id !== row.id || view === 'archived' ||
        (!editing && (!selectedVisible || !row.item.matches('.selected') || list.current?.scrollTop !== row.list)) ||
        window.innerWidth !== row.width || window.innerHeight !== row.height || row.item.currentCSSZoom !== row.zoom || scrolledAway(row)) {
      loginFocus.current = null;
      return;
    }
    if (guided && loginComplete) {
      loginFocus.current = null;
      if (editing) {
        // Keep the caret and any IME composition on the same line of the screen.
        if (row.top >= 0 && row.top + bounds.height <= window.innerHeight && bounds.bottom > window.innerHeight)
          window.scrollBy(0, bounds.top - row.top);
        return;
      }
      // Keep Enter inert until the user tabs to an action.
      const step = row.item.closest('.page')?.querySelector<HTMLElement>('[data-focus=onboarding]');
      step?.focus({ preventScroll: true });
      const guide = step?.parentElement;
      (guide && guide.getBoundingClientRect().height <= window.innerHeight ? guide : step)?.scrollIntoView({ block: 'nearest' });
      return;
    }
    if (editing) return;
    if (bounds.top < 0 || bounds.bottom > window.innerHeight) row.item.scrollIntoView({ block: 'center' });
    row.scroll = window.scrollY;
  }, [guided, loginAuth, selected?.id, selected?.loginState, selectedVisible, view, pageVisible, screenReaderMode, reveal]);
  useLayoutEffect(() => {
    if (!guided || !pageVisible || selected?.kind !== 'login' || loginComplete ||
        (selected.loginState && !['waiting', 'checking'].includes(selected.loginState))) return;
    const waiting = new AbortController();
    const options = { signal: waiting.signal, passive: true };
    const cancel = () => { loginFocus.current = null; };
    const cancelRow = () => { if (loginFocus.current?.item instanceof HTMLButtonElement) cancel(); };
    for (const event of ['blur', 'wheel']) window.addEventListener(event, cancel, options);
    for (const event of ['keydown', 'pointerdown']) window.addEventListener(event, cancelRow, options);
    document.addEventListener('visibilitychange', cancel, options);
    window.addEventListener('resize', () => {
      const held = loginFocus.current;
      if (held && (window.innerWidth !== held.width || window.innerHeight !== held.height)) cancel();
    }, options);
    window.addEventListener('scroll', () => { if (loginFocus.current && scrolledAway(loginFocus.current)) cancel(); }, options);
    return () => waiting.abort();
  }, [guided, loginComplete, selected?.kind, selected?.id, selected?.loginState, pageVisible, screenReaderMode]);
  const archivedEnded = useMemo(() => view === 'archived'
    ? visible.filter(session => canClean(session, referenced))
    : [], [view, visible, referenced]);
  const endedWorkIds = useMemo(() => view === 'work'
    ? visible.filter(session => session.kind === 'work' && ended(session) && !session.archivedAt && !referenced.has(session.id)).map(session => session.id)
    : [], [view, visible, referenced]);
  const [confirmingAction, setConfirmingAction] = useState(false);
  const confirming = useRef(false);
  const remaining = useRef(new Set<string>());
  useLayoutEffect(() => {
    if (!confirmation) return;
    const eligible = confirmation.command ? sessionsById : new Set(archivedEnded.map(row => row.id));
    if (confirmingAction) {
      // Later chunks and retries must also exclude rows that left the search.
      for (const id of remaining.current) if (!eligible.has(id)) remaining.current.delete(id);
      return;
    }
    const next = reconcileSessionConfirmation(confirmation, eligible);
    if (next !== confirmation) setConfirmation(next);
  }, [confirmation, confirmingAction, sessionsById, archivedEnded]);
  const confirmCommand = confirmation?.command;
  const disabled = confirmingAction || busy || !!(confirmCommand && busySession?.(confirmCommand.id))
    || (!!managedReason && confirmCommand?.type !== 'session.stop');
  const confirm = async () => {
    if (confirming.current || disabled) return;
    confirming.current = true;
    setConfirmingAction(true); setModalError(null);
    const ids = confirmation?.ids ?? [];
    const pending = remaining.current;
    let confirmedRemovals = confirmation?.confirmedRemovals ?? 0;
    try {
      if (confirmCommand?.type === 'session.restart') focusTerminal(confirmCommand.id);
      if (confirmCommand) { await run(confirmCommand.id, confirmCommand); return; }
      for (const id of ids) pending.add(id);
      for (let start = 0; start < ids.length; start += 10_000) {
        const batch = ids.slice(start, start + 10_000).filter(id => pending.has(id));
        if (!batch.length) continue;
        const result = await act({ type: 'session.removeMany', ids: batch }, undefined, true) as Snapshot;
        confirmedRemovals += batch.length;
        for (const id of batch) pending.delete(id);
        const outstanding = ids.length - start - batch.length;
        if (outstanding > 0) {
          narrowPending(pending, result, needle);
          const latest = latestSnapshot?.current;
          if (latest && latest !== result && pending.size) narrowPending(pending, latest, needle);
          if (pending.size !== outstanding) throw new Error(pending.size
            ? t("정리 대상이 바뀌어 중단했습니다. 남은 대상을 확인한 뒤 다시 시도하세요.")
            : t("{0}개를 정리했습니다. 남은 대상이 바뀌어 정리를 중단했습니다.", [confirmedRemovals]));
        }
      }
      setConfirmation(current => current === confirmation ? null : current);
    } catch (failure) {
      if (confirmation) {
        const retry = reconcileSessionConfirmation({ ...confirmation, confirmedRemovals }, pending);
        setConfirmation(current => current === confirmation ? retry : current);
      }
      setModalError({ message: failure instanceof Error ? failure.message : t("보관 목록 정리를 완료하지 못했습니다."), at: Date.now() });
    }
    finally { pending.clear(); confirming.current = false; setConfirmingAction(false); }
  };
  // A confirmation closes by itself once its sessions are gone, even if the request failed.
  const closedFailure = !confirmation && modalError, failure = closedFailure || failures.get('');
  const sessionNotice = <div className={managedReason ? 'info-strip warning session-notice' : 'session-notice'}><Icon name={managedReason ? 'alert' : view === 'archived' ? 'archive' : 'switch'} className={managedReason ? 'warning' : undefined}/><span>{managedReason || (view === 'archived' && openStorage
    ? t("보관함을 정리해도 대화 파일은 남습니다. Codex 대화 파일을 지우려면 저장 공간을 여세요.")
    : canSwitch ? t("작업을 고르고 ‘다른 계정으로 전환’을 누르면 대화를 유지한 채 다른 계정에서 이어갑니다.")
    : t("대화를 유지한 채 다른 계정에서 이어가려면 같은 서비스의 계정을 하나 더 추가하세요."))}</span>
    {!managedReason && openStorage && <button type="button" className="button small" aria-haspopup="dialog" onClick={openStorage}>
      <Icon name="database"/>{t("Codex 대화 저장 공간")}
    </button>}
  </div>;
  return <>
    {actionSlot && activeLabel && selected && <TerminalReturn key={`${selected.id}:${selected.accountId}:${selected.startedAt}:${live}`}
      slot={actionSlot} panel={activePanel} session={selected} account={activeLabel} home={state.home} marker={markers(selected)}/>}
    {managedReason && sessionNotice}
    <div className="filter-bar"><div className="segmented" role="group" aria-label={t("작업 세션")}>{(['work', 'all', 'archived'] as const).map(value => <button key={value} type="button" aria-pressed={view === value} onClick={() => setView(value)}>{value === 'work' ? t("작업") : value === 'all' ? t("로그인 포함") : t("보관함")}</button>)}</div>
      <label className="search-input"><Icon name="search"/><input ref={search} type="search" aria-label={t("작업 세션 검색")} placeholder={t("작업 이름, 프로젝트, 계정 검색")} value={query}
      onFocus={event => { if (guided && !loginComplete) rememberLoginFocus(event.currentTarget); }} onBlur={() => { loginFocus.current = null; }}
      onChange={event => setQuery(event.target.value)}/></label>
      {view === 'work' && endedWorkIds.length > 1 && <Button small icon="archive" disabled={busy || archiving || !!managedReason} busy={archiving} title={managedReason} onClick={event => {
        // This button leaves with the work that it archives.
        if (!event.detail && event.currentTarget === document.activeElement) search.current?.focus();
        void archiveEndedWork();
      }}>{t("종료된 작업 모두 보관")} ({endedWorkIds.length})</Button>}
      {view === 'archived' && archivedEnded.length > 0 && <Button small disabled={busy || confirmingAction || !!managedReason} title={managedReason} onKeyDown={preventConfirmationRepeat} onClick={() => openConfirmation({ title: t("보관함을 정리할까요?"), message: needle ? t("검색에 맞는 종료된 보관 작업과 화면 기록만 제거합니다. 이 Mac의 대화 파일은 남습니다.") : t("앱에서 종료된 보관 작업과 화면 기록을 제거합니다. 이 Mac의 대화 파일은 남습니다."), command: null, ids: archivedEnded.map(session => session.id) })}>{needle ? t("검색 결과에서 {0}개 정리", [archivedEnded.length]) : t("종료된 보관 작업 정리")}</Button>}</div>
    {failure && <FailureNotice failure={failure} close={() => { if (closedFailure) setModalError(null); else setFailure(''); search.current?.focus({ preventScroll: true }); }}/>}
    <div className="session-workspace" data-wide={wide || undefined}><div ref={list} className={`session-list${virtual ? ' windowed' : ''}`} aria-label={t("작업 세션")} onScroll={scrollList} onKeyDown={event => {
      if (!list.current || !visible.length) return;
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        const current = focusedRow.current?.index ?? (selectedIndex >= 0 ? selectedIndex : -1);
        const delta = event.key === 'ArrowDown' ? 1 : -1;
        const targetIndex = current < 0 ? (delta > 0 ? 0 : visible.length - 1) : Math.max(0, Math.min(visible.length - 1, current + delta));
        if (targetIndex === current) return;
        event.preventDefault();
        const targetId = visible[targetIndex].id;
        const selector = `.session-item[data-session-id="${escapeSessionId(targetId)}"]`;
        const direct = list.current.querySelector<HTMLButtonElement>(selector);
        if (direct) {
          direct.focus({ preventScroll: true });
          direct.scrollIntoView({ block: 'nearest' });
          return;
        }
        if (virtual) {
          const rowHeight = list.current.querySelector<HTMLElement>('.session-item')?.offsetHeight || viewport.row;
          focusedRow.current = { id: targetId, index: targetIndex, virtual };
          list.current.scrollTop = targetIndex * rowHeight;
          measureSelection();
          requestAnimationFrame(() => {
            const target = list.current?.querySelector<HTMLButtonElement>(selector);
            if (target) { target.focus({ preventScroll: true }); target.scrollIntoView({ block: 'nearest' }); }
          });
        }
        return;
      }
      if (!['Home', 'End'].includes(event.key)) return;
      const last = event.key === 'End', from = document.activeElement, index = last ? visible.length - 1 : 0; event.preventDefault();
      // The row can already have focus, and the arrow keys continue from it.
      focusedRow.current = { id: visible[index].id, index, virtual };
      list.current.scrollTop = last ? list.current.scrollHeight : 0; measureSelection();
      requestAnimationFrame(() => {
        // Scrolling can unmount the original row. Respect any newer focus choice.
        if (!document.hasFocus() || (document.activeElement !== from && (document.activeElement !== document.body || from?.isConnected))) return;
        const buttons = list.current?.querySelectorAll<HTMLButtonElement>('.session-item');
        buttons?.[last ? buttons.length - 1 : 0]?.focus();
      });
    }}>{virtual && <div aria-hidden="true" style={{ height: start * viewport.row }}/ >}{mounted.map((session, offset) => {
      const name = sessionDisplayName(session), status = label(session, state.waitingSessions), path = displayPath(session.cwd, state.home);
      const account = accountsById.get(session.accountId), identity = labels.get(session.accountId);
      const provider = serviceName(session);
      const accountName = identity ?? t("제거된 계정");
      const marker = markerFor(session);
      const date = shownDate(session, now), usedAt = lastUsed(session), used = t("마지막 사용 {0}", [formatShortDateTime(usedAt)]);
      const spoken = [name, marker, accountName, (!account || identity === account.name) && provider, status, path].filter(Boolean).join(' · ');
      return <button key={session.id} data-session-id={session.id} title={[name, marker, identity, status, session.cwd, used].filter(Boolean).join(' · ')} aria-label={spoken} aria-description={`${session.cwd} · ${used}`}
        className={`session-item ${selectedSession === session.id ? 'selected' : ''}`} aria-pressed={selectedSession === session.id} tabIndex={session.id === tabRow ? 0 : -1}
        onFocus={() => { focusedRow.current = { id: session.id, index: start + offset, virtual }; setLastRow(session.id); }}
        onBlur={() => { focusedRow.current = null; loginFocus.current = null; }} onClick={() => { loginFocus.current = null; select(session.id); }}>
        <ProviderMark decorative provider={session.provider}/>
        <div>
          <strong>{name}</strong>{marker && <code className="work-id">{marker}</code>}
          <small className="session-state"><span><span>{account ? <DistinctText {...rowName(account)}/> : accountName}</span><span> · {status}</span></span>{date && <span> · {date}</span>}</small><small><DistinctText text={path} from={path.lastIndexOf('/')}/></small>
        </div>
        <span className={`session-dot ${shownState(session, state.waitingSessions)}`} aria-hidden="true"/>
      </button>;
    })}{virtual && <div aria-hidden="true" style={{ height: (visible.length - end) * viewport.row }}/ >}{!visible.length && (needle ? <NoResults showAll={() => { setQuery(''); search.current?.focus(); }}>{t("검색 결과가 없습니다.")}</NoResults> : <div className="quiet-empty">
        <Icon name={view === 'archived' ? 'archive' : 'terminal'}/>
        <p>{view === 'archived' ? t("보관한 작업이 없습니다.") : startReason || t("표시할 작업이 없습니다. 새 작업을 시작해 주세요.")}</p>
        {view !== 'archived' && (cliBlocked ? <FindCli find={() => run('', { type: 'cli.refresh' })} openSettings={openCliSettings}/>
            : !state.accounts.length ? <Button primary icon="plus" disabled={!!managedReason} onClick={addAccount}>{t("계정 추가")}</Button>
            : startReason ? <Button onClick={openAccounts}>{t("계정으로 이동")}</Button>
            : <><Button primary icon="plus" disabled={busy} onPointerEnter={preloadTerminal} onFocus={preloadTerminal} onClick={() => launch()}>{t("새 작업 시작")}</Button>
              <button type="button" className="text-button" aria-haspopup="dialog" disabled={busy} onClick={openPast}><Icon name="chat"/>{t("이전 대화 열기")}</button></>)}
      </div>)}</div>
      <div className="terminal-panel">{mountedIds.map(id => {
        const selected = sessionsById.get(id)!, marker = markerFor(selected);
        const account = accountsById.get(selected.accountId);
        const busy = baseBusy || !!busySession?.(id) || selected.state === 'switching';
        const manageReason = managedReason || (referenced.has(id) ? t("계정 전환 복구를 먼저 완료하세요.") : undefined);
        const folderReason = managedReason || (selected.archivedAt ? t("보관함에 있어 시작할 수 없습니다. 먼저 ‘보관 해제’를 누르세요.") : undefined);
        const heldReason = folderReason || (pending.has(id) ? t("계정 전환이 끝나지 않았습니다. 작업 전환 기록에서 이어갈 계정을 고르세요.") : undefined);
        const accountReason = displayMessage(workStartReason(account, state.cli)), empty = state.emptySessions?.includes(id);
        const restartReason = heldReason || accountReason || (empty ? t("이어갈 대화가 없습니다. 새 작업을 시작하세요.") : undefined);
        const writable = !ended(selected) && selected.state !== 'switching' && !managedReason;
        const resumeId = account && !empty && selected.nativeId && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(selected.nativeId) ? selected.nativeId : null;
        // Hold keyboard focus here while the button is disabled.
        const holdFocus = (event: React.MouseEvent<HTMLButtonElement>) => {
          if (event.detail || event.currentTarget !== document.activeElement) return;
          const panel = activePanel.current;
          panel?.querySelector<HTMLElement>(':scope > [role=group]')?.focus({ preventScroll: true });
          panel?.scrollIntoView({ block: 'start', inline: 'nearest' });
        };
        const reconnect = (event: React.MouseEvent<HTMLButtonElement>) => {
          focusTerminal(id);
          holdFocus(event);
          void run(id, { type: 'session.restart', id });
        };
        const startBlock = account && !selected.archivedAt && !pending.has(id) ? workStartBlock(account, state.cli)?.kind : undefined;
        const described = `terminal-task-${id} terminal-place-${id}`;
        const name = sessionDisplayName(selected), path = displayPath(selected.cwd, state.home), accountName = labels.get(selected.accountId) ?? t("제거된 계정");
        const switchable = !!switchWork && !selected.archivedAt && hasOtherAccount(selected);
        const switching = state.switches?.some(item => item.kind !== 'preview' && item.sessionIds.includes(id));
        const switchButton = (primary: boolean) => <Button small primary={primary} icon="switch" title={switching ? undefined : manageReason} disabled={!switching && (busy || !!manageReason)} onClick={() => switchWork?.(id)}>{switching ? t("전환 상태 보기") : t("다른 계정으로 전환")}</Button>;
        // An account without usage left gives no reply, in running and in ended work.
        const switchFirst = (limited: boolean) => limited && switchable && !manageReason && (ended(selected) ? !restartReason : !empty);
        const reportInputError = (message: string) => setFailure(id, { message, at: Date.now() });
        // Work that started again since has left the failure behind. The work itself can already report the same one.
        const recorded = id === selectedSession ? failures.get(id) : undefined, failure = recorded && recorded.at >= selected.startedAt &&
          displayMessage(recorded.message) !== displayMessage(selected.error) ? recorded : undefined;
        const failureNotice = failure && <FailureNotice className="terminal-error" failure={{ ...failure, about: undefined }} accountId={selected.accountId} close={() => {
          setFailure(id);
          activePanel.current?.querySelector<HTMLElement>('.terminal-toolbar .tag, [role=group]')?.focus({ preventScroll: true });
        }}/>;
        const metadata = ended(selected) && selected.loginState !== 'checking' && <>
          <button type="button" className="text-button" title={manageReason} disabled={busy || !!manageReason} onClick={event => {
            // This button can be disabled before the row leaves the current filter.
            if (!event.detail && event.currentTarget === document.activeElement) search.current?.focus();
            void run(id, { type: selected.archivedAt ? 'session.restore' : 'session.archive', id });
          }}>{selected.archivedAt ? t("보관 해제") : t("보관")}</button>
          <button type="button" className="text-button danger-text" title={manageReason} disabled={busy || !!manageReason} onKeyDown={preventConfirmationRepeat} onClick={() => openConfirmation({ title: t("목록에서 제거할까요?"), message: selected.kind === 'login' ? t("앱에 저장된 로그인 세션과 화면 기록을 제거합니다. 계정 폴더는 보존됩니다.") : t("앱에서 이 작업과 화면 기록을 제거합니다. 이 Mac의 대화 파일은 남습니다."), command: { type: 'session.remove', id } })}>{t("목록에서 제거")}</button>
        </>;
        return <div key={id} ref={id === selectedSession && selectedVisible ? activePanel : undefined} hidden={id !== selectedSession || !selectedVisible}>{selected.kind === 'login' ? <>
          {failureNotice}
          {account && <LoginSession session={selected} guided={guided && id === selectedSession} generation={state.terminalGenerations?.[id]} account={account} accounts={state.accounts} cli={state.cli} managedReason={managedReason}
            themeKey={state.appearance.digest} screenReaderMode={screenReaderMode} busy={busy} reportInputError={reportInputError}
            restart={() => void run(id, account.owned ? { type: 'session.restart', id } : { type: 'account.refresh', id: account.id })}
            cancel={() => void run(id, { type: 'session.stop', id })} openAccounts={openAccounts} launch={() => launch(account.id)}/>}
          {metadata && <div className="row-controls" style={{ padding: 'var(--dos-space-3) var(--dos-space-5)' }}>{metadata}</div>}
        </> : <>
          <div className="terminal-toolbar" data-live={writable && state.terminalGenerations?.[id] ? true : undefined}>
            <div className="terminal-identity">
              <div className="terminal-title">
                {renaming?.id === id ? <form className="row-controls" onSubmit={event => {
                  event.preventDefault();
                  if (busy || managedReason) return;
                  const nextName = renaming.value.trim();
                  if (!nextName || nextName.length > 80) return;
                  if (nextName === name) { restoreRenameFocus.current = id; setRenaming(null); return; }
                  void run(id, { type: 'session.rename', id, name: nextName }).then(ok => {
                    if (ok) { restoreRenameFocus.current = id; setRenaming(current => current?.id === id ? null : current); }
                  });
                }}>
                  <input type="text" required maxLength={80} autoFocus aria-label={t("작업 이름 변경")} value={renaming.value} disabled={busy || !!managedReason}
                    onChange={event => setRenaming(current => current?.id === id ? { ...current, value: event.target.value } : current)}
                    onKeyDown={event => { if (event.key === 'Escape' && !event.nativeEvent.isComposing) { event.preventDefault(); event.stopPropagation(); restoreRenameFocus.current = id; setRenaming(null); } }}/>
                  <Button small type="button" disabled={busy} onClick={() => { restoreRenameFocus.current = id; setRenaming(null); }}>{t("취소")}</Button>
                  <Button small primary type="submit" disabled={busy || !!managedReason || !renaming.value.trim()}>{t("저장")}</Button>
                </form> : <strong id={`terminal-task-${id}`} title={name}><span>{name}</span>{marker && <> <code className="work-id">{marker}</code></>}</strong>}
                {renaming?.id !== id && !managedReason && <button type="button" data-rename-trigger={id} className="icon-button" aria-label={t("작업 이름 변경")} title={t("작업 이름 변경")} disabled={busy || !!managedReason}
                  onClick={() => { if (!managedReason) setRenaming({ id, value: name }); }}><Icon name="edit"/></button>}
                <button type="button" className="icon-button" aria-label={t("Finder에서 열기")} title={`${t("Finder에서 열기")} · ${path}`} disabled={busy}
                  onClick={() => { void run(id, { type: 'session.folder', sessionId: selected.id }); }}><Icon name="folder"/></button>
              </div>
              <div className="terminal-place">
                <span className={`tag ${sessionTone(selected, state.waitingSessions)}`} tabIndex={-1} aria-describedby={described}>{label(selected, state.waitingSessions)}</span>
                <small id={`terminal-place-${id}`} title={`${accountName} · ${selected.cwd}`}>{accountName} · <code>{path}</code></small>
                {account && <WorkLimits account={account} running={!ended(selected)}/>}
              </div>
            </div>
            <div className="terminal-actions">
              <div><LimitedAccount account={account}>{limited => <>
                {switchable && switchButton(switchFirst(limited))}
                {ended(selected) ? <Button small primary={!empty && !switchFirst(limited)} title={restartReason} aria-describedby={`reconnect-limit-${id}`} disabled={busy || !!restartReason}
                    onPointerEnter={preloadTerminal}
                    onFocus={event => { preloadTerminal(); keepReconnectVisible(event.currentTarget); }} onClick={reconnect}>{t("이어가기")}</Button>
                : <Button small disabled={busy} onKeyDown={preventConfirmationRepeat} onClick={() => openConfirmation({ title: t("작업을 종료할까요?"), message: endMessage(selected, state.backgroundWork), command: { type: 'session.stop', id } })}>{t("종료")}</Button>}
              </>}</LimitedAccount></div>
              <div>{metadata}<button type="button" className="text-button terminal-size" title={`${wide ? t("메뉴와 작업 목록을 다시 표시합니다.") : t("메뉴와 작업 목록을 숨기고 터미널을 크게 봅니다.")} (⇧⌘↩)`} aria-keyshortcuts="Meta+Shift+Enter"
                onMouseDown={event => event.preventDefault()} onKeyDown={preventConfirmationRepeat} onClick={() => setExpanded(!wide)}>{wide ? <>{t("원래 크기로")}<kbd aria-hidden="true">⇧⌘↩</kbd></> : t("크게 보기")}</button></div>
            </div>
          </div>
          {ended(selected) && !managedReason && (restartReason || manageReason) && <div className="terminal-error">
            <p className="form-help">{restartReason || manageReason}</p>
            {startBlock === 'cli' && <FindCli find={() => run('', { type: 'cli.refresh' })} holdFocus={holdFocus} openSettings={openCliSettings}/>}
            {account && startBlock === 'login' && <Button small icon="link" disabled={busy}
              title={!account.owned ? t("이 계정은 원래 CLI에서 로그인합니다. 터미널에서 로그인한 뒤 ‘계정 상태 다시 확인’을 누르세요.") : undefined}
              onClick={() => void run(id, { type: account.owned ? 'account.login' : 'account.refresh', id: account.id })}>{account.owned ? t("로그인 연결") : t("계정 상태 다시 확인")}</Button>}
          </div>}
          {ended(selected) && account && !restartReason && <ReconnectLimit id={`reconnect-limit-${id}`} account={account}/>}
          {failureNotice}
          {selected.error && <div className="inline-error terminal-error" role="alert">
            <p>{selected.error === projectUnavailable && ended(selected) ? t("기존 프로젝트 폴더가 원래 위치에 없습니다. 대화는 남아 있습니다. 디스크를 연결하거나 폴더를 복원한 뒤 다시 시도하세요. 폴더를 옮겼다면 ‘새 위치 고르기’로 새 폴더를 고르세요.") : displayMessage(selected.error)}</p>
            {selected.error === projectUnavailable ? ended(selected) && <div className="detail-toolbar">
              <Button small icon="folder" title={folderReason} disabled={busy || !!folderReason} onClick={() => void chooseFolder(selected, !restartReason, pending.has(id))}>{t("새 위치 고르기")}</Button>
            </div> : account && <div className="detail-toolbar">
              <ConflictAction message={selected.error} accountId={account.id}><Button small onClick={() => details(account.id)}>{t("계정 상세 열기")}</Button></ConflictAction>
              {ended(selected) && state.terminalGenerations?.[id] === undefined && !pending.has(id) &&
                <Button small icon="plus" title={managedReason || displayMessage(workStartReason(account, state.cli))} disabled={busy || !!managedReason || !!workStartReason(account, state.cli)}
                  onPointerEnter={preloadTerminal} onFocus={preloadTerminal}
                  onClick={() => launch(account.id, selected.cwd)}>{t("새 작업 시작")}</Button>}
            </div>}
          </div>}
        <TerminalLoader key={selected.id} id={selected.id} describedBy={described} generation={state.terminalGenerations?.[id]} writable={writable} themeKey={state.appearance.digest} screenReaderMode={screenReaderMode} reportInputError={reportInputError}
          blank={ended(selected) && <>
            <Icon name="terminal"/>
            <p>{t("터미널 화면 기록이 없습니다. 화면 기록은 앱을 종료하면 지워집니다.")}{selected.transcript && !empty && !selected.error && <><br/>{t("대화는 남아 있어 ‘이어가기’를 누르면 계속됩니다.")}</>}</p>
            {empty && <Button primary icon="plus" title={managedReason || accountReason} disabled={busy || !!managedReason || !!accountReason} onPointerEnter={preloadTerminal} onFocus={preloadTerminal} onClick={() => launch(selected.accountId, selected.cwd)}>{t("새 작업 시작")}</Button>}
          </>}/>
        <div className="terminal-footer"><span className="terminal-record" title={selected.nativeId ?? undefined}>{selected.provider === 'claude' ? 'Claude Code' : 'Codex'} · {selected.nativeId ? t("대화 ID {0}", [selected.nativeId.slice(0, 8)]) : t("대화 기록을 기다리는 중")}{!writable && <> · {t("읽기 전용 터미널 기록")}</>}</span>
          {resumeId && <button type="button" className="text-button" disabled={busy || !!managedReason}
            title={managedReason || (ended(selected) ? t("현재 계정 폴더의 이 대화를 지정합니다. 앱 작업과 터미널 기본 계정은 바뀌지 않습니다.")
              : t("외부 터미널에서 이어 쓰기 전에 이 작업을 종료하세요. 함께 쓰면 대화가 갈라질 수 있습니다."))} onClick={() => {
              void run(id, { type: 'terminal.copyCommand', id: selected.accountId, resume: true, sourceId: selected.accountId, nativeId: resumeId, cwd: selected.cwd },
                ended(selected) ? t("이 계정의 원본 대화를 이어가는 명령을 복사했습니다. 외부 터미널에 붙여넣으세요.")
                  : t("이 계정의 원본 대화를 이어가는 명령을 복사했습니다. 이 작업을 종료한 뒤 외부 터미널에 붙여넣으세요."));
            }}><Icon name="copy"/>{t("원본 대화 이어가기 명령 복사")}</button>}<TerminalShortcut/></div></>}</div>; })}
        {!selectedVisible && <div className="quiet-empty"><Icon name="terminal"/><p>{selected ? (selected.archivedAt ? t("선택한 작업은 보관함에 있습니다. 대화는 그대로 남아 있습니다.") : t("선택한 작업이 지금 목록에 없습니다. 실행 중이면 그대로 계속됩니다.")) : latestActive && activeCount > 0 ? t("실행 중인 작업 {0}개가 있습니다. 목록에서 선택하거나 아래 버튼으로 바로 여세요.", [activeCount]) : visible.length ? t("목록에서 작업을 선택해 주세요.") : t("작업을 시작하면 터미널이 여기에 표시됩니다.")}</p>{selected ? <Button onClick={() => { revealSelection.current = selected.id; setQuery(''); setView(selected.archivedAt ? 'archived' : 'all'); }}>{t("선택한 작업 보기")}</Button> : latestActive && <Button onPointerEnter={preloadTerminal} onFocus={preloadTerminal} onClick={() => select(latestActive.id)}>{t("최근 활성 작업 열기")}</Button>}</div>}
      </div></div>
    {!managedReason && sessionNotice}
    {confirmation && <Modal title={confirmation.title} description={<>{displayMessage(confirmation.message)}{confirmation.ids && <> {confirmation.confirmedRemovals === undefined ? t("정리 대상 {0}개", [confirmation.ids.length]) : t("정리 확인 {0}개 · 재시도 대상 {1}개", [confirmation.confirmedRemovals, confirmation.ids.length])}</>}</>} pending={confirmingAction} close={() => { if (!confirming.current) { setModalError(null); setConfirmation(null); } }}>
      {modalError && <p className="inline-error" role="alert">{displayMessage(modalError.message)}</p>}
      {confirmation.folders && <>
        <p className="form-help">{t("CLI가 새 폴더를 신뢰하는지 물으면 터미널에서 답하세요.")}</p>
        <div className="folder-preview"><Icon name="folder"/><div><span>{t("이전 위치")}</span><code>{displayPath(confirmation.folders.from, state.home)}</code></div></div>
        <div className="folder-preview"><Icon name="folder"/><div><span>{t("새 위치")}</span><code>{displayPath(confirmation.folders.to, state.home)}</code></div></div>
      </>}
      <div className="modal-actions">
        <Button data-initial-focus disabled={confirmingAction} onClick={() => { setModalError(null); setConfirmation(null); }}>{t("취소")}</Button>
        <Button primary danger={!confirmation.folders} icon={confirmingAction ? 'refresh' : undefined} disabled={disabled} aria-busy={confirmingAction || undefined} onClick={event => {
          // At higher zoom the new button can appear under the opening double-click.
          if (event.detail <= 1) void confirm();
        }}>{confirmingAction ? (confirmation.command ? t("진행 중") : t("정리 중…")) : confirmCommand?.type === 'session.relocate' ? t("위치 변경") : confirmCommand ? confirmationName(confirmCommand) : t("목록에서 제거")}</Button>
      </div>
    </Modal>}
  </>;
}, (previous, next) => {
  if (!previous.pageVisible && !next.pageVisible) {
    return previous.view === next.view && previous.confirmation === next.confirmation && previous.visited === next.visited &&
      // Discard the previous generation's input even while the workspace is hidden.
      previous.visited.every(id => previous.state.terminalGenerations?.[id] === next.state.terminalGenerations?.[id]);
  }
  return previous.pageVisible === next.pageVisible &&
    previous.state === next.state &&
    previous.busy === next.busy &&
    previous.busySession === next.busySession &&
    previous.selectedSession === next.selectedSession &&
    previous.reveal === next.reveal &&
    previous.guided === next.guided &&
    previous.screenReaderMode === next.screenReaderMode &&
    previous.startReason === next.startReason &&
    previous.launch === next.launch &&
    previous.switchWork === next.switchWork &&
    previous.view === next.view &&
    previous.confirmation === next.confirmation &&
    previous.visited === next.visited;
});
