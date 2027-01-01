# Workspaces and terminals

[Munni](../README.md) · [All guides](../README.md#documentation)

A **workspace** groups the terminals for one piece of work. Select **+** beside **workspaces** to create one with its first terminal. The **+** on the tab strip adds a tab using the lowest available number in that workspace. Right-click a terminal and choose **Split Right** or **Split Down** to open another session in the same tab. A split tab shows its session count and returns to its last focused pane. **Task details** follows the focused session.

Drag a tab left or right to reorder it within the workspace. Split panes move together and the focused terminal stays selected. Press **Esc** during a drag to cancel. Munni remembers the tab order locally for each workspace.

On macOS, press **⌘1** through **⌘9** to select the first through ninth tabs from the left in the current workspace. The shortcuts follow the displayed order even when a tab has a custom name or number. A split tab returns to its last focused pane.

Each new worker launched through **계획대로 구현** gets its own tab in the parent workspace. Munni labels worker tabs by plan order, for example **02 · 노트 분석 추적**. Moving a tab keeps its number. Automatic labels fit in 15 characters including spaces and the middle dot. Plans can supply a short `phases[].tabTitle` (up to 10 characters for two-digit numbers). For older plans, Munni shortens the Task title as needed. Reconnecting uses the same naming rule. Hover over a tab to read the session name or right-click and choose **Rename** for a custom label.

New general workspaces in the desktop app start in your home directory. Adding a terminal uses the workspace’s original terminal as the default for its Task and directory. Closing that view makes the first remaining terminal the default. Splits use the target pane's initial directory. Terminals linked to a Task use its effective working directory. Existing shells keep their own working directories.

## Quick sessions

While Munni is running, press **⌘ Shift Space** from any app or click the lightning bolt beside **+** on the terminal strip. If another app owns the shortcut, the button and the **빠른 세션 열기** menu item still work. On Linux, use **Ctrl** in place of **⌘**.

The first time, choose an open workspace with the arrow keys and **Enter**. Munni creates a normal terminal there and starts Codex. In **Settings…** (**⌘,**), choose Codex or Claude Code for future sessions.

The quick window starts at 460 × 510 on the display under the pointer. Drag its header or resize it to keep that position and size until you quit Munni. Selecting a bottom-left, center or bottom-right preset in **Settings…** repositions the window and keeps your current size. Restarting Munni restores the default size at your saved preset.

In an ordinary terminal running Codex, select **채팅** to send the first message directly. Munni checks the foreground process and the ready input prompt before writing. Pending restores, approval prompts, unsubmitted terminal text and active composition block sending. A saved Codex turn confirms delivery. An unconfirmed message stays in the editor without automatic retries.

The quick window shows your messages, final Markdown answers and progress. Creating a quick session adds a terminal tab in the background. Your main window keeps its current workspace and tab. Select **본창에서 열기** to see the session's logs, finish a terminal draft or sign in. Local sessions can require [agent hooks](agent-integration.md#restore-tasks-with-codex-or-claude-code) to receive answers. The agent follows the workspace’s [request history settings](agent-integration.md#workspace-request-history).

- **Enter** sends the message. **Shift Enter** inserts a line break. **⌘ Enter** sends the message once and hides the window.
- **Esc** closes only the quick window. The session continues, and any unsent text is discarded. On macOS, opening it over another app leaves that app active when you close it.
- **⌘ N** opens the workspace picker for a fresh session. Each workspace remembers its last quick session. An ordinary tab leaves that choice intact. If the session ended or predates quick chat, the shortcut opens the picker again.

After updating from an older terminal server, save active work before following the [server update instructions](troubleshooting.md#running-an-older-server). Stopping the server ends all running terminals.

## Selecting text and opening links

**Right-click** opens Munni’s terminal menu even while Codex or another program is tracking the mouse. Those programs receive left and middle clicks and any drag or hover events they request. To select and copy text, drag in a regular shell or use **Shift + drag** while a program is tracking the mouse. A brief **복사했어요** toast confirms a successful copy.

Click an underlined terminal link to open a web address in your browser or a supported local document in its default app. Hover to see the target of a labeled link (OSC 8). Dragging selects and copies text without opening the link. Relative file paths use the agent or terminal working directory. Line and column suffixes are stripped when opening a file. Executables and arbitrary app URL schemes are blocked.

Use **Settings…** (⌘, on macOS or Ctrl+, on Linux) to choose **Light** or **Dark**. The app remembers your choice. The workbench and all open terminals change colors together without restarting the shell.

## Agents and notifications

Select an agent in **Tree** or **Agents** to focus its terminal. Clicking a notification selects the originating workspace, tab and pane when the session is still running.

**Agents** appears when a terminal runs `codex` or `claude` in the foreground. Select an entry to open that terminal, even if its workspace was closed. When the agent exits, the shell stays in its terminal tab and the entry disappears. The server checks the foreground process name every half second while the desktop app watches the layout. A wrapper that keeps its own process in the foreground can prevent detection.

Each time Munni starts, **Agents** groups sessions by workspace with all groups collapsed. Use **Group agents by workspace** at the top right of **Agents** to toggle grouping for the current session. Select a group heading to collapse or expand it. Its dot matches the one in **Workspaces** even while collapsed. Agents without an open workspace appear under **Detached**.

The sidebar shows one dot per agent, workspace and group. Red means a question or approval is pending. When the last request clears, a working agent returns to yellow. Selecting the agent keeps the yellow dot visible. A completed reply stays green until you view the session in the focused app. Workspace and group dots show red first, then yellow, then green.

A hollow circle marks idle sessions. Failed or interrupted turns also use a hollow circle, with the failure shown in the tooltip and notification. Opening the tree leaves unread results intact.

Agents that [report their state directly](architecture.md#status-detection) can remain idle through startup animations. For agents without direct reports or a submission hook, a spinner that disappears and leaves the input prompt ready for five seconds with no new answer returns to idle without a completion alert.

New sessions show only **Context** in the right panel. Expand **저장된 작업 열기 또는 연결하기** to open a saved workspace, link a Task or create one. **Plan**, **Tests** and **Git** appear when the selected Task has a registered plan.

The right panel keeps **내가 할 일** visible across the active workspace, including the task overview and Dev. Select a waiting agent to focus its terminal. A visible chat card replaces that terminal's live waiting row. A `context turn --action` reminder lets the answer finish normally. Use `context add --kind question` or `--kind approval` for a persistent blocker and resolve it when answered. Resolving a Task note never approves an execution request.

### Answer a worker in chat

Open **채팅** in the original plan author's tab or the worker's own tab. If the author is a quick session, you can also answer from its quick window. [Managed Codex sessions](agent-integration.md#codex-inside-munni) show the requester, action and scope above the composer. Check the command, paths and network destination before selecting **한 번 허용** or **이번 턴만 허용**. Use **거절** to decline when available.

For questions, use Tab to move between controls, the arrow keys to choose an option and **직접 입력** for your own answer where available. Select **답변 보내기** to submit all answers together. Worker questions leave the author's composer available. An asynchronous answer goes to the worker as a message associated with the question and can appear in its Codex history.

The card disappears after a response from another window, a terminal decision or a cancellation. Choose **작업자 탭 열기** or **터미널 열기** for sign-in, private input, unsupported forms or uncertain delivery. Check there before sending anything again.

When you return, **Context** shows the selected goal, recent request, implementation and test progress, last update and decision. Select the failure count to inspect failed tests. **여기까지 확인** saves a local checkpoint for this selection. Expand **새 활동 보기** on your next visit to review subsequent activity within the most recent 150 events. This checkpoint leaves open requests and the Tree's visit history intact.

While Munni is open, each transition to waiting or done triggers a desktop notification for that agent. Click the notification to focus the corresponding terminal. On macOS, keep one installed copy of Munni and update it in place. Multiple builds share the same bundle ID, so macOS may open a different copy on a click. Updated builds forward the notification ID to the running instance. Older builds and notifications created before this update lack this routing information.

See [status detection](architecture.md#status-detection) and [notification troubleshooting](troubleshooting.md#notifications).

## Closing a workspace or a terminal

Right-click a workspace, tab or agent and choose **Rename** to edit its name independently. Press Enter to save or Escape to cancel. **Close** in the tab menu ends all sessions in that tab. **End session** in the terminal menu, **Delete session** in the sidebar and `⌘W` in a terminal end only that session. Munni asks for confirmation before ending an agent that is working or waiting for input or approval. Closing a split tab always prompts once for the group and lists any busy agents. **Delete workspace** and the workspace’s `×` leave the sessions running. Use `munni session list` to find all sessions, including detached shells.

On macOS, `⌘W` ends the focused terminal session and moves focus to a neighboring pane, page, or workspace. A successful shell exit removes the session and pane. Closing the last pane closes its workspace. The app stays open when all workspaces are closed. Shells that exit with an error keep their output and exit status until you remove them.

Explicit termination also signals jobs that belong to the same POSIX session and forcibly stops remaining jobs after 1.5 seconds. Processes that start their own POSIX session are independent. On Linux, job enumeration requires access to `/proc`.

## Open a saved workspace

Select the **workspaces** heading or use the **Saved workspaces** button on the empty screen. Search by title, path or Task ID. Each top-level Task has one entry. Its workers belong to that workspace.

Use the panel icons in the **workspaces** and **task** headers to collapse each sidebar. Reopen a collapsed panel at the corresponding edge of the terminal toolbar, including in Tree view.

- **Switch** returns to an open workspace without launching another agent.
- **Restore** reopens the workspace with its terminal tabs, splits, tree and task details. Running terminals reconnect in place. For an ended main or worker session, Munni starts the linked Codex or Claude conversation in a fresh terminal. If a live shell has moved on to a different program, it stays intact and the conversation gets a separate terminal.
- A Task without a recorded conversation opens with its existing plan, test records and context. For older Tasks with multiple possible conversations, run `codex resume` or `claude --resume` from a free shell to select one. See [Codex inside Munni](agent-integration.md#codex-inside-munni) for how to switch conversations while keeping chat connected.

Closing a workspace keeps its live processes and records its layout under `~/.local/share/munni/closed-workspaces/` (or the configured runtime directory). Each saved pane can include the Task, working directory and verified provider and conversation ID. No command history or terminal output is replayed. Quitting only the desktop app leaves the server and its sessions running. Reopening the app reconnects to the last visible workspaces.

## Returning after a restart

Quitting the GUI keeps the server and its terminals running. Reopening Munni reconnects to those same processes. A full server stop or reboot ends the processes. On the next launch, Munni restores the open layout with fresh shells. It resumes each linked Codex or Claude conversation once, using its saved ID, matching Task and working directory. Selecting a workspace during startup returns to its existing tab. The layout file contains no terminal output, commands or process IDs.

See [agent integration](agent-integration.md) to link a conversation, or [workspace recovery](troubleshooting.md#workspace-recovery) if a saved layout fails to open.

## Tracking requests

Open **Tree → 전체 작업** to see linked plans and [work history](agent-integration.md#workspace-request-history). The hierarchy is topic, work item, then individual instructions. Expand a group to see its cards, including the collapsed list of completed work. Select a card to see its timeline or return to its live terminal.

- **새 그룹** creates a reusable topic. **편집** renames it. **그룹 해제** preserves its cards in **미분류**.
- Use **작업 상세 → 그룹** to move a card or create a group for it. The next agent reads the same saved assignment before choosing a destination.
- **여기부터 분리** separates the later instructions into a card in the same group. **작업 정리** renames the card or merges it into a selected destination, keeping the destination's group. The latest instruction supplies the card's status. Use the status selector to correct it.

An answer ending without an explicit result leaves the request at **확인 필요**. Test and deployment labels come from recorded results. **미커밋** shows files newly dirty at the end of the latest request, compared with its starting Git status. Expand Git in the timeline to see up to 20 paths per turn. Files already dirty at the start are excluded. Other activity in the same worktree can affect the comparison. HEAD changes and the local upstream difference do not confirm a push.

For a larger job, **계획용 Task 만들기** creates a Task on an unlinked terminal after confirmation. Ask the agent for a plan when ready. **계획 상세** opens the existing tree and test and Dev controls. Closed workspaces with history can be restored from **Saved workspaces** even without a Task. A fresh shell does not automatically resume an unlinked conversation.

## Navigating the task tree

- Switch between **Terminal**, **Tree** and **Panel** at the right end of the toolbar. **Panel** moves the current details into the center and keeps the live terminal on the right. Drag the divider to resize the terminal or collapse it to read the full document. Select **Terminal** to restore the original layout. A workspace remembers its selected view and terminal. Opening a worker with one live session takes you to that terminal, including a previously closed pane. Use the details icon to inspect it in place. If there are several matching sessions, pick one in the right panel.
- In **Tree**, peers stay on one row at every scale. Use **−** and **+** to zoom, click the percentage for 100%, or select **Fit tree to view** to recenter and show the whole graph. Drag empty space or a task card to pan up to one scaled tree width left or right and one scaled tree height up or down. You can also scroll with two fingers or zoom around the pointer with a pinch or ⌘/Ctrl + mouse wheel. Only the graph scales. Munni remembers the zoom setting for each workspace and goal.
- Tree displays a card for each planned implementation phase even before an agent has been assigned. Select a pending card to inspect its plan, tests and commits. Linking the phase to a child Task replaces that card with the assigned worker. Opening Tree never starts agents.
- Select a task heading in **Plan** to collapse its implementation, tests and PRs together. Select an item in **Task order** to expand and jump to it. **Plan** and **Git** group commits by repository and PR title. Set `prs[].repository` in the plan. Older plans can use a scope beginning with `repository · `.
- The tree shows goals, dependencies, parallel groups, progress and optional integration checks. Selecting a workspace restores its view. Only viewing the tree updates its local checkpoint. Expanding a change reveals the recorded reason, source terminal if available and attached evidence.

Tree uses solid borders for execution status. Yellow indicates work in progress, red indicates a blocked task or a request for input or approval, and green indicates completion. A prompt temporarily takes priority over the saved progress. The card returns to its current status when the prompt clears.

The selected card has a lighter background in dark mode and a darker background in light mode. If the terminal server disconnects, Tree keeps the last known task order and lets you inspect cached details. Use **서버 재연결** to reconnect in place or **터미널 재연결** on a card to return to its pane. For a closed agent with one saved conversation, the latter action resumes that conversation in a separate tab. Munni leaves existing shells untouched and does not send an implementation prompt.

For plan feedback and worker assignments, see [implementation plans](implementation-plans.md).
