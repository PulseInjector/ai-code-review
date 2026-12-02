# Segment 3: incremental review and finding follow-up

This document defines the Segment 3 product contract, implementation order, and acceptance. The implementation does not start until this design is reviewed and approved under [CONTRIBUTING.md](../CONTRIBUTING.md).

Segment 3 adds stable finding identities, code rechecks, author feedback, incremental discovery, and confirmed checkpoint publication to the existing PR review flow. It keeps the current review and publish commands. It adds no backend, database, automatic fixes, generated target tests, fork support, or merge gate.

## Baseline

The inspected baseline is commit `8f93677eef3c2b2d8d913c28232792457b147114` on `feat/segment-3`. Before implementation, compare the checkout with `main`, preserve local work, integrate relevant changes, and verify the resulting baseline. The recorded commit identifies the inspected source. It does not authorize resetting the checkout to that commit.

The product reviews one frozen PR snapshot and publishes one canonical comment. The comment stores a version 1 report summary and the last publication result. Finding ordinals are local to one report. The product has no cross-run finding identity, recheck queue, or feedback state machine. The reviewer discovers from the merge base on each run.

The publisher validates a review handoff and checks PR freshness after a write. The workflow serializes its own writes for a repository and PR. GitHub comment updates do not provide compare-and-swap. A read followed by a write cannot prevent an outside actor from changing the comment between those requests.

The current review limit is 300 seconds. Segment 3 uses a 600-second review policy and a separate 120-second publish limit. These are fixed design inputs for this segment. Acceptance will prove that the product enforces them and records their effects. The seven live cases do not establish that these values are optimal or predict performance on other PRs.

## Target behavior

### Finding state

Store code assessment and tracking as separate facts. `code.kind` is `persists`, `addressed`, or `unknown`. `tracking.state` is `open` or `closed`. A human can close tracking while code remains `persists` or `unknown`.

An `addressed` assessment means current code evidence shows that the original root cause is gone. A missing candidate, moved line, deleted path, closed review thread, or unreviewed file does not prove `addressed`.

An open finding may have a deferred feedback source. Deferred findings remain due. Closed findings leave routine rechecks but retain their identity and minimum record in the current generation.

Use a strict schema with `schemaVersion: 2`. Segment 3 is unreleased. Do not migrate development version 1 comments or preserve a legacy read path. Reject unsupported versions, foreign repository or PR identity, and ambiguous ownership before any write. Rebuild only damaged state that belongs to the current PR, using the procedure below.

The state contains:

| Field | Contract |
| --- | --- |
| `identity` | Repository ID, canonical repository name, and PR number. |
| `generation` | The namespace for finding numbers. |
| `rebuildReceipt` | Receipt for the damaged owned comment that started this generation, or `null` when no owned comment existed. |
| `nextFindingNumber` | Next number allocated by the state reducer. |
| `lastAttempt` | Latest attempt and outcome, including partial and failed attempts. |
| `lastReport` | Last usable report's execution, snapshot, scope, coverage, and result digest. Failure and skip notes retain it. |
| `lastCompleteSnapshot` | Complete checkpoint receipt: snapshot SHAs, review fingerprint, publication execution, result and report-body digests, comment ID, and matching postcheck. |
| `findings` | Open findings and minimum retained closed findings in the current generation. |

Keep the Git `Snapshot` separate from the complete checkpoint record. The snapshot contains base, head, and merge-base SHAs. A finding stores its full ID, root-cause summary, path and symbol, first-found head, tracking revision, feedback cursor, tracking state, code assessment, and minimum evidence.

Closed findings have `closedAt` and one reason: `code-fixed`, `false-positive`, `expected`, `accepted-risk`, or `duplicate`. Manual closures retain their source. Duplicate closures also retain the target ID. Enforce these rules:

- A `code-fixed` closure has an `addressed` assessment and evidence from the closing snapshot.
- A manual closure has its reason, source comment, actor ID, effective permission, update time, and required reason text. It does not change `code`.
- A duplicate target is a different existing finding in the same generation and is open when the link is created. Reject cycles. Existing incoming links remain valid if the target later closes or becomes a duplicate.
- Reopening a duplicate clears its outgoing link. Reopening a primary does not reopen its duplicates.
- A recheck result carries the tracking revision used to plan it. Reject the result if accepted feedback changed that revision.
- An open finding with a defer source remains due. Reopening clears the defer source.
- `unknown` records the attempted snapshot and reason while retaining the last conclusive evidence and its original snapshot. Keep model uncertainty distinct from `not-run` reasons.

Derive runtime types from strict schemas. Parse GitHub responses, comments, handoffs, artifacts, and model output at their boundaries. Use distinct branded types for repository IDs and names, comment IDs, finding IDs, and generation IDs. Model output cannot create IDs, tracking transitions, feedback sources, checkpoints, or publication receipts.

Derive a generation ID from SHA-256 over canonical JSON containing PR identity, the input comment receipt, and execution identity. Actions identity includes run ID and attempt. Local proposals use the captured local execution identity. Allocate IDs only when the reducer accepts verified new findings. Use `G<64 lowercase hexadecimal characters>-<positive decimal number>`. Allocate numbers by path byte order, first cited line, then candidate digest. Never reuse a number. Persist the counter with the report write. Replaying a handoff must produce the same IDs. A new attempt reuses valid state; it creates a generation only when no usable state exists.

