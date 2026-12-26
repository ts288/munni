# Local architecture

[Munni](../README.md) · [All guides](../README.md#documentation)

## Terminal server and views

The desktop app starts the local terminal server. The server answers terminal queries using libghostty-vt even before a terminal is opened in the GUI. Close the window or quit the app with `⌘Q` to leave sessions running. Opening Munni again reconnects to the same processes and shows the last selected workspace, terminal or tree. The selected terminal receives keyboard focus when attached.

Each attached view uses native libghostty-vt in Electron's main process for terminal state, scrollback, keyboard and mouse encoding. React draws the visible rows. If the start of the output stream has fallen out of the server's bounded history, the server sends a snapshot of the live terminal screen when possible. Older scrollback and inactive screen buffers may be unavailable.

## Status detection

Munni sends the desktop notification itself. For Codex and Claude Code, the terminal server checks the live terminal title and controls alongside hooks. The title can indicate a Codex action request or an active spinner. When those cues are absent, Munni examines the latest prompt, approval controls and activity timer. A live working indicator clears a transient permission wait, even if the user responded outside Munni. Explicit questions and approvals recorded on the Task stay open until resolved. The title is used locally for detection and stays out of notification text.

In interactive shells Munni recognizes command boundaries from OSC 133 or the bracketed paste mode changes used by zsh and bash. A foreground command returning to the prompt triggers a completion notice regardless of its exit status. Common confirmation prompts such as `[Y/n]` trigger an input notice. Custom prompts, commands running after the shell returns and shells without these markers may not be detected. Notification text only identifies the workspace, agent and terminal.

## Runtime and data directories

The server saves Tasks in `~/.local/share/munni/tasks.json` and open workspaces in `layout.json` beside it using atomic replacement. A custom `MUNNI_RUNTIME_DIR` keeps its own files. Keep this directory across restarts to retain both.

The default socket is `/tmp/munni-<uid>/terminal.sock`. To isolate an instance, set `MUNNI_RUNTIME_DIR` to the same absolute path in both the desktop app and CLI. The directory must belong to your user with mode `0700`. It holds both the socket and saved data when overridden.

See [worker reports](cli.md#worker-reports), [plan storage](implementation-plans.md#plan-content-and-revisions) and [test evidence](testing.md#evidence-and-local-storage) for the data each feature keeps.

## Source layout

| Directory | Responsibility |
| --- | --- |
| [src/renderer](../src/renderer) | React workspace, task tree, terminal display and review panels |
| [src/preload](../src/preload) | Desktop API exposed to the renderer |
| [src/main](../src/main) | Electron lifecycle, notifications, Git views and Dev actions |
| [src/server](../src/server) | Terminal sessions, workspace state, plans and worker reports |
| [src/runtime](../src/runtime) | Terminal engine, socket helpers and local Git operations |
| [src/cli](../src/cli) | Commands for users and agents |
| [src/shared](../src/shared) | Protocol, data types and shared logic |
