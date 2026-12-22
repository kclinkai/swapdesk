import { useEffect, useRef, useState } from 'react';
import type { CliReconnectInspection, Command, Snapshot } from '../shared/types';
import { displayMessage, t } from './i18n';
import { useAccountChoiceFocus } from './LaunchAccounts';
import { Button } from './Button';

type Act = (command: Command, message?: string, callerHandlesError?: boolean) => Promise<unknown>;
const reasonOf = (error: unknown) => (error as Error).message.replace(/^Error invoking remote method '[^']+': Error: /, '');

export function SeparationReconnect({ state, disabled, act, onWorking }: { state: Snapshot; disabled: boolean; act: Act; onWorking: (working: boolean) => void }) {
  const [view, setView] = useState<CliReconnectInspection>(), [error, setError] = useState('');
  const [operation, setOperation] = useState<'preview' | 'apply'>();
  const confirmation = useRef<HTMLDivElement>(null), heading = useRef<HTMLHeadingElement>(null), mounted = useRef(true);
  const rememberFocus = useAccountChoiceFocus(() => confirmation.current ?? heading.current);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const scheduled = state.accounts.filter(account => account.schedule.enabled).length;
  async function perform(kind: 'preview' | 'apply', command: Command) {
    if (operation || disabled) return;
    setOperation(kind); onWorking(true); setError('');
    try {
      const result = await act(command, undefined, true);
      if (mounted.current && kind === 'preview') setView(result as CliReconnectInspection);
    } catch (cause) {
      if (mounted.current) { setView(undefined); setError(reasonOf(cause)); }
    } finally {
      onWorking(false);
      if (mounted.current) setOperation(undefined);
    }
  }
  return <section className="detail-section compact" aria-label={t("SwapDesk에 다시 연결")}>
    <h4 ref={heading} tabIndex={-1}>{t("SwapDesk에 다시 연결")}</h4>
    <p>{t("보존한 대화와 계정을 그대로 두고 SwapDesk에서 다시 사용합니다.")}</p>
    <Button type="button" icon={operation === 'preview' ? 'refresh' : undefined} aria-busy={operation === 'preview' || undefined} disabled={disabled || !!operation}
      onFocus={rememberFocus} onBlur={rememberFocus} onClick={() => void perform('preview', { type: 'separation.reconnect.preview' })}>{t("다시 연결할 데이터 확인")}</Button>
    {operation === 'preview' && <p role="status">{t("다시 연결할 데이터를 확인하고 있습니다.")}</p>}
    {view && <div ref={confirmation} tabIndex={-1} onFocus={rememberFocus} onBlur={rememberFocus} className="detail-section" role="group" aria-label={t("다시 연결 확인")}>
      <p>{t("실행 중인 Claude Code와 Codex를 모두 종료한 뒤 진행하세요.")}</p>
      {view.portableRoots.length > 0 && <><p>{t("아래 폴더를 앱의 공통 작업 공간으로 되돌리고, 연결했던 계정 {0}개를 다시 잇습니다. 분리한 동안 추가한 대화도 함께 유지합니다.", [view.linkedAccounts])}</p>
        {view.portableRoots.map(root => <div className="detail-evidence" key={root.directory}><strong>{root.provider === 'claude' ? 'Claude Code' : 'Codex'}</strong><code>{root.directory}</code></div>)}</>}
      {view.altered.length > 0 && <div className="inline-error" role="alert"><p>{t("아래 항목은 분리한 뒤 바뀌어 덮어쓰지 않습니다. 해당 계정은 정리할 때까지 SwapDesk에서 작업을 시작할 수 없습니다.")}</p>
        {view.altered.map(item => <p key={item.directory}><code>{item.directory}</code><br/>{displayMessage(item.reason)}</p>)}</div>}
      <p>{scheduled > 0
        ? t("앱이 다시 시작되며, 자동 개시를 켠 계정 {0}개와 기기 연결은 분리하기 전 설정대로 다시 동작합니다.", [scheduled])
        : t("앱이 다시 시작되며, 기기 연결은 분리하기 전 설정대로 다시 동작합니다.")}</p>
      <p>{t("터미널의 claude와 codex는 ‘터미널 기본 계정’을 고를 때까지 기본 CLI로 실행됩니다. ‘Mac 로그인 시 실행’은 꺼진 상태로 둡니다.")}</p>
      <div className="login-code-actions">
        <Button type="button" disabled={!!operation} onClick={() => setView(undefined)}>{t("취소")}</Button>
        <Button type="button" primary icon={operation === 'apply' ? 'refresh' : undefined} aria-busy={operation === 'apply' || undefined} disabled={disabled || !!operation}
          onClick={() => void perform('apply', { type: 'separation.reconnect.apply', revision: view.revision })}>{t("다시 연결하고 앱 다시 시작")}</Button>
      </div>
      {operation === 'apply' && <p role="status">{t("SwapDesk에 다시 연결하고 있습니다.")}</p>}
    </div>}
    {error && <p className="inline-error" role="alert">{displayMessage(error)}</p>}
  </section>;
}
