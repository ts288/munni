---
name: munni-commit-tracking
description: Register each commit just created in a verified Munni workspace with recording enabled. Use for an active recorded instruction or an assigned plan worker.
---

# Register the new commit

This workflow grants no permission to commit or push. Skip external sessions and workspaces with recording off.

Immediately after each successful commit, in the worktree where it was created, verify the new full SHA against the creation result with `git rev-parse --verify HEAD`. Do this before another commit or branch switch. Skip failed, unchanged, checkout-only and ambiguous results. Never infer ownership from history or a commit title.

- With an active instruction, run `munni commit register --request ID --sha FULL_SHA --json`. Use the id returned by request start. Agent turn IDs and plan commit IDs are separate.
- Only a verified worker of a confirmed plan running in its assigned managed worktree without an active instruction may run `munni commit register --task ASSIGNED_TASK_ID --sha FULL_SHA --json`. Never switch to this mode after a failed registration.

Repeat for every new commit across repositories. An amend can create a new SHA. Preserve older links. Continue reporting plan progress separately with `munni plan commit-status`.

On a transient failure, retry once using the same owner and SHA while the instruction or assignment is still active. Preserve Git results and report any unresolved registration separately from commit success.
