# Deliver Segment 3 from the current product baseline

Implement Segment 3 on `feat/segment-3` with the existing product tests and
verification command. Start with the design and obtain approval before source
implementation, as required by [CONTRIBUTING.md](../CONTRIBUTING.md).

This plan was revised on 2026-11-28 for the unreleased product. Setup and
baseline checks are complete. Segment 3 source implementation has not started.
The collector project was cancelled and requires no further work for this
delivery.

## Define the result before starting work

Deliver stable finding numbers, correct incremental ranges, per-finding
rechecks, author replies, and recovery from partial work or damaged state.
Verify these behaviors through the production review and publish paths. After
review and acceptance, merge the changes and use the merged revision from the
product checkout.

Use the scope and acceptance criteria in
[PLAN.md](../PLAN.md#segment-3-incremental-review-and-fix-follow-up). Record
local verification separately from live model and GitHub acceptance.

Delivery is complete when:

- Segment 3 works through the public product commands and pinned workflow.
- Evidence shows that every required acceptance case passes. Any blocked case
  leaves delivery incomplete.
- The product checkout contains and successfully uses the merged product
  changes.

## Use the current product baseline

Continue on the product branch. Setup passed on 2026-11-23, including
installation, `verify doctor`, full local verification, and GitHub-area
checks. Those results apply to that baseline. If inputs have changed, rerun
the affected checks before implementation.

The cancelled collector's code and evidence remain archived outside this
branch. Its historical branch, scheduling, and retention records do not govern
Segment 3. Do not repeat the completed archive work or make it a delivery
condition.

Use the product's existing `verify`, `verify doctor`, area verification,
`smoke:model`, and `smoke:review` commands. Do not add a second verification
framework without a demonstrated product gap.

### Recheck the baseline only when inputs change

Before an agent starts to edit, verify the checkout path, branch, full `HEAD`,
and working tree. Read the current private handoff if one exists and check
remote `main`. If the base or product inputs changed, preserve existing work
before integration, then rerun affected checks. Do not reset or discard files.

If a check fails, identify the failure type before changing product code. Fix
failures that block the behavior under development. Record unrelated failures
separately and leave the baseline marked as failed. Use the commands under
"Run the complete product acceptance" for the final candidate.

## Keep product proof focused

Keep the production retry limits, shared deadline, credential isolation,
publication identity checks, and uncertain-write handling. Retain explicit
authorization for paid calls and fixture mutations.

Use the product's existing result files, manifests, publish records, and
timestamped reads. Add a product field only if existing records cannot verify
a specific acceptance criterion. Do not add a general capture script by
default.

## Settle the product design before implementing the state change

Write `docs/segment-3-design.md` and obtain approval before source
implementation. Follow [AGENTS.md](../AGENTS.md) and define:

- The current comment state, finding identity, generation, first-run behavior,
  rejection of unsupported versions, and recovery from damaged or deleted
  state.
- The modules responsible for scope selection, recheck results, author
  dispositions, and checkpoint advancement after a successful publication
  against the matching snapshot.
- Data passed between the parent, worker, result validator, handoff, renderer,
  and publisher. Untrusted comments and model text enter through their
  parsers.
- The versioned budget policy, profile selection, deadline ownership, unused
  time transfer, and admission checks for requests and verification batches.
- Separate review and publication deadlines, including cleanup, forced
  termination, and artifact writes.
- The deterministic checks and live evidence required for each acceptance
  case.

Design the final interfaces together. A bounded implementation task may change
types and targeted failing tests across adjacent modules. Do not keep parallel
execution paths just to make every intermediate edit compile.

The product is unreleased. Replace development contracts and fixtures
together. Do not add a version-1 converter, legacy finding identities, or
fields solely for compatibility. Keep schema versions and validation. If a
stored version is unsupported, report an error and leave the comment
unchanged. With authorization, remove obsolete development comments from test
fixtures before acceptance. Do not add a reset command.

Intermediate edits may temporarily fail checks within a bounded task. Before
accepting an implementation checkpoint, require its focused tests,
`bun run typecheck`, and `git diff --check` to pass. Do not publish incomplete
state, merge a broken candidate, or use live fixtures to debug an unfinished
local interface.

## Implement five product checkpoints in order

Each checkpoint connects a behavior to the production flow. Use existing
modules and test drivers. Add new test files to the default test script.

### 1. Preserve state and finding identity across publication

Add the state owner and connect it to comment parsing, review results, handoff,
rendering, and publication. Include repository and PR identity, generation,
finding numbers, the last attempt, and the last complete checkpoint.

Start directly with the Segment 3 format. Reject foreign state and unsupported
versions without writing. A first review starts a generation with no checkpoint
and uses the full PR range. Keep finding numbers stable across repeated
unchanged findings and unrelated edits. A failed or stale publication must
preserve the previous valid checkpoint.

Test initialization and reuse of valid Segment 3 state through the public
review and publish paths. Check that unsupported versions cause no writes,
foreign state is rejected, and failed publication preserves valid state.

### 2. Select scope from the last complete published checkpoint

Connect state to snapshot preparation. Freeze base, head, and merge base for
each attempt. Use the last complete head only when the documented ancestry
and base conditions hold. Otherwise select the full PR range and record why.

Exercise complete A, partial B, and then C. Assert that C includes A-to-C
changes. Test a changed base, a non-ancestor checkpoint, missing history, and
failed or stale publication. Advance the checkpoint only after all required
work completes and publication succeeds against the matching snapshot.

### 3. Recheck every old finding within one budget

Extend production prompts, schemas, validation, and the worker flow for old
findings. Keep new-candidate verdicts separate from old-finding rechecks.
Require current code evidence before assigning `addressed`.

Implement the budget policy in
[Segment 3 step 5](../PLAN.md#segment-3-incremental-review-and-fix-follow-up).
Replace the inherited 300-second review limit with the 600-second review
profiles. Keep publication within its separate 120-second budget. Use the
policy's request and batch deadlines rather than independent retry timers.

Freeze and record the effective policy at command start. Connect it to the
CLI, preparation, parent timers, worker, request policy, batch scheduler, and
publisher. Update runtime schemas, workflow renderers, and tests together.
Raise the review job timeout to 15 minutes and retain the 4-minute publish job
timeout. The outer workflow limits must leave room for setup and artifact
transfers without extending either command's deadline.

Apply the profile reservations, old-finding order, four-item batch limit, and
admission thresholds from `PLAN.md`. With old and new work, recheck old
findings before discovery and new-candidate verification. Use remaining
analysis time afterward only for old batches that have not started. Do not
restart failed or timed-out batches automatically. Missing, omitted,
interrupted, and unstarted rechecks become `unknown` at final assembly.
Preserve their prior evidence. A rename or failure to rediscover an issue does
not prove that its root cause is fixed.

Use fake clocks and the production SDK adapter with scripted responses to
verify the following behaviors:

- All three review profiles fit the total budget. Preparation stays capped,
  unused time passes to later work, and later reservations remain available.
- Incomplete discovery or changed review inputs prevent selection of the
  rechecks-only profile, even when the head is unchanged.
- Logical requests share one deadline across retries and full response
  streams. Early response headers do not count as completion. Backoff and
  provider-required delays cannot extend the deadline.
- Admission stops new batches and model sends at their respective thresholds.
  Every operation obeys the earliest applicable deadline.
- Missing IDs, cancelled batches, and batches that cannot start retain old
  findings and prevent checkpoint advancement. Unverified new candidates
  remain visible in coverage.
- Analysis stops before cleanup. Real child-process tests prove host shutdown
  or forced process-group termination, with time left for parent result writes.
- Both publication writes, read-back confirmation, and evidence writes share
  the publication budget. A lost response near its end remains uncertain.

Keep deterministic deadline proof separate from the live duration evidence
described under product acceptance below.

When retry admission, phase deadlines, or SDK hook ordering change, follow
[verify-request-policy](../.agents/skills/verify-request-policy/SKILL.md).
Update the formal model if the behavior it represents changes. The existing
model checks one serialized call. It does not prove the new multi-batch
scheduler.

### 4. Apply author replies without changing code verdicts

Add `src/feedback.ts` and connect authenticated permission reads, reply parsing,
edit deduplication, state updates, and rendering. Support the reply grammar in
`PLAN.md`. Keep author disposition separate from the model's code verdict.

Test authorized, unauthorized, malformed, repeated, and edited replies. Use
comment ID and update time for deduplication. Reject a reply to an old
generation after a rebuild. A `defer` reply must never set `codeVerdict` to
`addressed`.

### 5. Bound state growth and finish recovery behavior

Apply the product's state-size policy. Preserve unresolved findings,
dispositions, and the current checkpoint before reducing old resolved detail.
If the result still cannot fit, retain the previous valid comment and record
the failure. Never write truncated state or advance its checkpoint.

Exercise size growth, damaged state, deleted state, generation changes, and
repeated recovery. Connect the complete multi-round flow through the public
dispatcher. Remove obsolete internal APIs and development fixtures when their
callers move to the target contracts. Keep current-state regression fixtures.
A rebuilt generation can establish its first checkpoint in the same run after
a complete full review and successful publication against the matching
snapshot. Partial, failed, stale, or unconfirmed publication cannot establish
a checkpoint. A rebuild does not require an extra successful round.

## Resolve the live execution blocker alongside local product work

Local state implementation can proceed while live execution is unresolved. Run
a separate, bounded investigation for issues
[#12](https://github.com/PulseInjector/ai-code-review/issues/12) and
[#14](https://github.com/PulseInjector/ai-code-review/issues/14). Keep that
investigation's source changes separate from the active product edits.
Integrate verified fixes before the affected product checkpoint or final
acceptance.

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

Prepare a specification for one live test batch. Include its configuration,
fixture, ordered cases, maximum number of new attempts, and cost ceiling.
Obtain the operator's explicit authorization for that batch. Continue its
approved cases without repeated permission requests. Stop dependent cases
after an unexpected prerequisite failure. Retry only after identifying the
failure and confirming that the retry remains within the approved limits.
Request, token, and time limits do not establish a billing cap. Record whether
the provider enforces the approved spend limit.

For [#11](https://github.com/PulseInjector/ai-code-review/issues/11), retain
the existing diagnostics that identify rejected fields. Later runs passed the
Action entry, so do not launch another workflow solely to chase the old
symptom. Check the entry in the next required hosted acceptance. If it fails,
capture the exact rejected field and stop dependent cases. If it passes,
record that the failure did not recur. Do not invent a cause for the
historical failure.

If an alternative configuration works, report which configuration passed. That
result does not establish that the configuration from #12 is repaired. State
which part of the original failure remains unresolved. If no configuration
passes, continue independent local product work and mark live acceptance
blocked. Do not declare delivery, cycle through unbounded model experiments,
or resume collector development.

## Preserve each live transition with existing tools

Use one private directory per repository, PR, run, attempt, and observation
time. Keep it in durable storage outside the repository. Before changing the
same fixture again, retain these records:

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

Use authenticated reads and the existing product parsers. List artifacts for
the run, select the exact attempt-specific names, and validate their internal
identities. Do not use an assumed attempt-artifact endpoint or a latest-run
selector. Preserve the full comment string from JSON. A text extraction
command can append a newline and break canonical state parsing.

The publish artifact already contains `intendedBody`, `writeIntents`, and
available prior-comment bytes. The current comment also identifies its
published run. Keep intended writes, confirmed publication, current state, and
failed reads distinct. A write intent records a planned write. It does not
prove that the write succeeded.

Download only selected artifacts. Preserve bounded raw ZIPs privately without
executing their contents. The frozen core ZIP decoder can inspect retained
data read-only when needed. Record its revision and do not treat its source
checks as proof about modified product code. Do not add that decoder as a
product prerequisite. Do not import arbitrary paths or commands from an
artifact. Redact credentials and signed URLs before saving diagnostics. If a
read is refused or incomplete, record the data as unavailable. Do not record
it as absent.

Keep one private case index beside the retained files. For each case, record
its expected result, source SHA, fixture identity, attempt, observed result,
evidence paths, and status. Use `planned`, `running`, `passed`, `failed`,
`blocked`, or `interrupted`. Before another mutation, verify that the
preceding case has its required files or a recorded missing-evidence reason.
Use this index to coordinate the cases. Do not turn it into an execution
service or reuse it as proof for later runs.

The current fixture's service retention expires on 2026-11-29. Keep the
durable copies even after expiry. Do not describe an archived copy as evidence
of a new download. For later acceptance, use the current approved product
revision and preserve each transition before the next push, reply, rerun, or
state mutation.

## Run the complete product acceptance

### Establish the local final candidate

Run these commands from the final product candidate after all source changes:

```sh
bun install --frozen-lockfile
bun run verify doctor
bun run verify
bun run verify --area github
bun run scripts/check-request-policy-model.ts
git diff --check
```

Run the request-policy check if retry admission, deadlines, or hook behavior
represented in the formal model changed. Run applicable scheduler tests even
when the formal model does not cover that behavior. The default verifier
already includes type checking and SDK and Java smoke checks. The GitHub area
drives additional product journeys and still runs separately on the final
candidate. During development, use `bun run typecheck` for fast feedback. A
full `bun run verify` already includes it. Read the retained summaries and
cleanup results. Do not infer success from a generic process exit or a test
count alone.

During development, use the existing comment, contracts, handoff, publication,
context, PR-review, worker, request-policy, and scripted-provider tests for
the touched behavior. Run new state and feedback tests as soon as they exist.
At each implementation checkpoint, run `bun run typecheck` and inspect the
diff. Rerun affected checks after the last edit or after integration changes
the tested tree.

Start with these focused test sets. Add tests for any other module you change:

| Checkpoint | Focused test files after the new tests exist |
| --- | --- |
| State and publication | `src/state.test.ts`, `src/comment.test.ts`, `src/pr-contracts.test.ts`, `src/handoff.test.ts`, `src/publish.test.ts`, `src/pr-review.test.ts` |
| Incremental scope | `src/state.test.ts`, `src/context.test.ts`, `src/pr-review.test.ts`, `src/publish.test.ts` |
| Rechecks and budget | `src/review.test.ts`, `src/discovery.test.ts`, `src/budget.test.ts`, `src/runtime/request-policy.test.ts`, `src/runtime/scripted-provider.test.ts`, `src/runtime/worker-process.test.ts` |
| Feedback | `src/feedback.test.ts`, `src/github.test.ts`, `src/state.test.ts`, `src/comment.test.ts`, `src/publish.test.ts` |
| Recovery and end-to-end flow | `src/state.test.ts`, `src/comment.test.ts`, `src/pr-review.test.ts`, `src/publish.test.ts`, `src/cli.test.ts`, `src/action-entry.test.ts`, `scripts/workflows.test.ts` |

Run each set with `bun --no-env-file test` followed by its listed files. Test
every changed boundary, including those not listed in the table. Record
focused coverage separately from the final full-suite result.

### Validate the initial budget policy

The initial durations and batch size are design choices, not measured
throughput or completion guarantees. Before live trials, record which result
would change a limit and how run-to-run variation will affect that decision.
Use the existing review path and artifacts rather than a separate benchmark
pipeline. Obtain the required authorization before any paid batch.

Cover small, medium, and large PRs within the supported material limits. Define
their changed-file and patch sizes before the trial. Include no old findings,
one four-item batch, and multiple old batches. Exercise all three profiles.
Keep retry, interruption, invalid-result, and unavailable-provider cases
separate from healthy runs.

For each case, retain the planned and completed work, effective policy, source
and model versions, run count, duration range, token usage, and stop reasons.
Record preparation, discovery, each verification batch, cleanup, and
publication separately. Distinguish model wait, tool reads, retry delays, and workflow
overhead. Track required-work completion, `unknown` results, missing IDs,
unverified candidates, and adjudicated review quality. A shorter run that
skips work, fails, or returns more `unknown` results is not a speed improvement.

Use these observations to decide what to change:

- Requests repeatedly reach their limit while producing useful output:
  evaluate the request limit and the input size.
- Batches spend most of their time reading code: inspect material preparation
  and batch size before increasing model wait time.
- Old findings remain unprocessed while later stages finish early: inspect
  reservations and the final pass over unstarted batches before raising
  the total.
- Healthy, useful work exhausts every reservation: evaluate a larger total
  against the added latency, token usage, and quality benefit.
- Errors, retry delays, or provider unavailability dominate: diagnose those
  failures rather than treating a longer budget as a performance improvement.

Keep repeated-run results with each conclusion. If the difference between
configurations is smaller than their run-to-run variation, report the
comparison as inconclusive. Record the limiting operation and supporting
timing or trace evidence. Change one factor at a time, then rerun affected
deterministic checks and the authorized live cases. Update the policy and
`PLAN.md` when accepted defaults change.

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

Use the final approved product revision and supported configuration. Record
the full Action and workflow commit SHAs. If the target differs from issue
#14's historical pins, state the new target explicitly. Do not claim to have
rerun an old revision.

1. Prove an automatic defect review, an automatic guarded review, and a manual
   rerun that updates the same canonical comment.
2. Complete the required refusal, invalid-key, interruption, early-review
   failure, publish-permission denial, and H1-to-H2 race cases.
3. Keep lost-response and corrupt-package fault injection in deterministic
   adapter tests as the product plan permits.
4. Save the identities, commits, artifacts, comment observations, and cleanup
   for every case. A published failure note proves failure handling, not a
   successful defect or guarded review.

Close #14 only after all its required cases have passing evidence. Close #12
only when its stated failure and supported configuration have a tested
resolution. Resolve #11 from its own evidence. A non-reproduced historical
defect can remain open with a documented limitation.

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

## Keep delivery work and evidence consistent

Keep dependent checkpoints serial. A bounded provider investigation may run
separately, but it must not share a writer or mutate the same fixture
concurrently. Before each agent starts to edit, verify the checkout, branch,
and full base SHA. Select agent models, time limits, and review rounds for the
current task rather than fixing them in the product plan.

Maintain one current private handoff outside the repository when work spans
sessions. Record the product checkout, current head, active work, blockers,
next action, and evidence pointers. Keep product scope and design in the
repository documents. Preserve actual commands, tested trees, model results,
integration results, and interrupted work with their evidence. Reuse evidence
only when the tested tree and inputs still match.

If a local product assertion fails, fix the product behavior and rerun the
affected checks before starting dependent implementation. If a provider or
fixture fails, stop dependent live cases and continue independent local work.
Retain failed or interrupted candidates and their last results. Do not remove
failed assertions, broaden the tooling scope, or claim delivery while
acceptance is blocked. If the merged source differs from the accepted tree,
rerun affected checks and update the Action and workflow references before
reporting the merged result as verified.

## Close the delivery on the merged product

After the final candidate passes the required acceptance, prepare one Segment
3 implementation PR targeting `main` in the product repository. Complete
prerequisite product fixes first. Follow the repository template and validate
the draft with `bun run check:post`. Keep local evidence paths, credentials,
private execution history, and conversation links out of the PR.

Require review and checks on the exact head before merging. If the head or
base changes, rerun the affected proof. If a required live prerequisite is
unavailable, retain the candidate and report the blocked row. A draft PR,
local merge, or locally tested branch does not complete delivery.

After merge:

1. Resolve the actual merged SHA and verify the reviewed changes are present.
2. Integrate that merged baseline into the product checkout without discarding
   local work. Confirm the recorded product `HEAD` contains the merged SHA.
3. Run the product verifier from that checkout. Run the documented review and
   publish flow on the approved fixture with the merged version's Action and
   workflow references.
4. Check the resulting source SHA, state generation, finding identity,
   publication, and cleanup. Keep the merged-revision evidence privately.
5. Update `PLAN.md`, the Segment 3 design, and issue dispositions with the
   actual outcomes. Leave any unresolved historical issue explicitly open.

End with the merged product in use and the required acceptance evidence
retained. Cancelled tooling remains outside this delivery.
