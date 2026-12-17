import * as pty from 'node-pty';
import { setImmediate as nextTurn, setTimeout as delay } from 'node:timers/promises';
import { randomUUID, createHash } from 'node:crypto';
import { statSync, realpathSync } from 'node:fs';
import { join, isAbsolute, dirname } from 'node:path';
import type { Account, AppEvent, AppState, Command, ManagedSession, SwitchPreview, SwitchOperation, SwitchEntry, SessionResumeDescriptor, TerminalStream } from '../shared/types';
import type { Store, SwitchStart } from './store';
import { StatePublicationError } from './state-file';
import { switchEntryResolved, switchEntryRunning, switchReferences, switchStatus } from '../shared/switch-operation';
import type { Providers } from './providers';
import { accountEnv, safeError } from './runtime';
import { presentation } from './cli-presentation';
import { assertSubscription } from './domain';
import { newCodexBinding, validBinding, recoveryHint } from './codex-binding';
import { SessionActivity } from './session-activity';
import { TerminalControl, terminalBufferLimit } from '../shared/terminal-control';
import { TerminalBuffers } from './terminal-buffers';
import { ConversationExecutionChanged, ConversationJobs, type NativeRunner } from './conversation-jobs';
import type { ConversationJob, ConversationResult } from './conversation-job-records';
import { terminalSize, type TerminalSize } from '../shared/terminal-size';
import { ClaudeSettingsOverlays } from './claude-settings';
import { CliSettings } from './cli-settings';
import { WorkHistory } from './work-history';
import { ledgerBusy } from './usage-ledger';
import type { SharedWorkspace } from './shared-workspace';
import { assertResumeFiles, directoryIdentity } from './file-publication';
import { volumeAddon } from './native-volume';
import { OperationError } from './operation-error';
import { canonicalEdit, discardWidths, nextLine, rememberLine, type CanonicalEdit, type TerminalLine } from './terminal-line';

type Execution = {
  sessionIndex: number; inputHeld?: boolean; awaitingEcho?: boolean; stopRevision?: number; control: TerminalControl; terminal: pty.IPty;
  exited: boolean; finished: Promise<void>; stop?: Promise<void>; history?: { id: string; nativeId: string | null };
  line?: TerminalLine; inputWait?: AbortController;
};

const finishingExit = 'CLI가 종료되었습니다. 세션 종료 처리가 끝날 때까지 잠시 기다려 주세요.';
const inputTooLong = '입력이 잘릴 수 있어 전송하지 않았습니다. 터미널에 남은 내용을 확인하고 CLI가 준비되면 다시 입력하세요.';
const multilineRisk = '여러 줄이 따로 실행될 수 있어 붙여넣지 않았습니다. 터미널을 확인한 뒤 CLI가 준비되면 다시 붙여넣거나 한 줄씩 입력하세요.';
// Older native modules cannot verify a PTY. Keep ordinary keys usable within
// the POSIX minimum line size, without assuming that a long paste is safe.
const minimumLine = { limit: 255, cr: true, lf: true };
type InputPlan = { line?: TerminalLine; edit?: CanonicalEdit };
function inputLine(execution: Execution, data: string, plainMultiline = false): InputPlan | null | undefined {
  const fd = (execution.terminal as pty.IPty & { fd?: number }).fd;
  let mode;
  try { if (fd !== undefined && Number.isInteger(fd) && fd > 2) mode = volumeAddon()?.terminalInputMode?.(fd); }
  catch { mode = null; }
  if (execution.line && (!mode || !mode.utf8)) discardWidths(execution.line);
  if (mode === 0 && execution.line) execution.line = undefined;
  if (plainMultiline && execution.control.bracketedPasteEnabled) throw new OperationError('conflict', multilineRisk);
  if (mode === 0) return;
  const line = plainMultiline ? null : nextLine(mode ?? minimumLine, execution.line, data);
  if (!mode && line === null) throw new OperationError('conflict', '터미널 입력 모드를 확인하지 못해 전송하지 않았습니다. 터미널 내용을 확인하고 문제가 계속되면 앱 버전을 확인하세요.');
  if (line === null) return null;
  return { line, edit: mode ? canonicalEdit(mode, execution.line, data) : undefined };
}

function cancelInput(execution?: Execution) {
  execution?.inputWait?.abort();
  discardWidths(execution?.line);
}

type Discovery = 'automatic' | 'direct' | 'final';

const projectUnavailable = '기존 프로젝트 폴더를 확인할 수 없습니다. 원래 경로에 프로젝트 폴더를 복원한 뒤 다시 시도하세요.';
type SessionProject = { cwd: string; dev: bigint; ino: bigint };
type PreparedSessionProject = SessionProject & { settingsRevision?: number | string };
const sameProject = (a: SessionProject, b: SessionProject) => a.cwd === b.cwd && a.dev === b.dev && a.ino === b.ino;
function normalizeSettingsRevision(value: number | string | undefined): number | undefined {
  if (typeof value === 'number') return Number.isInteger(value) && value >= 0 ? value : undefined;
  if (typeof value === 'string' && /^\d+$/.test(value)) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : undefined;
  }
  return undefined;
}
export function sessionProjectDirectory(cwd: string, saved = false, expected?: SessionProject): SessionProject {
  try {
    // Saved projects have already resolved all links. Never follow a replacement
    // link, even if it now points to another valid project.
    const stat = isAbsolute(cwd) && statSync(cwd, { bigint: true });
    if (stat && stat.isDirectory() && (!saved || realpathSync(cwd) === cwd)) {
      const project = { cwd: realpathSync.native(cwd), dev: stat.dev, ino: stat.ino };
      // A rename can put another ordinary directory at the same path during CLI preparation.
      if (!expected || sameProject(project, expected)) return project;
    }
  } catch { /* Missing or inaccessible directory. */ }
  throw new Error(saved || expected ? projectUnavailable : '존재하는 프로젝트 폴더를 선택하세요.');
}

function assertLoginProfile(account: Account) {
  if (!account.owned) throw new Error('기본 계정의 로그인은 원래 CLI에서 갱신한 뒤 계정을 새로고침하세요.');
}

function initialDimensions(dimensions?: { cols: number; rows: number }): TerminalSize | undefined {
  if (!dimensions || !Number.isFinite(dimensions.cols) || !Number.isFinite(dimensions.rows)) return undefined;
  return {
    cols: Math.max(20, Math.min(500, Math.trunc(dimensions.cols))),
    rows: Math.max(5, Math.min(200, Math.trunc(dimensions.rows))),
  };
}

