# Segment 3: incremental review and finding follow-up

This document defines the Segment 3 product contract, implementation order, and
acceptance. All five checkpoints are implemented on `feat/segment-3`.
Checkpoint 5 adds capacity limits and damaged-state recovery. Its deterministic
checks and both live layers passed on 2026-12-05 against the
[accepted candidate](#accepted-candidate). Integration review and merge remain.

Segment 3 adds stable finding identities, code rechecks, author feedback, incremental
discovery, and confirmed checkpoint publication to the existing CI-native PR review
flow. It keeps the current review and publish commands. Consistent with the
foundational architecture in [PLAN.md](../PLAN.md#foundational-architecture), it
adds no backend, database, automatic fixes, generated target tests, fork support,
or merge gate. Durable local review and evaluation history belongs in Segment 4's
append-only JSONL store rather than PR comments or short-lived Actions artifacts.

## Baseline

The inspected baseline is commit `8f93677eef3c2b2d8d913c28232792457b147114` on
`feat/segment-3`. This commit identifies the inspected source. It does not authorize
resetting the checkout to that commit.

The product reviews one frozen PR snapshot and publishes one canonical comment. The
comment stores a version 1 report summary and the last publication result. Finding
ordinals are local to one report. The product has no cross-run finding identity, recheck
queue, or feedback state machine. The reviewer discovers from the merge base on each
run.

The publisher validates a review handoff and checks PR freshness after a write. The
workflow serializes its own writes for a repository and PR. GitHub comment updates do
not provide compare-and-swap. A read followed by a write cannot prevent an outside actor
from changing the comment between those requests.

The current review limit is 300 seconds. Segment 3 uses a 600-second review policy and a
separate 120-second publish limit. These are fixed design inputs for this segment.
Acceptance will prove that the product enforces them and records their effects.

## Target behavior

### Model network configuration

The baseline isolated worker discards the parent process's proxy settings.
This can send model requests over a failing direct route even when the operator
has configured a working proxy. The worker now inherits only `HTTP_PROXY`,
`HTTPS_PROXY`, `ALL_PROXY`, and `NO_PROXY`, including lowercase forms, in addition
to its existing controlled environment. Bun retains ownership of proxy selection
and bypass semantics. Proxy values are not serialized into worker inputs or run
configuration. Home, configuration paths, and unrelated environment variables
remain isolated; target repository contents cannot choose the proxy.

`buildWorkerEnvironment` owns this allowlist. A real child-process test requests
an otherwise unresolvable model host through a loopback HTTP proxy and completes
discovery; an environment-contract test proves that unrelated configuration and
credentials do not propagate. Request admission, retries, deadlines, model
identity, and publication behavior remain unchanged. A live batch interrupted
by the direct-route failure stays failed; the repaired product starts a new
candidate and reruns both required acceptance layers.

The SDK shares its HTTP transport between model requests and dependency
downloads. Only model requests carry the request-policy deadline header and
receive the no-redirect rule. Other SDK requests retain standard fetch behavior.
This allows the SDK's checksum-verified search binary download to follow its
release redirect. Local HTTP tests prove both redirect paths, and an installed
SDK probe proves that `glob` and `grep` return file results. Model POST redirect
tests and the request-policy model must still pass. A stalled live request is
not replaced as an infrastructure failure; its batch remains failed.

Discovery instructions distinguish the selected patch range from the supporting
merge-base tree. Each `changes[].patch` compares its `sourceSha` with the current
head. In an incremental review, the merge-base tree can be older than that source.
Discovery follows the current patches and their affected callers, rather than
treating every merge-base difference as a new change. A patch with no supported
new or newly exposed defect produces an empty candidate array. Older defects
remain subject to the separate due-finding recheck and retained-finding match
rules. Prompt changes require a new candidate and both live acceptance layers.

### Finding state

Store code assessment and tracking as separate facts. `code.kind` is `persists`,
`addressed`, or `unknown`. `tracking.state` is `open` or `closed`. A human can close
tracking while code remains `persists` or `unknown`.

An `addressed` assessment means current code evidence shows that the original root cause
is gone. A missing candidate, moved line, deleted path, closed review thread, or
unreviewed file does not prove `addressed`.

An open finding may have a deferred feedback source. Deferred findings remain due.
Closed findings leave routine rechecks but retain their identity and minimum record in
the current generation.

Use a strict schema with `schemaVersion: 2`. Segment 3 is unreleased. Do not migrate
development version 1 comments or preserve a legacy read path. Reject unsupported
versions, foreign repository or PR identity, and ambiguous ownership before any write.
Rebuild only damaged state that belongs to the current PR, using the procedure below.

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

Keep the Git `Snapshot` separate from the complete checkpoint record. The snapshot
contains base, head, and merge-base SHAs. A finding stores its full ID, root-cause
summary, path and symbol, first-found head, tracking revision, feedback cursor, tracking
state, code assessment, and minimum evidence.

Closed findings have `closedAt` and one reason: `code-fixed`, `false-positive`,
`expected`, `accepted-risk`, or `duplicate`. Manual closures retain their source.
Duplicate closures also retain the target ID. Enforce these rules:

- A `code-fixed` closure has an `addressed` assessment and evidence from the closing
  snapshot.
- A manual closure stores its reason, source comment ID, `updatedAt`, body digest, actor
  ID and login, effective permission, application time, command, and reason text. It does
  not change `code`.
- A duplicate target is a different existing finding in the same generation and is open
  when the link is created. Reject cycles. Existing incoming links remain valid if the
  target later closes or becomes a duplicate.
- When a candidate matches a duplicate record, follow its links to the primary finding
  and apply the primary finding's closure rule.
- Reopening a duplicate clears its outgoing link. Reopening a primary does not reopen
  its duplicates.
- A recheck result carries the tracking revision used to plan it. Reject the result if
  accepted feedback changed that revision.
- An open finding with a defer source remains due. Reopening clears the defer source.
- `unknown` records the attempted snapshot and reason while retaining the last
  conclusive evidence and its original snapshot. Keep model uncertainty distinct from
  `not-run` reasons.

Derive runtime types from strict schemas. Parse GitHub responses, comments, handoffs,
artifacts, and model output at their boundaries. Use distinct branded types for
repository IDs and names, comment IDs, finding IDs, and generation IDs. Model output
cannot create IDs, tracking transitions, feedback sources, checkpoints, or publication
receipts.

Derive a generation ID from SHA-256 over canonical JSON containing PR identity, the
input comment receipt, and execution identity. Actions identity includes run ID and
attempt. Local proposals use the captured local execution identity. Allocate IDs only
when the reducer accepts verified new findings. Use `G<64 lowercase hexadecimal
characters>-<positive decimal number>`. Allocate numbers by path byte order, first cited
line, then candidate digest. Never reuse a number. Persist the counter with the report
write. Replaying a handoff must produce the same IDs. A new attempt reuses valid state;
it creates a generation only when no usable state exists.

Validate unique IDs, generation equality, safe positive counters, and a next number
greater than every allocated number. Show shortened IDs only for display. Commands and
copied references use the full ID.

### Lifecycle and feedback

Apply validated feedback before freezing the due list. The state reducer owns every
tracking transition.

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
| Verified recurrence of a `code-fixed` root cause | Open with the original ID | Save current independently verified evidence. |
| Candidate matches a human-closed finding | Remains closed | Keep the saved decision and suppress another alert. |
| Candidate match is uncertain | No state change | Keep it pending and block checkpoint advancement. |

Apply one feedback command per ordinary PR comment. The comment body must contain only
the command after surrounding whitespace is trimmed. Reject quoted commands, code
fences, extra prose, multiple commands, and line breaks in a reason.

```text
/ai-review <FINDING_ID> false-positive <reason>
/ai-review <FINDING_ID> expected <reason>
/ai-review <FINDING_ID> accept-risk <reason>
/ai-review <FINDING_ID> defer <reason>
/ai-review <FINDING_ID> reopen <reason>
/ai-review <FINDING_ID> duplicate-of <TARGET_ID> <reason>
```

Every command needs a non-empty reason of at most 240 Unicode code points, including a
no-op. Reject longer reasons without truncation. Reject `defer` on a closed finding and
changes to a closed reason or duplicate target. Require `reopen` first. Repeating the
same closure is a no-op that advances only the feedback cursor. Reopening an
already-open deferred finding clears deferral and advances its tracking revision.
Reopening an open finding without deferral is a no-op. Each actual tracking change
increments `trackingRevision` exactly once. Code assessment changes do not.

Apply feedback only when the comment belongs to the current PR, has a valid user ID,
parses exactly, names a finding in the current generation, and the actor has effective
`write` or `admin` permission. Check the returned GitHub user ID. Do not infer
permission from login or `author_association`. A permission read failure never grants
access. Sort feedback events by `updatedAt`, numeric comment ID, then body digest. Bind
each accepted event to `(commentId, updatedAt, bodyDigest)` and ignore versions at or
before the saved cursor. If one comment ID and update time have different body digests,
report a conflict and retain the current decision. Update the cursor only for an accepted
event. Deleting a reply, editing it into invalid text, or losing permission later does
not undo an accepted decision. A newer valid command can change it.

Read effective permissions from
`GET /repos/{owner}/{repo}/collaborators/{username}/permission`.
Treat `maintain` as `write` and `triage` as `read`. Require the response's user ID to
match the comment author.

Read all pages of PR comments. Select the lowest-ID owned product comment as canonical
and report other owned duplicates. A human quote of the marker is not product state.
Capture human comment versions and author IDs in a feedback digest. Exclude product bot
comments so report writes do not change the feedback digest. A partial listing or failed
permission read makes feedback unavailable. Stop before model analysis, preserve the
prior comment, and report the unavailable input. A known unauthorized or malformed
command is a rejection and does not block unrelated completed work.

A feedback reply does not start a review. The next code push or a manual review
processes it. Do not add an `issue_comment` trigger, chat service, database, or local
state mutation command. Draft, closed, and fork PRs keep their existing skipped path and
do not apply feedback.

### Discovery scope and rechecks

Freeze base, head, and merge base SHAs before preparing materials. Compute
`reviewFingerprint` from canonical JSON containing product source hashes, pinned SDK
version, provider ID, normalized credential-free endpoint, model ID, prompt-template
hashes, frozen base rules digest, effective review limits, and versioned budget policy.
Hash templates before adding snapshot data or old findings. Exclude snapshot SHAs, run
IDs, output paths, observations, and credentials. A head change alone does not change
the fingerprint. An API key change does not create a new code baseline.

Use the incremental range from the last complete checkpoint head to the frozen head only
when the checkpoint exists, its base and merge-base SHAs match, its head is an ancestor
of the frozen head, required Git objects are available, and its fingerprint matches.
Otherwise discover from merge base to head. Record the first applicable reason in this
order: `state-rebuilt`, `no-checkpoint`, `config-changed`, `base-changed`,
`merge-base-changed`, `history-missing`, `non-ancestor`. Select `state-rebuilt` when a
rebuild receipt exists and the generation has no complete checkpoint. Record other
causes in diagnostics. If the current base, head, or merge base cannot be resolved, fail
preparation.

A full-range fallback does not change finding IDs. It rechecks all due open findings. An
unchanged head may have an empty discovery range and still need feedback processing or
old-finding rechecks. Skip model work only when both discovery and due rechecks are
empty. A command-only result may publish. Use the skipped outcome only when no required
work or new feedback outcome exists.

An incremental patch starts at the checkpoint SHA. Label evidence with its actual source
SHA. Keep snapshot trees at the merge base and head. Record the selected scope and each
patch source SHA in `manifest.json`. Do not pass the checkpoint SHA as the PR base to
context preparation. Validate new candidates against the selected discovery range.
Validate old recheck evidence against included current-head files, even outside that
diff. Include old root-cause paths and relevant renames as supporting material within
existing snapshot limits. A missing required file is a coverage gap. Do not drop closed
records to fit a prompt and then call a candidate new. Incomplete match input leaves the
match pending and blocks the checkpoint.

Select every finding that is open after feedback as due, including deferred and reopened
findings. Sort touched findings first, where touched means the current path or a
validated rename occurs in the selected discovery diff. Within each group, order
`persists` and `unknown` before historical `addressed`, with equal priority for
`persists` and `unknown`. Then sort by oldest recheck time, no prior recheck first, and
numeric finding number. Freeze this order before model work. Use one independent
verification session per batch of at most four findings or candidates. Every due ID
appears exactly once in final recheck coverage.

The worker carries retained finding records in the independent verification prompt.
A kept candidate includes a `new`, `existing`, or `unknown` root-cause match.
Host code applies the match only after verification. The result's `followUp` record
contains accepted feedback, rechecks, all verified candidates, and the resulting
finding state. Publication recomputes this state from the captured prior state and
validates its current-head citations and feedback permissions before writing.
The verification prompt digest includes the recheck template, so a recheck prompt
change invalidates the same review fingerprint.

The validator accepts only a requested ID, its exact tracking revision, and the frozen
snapshot. Reject duplicate, foreign, or unrequested IDs. Return validation errors
through the current result tool so the same session can correct them within its
deadline. After a session ends, fill missing due IDs as `unknown` with a `not-run`
reason. Keep processed IDs separate from conclusive IDs. Do not synthesize results for
closed findings. New findings and recurrence require validated candidate verification,
not discovery text alone.

Derive discovery and recheck completeness in host code. Complete discovery requires
finished discovery, complete required material, validated decisions for every candidate,
resolved matches, and no verified candidate left unpublished. Persist at most five new
findings in deterministic allocation order. Record extra verified candidates as
unpublished coverage and mark the review partial. Allocate IDs only to selected
findings. Old IDs, recurrences, and suppressed duplicates do not consume the new-finding
cap. Complete rechecks require a conclusive result for every frozen due ID. `persists`
and `addressed` are conclusive. Any `unknown` is incomplete. An empty due list is
complete. Actual comment confirmation is a publication condition, not an analysis flag.

Render the same state categories in `report.md`, the PR comment, and JSON summary. Show
active and closed counts separately. Include deferred findings in the active list. Keep
closed records compact in the comment, with closure source and a full-ID reopen command.
Label a closed finding's code assessment with the snapshot of its last assessment. Show
missing work, rejected feedback, discovery range, prior checkpoint, freshness, and write
confirmation. Zero new findings does not mean all old findings are fixed.

### Budget policy

Freeze one versioned policy at command start. The parent, worker, request policy, and
scheduler derive deadlines from it and record the effective values in run artifacts.

| Work profile | Prepare | Recheck old findings | Discover | Verify new candidates | Finish | Total |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| New discovery only | 60 s | 0 s | 240 s | 270 s | 30 s | 600 s |
| Old findings and new discovery | 60 s | 180 s | 180 s | 150 s | 30 s | 600 s |
| Old findings only | 60 s | 510 s | 0 s | 0 s | 30 s | 600 s |

Use the old-findings-only profile only when a complete checkpoint confirms the same
snapshot and fingerprint. An unchanged head is not sufficient. For mixed work, run
preparation, old rechecks, discovery, and new-candidate verification in that order. Pass
unused time to later work without consuming its later-stage reservation. Use remaining
analysis time only for old batches that have not started. Never restart a failed or
timed-out batch.

Set `analysisEnd` to command start plus 570 seconds. A stage ends at `analysisEnd` minus
the time reserved for later analysis stages. Preparation remains capped at start plus 60
seconds. The finish reserve is outside `analysisEnd` and is not subtracted again. In the
mixed profile, old rechecks end by second 240, discovery by second 420, and new
verification by second 570. If preparation ends at second 20, the old recheck deadline
remains second 240. In the old-findings-only profile, rechecks can use analysis time
after preparation.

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

Keep existing SDK step, tool-byte, and submission limits. Do not reset them to continue
a timed-out batch. Record SDK steps, logical requests, transport attempts, and token use
separately. Mark unsettled usage unknown. Killing a local process does not prove the
provider stopped processing or billing. Record queue time, installation, and artifact
transfer separately from command deadlines.

A new request after tool output has its own request deadline and shares the batch,
stage, and review deadlines. Use the earliest deadline. If a prompt was accepted but its
response is uncertain, reconcile it in the original SDK session. Never resubmit it or
add an outer retry.

### Publication, recovery, and retention

Build an immutable review proposal from the captured comment receipt, complete feedback
digest, fingerprint, frozen snapshot, coverage, execution identity, result digest, draft
findings, and previous checkpoint. The proposal cannot carry a publication receipt or
replace the previous checkpoint. Keep `handoff/review-result.json` and
`handoff/run-manifest.json` as the two handoff files. Revise and validate their schemas
together. Bind proposal digest, receipts, policy, and execution through the manifest.
Keep active-run admission, fixed product identity, package caps, and citation
validation. The publisher validates the proposal and recomputes transitions and rendered
bytes. It does not trust an uploaded `canAdvance` flag or body.

Define these contracts at the owning boundary and derive types from strict schemas:

| Contract | Required contents |
| --- | --- |
| `CommentReceipt` | Absent, or owned comment ID, update time, and exact body digest. Unavailable or rejected ownership cannot authorize a proposal. |
| `FeedbackSnapshot` | Complete human comment digest, parsed events, rejections, and permission observations bound to actor IDs. |
| `WorkPlan` | Frozen snapshot, scope, fingerprint, applied feedback, due IDs and revisions, skipped closed IDs, and budget policy. |
| `ValidatedRecheck` | Requested ID and revision, frozen snapshot, code result, current evidence for a conclusive result, and material coverage. |
| `VerifiedCandidateMatch` | Candidate ID, snapshot, current evidence, and a matched ID and revision, new root cause, or uncertain match with possible IDs and reason. |
| `StateProposal` | Input receipt and prior state, accepted events, validated results, draft state, coverage, fingerprint, execution, and result digest. Only the promotable variant can contain a candidate checkpoint. |
| `ConfirmedReport` | Comment ID and exact report-body digest bound to the proposal, result, execution, snapshot, feedback, and matching PR postcheck. |
| `CheckpointWrite` | Confirmed report, complete coverage, fresh input guard, candidate checkpoint, and exact intended body digest. |
| `CheckpointReceipt` | Confirmed checkpoint body digest and comment ID bound to the same report, execution, result, and snapshot. Only the publisher's response or read-back validator can construct it. |

Extend existing results, coverage, sessions, timing, and usage with due IDs, rechecks,
pending matches, feedback outcomes, scope, fingerprint, and batch records. Add any new
replay record to the replay-export allowlist. Retain the 64 MiB cap and omission record.
An omitted artifact does not itself prove a review coverage gap. Missing material
required for analysis does.

The caller-visible commands remain:

```sh
bun run src/cli.ts review --repository OWNER/REPO --pr 17 --config review.config.json --out /absolute/new-run-directory
bun run src/cli.ts publish --repository OWNER/REPO --pr 17 --package /absolute/handoff --review-job-result success
```

Review freezes the PR and writes results and a handoff. Publish accepts only a validated
handoff from the same active Actions run and attempt. Local PR review cannot publish.
`complete`, `partial`, `skipped`, `stale`, and already-published outcomes may exit `0`.
Invalid input, rejected handoffs, failed reviews, and failed publications exit `1`.
Status, coverage, freshness, and write receipts remain authoritative when interpreting
exit code `0`.

Only the existing serialized Actions publisher writes the canonical comment. The review
job receives the model key. The publish job does not. Do not put secrets in comments,
fingerprints, prompts, handoffs, or evidence. Keep `REVIEW.md` and configuration sourced
from the frozen base. Preserve excluded secret paths, symlink rejection, isolated SDK
home, restricted tools, and credential cleanup. Treat feedback reasons and stored
summaries as untrusted text in prompts and reports.

Publication follows these confirmed states:

1. Read the canonical product comment, every feedback page, required permissions,
   current PR, and active Actions execution. Record exact IDs, update times, body
   digests, and unavailable reads. A failed read does not prove that the record is absent.
2. Build the proposal from validated inputs.
3. Before writing, reread the PR, canonical comment, feedback versions, and required
   permissions. Reject a changed input and leave the current comment unchanged.
4. Write the report and accepted tracking changes while retaining the old checkpoint.
   Confirm the exact comment ID and full body from the response or a complete read-back.
5. Reread the PR. If base or head changed, retain the old checkpoint and record stale
   freshness.
6. Reread the canonical comment, feedback, permissions, and PR. Require the confirmed
   report body and the same execution, snapshot, and inputs.
7. When coverage, freshness, inputs, and capacity allow advancement, write the same
   report with the new checkpoint. Confirm its exact body before recording success.

A fresh read matches on input identity and content. Its observation time does not affect
the match. A fresh permission read matches when actor ID and effective permission match
the captured values. Recheck permission for new events in this attempt. A changed
feedback version requires a new review even when its text does not parse as a command.

A definite checkpoint-write rejection leaves the first report and old checkpoint. The
next review starts from the old checkpoint. A timeout or lost response does not prove
rejection. Read the complete comment and compare its ID and body digest before reporting
remote state. Never repeat an uncertain create in the same invocation. If feedback
changes before the report write, reject the proposal. If it changes after the report
write, retain saved decisions and stop checkpoint promotion. A subsequent review handles
the new feedback.

A stale or unavailable postcheck cannot authorize checkpoint advancement. It may require
an annotation that changes only freshness metadata. Before annotating, require the exact
last confirmed body, canonical comment ID, and active execution. Keep findings,
decisions, and checkpoint intact. Confirm the annotation by response or read-back. Never
annotate a newer publication.

Allow at most three mutation requests per invocation: report, checkpoint, and
annotation. An annotation ends checkpoint promotion. Use complete-list reconciliation
for uncertain writes, with at most three reads inside the same publication deadline. All
writes and reconciliation consume the first 110 seconds. If an annotation cannot fit,
save its intended warning and failure in publication evidence and the job summary. Do
not claim it appeared on the PR.

The comment API does not provide an atomic transaction across comment writes and PR
changes. The publisher can confirm exact writes and serialize its own writer. It cannot
prevent an outside edit between its final read and write. Store the digest of the first
report body in the checkpoint, not a self-referential digest of the checkpoint body.
Keep checkpoint body digests in publication evidence. If a push occurs after a matching
postcheck or second write, annotate stale state when possible and retain the accepted
historical checkpoint. The next run validates base, merge base, fingerprint, and
ancestry.

Recover a handoff from observed remote state:

| Remote state | Action |
| --- | --- |
| Captured comment is unchanged | Revalidate inputs and start the report write. |
| Exact report body is present | Do not reapply feedback or allocate IDs. Recheck inputs and freshness before checkpoint promotion. |
| Exact checkpoint body is present | Record confirmation and return already published. Do not write again. |
| Response is lost and a complete read cannot finish | Record unconfirmed publication and exit `1`. Retain intended bytes and uncertainty. |
| Comment, feedback, permission, or active attempt differs | Reject the handoff and request a new review. |
| A newer execution is published | Return superseded without overwriting it. |

A new publish invocation has its own command deadline but cannot change the review
result, receipts, generation, or IDs. An old Actions attempt cannot publish in a newer
attempt. For partial review, the first confirmed write may save valid decisions and
usable results with the old checkpoint. For failed or skipped analysis, retain prior
findings and last usable report and publish only the existing failure or skip note. Do
not apply newly captured commands through failed or skipped analysis. A command-only
review can complete when all required inputs and work are valid. Keep report status,
write confirmation, freshness, and checkpoint confirmation separate.

If a complete comment listing shows no owned comment, initialize a generation with no
checkpoint and review the full range. Show that previous IDs and decisions are
unavailable because absence cannot distinguish first use from deletion. For one
unambiguous damaged owned comment, preserve its exact body receipt, start a new
generation, and require the same receipt before replacing it. Reject unsupported
versions, foreign identity, ambiguous markers, and partial listings. Never reconstruct
state from arbitrary artifacts. Do not add a public reset command. Old-generation
commands are rejected. A complete full review may establish the new generation's first
checkpoint in the same attempt after both writes are confirmed. Partial, failed, stale,
or uncertain attempts cannot. Replaying a handoff cannot allocate another generation or
number.

Keep the whole comment within 40,000 Unicode code points and the existing conservative
60,000-byte limit. Count code points and UTF-8 bytes separately. Reduce visible excerpts
first and keep full evidence and history in run artifacts. After a finding has been
closed for at least 30 days at the frozen attempt start, compact its detailed
history. Use UTC and a duration of 30 times 24 hours. Reopening cancels compaction
eligibility. Retain each closed finding's minimum identity, root cause, path and symbol,
closure reason and source, feedback cursor, current code summary, and duplicate target
when needed by another finding.

Check both limits against the exact report, checkpoint, and annotation bodies. If the
report exceeds a limit, write nothing. If the report is confirmed but the checkpoint
exceeds a limit, keep that report and old checkpoint. If an annotation exceeds a limit,
keep the last confirmed comment. Do not truncate state or drop an open or minimum closed
record. Record the stage and capacity failure in `publish-result.json`, keep the
proposal in run artifacts, explain the failure in the Actions summary, and exit `1`. Do
not create a second notice comment. Bound encoded input before decoding.

### Checkpoint 5 implementation contracts

Closed evidence has two strict representations: full evidence includes the source
excerpt; compact evidence retains the snapshot, path, side, line range, bounded
assessment summary, and digest of the full original evidence. The reducer compacts
only findings already closed for 30 UTC days at the review attempt start, after
applying feedback and rechecks. It preserves sub-millisecond timestamp ordering,
IDs, allocation counters, matching summaries, feedback cursors, closure sources,
and all duplicate links. Newly conclusive rechecks require full evidence; a compact
record cannot stand in for new current-code proof. The captured previous body and
full current results remain in replay artifacts.

The parser bounds the entire body and encoded payload before decoding. Recovery
accepts a single owned marker with a missing or damaged v2 payload and binds the
new generation to the exact original receipt. Readable unsupported versions,
foreign identities, conflicting markers, duplicate owned damage, oversized input,
and incomplete listings cannot authorize a rebuild. The dispatcher selects full
scope with `state-rebuilt` when that receipt is present. The publisher rereads and
matches it before replacing the same comment. No artifact can replace this check.

Report rendering may reduce visible summaries. Checkpoint and annotation rendering
must preserve the confirmed report and findings byte-for-byte at the data level.
Each exact body is checked against both whole-comment limits and the inherited
state and visible-byte limits. Capacity failures use `comment-capacity`; publication
evidence records the failing write stage, and the Actions summary includes it.
The renderer retains the conservative reservation for a future stale annotation.

The H1–H5 fixture builder is `src/fixtures/java-lifecycle.ts`. Its independent Java
oracle lives in `fixtures/java-lifecycle/` and compiles outside the target checkout.
The existing verifier runs the oracle in the Java area. Private live drivers reuse
the public dispatcher and a stateful GitHub adapter without replacing the model
worker. They remain outside the product repository.

## Module ownership and trust boundaries

| Owner | Responsibility | Acceptance checkpoints |
| --- | --- | --- |
| `state.ts` | Transitions, IDs, generation, duplicate graph, coverage, scope decision, proposal reduction, checkpoint eligibility. It performs no Git or network I/O. | 1 through 5 |
| `finding.ts` and `rechecks.ts` | Shared finding and recheck schemas, due ordering, batch grouping, and current-head result validation. | 3 and 4 |
| `feedback.ts` | Fixed command grammar, complete feedback observations, and authorized events. | 4 |
| `github.ts` | Comment pagination and effective permission reads. | 4 |
| `context.ts` | Frozen snapshot and full or checkpoint-based Git material. It validates Git observations before passing them to state logic. | 2 |
| `review.ts` and `pr-review.ts` | Feedback, work selection, rechecks, discovery, candidate verification, scheduling, and proposal orchestration. | 1 through 5 |
| `budget.ts` and `runtime/*` | Effective policy, request and worker deadlines, retries, accepted-prompt recovery, process termination, and cleanup. | 3 |
| Result validators and runtime schemas | Current-snapshot citations, one result per request, revisions, material completeness, separate coverage. | 1, 3, 4 |
| `handoff.ts` | Proposal, receipts, feedback digest, execution, fingerprint, coverage, and result digests bound to the active run. | 1, 4, 5 |
| `comment.ts` and `finding-report.ts` | Parse, encode, size-check, and render state categories shared with Markdown reports. They do not apply transitions. | 1, 4, 5 |
| `publish.ts` | All comment writes, preconditions, exact confirmation, freshness, recovery, and checkpoint promotion. | 1, 3, 5 |
| `scripts/workflows.ts` and `.github/workflows/review.yml` | Review job timeout of 15 minutes and publish job timeout of 4 minutes. Keep existing permission and secret placement. | 3, 5 |

Only validated boundary inputs can authorize state changes or writes. A cast cannot
create a receipt. The model cannot create publication proof. The GitHub API cannot
provide atomicity, so the publisher records the exact observation and write result it
did confirm.

## Implementation checkpoints

Keep the existing feature branch. Record the checkout, branch, full starting SHA, and
working tree before checkpoint 1. Compare source with `main` and integrate relevant
changes without discarding local work. Establish a passing baseline with
`bun run verify` and `bun run verify --area github` before changing source.

Work through the checkpoints in order. Run existing affected checks before editing.
Make one coherent change and check it before starting another. Stop on a failure.
Each checkpoint requires its focused commands below, `bun run typecheck`, and
`git diff --check` before the next begins. Save the starting and resulting SHAs,
commands, outcomes, and evidence paths with the checkpoint. Keep commits in that same
dependency order.

The commands below apply after the corresponding implementation exists. Add every new
test file to the explicit `package.json` test script so the default verifier runs it.
Use production entry points with temporary Git repositories, the installed SDK and a
scripted provider, injected GitHub adapters, fake clocks, and real child processes.
Reducer tests alone do not complete a checkpoint. Keep fault injection in test adapters.

Local checks prove rules and injected failures. Checkpoint 5 separates live evidence into
two sequential layers: local live-model lifecycle cases (L1 through L7) for full A/B
model judgments, and hosted GitHub Actions integration cases (G1 through G3) for real
workflow triggers, effective permission access, actual comment writes, and confirmed
checkpoints. Keep deterministic, local live-model, and hosted evidence separate. A live
exit code, zero new findings, or HTTP success alone does not prove acceptance. Rerun
affected checks after a change. Reuse results only while their inputs and represented
behavior remain unchanged.

### Checkpoint 1: state and publication receipts

Build the state schemas, branded identities, generation and ID allocation, lifecycle
reducers, feedback cursors, duplicate links, and proposal contracts in `src/state.ts`.
Keep encoding and rendering in `src/comment.ts`. Replace the comment and handoff
contracts together with their callers. Connect initial full-range review to exact report
confirmation and checkpoint publication through the existing review and publish path.

| Acceptance row | Deterministic check and required result | Live evidence in checkpoint 5 |
| --- | --- | --- |
| State has valid identities and separate code and tracking facts. | Exercise legal and rejected schema and reducer transitions, foreign ownership, forged receipts, duplicate links, and counter limits. Manual closure never changes the code assessment. | L1, L2, L4, L5, L6, and L7 confirm their named transitions locally with the real model; G1 and G2 confirm initial and deferred transitions on GitHub. Schema rejection is local only. |
| IDs survive retry and replay. | Drive first publication and repeated handoffs through the PR dispatcher and publisher. The generation, allocated IDs, counter, and canonical comment ID remain stable. | L1 through L7 and G1 through G3 check stable finding and comment IDs. Retry and replay faults are local only. |
| Only complete, confirmed publication advances the checkpoint. | Run complete first discovery with no due findings, partial discovery, and a nonempty due set without recheck results. Only the complete case can advance. Inject crashes around each write, lost responses, changed inputs, and unavailable postchecks. Confirm exact bytes or retain the old checkpoint. | L1 through L7 and G1 through G3 each require confirmed report and checkpoint writes to pass. Partial results and write faults are local only. |
| Untrusted input cannot authorize a write. | Reject the wrong PR, run, or attempt, bad package digests, comment injection, symlinks, and forged receipts at the owning boundary. Check secret sentinels in artifacts and rendered output. Rejection preserves the valid comment. | G1 through G3 record the executing workflow and its job bindings. Tampering and rejection cases are local only. |

Run:

```sh
bun test src/state.test.ts src/contracts.test.ts src/comment.test.ts src/pr-contracts.test.ts src/handoff.test.ts src/publish.test.ts src/pr-review.test.ts
bun run verify --area github
```

The implementation stores the canonical review-result digest separately from the handoff
file digest. The report and checkpoint use the result digest. `lastAttempt.artifactDigest`
binds replay to the exact handoff bytes. This separation avoids a self-reference between
the handoff, its proposal, and its own byte digest.

Retain encoded state, proposal and write receipts, injected API call records, and the
GitHub-area summary. This checkpoint passes when the table's results hold through the
production path and the common checks pass. Nonempty due work remains partial until
checkpoint 3 implements rechecks. Collect hosted publication evidence in checkpoint 5
after the complete lifecycle exists.

### Checkpoint 2: scope and snapshot material

Start from checkpoint 1's verified publication path. Add `ReviewScope` and
`reviewFingerprint` to the work plan, result, and checkpoint. Freeze the snapshot and
select an incremental range only from a complete matching checkpoint. Otherwise select
the full range with the defined reason. Keep old-finding material independent of the
discovery range.

| Acceptance row | Deterministic check and required result | Live evidence in checkpoint 5 |
| --- | --- | --- |
| Partial work does not skip a discovery range. | Use temporary Git repositories and the PR flow for a complete snapshot, a partial snapshot, then a later snapshot. The last run starts at the complete snapshot. Failed or stale publication also retains that boundary. | Local only. |
| Fallback keeps identity and records its cause. | Exercise changed base and merge base, force-push, missing Git objects, changed fingerprint, and a missing checkpoint. Assert the selected range and first applicable reason without changing finding IDs or saved decisions. | Local only. |
| Same-head and renamed paths retain required work. | Exercise same head with and without a complete matching snapshot, an empty discovery range with due findings, renames, and missing supporting material. Manifest source SHAs and current-head citations remain correct. Missing material makes coverage incomplete. | L2, L6, and G2 cover same head with a complete checkpoint. L3 and G3 cover a rename. Missing material and exceptional fallback are local only. |

Run:

```sh
bun test src/state.test.ts src/context.test.ts src/pr-review.test.ts src/publish.test.ts
bun run verify --area snapshot
```

Retain fixture commit SHAs, manifests, selected ranges, fallback reasons, and publication
records. Pass only when every scope case matches its expected range and coverage and
the common checks pass. Checkpoint 5 observes normal incremental advancement in L3, L4,
and G3. Partial snapshots and exceptional fallback conditions remain local-only cases.

### Checkpoint 3: shared budget and old-finding rechecks

Start from the verified scope selector. Add worker input and result schemas for old
findings and schedule the frozen due list. Replace the 300-second review deadline with
the versioned 600-second policy. Derive all parent, worker, request, and scheduler
deadlines from that policy. Set the review workflow timeout to 15 minutes. Keep the
four-minute publish job timeout and enforce its separate 120-second command limit.
Update `ENVIRONMENT.md` in this checkpoint to describe the effective policy.

| Acceptance row | Deterministic check and required result | Live evidence in checkpoint 5 |
| --- | --- | --- |
| Every due ID has one current result or an explicit gap. | Exercise 0, 1, 4, and 5 due IDs, ordering, duplicate and foreign IDs, stale revisions, missing results, valid `unknown`, and unstarted or interrupted batches. Accept only requested IDs, revisions, snapshots, and citations. Record every missing ID as `unknown` with a `not-run` reason and keep prior evidence. | L1 through L7 and G1 through G3 record due and conclusive IDs. Four-item and five-item batches and invalid results are local only. |
| Stage reservations and admission limits hold. | Use a fake clock for all three profiles and early completion. Test batch admission with 29 and 30 seconds remaining and send admission with 14 and 15 seconds remaining. Check the earliest deadline before every send and after backoff. Five IDs require more than one batch. No batch exceeds four items or 90 seconds. | L1, L2, and L3 (and G1, G2, and G3 on GitHub) observe the three profiles. Admission boundaries and multiple batches are local only. |
| A logical request cannot extend its deadline. | Use the installed SDK with a scripted HTTP provider for delayed headers, slow response bodies, stalled streams, backoff, and transient retries. The complete stream and at most two retries share 60 seconds and the earlier batch, stage, and analysis deadlines. Never resend an accepted prompt or restart a failed batch. | L1 through L7 and G1 through G3 record request timing and attempts. Deadline faults and retry boundaries are local only. |
| Budget stops preserve evidence and publication safety. | Drive the PR flow with incomplete rechecks, unfinished discovery, an unverified candidate, and more than five verified new findings. Keep explicit coverage gaps and the old checkpoint. Use real child processes and hung descendants to prove analysis stops at 570 seconds, worker cleanup ends by 590, and the parent retains its final 10 seconds. Shortened equivalent clocks may test these boundaries. | Local only. Any naturally incomplete live result fails its acceptance case. |
| Publish and workflow limits match the policy. | Assert rendered workflow timeouts, the 120-second publish limit, 20-second GitHub request caps, the 110-second operation boundary, and the final evidence reserve. A timeout alone never proves write confirmation. An unavailable postcheck cannot authorize checkpoint advancement. | G1 through G3 retain hosted publication timing and receipts. Exact deadline boundaries are local only. |

Update the formal request-policy model and its code mapping at this checkpoint. Run it
for request admission, retry, and deadline behavior. The model covers one serial model
request. The scheduler and production-path tests prove multiple batches.

Run:

```sh
bun test src/budget.test.ts src/runtime/request-policy.test.ts src/runtime/worker-process.test.ts src/contracts.test.ts src/discovery.test.ts src/runtime/scripted-provider.test.ts src/review.test.ts src/pr-review.test.ts src/publish.test.ts scripts/workflows.test.ts
bun run verify --area runtime
bun run scripts/check-request-policy-model.ts
```

Retain fake-clock traces, SDK request and retry records, model-check output, process
cleanup records, coverage, and publication results. Pass only when all profiles obey
their limits, every due ID is accounted for, incomplete work cannot advance the
checkpoint, and the common checks pass. L1–L3 and G1–G3 later observe the three profiles
without a separate paid budget matrix.

### Checkpoint 4: feedback and matching

Start from checkpoint 3's verified scheduler. Add `src/feedback.ts` and connect complete
comment pagination and effective permission reads. Apply accepted feedback before
freezing due IDs. Connect candidate matching against retained open and closed records.
Require independent verification before a code-fixed recurrence can reopen its ID.

| Acceptance row | Deterministic check and required result | Live evidence in checkpoint 5 |
| --- | --- | --- |
| Only valid, authorized feedback changes tracking. | Exercise all six commands and reasons with 0, 240, and 241 Unicode code points. Test malformed or quoted text, missing pages, actor ID mismatch, permission mapping, unauthorized input, and unavailable permission reads. Unavailable input stops before model analysis. Known rejections leave unrelated valid work available. | L2, L4, and L6 cover defer, accept-risk, and reopen with the real model; G2 confirms real GitHub permissions and actor ID on defer. Other commands and rejections are local only. |
| Repeated and edited feedback has defined effects. | Exercise edits, deletion, duplicate events, timestamp and digest conflicts, no-ops, old generations, and stale revisions. Assert event order and cursor updates. Deleting or invalidating a reply does not undo an accepted decision. Each actual tracking change increments its revision once. | Local only. |
| Due work follows tracking state. | Drive closure, defer, reopen, and code-fix transitions through the PR flow. Human closure leaves code evidence unchanged. Deferred and reopened findings remain due. Closed findings leave routine rechecks. | L2 and G2 confirm deferral; L4 confirms human closure, L5 code-fix closure, and L6 reopening. |
| Matching keeps root-cause identity. | Exercise a moved root cause, an unrelated edit, a distinct root cause in the same file, human-closed matches, verified and unverified recurrence, duplicate chains, cycles, and reopening. Uncertain or incomplete match input remains pending and blocks checkpoint advancement. | L3 and G3 check relocation; L4 checks distinct root causes, L5 suppression, and L7 recurrence. Duplicate and uncertain matches are local only. |
| Reports expose the same state facts. | Compare Markdown, comment, and JSON output for active and closed counts, tracking and code assessment, deferred state, feedback source, due and conclusive IDs, old evidence snapshots, and rejected commands. | L1 through L7 and G1 through G3 retain all three output forms and their expected state. |

Run:

```sh
bun test src/feedback.test.ts src/github.test.ts src/state.test.ts src/review.test.ts src/pr-review.test.ts src/comment.test.ts src/handoff.test.ts src/publish.test.ts
bun run verify --area github
```

Retain paginated API fixtures, actor and permission observations, before and after state,
planned due lists, match decisions, and rendered results. Pass only when these records
prove every table row through the production path and the common checks pass. G2 later
confirms real GitHub feedback permissions. L4 through L7 confirm suppression, code fixes,
reopening, and recurrence on current code with the real model.

### Checkpoint 5: capacity, rebuild, and the complete lifecycle

Start from checkpoint 4's working feedback and matching path. Add deterministic
compaction of detailed closed history after 30 days while retaining minimum matching
and reopening records. Enforce whole-comment code-point and byte limits. Connect
initialization and damaged-state recovery through the public dispatcher. Report capacity
and recovery failures in publication evidence and the Actions summary. Remove replaced
development contracts with their callers. Extend the existing verifier journeys.

#### Local changes and acceptance

| Acceptance row | Deterministic check and required result | Live evidence in checkpoint 5 |
| --- | --- | --- |
| Retention preserves usable minimum records. | Test the 30-day UTC boundary with a frozen clock, reopening, and incoming duplicate links. Compact only eligible details. Minimum identities, sources, matching data, and reopen commands remain usable. | Local only. |
| Every intended body respects both limits. | Test below, at, and above 40,000 code points and 60,000 UTF-8 bytes for report, checkpoint, and annotation bodies. Bound encoded input before decoding. Capacity failure never truncates state, drops minimum records, or creates a second comment. | Local only. |
| Recovery distinguishes absence, damage, and unavailable input. | Drive first use, deletion, damaged owned state, unsupported schema, foreign identity, ambiguous ownership, and partial or failed reads through the dispatcher. Reject unsupported or unsafe input. Rebuild only unambiguous owned damage or confirmed absence. A complete rebuilt run may promote in the same attempt; old-generation commands and replay cannot allocate new IDs. | L1 and G1 cover first initialization. Damage, deletion, and rejected or unavailable state are local only. |
| The final lifecycle survives interrupted publication. | Reuse the checkpoint 1 publisher tests with the final feedback and capacity path. Inject crashes before and after both writes, lost create and update responses, changed comment, feedback or permission, changed head, unavailable postcheck, and repeated handoffs. Confirm exact remote bytes, preserve valid decisions and the old checkpoint when promotion fails, and never overwrite newer work. | Interruption and recovery faults are local only. L1 through L7 and G1 through G3 confirm the normal two-write path. |
| The complete Action path keeps trust boundaries. | Exercise review, handoff, publication, cleanup, replay export, and the composite-equivalent runner. Reject tampering and secret sentinels. Preserve the replay allowlist, 64 MiB cap, omission record, and fixed references. Keep review and publish permissions and credentials separate. | G1 through G3 retain hosted workflow, handoff, and publication evidence. G2 reads real GitHub permissions. Injected attacks are local only. |

Run the affected tests while implementing this checkpoint:

```sh
bun test src/state.test.ts src/comment.test.ts src/pr-review.test.ts src/publish.test.ts src/cli.test.ts src/action-entry.test.ts scripts/workflows.test.ts
```

Before the first live invocation, freeze one candidate and run its full local suite once:

```sh
bun install --frozen-lockfile
bun run verify doctor
bun run verify
bun run verify --area github
git diff --check
```

The default verifier includes type checking, tests, SDK lifecycle, Java checks, and
public CLI journeys. The GitHub area adds the composite-equivalent Action path. Reuse
checkpoint 3's formal result only if the verified code, model, and code mapping are
unchanged. Otherwise update them and rerun
`bun run scripts/check-request-policy-model.ts` before any live invocation. Inspect the
verification summaries, reports, cleanup records, and formal evidence. Retain these
records for the frozen candidate. Proceed to the live cases only when every local row
and the common checks pass.

#### Two-layer live acceptance

Decouple real-model semantic lifecycle verification from hosted GitHub Actions
verification so model or prompt issues are diagnosed locally before running hosted
workflows.

Create or adjust one dedicated Java acceptance fixture (`H1` through `H5`). Root cause A
returns `null` for an empty collection while the caller continues to iterate. Add root
cause B in the same service file. It omits a filter and returns orders that should have
been excluded. Give each root cause its own Java assertion and human code explanation.
Keep truth labels and controller-only assertions out of model material. Include a normal
path and inspect every unexpected candidate. Build and verify the fixture before either
live layer starts.

##### Layer 1: seven local live-model lifecycle cases (L1 through L7)

Run `L1` through `L7` locally against the frozen candidate using the real configured
model, the verified local Git fixture (`H1` through `H5`), and a local stateful GitHub
adapter driving the production review, handoff, and publish pipeline. Each case must
finish complete, match the expected code and tracking state, and confirm both its report
and complete checkpoint before advancing to the next case.

| Case | Fixture action and work profile | Required result |
| --- | --- | --- |
| L1, H1 | Start from H1 with A and run initial review. New discovery only. | Discover and independently verify A. Save its full finding ID. Confirm the report and first complete checkpoint. |
| L2, H1 | Record `defer` for A without changing code, then rerun review. Old findings only. | A remains open and due. Current evidence says `persists`. Keep the finding ID and canonical comment ID. |
| L3, H2 | Advance to H2 (move or rename A's file while its root cause remains). Old findings and new discovery. | A remains `persists`, its citation follows the current path, and its ID does not change. |
| L4, H3 | Record `accept-risk` for A and advance to H3 (add B in the same service file). New discovery only after feedback. | Close tracking for A while retaining its last `persists` assessment. Keep A out of due work. Independently discover and verify B under a new ID. |
| L5, H4 | Advance to H4 (fix B while A's code remains unchanged). Old findings and new discovery. | Current evidence marks B `addressed` and closes its original ID. A remains human-closed and is not reopened. |
| L6, H4 | Record `reopen` for A without changing code, then rerun review. Old findings only. | A returns to open and due with the same ID. Its current recheck says `persists`. B remains closed as `code-fixed`. |
| L7, H5 | Advance to H5 (reintroduce B's original root cause). Old findings and new discovery. | Recheck A. Discover and independently verify B's recurrence, reopen its original ID, and leave both findings open. |

`A`, `B`, and `H1` through `H5` are case labels only. Records use full finding IDs and
Git SHAs. `L7` starts with A due. B enters through discovery and must pass independent
verification and matching before the original B ID can reopen. Proceed to Layer 2 only
after `L1` through `L7` pass on the frozen candidate.

##### Layer 2: three hosted GitHub Actions integration cases (G1 through G3)

Push the same verified fixture (`H1` and `H2`) to one dedicated private GitHub
acceptance repository with immutable pinned workflow and Action SHAs. Before starting
`G1`, verify that the repository's Actions token ceiling, Secrets/Variables, and model
endpoint reachability are configured.

Use one PR and change it only as the table specifies. Each case must finish complete,
match the expected code and tracking state, and confirm both its report and complete
checkpoint. Save that evidence before starting the next case. Do not make unrelated PR
edits during the batch.

| Case | Fixture action and work profile | Required result |
| --- | --- | --- |
| G1, H1 | Open a PR with A and run automatic `pull_request` review. New discovery only. | Prove pinned Action/workflow execution, two-job secret and permission separation, artifact handoff, initial canonical comment creation, and confirmed report + first complete checkpoint with A verified. |
| G2, H1 | Reply `defer` for A without changing code, then run review manually via `workflow_dispatch`. Old findings only. | Prove the real `GITHUB_TOKEN` reads effective permissions with the expected actor ID and complete comment pagination. A remains open and due (`persists`), keeping the same finding ID and canonical comment ID. |
| G3, H2 | Push H2 (move or rename A's file while its root cause remains) for automatic `synchronize` review. Old findings and new discovery. | Prove incremental discovery scope from the confirmed GitHub checkpoint and two-write promotion on an existing comment. A remains `persists`, its citation follows the new path, and both finding ID and canonical comment ID remain continuous. |

##### Hosted execution protocol (human-gated agent workflow)

Run `G1` through `G3` as a human-gated workflow rather than an unsupervised agent loop:

- **Owner preflight (once before `G1`)**: Verify the private acceptance repository's
  Actions permission ceiling (`Read and write`), configured Secrets
  (`REVIEW_MODEL_API_KEY`) and Variables (`REVIEW_MODEL_PROVIDER_ID`,
  `REVIEW_MODEL_BASE_URL`, `REVIEW_MODEL_ID`), provider balance and endpoint
  reachability, and local `gh` authentication with `repo` and `workflow` scopes. Do not
  ask an agent to troubleshoot or work around missing repository settings, secrets, or
  billing.
- **Agent-executed mechanical steps**: Using existing `git` and `gh` CLI tools, the
  agent prepares fixture commits `H1` and `H2`, updates and pushes the immutable SHA
  pins (Action commit, reusable workflow commit, and caller workflow reference), opens
  the PR (`G1`), posts the exact `/ai-review <FINDING_ID> defer <reason>` comment and
  triggers `workflow_dispatch` (`G2`), pushes `H2` (`G3`), downloads each run's
  artifacts, and extracts the canonical comment ID, finding IDs, digests, and timing
  into the private acceptance record.
- **Per-step human gate**: Advance only one case at a time (`G1` -> owner check -> `G2`
  -> owner check -> `G3`). After each hosted run settles, the agent stops and presents
  the observed state and artifact summary for owner approval before starting the next
  case. On any failure, partial outcome, or unplanned trigger, stop immediately instead
  of retrying or editing product code autonomously.
- **Optional private helper script**: A small script kept in the private acceptance
  directory (outside this repository) may wrap the preflight checks and post-run
  artifact download/verification to avoid ad-hoc `gh api` command errors. Do not add a
  product command for this.

For every live case (`L1`–`L7` and `G1`–`G3`), retain:

- Candidate identity: commit SHA, dependency-lock digest, review fingerprint, and (for
  `G1`–`G3`) pinned Action SHA, reusable workflow SHA, and caller digest.
- Case ID, full base, head, and merge-base SHAs, input comment digest, feedback versions
  and effective permissions, selected discovery range, planned due IDs, conclusive IDs,
  and unknown IDs, plus (for `G1`–`G3`) Actions run ID and attempt.
- Logical model requests, transport attempts, token use, timing, cleanup, outcome, and
  any unavailable measurement. Use `null` with a reason when a value cannot be read. Do
  not estimate it.
- Current code path, line, trigger, and root-cause adjudication for every reported
  finding. `L4` distinguishes A from B. `L7` proves B is the same root cause as before.
- Canonical comment ID and complete body, report and checkpoint digests, handoff and
  publication records, and (for `G1`–`G3`) workflow results.

Store the case list and adjudications as ordinary JSON in a private acceptance
directory. Reuse product artifacts and receipts. Do not add a product command, database,
or persistent acceptance service. Keep run artifacts, credentials, and private paths out
of the repository.

#### Batch limits, cost, and stop rules

Track Layer 1 and Layer 2 as separate ordered batches on the same frozen candidate:

- **Layer 1 (`L1`–`L7`)**: Plan 7 local live-model runs. The batch limit is 8 total runs,
  with at most 1 replacement for a diagnosed infrastructure or provider outage.
- **Layer 2 (`G1`–`G3`)**: Plan 3 hosted workflow invocations (counting one review plus
  publish as one invocation). Count failures, partial results, cancellations, uncertain
  outcomes, and unplanned automatic triggers. The batch limit is 4 total hosted
  invocations, with at most 1 replacement for a diagnosed infrastructure failure.

Before starting either live batch, record the candidate identity, ordered cases, maximum
attempts, and spending limit with its amount and currency in the private batch record.
Use a provider hard limit when available and retain evidence that it is active. Without
a hard limit, record the amount and currency at which no new invocation may start.
Obtain and record the owner's explicit acceptance that the current request may exceed
that amount and that spending cannot be hard-capped. Do not start a batch without this
record. Mark actual cost unknown when reliable prices or billing data are unavailable.
Do not treat request, time, or invocation limits as a currency limit.

Replace a case only after the infrastructure failure is understood, state has been read,
evidence is saved, the fixture and inputs still match the planned case, and the
candidate has not changed. Do not use the replacement for a missed finding, wrong
root-cause match, bad citation, `unknown`, timeout, permission-configuration defect, or
failed semantic judgment. Those are failed acceptance cases. Do not rerun them to seek a
favorable answer.

Stop the dependent chain when a prerequisite is partial, failed, or uncertain. Resolve
an uncertain remote write by reading and checking the exact remote body before any new
paid invocation. If a code, prompt, model route, rule, dependency, workflow, caller, or
budget changes, freeze the old batch. Record which evidence no longer applies and
prepare a new candidate and run scope. When a batch reaches its invocation limit, stop
and report any open acceptance row as incomplete.

The theoretical command-time upper bound for Layer 2 is 36 minutes for 3 hosted
review-plus-publish invocations and 48 minutes for 4 (from `600 + 120` seconds per
invocation, not estimates). Queue time, setup, artifact transfer, and human review are
separate.

Observe each of the three work profiles in both Layer 1 (`L1`–`L3`) and Layer 2
(`G1`–`G3`), and record planned versus completed work, stage durations, model requests,
transport attempts, token use, and stop reasons. Do not compute a speedup or completion
rate from these cases. Do not run extra repeated samples to tune the 600-second limit.
Change a limit only after acceptance, with the specific limiting operation identified
and a new candidate and run scope.

#### Reuse after merge

Use immutable Action and workflow references throughout Layer 2 (`G1`–`G3`). Pin both
workflow jobs to the accepted Action SHA. Pin the fixture caller to the accepted
reusable-workflow SHA. Record all three bindings in the candidate identity.

After merge, compare the merged product source, dependencies, prompts, rules, model
route, effective budget, workflow permissions, and caller binding with the accepted
candidate. A merge SHA change alone does not invalidate evidence when the executed
content and references are identical. If relevant content or binding changed, rerun
affected local, Layer 1, and Layer 2 evidence. If the affected scope cannot be
established, rerun `L1` through `L7` and `G1` through `G3` under a new batch.

If only the commit identity changes the review fingerprint, prove the resulting
full-range fallback locally before reusing live evidence. Keep the tested Action SHA
and its content relationship to the merge. Report only the evidence that actually ran.

#### Checkpoint completion

Checkpoint 5 passes only when its local deterministic checks pass, `L1` through `L7`
each have a passing local live-model record for the same frozen candidate, `G1` through
`G3` each have a passing hosted record for that candidate, and the real workflow token
reads effective permissions with the expected actor ID in `G2`. Inspect the pinned
workflow's permission and secret separation. Keep the canonical comment and finding IDs
continuous within each batch. A partial, failed, blocked, or uncertain case leaves this
checkpoint incomplete. Local adapter runs (`L1`–`L7`) cannot substitute for hosted
evidence (`G1`–`G3`).

#### Accepted candidate

Checkpoint 5 passed on 2026-12-05 with these immutable references:

- Source candidate: `8cc0997d49b374c3afc76143acbaaa0c55c72868`.
- Action: `f9b87fdd9809d3b91740916e2a1d3839d56c29bb`.
- Reusable workflow: `f356647220ab611389a18f5fe3657175f0785329`.
- Caller: `examples/caller.yml` at the source candidate, pinned to that workflow.
- Model: provider `opencode`, model `deepseek-v4.1-flash`, endpoint
  `https://opencode.ai/inference/go/openai/v1`.

The candidate passed 535 tests, type checking, SDK and Java smoke checks, CLI
and snapshot journeys, and the separate GitHub composite-equivalent suite.
The request-policy implementation and model were unchanged from the passing
4,842-state formal check. A content comparison records that reuse.

The Java oracle confirmed A, B, and the normal path at all six fixture commits.
All seven local live cases passed. Their report and checkpoint receipts,
finding IDs, due lists, current citations, and cleanup records were checked.
The batch used eight invocations, including one externally interrupted L2.
That interruption produced no publication and used the single replacement.
Earlier failed candidates remain failed and retain their separate evidence.

All three hosted cases passed on one PR and one canonical comment. G1 used
new-only discovery. G2 used old-only rechecks and accepted `defer` after the
real workflow token returned the feedback author's matching user ID and
effective admin permission. G3 used mixed work and moved A's citation while
preserving its ID. Each case confirmed both writes and a complete checkpoint.
The hosted review fingerprint matched the local fingerprint. Runner logs
confirmed the pinned references and separate review and publish permissions.
The model secret was passed only to review. No replacement or unplanned
hosted invocation occurred.

Private evidence retains the complete reports, comment bodies, feedback
versions, artifact digests, requests, usage, and timing. Exact billed cost is
unavailable. The ten cases prove their lifecycle and integration contracts;
they do not establish general model accuracy or performance. Documentation
that records this result does not change the tested runtime or its pins.

## Design decisions and limits

Separate code assessment from tracking so an accepted risk does not become a claim
that the code is fixed. Retain minimum closed records so matching and reopening remain
possible after detailed history is compacted.

Keep report and checkpoint writes separate. A confirmed report can survive a failed
checkpoint write without losing the prior coverage boundary. Do not use local mocks as
evidence of GitHub atomicity. The API has no documented compare-and-swap guarantee for
comment updates.

Closed findings leave routine rechecks to avoid spending budget on a decision that
already ended tracking. Discovery still matches against their retained records. The
unreleased schema has one version 2 read path, which avoids a development-only
migration and its extra states.

Decoupling local live-model lifecycle acceptance (`L1`–`L7`) from hosted GitHub Actions
integration (`G1`–`G3`) preserves full real-model coverage of the A/B lifecycle and real
hosted coverage of GitHub permissions, pinning, triggers, and comment writes, while
avoiding a brittle seven-step serial chain over remote workflow runs. These cases do not
test model quality for four findings in one batch, multiple real batches, large-PR
throughput, or overall accuracy. Local tests prove the four-item batch boundary and
multi-batch scheduler behavior. These cases do not calibrate the fixed time limits. A
performance or model-quality study requires a separate scope and budget.

Segment 3 completes the PR-comment state-machine scope for the first release.
Because a GitHub comment has strict size bounds and no compare-and-swap lock,
later segments do not add further comment-embedded state protocols or slash
commands. Segment 4 adds durable local append-only JSONL history outside target
repositories and focuses on review accuracy, orchestration, and model tuning.
Because `src/state.ts` and the core review pipeline perform no GitHub or storage
I/O, state transitions remain deterministic, testable in memory, and decoupled
from the publication adapter.