Validate unique IDs, generation equality, safe positive counters, and a next number greater than every allocated number. Show shortened IDs only for display. Commands and copied references use the full ID.

### Lifecycle and feedback

Apply validated feedback before freezing the due list. The state reducer owns every tracking transition.

| Event | Tracking | Code and scheduling |
| --- | --- | --- |
| Verified new finding | Open | Save current `persists` evidence and allocate one ID. |
| Recheck confirms root cause | Open | Save current `persists` evidence. |
| Recheck proves root cause gone | Closed as `code-fixed` | Save current `addressed` evidence and remove it from routine rechecks. |
| Recheck returns valid `unknown` | Open | Retain prior evidence, mark coverage incomplete, and block checkpoint advancement. |
| Recheck is missing, skipped, interrupted, or cannot start | Open | Record `unknown` with a `not-run` reason, retain prior evidence, and block checkpoint advancement. |
| Authorized `false-positive`, `expected`, or `accept-risk` | Closed with the matching reason | Keep code assessment unchanged and remove it from routine rechecks. |
| Authorized `duplicate-of` | Closed as `duplicate` | Keep code assessment unchanged and retain the target link. |
| Authorized `defer` | Open with defer source | Keep it in routine rechecks. |
| Authorized `reopen` | Open | Keep the last code assessment until a new recheck and queue it. |
| Verified recurrence of a `code-fixed` root cause | Open with the original ID | Require current independent verification. |
| Candidate matches a human-closed finding | Remains closed | Keep the saved decision and suppress another alert. |
| Candidate match is uncertain | No state change | Keep it pending and block checkpoint advancement. |

Apply one feedback command per ordinary PR comment. The comment body must contain only the command after surrounding whitespace is trimmed. Reject quoted commands, code fences, extra prose, multiple commands, and line breaks in a reason.

```text
/ai-review <FINDING_ID> false-positive <reason>
/ai-review <FINDING_ID> expected <reason>
/ai-review <FINDING_ID> accept-risk <reason>
/ai-review <FINDING_ID> defer <reason>
/ai-review <FINDING_ID> reopen <reason>
/ai-review <FINDING_ID> duplicate-of <TARGET_ID> <reason>
```

Every command needs a non-empty reason of at most 240 Unicode code points, including a no-op. Reject longer reasons without truncation. Reject `defer` on a closed finding and changes to a closed reason or duplicate target. Require `reopen` first. Repeating the same closure is a no-op that advances only the feedback cursor. Reopening an already-open deferred finding clears deferral and advances its tracking revision. Reopening an open finding without deferral is a no-op. Each actual tracking change increments `trackingRevision` exactly once. Code assessment changes do not.

Apply feedback only when the comment belongs to the current PR, has a valid user ID, parses exactly, names a finding in the current generation, and the actor has effective `write` or `admin` permission. Check the returned GitHub user ID. Do not infer permission from login or `author_association`. A permission read failure never grants access. Bind each accepted event to `(commentId, updatedAt, bodyDigest)` and apply newer events in order. If one comment ID and update time have different body digests, report a conflict and retain the current decision. Deleting a reply, editing it into invalid text, or losing permission later does not undo an accepted decision. A newer valid command can change it.

Read all pages of PR comments. Select the lowest-ID owned product comment as canonical and report other owned duplicates. A human quote of the marker is not product state. Capture human comment versions and author IDs in a feedback digest. Exclude product bot comments so report writes do not change the feedback digest. A partial listing or failed permission read makes feedback unavailable. Preserve the prior comment, retain local analysis, and report the failure. A known unauthorized or malformed command is a rejection and does not block unrelated completed work.

A feedback reply does not start a review. The next code push or a manual review processes it. Do not add an `issue_comment` trigger, chat service, database, or local state mutation command. Draft, closed, and fork PRs keep their existing skipped path and do not apply feedback.

### Discovery scope and rechecks

Freeze base, head, and merge base SHAs before preparing materials. Compute `reviewFingerprint` from canonical JSON containing product source hashes, pinned SDK version, provider ID, normalized credential-free endpoint, model ID, prompt-template hashes, frozen base rules digest, effective review limits, and versioned budget policy. Hash templates before adding snapshot data or old findings. Exclude snapshot SHAs, run IDs, output paths, observations, and credentials. A head change alone does not change the fingerprint. An API key change does not create a new code baseline.

Use the incremental range from the last complete checkpoint head to the frozen head only when the checkpoint exists, its base and merge-base SHAs match, its head is an ancestor of the frozen head, required Git objects are available, and its fingerprint matches. Otherwise discover from merge base to head. Record the first applicable reason in this order: `state-rebuilt`, `no-checkpoint`, `config-changed`, `base-changed`, `merge-base-changed`, `history-missing`, `non-ancestor`. Record other causes in diagnostics. If the current base, head, or merge base cannot be resolved, fail preparation.

