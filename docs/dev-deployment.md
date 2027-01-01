# Dev deployment and verification

[Munni](../README.md) · [All guides](../README.md#documentation)

## From an approved plan to a local image

Open **Dev 환경 배포 및 테스트** in Tree to see the local build status. **계획대로 구현** fixes the repositories and services for that implementation request. Munni keeps this choice locally across progress updates and app restarts. Editing the plan invalidates it. Viewing an old plan never starts a build.

- Record each modified repository and final integration worktree in the plan's groups. Multiple groups targeting one checkout share the same build. The main agent explains how to run and deploy repositories without a root Dockerfile.
- Munni looks for a single existing Compose project with one matching Dockerfile build service per Docker repository. It redirects each build context to the [final integration worktree](git-worktrees.md#prepare-and-integrate-a-group) using a local override after checking Git repository identity. The original Compose file is unchanged.
- If that mapping is missing or ambiguous, Munni builds images from the Dockerfiles and leaves container replacement unavailable. The main agent explains the remaining steps. Docker and the Compose plugin are required for image builds.
- For custom Dockerfiles, multiple services in a repository or a specific project, set `dev.project`, an absolute `dev.composeFile` and the full `dev.services` list in the [reviewed plan](../skills/munni-terminal/SKILL.md#group-parallel-agents-for-review). Explicit settings take precedence. The service build contexts must point into the final worktrees. Optional `paths` must cover every input including shared files. Omit them to track the full build context.

Munni starts building once the plan is confirmed, its tasks are complete, the target worktrees are clean and integrated, and all tests pass. The desktop app can run the build with the Dev panel closed. For a Dockerfile that copies `build/libs/*.jar`, Munni runs the checkout's Gradle wrapper first, using `bootJar` for Spring Boot or `jar` otherwise. A single JAR must be present. A failed build leaves the current containers in place. Review the error and choose **다시 빌드** to retry.

## Verify and deploy

1. Review the build image IDs, the services to replace and the services to keep. Every approved service is included, even on the first build or when an existing image matches. A previous deployment never selects the next batch.
2. Choose **배포 실행** to replace the services. If test results have since changed, **그래도 배포하기** applies to this attempt only and preserves the evidence. **취소** leaves services unchanged.
3. Munni rechecks the plan, build inputs and all private image tags before replacement. It uses `up --no-deps --no-build --pull never --force-recreate` and checks that every resulting container uses the recorded image ID. A mismatch stops further replacement. Completed replacements stay in place. **재배포** uses the verified images again.
4. Inspect health and logs, then record manual scenarios. Services without a health check show only their running state. Send corrections to the main agent through the panel.

## Connecting an existing ungrouped plan to Dev

For a plan created before groups and Dev were available, run
`munni plan dev-link <task-id> --revision <number> --file <dev.json>` after the tasks are complete.
The file contains the same `project`, `composeFile`, `services` and `scenarios` as a plan's `dev` block.
Omit `--file` to inspect the link. It applies only to that local plan revision. The reviewed plan, task assignments and test evidence remain unchanged.

Use a Git checkout root for each Compose build context and a worktree root from the same repository for each target.
Munni checks the linked branch and uses a separate Compose override for those build contexts. The original Compose file stays unchanged.
Return to Tree to inspect the preview. The link command never builds images or replaces containers.
