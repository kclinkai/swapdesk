import type { Command } from '../shared/types';
import { t } from './i18n';

// Name the button or settings section that sent the command.
export function operationName({ type }: Command): string | undefined {
  switch (type) {
    case 'account.add': return t("계정 추가");
    case 'account.login': return t("로그인 연결");
    case 'account.refresh': return t("사용량 새로고침");
    case 'accounts.refresh': return t("전체 새로고침");
    case 'account.folder': case 'session.folder': case 'storage.folder': return t("폴더 열기");
    case 'account.usagePage': return t("공식 화면 열기");
    case 'account.permissions.apply': return t("실행 권한 가져오기");
    case 'account.workspace.resolve': return t("공통 파일 충돌");
    case 'account.reconnect.apply': return t("로그인 폴더 다시 연결");
    case 'schedule.update': case 'schedule.run': return t("자동 개시");
    case 'reset.use': return t("리셋권 사용");
    case 'session.start': return t("새 작업 시작");
    case 'session.stop': return t("종료");
    case 'session.restart': return t("재접속");
    case 'session.rename': return t("세션 이름 변경");
    case 'session.relocate': return t("새 위치 고르기");
    case 'session.archive': case 'session.archiveMany': return t("보관");
    case 'session.restore': case 'session.restoreMany': return t("보관 해제");
    case 'account.remove': case 'session.remove': case 'session.removeMany': return t("목록에서 제거");
    case 'session.switch.execute': case 'session.switch.retry': case 'session.switch.recover': return t("다른 계정으로 전환");
    case 'folder.account.set': case 'folder.account.clear': return t("폴더 기본 계정");
    case 'terminal.native': return t("기본 CLI로 돌아가기");
    case 'terminal.nativeQuit': return t("기본 CLI로 돌리고 종료");
    case 'terminal.select': return t("터미널 기본 계정 선택");
    case 'terminal.install': case 'terminal.uninstall': return t("터미널 연동");
    case 'terminal.recovery.resolve': return t("터미널 연동 복구");
    case 'terminal.copyCommand': case 'terminal.copyActivation': case 'separation.copyCommand': case 'clipboard.copy': return t("복사");
    case 'separation.apply': return t("보존하고 완전 분리");
    case 'separation.reconnect.apply': return t("SwapDesk에 다시 연결");
    case 'analytics.export': return t("CSV 저장");
    case 'analytics.prices.update': return t("사용자 단가");
    case 'appearance.update': return t("화면 설정 저장");
    case 'account.update': case 'settings.update': return t("설정 저장");
    case 'app.restart': return t("앱 다시 시작");
  }
  switch (type.split('.')[0]) {
    case 'reset': return t("리셋권");
    case 'cli': return t("CLI 연결 확인");
    case 'cliSettings': return t("공통 CLI 설정");
    case 'devices': return t("기기 연결");
    case 'notifications': return t("알림");
    case 'updates': return t("앱 업데이트");
  }
}
