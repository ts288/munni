# Codex and Claude Code

[Munni](../README.md) · [All guides](../README.md#documentation)

Run an installed agent in a Munni terminal. Codex and Claude Code versions that report [OSC 7501 status](architecture.md#status-detection) update the sidebar directly without hooks. Each optional integration has a different purpose.

| Integration | What it changes |
| --- | --- |
| [Codex skill](#codex-skill) | Links instructions for working with Tasks, plans and tests. |
| [Hooks](#restore-tasks-with-codex-or-claude-code) | Adds provider callbacks for session linking and activity updates. |
| [Codex rules](#codex-inside-munni) | Changes which Munni commands Codex may run without asking. |

## Codex Skill

From the Munni checkout, link the Skill into your user skills directory so Codex can discover it from any project or worktree and pick up updates from this checkout.

```sh
npm run skill:install
```

The installer links `~/.agents/skills/munni-terminal` to this checkout and leaves existing registrations intact. For project-only registration, place the link in that project's `.agents/skills/` instead. In Codex, run `/skills` and look for `munni-terminal`. Restart Codex if the new entry has not appeared.

In a fresh Munni terminal, change to the project, run Codex, and ask it to publish a draft. For example, in a notes app you could ask for the following.

> $munni-terminal Plan a search feature for saved notes. Split it into API, web, and indexing tasks. Publish the plan to Tree with tests for each task. Stop for my review before implementing it.

Open **Tree** to [review the draft](implementation-plans.md#review-in-tree). If the agent reports a permission error, [check socket access](troubleshooting.md#socket-access).

## Restore Tasks with Codex or Claude Code

After building, run the following from this checkout to enable automatic linking and agent status updates. Repeat after upgrading from a SessionStart-only installation. The desktop app leaves the provider settings alone until you opt in.

```sh
npm run hooks:install
npm run hooks:check
```

Use `-- codex` or `-- claude` after either command to select one provider. The installer adds [Codex hooks](https://developers.openai.com/codex/hooks/) to `~/.codex/hooks.json` and [Claude Code hooks](https://code.claude.com/docs/en/hooks) to `~/.claude/settings.json`. It respects `CODEX_HOME` and `CLAUDE_CONFIG_DIR` and preserves existing hooks. Restart the agents and review the new commands in Codex `/hooks`. The check reports the presence of the command in each file. Trust and execution are controlled by the provider. Run `npm run hooks:remove` to remove the commands for this checkout.

Both providers support session linking, prompt submission, permission requests, interruptions and turn completion. Claude also reports failed turns and AskUserQuestion. Submission and completion hooks send identifiers and state signals by default. When neither direct reports nor hooks are available, Munni relies on visible terminal controls and can miss short turns or changed CLI prompts.

[Quick sessions](workspaces.md#quick-sessions) also pass user messages and final answers to the local terminal server for display. The server keeps up to 120 messages in memory per quick session. For recovery it saves the linked conversation ID and local transcript path with the pane. It can read the last 4 MiB of the matching provider transcript in the Codex sessions or Claude projects directory. It does not write a separate chat log. Ordinary terminals do not forward message text.

1. Start the agent in a Munni terminal. Creating or attaching a Task with `--current`, publishing a plan with `--current`, or linking a Task in the UI with a paired agent saves its conversation link. An agent with a preassigned Task links on startup.
2. In a free Munni terminal, run the same provider and use `/resume` to select that conversation. The hook connects the saved Task to this terminal. Tree and Task details load the latest stored plan, decisions and test records. No command is replayed, and the shell stays in its current directory. A conflicting manual assignment is preserved. Use another free terminal if prompted.
3. Closing a terminal or workspace preserves the link. Explicitly detaching the Task from its paired terminal forgets the association. Deleting a Task removes its links. A new conversation in a free terminal starts without a Task.

The local `conversation-links.json` index records the provider, conversation ID, Task ID and original workspace ID when available. The Task itself remains in the usual stores. The hook skips calls missing either Munni terminal ID and does not store transcripts. For an older conversation with a known ID, register it once using `munni task remember TASK_ID codex CONVERSATION_ID` or substitute `claude`. Otherwise resume it in a free terminal and use **Link existing task** while the hook is active.

If the agent lacks both Munni IDs but supplies a unique `CODEX_THREAD_ID` or `CLAUDE_CODE_SESSION_ID`, it can run `munni pane pair --json` and show its code. Confirm the matching code in the banner over that agent's terminal, then repeat `munni pane current --json`. The code expires in two minutes. Confirmation can restore a saved conversation link. Pairing expires when the foreground agent leaves. For a shared Codex daemon with missing terminal IDs, start `codex --no-daemon` in the intended pane. Both the server and GUI must support pairing and restore.

## Codex inside Munni

Start the installed `codex` directly in the target pane. Munni passes the session identity to the shell and leaves shell startup files and Codex arguments alone. If a shell from an older build still shows `codex: function` for the old Munni launcher in `whence -w codex`, use `command codex` in that shell.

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
