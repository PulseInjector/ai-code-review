# Implement Segment 3

This document is the single Segment 3 implementation plan. It defines the
state model, public behavior, module contracts, implementation checkpoints, and
acceptance evidence. Implement the checkpoints in order. Stop when a checkpoint
fails its required checks.

Segment 3 source implementation has not started. Review and approve this plan
before changing product source, as required by
[CONTRIBUTING.md](../CONTRIBUTING.md). The project plan links here for all
Segment 3 implementation details. Approval to prepare this document is not
approval of its proposed behavior or permission to start implementation.

Use these sections during implementation:

- [Baseline and scope](#establish-the-baseline).
- [State, commands, scope, budgets, and publication](#implement-the-target-behavior).
- [Module ownership and trust boundaries](#assign-each-invariant-to-one-owner).
- [Ordered implementation units](#complete-the-implementation-checkpoints-in-order).
- [Acceptance cases](#verify-the-accepted-result).
- [Budget validation](#validate-the-initial-budget-policy).
- [Live prerequisites](#resolve-live-prerequisites-without-blocking-local-work),
  [retained evidence](#preserve-each-live-transition-before-changing-the-fixture),
  and [hosted acceptance](#pin-the-accepted-code-and-complete-hosted-acceptance).
- [Merged-product delivery](#deliver-and-verify-the-merged-product).

## Establish the baseline

The inspected baseline is `8f93677eef3c2b2d8d913c28232792457b147114` on
`feat/segment-3`. This document records source inspection, not a new product
verification run. Before implementation, compare the checkout and `main`,
preserve local work, integrate relevant baseline changes, and verify the
result. Do not discard changes to make the checkout match this recorded SHA.

The current product reviews and publishes one pull request snapshot. The
canonical pull request comment stores a version 1 report summary and the last
publication result. It assigns issue ordinals for one report, not stable finding
identities across runs. The reviewer always discovers changes from the merge
base. It has no old-finding recheck path, author feedback parser, or finding
lifecycle state machine.

The publisher validates a review handoff, writes the canonical comment, and
checks pull request freshness after the write. The GitHub workflow serializes
product runs for one repository and pull request. The comment endpoint does not
provide a compare-and-swap guarantee. A check followed by a write cannot prevent
an outside actor from changing the comment between those requests.

The current review limit is 300 seconds. Segment 3 replaces it with a fixed
600-second policy and keeps publication within a separate 120-second limit.
These values and the initial batch size are design limits. Live trials must
measure them before delivery.

Use the existing `src/` modules and `bun run verify`. Do not
restart the cancelled collector. Its archived code and records are not a
delivery prerequisite. The five checkpoints below are
the implementation order.

Keep the supported product scope: collaborator branches in one repository,
functional defects, read-only analysis of fixed code and existing tests, one
canonical summary comment, and detailed run artifacts. Local Git review stays
a single-run operation. S3 does not add a backend, database, automatic fixes,
generated target tests, fork support, or a merge gate.

## Implement the target behavior

### Keep code evidence separate from tracking state

Store two independent facts for each finding:

- `code` records the latest code assessment. Its `kind` is `persists`,
   `addressed`, or `unknown`. A conclusive assessment records its snapshot and
  current code evidence. An unknown assessment records its attempted snapshot.
- `tracking` records whether the product still follows the finding. Its state
  is `open` or `closed`.

An `addressed` result does not represent every kind of closure. It means that
current code evidence shows the original root cause is gone. An author can
close tracking while `code.kind` remains `persists` or `unknown`.

An open finding may have a deferred author decision. Deferred findings remain
in the recheck queue. A closed finding leaves the routine recheck queue but
keeps its identity and minimum record in the current generation.

### Store a versioned state

Use a new strict state schema with `schemaVersion: 2`. Segment 3 is unreleased.
Do not convert development version 1 comments, assign legacy finding IDs, or
keep a compatibility path. Reject unsupported versions, foreign identity, and
ambiguous state ownership before any write. Treat damaged owned state through
the explicit rebuild procedure below. Preserve the existing comment byte
limit. Enforce a hard limit of 40,000 Unicode code points on the whole
comment.

The state contains:

| Field | Contract |
| --- | --- |
| `identity` | Repository ID, canonical repository name, and pull request number. |
| `generation` | The current finding-number namespace. |
| `rebuildReceipt` | The damaged input comment receipt that caused this generation, or `null` for absence. |
| `nextFindingNumber` | The next number allocated by `state.ts`. |
| `lastAttempt` | The latest attempt and its result. It can be partial or failed. |
| `lastReport` | The last usable report's execution, snapshot, scope, coverage, and result digest. Failure and skip notes retain this report. |
| `lastCompleteSnapshot` | A checkpoint containing `snapshot`, `reviewFingerprint`, publication execution, result digest, report body digest, comment ID, and the matching postcheck, or `null`. |
| `findings` | Current open records and the minimum retained closed records. |

`Snapshot` means only the frozen Git SHAs. `lastCompleteSnapshot` is the
checkpoint record. Its `snapshot` field holds those SHAs. Keep checkpoint
receipts, fingerprint, and execution outside the nested Git snapshot.

Each finding contains its full ID, root-cause summary, current path and symbol,
first-found head, tracking revision, feedback cursor, tracking state, code
assessment, and minimum evidence. Open tracking has `tracking.deferSource`, a
validated source or `null`. Closed tracking has `tracking.closedAt` and one
reason: `code-fixed`,
`false-positive`, `expected`, `accepted-risk`, or `duplicate`. Manual closure
reasons carry their source. A duplicate closure also carries the target ID.
The finding contract must enforce these rules:

- A code-fixed closure contains an `addressed` assessment with evidence from
  the snapshot that justified the closure.
- An author closure contains a reason, source comment, actor, effective
  permission, update time, and required reason text. It does not change `code`.
- A duplicate closure points to a different, existing finding in the same
  generation. Its target must be open when the command is applied.
- A recheck result carries the tracking revision that the worker received.
  Reject the result if a newer feedback event changed that revision.
- An open finding with `tracking.deferSource` stays due. A defer command sets or replaces
  the source. A successful reopen clears it. Change the tracking revision only
  when tracking changes.
- An `unknown` result retains the last valid code evidence and its original
  snapshot. Never relabel old evidence as current.

Define runtime schemas first and derive TypeScript types from them. Treat GitHub
responses, comments, handoffs, artifacts, and model output as `unknown` until a
boundary parser validates them. Use distinct branded types for repository ID,
repository name, comment ID, finding ID, and generation ID. The model cannot create a finding ID, tracking transition,
feedback source, review checkpoint, or publication receipt.

Expose `code.kind` as the public code result. A conclusive assessment includes
the snapshot, explanation, recheck time, and at least one validated code reference.
An unknown assessment includes the attempted snapshot, a reason, and the last
conclusive assessment or `null`. Keep `not-run` reasons distinct from a model's
explicit uncertainty. Do not add a second writable field for the code result or
the author's tracking decision. `code.kind` and `tracking` are the only sources.
Reopening preserves the previous code assessment until this run provides a new
one.

Allocate an ID only when the state reducer accepts a verified new finding.
Use `G<64 lowercase hexadecimal characters>-<positive decimal number>`. Derive
the generation from SHA-256 of canonical JSON containing PR identity, input
comment receipt, and execution identity. For Actions, include run ID and
attempt. For local proposals, use the captured local execution identity.
Allocate numbers to accepted findings in deterministic order: current path in
byte order, first cited line, then candidate digest. Never reuse a number.
Persist the counter only with the report write. Replaying one handoff must
produce the same generation and IDs. Reuse valid stored state in a new attempt.
Only a new attempt without usable state can derive a new generation.

Keep shortened IDs for display only. Copyable commands contain full IDs. Check
unique IDs, generation equality, positive safe-integer counters, and a counter
greater than every allocated number in the state schema.

### Apply the finding lifecycle

Use only `open` and `closed` as tracking states. Store the reason for a closed
state. Do not add a third tracking state for deferred, pending publication, or
unknown code. Classify candidate matches as `matched`, `new`, or `uncertain`.
An uncertain match remains pending, stays in coverage, and blocks checkpoint
advancement.

| Event | Tracking result | Code result and scheduling |
| --- | --- | --- |
| A new finding passes independent verification | `open` | Store `persists` with current evidence and allocate one ID. |
| An open finding recheck confirms the root cause remains | `open` | Store `persists` and current evidence. |
| An open finding recheck proves the root cause is gone | `closed`, reason `code-fixed` | Store `addressed` with current evidence. Remove it from routine rechecks. |
| An open finding recheck returns valid `unknown` | `open` | Store `unknown`. Retain prior evidence, keep tracking, and mark required recheck coverage incomplete. |
| A due recheck is missing, skipped, interrupted, or cannot start | `open` | Store `unknown` with a not-run reason. Retain prior evidence and block checkpoint advancement. |
| An authorized `false-positive`, `expected`, or `accept-risk` command applies | `closed`, reason `false-positive`, `expected`, or `accepted-risk` | Keep the code result unchanged. Remove it from routine rechecks. |
| An authorized `duplicate-of` command applies | `closed`, reason `duplicate` | Keep the code result unchanged and retain the target link. |
| An authorized `defer` command applies | `open`, with a deferred source | Keep the code result unchanged and include it in routine rechecks. |
| An authorized `reopen` command applies to a closed finding | `open` | Keep the last code assessment as historical. Queue a current recheck. |
| A verified candidate matches a code-fixed finding's root cause | `open`, using the same ID | Record recurrence and require a current independent verification. |
| A candidate matches a human-closed finding's root cause | `closed` | Keep the existing decision. Do not create another alert or reopen it automatically. |
| A candidate match is uncertain | No state change. Keep it pending. | Do not suppress the candidate or advance the checkpoint. |

Do not infer `addressed` from a missing candidate, a moved line, a deleted or
renamed path, a closed review thread, or an unreviewed file. Require current
head evidence that addresses the original trigger path or root cause. Keep
discovery candidates and old-finding rechecks in separate result sets.

When a candidate matches a duplicate record, follow its links to the primary
finding and apply that finding's closure rule. On link creation, reject a
closed target, a missing target, a self-link, or a target in another generation.
Reject cycles on every graph transition. An existing target can later close or
become a duplicate without invalidating its incoming links. Reopening a
duplicate clears its outgoing link and makes it independent. Reopening a
primary finding does not reopen its duplicates.

Reject `defer` on a closed finding and a change to a closed finding's reason or
duplicate target. Require `reopen` first. Repeating the same closure is a no-op
that advances only the feedback cursor. `reopen` on an already open deferred
finding clears deferral and advances its tracking revision. On an open finding
without deferral, `reopen` is a no-op. Every applied change to tracking advances
`trackingRevision` exactly once. Code assessment updates alone do not.

Apply commands in order, then freeze the due list. A recheck validator accepts
only a listed ID, its exact revision, and the frozen snapshot. The reducer
checks that revision again before applying the result. A valid `addressed`
assessment closes an open finding as code-fixed through the state reducer.
The model does not supply the tracking transition.

### Parse and apply author feedback

Read feedback from ordinary pull request comments during the next automatic or
manual review. A feedback comment does not start a review. Do not add an
`issue_comment` trigger, chat service, database, or local state mutation
command. Continue to use the existing PR review and publish commands:

```sh
bun run src/cli.ts review --repository OWNER/REPO --pr 17 --config review.config.json --out /absolute/new-run-directory
bun run src/cli.ts publish --repository OWNER/REPO --pr 17 --package /absolute/handoff --review-job-result success
```

The review command freezes the current pull request and writes the existing
review result and handoff files. It prints one JSON summary. The publish command
accepts only a validated handoff from the same active Actions run and attempt.
Local PR review cannot publish. Complete, partial, skipped, stale, and already
published outcomes can exit `0`. Invalid input, rejected handoffs, failed
reviews, and failed publications exit `1`. Finding status and coverage remain
authoritative when you interpret exit code `0`.

Accept one fixed command per comment after trimming surrounding whitespace.
Require a single command line as the entire body. Reject quoted commands,
code fences, extra prose, multiple commands, and line breaks inside a reason.
Commands use the full finding ID:

```text
/ai-review <FINDING_ID> false-positive <reason>
/ai-review <FINDING_ID> expected <reason>
/ai-review <FINDING_ID> accept-risk <reason>
/ai-review <FINDING_ID> defer <reason>
/ai-review <FINDING_ID> reopen <reason>
/ai-review <FINDING_ID> duplicate-of <TARGET_ID> <reason>
```

Require a non-empty reason of at most 240 Unicode code points for every command,
including a no-op. Reject overlong reasons. Do not truncate them. A repeated
command that makes no state change records its latest feedback cursor without
incrementing the tracking revision.

Apply feedback only when all of these checks pass:

1. The comment belongs to the current pull request and has a valid user ID.
2. The command parses exactly and names a finding in the current generation.
3. GitHub confirms the same user ID has effective `write` or `admin`
   permission. Do not infer permission from
   `author_association` or the login string.
4. The command is valid for the current tracking state and duplicate graph.
5. Its `(commentId, updatedAt, bodyDigest)` version has not been applied.

Sort feedback by `updatedAt`, then numeric comment ID. Apply newer events in
that order so a close followed by a reopen has both effects. Compare each
event with the finding's saved cursor before applying it. An older or equal
version cannot replay a previous closure. The latest valid applied command
determines the final decision. If the same comment ID and update time arrive with
different body digests, report a conflict and retain the current decision.
Deleting a reply, editing it into invalid text, or later losing permission does
not undo an applied decision. A newer valid command changes the decision.
Retargeting an edited comment does not undo its earlier effect on another
finding. Update the affected finding's cursor only for an accepted event.

Store the actor ID, actor login, effective permission, source comment ID,
`updatedAt`, body digest, application time, command, and reason. A permission
read failure never grants permission. Do not publish a proposal that applies a
feedback event whose permission or complete feedback input cannot be verified.

Read every page of `GET /repos/{owner}/{repo}/issues/{issue_number}/comments`.
Use the same complete observation to select the canonical bot comment and
capture feedback. Select the lowest-ID owned product comment and report other
owned duplicates. Do not treat a human quote of the marker as product state.
Sort human comments by numeric comment ID, then update time, then body digest.
Hash canonical JSON of those versions and their author IDs. Exclude product
bot comments so a report write does not change its own
feedback digest. A partial listing or failed permission read leaves feedback
unavailable. Preserve the prior comment, save analysis locally, and report the
failure in Actions. A known unauthorized or malformed command is a rejection,
not an unavailable read, and does not block unrelated completed work.

Use GitHub's [effective permission endpoint](https://docs.github.com/en/rest/collaborators/collaborators#get-repository-permissions-for-a-user).
Its `permission` maps `maintain` to `write` and `triage` to `read`. Check the
returned `user.id`. Treat `403`, `404`, a null user, a mismatch, or a timeout as
unavailable rather than inferring a role. Verify endpoint access with the
existing workflow token during hosted acceptance. Do not add a write-capable
token to the review worker to bypass a permission failure.

### Select discovery scope from a complete checkpoint

Freeze the pull request `baseSha`, `headSha`, and `mergeBaseSha` before preparing
materials. Store that `Snapshot` separately from the discovery `ReviewScope`.
Include a semantic `reviewFingerprint` in the review plan and completed
checkpoint. Compute SHA-256 over canonical JSON of product source hashes,
pinned SDK version, provider ID, normalized credential-free endpoint, model ID,
prompt-template hashes, frozen base rules digest, effective review limits, and
the versioned budget policy. Hash templates before inserting snapshot data or
old findings. Exclude target snapshot SHAs, run IDs, output paths, observations,
and credentials from this semantic fingerprint. A new head must not change the fingerprint by
itself. An API key change does not create a new code baseline.

Select the incremental range from `lastCompleteSnapshot.snapshot.headSha`
to `snapshot.headSha` only
when all of these conditions hold:

- A complete checkpoint exists.
- Its base and merge-base SHAs match the frozen snapshot.
- Its head is an ancestor of the frozen head, and all required Git objects are
  available.
- Its review fingerprint matches the current review inputs.

Otherwise use the full range from the frozen merge base to the frozen head.
Record one primary reason in this order: `state-rebuilt`, `no-checkpoint`,
`config-changed`, `base-changed`, `merge-base-changed`, `history-missing`, or
`non-ancestor`. Record other observed causes in diagnostics. Persist
`rebuildReceipt` with the damaged input receipt. Select `state-rebuilt` when
that receipt exists and no complete checkpoint exists for the generation. Missing objects that prevent
checkpoint ancestry proof produce the `history-missing` full-range fallback.
If the current base, head, or merge base cannot be resolved for the frozen
snapshot, fail preparation. A full fallback still requires a valid snapshot.

Do not change finding IDs when the review fingerprint changes. Discover over
the full range and recheck every due open finding. An unchanged head can have an
empty discovery scope. It still requires due open rechecks and new feedback
processing. Skip model work when discovery and due rechecks are both absent.
Process feedback even without model work. A command-only result can still
publish. Use the existing skipped outcome only when there is neither required
work nor a new feedback outcome to report. Keep draft, closed, and fork PRs on
their existing skipped path. They do not apply feedback commands.

An incremental patch starts at the checkpoint SHA. Do not label its evidence as
`merge-base`. Continue to use current-head evidence for finding rechecks and
new finding citations. Keep the snapshot trees at the actual merge base and
head. Add the selected scope and each patch's source SHA to `manifest.json`.
Do not pass the checkpoint SHA as the PR base to `prepareContext`. Keep the
current changed-head-path citation gate for new candidates, using the selected
discovery range. Validate old recheck evidence against included current-head
files even when those files are outside the discovery diff.

Include old root-cause paths and relevant renamed paths as supporting material
within the existing snapshot limits. Record omitted required material as a
coverage gap. Provide compact matching records for open and closed findings to
candidate verification. Do not silently drop closed records to meet a prompt
limit and then claim a candidate is new. An incomplete match input produces a
pending match and prevents checkpoint advancement.

### Recheck all due open findings under one policy

Select every finding that is open after valid feedback as due, including
deferred and newly reopened findings. Sort touched findings first. A finding is
touched when its current path or a validated rename of that path occurs in the
selected discovery diff. Within each group, put `persists` and `unknown` before
historical `addressed`. Give `persists` and `unknown` equal priority. Then sort
by oldest recheck time, with no previous recheck first, and numeric finding
number ascending. Freeze this order before model work. Every due ID appears
exactly once in final recheck coverage. Use one independent verification
session per batch of at most four findings or candidates.

Freeze a versioned budget policy at command start. Record its effective values
in the run artifacts. The parent, worker, request policy, and batch scheduler
derive all deadlines from that policy.

| Work profile | Prepare and initialize | Recheck old findings | Discover new candidates | Verify new candidates | Finish | Total |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| New discovery only | 60 s | 0 s | 240 s | 270 s | 30 s | 600 s |
| Old findings and new discovery | 60 s | 180 s | 180 s | 150 s | 30 s | 600 s |
| Old findings only | 60 s | 510 s | 0 s | 0 s | 30 s | 600 s |

Select the old-findings-only profile only when `lastCompleteSnapshot` confirms
the same snapshot and review fingerprint. An unchanged head is
not enough. With old and new work, prepare, recheck old findings, discover new
candidates, and verify new candidates in that order. Use remaining analysis
time after candidate verification only for old batches that have not started.
Do not restart a failed or timed-out batch.

Let `analysisEnd` be command start plus 570 seconds. For each stage, set its
deadline to `analysisEnd` minus the reserved time of later analysis stages.
The finish reserve is already outside `analysisEnd` and is not subtracted again.
Preparation remains capped at start plus 60 seconds. This calculation passes
unused time forward without extending the command. The final pass over
unstarted old batches ends at `analysisEnd`. The no-discovery profile grants
all analysis time after preparation to rechecks.

Apply these additional limits:

| Operation | Limit | Admission or completion rule |
| --- | ---: | --- |
| Review command | 600 s | One absolute deadline covers preparation, analysis, cleanup, and parent writes. |
| Preparation and initialization | 60 s | Hard cap. Transfer unused time to later stages. |
| Analysis | Stop by 570 s | Do not start analysis after this point. |
| Worker cleanup | Through 590 s | Settle sessions and usage. Kill the worker process group by 590 s if it has not exited. |
| Parent evidence writes | Final 10 s | Save results and cleanup evidence before the review deadline. |
| Logical model request | 60 s | Include retries, backoff, and the complete response stream in one deadline. |
| Verification batch | 90 s | Include model work, reads, result submission, and validation. |
| Batch admission | At least 30 s remain | Check the active stage after all later reservations. |
| New model send admission | At least 15 s remain | Check the earliest request, batch, stage, and analysis deadline. Repeat after backoff. |
| Transient retries | At most 2 | Use 1 s and 2 s delays, or a longer provider-required delay, within the original request deadline. |
| New candidates | At most 8 candidates, 5 published | These caps never remove old finding state. |
| Publish command | 120 s | Reports, checkpoint writes, reads, reconciliation, and evidence share one deadline. |
| Publish evidence reserve | Final 10 s | Finish publication records before the deadline. |
| GitHub request | At most 20 s | Use the smaller of 20 seconds and the remaining operation time. |

Retain the existing per-session SDK step, tool-byte, and submission limits.
Do not reset them to continue a timed-out batch. New sessions are for new
admitted batches only. Record SDK steps, logical model requests, transport
attempts, and token use separately. Mark unsettled usage unknown. Killing a
local process does not establish that the provider stopped processing or
billing. Queue time, installation, and artifact transfers sit outside command
deadlines and have separate timing evidence.

A request after tool output receives its own logical-request deadline. It still
shares its batch, stage, and review deadlines. Apply the earliest deadline. An
accepted prompt with an uncertain response is reconciled in its original SDK
session. Never resubmit it or add an outer retry.

At final assembly, set each missing, skipped, interrupted, or unstarted due
recheck to `unknown` with a not-run reason. Keep its last known evidence. Mark
the required recheck coverage incomplete. Keep a valid model `unknown` distinct
from `not-run` in the diagnostic record. Both block `recheckComplete` and
checkpoint advancement. A processed ID is not a conclusive recheck. Keep
unverified candidates and uncertain matches in coverage. Closed findings are
not due and receive no synthetic `unknown` result.

Reject duplicate, foreign, or unrequested recheck IDs at result validation.
Return the validation error through the existing result tool so the model can
correct it in the same session and deadline, as described in `prompts/verify.md`.
Do not pick a convenient duplicate result.
Final assembly fills missing valid IDs after that attempt ends. New findings
and recurrence need validated candidate verification, not discovery text alone.

Derive `coverage.discoveryComplete` and `coverage.recheckComplete` in host code.
The model cannot assert either flag. Complete discovery requires finished
discovery, complete required material, validated decisions for every candidate,
resolved matches, and no unpublished verified candidate. Select at most five
new findings for persistence in the deterministic allocation order. Record
additional verified candidates as unpublished coverage. This makes the review
partial and blocks checkpoint advancement, as `deriveReviewStatus` already
requires. Allocate IDs only to selected findings. Old IDs, recurrences, and
suppressed duplicate alerts do not consume the new-finding cap. Actual comment
write confirmation is a separate publication condition, not an analysis flag.

Complete rechecks require a conclusive validated result for every frozen due
ID. The empty due set is complete. A still-open `persists` result is conclusive
and does not prevent completion. An `unknown` result is incomplete even if the
session finished. Expose both processed IDs and conclusive IDs so diagnostics
do not confuse execution with coverage. Reusing same-snapshot discovery records
the checkpoint that justified reuse. An unconfirmed proposal is not that proof.

Render the same state categories in `report.md`, the PR comment, and the JSON
summary. Show active and closed counts separately, with deferred findings in
the active list. Collapse closed records in the readable comment and retain
their closure source and full-ID reopen command. Label a closed finding's code
assessment as the last assessment at its saved SHA. Show missing work, rejected
feedback, discovery range, prior checkpoint, freshness, and write confirmation.
Do not display zero new findings as proof that all old findings are fixed.

### Publish the report and checkpoint as separate confirmed writes

Represent review output as a proposal. The proposal contains the input comment
receipt, complete feedback digest, review fingerprint, frozen snapshot,
coverage, execution identity, result digest, draft findings, and the previous
complete checkpoint. Keep the candidate checkpoint out of persistent state.

Keep `handoff/review-result.json` and `handoff/run-manifest.json` as the two
handoff files. Revise their schemas together and reject old package versions.
Store the proposal in the result file and bind its digest, receipts, policy,
and execution through the manifest. Preserve active-run admission, fixed
product identity, package size caps, and citation validation. A schema-valid
proposal is still untrusted until those checks pass. The publisher recomputes
state transitions and rendered bytes from validated inputs. It does not trust
an uploaded `canAdvance` flag or arbitrary rendered body.

Use the following contracts between modules. These names are target interfaces,
not existing exported APIs:

| Contract | Required contents and validation |
| --- | --- |
| `CommentReceipt` | `absent`, or owned comment ID, update time, and digest of exact body bytes. A damaged owned body still has a receipt. `unavailable` and rejected identity cannot authorize a proposal. |
| `FeedbackSnapshot` | Complete human comment version digest, parsed events, rejected commands, and permission observations bound to actor IDs. |
| `WorkPlan` | Frozen snapshot, scope, review fingerprint, applied feedback, due IDs with revisions, skipped closed IDs, and budget policy. Never recompute its due set after model output. |
| `ValidatedRecheck` | Due ID, expected tracking revision, frozen snapshot, `persists`, `addressed`, or `unknown`, current evidence when conclusive, and material coverage. |
| `VerifiedCandidateMatch` | Candidate ID, snapshot, current evidence, and `kind`: `matched` with finding ID and revision, `new` with root cause and location, or `uncertain` with possible IDs and a reason. |
| `StateProposal` | Original receipt and prior state, applied events, validated review results, draft state, coverage, fingerprint, execution, and result digest. A promotable variant carries a candidate snapshot. A report-only variant cannot carry one. |
| `ConfirmedReport` | Exact owned comment ID and report-body digest, proposal and result digests, execution, frozen snapshot, feedback digest, and successful matching PR postcheck. |
| `CheckpointWrite` | Confirmed report, complete coverage, fresh publication guard, candidate checkpoint state, and exact intended checkpoint body digest. |
| `CheckpointReceipt` | Exact confirmed checkpoint body digest and comment ID, bound to the same report, execution, result, and snapshot. It can be created only by the publisher's response or read-back validator. |

Expose pure operations from `state.ts`: `reduceFeedback`, `selectWork`,
`reduceRecheck`, `reduceCandidate`, `buildStateProposal`, `planCheckpointWrite`,
and `acceptCheckpoint`. Take named object inputs. Return explicit applied,
unchanged, rejected, or pending variants. Keep Git ancestry observations as
validated inputs to `selectDiscoveryScope`. The state module runs no Git.
`publish.ts` owns `publishReport` and `publishCheckpoint` and supplies receipts.
Derive types from strict schemas and keep validated receipt constructors
private to the validation boundary. A cast must not create publication proof.

Extend existing result, coverage, session, timing, and usage artifacts with due
IDs, rechecks, pending matches, feedback outcomes, scope, fingerprint, and batch
records. Keep full evidence in replay and bounded summaries in the comment.
Update the replay-export allowlist for any new necessary record. Retain the
64 MiB export cap and omission record. Artifact omission alone does not prove a
review coverage gap, but omitted required analysis material does.

Use this publication order:

1. Read and parse the current product comment, all feedback pages, required
   effective permissions, the current pull request, and the active Actions
   execution. Record exact IDs, update times, body digests, and unavailable
   reads. An unavailable read is not the same as an absent record.
2. Build the immutable proposal from those validated inputs. The proposal
   cannot claim a publication receipt or replace the previous checkpoint.
3. Before writing, re-read the current pull request, canonical product
   comment, feedback versions, and required permissions. Reject the proposal
   if any input differs. Keep the current canonical comment unchanged.
4. Write the report and accepted tracking changes while retaining the previous
   checkpoint. Confirm the exact comment ID and complete body from the response
   or from a full read-back after an uncertain response.
5. Re-read the pull request. If the base or head no longer matches the frozen
   snapshot, stop checkpoint promotion, record stale freshness, and follow the
   annotation rule below. Retain the previous checkpoint.
6. Re-read the canonical comment, feedback versions, permissions, and pull
   request. Require the first confirmed report body and the same execution,
   snapshot, and inputs. Do not claim that these reads make the operation
   atomic.
7. If discovery and all due rechecks are complete, coverage is valid, the
   review inputs still match, and the state fits, construct the checkpoint
   write. Write the same report with the new complete checkpoint. Confirm the
   exact body by response or read-back before recording success.

Compare input identity and content, not observation timestamps. A fresh
permission read matches when the actor ID and effective permission match the
captured values. An already-applied historical command needs no new permission
grant. Recheck permissions for new events accepted or rejected during this
attempt. Feedback version changes require a new review even if the new text
does not parse as a command.

If the second write is definitely rejected, the first report and old checkpoint
remain. The next review repeats the range from that old checkpoint. A timeout
or lost response does not prove rejection. Read the complete comment and compare
its ID and body digest before describing the remote state. A write intent never
proves success. Never repeat an uncertain create within that invocation.

If feedback changes before the first write, reject the old proposal and keep
the current comment. If it changes after that write, keep the already saved
decisions and block the checkpoint write. A subsequent review handles the new
feedback. If the first postcheck fails, record unconfirmed freshness and keep
the previous checkpoint. A stale or unavailable first postcheck cannot
authorize advancement.

Preserve the S2 freshness annotation behavior. The two main writes save the
report and checkpoint. A stale or unavailable postcheck can require one
additional annotation write. Before that write, require the exact last
confirmed body, the same canonical comment ID, and the same active execution.
Change only freshness metadata and its readable warning. Keep findings,
tracking decisions, and the currently confirmed checkpoint intact. Confirm the
annotation response or read it back exactly. Never annotate a different or
newer publication.

Allow at most three mutation requests in one invocation: report, checkpoint,
and annotation. An annotation after the first write ends checkpoint promotion
for that invocation. Do not resend an uncertain mutation. Use the existing
bounded complete-list reconciliation, at most three scans within the same
publication deadline. All writes and reconciliation consume the first 110
seconds. If an annotation cannot fit, save its intended warning and failure in
publication evidence and the job summary. Never claim that the warning appeared
on the PR without confirmation.

The GitHub API does not give this workflow an atomic transaction across comment
writes and pull request changes. The product can verify exact writes and
serialize its own writer. It cannot prevent an outside edit between its final
read and write.

The checkpoint record contains the digest of the first report body, not a
digest of its own serialized body. Keep checkpoint-body digests in publication
evidence so the persisted JSON does not require a self-referential hash. A
matching postcheck certifies the historical reviewed snapshot. If a push occurs
after that check or the second write, annotate the report as stale when possible
and keep the accepted historical checkpoint. The next run must revalidate its
base, merge base, fingerprint, and ancestry. Do not roll back a newer remote
state using an old local copy.

Use these outcomes when recovering one package:

| Observed remote state | Action |
| --- | --- |
| The original captured comment is unchanged | Revalidate all preconditions and start the report write. |
| The exact report body from this proposal is present | Do not reapply commands or allocate IDs. Recheck inputs and freshness, then complete the checkpoint write if eligible. |
| The exact checkpoint body from this proposal is present | Record confirmation and return already published. Do not write again. |
| A response is lost and no complete exact read fits the deadline | Record unconfirmed publication and exit `1`. Retain the uncertainty and intended bytes in evidence. |
| The canonical comment, human feedback, permissions, or active attempt differs | Reject the old proposal and request a new review. Do not merge it into current state. |
| A newer execution is already published | Return superseded without overwriting it. |

Keep the current budget for reconciliation. A new invocation has its own
command budget but cannot alter the original review result, input receipts,
generation, or IDs. An old Actions attempt cannot publish in a newer attempt.
Resume only a handoff admitted for the active run and attempt.

For partial reviews, the first confirmed write can save valid author decisions
and usable code results while retaining the old checkpoint. For failed or
skipped analysis, retain previous findings and the last usable report and
publish only the existing failure or skip note. Do not apply newly captured
commands through a failed or skipped review. A command-only review with no
model work is complete when all of its required inputs and work are valid.
Stale, failed, capacity-rejected, and unconfirmed writes have no new checkpoint
authorization. Report status, write confirmation, freshness, and checkpoint
confirmation are separate fields.

### Rebuild deleted or damaged state

Classify the input before deciding to rebuild:

| Input | Result |
| --- | --- |
| No owned comment after a complete listing | Initialize a generation without a checkpoint and review the full range. Show the absence notice below because first use and deletion are indistinguishable. |
| One unambiguous owned current-format comment with damaged JSON or invalid current-format state | Preserve its exact body, start a new generation, and review the full range. Require the same damaged input receipt before replacing it. |
| A decoded unsupported schema version, foreign repository or PR identity, or ambiguous markers and state blocks | Reject without writing. Do not use rebuild to bypass an unsupported version or ownership check. |
| An unavailable or partial comment listing | Stop publication. Do not interpret a failed read as deletion. |

Never reconstruct state from arbitrary old artifacts. Show a continuity-rebuilt
notice when damaged state is replaced. For absence, say "State initialized or
rebuilt. Previous IDs and decisions are unavailable." With only a comment as
storage, absence cannot distinguish first use from deletion. Reject every old
generation command. Removing obsolete development comments from an acceptance
fixture requires operator authorization. Do not add a public reset command.

A complete full review can establish the new generation's first checkpoint in
the same attempt after the report and checkpoint writes are both confirmed
against the frozen snapshot. A partial, failed, stale, or unconfirmed attempt
cannot establish that checkpoint. Replaying the same handoff must not allocate
another generation or duplicate finding numbers.

### Bound comment state and retention

Keep the whole comment within 40,000 Unicode code points and the existing
60,000-byte conservative limit. Count code points and UTF-8 bytes separately.
First shorten visible excerpts and move full evidence and history to run
artifacts. When the frozen attempt start is at least 30 days after
`tracking.closedAt`, remove detailed history for that closed finding. Use UTC
instants and a duration of 30 times 24 hours. Reopening cancels eligibility for
compaction. Keep each closed finding's minimum identity, root cause,
path and symbol, closure reason, source, feedback cursor, current code summary,
and any duplicate target required by another finding. Keep unresolved findings,
valid author decisions, and the current checkpoint before optional detail.

Apply both limits to the exact body of every report, checkpoint, and annotation
write. If the reduced report body exceeds a limit, write nothing and preserve
the prior canonical comment. If the report was confirmed but the checkpoint
body exceeds a limit, preserve that report and the old checkpoint. Do not
claim that the pre-run comment remains. An oversized annotation leaves the last
confirmed comment unchanged. Record the affected stage and capacity failure in
`publish-result.json`, keep the full proposal in the run artifact, show the
reason in the job summary, and exit `1`.

Do not create a second notice comment on capacity failure. The Actions summary
must explain that the decision or checkpoint was not saved and name the run
artifact. Never truncate state or silently discard an open or minimum closed
record. Bound the encoded input before decoding. Replace the old 16 KiB state
and 32,000-byte visible-section partitions with one shared full-comment
capacity calculation, including base64 expansion, marker bytes, and Markdown.

## Assign each invariant to one owner

| Owner | Responsibility | Proof |
| --- | --- | --- |
| `state.ts` | Parse-independent state transitions, ID allocation, generation, duplicate graph, due work selection, coverage, scope choice, proposal reduction, and pure checkpoint eligibility. | Schema and reducer tests for every valid and rejected transition, replay, generation, ID, duplicate, scope, and coverage case. |
| `feedback.ts` | Parse the fixed command grammar and combine validated command, source, and permission into an authorized event. | Parser tests for exact syntax, invalid edits, long reasons, full IDs, and old generations. |
| `github.ts` | Read all pull request comments and effective collaborator permissions. Expose validated transport outcomes. | Adapter tests for pagination, identity mismatch, unavailable pages, permission mapping, and author ID mismatch. |
| `context.ts` | Freeze the snapshot and prepare full or checkpoint-based diff material with correct source SHA labels. | Temporary Git repository tests for ancestry, force-push, changed base, missing objects, renames, and A-complete/B-partial/C-complete. |
| `review.ts` and `pr-review.ts` | Orchestrate feedback, work selection, old rechecks, discovery, candidate verification, fixed budgets, and immutable result proposal. | Production-path scripted provider tests and fake-clock scheduling tests. |
| Result validators and runtime schemas | Validate current-snapshot citations, one result per requested item, tracking revisions, material completeness, and separate discovery and recheck coverage. | Missing, repeated, stale, forged, invalid, and unsupported result fixtures. |
| `handoff.ts` | Bind proposal, input receipts, feedback digest, execution, fingerprint, coverage, and result digests to the active run and attempt. | Handoff tamper, wrong PR, wrong attempt, digest mismatch, and replay tests. |
| `comment.ts` | Strictly parse, encode, size-check, and render valid state without applying transitions. | Canonical encoding, whole-comment limits, unsupported version, corruption, foreign identity, and rendered status tests. |
| `publish.ts` | Own all comment writes, preconditions, exact confirmation, postchecks, recovery, and checkpoint write. | Publication adapter tests for lost responses, edits, stale snapshots, crash points, old checkpoint retention, and exact read-back. |
| `scripts/workflows.ts` and `.github/workflows/review.yml` | Set the review job timeout to 15 minutes and retain the 4-minute publish job timeout. Keep permissions and secret placement unchanged. | Rendered workflow assertions and GitHub-area verification. |

Only the existing serial Actions publisher writes the canonical product
comment. Keep repository content and comment text out of executable product
code. Give the review job the model key only. Keep the publish job free of the
model secret. Do not record secrets in comments, state fingerprints, prompts,
handoffs, or evidence.

Keep `REVIEW.md` and configuration sourced from the frozen base. Preserve the
excluded secret paths, symlink rejection, isolated SDK home, restricted tools,
and credential cleanup. Author reasons and old summaries are untrusted text
even after command authorization. Escape them in reports and delimit them as
data in prompts. A model instruction embedded in a reason has no authority.

## Complete the implementation checkpoints in order

Use the existing product branch and verifier. Before editing, record the
checkout, branch, full base SHA, and working tree. Preserve existing work. At
each checkpoint, finish its focused tests, `bun run typecheck`, and
`git diff --check` before starting the next checkpoint. A bounded change may
update adjacent contracts, callers, and fixtures together. Do not preserve a
second execution path to keep an intermediate edit compiling.

Within each checkpoint, execute its smaller units in the listed order. Start
with the passing result of the previous unit. Add the behavior test, verify
that it fails for the expected reason, implement the bounded change, and run
the unit's focused tests plus typecheck and diff checks. Keep the regression test
and fix in the same accepted commit. A private red test edit is not an accepted
checkpoint. Add new test files to the explicit `package.json` test script.

Record each unit's starting SHA, changed behavior, exact commands, results, and
evidence outside the repository. Commit one green unit at a time on the
integration branch. Do not start a dependent unit until its predecessor passes.
Run the full focused set at the end of each product checkpoint. Use the existing
verification journeys to test the public commands. A pure reducer test alone
does not complete a checkpoint.

### Checkpoint 1: persist lifecycle state and stable identities

Add `src/state.ts` as the domain schema and transition owner. Let
`src/comment.ts` own the encoded comment envelope and rendering. Add branded
finding and feedback identities. Define generation,
tracking and code unions, feedback cursors, duplicate links, complete snapshot,
last attempt, and checkpoint receipts. Connect state parsing and rendering to
the public review, handoff, and publish path.

Reject unsupported versions and foreign state before any write. Reject
proposals with invalid lifecycle combinations, duplicate graphs, or stale
revisions. Damaged stored state follows the explicit rebuild policy. Initialize a
first generation with no checkpoint. Use the full PR range. Keep existing valid
state on failed or stale publication. Do not migrate v1.

Complete these units in order:

| Unit | Change | Focused proof before the next unit |
| --- | --- | --- |
| 1a | Add state schemas, identity allocation, pure lifecycle reducers, and receipt contracts. | `src/state.test.ts` and `src/contracts.test.ts` reject illegal states, preserve IDs on replay, and distinguish tracking from code. Add compile-time invalid-state fixtures to typecheck. |
| 1b | Replace development comment and handoff contracts and all their callers together. | `src/comment.test.ts`, `src/pr-contracts.test.ts`, `src/handoff.test.ts`, and `src/pr-review.test.ts` prove current-format round trips and no legacy admission. |
| 1c | Connect full-range review, report confirmation, and the checkpoint write to the existing publisher. | Run `src/publish.test.ts` and `bun run verify --area github` after extending `src/verification/github-cli.ts`. Prove first publication, exact-byte confirmation, mismatched receipts, partial retention, lost responses, and replay through production paths. |

Until Checkpoint 3 adds old-result scheduling, enforce incomplete coverage. A nonempty due list without valid results remains partial and
cannot advance. Do not manufacture complete coverage to demonstrate 1c. A
complete first review with no old due IDs can establish its first checkpoint.
Implement the two-write safety protocol now, not only in the final recovery
checkpoint.

Run the focused tests:

```sh
bun --no-env-file test src/state.test.ts src/comment.test.ts src/pr-contracts.test.ts src/handoff.test.ts src/publish.test.ts src/pr-review.test.ts
bun run typecheck
git diff --check
```

The checkpoint is complete when a first review and a valid existing Segment 3
state pass through public review and publish paths, and rejection paths perform
no comment write.

### Checkpoint 2: select the correct discovery range

Add `ReviewScope` and `reviewFingerprint` to the review plan, result, and
checkpoint. Freeze base, head, and merge base. Select the incremental range only
when every checkpoint condition holds. Otherwise fall back to the full range
and record one reason. Keep rechecks independent of the discovery range.

Use a temporary Git repository to verify complete A, partial B, then C. C must
cover A to C. Add cases for changed base, changed merge base, force-push,
missing history, changed fingerprint, same head, and missing checkpoint. Failed
or stale publication must preserve the old checkpoint.

Complete these units in order:

| Unit | Change | Focused proof before the next unit |
| --- | --- | --- |
| 2a | Compute the semantic fingerprint and pure scope decision from validated Git observations. | `src/state.test.ts` proves each fallback reason, stable IDs on fingerprint change, and same-head behavior. |
| 2b | Prepare the selected diff and current recheck material through `context.ts` and PR review. | `src/context.test.ts`, `src/pr-review.test.ts`, and `src/publish.test.ts` prove real Git ancestry, rename material, and complete A, partial B, then C. |

Run the focused tests:

```sh
bun --no-env-file test src/state.test.ts src/context.test.ts src/pr-review.test.ts src/publish.test.ts
bun run typecheck
git diff --check
```

The checkpoint is complete when all scope decisions use frozen SHAs, record a
reason, and cannot advance the checkpoint before confirmed publication.

### Checkpoint 3: recheck due findings within the shared budget

Add old-finding batches as a separate worker input and result collection. Keep
new candidates and rechecks in separate validated schemas. Require each due
open ID exactly once. Reject stale tracking revisions. Fill missing or
unstarted IDs as `unknown` with a `not-run` reason, retain previous evidence, and mark required
coverage incomplete.

Replace the 300-second review limit with the three 600-second profiles. Add the
60-second logical request limit, 90-second batches of at most four items,
30-second batch admission, 15-second request admission, retained retry deadlines,
and cleanup reserves. Read the effective policy from one versioned value in
the parent, worker, request policy, and scheduler. Raise the review workflow
timeout to 15 minutes. Keep the publish timeout at 4 minutes and implement the
separate 120-second publisher limit.

Use fake clocks and the production SDK adapter with scripted responses. Prove
that retries and full response streams share the original deadline, later
reservations remain protected, unused time flows to later work, and incomplete
required rechecks block promotion. Add real child-process tests for shutdown
and process-group termination. Update the formal request-policy model when its
represented retry or deadline behavior changes. The model does not prove the
multi-batch scheduler.

Complete these units in order:

| Unit | Change | Focused proof before the next unit |
| --- | --- | --- |
| 3a | Implement the versioned policy, parent and worker deadlines, request admission, and workflow timeouts together. | `src/budget.test.ts`, `src/runtime/request-policy.test.ts`, `src/runtime/worker-process.test.ts`, and `scripts/workflows.test.ts` prove the policy limits and real process cleanup. Run the request-policy formal check. |
| 3b | Add current-snapshot recheck schemas, result tools, isolated sessions, and host validation. | `src/contracts.test.ts`, `src/discovery.test.ts`, and `src/runtime/scripted-provider.test.ts` prove current evidence, missing IDs, duplicate IDs, revision mismatch, and unknown coverage. |
| 3c | Schedule all profiles and assemble batches through public review. | `src/review.test.ts`, `src/pr-review.test.ts`, `src/runtime/scripted-provider.test.ts`, and `src/publish.test.ts` prove due-list accounting, all profiles, unused time, late admission, and no restart of a failed batch. |

Update `src/cli.ts`, `src/context.ts`, `src/handoff.ts`,
`src/runtime/contracts.ts`, `src/runtime/worker-process.ts`,
`src/runtime/request-policy.ts`, `src/runtime/opencode-v227.ts`, and worker
callers with the shared policy. Remove independent `300_000` fallback deadlines
from the migrated paths. Update `prompts/discover.md` and `prompts/verify.md`
with the production result contracts. Follow
[verify-request-policy](../.agents/skills/verify-request-policy/SKILL.md) when
changing the request model and use the repository's verification skill after
source changes. A single-call model cannot prove batch scheduling.

Run the focused tests:

```sh
bun --no-env-file test src/review.test.ts src/discovery.test.ts src/budget.test.ts src/runtime/request-policy.test.ts src/runtime/scripted-provider.test.ts src/runtime/worker-process.test.ts
bun run typecheck
git diff --check
```

The checkpoint is complete when every selected open ID has one explicit
assessment or an incomplete not-run result, and the production process respects
the shared deadlines and cleanup.

### Checkpoint 4: apply feedback and enforce lifecycle transitions

Add `src/feedback.ts`. Read paginated comments and effective permissions.
Apply commands before selecting due findings. Make closed findings leave the
routine recheck queue. Keep deferred and reopened findings in it. Apply
code-fixed recurrence only after independent verification. Match candidates against
closed records to prevent duplicate alerts. Keep uncertain matches pending and
checkpoint-ineligible.

Test valid, unauthorized, malformed, repeated, edited, deleted, conflicting,
and old-generation feedback. Test every transition, reason requirement,
duplicate target, duplicate cycle, reopened duplicate, and stale recheck. Check
the report's tracking result, code result, active count, recheck IDs, and source
record separately.

Complete these units in order:

| Unit | Change | Focused proof before the next unit |
| --- | --- | --- |
| 4a | Add complete comment capture, command parsing, cursor ordering, and effective permission reads. | `src/feedback.test.ts` and `src/github.test.ts` prove pagination, syntax, permission identities, edits, conflict, unavailable reads, and old generations. |
| 4b | Apply feedback before work selection and integrate closed-record matching and verified recurrence. | `src/state.test.ts`, `src/review.test.ts`, and `src/pr-review.test.ts` prove due IDs, no routine closed rechecks, graph rules, same-root suppression, new-root alerts, and recurrence. |
| 4c | Bind feedback and permissions at publication and render final outcomes. | `src/comment.test.ts`, `src/handoff.test.ts`, and `src/publish.test.ts` prove late edits, revoked permissions, partial saved closures, and idempotent replay. |

Run the focused tests:

```sh
bun --no-env-file test src/feedback.test.ts src/github.test.ts src/state.test.ts src/comment.test.ts src/publish.test.ts
bun run typecheck
git diff --check
```

The checkpoint is complete when only validated authorized commands change
tracking, code evidence remains independent, and due work matches open state.

### Checkpoint 5: bound state and verify recovery end to end

Add deterministic cleanup for old closed detail. Preserve the minimum records
needed for identity, matching, reopening, and duplicate links. Refuse the write
when the complete comment still exceeds the character or byte limit. Add the
publish job summary and structured capacity evidence. Connect damaged and
deleted-state rebuilds through the public dispatcher.

Test crashes before and after each report and checkpoint write. Test uncertain
create and update responses, bot comment edits, feedback changes, changed PR
heads, unavailable postchecks, repeated handoffs, maximum comment size, damage,
deletion, and same-run rebuild promotion. Remove development APIs and fixtures
only after their callers move to the final contracts. Keep current-format
regression fixtures.

Complete these units in order:

| Unit | Change | Focused proof before the next unit |
| --- | --- | --- |
| 5a | Add deterministic size reduction and 30-day detail compaction. | `src/state.test.ts`, `src/comment.test.ts`, and `src/publish.test.ts` prove both whole-comment limits, multibyte text, retained minimum records, and byte-for-byte preservation on capacity failure. |
| 5b | Connect absent and damaged state recovery, generation changes, and workflow evidence. | `src/pr-review.test.ts`, `src/publish.test.ts`, `src/cli.test.ts`, `src/action-entry.test.ts`, and `scripts/workflows.test.ts` prove full rebuild, no old replies, same-attempt promotion, and each interrupted-write outcome. |
| 5c | Extend existing verification journeys, update user-facing documentation, and remove replaced internal contracts. | Run the final suite below. Inspect generated reports, state, handoffs, and cleanup. Rerun affected checks after the final edit. |

Update `ENVIRONMENT.md` when the implementation changes the actual commands,
artifacts, budget, or workflow behavior. Keep the S3 implementation plan here.
User documentation describes the shipped interface rather than duplicating
this checkpoint plan. Do not add a separate S3 plan or verification service.

Run the focused tests:

```sh
bun --no-env-file test src/state.test.ts src/comment.test.ts src/pr-review.test.ts src/publish.test.ts src/cli.test.ts src/action-entry.test.ts scripts/workflows.test.ts
bun run typecheck
git diff --check
```

The checkpoint is complete when public review and publish paths preserve prior
valid state through every incomplete or uncertain outcome, and a complete
rebuild can publish its first checkpoint in one attempt.

## Verify the accepted result

After all five checkpoints pass, run the complete local verification on the
final candidate:

```sh
bun install --frozen-lockfile
bun run verify doctor
bun run verify
bun run verify --area github
bun run scripts/check-request-policy-model.ts
git diff --check
```

The final suite includes the formal policy check because S3 changes request
admission and deadlines. Rerun it after later changes to represented behavior.
Keep scheduler tests for behavior outside the formal model. Read the verification summary and cleanup
records. Do not infer success from a process exit or test count alone.

Separate deterministic proof from live acceptance. Deterministic checks can
prove transition rules, deadlines, Git ranges, serialization, and injected
failure recovery. They cannot prove that a live model correctly classifies a
code root cause or that GitHub accepted a particular write.

For live acceptance, use one fixed product, Action, workflow, model, and fixture
revision. Before each paid batch or fixture mutation, record the source SHA,
configuration shape, ordered cases, maximum attempts, and cost ceiling, then
obtain the required authorization. Retain results outside the repository.
Capture the actual comment state, finding IDs, code evidence, tracking state,
run and attempt, artifacts, publication receipts, usage, timing, and cleanup.
Stop dependent cases after a prerequisite fails. Do not restart an uncertain
case until the retained evidence explains its outcome.

Run the following controlled cases through the product path:

| Case | Units | Deterministic proof | Live evidence |
| --- | --- | --- | --- |
| Unrelated edit, root-cause fix, and rename | 1c, 2b, 3c | Keep the ID and update current citations while open. Rename alone never closes it. Close only with current evidence that the root cause is gone. | Read each published state and citation on the fixed Java defect PR. Test rename while still open as well as after closure. |
| Complete A, partial B, then C | 2b, 3c, 4c | C covers A to C. A valid human closure saved during partial B survives. C does not routinely recheck that closed finding. | Compare scope, findings, and confirmed checkpoint writes for all three attempts. |
| Force-push, changed base, missing checkpoint object, or changed fingerprint | 2a, 2b | Select full range with the exact reason. Preserve IDs and closures. Recheck due open findings. | Save PR SHAs, fingerprint, scope, and resulting state. Missing local objects can use deterministic injection. |
| All six commands and rejected feedback | 4a, 4b, 4c | Check grammar, reasons, permissions, source versions, code result, tracking result, and due IDs. | Read real replies, effective permission responses, report, and state. Include authorized and unauthorized users. |
| Same head, edited reply, deleted reply, and replay | 2b, 4a, 4c | Reuse discovery only from a matching checkpoint. Process open rechecks and feedback. Do not replay old closes or undo decisions on deletion. | Run a manual review on unchanged code and retain comment versions, due IDs, and model session records. |
| Human-closed root cause and different root cause in the same file | 4b | Keep the former closed without a new alert. Allow the latter a new ID. Keep uncertain matches pending. | Use current model verification to distinguish both root causes and inspect saved IDs. |
| Code-fixed recurrence and unverified recurrence candidate | 3b, 4b | Reopen the original ID only after independent verification. An unverified candidate cannot reopen it. | Reintroduce the defect on the fixture and retain the current code evidence and original ID. |
| Duplicate graph and reopen | 1a, 4b | Reject invalid targets and cycles. Retain links when the target later closes. Reopening the duplicate removes its link without reopening the target. | Read actual duplicate commands, tracking states, and due IDs. |
| Explicit unknown, missing result, cancelled batch, and deadline exhaustion | 3a, 3b, 3c | Preserve prior evidence and open tracking. Block checkpoint advancement. Distinguish model uncertainty from not-run work. Prove process exit and cleanup. | Retain real batch timing and usage from authorized cases. Use deterministic injection for omission and exact interruption. |
| Growth, 30-day compaction, damage, deletion, and rebuild | 5a, 5b | Preserve minimum records. Enforce code-point and byte limits at each write. Reject old-generation commands. Permit a complete rebuild checkpoint in the same attempt. | Read preserved or rebuilt state, notices, generation, artifacts, and run evidence before the next mutation. |
| Crash or lost response at each mutation | 1c, 5b | Recover only from exact owned body bytes. Replaying a handoff does not repeat transitions or allocation. Keep remote uncertainty distinct from a definite rejection. | Preserve mutation intents and actual responses or reads. Exact crash windows use deterministic injection. |
| Reply edit, permission revocation, or bot-body edit before publication | 4c, 5b | Reject stale input. If the report already persisted, retain it and stop checkpoint promotion. | Read controlled before-and-after observations. Use injected reads for precise race windows. |
| Unsupported version, foreign state, and unavailable reads | 1b, 5b | Write nothing. A failed listing cannot start a generation. Rebuild only classified damaged owned state. | Verify supported first use on the fixture. Use deterministic packages for foreign identity and version rejection. |
| Healthy budget profiles and timing failures | 3a, 3c, 5c | Prove deadlines, four-item batches, admission thresholds, full-stream timeouts, retry limits, and cleanup. | Complete the budget trials below, with repeated runs and completed work recorded separately from failures. |

Retain the outstanding Segment 2 live acceptance as a separate prerequisite.
Segment 3 delivery is incomplete while a required live row is blocked. After
acceptance, use the reviewed pull request process in
[CONTRIBUTING.md](../CONTRIBUTING.md). Verify the merged SHA and product
checkout before reporting delivery complete.

## Record the design choices

Make human decisions end routine tracking when the command requests closure.
The closure commands preserve the code assessment while removing the finding
from routine work.
The persisted reason for `accept-risk` is `accepted-risk`. `defer` keeps
tracking open. `unknown` never closes tracking.

The canonical limits are in [Recheck all due open findings under one
policy](#recheck-all-due-open-findings-under-one-policy) and [Bound comment
state and retention](#bound-comment-state-and-retention). Keep minimum closed
records for the current generation so duplicate matching and reopening remain
possible after detail compaction.

The scope section defines `reviewFingerprint` and the inputs that change it.
Keep this fingerprint separate from Git snapshot identity. It contains no
credentials.

Rejected alternatives:

- Do not encode human closure as `addressed`. That would claim code evidence
  that an author decision does not provide.
- Do not recheck closed findings on every run. That would ignore the saved
  decision and use review budget for work the lifecycle says has ended.
- Do not discard all closed findings after 30 days. The product needs their
  identity to suppress duplicate alerts and support explicit reopening.
- Do not use one comment write to publish both the report and a new checkpoint.
  A confirmed report can outlive a failed checkpoint write without losing
  coverage history.
- Do not use local mocks as proof of GitHub atomicity. The API offers no
  documented compare-and-swap guarantee for comment updates.

Do not withdraw a saved decision when its source comment disappears or becomes
invalid. A saved decision must have a stable effect across reviews. Require a
new valid command to change it.

## Validate the initial budget policy

The 600-second review limit, stage reservations, 120-second publication limit,
and four-item batch size are initial values. They are not throughput
measurements or completion guarantees. Before live trials, state what evidence
would change each value and how run-to-run variation affects that decision.
Use the product review path and its artifacts. Do not build a benchmark path.

Cover small, medium, and large PRs within the supported material limits. State
changed-file and patch sizes before each trial. Include no old findings, one
four-item recheck batch, multiple old batches, and all three review profiles.
Keep healthy runs separate from retry, interruption, invalid-result, and
unavailable-provider cases.

For each case, retain planned and completed work, policy, source and model
versions, run count, duration range, token use, and stop reasons. Record
preparation, discovery, each verification batch, cleanup, and publication
separately. Separate model wait, tool reads, retry delays, and workflow
overhead. Track completed required work, `unknown` results, missing IDs,
unverified candidates, and adjudicated quality. A shorter run that skips work,
fails, or returns more `unknown` results is not a speed improvement.

Use the measured limiting operation to choose a change:

- If useful requests reach their limit repeatedly, evaluate the request limit
  and input size.
- If batches spend most of their time reading code, inspect material
  preparation and batch size before raising model time.
- If old findings remain unprocessed while later stages finish early, inspect
  stage reservations and admission before raising the total.
- If healthy, useful work consumes every reservation, compare a larger total
  against latency, token use, and adjudicated quality.
- If errors, retries, or provider outages dominate, fix those causes first.

Keep repeated-run results with each conclusion. If differences are smaller
than run-to-run variation, report the result as inconclusive. Change one factor
at a time. Rerun affected deterministic checks and authorized live cases.
Update this implementation plan if an accepted default changes.

## Resolve live prerequisites without blocking local work

Keep the remaining Segment 2 live acceptance separate from local S3 proof.
Issues [#12](https://github.com/PulseInjector/ai-code-review/issues/12) and
[#14](https://github.com/PulseInjector/ai-code-review/issues/14) record the
execution and acceptance gaps. Read retained failures before new experiments.
Distinguish invalid citations, invalid JSON, an unterminated stream, transport
failure, configuration failure, and an SDK defect. Reproduce the relevant
boundary with the existing scripted provider. Consult the pinned SDK source
and current official documentation before changing SDK-specific behavior.

Fix the first incorrect product boundary. Keep citation validation, complete
stream requirements, retry limits, and credential isolation. Do not treat a
larger timeout or an outer retry as a successful review. Keep any prerequisite
source fix separate until its checks pass, then integrate it before dependent
S3 verification. If inputs or source change, rerun affected proof.

Define one authorized live batch with configuration, fixed source SHA, fixture,
ordered cases, maximum new attempts, and a cost ceiling. Check configuration
without printing credentials. `bun run smoke:model` proves a simple provider
response. `bun run smoke:review` proves the defect, guarded, and partial cases
through the production worker. Neither a configuration parse nor a simple
response proves valid review results. Request and token limits are not billing
caps. Record whether the provider enforces the approved spend limit.

Continue an authorized batch without repeated permission requests. Stop
dependent cases after an unexpected prerequisite failure. Save output, exit,
results, and cleanup before another attempt. Reconcile uncertain execution
before launching a new paid request. Use a new attempt only after diagnosis
and within the approved limits. If no supported configuration passes, continue
independent local work and mark live acceptance blocked.

For [#11](https://github.com/PulseInjector/ai-code-review/issues/11), retain
the field-level Action entry diagnostics. Check that boundary in the next
required hosted case. Do not launch an extra workflow solely for the historical
symptom. A passing alternative model configuration does not prove that the
original configuration's failure is fixed.

## Preserve each live transition before changing the fixture

Use a private durable directory per repository, PR, run, attempt, and observation
time. Keep evidence outside the repository. Before the next push, reply, rerun,
or state mutation, retain:

- The exact product SHA, run and attempt, immutable caller and Action
  references, and observed job outcomes.
- The current PR base and head and the reviewed snapshot. A workflow run's head
  is not a substitute for the reviewed PR head.
- The complete artifact listing, exact attempt-specific names, IDs, expiry,
  available service digests, original bounded ZIP files, and local digests.
- The canonical comment ID, update time, exact body, and parsed state.
- The human reply ID, actor ID, update time, body digest, permission observation,
  and command result for feedback cases.
- The expected and observed behavior, evidence files, and unavailable reads
  with their reasons.

Use authenticated reads and production parsers. Select artifacts by exact run
and attempt names and validate internal identities. Preserve the complete
comment string from JSON. A text extraction that appends a newline can break
canonical state parsing. A write intent proves only that the write was planned.
Retain confirmed bytes and current remote observations separately.

Download selected bounded artifacts without executing their contents. Do not
import arbitrary paths or commands from them. Redact credentials and signed
URLs. Record refused or incomplete reads as unavailable, not absent. Keep
durable copies after service retention expires. Do not describe a retained copy
as a new successful download.

Maintain one private case index with `planned`, `running`, `passed`, `failed`,
`blocked`, or `interrupted` status. Record source SHA, fixture, run, attempt,
result, and evidence pointers. Maintain a private handoff across sessions with
current checkout, head, blockers, and next action. Reuse evidence only when the
tested source and inputs still match. No general evidence collector or extra
verification service is required.

## Pin the accepted code and complete hosted acceptance

Use immutable references that identify the code verified locally:

1. Commit the accepted source and record its full Action SHA.
2. Use `renderReusableWorkflow` in `scripts/workflows.ts` to pin both jobs to
   that SHA. Run workflow tests, commit the generated change, and record its
   full workflow SHA.
3. Use `renderCallerWorkflow` to generate the fixture caller from that workflow
   SHA. Check the caller, both Action references, permissions, and secret
   placement before a fixture event can start a paid run.
4. Keep these references fixed throughout the authorized batch. A source change
   requires a new candidate and affected local and hosted checks.

Complete the outstanding S2 rows with that candidate. Prove an automatic defect
review, an automatic guarded review, and a manual rerun that updates the same
comment. Exercise refusal, invalid key, interruption with and without usable
results, review failure before upload, publish-permission denial, and both
H1-to-H2 race windows. Keep lost-response and corrupt-package injection in
deterministic adapter tests. A published failure note proves failure handling,
not successful analysis. Close #14 only when all required cases pass. Close #12
and #11 only on evidence about their own reported failures.

Run the S3 cases in the acceptance table on the same product version. Include a
real lifecycle sequence: discover, defer, close with `accept-risk`, rerun,
reopen, and fix the root cause. Read state and evidence before each next action.
Test a different root cause in a file that also contains a human-closed root
cause. The new defect must remain eligible for a new finding. Verify recurrence
of a code-fixed finding separately. Use real model evidence for code results.
Keep rare transport failures, omitted results, and exact crash points in
deterministic injection tests rather than adding public fault commands.

## Deliver and verify the merged product

After all required acceptance passes, prepare one Segment 3 implementation pull
request from the integration branch to `main`. Follow the repository template
and run `bun run check:post` on its draft. Keep private evidence paths,
credentials, and conversation history out of the pull request.

Require review and checks on the final head. If the head or base changes, rerun
affected proof. If a live prerequisite is unavailable, retain the candidate and
mark the blocked case. A local merge or draft pull request does not complete
delivery.

After merge, complete these steps:

1. Resolve the merged SHA and verify that it contains the reviewed source.
2. Integrate the merged baseline into the product checkout without discarding
   local work. Confirm that the checkout contains the merged SHA.
3. Run the product verifier from that checkout. Use the approved fixture to
   confirm review and publication with the merged source's immutable pins.
4. Retain the source SHA, generation, finding identity, report, checkpoint, and
   cleanup evidence from that run.
5. Record the actual result in this implementation plan. Update only the
   project progress entry in `PLAN.md`. Keep unresolved issues explicitly open.

If the merge preserves the accepted Action source, retain its tested SHA and
relationship to the merge. If a squash or conflict changes product source,
publish updated immutable references through the reviewed repository process
and rerun affected acceptance. Report delivery complete only when the merged
product is in use with the required evidence.