A full-range fallback does not change finding IDs. It rechecks all due open findings. An unchanged head may have an empty discovery range and still need feedback processing or old-finding rechecks. Skip model work only when both discovery and due rechecks are empty. A command-only result may publish. Use the skipped outcome only when no required work or new feedback outcome exists.

An incremental patch starts at the checkpoint SHA. Label evidence with its actual source SHA. Keep snapshot trees at the merge base and head. Record the selected scope and each patch source SHA in `manifest.json`. Do not pass the checkpoint SHA as the PR base to context preparation. Validate new candidates against the selected discovery range. Validate old recheck evidence against included current-head files, even outside that diff. Include old root-cause paths and relevant renames as supporting material within existing snapshot limits. A missing required file is a coverage gap. Do not drop closed records to fit a prompt and then call a candidate new. Incomplete match input leaves the match pending and blocks the checkpoint.

Select every finding that is open after feedback as due, including deferred and reopened findings. Sort touched findings first, where touched means the current path or a validated rename occurs in the selected discovery diff. Within each group, order `persists` and `unknown` before historical `addressed`, with equal priority for `persists` and `unknown`. Then sort by oldest recheck time, no prior recheck first, and numeric finding number. Freeze this order before model work. Use one independent verification session per batch of at most four findings or candidates. Every due ID appears exactly once in final recheck coverage.

The validator accepts only a requested ID, its exact tracking revision, and the frozen snapshot. Reject duplicate, foreign, or unrequested IDs. Return validation errors through the current result tool so the same session can correct them within its deadline. After a session ends, fill missing due IDs as `unknown` with a `not-run` reason. Keep processed IDs separate from conclusive IDs. Do not synthesize results for closed findings. New findings and recurrence require validated candidate verification, not discovery text alone.

Derive discovery and recheck completeness in host code. Complete discovery requires finished discovery, complete required material, validated decisions for every candidate, resolved matches, and no verified candidate left unpublished. Persist at most five new findings in deterministic allocation order. Record extra verified candidates as unpublished coverage and mark the review partial. Allocate IDs only to selected findings. Old IDs, recurrences, and suppressed duplicates do not consume the new-finding cap. Complete rechecks require a conclusive result for every frozen due ID. A `persists` result is conclusive. Any `unknown` is incomplete. An empty due list is complete. Actual comment confirmation is a publication condition, not an analysis flag.

Render the same state categories in `report.md`, the PR comment, and JSON summary. Show active and closed counts separately. Include deferred findings in the active list. Keep closed records compact in the comment, with closure source and a full-ID reopen command. Label a closed finding's code assessment with the snapshot of its last assessment. Show missing work, rejected feedback, discovery range, prior checkpoint, freshness, and write confirmation. Zero new findings does not mean all old findings are fixed.

### Budget policy

Freeze one versioned policy at command start. The parent, worker, request policy, and scheduler derive deadlines from it and record the effective values in run artifacts.

| Work profile | Prepare | Recheck old findings | Discover | Verify new candidates | Finish | Total |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| New discovery only | 60 s | 0 s | 240 s | 270 s | 30 s | 600 s |
| Old findings and new discovery | 60 s | 180 s | 180 s | 150 s | 30 s | 600 s |
| Old findings only | 60 s | 510 s | 0 s | 0 s | 30 s | 600 s |

Use the old-findings-only profile only when a complete checkpoint confirms the same snapshot and fingerprint. An unchanged head is not sufficient. For mixed work, run preparation, old rechecks, discovery, and new-candidate verification in that order. Pass unused time to later work without consuming its later-stage reservation. Use remaining analysis time only for old batches that have not started. Never restart a failed or timed-out batch.

Set `analysisEnd` to command start plus 570 seconds. A stage ends at `analysisEnd` minus the time reserved for later analysis stages. Preparation remains capped at start plus 60 seconds. The finish reserve is outside `analysisEnd` and is not subtracted again. In the mixed profile, old rechecks end by second 240, discovery by second 420, and new verification by second 570. If preparation ends at second 20, the old recheck deadline remains second 240. In the old-findings-only profile, rechecks can use analysis time after preparation.

| Operation | Limit | Rule |
| --- | ---: | --- |
| Review command | 600 s | One absolute deadline covers preparation, analysis, cleanup, and parent writes. |
| Analysis | 570 s | Do not start analysis after this point. |
| Worker cleanup | 590 s | Settle sessions and usage; kill the process group by this deadline. |
| Parent evidence writes | Final 10 s | Save results and cleanup evidence before the review deadline. |
| Logical model request | 60 s | Retries, backoff, and the complete response stream share the deadline. |
| Verification batch | 90 s | Model work, reads, result submission, and validation share the deadline. |
| Batch admission | At least 30 s remain | Check the active stage after later-stage reservations. |
| Model send admission | At least 15 s remain | Check the earliest request, batch, stage, and analysis deadline. Repeat after backoff. |
| Transient retries | At most 2 | Wait 1 s and 2 s, or longer when `Retry-After` requires it, within the original request deadline. |
| New candidates | At most 8 candidates, 5 persisted | These caps do not remove old finding state. |
| Publish command | 120 s | Writes, reads, reconciliation, and evidence share one deadline. |
| Publish evidence reserve | Final 10 s | Finish publication records before the deadline. |
| GitHub request | At most 20 s | Use the smaller of 20 seconds and remaining operation time. |

