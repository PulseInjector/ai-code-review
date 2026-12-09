# Segment 5 release verification

Status: acceptance passed on 2026-12-09. The release tag points to the final
caller and documentation commit, pending integration review.

## Release coordinates

| Component | Immutable commit |
| --- | --- |
| Action A | `632f2b1c8f36ba08f7a3a91ff8e44ebfa5916831` |
| Workflow B, pins A in both jobs | `e8a9953235b9851a69c03f4e659f957b7ceeb60f` |

The generated caller pins B and carries the `# v1.0.0` annotation. The hosted
runs use that exact pair, with the provider identifier omitted from the caller.
The dedicated [Java acceptance PR](https://github.com/PulseInjector/java-review/pull/5)
retains the [canonical report](https://github.com/PulseInjector/java-review/pull/5#issuecomment-7548044494).

## Deterministic evidence

The final runtime and CLI source passed `bun run verify doctor`,
`bun run typecheck`, and `bun run verify`. The complete suite passed 710 tests,
SDK and Java lifecycle checks, CLI and snapshot journeys, and durable-history
checks. After release pin generation, all eight workflow checks passed.

`bun run scripts/check-request-policy-model.ts` passed both serial models and
the concurrent model. All six model mutations produced the required
counterexamples. All four disposable product mutations failed their named
real-hook tests.

## Local live evidence

`bun run smoke:model` passed with settled usage. `bun run smoke:review` passed
the defect case with one finding, the guarded case with no findings, and the
incomplete-material case with explicit partial coverage. A separate live review
with only `--base` passed with one finding, an automatically allocated private
output directory, `report.md`, and committed durable history.

The machine's existing history root had mode `0755`. These checks used a new
private root selected through `REVIEW_HISTORY_DIRECTORY` and preserved the
existing permissions.

## Hosted lifecycle

| Step | Run | Observed result |
| --- | --- | --- |
| PR opened | [48281417484](https://github.com/PulseInjector/java-review/actions/runs/48281417484) | Both jobs passed. Complete review found the null-return defect at fixed head `fade123821ba873aa73cbe8b5e00c681deb353ac`. One canonical comment and a confirmed checkpoint. |
| Preflight failure | [48281849577](https://github.com/PulseInjector/java-review/actions/runs/48281849577) | An invalid `automatic-follow-up-limit` of `21` produced an `input-invalid` annotation. The publish job reported `artifact-missing` in the same canonical comment and retained the previous report, finding, and checkpoint. |
| Configuration recovery | [48282234485](https://github.com/PulseInjector/java-review/actions/runs/48282234485) | Restored the generated caller. `/ai-review run ` with a trailing space produced a complete review in the same comment, retaining the finding ID and confirming the checkpoint. |
| Fix and active recheck | [48282723763](https://github.com/PulseInjector/java-review/actions/runs/48282723763) | Pushed fix head `cfcb6f319ba01bed318862b554d3f96ec6628e59` and posted `/ai-review ` with a trailing space. The same finding became code `addressed`, tracking closed as `code-fixed`; the automatic-follow-up counter reset to zero. Complete coverage and a confirmed checkpoint. |
| Reintroduce fixture defect | [48283303371](https://github.com/PulseInjector/java-review/actions/runs/48283303371) | At head `5f17ef816b70c180a5774d05593bdb8461dd35e4`, the original finding returned to code `persists` and tracking open. Its ID and canonical comment remained unchanged. |
| Finding disposition | [48283981390](https://github.com/PulseInjector/java-review/actions/runs/48283981390) | The verified repository admin's `accept-risk` command closed the open finding as `accepted-risk`. The feedback event has matching actor and permission IDs, and no rejection. |
| Manual dispatch | [48284410347](https://github.com/PulseInjector/java-review/actions/runs/48284410347) | Both jobs passed. The run found no changes to review, skipped model work, retained the accepted-risk state, and published to the same canonical comment ID `7548044494`. No duplicate comment was created. |

The preflight failure was deliberate. Its expected failed jobs establish that
failure publication remains visible when no handoff exists. The triggering
`/ai-review ` command also had a trailing space, proving the widened caller
filter admitted the event.

Recovery and fix review also used trailing spaces. The manual dispatch had no
new changes to review, so it skipped model work and retained the confirmed
checkpoint and finding disposition.

Initial replay evidence confirms `openai-compatible` routing in every phase,
complete tool coverage, attempts within the configured request and analysis
deadlines, and Action A in the handoff manifest. These observations complement
the deterministic pagination and stalled-request tests. The hosted run did not
force pagination, a transport stall, or a retry.
