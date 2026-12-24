import type { Page } from './Navigation';
import type { QuickJumpTarget, SettingsSectionId } from './QuickJump';

type Words = readonly [korean: string, english: string, chinese: string];
type Feature = Exclude<QuickJumpTarget['type'], 'page' | 'setting' | 'account' | 'work'>;

/**
 * Other names people type for what the app has. Quick jump finds them in every language, whatever language the app shows.
 * A name belongs to each place that answers it. Names of things the app does not have stay out, so that they lead to the help.
 */
const pages: Record<Page, Words> = {
  overview: ['대시보드 홈 첫 화면 남은 한도 잔여량 잔여율 남은 사용량 리셋 시각 한도가 다 찼어요 초과', 'dashboard home overview quotas limits usage left remaining reached', '仪表盘 首页 概览 额度 限额 剩余 用量 额度用完 达到限额'],
  accounts: ['계정 목록 로그인 이메일 구독 전환 계정 전환 작업 가져오기 로그인이 안 돼요 안돼요 실패', 'accounts sign in signin log in login email subscription switch bring work failed', '账号 帐号 登录 邮箱 订阅 切换账号 移入工作 无法登录 登录失败'],
  sessions: ['작업 세션 대화 전환 계정 전환 종료 보관 보관함 재접속 재개 이어가기 이어하기', 'work sessions conversations switch account end stop quit archives archived reconnect resume continue', '工作 会话 对话 切换账号 结束 停止 归档 重新连接 继续'],
  usage: ['사용량 비용 요금 금액 토큰 모델 캐시 통계 그래프 한도 이력 내보내기', 'usage costs price spending tokens models caches statistics stats charts quotas limits history export csv', '用量 费用 成本 价格 令牌 模型 缓存 统计 图表 额度 限额 导出'],
  automation: ['자동 개시 자동 시작 예약 일정', 'automatic starts auto start schedules', '自动启动 定时 计划 预约'],
  resets: ['리셋권 리셋 초기화', 'reset credits', '重置券 重置'],
  activity: ['활동 기록 내역 이력 로그', 'activity history logs', '活动记录 历史 日志'],
  settings: ['설정 환경설정 옵션', 'settings preferences options', '设置 偏好设置 选项'],
};

const settings: Record<SettingsSectionId, Words> = {
  language: ['앱 언어 한국어 영어 중국어 번역', 'languages locale korean english chinese translation', '语言 韩语 英语 中文 翻译'],
  appearance: ['화면 테마 다크 모드 다크모드 어두운 라이트 모드 라이트모드 밝은 화면 밀도 움직임 줄이기 애니메이션 메뉴 막대 이메일 가리기 숨기기', 'appearance themes dark mode light mode density compact motion animations menu bar hide emails privacy', '外观 主题 深色模式 暗色 夜间 浅色模式 界面密度 动画 菜单栏 隐藏邮箱 隐私'],
  common: ['공통 CLI 설정 모델 추론 수준 응답 언어 캐시 기간 에이전트 수', 'common shared cli settings models reasoning effort response language caches agents', '通用 cli 设置 模型 推理强度 回复语言 缓存 代理'],
  'cli-paths': ['CLI 연결 경로 실행 파일 위치 설치 CLI를 못 찾아요 찾을 수 없음', 'cli paths executables binary location claude codex not found missing install', 'cli 连接 路径 可执行文件 位置 找不到 未找到 安装'],
  'cli-display': ['상태줄 스킬 공유', 'statusline status line skills', '状态栏 技能 共享'],
  launch: ['터미널 화면 읽기 창을 닫아도 백그라운드 실행 앱 종료 로그인 시 실행 메뉴 막대', 'screen readers voiceover background quit start open at login menu bar', '屏幕阅读 后台运行 退出 登录时启动 菜单栏'],
  alerts: ['알림 한도 알림 작업 알림', 'notifications alerts quotas limits', '通知 提醒 限额通知 额度'],
  data: ['데이터 저장 위치 폴더 경로', 'data folder directory location paths storage', '数据 存储 位置 文件夹 目录 路径'],
  conversations: ['코덱스 대화 저장 공간 보존 기간', 'codex conversations retention storage', 'codex 对话 存储空间 保留'],
  devices: ['기기 연결 여러 기기 다른 맥 원격', 'devices other macs remote', '设备 连接 多台设备 其他 mac 远程'],
  updates: ['업데이트 새 버전 최신', 'updates upgrade new version latest', '更新 升级 新版本'],
};

const features: Record<Feature, Words> = {
  switch: ['계정 전환 바꾸기 변경 옮기기', 'switch change accounts move work', '切换账号 更换账号 转移'],
  launch: ['새 작업 시작 실행', 'new work start run launch', '新建工作 启动 运行'],
  past: ['예전 대화 지난 대화 제거한 작업 이어가기 이어하기 재개', 'past earlier previous conversations history resume', '以前的对话 历史对话 继续 恢复'],
  add: ['계정 추가 등록 새 계정 로그인', 'add new accounts register sign in signin log in login', '添加账号 新账号 登录'],
  'refresh-all': ['전체 새로고침 다시 조회 갱신', 'refresh all reload', '全部刷新 重新加载'],
  terminal: ['터미널 연동 설치 셸', 'terminal integration install shell zsh', '终端集成 安装 shell'],
  'terminal-selection': ['터미널 기본 계정 선택 전환', 'default account cli terminal switch', '终端默认账号 切换账号'],
  'native-cli': ['원래 CLI로 돌아가기 기본 CLI로 복귀 원래대로 되돌리기 연동 중단', 'return to original cli native default undo restore disable', '返回原始 cli 默认 cli 恢复原样 还原 停用'],
  storage: ['보존 오래된 코덱스 대화 삭제 디스크 용량 정리 저장공간', 'disk space cleanup clean up delete old chats conversations retention', '磁盘空间 磁盘清理 清理磁盘 清理对话 删除对话 删除聊天 保留'],
  separation: ['앱 삭제 제거 지우기 연결 해제', 'uninstall remove delete app disconnect separate', '卸载 删除应用 移除应用 断开 分离'],
  help: ['도움말 용어 사용법 안내 단축키', 'help guide glossary terms shortcuts', '帮助 术语 使用方法 指南 快捷键'],
};

export function jumpWords(target: QuickJumpTarget): string {
  switch (target.type) {
    case 'account': case 'work': return '';
    case 'page': return pages[target.id].join(' ');
    case 'setting': return settings[target.id].join(' ');
    // A recent project is found by its folder.
    case 'launch': return target.cwd ? '' : features.launch.join(' ');
    default: return features[target.type].join(' ');
  }
}
