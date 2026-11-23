# Deliver Segment 3 from the current product baseline

Start product development on `feat/segment-3`. Use the existing product tests
and verification command. Remove collector Units 4, 5, and 6 from the current
delivery schedule. Preserve their completed prerequisites without treating the
collector as delivered.

This is the revised execution plan, dated 2026-11-23. The tooling closeout and
product baseline checks are complete. Product source implementation has not
started. Continue with the Segment 3 design below, then obtain its approval
before implementation, as required by [CONTRIBUTING.md](../CONTRIBUTING.md).

## Define the result before starting work

Finish with a product that preserves finding numbers across reviews, selects
the correct incremental range, rechecks old findings, handles author replies,
and recovers from partial work or damaged state. Prove these behaviors through
the production review and publish paths. Merge the reviewed product, then use
that merged revision from the product checkout.

Keep the feature scope and all acceptance rows in
[PLAN.md](../PLAN.md#segment-3-incremental-review-and-fix-follow-up). Separate
local proof from live model and GitHub proof. Do not declare complete delivery
while a required live row remains blocked.

The final state has four requirements:

- Segment 3 works through the public product commands and pinned workflow.
- Every required product acceptance row has passing evidence. A blocked row
  keeps the delivery incomplete.
- The retired tooling work has a durable disposition and no scheduled next unit.
- The product checkout contains and successfully uses the merged product changes.

## Use the product checkout as the development base

The verified starting state on 2026-11-23 is:

| Item | Verified state | Treatment |
| --- | --- | --- |
| Product branch | `feat/segment-3`, clean before this document | Continue product work here. |
| Local and remote `main` | `944c1bdb3d8ae5e0c6262e1f4c741875ebc70381` | Recheck the remote before implementation. |
| Collector branch | `feat/verification-core-coordinator` at `6cc9673122ac23490c350563e19ad00367248a24` | Preserve as an unshipped candidate. |
| Accepted local tooling base | `4a6116c2f78711b8cc8d7deac94690e88c54ada1` | Preserve separately. Do not make its integration a Segment 3 prerequisite. |
| Provider work | `feat/verification-tooling` and `preserve/provider-wip` | Preserve the unaccepted work. Do not merge its history into the product. |
| Completed fixture | `PulseInjector/java-review`, run `44999307280`, attempt `1` | Retain its existing failed-run evidence. Do not use it as successful review proof. |

The product checkout already has `verify`, `verify doctor`, area verification,
`smoke:model`, and `smoke:review`. It does not have the core branch's `plan`,
`run`, `inspect`, `replay`, or `--reuse` commands. It has no public `collect`
command. Run commands from the checkout whose source is under test.

## Close the tooling work before opening new product work

This setup checkpoint was completed on 2026-11-23. The product's default
verification and GitHub area passed. Retain the procedure for recovery and
changed inputs. Do not repeat the completed workspace migration or start
collector work from its historical records.

1. Verify the physical product root, branch, full `HEAD`, index, and worktree.
   Account for every existing change before editing. Commit only the authorized
   documentation and product work. Do not reset or discard files.
2. Recheck authoritative remote `main` and its relation to the product branch.
   If it moved, inspect and integrate the relevant changes without overwriting
   product work. Record the resulting full base SHA privately.
3. Close the collector release as **cancelled, not delivered** in the private
   execution record. Retain the accepted unit results and full candidate SHA.
   Remove `Unit 4` as an automatic next action. Treat the old tooling delivery
   design as the historical plan for that cancelled release.
4. Inventory live child tasks and deadline tasks belonging to that release.
   Stop only an identified active child. Disable its outstanding reminders.
   A stopped task leaves its files intact. Do not restart old coordinators.
5. Copy the three retained fixture ZIPs from temporary storage into an
   owner-private evidence directory outside the repository. Preserve the
   independent target and pin records. Verify byte counts and SHA-256 values
   against the retained reference before and after copying. Record the new
   locations privately. A successful copy proves retention, not collector
   acceptance.
6. Keep the preservation bundle and worktrees. Record which ones are historical
   and have no writer. Worktree deletion is not part of this checkpoint.
7. Update the product plan's stale current-state paragraph. Segment 2 is merged
   through PR #15, and live acceptance remains open in issue #14. Record this
   revised delivery route without importing the collector or provider code.
   Commit the plan and scope updates as one documentation checkpoint.
8. Establish the product baseline before source edits. Run these commands from
   the verified product root and retain their output:

```sh
git status --short --branch
git rev-parse HEAD
bun install --frozen-lockfile
bun run verify doctor
bun run verify
bun run verify --area github
```

If a baseline check fails, classify that failure before changing product code.
Fix a prerequisite that blocks the touched behavior. Record an unrelated
failure separately, but do not report the full baseline as passing.

Exit this checkpoint with one product writer, no active collector job, durable
fixture copies, and an accurate starting record. Keep the old code available
without giving it a place on the current schedule. Reopening it requires a new
task with a named consumer and a demonstrated gap in existing tools.

## Remove tooling prerequisites without removing product proof

At the setup checkpoint, record this explicit scope change in `PLAN.md` and
the private execution record. The previous tooling design's requirements to
build keyed provider operations, runner probes, `collect --compare`, or a
workflow dispatcher before their first use no longer block this product route.
Those tools remain outside this delivery.

Keep the production retry limits, shared deadline, credential isolation,
publication identity checks, and uncertain-write handling. Retain explicit
authorization for paid calls and fixture mutations. Do not replace the retired
collector with an attestation service, a generic manifest system, a new retry
engine, or a second verification command framework.

Use the product's existing result files, manifests, publish records, and
timestamped reads. Add a product field only when a specific acceptance row
cannot otherwise be proved. Do not add a general capture script by default.

## Settle the product design before implementing the state change

Write `docs/segment-3-design.md` and review it before source implementation.
Follow the boundaries in [AGENTS.md](../AGENTS.md). The design must settle:

- The new comment state, finding identity, generation, migration from version 1,
  and rebuild behavior when migration fails.
- Ownership of scope selection, recheck results, author dispositions, and the
  checkpoint update that becomes valid only after a matching publication.
- Data passed between the parent, worker, result validator, handoff, renderer,
  and publisher. Untrusted comments and model text enter through their parsers.
- One total deadline for preparation, discovery, recheck batches, verification,
  cleanup, and process termination.
- The deterministic and live proof required for each acceptance row.

Design the final interfaces together. During implementation, internal type
changes and targeted failing tests may span adjacent modules in the same
bounded task. Do not keep duplicate execution paths to make every intermediate
edit compile. Support old stored comment state through the required migration
boundary. That compatibility is a product requirement and must remain tested.

An implementation task can have a known broken intermediate tree. An accepted
checkpoint cannot. Before accepting a checkpoint, require its focused checks,
typecheck, and diff check to pass. Do not publish incomplete state, merge a
broken candidate, or use live fixtures to debug an unfinished local interface.

## Implement five product checkpoints in order

Each checkpoint produces a connected behavior through the product flow.
Use the existing modules and test drivers. New test files must join the
product's default test script. No checkpoint requires the retired catalog or
receipt system.

### 1. Preserve state and finding identity across publication

Add the state owner and connect it to comment parsing, review results, handoff,
rendering, and publication. Include repository and PR identity, generation,
finding numbers, the last attempt, and the last complete checkpoint.

Migrate an existing version-1 comment explicitly. Reject foreign state.
Rebuild safely when migration cannot preserve valid state. Keep finding
numbers stable across repeated unchanged findings and unrelated edits. A
failed or stale publication must preserve the previous valid checkpoint.

Prove a version-1 comment can enter the public review and publish path and
produce the expected new state. Prove a migration failure cannot advance the
checkpoint or silently discard unresolved findings.

### 2. Select scope from the last complete published checkpoint

Connect state to snapshot preparation. Freeze base, head, and merge base for
each attempt. Use the last complete head only when the documented ancestry
and base conditions hold. Otherwise select the full PR range and record why.

Exercise complete A, partial B, and then C. Assert that C includes A-to-C
changes. Test a changed base, a non-ancestor checkpoint, missing history, and
failed or stale publication. Advance the checkpoint only after complete
required work and a matching successful publication.

### 3. Recheck every old finding within one budget

Extend production prompts, schemas, validation, and the worker flow for old
findings. Keep new-candidate verdicts separate from old-finding rechecks.
Require current code evidence before assigning `addressed`.

Apply the ordering, batch size, phase allocations, and 300-second total from
`PLAN.md`. Missing, omitted, interrupted, and unstarted rechecks become
`unknown`. Preserve their prior evidence. A rename or missing rediscovery is
not proof that the root cause is fixed.

Prove missing-ID handling, a cancelled batch, later batches that cannot start,
unused time passed to later work, settled usage, host shutdown, and process
group termination. Use fake clocks, the production SDK adapter with scripted
responses, and real child-process cleanup tests.

When retry admission, phase deadlines, or SDK hook ordering change, follow
[verify-request-policy](../.agents/skills/verify-request-policy/SKILL.md).
Update the model where its mapped behavior changed. The existing model checks
one serialized call. It does not prove the new multi-batch scheduler.

### 4. Apply author replies without changing code verdicts

Add `src/feedback.ts` and connect authenticated permission reads, reply parsing,
edit deduplication, state updates, and rendering. Support the reply grammar in
`PLAN.md`. Keep author disposition separate from the model's code verdict.

Test authorized, unauthorized, malformed, repeated, and edited replies.
Use comment ID and update time for deduplication. Reject a reply to an old
generation after a rebuild. A `defer` reply must never mark code addressed.

### 5. Bound state growth and finish recovery behavior

Apply the product's state-size policy. Preserve unresolved findings,
dispositions, and the current checkpoint before reducing old resolved detail.
If the result still cannot fit, retain the previous valid comment and record
the failure. Never write truncated state or advance its checkpoint.

Exercise size growth, damaged state, deleted state, generation changes, and
repeated recovery. Connect the complete multi-round flow through the public
dispatcher. Remove temporary internal APIs and test fixtures that only served
the migration. Keep the real old-state migration and regression fixtures.

## Resolve the live execution blocker alongside local product work

Local state implementation can proceed while live execution is unresolved.
Run a separate, bounded investigation for issues
[#12](https://github.com/PulseInjector/ai-code-review/issues/12) and
[#14](https://github.com/PulseInjector/ai-code-review/issues/14). Isolate its
source changes from the active product writer. Integrate verified fixes before
the affected product checkpoint or final acceptance.

1. Read the retained failure records first. Distinguish invalid citations or
   JSON from missing stream termination, transport failure, configuration
   failure, and an actual SDK defect. These symptoms do not establish one root
   cause.
2. Reproduce the relevant boundary with the current product and existing
   scripted-provider tests. Inspect the pinned SDK source and current official
   documentation before changing SDK-specific behavior. Do not assume a newer
   structured-output option exists in the pinned version.
3. Fix the first incorrect boundary. Do not weaken citation checks, accept an
   unterminated response, or add outer retries to manufacture success.
4. Before a paid check, name its source SHA, approved configuration, case,
   request limits, run limits, and cost limit. Check configuration shape and
   endpoint readiness without printing credentials. Configuration validation
   alone does not prove connectivity.
5. Run the existing live smoke commands only within that authorization.
   `smoke:model` checks a simple response. It does not prove result-tool or
   review correctness. `smoke:review` exercises defect, guarded, and partial
   coverage. Both use the production worker.
6. Save each command's output, exit, result files, and cleanup before starting
   another attempt. If execution becomes uncertain, reconcile the saved
   evidence before another paid launch. Do not automatically restart a batch.

Prepare one live-batch specification with the configuration, fixture, ordered
cases, maximum new attempts, and cost ceiling. Obtain the operator's explicit
authorization for that batch. Continue its approved cases without repeated
permission requests. Stop dependent cases after an unexpected prerequisite
failure. A retry needs an understood failure and remaining authorization.
Request, token, and time limits do not establish a billing cap. Record whether
the provider enforces the approved spend limit.

For [#11](https://github.com/PulseInjector/ai-code-review/issues/11), retain the
known field-aware diagnostics. Later runs passed the Action entry, so do not
launch another workflow solely to chase the old symptom. Check the entry in
the next required hosted acceptance. If it fails, capture the exact rejected
field and stop dependent cases. If it passes, record non-reproduction without
inventing the old root cause.

A working alternative configuration does not prove that the original #12
configuration is repaired. Name the supported configuration and leave the old
failure's scope explicit. If no configuration passes, continue independent
local product work and mark live acceptance blocked. Do not declare delivery,
cycle through unbounded model experiments, or resume collector development.

## Preserve each live transition with existing tools

Use one private directory per repository, PR, run, attempt, and observation
time. Keep it outside the repository and temporary storage. Before changing
the same fixture again, retain:

- Exact run and attempt metadata, immutable caller and Action references when
  available, and the observed job outcomes.
- Both the current PR base and head and the reviewed snapshot from the run
  records. A run's workflow head is not a substitute for the reviewed PR head.
- The complete run artifact listing, exact attempt-specific names, artifact
  IDs, expiry, available service digests, original ZIPs, and local digests.
- The canonical bot comment ID, update time, exact body, and parsed state.
  Retain human reply identity and update time for feedback scenarios.
- The expected result, observed result, source files that establish each fact,
  and any unavailable evidence with its reason.

Use authenticated reads and the existing product parsers. List artifacts at
the run scope, then select the exact attempt-specific names and validate their
internal identities. Do not use an assumed attempt-artifact endpoint or a
latest-run selector. Preserve the full comment string from JSON. A text
extraction command can append a newline and break canonical state parsing.

The publish artifact already contains `intendedBody`, `writeIntents`, and
available prior-comment bytes. The current comment also identifies its
published run. Keep intended writes, confirmed publication, current state,
and failed reads distinct. A recorded write intent alone proves no publication.

Download only selected artifacts. Preserve bounded raw ZIPs privately without
executing their contents. The frozen core ZIP decoder can inspect retained
data read-only when needed. Record its revision and do not treat its source
checks as proof about modified product code. Do not add that decoder as a
product prerequisite. Do not import arbitrary paths or commands from an
artifact. Redact credentials and signed URLs before saving diagnostics.
Record a refused or incomplete read as unavailable, never as absence.

Keep one private case index beside the retained files. For each case, record
its expected result, source SHA, fixture identity, attempt, observed result,
evidence paths, and status. Use `planned`, `running`, `passed`, `failed`,
`blocked`, or `interrupted`. Before another mutation, verify that the preceding
case has its required files or a recorded missing-evidence reason. This index
is a record for the coordinator, not a new execution service or reusable receipt.

The current fixture's service retention expires on 2026-11-29. Keep the durable
copies even after expiry. Do not call a retained copy fresh download proof.
For later acceptance, use the current approved product revision and preserve
each transition before the next push, reply, rerun, or state mutation.

## Run the complete product acceptance

### Establish the local final candidate

Run these commands from the final product candidate after all source changes:

```sh
bun install --frozen-lockfile
bun run verify doctor
bun run typecheck
bun run verify
bun run verify --area github
bun run scripts/check-request-policy-model.ts
git diff --check
```

Require the request-policy check when the mapped retry, deadline, or hook
behavior changed. Require applicable scheduler tests regardless of model
scope. The default verifier already includes SDK and Java smoke checks.
Read the retained summaries and cleanup results. Do not infer success from a
generic process exit or a test count alone.

During development, use the existing comment, contracts, handoff, publication,
context, PR-review, worker, request-policy, and scripted-provider tests for
the touched behavior. Run new state and feedback tests as soon as they exist.
At each checkpoint, run typecheck and inspect the actual diff. Rerun affected
checks after the last edit or after integration changes the tested tree.

Use these initial focused sets and extend them for any additional owner changed:

| Checkpoint | Focused test files after the new tests exist |
| --- | --- |
| State and publication | `src/state.test.ts`, `src/comment.test.ts`, `src/pr-contracts.test.ts`, `src/handoff.test.ts`, `src/publish.test.ts`, `src/pr-review.test.ts` |
| Incremental scope | `src/state.test.ts`, `src/context.test.ts`, `src/pr-review.test.ts`, `src/publish.test.ts` |
| Rechecks and budget | `src/review.test.ts`, `src/discovery.test.ts`, `src/budget.test.ts`, `src/runtime/request-policy.test.ts`, `src/runtime/scripted-provider.test.ts`, `src/runtime/worker-process.test.ts` |
| Feedback | `src/feedback.test.ts`, `src/github.test.ts`, `src/state.test.ts`, `src/comment.test.ts`, `src/publish.test.ts` |
| Recovery and end-to-end flow | `src/state.test.ts`, `src/comment.test.ts`, `src/pr-review.test.ts`, `src/publish.test.ts`, `src/cli.test.ts`, `src/action-entry.test.ts`, `scripts/workflows.test.ts` |

Run each set with `bun --no-env-file test` followed by its listed files.
These sets are a starting point, not permission to omit tests for a changed
boundary. Record focused coverage separately from the final full-suite result.

### Bind the hosted test to the code that passed locally

1. Commit the accepted product source and record its full Action SHA.
2. Use the existing workflow renderers in `scripts/workflows.ts` to pin both
   review and publish jobs to that Action SHA. Run the workflow tests, commit
   the generated workflow change, and record its full workflow SHA.
3. Pin the authorized fixture caller to that workflow SHA. Check the actual
   caller, reusable workflow, both Action references, job permissions, and
   secret placement before any event can start a paid run.
4. Use these immutable references throughout the acceptance batch. If product
   source changes, create a new candidate, update the references, and rerun
   the affected local and hosted checks. Do not test an old Action while
   reporting the newer branch head as accepted.

Record the relationship between the accepted Action source and the final
merged product. If the merge preserves that source unchanged, retain the
exact tested Action SHA and its relation to the merge. If a squash or conflict
resolution changes the product source, publish and verify updated immutable
references through the reviewed repository route before claiming final use.

### Complete Segment 2's outstanding live rows

Use the final approved supported revision and record its full pins. If the
target differs from issue #14's historical pins, state the new target
explicitly. Do not claim to have rerun an old revision.

1. Prove an automatic defect review, an automatic guarded review, and a manual
   rerun that updates the same canonical comment.
2. Complete the required refusal, invalid-key, interruption, early-review
   failure, publish-permission denial, and H1-to-H2 race cases.
3. Keep lost-response and corrupt-package fault injection in deterministic
   adapter tests as the product plan permits.
4. Save the identities, commits, artifacts, comment observations, and cleanup
   for every case. A published failure note proves failure handling, not a
   successful defect or guarded review.

Close #14 only after its entire required matrix is covered. Close #12 only
when its stated failure and supported configuration have a tested resolution.
Resolve #11 from its own evidence. A non-reproduced historical defect can
remain open with a documented limitation.

### Complete all Segment 3 rows on the product path

Use the same pinned Segment 3 candidate across a controlled acceptance batch.
Keep fixture mutations serial and save each transition before the next one.

1. On a defect PR, make an unrelated edit, a root-cause fix, and a rename.
   Check stable numbers, updated citations, and the absence of a false closure.
2. Produce complete A, partial B, and then C. Check the actual A-to-C range and
   the checkpoint advancement after C's matching complete publication.
3. Exercise a non-ancestor checkpoint and a changed base. Check full-range
   fallback, its recorded reason, and item-by-item rechecks.
4. Submit supported dispositions, edit a reply, and test an unauthorized
   reply. Check permissions, source identity, and separate code verdicts.
5. Interrupt a recheck batch and omit an old ID. Check `unknown`, retained
   evidence, an unchanged checkpoint, settled usage, and process cleanup.
6. Reach the state cap, damage the state, and delete it. Check preservation,
   rebuild, a new generation, and rejection of old-generation replies.

Use deterministic fixtures for fault injection and real model runs for the
required code rechecks. A scripted result does not prove a provider-backed
`addressed` verdict. Do not add a public command for arbitrary state mutation
to make an acceptance case convenient.

## Apply one execution policy across the work

Use one coordinator for the product delivery. Use the current model aliases
and resolve available options before delegation. Use Astra only when the
product design has a specific unresolved contract. Use Sol xhigh for complex
state, identity, scope, and scheduling work. Use Sonnet extra high for bounded
composition or documentation work.

Keep dependent checkpoints serial. A bounded provider investigation can use
an isolated checkout. It must not share a writer or mutate the same fixture
concurrently. Verify the actual checkout, branch, and full base SHA before
each writer starts. Worktree creation alone does not bind a T3 thread.

Limit every delegation to 60 minutes. Freeze scope at 50 minutes and reserve
the remaining time for verification and handoff. Bind the deadline to the
exact child task and verify the mechanism. Do not create another top-level
conversation for reminders. At cutoff, preserve the full base SHA, candidate
SHA, dirty files, and last command result. Resume the preserved work if needed.

After each candidate, allow at most one critical review and one repair round
for its findings. Then rerun affected checks. If a core defect remains,
record a blocked checkpoint and stop dependent work. Do not silently accept
it or start an indefinite review loop.

Keep the private execution record current after each checkpoint. Record the
actual model report, exact commands, tested tree, integration result, deadline
state, and remaining acceptance. Reuse evidence only when the tested tree
and inputs still match.

Use these failure decisions without reopening the overall scope:

- A local product assertion fails: repair its owning behavior and rerun the
  affected set. Do not start dependent implementation on an unaccepted base.
- A provider or fixture prerequisite fails: stop dependent live cases, retain
  evidence, and continue independent local work. Keep delivery incomplete.
- A child reaches its deadline: preserve its tree and last output. Resume
  that work with a bounded brief instead of replacing it with an empty task.
- A core defect remains after the permitted repair: retain the candidate and
  name the blocker. Do not remove the failed assertion or expand the tooling
  program to avoid the defect.
- A merged change differs from the accepted tree: rerun affected checks and
  update hosted pins before claiming the merged result is verified.

## Close the delivery on the merged product

After the final candidate passes the required acceptance, prepare one Segment
3 implementation PR against authoritative `main`. Complete prerequisite
product fixes first. Follow the repository template and validate the draft
with `bun run check:post`. Keep local evidence paths, credentials, private
execution history, and conversation links out of the PR.

Require review and checks on the exact head before merging. If the head or
base changes, rerun the affected proof. If a required live prerequisite is
unavailable, retain the candidate and report the blocked row. Do not call a
draft, a local merge, or a locally tested branch delivered.

After merge:

1. Resolve the actual merged SHA and verify the reviewed changes are present.
2. Integrate that merged baseline into the product checkout without discarding
   local work. Confirm the recorded product `HEAD` contains the merged SHA.
3. Run the product verifier there without receipt reuse. Run the documented
   product review and publish flow on the approved fixture for the merged pins.
4. Check the resulting source SHA, state generation, finding identity,
   publication, and cleanup. Keep the merged-revision evidence privately.
5. Update `PLAN.md`, the Segment 3 design, and issue dispositions with the
   actual outcomes. Leave any unresolved historical issue explicitly open.

End with the merged product in use, the acceptance evidence retained, and
the collector release recorded as cancelled and unshipped. No remaining
product task depends on returning to the old tooling conversation.
