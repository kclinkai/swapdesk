<p align="center">
  <img src="resources/icon.png" width="112" height="112" alt="SwapDesk 앱 아이콘">
</p>

<h1 align="center">SwapDesk</h1>

<p align="center">
  <strong>Claude Code와 Codex 계정을 한 Mac에서, 하나의 작업 공간으로.</strong><br>
  계정마다 로그인은 따로 두고, 남은 한도를 미리 확인하고, 다른 계정에서도 같은 대화를 이어 가세요.
</p>

<p align="center">
  <a href="https://github.com/kclinkai/swapdesk/releases/latest"><img alt="macOS용 다운로드" src="https://img.shields.io/badge/Download_for_macOS-14b8a6?style=for-the-badge&logo=apple&logoColor=white"></a>
  &nbsp;
  <a href="https://swapdesk.app"><img alt="swapdesk.app 방문" src="https://img.shields.io/badge/swapdesk.app-111827?style=for-the-badge&logo=safari&logoColor=white"></a>
</p>

<p align="center">
  <img alt="버전 0.3.31" src="https://img.shields.io/badge/version-0.3.31-14b8a6?style=flat-square">
  <img alt="macOS 13 이상, Apple Silicon" src="https://img.shields.io/badge/macOS-13%2B%20%C2%B7%20Apple%20Silicon-111827?style=flat-square&logo=apple">
  <img alt="무료" src="https://img.shields.io/badge/price-Free-16a34a?style=flat-square">
  <a href="LICENSE"><img alt="MIT 라이선스" src="https://img.shields.io/badge/license-MIT-2563eb?style=flat-square"></a>
  <img alt="영어, 중국어 간체, 한국어" src="https://img.shields.io/badge/languages-English%20%C2%B7%20%E7%AE%80%E4%BD%93%E4%B8%AD%E6%96%87%20%C2%B7%20%ED%95%9C%EA%B5%AD%EC%96%B4-4b5563?style=flat-square">
</p>

<p align="center">
  <a href="https://swapdesk.app">홈페이지</a> ·
  <a href="#설치">설치</a> ·
  <a href="#기능">기능</a> ·
  <a href="#개인정보와-데이터">개인정보</a> ·
  <a href="#자주-묻는-질문">FAQ</a> ·
  <a href="README.md">English</a>
</p>

<picture>
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/dashboard-ko-light.png">
  <img alt="네 개의 예시 계정과 남은 한도, 리셋 시각을 보여 주는 SwapDesk 대시보드" src=".github/assets/dashboard-ko-dark.png">
</picture>
<p align="center"><sub>예시 데이터 · Claude Code와 Codex 계정 네 개를 한 화면에서</sub></p>

---

## 왜 SwapDesk인가요

개인 요금제와 팀 계정, 고객사별 계정처럼 Claude Code나 Codex 계정을 여러 개 쓰면 매번 같은 일이 반복됩니다. 로그아웃했다가 다시 로그인하고, 어느 계정에 사용량이 남았는지 짐작하고, 하던 대화를 놓칩니다.

SwapDesk는 이 번거로운 관리를 대신해 주는 macOS 앱입니다.

- **계정마다 프로필 하나.** 계정마다 공식 CLI 로그인을 각자의 폴더에 따로 둡니다. 복사하거나 섞지 않습니다.
- **남은 한도를 한눈에.** 모든 계정의 5시간·주간·Fable 한도와 정확한 리셋 시각을 한 화면에서 봅니다.
- **계정을 바꿔도 이어지는 작업.** 같은 서비스의 계정들은 이 Mac에서 설정과 대화를 함께 씁니다. 작업을 다른 계정으로 옮겨 그대로 이어 갈 수 있습니다.
- **실제 사용 분석.** CLI가 남기는 로컬 기록으로 프로젝트·계정·모델·날짜별 토큰과 API 환산 비용을 봅니다.

**무료**이고 **오픈소스(MIT)**이며 전부 내 Mac에서 동작합니다. SwapDesk 회원가입도, SwapDesk 클라우드도 없습니다.

## 기능

### 계정: 로그인은 따로, 관리는 한곳에서

