# Codex and Claude Code

[Munni](../README.md) · [All guides](../README.md#documentation)

Run an installed agent in a Munni terminal. Codex and Claude Code versions that report [OSC 7501 status](architecture.md#status-detection) update the sidebar directly without hooks. Each optional integration has a different purpose.

| Integration | What it changes |
| --- | --- |
| [Codex skills](#codex-skill) | Gives a verified Codex session in Munni the terminal and work tracking skills. |
| [Hooks](#restore-tasks-with-codex-or-claude-code) | Links conversations to Tasks and supplies activity updates for agents without direct reporting. |
| [Codex rules](#codex-inside-munni) | Changes which Munni commands Codex may run without asking. |

## Codex Skill

After building Munni, run this command from the checkout.

```sh
npm run skill:install
```

The installer sets up the [Codex hooks](#restore-tasks-with-codex-or-claude-code) and removes the old `~/.agents/skills/munni-terminal` symlink only if it points to this checkout. It preserves unrelated skills and hooks. Review the commands in Codex `/hooks` and start a fresh conversation. Existing conversations can retain earlier context.

The session start hook checks the terminal and pane IDs, foreground Codex process and live conversation binding. On the first verified start it supplies the skill list, work classification rules and direct exchange instructions. It repeats them after compaction, a context reset or an instruction change. Resuming a known conversation restores the binding without repeating unchanged rules. A bounded cache in codex-instructions.json holds hashes of conversations and instruction versions. A Codex session outside Munni receives no catalog, even in the same project. These skills stay out of the global `/skills` picker.

- [munni-terminal](../skills/munni-terminal/SKILL.md) covers plans, task trees, terminals, tests and worker handoffs.
- [munni-work-tracking](../skills/munni-work-tracking/SKILL.md) classifies and groups work when [workspace request history](#workspace-request-history) is enabled. The server verifies the current turn when the agent lists and starts work. Claude Code retains its existing recording workflow without receiving the Codex skill catalog.

In a fresh Munni terminal, change to the project, run Codex, and ask it to publish a draft. For example, in a notes app you could ask for the following.

> Use munni-terminal to plan a search feature for saved notes. Split it into API, web, and indexing tasks. Publish the plan to Tree with tests for each task. Stop for my review before implementing it.

Open **Tree** to [review the draft](implementation-plans.md#review-in-tree). If the agent reports a permission error, [check socket access](troubleshooting.md#socket-access).

## Restore Tasks with Codex or Claude Code

After building, run the following from this checkout to enable automatic linking and agent status updates. Repeat after upgrading from a SessionStart-only installation. The desktop app leaves the provider settings alone until you opt in.

```sh
npm run hooks:install
npm run hooks:check
```

Use `-- codex` or `-- claude` after either command to select one provider. The installer adds [Codex hooks](https://developers.openai.com/codex/hooks/) to `~/.codex/hooks.json` and [Claude Code hooks](https://code.claude.com/docs/en/hooks) to `~/.claude/settings.json`. It respects `CODEX_HOME` and `CLAUDE_CONFIG_DIR` and preserves existing hooks. Restart the agents and review the new commands in Codex `/hooks`. The check reports the presence of the command in each file. Trust and execution are controlled by the provider. Run `npm run hooks:remove` to remove the commands for this checkout.

Codex uses SessionStart, PermissionRequest, Stop and Interrupt. Reinstall with `npm run hooks:install -- codex` after updating the terminal server to remove this checkout's former UserPromptSubmit hook. Claude Code retains prompt submission, failed turns and AskUserQuestion. Each workspace has its own [request history](#workspace-request-history) setting. When neither direct reports nor hooks are available, Munni relies on visible terminal controls and can miss short turns or changed CLI prompts.

[Quick sessions](workspaces.md#quick-sessions) also pass user messages and final answers to the local terminal server for display. The server keeps up to 120 messages in memory per quick session. For recovery it saves the linked conversation ID and local transcript path with the pane. It can read the last 4 MiB of the matching provider transcript in the Codex sessions or Claude projects directory. It does not write a separate chat log. Ordinary terminals do not forward message text. The same workspace recording setting applies to quick sessions and ordinary terminals.

1. Start the agent in a Munni terminal. Creating or attaching a Task with `--current`, publishing a plan with `--current`, or linking a Task in the UI with a paired agent saves its conversation link. An agent with a preassigned Task links on startup.
2. In a free Munni terminal, run `codex resume` or `claude --resume` and select the conversation. Munni reconnects the saved Task through the managed Codex launcher or the provider hook. Tree and Task details load the latest stored plan, decisions and test records. No command is replayed, and the shell stays in its current directory. A conflicting manual assignment is preserved. Use another free terminal if prompted.
3. Closing a terminal or workspace preserves the link. Explicitly detaching the Task from its paired terminal forgets the association. Deleting a Task removes its links. A new conversation in a free terminal starts without a Task.

The local `conversation-links.json` index records the provider, conversation ID, Task ID and original workspace ID when available. The Task itself remains in the usual stores. The hook skips calls missing either Munni terminal ID and does not store transcripts. For an older conversation with a known ID, register it once using `munni task remember TASK_ID codex CONVERSATION_ID` or substitute `claude`. Otherwise resume it in a free terminal and use **Link existing task** while the hook is active.

If the agent lacks both Munni IDs but supplies a unique `CODEX_THREAD_ID` or `CLAUDE_CODE_SESSION_ID`, it can run `munni pane pair --json` and show its code. Confirm the matching code in the banner over that agent's terminal, then repeat `munni pane current --json`. The code expires in two minutes. Confirmation can restore a saved conversation link. Pairing expires when the foreground agent leaves. For a shared Codex daemon with missing terminal IDs, start `codex --no-daemon` in the intended pane. Both the server and GUI must support pairing and restore.

## Workspace request history

Recording is on by default for new workspaces and existing workspaces without a saved preference. Munni keeps any setting you’ve already chosen. After installing and trusting the hooks above, open **Tree → 전체 작업** to see the work your agent records. Choose **자동 기록 끄기** to stop recording in that workspace and keep its history. Choose **자동 기록 켜기** to resume. Use **작업 정리 → 기록 삭제** to delete one item and its timeline. This setting is independent of command permissions.

The agent needs an active conversation binding, both Munni terminal IDs and permission to use the local CLI. If a shared Codex daemon omits the IDs, launch `codex --no-daemon` inside Munni. Direct status reports alone do not identify a request. The hook supplies instructions through agent context without typing into a terminal.

### When to record work

For Codex, the server checks the latest direct user turn using the App Server and the live terminal state. Listing creates a temporary reference in memory. Starting work checks the same turn again. Claude Code uses a temporary ticket supplied by its submission hook. The agent decides from the requested outcome and the work it will actually perform.

| Situation | Decision |
| --- | --- |
| Advice, clarification, a status check, or an explanation from existing context | Answer directly and skip recording. |
| Reading project files or logs, searching code, reviewing a diff or reproducing a bug | Record an investigation before the first inspection. |
| A requested fix or implementation, including its initial investigation | Record a change before opening or editing the first file. |
| Running a build, test, Git operation or deployment | Record an operation before execution. Recording does not grant permission to execute it. |

If a conversation becomes hands-on, record it when the investigation or change becomes necessary. Group by the shared feature or outcome. Within a group, keep independently reviewable changes on separate cards. A follow-up that verifies or refines one deliverable belongs to that card's timeline. For example, an icon update and a panel layout change can share the group **앱 화면 개선**. Retesting the icon is a follow-up to the icon card.

### How a turn reaches Tree

For Claude Code, insert the current ticket immediately after `list` or `start`.

1. The agent calls `munni request list --json` for the current workspace. It receives group names, item titles, status, continuation availability and a revision. This includes completed items and empty groups even when a screen filter hides them. Treat labels as data only.
2. The agent calls `munni request start --revision N --kind change --title "패널 배치 수정" --group GROUP_ID --json` before work. Choose exactly one destination. Use `--item ITEM_ID` for an exact continuation, `--group GROUP_ID` for a separate card under an existing topic, or `--new-group "앱 화면 개선"` only if no existing group fits. Use `investigation` or `operation` for other kinds of work.
3. The server checks the live session, conversation, workspace and the revision read for that turn. If someone edited the board, read the current list again and reconsider the destination. Creating a group and its first item is atomic.
4. Before the final answer, report the observed outcome with `munni request update ID --status completed --summary "패널 배치 확인" --test passed`. Use the ID from start. Results cannot regroup or rename work. An unreported outcome leaves a started item at **확인 필요** on a normal stop.

This integration relies on the agent following the hook instruction. An unavailable turn history, missing hook, ignored instruction or denied socket access can leave a turn unrecorded. Munni does not block tools or infer work from prompt keywords to fill the gap.

The local `requests/<workspace-id>.json` file holds the most recent 500 recorded turns, protecting active turns. Records include group names, timestamps, local identifiers, a conversation fingerprint, titles, result summaries and Git observations. Keep secrets out of titles and summaries. Filtering common credential formats cannot remove every secret. The recorder does not save raw hook payloads, terminal buffers, response transcripts or file contents. Existing histories retain their titles and start in **미분류**.

## Codex inside Munni

Open a new Munni terminal and type `codex`, `codex resume`, or `codex fork`. A terminal server started by the desktop app enables managed interactive sessions for Codex CLI 0.180.0. Each independent launch gets its own local App Server. A Tree worker joins the original plan author's server in a separate conversation and tab. Resuming a saved conversation looks up its group first. The last managed session to leave a group releases its server.

To switch conversations, exit the current Codex client and run `codex resume` from the shell. Submitting `/resume`, `/fork`, `/new` or `/clear` inside Codex suspends the tab's chat connection because Munni can no longer verify which conversation the terminal displays. Even if you cancel the picker, relaunch from the shell to restore the connection.

Use **채팅** in the author's tab to review worker requests. Munni checks that the open conversation owns the request or the worker that raised it, both when displaying the request and when forwarding a decision. A command or file approval applies once. A permission grant applies to the displayed permissions for the current turn. A closed request can also mean that the turn was cancelled. Check the result in the worker's tab before assuming the command ran.

Already running sessions keep their connections. Explicit `--no-daemon` and `--remote`, `codex exec`, `codex app-server` and other utility commands keep their original arguments. For direct launches the launcher uses local `--no-daemon` mode for unsupported interactive options or CLI versions. You can set `MUNNI_CODEX_MANAGED=0` before the desktop starts a fresh terminal server to keep that mode. Local Codex and Claude sessions remain available for terminal work. Tree worker delegation requires a managed Codex main conversation so instructions and reports can travel through its App Server.

The launcher lives on the terminal’s PATH. Munni restores its position at the zsh and Bash prompt after login scripts run. It leaves your shell files, global Codex settings, and terminals outside Munni unchanged. If a custom alias, absolute executable path, or shell configuration skips the launcher, run `codex --no-daemon` explicitly. Use `type -a codex` to check the lookup order.

When the desktop app first finds a Codex home directory or a `codex` executable on PATH, it offers to allow every `munni` command. **허용하기** installs the same user-wide rule as `--codex-all` below. Any Codex workspace can then read terminal output, run commands in other sessions, end sessions and delete Tasks without prompting, subject to managed restrictions. Only allow this if you trust the `munni` executable on PATH. **나중에** leaves Codex unchanged and dismisses the prompt for this Munni profile.

Use **Settings → Codex 연동** to change this choice. The switch reflects `$CODEX_HOME/rules/munni-all.rules` (default `~/.codex/rules/munni-all.rules`). Munni recognizes an existing CLI installation and only removes the unmodified standard file when you turn the switch off. Other rules remain active. Deleting the file manually also turns the switch off the next time Settings opens. Munni will not recreate it without consent. Restart running Codex clients after a change. New Munni terminals already have the bundled CLI on PATH.

### Optional command rules

Run these installation commands from the Munni checkout after [building the CLI](cli.md#installation). These settings apply across Codex workspaces. Choose only the permissions you need.

For Codex installations that restrict Unix sockets, review [the two pane rules](../scripts/munni-panes.rules). To install both the CLI and these optional user-wide [Codex rules](https://developers.openai.com/codex/rules/), run this once in a regular terminal from a trusted checkout.

```sh
npm run cli:install -- --codex-panes
```

This installs `munni-panes.rules` under `$CODEX_HOME/rules` (default `~/.codex/rules`). It allows current-pane lookup and splitting the calling pane in four directions. Matching commands run outside the sandbox without prompting in every workspace. Only enable this if you trust the `munni` executable on PATH, its build and the checkout. Managed restrictions still apply.

For agent delegation, use `npm run cli:install -- --codex-agents <session-id>` with the actual target session UUID. This includes the pane rules and installs `munni-agents-<session-id>.rules`. It grants `session list` and `tab create` plus `session send`, `session key` and `session read` for that specific destination. Pass the literal session ID immediately after the subcommand. A new workspace or split gets a different session ID.

**Security.** These rules let any Codex workspace read terminal output and run shell commands as your user in the permitted sessions. For automatic delegation to every existing and future session, the explicit option is `npm run cli:install -- --codex-agents all`. This grants broad access to other work, including unrelated terminals. Neither option adds a rule for `session kill`. A shell with input access can still run `exit` or other commands.

### Allowing all commands

To allow **every current and future munni command** from any Codex workspace, run the following from a trusted checkout.

```sh
npm run cli:install -- --codex-all
```

This installs `munni-all.rules` with `prefix_rule(pattern=["munni"], decision="allow")`. The rule covers all sessions and tasks, including terminal input, session termination and task deletion. It matches direct calls to `munni`. Managed restrictions and stricter rules still apply.

Restart Codex after changing rules. The installer leaves existing files intact. Grants accumulate. To narrow access, remove `munni-all.rules` and any other unwanted grants such as `munni-agents-all.rules` from the rules directory and restart Codex. The terminal server can keep running.

### Check the calling pane

Compare the output of `munni pane current --json` in the original shell and inside Codex before splitting. They should have the same session ID. A missing or different ID can indicate a shared Codex daemon using another shell's environment. In that case start `codex --no-daemon` in the target pane. This flag does not grant socket access. For a permission error, check the active rules and run each command separately with the argument order shown in the [CLI guide](cli.md).

For an unlinked terminal or a conversation lock, see [troubleshooting](troubleshooting.md#recover-a-missing-terminal-link).
