import type { Locale } from '../shared/locale-info';

export type HelpPage = 'overview' | 'accounts' | 'sessions' | 'usage' | 'automation' | 'resets' | 'activity' | 'settings';
type HelpText = Record<Locale, string>;
const text = (en: string, zh: string, ko: string): HelpText => ({ en, 'zh-CN': zh, ko });

// Local multilingual action aliases kept in sync with shared/messages.ts (tested in tests/localization.test.ts)
// so HelpCenter never statically bundles the full message catalog.
export const helpActionLabels: Record<string, readonly [string, string]> = {
  '5시간 한도 많이 남은 순': ['5-hour limit: most left', '5 小时剩余额度从高到低'],
  '5시간 한도 적게 남은 순': ['5-hour limit: least left', '5 小时剩余额度从低到高'],
  'CLI 시작 가능': ['Ready to launch CLI', '可启动 CLI'],
  'CLI 연결': ['CLI connections', 'CLI 连接'],
  'CSV 저장': ['Save CSV', '保存 CSV'],
  'Fable / 리셋': ['Fable / Reset', 'Fable / 重置'],
  'Goal 없음': ['No Goal', '无 Goal'],
  '같은 요청 다시 보내기': ['Resend same request', '重新发送同一请求'],
  '결과 미확인': ['Not verified', '结果未确认'],
  '결과 확인 필요': ['Result needs checking', '需要确认结果'],
  '계속할 작업': ['Continue work', '继续工作'],
  '계정 미확인': ['Account unknown', '账号未知'],
  '계정 비교': ['Compare accounts', '比较账号'],
  '계정 사용량 표': ['Account usage table', '账号用量表'],
  '계정 상태 다시 확인': ['Refresh account status', '重新检查账号状态'],
  '계정 정렬': ['Account sort', '账号排序'],
  '계정만 조회': ['Check account only', '仅查询账号'],
  '계정별 적용 상태': ['Account application status', '账号应用状态'],
  '24시간 내 만료': ['Expires in 24h', '24 小时内到期'],
  '공통 CLI 설정': ['Shared CLI settings', '通用 CLI 设置'],
  '공통 권한으로 복귀': ['Return to shared permissions', '恢复共享权限'],
  '공통 설정 저장': ['Save shared settings', '保存通用设置'],
  '공통 파일 충돌': ['Shared file conflicts', '共享文件冲突'],
  '기기 새로고침': ['Refresh devices', '刷新设备'],
  '기기 연결': ['Connect device', '连接设备'],
  '여러 기기 연결': ['Device connections', '多设备连接'],
  'CLI 다시 찾기': ['Find CLIs again', '重新查找 CLI'],
  '기기 연결 다시 확인': ['Resume device pairing', '继续检查设备配对'],
  '터미널 연동 끄기': ['Turn off integration', '关闭终端集成'],
  '다른 계정의 남은 한도 비교': ['Compare remaining limits', '比较其他账号的剩余额度'],
  '다른 계정의 실행 권한 가져오기': ['Import permissions from another account', '导入其他账号的执行权限'],
  '다음 실행': ['Next run', '下次运行'],
  '다음 예약 확인': ['Next scheduled check', '下次计划检查'],
  '로그인 연결': ['Sign in', '登录'],
  '계정 폴더 다시 연결': ['Reconnect account folder', '重新连接账号目录'],
  '리셋 후 자동 개시 켜기': ['Enable automatic start after reset', '开启重置后自动启动'],
  '리셋권 사용': ['Redeem credit', '使用重置券'],
  '목록에 없는 조건만 해제': ['Clear unavailable filters', '仅清除已不存在的条件'],
  '목록에서 제거': ['Remove from list', '从列表移除'],
  '미사용 메모': ['Unused notes', '未使用的备注'],
  '미적용': ['Not applied', '未应用'],
  '보관 해제': ['Unarchive', '取消归档'],
  '보존': ['Protect', '保护'],
  '빠른 이동': ['Quick jump', '快速跳转'],
  '사용량 새로고침': ['Refresh usage', '刷新用量'],
  '사용량·비용': ['Usage & costs', '用量与费用'],
  '새 계정으로 전환 재시도': ['Retry switch to destination account', '重新尝试切换到目标账号'],
  '새 작업': ['New work', '新建工作'],
  '새 작업 시작': ['Start new work', '开始新工作'],
  '새로고침': ['Refresh', '刷新'],
  '쓸 수 있는 리셋권': ['Available credits', '可用的重置券'],
  '서버 리셋권': ['Server credits', '服务器重置券'],
  '설정 바로가기': ['Jump to settings', '设置导航'],
  '설정 저장': ['Save settings', '保存设置'],
  '작업 시작': ['Start work', '开始工作'],
  '리셋권 메모': ['Reset credit notes', '重置券备注'],
  '수량 확인 필요': ['Count needs checking', '数量待确认'],
  '실행 중인 작업': ['Running work', '运行中的工作'],
  '다른 계정으로 전환': ['Switch to another account', '切换到其他账号'],
  '작업 가져오기': ['Bring work here', '移入工作'],
  '연결 대기 취소': ['Cancel pending pairing', '取消等待配对'],
  '연결 해제': ['Disconnect', '断开连接'],
  '연결한 기기의 기록 포함': ['Include connected devices', '包含已连接设备记录'],
  '예약됨': ['Scheduled', '已计划'],
  '원래 계정과 작업 공간을 확인하세요.': ['Check the original account and workspace.', '请核对原账号和工作区。'],
  '원본 대화 이어가기 명령 복사': ['Copy resume command', '复制原始对话继续命令'],
  '이메일 가리기': ['Hide emails', '隐藏邮箱'],
  '시작 안내': ['Setup guide', '启动指南'],
  '이전 요청 확인': ['Check previous request', '确认上次请求'],
  '일시 정지': ['Paused', '已暂停'],
  '입력한 항목을 모든 관리 계정에 적용': ['Apply entered fields to all managed accounts', '将填写的字段应用于全部受管账号'],
  '자동 개시 끄기': ['Disable automatic starts', '关闭自动启动'],
  '자동 개시 일정': ['Automatic start schedule', '自动启动计划'],
  '자동 개시 켜기': ['Enable automatic starts', '开启自动启动'],
  '자동 삭제 설정': ['Auto-delete settings', '自动删除设置'],
  '작업 알림': ['Work alerts', '工作通知'],
  '작업 전환 기록': ['Work switch history', '工作切换记录'],
  '저장한 설정 다시 적용': ['Apply saved settings again', '重新应用已保存的设置'],
  '적용 중인 조건': ['Active filters and sort', '已应用的条件'],
  '전체 결과': ['All results', '全部结果'],
  '전체 기간': ['All time', '全部时间'],
  '전체 서비스': ['All providers', '全部服务'],
  '전환 가능': ['Can switch', '可以切换'],
  '제거된 계정': ['Removed account', '已移除账号'],
  '조회 실패': ['Check failed', '查询失败'],
  '조회 필요': ['Check needed', '需要查询'],
  '종료된 보관 작업 정리': ['Clean ended archived work', '清理已结束的归档工作'],
  '주간 한도 많이 남은 순': ['Weekly limit: most left', '周剩余额度从高到低'],
  '주간 한도 적게 남은 순': ['Weekly limit: least left', '周剩余额度从低到高'],
  '주간 리셋 가까운 순': ['Nearest weekly reset first', '周额度最近重置优先'],
  '지금 한 번 개시': ['Start once now', '立即启动一次'],
  '창만 닫기': ['Close dialog only', '仅关闭窗口'],
  '첫 계정 설정': ['Set up your first account', '设置首个账号'],
  '첫 계정 추가하기': ['Add your first account', '添加首个账号'],
  '최근 작업': ['Recent work', '最近的工作'],
  '최근 프로젝트': ['Recent projects', '最近项目'],
  '최신 적용 상태 확인': ['Check current status', '检查最新应用状态'],
  '파일 복원됨': ['File restored', '文件已恢复'],
  '표시 이름': ['Display name', '显示名称'],
  '프로젝트 선택하고 작업 시작': ['Choose project and start work', '选择项目并开始工作'],
  '프로젝트 폴더': ['Project folder', '项目目录'],
  '폴더 기본 계정': ['Folder default', '目录默认账号'],
  '선택한 계정을 이 폴더의 기본으로 지정': ['Use selected account by default in this folder', '将所选账号设为此目录的默认账号'],
  '필터 및 정렬': ['Filters and sorting', '筛选与排序'],
  '필터 초기화': ['Reset filters', '重置筛选'],
  '한도 알림': ['Limit alerts', '额度通知'],
  '확인 필요': ['Needs checking', '待确认'],
  '확인할 리셋권 보기': ['Review pending resets', '查看待确认的重置券'],
  '활동 검색': ['Search activity', '搜索活动记录'],
  '활동 결과': ['Activity result', '活动结果'],
};

const actionLabels = (...keys: string[]) => keys.flatMap(key => [key, ...(helpActionLabels[key] ?? [])]);

// Steps hold only what has to be done in order. Everything else is a paragraph.
export type HelpSection = { title: HelpText; steps?: HelpText[]; text?: HelpText[] };
export type HelpTopic = { id: string; type: 'topic'; page: HelpPage; title: HelpText; summary: HelpText; sections: HelpSection[]; aliases: string[] };
type HelpTerm = { id: string; type: 'term'; page: HelpPage; title: HelpText; summary: HelpText; aliases: string[] };
export type HelpEntry = HelpTopic | HelpTerm;

export const helpTexts = (entry: HelpEntry): HelpText[] => [entry.title, entry.summary,
  ...entry.type === 'topic' ? entry.sections.flatMap(section => [section.title, ...section.steps ?? [], ...section.text ?? []]) : []];