<picture>
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/accounts-light.png">
  <img alt="Personal, Research, Studio, Side Projects 계정이 있는 SwapDesk 계정 목록" src=".github/assets/accounts-dark.png">
</picture>

- Claude Code나 Codex 계정을 알아보기 쉬운 이름으로 추가합니다. SwapDesk가 `~/.claude-personal`, `~/.codex-studio`처럼 계정 전용 폴더를 만듭니다.
- 로그인은 **공식 CLI**가 처리합니다(**로그인 연결**). 이미 쓰던 CLI 계정을 그대로 추가할 수도 있습니다(**원래 CLI 계정 추가**).
- 작업을 시작하거나 리셋권을 쓰기 직전에, 실제 로그인이 추가한 계정과 같은지 확인합니다. 다르거나 확인할 수 없으면 요청을 멈춥니다.
- **목록에서 제거**는 그 계정에 대한 SwapDesk 기록만 지웁니다. 계정 폴더, 대화, 사용 기록은 그대로 남으며, **계정 추가**에서 그 폴더를 다시 연결할 수 있습니다. 터미널 기본 계정이었다면 다음 터미널 기본 계정을 고르거나 원래 CLI로 실행되게 할 수 있습니다.

### 대시보드: 시작하기 전에 남은 양부터

- 모든 계정의 **5시간**, **주간**, **Fable** 남은 한도와 리셋 시각을 내 Mac의 시간대로 보여 줍니다.
- **5시간**이나 **주간** 열 제목을 누르면 남은 한도가 많은 순·적은 순으로 정렬합니다. **주간**은 **주간 리셋 가까운 순**으로도 정렬해, 곧 리셋되는 한도부터 쓸 수 있습니다.
- 서비스, 연결 상태, 자동 개시, 부족한 한도로 거르거나 이름·이메일로 검색합니다.
- **CLI 시작 가능**에는 이 Mac에서 CLI·로그인·서비스 조건을 모두 갖춘 계정 수가 표시됩니다. 숫자를 누르면 그 계정만 봅니다.
- 사용량은 서비스가 알려 준 값만 표시합니다. 읽지 못한 값은 0이 아니라 **조회 필요**나 **조회 실패**로 보여 줍니다.

### 작업 세션: 다른 계정에서 같은 대화를 이어서

- **새 작업**에서 계정과 프로젝트 폴더를 골라 앱 안의 터미널로 공식 CLI를 실행합니다.
- 같은 서비스의 계정들은 이 Mac에서 대화 저장소를 함께 씁니다. **다른 계정으로 전환**으로 작업을 같은 서비스의 다른 계정으로 옮겨 같은 대화를 이어 갑니다.
- **이어가기**는 그 계정의 가장 최근 작업을 다시 엽니다. **빠른 이동**(`⌘K`)으로 메뉴·계정·세션·최근 프로젝트를 찾습니다.
- Claude Code와 Codex 사이에서는 대화를 옮기지 않습니다. 두 기록이 서로 다르면 합치지 않고 멈춘 뒤 둘 다 보존합니다.

### 사용량·비용: 토큰이 어디에 쓰였는지

<picture>
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/usage-ko-light.png">
  <img alt="프로젝트별 최근 7일 예시 토큰과 API 환산 비용" src=".github/assets/usage-ko-dark.png">
</picture>

- 각 CLI가 원래 남기는 로컬 사용 기록을 읽기만 합니다. SwapDesk 밖에서 실행한 작업과 설치 전 기록도 포함됩니다.
- 기간·서비스·계정·프로젝트·모델·기기·대화별로 나눠 보고, 일별 추세와 최대 6개 항목 비교를 그래프로 봅니다.
- 비용은 날짜별 공식 API 가격표나 직접 저장한 가격으로 계산한 **API 환산 추정치**입니다. 이전 가격표도 고를 수 있습니다. 구독료나 실제 청구액이 아니며, 가격을 모르는 사용량은 $0이 아니라 알 수 없음으로 표시합니다.
- **CSV 저장**으로 최대 10,000건을 내보냅니다. CSV에는 전체 경로와 대화 ID가 들어가지 않습니다.

