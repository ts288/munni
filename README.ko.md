<p align="center">
  <img src="assets/icon-ingeori/munni.png" width="84" alt="">
</p>

<h1 align="center">Munni</h1>

<p align="center">
  <strong>여러 코딩 에이전트에게 작업을 나눠 맡기고, 계획부터 결과까지 한곳에서 검토하세요.</strong><br>
  Munni는 macOS와 Linux에서 Codex와 Claude Code를 함께 쓸 수 있는 데스크톱 터미널입니다.
</p>

<p align="center">
  <a href="README.md">English</a> ·
  <a href="#시작하기">시작하기</a> ·
  <a href="docs/images/tour.webp">30초 데모</a> ·
  <a href="#주요-기능">기능</a> ·
  <a href="#사용-가이드">가이드</a>
</p>

![세 작업을 병렬로 진행 중인 Munni 화면. 색인 담당 에이전트의 질문과 API 구현 계획이 함께 보입니다.](docs/images/tree.png)

검색 API는 완성됐고, 검색 화면은 아직 작업 중입니다. 색인 담당 에이전트가 “**보관한 노트도 색인에 넣을까요?**”라고 묻습니다.
트리에서 해당 터미널로 이동해 답하고, 같은 트리에서 API 담당자가 만든 커밋과 테스트 결과를 확인하세요.

스크린샷과 [30초 데모](docs/images/tour.webp)는 예시 프로젝트를 Munni 앱에 띄워 촬영했습니다.

## 작업 흐름

메인 에이전트에게 구현 계획을 등록해 달라고 요청하세요. 작업별로 변경 범위와 테스트 방법을 검토하고, 수정 의견을 남긴 뒤 구현할 버전을 승인합니다.
트리에서 동시에 시작할 수 있는 작업과 선행 작업을 기다려야 하는 작업을 확인할 수 있습니다.

```mermaid
flowchart LR
    A["계획 검토"] --> B["검색 API"]
    A --> C["검색 화면"]
    A --> D["노트 색인"]
    B --> E["변경 사항 통합"]
    C --> E
    D --> E
    E --> F["테스트 실행"]
    F -.-> G["Dev 환경 검증"]
```

Tree 작업자는 계획을 작성한 메인과 같은 Codex App Server에서 지시를 받고 결과를 보고합니다. 에이전트를 선택하면 계획과 실제 Git 이력, 테스트 결과를 함께 볼 수 있습니다.
Docker Compose를 쓰는 프로젝트라면 Dev 환경에 배포할 서비스도 미리 확인할 수 있습니다.

## 시작하기

소스에서 빌드하려면 **Node.js 22.12 이상**, Node 개발 헤더, C 컴파일러와 C++17 컴파일러가 필요합니다.

- **macOS**에서는 Command Line Tools, `curl`, `unzip`이 필요합니다. 첫 빌드 때 libghostty-vt를 내려받아 검증합니다.
- **Linux**에서는 libghostty-vt 1.1 이상과 개발 헤더, `pkg-config`가 필요합니다. 앱은 그래픽 데스크톱 환경에서 실행하세요.

```sh
git clone https://github.com/ts288/munni.git
cd munni
npm ci
npm start
```

