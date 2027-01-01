---
name: munni-discussion
description: Start and maintain a durable discussion tree when the user wants to refine a Munni plan, through design choices, revisits, registration, implementation and handoff.
---

# Capture the reasoning behind the work

Use the user's language. Read their intent and the prior conversation. Do not classify sentences by keywords, count questions, predict a next topic or make a node per message. Ordinary conversation needs no Task.

## Start during refinement

- Check `munni pane current --json` and match the goal to the linked root Task. Never overwrite an unrelated Task. For a new goal in a free terminal verify the repository, check existing Tasks, then use `munni task create --current --project PATH --cwd WORKTREE --title "goal" --json`. Recheck the caller and Task. Reuse the saved root on reconnect.
- Read `munni context show TASK --json`. If there is no discussion, write the root immediately. Include the original need and prior constraints even if the latest message is short. Do not create a Plan, child Tasks or worker terminals during refinement.
- Record substantive changes as they happen. Use the returned discussion revision, independent of the Task and Plan revisions. On conflict reread and reconcile. A failed read is never an empty tree.

## Keep the user's requests visible

At the first refinement and on every revisit, read the actual user requests in conversation order. Record what the user wanted in **요청한 작업**, separately from the reasoning path and the eventual agreement. Use judgment about intent. Do not infer requests from keywords, tool activity, background bullet counts, or the number of decisions.

- Group closely related examples of the same change. Preserve independent changes, their original order, and every concrete condition. Keep a tentative request tentative. Keep alternatives, corrections, implementation choices and scope added by the discussion in their branches. A later independent user request gets a new entry at the end. Skip QA instructions to rewrite the discussion itself.
- Save one record per request using the existing branch command. Set `kind:"work-request"` exactly, with a stable ID, the goal as parent, no role, a short action title and original requirements in `summary` as separate bullets. A title should tell a developer what to change in one line, e.g. “선택한 주문만 CSV로 저장”. Specify the distinguishing condition, such as “선택한 주문만”. A bare feature name such as “CSV 내보내기” loses the user's intent. Use `details:[]` unless more original context is needed. Always pass the saved `currentId` explicitly. A request is not a discussion step.
- Use `relatedIds` for the real branches that explain this request. Put the most useful specific branch first, usually the latest check or decision with its causal path. Include other independent paths for this request. Share a branch ID across requests when it genuinely applies to both. Avoid the goal, the overall agreement and unrelated decisions. When there is no discussion yet, omit the links and update the same record when branches exist.
- Reuse IDs and insertion order on subsequent passes. Supply a reason for changes. Keep the user's original ask distinct from the later solution. Do not rewrite it to match the agreement. Never use a request as a parent, a discussion link target or the current branch.

Reread the saved records. Check them against the user's initial wording, including examples, later requests, links, and the unchanged current branch. Verify that each linked path explains why its last question arose. A summary or QA pass must not add duplicate requests or a new plan.

## Write a branch

Write for someone resuming work from the narrow Context panel. Use the user's language. Apply this style to new and revised branches, including the selected branch's details.

- Title the parent with the problem the user wants to solve. Put a proposed solution under it. Preserve the premise of the latest question and what led to it. Keep proposals, verified facts and decisions distinct.
- In Korean use **개조식** throughout. Use a short heading and concrete fragments such as “선택한 2건만 저장”, “전체 3건이 파일에 포함됨”, “선택이 없을 때의 동작 미정”. Avoid prose endings like “합니다”, “한다”, “했다”. A genuine open question may end in “?”.
- Put one fact, condition or consequence in each array element. Aim for about 30 Korean characters per item. Preserve identifiers, actors and constraints. Split long items by meaning. A paragraph ending in “함” is still a paragraph.
- In one or two summary items, explain the premise that led here and the consequence or decision at stake. The path shows only the most recent branches. Preserve the user's scenario even when older ancestors are hidden. Use the details for evidence, alternatives or unresolved choices under short headings. Skip empty headings, counts and speculative next steps.
- Munni renders a hyphen for each array entry. Omit bullet characters and embedded newlines inside these strings. For the separate context turn, use the same concise style with real newline-separated `- ` bullets in the answer.

