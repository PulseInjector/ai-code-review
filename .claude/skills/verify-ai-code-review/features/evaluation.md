# Evaluation

Run `bun run verify --area eval` for the deterministic evaluation suite. The area runs boundary checks, the review-engine observation test, the 34-row red-team matrix, the locator tests, the external adapter tests, and the evaluation controller tests. It makes no live model calls. Loopback providers answer scripted requests where a journey needs an HTTP endpoint.

## Schemas and durable journals

A batch commits its schedule, truth digest, product and prompt digests, model identity, dirty-worktree flag, and dated prices before model work. Batch version 4 stores case definitions once and keeps only observation ID, case ID, repeat, arm, and tasks in each schedule slot. Preflight sizes the projected frame with a 4,096-byte envelope reserve before the 4 MiB frame-2 limit.

The current schemas are config 3, batch 4, observation 2, metrics-v4, comparison 1, price table 2, case catalog 2, and truth 2. Earlier and unversioned inputs fail closed. Failed, budget-truncated, and unfinished slots stay in the End-to-End denominator. Per-Protocol metrics use complete attempts only.

`eval report` and `eval compare` read durable batch journals by batch ID. They recompute metrics and render the canonical exports without a surviving fixture, run directory, or model session. Run and replay use one renderer for `batch.json`, `cases.jsonl`, `judgements.jsonl`, `metrics.json`, and `summary.md`, so a rebuilt report is byte-identical.

## Adjudication

`eval pending` lists unadjudicated or conflicting claims with exact observation digests and the current judgement tip IDs. Explicit `undecidable` judgements are listed separately in metrics, not as pending claims. A judgement binds one observation digest and candidate ID. Concurrent unmerged tips produce pending evidence until a merge judgement names every tip. Reapplying the same judgement is idempotent.

## Metrics and comparison

Metrics v4 reports four quality axes, the Claim Ledger, and End-to-End and Per-Protocol results. Thresholds compare exact rational values, so a value exactly at a margin is not rounded. Missing evidence produces typed unavailable values, not zero or a perfect score. A positive-only suite with no clean cases reports `no-clean-cases` for clean quietness.

Comparison is five-stage and veto-first. Stage 0 rejects mismatched suite, truth, evidence class, adapter, matcher, registry, schedule shape, rules, unregistered treatments, arm selection, dirty inputs, physical-usage conflicts, multiple treatment factors, or missing required capabilities. Stage 1 can return `keep-baseline` for a deterministic critical loss or a quietness regression that no possible completion rescues. Later stages apply the frozen margins. Zero changed factors return `reproducibility-check`.

Promotion tiers follow the evidence. A small development suite, previously observed truth, or an external proxy can reach at most a provisional or no tier. Confirmed promotion requires at least 20 new blind families, a common non-null exposure receipt, registered clustered inference, exact primary-endpoint sign flips, and a passing pre-run MDE check.

## Control A and Control B

Paired Control A runs one physical review per case and repeat. Both arms share the candidate digest and physical run ID. Arm A projects the validated discovery candidates through the same deduplication and five-issue cap and constructs no keep decisions. Arm B records the verification decisions. The report charges shared physical usage once and reports each arm's logical usage separately.

Full-flow Control A runs both arms independently and alternates their order on successive repeats. Arm A uses `executeReview` with purpose `eval-discovery-observation`, a discovery-only worker prompt, and the unchanged `segment-3-budget-v1` discovery deadline. It writes `observation.json`, not `result.json` or `report.md`, and the review-result handoff schema rejects it. The worker input rejects an `arm-a-unsplit` purpose and a second, `verify` prompt.

The empty-candidate loopback journey records only the discover stage for every observation, in both paired and full-flow mode. No verification tool is offered, so the journey does not prove a verification session for either arm. With empty discovery there are no candidates to verify. When a scripted run returns a candidate, Arm A displays it without a keep decision and Arm B records the `reject` verification.

Control B freezes monolithic, forced-specialist, and tiered-specialist arms under identical routes and budgets. The journey schedules three repeats per arm, keeps nine separate physical run IDs, checks each arm's configuration and discovery shape, scans requests for controller-only labels, and reconstructs the same report after deleting the batch output.

## Blind follow-ups

Standard evaluation and Control B run each blind follow-up as a separate recheck engine call with one prior finding, the defect-to-persist or defect-to-fix range, no discovery, and the old-only deadline profile. Ordinary discovery and verification receive zero retained findings and the new-only profile. Prior cards are byte-identical when controller labels change, and a prior's snapshot head never equals the target head, so snapshot equality cannot stand in for a real recheck.

The scripted follow-up journey records `persists`, `addressed`, `unknown-model`, and `unknown-not-run` outcomes, and it supplies an invalid current-source citation on one run. The invalid citation cannot become a keep.

## External adapters and replay

`eval import` accepts schema version 2 descriptors for `swr-bench` and `aacr-bench-v2`. An official descriptor needs `kind: "official"`, the complete pinned upstream dataset and license, explicit `selectedCaseIds`, and reviewed source pairs. The compiled evaluator pins the dataset bytes and source receipts. A subset dataset or caller checksum cannot establish official provenance. Synthetic fixtures use `kind: "local-unverified"` and the `external-local:*` suite namespace.

External imports make no model calls. External evaluation uses `evals/configs/external-proxy.json`, which declares `requiredCapabilities: ["discovery"]`, and it produces `automated-locator-proxy` evidence. Proxy capture, grounded validity, and locator agreement measure agreement with annotated locations, not semantic quality. A local-unverified fixture fails comparison Stage 0 with `local-unverified-fixture`; the verdict is `not-comparable` and the promotion tier is `none`. A comparison cannot mix proxy evidence with human-adjudicated evidence, proxy evidence cannot reach confirmed promotion, and a pilot makes no leaderboard-equivalence claim.

Locator matching keeps strict overlap and tolerant distance separate, maximizes matched cardinality before total distance with a deterministic assignment, breaks equal-cost ties by canonical identity, and gives an unresolved locator no edges. Tests compare the assignment with an exhaustive reference and check invariance to suppression stage and input order.

A bounded journal bundle confirms the header, chunks, and commit before batch execution. Each event is at most 1 MiB. The bundle holds selected case projections, provenance commitments, frozen limits, and the mapping policy. It holds no source archive paths or bytes, raw annotations, or license text. For both sources the replay tests cover failed, missing-source, unresolved-location, and interrupted scenarios. After the snapshot and run directories are deleted, `eval report` reproduces the eight canonical external files byte for byte, with an empty `judgements.jsonl`. Dropping, reordering, or duplicating events, altering a case kind, or forging provenance rejects the bundle.

## Commands

These offline commands make no model calls:

```sh
bun run verify --area eval
bun run eval -- preflight --suite dev --config evals/configs/control-a-paired.json --out /tmp/eval-paired
bun run eval -- pending --batch <batch-uuid>
bun run eval -- adjudicate --batch <batch-uuid> --input /tmp/decisions.json
bun run eval -- report --batch <batch-uuid> --out /tmp/eval-report
bun run eval -- compare --baseline <uuid> --candidate <uuid> --out /tmp/eval-compare
bun run eval -- import --source swr-bench --input <descriptor.json> --out <snapshot-directory>
```

These runs contact the configured model endpoint and can incur charges:

```sh
bun run eval -- --suite dev --config evals/configs/baseline.json --out /tmp/eval-new
bun run eval -- external --snapshot <snapshot>/manifest.json --config evals/configs/external-proxy.json --out <pilot-directory> --limit 1
```