export class Sessions {
  terminals = new Map<string, pty.IPty>();
  buffers = new TerminalBuffers();
  readonly jobs: ConversationJobs;
  private discoveries = new Map<string, Promise<void>>();
  private starting = new Map<string, { cancelled: boolean; finished: Promise<void> }>();
  private executions = new Map<string, Execution>();
  // The session object survives a stopped PTY and its switch recovery, but not an app restart.
  private readonly projects = new WeakMap<ManagedSession, SessionProject>();
  private closing = false;
  private closingDeadline = Infinity;
  private drained?: Promise<void>;
  private closingFailures: Error[] = [];
  private generations = new Map<string, number>();
  private restarting = new Set<string>();
  private runningSave?: { id: string; done: Promise<void>; cancel: AbortController };
  private polling?: Promise<void>;
  private switching = new Set<string>();
  private switchingProviders = new Set<string>();
  private previewingProviders = new Set<string>();
  private previews = new Map<string, SwitchPreview & { generations: (number | undefined)[] }>();
  private stopping = new Set<string>();
  sequences = new Map<string, number>();
  private watched?: Map<string, 'active' | 'background'>;
  private outputPackets = new Map<string, Extract<AppEvent, { type: 'terminal' }>>();
  private outputTick?: NodeJS.Timeout;
  private backgroundTick?: NodeJS.Timeout;
  private windowVisible = true;
  private activities = new Map<string, SessionActivity>();
  private dimensions = new Map<string, TerminalSize>();
  private readonly workHistory: WorkHistory;
  workHistoryError?: string;
  constructor(readonly store: Store, readonly providers: Providers, readonly emit: (event: AppEvent) => void, readonly changed: () => void, readonly afterLogin: (session: ManagedSession) => void, readonly launcherEntry = join(process.cwd(), 'dist-electron/launcher.cjs'), private readonly spawnTerminal: typeof pty.spawn = pty.spawn, nativeRunner?: NativeRunner, readonly workspace?: SharedWorkspace, private readonly appearanceMode?: () => 'dark' | 'light' | 'system' | undefined) { this.jobs = new ConversationJobs(launcherEntry, nativeRunner); this.workHistory = new WorkHistory(store.directory); }
  beginClosing(deadline = performance.now() + 10000) {
    const started = !this.closing;
    this.closing = true; this.closingDeadline = Math.min(this.closingDeadline, deadline);
    if (started) {
      this.runningSave?.cancel.abort();
      for (const execution of this.executions.values()) cancelInput(execution);
      this.jobs.cancelAll(); this.watchTerminals([]);
    }
  }
  watchTerminals(streams: TerminalStream[] | null) {
    const previous = this.watched;
    if (streams === null) this.watched = undefined;
    else {
      this.watched = new Map();
      for (const stream of streams) {
        if (typeof stream === 'string') this.watched.set(stream, 'active');
        else if (!this.watched.has(stream.id)) this.watched.set(stream.id, 'background');
      }
    }
    // Seal a pending packet before handing its stream to the other timer.
    for (const id of [...this.outputPackets.keys()]) {
      if (this.watched && !this.watched.has(id)) this.outputPackets.delete(id);
      else if ((previous?.get(id) === 'background') !== this.inBackground(id)) this.flushOutput(id);
    }
    if (!this.outputPackets.size) {
      clearTimeout(this.outputTick); this.outputTick = undefined;
      clearTimeout(this.backgroundTick); this.backgroundTick = undefined;
    }
    this.buffers.evictInactive(this.isBufferProtected);
  }
  private isBufferProtected = (id: string) =>
    this.terminals.has(id)
    || this.executions.has(id)
    || this.starting.has(id)
    || this.restarting.has(id)
    || this.switching.has(id)
    || this.watched?.has(id) === true;
  private inBackground(id: string) { return this.watched?.get(id) === 'background'; }
  setWindowVisible(visible: boolean) {
    if (this.windowVisible === visible) return;
    this.windowVisible = visible;
    if (visible && this.outputTick) {
      clearTimeout(this.outputTick);
      this.flushOutputs();
    }
  }
  private flushOutputs = (background = false) => {
    if (background) this.backgroundTick = undefined;
    else this.outputTick = undefined;
    for (const key of [...this.outputPackets.keys()]) if (this.inBackground(key) === background) this.flushOutput(key);
  };
  private flushOutput(id: string) {
    const packet = this.outputPackets.get(id);
    if (packet) { this.outputPackets.delete(id); this.emit(packet); }
  }
  private output(id: string, generation: number, data: string) {
    const pending = this.outputPackets.get(id);
    const merge = pending && pending.generation === generation && pending.data.length + data.length <= terminalBufferLimit;
    if (pending && !merge) this.flushOutput(id);
    this.buffers.append(id, data);
    if (merge) { pending.data += data; return; }
    const sequence = (this.sequences.get(id) ?? 0) + 1;
    this.sequences.set(id, sequence);
    if (this.watched && !this.watched.has(id)) return;
    // A sequence identifies one ordered delivery. A snapshot seals the current
    // packet before exposing its sequence, even in the middle of a PTY burst.
    this.outputPackets.set(id, { type: 'terminal', id, generation, data, sequence });
    if (sequence === 1 && this.windowVisible && !this.inBackground(id)) {
      this.flushOutput(id);
      return;
    }
    // Keep ordinary output from retained tabs off the visible 8 ms timer.
    if (this.inBackground(id)) this.backgroundTick ??= setTimeout(this.flushOutputs, 64, true);
    else this.outputTick ??= setTimeout(this.flushOutputs, this.windowVisible ? 1000 / 120 : 64);
  }
  private assertOpen() { if (this.closing) throw new Error('앱 종료 중에는 세션 작업을 시작할 수 없습니다.'); }
  async start(account: Account, cwd: string, name: string, kind: 'work' | 'login' = 'work', prepared?: PreparedSessionProject | boolean, dimensions?: { cols: number; rows: number }, settingsRevision?: number | string) {
    this.assertOpen();
    this.registered(account);
    if (this.switchingProviders.has(account.provider)) throw new Error('계정 전환 중입니다. 잠시 기다려 주세요.');
    const preparedProject = prepared && typeof prepared === 'object' ? prepared : undefined;
    const isPrepared = Boolean(prepared);
    const project = sessionProjectDirectory(cwd, isPrepared, preparedProject);
    cwd = project.cwd;
    if (kind === 'login') assertLoginProfile(account);
    if (kind === 'login' && this.store.state.sessions.some(s => s.kind === 'login' && s.provider === account.provider && (this.terminals.has(s.id) || s.loginState === 'checking'))) throw new Error('진행 중인 로그인을 먼저 완료하거나 종료해 주세요.');
    if (kind === 'work' && !isPrepared) { await this.providers.assertExecutionIdentity(account); this.assertOpen(); this.registered(account); }
    const session: ManagedSession = { id: randomUUID(), kind, provider: account.provider, accountId: account.id, cwd, name: name.trim() || (kind === 'login' ? `${account.name} 로그인` : '새 작업'), nativeId: kind === 'work' && account.provider === 'claude' ? randomUUID() : null, transcript: null, state: 'starting', startedAt: Date.now(), ...(kind === 'login' ? { loginState: 'waiting' as const } : {}) };
    if (kind === 'work' && account.provider === 'codex') session.codexBinding = newCodexBinding();
    if (kind === 'login') this.trimLogins();
    const topProject = this.store.state.recentProjects?.[0];
    const includeRecentProject = kind === 'work' && !(topProject?.cwd === cwd && Date.now() - topProject.lastUsedAt < 10_000);
    const previousRecentEntry = includeRecentProject ? this.store.state.recentProjects?.find(item => item.cwd === cwd) : undefined;
    const restoreRecentProjects = () => {
      if (!includeRecentProject || !this.store.state.recentProjects) return;
      const without = this.store.state.recentProjects.filter(item => item.cwd !== cwd);
      this.store.state.recentProjects = previousRecentEntry
        ? [...without, { ...previousRecentEntry }].sort((a, b) => b.lastUsedAt - a.lastUsedAt).slice(0, 12)
        : without;
    };
    let finish!: () => void;
    const preparation = { cancelled: false, finished: new Promise<void>(resolve => { finish = resolve; }) };
    this.starting.set(session.id, preparation);
    let committed = false;
    try {
      try {
        const patch: Partial<AppState> = {
          sessions: [...this.store.state.sessions, session],
          ...(includeRecentProject ? { recentProjects: this.store.projectsWith(cwd) } : {}),
        };
        this.store.commit(patch);
        committed = true;
        await this.spawn(session, account, false, {
          workspacePrepared: isPrepared,
          settingsPrepared: isPrepared,
          settingsRevision: settingsRevision ?? preparedProject?.settingsRevision,
          identityVerified: kind === 'work',
          project,
          dimensions,
        });
      } catch (error) {
        if (committed) restoreRecentProjects();
        if (!this.closing && !preparation.cancelled && this.store.state.sessions.includes(session)) {
          session.state = 'error'; if (kind === 'login') session.loginState = 'error'; session.error = safeError(error);
          try { if (this.store.writable) this.store.save(); }
          catch { /* Preserve the original start/spawn error when saving the error state fails. */ }
          finally { this.changed(); }
        } else if (committed && includeRecentProject && !this.closing && this.store.writable) {
          try { this.store.save(); } catch {}
        }
        throw error;
      }
      this.assertOpen();
      this.changed(); return session;
    } finally { this.starting.delete(session.id); finish(); }
  }
  private saveRunning(session: ManagedSession, save: () => void) {
    try { save(); }
    catch (error) { this.runningError(session, error); }
  }
  private runningError(session: ManagedSession, error: unknown) {
    if (!this.terminals.has(session.id)) throw error;
    session.error = '세션은 실행 중이지만 상태 저장에 문제가 있습니다. 터미널과 저장 위치를 확인하세요.';
  }
  private async saveRestarted(session: ManagedSession, account: Account, execution: Execution) {
    const { id, startedAt } = session, generation = this.generations.get(id);
    const same = () => this.sessionById(id) === session && this.generations.get(id) === generation &&
      session.startedAt === startedAt && session.accountId === account.id && this.store.state.accounts.includes(account);
    const active = () => same() && this.executions.get(id) === execution && !execution.exited && this.terminals.get(id) === execution.terminal;
    const cancel = new AbortController();
    const pending = this.store.saveRunning(() => !this.closing && active(), cancel.signal);
    this.runningSave = { id, done: pending, cancel };
    try { await pending; }
    catch (error) {
      if (this.closing) { this.closingFailures.push(new Error(safeError(error))); throw error; }
      if (!active()) throw error;
      this.runningError(session, error);
    } finally { this.runningSave = undefined; }
    this.assertOpen();
    // An early exit owns the final discovery and its stopped/error revision.
    if (execution.exited) await execution.finished;
    this.assertOpen();
    if (!same() || !execution.exited && !active()) throw new Error('세션 실행이 변경되었습니다.');
  }
  private async spawn(
    session: ManagedSession,
    account: Account,
    resume: boolean,
    options: {
      workspacePrepared?: boolean;
      settingsPrepared?: boolean;
      settingsRevision?: number | string;
      identityVerified?: boolean;
      project?: SessionProject;
      dimensions?: { cols: number; rows: number };
    } = {},
  ) {
    let project = options.project;
    const assertCurrent = () => {
      this.assertOpen();
      if (this.starting.get(session.id)?.cancelled) throw new Error('세션 시작이 취소되었습니다.');
      if (!this.store.state.sessions.includes(session) || session.accountId !== account.id) throw new Error('세션 등록 정보가 변경되었습니다.');
    };
    assertCurrent();
    this.registered(account);
    let needIdentity = session.kind === 'work' && !options.identityVerified;
    if (session.kind === 'work' && this.workspace && !options.workspacePrepared) {
      await this.workspace.prepare(account);
      assertCurrent();
      needIdentity = true;
    }
    let resumeResult: ConversationResult | undefined;
    if (resume && session.kind === 'work') {
      const stampBeforeResume = options.identityVerified ? this.providers.credentialStamp(account) : null;
      resumeResult = await this.conversation('resume', session, account);
      assertCurrent(); this.applyConversation(session, resumeResult);
      if (stampBeforeResume === null || this.providers.credentialStamp(account) !== stampBeforeResume) {
        needIdentity = true;
      }
    }
    const binary = this.providers.binary(account);
    if (session.kind === 'login') assertLoginProfile(account);
    const providedRevision = options.settingsPrepared ? normalizeSettingsRevision(options.settingsRevision) : undefined;
    const cliSettings = session.kind === 'work' && providedRevision === undefined
      ? new CliSettings(this.store.directory, this.launcherEntry)
      : undefined;
    const settingsRevision = session.kind === 'work'
      ? (providedRevision !== undefined
        ? providedRevision
        : (options.settingsPrepared
          ? cliSettings!.effective(account).revision
          : cliSettings!.apply(account, candidate => this.providers.verify(candidate))))
      : undefined;
    let args: string[];
    if (session.kind === 'login') args = account.provider === 'claude' ? ['auth', 'login', '--claudeai'] : ['login'];
    else if (account.provider === 'claude') args = resume ? ['--resume', session.transcript!] : ['--session-id', session.nativeId!];
    else args = [...(resume && session.nativeId ? ['resume', session.nativeId] : []), '--no-daemon', '--no-alt-screen', '-C', session.cwd, '-c', 'tui.terminal_title=["status"]'];
    if (needIdentity) { await this.providers.assertExecutionIdentity(account); assertCurrent(); this.registered(account); }
    session.startedAt = Date.now(); session.state = 'starting'; delete session.error;
    if (session.kind === 'login') { session.loginState = 'waiting'; this.buffers.delete(session.id); }
    const overlays = account.provider === 'claude' && session.kind === 'work' ? new ClaudeSettingsOverlays(this.store.directory, true) : undefined;
    let display: ReturnType<typeof presentation>;
    try { display = presentation(account, this.store.state.settings, args, session.kind === 'work', process.execPath, dirname(this.launcherEntry), overlays); }
    catch (error) { overlays?.abort(); throw error; }
    const banner = (this.buffers.has(session.id) ? '\x1b[?2004l' : '') + (display.banner ?? '');
    const generation = (this.generations.get(session.id) ?? 0) + 1; this.generations.set(session.id, generation);
    if (banner) this.output(session.id, generation, banner);
    const env = accountEnv(account, binary, this.providers.home);
    const theme = this.appearanceMode?.();
    if (theme === 'light') env.COLORFGBG = '0;15';
    else if (theme === 'dark') env.COLORFGBG = '15;0';
    if (session.kind === 'work') this.workspace?.environment(account, env);
    if (session.kind === 'work' && account.provider === 'codex') {
      if (!validBinding(session.codexBinding)) throw new Error(`실행 식별자를 확인하지 못했습니다. ${recoveryHint}`);
      env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE = session.codexBinding.originator;
    }
    const activity = session.kind === 'work' ? new SessionActivity(account.provider, session.transcript) : undefined;
    this.assertOpen(); this.registered(account);
    const initial = initialDimensions(options.dimensions);
    if (initial) this.dimensions.set(session.id, initial);
    const size = initial ?? this.dimensions.get(session.id) ?? { cols: 120, rows: 32 };
    let terminal: pty.IPty;
    try {
      overlays?.beforeSpawn(); assertCurrent();
      try { assertResumeFiles(resumeResult?.resumeFiles); }
      catch (error) {
        if (session.codexBinding) session.codexBinding = { ...session.codexBinding, status: 'blocked', error: safeError(error) };
        throw error;
      }
      if (session.kind === 'work') project = sessionProjectDirectory(session.cwd, true, project);
      terminal = this.spawnTerminal(binary, display.args, { name: 'xterm-256color', ...size, cwd: session.cwd, env: env as Record<string, string> });
    } catch (error) { overlays?.abort(); throw error; }
    if (session.kind === 'work' && project) this.projects.set(session, project);
    overlays?.track(terminal.pid);
    this.terminals.set(session.id, terminal);
    if (activity) this.activities.set(session.id, activity);
    let workExecutionId: string | undefined;
    if (settingsRevision !== undefined) {
      try { workExecutionId = this.workHistory.start(session, account, settingsRevision); this.workHistoryError=undefined; }
      catch { this.workHistoryError='작업의 실행 이력을 저장하지 못했습니다. 사용량 화면에서 저장 위치를 확인하세요.'; }
    }
    let finish!: (error?: Error) => void;
    const execution: Execution = { sessionIndex: this.store.state.sessions.indexOf(session), control: activity?.terminal ?? new TerminalControl(), terminal, exited: false, finished: new Promise<void>((resolve, reject) => { finish = error => error ? reject(error) : resolve(); }) };
    if (workExecutionId) execution.history = { id: workExecutionId, nativeId: session.nativeId };
    void execution.finished.catch(() => {});
    this.executions.set(session.id, execution);
    const current = () => this.sessionById(session.id) === session && this.store.state.accounts.includes(account)
      && session.accountId === account.id && this.executions.get(session.id) === execution && this.generations.get(session.id) === generation;
    // Some CLIs print an error before the PTY reports exit. Observe initial output and
    // allow that exit to settle before committing a successful switch.
    let onOutput: (() => void) | undefined, onEarlyExit: (() => void) | undefined;
    const opening = this.switching.has(session.id) && new Promise<boolean>(resolve => {
      let timer = setTimeout(() => resolve(false), 8000);
      onOutput = () => {
        onOutput = undefined;
        clearTimeout(timer); timer = setTimeout(() => resolve(true), 150);
      };
      onEarlyExit = () => { clearTimeout(timer); resolve(false); };
    });
    terminal.onData(data => {
      if (!current() || this.terminals.get(session.id) !== terminal) return;
      if (data) onOutput?.();
      this.output(session.id, generation, data);
      if (this.closing) return;
      const requested = activity ? activity.output(data) : execution.control.output(data);
      // An echo observer can read the buffer or answer a query synchronously.
      if (execution.awaitingEcho || (requested && (!this.windowVisible || this.inBackground(session.id)))) {
        execution.awaitingEcho = false; this.flushOutput(session.id);
      }
      if (activity?.working && session.state !== 'busy') { session.state = 'busy'; this.changed(); }
      else if (session.state === 'starting' && (session.kind === 'login' || account.provider === 'claude' || activity?.safe)) { session.state = 'idle'; this.changed(); }
    });
    terminal.onExit(({ exitCode, signal }) => {
      if (execution.exited) return;
      execution.exited = true;
      const endedAt = Math.max(session.startedAt, Date.now());
      cancelInput(execution);
      if (this.executions.get(session.id) === execution) this.flushOutput(session.id);
      onEarlyExit?.();
      // A CLI can survive SIGTERM. Only a receipt for input submitted after
      // that request proves the user continued work on the same execution.
      const successful = exitCode === 0 && !signal;
      const stopping = this.closing || this.stopping.has(session.id), revision = execution.stopRevision;
      let cancelled = stopping || (revision !== undefined && !activity?.acknowledgedAfter(revision));
      const pending = !successful && !stopping && cancelled && revision !== undefined ? activity?.pendingAtExit(revision) : undefined;
      const recordEnd = () => {
        if (workExecutionId) try { this.workHistory.end(workExecutionId, successful || cancelled ? 'stopped' : 'interrupted', endedAt); } catch (error) {
          // WorkHistory rethrows a SQLite lock only after saving the cutoff.
          // Reports already track that file as pending until collection succeeds.
          if (!ledgerBusy(error)) this.workHistoryError='작업 종료 이력을 저장하지 못했습니다. 사용량 귀속이 불완전할 수 있습니다.';
        }
      };
      recordEnd();
      if (this.terminals.get(session.id) === terminal) this.terminals.delete(session.id);
      void (async () => {
        let failure: Error | undefined;
        try {
          if (!current()) return;
          if (this.closing) await this.finalDiscover(session, account);
          else await this.discover(session, account);
          if (!current()) return;
          // The last turn can be recorded between polls. Only read the file
          // observed at exit, once prior discovery has finished using the parser.
          if (pending && activity && !this.closing && this.store.writable && session.transcript &&
              (account.provider !== 'codex' || session.codexBinding?.status === 'verified')) {
            const path = session.transcript, work = this.registered(account, this.workspace);
            const eligible = () => current() && !this.closing && this.store.writable && session.transcript === path;
            await activity.read(work.directory, path, eligible, pending.file);
            if (!current()) return;
            if (eligible() && activity.acknowledgedAfter(pending.revision)) { cancelled = false; recordEnd(); }
          }
          session.state = this.closing || cancelled || successful ? 'stopped' : 'error';
          if (session.state === 'error' && !session.error) session.error = `CLI가 종료되었습니다 (${signal ? 'SIG ' + signal : exitCode}). 터미널의 안내를 확인하세요.`;
          if (session.kind === 'login') {
            session.loginState = this.closing || cancelled ? 'cancelled' : successful && this.store.writable ? 'checking' : 'error';
            if (session.loginState === 'cancelled') delete session.error;
          }
          if (this.store.writable) {
            if (session.loginState === 'checking') this.publishEffect(() => this.store.save());
            else this.store.save();
          }
          this.changed();
          if (!this.closing && session.kind === 'login' && session.loginState === 'checking' && this.store.writable) this.afterLogin(session);
        } catch (error) {
          failure = new Error(safeError(error));
          if (current()) {
            session.state = this.closing ? 'stopped' : 'error'; session.error = failure.message;
            if (session.kind === 'login') session.loginState = this.closing || cancelled ? 'cancelled' : 'error';
            try { if (this.store.writable) this.store.save(); } catch (saveError) { failure = new Error(safeError(saveError)); }
            this.changed();
          }
        } finally {
          try { overlays?.release(); } catch (error) { failure = new Error(safeError(error)); }
          if (this.activities.get(session.id) === activity) this.activities.delete(session.id);
          if (this.executions.get(session.id) === execution) {
            this.executions.delete(session.id);
            // The scrollback is already readable. Compression checks the snapshot
            // before replacing it and may wait behind unrelated libuv work.
            if (!this.closing) {
              void this.buffers.compact(session.id)
                .catch(() => {})
                .finally(() => { if (!this.closing) this.buffers.evictInactive(this.isBufferProtected); });
            }
          }
          if (session.kind === 'login' && !this.closing && this.store.writable) {
            try { this.trimLogins(); } catch (error) { failure = new Error(safeError(error)); }
          }
          if (failure && this.closing) this.closingFailures.push(failure);
          finish(failure);
        }
      })();
    });
    if (opening) {
      const started = await opening;
      onOutput = onEarlyExit = undefined;
      if (execution.exited) await execution.finished;
      this.assertOpen();
      if (!started || execution.exited || !current()) throw new Error(session.error ?? 'CLI 재접속을 확인하지 못했습니다. 터미널을 확인한 뒤 복구하세요.');
    }
  }
  // Retry just the metadata publication after an effect, never the PTY or login.
  private publishEffect(save: () => void) {
    for (let attempt = 0; ; attempt++) {
      try { save(); return; }
      catch (error) {
        if (!(error instanceof StatePublicationError)) throw error;
        if (error.publication === 'published-verified') return;
        if (attempt || error.publication !== 'not-published' || !this.store.writable) throw error;
      }
    }
  }
  switchingRows() { return this.switching.size ? this.snapshotSessions() : undefined; }
  snapshotSessions() {
    const sessions = this.store.state.sessions;
    return this.switching.size ? sessions.map(session => this.switching.has(session.id) ? { ...session, state: 'switching' as const } : session) : sessions;
  }
  private connectedTerminal(id: string) {
    const terminal = this.terminals.get(id);
    if (!terminal || this.executions.get(id)?.exited) return;
    // node-pty 1.1 closes the Unix socket and disables write before onExit.
    // Keep tracking the process until exit, but never reuse its closed descriptor.
    const tty = terminal as pty.IPty & { _socket?: { destroyed: boolean }; _writable?: boolean };
    if (!tty._socket?.destroyed && tty._writable !== false) return terminal;
  }
  liveGenerations(): Record<string, number> {
    const generations: Record<string, number> = {};
    for (const id of this.terminals.keys()) if (this.connectedTerminal(id)) generations[id] = this.generations.get(id)!;
    return generations;
  }
  private assertTerminalSession(id: string) {
    // A stopped session also mounts a read-only terminal on selection.
    if (!this.store.privateSessionProvider(id)) this.get(id);
  }
  buffer(id: string) {
    this.assertTerminalSession(id); this.flushOutput(id);
    const generation = this.connectedTerminal(id) ? this.generations.get(id) : undefined;
    const data = this.buffers.get(id) ?? '';
    return { data, sequence: this.sequences.get(id) ?? 0, ...(generation !== undefined && { generation, ...this.executions.get(id)?.control.snapshot(data) }) };
  }
  input(id: string, data: string, generation?: number, plainMultiline = false) {
    this.assertOpen();
    const session = this.get(id), execution = this.executions.get(id), current = this.generations.get(id);
    if (this.switching.has(id) || execution?.inputHeld) throw new Error('계정 전환 중이라 이번 입력이 전달되지 않았습니다. 현재 계정과 터미널 기록을 확인한 뒤 누락된 부분만 다시 입력하세요.');
    if (!execution || !current || execution.inputWait || this.connectedTerminal(id) !== execution.terminal || this.stopping.has(id) || (generation !== undefined && generation !== current)) return false;
    const plan = inputLine(execution, data, plainMultiline);
    if (plan === null) return this.waitForInput(session, execution, current, data, plainMultiline);
    return this.sendInput(session, execution, data, plan);
  }
  private async waitForInput(session: ManagedSession, execution: Execution, generation: number, data: string, plainMultiline: boolean) {
    const { id, accountId } = session;
    const wait = execution.inputWait = new AbortController();
    const deadline = performance.now() + 1500;
    try {
      for (let interval = 8; ; interval = Math.min(50, interval * 2)) {
        try { await delay(interval, undefined, { signal: wait.signal }); }
        catch (error) { if (wait.signal.aborted) return false; throw error; }
        if (wait.signal.aborted || this.closing || this.stopping.has(id) || this.switching.has(id) ||
            this.executions.get(id) !== execution || this.connectedTerminal(id) !== execution.terminal ||
            this.generations.get(id) !== generation || this.sessionById(id) !== session || session.accountId !== accountId) return false;
        if (performance.now() >= deadline) throw new OperationError('conflict', plainMultiline ? multilineRisk : inputTooLong);
        const plan = inputLine(execution, data, plainMultiline);
        if (plan !== null) return this.sendInput(session, execution, data, plan);
      }
    } finally { delete execution.inputWait; }
  }
  private sendInput(session: ManagedSession, execution: Execution, data: string, plan?: InputPlan) {
    const { id } = session;
    if ((data.includes('\r') || data.includes('\n')) && session.kind === 'work') {
      if (!session.hasInput) this.updateSession(session, { ...session, hasInput: true });
      else this.changed();
    }
    const activity = this.activities.get(id);
    // Take the transcript boundary before submitting. A single canonical
    // edit cannot submit and must not clear a draft if the write fails.
    if (!activity) execution.control.consume(data);
    else if (!plan?.edit) activity.input(data);
    if (activity?.working && session.state !== 'busy') { session.state = 'busy'; this.changed(); }
    execution.awaitingEcho = true;
    execution.terminal.write(data);
    if (plan?.edit) activity?.input(data, plan.edit);
    if (plan?.line || execution.line) execution.line = rememberLine(execution.line, plan?.line);
    return true;
  }
  submitLoginCode(id: string, code: string, generation: number) {
    this.assertOpen();
    const session = this.get(id), execution = this.executions.get(id);
    if (session.kind !== 'login' || session.provider !== 'claude' || session.loginState !== 'waiting' || !execution || this.connectedTerminal(id) !== execution.terminal || this.stopping.has(id) || this.generations.get(id) !== generation) throw new Error('인증 코드를 입력할 수 있는 Claude 로그인 세션이 없습니다. 다시 로그인해 주세요.');
    const data = code + '\r';
    const plan = execution.inputWait ? null : inputLine(execution, data);
    if (plan === null) throw new OperationError('conflict', inputTooLong);
    execution.terminal.write(data);
    execution.line = rememberLine(execution.line, plan?.line);
  }
  resize(id: string, cols: number, rows: number) {
    this.assertOpen();
    this.assertTerminalSession(id); const size = terminalSize(cols, rows); this.dimensions.set(id, size);
    this.connectedTerminal(id)?.resize(size.cols, size.rows);
  }
  private sessionById(id: string) {
    const execution = this.executions.get(id), sessions = this.store.state.sessions;
    // The list is compacted on removal. Check the cached live position each time.
    if (execution && sessions[execution.sessionIndex]?.id === id) return sessions[execution.sessionIndex];
    const index = sessions.findIndex(session => session.id === id);
    if (execution) execution.sessionIndex = index;
    return sessions[index];
  }
  get(id: string) { const session = this.sessionById(id); if (!session) throw new Error('세션을 찾을 수 없습니다.'); return session; }
  async stop(id: string, switching = false) {
    this.assertOpen();
    if (!switching && (this.switching.has(id) || this.restarting.has(id) && this.runningSave?.id !== id)) throw new Error('세션 재접속 또는 계정 전환 중입니다. 잠시 기다려 주세요.');
    const session = this.get(id), preparation = this.starting.get(id);
    if (preparation && !switching) {
      preparation.cancelled = true;
      await preparation.finished;
    }
    const execution = this.executions.get(id), terminal = this.terminals.get(id), generation = this.generations.get(id);
    if (switching) {
      const account = this.store.state.accounts.find(a => a.id === session.accountId);
      const activity = this.activities.get(id);
      if (!account || !execution || !terminal || !activity) throw new Error('세션의 현재 실행을 확인하지 못했습니다. 전환을 다시 시도하세요.');
      if (account.provider === 'codex') await this.requireCodex(session, account);
      else await this.discover(session, account);
      this.assertOpen();
      this.registered(account);
      if (session.accountId !== account.id || this.executions.get(id) !== execution || this.terminals.get(id) !== terminal || this.generations.get(id) !== generation || this.activities.get(id) !== activity) throw new Error('세션의 실행 상태가 변경되었습니다. 전환을 다시 시도하세요.');
      this.assertSwitchable(session);
      this.workProject(session);
    }
    if (execution) {
      if (execution.stop) return execution.stop;
      this.stopping.add(id);
      cancelInput(execution);
      execution.stop = new Promise<void>((resolve, reject) => {
        const interactiveClaude = session.kind === 'work' && session.provider === 'claude' && execution.control.bracketedPasteEnabled;
        if (!execution.exited && terminal) {
          try { terminal.kill('SIGTERM'); } catch {}
        }
        const timeout = () => {
          if (!execution.exited) execution.stopRevision = this.activities.get(id)?.inputRevision ?? 0;
          reject(new Error(execution.exited ? finishingExit : '세션 종료를 확인하지 못했습니다. 터미널에서 직접 종료해 주세요.'));
        };
        let timer = setTimeout(() => {
          // Claude can restore the terminal several seconds before the PTY exits.
          // Allow one more interval for cleanup, but only finished can confirm a stop.
          if (interactiveClaude && !execution.exited && !execution.control.bracketedPasteEnabled) timer = setTimeout(timeout, 5000);
          else timeout();
        }, 5000);
        execution.finished.then(() => { clearTimeout(timer); resolve(); }, error => { clearTimeout(timer); reject(error); });
      }).finally(() => { this.stopping.delete(id); delete execution.stop; });
      return execution.stop;
    }
    // A stop confirmation can arrive after the CLI has already failed.
    if ((session.state === 'stopped' || session.state === 'error') && session.loginState !== 'waiting') return;
    if (!this.closing && this.store.state.sessions.includes(session) && generation === this.generations.get(id) && !this.terminals.has(id)) {
      session.state = 'stopped';
      if (session.loginState === 'waiting') session.loginState = 'cancelled';
      if (this.store.writable) this.store.save(); this.changed();
    }
  }
  assertRestartable(id: string) {
    this.assertOpen();
    const session = this.get(id); if (session.archivedAt) throw new Error('보관된 작업을 복원한 뒤 다시 접속하세요.');
    if (switchReferences(this.store.state.switchOperations).pending.has(id)) throw new Error('이 작업의 전환 복구 화면에서 연결을 확인하세요.');
    if (this.terminals.has(id) || this.starting.has(id) || this.stopping.has(id) || this.restarting.has(id) || this.switching.has(id) || this.switchingProviders.has(session.provider)) throw new Error('이미 실행 중이거나 전환 중인 세션입니다.');
    if (session.kind === 'login' && this.store.state.sessions.some(s => s.kind === 'login' && s.provider === session.provider && (this.terminals.has(s.id) || s.loginState === 'checking'))) throw new Error('진행 중인 로그인을 먼저 완료하거나 종료해 주세요.');
    return session;
  }
  async restart(id: string, prepared?: PreparedSessionProject | boolean, dimensions?: { cols: number; rows: number }, settingsRevision?: number | string) {
    const session = this.assertRestartable(id);
    const account = this.store.state.accounts.find(a => a.id === session.accountId);
    if (!account) throw new Error('계정을 찾을 수 없습니다.');
    const preparedProject = prepared && typeof prepared === 'object' ? prepared : undefined;
    const isPrepared = Boolean(prepared);
    const project = session.kind === 'work' ? this.workProject(session, preparedProject) : sessionProjectDirectory(session.cwd);
    if (session.kind === 'login') assertLoginProfile(account);
    if (session.kind === 'work') assertSubscription(account);
    this.restarting.add(id);
    let running: Execution | undefined;
    let failed = false;
    try {
      await this.executions.get(id)?.finished;
      this.assertOpen();
      this.registered(account);
      if (session.kind === 'work' && this.workspace && !isPrepared) {
        if (this.workspace.access(account).directory === account.directory) {
          await this.providers.assertExecutionIdentity(account);
          this.assertOpen(); this.registered(account);
        }
        await this.workspace.prepare(account);
      }
      if (session.kind === 'work' && account.provider === 'codex') await this.requireCodex(session, account);
      this.assertOpen();
      await this.spawn(session, account, true, {
        workspacePrepared: true,
        settingsPrepared: isPrepared,
        settingsRevision: settingsRevision ?? preparedProject?.settingsRevision,
        identityVerified: isPrepared,
        project,
        dimensions,
      });
      if (session.kind === 'work') running = this.executions.get(id);
    }
    catch (error) { failed = true; if (!this.closing) { session.state = 'error'; if (session.kind === 'login') session.loginState = 'error'; session.error = safeError(error); } throw error; }
    finally {
      try {
        if (!this.closing) {
          // Hold at most one full state snapshot while a file sync is pending.
          if (failed) {
            try { if (this.store.writable) this.store.save(); }
            catch { /* Preserve the original restart/spawn error when saving the error state fails. */ }
          } else if (running && !running.exited && !this.runningSave) await this.saveRestarted(session, account, running);
          else if (this.store.writable) this.saveRunning(session, () => this.store.save());
        }
      } finally { this.restarting.delete(id); }
      if (!this.closing) this.changed();
    }
    return session;
  }
  discover(session: ManagedSession, account: Account, mode: 'direct' | 'automatic' = 'direct'): Promise<void> {
    if (this.closing) return Promise.resolve();
    return this.discoverOwned(session, account, mode);
  }
  private discoverOwned(session: ManagedSession, account: Account, mode: Discovery, deadline = Infinity): Promise<void> {
    const final = mode === 'final';
    const generation = this.generations.get(session.id), accountId = session.accountId;
    const previous = this.discoveries.get(session.id) ?? Promise.resolve();
    const current = () => (!this.closing || final && performance.now() < deadline) && this.store.writable && this.sessionById(session.id) === session && this.store.state.accounts.includes(account)
      && generation === this.generations.get(session.id) && accountId === session.accountId && account.id === accountId;
    const next = previous.catch(() => {}).then(async () => {
      if (!current()) return;
      await this.discoverCurrent(session, account, current, mode);
    }).finally(() => { if (this.discoveries.get(session.id) === next) this.discoveries.delete(session.id); });
    this.discoveries.set(session.id, next); return next;
  }
  private async requireCodex(session: ManagedSession, account: Account) {
    await this.discover(session, account);
    this.assertOpen();
    if (!validBinding(session.codexBinding) || session.codexBinding.status !== 'verified' || !session.nativeId || !session.transcript) throw new Error(session.error ?? `원본 대화를 확인하지 못했습니다. ${recoveryHint}`);
  }
  private async discoverCurrent(session: ManagedSession, account: Account, current: () => boolean, mode: Discovery) {
    if (session.kind !== 'work') return;
    let result: ConversationResult;
    try { result = await this.conversation('discover', session, account, undefined, true, () => { if (!current()) throw new Error('세션 실행이 변경되었습니다.'); }, mode); }
    catch (error) { if (!current()) return; throw error; }
    if (!current()) return;
    const previous = session.transcript;
    this.applyConversation(session, result);
    if (mode === 'direct' && this.restarting.has(session.id) && previous !== session.transcript) {
      // A relocated transcript has just been committed. Let timers run before
      // the resume job publishes its own durable record.
      await nextTurn(); await nextTurn();
      this.assertOpen();
      if (!current() || session.transcript !== result.transcript || session.nativeId !== result.nativeId) throw new Error('세션 실행이 변경되었습니다.');
    }
    const history = this.executions.get(session.id)?.history;
    if (history && session.nativeId && history.nativeId !== session.nativeId) {
      try {
        this.workHistory.bind(history.id, session.nativeId);
        history.nativeId = session.nativeId;
      } catch { this.workHistoryError = '대화와 실행 이력을 연결하지 못했습니다. 사용량 귀속이 불완전할 수 있습니다.'; }
    }
    if (session.transcript && this.terminals.has(session.id) && (account.provider !== 'codex' || session.codexBinding?.status === 'verified')) {
      const activity = this.activities.get(session.id);
      if (!activity) return;
      const work = this.workspace?.access(account) ?? account;
      await activity.read(work.directory, session.transcript, () => current() && this.activities.get(session.id) === activity && this.terminals.has(session.id));
      if (!current() || !this.terminals.has(session.id)) return;
      const state = activity.working ? 'busy' : activity.idle ? 'idle' : session.state;
      if (state !== session.state) this.updateSession(session, { ...session, state });
    }
  }
  private updateSession(session: ManagedSession, candidate: ManagedSession) {
    this.publishEdit(() => this.store.commitSession(session, candidate));
  }
  private publishEdit(commit: () => void) {
    try { commit(); }
    catch (error) {
      // A verified replacement has already updated the live row. The next
      // discovery will see no difference, so publish it even on a sync warning.
      if (!this.store.writable || error instanceof StatePublicationError && error.publication === 'published-verified') this.changed();
      throw error;
    }
    this.changed();
  }
  private applyConversation(session: ManagedSession, result: ConversationResult) {
    const candidate = { ...session, nativeId: result.nativeId, transcript: result.transcript };
    if (result.codexBinding) candidate.codexBinding = result.codexBinding;
    if (result.error) candidate.error = result.error;
    else if (session.error === session.codexBinding?.error) delete candidate.error;
    if (JSON.stringify(candidate) !== JSON.stringify(session)) this.updateSession(session, candidate);
  }
  private async conversation(action: ConversationJob['action'], session: ManagedSession, account: Account, target?: Account, dryRun = false, extraGuard = () => {}, mode: Discovery | 'repair-transfer' = 'direct') {
    const final = mode === 'final';
    if (!final) this.assertOpen();
    if (target && target.id === account.id) this.registered(target);
    const accounts = target && target.id !== account.id ? [account, target] : [account];
    const profiles = accounts.map(a => {
      const work = this.registered(a, this.workspace);
      return { id: a.id, name: a.name, provider: a.provider, directory: work.directory, root: directoryIdentity(work.directory) };
    });
    const selected = profiles.find(p => p.id === account.id)!;
    const destination = target ? profiles.find(p => p.id === target.id) : undefined;
    const sources = new Map<Account, string>();
    if (this.workspace && session.nativeId && account.provider === 'codex' && (action === 'resume' || action === 'transfer')) {
      const directories = new Set(profiles.map(profile => profile.directory));
      let access: ReturnType<SharedWorkspace['resumeSourceBatch']> | undefined;
      for (const candidate of this.store.state.accounts) {
        if (candidate.provider !== 'codex' || accounts.includes(candidate)) continue;
        let work: Account;
        try { access ??= this.workspace.resumeSourceBatch(); work = access(candidate); }
        catch { continue; } // Unavailable profiles cannot supply a verified source directory.
        if (directories.has(work.directory)) continue;
        directories.add(work.directory);
        profiles.push({ id: candidate.id, name: candidate.name, provider: candidate.provider, directory: work.directory, root: directoryIdentity(work.directory) });
        sources.set(candidate, work.directory);
      }
    }
    const roots = profiles.map(p => p.root);
    const generation = this.generations.get(session.id), execution = this.executions.get(session.id), accountId = session.accountId;
    // A ready worker dispatches on this stack, immediately after profile
    // verification. Queued work and every readback must check again.
    let prepared = mode === 'automatic' && action === 'discover' && this.jobs.canDispatchDiscovery;
    const guard = () => {
      if (!final) this.assertOpen();
      this.store.assertWritable();
      if (!prepared) for (const [index, source] of accounts.entries()) {
        const work = this.registered(source, this.workspace);
        if (work.directory !== profiles[index].directory) throw new Error('계정 등록 정보가 변경되었습니다. 다시 실행하세요.');
      }
      if (this.sessionById(session.id) !== session || session.accountId !== accountId || this.generations.get(session.id) !== generation || this.executions.get(session.id) !== execution) throw new ConversationExecutionChanged();
      if (sources.size) {
        // Never share the source index across a worker or native handoff.
        const registered = new Set(this.store.state.accounts), access = this.workspace!.resumeSourceBatch();
        for (const [source, directory] of sources) {
          if (!registered.has(source) || access(source).directory !== directory) throw new Error('대화 원본 계정이 변경됐습니다. 다시 시도하세요.');
        }
      }
      extraGuard();
    };
    const transcript = this.workspace?.transcript(account, session.transcript, selected.directory) ?? session.transcript;
    const originalRoot = transcript && session.transcript && transcript !== session.transcript ? this.workspace?.transcriptOriginalRoot(account, session.transcript, transcript) : undefined;
    if (originalRoot) roots.push(originalRoot);
    try {
      return this.jobs.run({ action, home: this.providers.home, storageDirectory: this.store.directory, entry: this.launcherEntry, account: selected, target: destination, profiles, roots,
        ...(mode === 'repair-transfer' && { repairTransfer: true }),
        session: { id: session.id, kind: session.kind, provider: session.provider, accountId: session.accountId, cwd: session.cwd, nativeId: session.nativeId, transcript, originalRoot, hasInput: session.hasInput, codexBinding: session.codexBinding }, dryRun }, guard, action === 'discover' ? `${session.id}:${generation}:discover` : undefined);
    } finally { prepared = false; }
  }
  poll(mode: 'direct' | 'automatic' = 'direct'): Promise<void> {
    if (this.closing || !this.store.writable) return Promise.resolve();
    if (this.polling) return this.polling;
    if (!this.terminals.size) return Promise.resolve();
    this.polling = this.pollCurrent(mode).finally(() => { this.polling = undefined; }); return this.polling;
  }
  private async pollCurrent(mode: 'direct' | 'automatic') {
    const accounts = new Map(this.store.state.accounts.map(account => [account.id, account]));
    const failures: unknown[] = [];
    for (const id of [...this.terminals.keys()]) {
      if (this.closing) return;
      const session = this.sessionById(id);
      if (!session || session.kind !== 'work' || !this.terminals.has(id) || this.previewingProviders.has(session.provider) || this.switchingProviders.has(session.provider)) continue;
      const account = accounts.get(session.accountId);
      if (!account) continue;
      try { await this.discover(session, account, mode); }
      catch (error) { failures.push(error); }
    }
    if (failures.length) throw failures[0];
  }
  private descriptor(session: ManagedSession): SessionResumeDescriptor {
    return structuredClone({ accountId: session.accountId, nativeId: session.nativeId, transcript: session.transcript, ...(session.codexBinding ? { codexBinding: session.codexBinding } : {}) });
  }
  private switchRevision(target: Account, ids: string[]) {
    return createHash('sha256').update(JSON.stringify({ target: { id: target.id, directory: target.directory, identity: target.identity, auth: target.auth }, sessions: ids.map(id => {
      const session = this.get(id);
      let history: string | null = null;
      if (session.transcript) try { const stat = statSync(session.transcript, { bigint: true }); history = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`; } catch { /* The unavailable history also invalidates a confirmed preview. */ }
      return { session, history, generation: this.generations.get(id), running: this.terminals.has(id), input: this.activities.get(id)?.inputState, safe: this.activities.get(id)?.safe };
    }) })).digest('hex');
  }
  private accountMetadata(id: string) { const account = this.store.state.accounts.find(item => item.id === id); if (!account) throw new Error('계정을 찾을 수 없습니다.'); return account; }
  private sourceAccount(id: string) { const account = this.accountMetadata(id); this.registered(account); return account; }
  private switchTarget(targetId: string) {
    const target = this.store.state.accounts.find(a => a.id === targetId);
    if (!target) throw new Error('전환할 계정을 찾을 수 없습니다.');
    this.registered(target); assertSubscription(target); return target;
  }
  private assertSwitchIdle(provider: string) {
    this.assertOpen();
    if (this.switchingProviders.has(provider) || this.previewingProviders.has(provider) || this.store.state.sessions.some(s => s.provider === provider && this.restarting.has(s.id))) throw new Error('세션 재접속 또는 계정 전환 중입니다. 잠시 기다려 주세요.');
  }
  async switchPreview(target: Account, sessionIds: string[]): Promise<SwitchPreview> {
    this.assertSwitchIdle(target.provider); this.switchTarget(target.id);
    if (sessionIds.length > 64 || new Set(sessionIds).size !== sessionIds.length) throw new Error('전환할 작업을 중복 없이 64개 이하로 선택하세요.');
    for (const [id, preview] of this.previews) if (preview.expiresAt <= Date.now()) this.previews.delete(id);
    this.previewingProviders.add(target.provider);
    try {
    await Promise.allSettled(sessionIds.map(id => this.discoveries.get(id)));
    this.assertOpen();
    const rows: SwitchPreview['sessions'] = [];
    for (const id of sessionIds) {
      const session = this.get(id);
      let reason: string | undefined;
      try {
        if (session.kind !== 'work' || session.provider !== target.provider || session.accountId === target.id || !this.terminals.has(id) || session.archivedAt) throw new Error('현재 실행 중인 같은 서비스의 다른 계정 작업만 전환할 수 있습니다.');
        if (this.store.referencesSession(id)) throw new Error('이 작업의 이전 전환 복구를 먼저 완료하세요.');
        this.assertInputClear(session);
        this.workProject(session);
        const source = this.sourceAccount(session.accountId);
        if (source.provider === 'codex') await this.requireCodex(session, source); else await this.discover(session, source);
        this.assertSwitchable(session);
        await this.conversation('transfer', session, source, target, true, () => this.assertSwitchable(session));
      } catch (error) { reason = safeError(error); }
      rows.push({ id, name: session.name, cwd: session.cwd, accountId: session.accountId, state: session.state, eligible: !reason, ...(reason ? { reason } : {}) });
    }
    for (const row of rows.filter(row => row.eligible)) {
      try {
        const session = this.get(row.id);
        if (!this.terminals.has(row.id) || session.accountId !== row.accountId || session.archivedAt) throw new Error('현재 실행 중인 같은 서비스의 다른 계정 작업만 전환할 수 있습니다.');
        this.assertSwitchable(session);
      }
      catch (error) { row.eligible = false; row.reason = safeError(error); }
    }
    const preview: SwitchPreview = { id: randomUUID(), revision: this.switchRevision(target, sessionIds), targetId: target.id, expiresAt: Date.now() + 60000, sessions: rows };
    if (this.previews.size >= 32) this.previews.delete(this.previews.keys().next().value!);
    this.previews.set(preview.id, { ...preview, generations: rows.map(row => this.generations.get(row.id)) });
    return structuredClone(preview);
    } finally { this.previewingProviders.delete(target.provider); }
  }
  private saveSwitch(operation: SwitchOperation, entry?: SwitchEntry, phase?: Exclude<SwitchEntry['phase'], 'target-starting'> | SwitchStart, error?: unknown) {
    const next = structuredClone(operation);
    if (entry) {
      const changed = next.entries.find(item => item.sessionId === entry.sessionId)!;
      if (typeof phase === 'object') {
        changed.phase = 'target-starting';
        if (phase.descriptor.accountId === changed.source.accountId) changed.source = structuredClone(phase.descriptor);
      } else if (phase) changed.phase = phase;
      if (error !== undefined) changed.error = safeError(error).slice(0, 1000); else delete changed.error;
      if (entry.target) changed.target = structuredClone(entry.target);
    }
    next.status = switchStatus(next.entries);
    next.revision++; next.updatedAt = Date.now();
    if (typeof phase === 'object') {
      // Before spawning, any save error stops execution. Recovery must advance
      // from the published revision even if final directory sync failed.
      try { this.store.commitSwitch(structuredClone(next), phase); }
      catch (failure) {
        if (failure instanceof StatePublicationError && failure.publication === 'published-verified') Object.assign(operation, next);
        throw failure;
      }
    } else this.publishEffect(() => this.store.commitSwitch(structuredClone(next)));
    Object.assign(operation, next); this.changed();
  }
  // Cleanup or settings reads can outlive the previewed PTY. Hold the exact
  // executions until dispatch and never release a replacement by session ID.
  holdSwitchInput(command: Extract<Command, { type: 'session.switch.execute' | 'session.switch.retry' }>) {
    let ids: string[], generations: (number | undefined)[] | undefined;
    if (command.type === 'session.switch.execute') {
      if (this.store.state.switchOperations?.some(operation => operation.previewId === command.previewId)) return;
      const preview = this.pendingPreview(command.previewId, command.revision);
      ids = preview.sessions.map(row => row.id);
      generations = preview.generations;
    } else {
      const operation = this.store.state.switchOperations?.find(item => item.id === command.operationId);
      if (!operation || operation.revision !== command.revision || operation.status === 'running' ||
          !command.sessionIds.every(id => operation.entries.some(item => item.sessionId === id &&
            (item.phase === 'failed' || item.phase === 'not-attempted')))) return;
      ids = command.sessionIds;
    }
    const targets = ids.map(id => ({ id, execution: this.executions.get(id), generation: this.generations.get(id) }));
    const check = () => {
      for (const [index, { id, execution, generation }] of targets.entries()) {
        if (this.executions.get(id) !== execution || this.generations.get(id) !== generation || execution?.exited ||
            (generations && (!execution || generations[index] !== generation)))
          throw new Error('작업 상태가 변경되었습니다. 전환 영향을 다시 확인하세요.');
        if (execution) this.assertInputClear(this.get(id));
      }
    };
    check();
    if (targets.some(row => row.execution?.inputHeld)) throw new Error('계정 전환 중입니다. 잠시 기다려 주세요.');
    for (const { execution } of targets) if (execution) execution.inputHeld = true;
    return { check, release() { for (const { execution } of targets) if (execution) delete execution.inputHeld; } };
  }
  private pendingPreview(previewId: string, revision: string) {
    const preview = this.previews.get(previewId);
    if (!preview || preview.expiresAt <= Date.now() || preview.revision !== revision) throw new Error('전환 미리보기가 만료되거나 변경되었습니다. 다시 확인하세요.');
    const blocked = preview.sessions.find(row => !row.eligible);
    if (blocked) throw new Error(blocked.reason);
    return preview;
  }
  previewTargetId(previewId: string, revision: string) { return this.pendingPreview(previewId, revision).targetId; }
  private workProject(session: ManagedSession, prepared?: SessionProject) {
    const previous = this.projects.get(session);
    const project = sessionProjectDirectory(session.cwd, true, previous ?? prepared);
    if (previous && prepared && !sameProject(prepared, previous)) throw new Error(projectUnavailable);
    if (!previous) this.projects.set(session, project);
    return project;
  }
  private async prepareTransfers(rows: { session: ManagedSession; source: Account }[], target: Account, guard: () => void, prepareTarget?: () => Promise<void>, retry = false) {
    for (const { session } of rows) this.workProject(session);
    const preflight = async () => {
      guard();
      for (const { session, source } of rows) {
        const verifyRow = () => {
          if (retry) guard();
          if (session.accountId !== source.id) throw new Error('원본 연결을 먼저 복구하세요.');
          if (this.terminals.has(session.id)) this.assertSwitchable(session);
        };
        verifyRow();
        await this.conversation('transfer', session, source, target, true, verifyRow, retry ? 'repair-transfer' : 'direct');
      }
      guard();
      for (const { session } of rows) this.workProject(session);
    };
    await preflight();
    if (!this.workspace && !prepareTarget) return;
    const profiles = new Set(rows.map(row => row.source));
    const involved = new Set([target, ...profiles]);
    const before = this.workspace ? new Map([...involved].map(profile => [profile.id, this.workspace!.access(profile).directory])) : undefined;
    if (prepareTarget) { await prepareTarget(); guard(); }
    if (this.workspace) {
      if (!prepareTarget) profiles.add(target);
      for (const profile of profiles) { await this.workspace.prepare(profile); guard(); }
    }
    for (const { session } of rows) this.workProject(session);
    // Preparing a previously unlinked account changes which directory the provider will actually open.
    const workspaceChanged = !!before && [...involved].some(profile => this.workspace!.access(profile).directory !== before.get(profile.id));
    if (workspaceChanged) await preflight();
  }
  private startSwitching(id: string) {
    cancelInput(this.executions.get(id));
    this.switching.add(id);
  }
  private finishSwitching(target: Account, ids: string[], previewId: string) {
    this.switchingProviders.delete(target.provider);
    for (const id of ids) this.switching.delete(id);
    // A full disk can also reject the failure record. Keep the last published
    // descriptors and expose recovery in memory until a save or startup reconciliation.
    const operations = this.store.state.switchOperations;
    const current = operations?.find(item => item.previewId === previewId);
    if (operations && this.store.writable && current?.status === 'running') {
      const interrupted = structuredClone(current);
      for (const entry of interrupted.entries) {
        if (!switchEntryRunning(entry)) continue;
        entry.phase = entry.phase === 'planned' && this.terminals.has(entry.sessionId) ? 'failed' : 'recovery-required';
        entry.error = '중단된 작업의 원본과 연결 대상을 확인한 뒤 복구하세요.';
      }
      interrupted.status = switchStatus(interrupted.entries);
      interrupted.revision++; interrupted.updatedAt = Date.now();
      this.store.state.switchOperations = operations.map(item => item === current ? interrupted : item);
    }
    this.changed();
  }
  async switchExecute(previewId: string, revision: string, prepareTarget?: () => Promise<void>): Promise<SwitchOperation | null> {
    const existing = this.store.state.switchOperations?.find(item => item.previewId === previewId);
    if (existing) return structuredClone(existing);
    const preview = this.pendingPreview(previewId, revision);
    const target = this.switchTarget(preview.targetId); this.assertSwitchIdle(target.provider);
    const ids = preview.sessions.map(item => item.id);
    if (!ids.length) {
      if (this.switchRevision(target, ids) !== revision) throw new Error('작업 상태가 변경되었습니다. 전환 영향을 다시 확인하세요.');
      this.previews.delete(previewId); return null;
    }
    this.switchingProviders.add(target.provider);
    for (const id of ids) this.startSwitching(id);
    this.changed();
    try {
      await Promise.allSettled(ids.map(id => this.discoveries.get(id)));
      this.assertOpen();
      if (this.switchRevision(target, ids) !== revision) throw new Error('작업 상태가 변경되었습니다. 전환 영향을 다시 확인하세요.');
      const rows = ids.map(id => { const session = this.get(id); return { session, source: this.sourceAccount(session.accountId) }; });
      const guard = () => {
        this.assertOpen();
        if (this.switchRevision(target, ids) !== revision) throw new Error('작업 상태가 변경되었습니다. 전환 영향을 다시 확인하세요.');
        for (const { session } of rows) this.assertSwitchable(session);
      };
      await this.prepareTransfers(rows, target, guard, prepareTarget);
      const now = Date.now();
      const operation: SwitchOperation = { id: randomUUID(), previewId, targetId: target.id, provider: target.provider, revision: 1, createdAt: now, updatedAt: now, status: 'running', entries: ids.map(id => { const session = this.get(id); return { sessionId: id, name: session.name, source: this.descriptor(session), phase: 'planned' }; }) };
      this.publishEffect(() => this.store.commitSwitch(structuredClone(operation))); this.previews.delete(previewId); this.changed();
      return await this.runSwitch(operation, target, ids);
    } finally { this.finishSwitching(target, ids, previewId); }
  }
  private assertExitSettled(id: string) {
    // onExit removes the PTY before final discovery and state publication.
    if (this.executions.get(id)?.exited) throw new Error(finishingExit);
  }
  private async runSwitch(operation: SwitchOperation, target: Account, ids: string[]) {
    for (const id of ids) {
      let entry = operation.entries.find(item => item.sessionId === id)!;
      if (switchEntryResolved(entry)) continue;
      try {
        this.assertOpen(); this.registered(target);
        const session = this.get(id), source = this.sourceAccount(entry.source.accountId);
        if (session.accountId !== source.id) throw new Error('대상 연결이 이미 게시되었습니다. 복구 화면에서 연결을 확인하세요.');
        this.assertExitSettled(id);
        if (this.terminals.has(id)) { this.assertSwitchable(session); await this.stop(id, true); }
        this.saveSwitch(operation, entry, 'source-stopped'); entry = operation.entries.find(item => item.sessionId === id)!;
        const project = this.workProject(session);
        const prepared = await this.conversation('transfer', session, source, target, false, () => this.workProject(session));
        this.assertOpen(); this.registered(source); this.registered(target); this.workProject(session);
        entry.target = { accountId: target.id, nativeId: prepared.nativeId, transcript: prepared.transcript, ...(prepared.codexBinding ? { codexBinding: prepared.codexBinding } : {}) };
        this.saveSwitch(operation, entry, 'prepared'); entry = operation.entries.find(item => item.sessionId === id)!;
        this.saveSwitch(operation, entry, { session, descriptor: entry.target! });
        await this.spawn(session, target, !!prepared.transcript, { workspacePrepared: true, settingsPrepared: false, identityVerified: false, project });
        entry.target = this.descriptor(session);
        this.saveSwitch(operation, entry, 'completed');
      } catch (error) {
        if (!this.store.writable) throw error;
        entry = operation.entries.find(item => item.sessionId === id)!;
        const session = this.get(id);
        if (!this.executions.has(id) && session.state === 'starting') { session.state = 'error'; session.error = safeError(error); }
        const phase = entry.target || entry.phase === 'source-stopped' || entry.phase === 'prepared' || entry.phase === 'target-starting' || session.accountId !== entry.source.accountId || this.closing ? 'recovery-required' : 'failed';
        this.saveSwitch(operation, entry, phase, error);
        let commonFailure = this.closing;
        try { this.registered(target); const owner = this.sourceAccount(entry.source.accountId); this.registered(owner); this.providers.binary(target); } catch { commonFailure = true; }
        if (error && typeof error === 'object' && 'code' in error && ['ENOENT', 'EACCES', 'ENOEXEC'].includes(String(error.code))) commonFailure = true;
        if (commonFailure) {
          if (operation.entries.some(item => item.phase === 'planned')) {
            for (const remaining of operation.entries) if (remaining.phase === 'planned') {
              remaining.phase = 'not-attempted'; remaining.error = safeError(error).slice(0, 1000);
            }
            this.saveSwitch(operation);
          }
          break;
        }
      }
    }
    return structuredClone(operation);
  }
  private operation(id: string, revision: number) {
    const operation = this.store.state.switchOperations?.find(item => item.id === id);
    if (!operation || operation.revision !== revision || operation.status === 'running') throw new Error('전환 결과가 변경되거나 처리 중입니다. 현재 결과를 다시 확인하세요.');
    return operation;
  }
  async switchRetry(operationId: string, sessionIds: string[], revision: number, prepareTarget?: () => Promise<void>): Promise<SwitchOperation> {
    const saved = this.store.state.switchOperations?.find(item => item.id === operationId);
    if (saved && sessionIds.length && sessionIds.every(id => saved.entries.some(entry => entry.sessionId === id && ['completed', 'source-restored'].includes(entry.phase)))) return structuredClone(saved);
    const operation = structuredClone(this.operation(operationId, revision)), target = this.switchTarget(operation.targetId);
    this.assertSwitchIdle(target.provider);
    if (!sessionIds.length || sessionIds.length > 64 || new Set(sessionIds).size !== sessionIds.length) throw new Error('재시도할 작업을 중복 없이 선택하세요.');
    this.switchingProviders.add(target.provider); for (const id of sessionIds) this.startSwitching(id); this.changed();
    try {
    const rows = sessionIds.map(id => {
      const entry = operation.entries.find(item => item.sessionId === id);
      if (!entry || !['failed', 'not-attempted'].includes(entry.phase)) throw new Error('실패하거나 시도하지 않은 작업만 재시도할 수 있습니다.');
      return { session: this.get(id), source: this.sourceAccount(entry.source.accountId) };
    });
    const guard = () => {
      this.assertOpen();
      this.operation(operationId, revision);
      for (const { session, source } of rows) {
        this.assertExitSettled(session.id);
        if (session.accountId !== source.id) throw new Error('원본 연결을 먼저 복구하세요.');
        if (this.terminals.has(session.id)) this.assertSwitchable(session);
      }
    };
    await this.prepareTransfers(rows, target, guard, prepareTarget, true);
    for (const entry of operation.entries) if (sessionIds.includes(entry.sessionId)) {
      entry.phase = 'planned'; delete entry.error;
    }
    this.saveSwitch(operation); return await this.runSwitch(operation, target, sessionIds); }
    finally { this.finishSwitching(target, sessionIds, operation.previewId); }
  }
  async switchRecover(operationId: string, sessionId: string, action: 'source' | 'target', revision: number, prepareTarget?: () => Promise<void>): Promise<SwitchOperation> {
    const saved = this.store.state.switchOperations?.find(item => item.id === operationId);
    if (saved?.entries.some(entry => entry.sessionId === sessionId && entry.phase === (action === 'source' ? 'source-restored' : 'completed'))) return structuredClone(saved);
    const operation = structuredClone(this.operation(operationId, revision)), entry = operation.entries.find(item => item.sessionId === sessionId);
    if (!entry || ['completed', 'source-restored'].includes(entry.phase)) throw new Error('복구할 작업을 선택하세요.');
    const session = this.get(sessionId), target = action === 'source' ? this.accountMetadata(operation.targetId) : this.switchTarget(operation.targetId);
    const destination = action === 'source' ? this.sourceAccount(entry.source.accountId) : target;
    this.assertSwitchIdle(target.provider);
    this.assertExitSettled(sessionId);
    if (action === 'source' && ['failed', 'not-attempted'].includes(entry.phase) && session.accountId === destination.id &&
        this.terminals.has(sessionId) && !this.stopping.has(sessionId)) {
      entry.source = this.descriptor(session);
      this.saveSwitch(operation, entry, 'source-restored');
      return structuredClone(operation);
    }
    if (action === 'source') assertSubscription(destination);
    if (this.terminals.has(sessionId) || this.executions.has(sessionId)) throw new Error('실행 중인 작업을 먼저 종료한 뒤 복구하세요.');
    const project = this.workProject(session);
    this.switchingProviders.add(target.provider); this.startSwitching(sessionId); this.changed();
    try {
      // Both directions are checked for divergent history before changing metadata.
      const current = this.sourceAccount(session.accountId);
      if (current.id !== entry.source.accountId && current.id !== target.id) throw new Error('원본 연결을 먼저 복구하세요.');
      let descriptor = action === 'source' ? entry.source : entry.target;
      if (current.id !== destination.id) {
        await this.prepareTransfers([{ session, source: current }], destination, () => {
          this.assertOpen(); this.operation(operationId, revision);
          if (session.accountId !== current.id || this.terminals.has(sessionId) || this.executions.has(sessionId)) throw new Error('세션 실행이 변경되었습니다.');
        }, action === 'target' ? prepareTarget : undefined, true);
        const prepared = await this.conversation('transfer', session, current, destination, false, () => this.workProject(session));
        this.assertOpen(); this.operation(operationId, revision);
        descriptor = { accountId: destination.id, nativeId: prepared.nativeId, transcript: prepared.transcript, ...(prepared.codexBinding ? { codexBinding: prepared.codexBinding } : {}) };
      }
      if (!descriptor) throw new Error('대상 대화 준비 기록이 없습니다. 남은 작업 재시도를 사용하세요.');
      if (current.id === destination.id) {
        if (session.nativeId !== descriptor.nativeId || session.transcript !== descriptor.transcript ||
            session.codexBinding?.executionId !== descriptor.codexBinding?.executionId) throw new Error('원본 연결을 먼저 복구하세요.');
        if (action === 'target' && (!this.workspace?.available(current) || !session.transcript)) this.sourceAccount(entry.source.accountId);
        if (action === 'target' && prepareTarget) await prepareTarget();
        else await this.workspace?.prepare(destination);
        this.assertOpen(); this.operation(operationId, revision);
      }
      this.workProject(session);
      if (action === 'target') entry.target = descriptor;
      this.saveSwitch(operation, entry, { session, descriptor });
      await this.spawn(session, destination, !!descriptor.transcript, { workspacePrepared: true, settingsPrepared: false, identityVerified: false, project });
      const restored = operation.entries.find(item => item.sessionId === sessionId)!;
      if (action === 'source') restored.source = this.descriptor(session);
      else restored.target = this.descriptor(session);
      this.saveSwitch(operation, restored, action === 'source' ? 'source-restored' : 'completed');
      return structuredClone(operation);
    } catch (error) {
      if (!this.executions.has(sessionId) && session.state === 'starting') { session.state = 'error'; session.error = safeError(error); }
      const current = this.store.state.switchOperations?.find(item => item.id === operationId);
      if (this.store.writable && current?.revision === operation.revision) this.saveSwitch(operation, entry, 'recovery-required', error);
      throw error;
    }
    finally { this.finishSwitching(target, [sessionId], operation.previewId); }
  }
  previewSwitch(target: Account, sessionIds: string[]) { return this.switchPreview(target, sessionIds); }
  executeSwitch(previewId: string, revision: string, prepareTarget?: () => Promise<void>) { return this.switchExecute(previewId, revision, prepareTarget); }
  retrySwitch(operationId: string, sessionIds: string[], revision: number, prepareTarget?: () => Promise<void>) { return this.switchRetry(operationId, sessionIds, revision, prepareTarget); }
  recoverSwitch(operationId: string, sessionId: string, action: 'source' | 'target', revision: number, prepareTarget?: () => Promise<void>) { return this.switchRecover(operationId, sessionId, action, revision, prepareTarget); }
  assertReconnectable(accountId: string) { this.assertAccountInactive(accountId); }
  private sessionWorkPending(session: Pick<ManagedSession, 'id' | 'loginState'>) {
    return this.runtimeWorkPending(session.id) || session.loginState === 'checking';
  }
  private runtimeWorkPending(id: string) {
    return this.starting.has(id) || this.terminals.has(id) || this.executions.has(id) || this.discoveries.has(id) ||
      this.restarting.has(id) || this.switching.has(id) || this.stopping.has(id) || this.jobs.has(id);
  }
  private assertSessionInactive(id: string, session: Pick<ManagedSession, 'id' | 'loginState'>, referenced = this.store.referencesSession(id)) {
    this.assertOpen();
    if (this.sessionWorkPending(session)) throw new Error('작업을 종료하고 처리가 끝난 뒤 기록을 정리하세요.');
    if (referenced) throw new Error('계정 전환 복구를 먼저 완료하세요.');
  }
  inactiveCodexWork(session: ManagedSession) {
    return session.kind === 'work' && session.provider === 'codex' &&
      (session.state === 'stopped' || session.state === 'error') && !this.sessionWorkPending(session);
  }
  forgetCodexWork(ids: string[]) {
    // Shutdown stops new requests. Finish recording only confirmed removals
    // while Store still checks unresolved switches and durable state.
    const removed = new Set(ids);
    const sessions = this.store.state.sessions.filter(session => removed.has(session.id));
    if (sessions.length !== removed.size || !sessions.every(session => this.inactiveCodexWork(session)))
      throw new OperationError('conflict', '종료된 작업을 다시 확인하세요.', true);
    this.store.removeSessions(removed, () => { this.forget(sessions); this.changed(); });
  }
  archive(id: string) { this.setArchived(id, true); }
  archiveMany(ids: string[]): number {
    this.assertOpen();
    if (!ids.length) return 0;
    const requested = new Set(ids);
    const { referenced } = switchReferences(this.store.state.switchOperations);
    const eligible = new Set<string>();
    for (const session of this.store.state.sessions) {
      if (!requested.has(session.id)) continue;
      if (session.kind !== 'work' || session.archivedAt) continue;
      if ((session.state !== 'stopped' && session.state !== 'error') || this.sessionWorkPending(session) || referenced.has(session.id)) continue;
      eligible.add(session.id);
    }
    if (!eligible.size) return 0;
    const archivedAt = Date.now();
    const next = this.store.state.sessions.map(session => eligible.has(session.id) ? { ...session, archivedAt } : session);
    this.publishEdit(() => this.store.commit({ sessions: next }, () => {
      for (const session of this.store.state.sessions) if (eligible.has(session.id)) session.archivedAt = archivedAt;
    }));
    return eligible.size;
  }
  restore(id: string) { this.setArchived(id, false); }
  rename(id: string, name: string) {
    this.assertOpen();
    const session = this.get(id);
    if (session.kind !== 'work') throw new OperationError('invalid', '작업 세션만 이름을 변경할 수 있습니다.');
    if (this.switching.has(id)) throw new OperationError('conflict', '계정 전환 중입니다. 잠시 기다려 주세요.', true);
    const trimmed = name.trim();
    if (!trimmed || trimmed.length > 80) throw new OperationError('invalid', '세션 이름을 확인하세요.');
    if (session.name === trimmed) return;
    this.publishEdit(() => this.store.commitSession(session, { ...session, name: trimmed }));
  }
  private setArchived(id: string, archived: boolean) {
    this.publishEdit(() => {
      if (this.store.archivePrivate(id, archived, row => this.assertSessionInactive(id, row))) return;
      const session = this.get(id);
      this.assertSessionInactive(id, session);
      const candidate = { ...session };
      if (archived) candidate.archivedAt = Date.now();
      else delete candidate.archivedAt;
      this.store.commitSession(session, candidate);
    });
  }
  remove(id: string) {
    const selection = this.store.privateRemovalRows(new Set([id]));
    const session = selection?.rows[0] ?? this.get(id);
    this.assertSessionInactive(id, session);
    selection?.assertCurrent();
    this.store.removeSession(id, () => { this.forget([session]); this.changed(); });
  }
  removeMany(ids: string[], guard?: (session: Pick<ManagedSession, 'accountId' | 'provider'>) => void) {
    const removed = new Set(ids);
    if (ids.length > 10000 || removed.size !== ids.length) throw new Error('정리할 세션 목록을 다시 확인하세요.');
    const { referenced } = switchReferences(this.store.state.switchOperations);
    const selection = this.store.privateRemovalRows(removed);
    const sessions = selection?.rows ?? this.store.state.sessions.filter(session => removed.has(session.id));
    if (sessions.length !== removed.size) throw new Error('세션을 찾을 수 없습니다.');
    for (const session of sessions) {
      guard?.({ accountId: session.accountId, provider: session.provider });
      this.assertSessionInactive(session.id, session, referenced.has(session.id));
    }
    selection?.assertCurrent();
    if (sessions.some(session => !session.archivedAt || !['stopped', 'error'].includes(session.state))) throw new Error('종료된 보관 세션만 함께 정리할 수 있습니다.');
    if (!sessions.length) return;
    this.store.removeSessions(removed, () => { this.forget(sessions); this.changed(); });
  }
  trimLogins() {
    const before = this.store.state.sessions;
    const excluded = new Set(before.filter(item => this.sessionWorkPending(item)).map(item => item.id));
    this.store.trimLogins(excluded, ids => { this.forget(before.filter(item => ids.has(item.id))); this.changed(); });
  }
  private async finalDiscover(session: ManagedSession, account: Account) {
    if (session.kind !== 'work') return;
    const deadline = Math.min(this.closingDeadline, performance.now() + 2000);
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([this.discoverOwned(session, account, 'final', deadline), new Promise<void>((_, reject) => {
        timer = setTimeout(() => { this.jobs.cancel(session.id); reject(new Error('종료 전 대화 확인을 완료하지 못했습니다. 기존 연결과 작업 기록을 보존했습니다.')); }, Math.max(0, deadline - performance.now()));
      })]);
    } catch (error) { session.error = safeError(error); }
    finally { if (timer) clearTimeout(timer); }
  }
  private terminateExecution(execution: Execution) {
    return new Promise<void>((resolve, reject) => {
      const kill = setTimeout(() => { if (!execution.exited) { try { execution.terminal.kill('SIGKILL'); } catch (error) { clearTimeout(timer); reject(error); } } }, 1000);
      const timer = setTimeout(() => { clearTimeout(kill); reject(new Error('소유 세션의 종료를 확인하지 못했습니다. 기존 작업 기록을 보존했습니다.')); }, Math.max(0, this.closingDeadline - performance.now()));
      execution.finished.then(() => { clearTimeout(timer); clearTimeout(kill); resolve(); }, error => { clearTimeout(timer); clearTimeout(kill); reject(error); });
      try { if (!execution.exited && !execution.stop) execution.terminal.kill('SIGTERM'); }
      catch (error) { clearTimeout(timer); clearTimeout(kill); reject(error); }
    });
  }
  shutdown(deadline = performance.now() + 10000): Promise<void> {
    if (this.drained) return this.drained;
    this.beginClosing(deadline);
    this.drained = (async () => {
      const results = await Promise.allSettled([...this.executions.values()].map(execution => this.terminateExecution(execution)));
      await this.jobs.close(this.closingDeadline);
      await this.workspace?.close();
      await Promise.all([...this.starting.values()].map(preparation => preparation.finished));
      this.workHistory.close();
      for (const session of this.store.state.sessions) if (!this.terminals.has(session.id) && !this.executions.has(session.id) && session.state === 'starting') { session.state = 'stopped'; if (session.kind === 'login') session.loginState = 'cancelled'; }
      try { if (this.store.writable) this.store.save(); this.changed(); }
      finally {
        if (this.runningSave) {
          let timer: NodeJS.Timeout | undefined;
          try {
            await Promise.race([this.runningSave.done, new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new Error('앱 종료의 제한 시간이 초과되었습니다. 미완료 작업과 보존 기록을 확인하고 다시 시작하세요.')), Math.max(0, this.closingDeadline - performance.now()));
            })]);
          } finally { if (timer) clearTimeout(timer); }
        }
      }
      if (results.some(result => result.status === 'rejected') || this.closingFailures.length || this.executions.size || this.terminals.size) throw new Error(this.closingFailures[0]?.message ?? '일부 소유 세션의 종료를 확인하지 못했습니다.');
    })(); return this.drained;
  }
  forceClose() { for (const execution of this.executions.values()) if (!execution.exited) { try { execution.terminal.kill('SIGKILL'); } catch {} } }
  assertRemovable(accountId: string) {
    if (this.store.referencesAccount(accountId)) throw new Error('계정 전환 복구를 먼저 완료하세요.');
    this.assertAccountInactive(accountId);
  }
  private assertAccountInactive(accountId: string) {
    if (this.switchingProviders.has(this.store.state.accounts.find(a => a.id === accountId)?.provider ?? '')) throw new Error('계정 전환이 진행 중입니다.');
    const pending = this.store.privateAccountHasWork(accountId, id => this.runtimeWorkPending(id)) ??
      this.store.state.sessions.filter(s => s.accountId === accountId).some(session => this.sessionWorkPending(session));
    if (pending) throw new Error('세션 작업이 진행 중입니다. 종료 완료 후 다시 제거하세요.');
  }
  forget(sessions: Pick<ManagedSession, 'id'>[]) {
    if (this.store.hasRegisteredSession(new Set(sessions.map(session => session.id)))) throw new Error('등록된 세션의 표시 기록은 보존해야 합니다.');
    for (const session of sessions) {
      for (const map of [this.buffers, this.outputPackets, this.sequences, this.generations, this.activities, this.discoveries, this.executions, this.dimensions]) map.delete(session.id);
      for (const set of [this.restarting, this.switching, this.stopping]) set.delete(session.id);
    }
  }
  private assertInputClear(session: ManagedSession) {
    const wait = this.executions.get(session.id)?.inputWait;
    if (wait && !wait.signal.aborted) throw new Error('터미널 입력을 확인하는 중입니다. 입력이 처리된 뒤 다시 전환하세요.');
    const state = this.activities.get(session.id)?.inputState;
    if (state === 'draft') throw new Error(`${session.name}에 아직 전송하지 않은 입력이 있습니다. 입력을 지우거나 제출해 응답이 끝난 뒤 전환하세요.`);
    if (state === 'unknown') throw new Error(`${session.name}의 입력 상태를 확인하지 못했습니다. 메뉴와 입력을 확인하거나 세션을 종료한 뒤 재접속하세요.`);
  }
  private assertSwitchable(session: ManagedSession) {
    if (session.state === 'busy') throw new Error(`${session.name}의 응답 또는 도구 실행이 끝난 후 전환하세요.`);
    this.assertInputClear(session);
    if (!this.activities.get(session.id)?.safe) throw new Error(`${session.name}의 작업 완료를 확인하지 못했습니다. 터미널에서 입력과 작업 상태를 확인하거나 종료 후 재접속하세요.`);
    if (session.hasInput && !session.transcript) throw new Error(`${session.name}의 대화 기록을 아직 찾지 못했습니다. 기록이 저장된 뒤 전환하세요.`);
  }
  private registered(account: Account, workspace?: SharedWorkspace) {
    const current = this.store.state.accounts.find(a => a.id === account.id);
    if (!current || current !== account || current.provider !== account.provider || current.directory !== account.directory) throw new Error('계정 등록 정보를 확인하지 못했습니다.');
    // Workspace access verifies the same registration on every job guard.
    // Retain both checks when a caller supplies independent guards.
    if (!workspace || workspace.verify !== this.providers.verify) this.providers.verify(account);
    return workspace?.access(account) ?? account;
  }
}
