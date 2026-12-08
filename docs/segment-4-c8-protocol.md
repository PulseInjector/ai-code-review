# Segment 4 C8 evaluation protocol

This protocol is fixed before C8 live evaluation. It keeps monolithic discovery
and the Segment 3 deadlines, read limits, request policy, and publish cap.
Current token accounting includes cache reads and writes in input and reasoning
in output. Earlier development totals are not recomputed or used as C8 baselines.
Prices remain unavailable. Token counts are not a claim that one model is cheaper
in money.

## Prompt experiment

The retained `dev-branch:fix` false positive treats the defective OR baseline as
proof of intended eligibility. The external Java oracle requires the restored
AND. Discovery and independent verification both made this mistake in prior
Control A and Control B trials.

Use `evals/configs/c8-prompt.json` on the three `dev-branch` snapshots, five
repeats each, before and after one verification-prompt change. Keep discovery,
source, model routes, fixtures, truth, budget, and rules fixed. Both phases use
`deepseek-v4.1-flash`. The only treatment changes verification's burden of proof
for a contract violation. It cannot introduce controller labels or fixture-specific
business rules into model input.

Adjudicate every observed claim as the operator-authorized agent maintainer.
Keep unknown and failed outcomes in their frozen slots. A precision gain below
0.01, any new high-impact miss, incomplete execution or usage, or a wall/token
ratio above 1 blocks promotion under the frozen rules. Reverting the prompt is
an accepted outcome. This targeted experiment supports a conclusion about these
three snapshots, not general review quality. The two prompt revisions execute
in separate frozen batches; wall differences have temporal/provider drift as a
limit and do not establish a general speedup.

## Model comparison

After the prompt decision, freeze the chosen prompt and run the complete
12-snapshot development set with `evals/configs/c8-models.json`. Each route has
five repeats per snapshot, for 180 physical reviews:

| Route | Discovery | Verification and rechecks |
| --- | --- | --- |
| primary | deepseek-v4.1-flash | deepseek-v4.1-flash |
| candidate | claude-haiku-5-5 | claude-haiku-5-5 |
| tiered | deepseek-v4.1-flash | claude-haiku-5-5 |

Use the existing evaluation controller and real review pipeline. A local test
controller admits one observation at a time and rotates route order by repeat.
The coordination gate runs before the evaluation observation timer and before
`runReview` constructs its budget. It changes no review options or results.
Freeze all three journals before releasing the first model request. Preserve the
actual admission order and every raw observation. No extra model pipeline or
production scheduling API is introduced.

Record machine load and cores. Profile each route outside the comparison to
separate worker CPU from elapsed waits and confirm actual model requests, fixed
source reads, settled usage, and host cleanup. Report median and range across
repeats. Failures, truncation, and pending claims remain visible. Do not select
a route from latency alone or from a difference smaller than observed variation.

Apply the current comparison rules: no new high-impact miss, no recall,
precision, or normal-alert regression, complete execution and usage, and wall
and token ratios at most 1. A strict quality gain qualifies. With tied quality,
a strict resource reduction can qualify under the zero precision-gain threshold.
If comparisons are inconclusive or challengers fail, retain primary. If both
challengers qualify without a decisive advantage, prefer tiered routing because
it changes only verification from the existing primary route. Record each case
that moved and the exact kept route; do not infer price from model names.

## Independent acceptance and durable reconstruction

After selection, run all 12 acceptance snapshots with
`evals/configs/release-candidate.json`, three repeats each. The current config
requires at least three repeats, so this is 36 observations. No acceptance model
run occurs during prompt or model selection. The controller must persist
`acceptance-observed` before opening its labels.

The release recommendation requires terminal observations, no known high-impact
miss, no pending or conflicting adjudication, settled usage, and the deterministic
state/publishing regression. Report every false positive and undecidable claim
separately. Any high-impact miss or unresolved execution makes the recommendation
fail or remain inconclusive. If acceptance prompts another treatment, mark this
set observed and require a new retained scenario for formal confirmation.

Recompute reports and comparisons from the pinned journals after deleting only
this task's batch scratch directories. An independent reducer checks counts,
root deduplication, usage, stage deadlines, read/request caps, and secret absence.
Keep raw records and failed samples. No historical conversion or relabeling is
permitted.