Keep existing SDK step, tool-byte, and submission limits. Do not reset them to continue a timed-out batch. Record SDK steps, logical requests, transport attempts, and token use separately. Mark unsettled usage unknown. Killing a local process does not prove the provider stopped processing or billing. Record queue time, installation, and artifact transfer separately from command deadlines.

A new request after tool output has its own request deadline and shares the batch, stage, and review deadlines. Use the earliest deadline. If a prompt was accepted but its response is uncertain, reconcile it in the original SDK session. Never resubmit it or add an outer retry.

### Publication, recovery, and retention

Build an immutable review proposal from the captured comment receipt, complete feedback digest, fingerprint, frozen snapshot, coverage, execution identity, result digest, draft findings, and previous checkpoint. The proposal cannot carry a publication receipt or replace the previous checkpoint. Keep `handoff/review-result.json` and `handoff/run-manifest.json` as the two handoff files. Revise and validate their schemas together. Bind proposal digest, receipts, policy, and execution through the manifest. Keep active-run admission, fixed product identity, package caps, and citation validation. The publisher validates the proposal and recomputes transitions and rendered bytes. It does not trust an uploaded `canAdvance` flag or body.

The caller-visible commands remain:

```sh
bun run src/cli.ts review --repository OWNER/REPO --pr 17 --config review.config.json --out /absolute/new-run-directory
bun run src/cli.ts publish --repository OWNER/REPO --pr 17 --package /absolute/handoff --review-job-result success
```

Review freezes the PR and writes results and a handoff. Publish accepts only a validated handoff from the same active Actions run and attempt. Local PR review cannot publish. `complete`, `partial`, `skipped`, `stale`, and already-published outcomes may exit `0`. Invalid input, rejected handoffs, failed reviews, and failed publications exit `1`. Status, coverage, freshness, and write receipts remain authoritative when interpreting exit code `0`.

Only the existing serialized Actions publisher writes the canonical comment. The review job receives the model key. The publish job does not. Do not put secrets in comments, fingerprints, prompts, handoffs, or evidence. Keep `REVIEW.md` and configuration sourced from the frozen base. Preserve excluded secret paths, symlink rejection, isolated SDK home, restricted tools, and credential cleanup. Treat feedback reasons and stored summaries as untrusted text in prompts and reports.

Publication follows these confirmed states:

1. Read the canonical product comment, every feedback page, required permissions, current PR, and active Actions execution. Record exact IDs, update times, body digests, and unavailable reads. An unavailable read is not absence.
2. Build the proposal from validated inputs.
3. Before writing, reread the PR, canonical comment, feedback versions, and required permissions. Reject a changed input and leave the current comment unchanged.
4. Write the report and accepted tracking changes while retaining the old checkpoint. Confirm the exact comment ID and full body from the response or a complete read-back.
5. Reread the PR. If base or head changed, retain the old checkpoint and record stale freshness.
6. Reread the canonical comment, feedback, permissions, and PR. Require the confirmed report body and the same execution, snapshot, and inputs.
7. When coverage, freshness, inputs, and capacity allow advancement, write the same report with the new checkpoint. Confirm its exact body before recording success.

Input identity and content matter, not observation time. A fresh permission read matches when actor ID and effective permission match the captured values. Recheck permission for new events in this attempt. A changed feedback version requires a new review even when its text does not parse as a command.

A definite checkpoint-write rejection leaves the first report and old checkpoint. The next review starts from the old checkpoint. A timeout or lost response does not prove rejection. Read the complete comment and compare its ID and body digest before reporting remote state. Never repeat an uncertain create in the same invocation. If feedback changes before the report write, reject the proposal. If it changes after the report write, retain saved decisions and stop checkpoint promotion. A subsequent review handles the new feedback.

A stale or unavailable postcheck cannot authorize checkpoint advancement. It may require an annotation that changes only freshness metadata. Before annotating, require the exact last confirmed body, canonical comment ID, and active execution. Keep findings, decisions, and checkpoint intact. Confirm the annotation by response or read-back. Never annotate a newer publication.

Allow at most three mutation requests per invocation: report, checkpoint, and annotation. An annotation ends checkpoint promotion. Use complete-list reconciliation for uncertain writes, with at most three reads inside the same publication deadline. All writes and reconciliation consume the first 110 seconds. If an annotation cannot fit, save its intended warning and failure in publication evidence and the job summary. Do not claim it appeared on the PR.

The comment API does not provide an atomic transaction across comment writes and PR changes. The publisher can confirm exact writes and serialize its own writer. It cannot prevent an outside edit between its final read and write. Store the digest of the first report body in the checkpoint, not a self-referential digest of the checkpoint body. Keep checkpoint body digests in publication evidence. If a push occurs after a matching postcheck or second write, annotate stale state when possible and retain the accepted historical checkpoint. The next run validates base, merge base, fingerprint, and ancestry.

Recover a handoff from observed remote state:

