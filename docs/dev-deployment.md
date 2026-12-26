# Dev deployment and verification

[Munni](../README.md) · [All guides](../README.md#documentation)

Every linked task tree ends with **Dev 환경 배포 및 테스트**, directly below **Integration tests** when present. Select it to see how to configure Dev if the plan or deployment settings are missing. Draft and confirmed plans can deploy once work is complete and the Dev service worktrees are clean and integrated. If any unit or integration test failed, was skipped, has not run or needs retesting, **배포 실행** asks for confirmation. **그래도 배포하기** applies only to that deployment and preserves all test results. **취소** leaves the services unchanged.

## Configure Docker Compose

Configure `dev.project` with the existing Compose project, `dev.composeFile` with an absolute path and `dev.services` with only services eligible for replacement. Use a build context inside the corresponding final worktree. Include shared files in each affected service's optional `paths`, or omit paths to fingerprint the full context. Existing projects need at least one container. Docker and the Compose plugin must be available.

For a grouped plan, [prepare and integrate the worktrees](git-worktrees.md#prepare-and-integrate-a-group) before deploying. See the [example plan](../skills/munni-terminal/SKILL.md#group-parallel-agents-for-review) for the shape of the Dev configuration.

## Preview and deploy

- After local integration, open **Dev 환경 배포 및 테스트**. Changed services are included automatically. Select first builds individually or use **변경된 서비스 모두 빌드에 포함** to add all first builds at once. Review the build and keep lists. **배포 실행** builds and replaces only the selected or changed services with `up --no-deps`.
- **배포 중** stays visible while Munni checks the running images and waits for the selected containers to become healthy, or running if they have no health check. **재배포** rebuilds and recreates the last recorded batch. Older records without a batch cannot trigger a forced restart. New changes or first-build selections take priority over repeating the last batch.
- Review logs and recheck health before recording manual scenarios. If deployment stops halfway, completed replacements stay in place. Check the new preview before retrying. The panel can send a correction to the main agent. No production deployment is involved.

## Connecting an existing ungrouped plan to Dev

For a plan created before groups and Dev were available, run
`munni plan dev-link <task-id> --revision <number> --file <dev.json>` after the tasks are complete.
The file contains the same `project`, `composeFile`, `services` and `scenarios` as a plan's `dev` block.
Omit `--file` to inspect the link. It applies only to that local plan revision. The reviewed plan, task assignments and test evidence remain unchanged.

Use a Git checkout root for each Compose build context and a worktree root from the same repository for each target.
Munni checks the linked branch and uses a separate Compose override for those build contexts. The original Compose file stays unchanged.
Return to Tree to inspect the preview. The link command never builds images or replaces containers.