1. **workspaces** 옆 `+`를 누르고 새 터미널에서 프로젝트 디렉터리로 이동하세요.
2. 설치한 `codex` 또는 `claude`를 실행하세요. **Agents** 목록에서 에이전트를 선택하면 해당 터미널로 돌아갑니다.
3. 새 워크스페이스에서 [예시 작업 트리](docs/getting-started.md#open-your-first-tree)를 열어 보세요. Codex에 계획 등록을 맡기려면 [Munni 스킬](docs/agent-integration.md#codex-skill)을 설치하세요.

다른 앱을 쓰다가 **⌘ ⇧ Space**(Linux는 **Ctrl Shift Space**)를 누르면 [빠른 세션 창](docs/workspaces.md#quick-sessions)이 열립니다. 처음에는 워크스페이스를 선택해 Codex를 실행하고, 다음부터는 해당 워크스페이스의 마지막 대화를 이어갑니다. **⌘,** 설정에서 창 위치와 새 세션의 기본 에이전트를 고를 수 있습니다. **⌘ N**으로 새 세션을 열고 **⌘ Enter**로 메시지를 전송한 뒤 창을 숨길 수 있습니다. 답변 표시에는 [에이전트 훅](docs/agent-integration.md#restore-tasks-with-codex-or-claude-code)이 필요합니다.

워크스페이스의 자동 기록은 기본으로 켜져 있습니다. [에이전트 훅](docs/agent-integration.md#workspace-request-history)을 연결하면 에이전트가 조사·수정·실행이 필요한 요청을 골라 **Tree → 전체 작업**에 주제별로 기록합니다. 직접 바꾼 그룹 이름과 작업 배치도 다음 분류에 반영됩니다. 워크스페이스별로 **자동 기록 끄기**를 선택할 수 있습니다. 기존 계획 트리는 **계획 상세**에서 열립니다.

> [!IMPORTANT]
> 처음 실행할 때 나오는 Codex 연동은 선택 사항입니다. **나중에**를 누르면 기존 설정을 유지합니다.
> **허용하기**를 누르면 모든 Codex 워크스페이스에서 `munni` 명령을 자동으로 허용합니다. 다른 터미널의 출력 읽기, 명령 입력, 세션 종료, 작업 삭제까지 포함하므로 [허용 범위](docs/agent-integration.md#codex-inside-munni)를 먼저 확인하세요.

## 주요 기능

<table>
  <tr>
    <td width="50%" valign="top">
      <h3>답변을 기다리는 에이전트 찾기</h3>
      <p>빈 원은 유휴 상태, 노란 원은 작업 중, 빨간 원은 질문 또는 승인 대기를 뜻합니다. Codex가 작업을 마치면 아직 답하지 않은 질문이 있어도 초록 원이 표시됩니다. 완료를 확인하면 빈 원으로 돌아가고, 질문에는 채팅에서 나중에 답할 수 있습니다. 권한 승인이 남아 있으면 빨간 원을 유지합니다. 알림을 누르면 해당 터미널이 열립니다.</p>
      <img src="docs/images/agents.png" alt="작업 상태가 서로 다른 Codex와 Claude Code 에이전트 목록">
    </td>
    <td width="50%" valign="top">
      <h3>하던 작업 이어가기</h3>
      <p>로컬 서버가 실행 중이면 앱을 껐다 켜도 같은 터미널에 다시 연결됩니다. 저장한 워크스페이스는 작업명이나 프로젝트로 찾을 수 있습니다.</p>
      <img src="docs/images/workspaces.png" alt="열려 있는 워크스페이스로 전환하거나 저장한 워크스페이스를 복원하는 화면">
    </td>
  </tr>
  <tr>
    <td valign="top">
      <h3>구현 전에 계획 검토하기</h3>
      <p><strong>Tree</strong>에서 작업을 선택해 변경 범위와 테스트 계획을 확인하세요. 문단을 인용해 수정을 요청하고, 검토가 끝나면 <strong>계획대로 구현</strong>을 누르세요.</p>
      <img src="docs/images/plan.png" alt="페이지당 결과 수와 태그 검색 테스트가 담긴 API 구현 계획">
    </td>
    <td valign="top">
      <h3>계획과 실제 커밋 비교하기</h3>
      <p><strong>Git</strong>에서 에이전트가 만들기로 한 PR과 커밋을 확인하세요. 그 아래에는 해당 작업의 로컬 브랜치, 변경 파일 수, 실제 커밋 이력이 표시됩니다.</p>
      <img src="docs/images/git.png" alt="검색 API의 커밋 계획과 실제 로컬 Git 그래프">
    </td>
  </tr>
  <tr>
    <td valign="top">
      <h3>테스트 결과 확인하기</h3>
      <p><strong>Tests</strong>에서 시나리오를 펼치면 통과 조건과 실행한 명령, 종료 코드를 볼 수 있습니다. 구현 변경을 기록하면 관련 테스트에 재검증이 필요하다는 표시가 뜹니다.</p>
      <img src="docs/images/tests.png" alt="태그 검색 테스트의 사전 조건, 실행 단계와 통과 결과">
    </td>
    <td valign="top">
      <h3>Dev 배포 대상 미리 보기</h3>
      <p>계획대로 구현을 누르면 Docker 빌드 대상이 정해집니다. 통합과 테스트가 끝나면 자동으로 빌드합니다. 교체할 서비스와 이미지를 확인한 뒤 직접 배포하세요.</p>
      <img src="docs/images/dev.png" alt="API와 웹만 교체하고 색인 서비스와 데이터베이스는 유지하는 배포 미리보기">
    </td>
  </tr>
</table>

## 사용 가이드

아래 상세 문서는 영어로 작성했습니다.

| 하고 싶은 일 | 문서 |
| --- | --- |
| 소스에서 빌드하고 예시 트리 열기 | [시작하기](docs/getting-started.md) |
| 화면 분할, 링크 열기, 텍스트 복사, 워크스페이스 복원 | [워크스페이스와 터미널](docs/workspaces.md) |
| 에이전트 연결, 훅 설치, 권한 변경 | [Codex와 Claude Code 연동](docs/agent-integration.md) |
| 계획 등록, 의견 반영, 하위 작업 배정 | [구현 계획](docs/implementation-plans.md) |
| 브랜치 확인과 병렬 작업 통합 | [Git worktree](docs/git-worktrees.md) |
| 시나리오 실행과 테스트 근거 확인 | [테스트](docs/testing.md) |
| 로컬 Compose 프로젝트 설정과 배포 | [Dev 배포](docs/dev-deployment.md) |
| 터미널 세션 관리와 작업 기록, 하위 에이전트의 결과 보고 | [CLI](docs/cli.md) |
| 서버와 화면 구성, 로컬 저장 방식 이해 | [아키텍처](docs/architecture.md) |
| 소켓, 알림, 세션 복원 문제 해결 | [문제 해결](docs/troubleshooting.md) |

## Workspace recovery

일부 터미널만 복원됐다면 먼저 기존 작업 디렉터리에 접근할 수 있는지 확인한 뒤 [레이아웃 복구 절차](docs/troubleshooting.md#workspace-recovery)를 따라 주세요.
**터미널 서버를 중지하면 실행 중인 모든 세션이 종료됩니다.** 먼저 작업을 저장하세요.

## 개발 및 기여

```sh
npm test                # 회귀 테스트와 렌더러 타입 검사
npm run test:electron   # 격리된 프로필에서 데스크톱 앱 테스트
npm run package         # 현재 운영체제와 CPU에 맞게 패키징
```

[소스 구조](docs/architecture.md#source-layout), [빌드와 패키징](docs/getting-started.md#build-test-and-package), [커밋 규칙](AGENTS.md)을 참고하세요.
변경을 제안할 때는 어떤 동작이 달라지는지, 어떻게 확인했는지 함께 적어 주세요.