| Remote state | Action |
| --- | --- |
| Captured comment is unchanged | Revalidate inputs and start the report write. |
| Exact report body is present | Do not reapply feedback or allocate IDs. Recheck inputs and freshness before checkpoint promotion. |
| Exact checkpoint body is present | Record confirmation and return already published. Do not write again. |
| Response is lost and a complete read cannot finish | Record unconfirmed publication and exit `1`. Retain intended bytes and uncertainty. |
| Comment, feedback, permission, or active attempt differs | Reject the handoff and request a new review. |
| A newer execution is published | Return superseded without overwriting it. |

A new publish invocation has its own command deadline but cannot change the review result, receipts, generation, or IDs. An old Actions attempt cannot publish in a newer attempt. For partial review, the first confirmed write may save valid decisions and usable results with the old checkpoint. For failed or skipped analysis, retain prior findings and last usable report and publish only the existing failure or skip note. Do not apply newly captured commands through failed or skipped analysis. A command-only review can complete when all required inputs and work are valid. Keep report status, write confirmation, freshness, and checkpoint confirmation separate.

If a complete comment listing shows no owned comment, initialize a generation with no checkpoint and review the full range. Show that previous IDs and decisions are unavailable because absence cannot distinguish first use from deletion. For one unambiguous damaged owned comment, preserve its exact body receipt, start a new generation, and require the same receipt before replacing it. Reject unsupported versions, foreign identity, ambiguous markers, and partial listings. Never reconstruct state from arbitrary artifacts. Do not add a public reset command. Old-generation commands are rejected. A complete full review may establish the new generation's first checkpoint in the same attempt after both writes are confirmed. Partial, failed, stale, or uncertain attempts cannot. Replaying a handoff cannot allocate another generation or number.

Keep the whole comment within 40,000 Unicode code points and the existing conservative 60,000-byte limit. Count code points and UTF-8 bytes separately. Reduce visible excerpts first and keep full evidence and history in run artifacts. After a closed finding has been closed for at least 30 days at the frozen attempt start, compact its detailed history. Use UTC and a duration of 30 times 24 hours. Reopening cancels compaction eligibility. Retain each closed finding's minimum identity, root cause, path and symbol, closure reason and source, feedback cursor, current code summary, and duplicate target when needed by another finding.

Check both limits against the exact report, checkpoint, and annotation bodies. If the report exceeds a limit, write nothing. If the report is confirmed but the checkpoint exceeds a limit, keep that report and old checkpoint. If an annotation exceeds a limit, keep the last confirmed comment. Do not truncate state or drop an open or minimum closed record. Record the stage and capacity failure in `publish-result.json`, keep the proposal in run artifacts, explain the failure in the Actions summary, and exit `1`. Do not create a second notice comment. Bound encoded input before decoding.

## Module ownership and trust boundaries

| Owner | Responsibility | Required proof |
| --- | --- | --- |
| `state.ts` | Schemas, transitions, IDs, generation, duplicate graph, due selection, coverage, scope decision, proposal reduction, checkpoint eligibility. It performs no Git or network I/O. | Schema and reducer cases for legal and rejected state, replay, IDs, duplicates, scope, and coverage. |
| `feedback.ts` | Fixed command grammar and authorized feedback events. | Syntax, reason length, identity, cursor, permission, and old-generation cases. |
| `github.ts` | Comment pagination and effective permission reads. | Pagination, identity mismatch, partial reads, permission mapping, and actor ID cases. |
| `context.ts` | Frozen snapshot and full or checkpoint-based Git material. It validates Git observations before passing them to state logic. | Temporary Git repositories for ancestry, force-push, changed base, missing objects, renames, and A-complete/B-partial/C-complete. |
| `review.ts` and `pr-review.ts` | Feedback, work selection, rechecks, discovery, candidate verification, budgets, and proposal orchestration. | Production-path scripted provider journeys and fake-clock scheduling. |
| Result validators and runtime schemas | Current-snapshot citations, one result per request, revisions, material completeness, separate coverage. | Missing, duplicate, stale, forged, invalid, and unsupported result fixtures. |
| `handoff.ts` | Proposal, receipts, feedback digest, execution, fingerprint, coverage, and result digests bound to the active run. | Tampering, wrong PR or attempt, digest mismatch, and replay cases. |
| `comment.ts` | Parse, encode, size-check, and render state. It does not apply transitions. | Canonical encoding, limits, unsupported versions, corruption, ownership, and status rendering. |
| `publish.ts` | All comment writes, preconditions, exact confirmation, freshness, recovery, and checkpoint promotion. | Lost responses, edits, stale snapshots, crash points, retention, and exact read-back. |
| `scripts/workflows.ts` and `.github/workflows/review.yml` | Review job timeout of 15 minutes and publish job timeout of 4 minutes. Keep existing permission and secret placement. | Rendered workflow assertions and GitHub-area verification. |

Only validated boundary inputs can authorize state changes or writes. A cast cannot create a receipt. The model cannot create publication proof. The GitHub API cannot provide atomicity, so the publisher records the exact observation and write result it did confirm.

## Verification design

### Evidence boundary

