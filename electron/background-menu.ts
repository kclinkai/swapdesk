import type { MenuItemConstructorOptions } from 'electron';
import type { Locale } from '../shared/locale';
import { translate } from '../shared/localization';
import type { Account, BackgroundWork, ManagedSession } from '../shared/types';
import { publicWorkName } from '../shared/work-name';

/** What keeps running after Quit. The app did not start these jobs, so it offers their stop commands instead of ending them. */
export function backgroundWorkMenu(work: BackgroundWork | undefined, accounts: readonly Account[], sessions: readonly ManagedSession[], language: Locale,
  copy: (account: Account, job: string) => void): MenuItemConstructorOptions[] {
  const rows = (work ?? []).flatMap(({ accountId, jobs }) => {
    const account = accounts.find(item => item.id === accountId);
    return account ? [{ account, jobs }] : [];
  });
  const count = rows.reduce((sum, { jobs }) => sum + (jobs?.length ?? 0), 0);
  const unchecked = rows.filter(({ jobs }) => !jobs).map(({ account }) => ({
    label: translate('{0} 계정의 백그라운드 Claude 작업을 확인하지 못했습니다.', language, [account.name]), enabled: false,
  }));
  return [...(count ? [{
    label: translate('종료해도 계속 실행되는 Claude 작업 {0}개', language, [count]),
    submenu: [
      { label: translate('사용량을 쓸 수 있습니다. 멈추려면 명령을 복사해 터미널에서 실행하세요.', language), enabled: false },
      ...rows.flatMap(({ account, jobs }) => (jobs ?? []).map(({ id, nativeIds }) => {
        const session = sessions.find(item => item.kind === 'work' && item.nativeId && nativeIds.includes(item.nativeId));
        return {
          label: `${translate('멈추는 명령 복사', language)} · ${session ? publicWorkName(session) : id} · ${account.name}`,
          click: () => copy(account, id),
        };
      })),
    ],
  }] : []), ...unchecked];
}
