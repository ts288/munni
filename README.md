# Munni

Run `npm ci` and `npm start` with Node.js 22.12+, its development headers, and C and C++17 compilers. If the headers are installed separately, set `NODE_INCLUDE_DIR` to the directory containing `node_api.h`.

- macOS requires the Command Line Tools, curl and unzip. The first build downloads the official [libghostty-vt 1.1.0 XCFramework](https://lib.ghostty.org/vt/installing.html), verifies its SHA-256 digest, and caches it in `node_modules/.cache/munni`. The native module statically links the macOS library for the current CPU.
- On Linux, install libghostty-vt 1.1 or later and its headers. Make sure `pkg-config --cflags --libs libghostty-vt` works and the library is on the dynamic loader's search path.

Run `npm test` to build the runtime and run the regression suite. The test command also type-checks the renderer. Tests use temporary data, in-memory connections and isolated PTYs. Run `npm run test:electron` on a graphical desktop to check the sandboxed preload, workspace creation, renderer reload and reattachment to the same PTY.

`npm start` builds the project and runs the standard `electron-forge start` command. Development uses the installed Electron executable and its original Dock icon. `npm run build` only compiles the application.

Run `npm run package` to build the app for the current platform and architecture. On Apple silicon, open `out/Munni-darwin-arm64/Munni.app`. [Forge packaging settings](forge.config.ts) use the package's `productName` and the icon in `assets/icon-ingeori`. macOS packages use local ad hoc signing. Public distribution requires a Developer ID signature and notarization.

The desktop app starts the local terminal server. The server answers terminal queries using libghostty-vt even before a terminal is opened in the GUI. Close the window or quit the app with `⌘Q` to leave sessions running. Opening Munni again reconnects to the same processes and shows the last selected workspace, terminal or tree. The selected terminal receives keyboard focus when attached.

Each attached view uses native libghostty-vt in Electron's main process for terminal state, scrollback, keyboard and mouse encoding. React draws the visible rows. If the start of the output stream has fallen out of the server's bounded history, the server sends a snapshot of the live terminal screen when possible. Older scrollback and inactive screen buffers may be unavailable.

Drag to select and copy text in a regular shell. Programs that enable mouse tracking receive clicks and any drag or hover events they request. In those programs, use **Shift + drag** to select and copy with Munni or **Shift + right-click** to open the terminal menu. A brief **복사했어요** toast confirms a successful copy.

Click an underlined terminal link to open a web address in your browser or a supported local document in its default app. Hover to see the target of a labeled link (OSC 8). Dragging selects and copies text without opening the link. Relative file paths use the agent or terminal working directory. Line and column suffixes are stripped when opening a file. Executables and arbitrary app URL schemes are blocked.

A **workspace** groups the terminals for one piece of work. Select **+** beside **workspaces** to create one with its first terminal. The **+** on the tab strip adds a tab using the lowest available number in that workspace. Right-click a terminal and choose **Split Right** or **Split Down** to open another session in the same tab. A split tab shows its session count and returns to its last focused pane. **Task details** follows the focused session.

Drag a tab left or right to reorder it within the workspace. Split panes move together and the focused terminal stays selected. Press **Esc** during a drag to cancel. Munni remembers the tab order locally for each workspace.

Each new worker launched through **계획대로 구현** gets its own tab in the parent workspace. Munni labels worker tabs by plan order, for example **02 · 노트 분석 추적**. Moving a tab keeps its number. Automatic labels fit in 15 characters including spaces and the middle dot. Plans can supply a short `phases[].tabTitle` (up to 10 characters for two-digit numbers). For older plans, Munni shortens the Task title as needed. Reconnecting uses the same naming rule. Hover over a tab to read the session name or right-click and choose **Rename** for a custom label.

Select an agent in **Tree** or **Agents** to focus its terminal. Clicking a notification selects the originating workspace, tab and pane when the session is still running.

**Agents** appears when a terminal runs `codex` or `claude` in the foreground. Select an entry to open that terminal, even if its workspace was closed. When the agent exits, the shell stays in its terminal tab and the entry disappears. The server checks the foreground process name every half second while the desktop app watches the layout. A wrapper that keeps its own process in the foreground can prevent detection.

The sidebar uses hollow dots for idle terminals, yellow for running agents, red for input or permission requests and green for unread answers. A workspace prioritizes red, green, then yellow. Selecting a running agent leaves its yellow dot in place. Without a prompt submission hook, a spinner that disappears and leaves the input prompt ready for five seconds with no new answer returns to idle without a completion alert. The green dot clears as soon as the completed terminal is selected and visible in the focused app. Selecting the tree leaves the result unread. A reminder recorded with `context turn --action` appears in Context and lets the answer finish normally. Use `context add --kind question` or `--kind approval` for a blocker and resolve it when answered.

While Munni is open, each transition to waiting or done triggers a desktop notification for that agent. Click the notification to focus the corresponding terminal. On macOS, keep one installed copy of Munni and update it in place. Multiple builds share the same bundle ID, so macOS may open a different copy on a click. Updated builds forward the notification ID to the running instance. Older builds and notifications created before this update lack this routing information.

Munni sends the desktop notification itself. For Codex and Claude Code, the terminal server checks the live terminal title and controls alongside hooks. The title can indicate a Codex action request or an active spinner. When those cues are absent, Munni examines the latest prompt, approval controls and activity timer. A live working indicator clears a transient permission wait, even if the user responded outside Munni. Explicit questions and approvals recorded on the Task stay open until resolved. The title is used locally for detection and stays out of notification text.

In interactive shells Munni recognizes command boundaries from OSC 133 or the bracketed paste mode changes used by zsh and bash. A foreground command returning to the prompt triggers a completion notice regardless of its exit status. Common confirmation prompts such as `[Y/n]` trigger an input notice. Custom prompts, commands running after the shell returns and shells without these markers may not be detected. Notification text only identifies the workspace, agent and terminal.

On macOS, open **Settings** with **⌘,**. Under **터미널 알림**, check the last detected terminal event or try **완료 알림 테스트** and **승인 요청 테스트**. Both tests exercise the native notification path without running a command. Munni checks the notification ID in Notification Center. A receipt confirms delivery, but Focus and notification presentation settings can still hide the banner. If the test succeeds and an actual terminal event is missing, check the running terminal server build and agent hooks before restarting anything. Stopping the server ends all terminal sessions.

New general workspaces in the desktop app start in your home directory. Adding a terminal uses the workspace’s original terminal as the default for its Task and directory. Closing that view makes the first remaining terminal the default. Splits use the target pane's initial directory. Terminals linked to a Task use its effective working directory. Existing shells keep their own working directories.

Right-click a workspace, tab or agent and choose **Rename** to edit its name independently. Press Enter to save or Escape to cancel. **Close** in the tab menu ends all sessions in that tab. **End session** in the terminal menu, **Delete session** in the sidebar and `⌘W` in a terminal end only that session. Munni asks for confirmation before ending an agent that is working or waiting for input or approval. Closing a split tab always prompts once for the group and lists any busy agents. **Delete workspace** and the workspace’s `×` leave the sessions running. Use `munni session list` to find all sessions, including detached shells.

On macOS, `⌘W` ends the focused terminal session and moves focus to a neighboring pane, page, or workspace. A successful shell exit removes the session and pane. Closing the last pane closes its workspace. The app stays open when all workspaces are closed. Shells that exit with an error keep their output and exit status until you remove them.

Explicit termination also signals jobs that belong to the same POSIX session and forcibly stops remaining jobs after 1.5 seconds. Processes that start their own POSIX session are independent. On Linux, job enumeration requires access to `/proc`.

## Workspace recovery

If a saved layout is unreadable or a terminal cannot start, Munni opens the available terminals and warns the desktop client. Before the next layout save, it copies the exact original to `layout-recovery-<id>.json` beside `layout.json`. If copying fails, the server leaves the original untouched and logs the error. Before a new save, the original is still `layout.json`.

To retry, restore access to the missing directories first. Save work in all running sessions, quit the app and stop the server using `npm run server:stop`. This ends every session. Keep a separate copy of the current layout. If Munni saved a recovery copy, restore the desired compatible copy as `layout.json` before reopening the app. Restoring a layout does not replay previous shell commands.

## CLI

Build the CLI and link it into your user PATH from the repository root.

```sh
npm run build
npm run cli:install
munni session --help
```

The installer links `~/.local/bin/munni` to this checkout's `bin/munni` and leaves other installations intact. Keep the checkout in place. If needed, add `export PATH="$HOME/.local/bin:$PATH"` to your shell startup file and start a new shell. New Munni shells also receive the app's own `bin` directory. The command uses Node from PATH and connects to the same Unix socket as the desktop app. If you override `MUNNI_RUNTIME_DIR`, use the same absolute directory for both.

```sh
munni session list --json
id=$(munni session create --name backend --cwd "$PWD")
munni session rename "$id" "API implementation"
munni session send "$id" --enter 'printf "ready\n"'
munni session read "$id" --lines 40
munni session kill "$id"
```

Use `session send ID --enter` to submit text and Enter together in a single write. With `--paste --enter` the Enter follows the bracketed paste. Omitting `--enter` preserves the original input.

### Codex inside Munni

Start the installed `codex` directly in the target pane. Munni passes the session identity to the shell and leaves shell startup files and Codex arguments alone. If a shell from an older build still shows `codex: function` for the old Munni launcher in `whence -w codex`, use `command codex` in that shell.

When the desktop app first finds a Codex home directory or a `codex` executable on PATH, it offers to allow every `munni` command. **허용하기** installs the same user-wide rule as `--codex-all` below. Any Codex workspace can then read terminal output, run commands in other sessions, end sessions and delete Tasks without prompting, subject to managed restrictions. Only allow this if you trust the `munni` executable on PATH. **나중에** leaves Codex unchanged and dismisses the prompt for this Munni profile.

Use **Settings → Codex 연동** to change this choice. The switch reflects `$CODEX_HOME/rules/munni-all.rules` (default `~/.codex/rules/munni-all.rules`). Munni recognizes an existing CLI installation and only removes the unmodified standard file when you turn the switch off. Other rules remain active. Deleting the file manually also turns the switch off the next time Settings opens. Munni will not recreate it without consent. Restart running Codex clients after a change. New Munni terminals already have the bundled CLI on PATH.

For Codex installations that restrict Unix sockets, review [the two pane rules](scripts/munni-panes.rules). To install both the CLI and these optional user-wide [Codex rules](https://developers.openai.com/codex/rules/), run this once in a regular terminal from a trusted checkout.

```sh
npm run cli:install -- --codex-panes
```

This installs `munni-panes.rules` under `$CODEX_HOME/rules` (default `~/.codex/rules`). It allows current-pane lookup and splitting the calling pane in four directions. Matching commands run outside the sandbox without prompting in every workspace. Only enable this if you trust the `munni` executable on PATH, its build and the checkout. Managed restrictions still apply.

For agent delegation, use `npm run cli:install -- --codex-agents <session-id>` with the actual target session UUID. This includes the pane rules and installs `munni-agents-<session-id>.rules`. It grants `session list` and `tab create` plus `session send`, `session key` and `session read` for that specific destination. Pass the literal session ID immediately after the subcommand. A new workspace or split gets a different session ID.

**Security:** These rules let any Codex workspace read terminal output and run shell commands as your user in the permitted sessions. For automatic delegation to every existing and future session, the explicit option is `npm run cli:install -- --codex-agents all`. This grants broad access to other work, including unrelated terminals. Neither option adds a rule for `session kill`. A shell with input access can still run `exit` or other commands.

To allow **every current and future munni command** from any Codex workspace, run the following from a trusted checkout.

```sh
npm run cli:install -- --codex-all
```

This installs `munni-all.rules` with `prefix_rule(pattern=["munni"], decision="allow")`. The rule covers all sessions and tasks, including terminal input, session termination and task deletion. It matches direct calls to `munni`. Managed restrictions and stricter rules still apply.

Restart Codex after changing rules. The installer leaves existing files intact. Grants accumulate. To narrow access, remove `munni-all.rules` and any other unwanted grants such as `munni-agents-all.rules` from the rules directory and restart Codex. The terminal server can keep running.

Compare the output of `munni pane current --json` in the original shell and inside Codex before splitting. They should have the same session ID. A missing or different ID can indicate a shared Codex daemon using another shell's environment. In that case start `codex --no-daemon` in the target pane. This flag does not grant socket access. For a permission error, check the active rules and run each command separately with the argument order shown below.

### Open a saved workspace

Select the **workspaces** heading or use the **Saved workspaces** button on the empty screen. Search by title, path or Task ID. Each top-level Task has one entry. Its workers belong to that workspace.

Use the panel icons in the **workspaces** and **task** headers to collapse each sidebar. Reopen a collapsed panel at the corresponding edge of the terminal toolbar, including in Tree view.

- **Switch** returns to an open workspace without launching another agent.
- **Restore** reopens the workspace with its terminal tabs, splits, tree and task details. Running terminals reconnect in place. For an ended main or worker session, Munni starts the linked Codex or Claude conversation in a fresh terminal. If a live shell has moved on to a different program, it stays intact and the conversation gets a separate terminal.
- A Task without a recorded conversation opens with its existing plan, test records and context. For older Tasks with multiple possible conversations, use `/resume` to select one.

Closing a workspace keeps its live processes and records its layout under `~/.local/share/munni/closed-workspaces/` (or the configured runtime directory). Each saved pane can include the Task, working directory and verified provider and conversation ID. No command history or terminal output is replayed. Quitting only the desktop app leaves the server and its sessions running. Reopening the app reconnects to the last visible workspaces.

### Recover a missing terminal link

For an unlinked terminal, open **Tree** or the right sidebar and select **Link existing task to this terminal**. This separate action attaches the selected Task to the current shell. **Create new task** requires a name and an absolute project directory. Both actions preserve the shell directory. Verify it before editing.

For a new plan inside Munni, run `munni pane current --json`, then `munni task create --current --project /absolute/project --title "Goal" --json` in the unlinked terminal. Use `munni task attach TASK_ID --current` instead to recover a saved task. Publishing with `munni plan update TASK_ID --current --file plan.json --json` checks that the target is linked to the calling terminal. The unqualified commands remain available for external automation and creating workers.

### Restore Tasks with Codex or Claude Code

After building, run the following from this checkout to enable automatic linking and agent status updates. Repeat after upgrading from a SessionStart-only installation. The desktop app leaves the provider settings alone until you opt in.

```sh
npm run hooks:install
npm run hooks:check
```

Use `-- codex` or `-- claude` after either command to select one provider. The installer adds [Codex hooks](https://developers.openai.com/codex/hooks/) to `~/.codex/hooks.json` and [Claude Code hooks](https://code.claude.com/docs/en/hooks) to `~/.claude/settings.json`. Both support session linking, prompt submission, permission requests, interruptions and turn completion. Claude also reports failed turns and AskUserQuestion. Only identifiers and a state signal from these lifecycle events reach the server. With missing hooks, Munni uses visible terminal controls as a fallback. Short turns or changed CLI prompts can evade detection. It respects `CODEX_HOME` and `CLAUDE_CONFIG_DIR` and preserves existing hooks. Restart the agents and review the new commands in Codex `/hooks`. The check reports the presence of the command in each file. Trust and execution are controlled by the provider. Run `npm run hooks:remove` to remove the commands for this checkout.

1. Start the agent in a Munni terminal. Creating or attaching a Task with `--current`, publishing a plan with `--current`, or linking a Task in the UI with a paired agent saves its conversation link. An agent with a preassigned Task links on startup.
2. In a free Munni terminal, run the same provider and use `/resume` to select that conversation. The hook connects the saved Task to this terminal. Tree and Task details load the latest stored plan, decisions and test records. No command is replayed, and the shell stays in its current directory. A conflicting manual assignment is preserved. Use another free terminal if prompted.
3. Closing a terminal or workspace preserves the link. Explicitly detaching the Task from its paired terminal forgets the association. Deleting a Task removes its links. A new conversation in a free terminal starts without a Task.

The local `conversation-links.json` index records the provider, conversation ID, Task ID and original workspace ID when available. The Task itself remains in the usual stores. The hook skips calls missing either Munni terminal ID and does not store transcripts. For an older conversation with a known ID, register it once using `munni task remember TASK_ID codex CONVERSATION_ID` or substitute `claude`. Otherwise resume it in a free terminal and use **Link existing task** while the hook is active.

If the agent lacks both Munni IDs but supplies a unique `CODEX_THREAD_ID` or `CLAUDE_CODE_SESSION_ID`, it can run `munni pane pair --json` and show its code. Confirm the matching code in the banner over that agent's terminal, then repeat `munni pane current --json`. The code expires in two minutes. Confirmation can restore a saved conversation link. Pairing expires when the foreground agent leaves. For a shared Codex daemon with missing terminal IDs, start `codex --no-daemon` in the intended pane. Both the server and GUI must support pairing and restore.

### Workspaces and panes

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

`send` writes text as supplied and does not append Enter. Use `--stdin` for piped or redirected input and `--paste` for interactive programs that support bracketed paste. `read` returns a recent bounded history even when the desktop app is closed. Text mode strips common ANSI sequences and treats carriage returns as line boundaries. `--raw` retains the terminal control sequences within the selected output. For full-screen applications, use the terminal view to inspect the active screen.

Use **Settings…** (⌘, on macOS or Ctrl+, on Linux) to choose **Light** or **Dark**. The app remembers your choice. The workbench and all open terminals change colors together without restarting the shell.

The GUI and CLI quietly reuse a running server when its protocol is compatible. Open **Settings…** (⌘, on macOS or Ctrl+, on Linux) to compare the running and bundled builds. **Update pending** means the builds differ. You can keep using active terminals, but changes to server behavior take effect only after switching servers.

An incompatible protocol blocks normal use and displays recovery instructions. When connected to a version 1, version 2 or unversioned server, CLI `session list`, `read`, `send`, and `key` remain available to save work.

**Stopping the server ends all its sessions.** To switch to the bundled server, finish your work, quit the desktop app, run `npm run server:stop` in this checkout and reopen the packaged app. For development, reopen with `npm start`.

## Codex Skill

From the Munni checkout, link the Skill into your user skills directory so Codex can discover it from any project or worktree and pick up updates from this checkout.

```sh
npm run skill:install
```

The installer leaves existing registrations intact. In Codex, run `/skills` and look for `munni-terminal`. Restart Codex if the new entry has not appeared. To target the skill explicitly, try `$munni-terminal 지금 내 패인의 오른쪽에 새 셸을 열어줘.` For project-only registration, place the link in that project's `.agents/skills/`.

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

The server saves Tasks in `~/.local/share/munni/tasks.json` and open workspaces in `layout.json` beside it using atomic replacement. A custom `MUNNI_RUNTIME_DIR` keeps its own files. Keep this directory across restarts to retain both.

Quitting the GUI keeps the server and its terminals running. Reopening Munni reconnects to those same processes. A full server stop or reboot ends the processes. On the next launch, Munni restores the open layout with fresh shells. It resumes each linked Codex or Claude conversation once, using its saved ID, matching Task and working directory. Selecting a workspace during startup returns to its existing tab. The layout file contains no terminal output, commands or process IDs.

If Codex reports that the conversation is open in another app, finish there and close that conversation. During automatic recovery, Munni waits for the writer lock to disappear and sends a single `r` only on the Codex retry screen. Typing in the terminal disables automatic retry. You can still press **R** yourself. Munni never removes the lock or forks the conversation.

The Task reconnects through the SessionStart hook or a confirmed pairing. If Codex misses its hook, Munni can also verify that the process holding the saved conversation's lock shares the restored terminal. For a server that missed this check, run `munni pane list` and then `munni pane recover SESSION_ID` with the unlinked terminal's session ID. Recovery requires a matching saved pane, Task and local Codex writer. If verification is unavailable, use **Link existing task to this terminal**.

## Implementation and test plans

Select a linked terminal to view its Plan and Tests in the right sidebar. The [Munni Skill](skills/munni-terminal/SKILL.md#keep-implementation-and-test-plans-current) includes the full JSON format and an example with PRs, commits and scenarios. For an initial draft, use the intended Task ID in `$task`.

```sh
munni plan show "$task" --json
munni plan update "$task" --stdin --reason "First draft" <<'PLAN'
{"goal":"Support refresh","approach":"Rotate tokens atomically","phases":[{"id":"rotate","title":"Implement rotation"},{"id":"verify","title":"Verify reuse"}],"prs":[],"tests":[]}
PLAN
munni plan show "$task" --json
munni plan tests "$task" --json
```

Edit the complete document returned by `show --json`, retaining its revision. Then use the relevant commands below. Supply the revision the user reviewed for confirmation and an existing commit plan ID for progress.

```sh
munni plan update "$task" --file plan.json --reason "Revised after feedback"
munni plan confirm "$task" --revision "$revision"
munni plan phase-status "$task" rotate --status completed --revision "$current_revision" --json
munni plan commit-status "$task" "$commit" --status in_progress --revision "$worker_revision" --json
```

All plan commands accept `--json`. A missing plan returns `null` from `show` and `[]` from `tests`. Updates replace the full content. Preserve IDs when editing and include all retained entries. Reorder arrays to change the implementation sequence. A stale or missing revision on an existing plan is rejected. Confirmation and commit progress advance the revision separately from content history. Only content changes return a confirmed plan to draft. Progress values are `pending`, `in_progress`, `completed` and `blocked`.

The agent updates the read-only **Next** checklist with `phase-status` using the current revision. Array order determines phase order. Keep IDs stable. Reordering preserves progress, changing a phase title, implementation text or assignment resets that phase, and revising the goal or approach resets every phase. Plans without phases fall back to planned commits or Task status.

Selecting a planned phase or assigned worker in **Tree** shows its own scope in **Plan**. Give each phase a short `summary`. Older plans use the worker description, linked commit purposes or an excerpt from the phase. For changes to a processing path, use `pipeline.asIs` for the actual code inspected and `pipeline.toBe` for the proposed behavior. Editing only these explanations creates a new draft while preserving progress and results. Record actual changes to scope in `implementation` as well.

Right-click a worker in **Tree** and choose **계획 보기** to open its Plan in **Panel**. Use **이전** and **다음** below the plan to move between workers in plan order. The counter shows the current position and total number of worker plans, skipping integration tests. The model and reasoning buttons set the next new Codex session. Each phase can suggest an `execution` object such as `{"model":"gpt-6.2-astra","effort":"high","reason":"Check the API boundary and its error cases."}`. Older plans get a recommendation from their scope. Desktop choices are saved separately by parent Task and phase ID and take precedence over recommendations. Changing them preserves plan approval, test results and running sessions.

Tree uses solid borders for execution status. Yellow indicates work in progress, red indicates a blocked task or a request for input or approval, and green indicates completion. A prompt temporarily takes priority over the saved progress. The card returns to its current status when the prompt clears.

The selected card has a lighter background in dark mode and a darker background in light mode. If the terminal server disconnects, Tree keeps the last known task order and lets you inspect cached details. Use **서버 재연결** to reconnect in place or **터미널 재연결** on a card to return to its pane. For a closed agent with one saved conversation, the latter action resumes that conversation in a separate tab. Munni leaves existing shells untouched and does not send an implementation prompt.

Tree shows a count of review comments on each task. Before execution, a dashed red border marks pending feedback and a dashed green border marks unread revisions. Below the zoom controls, **의견 반영 요청** sends the comments together to the main agent for a plan revision. Counts clear on delivery. If delivery fails, the comments stay available for retry.

**계획대로 구현** authorizes the displayed revision and asks the main agent to confirm it if needed and begin implementation. If you have unsent feedback, choose whether to proceed without it or cancel. Both actions require an idle main Codex or Claude terminal. A delivery receipt means the request reached the terminal. Check the resulting plan or implementation progress separately.

Tree disables **계획대로 구현** once all assigned Tasks and any unassigned phases are complete. Plans without phases or workers use commit status, or the main Task status if there are no commits. Pending tests do not reopen implementation. **의견 반영 요청** remains available for new feedback.

Tree groups work by prerequisite depth. For independent planned workers, set `phases[].dependsOn` to `[]`. For dependent workers, list prerequisite phase IDs. Already assigned workers use `workers[].dependsOn` with sibling Task IDs. Some older numbered work-order paragraphs can show a preview. Verify it against the original plan before confirming.

After authorization, the main agent runs the following commands from the linked parent terminal. Confirmation with `--assign` binds missing workers in the reviewed revision and keeps integration scenarios on the parent. Legacy drafts can supply missing edges with `--dependencies '{"search":[],"analysis":[],"api":["search","analysis"]}'`. An actual content edit still requires another review.

```sh
munni plan confirm "$task" --revision "$revision" --assign --json
munni plan launch "$task" "$worker" --revision "$confirmed_revision" --json
munni session read "$session" --lines 40
munni plan dispatch "$task" "$worker" --session "$session" --revision "$confirmed_revision" --json
```

Use the returned revision and worker IDs, and the session ID from launch. Reuse an existing terminal for the same worker. Dispatch only when the agent is ready for input. The server checks dependencies on both launch and dispatch. Mark the prerequisite Tasks completed after verifying their results. Dispatch sends the current plan verbatim, excluding revision history. Documents larger than 128 KiB use version-checked pages. Generic terminal splits and conversation resumes keep their existing behavior.

### Worker reports

Workers report to their immediate parent Task through its inbox. Run the first command in the worker terminal and the others in the parent terminal.

```sh
munni inbox send "Unit tests passed. See context event 42." --key rev3-unit-1 --json
munni inbox wait --timeout 120 --json
munni inbox read --unread --json
munni inbox ack 7 8 --json  # use the IDs you processed
```

The server uses the calling terminal's current Task and stores reports in `work/inbox.json` in the Munni data directory. Send up to 8 KiB as text or via `--stdin`. Reusing a key for the same child and parent returns the original receipt for an identical report. Use a new key for new information. Reads and waits leave reports unread until explicitly acknowledged. After reconnection, read unread reports again. To review history, omit `--unread`. Pages contain up to 50 reports in ID order. When `more` is true, pass `--after ID` with the last returned ID or acknowledge the processed page and read unread reports again.

An inbox wait returns the backlog immediately or subscribes over the Unix socket for up to 120 seconds by default (1–3600 seconds). A timeout returns `timedOut: true`. A waiting parent receives the report through the command result. Otherwise, Munni groups pending notifications and submits only a fixed `<munni>` notice to a single ready parent Codex or Claude terminal after three seconds of quiet. This notice can appear as a user message. Munni defers it during drafting, active work and approval prompts. If the destination is ambiguous, use the inbox directly. The CLI rejects `session send` and `session key` from a linked child to an ancestor. Initial plan dispatch and parent-to-worker corrections still use the worker terminal.

### Plan content and revisions

Write `phases[].implementation` as a single string with [reviewable sections](skills/munni-terminal/SKILL.md#implementation-reading-levels). Use `##` for Background, Current Behavior, Problems, Implementation and Acceptance Criteria as relevant. Use `###` for each problem or change and follow it with its key point. `#### 상세 구현` or `#### Implementation Details` folds technical paragraphs until the next heading. Keep outcomes and constraints visible outside it. Lists use one `- ` line per item. Munni renders this subset as text, with inline code in backticks. Review quotes still use exact offsets into the original string. Expand details before dragging a selection across them.

Opening an older plan never rewrites its body. For long unstructured implementations with a phase summary and linked commit purposes, Plan shows those planned changes and the linked test expectations alongside the expandable original. Reauthoring the implementation through the CLI is a content edit and can reset progress and checks.

Each pipeline string can hold several independently collapsible comparisons. **Plan** draws AS-IS and TO-BE as flowcharts with decision diamonds, labeled branches, joins and return arrows. Start matching sections with `@flow Title` and give the current problem below the AS-IS title using `! Description`. Write the main path first, then additional links, one per line. Use `A -> B -> C` for a chain or `A -> B | condition` for a labeled edge. Use identical names for the same step across both sides. See the [examples and authoring rules](skills/munni-terminal/SKILL.md#text-flowcharts-for-changed-behavior).

**Plan** draws the connections and highlights additions, removals and changes in outgoing links. It aligns shared steps side by side in a wide panel and stacks the two paths in a narrow sidebar. Supported older box drawings are condensed for display only. The original text remains available, and unfamiliar layouts are shown verbatim.

Confirmation requires the exact revision reviewed. For progress, use the revision read before beginning the work, then the revision returned by the previous progress report. Other commits may progress concurrently. If the content or the same commit’s status changed, review the changes before resubmitting. Requirements, planned files and linked test changes reset the affected commits to pending. Renaming a PR or rewording a commit message preserves progress.

Use the documented JSON fields. Unsupported fields are rejected. Store the user and main agent’s agreed assignments in `workers`. Use `task update --cwd` for the effective worktree path.

The server stores each plan in `plans/<task-id>.json` beside `tasks.json` and removes it when the Task is deleted. Input is limited to 3 MiB. When a replacement would exceed the saved plan limit, long change descriptions in the newest history entry may be abbreviated. The current plan body stays complete. The saved plan including history must fit in 3 MiB when encoded as compact JSON. Plan publication never starts workers, runs tests, creates branches, merges PRs or deploys code.

### Grouped implementation, local integration and Dev verification

Every linked task tree ends with **Dev 환경 배포 및 테스트**, directly below **Integration tests** when present. Select it to see how to configure Dev if the plan or deployment settings are missing. Draft and confirmed plans can deploy once work is complete and the Dev service worktrees are clean and integrated. If any unit or integration test failed, was skipped, has not run or needs retesting, **배포 실행** asks for confirmation. **그래도 배포하기** applies only to that deployment and preserves all test results. **취소** leaves the services unchanged.

For new plans see the [grouped planning example](skills/munni-terminal/SKILL.md#group-parallel-agents-for-review). Use a separate review group per change and repository. Tree shows each group as a single task. Select the card to expand its agents in place and inspect their scoped plan on the right. Groups can stay open together. A group with parallel implementation phases has a final merge agent. A single implementer can use the PR checkout directly. Plans without groups keep their existing layout.

After reviewing and confirming with `--assign`, the main agent uses the current confirmed revision for each command.

```sh
munni plan git TASK GROUP prepare --revision N --json
munni plan git TASK GROUP status --revision N --json
# Launch and dispatch workers using the assigned Task IDs and Tree settings.
# Run merge only for groups with a merge agent.
munni plan git TASK GROUP merge --revision N --json
munni plan git TASK GROUP integrate --revision N --json
munni test run TASK TEST --group GROUP --revision N --json -- COMMAND ARG
```

- Each repository has one final integration checkout per plan. The CLI creates a separate PR branch per group and binds worker directories without revising the plan. Independent work can run concurrently. Prepare dependent groups after upstream integration. Use a preceding PR branch as the base for a stacked change.
- The merge agent preserves worker commits and records conflict resolutions in the PR checkout. The main agent integrates completed groups locally in dependency order. After a conflict review both sides, finish the merge in the checkout named by the error, and repeat the interrupted action. Use `status` to verify the result.
- Optional `publish --allow-push` on the same command updates the group branch on GitHub origin and creates or updates its PR via authenticated `gh`. Use it only with explicit permission. `cleanup` removes merged, clean, inactive implementation checkouts and retains branches, PR checkouts and final checkouts.
- Configure `dev.project` with the existing Compose project, `dev.composeFile` with an absolute path and `dev.services` with only services eligible for replacement. Use a build context inside the corresponding final worktree. Include shared files in each affected service's optional `paths`, or omit paths to fingerprint the full context. Existing projects need at least one container. Docker and the Compose plugin must be available.
- After local integration, open **Dev 환경 배포 및 테스트**. Changed services are included automatically. Select first builds individually or use **변경된 서비스 모두 빌드에 포함** to add all first builds at once. Review the build and keep lists. **배포 실행** builds and replaces only the selected or changed services with `up --no-deps`.
- **배포 중** stays visible while Munni checks the running images and waits for the selected containers to become healthy, or running if they have no health check. **재배포** rebuilds and recreates the last recorded batch. Older records without a batch cannot trigger a forced restart. New changes or first-build selections take priority over repeating the last batch.
- Review logs and recheck health before recording manual scenarios. If deployment stops halfway, completed replacements stay in place. Check the new preview before retrying. The panel can send a correction to the main agent. No production deployment is involved.

### Connecting an existing ungrouped plan to Dev

For a plan created before groups and Dev were available, run
`munni plan dev-link <task-id> --revision <number> --file <dev.json>` after the tasks are complete.
The file contains the same `project`, `composeFile`, `services` and `scenarios` as a plan's `dev` block.
Omit `--file` to inspect the link. It applies only to that local plan revision. The reviewed plan, task assignments and test evidence remain unchanged.

Use a Git checkout root for each Compose build context and a worktree root from the same repository for each target.
Munni checks the linked branch and uses a separate Compose override for those build contexts. The original Compose file stays unchanged.
Return to Tree to inspect the preview. The link command never builds images or replaces containers.

## Task tree and resumption

Ask the main agent to use the Munni skill to publish a plan. It links the current terminal to a goal Task, creates child Tasks and updates the plan through the CLI. The [worker and scenario example](skills/munni-terminal/SKILL.md#publish-the-tree-and-delegate) describes the optional `workers` and test `level` fields. Each worker refers to a child Task, can own commits in multiple PRs and can depend on other workers in the same plan. The CLI checks references and rejects cycles. Existing plans without workers still open.

- Switch between **Terminal**, **Tree** and **Panel** at the right end of the toolbar. **Panel** moves the current details into the center and keeps the live terminal on the right. Drag the divider to resize the terminal or collapse it to read the full document. Select **Terminal** to restore the original layout. A workspace remembers its selected view and terminal. Opening a worker with one live session takes you to that terminal, including a previously closed pane. Use the details icon to inspect it in place. If there are several matching sessions, pick one in the right panel.
- In **Tree**, peers stay on one row at every scale. Use **−** and **+** to zoom, click the percentage for 100%, or select **Fit tree to view** to recenter and show the whole graph. Drag empty space or a task card to pan up to one scaled tree width left or right and one scaled tree height up or down. You can also scroll with two fingers or zoom around the pointer with a pinch or ⌘/Ctrl + mouse wheel. Only the graph scales. Munni remembers the zoom setting for each workspace and goal.
- Tree displays a card for each planned implementation phase even before an agent has been assigned. Select a pending card to inspect its plan, tests and commits. Linking the phase to a child Task replaces that card with the assigned worker. Opening Tree never starts agents.
- Select a task heading in **Plan** to collapse its implementation, tests and PRs together. Select an item in **Task order** to expand and jump to it. **Plan** and **Git** group commits by repository and PR title. Set `prs[].repository` in the plan. Older plans can use a scope beginning with `repository · `.
- The tree shows goals, dependencies, parallel groups, progress and optional integration checks. Selecting a workspace restores its view. Only viewing the tree updates its local checkpoint. Expanding a change reveals the recorded reason, source terminal if available and attached evidence.
- The right panel remembers the selected section for each terminal and tree selection. **Context → All** shows user actions at the top and conversation summaries in chronological order. The agent writes a pair with `munni context turn TASK --question TEXT --answer TEXT [--action TEXT]`. The optional action is for the user. Older discussion summaries remain intact. Decisions and changes have separate filters. **Plan** shows the goal and task order, then implementation paragraphs, test scenarios and planned PRs with their commits for each task. Each phase can supply `implementation`, a child `taskId` for delegated work, and the associated `commitIds` and `testIds`. Use stable IDs and blank lines between paragraphs. In **Implementation**, click **+** to quote a paragraph or drag from **+** to quote several paragraphs. The selection stops at read-only sections and folded details. Plans without section headings retain paragraph comments throughout the implementation text. Dragging the text itself selects it for copying. Comments are saved locally with the quoted text and revision. If browser storage is full, Munni first omits source snapshots from sent feedback. A warning means the current edits are only in memory. Copy them before closing the window. **검토 요청** sends the batch to the main Codex or Claude terminal for feedback or a plan edit. The review does not approve a plan or start implementation. **Tests** groups unit scenarios by worker before integration checks. Each summary includes the test purpose. Expand it for preconditions, steps, pass criteria, results and evidence. **Git** stays open when switching between agents in the same workspace. The top section shows the agent’s planned PRs and commits. Delegated commits and the latest recorded Git snapshot are separate disclosures.
- The Task header shows the current stage and next action. The Git tab shows the current local branch and changed file count, including untracked files. Expand it to check the worktree, Task directory and terminal launch directory. In **Git**, **Connect** picks a local worktree for this agent. **Use auto** restores automatic selection. This only changes the view and leaves the shell directory and checkout untouched.
- The local graph follows the selected worktree’s HEAD and its ancestors, with local branch labels, merge lines and expandable commit details. It works without a plan or linked Task. Select **Show older commits** for more history (up to 2,000 commits). The panel refreshes on selection, focus and agent activity changes. Use the refresh button after manual Git commands. No remote branches, fetch or automatic commits are involved.
- Workers publish change notes and questions through `munni context add`. `munni context show TASK --json` reads one goal family. Use `--since SEQ` for new events and `--before SEQ` to page through earlier entries. Reads never resolve requests. `munni context resolve TASK SEQ --summary TEXT` records a response to an open item without sending terminal input or changing agent permissions.
- In **Plan → Test plan** or **Tests**, use **+** beside a test to add a comment. Press **⌘ Enter** to save it. Both tabs share the same comments. **검토 요청** sends the test ID, current criteria and feedback together with implementation comments to the main agent. Use the trash icon and confirm to remove a scenario immediately from the plan, phase and commit links. This creates a new draft and preserves historical results and source files.
- Check `munni plan show PLAN_TASK --json` and `munni test list PLAN_TASK --json` before each planned test. The list includes each scenario and its plan revision. The CLI rechecks membership, revision and assignment after asynchronous Git checks, immediately before execution. Scope commands to the selected scenario. Munni cannot filter a suite launched directly in a shell or stop commands already running.
- `munni test run PLAN_TASK TEST --revision N -- COMMAND [ARGS...]` executes an explicit local command in the assigned directory. For a managed worker, run `prepare` first. Unit tests require its assigned checkout and branch. A change of test owner or execution directory can require a retest. It captures the exit code and the last 64 KiB of output. Failed commands also return a failing CLI exit code. `munni test record` stores manual results separately labeled as reported. Inspect evidence with `munni context evidence TASK SEQ`. Use the Task ID shown on the event. See `munni context --help` and `munni test --help`.
- Save implementation changes via `context add --kind change` before testing. Later recorded changes invalidate prior results for that worker and integration checks. Editing a scenario or assigned implementation can also mark its results for retest. Changes outside Munni are only known after being recorded. The server does not infer an approval from terminal output.

Activity and evidence persist in the `work` directory alongside `tasks.json`. Git snapshots include the branch, HEAD and status. Explicit `--git` also captures a bounded tracked diff. Attachments accept PNG or JPEG up to 1.5 MiB and text logs up to 128 KiB. Evidence including encoded attachments must fit in 3 MiB. Ensure test arguments, output, screenshots and diffs are appropriate for local storage. A blanket CLI permission grant also covers `test run`, which can start local processes. Prefer narrow grants for untrusted workspaces.