Use deterministic local checks to prove state transitions, budgets, Git ranges, serialization, and injected failures. Use live workflow calls only for model judgments on the fixture, effective permission access, real comment writes, and confirmed checkpoints. A live exit code, zero new findings, or HTTP success alone is not acceptance evidence.

Do not run a separate paid PR-size, throughput, retry, or repeated-sample matrix. Observe the three work profiles in the seven lifecycle cases. Record durations and token use as raw observations. They do not establish a performance baseline, model accuracy rate, large-PR completion rate, or statistical confidence.

### Deterministic acceptance

Run focused checks at each checkpoint. After all five checkpoints pass, run this candidate suite once and inspect the verification summary, reports, and cleanup records:

```sh
bun install --frozen-lockfile
bun run verify doctor
bun run verify
bun run verify --area github
bun run scripts/check-request-policy-model.ts
git diff --check
```

The default verifier runs type checking, tests, SDK lifecycle, Java checks, and public CLI journeys. The GitHub area separately exercises the composite-equivalent Action path. Run the request-policy model because Segment 3 changes request deadlines and admission. It covers one serial model request. Scheduler tests cover multiple batches.

The deterministic acceptance rows are:

| Invariant | Deterministic proof | Live evidence |
| --- | --- | --- |
| State keeps code and tracking separate; IDs remain stable through replay and recurrence. | Schema and reducer cases for every lifecycle event, ID allocation, and generation. | R1 through R7 state and finding IDs, checked against current code. |
| Feedback applies only for valid commands and effective permissions. | All six commands, malformed and unauthorized input, edits, deletes, conflicts, old generations, duplicate graph, and stale revisions. | R2, R4, and R6 replies, author IDs, permission responses, and resulting state. |
| Scope advances only from a complete matching checkpoint. | Complete A, partial B, then C; same head; changed base or fingerprint; force-push; missing Git object; rename. | R1 through R7 frozen SHAs, selected ranges, fingerprints, and confirmed checkpoints. |
| Budgets stop work without losing coverage or later reservations. | All three profiles; 0, 1, 4, and 5 due IDs; 29/30-second batch admission; 14/15-second send admission; early completion; streamed response timeout; backoff; cleanup. Use a fake clock where useful. | R1, R2, and R3 observe the three profiles. Keep actual timing and work counts. |
| Incomplete work cannot advance the checkpoint. | Valid unknown, missing or duplicate IDs, uncertain match, unstarted batch, interruption, and unpublished candidate. | Any naturally occurring partial result remains a failed acceptance step. Do not induce paid failures to fill a case. |
| Publication confirms exact state and recovers from uncertainty. | Crashes before and after each write, lost create/update response, changed feedback or permission, changed head, unavailable postcheck, replay, and capacity failure. | Read actual comment bytes, report receipt, checkpoint receipt, comment ID, PR snapshot, and Actions result after each live case. |
| State rebuild and retention preserve minimum records. | First use, damaged owned state, unsupported schema, foreign identity, partial read, 30-day compaction, and both size limits. | R1 verifies first initialization. Use deterministic cases for all damaged and oversized states. |
| Trust boundaries reject untrusted inputs. | Wrong PR/run/attempt, bad digest, forged receipt, comment injection, symlink, secret sentinel, and workflow permission contracts. | Confirm the real workflow token reads permissions; inspect job permissions and secret separation in the pinned workflow. |

The default verifier and GitHub area are the product-level evidence. Pure unit tests alone do not complete a checkpoint. Use temporary Git repositories, the installed SDK with a scripted provider, injected GitHub adapters, fake clocks, and real child processes at the owning boundary. Do not add production fault flags.

### Seven live lifecycle cases

Use one private Java fixture with two independent root causes, A and B. Give each root cause its own failing assertion and human code explanation. Keep those labels and assertions out of model material. Include a normal path and inspect every unexpected candidate. Do not assume the fixture already contains these cases; build and verify it before the live batch.

Use one PR and change it only as the table specifies. The sequence is a dependency chain. Run each next case only after the previous case has the expected state and its evidence has been saved. A reply does not trigger a run, so R4's reply and push produce one workflow call. Do not make unrelated PR edits during the batch.

| Case | Fixture action and work profile | Required result |
| --- | --- | --- |
| R1, H1 | Open a PR with A and run automatic review. New discovery only. | Discover and independently verify A. Save its full finding ID. Confirm the report and first complete checkpoint. |
| R2, H1 | Reply `defer` for A without changing code, then run review manually. Old findings only. | A remains open and due. Current evidence says `persists`. Keep the finding ID and canonical comment ID. |
| R3, H2 | Move or rename A's file while its root cause remains, then push. Old findings and new discovery. | A remains `persists`, its citation follows the current path, and its ID does not change. |
| R4, H3 | Reply `accept-risk` for A, add B in the same service file, then push. New discovery only after feedback. | Close tracking for A while retaining its last `persists` assessment. Keep A out of due work. Independently discover and verify B under a new ID. |
| R5, H4 | Fix B while A's code remains unchanged, then push. Old findings and new discovery. | Current evidence marks B `addressed` and closes its original ID. A remains human-closed and is not reopened. |
| R6, H4 | Reply `reopen` for A without changing code, then run review manually. Old findings only. | A returns to open and due with the same ID. Its current recheck says `persists`. B remains closed as `code-fixed`. |
| R7, H5 | Reintroduce B's original root cause, then push. Old findings and new discovery. | Recheck A. Discover and independently verify B's recurrence, reopen its original ID, and leave both findings open. |

