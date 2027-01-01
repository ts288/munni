# Munni CLI

[Munni](../README.md) · [All guides](../README.md#documentation)

New shells inside Munni already have `munni` on PATH. Use the installer below if you want to run commands from an external terminal. Start the desktop app first so the local server is available.

For interactive Codex CLI 0.180.0, type `codex` in a new Munni shell. The [managed launcher](agent-integration.md#codex-inside-munni) connects the terminal and chat to the same conversation. Use `codex --no-daemon` for a local session or `--remote` for your own server. Existing terminals keep their original mode. Use `munni pane current --json` in each agent to verify the live Task and pane.

## Installation

Build the CLI and link it into your user PATH from the repository root.

```sh
npm run build
npm run cli:install
munni session --help
```

The installer links `~/.local/bin/munni` to this checkout's `bin/munni` and leaves other installations intact. Keep the checkout in place. If needed, add `export PATH="$HOME/.local/bin:$PATH"` to your shell startup file and start a new shell. New Munni shells also receive the app's own `bin` directory. The command uses Node from PATH and connects to the same Unix socket as the desktop app. If you override `MUNNI_RUNTIME_DIR`, use the same absolute directory for both.

## Sessions

An external CLI can control ordinary shells it created on the current server. Linking a Task or starting an agent ends that access. Use the assigned Munni terminal for agent work.

The following example creates a new shell, sends a command, reads its output and ends that shell.

```sh
munni session list --json
id=$(munni session create --name backend --cwd "$PWD")
munni session rename "$id" "API implementation"
munni session send "$id" --enter 'printf "ready\n"'
munni session read "$id" --lines 40
munni session kill "$id"
```

Use `session send ID --enter` to submit text and Enter together in a single write. With `--paste --enter` the Enter follows the bracketed paste. Omitting `--enter` preserves the original input.

An agent can control only its assigned workers within its plan. For managed conversations a submitted follow-up goes to the verified worker conversation. Use [the chat card or the requesting terminal](workspaces.md#answer-a-worker-in-chat) to approve an action or answer a structured question. `session send`, `session key` and `context resolve` do not provide an approval API.

`send` writes text as supplied and does not append Enter. Use `--stdin` for piped or redirected input and `--paste` for interactive programs that support bracketed paste. `read` returns a recent bounded history even when the desktop app is closed. Text mode strips common ANSI sequences and treats carriage returns as line boundaries. `--raw` retains the terminal control sequences within the selected output. For full-screen applications, use the terminal view to inspect the active screen.

### Close selected sessions in a conversation

In a verified Munni conversation, [munni-session-close](../skills/munni-session-close/SKILL.md) uses `munni session inspect --json` to list every other terminal in that workspace, including split panes and earlier workers. Review the names, statuses and warnings before choosing. Closing ends the processes and discards terminal buffers. Saved Tasks, plans, test results and activity remain. A saved Task does not guarantee the conversation can resume.

After your decision, the agent runs `munni session close --review REVIEW_ID SESSION_ID ... --json` with only the selected IDs and checks the remaining sessions. The server rechecks the caller, workspace and targets before closing any of them. A changed selection, a second inspection or a server restart requires another review. This single use does not grant permission to read or write those terminals.

## Workspaces and panes

The CLI uses `munni tab` to manage workspaces. The `--tab` option, `tabId` field and `MUNNI_TAB_ID` variable refer to a workspace ID.

```sh
munni pane current --json
munni pane split --current --direction right --json --name "API worker"
munni pane list --tab "$tab_id" --json
munni pane focus "$pane_id"
munni pane close "$pane_id"

munni tab create --name "Review" --json
munni tab rename "$tab_id" "Code review"
munni tab list --task "$task_id" --json
munni tab focus "$tab_id"
munni tab close "$tab_id"
```

Run `munni pane --help` and `munni tab --help` for all options. Run `pane current` inside a Munni terminal. A running session with its view closed still returns its pane and Task IDs, with `"tabId": null`. Splitting requires an open view. From elsewhere, use `pane list` and pass an explicit `--pane ID` to split. The server resolves the current layout from `MUNNI_SESSION_ID`. The `MUNNI_PANE_ID`, `MUNNI_TAB_ID`, and `MUNNI_TASK_ID` values describe the placement at shell launch. General panes return `"taskId": null` in JSON.

Splitting starts a separate PTY to the right, left, above, or below the target on the same page. Splits inherit the target session’s Task. Pass `--task ID` to start a child in the same workspace. A new workspace always starts unlinked unless `--task ID` is specified. The `tab list --task ID` filter matches any open pane in a workspace. The working directory is the explicit `--cwd`, the Task's effective directory, or the source pane's initial directory for a general split. A general workspace created from the CLI uses the caller's working directory. A missing or inaccessible chosen directory fails creation. Both create and split return the pane, workspace, session, and Task IDs with `--json`. Use the returned `sessionId` with `session send`, `key`, and `read`.

The server holds open workspaces and layouts for its lifetime, including while the GUI is closed. The GUI restores that layout on reconnect and stores its own active selections and split sizes. CLI creation preserves the GUI's current selection. Use `pane focus` or `tab focus` to request selection in a connected GUI. With no open GUI window, the command reports that no request was delivered. `pane close` and `tab close` close views and leave the PTYs available. Use `session kill` to end a PTY and remove its pane.

## Tasks

Manage Tasks through the CLI. The project ID is the canonical absolute project directory. Select a session to view its Task in the right sidebar. Attaching or detaching keeps the pane, workspace and shell directory in place. Expand the Git panel’s worktree summary to compare the terminal launch directory with the Task directory. A manual Git connection affects only the view. Use `munni pane current --json` to compare `initialCwd`, `taskCwd` and the calling process’s `callerCwd`. Check the actual worktree and branch before editing.

```sh
parent=$(munni task create --project "$PWD" --title "Feature")
child=$(munni task create --parent "$parent" --title "Implementation")
session=$(munni session create --task "$child" --name "Implementation shell")
munni task show "$child" --json
# Use task.revision from the reviewed task show result.
munni task update "$child" --status in_progress --revision "$task_revision" --json
```

Run `munni task --help` for list, show, create, update, attach, detach, and delete. An unqualified top-level creation uses a matching known project or the current directory for an empty Task store. Use `--project` to select a different or ambiguous project. `--cwd` assigns an existing directory, and `task update --inherit-cwd` restores inheritance.

Task status updates require the Task revision. Keep the returned revision for the next update. A conflict requires reviewing the latest assignment. Earlier Task files load at revision 1.

## Context

The right panel remembers the selected section for each terminal and tree selection. **내가 할 일** collects requests across the active workspace. **Context** shows the selected task's goal, progress and recent decisions above its conversation history. Decisions and changes have separate filters.

### Record the design discussion

During refinement, [munni-discussion](../skills/munni-discussion/SKILL.md) links the conversation to the root Task. The agent reads `munni context show TASK --json` and saves one edit with `munni context branch TASK --revision N --edit-json JSON --json`. The discussion starts at revision 0 and has its own revision counter. Each edit is stored in the Munni data directory under `context/<original-worktree-hash>/<task-id>/discussion.json`. Moving implementation to another checkout leaves that history in place.

For example, return to an existing goal node with `munni context branch TASK --revision N --edit-json '{"currentId":"goal"}' --json`. Substitute the linked Task ID and latest discussion revision. Use the revision returned by each edit for the next one.

Use `--plan-json JSON` for a complete [plan update](implementation-plans.md). Supply each JSON document as a single quoted argument. In a shell, single-quote the JSON and encode apostrophes within values as `\u0027`. These commands need no shell redirects or temporary files. Arguments can appear in shell history and process listings. Keep sensitive data out of them. Use exactly one input source. Both commands still support `--stdin` and plans also accept `--file PATH` for larger documents. `--json` selects the output format.

**요청한 작업** keeps the user's original instructions in order above the discussion. Store each request with the branch command using `kind:"work-request"`, a stable ID, the goal as parent, a short title and summary bullets. Pass the saved `currentId` and link the relevant discussion branches in `relatedIds`, most useful first. Keep later decisions in the linked branches. Requests share the discussion's revision history and stay off the map.

Context shows the selected branch and up to three ancestors. Select a request to inspect its original requirements and follow its related discussion. **현재 위치로** returns to the active branch. **전체 보기** opens the map alongside the live terminal. Browsing leaves the discussion position unchanged. **터미널에 인용** inserts the selected question or title without submitting it. Publishing the plan adds Plan, Tests and Git. Confirming a plan alone leaves it waiting for an implementation request.

The agent records an exchange with `munni context turn TASK --question TEXT --answer TEXT [--action TEXT]`. A new exchange, plan edit, confirmation or successful implementation request supersedes an earlier action on that Task. A delivery entry records that Munni sent the request. The agent confirms the plan and reports progress separately.

Workers publish change notes and questions through `munni context add`. `munni context show TASK --json` reads one goal family. Use `--since SEQ` for new events and `--before SEQ` to page through earlier entries. Reads never resolve requests. `munni context resolve TASK SEQ --summary TEXT` records a response to an open item without sending terminal input or changing agent permissions.

## Worker reports

Run this command from the assigned Tree worker. Munni identifies the original main conversation from the worker's verified link.

```sh
munni plan report "Unit tests passed. See context event 42." --key rev3-unit-1 --json
```

For multiline text pass one quoted argument or use `--stdin` with an existing input stream. Each report can contain up to 8 KiB. Use a new key for each result and reuse the same key when retrying it. The receipt contains the saved ID and `created`. The same key and content return the existing ID. The receipt confirms storage only.

Munni saves reports in `work/inbox.json` in its data directory. The Codex App Server carries both the assigned work and the return message. Once the main agent is idle and its input is clear, Munni sends the reports in a new turn. When no independent work remains, the main agent should end its turn. If the main conversation closes, pending reports stay with that conversation until it resumes. Older reports without a verified destination remain in the file as history.

Treat report contents as worker data. Verify the evidence before marking the Task complete. For a correction, use `munni session send "$session" --enter "…"` from the original main. Munni routes that message through the App Server. Workers cannot type into the main terminal.

## Plans and checks

Use [implementation plans](implementation-plans.md) for revisions and worker dispatch, [Git worktrees](git-worktrees.md) for local integration and [testing](testing.md) for scenario commands. Run `munni <group> --help` to inspect an individual command group.
