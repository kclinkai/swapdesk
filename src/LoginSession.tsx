import { t, displayMessage } from './i18n';
import { useLayoutEffect, useRef, useState } from 'react';
import type { Account, ManagedSession, Provider, Snapshot } from '../shared/types';
import { Icon, ProviderMark } from './icons';
import { Button } from './Button';
import { Empty } from './Empty';
import { workStartReason } from '../shared/work-availability';
import { sessionLabel } from './session-label';
import { LoginCode } from './LoginCode';
import { TerminalLoader } from './TerminalLoader';

const providerName = (provider: Provider) => provider === 'claude' ? 'Claude Code' : 'Codex';
export function LoginSession({ session, guided, generation, account, cli, managedReason, themeKey, screenReaderMode, busy, restart, cancel, openAccounts, launch, reportInputError }: {
  session: ManagedSession; guided?: boolean; cli?: Snapshot['cli']; managedReason?: string; reportInputError?: (message: string) => void; generation?: number; account: Account; themeKey: string; screenReaderMode: boolean; busy: boolean;
  restart: () => void; cancel: () => void; openAccounts: () => void; launch: () => void;
}) {
  const [historyOpen, setHistoryOpen] = useState(false);
  const startReason = managedReason || displayMessage(workStartReason(account, cli));
  const retryReason = managedReason || (account.owned && session.archivedAt ? t("보관된 작업을 복원한 뒤 다시 접속하세요.") : undefined);
  const connected = account.auth === 'connected';
  const complete = session.loginState === 'complete' || (!session.loginState && session.state === 'stopped' && connected && !session.error);
  const checking = session.loginState === 'checking';
  const waiting = !complete && !checking && ['starting', 'idle', 'busy'].includes(session.state);
  const status = useRef<HTMLSpanElement>(null);
  const focused = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const previous = focused.current;
    if (!previous || !status.current) return;
    if (!previous.isConnected || previous.matches(':disabled')) {
      focused.current = null;
      if ((document.activeElement === previous || document.activeElement === document.body) && status.current.getClientRects().length) status.current.focus();
    }
    if (document.activeElement === status.current) status.current.scrollIntoView({ block: 'nearest' });
  }, [busy, waiting, checking, complete, session.loginState]);
  const terminal = <TerminalLoader key={session.id} id={session.id} generation={generation} writable={waiting && !managedReason} reportInputError={reportInputError} themeKey={themeKey} screenReaderMode={screenReaderMode} login={waiting}/>;
  const tagTone = complete && connected ? 'success'
    : session.error || session.state === 'error' ? 'danger'
    : checking || session.state === 'busy' || session.state === 'starting' ? 'warning'
    : session.loginState === 'cancelled' || session.state === 'stopped' ? 'muted'
    : 'accent';
  return <div className="login-panel" onFocus={event => { focused.current = event.target; }} onBlur={event => {
    if (event.relatedTarget || (event.target.isConnected && !event.target.matches(':disabled'))) focused.current = null;
  }}>
    <div className="terminal-toolbar"><ProviderMark decorative provider={account.provider}/><div><strong>{account.name}</strong><small>{providerName(account.provider)}{t(" 로그인")}</small></div><span ref={status} tabIndex={-1} className={`tag ${tagTone}`}>{complete && connected ? t("연결됨") : sessionLabel(session)}</span>{waiting && <Button type="button" small disabled={busy} onClick={cancel}>{t("로그인 취소")}</Button>}</div>
    {complete && connected ? <div className="login-result" role="status"><Empty icon="check" title={session.loginState === 'complete' ? t("로그인 완료") : t("계정이 연결되어 있습니다.")} action={<div className="login-actions">{!guided && <Button type="button" icon="terminal" disabled={!!startReason || busy} title={startReason} onClick={launch}>{t("새 작업 시작")}</Button>}<Button type="button" primary={!guided} icon="arrow-right" onClick={openAccounts}>{t("계정으로 이동")}</Button></div>}>{startReason ? <>{t("{0} 계정으로 연결됐습니다.", [account.email ?? account.name])} {startReason}</> : t("{0} 계정으로 연결됐습니다. 바로 작업을 시작할 수 있습니다.", [account.email ?? account.name])}</Empty></div>
    : checking ? <div className="login-result" role={session.error ? 'alert' : 'status'} aria-busy={!session.error || undefined}>{session.error ? <Empty icon="alert" title={t("로그인 결과 저장 대기")}>{displayMessage(session.error)}</Empty> : <div className="empty"><span className="empty-icon terminal-loading"><Icon name="refresh"/></span><h3>{t("로그인 상태를 확인하고 있습니다.")}</h3><p>{t("브라우저 인증이 끝났습니다. 계정 연결을 마무리하고 있습니다.")}</p></div>}</div>
    : waiting ? <><div className="login-guidance" role="status"><strong>{t("브라우저에서 로그인을 완료해 주세요.")}</strong><p>{t("완료되면 작업을 시작하거나 계정으로 이동할 수 있습니다. 브라우저에 인증 코드가 표시된 경우에만 입력해 주세요. 로그인 주소를 클릭하면 복사됩니다.")}</p></div>{!managedReason && session.provider === 'claude' && generation !== undefined && <LoginCode key={`${session.id}:${generation}`} id={session.id} generation={generation}/>}{terminal}</>
    : <div className="login-result" role="status"><Empty icon={session.loginState === 'cancelled' ? 'close' : 'alert'} title={session.loginState === 'cancelled' ? t("로그인을 취소했습니다.") : t("로그인 연결을 확인하지 못했습니다.")} action={<Button type="button" primary icon="link" disabled={busy || !!retryReason} onClick={restart} title={retryReason || (account.owned ? undefined : t("기본 계정의 로그인은 원래 CLI에서 갱신한 뒤 계정을 새로고침하세요."))}>{account.owned ? t("다시 로그인") : t("계정 상태 다시 확인")}</Button>}>{displayMessage(session.error ?? account.authError) || retryReason || t("다시 로그인하거나 계정 화면에서 연결 상태를 확인해 주세요.")}</Empty></div>}
    {!waiting && !checking && <details className="login-details" onToggle={event => setHistoryOpen(event.currentTarget.open)}><summary>{t("로그인 기록 보기")}</summary>{historyOpen && terminal}</details>}
  </div>;
}
