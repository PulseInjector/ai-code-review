# Segment 4 C7: Active PR review and bounded automatic follow-ups

Deterministic checks and hosted acceptance cover the C7 implementation.
The maintainer-operated trial uses a dedicated Java fixture PR. It makes no
independent-human onboarding claim.

## Frozen implementation

- Action: `12597efe2ac328ed4469e8acecff8e0fea716d7f`.
- Reusable workflow: `9397ac5b96da6414a01055948782dd6a7da4a227`.
- Fixture PR: [PulseInjector/java-review#4](https://github.com/PulseInjector/java-review/pull/4).
- Discovery and verification both use `deepseek-v4.1-flash` for this trigger test.
- The trial sets `automatic-follow-up-limit: '0'` to exhaust the allowance after
  the initial automatic run. The product default is `2`; deterministic tables
  also check limits `0`, `2`, and `20`.

## Hosted evidence

| Action | Run | Observed result |
| --- | --- | --- |
| Open a defect PR under Mode 1 | [48040159679](https://github.com/PulseInjector/java-review/actions/runs/48040159679) | Complete report, one real null-dereference finding, v3 comment state, counter 1. |
| Push under Mode 1, then comment `/ai-review` | [48040678039](https://github.com/PulseInjector/java-review/actions/runs/48040678039) | The push starts no automatic run. The comment starts a complete recheck, retaining the finding and comment IDs and counter 1. |
| Enable `synchronize` and push at exhausted allowance | [48041672276](https://github.com/PulseInjector/java-review/actions/runs/48041672276) | Admission pauses before capture, the publisher is skipped, no artifacts exist, and the previous comment digest and update time stay identical. |
| Dispatch manually while paused | [48042194691](https://github.com/PulseInjector/java-review/actions/runs/48042194691) | Complete review bypasses the allowance. The original issue persists under its original ID, and the counter remains 1. |
| Push the code fix while still paused | [48042840628](https://github.com/PulseInjector/java-review/actions/runs/48042840628) | The push pauses again with zero artifacts, a skipped publisher, and unchanged comment bytes and update time. |
| Comment `/ai-review run` after the fix | [48043352748](https://github.com/PulseInjector/java-review/actions/runs/48043352748) | Complete review closes the original finding as code-fixed, confirms the new checkpoint, preserves the comment ID, and resets the counter to 0. |

The canonical comment is `7514065836`. The finding is
`Gadf607646103953072be1338951e2498dcdf752c2729bcd25e6f36b6b6ee46de-1`.

## Deterministic proof

`bun run verify` passes all eight checks, including 693 main-suite tests and
the separate history fault checks. After the final admission-clock adjustment,
`bun run verify --area runtime --area github` passes SDK, runtime, and GitHub
journeys. The elapsed-budget boundary test also passes separately.

The GitHub journeys prove exact single-line trigger grammar, effective permission
identity matching, non-PR and bot rejection, disposition exemptions, unsupported
schema rejection, allowance boundaries, same-run retry idempotency, and counter
reset. Paused admission tests permit only GET comment reads and prohibit review
command execution. Mode 1 retains one concurrency owner after the caller filter.

`bun run scripts/check-request-policy-model.ts` passes both serial models and
the concurrent model. All six model mutations and four real-hook mutations fail
in their expected ways. Admission consumes the original 600-second review budget
and 60-second preparation reservation across the Action and review child.

The independent local evidence reducer passes all transition checks. It scans
172 retained evidence files without finding an active model or GitHub secret.
Both zero-write pauses preserve the exact comment digest and update timestamp.

## Current contracts and limits

CommentState is v3. The trigger-union change advances review-result to v3 and
run-manifest to v4. Unsupported development versions fail closed. No decoder,
converter, or compatibility shim is added. Historical reports retain their
original commits.

The comment shows its nonzero counter and active recovery commands. It explains
the caller-configured allowance without persisting a second copy of that limit.
Skipped runs retain the counter. A complete report with no open findings resets
it, including when an active command produced that report.

Token totals in this C7 trial use the inherited accounting. They do not establish
a model-cost comparison. C8 corrects cached-input and reasoning-output accounting
before freezing any comparison batches.