Save each edit with one standalone command, including in a read-only workspace. Replace TASK and N with the verified ID and current discussion revision.

Pass the complete edit as one single-quoted JSON argument. Encode a literal apostrophe inside JSON text as `\u0027`. Use the same form for a new node, a correction or a return to an existing branch. Run sequentially, using each returned revision for the next edit. Avoid pipes, here-documents, temporary files and wrapper scripts. Do not request elevated permissions just to supply input. If access fails, stop and report the exact failure. Reread the saved tree before resuming an uncertain write.

Start at 0 for a new tree. Use stable short IDs. The first node has a null parent and names the final goal. Each later node names its direct cause as parent. A node becomes current unless currentId explicitly preserves another location.

Every node requires all six fields: `id`, `parentId`, `kind`, `title`, nonempty `summary` and `details`. Use `"details":[]` when the summary suffices. Each detail needs a title and a nonempty items array.

Use `role` for a question, verification, alternative, decision or final agreement (values `question`, `verification`, `alternative`, `decision`, `agreement`). Reserve agreement for the user's explicit confirmation of the overall design. It does not register a plan. Keep `kind` as a short display label in the user's language. Where useful, add `question` (the issue with its premise, for detail and quotation), `caption` (short map topic), `mapSummary` (one key takeaway) and `relatedIds` (other existing branch IDs that explain this one).

```sh
munni context branch TASK --revision 0 --edit-json '{"node":{"id":"goal","parentId":null,"kind":"목표","title":"선택한 주문만 CSV로 내보내기","summary":["주문 3건 중 2건을 선택해도 전체 3건 저장"],"details":[{"title":"확인한 원인","items":["orderCsv에서 선택한 주문 번호 무시"]},{"title":"선택한 주문이 없을 때","items":["파일 생성을 건너뛸지 결정 필요","대안은 열 이름만 있는 파일 생성"]}]}}' --json
```

For a request linked to an existing discussion branch named `choice`, while that branch is current, replace the IDs and revision with the actual values.

```sh
munni context branch TASK --revision N --edit-json '{"currentId":"choice","node":{"id":"req-export","parentId":"goal","kind":"work-request","title":"선택한 주문만 CSV로 저장","summary":["주문 3건 중 2건 선택 시 해당 2건만 저장"],"details":[],"relatedIds":["choice"]}}' --json
```

To resume the goal after discussing another branch, use the current revision.

```sh
munni context branch TASK --revision N --edit-json '{"currentId":"goal"}' --json
```

- Follow the causal chain from goal through existing behavior, problem, constraint, alternative, assumption, question, verification and decision. Use a short natural kind for the specific branch. Explain what made this concern relevant, who is affected and what remains undecided. State the concrete failure or tradeoff in the first summary line. Show assumptions separately from verified observations.
- Before saving, read the path and preview the bullets. Each bullet must stand alone. Replace dangling clauses such as “연결 방식을 바꿀 때” with a complete fact such as “연결 방식 변경 후에도 세션별 환경변수 필요”. Split any item that bundles multiple steps or reads like a paragraph. Keep prompts, raw transcripts, private reasoning, secrets and tool logs out.
- Keep causal steps visible. If a question about consequences leads to a separate check of the underlying rule and then a decision, keep the question, check and decision as linked nodes. A clarification or correction of the same point can update a node with unchanged ID and parent, all its fields and a top-level `reason`. Do not hide distinct steps in edit history. Keep rejected alternatives and their reasons.
- Choose a parent by asking which problem or finding caused the new point. A deeper check belongs under that issue. A separate concern branches from its common goal. For a revisit, start at the original issue. Never chain topics merely because they came one after another. Keep each local decision under its real cause. Use `{"currentId":"existing-id"}` to resume a branch. Browsing alone never moves the discussion.

## Summarize an explicit overall agreement

Treat a final agreement as a synthesis of the user's decisions. Do not infer confirmation from a request to review or reformat. Keep the original scope, uncertainty and exclusions intact.

