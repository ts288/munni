<p align="center">
  <img src="assets/icon-ingeori/munni.png" width="84" alt="">
</p>

<h1 align="center">Munni</h1>

<p align="center">
  <strong>Plan, run, and review coding agents in one workspace.</strong><br>
  A desktop terminal for Codex and Claude Code on macOS and Linux.
</p>

<p align="center">
  <a href="README.ko.md">한국어</a> ·
  <a href="#getting-started">Start</a> ·
  <a href="docs/images/tour.webp">30s tour</a> ·
  <a href="#features">Features</a> ·
  <a href="#documentation">Docs</a>
</p>

![Munni showing three parallel tasks, a question from the indexing agent, and the API implementation plan](docs/images/tree.png)

The API is done, the search panel is in progress, and the indexing agent needs a decision.
**Should archived notes be indexed?** Open the agent’s terminal to reply, then check the API commit and test result from the same tree.

The screenshots and [animated tour](docs/images/tour.webp) show the Munni desktop app with sample project data.

## How it works

Ask your main agent to publish a plan. Review each task, comment on the proposed changes, and approve the revision you want to implement.
Munni shows which tasks can run together and which need to wait.

```mermaid
flowchart LR
    A[Review plan] --> B[Search API]
    A --> C[Search panel]
    A --> D[Note index]
    B --> E[Integrate]
    C --> E
    D --> E
    E --> F[Run tests]
    F -.-> G[Verify in Dev]
```

Tree workers receive instructions and report results through the plan author's Codex App Server. Select any worker to compare its plan with the local Git history and recorded checks.
If your project uses Docker Compose, you can also preview which services a Dev deployment will replace.

## Getting started

Build from source with **Node.js 22.12+**, Node development headers, a C compiler, and a C++17 compiler.

- **macOS** requires Command Line Tools, `curl`, and `unzip`. The first build downloads and verifies libghostty-vt.
- **Linux** requires libghostty-vt 1.1+ with headers and `pkg-config`. Use a graphical desktop to run the app.

```sh
git clone https://github.com/ts288/munni.git
cd munni
npm ci
npm start
```

1. Select **+** beside **workspaces** and change to your project directory in the new shell.
2. Start an installed `codex` or `claude` CLI. Select its entry under **Agents** to return to the terminal.
3. [Try a sample task tree](docs/getting-started.md#open-your-first-tree) in a fresh workspace or [set up the Codex skill](docs/agent-integration.md#codex-skill) to have Codex publish a plan.

Press **⌘ Shift Space** (**Ctrl Shift Space** on Linux) from another app to open a [quick session](docs/workspaces.md#quick-sessions). Pick a workspace to start Codex. The shortcut returns to that workspace’s last quick conversation. Choose a window position and default agent in **Settings…** (**⌘,**). Press **⌘ N** for a new session or **⌘ Enter** to send a message and hide the window. Answers require the [agent hooks](docs/agent-integration.md#restore-tasks-with-codex-or-claude-code).

Work history is on by default. Once you [connect agent hooks](docs/agent-integration.md#workspace-request-history), the agent groups investigations, edits and operations by topic under **Tree → 전체 작업**. It skips ordinary conversation. Choose **자동 기록 끄기** to stop recording in that workspace. **계획 상세** opens the existing task tree.

> [!IMPORTANT]
> The first-run Codex permission prompt is optional. Choose **나중에** (Later) to keep your settings.
> **허용하기** (Allow) lets Codex run all `munni` commands across workspaces, including reading other terminals, sending input, ending sessions, and deleting Tasks. [Review the access options](docs/agent-integration.md#codex-inside-munni).

## Features

<table>
  <tr>
    <td width="50%" valign="top">
      <h3>Find the agent that needs you</h3>
      <p>A hollow circle means idle, yellow means working, and red means a question or approval needs your attention. When Codex finishes, the dot turns green even if a question is still open. Reading the result clears the dot. You can still answer the question in chat. Pending approvals keep the dot red. Click a notification to open its terminal.</p>
      <img src="docs/images/agents.png" alt="Codex and Claude Code sessions with different activity indicators">
    </td>
    <td width="50%" valign="top">
      <h3>Pick up where you left off</h3>
      <p>Quit the app and return to the same running terminals while the local server stays up. Search saved workspaces by task or project.</p>
      <img src="docs/images/workspaces.png" alt="Saved workspaces with Switch and Restore actions">
    </td>
  </tr>
  <tr>
    <td valign="top">
      <h3>Review the plan before coding</h3>
      <p>Select a task in <strong>Tree</strong> to see the proposed changes and tests. Quote a paragraph to request a revision. Choose <strong>계획대로 구현</strong> to ask the main agent to start.</p>
      <img src="docs/images/plan.png" alt="Search API plan with pagination requirements and a test for tag filters">
    </td>
    <td valign="top">
      <h3>Compare the plan with local commits</h3>
      <p>Open <strong>Git</strong> to compare planned PRs and commits with the selected worker's local branch, changed file count, and commit graph.</p>
      <img src="docs/images/git.png" alt="Planned search API commit above the local branch and merge history">
    </td>
  </tr>
  <tr>
    <td valign="top">
      <h3>Verify the result</h3>
      <p>Expand a scenario in <strong>Tests</strong> to see its pass criteria, command, and exit code. New recorded changes can flag a previous pass for retesting.</p>
      <img src="docs/images/tests.png" alt="Passed tag search test with its preconditions, steps, and command result">
    </td>
    <td valign="top">
      <h3>Preview a local deployment</h3>
      <p>Approving implementation fixes the Docker build targets. Munni builds the images once integration is complete and tests pass. Review the services and images, then start local deployment yourself.</p>
      <img src="docs/images/dev.png" alt="Docker Compose preview showing API and web changing while the indexer and database stay up">
    </td>
  </tr>
</table>

## Documentation

| I want to… | Guide |
| --- | --- |
| Build Munni and open a sample tree | [Getting started](docs/getting-started.md) |
| Split panes, open links, copy text, or restore a workspace | [Workspaces and terminals](docs/workspaces.md) |
| Connect an agent, install hooks, or change permissions | [Codex and Claude Code](docs/agent-integration.md) |
| Publish a plan, review feedback, or dispatch workers | [Implementation plans](docs/implementation-plans.md) |
| Inspect a branch or integrate parallel work | [Git worktrees](docs/git-worktrees.md) |
| Run scenarios and review evidence | [Testing](docs/testing.md) |
| Configure or update a local Compose project | [Dev deployment](docs/dev-deployment.md) |
| Script sessions, Tasks, context, and worker reports | [CLI](docs/cli.md) |
| Understand the server, renderer, and local storage | [Architecture](docs/architecture.md) |
| Resolve socket, notification, or restore issues | [Troubleshooting](docs/troubleshooting.md) |

## Workspace recovery

If Munni reports a partial restore, check access to the missing directories and follow the [layout recovery steps](docs/troubleshooting.md#workspace-recovery).
**Stopping the terminal server ends all running sessions.** Save your work first.

## Development and contributing

```sh
npm test                # Run regression tests and type-check the renderer
npm run test:electron   # Exercise the desktop app in an isolated profile
npm run package         # Package for the current platform and architecture
```

See the [source layout](docs/architecture.md#source-layout), [build and packaging notes](docs/getting-started.md#build-test-and-package), and [commit conventions](AGENTS.md).
When proposing a change, describe the behavior it affects and how you verified it.
