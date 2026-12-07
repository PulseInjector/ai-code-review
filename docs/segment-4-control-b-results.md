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
