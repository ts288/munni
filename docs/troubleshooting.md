# Troubleshooting

[Munni](../README.md) · [All guides](../README.md#documentation)

## Workspace recovery

If a saved layout is unreadable or a terminal cannot start, Munni opens the available terminals and warns the desktop client. Before the next layout save, it copies the exact original to `layout-recovery-<id>.json` beside `layout.json`. If copying fails, the server leaves the original untouched and logs the error. Before a new save, the original is still `layout.json`.

To retry, restore access to the missing directories first. Save work in all running sessions, quit the app and stop the server using `npm run server:stop`. This ends every session. Keep a separate copy of the current layout. If Munni saved a recovery copy, restore the desired compatible copy as `layout.json` before reopening the app. Restoring a layout does not replay previous shell commands.

## Running an older server

The GUI and CLI quietly reuse a running server when its protocol is compatible. Open **Settings…** (⌘, on macOS or Ctrl+, on Linux) to compare the running and bundled builds. **Update pending** means the builds differ. You can keep using active terminals, but changes to server behavior take effect only after switching servers.

An incompatible protocol blocks normal use and displays recovery instructions. When connected to a version 1, version 2 or unversioned server, CLI `session list`, `read`, `send`, and `key` remain available to save work.

**Stopping the server ends all its sessions.** To switch to the bundled server, finish your work, quit the desktop app, run `npm run server:stop` in this checkout and reopen the packaged app. For development, reopen with `npm start`.

## Socket access

Start Munni first. Compare the [runtime directory](architecture.md#runtime-and-data-directories) used by the GUI and the CLI. If `munni pane current --json` works in a Munni shell but fails inside Codex with `EPERM`, check [Codex command rules](agent-integration.md#codex-inside-munni). Managed restrictions may still apply.

## Recover a missing terminal link

For an unlinked terminal, open **Tree** or the right sidebar and select **Link existing task to this terminal**. This separate action attaches the selected Task to the current shell. **Create new task** requires a name and an absolute project directory. Both actions preserve the shell directory. Verify it before editing.

For a new plan inside Munni, run `munni pane current --json`, then `munni task create --current --project /absolute/project --title "Goal" --json` in the unlinked terminal. Use `munni task attach TASK_ID --current` instead to recover a saved task. Publishing with `munni plan update TASK_ID --current --file plan.json --json` checks that the target is linked to the calling terminal. The unqualified commands remain available for external automation and creating workers.

## Resuming a conversation

If Codex reports that the conversation is open in another app, finish there and close that conversation. During automatic recovery, Munni waits for the writer lock to disappear and sends a single `r` only on the Codex retry screen. Typing in the terminal disables automatic retry. You can still press **R** yourself. Munni never removes the lock or forks the conversation.

The Task reconnects through the SessionStart hook or a confirmed pairing. If Codex misses its hook, Munni can also verify that the process holding the saved conversation's lock shares the restored terminal. For a server that missed this check, run `munni pane list` and then `munni pane recover SESSION_ID` with the unlinked terminal's session ID. Recovery requires a matching saved pane, Task and local Codex writer. If verification is unavailable, use **Link existing task to this terminal**.

## Notifications

On macOS, open **Settings** with **⌘,**. Under **터미널 알림**, check the last detected terminal event or try **완료 알림 테스트** and **승인 요청 테스트**. Both tests exercise the native notification path without running a command. Munni checks the notification ID in Notification Center. A receipt confirms delivery, but Focus and notification presentation settings can still hide the banner. If the test succeeds and an actual terminal event is missing, check the running terminal server build and agent hooks before restarting anything. Stopping the server ends all terminal sessions.
