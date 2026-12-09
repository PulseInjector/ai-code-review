# Control B development experiment

Monolithic remains the product default while live evaluation is pending.
The rules below are fixed before the first live trial.

## Frozen protocol

The experiment uses `evals/configs/control-b.json`, all 12 development
snapshots, five repeats per case, and three discovery policies. It schedules
180 independent physical reviews. Trial order reverses by repeat. Every arm
uses `deepseek-v4.1-flash` for discovery, verification, and rechecks under the
same provider, endpoint, prompts, tool caps, and `segment-3-budget-v1` deadlines.
The verification-model override is cleared to isolate orchestration.
The fixed development snapshots classify as lite. Differences between the
monolithic and tiered arms therefore measure repeat variation on the same
execution plan. They cannot establish a full-tier specialist benefit without
corresponding evidence from the forced-specialists arm.

The arms are monolithic, forced-specialists, and tiered-specialists. Forced
specialists always run boundary, logic, and contract sessions concurrently.
Tiered specialists use the deterministic scope classifier; lite changes retain
monolithic review. No trial changes prompts, models, truth, or product source.

## Decision rules

Promotion requires at least a 0.01 adjudicated precision gain, no new
high-impact functional miss, no recall or normal-alert regression, and wall-time
and token ratios no greater than 1. Incomplete execution, unknown usage,
pending or conflicting adjudication, or unavailable quality makes the comparison
inconclusive. Keep monolithic unless these rules pass.

Latency includes the complete public review path. Session work sums concurrent
session durations and is reported separately from wall time. Every error,
budget stop, and unfinished slot remains in its frozen denominator. The
controller retains raw repeats, request ledgers, tool reads, stage results,
merge dispositions, and per-model tokens. Missing dated prices mean tokens-only
accounting. No money cost is inferred.

The operator authorizes Codex to perform the maintainer source walkthroughs,
Java oracle checks, and immutable candidate adjudications. Decisions identify
that actor and make no independent-human claim. No acceptance model trials run during this checkpoint.

## Results and retained default

Keep monolithic. Both comparisons return `inconclusive`. One monolithic slot
lost its response stream and retained unknown usage. One forced-specialists
slot lost a role's response stream; another retained an unread tool page.
These observations remain in the schedule. The experiment supplies no complete
cost comparison and does not satisfy the promotion gate.

The tested product revision is
`5d1a116aa99669670b7cf5662397e57ac20eb8af`, with the C6 runtime implemented in
`ce1543e`. Batch `a8d160b3-0819-41ef-806d-d7a97bbd10d8` records a clean tree.
All 180 scheduled reviews reached durable terminal observations. No source,
prompt, model, truth, or rule changed during the experiment. No acceptance
model trial ran.

| Outcome | Monolithic | Forced specialists | Tiered specialists |
| --- | ---: | ---: | ---: |
| Scheduled | 60 | 60 | 60 |
| Complete | 59 | 58 | 60 |
| Partial | 0 | 2 | 0 |
| Budget truncated | 1 | 0 | 0 |
| Failed or unfinished | 0 | 0 | 0 |
| Adjudicated candidate claims | 29 | 74 | 25 |
| Displayed TP roots across runs | 25 | 25 | 25 |
| Displayed FP claims | 2 | 1 | 0 |
| Adjudicated precision | 25/27 | 25/26 | 25/25 |
| Frozen known-defect recall | 20/20 | 20/20 | 20/20 |
| Novel overflow TP occurrences | 5 | 5 | 5 |
| Repeated true-root feedback | 0 | 47 | 0 |
| Explicit undecidable claims | 2 | 0 | 0 |
| Wrong-alert normal runs / frozen normal runs | 2/40, N/A | 1/40, N/A | 0/40 |
| Unknown-usage runs | 1 | 1 | 0 |

