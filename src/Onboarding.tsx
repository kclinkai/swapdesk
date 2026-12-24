import { formatShortDateTime, t, displayMessage } from './i18n';
import { useLayoutEffect, useRef, useState } from 'react';
import type { Command, ManagedSession, Snapshot } from '../shared/types';
import { workStartReason } from '../shared/work-availability';
import { loginInProgress } from './session-label';
import { chooseCli, cliPathKey, installGuides } from './choose-cli';
import { defaultLoginCommand } from './default-login';
import { accountLabel } from '../shared/account-label';
import { useNow } from './AccountUsage';
import { Button } from './Button';
import { CliState } from './CliState';
import { LaunchQuota } from './LaunchAccounts';
import { Steps } from './Steps';
import { Icon } from './icons';

type Props = {
  state: Snapshot;
  now?: number;
  session?: ManagedSession;
  accountId: string | null;
  busy: boolean;
  inFlight: readonly Command[];
  act: (command: Command, success?: string, callerHandlesError?: boolean) => Promise<unknown>;
  launch: (id: string) => void;
  openPast: (preferred: string) => void;
  close: () => void;
  openSession: (id: string) => void;
  /** Only the next step on one line, for someone who already works with other accounts. */
  brief?: boolean;
  toggle?: () => void;
  /** The page already has a filled button for its own first step. */
  secondary?: boolean;
};

