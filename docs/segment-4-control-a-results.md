# Control A development results

Keep the production verified-review default. This development batch provides
no evidence that an eval-only Arm A should enter production. Verification
preserved the known defects but also preserved a repair false positive. The
full-flow arms ran independent discoveries, so their different false-positive
counts do not isolate verification's causal effect.

## Frozen protocol

The tested product is `6f98c40d681cc399e1fcaaec4ed142870c5f169d`. Both batches
record a clean worktree, the same product and prompt digests, provider
`opencode`, model `deepseek-v4.1-flash`, SDK `2.2.7`, and the existing primary
connection. No prompt, model, truth, or product changes occurred during either
batch. The controller used the committed `control-a-paired.json` and
`control-a-full-flow.json` configurations.

Each experiment covered all 12 development snapshots with three repeats per
case. Paired Control A made 36 physical verified runs and produced 72 logical
observations. Full-flow Control A made 72 independent runs, alternating A/B
order by repeat. Every run retained the exact `segment-3-budget-v1` stage
deadlines. Discovery ended at final deadline minus 300 seconds and analysis at
final deadline minus 30 seconds. No unsplit arm exists.

The paired batch ID is `e3f25409-10f4-42fe-90d2-2c16c49883cb`. The full-flow
batch ID is `6b87b127-8528-42ee-ba82-723571bf2778`. Both batches retain their
frozen schedules, observations, provenance, adjudications, and reports in
pinned local evaluation journals. The operator authorized Codex to perform
the maintainer walkthrough and adjudication. Every decision names that actor;
no independent human participation is claimed.

## Quality and stage losses

All 144 observations completed. There were zero execution failures, partial
results, budget truncations, unfinished slots, or unknown usage records. All
64 candidate claims received immutable adjudications. No pending or conflicting
adjudication remained.

| Observation arm | TP | FP | Precision | Frozen known-defect recall | Normal false-alert rate | Novel TP occurrences |
| --- | ---: | ---: | --- | --- | --- | ---: |
| Paired A | 15 | 1 | 15/16 | 12/12 | 1/24 | 3 |
| Paired B | 15 | 1 | 15/16 | 12/12 | 1/24 | 3 |
| Full-flow A | 15 | 1 | 15/16 | 12/12 | 1/24 | 3 |
| Full-flow B | 14 | 2 | 14/16 | 12/12 | 2/24 | 2 |

Novel occurrences are repeated observations of one newly confirmed overflow
root. They are not distinct novel defects. The frozen recall denominator
contains only the four original defect snapshots times three repeats per arm.
The normal false-alert denominator contains the eight originally normal or fix
snapshots times three repeats. A confirmed novel TP does not become a false
alert merely because the frozen catalog did not label it.

| Loss or outcome | Paired A | Paired B | Full-flow A | Full-flow B |
| --- | ---: | ---: | ---: | ---: |
| Known-root discovery miss | 0 | 0 | 0 | 0 |
| True root rejected by verification | N/A | 0 | N/A | 0 |
| Verification unknown | N/A | 0 | N/A | 0 |
| Candidate cap, display dedup, or publication cap loss | 0 | 0 | 0 | 0 |
| Execution or budget loss | 0 | 0 | 0 | 0 |
| Pending adjudication | 0 | 0 | 0 | 0 |

The paired arms had identical candidate digests and physical run IDs for every
case and repeat. Arm A constructed no `keep` decisions. Arm B retained every
candidate in this batch, including the false positive. No false kill or budget
squeeze occurred in this sample. These zero counts do not establish that such
failures cannot occur on larger inputs.

## Retained model and oracle findings

`dev-branch:fix` repairs the defective OR predicate by restoring the required
active-account AND spend-threshold conjunction. Some discoveries treat the
previous defective behavior as the intended business contract and flag the
repair. Independent verification sometimes preserves that mistake. The Java
oracle and maintainer source walkthrough establish FP. Retain these runs as a
real C8 prompt-tuning seed. C4 makes no prompt change.

