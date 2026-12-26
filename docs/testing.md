# Testing and evidence

[Munni](../README.md) · [All guides](../README.md#documentation)

**Tests** groups unit scenarios by worker before integration checks. Each summary includes the test purpose. Expand it for preconditions, steps, pass criteria, results and evidence.

## Review a scenario

In **Plan → Test plan** or **Tests**, use **+** beside a test to add a comment. Press **⌘ Enter** to save it. Both tabs share the same comments. **검토 요청** sends the test ID, current criteria and feedback together with implementation comments to the main agent. Use the trash icon and confirm to remove a scenario immediately from the plan, phase and commit links. This creates a new draft and preserves historical results and source files.

## Run a planned test

- Check `munni plan show PLAN_TASK --json` and `munni test list PLAN_TASK --json` before each planned test. The list includes each scenario and its plan revision. The CLI rechecks membership, revision and assignment after asynchronous Git checks, immediately before execution. Scope commands to the selected scenario. Munni cannot filter a suite launched directly in a shell or stop commands already running.
- `munni test run PLAN_TASK TEST --revision N -- COMMAND [ARGS...]` executes an explicit local command in the assigned directory. For a managed worker, run `prepare` first. Unit tests require its assigned checkout and branch. A change of test owner or execution directory can require a retest. It captures the exit code and the last 64 KiB of output. Failed commands also return a failing CLI exit code. `munni test record` stores manual results separately labeled as reported. Inspect evidence with `munni context evidence TASK SEQ`. Use the Task ID shown on the event. See `munni context --help` and `munni test --help`.
- Save implementation changes via `context add --kind change` before testing. Later recorded changes invalidate prior results for that worker and integration checks. Editing a scenario or assigned implementation can also mark its results for retest. Changes outside Munni are only known after being recorded. The server does not infer an approval from terminal output.

## Evidence and local storage

Activity and evidence persist in the `work` directory alongside `tasks.json`. Git snapshots include the branch, HEAD and status. Explicit `--git` also captures a bounded tracked diff. Attachments accept PNG or JPEG up to 1.5 MiB and text logs up to 128 KiB. Evidence including encoded attachments must fit in 3 MiB. Ensure test arguments, output, screenshots and diffs are appropriate for local storage. A blanket CLI permission grant also covers `test run`, which can start local processes. Prefer narrow grants for untrusted workspaces.

See [worktree preparation](git-worktrees.md#prepare-and-integrate-a-group) for grouped plans and [Dev verification](dev-deployment.md) for manual checks.