`A`, `B`, and `H1` through `H5` are case labels only. Records use full finding IDs and Git SHAs. R7 starts with A due. B enters through discovery and must pass independent verification and matching before the original B ID can reopen.

For every case, retain:

- Candidate identity: Action SHA, reusable workflow SHA, caller digest, dependency-lock digest, and review fingerprint.
- Run ID and attempt, case ID, full base/head/merge-base SHAs, input comment digest, planned due IDs, conclusive IDs, and unknown IDs.
- Logical model requests, transport attempts, token use, timing, cleanup, outcome, and any unavailable measurement. Use `null` with a reason when a value cannot be read. Do not estimate it.
- Current code path, line, trigger, and root-cause adjudication for every reported finding. R4 distinguishes A from B. R7 proves B is the same root cause as before.
- Actual comment ID and complete body, report and checkpoint digests, workflow result, and all available handoff and publication records.

Store the case list and adjudications as ordinary JSON in a private acceptance directory. Reuse product artifacts and receipts. Do not add a product command, database, or persistent acceptance service. Keep run artifacts, credentials, and private paths out of the repository.

### Batch limits, cost, and stop rules

Plan seven workflow invocations. Count a full review plus publish as one invocation. It may include multiple model requests, retries, tool calls, and GitHub operations. Count failures, partial results, cancellations, and uncertain outcomes. The batch limit is eight total invocations, with at most one replacement for a diagnosed infrastructure failure.

Before the first invocation, record the candidate identity, ordered cases, maximum attempts, and spending limit. Use a provider hard limit when available and retain evidence that it is active. If the provider has no hard spending limit, set a stop-before-next threshold and record that the current request may exceed it. Do not treat request, time, or invocation limits as a currency limit.

Replace a case only after the infrastructure failure is understood, remote state has been read, evidence is saved, the fixture and inputs still match the planned case, and the candidate has not changed. Do not use the replacement for a missed finding, wrong root-cause match, bad citation, `unknown`, timeout, or failed semantic judgment. Those are failed acceptance cases. Do not rerun them to seek a favorable answer.

Stop the dependent chain when a prerequisite is partial, failed, or uncertain. Resolve an uncertain write by reading and checking the exact remote body before any new paid invocation. If a code, prompt, model route, rule, dependency, workflow, caller, or budget changes, freeze the old batch. Record which evidence no longer applies and prepare a new candidate and run scope. At the eighth invocation, stop and report any open acceptance row as incomplete.

The theoretical command-time sum is 84 minutes for seven review-plus-publish invocations and 96 minutes for eight. These are upper bounds from `600 + 120` seconds per invocation, not estimates. Queue time, setup, artifact transfer, and human review are separate.

Observe each of the three work profiles in the live cases and record planned versus completed work, stage durations, model requests, transport attempts, token use, and stop reasons. Do not compute a speedup or completion rate from seven cases. Change a limit only after the acceptance batch, with the specific limiting operation identified and a new candidate version. A separate large-PR performance study is outside Segment 3.

### Reuse after merge

Use immutable Action and workflow references throughout the batch. Pin both workflow jobs to the accepted Action SHA. Pin the fixture caller to the accepted reusable-workflow SHA. Record all three bindings in the candidate identity.

After merge, compare the merged product source, dependencies, prompts, rules, model route, effective budget, workflow permissions, and caller binding with the accepted candidate. A merge SHA change alone does not invalidate evidence when the executed content and references are identical. If relevant content or binding changed, rerun affected local and live evidence. If the affected scope cannot be established, rerun R1 through R7 under a new batch.

Do not require a duplicate full paid run solely because the merge created a new commit. Keep the tested Action SHA and its relationship to the merge when content is identical. Report only the evidence that was actually run.

## Implementation checkpoints

Keep the existing feature branch. Before implementation, record checkout, branch, full base SHA, and working tree. Preserve local changes. Work through these checkpoints in order. Each ends with focused checks, `bun run typecheck`, and `git diff --check` before the next begins. Keep behavior tests at the production boundary that owns each invariant.

### Checkpoint 1: state and publication receipts

Add `src/state.ts` schemas, branded identities, lifecycle reducers, generation and ID allocation, feedback cursors, duplicate links, checkpoint receipts, and proposal contracts. Keep `src/comment.ts` responsible for the encoded envelope and rendering. Replace current comment and handoff contracts with their callers in one unit. Connect initial full-range review, exact report confirmation, and checkpoint publication.

Prove illegal states, foreign ownership, replay, ID stability, first publication, partial retention, exact-byte confirmation, lost response reconciliation, and no writes on rejection. A non-empty due set without valid recheck results stays partial. A complete first review with no due findings may establish its checkpoint.

Executable evidence: `src/state.test.ts`, `src/contracts.test.ts`, `src/comment.test.ts`, `src/pr-contracts.test.ts`, `src/handoff.test.ts`, `src/publish.test.ts`, `src/pr-review.test.ts`, `bun run verify --area github`, typecheck, and diff check.