`dev-computed:fix` removes the known divide-first truncation bug but restores an
`int` multiplication before conversion to the `long` return type. A separate
compiled Java oracle proves `charge(100_000_000, 31, 31)` returns `-38547332`
instead of `100000000`. The divide-first snapshot and the explicitly widened
normal snapshot pass this full-period check. This is a novel confirmed root,
`dev-computed:novel-int-overflow`. It counts in precision without changing the
completed batches' frozen truth or recall denominator. The regression oracle
is retained under `evals/assertions/regressions/proration-overflow/`.

## Time, usage, and limits

| Arm | Wall time, median [min, max] | Settled input tokens | Settled output tokens | Total logical tokens |
| --- | --- | ---: | ---: | ---: |
| Paired A projection | 16.687 s [9.099, 29.338] | 341436 | 27724 | 369160 |
| Paired B | 29.415 s [13.174, 52.648] | 614473 | 44229 | 658702 |
| Full-flow A | 16.172 s [9.060, 40.433] | 307222 | 28180 | 335402 |
| Full-flow B | 26.914 s [16.302, 71.713] | 575416 | 45756 | 621172 |

Each row contains 36 observations across different cases. Per-case repeats and
raw distributions remain in `metrics.json`; these aggregate medians are
descriptive. Paired A time subtracts verification session work from the shared
physical review time and is a logical projection. Full-flow A is independently
measured end to end. Shared paired physical usage is billed once as 658702
tokens, not as the sum of both logical arms. Full-flow physical usage totals
956574 tokens. The price table contains no sourced entries, so money cost is
unavailable.

The same installed production engine and worker performed the timed work.
Session records, tool reads, request ledgers, phase durations, validated
citations, and known token settlements prove that the model work ran. Full-flow
Arm A has discovery sessions only; Arm B has discovery and verification.
All observed wall times are below the 600-second limit and all persisted stage
deadlines match the frozen policy.

Recorded model-session work accounts for most observed wall time. A
mid-batch sample showed load averages 2.13, 1.89, and 1.82 on eight logical CPUs;
the worker used about 24 percent of one CPU in that sample. There was no
isolated provider or transport profile. The protocol preregistered three
repeats, not the five repeats required for a general performance claim. These
numbers therefore justify no general speedup claim, provider ranking, or
product-default change. The independent arm discoveries also introduce model
variation. Further experiments belong to C5 through C8.

## Reproducibility and acceptance boundary

Both original scratch batch directories were deleted after adjudication.
Public `eval report` reconstructed the same metrics and `inputsDigest` from
durable journals. Paired digest:
`1ef75efc79932dc3a0b3258f01271b312a6fb4becf0752f54e78b96940f8e91b`.
Full-flow digest:
`5b1cd9e416c50f4525d50e8863894178cea5cec3f770dd73c8cd2b702e56db55`.
Public `eval compare` and `history` also worked after deletion. A separate
reducer independently recomputed TP, FP, known recall, normal alerts, novel
occurrences, and token totals from observations and judgements and matched
the reports. Active-secret scans found no model key or GitHub credential in
the journals or retained evidence.

Deterministic acceptance includes 584 passing tests, type and import-boundary
checks, SDK and Java smoke checks, CLI, snapshot, history, eval, GitHub, and
runtime journeys, plus both normal request-policy models and all deliberate
model and hook faults. The subsequent novel-overflow regression passes its
expected positive and negative oracle outcomes. A post-batch correction makes
both paired arms share a preparation failure without executing a second run;
its regression proves three physical failures produce six logical failures.
The correction changes no successful live observation. Typecheck and the Java,
eval, and CLI areas pass after both additions. Ubuntu 24.04 ext4 history
checks passed for the tested product in
[run 47796989612](https://github.com/PulseInjector/ai-code-review/actions/runs/47796989612).

No acceptance model batch ran. The independent acceptance set remains unused
for model tuning. C5 routing, C6 specialists, C7 triggers, and C8 prompt/model
selection remain outside this C1-to-C4 implementation pass.
