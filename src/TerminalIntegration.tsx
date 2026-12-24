import { t, displayMessage } from './i18n';
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type Ref } from 'react';
import type { CliSeparationInspection, Command, Snapshot, TerminalFileStamp, TerminalRecoveryInspection, TerminalShell } from '../shared/types';
import { codexAccessBlockReason } from '../shared/codex-access';
import { missingResetOwner } from '../shared/reset-credits';
import { shellQuote } from '../shared/shell-quote';
import { terminalAccountSelection } from './dashboard-model';
import { accountLabels } from '../shared/account-label';
import { displayPath } from '../shared/display-path';
import { displayEmail } from '../shared/email-display';
import { useAccountChoiceFocus } from './LaunchAccounts';
import { SeparationReconnect } from './SeparationReconnect';
import { RunningWork } from './RunningWork';
import { isRunning } from '../shared/running-work';
import { Button } from './Button';
import { ResultNote } from './ResultNote';
import { IntegrationTag } from './StateTag';
import { Icon, ProviderMark } from './icons';
import { ModalNotice } from './Modal';

// Keep keyboard users in the same section before the request disables its button.
function focusSection(event: React.MouseEvent, heading: HTMLHeadingElement | null) {
  if (!event.detail && event.target === document.activeElement) heading?.focus();
}

type ShellResult = TerminalShell | 'removed';

function matchesShellResult(status: Snapshot['terminalIntegration'], result: ShellResult) {
  if (status.checking || status.recoveryRequired) return false;
  return result === 'removed' ? !status.installed && !status.registered && !status.shells.length && !status.error
    : status.installed && status.shells.includes(result);
}

function canChooseRecovery(transaction: TerminalRecoveryInspection['transactions'][number]) {
  return transaction.recoverable && transaction.choices.includes('keep-current') && transaction.choices.includes('restore-original');
}

