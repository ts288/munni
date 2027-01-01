# Getting started

[Munni](../README.md) · [All guides](../README.md#documentation)

Use these steps to run Munni from a checkout and open a sample plan in Tree. You can try the plan without signing in to an agent or changing any provider settings.

## Build requirements

Run `npm ci` and `npm start` with Node.js 22.12+, its development headers, and C and C++17 compilers. If the headers are installed separately, set `NODE_INCLUDE_DIR` to the directory containing `node_api.h`.

- macOS requires the Command Line Tools, curl and unzip. The first build downloads the official [libghostty-vt 1.1.0 XCFramework](https://lib.ghostty.org/vt/installing.html), verifies its SHA-256 digest, and caches it in `node_modules/.cache/munni`. The native module statically links the macOS library for the current CPU.
- On Linux, install libghostty-vt 1.1 or later and its headers. Make sure `pkg-config --cflags --libs libghostty-vt` works and the library is on the dynamic loader's search path.

## Start the desktop app

```sh
git clone https://github.com/ts288/munni.git
cd munni
npm ci
npm start
```

`npm start` builds the project and runs the standard `electron-forge start` command. Development uses the installed Electron executable and its original Dock icon. `npm run build` only compiles the application.

## Open your first tree

Select **+** next to **workspaces**. In the new Munni shell, change to a project directory you own. Run `munni pane current --json` and check that `taskId` is null. Use a fresh workspace if a Task is already attached.

The following example saves a local Task and draft plan. It leaves project files alone and starts no agents.

```sh
task=$(munni task create --current --project "$PWD" --title "Search saved notes")
munni plan update "$task" --reason "First draft" --plan-json '{
  "goal": "Search saved notes",
  "approach": "Build the API and search panel in parallel.",
  "phases": [
    {"id": "api", "title": "Search API", "dependsOn": [], "summary": "Filter notes by title or tag."},
    {"id": "web", "title": "Search panel", "dependsOn": [], "summary": "Keep filters in the URL."}
  ],
  "prs": [],
  "tests": []
}'
```

Open **Tree** and select **Search API**. You should see the two tasks on the same level and the selected summary in **Plan**. The Dev node explains how to configure a Compose project. You can leave it unconfigured.

## Start a coding agent

In a fresh workspace, change to your repository and start your installed `codex` or `claude`. Its name should appear under **Agents**. To revisit an earlier session, open [Saved workspaces](workspaces.md#open-a-saved-workspace).

For automatic conversation linking, see [agent hooks](agent-integration.md#restore-tasks-with-codex-or-claude-code). To ask Codex to publish and maintain its own plan, see the [Codex skill](agent-integration.md#codex-skill). Read [Codex command permissions](agent-integration.md#codex-inside-munni) before granting access to other terminals.

## Build, test and package

Run `npm test` to build the runtime and run the regression suite. The test command also type-checks the renderer. Tests use temporary data, in-memory connections and isolated PTYs. Run `npm run test:electron` on a graphical desktop to check the sandboxed preload, workspace creation, renderer reload and reattachment to the same PTY.

Run `npm run package` to build the app for the current platform and architecture. On Apple silicon, open `out/Munni-darwin-arm64/Munni.app`. [Forge packaging settings](../forge.config.ts) use the package's `productName` and the icon in `assets/icon-ingeori`. macOS packages use local ad hoc signing. Public distribution requires a Developer ID signature and notarization.

See [troubleshooting](troubleshooting.md) if an earlier server build is still running.

### Update a local macOS installation

Save your work and quit Munni. **Stopping the terminal server ends every session.** From a separate terminal in the checkout you want to build, run the following commands. Skip the first one if the server is already stopped.

```sh
npm run server:stop
npm run update:local
```

The updater builds the current working tree, verifies the signed bundle in a temporary directory, replaces `/Applications/Munni.app` and opens it. Munni starts the server. The updater leaves `out/`, CLI links and agent settings alone. If the app or server is running, the updater stops before replacing the app.

If `~/.local/bin/munni` points to `/Applications/Munni.app/Contents/Resources/app/bin/munni`, it follows each update. The CLI installer respects that link and the hook installer uses it for Codex and Claude Code.
