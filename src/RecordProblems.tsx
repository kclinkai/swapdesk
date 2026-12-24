import type { Command, Snapshot } from '../shared/types';
import type { StateRecord } from '../shared/state-records';
import { displayPath } from '../shared/display-path';
import { Button } from './Button';
import { Icon } from './icons';
import { t } from './i18n';

const effect = (record: StateRecord) => record === 'profile-roots.json' ? t("계정 폴더가 바뀌었는지 확인하지 못해 작업을 시작할 수 없습니다.")
  : record === 'usage.sqlite' ? t("사용량과 비용을 보거나 새로 기록할 수 없습니다. 작업은 시작할 수 있습니다.")
  : record === 'codex-goals.sqlite' ? t("전에 하던 Codex 작업을 이어가거나 다른 계정으로 전환할 수 없습니다. 새 작업은 시작할 수 있습니다.")
  : record === 'terminal.json' ? t("새 터미널의 claude와 codex가 SwapDesk 계정 대신 원래 CLI 계정으로 실행되고, 터미널 연동을 켜거나 끌 수 없습니다. 앱의 작업은 시작할 수 있습니다.")
  : t("공통 설정을 확인하지 못해 작업을 시작할 수 없습니다.");
/** What is gone afterwards, so the user can decide before anything changes. */
const loss = (record: StateRecord) => record === 'profile-roots.json'
  ? t("공식 CLI로 계정마다 로그인을 확인하고 지금 폴더를 다시 등록합니다. 확인하지 못한 계정은 연결하지 않으며, 계정 상세의 ‘계정 폴더 다시 연결’에서 이어서 확인할 수 있습니다. 작업을 시작한 적 없이 제거한 계정은 계정을 추가할 때 다시 연결할 폴더로 나타나지 않습니다. 로그인과 대화는 그대로 있습니다.")
  : record === 'usage.sqlite' ? t("남아 있는 대화 파일에서 사용량을 다시 모읍니다. 대화 파일이 이미 지워진 기간의 사용량, 지난 사용량의 계정 구분, 지난 한도 조회 이력, 직접 정한 단가는 돌아오지 않습니다. 연결된 기기의 사용량은 다시 받아 옵니다. 대화와 로그인은 그대로 있습니다.")
    + ' ' + t("손상된 파일에서 실행 기록을 읽지 못하면 외부 터미널에서 실행 중인 CLI의 사용량은 그 CLI를 다시 시작할 때까지 ‘계정 미확인’으로 남습니다.")
  : record === 'codex-goals.sqlite' ? t("Codex Goal(자동 실행 작업 목표)을 계정끼리 비교한 기록과 다른 Goal로 바꾸기 전의 내용이 사라집니다. 같은 대화의 Goal이 계정마다 다르면 다음에 이어갈 때 사용할 Goal을 다시 골라야 하고, 지운 Goal이 다른 계정에 남아 있으면 다시 나타날 수 있습니다. 대화와 지금 Goal은 그대로 있습니다.")
  : record === 'terminal.json' ? t("셸 설정 파일과 SwapDesk 실행 파일에 남아 있는 내용으로 기록을 다시 만들고, 전에 연동했던 서비스를 다시 연동합니다. 남아 있는 내용을 직접 고쳤으면 아무것도 바꾸지 않고 어느 파일을 정리해야 하는지 알려 줍니다. 앱이 셸 설정 파일을 새로 만들었으면 나중에 연동을 제거할 때 빈 파일이 남습니다. 계정과 대화는 그대로 있습니다.")
  : t("연결된 계정이 모두 같은 값으로 쓰는 설정은 계속 함께 씁니다. 계정마다 다르거나 일부 계정에만 있는 설정은 그 계정으로 작업을 시작할 때 사용할 값을 다시 골라야 합니다. 한 계정에만 적용하도록 정한 설정과 권한도 다시 정합니다. 계정 폴더의 설정 파일은 바꾸지 않습니다.");

/** Each record that stops something gets its own notice. Only a damaged one can be started over. */
export function RecordProblems({ state, busy, confirm, openFolder }: { state: Snapshot; busy: boolean; confirm: (value: { title: string; message: string; command: Command }) => void; openFolder: () => void }) {
  return state.recordProblems?.map(({ record, problem }) => {
    const path = displayPath(`${state.dataDirectory}/${record}`, state.home), [name, extension] = record.split('.');
    return <div key={record} className="info-strip warning" role="alert" data-focus="records" tabIndex={-1}><Icon name="alert"/>
      <div style={{ display: 'grid', gap: 'var(--dos-space-4)', flex: 1, minWidth: 0 }}>
        <p><strong>{problem === 'damaged' ? t("{0} 파일이 손상되었습니다.", [path]) : problem === 'newer' ? t("{0} 파일은 더 새로운 SwapDesk에서 저장한 것으로 보입니다.", [path]) : t("{0} 파일을 읽지 못했습니다.", [path])}</strong><br/>
          {effect(record)}{problem === 'newer' ? ` ${t("최신 버전을 설치하세요. 파일은 그대로 두세요.")}` : problem === 'unreadable' && ` ${t("파일과 폴더의 접근 권한, 디스크 상태를 확인하세요. 파일은 그대로 두세요.")}`}</p>
        <div className="row-controls">
          {problem === 'damaged' && <Button small disabled={busy} onClick={() => confirm({ title: t("손상된 파일을 보관하고 다시 만들까요?"),
            message: `${loss(record)} ${t("손상된 파일은 지우지 않고 같은 폴더에 ‘{0}’으로 남깁니다.", [`${name}-damaged-….${extension}`])}`, command: { type: 'record.rebuild', record } })}>{t("보관하고 다시 만들기")}</Button>}
          <Button small onClick={openFolder}>{t("상태 폴더 열기")}</Button>
        </div>
      </div>
    </div>;
  });
}