1. Read the entire tree. The goal's summary becomes **작업 배경**. Use at most three short bullets, even when there are many topics. Show what the user was trying to do and the concrete problems that got in the way. Keep individual cases, earlier constraints and exceptions in the goal's details or their original branches. When revising a long summary, keep the displaced facts accessible there.
2. Choose one decision per coherent area. Prefer existing decisions. If several independent decisions together define one area, record a concise topic decision under their common cause with `role:"decision"`, linking its supporting decisions in `relatedIds`. Use a short user-facing `caption` such as “주문 선택 범위”, a title stating the outcome, and two or three separate summary items explaining what changes and under which condition. Preserve evidence in the linked branches. Do not invent a new decision or duplicate an existing group when refreshing a summary.
3. Create the overall `role:"agreement"` directly under the **goal**, even if the last conversation went deep into one topic. Its `relatedIds` are the topic decisions in reading order. The panel displays their captions and summaries as clickable sections. Do not repeat each bullet or dump every verification into the agreement. Summarize the combined result in the agreement's own title and summary. Use details for preserved behavior, explicit exclusions and the actual handoff state at confirmation. Never imply that a plan has been registered or implementation started without evidence.
4. When updating an older agreement, preserve its ID, original immutable parent and history. Munni displays overall agreements at the goal. Supply the reason for each correction. Keep `currentId` on the original active node during intermediate edits. Restore the correct current branch after editing. Reuse original decision IDs through the topic links, including constraints that still matter.
5. Reread the saved tree. Compare the request list under the goal with the user's instructions. Check that one to three background bullets explain the motivation. Walk from the agreement through each topic to its sources. Confirm that all existing decisions remain reachable and that independent topics do not appear as causes of one another. Verify one specific branch using its last three ancestors. A returning developer should be able to explain the premise, what was checked and what was chosen. Revise if needed. Keep the regular short context turn separate.

For example, if an order export discussion ends with a question about the file name, the overall export agreement belongs under the export goal. Link both the selection rule and the naming rule. The naming rule alone cannot explain the whole export feature.

## Verify the design reference
- For an agreed HTML mockup, carry the exact reference, relevant states, intentional exclusions and the manual fidelity check from munni-terminal into the plan and handoff.

## Link the discussion to the Tree

Before a requested registration or revision, reread the saved discussion and the plan. Map each phase to the requests and specific decisions that motivated it. Use the user's intent and the causal path. Do not assign by position, word overlap, model recommendation or the order in which people spoke.

- Write `discussionIds` on each phase, most useful first. Use stable IDs from this Task. One branch can explain multiple phases. A group combines its phases' links. Give a merge phase the relevant decisions from the work it joins.
- Link a request ID to follow its current paths as the discussion evolves. If only part of a request applies, use just the specific branch ID. For example, link a selection filter to `["filter-rule"]` and an empty-file policy to `["empty-rule"]` even if both came from `req-export`. Use `[]` for a phase with no related discussion. Do not attach the goal or the entire agreement to every phase.
- Keep the phase summary self-contained. Explain the user's problem, relevant constraints and intended change. Keep undecided alternatives separate from the accepted scope. After registration verify the links and dependencies with `munni plan show TASK --json`.
- When the user revisits a decision, record the new branch under the relevant cause and update the request's links. Leave the plan untouched until a revision is requested. Preserve existing references on the next revision, correcting links for changed scope. Never revise a confirmed plan just to backfill references.

## Transition to execution

Only after the design is settled and the user requests a Tree or registration, compare decisions with current code and publish the scope, phases, planned workers, dependencies, tests and Git changes using munni-terminal. Keep the same root. Confirmation alone never starts work. Wait for separate implementation authorization before assignment, launch or dispatch. For an explicit implementation request in the conversation, verify the reviewed revision and run `munni plan confirm TASK --revision N --assign --json` from the original main before launching workers, even if the plan was already confirmed. Report phase or Task status when work actually starts.

Workers record progress, decisions needed, blocking prerequisites and verified results on their own Tasks. The main records the final outcome with changed behavior, reasons, checks, actual hands-on coverage and remaining work. Never infer a pass from a completed Task.