### Checkpoint 2: scope and snapshot material

Add `ReviewScope` and `reviewFingerprint` to the plan, result, and checkpoint. Freeze the snapshot, select an incremental range only from a complete matching checkpoint, and otherwise use full range with one reason. Keep old-finding rechecks independent of the discovery range.

Use temporary Git repositories to prove complete A, partial B, then C; changed base and merge base; force-push; missing history; changed fingerprint; same head; missing checkpoint; and renames. Failed or stale publication retains the old checkpoint.

Executable evidence: `src/state.test.ts`, `src/context.test.ts`, `src/pr-review.test.ts`, `src/publish.test.ts`, typecheck, and diff check.

### Checkpoint 3: shared budget and old-finding rechecks

Add separate worker input and result schemas for old findings. Require each due ID exactly once. Reject stale revisions. Fill missing or unstarted IDs as `unknown` with `not-run` reasons. Keep prior evidence and block checkpoint advancement.

Replace the 300-second review deadline with the three 600-second profiles. Add the 60-second logical request limit, 90-second batches of at most four items, 30-second batch admission, 15-second send admission, retries, and cleanup reserves. Read one versioned policy in the parent, worker, request policy, and scheduler. Set the review workflow timeout to 15 minutes. Keep the four-minute workflow publish timeout and enforce the separate 120-second publish command limit.

Use fake-clock boundaries, the installed SDK with a scripted provider, and real child-process shutdown tests. Prove full response streams and retries share deadlines, later reservations remain protected, unused time flows forward, and incomplete rechecks block promotion. Update and run the formal request-policy model because this checkpoint changes request admission or deadlines. The model does not prove multi-batch scheduling.

Executable evidence: `src/budget.test.ts`, `src/runtime/request-policy.test.ts`, `src/runtime/worker-process.test.ts`, `src/contracts.test.ts`, `src/discovery.test.ts`, `src/runtime/scripted-provider.test.ts`, `src/review.test.ts`, `src/pr-review.test.ts`, `src/publish.test.ts`, `scripts/workflows.test.ts`, and `bun run scripts/check-request-policy-model.ts`, plus typecheck and diff check.

### Checkpoint 4: feedback and matching

Add `src/feedback.ts`. Read paginated comments and effective permissions. Apply commands before selecting due findings. Keep closed findings out of routine rechecks and deferred or reopened findings in. Require independent verification before matching a code-fixed recurrence. Match candidates against closed records. Keep uncertain matches pending and checkpoint-ineligible.

Prove command syntax, permissions, edits, deletion, conflicts, all lifecycle transitions, duplicate rules, recurrence, and stale revision rejection. Confirm reports show tracking, code assessment, active count, due IDs, and source record separately.

Executable evidence: `src/feedback.test.ts`, `src/github.test.ts`, `src/state.test.ts`, `src/review.test.ts`, `src/pr-review.test.ts`, `src/comment.test.ts`, `src/handoff.test.ts`, and `src/publish.test.ts`, plus typecheck and diff check.

### Checkpoint 5: capacity, rebuild, and end-to-end acceptance

Add deterministic compaction for detailed closed history after 30 days while retaining minimum matching and reopening records. Enforce the whole-comment code-point and byte limits. Connect damaged-state recovery through the public dispatcher and record capacity failures in publication evidence and the job summary.

Use injected crashes around both writes, uncertain create and update responses, comment edits, feedback changes, head changes, repeated handoffs, maximum comment size, damage, deletion, and same-run rebuild promotion. Remove replaced development contracts after callers move to the final design. Extend the existing verification journeys; do not create a separate S3 verification service.

Executable evidence: `src/state.test.ts`, `src/comment.test.ts`, `src/pr-review.test.ts`, `src/publish.test.ts`, `src/cli.test.ts`, `src/action-entry.test.ts`, `scripts/workflows.test.ts`, `bun run verify`, `bun run verify --area github`, request-policy model check, typecheck, and diff check. Then run and record the seven live lifecycle cases and final local suite above. Do not mark live acceptance complete from fixture tests alone.

## Design decisions and limits

Human closure ends routine tracking without claiming a code fix. `accept-risk` persists as `accepted-risk`. `defer` stays open and due. `unknown` never closes tracking. Keep minimum closed records so candidate matching and explicit reopening still work after detail compaction.

Keep report and checkpoint writes separate. A confirmed report can survive a failed checkpoint write without losing the prior coverage boundary. Do not use local mocks as evidence of GitHub atomicity. The API has no documented compare-and-swap guarantee for comment updates.

Do not recheck closed findings on every run. Do not discard all closed records after 30 days. Do not encode author closure as `addressed`. Do not create a second comment for capacity failure. Do not preserve a legacy version 1 path for this unreleased schema.

The seven live cases prove the named lifecycle on one fixed fixture. They do not test model quality for four findings in one batch, multiple real batches, large-PR throughput, or overall accuracy. Local tests prove the four-item batch boundary and multi-batch scheduler behavior. A later performance or model-quality study requires a separate scope and budget.
