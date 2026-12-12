# Segment 6 acceptance verification

Status: deterministic, local live, and hosted acceptance passed on 2026-12-12.
The evidence and generated caller await integration review on `feat/segment-6`.
Segment 6 is not yet merged into `main`.

## Immutable coordinates

| Component | Commit |
| --- | --- |
| Product P, used by both Action jobs | `0baa842001493ce0039d7c9637e0799bb7262771` |
| Workflow W, pins P in both jobs | `de2201ddd0b08fe53c57bb22549dc09e4d9a940d` |
| Acceptance caller C, pins W | `1f3484c8d93a2cc5bd9409a148eac78835e64a41` |

The caller on `PulseInjector/java-review` is the verbatim output of
`renderCallerWorkflow(W)`, without a release annotation. The generated
`examples/caller.yml` uses the same bytes. W changes only the reusable workflow;
product source and `action.yml` remain identical to P. Every accepted local run
and hosted H1 reports product source digest
`eb06b2957d2833997c4abb4d8d1287e2c5ca2a845fb9f554e0fcdc09f70f4c40`.

The dedicated, non-fork, non-draft [Java acceptance PR #6](https://github.com/PulseInjector/java-review/pull/6)
retains the [canonical report](https://github.com/PulseInjector/java-review/pull/6#issuecomment-7648764021).
Its base is `191740951d887528cb4cee92f613edf45236ff02`.

## Deterministic evidence on P

All eight final offline gates passed before workflow pin generation.
Live evidence below is separate from these checks.

| Command | Result |
| --- | --- |
| `bun run verify doctor` | Passed. |
| `bun run typecheck` | Passed. |
| `bun run scripts/check-boundaries.ts` | Passed. |
| `bun run smoke:sdk` | Passed without a model request. |
| `bun run scripts/check-request-policy-model.ts` | Models and required sensitivity checks passed. |
| `bun test` | 820 passed, 0 failed. |
| `bun run verify` | All 8 verification groups passed. |
| `git diff --check` | Passed. |

After workflow generation, `bun test scripts/workflows.test.ts` passed all eight
tests. Type checking and whitespace checks passed again. Final documentation and
caller checks also passed doctor, type checking, all eight workflow tests, and
`git diff --check`.

## Local live evidence on P

The local runtime was Bun `1.4.4` with Git `2.39.5 (Apple Git-154)`.
`process.version` reported the separate Node compatibility value `v26.3.0`.
The accepted dataset used a newly allocated canonical `0700` history root outside
the checkout. Existing history permissions and records were preserved.

`bun run smoke:model` passed. Its five categories were uncached input 4, cache
read 0, cache write 2,007, visible output 4, and reasoning output 0, with no
missing-category observations.

| Case | Run ID | Observed result |
| --- | --- | --- |
| Smoke defect | `c1be641a-06ca-4790-a25a-e77ebb58b449` | `complete`, one finding. |
| Smoke guarded | `8160f257-fded-47a1-b9a6-d424ddc360f0` | `complete`, zero findings. |
| Smoke incomplete material | `966b2dd9-7dc9-4dcf-8ba3-3c63d22b3fb6` | `partial`; supporting `OrderSummary.java` exceeds the snapshot limit. |
| Deleted return | `f1192f14-d632-4d78-821b-2783772a1596` | `complete`, one finding at merge-base `src/example/OrderService.java:11`, exact excerpt `      return List.of();`. |
| Excluded generated input | `90e6ce73-16a1-4cea-b3e1-62ada1622537` | `skipped/all-paths-excluded` for `generated/output.js`; `sessions.json` is empty. |

The deletion fixture's base `REVIEW.md` explicitly requests an exact deleted-line
anchor for defects caused by removed code. Earlier attempts found the same
defect with head-side anchors. Two other smoke attempts failed with
`model-format` after transport interruptions. Those attempts remain separate
failed evidence; they are excluded from the accepted five-run dataset.

Two `--plan` calls without `REVIEW_MODEL_*` settings produced byte-identical JSON
with unconfigured model routes. History shard filenames and SHA-256 digests
matched before and after both calls. Plan output SHA-256 was
`f9c148c3fd5cc8a264e00f3ab0508350599bb0291057698ed9f8479d5f76cbb2`.

`history telemetry --since 2026-12-12` read exactly the five run IDs above from
frame-2 journals. It reported three complete runs, one partial run, one skipped
run, zero unfinished runs, and no issues. Shard filenames and SHA-256 digests
matched before and after telemetry. Independent aggregation of the persisted
session records matched each stored run total and the complete telemetry total:

| Usage category | Known subtotal | Missing-category observations |
| --- | ---: | ---: |
| `uncachedInput` | 108 | 20 |
| `cacheRead` | 82,490 | 0 |
| `cacheWrite` | 47,624 | 20 |
| `visibleOutput` | 9,072 | 0 |
| `reasoningOutput` | 5,281 | 0 |

Missing fields remain unavailable even when other sessions provide a known
subtotal. Telemetry reports zero unknown-usage sessions, 31 observed steps, and
37 returned spans covering 490 lines. Eight read records have unavailable spans.
It reports no salvaged sessions or breaker events. Timeout salvage and breaker
injection remain deterministic evidence, rather than live outage claims.

Apple Git uses the validated object-ID newline fallback and records unavailable
base-attribute support. The hosted evidence below proves native modern-Git
execution separately.

## Hosted lifecycle

Both `review` and `publish` succeeded in every row. Each run's
`referenced_workflows` identifies exact W. Both handoff files use
`schemaVersion: 4`, and `run-manifest.json` identifies exact product P.

| Step | GitHub run | Reviewed head | Observed result |
| --- | --- | --- | --- |
| H1, automatic PR opened | [48955101793](https://github.com/PulseInjector/java-review/actions/runs/48955101793) | `5a787e84185bddfc8f75e5cb3d2ebdf8b06befe1` | Complete review with one deleted-line finding; code `persists`, tracking open, checkpoint confirmed. |
| H2, fix and `/ai-review` | [48955564733](https://github.com/PulseInjector/java-review/actions/runs/48955564733) | `ddd93a0d543f1600697b7195295743e55e2cf8b6` | Complete review with zero new issues; the same finding becomes code `addressed`, tracking closed as `code-fixed`. Prior comment recovery is `retained`; checkpoint confirmed. |
| H3, unchanged manual dispatch | [48955879999](https://github.com/PulseInjector/java-review/actions/runs/48955879999) | `ddd93a0d543f1600697b7195295743e55e2cf8b6` | `skipped/no-changes`; tool and model-request records are empty. Closed finding and prior complete checkpoint remain unchanged. |

Setup logs identify Ubuntu `24.04.5 LTS`, runner image `ubuntu-24.04`, and image
version `20261129.29.1` for both jobs in all three runs. The logs link the
[installed software manifest](https://github.com/actions/runner-images/blob/ubuntu24/20261129.29/images/ubuntu/Ubuntu2404-Readme.md),
which lists Git `2.56.1`. This Git version is image-manifest evidence; the product
does not print its `git --version` subprocess output in Actions logs.

H1's base `.gitattributes` declares
`attr-generated/** linguist-generated=true`. Its head adds
`attr-generated/sample.java`. `coverage.json` excludes that path with source
`base-attributes` and the fixed base SHA; `manifest.json` has no
`base-attributes-unavailable` diagnostic. P therefore executes its native
`check-attr --source` and NUL-framed `cat-file -Z` paths on this runner.
Snapshot preparation completes, `result.json` has no stage errors, and
`cleanup.json` records `hostClosed: true` and `forced: false`. Returned
`firstLine` and `lastLine` spans and all five usage categories survive export.

The canonical comment count stays one, with ID `7648764021`. Every captured
comment decodes as CommentState v4 from canonical padded standard base64;
decoding and re-encoding produce identical bytes, with no URL-safe alphabet.
H2 retains the generation and finding ID and exports `previous-comment.json`.
H3 preserves the exact H2 findings and `lastCompleteSnapshot` and creates no
duplicate comment. Its skipped run does not claim a new complete checkpoint.

Full logs, all handoff/replay/publication artifacts, prior caller receipt,
executable assertion results, and SHA-256 indexes are retained outside the
repository. The public record contains no local evidence paths or credentials.

## Acceptance mapping

| Row | Deterministic proof and separate live result |
| --- | --- |
| S6-A1 | Contracts, identity, citations, state, coverage, and policy tests pass. The local deletion and excluded-only cases pass; hosted H1 proves the deleted-line citation and base-authoritative exclusion. |
| S6-A2 | Batch-reader adversarial tests and snapshot/GitHub journeys pass. H1 proves fixed-snapshot transport with native modern-Git framing, base attributes, and successful cleanup on the recorded runner image. |
| S6-A3 | Runtime, metering, salvage, breaker, and formal request-policy checks pass. Separate model/review smoke and frame-2 telemetry retain five categories, missing observations, and returned line spans. |
| S6-A4 | Old-version rejection, frame integrity, transport, and base64 tests pass in the full suite. The five local journals use frame 2; H1 through H3 round-trip CommentState v4 and transport v4. |
| S6-A5 | CLI tests pass. Repeated plans need no model settings and are byte-identical; plan and telemetry preserve shard names and digests. Independent session aggregation matches exactly five live runs. |
| S6-A6 | All eight final offline gates pass on P. Separate local live acceptance and the SHA-pinned hosted lifecycle pass. Integration and evidence review remain pending. |