export const helpTopics: HelpTopic[] = [
  { id: 'overview', type: 'topic', page: 'overview', title: text('Dashboard', '仪表盘', '대시보드'),
    summary: text(
      'See the 5-hour and weekly limits left on each account and when they reset, then start work or pick it up again.',
      '查看每个账号剩余的 5 小时和每周额度及其重置时间，并开始或继续工作。',
      '계정마다 남은 5시간·주간 한도와 리셋 시각을 보고, 작업을 시작하거나 이어갑니다.',
    ),
    sections: [
      { title: text('Check what is left', '查看剩余额度', '남은 한도 보기'), text: [
        text(
          'The table shows the limits and reset times of every account. Select the 5-hour heading to sort by most left, then least left, then name. Weekly also sorts by the nearest reset before it returns to name, which helps you use the limit that resets soonest.',
          '表格列出每个账号的剩余额度和重置时间。点击“5 小时”列标题，会依次按剩余从多到少、从少到多和名称排序。“周额度”在恢复名称排序前，还会按最近的重置时间排序，方便先用掉即将重置的额度。',
          '표에서 계정마다 남은 한도와 리셋 시각을 확인하세요. 5시간 열을 누르면 남은 한도가 많은 순, 적은 순, 이름순으로 바뀝니다. 주간 열은 이름순으로 돌아가기 전에 리셋이 가까운 순으로도 정렬해, 곧 리셋되는 한도부터 쓸 수 있습니다.',
        ),
        text(
          '“Ready to launch CLI” counts the accounts on this Mac whose CLI, sign-in and provider are ready. Select it to show only those accounts. It does not mean that any limit is left, so check the table before you start.',
          '“可启动 CLI”是本机上 CLI、登录和服务均已就绪的账号数量，点击后只显示这些账号。它不代表仍有额度，开始前请在表格中确认。',
          '‘CLI 시작 가능’은 이 Mac에서 CLI·로그인·서비스 조건을 갖춘 계정 수입니다. 누르면 그 계정만 보입니다. 한도가 남았다는 뜻은 아니니 시작하기 전에 표에서 남은 한도를 확인하세요.',
        ),
      ] },
      { title: text('Start new work', '开始新工作', '새 작업 시작하기'), text: [
        text(
          'New work at the top names the account it will start with. If that account has no usage left and another account of the same provider does, “Has usage left” offers it too. To start with a specific account, use New work in its row. The default terminal account stays the same.',
          '顶部的“新建工作”会显示将使用的账号。如果该账号额度已用尽，而同一服务中有额度充足的账号，会同时提供“额度充足的账号”。要指定账号，请点击该账号所在行的“新建工作”。终端默认账号不会改变。',
          '위쪽의 ‘새 작업’에는 시작할 계정이 함께 보입니다. 그 계정의 한도가 소진됐고 같은 서비스에 남은 계정이 있으면 ‘여유 있는 계정’도 제안합니다. 특정 계정으로 시작하려면 그 계정 행의 ‘새 작업’을 누르세요. 터미널 기본 계정은 바뀌지 않습니다.',
        ),
      ] },
      { title: text('Pick up earlier work', '继续之前的工作', '하던 작업 이어가기'), text: [
        text(
          'Resume in an account’s row opens the work that needs your response, or else its most recent work that is not archived. The conversation of ended work continues at once. If the account has no usage left or needs a sign-in, only the work page opens and shows the reason. Use Running work to choose among several.',
          '账号所在行的“继续”会优先打开需要回应的工作，否则打开最近一项未归档的工作。已结束的工作会直接继续其对话。如果该账号额度已用尽或需要登录，则只打开工作页面并显示原因。多项工作运行时，请在“运行中的工作”中选择。',
          '계정 행의 ‘이어가기’는 응답이 필요한 작업을 먼저 열고, 없으면 보관하지 않은 가장 최근 작업을 엽니다. 종료된 작업은 바로 대화를 이어갑니다. 한도가 소진됐거나 로그인이 필요하면 작업 화면만 열고 이유를 보여 줍니다. 여러 작업이 실행 중이면 ‘실행 중인 작업’에서 고르세요.',
        ),
      ] },
      { title: text('Quick jump and shortcuts', '快速跳转与快捷键', '빠른 이동과 단축키'), text: [
        text(
          'Quick jump (⌘K) finds menus, accounts on this Mac and work that is not archived. Press ↑ or ↓ to choose and Enter to open. On an account that can start work, ⌘Enter prepares new work. Recent projects shows only the folders you used lately.',
          '“快速跳转”(⌘K) 可查找菜单、本机账号和未归档的工作。用 ↑ 或 ↓ 选择，按 Enter 打开。在可开始工作的账号上按 ⌘Enter 可准备新工作。点击“最近项目”则只显示最近使用的目录。',
          '빠른 이동(⌘K)에서 메뉴, 이 기기의 계정, 보관하지 않은 작업을 찾습니다. ↑ 또는 ↓로 고르고 Enter로 엽니다. 작업할 수 있는 계정에서 ⌘Enter를 누르면 새 작업을 준비합니다. ‘최근 프로젝트’를 누르면 최근에 쓴 폴더만 보입니다.',
        ),
        text(
          'Press ⌘1–⌘8 to change pages, ⌘8 or ⌘, for Settings, ⌘N for new work, ⇧⌘R to refresh every account and ⌘F to go to the search field of the page.',
          '按 ⌘1–⌘8 切换页面，按 ⌘8 或 ⌘, 打开设置，按 ⌘N 新建工作，按 ⇧⌘R 刷新全部账号，按 ⌘F 转到当前页面的搜索框。',
          '⌘1–⌘8은 페이지 이동, ⌘8이나 ⌘,는 설정, ⌘N은 새 작업, ⇧⌘R은 전체 계정 새로고침, ⌘F는 지금 페이지의 검색란입니다.',
        ),
      ] },
      { title: text('Refresh the numbers', '刷新数据', '한도 새로고침'), text: [
        text(
          'Refresh checks every account on this Mac, including those a filter hides. Open the result beside it to see the accounts that were skipped or failed. Refresh devices reads the shared status of the other Macs you connected in Settings.',
          '“刷新”会查询本机所有账号，包括被筛选隐藏的账号。点击旁边的结果，可查看被跳过或出错的账号。“刷新设备”会读取在设置中连接的其他 Mac 的共享状态。',
          '‘새로고침’은 필터로 숨긴 계정까지 이 Mac의 모든 계정을 조회합니다. 옆에 나오는 결과를 누르면 건너뛰거나 오류가 난 계정을 볼 수 있습니다. 설정에서 연결한 다른 Mac의 현황은 ‘기기 새로고침’으로 읽습니다.',
        ),
      ] },
      { title: text('When a limit or an account is missing', '额度或账号未显示时', '한도나 계정이 보이지 않을 때'), text: [
        text(
          '“Check needed” means that no limits have arrived yet. “No 5-hour limit” and “Not provided” are normal: the provider did not report that limit. “Refresh needed” and “Reset time passed” mean that the last reading is too old to show as what is left. After a failed or old check, the table shows that reading in gray with its time until the limit resets. Account details show it as well.',
          '“需要查询”表示尚未获取额度。“无 5 小时额度”和“未提供”属于正常情况，表示服务未提供该额度。“需要更新”和“已过重置时间”表示上次的数值已过时，不能当作剩余额度。查询失败或数值过时后，表格会在额度重置前以灰色显示该数值及其时间，账号详情中也可查看。',
          '‘조회 필요’는 아직 받은 한도가 없다는 뜻입니다. ‘5시간 한도 없음’과 ‘미제공’은 서비스가 그 한도를 알려 주지 않았다는 뜻이며 정상입니다. ‘갱신 필요’와 ‘리셋 시각 지남’은 마지막 값이 오래돼 남은 한도로 보여 주지 않는다는 뜻입니다. 조회하지 못했거나 값이 오래되면 표에는 리셋 전까지 그 값을 확인한 시각과 함께 회색으로 표시합니다. 계정 상세에서도 볼 수 있습니다.',
        ),
        text(
          'A failed check does not mean you are signed out. Check the sign-in in account details and choose Refresh usage. If the server could not be reached, check your internet connection first. If an account is not in the table, clear the search and look at Filters and sorting.',
          '查询失败不代表已退出登录。请在账号详情中确认登录状态，再点击“刷新用量”。如果无法连接服务器，请先检查网络连接。表格中找不到账号时，请清空搜索词并检查“筛选与排序”。',
          '조회 실패가 곧 로그아웃은 아닙니다. 계정 상세에서 로그인 상태를 확인하고 ‘사용량 새로고침’을 누르세요. 서버에 연결하지 못했다면 인터넷 연결을 먼저 확인하세요. 표에 계정이 없으면 검색어를 지우고 ‘필터 및 정렬’의 조건을 확인하세요.',
        ),
      ] },
    ],
    aliases: ['home', 'dashboard', '대시보드', '首页', 'internet', 'network', 'offline', '네트워크', '오프라인', '연결 끊김', '网络', '互联网', '离线', '断网', '5시간', '5-hour', '5 小时', '⌘K', '⌘N', '⇧⌘R', '⌘8', '⌘,', 'shortcuts', '단축키', '快捷键', '5시간 잔여 많은 순', '5시간 잔여 적은 순', '주간 잔여 많은 순', '주간 잔여 적은 순', ...actionLabels('빠른 이동', '최근 프로젝트', '필터 및 정렬', '계정 정렬', '새 작업', '새로고침', '기기 새로고침', '계정 사용량 표', '계속할 작업', '실행 중인 작업', '최근 작업 열기', 'CLI 시작 가능', '5시간 한도 많이 남은 순', '5시간 한도 적게 남은 순', '주간 한도 많이 남은 순', '주간 한도 적게 남은 순', '주간 리셋 가까운 순', '적용 중인 조건', '조회 실패', '조회 필요', '5시간 한도 없음', '미제공')] },

  { id: 'accounts', type: 'topic', page: 'accounts', title: text('Accounts', '账号', '계정'),
    summary: text(
      'Keep separate Claude Code and Codex sign-ins, check their limits and choose the default terminal account. Each account keeps its own sign-in and Claude plugins. Settings and conversations are shared by the accounts of one provider on this Mac.',
      '分别保留 Claude Code 和 Codex 的登录，查看额度并选择终端默认账号。每个账号有各自的登录信息和 Claude 插件；本机上同一服务的账号共用设置和对话。',
      'Claude Code와 Codex 계정을 따로 로그인해 두고, 한도와 터미널 기본 계정을 관리합니다. 로그인과 Claude 플러그인은 계정마다 따로 보관하고, 설정과 대화는 이 Mac의 같은 서비스끼리 함께 씁니다.',
    ),
    sections: [
      { title: text('Add an account', '添加账号', '계정 추가하기'), steps: [
        text(
          'Choose Add account, then a provider and a name.',
          '点击“添加账号”，选择服务并命名。',
          '‘계정 추가’를 누르고 서비스와 이름을 정하세요.',
        ),
        text(
          'Choose Sign in in the setup guide or on the account card, and follow the CLI. For an original CLI account, sign in through that CLI and choose Refresh account status.',
          '点击入门引导或账号卡片中的“登录”，并按 CLI 的提示操作。如果添加的是原始 CLI 账号，请在该 CLI 中登录，再点击“重新检查账号状态”。',
          '시작 안내나 계정 카드에서 ‘로그인 연결’을 누르고 CLI의 안내를 따르세요. 원래 CLI 계정을 추가했다면 그 CLI에서 로그인한 뒤 ‘계정 상태 다시 확인’을 누르세요.',
        ),
        text(
          'Check in account details that the right account is signed in.',
          '在账号详情中确认登录的是正确的账号。',
          '계정 상세에서 원하는 계정으로 로그인됐는지 확인하세요.',
        ),
      ], text: [
        text(
          'Until you first start work, Setup guide at the top of the Dashboard or Accounts page opens the guide again.',
          '开始首个工作之前，可点击仪表盘或账号页面顶部的“启动指南”重新打开指南。',
          '첫 작업을 시작하기 전에는 대시보드나 계정 화면 위쪽의 ‘시작 안내’로 닫은 안내를 다시 열 수 있습니다.',
        ),
      ] },
      { title: text('Choose the default terminal account', '选择终端默认账号', '터미널 기본 계정 정하기'), text: [
        text(
          'With terminal integration on, claude and codex in a new terminal run as the default terminal account. CLIs that already run keep their account.',
          '开启终端集成后，在新终端中运行 claude 或 codex 时会使用终端默认账号。已在运行的 CLI 仍使用原来的账号。',
          '터미널 연동을 켜면 새 터미널의 claude와 codex가 터미널 기본 계정으로 실행됩니다. 이미 실행 중인 CLI의 계정은 바뀌지 않습니다.',
        ),
      ] },
      { title: text('Use the account of your original CLI', '使用原始 CLI 的账号', '원래 CLI 계정을 함께 쓸 때'), text: [
        text(
          'When you first start work, its conversations move to ~/.swapdesk/workspaces and links take their place, so the original CLI still finds them.',
          '开始首个工作时，其中的对话会移到 ~/.swapdesk/workspaces，原位置保留链接，原始 CLI 仍可照常使用。',
          '첫 작업을 시작할 때 대화를 ~/.swapdesk/workspaces로 옮기고 원래 자리에는 링크를 둡니다. 원래 CLI에서도 그대로 쓸 수 있습니다.',
        ),
      ] },
      { title: text('Execution permissions', '执行权限', '실행 권한'), text: [
        text(
          'Permissions imported from another account apply to this account only. To share them again, choose Return to shared permissions, review the changes and apply.',
          '从其他账号导入的执行权限仅用于当前账号。如需重新共享，请选择“恢复共享权限”，检查更改后应用。',
          '다른 계정에서 가져온 실행 권한은 이 계정에만 적용됩니다. 다시 함께 쓰려면 ‘공통 권한으로 복귀’를 고르고 변경 내용을 확인한 뒤 적용하세요.',
        ),
      ] },
      { title: text('Remove an account', '移除账号', '계정 제거하기'), text: [
        text(
          'Remove from list in account details first shows how many records will go. Confirming deletes this account’s work records including archived ones, its sign-in and switch records, reset credit notes, alerts and schedule from the app. The account folder, conversation files, activity and usage records stay.',
          '在账号详情中点击“从列表移除”，会先显示将被删除的记录数量。确认后，应用会删除该账号的工作记录（含已归档工作）、登录及切换记录、重置券备注、通知和计划。账号目录、对话文件、活动记录和用量记录会保留。',
          '계정 상세에서 ‘목록에서 제거’를 누르면 함께 지워질 기록의 수가 먼저 나옵니다. 확정하면 이 계정의 작업(보관 포함), 로그인 및 전환 기록, 리셋권 메모, 알림, 자동 개시 설정이 앱에서 사라집니다. 계정 폴더와 대화 파일, 활동 기록과 사용량 기록은 남습니다.',
        ),
        text(
          'To use that folder again, select it under Account folder in Add account and check the account shown there before you add it. With Create a new folder, the same name gets a number and needs a new sign-in.',
          '要再次使用该目录，请在“添加账号”的“账号目录”中选择它，并在添加前确认显示的登录账号。如果选择“新建目录”，同名目录会附加编号，并需要重新登录。',
          '그 폴더를 다시 쓰려면 계정 추가의 ‘계정 폴더’에서 고르고, 표시된 로그인 계정을 확인한 뒤 추가하세요. ‘새 폴더 만들기’를 고르면 같은 이름의 폴더에는 번호가 붙고 새로 로그인해야 합니다.',
        ),
      ] },
      { title: text('Sign out', '退出登录', '로그아웃'), text: [
        text(
          'SwapDesk has no sign-out. To stop using an account in the app, choose Remove from list in its details. Its sign-in stays in the account folder.',
          'SwapDesk 没有退出登录功能。如果不再使用某个账号，请在账号详情中点击“从列表移除”。登录信息会保留在账号目录中。',
          'SwapDesk에는 로그아웃 기능이 없습니다. 앱에서 더 쓰지 않을 계정은 계정 상세의 ‘목록에서 제거’로 빼세요. 로그인 정보는 계정 폴더에 남습니다.',
        ),
      ] },
      { title: text('When a sign-in or limit does not work', '登录或额度异常时', '로그인이나 한도에 문제가 있을 때'), text: [
        text(
          'If a card asks you to sign in, choose Sign in on it. The sign-in of your browser and that of the CLI can differ. If the account folder moved, use Reconnect account folder.',
          '账号卡片提示登录时，请点击其中的“登录”。浏览器与 CLI 的登录可能不同。如果账号目录已移动，请使用“重新连接账号目录”。',
          '계정 카드에 로그인 안내가 보이면 ‘로그인 연결’을 누르세요. 브라우저의 로그인과 CLI의 로그인은 서로 다를 수 있습니다. 계정 폴더를 옮겼다면 ‘계정 폴더 다시 연결’을 쓰세요.',
        ),
        text(
          'Claude limits come from Claude Code 2.1.273 or later on this Mac. If Refresh usage in account details shows none, update Claude Code or sign in to that account again.',
          'Claude 额度由本机的 Claude Code（2.1.273 或更高版本）提供。如果在账号详情中点击“刷新用量”后仍无额度，请更新 Claude Code 或重新登录该账号。',
          'Claude 한도는 이 Mac의 Claude Code(2.1.273 이상)가 알려 줍니다. 계정 상세에서 ‘사용량 새로고침’을 눌러도 한도가 나오지 않으면 Claude Code를 업데이트하거나 그 계정으로 다시 로그인하세요.',
        ),
      ] },
    ],
    aliases: ['로그인이 안 돼요', '로그인이 안돼요', '로그인 안 됨', '로그인 실패', "can't sign in", "can't log in", 'login failed', '无法登录', '登录失败', '登不上', 'log out', 'logout', 'sign out', '退出登录', '登出', 'account', 'login', 'profile', '계정', '로그인', '账号', '登录', 'sign-in required', 'sign in required', 'signed out', 'logged out', '로그인이 필요합니다', '로그인 필요', '로그아웃', '로그인이 풀림', '需要登录', '已退出登录', '로그인 폴더 다시 연결', 'Reconnect sign-in folder', '重新连接登录目录', ...actionLabels('계정 상태 다시 확인', '로그인 연결', '계정 폴더 다시 연결', '다른 계정의 실행 권한 가져오기', '공통 권한으로 복귀', '목록에서 제거', '첫 계정 설정', '첫 계정 추가하기', '표시 이름', '시작 안내')] },

  { id: 'sessions', type: 'topic', page: 'sessions', title: text('Work sessions and continuing a conversation', '工作会话与继续对话', '작업 세션과 같은 대화 이어가기'),
    summary: text(
      'Open a project in a terminal inside the app and continue the same conversation on another account of the same provider on this Mac.',
      '在应用内的终端中打开项目，并可在本机同一服务的其他账号上继续同一对话。',
      '프로젝트를 앱의 터미널에서 열고, 같은 대화를 이 Mac의 같은 서비스 다른 계정에서 이어갑니다.',
    ),
    sections: [
      { title: text('Start new work', '开始新工作', '새 작업 시작하기'), steps: [
        text(
          'Choose New work and an account. With several accounts, Compare accounts finds them by name, email, provider or account folder and shows what each has left.',
          '点击“新建工作”并选择账号。账号较多时，可在“比较账号”中按名称、邮箱、服务或账号目录搜索，并查看各账号的剩余额度。',
          '‘새 작업’을 누르고 계정을 고르세요. 계정이 여럿이면 ‘계정 비교’에서 이름·이메일·서비스·계정 폴더로 찾고 남은 한도를 볼 수 있습니다.',
        ),
        text(
          'Check the project folder. The first of your recent projects is filled in. If there is none, choose a folder. If two projects share a name, check the path.',
          '确认项目目录。默认填入“最近项目”中的第一个目录；列表为空时请自行选择。遇到同名项目时，请核对上级目录。',
          '프로젝트 폴더를 확인하세요. 최근 프로젝트의 첫 폴더가 채워져 있고, 목록이 비어 있으면 직접 고릅니다. 이름이 같은 프로젝트는 상위 경로를 확인하세요.',
        ),
        text(
          'Choose Start work. After “Close dialog only” it still starts, so look in Work sessions before you try again.',
          '点击“开始工作”。即使点击“仅关闭窗口”，工作仍会继续启动，重试前请先查看“工作会话”。',
          '‘작업 시작’을 누르세요. ‘창만 닫기’를 눌러도 시작은 계속되니, 다시 시도하기 전에 작업 세션을 확인하세요.',
        ),
      ], text: [
        text(
          'Most remaining sorts accounts by the main limit with the least left, using only the limits that each provider reports. Plans differ in size, so check the plan too. If a main limit has 20% or less left, a link can lead to accounts of the same provider with more.',
          '“剩余额度从高到低”按各账号已提供的主要额度中最低的剩余比例排序。不同套餐的总量不同，请一并确认套餐。当主要额度剩余不超过 20% 时，可能会显示链接，供比较同一服务中额度更多的账号。',
          '‘남은 한도 많은 순’은 계정마다 제공된 기본 한도 중 가장 적게 남은 비율로 정렬합니다. 요금제마다 총량이 다르니 요금제도 확인하세요. 기본 한도가 20% 이하로 남으면 같은 서비스에서 더 남은 계정을 보는 링크가 나올 수 있습니다.',
        ),
      ] },
      { title: text('Set an account for a folder', '为目录指定账号', '폴더마다 계정 정해 두기'), text: [
        text(
          'Under the project folder, “Use selected account by default in this folder” makes new work there and in its subfolders open with that account. Under Recent projects, Remove from list removes only the shortcut. The folder and the work history stay.',
          '点击项目目录下方的“将所选账号设为此目录的默认账号”后，在该目录及其子目录中新建工作时会先选中此账号。在“最近项目”中点击“从列表移除”只会移除快捷方式，目录和工作记录都会保留。',
          '프로젝트 폴더 아래의 ‘선택한 계정을 이 폴더의 기본으로 지정’을 누르면 그 폴더와 하위 폴더의 새 작업에서 이 계정이 먼저 선택됩니다. 최근 프로젝트의 ‘목록에서 제거’는 바로가기만 지우며 폴더와 작업 기록은 남습니다.',
        ),
      ] },
      { title: text('Use the terminal and the work list', '使用终端和工作列表', '터미널과 작업 목록 쓰기'), text: [
        text(
          'Go to terminal puts the keyboard in the terminal, and ⇧⌘K leads back to the page heading. ⌘F finds text in the output. Larger view (⇧⌘↩) hides the menu and the work list until you choose Normal size. A web address opens in your browser. A sign-in address is only copied, so paste it in the browser of that account.',
          '点击“转到终端”即可输入，按 ⇧⌘K 返回页面标题。按 ⌘F 可查找输出中的文字。点击“放大显示”(⇧⌘↩) 可隐藏菜单和工作列表，点击“恢复原大小”可重新显示。点击网址会在浏览器中打开；登录地址只会复制，请粘贴到该账号的浏览器中。',
          '‘터미널로 이동’을 누르면 바로 입력할 수 있고, ⇧⌘K를 누르면 작업 세션 제목으로 돌아갑니다. ⌘F는 출력에서 글자를 찾습니다. ‘크게 보기’(⇧⌘↩)를 누르면 메뉴와 작업 목록을 숨기고, ‘원래 크기로’를 누르면 다시 표시합니다. 웹 주소를 누르면 브라우저에서 엽니다. 로그인 주소는 복사만 하니 그 계정의 브라우저에 붙여넣으세요.',
        ),
        text(
          'In the work list, press ↑, ↓, Home or End to move and Enter to select. Resume continues the conversation of work that ended.',
          '在工作列表中按 ↑、↓、Home 或 End 移动，按 Enter 选择。点击“继续”可接着进行已结束工作的对话。',
          '작업 목록에서는 ↑, ↓, Home, End로 이동하고 Enter로 고릅니다. ‘이어가기’를 누르면 종료된 작업의 대화가 계속됩니다.',
        ),
      ] },
      { title: text('Continue on another account', '在其他账号上继续', '다른 계정에서 이어가기'), steps: [
        text(
          'Select the work and choose Switch to another account. To gather running work instead, choose Bring work here on the card of the account that receives it. You do not need to resume ended work before you switch it.',
          '选择工作并点击“切换到其他账号”。要集中其他账号正在运行的工作，请在目标账号卡片上点击“移入工作”。已结束的工作无需先继续，即可切换。',
          '작업을 고르고 ‘다른 계정으로 전환’을 누르세요. 다른 계정에서 실행 중인 작업을 모으려면 받을 계정 카드에서 ‘작업 가져오기’를 누르세요. 종료된 작업은 이어가지 않은 상태에서도 옮길 수 있습니다.',
        ),
        text(
          'Clear or send unsent input and wait until the reply and its tools finish.',
          '处理未发送的输入，并等待回复和工具执行结束。',
          '보내지 않은 입력을 정리하고 응답과 도구 실행이 끝나기를 기다리세요.',
        ),
        text(
          'Review the switch and confirm it.',
          '核对切换内容并执行。',
          '전환 내용을 확인하고 실행하세요.',
        ),
      ], text: [
        text(
          'Only the selected work restarts, with the same conversation and project and the settings of the new account. The default terminal account stays the same, and earlier usage stays with the original account. Work cannot move to another provider or another Mac.',
          '只有选中的工作会以目标账号及其设置重新启动，并保留原对话和项目。终端默认账号不变，先前用量仍归原账号。不支持跨服务或跨 Mac 切换。',
          '선택한 작업만 대화와 프로젝트를 유지한 채 받는 계정의 설정으로 다시 시작합니다. 터미널 기본 계정은 바뀌지 않고 이전 사용량은 원래 계정에 남습니다. 다른 서비스나 다른 Mac으로는 옮길 수 없습니다.',
        ),
        text(
          'If a switch stopped early, open Work switch history. Choose “Retry switch to destination account” or restore the original account.',
          '若切换提前中断，请打开“工作切换记录”，选择“重新尝试切换到目标账号”或恢复原账号。',
          '전환이 중단됐다면 ‘작업 전환 기록’에서 ‘새 계정으로 전환 재시도’를 누르거나 기존 계정으로 복구하세요.',
        ),
      ] },
      { title: text('Continue an earlier conversation', '继续以前的对话', '이전 대화 이어가기'), text: [
        text(
          '“Open an earlier conversation” in New work or Quick jump finds conversations from before you used the app and work you removed from the list. Search by first request, folder, provider or date, choose the account and then Continue as new work. Another account receives the full conversation history so far.',
          '在“新建工作”或“快速跳转”中点击“打开以前的对话”，可查找使用本应用之前的对话和已从列表移除的工作。按第一个提问、目录、服务或日期查找，选择账号后点击“作为新工作继续”。用其他账号打开时，到目前为止的完整对话记录会发送给该账号。',
          '앱을 쓰기 전의 대화나 목록에서 제거한 작업은 새 작업이나 빠른 이동의 ‘이전 대화 열기’에서 찾습니다. 첫 질문·폴더·서비스·날짜로 찾아 계정을 고르고 ‘새 작업으로 이어가기’를 누르세요. 다른 계정으로 열면 그때까지의 대화 기록 전체가 그 계정에 전달됩니다.',
        ),
        text(
          'A Codex conversation started outside the app can’t be opened as work. Choose “Copy conversation resume command” and paste it in an external terminal. Resume and account switching do not follow a conversation that you open with /resume in the app.',
          '在应用外开始的 Codex 对话无法作为工作打开。请点击“复制继续对话命令”，并粘贴到外部终端。在应用中用 /resume 打开的对话，不支持“继续”和账号切换。',
          '앱 밖에서 시작한 Codex 대화는 작업으로 열 수 없습니다. ‘대화 이어가기 명령 복사’를 눌러 외부 터미널에 붙여넣으세요. 앱의 터미널에서 /resume으로 연 대화에는 ‘이어가기’와 계정 전환이 연결되지 않습니다.',
        ),
      ] },
      { title: text('Archive and clean up', '归档与清理', '보관과 정리'), text: [
        text(
          'Unarchive brings archived work back, and Show selected work reveals work that a filter hides. “Clean ended archived work” in Archive removes the app records that match your search and keeps the conversation files on this Mac. If it stops early, check the remaining count and try again.',
          '点击“取消归档”可恢复已归档的工作；所选工作被筛选隐藏时，点击“显示所选工作”。“归档”中的“清理已结束的归档工作”只会移除符合搜索条件的应用记录，这台 Mac 上的对话文件会保留。如果中途停止，请核对剩余数量后重试。',
          '보관한 작업은 ‘보관 해제’를 누르면 돌아옵니다. 필터에 가려진 작업은 ‘선택한 작업 보기’를 누르세요. 보관함의 ‘종료된 보관 작업 정리’는 검색 조건에 맞는 앱 기록만 지우고 이 Mac의 대화 파일은 남깁니다. 중간에 멈췄다면 남은 건수를 확인하고 다시 시도하세요.',
        ),
      ] },
      { title: text('When work does not open', '工作无法打开时', '작업이 열리지 않을 때'), text: [
        text(
          'If the app quit unexpectedly or an external disk was disconnected, open the app or connect the disk, then choose Resume. If you moved or renamed the project folder, choose Resume or Switch to another account and then Choose new location. The same conversation continues there.',
          '应用意外退出或外置磁盘断开后，请重新打开应用或接好磁盘，再点击“继续”。如果移动或重命名了项目目录，请点击“继续”或“切换到其他账号”，再点击“选择新位置”，即可在新目录中继续同一对话。',
          '앱이 꺼졌거나 외장 디스크가 빠졌다면 앱을 다시 열거나 디스크를 연결한 뒤 ‘이어가기’를 누르세요. 프로젝트 폴더를 옮기거나 이름을 바꿨다면 ‘이어가기’나 ‘다른 계정으로 전환’을 누른 뒤 ‘새 위치 고르기’로 새 폴더를 고르세요. 같은 대화가 이어집니다.',
        ),
        text(
          'If work ended with an error, Start new work beside it prepares a new conversation with the same account and folder. If it asks for a sign-in, check that account.',
          '工作因错误结束时，点击错误提示中的“开始新工作”，会沿用该账号和目录准备一段新对话。如果提示登录，请检查该账号。',
          '종료된 작업의 오류 안내에서 ‘새 작업 시작’을 누르면 같은 계정과 폴더로 새 대화를 준비합니다. 로그인 안내가 있으면 그 계정을 확인하세요.',
        ),
        text(
          'If the conversation is open in another terminal, end that terminal first. If the histories differ, choose “Review conflicts in …” next to the error and pick the one to continue. The other one is kept.',
          '如果对话已在另一个终端中打开，请先结束该终端。如果历史记录已分叉，请点击错误旁的“检查账号 … 的冲突”，选择要继续的记录。未选择的记录也会保留。',
          '이전 대화가 다른 터미널에서 열려 있으면 그 터미널을 먼저 종료하세요. 대화 기록이 갈라졌다면 오류 옆의 ‘… 계정의 충돌 확인’을 누르고 이어갈 기록을 고르세요. 고르지 않은 기록도 보관합니다.',
        ),
      ] },
    ],
    aliases: ['계정 바꾸기', '계정 변경', 'change account', '更换账号', '换账号', '한도가 다 찼어요', '한도 초과', '한도를 다 썼어요', 'limit reached', 'hit the limit', 'out of usage', '额度用完了', '额度用完', '达到限额', '이어하기', '이어서 하기', 'continue where I left off', '接着做', '继续之前的对话', 'new session', '새 세션', '新会话', '⌘F', '⇧⌘↩', 'find in output', 'open link', '출력 검색', '링크 열기', '在输出中查找', '打开链接', 'resume', '/resume', 'switch', 'conversation', 'earlier conversation', 'old conversation', '이어가기', '계정 전환', '대화', '예전 대화', '이전 대화', '기존 대화', '恢复', '切换', '以前的对话', '历史对话', 'crash', 'external drive', 'diverged', 'different history', '앱이 꺼짐', '비정상 종료', '강제 종료', '대화가 갈라짐', '외장 하드', '崩溃', '闪退', '移动硬盘', '对话分叉', '재접속', 'reconnect', '重新连接', '다른 계정 잔여율 비교', '잔여율 높은 순', 'Compare remaining percentages', 'Most quota remaining', '剩余比例优先', ...actionLabels('크게 보기', '이전 대화 열기', '새 작업으로 이어가기', '대화 이어가기 명령 복사', '새 작업', '새 작업 시작', '계정 비교', '다른 계정의 남은 한도 비교', '최근 프로젝트', '보관 해제', '다른 계정으로 전환', '작업 가져오기', '작업 전환 기록', '새 계정으로 전환 재시도', '종료된 보관 작업 정리', '프로젝트 폴더', '폴더 기본 계정', '선택한 계정을 이 폴더의 기본으로 지정', '목록에서 제거', '작업 시작', '창만 닫기', '전환 가능', '프로젝트 선택하고 작업 시작')] },

  { id: 'usage', type: 'topic', page: 'usage', title: text('Usage, costs and charts', '用量、费用与图表', '사용량·비용과 차트'),
    summary: text(
      'See recorded tokens and what they would cost at API rates, in USD, by date, account, project, model and device.',
      '按日期、账号、项目、模型和设备，查看已记录的令牌及其按 API 单价折算的美元费用。',
      '날짜·계정·프로젝트·모델·기기별로 기록된 토큰과 API 환산 비용(USD)을 봅니다.',
    ),
    sections: [
      { title: text('Read a period', '查看某个时段', '기간별 사용량 보기'), text: [
        text(
          'Choose a period and filters, then Collect now to add the newest records. Last 7 days means seven calendar days on this Mac, today included. Switch between Cost and Tokens, and select a date in the chart to read its value. The buttons in the comparison narrow the whole report. The checkboxes for the trend only change which lines are shown.',
          '选择时段和筛选条件，再点击“立即收集”加入最新记录。“最近 7 天”是按本机日期计算的 7 天，包含今天。可切换“费用”和“令牌”，并在图表中选择日期查看数值。点击比较项按钮会筛选整个报告；趋势复选框只改变显示的曲线。',
          '기간과 조건을 고르고 ‘지금 수집’을 눌러 최신 기록을 반영하세요. ‘최근 7일’은 이 Mac의 날짜로 오늘을 포함한 7일입니다. ‘비용’과 ‘토큰’을 바꿔 보고, 차트에서 날짜를 고르면 그날의 값이 나옵니다. 비교 항목의 버튼을 누르면 보고서 전체가 그 항목으로 좁혀집니다. 추이의 체크박스는 보이는 선만 바꿉니다.',
        ),
      ] },
      { title: text('Save as CSV', '保存为 CSV', 'CSV로 저장하기'), text: [
        text(
          'Save CSV writes the records of the period and filters you see now, so check them first.',
          '“保存 CSV”会导出当前时段和筛选条件下的记录，保存前请先核对。',
          '‘CSV 저장’은 지금 보고 있는 기간과 조건의 기록을 저장합니다. 누르기 전에 적용된 조건을 확인하세요.',
        ),
      ] },
      { title: text('Include other Macs', '包含其他 Mac', '다른 Mac의 기록 함께 보기'), text: [
        text(
          'Turn on Include connected devices and check the collection status. The total and the CSV can then include records collected earlier from a connected Mac that is offline now.',
          '勾选“包含已连接设备记录”并检查收集状态。之后，即使已连接的 Mac 当前离线，总计和 CSV 也可能包含此前收集的记录。',
          '‘연결한 기기의 기록 포함’을 켜고 수집 상태를 확인하세요. 연결한 Mac이 지금 꺼져 있어도 이전에 수집한 기록이 합계와 CSV에 들어갈 수 있습니다.',
        ),
      ] },
      { title: text('What the cost means', '费用的含义', '비용의 뜻'), text: [
        text(
          'The API-equivalent cost is what these tokens would cost at API rates. It is not your subscription bill. “At least” before an amount means that records with an unknown price were left out.',
          'API 等价费用是按 API 单价计算这些令牌的金额，并非订阅账单。金额前的“至少”表示未计入单价未知的记录。',
          'API 환산 비용은 토큰에 API 단가를 곱한 값이며 구독 청구액이 아닙니다. 금액 앞의 ‘최소’는 단가를 모르는 기록을 빼고 더했다는 뜻입니다.',
        ),
        text(
          'To use your own rates, open Adjust custom rates, enter them and choose Save custom rates. This makes a new price version. Older price versions shows the earlier rates.',
          '要使用自己的单价，请打开“调整自定义单价”，填写后点击“保存自定义单价”，系统会生成新的价格版本。以前的单价可在“较早的价格版本”中查看。',
          '단가를 직접 정하려면 ‘사용자 단가 조정’에서 값을 넣고 ‘사용자 단가 저장’을 누르세요. 새 가격 버전이 만들어지고, 예전 단가는 ‘이전 가격 버전’에서 볼 수 있습니다.',
        ),
      ] },
      { title: text('When a value is unknown or empty', '数值未知或为空时', '값이 비었거나 미확인일 때'), text: [
        text(
          'A price, account or model that is not known is shown as unknown, not as zero. If the cost is unknown, check the model and its price or read Tokens instead. An empty period may simply have no records.',
          '单价、账号或模型未知时会显示为未知，而不是零。费用未知时，请查看模型及其单价，或改看“令牌”。空白时段可能只是没有记录。',
          '단가나 계정, 모델을 모르면 0이 아니라 미확인으로 표시합니다. 금액이 미확인이면 모델과 단가를 확인하거나 ‘토큰’으로 바꿔 보세요. 빈 기간에는 기록이 없을 수 있습니다.',
        ),
        text(
          'A filter that is no longer in the list still applies. Choose Clear unavailable filters to remove it.',
          '列表中已不存在的筛选条件仍然有效，可点击“仅清除已不存在的条件”将其移除。',
          '목록에서 사라진 조건도 계속 적용됩니다. 필요하면 ‘목록에 없는 조건만 해제’를 누르세요.',
        ),
      ] },
    ],
    aliases: ['analytics', 'cost', 'ledger', '원장', 'CSV', 'token', 'cache', '차트', '비용', '用量', '费用', '图表', ...actionLabels('사용량·비용', 'CSV 저장', '목록에 없는 조건만 해제', '연결한 기기의 기록 포함')] },

  { id: 'automation', type: 'topic', page: 'automation', title: text('Automatic starts', '自动启动', '자동 개시'),
    summary: text(
      'Sends a short message right after a limit resets, so the next period starts at once and the reset after it does not come later. Every message uses your subscription limits.',
      '在额度重置后立即发送一条简短消息，让下一个周期马上开始，避免之后的重置推迟。每次发送都会消耗订阅用量。',
      '한도가 리셋된 직후 짧은 메시지를 보내 다음 사용 구간을 바로 시작합니다. 그래서 그다음 리셋이 늦어지지 않습니다. 보낼 때마다 구독 사용량을 씁니다.',
    ),
    sections: [
      { title: text('Turn on a schedule', '开启计划', '예약 켜기'), text: [
        text(
          'Find the account, check its usage, reset time and model, and turn the schedule on. The first time, SwapDesk asks you to confirm that it uses your limits. It follows the reset time the provider reports: the 5-hour limit for Claude and the weekly limit for Codex.',
          '找到账号，核对用量、重置时间和模型后开启计划。首次开启时，需要确认会消耗订阅用量。计划依据服务返回的重置时间：Claude 为 5 小时额度，Codex 为每周额度。',
          '계정을 찾아 사용량·리셋 시각·모델을 확인하고 예약을 켜세요. 처음 켤 때는 구독 사용량을 쓴다는 확인을 한 번 받습니다. 서비스가 알려 준 리셋 시각을 따르며, Claude는 5시간 한도, Codex는 주간 한도가 기준입니다.',
        ),
        text(
          'Keep SwapDesk running in its window or the menu bar, and keep the Mac awake.',
          '请保持 SwapDesk 在窗口或菜单栏中运行，并让 Mac 保持唤醒。',
          '창이나 메뉴 막대에서 앱이 실행 중이고 Mac이 깨어 있어야 합니다.',
        ),
      ] },
      { title: text('See what comes next', '查看接下来的计划', '다음 예약 보기'), text: [
        text(
          '“Next run” is when SwapDesk checks the usage. If your own work has already started the new period, it can skip the message. Scheduled lists the coming checks by time.',
          '“下次运行”是检查用量的时间。如果日常工作已开始新的周期，应用可能跳过发送。“已计划”按时间顺序列出即将进行的检查。',
          '‘다음 실행’은 사용량을 확인할 시각입니다. 평소 작업으로 새 구간이 이미 시작됐으면 메시지를 건너뛸 수 있습니다. ‘예약됨’에는 예정된 확인이 시각순으로 나옵니다.',
        ),
        text(
          'The dashboard of this Mac shows up to three coming checks under Automatic start schedule. Next scheduled check opens the details of the account that is due first, even if a filter hides it. That sends no message.',
          '本机仪表盘的“自动启动计划”最多显示接下来的三次检查。“下次计划检查”会打开最先到期的账号详情，即使该账号已被筛选隐藏。打开详情不会发送消息。',
          '이 기기 대시보드의 ‘자동 개시 일정’에는 가까운 예약이 최대 3개 보입니다. ‘다음 예약 확인’을 누르면 필터로 숨긴 계정이라도 가장 이른 계정의 상세가 열립니다. 이때 메시지는 보내지 않습니다.',
        ),
      ] },
      { title: text('Start once now', '立即启动一次', '지금 한 번 개시하기'), text: [
        text(
          'Start once now in account details checks the usage and then sends one message with the saved model. It can send and use your limits even if the new period has already started. Look at Activity afterward.',
          '账号详情中的“立即启动一次”会先检查用量，再用已保存的模型发送一条消息。即使新周期已经开始，仍可能发送并消耗用量。运行后请查看活动记录。',
          '계정 상세의 ‘지금 한 번 개시’는 사용량을 확인한 뒤 저장된 모델로 메시지 한 건을 보냅니다. 새 구간이 이미 시작됐어도 메시지를 보내 사용량을 쓸 수 있습니다. 실행한 뒤 활동 기록을 확인하세요.',
        ),
      ] },
      { title: text('When a start needs checking', '启动结果需要确认时', '확인이 필요할 때'), text: [
        text(
          'Needs checking lists the accounts that wait, are paused, failed or have an unclear result. An account that will try again can be in both lists.',
          '“待确认”列出等待、暂停、出错或结果不确定的账号。等待重试的账号可能同时出现在两个列表中。',
          '‘확인 필요’에는 대기·일시 정지·오류·결과 미확인 계정이 모입니다. 다시 시도할 계정은 두 목록에 모두 보일 수 있습니다.',
        ),
        text(
          '“Result needs checking” means that the schedule stopped so that the same message is not sent twice. Check the usage to see whether a new window started, then turn it on again. A start message leaves no conversation to look at. If you confirm a manual retry, another message can be sent.',
          '“需要确认结果”表示计划已停止，以防重复发送。请先在用量中确认新周期是否已经开始，再重新开启。启动消息不会留下可查看的对话。确认手动重试可能会再发送一条消息。',
          '‘결과 확인 필요’는 같은 메시지를 두 번 보내지 않으려고 예약을 멈췄다는 뜻입니다. 사용량에서 새 구간이 시작됐는지 확인한 뒤 다시 켜세요. 개시 메시지는 확인할 대화를 남기지 않습니다. 수동 재실행을 확인하면 메시지가 한 번 더 전송될 수 있습니다.',
        ),
        text(
          'A start is not possible while the provider gives no reset time or restricts the account. For Claude accounts, the official Claude Code checks the limits before and after each message.',
          '服务未提供重置时间或限制该账号时，可能无法启动。对于 Claude 账号，每次发送消息前后都会通过官方 Claude Code 查询额度。',
          '리셋 시각을 받지 못했거나 서비스가 계정을 제한하면 실행하지 못할 수 있습니다. Claude 계정은 메시지를 보내기 전과 후에 공식 Claude Code로 한도를 확인합니다.',
        ),
      ] },
    ],
    aliases: ['schedule', 'automation', '자동', '예약', '计划', '自动', ...actionLabels('지금 한 번 개시', '일시 정지', '자동 개시 일정', '다음 예약 확인', '예약됨', '확인 필요', '다음 실행', '자동 개시 켜기', '자동 개시 끄기', '리셋 후 자동 개시 켜기')] },

  { id: 'resets', type: 'topic', page: 'resets', title: text('Reset credits', '重置券', '리셋권'),
    summary: text(
      'Use Codex reset credits and keep notes of the credits you received from either provider.',
      '使用 Codex 重置券，并为两种服务收到的重置券添加备注。',
      'Codex 리셋권을 쓰고, 두 서비스에서 받은 리셋권을 메모로 적어 둡니다.',
    ),
    sections: [
      { title: text('Read the totals', '查看总数', '수량 보기'), text: [
        text(
          'A reset credit resets your usage limit before its reset time. “Available credits” counts the Codex credits the server confirmed. Accounts whose last request has no clear result are under “Result needs checking”, and accounts whose credits could not be read are under “Count needs checking”. Notes are your own records: they change neither the number of credits nor a limit.',
          '重置券可在重置时间之前提前重置使用额度。“可用的重置券”是服务器已核实的 Codex 重置券数量。上次请求结果不明的账号归入“需要确认结果”，未能查询到数量的账号归入“数量待确认”。备注是您自行填写的记录，不会改变重置券数量或额度。',
          '리셋권은 사용 한도를 리셋 시각보다 먼저 리셋하는 이용권입니다. ‘쓸 수 있는 리셋권’은 서버에서 확인한 Codex 리셋권 수입니다. 사용 결과가 미확정인 계정은 ‘결과 확인 필요’에, 수량을 조회하지 못한 계정은 ‘수량 확인 필요’에 나옵니다. 메모는 직접 적는 기록이라 리셋권 수나 한도를 바꾸지 않습니다.',
        ),
        text(
          'Expires in 24h shows the credits and unused notes that expire in the next 24 hours. Used and expired ones are under All. Searching does not change the numbers on the buttons.',
          '“24 小时内到期”显示未来 24 小时内到期的重置券和未使用的备注。已使用和已过期的可在“全部”中查看。搜索不会改变按钮上的数字。',
          '‘24시간 내 만료’를 누르면 24시간 안에 만료되는 리셋권과 미사용 메모가 보입니다. 사용했거나 만료된 것은 ‘전체’에서 볼 수 있습니다. 검색해도 버튼의 숫자는 그대로입니다.',
        ),
      ] },
      { title: text('Use a Codex credit', '使用 Codex 重置券', 'Codex 리셋권 쓰기'), text: [
        text(
          'Choose Redeem credit and check the account, the limits left and the expiry. A used credit cannot be returned. SwapDesk then checks how many credits are left. If the use is confirmed but that number is not, wait until the time shown and choose Refresh usage.',
          '点击“使用重置券”，核对账号、剩余额度和到期时间。使用后无法撤销。随后应用会重新查询剩余的重置券数量。如果已确认使用但数量未确认，请在等待时间结束后点击“刷新用量”。',
          '‘리셋권 사용’을 누르고 계정과 남은 한도, 만료일을 확인하세요. 쓴 리셋권은 되돌릴 수 없습니다. 쓰고 나면 남은 리셋권 수를 다시 조회합니다. 사용은 확정됐는데 그 수가 미확인이면 재조회 시각이 지난 뒤 ‘사용량 새로고침’을 누르세요.',
        ),
      ] },
      { title: text('Keep notes', '添加备注', '메모로 적어 두기'), text: [
        text(
          'Choose Add reset credit note, then an account, a name and, if you like, an expiry time. For a credit you use on the provider’s official page, choose Open official page, use it there and then choose Mark as used.',
          '点击“添加重置券备注”，选择账号并填写名称和可选的到期时间。如果重置券需在服务页面使用，请点击“打开官方页面”，使用后再点击“标记为已使用”。',
          '‘리셋권 메모 추가’에서 계정과 이름을 넣고, 필요하면 만료 시각도 적으세요. 서비스의 공식 화면에서 쓰는 리셋권은 ‘공식 화면 열기’에서 실제로 쓴 뒤 ‘사용 완료 표시’를 누르세요.',
        ),
      ] },
      { title: text('When the result is not clear', '使用结果不明时', '사용 결과가 미확정일 때'), steps: [
        text(
          'Open the request with “Review pending resets” on the dashboard of this Mac or in account details.',
          '在本机仪表盘点击“查看待确认的重置结果”，或在账号详情中点击“查看待确认的重置券”，打开该请求。',
          '이 기기 대시보드의 ‘리셋 결과 …건 확인’이나 계정 상세의 ‘확인할 리셋권 보기’로 요청을 여세요.',
        ),
        text(
          'Choose Check account only. It refreshes the sign-in and usage, spends no credit and leaves the request open.',
          '点击“仅查询账号”。它只会刷新登录状态和用量，不会扣除重置券，原请求仍待确认。',
          '‘계정만 조회’를 누르세요. 로그인 상태와 사용량만 확인하며 리셋권은 차감되지 않고 요청도 그대로 남습니다.',
        ),
        text(
          'If the account does not match, check its account folder. Sign in to the original Codex account and workspace with a CLI that reports the saved ID, and check again.',
          '如果账号不符，请核对此账号的账号目录，使用能返回已保存 ID 的 CLI 登录原 Codex 账号和工作区，再次查询。',
          '계정이 맞지 않으면 이 계정의 계정 폴더를 확인하세요. 기존 ID를 알려 주는 CLI에서 원래 Codex 계정과 작업 공간으로 로그인한 뒤 다시 조회하세요.',
        ),
        text(
          'Once the account is verified, choose Check previous request and then Resend same request. It uses the original key. If the first request never reached the server, a credit can be spent now.',
          '确认归属后，点击“确认上次请求”，再选“重新发送同一请求”，即可使用原请求标识重试。如果首次请求未到达服务器，本次可能会扣除重置券。',
          '계정이 확인되면 ‘이전 요청 확인’에서 ‘같은 요청 다시 보내기’를 누르세요. 원래 요청 키로 다시 보냅니다. 첫 요청이 서버에 도착하지 않았다면 이번에 리셋권이 차감될 수 있습니다.',
        ),
      ], text: [
        text(
          'Until the result is clear, this account cannot use another credit or be removed, and SwapDesk cannot be disconnected fully. Asking the provider about it does not clear the request. If the account cannot be verified, keep the app data and the folder.',
          '在确认结果之前，该账号无法再次使用重置券或被移除，也无法完全断开 SwapDesk。向服务核实使用记录不会解除待确认状态。如果仍无法确认归属，请保留应用数据和目录。',
          '결과를 확인하기 전에는 이 계정에서 새 리셋권을 쓰거나, 계정을 제거하거나, 앱을 완전히 분리할 수 없습니다. 서비스에 사용 내역을 문의해도 이 상태는 풀리지 않습니다. 소속을 확인할 수 없다면 앱 데이터와 폴더를 보존하세요.',
        ),
      ] },
    ],
    aliases: ['reset', 'credit', 'redemption', '리셋', '쿠폰', '重置', '券', ...actionLabels('24시간 내 만료', '이전 요청 확인', '계정만 조회', '결과 확인 필요', '리셋권 사용', '사용량 새로고침', '확인할 리셋권 보기', '같은 요청 다시 보내기', '서버 리셋권', '리셋권 메모', '쓸 수 있는 리셋권', '미사용 메모', '원래 계정과 작업 공간을 확인하세요.', '수량 확인 필요', '결과 미확인')] },

  { id: 'activity', type: 'topic', page: 'activity', title: text('Activity', '活动记录', '활동 기록'),
    summary: text(
      'See accounts added or removed, sign-ins, automatic starts, reset credits used and anything that failed.',
      '查看账号的添加与移除、登录、自动启动、重置券使用以及失败的操作。',
      '계정 추가와 제거, 로그인, 자동 개시, 리셋권 사용, 실패한 일을 봅니다.',
    ),
    sections: [
      { title: text('Find an event', '查找记录', '기록 찾기'), text: [
        text(
          'Search, or filter by account, provider, result and period. Reset filters shows every kept event again.',
          '可搜索，或按账号、服务、结果和时间筛选。“重置筛选”会重新显示所有保留的记录。',
          '검색하거나 계정·서비스·결과·기간으로 좁혀 보세요. ‘필터 초기화’를 누르면 남아 있는 기록이 모두 다시 보입니다.',
        ),
        text(
          'Changes to app settings or shared CLI settings are not listed. Settings shows their present values.',
          '应用设置和通用 CLI 设置的更改不会列出。当前值可在“设置”中查看。',
          '앱 설정이나 공통 CLI 설정을 바꾼 일은 나오지 않습니다. 지금 값은 ‘설정’에서 확인하세요.',
        ),
      ] },
      { title: text('Events of removed accounts', '已移除账号的记录', '제거한 계정의 기록'), text: [
        text(
          'Activity is kept apart from usage and conversations. Choose Removed account to see what is left of it. Some old events have no provider recorded and appear only under All providers.',
          '活动记录与用量及对话分别保存。选择“已移除账号”可查看保留的记录。部分旧记录没有服务信息，只会出现在“全部服务”中。',
          '활동 기록은 사용량·대화와 따로 보관합니다. ‘제거된 계정’을 고르면 남아 있는 기록이 보입니다. 서비스 정보가 없는 예전 기록은 ‘전체 서비스’에서만 보입니다.',
        ),
      ] },
      { title: text('Act on an error', '处理错误', '오류를 봤을 때'), text: [
        text(
          'An event shows what happened then, not how things are now. Open the account or the work to see its present state and fix the error there.',
          '记录反映的是当时的情况，不一定代表当前状态。请打开相关账号或工作，查看现状并处理错误。',
          '기록은 그때 있었던 일이며 지금 상태와 다를 수 있습니다. 해당 계정이나 작업을 열어 지금 상태를 확인하고 조치하세요.',
        ),
      ] },
    ],
    aliases: ['log', 'history', 'activity', '로그', '기록', '日志', '历史', ...actionLabels('전체 서비스', '필터 초기화', '제거된 계정', '활동 검색', '활동 결과', '전체 결과', '전체 기간')] },

  { id: 'settings', type: 'topic', page: 'settings', title: text('Settings, CLI integration and devices', '设置、CLI 集成与设备', '설정·CLI 연동·여러 기기 연결'),
    summary: text(
      'Set the language and look of the app, connect the CLIs and your terminal, pair other Macs, and update or remove SwapDesk.',
      '设置应用的语言和外观，连接 CLI 和终端，配对其他 Mac，并更新或移除 SwapDesk。',
      '앱의 언어와 화면을 정하고, CLI·터미널·다른 Mac을 연결하고, SwapDesk를 업데이트하거나 제거합니다.',
    ),
    sections: [
      { title: text('Change and save settings', '更改并保存设置', '설정 바꾸고 저장하기'), text: [
        text(
          'Press ⌘8 or ⌘, to open Settings and pick a section under Jump to settings. In a small window, open that menu first.',
          '按 ⌘8 或 ⌘, 打开设置，在“设置导航”中选择要前往的部分。窗口较小时，请先展开该菜单。',
          '⌘8이나 ⌘,로 설정을 열고 ‘설정 바로가기’에서 항목을 고르세요. 창이 작으면 이 메뉴를 먼저 펼치세요.',
        ),
        text(
          'Language, appearance and every switch are saved as soon as you change them. CLI connections, Shared CLI settings and Device connections apply only after you choose the save button of that section.',
          '语言、外观和所有开关更改后立即保存。“CLI 连接”、“通用 CLI 设置”和“多设备连接”需点击该部分的保存按钮后才会生效。',
          '언어와 화면, 스위치로 된 설정은 바꾸는 즉시 저장됩니다. ‘CLI 연결’, ‘공통 CLI 설정’, ‘여러 기기 연결’은 그 묶음의 저장 버튼을 눌러야 적용됩니다.',
        ),
        text(
          'Hide emails covers account emails in the app and the menu bar. Output in a terminal and names you typed stay as they are.',
          '“隐藏邮箱”会隐藏应用和菜单栏中的账号邮箱。终端内的输出和自定义名称仍照常显示。',
          '‘이메일 가리기’는 앱과 메뉴 막대의 계정 이메일을 가립니다. 터미널 안의 출력과 직접 지은 이름은 그대로 보입니다.',
        ),
      ] },
      { title: text('Connect a CLI', '连接 CLI', 'CLI 연결하기'), text: [
        text(
          'If a CLI is not installed, choose Open setup guide. After you install it, choose Find CLIs again. To use a certain file, select Choose executable or enter its absolute path, then Save settings. If you save an empty path, SwapDesk finds the CLI by itself.',
          '如果尚未安装 CLI，请点击“打开安装说明”。安装后点击“重新查找 CLI”。要指定文件，请点击“选择可执行文件”或输入绝对路径，再点击“保存设置”。清空路径并保存，即可恢复自动查找。',
          'CLI가 없으면 ‘설치 안내 열기’를 누르고, 설치한 뒤 ‘CLI 다시 찾기’를 누르세요. 쓸 파일을 직접 정하려면 ‘실행 파일 선택’을 누르거나 절대 경로를 넣고 ‘설정 저장’을 누르세요. 경로를 비우고 저장하면 자동으로 찾습니다.',
        ),
      ] },
      { title: text('Use the same CLI settings for all accounts', '让所有账号共用 CLI 设置', '모든 계정에 같은 CLI 설정 쓰기'), text: [
        text(
          'In Shared CLI settings, set the shared values first and then the exceptions of single accounts. They apply from the next launch, as far as the provider supports them. A cache duration that is not supported shows the reason.',
          '在“通用 CLI 设置”中，先设置通用值，再为个别账号设置例外。在服务支持的范围内，设置从下次启动起生效。不支持的缓存时长会显示原因。',
          '‘공통 CLI 설정’에서 공통값을 먼저 정하고, 다르게 쓸 계정만 예외로 지정하세요. 서비스가 지원하는 범위에서 다음 실행부터 적용됩니다. 지원하지 않는 캐시 기간에는 이유가 표시됩니다.',
        ),
      ] },
      { title: text('Use SwapDesk accounts in your terminal', '在终端中使用 SwapDesk 账号', '터미널에서 SwapDesk 계정 쓰기'), text: [
        text(
          'Open Terminal integration, choose Turn on integration and pick the default terminal account. Terminals that are already open need a new window or the copied setup command. To go back, use Turn off integration on the same screen.',
          '打开“终端集成”，点击“开启终端集成”并选择终端默认账号。已打开的终端需要重新打开，或粘贴复制的设置命令。要恢复原状，请使用同一界面的“关闭终端集成”。',
          '‘터미널 연동’에서 ‘터미널 연동 켜기’를 누르고 터미널 기본 계정을 고르세요. 이미 열린 터미널은 새로 열거나 복사한 설정 명령을 붙여넣어야 합니다. 되돌리려면 같은 화면의 ‘터미널 연동 끄기’를 쓰세요.',
        ),
      ] },
      { title: text('Pair another Mac', '配对其他 Mac', '다른 Mac 연결하기'), steps: [
        text(
          'On both Macs, turn on “Enable device connections” and choose Save device settings.',
          '在两台 Mac 上勾选“启用多设备连接”，并点击“保存设备设置”。',
          '두 Mac에서 ‘여러 기기 연결 사용’을 켜고 ‘기기 설정 저장’을 누르세요.',
        ),
        text(
          'On one Mac, choose Create pairing code.',
          '在其中一台 Mac 上点击“生成连接码”。',
          '한쪽 Mac에서 ‘연결 코드 만들기’를 누르세요.',
        ),
        text(
          'On the other, enter the Tailscale IP, port and code that the first Mac shows under “Enter the code from the other Mac.”',
          '在另一台的“输入另一台 Mac 的连接码”中，输入第一台 Mac 显示的 Tailscale IP、端口和连接码。',
          '다른 Mac의 ‘다른 Mac의 코드 넣기’에 코드를 만든 Mac에 나온 Tailscale IP와 포트, 코드를 넣으세요.',
        ),
      ], text: [
        text(
          'Paired Macs can read account status and past usage: account and project names, conversation and execution IDs, models, times and token counts. Sign-in keys and the text of conversations are never sent.',
          '已配对的 Mac 可读取账号状态和历史用量，包括账号和项目名称、对话和执行标识、模型、时间及令牌数。登录凭据和对话正文不会发送。',
          '연결한 Mac끼리는 계정 현황과 지난 사용량을 조회할 수 있습니다. 계정·프로젝트 이름, 대화·실행 식별자, 모델, 시각, 토큰 수가 포함됩니다. 로그인 키와 대화 본문은 보내지 않습니다.',
        ),
      ] },
      { title: text('Update SwapDesk', '更新 SwapDesk', 'SwapDesk 업데이트하기'), steps: [
        text(
          'Choose Check for updates, then Download update.',
          '点击“检查更新”，再点击“下载更新”。',
          '‘업데이트 확인’을 누르고 ‘업데이트 다운로드’를 누르세요.',
        ),
        text(
          'End the work that runs in the app.',
          '结束应用中正在运行的工作。',
          '앱에서 실행 중인 작업을 종료하세요.',
        ),
        text(
          'Choose Restart to update.',
          '点击“重新启动并更新”。',
          '‘재시작하여 업데이트’를 누르세요.',
        ),
      ], text: [
        text(
          'If this copy of the app cannot update itself, install the next official release by hand.',
          '如果当前版本无法自动更新，请手动安装下一个正式版本。',
          '이 배포본에서 업데이트를 쓸 수 없다면 다음 정식 배포본을 직접 설치하세요.',
        ),
      ] },
      { title: text('Before you delete the app', '删除应用之前', '앱을 지우기 전에'), steps: [
        text(
          'End the work in the app and in other terminals.',
          '结束应用和外部终端中的工作。',
          '앱과 외부 터미널에서 실행 중인 작업을 종료하세요.',
        ),
        text(
          'In Terminal integration, open “Disconnect fully and prepare for removal”, check the folders that stay and disconnect.',
          '在“终端集成”中打开“完全断开并准备移除”，核对保留的目录后断开。',
          '‘터미널 연동’에서 ‘완전 분리·삭제 준비’를 펼치고, 남을 폴더를 확인한 뒤 분리하세요.',
        ),
        text(
          'Choose Remove shell integration only, then delete the app in Finder.',
          '点击“仅移除 Shell 集成”，再在 Finder 中删除应用。',
          '‘셸 연동만 제거’를 누른 다음 Finder에서 앱을 삭제하세요.',
        ),
      ], text: [
        text(
          'Your sign-ins, conversations and current user settings stay. If you open SwapDesk again, it does not reconnect by itself.',
          '登录、对话和当前用户设置都会保留。重新打开 SwapDesk 时不会自动连接。',
          '로그인과 대화, 현재 사용자 설정은 그대로 남습니다. 앱을 다시 열어도 자동으로 연결하지 않습니다.',
        ),
      ] },
      { title: text('When a setting is not saved or applied', '设置未保存或未生效时', '설정이 저장되거나 적용되지 않을 때'), text: [
        text(
          'If you see Apply saved settings again, fix the error shown and choose it. If the settings changed elsewhere while you were editing, choose “Cancel edits and load current values”. When the disk is full, settings and work records cannot be saved, so free up space first.',
          '看到“重新应用已保存的设置”时，请先解决显示的错误，再点击它。如果编辑期间设置被其他操作修改，请点击“取消编辑并加载最新值”。磁盘已满时无法保存设置和工作记录，请先腾出空间。',
          '‘저장한 설정 다시 적용’이 보이면 표시된 오류를 해결한 뒤 누르세요. 편집하는 동안 다른 곳에서 설정이 바뀌었다면 ‘편집 취소·최신 값 불러오기’를 누르세요. 디스크가 가득 차면 설정과 작업 기록을 저장하지 못하니 공간부터 확보하세요.',
        ),
        text(
          'If a terminal file has changed, follow Recover terminal files in Terminal integration. Do not overwrite the file by force.',
          '如果终端文件发生冲突，请按“终端集成”中的“恢复终端文件”操作，不要强制覆盖。',
          '터미널 파일이 충돌하면 ‘터미널 연동’의 ‘터미널 파일 복구’를 따르고, 파일을 강제로 덮어쓰지 마세요.',
        ),
      ] },
    ],
    aliases: ['CLI를 못 찾아요', 'CLI를 찾을 수 없음', 'CLI가 없어요', 'CLI not found', "can't find CLI", 'command not found', '找不到 CLI', '未找到 CLI', '원래대로', '원래대로 되돌리기', 'undo terminal integration', '恢复原样', '还原', 'language', 'preferences', 'CLI', 'Tailscale', 'cache TTL', '언어', '설정', '缓存', '语言', '设置', 'updates', '자동 업데이트', '应用更新', '⌘8', '⌘,', ...actionLabels('설정 바로가기', 'CLI 연결', '설정 저장', '기기 연결', '여러 기기 연결', 'CLI 다시 찾기', '저장한 설정 다시 적용', '공통 CLI 설정', '이메일 가리기', '한도 알림', '작업 알림')] },
];

