# Implementation and test plans

[Munni](../README.md) · [All guides](../README.md#documentation)

Ask the main agent to use the Munni skill to publish a plan. It links the current terminal to a goal Task, creates child Tasks and updates the plan through the CLI. The [worker and scenario example](../skills/munni-terminal/SKILL.md#publish-the-tree-and-delegate) describes the optional `workers` and test `level` fields. Each worker refers to a child Task, can own commits in multiple PRs and can depend on other workers in the same plan. The CLI checks references and rejects cycles. Existing plans without workers still open.

## Review in Tree

Selecting a planned phase or assigned worker in **Tree** shows its own scope in **Plan**. Give each phase a short `summary`. Older plans use the worker description, linked commit purposes or an excerpt from the phase. For changes to a processing path, use `pipeline.asIs` for the actual code inspected and `pipeline.toBe` for the proposed behavior. Editing only these explanations creates a new draft while preserving progress and results. Record actual changes to scope in `implementation` as well.

Right-click a worker in **Tree** and choose **계획 보기** to open its Plan in **Panel**. Use **이전** and **다음** below the plan to move between workers in plan order. The counter shows the current position and total number of worker plans, skipping integration tests. The model and reasoning buttons set the next new Codex session. Each phase can suggest an `execution` object such as `{"model":"gpt-6.2-astra","effort":"high","reason":"Check the API boundary and its error cases."}`. Older plans get a recommendation from their scope. Desktop choices are saved separately by parent Task and phase ID and take precedence over recommendations. Changing them preserves plan approval, test results and running sessions.

**Plan** shows the goal and task order, then implementation paragraphs, test scenarios and planned PRs with their commits for each task. Each phase can supply `implementation`, a child `taskId` for delegated work, and the associated `commitIds` and `testIds`. Use stable IDs and blank lines between paragraphs.

In **Implementation**, click **+** to quote a paragraph or drag from **+** to quote several paragraphs. The selection stops at read-only sections and folded details. Plans without section headings retain paragraph comments throughout the implementation text. Dragging the text itself selects it for copying. Comments are saved locally with the quoted text and revision. If browser storage is full, Munni first omits source snapshots from sent feedback. A warning means the current edits are only in memory. Copy them before closing the window. **검토 요청** sends the batch to the main Codex or Claude terminal for feedback or a plan edit. The review does not approve a plan or start implementation.

Tree shows a count of review comments on each task. Before execution, a dashed red border marks pending feedback and a dashed green border marks unread revisions. Below the zoom controls, **의견 반영 요청** sends the comments together to the main agent for a plan revision. Counts clear on delivery. If delivery fails, the comments stay available for retry.

**계획대로 구현** authorizes the displayed revision and asks the main agent to confirm it if needed and begin implementation. If you have unsent feedback, choose whether to proceed without it or cancel. Both actions require an idle main Codex or Claude terminal. A delivery receipt means the request reached the terminal. Check the resulting plan or implementation progress separately.

Tree disables **계획대로 구현** once all assigned Tasks and any unassigned phases are complete. Plans without phases or workers use commit status, or the main Task status if there are no commits. Pending tests do not reopen implementation. **의견 반영 요청** remains available for new feedback.

## Publish and update a plan

Select a linked terminal to view its Plan and Tests in the right sidebar. The [Munni Skill](../skills/munni-terminal/SKILL.md#keep-implementation-and-test-plans-current) includes the full JSON format and an example with PRs, commits and scenarios. For an initial draft, use the intended Task ID in `$task`.

```sh
munni plan show "$task" --json
munni plan update "$task" --reason "First draft" --plan-json '{"goal":"Support refresh","approach":"Rotate tokens atomically","phases":[{"id":"rotate","title":"Implement rotation"},{"id":"verify","title":"Verify reuse"}],"prs":[],"tests":[]}'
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

## Assign and launch workers

Tree groups work by prerequisite depth. For independent planned workers, set `phases[].dependsOn` to `[]`. For dependent workers, list prerequisite phase IDs. Already assigned workers use `workers[].dependsOn` with sibling Task IDs. Some older numbered work-order paragraphs can show a preview. Verify it against the original plan before confirming.

After authorization, the main agent runs the following commands from the original managed Codex terminal. Confirmation with `--assign` binds missing workers in the reviewed revision and keeps integration scenarios on the parent. Legacy drafts can supply missing edges with `--dependencies '{"search":[],"analysis":[],"api":["search","analysis"]}'`. An actual content edit still requires another review.

```sh
munni plan confirm "$task" --revision "$revision" --assign --json
munni plan launch "$task" "$worker" --revision "$confirmed_revision" --json
munni plan dispatch "$task" "$worker" --session "$session" --revision "$confirmed_revision" --json
```

Use the returned revision and worker IDs, and the session ID from launch. Reuse an existing terminal for the same worker. A restored conversation can return `reused: true, restored: true` with no model or effort when the original launch settings are unavailable. The App Server verifies readiness before dispatch. The server checks dependencies on both launch and dispatch. Mark the prerequisite Tasks completed after verifying their results. Dispatch sends the current plan verbatim, excluding revision history. Documents larger than 128 KiB use version-checked pages. Generic terminal splits and conversation resumes keep their existing behavior.

See [worker reports](cli.md#worker-reports) for returning results and [Git worktrees](git-worktrees.md) for grouped changes.

## Plan content and revisions

Write `phases[].implementation` as a single string with [reviewable sections](../skills/munni-terminal/SKILL.md#implementation-reading-levels). Use `##` for Background, Current Behavior, Problems, Implementation and Acceptance Criteria as relevant. Use `###` for each problem or change and follow it with its key point. `#### 상세 구현` or `#### Implementation Details` folds technical paragraphs until the next heading. Keep outcomes and constraints visible outside it. Lists use one `- ` line per item. Munni renders this subset as text, with inline code in backticks. Review quotes still use exact offsets into the original string. Expand details before dragging a selection across them.

Opening an older plan never rewrites its body. For long unstructured implementations with a phase summary and linked commit purposes, Plan shows those planned changes and the linked test expectations alongside the expandable original. Reauthoring the implementation through the CLI is a content edit and can reset progress and checks.

Use [diagram notation](../skills/munni-terminal/SKILL.md#diagrams-for-implementation-plans) to let the user judge whether the design is appropriate and matches their intent. AS-IS follows the current code. Label operations by their roles, such as “validate parent” or “save block”. TO-BE follows the written implementation plan for the revision under review. Make its choices visible at a glance. For example, when the plan assigns creation to a dedicated API and later writes to the existing save path, show which request reaches each path.

Choose the form and level of detail around the implementation decision the developer may want to revise. Consider what the first view alone lets them judge. A table can compare independent rules, while a shared destination can make reuse across branches easier to trace. When revising a diagram, feel free to combine or drop views that repeat the plan or obscure the change. Supporting facts can stay in the text or node details. Keep development and test procedures distinct from the behavior that would run in the product.

`@diagram key | title` identifies a view. Matching keys compare views. Each side can also have its own views. Declare nodes with `id | label | optional detail` and connect them with `a -> b | relationship`. AS-IS is neutral. In TO-BE use `id added | label`, `id changed | label` or `id kept | label`. Shared IDs default to kept, even when labels differ. A missing ID carries no change information.

For graphical flows, add `@layout flow` below each header that needs a graph. The other side can use a different representation. Use `@label id | POST /files` to put an API or other visible subtitle on a node. Select a node to see supporting details such as file locations and function names. Use `@decision id` for a diamond. Edges can also split and rejoin without a decision marker. A TO-BE flow can mark an individual edge with `a -> b | condition | added`. The optional third field accepts `added`, `changed` or `kept`. A new route can lead to an unchanged operation.

Use `@group title` and `@end` to enclose related operations, including in graphical flows. For example, a transaction boundary can show which writes succeed or roll back together. Only explicit links connect the nodes. Views without `@layout flow` also support `@tree` for nesting, `@table` for comparable rules and `@sequence` for overlapping events. End each block with `@end`. Combine blocks by linking individual entries, rows and events by ID in the same view. Write links outside data blocks. Wide tables reflow into labeled records when space runs out.

A data relationship can clarify which record an operation changes or which value selects a path. Choose the form that explains the plan, from an edge label to a separate view. A diagram can omit data annotations entirely. A repeatable `@field id | text` displays a row on a node or tree item. Tables and sequences use their own cells. An optional TO-BE mark, as in `@field reply | expiresAt | added`, applies to that row alone. Supported marks are `added`, `changed` and `kept`. The renderer never derives a field change from its parent or from wording.

An optional `@review` line in TO-BE highlights a choice above the comparison. Each pipeline can have multiple views with different layouts. Existing `@flow Title` pairs and older drawings remain readable.

Check the diagram source against the code for AS-IS and the written plan for TO-BE. If a plan differs from an earlier discussion or sketch, report the difference separately. Keep the discrepancy visible for the user to assess and never silently change the plan or its depiction to resolve it.

Munni validates diagram syntax on submission and displays the result in the Plan panel. Creating, revising or redrawing diagrams needs no HTML preview or visual inspection, including when the diagram is the only change. Check the rendered diagrams at panel width when changing the renderer or when the user requests visual verification.

Confirmation requires the exact revision reviewed. For progress, use the revision read before beginning the work, then the revision returned by the previous progress report. Other commits may progress concurrently. If the content or the same commit’s status changed, review the changes before resubmitting. Requirements, planned files and linked test changes reset the affected commits to pending. Renaming a PR or rewording a commit message preserves progress.

Use the documented JSON fields. Unsupported fields are rejected. Store the user and main agent’s agreed assignments in `workers`. Use `task update --cwd` for the effective worktree path.

The server stores each plan in `plans/<task-id>.json` beside `tasks.json` and removes it when the Task is deleted. Input is limited to 3 MiB. When a replacement would exceed the saved plan limit, long change descriptions in the newest history entry may be abbreviated. The current plan body stays complete. The saved plan including history must fit in 3 MiB when encoded as compact JSON. Plan publication never starts workers, runs tests, creates branches, merges PRs or deploys code.