/** A part that most visits do not need. It opens by itself while it holds something to read or decide. */
function Fold({ title, heading, className = '', opened = false, needed = false, children }: { title: string; heading?: Ref<HTMLHeadingElement>; className?: string; opened?: boolean; needed?: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(opened);
  return <details className={`detail-section compact ${className}`} open={open || needed} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary><h3 ref={heading} tabIndex={-1}>{title}</h3></summary>
    <section aria-label={title}>{children}</section>
  </details>;
}

export function TerminalIntegration({ state, busy, act, reviewRedemptions, editPaths, openWork, nativePending, focusSelection, focusSeparation = false }: { state: Snapshot; nativePending: boolean; focusSelection?: boolean; focusSeparation?: boolean; reviewRedemptions: (accountId: string) => void; openWork: (id: string) => void; editPaths: () => void; busy: boolean; act: (command: Command, message?: string, callerHandlesError?: boolean) => Promise<unknown> }) {
  const [shell, setShell] = useState<TerminalShell>(state.terminalIntegration.defaultShell);
  // The app shows the result of the other requests. These depend on the state after the request.
  const [notice, setNotice] = useState<{ message: string; shellResult?: ShellResult } | null>(null);
  const [recoveryNotice, setRecoveryNotice] = useState('');
  const labels = useMemo(() => accountLabels(state.accounts), [state.accounts]);
  const [inspection, setInspection] = useState<TerminalRecoveryInspection | null>(null), [recoveryError, setRecoveryError] = useState('');
  const [operation, setOperation] = useState<Command['type']>();
  const [reconnecting, setReconnecting] = useState(false);
  const working = operation !== undefined || reconnecting;
  const [inspectionStale, setInspectionStale] = useState(false);
  const [selection, setSelection] = useState<Extract<Command, { type: 'terminal.recovery.resolve' }> | null>(null);
  const [separation, setSeparation] = useState<{ view?: CliSeparationInspection; source: string; terminal: string; skills: string[] } | null>(null);
  const [actionError, setActionError] = useState(''), [separationError, setSeparationError] = useState('');
  const request = useRef(0), pending = useRef(false), root = useRef<HTMLDivElement>(null);
  const detached = state.cliSeparation.status === 'detached';
  // The default CLI stays in use after a restart. Nothing resumes until SwapDesk is reconnected.
  const separated = detached || state.cliSeparation.status === 'detaching';
  const managedUnavailable = state.cliSeparation.status !== 'connected';
  const checking = !!state.terminalIntegration.checking;
  const locked = busy || working || checking;
  const [lastRecovery, setLastRecovery] = useState<boolean>();
  const recoveryRequired = checking ? lastRecovery : !!state.terminalIntegration.recoveryRequired;
  const shellHeading = useRef<HTMLHeadingElement>(null), nativeHeading = useRef<HTMLHeadingElement>(null);
  const defaultAccountSectionRef = useRef<HTMLElement>(null);
  const recoveryHeading = useRef<HTMLHeadingElement>(null), recoveryConfirmation = useRef<HTMLDivElement>(null);
  // The dialog takes focus when it opens, after the layout effects of its contents.
  useEffect(() => {
    if (!focusSelection) return;
    const target = defaultAccountSectionRef.current?.querySelector<HTMLElement>('select:not(:disabled), h3');
    if (!target) return;
    target.scrollIntoView({ block: 'center', inline: 'nearest' });
    target.focus({ preventScroll: true });
  }, [focusSelection]);
  useEffect(() => {
    if (!focusSeparation) return;
    separationHeading.current?.scrollIntoView({ block: 'start', inline: 'nearest' });
    separationHeading.current?.focus({ preventScroll: true });
  }, [focusSeparation]);
  const rememberRecovery = useAccountChoiceFocus(() => recoveryConfirmation.current ?? recoveryHeading.current);
  const choiceId = useId();
  const returnChoice = useRef<HTMLSelectElement | null>(null);
  useLayoutEffect(() => {
    const control = returnChoice.current;
    if (!control) return;
    // Disabling the select during readback drops keyboard focus to the body.
    const cancel = () => { returnChoice.current = null; };
    if (!locked) {
      cancel();
      if (control.isConnected && document.activeElement === document.body) control.focus();
      return;
    }
    const waiting = new AbortController();
    for (const event of ['focusin', 'pointerdown', 'keydown', 'wheel'])
      document.addEventListener(event, cancel, { signal: waiting.signal });
    return () => waiting.abort();
  }, [locked]);
  const unknownOwner = state.accounts.find(account => account.provider === 'codex' && missingResetOwner(account));
  const pendingReset = unknownOwner ?? state.accounts.find(account => account.pendingRedemption);
  const separationAlert = useRef<HTMLParagraphElement>(null);
  // The confirmation closes with the error, which moves the message out of the visible part of the dialog.
  useEffect(() => { if (separationError) separationAlert.current?.scrollIntoView({ block: 'nearest' }); }, [separationError]);
  const separationHeading = useRef<HTMLHeadingElement>(null), confirmation = useRef<HTMLDivElement>(null);
  const rememberConfirmation = useAccountChoiceFocus(() => confirmation.current ?? separationHeading.current);
  const checkingSkills = state.skillLinks.some(link => link.checking), running = state.sessions.some(isRunning);
  const terminal = JSON.stringify(state.terminalIntegration);
  const terminalError = !state.terminalIntegration.recoveryRequired && displayMessage(state.terminalIntegration.error);
  useLayoutEffect(() => {
    if (!actionError) return;
    // The button can be in a folded part far below the message.
    [...root.current!.querySelectorAll(':scope > [role=alert]')].at(-1)?.scrollIntoView({ block: 'nearest' });
    if (displayMessage(actionError) === terminalError) setActionError('');
  }, [terminalError, actionError]);
  // A reply may precede its state event. Retire an obsolete message only on confirmed readback.
  useLayoutEffect(() => {
    if (!checking) setNotice(previous => previous?.shellResult && !matchesShellResult(state.terminalIntegration, previous.shellResult) ? null : previous);
  }, [terminal]);
  const buildSeparationSource = () => JSON.stringify([state.cliSeparation, state.settings, state.active, state.accounts.map(({ id, provider, directory, pendingRedemption }) => [id, provider, directory, pendingRedemption?.idempotencyKey]), state.sessions.map(({ id, state: status }) => [id, status]), state.settingsApplication, state.switchOperations]);
  const hasSeparation = separation !== null;
  const separationSource = useMemo(
    () => (hasSeparation ? buildSeparationSource() : ''),
    [hasSeparation, state.cliSeparation, state.settings, state.active, state.accounts, state.sessions, state.settingsApplication, state.switchOperations],
  );
  // Pending cache reads aren't confirmed changes. Keep the revision locked until both reads agree.
  const changed = separation && (separation.source !== separationSource || !!pendingReset
    || (!checking && separation.terminal !== terminal) || separation.skills.length !== state.skillLinks.length
    || state.skillLinks.some((link, index) => !link.checking && separation.skills[index] !== JSON.stringify(link)));
  const preview = !changed && separation?.view;
  useLayoutEffect(() => {
    if (!changed) return;
    setSeparation(null);
    setSeparationError(t("확인 중에 상태가 변경되었습니다. 분리할 데이터를 다시 확인하세요."));
  }, [changed]);
  useEffect(() => () => { request.current++; pending.current = false; }, []);
  async function inspectRecovery() {
    if (pending.current || locked) return;
    setSeparation(null);
    const owner = ++request.current; pending.current = true; setOperation('terminal.recovery.inspect'); setRecoveryError(''); setRecoveryNotice(''); setSelection(null); setInspectionStale(true);
    try { const next = await act({ type: 'terminal.recovery.inspect' }, undefined, true) as TerminalRecoveryInspection; if (request.current === owner) { setInspection(next); setInspectionStale(false); } }
    catch (error) { if (request.current === owner) setRecoveryError((error as Error).message.replace(/^Error invoking remote method '[^']+': Error: /, '')); }
    finally { if (request.current === owner) { pending.current = false; setOperation(undefined); } }
  }
  async function resolveRecovery() {
    if (!selection || pending.current || locked || inspectionStale) return;
    setSeparation(null);
    const command = selection, owner = ++request.current;
    pending.current = true; setOperation(command.type); setRecoveryError(''); setRecoveryNotice(''); setInspectionStale(true); setSelection(null);
    let failure = '';
    try {
      try { await act(command, undefined, true); }
      catch (error) { failure = (error as Error).message; }
      if (request.current !== owner) return;
      if (!failure) setRecoveryNotice(command.action === 'restore-original'
        ? t("보존 원본으로 복구했습니다. 연동 상태와 파일을 확인하세요.")
        : t("현재 파일을 유지하고 선택한 기록을 해결했습니다."));
      setOperation('terminal.recovery.inspect');
      const next = await act({ type: 'terminal.recovery.inspect' }, undefined, true) as TerminalRecoveryInspection;
      if (request.current !== owner) return;
      setInspection(next); setInspectionStale(false);
      if (failure) setRecoveryError(next.transactions.some(row => row.id === command.id)
        ? failure : t("다시 검사한 결과 선택한 기록은 더 이상 복구 목록에 없습니다. 적용된 파일과 연동 상태를 확인하세요."));
      setOperation('snapshot');
      await act({ type: 'snapshot' }, undefined, true);
    } catch (error) {
      if (request.current === owner) setRecoveryError([...new Set([failure, (error as Error).message])].filter(Boolean).join(' '));
    } finally {
      if (request.current === owner) { pending.current = false; setOperation(undefined); }
    }
  }
  // A pending status read omits recoveryRequired. Reinspect only on a confirmed transition.
  useLayoutEffect(() => {
    if (locked || lastRecovery === recoveryRequired) return;
    setLastRecovery(recoveryRequired);
    if (recoveryRequired && !detached) void inspectRecovery();
    else if (lastRecovery && !recoveryRequired && inspection?.transactions.length) {
      setSelection(null);
      setInspection(null);
      setRecoveryError(selection ? t("다시 검사한 결과 선택한 기록은 더 이상 복구 목록에 없습니다. 적용된 파일과 연동 상태를 확인하세요.") : '');
    }
  }, [locked, lastRecovery, recoveryRequired, detached, inspection, selection]);
  const metadata = (value: TerminalFileStamp | null) => value ? t("{0}바이트 · 권한 {1} · 소유자 {2}:{3} · 연결 {4}개 · inode {5} · 내용 {6} · 메타데이터 {7}", [value.size, (value.mode & 0o7777).toString(8), value.uid, value.gid, value.nlink, value.ino, value.digest.slice(0, 12), value.metadata.slice(0, 12)]) : t("파일 없음 또는 확인 불가");
  const originalLocation = (file: TerminalRecoveryInspection['transactions'][number]['files'][number]) => {
    if (!file.original) return t("변경 전에는 파일이 없었습니다.");
    const same = (value: TerminalFileStamp | null) => value?.dev === file.original?.dev && value?.ino === file.original?.ino;
    return same(file.current) ? t("실제 원본 위치: {0}", [file.path]) : same(file.retainedState) ? t("실제 원본 위치: {0}", [file.retained]) : t("실제 원본 위치를 확인하지 못했습니다. 보존 경로를 확인하세요.");
  };
  async function copyRecovery(path: string, message: string) {
    await run({ type: 'clipboard.copy', text: path }, message);
  }
  async function run(command: Command, message: string) {
    if (pending.current) return;
    const owner = ++request.current; pending.current = true; setOperation(command.type); setNotice(null); setActionError(''); setSeparationError(''); setSeparation(null);
    const shellResult = command.type === 'terminal.install' ? command.shell : command.type === 'terminal.uninstall' ? 'removed' : undefined;
    try {
      const reply = await act(command, shellResult ? undefined : message, true);
      if (request.current !== owner) return;
      if (command.type === 'terminal.select') {
        const result = reply as Snapshot, account = result.accounts.find(value => value.id === command.id);
        if (account && terminalAccountSelection(account, result.active, result.terminalIntegration) === 'selected') {
          setNotice({ message: t("계정 선택을 저장했습니다. 이미 열린 셸은 설정 명령을 붙여넣거나 새 터미널을 여세요.") });
        } else if (!result.terminalIntegration.installed && !result.terminalIntegration.registered && !result.terminalIntegration.checking) {
          setNotice({ message: t("계정 선택을 저장했습니다. 적용하려면 터미널 연동을 켜세요.") });
        } else setActionError(t("터미널 연동을 확인해 주세요."));
      } else if (shellResult) setNotice({ message, shellResult });
    }
    catch (error) {
      if (request.current !== owner) return;
      const message = (error as Error).message.replace(/^Error invoking remote method '[^']+': Error: /, '');
      if (command.type.startsWith('separation.') || detached && command.type === 'terminal.uninstall') setSeparationError(message); else setActionError(message);
    }
    finally { if (request.current === owner) { pending.current = false; setOperation(undefined); } }
  }
  async function inspectSeparation() {
    if (pending.current || locked || checkingSkills || !!pendingReset || running) return;
    const owner = ++request.current;
    pending.current = true; setOperation('separation.inspect'); setActionError(''); setSeparationError(''); setNotice(null); setSeparation({ source: buildSeparationSource(), terminal, skills: state.skillLinks.map(link => JSON.stringify(link)) }); setSelection(null);
    try {
      const view = await act({ type: 'separation.inspect' }, undefined, true) as CliSeparationInspection;
      if (request.current === owner) setSeparation(review => review && { ...review, view });
    } catch (error) {
      if (request.current === owner) { setSeparation(null); setSeparationError((error as Error).message.replace(/^Error invoking remote method '[^']+': Error: /, '')); }
    }
    finally { if (request.current === owner) { pending.current = false; setOperation(undefined); } }
  }
  const separationWarnings = (warnings: Snapshot['cliSeparation']['warnings']) => warnings?.length ? <div className="inline-error" role="alert"><p>{t("앱에 의존하는 사용자 설정이 있어 완전 분리를 진행할 수 없습니다. 아래 계정의 CLI 설정에서 해당 명령을 직접 정리한 뒤 다시 확인하세요. 현재 설정은 보존했습니다.")}</p>{warnings.map(warning => <p key={`${warning.accountId}:${warning.field}`}>{state.accounts.find(account => account.id === warning.accountId)?.name ?? warning.accountId} · <code>{warning.field}</code></p>)}</div> : null;
  const shellProgress = operation === 'terminal.install' ? t("터미널 연동을 켜고 있습니다.")
    : operation === 'terminal.uninstall' ? t("셸 연동을 제거하고 있습니다.") : null;
  const hasRecoveryChoice = !inspectionStale && inspection?.transactions.some(canChooseRecovery);
  const recoveryBody = <><p>{recoveryRequired && hasRecoveryChoice ? t("강제 종료나 재부팅 뒤 연동 확인이 필요할 수 있습니다. 계정과 대화는 보존됩니다. 아래에서 계속 사용할 설정을 선택하세요.") : t("연동에 문제가 있다면 현재 파일과 보존 원본을 검사하세요.")}</p><Button type="button" small icon={operation === 'terminal.recovery.inspect' ? 'refresh' : undefined} aria-busy={operation === 'terminal.recovery.inspect' || undefined} disabled={locked} title={locked ? t("처리 중…") : undefined} onClick={event => { focusSection(event, recoveryHeading.current); void inspectRecovery(); }}>{t("복구 파일 검사")}</Button>
      {operation === 'terminal.recovery.inspect' && <p role="status">{t("복구 파일을 확인하고 있습니다.")}</p>}
      {operation === 'terminal.recovery.resolve' && <p role="status">{t("선택한 복구를 실행하고 있습니다.")}</p>}
      {recoveryNotice && <ResultNote>{recoveryNotice}</ResultNote>}
      {inspection && !inspectionStale && inspection.transactions.length > 0 && <p className="form-help" role="status">{t("검토할 복구 기록이 {0}건 남았습니다.", [inspection.transactions.length])}</p>}
      {recoveryError && <p className="inline-error" role="alert">{displayMessage(recoveryError)}{inspectionStale && t(" 현재 파일과 보존 파일을 확인한 뒤 다시 검사하세요.")}</p>}
      {inspection && !inspectionStale && !inspection.transactions.length && (state.terminalIntegration.recoveryRequired && state.terminalIntegration.error
        ? <p className="inline-error" role="alert">{displayMessage(state.terminalIntegration.error)}</p>
        : <p className="form-help" role="status">{t("복구가 필요한 기록이 없습니다.")}</p>)}
      {inspection?.transactions.map(transaction => <article className="detail-section" key={transaction.id} aria-label={t("복구 기록 {0}", [transaction.id])}><h4>{transaction.recoverable ? t("복구 방법을 선택하세요") : t("보존 파일을 직접 확인하세요")}</h4>
        {canChooseRecovery(transaction) && <p>{t("지금 설정으로 계속 쓰려면 ‘현재 파일 유지’를 선택하세요. 연동을 끄고 이전 셸 설정으로 돌아가려면 ‘보존 원본으로 복구’를 선택하세요.")}</p>}
        <details><summary>{t("파일 위치·보존 원본·검사 상세")}</summary>{transaction.error && <p className="inline-error">{displayMessage(transaction.error)}</p>}{transaction.files.map(file => <div className="detail-evidence" key={file.path}><strong>{t("현재 파일")}</strong><code>{file.path}</code><span>{metadata(file.current)}</span><Button type="button" small icon="copy" disabled={busy || working} onClick={() => void copyRecovery(file.path, t("현재 파일 경로를 복사했습니다."))}>{t("현재 파일 경로 복사")}</Button><strong>{t("변경 전 원본 기록")}</strong><span>{metadata(file.original)}</span><span>{originalLocation(file)}</span>{file.retained && <><strong>{t("보존 파일")}</strong><code>{file.retained}</code><span>{metadata(file.retainedState)}</span><Button type="button" small icon="copy" disabled={busy || working} onClick={() => void copyRecovery(file.retained!, t("보존 파일 경로를 복사했습니다."))}>{t("보존 파일 경로 복사")}</Button></>}{file.snapshot && <><strong>{t("검사 기록")}</strong><code>{file.snapshot}</code></>}</div>)}</details>
        {!transaction.recoverable && <p className="form-help">{t("안전하게 자동 복구할 수 있는 선택이 없습니다. 위 경로의 파일을 보존하고 원본과 현재 설정을 확인하세요.")}</p>}
        {transaction.recoverable && <div className="login-code-actions">{transaction.choices.includes('restore-original') && <Button type="button" disabled={locked || inspectionStale} onClick={() => setSelection({ type: 'terminal.recovery.resolve', id: transaction.id, revision: inspection.revision, action: 'restore-original' })}>{t("보존 원본으로 복구")}</Button>}{transaction.choices.includes('keep-current') && <Button type="button" disabled={locked || inspectionStale} onClick={() => setSelection({ type: 'terminal.recovery.resolve', id: transaction.id, revision: inspection.revision, action: 'keep-current' })}>{t("현재 파일 유지")}</Button>}</div>}
      {selection?.id === transaction.id && <div className="detail-section" role="group" ref={recoveryConfirmation} tabIndex={-1} onFocus={rememberRecovery} onBlur={rememberRecovery} aria-label={t("복구 선택 확인")}><p>{selection.action === 'restore-original' ? t("확인된 실제 원본으로 복구하고 SwapDesk 연동을 끕니다. 현재 파일에 추가한 변경은 복구 결과에 포함되지 않을 수 있습니다.") : t("현재 연동 파일을 그대로 유지합니다. 실제 원본에만 남은 변경은 현재 설정에 합치지 않습니다.")}</p><p>{t("현재 파일과 보존 파일을 편집하거나 쓰는 외부 작업을 먼저 종료하세요. 검사 후 파일이 달라졌다면 실행을 중단합니다. 보존 기록은 삭제하지 않습니다.")}</p><div className="login-code-actions"><Button type="button" disabled={working} onClick={() => setSelection(null)}>{t("복구 선택 취소")}</Button><Button type="button" primary icon={operation === 'terminal.recovery.resolve' ? 'refresh' : undefined} aria-busy={operation === 'terminal.recovery.resolve' || undefined} disabled={locked || inspectionStale} onClick={() => void resolveRecovery()}>{t("선택한 복구 실행")}</Button></div></div>}
      </article>)}
    </>;
  const recovery = recoveryRequired
    ? <section className="detail-section terminal-recovery" aria-label={t("터미널 파일 복구")}><h3 ref={recoveryHeading} tabIndex={-1}>{t("터미널 파일 복구")}</h3>{recoveryBody}</section>
    : <Fold title={t("터미널 파일 복구")} heading={recoveryHeading} className="terminal-recovery" needed={!!(recoveryNotice || recoveryError || inspection?.transactions.length)}>{recoveryBody}</Fold>;
  const initialInstalled = useRef(state.terminalIntegration.installed);
  const normalConnected = !recoveryRequired && state.cliSeparation.status === 'connected';
  const defaultAccountSection = !managedUnavailable && <section ref={defaultAccountSectionRef} className="detail-section" aria-label={t("터미널 기본 계정")}>
    <h3 tabIndex={-1}><Icon name="terminal"/>{t("터미널 기본 계정")}</h3>
    <p>{t("평소 터미널에서 claude 또는 codex를 실행할 때 연동이 켜져 있으면 아래 계정을 사용합니다.").split(/(claude|codex)/g).map((part, index) =>
      part === 'claude' || part === 'codex' ? <code key={index}>{part}</code> : part
    )}</p>
    <div className="terminal-accounts">{(['claude', 'codex'] as const).map(provider => {
      const accounts = state.accounts.filter(a => a.provider === provider);
      const saved = accounts.find(a => a.id === state.active[provider]);
      const selection = saved && terminalAccountSelection(saved, state.active, state.terminalIntegration);
      const applied = selection === 'selected';
      const description = saved && !applied ? `${choiceId}-${provider}` : undefined;
      const statusSuffix = (a: Snapshot['accounts'][number]) => {
        if (a.auth === 'error') return t(" · 연결 확인 필요");
        if (a.auth !== 'connected') return t(" · 로그인 필요");
        if (!a.subscription) return t(" · 구독 확인 필요");
        const access = codexAccessBlockReason(a);
        return access ? ` · ${displayMessage(access)}` : '';
      };
      return <label className="field" key={provider}>
        <span className="terminal-provider"><ProviderMark decorative provider={provider}/>{provider === 'claude' ? 'Claude Code' : 'Codex'}</span>
        <select aria-label={t("{0} 터미널 기본 계정", [provider === 'claude' ? 'Claude' : 'Codex'])} aria-describedby={description}
          value={applied ? saved?.id : ''} disabled={locked} onChange={event => {
            returnChoice.current = document.activeElement === event.currentTarget ? event.currentTarget : null;
            void run({ type: 'terminal.select', id: event.currentTarget.value }, '');
          }}>
          <option value="" disabled>{selection === 'inactive' ? t("아직 적용 안 됨") : t("계정을 선택하세요")}</option>
          {accounts.map(a => <option key={a.id} value={a.id} disabled={a.auth !== 'connected' || !a.subscription || !!codexAccessBlockReason(a)}>
            {labels.get(a.id)}{saved === a && !applied ? ' · ' + t("선택한 계정") : ''}{a.email && labels.get(a.id) === a.name ? ` · ${displayEmail(a.email)}` : ''}{statusSuffix(a)}
          </option>)}
        </select>
        {saved && !applied && <small id={description}>{t("선택한 계정")} · {labels.get(saved.id)}{statusSuffix(saved)}</small>}
      </label>;
    })}</div>
    {state.terminalIntegration.installed && state.accounts.some(account => terminalAccountSelection(account, state.active, state.terminalIntegration) === 'inactive')
      && <p className="form-help">{t("계정을 선택하면 설치된 터미널 연동이 다시 켜지고 새 CLI에 적용됩니다. 실행 중인 CLI의 계정은 바뀌지 않습니다.")}</p>}
  </section>;
  const installedAccounts = () => {
    const applied: string[] = [], native: string[] = [];
    for (const provider of ['claude', 'codex'] as const) {
      const saved = state.accounts.find(account => account.provider === provider && account.id === state.active[provider]);
      const service = provider === 'claude' ? 'Claude Code' : 'Codex';
      if (saved && terminalAccountSelection(saved, state.active, state.terminalIntegration) === 'selected') applied.push(`${service} · ${labels.get(saved.id)}`);
      else if (state.accounts.some(account => account.provider === provider)) native.push(service);
    }
    return <>{applied.length > 0 && <> {t("새 터미널부터 이 계정을 사용합니다: {0}.", [applied.join(', ')])}</>}
      {native.length > 0 && <> {t("{0}: 지금은 원래 CLI로 실행됩니다. SwapDesk 계정을 쓰려면 ‘터미널 기본 계정’에서 선택하세요.", [native.join(', ')])}</>}
      {!applied.length && !native.length && <> {t("실행 계정을 먼저 ‘터미널 기본 계정’에서 선택하세요.")}</>}</>;
  };
  const result = notice && (!notice.shellResult || matchesShellResult(state.terminalIntegration, notice.shellResult))
    && <ModalNotice close={() => setNotice(null)}><span>{displayMessage(notice.message)}{notice.shellResult && notice.shellResult !== 'removed' && installedAccounts()}</span></ModalNotice>;
  const { installed, shells } = state.terminalIntegration, files = (targets: readonly TerminalShell[]) =>
    targets.flatMap(target => state.terminalIntegration.shellFiles?.[target] ?? []).map(path => displayPath(path, state.home)).join(', ') || t("셸 설정 파일");
  const recoveryDisabledTitle = state.terminalIntegration.recoveryRequired ? t("터미널 연동을 확인해 주세요.") : undefined;
  const uninstallButton = (state.terminalIntegration.registered || state.terminalIntegration.installed) && <Button type="button" icon={operation === 'terminal.uninstall' ? 'refresh' : undefined} aria-busy={operation === 'terminal.uninstall' || undefined} disabled={locked || !!state.terminalIntegration.recoveryRequired} title={recoveryDisabledTitle} onClick={event => {
    if (detached) focusSection(event, separationHeading.current);
    void run({ type: 'terminal.uninstall' }, detached ? t("셸 연동을 제거했습니다. 보존한 대화와 계정 폴더는 그대로이며 이제 앱을 삭제할 수 있습니다.") : t("셸 연동을 제거했습니다. 공유 데이터와 계정 연결은 유지됩니다."));
  }}>{t("셸 연동만 제거")}</Button>;
  const installButton = <Button type="button" primary={!installed} icon={operation === 'terminal.install' ? 'refresh' : undefined} aria-busy={operation === 'terminal.install' || undefined} disabled={locked || !!state.terminalIntegration.recoveryRequired} title={recoveryDisabledTitle} onClick={() => void run({ type: 'terminal.install', shell }, t("터미널 연동을 켰습니다."))}>{shells.includes(shell) ? t("연동 다시 적용") : t("터미널 연동 켜기")}</Button>;
  const usingNative = installed && state.terminalIntegration.routing === 'native';
  const shellSetupSection = !managedUnavailable && <div className="detail-section"><h3 ref={shellHeading} tabIndex={-1}>{t("터미널 연동 설정")}<IntegrationTag integration={state.terminalIntegration}/></h3>
      <p>{!installed ? t("켜면 새 터미널에서 claude나 codex를 칠 때 ‘터미널 기본 계정’에서 고른 계정으로 실행됩니다.")
        : usingNative ? t("새 CLI는 SwapDesk 계정 대신 원래 CLI 계정으로 실행됩니다.")
          : t("새 터미널부터 적용됩니다. 사용하는 셸마다 한 번 켜세요.")} {t("이미 실행 중인 CLI의 계정은 바뀌지 않습니다.")}</p>
      <label className="field">{t("셸")}<select aria-label={t("연동할 셸")} value={shell} onChange={event => setShell(event.target.value as TerminalShell)}><option value="zsh">{t("zsh · macOS 기본")}</option><option value="bash">bash</option><option value="fish">fish</option></select></label>
      <div className="integration-actions" onClickCapture={event => focusSection(event, shellHeading.current)}>{installed ? <>
        <div className="list-row"><p><strong>{t("이미 열린 터미널")}</strong>{t("설정 명령을 한 번 붙여넣거나 터미널을 새로 여세요.")}</p><Button type="button" icon="copy" disabled={locked} onClick={() => void run({ type: 'terminal.copyActivation', shell }, t("설정 명령을 복사했습니다. 사용 중인 터미널에 한 번 붙여넣으세요."))}>{t("현재 터미널 설정 명령 복사")}</Button></div>
        <div className="list-row"><p>{shells.includes(shell)
          ? <><strong>{t("연동이 동작하지 않을 때")}</strong>{t("{0}의 SwapDesk 설정을 다시 씁니다. 기존 내용은 그대로 둡니다.", [files([shell])])}</>
          : <><strong>{t("이 셸에서도 사용")}</strong>{t("{0}에 SwapDesk 설정을 추가합니다. 기존 내용은 그대로 둡니다.", [files([shell])])}</>}</p>{installButton}</div>
      </> : <>
        <p className="form-help">{t("연동을 켜면 {0}에 SwapDesk 설정을 추가합니다. 기존 내용은 그대로 두며, ‘셸 연동만 제거’를 누르면 추가한 부분만 지웁니다.", [files([shell])])}</p>
        {installButton}
        <p className="form-help">{t("이미 열린 터미널에는 켠 뒤 여기에 나오는 설정 명령을 한 번 붙여넣거나 터미널을 새로 여세요.")}</p>
        {state.settings.unifiedStatusline && <p className="form-help">{t("새로 실행하는 CLI에는 SwapDesk 상태줄을 표시합니다. 직접 만든 상태줄을 쓰려면 ‘설정 → CLI 표시와 스킬’에서 ‘공통 상태줄 사용’을 끄세요.")}</p>}
      </>}</div>
      {operation === 'terminal.install' && <p role="status">{shellProgress}</p>}
      {shells.length > 0 && <p className="form-help">{installed ? t("연동된 셸: ") : t("설정 파일만 확인된 셸: ")}{shells.join(', ')}</p>}
    </div>;
  const guides = !managedUnavailable && <>
    <Fold title={t("연동이 적용되지 않는 경우")}>
      <p>{t("기존 별칭, 실행 파일의 절대 경로, 편집기 확장의 내장 CLI, 입력줄 없이 바로 실행한 명령, 다른 기기·컨테이너에서 실행한 CLI에는 이 연동이 적용되지 않을 수 있습니다.")}</p>
      <p>{t("현재 셸에서 command -v claude 또는 command -v codex로 실행 경로를 확인하세요.").split(/(command -v claude|command -v codex)/g).map((part, index) =>
        part === 'command -v claude' || part === 'command -v codex' ? <code key={index}>{part}</code> : part)}</p>
      {state.terminalIntegration.registered && <div className="detail-evidence">
        <strong>{t("계정 연동을 사용할 때의 실행 경로")}</strong>
        <code>{state.terminalIntegration.bin}/claude</code>
        <code>{state.terminalIntegration.bin}/codex</code>
      </div>}
    </Fold>
    <Fold title={t("한 번만 다른 계정으로 실행")}><p>{t("계정 이름을 눌러 상세 화면의 ‘이 계정 실행 명령 복사’를 사용하세요. 폴더명을 입력할 필요가 없으며 터미널 기본 계정은 바뀌지 않습니다.")}</p></Fold>
  </>;
  const nativeButton = <Button type="button" icon={operation === 'terminal.native' ? 'refresh' : undefined} aria-busy={operation === 'terminal.native' || undefined} disabled={working || nativePending} onClick={() => void run({ type: 'terminal.native' }, t("터미널 연동을 껐습니다. 새로 실행하는 CLI는 원래 CLI 계정을 사용합니다."))}>{t("터미널 연동 끄기")}</Button>;
  const nativeQuitButton = <Button type="button" icon={operation === 'terminal.nativeQuit' ? 'refresh' : undefined} aria-busy={operation === 'terminal.nativeQuit' || undefined} disabled={working || nativePending} onClick={() => void run({ type: 'terminal.nativeQuit' }, '')}>{t("터미널 연동 끄고 종료")}</Button>;
  const nativeBody = <>
    {!recoveryRequired && state.terminalIntegration.routing === 'native' && <p>{t("새 CLI는 SwapDesk 계정 대신 원래 CLI 계정으로 실행됩니다.")}</p>}
    {!separated && installed && <p>{t("앱을 완전히 종료하면 원래 CLI로 돌아갑니다. 창만 닫아 메뉴 막대에 두면 연동이 계속됩니다. 이미 실행 중인 CLI는 바뀌지 않습니다.")}</p>}
    <div className={separated ? 'login-code-actions row-controls' : 'integration-actions'} onClickCapture={event => focusSection(event, nativeHeading.current)}>{separated ? <>{nativeButton}{nativeQuitButton}</> : <>
      <div className="list-row"><p>{t("새 CLI만 원래 CLI 계정으로 실행합니다. 셸 설정 파일은 그대로 두며, ‘터미널 기본 계정’에서 계정을 다시 고를 때까지 유지합니다.")}</p>{nativeButton}</div>
      <div className="list-row"><p>{t("위와 같이 바꾼 뒤 앱을 종료합니다. 그냥 종료하면 앱을 다시 열 때 연동이 돌아옵니다.")}</p>{nativeQuitButton}</div>
      {!managedUnavailable && uninstallButton && <div className="list-row"><p>{t("{0}에서 SwapDesk가 추가한 부분만 지워 원래대로 되돌립니다. 계정과 공유한 대화·설정은 그대로이며, 다시 켜면 저장한 계정을 사용합니다.", [files(shells)])}</p>{uninstallButton}</div>}
    </>}</div>
    {!managedUnavailable && operation === 'terminal.uninstall' && <p role="status">{shellProgress}</p>}
    <details><summary>{t("앱 없이 원래 CLI 실행")}</summary>{state.terminalIntegration.nativeDisableCommand && <div className="detail-evidence"><strong>{t("앱 없이 연동 계속 끄기")}</strong><p>{t("아래 명령은 SwapDesk를 열지 않고 원래 CLI 사용을 저장합니다. 이후 새 CLI도 원래 CLI 계정으로 실행됩니다.")}</p><code>{state.terminalIntegration.nativeDisableCommand}</code><Button type="button" small icon="copy" disabled={working} onClick={() => void run({ type: 'clipboard.copy', text: state.terminalIntegration.nativeDisableCommand! }, t("연동 끄기 명령을 복사했습니다."))}>{t("연동 끄기 명령 복사")}</Button></div>}<p>{t("아래 서비스별 명령은 원래 CLI를 한 번 직접 실행합니다. 연동 복구 중에도 사용할 수 있습니다.")}</p>{(['claude', 'codex'] as const).map(provider => { const command = state.terminalIntegration.nativeCommands?.[provider]; return <div className="detail-evidence" key={provider}><strong>{provider === 'claude' ? 'Claude Code' : 'Codex'}</strong>{state.cli[provider].available && state.cli[provider].path && <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 'var(--dos-space-3)' }}><p>{t("실행 파일 경로로 직접 실행")}</p><code>{shellQuote(state.cli[provider].path)}</code><Button type="button" small icon="copy" disabled={working} onClick={() => void run({ type: 'clipboard.copy', text: shellQuote(state.cli[provider].path) }, t("원래 CLI 실행 명령을 복사했습니다."))}>{t("{0} 원본 실행 경로 복사", [provider === 'claude' ? 'Claude' : 'Codex'])}</Button></div>}{command ? <><code>{command}</code><Button type="button" small icon="copy" disabled={working} onClick={() => void run({ type: 'clipboard.copy', text: command }, t("원래 CLI 실행 명령을 복사했습니다."))}>{t("원래 {0} 실행 명령 복사", [provider === 'claude' ? 'Claude' : 'Codex'])}</Button></> : <p className="form-help">{t("원래 CLI 실행 명령을 준비하지 못했습니다. CLI 연결 설정을 확인하세요.")}</p>}</div>; })}</details>
  </>;
  const nativeSection = normalConnected
    ? <Fold title={t("터미널 연동 끄기")} heading={nativeHeading} needed={!!terminalError}>{nativeBody}</Fold>
    : <section className="detail-section" aria-label={t("터미널 연동 끄기")}><h3 ref={nativeHeading} tabIndex={-1}>{t("터미널 연동 끄기")}</h3>{nativeBody}</section>;
  const reconnect = <SeparationReconnect state={state} disabled={busy || checking || operation !== undefined} act={act} onWorking={setReconnecting}/>;
  // The state also reads 'detaching' while the request from this window still runs.
  const unfinished = state.cliSeparation.status === 'detaching' && operation !== 'separation.apply';
  const separationBody = <>
    {detached ? <><p role="status">{t("SwapDesk 연결을 분리했습니다. 앱을 다시 열어도 자동으로 연결하지 않습니다.")}</p><p>{t("로그인·사용자 설정은 기존 계정 폴더에, 공유 대화는 아래 보존 폴더에 유지했습니다. 앱 삭제는 Finder에서 직접 진행하세요.")}</p>
      {uninstallButton && <><p>{t("셸 설정 파일에는 SwapDesk가 추가한 부분이 남아 있습니다. 앱을 삭제하기 전에 ‘셸 연동만 제거’를 눌러 그 부분만 지우세요.")}{state.terminalIntegration.shells.length > 0 && <> {t("연동된 셸: ")}{state.terminalIntegration.shells.join(', ')}</>}</p>{uninstallButton}</>}
      {shellProgress && <p role="status">{shellProgress}</p>}
      {reconnect}<Button type="button" small disabled={working} onClick={editPaths}>{t("CLI 실행 경로 변경")}</Button>{state.cliSeparation.portableRoots.map(root => <div className="detail-evidence" key={root.directory}><strong>{root.provider === 'claude' ? 'Claude Code' : 'Codex'}</strong><code>{root.directory}</code><Button type="button" small icon="copy" disabled={working} onClick={() => void run({ type: 'clipboard.copy', text: root.directory }, t("보존 폴더 경로를 복사했습니다."))}>{t("보존 폴더 경로 복사")}</Button></div>)}{state.accounts.map(account => <div className="detail-evidence" key={account.id}><strong>{account.name} · {account.provider === 'claude' ? 'Claude Code' : 'Codex'}</strong><code>{account.directory}</code><Button type="button" small icon="copy" disabled={working} onClick={() => void run({ type: 'separation.copyCommand', id: account.id }, t("앱 없이 실행하는 계정 명령을 복사했습니다."))}>{t("앱 없이 계정 실행 명령 복사")}</Button></div>)}</> : <><p>{t("공유 데이터와 계정 연결을 분리해 SwapDesk 없이 사용할 준비를 합니다. 로그인·대화 기록·현재 사용자 설정을 보존하며 앱은 자동 삭제하지 않습니다.")} {t("셸 설정 파일은 그대로 남으므로 분리한 뒤 ‘셸 연동만 제거’도 누르세요.")}</p><p className="form-help">{t("앱에서 실행 중인 작업과 외부 Claude·Codex, 편집기 확장의 작업을 먼저 종료하세요. 분리할 때 실행 상태와 파일 변경을 다시 확인합니다.")}</p>
      {pendingReset && <div className="inline-error" role="status">
        <p>{unknownOwner
          ? <>{t("이전 요청을 보낼 계정을 확인할 수 없습니다.")} {t("미확정 요청 기록을 보존하기 위해 완전히 분리할 수 없습니다. 다른 계정은 계속 사용할 수 있습니다.")}</>
          : t("리셋권에서 이전 요청의 결과를 먼저 확인하세요. 완전히 분리하면 앱에서 확인할 수 없습니다.")}</p>
        <Button type="button" small disabled={working} onClick={() => reviewRedemptions(pendingReset.id)}>{t("확인할 리셋권 보기")}</Button>
      </div>}
      <RunningWork sessions={state.sessions} message={t("아래 작업을 종료해야 분리할 데이터를 확인할 수 있습니다.")} open={openWork}/>
      {checkingSkills && <p role="status">{t("스킬 연결 상태를 확인하고 있습니다.")}</p>}<Button type="button" icon={operation === 'separation.inspect' ? 'refresh' : undefined} aria-busy={operation === 'separation.inspect' || undefined} onFocus={rememberConfirmation} onBlur={rememberConfirmation} disabled={locked || checkingSkills || !!pendingReset || running} title={checkingSkills ? t("스킬 연결 상태를 확인하고 있습니다.") : pendingReset ? t("리셋권에서 이전 요청의 결과를 먼저 확인하세요. 완전히 분리하면 앱에서 확인할 수 없습니다.") : undefined} onClick={() => void inspectSeparation()}>{t("분리할 데이터 확인")}</Button>
      {operation === 'separation.inspect' && <p role="status">{t("분리할 데이터를 확인하고 있습니다.")}</p>}
      {operation === 'separation.apply' && <p role="status">{t("CLI 연동을 완전히 분리하고 있습니다.")}</p>}
    {preview && <div ref={confirmation} tabIndex={-1} onFocus={rememberConfirmation} onBlur={rememberConfirmation} className="detail-section" role="group" aria-label={t("완전 분리 확인")}><p>{t("연결된 계정 {0}개의 로그인·대화 기록·현재 사용자 설정을 보존합니다.", [preview.linkedAccounts])}</p>{preview.portableRoots.map(root => <div className="detail-evidence" key={root.directory}><strong>{root.provider === 'claude' ? 'Claude Code' : 'Codex'}</strong><code>{root.directory}</code></div>)}{separationWarnings(preview.warnings)}<p>{t("분리 후 앱을 다시 열어도 연동·공유를 자동으로 켜지 않습니다. 위 보존 폴더를 확인한 뒤 앱을 직접 삭제할 수 있습니다.")}</p><div className="login-code-actions"><Button type="button" disabled={working} onClick={() => setSeparation(null)}>{t("취소")}</Button><Button type="button" primary icon={operation === 'separation.apply' ? 'refresh' : undefined} aria-busy={operation === 'separation.apply' || undefined} disabled={locked || checkingSkills || !!preview.warnings?.length} title={preview.warnings?.length ? t("앱에 의존하는 사용자 설정이 있어 완전 분리를 진행할 수 없습니다. 아래 계정의 CLI 설정에서 해당 명령을 직접 정리한 뒤 다시 확인하세요. 현재 설정은 보존했습니다.") : undefined} onClick={() => void run({ type: 'separation.apply', revision: preview.revision }, t("완전 분리를 마쳤습니다. 보존 폴더와 계정 실행 명령을 확인하세요."))}>{t("보존하고 완전 분리")}</Button></div></div>}</>}
    {separationError && <p ref={separationAlert} className="inline-error" role="alert">{displayMessage(separationError)}</p>}
    {unfinished && !reconnecting && <p className="form-help" role="status">{t("분리를 마무리해야 합니다. 오류를 확인한 뒤 다시 분리할 데이터를 확인하세요.")}</p>}
    {separationWarnings(state.cliSeparation.warnings)}
    {state.cliSeparation.error && displayMessage(state.cliSeparation.error) !== displayMessage(separationError) && <p className="inline-error" role="alert">{displayMessage(state.cliSeparation.error)}</p>}
    {unfinished && reconnect}
  </>;
  const separationSection = state.cliSeparation.status === 'unavailable'
    ? <p className="inline-error" role="alert">{displayMessage(state.cliSeparation.error)} {t("상태 폴더와 shared-workspace.json 원본을 보존하세요. 폴더 위치와 접근 권한, 파일 손상 여부를 확인하고 복구한 뒤 앱을 다시 시작하세요.")}</p>
    : normalConnected
      ? <Fold title={t("완전 분리·삭제 준비")} heading={separationHeading} opened={focusSeparation}
          needed={Boolean(separation || separationError || pendingReset || state.cliSeparation.warnings?.length || state.cliSeparation.error)}>{separationBody}</Fold>
      : <section className="detail-section" aria-label={t("완전 분리·삭제 준비")}><h3 ref={separationHeading} tabIndex={-1}>{t("완전 분리·삭제 준비")}</h3>{separationBody}</section>;
  const problems = <>
    {checking && <p role="status">{t("셸 설정 파일을 확인하고 있습니다.")}</p>}
    {managedUnavailable && !detached && shellProgress && <p role="status">{shellProgress}</p>}
    {terminalError && <p className="inline-error" role="alert">{terminalError}</p>}
    {actionError && displayMessage(actionError) !== terminalError && <p className="inline-error" role="alert">{displayMessage(actionError)}</p>}
  </>;
  // What is still to do comes first: turning it on before, and the accounts after.
  const setup = initialInstalled.current ? <>{defaultAccountSection}{shellSetupSection}</> : <>{shellSetupSection}{defaultAccountSection}</>;
  return <div className="terminal-integration" ref={root}>
    {normalConnected ? <>
      {problems}
      {setup}
      {guides}
      {nativeSection}
      {recoveryRequired === false && recovery}
      {separationSection}
    </> : <>
      {recoveryRequired && recovery}
      {separationSection}
      {problems}
      {nativeSection}
      {setup}
      {guides}
    </>}
    {result}
  </div>;
}