function term(id: string, page: HelpPage, title: HelpText, summary: HelpText, aliases: string[]): HelpTerm { return { id, type: 'term', page, title, summary, aliases }; }

const helpTerms: HelpTerm[] = [
  term('codex-storage', 'sessions', text('Codex conversation storage', 'Codex 对话存储空间', 'Codex 대화 저장 공간'),
    text(
      'Open Work sessions, choose a storage location, then select conversations or filter by days since the last edit. Reopening may leave that date unchanged. Choose Protect to keep the conversation across all locations on this Mac. Auto-delete is off by default for each location. Deleting a shared file prevents every account using that location from resuming it.',
      '在“工作会话”中选择存储位置，勾选对话或按距上次修改的天数筛选。重新打开对话可能不会更新修改日期。点按“保护”可在这台 Mac 的所有位置保留该对话。每个位置默认关闭自动删除。删除共享对话后，使用该位置的所有账号都无法继续该对话。',
      '작업 세션에서 저장 위치를 고르고 대화를 체크하거나 마지막 수정 후 지난 일수로 좁히세요. 다시 열어도 수정일은 그대로일 수 있습니다. ‘보존’을 누르면 이 Mac의 모든 위치에서 같은 대화를 보호합니다. 위치별 자동 삭제는 기본으로 꺼져 있습니다. 공통 폴더에서 지우면 같은 폴더를 쓰는 모든 계정에서 이어갈 수 없습니다.',
    ),
    [...actionLabels('자동 삭제 설정', '보존'), 'disk space cleanup clean up disk full', '磁盘空间 清理 磁盘已满', '디스크 용량 정리 저장공간 디스크 가득']),
  term('codex-deletion', 'sessions', text('Codex deletion results', 'Codex 删除结果', 'Codex 삭제 결과'),
    text(
      '“File restored” means the conversation file is back in its original location. It does not count as a confirmed deletion. Scan again before retrying and check that you can open the restored conversation in Codex. If auto-delete is paused, review the remaining conversations before resuming.',
      '“文件已恢复”表示对话文件已放回原位置，不计入已确认删除的数量。请先重新扫描，确认能在 Codex 中打开恢复的对话，再决定是否重试。如果自动删除已暂停，请检查剩余对话后再恢复自动删除。',
      '‘파일 복원됨’은 대화 파일을 원래 위치에 돌려놓았다는 뜻입니다. 확인된 삭제 수에는 포함되지 않습니다. 다시 시도하기 전에 목록을 다시 조회하고 Codex에서 복원된 대화가 열리는지 확인하세요. 자동 삭제가 일시 중지됐다면 남은 대화를 확인한 뒤 재개하세요.',
    ),
    actionLabels('파일 복원됨', '결과 미확인')),
  term('token', 'usage', text('Token', '令牌', '토큰'), text('A unit used by a model to process text or other content. Token counts and requests are different measures.', '模型处理文本或其他内容的计量单位。令牌数与请求数不同。', '모델이 텍스트 등의 내용을 처리하는 단위입니다. 토큰 수와 요청 수는 다른 지표입니다.'), ['tokens', '토큰', '令牌']),
  term('input-output', 'usage', text('Input and output tokens', '输入与输出令牌', '입력·출력 토큰'), text('Input is content sent to the model; output is content it generates. Cache categories are displayed separately to avoid counting them twice.', '输入是发送给模型的内容，输出是模型生成的内容。缓存类别单独显示，以避免重复统计。', '입력은 모델에 보낸 내용, 출력은 모델이 생성한 내용입니다. 캐시는 중복 계산을 피하도록 별도로 표시합니다.'), ['input', 'output', '입력', '출력', '输入', '输出']),
  term('cache-read', 'usage', text('Cache read', '缓存读取', '캐시 읽기'), text('Tokens reused from an existing prompt cache. They can have a different API rate from ordinary input tokens.', '从已有提示缓存中复用的令牌，其 API 单价可能与普通输入令牌不同。', '기존 프롬프트 캐시에서 재사용한 토큰입니다. 일반 입력 토큰과 API 단가가 다를 수 있습니다.'), ['cache_read', 'cached input', '캐시 읽기', '缓存读取']),
  term('cache-write', 'usage', text('Cache write', '缓存写入', '캐시 쓰기'), text('Tokens used to create a prompt-cache entry. Five-minute and one-hour writes are separate when records identify them; an unknown duration remains unknown.', '创建提示缓存条目的令牌。记录能区分时，5 分钟与 1 小时写入分别统计；未知时长仍标为未知。', '프롬프트 캐시를 만드는 토큰입니다. 기록에서 구분되면 5분·1시간 쓰기를 나누고, 기간을 모르면 미확인으로 남깁니다.'), ['cache creation', 'cache_write', '캐시 쓰기', '缓存写入']),
  term('cache-ttl', 'settings', text('Cache TTL', '缓存有效期', '캐시 기간(TTL)'), text('How long a provider retains a prompt cache. Main-conversation and subagent options depend on CLI support; setting a duration does not guarantee a cache hit.', '服务保留提示缓存的时长。主对话与子代理选项取决于 CLI 支持；设置时长并不保证缓存命中。', '서비스가 프롬프트 캐시를 유지하는 시간입니다. 메인·서브에이전트 옵션은 CLI 지원에 따르며 기간 설정이 캐시 적중을 보장하지는 않습니다.'), ['TTL', 'time to live', '5m', '1h', '캐시 기간', '缓存时长']),
  term('api-cost', 'usage', text('API-equivalent cost', 'API 等价费用', 'API 환산 비용'), text('The recorded tokens multiplied by the selected model and cache rates in USD. This is an estimate, not the subscription charge or a linked invoice.', '按所选模型和缓存美元单价计算记录中令牌的费用。这是估算值，不是订阅费用或已关联账单。', '기록된 토큰에 선택한 모델·캐시 USD 단가를 적용한 값입니다. 구독 청구액이나 연동된 청구서가 아닌 환산값입니다.'), ['cost', 'price', 'billing', 'USD', 'API 비용', '비용', '费用', '计费']),
  term('quota', 'overview', text('Usage limit', '使用额度', '사용 한도'), text('The provider’s allowed usage over a window. Remaining percentages are separate from token totals and estimated API costs. Red means 20% or less is left and orange 40% or less. Green and blue (more than 80%) are the normal range.', '服务在一个额度周期内允许的用量。剩余百分比与令牌总量和 API 估算费用是不同指标。红色表示剩余不超过 20%，橙色表示不超过 40%；绿色和蓝色（超过 80%）属于正常范围。', '서비스가 일정 구간에 허용하는 사용량입니다. 남은 비율은 토큰 합계·API 환산 비용과 별개입니다. 빨강은 20% 이하, 주황은 40% 이하로 남았다는 뜻이고, 초록과 파랑(80% 초과)은 정상 범위입니다.'), ['한도가 다 찼어요', '한도 초과', '한도를 다 썼어요', 'limit reached', 'hit the limit', 'out of usage', '额度用完了', '额度用完', '达到限额', 'quota', 'limit', 'remaining', 'color', '한도', '잔여', '잔여량', '잔여율', '남은 사용량', '限额', '余量', '색', '额度', '颜色']),
  term('fable', 'overview', text('Fable', 'Fable', 'Fable'), text('An additional model-specific Claude usage limit reported by the provider alongside the five-hour and weekly windows when available. It appears only for Claude accounts that return this limit; Codex accounts show it as not applicable, and model-specific limits are excluded from “Most remaining” account ranking.', '服务在返回时随 5 小时和每周额度一并提供的额外 Claude 模型专属额度。仅在返回该额度的 Claude 账号上显示；Codex 账号显示为“不适用”，且“剩余额度从高到低”排序不计入模型专属额度。', '서비스가 반환할 때 5시간·주간 한도와 함께 표시되는 Claude의 모델별 추가 사용 한도입니다. 해당 한도를 제공하는 Claude 계정에만 표시되며 Codex 계정은 해당 없음으로 표시되고, ‘남은 한도 많은 순’ 비교에서는 모델별 한도를 제외합니다.'), ['fable', 'Fable', 'claude', 'model limit', '모델별 한도', '模型额度', ...actionLabels('Fable / 리셋')]),
  term('no-short-limit', 'overview', text('No 5-hour limit', '无 5 小时额度', '5시간 한도 없음'), text('The check worked, and the provider did not report a 5-hour limit for this account. This is normal and needs no action; Claude reports only weekly limits for some accounts. SwapDesk does not fill in a value. It shows and compares only the reported limits. “Not provided” under Fable means the same for that limit.', '查询成功，服务未提供该账号的 5 小时额度。这是正常状态，无需处理；Claude 对部分账号只提供每周额度。SwapDesk 不会推测数值，仅显示和比较已提供的额度。Fable 一栏的“未提供”含义相同。', '조회했고, 서비스가 이 계정의 5시간 한도를 알려 주지 않았다는 뜻입니다. 정상 상태이며 따로 할 일은 없습니다. Claude는 일부 계정에 주간 한도만 알려 줍니다. SwapDesk는 값을 추측해 채우지 않고 알려 준 한도만 표시하고 비교합니다. Fable 칸의 ‘미제공’도 같은 뜻입니다.'), ['not reported', '5시간 미제공', '没有 5 小时额度', ...actionLabels('5시간 한도 없음', '미제공')]),
  term('reset-window', 'automation', text('Reset window', '额度周期', '리셋 구간'), text('A provider-reported usage period and reset time. SwapDesk schedules supported work from this information rather than guessing a new window.', '服务报告的额度周期和重置时间。SwapDesk 根据这些信息安排自动启动，而不会猜测新的周期。', '서비스가 알려준 사용 구간과 리셋 시각입니다. 자동 개시는 확인된 정보에 따라 예약합니다.'), ['reset', 'window', '리셋 시각', '重置时间', '额度重置窗口', '用量窗口', '额度窗口', 'quota window']),
  term('reset-credit', 'resets', text('Reset credit', '重置券', '리셋권'), text('A credit that resets your usage limit before its reset time. SwapDesk redeems the ones Codex gives you. Notes only record credits you received, and you redeem those on the provider’s official page.', '可在重置时间之前提前重置使用额度的权益。Codex 发放的重置券可在 SwapDesk 中使用。备注仅记录收到的重置券，实际使用请前往该服务的官方页面。', '사용 한도를 리셋 시각보다 먼저 리셋하는 이용권입니다. Codex가 준 리셋권은 SwapDesk에서 씁니다. 메모는 받은 리셋권을 적어 두기만 하며, 실제 사용은 서비스 공식 화면에서 합니다.'), ['coupon', 'redemption', '리셋권', '쿠폰', '额度重置券', '서버 잔량', 'server balance', '服务器余额']),
  term('profile', 'accounts', text('Account profile', '账号配置档案', '계정 프로필'), text('An account as SwapDesk keeps it, with its own name and folder. Lists of several devices call it a profile, because one sign-in can have more than one. Multiple profiles may refer to the same provider identity, so names alone do not prove different accounts.', 'SwapDesk 中拥有独立名称和目录的账号。多设备列表称其为档案，因为同一登录可以对应多个。多个档案可能属于同一服务身份，名称不同不代表账号不同。', '이름과 폴더를 따로 가진 SwapDesk의 계정입니다. 한 로그인에 여러 개가 있을 수 있어 여러 기기를 함께 보는 화면에서는 프로필이라고 부릅니다. 서로 다른 프로필이 서비스에서는 같은 계정일 수 있어 이름만으로 다른 계정임을 판단하지 않습니다.'), ['profile', 'account', '프로필', '账号档案', '프로필 폴더', 'profile folder', '配置目录', '제공자', 'service', '服务商', '提供方']),
  term('session', 'sessions', text('Work session', '工作会话', '작업 세션'), text('An app-managed CLI execution associated with an account and project. The work and its provider conversation are related but have different lifetimes.', '由应用管理并关联账号与项目的 CLI 执行。工作与服务对话相关，但生命周期不同。', '계정·프로젝트에 연결된 앱 관리 CLI 실행입니다. 작업과 서비스의 대화는 연결되어 있지만 수명이 다릅니다.'), ['session', 'terminal', '세션', '会话']),
  term('conversation', 'sessions', text('Conversation', '对话', '대화'), text('The provider’s recorded message history, identified by its native conversation ID. Resuming continues that history; starting new work is not always creating a new conversation.', '由服务原生对话 ID 标识的消息历史。继续对话会接着这段历史；开始新工作不一定创建新对话。', '서비스의 원래 대화 ID로 식별되는 메시지 기록입니다. 이어가면 그 기록에 계속 쌓이며 새 실행이 항상 새 대화를 뜻하지는 않습니다.'), ['thread', 'history', 'native ID', '대화', '对话']),
  term('resume', 'sessions', text('Resume and account switch', '继续与切换账号', '이어가기와 계정 전환'), text('End in the work toolbar stops the running work. Resume continues the saved conversation on this Mac. To continue in an external terminal, end the work first, then use Copy resume command when available. Copying leaves the work in the app and the default terminal account unchanged. Switching accounts checks the destination history within the same provider.', '工作工具栏中的“结束”会中断正在运行的工作。“继续”可在本机接着进行已保存的对话。若要在外部终端继续，请先结束工作，再使用显示的“复制原始对话继续命令”。复制不会更改应用中的工作或终端默认账号。切换账号前会检查同一服务中目标账号的历史记录。', '작업 도구 모음의 ‘종료’는 실행 중인 작업을 중단합니다. ‘이어가기’는 이 Mac에 저장된 대화를 다시 엽니다. 외부 터미널에서 이어가려면 먼저 작업을 종료하고, 표시된 ‘원본 대화 이어가기 명령 복사’로 복사한 명령을 실행하세요. 복사해도 앱의 작업과 터미널 기본 계정은 그대로입니다. 계정 전환 전에는 같은 서비스의 대상 계정 기록을 확인합니다.'), ['계정 바꾸기', '계정 변경', 'change account', '更换账号', '换账号', '이어하기', '接着做', 'resume', 'switch', '이어가기', '재개', '계정 전환', '恢复', '切换', ...actionLabels('원본 대화 이어가기 명령 복사')]),
  term('default-account', 'overview', text('Default terminal account', '终端默认账号', '터미널 기본 계정'), text('The account that runs when you type claude or codex in a new terminal. Changing it does not replace accounts in processes that are already running.', '在新终端中输入 claude 或 codex 时使用的账号。更改它不会替换已运行进程中的账号。', '새 터미널에서 claude나 codex를 입력할 때 실행되는 계정입니다. 선택을 바꾸어도 실행 중인 프로세스의 계정을 교체하지 않습니다.'), ['계정 바꾸기', '계정 변경', 'change account', '更换账号', '换账号', 'default', 'selected', '기본 계정', '默认账号']),
  term('shared-settings', 'settings', text('Shared settings and overrides', '通用设置与覆盖值', '공통 설정과 계정별 예외'), text('Account overrides take precedence over shared CLI defaults. Check the preview before applying entered fields to all managed accounts. Filled fields, including prefilled ones, clear overrides even for matching values. Blank fields and accounts marked “Needs checking” keep their overrides. “Not applied” only filters the list. After fixing the issue, choose Check current status. Reapplying shared settings targets every managed account for that provider and keeps overrides. Project settings and organization policies can take priority.', '账号覆盖值优先于 CLI 通用默认值。将填写的字段应用于全部受管账号前请核对预览。已填写的字段（包括预填项）会清除对应的账号覆盖值，即使两者相同。留空的字段和标记为“待确认”的账号保留覆盖值。“未应用”只筛选列表。解决问题后点击“检查最新应用状态”。重新应用通用设置会针对该服务的全部受管账号，并保留覆盖值。项目设置和组织策略仍可能优先。', '공통 CLI 설정에서 계정별로 다른 값을 지정할 수 있습니다. ‘입력한 항목을 모든 관리 계정에 적용’을 선택하면 표를 확인하세요. 값이 있는 항목은 미리 채워졌거나 공통값과 같아도 예외가 해제됩니다. 비워 둔 항목과 표에 ‘확인 필요’로 표시된 계정의 예외는 유지됩니다. ‘미적용’은 목록만 좁힙니다. 문제를 해결한 뒤 ‘최신 적용 상태 확인’을 누르세요. 공통 설정을 다시 적용할 때는 해당 서비스의 모든 관리 계정이 대상이며 예외는 유지됩니다. 프로젝트 설정·조직 정책이 우선할 수 있습니다.'), ['defaults', 'override', '공통 설정', '예외', '通用', '覆盖', '프로필 현재값을 예외로 유지', ...actionLabels('입력한 항목을 모든 관리 계정에 적용', '공통 설정 저장', '계정별 적용 상태', '미적용', '최신 적용 상태 확인')]),
  term('subagent', 'settings', text('Subagent', '子代理', '서브에이전트'), text('An additional agent used by the CLI for delegated work. Supported model, reasoning, concurrency and cache settings vary by provider and CLI version.', 'CLI 用于分派工作的额外代理。模型、推理、并发及缓存选项随服务和 CLI 版本而变化。', 'CLI가 나눈 작업에 사용하는 추가 에이전트입니다. 모델·추론·동시 실행·캐시 옵션은 서비스와 CLI 버전에 따라 다릅니다.'), ['agent', 'subagent', '서브에이전트', '子代理']),
  term('device', 'settings', text('Connected device', '已连接设备', '연결 기기'), text('Connected Macs can share account status and usage through the group. Disconnecting one direct link can leave other paths active. For pending connections, choose Resume device pairing if available. Canceling on this Mac leaves any pairing already saved on the other Mac in place. Pairing does not grant remote account control or transfer credentials and conversations.', '同组的 Mac 可以互相查看账号状态和用量。断开直接连接后，仍可能通过其他路径共享。若配对待确认且显示“继续检查设备配对”，请点击该按钮。在本机取消等待不会移除对方已保存的连接。配对不授予远程账号控制，也不传输凭据和对话。', '같은 그룹의 Mac끼리 계정·사용량 현황을 볼 수 있습니다. 직접 연결을 해제해도 다른 경로가 남으면 공유가 계속됩니다. 연결 대기 중 ‘기기 연결 다시 확인’이 보이면 먼저 누르세요. 이 Mac에서 대기를 취소해도 상대 Mac에 이미 저장된 연결은 남습니다. 원격 계정 제어·로그인 키·대화 이전은 지원하지 않습니다.'), ['device', 'pairing', 'Tailscale', '기기', '연결', '设备', '配对', ...actionLabels('기기 연결 다시 확인', '연결 대기 취소', '연결 해제')]),
  term('historical-usage', 'usage', text('Historical usage and account attribution', '历史用量与账号归属', '과거 사용량과 계정 귀속'),
    text(
      'Older Claude Code conversations can contain input, output and cache token records, including work before SwapDesk was installed. SwapDesk collects readable history from every added account and the default ~/.claude and ~/.codex folders without changing provider credentials; the same project can include several accounts. Without evidence of the account used at the time, tokens appear under “Account unknown”. They count toward unfiltered project totals and stay out of individual account filters. A low account total does not prove the files have no tokens. Check All accounts, the date range, collection status and the connection of the old account folder. For another Mac, enable Include connected devices on the viewing Mac. Large historical folders collect over several background passes. Past limit percentages cannot be reconstructed without earlier limit readings.',
      '旧 Claude Code 对话可能保留输入、输出和缓存令牌记录，包括安装 SwapDesk 前的使用记录。SwapDesk 从所有已添加账号及默认 ~/.claude、~/.codex 目录收集可读取的历史，不修改服务凭据，同一项目可包含多个账号。如果无法确认当时使用的账号，令牌会归入“账号未知”：计入未筛选的项目总量，但不计入指定账号筛选。账号总量低不表示文件没有令牌。请检查全部账号、日期范围、收集状态和旧账号目录的连接。查看其他 Mac 时，请在查看设备上勾选“包含已连接设备记录”。大型历史目录会分多轮在后台收集。没有历史额度查询就无法恢复过去的额度百分比。',
      '앱 설치 전 Claude Code 대화에도 입력·출력·캐시 토큰이 남아 있을 수 있습니다. 추가한 모든 계정과 기본 ~/.claude·~/.codex 폴더의 기록을 로그인 정보 변경 없이 읽으며 같은 프로젝트에 여러 계정을 사용할 수 있습니다. 당시 계정 근거가 없는 토큰은 계정 미확인으로 분류해 전체·프로젝트 합계에 포함하지만 특정 계정 필터에서는 제외합니다. 계정 수치가 적다고 토큰 파일이 없다는 뜻은 아닙니다. 전체 계정·기간·수집 상태·이전 계정 폴더의 연결을 확인하세요. 다른 Mac의 기록을 볼 때는 확인하는 Mac에서 연결한 기기의 기록 포함을 켜세요. 큰 과거 기록 폴더는 백그라운드에서 나누어 수집합니다. 당시 조회 기록이 없는 과거의 남은 한도 비율은 복원할 수 없습니다.',
    ),
    ['historical', 'past usage', 'unknown account', '과거', '이전 사용량', ...actionLabels('계정 미확인'), '历史', '旧记录']),
  term('unknown', 'usage', text('Unknown and partial data', '未知与部分数据', '미확인과 일부 기록'), text('Unknown means a value or attribution cannot be established. Partial results can reflect incomplete collection or a display limit. Each local history shows up to 100 recent matches. Large limit readings can shorten the list without deleting older records. Narrow the period or account to see older records. Missing values do not mean zero usage.', '未知表示无法确认数值或归属；部分结果可能源于收集未完成或显示上限。本机执行历史和额度查询历史各显示最近 100 条匹配记录。额度记录较大时可能显示更少，旧记录仍保留。缩短时段或选择账号以查看较早记录。缺失值不表示零用量。', '미확인은 값·귀속을 확인할 수 없다는 뜻이고 일부 기록은 수집이 덜 됐거나 표시 상한을 넘은 경우입니다. 이 Mac의 실행 이력과 한도 조회 이력은 각각 최신 100건까지 보입니다. 한도 기록이 크면 이전 기록은 보존하면서 화면에는 더 적게 표시합니다. 이전 기록을 보려면 기간이나 계정을 좁히세요. 누락된 값을 사용량 0으로 볼 수는 없습니다.'), ['unknown', 'partial', '미확인', '누락', '未知', '部分']),
  term('uncertain-send', 'automation', text('Uncertain send', '发送结果不确定', '전송 결과 미확인'), text('Scheduling stops if the send result is unclear or the next reset time cannot be verified after a successful send. Checking usage alone does not restart scheduling.', '发送结果不明，或发送成功但无法确认下次重置时间时，调度会停止。仅查看用量不会重新开启调度。', '전송 결과가 불분명하거나 전송에 성공해도 다음 리셋 시각을 확인하지 못하면 예약을 멈춥니다. 사용량을 조회해도 예약이 자동으로 다시 켜지지는 않습니다.'), ['uncertain', 'duplicate', '전송', '불명확', '不确定', ...actionLabels('결과 확인 필요')]),
  term('disconnect', 'settings', text('Turning integration off and disconnecting', '关闭终端集成与完全断开', '터미널 연동 끄기와 완전 분리'), text('After you choose Turn off integration, new launches use each CLI’s own sign-in, even after restarting SwapDesk. To turn integration back on, select a default terminal account for that provider in Terminal integration. Closing to the menu bar keeps integration on. Quitting suspends it for ordinary launches until SwapDesk opens again. If the app cannot open, run ~/.swapdesk/bin/swapdesk-native with claude or codex to run the original CLI once, or with --disable to keep integration off. If the helper fails, use the absolute path to your official CLI. Before deleting the app, use full disconnection and check the listed workspace and account paths.', '点击“关闭终端集成”后，新启动的 CLI 会使用各自的登录状态，重启 SwapDesk 后仍然生效。要重新开启集成，请在终端集成中为该服务重新选择终端默认账号。关闭到菜单栏后，集成仍然生效。退出应用会暂停集成，直到再次打开 SwapDesk。如果应用打不开，用 ~/.swapdesk/bin/swapdesk-native 加上 claude 或 codex 可启动一次原始 CLI，使用 --disable 可持续关闭集成。如果该命令也失败，请使用官方 CLI 的绝对路径。删除应用前，先执行完全断开，再核对列出的工作区及账号目录。', '‘터미널 연동 끄기’를 누르면 새로 실행하는 CLI는 각 CLI 자체의 로그인 정보를 사용합니다. 앱을 다시 열어도 유지됩니다. 연동을 다시 켜려면 터미널 연동에서 해당 서비스의 터미널 기본 계정을 다시 선택하세요. 메뉴 막대로 닫으면 연동을 유지하고 정상 종료하면 일반 명령의 계정 연동을 일시 중지합니다. 앱을 열 수 없을 때 ~/.swapdesk/bin/swapdesk-native 뒤에 claude 또는 codex를 붙이면 원래 CLI를 한 번 실행하고, --disable을 붙이면 연동을 계속 끕니다. 이 명령도 실패하면 공식 CLI의 절대경로를 사용하세요. 앱 삭제 전에는 완전 분리를 실행하고 표시된 공통 작업과 계정의 보존 경로를 확인하세요.'), ['원래대로', '원래대로 되돌리기', '恢复原样', '还原', 'disconnect', 'native', 'quit', '분리', '종료', '断开', '원래 CLI로 돌아가기', '원래 CLI로 돌리고 종료', '연동 중단', 'disable integration', 'Return to original CLI', '返回原始 CLI', ...actionLabels('터미널 연동 끄기')]),
  term('app-removal', 'settings', text('Uninstall SwapDesk or connect again', '卸载 SwapDesk 或重新连接', '앱 삭제와 다시 연결'),
    text(
      'Open Terminal integration, choose Disconnect fully and prepare for removal, review the data and disconnect. Sign-ins and conversations stay in the listed folders. Then choose Remove shell integration only, which clears only what SwapDesk added to your shell files, and move the app to the Trash in Finder. If you delete the app without disconnecting, keep ~/.swapdesk because it holds the original shared conversations. To use SwapDesk again, open the app and choose Reconnect to SwapDesk on the same screen.',
      '打开终端集成中的“完全断开并准备移除”，核对数据后断开。登录信息和对话会保留在列出的目录中。然后点击“仅移除 Shell 集成”，它只会清除 SwapDesk 添加到 Shell 文件的部分，再在 Finder 中将应用移到废纸篓。如果未断开就删除应用，请保留 ~/.swapdesk，其中存有共享对话的原始文件。要再次使用，请打开应用，在同一界面选择“重新连接 SwapDesk”。',
      '터미널 연동의 ‘완전 분리·삭제 준비’에서 데이터를 확인하고 분리하세요. 로그인과 대화는 표시된 폴더에 남습니다. 이어서 ‘셸 연동만 제거’를 누르면 셸 설정 파일에서 SwapDesk가 추가한 부분만 지웁니다. 그다음 Finder에서 앱을 휴지통으로 옮기세요. 분리하지 않고 앱을 지웠다면 공유 대화의 원본이 있는 ~/.swapdesk 폴더를 지우지 마세요. 다시 쓰려면 앱을 열고 같은 화면에서 ‘SwapDesk에 다시 연결’을 누르세요.',
    ),
    ['uninstall', 'remove app', 'delete app', '앱 삭제', '앱 제거', '앱 지우기', '삭제', '제거', '분리', '卸载', '删除应用', '移除', '断开']),
  term('new-mac', 'accounts', text('Move to a new Mac', '迁移到新 Mac', '새 Mac으로 옮기기'),
    text(
      'SwapDesk does not make backups or move accounts and conversations between Macs. On the new Mac, install SwapDesk and the CLIs you use, add your accounts and sign in again. Conversations stay on the old Mac, so keep its ~/.swapdesk and account folders while you still need them. To see the old Mac’s account status and usage on the new one, turn on Enable device connections on both and pair them. If you restored your home folder from a backup, open the account details and check Reconnect account folder before you start work.',
      'SwapDesk 没有备份功能，也不会在 Mac 之间迁移账号或对话。请在新 Mac 上安装 SwapDesk 和所需的 CLI，添加账号并重新登录。对话保留在旧 Mac 上，仍需要时请保留其 ~/.swapdesk 和账号目录。要在新 Mac 上查看旧 Mac 的账号状态和用量，请在两台设备上开启“启用多设备连接”并配对。如果从备份恢复了个人目录，请先在账号详情中核对“重新连接账号目录”，再开始工作。',
      'SwapDesk에는 백업 기능과, 계정과 대화를 다른 Mac으로 옮기는 기능이 없습니다. 새 Mac에 SwapDesk와 쓰는 CLI를 설치하고 계정을 추가해 다시 로그인하세요. 대화는 이전 Mac에 남으니 필요한 동안 이전 Mac의 ~/.swapdesk와 계정 폴더를 지우지 마세요. 이전 Mac의 계정 현황과 사용량을 새 Mac에서 보려면 두 Mac에서 ‘여러 기기 연결 사용’을 켜고 연결하세요. 백업에서 홈 폴더를 복원했다면 작업을 시작하기 전에 계정 상세의 ‘계정 폴더 다시 연결’을 확인하세요.',
    ),
    ['backup', 'back up', '백업', '备份', 'new Mac', 'migrate', 'move', 'transfer', 'another Mac', '새 Mac', '새 맥', '이전', '옮기기', '마이그레이션', '新 Mac', '迁移', '换电脑']),
  term('codex-goal', 'accounts',
    text('Codex Goal', 'Codex Goal', 'Codex Goal'),
    text(
      'Goal state stored by Codex for a conversation, including its objective, status, token budget, tokens used and elapsed time. SwapDesk preserves Goal files when linking shared storage or switching accounts and never silently overwrites divergent Goals. If a local account copy and the shared copy differ, open Shared file conflicts in account details to choose which version to continue while keeping the other copy in the archive folder.',
      'Codex 为对话保存的目标状态，包含目标内容、状态、令牌预算、已用令牌和已用时长。连接共享存储或切换账号时，SwapDesk 会保留 Goal 文件，不会静默覆盖产生分歧的 Goal。若本账号副本与共享副本不同，请在账号详情中打开“共享文件冲突”，选择继续使用的版本，另一份副本会保留在归档目录中。',
      'Codex가 대화별로 저장하는 목표 상태(목표 내용·진행 상태·토큰 예산·누적 토큰·소요 시간)입니다. 공통 저장소를 연결하거나 계정을 전환할 때 SwapDesk는 Goal 파일을 보존하며 서로 다르게 변경된 Goal을 임의로 덮어쓰지 않습니다. 계정 원본과 공통본이 다르면 계정 상세의 ‘공통 파일 충돌’에서 계속 사용할 버전을 선택할 수 있으며, 선택하지 않은 사본은 보관 폴더에 보존됩니다.',
    ),
    ['goal', 'codex goal', 'goals_1.sqlite', '목표', '공통 파일 충돌', '目标', '共享文件冲突', ...actionLabels('공통 파일 충돌', 'Goal 없음')]),
  term('cli', 'settings', text('CLI and terminal integration', 'CLI 与终端集成', 'CLI와 터미널 연동'), text('CLI means command-line interface. SwapDesk integration starts the selected account through terminal commands; recovery preserves modified files and their originals.', 'CLI 即命令行界面。SwapDesk 集成通过终端命令启动所选账号；恢复会保留修改后的文件及其原始版本。', 'CLI는 명령줄 인터페이스입니다. 터미널 연동은 명령어로 선택한 계정을 실행하며 복구 과정에서 변경 파일과 원본을 보존합니다.'), ['CLI', 'terminal', 'cx', 'cc', '코덱스', '터미널', '命令行', '终端']),
];

export const helpEntries: HelpEntry[] = [...helpTopics, ...helpTerms];