<picture>
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/comparison-light.png">
  <img alt="예시 프로젝트의 일별 API 환산 비용 비교" src=".github/assets/comparison-dark.png">
</picture>

### 공통 CLI 설정과 터미널 연동

- **공통 CLI 설정**에서 서비스마다 모델·추론 수준 같은 기본값을 한 번에 정하고, 원하는 계정만 예외로 둡니다. 프로젝트 설정, 명령줄 옵션, 조직 정책이 먼저 적용됩니다.
- **터미널 연동**(zsh·bash·fish)을 켜면 새 터미널에서 그냥 `claude`, `codex`를 실행해도 SwapDesk에서 고른 터미널 기본 계정을 씁니다. 이미 실행 중인 CLI의 계정은 바뀌지 않습니다.
- Claude 상태줄에 현재 계정과, 서비스가 알려 준 모든 한도의 리셋 시각이 표시됩니다.
- **터미널 연동 끄기**로 언제든 원래 CLI 방식으로 돌아갈 수 있습니다.

### 자동 개시와 리셋권

- **자동 개시**는 리셋 직후(Claude는 5시간, Codex는 주간) 짧은 메시지를 보내 다음 사용 구간을 시작합니다. 이 메시지도 사용량을 씁니다. SwapDesk가 실행 중이고 Mac이 깨어 있을 때만 동작하며, 전송 결과가 불확실하면 무작정 다시 보내지 않고 예약을 멈춥니다.
- **리셋권**은 확인된 Codex 잔액을 보여 주고, 사용자가 확인한 뒤에 사용합니다. 결과를 확인하지 못한 사용 요청은 대기 상태로 남고, 원래 요청 키로 다시 시도합니다. Claude 리셋권은 SwapDesk에 기록하고, 실제 사용은 공식 사용량 화면에서 합니다.

### 매일 쓰기 좋게

- **Codex 대화 저장 공간**: Codex 대화가 쓰는 디스크 공간을 확인하고, 보존 기간과 위치별 자동 삭제(기본 꺼짐)를 설정합니다.
- **여러 Mac 연결**(선택, 기본 꺼짐): Tailscale로 연결된 Mac끼리 5분 동안만 유효한 일회용 코드로 연결하고, 계정·사용량·실행 중인 작업을 함께 비교합니다.
- **내장 도움말**: 검색할 수 있고, 인터넷 없이 동작하며, 용어집을 포함합니다.
- **3개 언어**: 영어, 중국어 간체, 한국어. 계정 이름, 대화, CLI 출력은 번역하지 않습니다.
- **키보드 중심**: 빠른 이동, 페이지 단축키, 라이트·다크 테마, 화면 읽기 프로그램용 터미널 설정을 지원합니다.
- **자동 업데이트**: 새 버전을 백그라운드에서 확인·다운로드하고, **재시작하여 업데이트**를 눌렀을 때만 설치합니다. 설정에서 끌 수 있습니다.

<picture>
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/help-light.png">
  <img alt="검색할 수 있는 SwapDesk 내장 도움말" src=".github/assets/help-dark.png">
</picture>

## 설치

**필요 환경**

