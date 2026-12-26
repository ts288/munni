# Git worktrees and local integration

[Munni](../README.md) · [All guides](../README.md#documentation)

## Compare the plan with local commits

**Git** stays open when switching between agents in the same workspace. The top section shows the agent’s planned PRs and commits. Delegated commits and the latest recorded Git snapshot are separate disclosures.

- The Task header shows the current stage and next action. The Git tab shows the current local branch and changed file count, including untracked files. Expand it to check the worktree, Task directory and terminal launch directory. In **Git**, **Connect** picks a local worktree for this agent. **Use auto** restores automatic selection. This only changes the view and leaves the shell directory and checkout untouched.
- The local graph follows the selected worktree’s HEAD and its ancestors, with local branch labels, merge lines and expandable commit details. It works without a plan or linked Task. Select **Show older commits** for more history (up to 2,000 commits). The panel refreshes on selection, focus and agent activity changes. Use the refresh button after manual Git commands. No remote branches, fetch or automatic commits are involved.

## Review groups

For new plans see the [grouped planning example](../skills/munni-terminal/SKILL.md#group-parallel-agents-for-review). Use a separate review group per change and repository. Tree shows each group as a single task. Select the card to expand its agents in place and inspect their scoped plan on the right. Groups can stay open together. A group with parallel implementation phases has a final merge agent. A single implementer can use the PR checkout directly. Plans without groups keep their existing layout.

## Prepare and integrate a group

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

See [testing](testing.md) for test evidence and [Dev deployment](dev-deployment.md) to preview the integrated work.