/** Account ownership follows the registration result, never the selected account. */
export function Onboarding({ state, now: explicitNow, session, accountId, busy, inFlight, act, launch, openPast, close, openSession, brief, toggle, secondary }: Props) {
  const now = useNow(explicitNow);
  const [error, setError] = useState('');
  const [pending, setPending] = useState<false | 'setup' | 'usage'>(false);
  const [checked, setChecked] = useState(false);
  // The request outlives this panel, so leaving and returning still shows its result.
  const checkingCli = inFlight.some(command => command.type === 'cli.refresh');
  const [cliCheck, setCliCheck] = useState({ running: checkingCli, done: false });
  if (cliCheck.running !== checkingCli) setCliCheck({ running: checkingCli, done: !checkingCli });
  const step = useRef<HTMLParagraphElement>(null);
  const scrolled = useRef(false);
  const trigger = useRef<HTMLButtonElement | null>(null);
  useLayoutEffect(() => {
    if (busy || pending || !trigger.current) return;
    const button = trigger.current;
    trigger.current = null;
    if (!step.current || document.activeElement !== step.current) return;
    if (button.isConnected && !button.disabled) button.focus({ preventScroll: scrolled.current });
  }, [busy, pending]);
  const account = state.accounts.find(item => item.id === accountId);
  const waitingAt = useRef<Element | null>(null);
  useLayoutEffect(() => {
    if (!pending) return;
    scrolled.current = false;
    // Content that changes its height scrolls the window too. Only a scroll after the user's own input counts.
    const waiting = new AbortController(), options = { signal: waiting.signal, passive: true };
    let used = false;
    for (const event of ['wheel', 'pointerdown', 'keydown']) window.addEventListener(event, () => { used = true; }, options);
    window.addEventListener('scroll', () => { if (used) scrolled.current = true; }, options);
    return () => waiting.abort();
  }, [pending]);
  useLayoutEffect(() => {
    // Registration can return before its snapshot. Keep any focus the user moved.
    if (!account) {
      waitingAt.current = document.querySelector('.page[data-page=accounts] .page-heading h1');
      return;
    }
    if (waitingAt.current && document.activeElement === waitingAt.current && window.scrollY === 0) {
      step.current?.focus({ preventScroll: true });
      step.current?.scrollIntoView({ block: 'center' });
    }
    waitingAt.current = null;
  }, [account?.id]);
  if (!account) return null;
  const label = accountLabel(account, state.accounts);
  const cli = state.cli[account.provider];
  const provider = account.provider === 'claude' ? 'Claude Code' : 'Codex';
  const installUrl = installGuides[account.provider];
  const login = state.sessions.find(s => s.accountId === account.id && loginInProgress(s));
  const retryInSession = account.owned && session?.kind === 'login' && !session.archivedAt &&
    (session.loginState === 'error' || session.loginState === 'cancelled');
  const connected = !login && account.auth === 'connected';
  const accessReason = workStartReason(account, state.cli);
  const loginCommand = defaultLoginCommand(account.provider, state);
  const pathKey = cliPathKey(account.provider);
  const findingCli = !cli.available && inFlight.some(command => command.type === 'cli.refresh' ||
    (command.type === 'cli.choose' && command.provider === account.provider) ||
    (command.type === 'settings.update' && pathKey in command.settings));
  const disabled = busy || !!pending || findingCli;
  const steps = [t("CLI 준비"), t("계정 로그인"), t("첫 작업 시작")];
  const current = !cli.available ? 0 : !connected ? 1 : 2;
  const refreshing = pending === 'usage' || state.refreshingAccountIds.includes(account.id);
  const run = async (action: () => Promise<unknown>) => {
    const active = document.activeElement;
    if (active instanceof HTMLButtonElement && step.current?.parentElement?.contains(active)) {
      trigger.current = active;
      step.current.focus({ preventScroll: true });
    }
    setError(''); setPending(current === 2 ? 'usage' : 'setup');
    try { await action(); } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setPending(false); }
  };
  const refresh = async () => {
    setChecked(false);
    await act({ type: 'account.refresh', id: account.id }, undefined, true);
    setChecked(true);
  };
  const refreshCli = async () => {
    const result = await act({ type: 'cli.refresh' }, undefined, true) as Snapshot;
    // The CLI status event can replace the setup buttons before or after the reply.
    if (result.cli[account.provider].available && step.current && document.activeElement === step.current) {
      trigger.current = null;
      if (!scrolled.current) step.current.scrollIntoView({ block: 'nearest' });
    }
  };
  const lead = secondary ? { className: 'card-primary-action' } : { primary: true };
  const next = !cli.available
    ? <Button key="cli" type="button" {...lead} icon="refresh" aria-busy={pending === 'setup' || findingCli || undefined} disabled={disabled} onClick={() => void run(refreshCli)}>{t("CLI 다시 찾기")}</Button>
    : login ? session?.id !== login.id && <Button key="login" type="button" {...lead} icon="arrow-right" onClick={() => openSession(login.id)}>{t("로그인 화면으로 이동")}</Button>
    : connected ? <Button key="start" type="button" {...lead} icon="plus" disabled={disabled || !!accessReason} title={accessReason ? displayMessage(accessReason) : undefined} onClick={() => launch(account.id)}>{t("프로젝트 선택하고 작업 시작")}</Button>
    : !retryInSession && <Button key="sign-in" type="button" {...lead} icon="link" disabled={disabled} onClick={() => void run(() => act({ type: account.owned ? 'account.login' : 'account.refresh', id: account.id }, undefined, true))}>{!account.owned ? t("계정 상태 다시 확인") : account.auth === 'error' ? t("다시 로그인") : t("로그인 연결")}</Button>;
  const problem = cli.available && !login && displayMessage(connected ? accessReason : brief && account.auth !== 'error' ? undefined : account.authError);
  return <section className={`panel onboarding-panel${brief ? ' is-brief' : ''}`} aria-label={t("{0} 시작 안내", [label])}>
    <div className="section-heading"><h2>{label}{t(" · 첫 작업 준비")}</h2>{toggle && <button type="button" className="text-button" aria-expanded={!brief} onClick={toggle}>{brief ? t("안내 펼치기") : t("안내 접기")}</button>}<button type="button" className="text-button" onClick={event => {
      if (document.activeElement === event.currentTarget) document.querySelector<HTMLElement>('.page-heading h1')?.focus();
      close();
    }}>{t("나중에 하기")}</button></div>
    <Steps ref={step} label={label} steps={steps} current={current} focus="onboarding"/>
    {(pending === 'setup' || findingCli) && !login && <p role="status">{t("처리 중…")}</p>}
    {brief ? <>{next}{!cli.available && <p><CliState cli={cli}/></p>}</> : !cli.available ? <>
      <p><CliState cli={cli}/></p>
      <p><code>{installUrl}</code></p>
      <div className="row-controls">
        <Button type="button" icon="external" disabled={disabled} onClick={() => void run(() => act({ type: 'link.open', url: installUrl }, t("브라우저에서 설치 안내를 열었습니다."), true))}>{t("설치 안내 열기")}</Button>
        <Button type="button" icon="copy" disabled={disabled} onClick={() => void run(() => act({ type: 'clipboard.copy', text: installUrl }, t("설치 안내 주소를 복사했습니다. 브라우저에 붙여넣으세요."), true))}>{t("설치 안내 주소 복사")}</Button>
        <Button type="button" icon="folder" disabled={disabled} onClick={() => void run(async () => {
          if (await chooseCli(act, account.provider, state.settings)) await refreshCli();
        })}>{t("실행 파일 선택")}</Button>
        {next}
      </div>
    </> : login ? <>
      <p role="status">{login.loginState === 'checking'
        ? displayMessage(login.error) || t("로그인 결과를 확인하고 있습니다.")
        : t("작업 세션의 로그인 터미널에서 인증을 완료하세요. 브라우저를 이용하는 경우 터미널에 표시된 주소를 여세요.")}</p>
      {next}
    </> : !connected && retryInSession ? <p role="status">{t("작업 세션에서 ‘다시 로그인’을 눌러 연결을 다시 시도하세요.")}</p>
    : !connected ? <>
      <p>{!account.owned ? t("이 계정은 원래 CLI에서 로그인합니다. 터미널에서 아래 명령으로 로그인한 뒤 ‘계정 상태 다시 확인’을 누르세요.") : t("이 계정 전용 폴더에 {0}를 연결합니다. 로그인 화면의 안내를 완료하세요.", [provider])}</p>
      {!account.owned && <p><code>{loginCommand}</code></p>}
      <div className="row-controls">
        {!account.owned && <Button type="button" icon="copy" disabled={disabled} onClick={() => void run(() => act({ type: 'clipboard.copy', text: loginCommand }, t("로그인 명령을 복사했습니다. 터미널에 붙여넣으세요."), true))}>{t("로그인 명령 복사")}</Button>}
        {next}
      </div>
    </> : <>
      <div className="onboarding-caption">
        {!accessReason && <p>{t("프로젝트 폴더를 선택한 뒤 ‘작업 시작’을 누르세요.")}</p>}
        {(refreshing || !account.usage.error && (checked || account.usage.updatedAt != null)) &&
          <p className="form-help" role="status">{refreshing ? t("사용량을 확인하고 있습니다.") : account.usage.updatedAt == null
            ? t("사용량을 아직 확인하지 못했습니다. 새로고침으로 조회하세요.")
            : t("마지막 사용량 조회: ") + formatShortDateTime(account.usage.updatedAt)}</p>}
      </div>
      {!account.usage.error && <LaunchQuota account={account} now={now}/>}
      {account.usage.error && <p className="inline-error" role="status">{displayMessage(account.usage.error)}{t(" 사용량 조회 실패만으로 작업 시작이 차단되지는 않습니다.")}</p>}
      <div className="row-controls">
        <Button type="button" icon="refresh" disabled={disabled || refreshing} aria-busy={refreshing || undefined}
          onKeyDown={e => { if (e.key === 'Enter' && e.repeat) e.preventDefault(); }} onClick={() => void run(refresh)}>{t("사용량 확인")}</Button>
        {next}
        {!accessReason && <button type="button" className="text-button" aria-haspopup="dialog" disabled={disabled} onClick={() => openPast(account.id)}><Icon name="chat"/>{t("이전 대화 열기")}</button>}
      </div>
      <p className="form-help">{t("사용량을 확인해도 작업은 시작되지 않습니다. 자동 개시와 리셋권은 별도로 설정합니다.")}</p>
    </>}
    {problem && <p className="inline-error" role="status">{problem}</p>}
    {!cli.available && cliCheck.done && !error && <p className="inline-error" role="alert">{t("CLI를 다시 확인했지만 사용할 수 없습니다. 설치나 업데이트가 끝났는지 확인하세요.")}</p>}
    {error && <p className="inline-error" role="alert">{displayMessage(error)}</p>}
  </section>;
}