- Apple Silicon(M1 이상) Mac, macOS 13 Ventura 이상
- 공식 [Claude Code](https://code.claude.com/docs/en/setup) CLI, [Codex](https://developers.openai.com/codex/cli/) CLI 중 하나 또는 둘 다(따로 설치). Claude 한도 표시와 자동 개시에는 Claude Code 2.1.273 이상이 필요합니다.
- 사용할 서비스의 계정

**설치 방법**

1. [최신 릴리스](https://github.com/kclinkai/swapdesk/releases/latest)나 [swapdesk.app](https://swapdesk.app)에서 `SwapDesk-mac-arm64.zip`을 내려받습니다.
2. 압축을 풀고 **SwapDesk.app**을 **응용 프로그램** 폴더로 옮깁니다.
3. SwapDesk를 엽니다. 설치된 CLI를 자동으로 찾습니다. 특정 실행 파일을 쓰려면 **설정 → CLI 연결**에서 고르세요.

## 시작하기

1. **계정 추가**: **계정 추가**에서 Claude Code나 Codex를 고르고 `personal`, `work`처럼 이름을 정한 뒤 창 아래의 **계정 추가**를 누릅니다.
2. **로그인**: **로그인 연결**을 눌러 공식 CLI 로그인을 마치거나, 이미 쓰던 CLI 계정을 추가합니다.
3. **작업 시작**: **새 작업**에서 계정과 프로젝트 폴더를 확인하고 **작업 시작**을 누릅니다.
4. **평소 쓰는 터미널에서도**(선택): **터미널 연동**에서 셸을 고르고 켭니다. 이후 새 터미널의 `claude`, `codex`가 터미널 기본 계정으로 실행됩니다.

### 단축키

| 단축키 | 동작 |
| --- | --- |
| `⌘K` | 빠른 이동: 메뉴·계정·세션·최근 프로젝트 찾기 |
| `⌘Enter` | 빠른 이동에서 고른 계정이나 프로젝트로 새 작업 준비 |
| `⌘N` | 새 세션 |
| `⇧⌘R` | 전체 계정 새로고침 |
| `⌘1` – `⌘8` | 사이드바 순서대로 페이지 이동 |
| `⌘,` | 설정 |

## 개인정보와 데이터

SwapDesk에는 자체 회원가입이나 클라우드 서비스가 없습니다. 다른 Mac을 연결하지 않는 한, 저장하는 모든 데이터는 내 Mac에만 있습니다.

| 데이터 | 저장 위치 | 참고 |
| --- | --- | --- |
| 로그인 정보 | 계정별 CLI 폴더 또는 키체인 | 공식 CLI가 관리하며 SwapDesk는 복사하거나 보내지 않습니다. Claude 로그인 토큰은 읽지도 않습니다. 한도는 Claude Code가 자체 로그인으로 확인합니다. Codex 로그인 파일은 바뀌었는지 알아보려고 이 Mac 안에서만 비교합니다. |
| 대화와 일반 설정 | `~/.swapdesk` 안의 서비스별 공통 저장소 | 이 Mac에서 같은 서비스의 계정들이 함께 씁니다. |
| 사용 기록 | `~/.swapdesk` 안의 로컬 데이터베이스 | 토큰 수, 모델, 시각, 계정·프로젝트 이름, ID, 작업 폴더. 프롬프트·응답·로그인 정보는 없습니다. |
| 연결한 Mac | 내가 허용한 Mac만 | 계정 이름·이메일, 사용량, 실행 중인 작업, 과거 사용 기록. 프롬프트·응답·로그인 정보·원격 조작은 없습니다. |

SwapDesk는 자기가 실행한 CLI만 종료하고, 원래 CLI의 로그인은 바꾸지 않습니다.

## 자주 묻는 질문

<details>
<summary><strong>SwapDesk가 사용 한도를 늘리거나 우회하나요?</strong></summary>

아니요. 서비스가 알려 주는 한도를 보여 주고 계정 선택을 돕습니다. 모든 요청은 그 계정의 요금제 한도에서 차감됩니다.
</details>

<details>
<summary><strong>사용량·비용 화면의 금액이 실제 청구액인가요?</strong></summary>

아니요. 공식 API 가격으로 계산한 API 환산 추정치입니다. 구독 요금제는 다르게 청구됩니다.
</details>

<details>
<summary><strong>Claude 대화를 Codex에서 이어 갈 수 있나요?</strong></summary>

아니요. 대화는 같은 서비스의 계정끼리만 이어집니다.
</details>

<details>
<summary><strong>지금 쓰는 CLI 설정이 바뀌나요?</strong></summary>

기존 CLI 로그인은 그대로 둡니다. 계정으로 연결해 쓸 수 있고, 터미널 연동은 선택입니다. **터미널 연동 끄기**로 언제든 원래 방식으로 돌아갈 수 있습니다.
</details>

<details>
<summary><strong>SwapDesk를 지우려면 어떻게 하나요?</strong></summary>

1. 앱과 터미널에서 실행 중인 작업을 모두 종료합니다.
2. **터미널 연동 → 완전 분리·삭제 준비**에서 무엇이 어디에 남는지 확인하고 분리합니다. 공통 대화와 설정은 각 서비스의 기본 폴더 아래 `swapdesk-workspace-…` 폴더로 옮겨지고, 계정 폴더와 로그인은 그대로 남습니다.
3. 같은 화면에서 **셸 연동만 제거**를 누릅니다. `.zshrc` 같은 셸 설정 파일에서 SwapDesk가 추가한 부분만 지웁니다. 분리만 하면 이 부분은 남습니다.
4. SwapDesk를 종료하고 Finder에서 앱을 휴지통으로 옮깁니다.

분리하지 않았다면 `~/.swapdesk`를 지우지 마세요. 계정이 함께 쓰는 대화의 원본이 이 폴더에 있습니다.

다시 쓰고 싶으면 앱을 열고 같은 화면에서 **SwapDesk에 다시 연결**을 누르세요. 분리한 동안 추가한 대화도 함께 이어집니다.
</details>

<details>
<summary><strong>앱에 문제가 생긴 뒤 CLI가 실행되지 않아요.</strong></summary>

SwapDesk의 보조 프로그램으로 공식 CLI를 바로 실행하세요.

```sh
~/.swapdesk/bin/swapdesk-native claude      # 원래 CLI 계정으로 Claude Code를 한 번 실행
~/.swapdesk/bin/swapdesk-native codex       # 원래 CLI 계정으로 Codex를 한 번 실행
~/.swapdesk/bin/swapdesk-native --disable   # 재시작한 뒤에도 새 CLI를 원래 방식으로 실행
```

`--disable` 뒤에 `claude`나 `codex`를 붙이면 그 서비스만 바꿉니다. 보조 프로그램도 실행되지 않으면 새 터미널에서 `type -a claude` 또는 `type -a codex`로 공식 설치 경로를 찾아 그 절대 경로로 실행하세요.
</details>

<details>
<summary><strong>Anthropic이나 OpenAI가 만든 앱인가요?</strong></summary>

아니요. SwapDesk는 KCLINKAI의 독립 프로젝트이며 Anthropic이나 OpenAI와 제휴하거나 보증을 받지 않았습니다.
</details>

## 소스에서 빌드하기

macOS Command Line Tools, [`.nvmrc`](.nvmrc)의 Node.js 버전, [`package.json`](package.json)의 `packageManager`에 적힌 npm 버전이 필요합니다. 빌드가 체크아웃한 커밋을 기록하므로 Git 저장소에서 빌드하세요.

```bash
git clone https://github.com/kclinkai/swapdesk.git
cd swapdesk
nvm use        # 또는 .nvmrc의 Node.js 버전 설치
npm ci
npm run build
npm start
```

개발 중에는 `npm run dev`를 쓰세요. 소스를 고친 뒤에는 `npm start` 전에 `npm run build`를 다시 실행하세요.

### 테스트

```bash
npm test                 # 단위·통합 테스트
npm run test:ui          # Electron 화면 시나리오(창이 열림)
npm run test:ui -- --headless
```

- **예시 데이터 테스트**(`npm test`, `npm run test:ui`)는 임시 앱 폴더, 예시 데이터, 테스트 전용 CLI를 씁니다. 서비스에 접속하지 않습니다.
- **로컬 CLI 점검**(`npm run test:native:offline -- --codex <경로> --claude <경로>`)은 설치된 CLI를 가짜 기록으로 실행하고 서비스 통신은 막습니다.
- 실제 로그인, 사용량 조회, 유료 요청, 리셋권 사용, 서명된 업데이트 같은 **실제 서비스 동작**은 위 검사로 확인되지 않으며, 실제 계정과 서명된 릴리스가 필요합니다.

## 라이선스

SwapDesk는 [MIT 라이선스](LICENSE)로 배포됩니다. 의존성과 글꼴은 각자의 라이선스를 따르며, 앱 배포본에 해당 고지가 포함됩니다.

Claude와 Claude Code는 Anthropic의 상표이고, Codex와 ChatGPT는 OpenAI의 상표입니다. SwapDesk는 독립 프로젝트이며 두 회사와 제휴하거나 보증을 받지 않았습니다.

<p align="center">
  <a href="https://swapdesk.app">swapdesk.app</a> · Made by KCLINKAI
</p>
