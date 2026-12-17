import { formatShortDateTime, t, displayMessage } from './i18n';
import { useLayoutEffect, useRef, useState } from 'react';
import type { Command, ManagedSession, Snapshot } from '../shared/types';
import { workStartReason } from '../shared/work-availability';
import { usageRetryAt } from '../shared/usage-status';
import { accountLabel } from '../shared/account-label';
import { useNow } from './AccountUsage';
import { Button } from './Button';
import { Icon } from './icons';
import { LaunchQuota } from './LaunchAccounts';

type Props = {
  state: Snapshot;
  now?: number;
  session?: ManagedSession;
  accountId: string | null;
  busy: boolean;
  inFlight: readonly Command[];
  act: (command: Command, success?: string, callerHandlesError?: boolean) => Promise<unknown>;
  launch: (id: string) => void;
  close: () => void;
  settings: () => void;
};

/** Account ownership follows the registration result, never the selected account. */
export function Onboarding({ state, now: explicitNow, session, accountId, busy, inFlight, act, launch, close, settings }: Props) {
  const now = useNow(explicitNow);
  const [error, setError] = useState('');
  const [pending, setPending] = useState<false | 'setup' | 'usage'>(false);
  const [checked, setChecked] = useState(false);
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
    const start = window.scrollY;
    const moved = () => {
      if (window.scrollY !== start) scrolled.current = true;
    };
    window.addEventListener('scroll', moved);
    return () => window.removeEventListener('scroll', moved);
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
  const installUrl = account.provider === 'claude'
    ? 'https://code.claude.com/docs/en/setup'
    : 'https://developers.openai.com/codex/cli/';
  const login = state.sessions.find(s => s.accountId === account.id && s.kind === 'login' &&
    (s.loginState === 'checking' || (s.state !== 'stopped' && s.state !== 'error' && (!s.loginState || s.loginState === 'waiting'))));
  const retryInSession = account.owned && session?.kind === 'login' && !session.archivedAt &&
    (session.loginState === 'error' || session.loginState === 'cancelled');
  const connected = !login && account.auth === 'connected';
  const accessReason = workStartReason(account, state.cli);
  const pathKey = account.provider === 'claude' ? 'claudePath' : 'codexPath';
  const findingCli = !cli.available && inFlight.some(command => command.type === 'cli.refresh' ||
    (command.type === 'cli.choose' && command.provider === account.provider) ||
    (command.type === 'settings.update' && pathKey in command.settings));
  const disabled = busy || !!pending || findingCli;
  const steps = [t("CLI 준비"), t("계정 로그인"), t("첫 작업 시작")];
  const current = !cli.available ? 0 : !connected ? 1 : 2;
  const enableUsage = account.provider === 'claude' && !state.settings.claudeUsageEnabled;
  const refreshing = pending === 'usage' || state.refreshingAccountIds.includes(account.id);
  const retryAt = usageRetryAt(account.usage, now);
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
  return <section className="panel onboarding-panel" aria-label={t("{0} 시작 안내", [label])}>
    <div className="section-heading"><h2>{label}{t(" · 첫 작업 준비")}</h2><button type="button" className="text-button" onClick={event => {
      if (document.activeElement === event.currentTarget) document.querySelector<HTMLElement>('.page-heading h1')?.focus();
      close();
    }}>{t("나중에 하기")}</button></div>
    <p ref={step} role="status" tabIndex={-1} data-focus="onboarding" className="onboarding-steps"
      aria-label={t("{0} · 3단계 중 {1}단계 · {2}", [label, current + 1, steps[current]])}>
      {steps.map((title, i) => <span key={i} aria-current={i === current ? 'step' : undefined} data-complete={i < current || undefined}>
        <strong aria-hidden="true">{i < current ? <Icon name="check"/> : i + 1}</strong>{title}
      </span>)}
    </p>
    {(pending === 'setup' || findingCli) && !login && <p role="status">{t("처리 중…")}</p>}
    {!cli.available ? <>
      <p>{displayMessage(cli.reason) || t("{0} 실행 파일을 찾지 못했습니다.", [provider])} {cli.unsupported ? t("공식 안내에 따라 CLI를 업데이트하거나 지원하는 실행 파일을 선택한 뒤 다시 찾으세요.") : t("공식 설치 안내를 따라 설치한 뒤 다시 찾거나, 설치된 실행 파일을 선택하세요.")}</p>
      <p><code>{installUrl}</code></p>
      <div className="row-controls">
        <Button type="button" icon="copy" disabled={disabled} onClick={() => void run(() => act({ type: 'clipboard.copy', text: installUrl }, t("공식 설치 안내 주소를 복사했습니다."), true))}>{t("설치 안내 주소 복사")}</Button>
        <Button type="button" icon="folder" disabled={disabled} onClick={() => void run(async () => {
          const path = await act({ type: 'cli.choose', provider: account.provider }, undefined, true);
          if (typeof path !== 'string' || !path) return;
          await act({ type: 'settings.update', settings: { [pathKey]: path }, expected: { [pathKey]: state.settings[pathKey] } }, undefined, true);
          await refreshCli();
        })}>{t("실행 파일 선택")}</Button>
        <Button type="button" primary icon="refresh" aria-busy={pending === 'setup' || findingCli || undefined} disabled={disabled} onClick={() => void run(refreshCli)}>{t("CLI 다시 찾기")}</Button>
      </div>
    </> : login ? <p role="status">{login.loginState === 'checking'
      ? displayMessage(login.error) || t("로그인 결과를 확인하고 있습니다.")
      : t("작업 세션의 로그인 터미널에서 인증을 완료하세요. 브라우저를 이용하는 경우 터미널에 표시된 주소를 여세요.")}</p>
    : !connected && retryInSession ? <p role="status">{t("작업 세션에서 ‘다시 로그인’을 눌러 연결을 다시 시도하세요.")}</p>
    : !connected ? <>
      <p>{!account.owned ? t("기본 계정의 로그인은 원래 CLI에서 갱신한 뒤 계정을 새로고침하세요.") : t("이 계정의 독립된 로그인 폴더에 {0}를 연결합니다. 로그인 화면의 안내를 완료하세요.", [provider])}</p>
      <Button type="button" primary icon="link" disabled={disabled} onClick={() => void run(() => act({ type: account.owned ? 'account.login' : 'account.refresh', id: account.id }, undefined, true))}>{!account.owned ? t("계정 상태 다시 확인") : account.auth === 'error' ? t("로그인 다시 연결") : t("로그인 시작")}</Button>
      {displayMessage(account.authError) && <p className="inline-error" role="status">{displayMessage(account.authError)}</p>}
    </> : <>
      <div className="onboarding-caption">
        {!accessReason && <p>{t("프로젝트 폴더를 선택한 뒤 ‘세션 시작’을 누르세요.")}</p>}
        {(refreshing || !enableUsage && !account.usage.error && (checked || account.usage.updatedAt != null)) &&
          <p className="form-help" role="status">{refreshing ? t("사용량을 확인하고 있습니다.") : account.usage.updatedAt == null
            ? t("사용량을 아직 확인하지 못했습니다. 새로고침으로 조회하세요.")
            : t("마지막 사용량 조회: ") + formatShortDateTime(account.usage.updatedAt)}</p>}
      </div>
      {enableUsage ? <p>{t("Claude 사용량 조회는 이 기기의 로그인으로 사용량을 읽습니다. 공개 API가 아니므로 서비스 변경으로 조회가 중단될 수 있습니다. 조회를 켜지 않아도 작업을 시작할 수 있습니다.")}</p>
        : !account.usage.error && <LaunchQuota account={account} context={{ now, claudeUsageEnabled: state.settings.claudeUsageEnabled }}/>}
      {account.usage.error && <p className="inline-error" role="status">{displayMessage(account.usage.error)}{t(" 사용량 조회 실패만으로 작업 시작이 차단되지는 않습니다.")}</p>}
      {accessReason && <p className="inline-error" role="status">{displayMessage(accessReason)}</p>}
      <div className="row-controls">
        {enableUsage ? <>
          <Button type="button" disabled={disabled} onClick={() => void run(async () => {
            await act({ type: 'settings.update', settings: { claudeUsageEnabled: true }, expected: { claudeUsageEnabled: false } }, undefined, true);
            await refresh();
          })}>{t("사용량 조회 켜고 확인")}</Button>
          <button type="button" className="text-button" onClick={settings}>{t("사용량 설정 보기")}</button>
        </> : <Button type="button" icon="refresh" disabled={disabled || refreshing || !!retryAt} aria-busy={refreshing || undefined}
          title={retryAt ? t("{0} 이후 다시 조회하세요.", [formatShortDateTime(retryAt)]) : undefined}
          onKeyDown={e => { if (e.key === 'Enter' && e.repeat) e.preventDefault(); }} onClick={() => void run(refresh)}>{t("사용량 확인")}</Button>}
        <Button type="button" primary icon="folder" disabled={disabled || !!accessReason} title={accessReason ? displayMessage(accessReason) : undefined} onClick={() => launch(account.id)}>{t("프로젝트 선택하고 작업 시작")}</Button>
      </div>
      <p className="form-help">{t("사용량을 확인해도 작업은 시작되지 않습니다. 자동 개시와 리셋권은 별도로 설정합니다.")}</p>
    </>}
    {error && <p className="inline-error" role="alert">{displayMessage(error)}</p>}
  </section>;
}
