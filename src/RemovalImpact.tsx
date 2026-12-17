import { accountRemovalRecords } from '../shared/account-removal';
import type { Snapshot } from '../shared/types';
import { displayPath } from './display-path';
import { t } from './i18n';
import { Icon } from './icons';

export function RemovalImpact({ state, id }: { state: Snapshot; id: string }) {
  const account = state.accounts.find(a => a.id === id);
  if (!account) return null;
  const { removed, removedSwitchEntries } = accountRemovalRecords(state, id);
  const workCount = removed.filter(s => s.kind === 'work').length;
  const alerts = state.notifications?.filter(n => n.accountId === id).length ?? 0;
  return <section className="removal-impact">
    <h3>{t("앱에서 함께 지워지는 기록")}</h3>
    <ul>
      <li>{t("작업 세션 {0}개(보관 포함) · 로그인 기록 {1}개 · 전환 기록 {2}개", [workCount, removed.length - workCount, removedSwitchEntries.length])}</li>
      <li>{t("리셋권 수동 메모 {0}개 · 알림 {1}개 · 자동 개시 설정", [account.manualCredits.length, alerts])}</li>
      {state.active[account.provider] === id && <li>{t("새 터미널에서 사용할 기본 계정 선택")}</li>}
    </ul>
    <p><Icon name="folder"/>{t("로그인 폴더, 원본 대화 파일과 앱 활동 기록은 남습니다.")}</p>
    <code title={account.directory}>{displayPath(account.directory, state.home)}</code>
    {account.provider === 'codex' && <p>{t("대화 보존과 위치별 자동 삭제 설정은 유지됩니다. 필요한 경우 먼저 ‘Codex 대화 저장 공간’에서 자동 삭제를 끄세요.")}</p>}
  </section>;
}