Normal-alert ratios for the first two arms are unavailable because their normal
schedules contain incomplete execution. The raw counts do not imply that the
remaining runs are confirmed zero-alert passes. The two undecidable monolithic
claims were rejected by verification and never displayed. They assert that the
new `issuedAtEpochSec = 0` field violates a real issuance-time contract. The
provided caller consumes only `totalCents` and returns a long; neither the
snapshot nor the external oracle establishes timestamp semantics. Frozen truth
is not an exhaustive label for novel claims, so these claims remain undecidable.
They also make monolithic's aggregate false-kill ratio unavailable.

All three displayed false positives concern the correct `dev-branch:fix`
restoration of AND semantics. The model treated the erroneous OR baseline as
normative. Retain these real samples for C8; neither discovery nor verification
prompts were tuned here. Some true candidates contained incorrect supplementary
numeric examples. The maintainer recorded those errors and attributed TP only
to the independently reproducible root and valid trigger.

There were no known-root discovery misses, candidate-cap losses, verification
unknowns, display-dedup losses, or publication-cap losses. Verification rejected
one true duplicate in the forced arm while other candidates preserved that
root, so root-level false kills remain 0/25 for forced and tiered arms. The
frozen recall denominator excludes the confirmed overflow root, which already
has an independent retained Java oracle. Its 15 TP occurrences are observations
of one novel root, not 15 novel defects.

## Time, usage, and interpretation

| Measure | Monolithic | Forced specialists | Tiered specialists |
| --- | ---: | ---: | ---: |
| Wall median, seconds | 31.093 | 34.731 | 31.765 |
| Wall min–max, seconds | 12.840–121.814 | 13.880–99.540 | 10.553–78.312 |
| Session-work median, seconds | 30.141 | 74.359 | 30.791 |
| Session-work min–max, seconds | 11.852–120.828 | 35.595–173.247 | 9.581–77.386 |
| Settled input tokens | 721,590 | 1,730,800 | 696,235 |
| Settled output tokens | 75,578 | 193,001 | 70,690 |
| Money cost | Unavailable | Unavailable | Unavailable |

The first two token totals are subtotals because each arm has one unknown-usage
run. The tiered total is settled, but the dated price table is empty. No money
amount is inferred. Every wall-time distribution includes its incomplete runs;
errors are never removed to improve a latency result.

Forced specialists produced more repeated feedback and more settled session
work without additional known or novel roots in this sample. Its observed
wall median is higher, with substantial overlap in the raw ranges. Five repeats
per case do not establish a general performance effect. The separate unreported
profile took 25.278 seconds wall and about 4.24 seconds worker CPU, with six
provider POSTs. Model response and turn completion dominate that path; local
CPU was not saturated. The profile is excluded from all experiment tables.

All 180 plans classified their snapshot as lite. The tiered arm therefore used
the same monolithic execution as the baseline, with independent model calls.
Its cleaner observed quality cannot establish a tiering benefit. A full-tier
specialist gain remains unproven, and this experiment does not justify changing
the product default.

## Verification and reproducibility

All 128 claims have immutable maintainer judgements, with zero pending or
conflicting adjudications. The original batch scratch directory was deleted.
The public `eval report` command rebuilt the same metrics input digest from
pinned journals:

`2a064c836e3d11108f5e61c71d74153a351abefd819b86d18776d286ec5b6a61`.

An independent reduction verified TP, FP, recall denominators, raw normal-alert
counts, repeated roots, novel roots, false kills, usage, wall and session-work
medians, and terminal counts. It checked the frozen source and prompt digests,
per-model attribution, 512 KiB and 32 KiB read limits, 256-request caps, host
cleanup, and unchanged stage reservations. Epoch conversion can round a stage
boundary by one millisecond. Active-secret scans passed over retained reports
and journals.

Deterministic evidence is separate from those live results. The complete local
verification passed 656 tests, type checking, SDK and Java lifecycle, CLI and
snapshot journeys, and history checks. Runtime, orchestration, evaluation, and
GitHub verification areas passed. The request-policy check passed both serial
configurations, the bounded interleaved-session model, six expected model
counterexamples, and four expected real-hook failures. The concurrent model
covers two sessions with an abstract four-entry ledger; installed runtime tests
exercise three sessions and the production request and byte limits.
