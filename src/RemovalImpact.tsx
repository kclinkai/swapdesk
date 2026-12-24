import { accountRemovalRecords } from '../shared/account-removal';
import { backgroundJobs, listBackgroundCommand, stopBackgroundCommand } from '../shared/background-work';
import { codexAccessBlockReason } from '../shared/codex-access';
import type { Account, Snapshot } from '../shared/types';
import { accountEmail, accountLabels } from '../shared/account-label';
import { terminalAccountSelection } from './dashboard-model';
import { displayPath } from '../shared/display-path';
import { t } from './i18n';
import { Icon, ProviderMark } from './icons';

/** The account that a confirmation is about, on lines of its own. It is part of a description, so it holds no blocks. */
export function ConfirmedAccount({ account, accounts, home }: { account: Account; accounts: Account[]; home: string }) {
  const email = accountEmail(account, accounts);
  return <span className="launch-identity"><ProviderMark provider={account.provider}/><span>
    <strong>{account.name}</strong>{email && <>{email}<br/></>}<span className="profile-folder">{displayPath(account.directory, home)}</span>
  </span></span>;
}

/** The terminal command that runs this account, and what runs it after the account is removed. */
export function RemovalTerminal({ state, id, next, choose, disabled }: { state: Snapshot; id: string; next?: string; choose: (id?: string) => void; disabled: boolean }) {
  const account = state.accounts.find(a => a.id === id);
  if (!account || terminalAccountSelection(account, state.active, state.terminalIntegration) !== 'selected') return null;
  const { provider } = account, other = provider === 'claude' ? 'codex' : 'claude', labels = accountLabels(state.accounts);
  const accounts = state.accounts.filter(a => a.provider === provider && a.id !== id);
  return <section className="removal-impact">
    <h3>{t("새 터미널의 {0} 명령", [provider])}</h3>
    {accounts.length > 0 && <label className="field">{t("제거한 뒤 사용할 계정")}
      <select value={next ?? ''} disabled={disabled} onChange={event => choose(event.target.value || undefined)}>
        <option value="">{t("원래 CLI로 실행")}</option>
        {accounts.map(a => <option key={a.id} value={a.id} disabled={a.auth !== 'connected' || !a.subscription || !!codexAccessBlockReason(a)}>{labels.get(a.id)}</option>)}
      </select></label>}
    <p>{next ? t("제거한 뒤 새로 실행하는 {0}에 선택한 계정을 적용합니다. 실행 중인 CLI와 {1} 명령은 바뀌지 않습니다.", [provider, other])
      : t("지금은 이 계정으로 실행됩니다. 제거하면 SwapDesk 계정 대신 원래 CLI 계정으로 실행됩니다. 실행 중인 CLI와 {0} 명령은 바뀌지 않습니다.", [other])}</p>
  </section>;
}

export function RemovalImpact({ state, id, webProfile }: { state: Snapshot; id: string; webProfile?: string | null }) {
  const account = state.accounts.find(a => a.id === id);
  if (!account) return null;
  const { removed, removedSwitchEntries, removedFolders } = accountRemovalRecords(state, id);
  const workCount = removed.filter(s => s.kind === 'work').length;
  const alerts = state.notifications?.filter(n => n.accountId === id).length ?? 0;
  const jobs = account.provider === 'claude' ? backgroundJobs(state.backgroundWork, id) : [];
  return <>
    <section className="removal-impact">
      <h3>{t("앱에서 함께 지워지는 기록")}</h3>
      <ul>
        <li>{t("작업 {0}개(보관 포함) · 로그인 기록 {1}개 · 전환 기록 {2}개", [workCount, removed.length - workCount, removedSwitchEntries.length])}</li>
        <li>{t("리셋권 메모 {0}개 · 알림 {1}개 · 자동 개시 설정", [account.manualCredits.length, alerts])}</li>
        {['inactive', 'saved'].includes(terminalAccountSelection(account, state.active, state.terminalIntegration)) && <li>{t("터미널 기본 계정 지정")}</li>}
        {removedFolders.length > 0 && <li>{t("폴더 기본 계정 지정 {0}개", [removedFolders.length])}</li>}
      </ul>
    </section>
    {jobs?.length !== 0 && <div className="info-strip warning"><Icon name="alert"/><div>
      <p>{jobs ? t("이 계정의 Claude 작업 {0}개가 백그라운드에서 실행 중입니다. 제거해도 계속 실행되며 사용량을 쓸 수 있습니다. 멈추려면 터미널에서 아래 명령을 실행하세요.", [jobs.length])
        : t("이 계정의 Claude 작업이 백그라운드에서 실행 중인지 확인하지 못했습니다. 실행 중이면 제거해도 계속 실행되며 사용량을 쓸 수 있습니다. 터미널에서 아래 명령으로 확인하고 멈추세요.")}</p>
      {jobs ? jobs.map(job => <code key={job.id}>{stopBackgroundCommand(account, job.id, state)}</code>) : <code>{listBackgroundCommand(account, state)}</code>}
    </div></div>}
    <section className="removal-impact">
      <h3>{t("그대로 남는 것")}</h3>
      <p>{t("계정 폴더, 원본 대화 파일과 앱 활동 기록은 남습니다.")} {account.owned && t("계정 추가의 ‘계정 폴더’에서 이 폴더를 다시 연결하면 로그인과 대화를 이어 쓸 수 있습니다.")}</p>
      <code title={account.directory}>{displayPath(account.directory, state.home)}</code>
      {webProfile && <>
        <p>{t("계정별 웹 창의 로그인 프로필도 남습니다. 필요 없으면 웹 창을 닫고 이 폴더를 삭제하세요.")}</p>
        <code title={webProfile}>{displayPath(webProfile, state.home)}</code>
      </>}
      {account.provider === 'codex' && <p>{t("대화 보존과 위치별 자동 삭제 설정은 유지됩니다. 필요한 경우 먼저 ‘Codex 대화 저장 공간’에서 자동 삭제를 끄세요.")}</p>}
    </section>
  </>;
}
