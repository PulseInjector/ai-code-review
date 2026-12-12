# Segment 7 design: evaluation core, follow-up experiments, and external benchmarks

Status: C1 and C2 implemented on `feat/segment-7`, based on merged Segment 6
at `2f57a77`. Checkpoint records separate deterministic checks from live
benchmark evidence and bound every external conclusion to its evidence class.

## 1. Inherited baseline and proposed change

### 1.1 Inherited baseline

The product baseline is completed [Segment 6](segment-6-design.md): comment state
version 4, local history frame version 2, five token categories, truthful coverage,
returned line spans, deadline salvage, and batched Git I/O.

The evaluation baseline remains Segment 4. Direct inspection at `581db91` shows:

- `src/eval-metrics.ts` contains `evalConfigSchema` version 2,
  `frozenBatchSchema` version 3, unversioned `observationSchema`, and
  `MetricReport` version `metrics-v3`.
- `computeMetrics` combines aggregation with journal-shaped inputs.
  `compareMetrics` checks completeness before regression vetoes, uses floating
  ratios, and keys `highMisses` by case, repeat, and root.
- `src/eval.ts` writes `rechecks: []` in both review execution paths.
  It reads all `acceptance-observed` events without a truth-digest filter.
- `hashProductSources` in `src/product-identity.ts` hashes every TypeScript file
  under `src`, including tests and evaluation metrics.
- `src/fixtures/java-eval.ts` owns `caseCatalogSchema` and `truthSchema`, both
  version 1. Truth impact is currently the literal `high-functional`.
- `evals/cases.json` contains four development families and four acceptance
  families. Each has defect, normal, and fix snapshots. The acceptance truth
  was already observed in Segment 4 and remains observed.
- `src/model-routing.ts` owns price table version 1 with merged input and output
  prices. Segment 6 changes usage transport, not this pricing contract.

### 1.2 Proposed change

One pure scoring and comparison core consumes strictly validated
`NormalizedEvaluationCase[]`. It performs no filesystem, network, model, or
clock I/O. Two isolated adapters supply those records:

1. The internal adapter uses frozen schedules and immutable predecessor-DAG
   adjudications. Its `evidenceClass` is `human-adjudicated`.
2. The external adapter ingests SWR-Bench and AACR-Bench v2. Its deterministic
   locator matcher emits `evidenceClass: "automated-locator-proxy"`.

The core reports four quality axes and a Claim Ledger. It evaluates promotion
through a five-stage veto-first protocol. One coordinated schema change replaces
all affected evaluation contracts. Product and history versions do not bump again.

## 2. Caller-visible usage

The existing internal command forms remain, with version 3 configuration:

```sh
	bun run eval -- preflight --suite dev --config <path> --out <new-directory>
	bun run eval -- --suite dev --config <path> --out <new-directory>
	bun run eval -- pending --batch <uuid> [--blind]
	bun run eval -- adjudicate --batch <uuid> --input <decisions.json>
	bun run eval -- report --batch <uuid> --out <new-directory>
	bun run eval -- compare --baseline <uuid> --candidate <uuid> --out <new-directory>
```

For unseen acceptance truth, `eval reserve --suite acceptance --config <path>
--slots <1..8>` reserves two comparison slots by default. Runs claim them with
`--reservation <reservationId>`; each claim is consumed permanently. Both runs
bind the same truth, config, registry, and exposure receipt. Existing observed
truth is ineligible for a new reservation. Without a reservation, an exclusive
single-slot claim permits at most one concurrent first observation.

The proposed external commands are:

```sh
	bun run eval -- import --source swr-bench --input <descriptor.json> --out <new-directory>
	bun run eval -- import --source aacr-bench-v2 --input <descriptor.json> [--repos <pairs.json>] --out <new-directory>
	bun run eval -- external --snapshot <manifest.json> --config <path> --out <new-directory>
```

The descriptor pins the dataset revision and license and gives the dataset path
and checksum. Its checksummed before-and-after source archive pairs are required
for runnable cases. `--repos` supplies an alternate version-1 source-pair
manifest when pair data is stored separately. Import creates a validated
`externalSnapshotSchema` version 1 bundle with source revision, checksums,
license record, normalized identities, and locator diagnostics. Import makes
no model call. Repository acquisition is explicit and bounded.
The external runner uses the imported fixed snapshot and the shared review engine.
It freezes scheduled slots before execution, including unresolved locations.

Preflight validates source capabilities, schema versions, schedule, registry,
quality endpoints, margins, prices, and statistical scope. Missing prices permit
quality-only execution and disable USD claims. Preflight never observes model
outputs. Report and compare rebuild their inputs from immutable journals.
A report contains `metrics.json`, per-case evidence, and `summary.md`.
Comparison emits `comparison.json` with the structured verdict and gate results.
All generated files remain outside the repository.

Multi-arm batches require an explicit arm selection. The proposed comparison
flags are `--baseline-arm <arm>` and `--candidate-arm <arm>`. A comparison with
multiple arms and no selection fails. It never pools arms into a single verdict.
`report` can show separate arm reports without a pooled promotion claim.

Successful import, preflight, report, adjudication, and comparison exit `0`.
A completed comparison can return `keep-baseline`, `inconclusive`, or
`not-comparable` with exit `0`. These are results, not process errors.
Malformed inputs, integrity failures, unsupported versions, invalid commands,
and persistence failures exit `1`. A run with missing or failed scheduled slots
exits `1` and preserves its partial journal and report. Standard output contains
one JSON summary. Progress and sanitized errors use standard error.

## 3. Module ownership and input boundaries

| Owner | Responsibility and boundary |
| --- | --- |
| `src/eval.ts` | CLI dispatch, execution, journal reads and writes, adapter selection, sealing, and report export. It never trusts an exported metric file as comparison input. |
| `src/eval-metrics.ts` | Pure scoring, exact rational aggregation, all comparison gates, and deterministic rendering data. It accepts validated normalized records only. |
| `src/eval-contracts.ts` | Current strict schemas, normalized types, metric applicability, sealed bundles, and report schemas. It has no side effects. |
| `src/eval-internal.ts` | Internal schedule normalization, adjudication DAG resolution, truth binding, and follow-up records. Untrusted journals become validated normalized cases here. |
| Proposed `src/eval-external.ts` | Dataset parsing, leakage removal, archive admission, fixed snapshot reconstruction, and locator normalization. External fields never bypass validation. |
| Proposed `src/eval-locator.ts` | Pure maximum-cardinality, minimum-distance matching with deterministic tie-breaking. It emits proxy outcomes, not human truth. |
| `src/eval-follow-up.ts` | Loads fixed prior cards and independently recorded later-snapshot classes. Only the prior finding enters model requests. |
| `src/fixtures/java-eval.ts` | Internal fixture commits, tri-state case truth, severity labels, and family separation. |
| `src/product-identity.ts` | Separate product-source identity and committed evaluation registry identity. |
| `src/model-routing.ts` | Price table version 2 and secret-free route identity. |
| `src/history-wire.ts`, `src/local-store.ts` | Existing frame 2 integrity and physical-run evidence. Evaluation payload validation belongs to the eval boundary. |

These proposed modules replace responsibilities, not duplicate engines.
`src/eval-metrics.ts` remains the public core entry. Runtime code cannot import
eval adapters or labels. Only the CLI and eval controller access local history,
subject to `scripts/check-boundaries.ts`. That checker expands its controller
module set to the explicit new eval modules. It rejects their imports from
production modules and still limits history access to the CLI and controller.
The new adapters cannot bypass that rule through an unrecognized filename.

## 4. Data contracts, identities, and impossible states

### 4.1 A normalized case separates truth, execution, and claims

`NormalizedEvaluationCase` has source identity, `caseId`, `familyId`, fixed
snapshot, `leakageGroup`, `caseKind`, evidence class, supported tasks, frozen roots, and attempts.
Each attempt has arm, repeat identity, execution state, candidate occurrences,
displayed cards, suppression evidence, recheck outcomes, and physical-run receipt.
Every scheduled attempt exists even when execution produces no observation.

`caseKind` is `defect`, `clean`, or `unlabeled`. An unlabeled case never becomes
clean through an empty roots array. Internal snapshot roles remain defect,
normal, and fix in fixture paths and IDs. Their explicit truth supplies the
new semantic `caseKind`. A frozen defect case has at least one root.
Severity is `critical`, `high`, `medium`, `low`, or `unknown`.

Root identity is `(caseId, rootId)`. Claim identity also includes the observation
and raw occurrence ID. A candidate ID alone cannot identify a repeated claim.
A physical run can supply several logical observations only when every receipt
agrees on its `physicalRunId`, route attribution, and `physicalUsage`.
The core charges shared physical work once and reports logical attribution
separately. Contradictory receipts fail sealing.

The internal adapter validates DAG predecessor existence, subject identity,
observation digest, and acyclicity. Multiple unresolved tips are a conflict.
Revisions append new judgments with predecessor IDs. They never overwrite old
judgments. A unique resolved tip supplies the current disposition.

`SealedEvaluation` binds normalized cases, the frozen batch, adapter and matcher
versions, registry digest, judgments, and recomputed `inputsDigest`.
The digest uses canonical ordering and excludes report-generation timestamps.
The compare boundary recomputes the seal from journal inputs and recomputes
metrics. A caller cannot attach a plausible digest to fabricated summary values.

### 4.2 One current evaluation schema

| Contract | Baseline | Target |
| --- | --- | --- |
| `evalConfigSchema` | 2 | 3 |
| `frozenBatchSchema` | 3 | 4 |
| `observationSchema` | No explicit version | `schemaVersion: 2` |
| `MetricReport` | `metrics-v3` | `metrics-v4` |
| `ComparisonReport` | No versioned report | `comparisonSchemaVersion: 1` |
| `priceTableSchema` | 1 | 2 |
| `caseCatalogSchema` | 1 | 2 |
| `truthSchema` | 1 | 2 |
| `evaluationRegistrySchema` | Absent | 1 |
| `externalSnapshotSchema` | Absent | 1 |

All older versions fail closed. Unversioned observations also fail closed.
There are no parallel decoders, converters, or compatibility modes.
The observation version starts at 2 by design and does not imply a version 1
reader. Frozen historical results remain accessible through their original
Git revisions and reports.

Batch v4 stores one definition per case in `cases` (identity, leakage group,
snapshot, kind, roots, follow-ups). Lean schedule slots contain observation ID,
case ID, repeat, arm, and tasks. Before append, the controller computes projected
serialized bytes with a 4096-byte envelope reserve and refuses a frame above the
unchanged 4 MiB frame-2 cap. Run, adjudication refresh, and replay use one
`evaluationViews()` pipeline; `evaluationMetricsExportSchema` validates the core
report plus `byArm` and `controlB`. All five exports are byte-identical on replay.

The final configuration permits 1 to 20 repeats and preregisters capabilities, primary endpoint, `δ_min`,
severity margins, maximum undecidable share, minimum coverage, tail limits,
statistical scope, seed, resampling count, significance level, and MDE target.
It also freezes the allowed treatment factors. Rules cannot change after runs.

Price table version 2 stores five integer micro-USD rates per million tokens,
matching Segment 6's token categories. Dates, model, provider, endpoint policy,
and billing basis identify each row. Cost is the exact rational sum of token
counts multiplied by rates, divided by one million. Rounding is display-only.
Missing counts or dated prices produce unavailable cost, not zero cost.

### 4.3 The Claim Ledger conserves every displayed card

Every displayed card has exactly one disposition:

```text
	displayed = confirmed_known + confirmed_novel
	          + duplicate_of_credited_root + false_positive
	          + undecidable + pending
```

`pending` records unresolved adjudication, including a conflict reason. It is
an explicit current ledger disposition, not a confirmed judgment. Exactly one
card receives root credit. A stable card-content ordering selects that card,
so input order cannot change duplicate accounting. Duplicate receipts identify
whether their credited root is known or novel. `duplicate_known` is the known
subset of `duplicate_of_credited_root`.

The Root-Loss Waterfall assigns each uncaptured frozen root in each scheduled
attempt to one reason. It follows the root's furthest proven pipeline stage:
execution unavailable, material incomplete, intentional exclusion, discovery
miss, candidate cap, verification reject, verification unknown, display dedup,
or publication cap. Pending and undecidable evidence receive separate unresolved
loss reasons. If several occurrences reach a stage, any surviving occurrence
prevents an earlier-stage loss. At verification, an unknown occurrence outranks
a rejected occurrence because the unknown claim can still survive. An unresolved
adjudication that could change attribution receives an unresolved loss instead
of a guessed suppression cause. Captured roots receive no loss reason.
Thus captured roots plus mutually exclusive losses equal scheduled roots.
Claim-level suppression counts are separate from root-level losses.

End-to-End metrics use intention-to-treat denominators over the complete frozen
schedule. Failed, missing, skipped, and incomplete attempts retain their roots.
Per-Protocol metrics use completed eligible attempts only; locator-proxy views
also filter roots to `locationState: "resolved"`. Both views include
`completionRate` and denominators. Partial success remains visible but cannot
turn execution loss into a smaller End-to-End denominator. Proxy quality carries
`locatorRecall`, `locatorValidityStrict`, `locatorValidityTolerant`,
`defectPrUnmatchedRate`, `cleanPrFpRate`, and `mappingCoverage` as exact Metrics.
Human-adjudicated quality has `proxy: null`; its tolerant dispositions are null.
Proxy occurrences require both strict and tolerant dispositions. Unresolved
locations retain a `location-unresolved` loss in End-to-End scoring. Mapping
coverage has its own `minimumMappingCoverage` gate, independent of execution
`minimumCoverage`.

Every metric is `Applicable(value)`, `NotApplicable(reason)`, or
`Unavailable(reason)`. Ratios retain integer numerators and denominators.
`NotApplicable` means the task or case class does not exist in the suite.
`Unavailable` means required evidence is missing. Neither becomes zero or one.

### 4.4 Four quality axes

| Axis | Primary definition | Required accompanying evidence |
| --- | --- | --- |
| Defect capture | Average each `(caseId, rootId)` hit across repeats. Average roots within each defect PR, then average defect PRs. | Severity strata, pooled micro counts, End-to-End and Per-Protocol views, and `pass^1`, `pass^3`, `pass^n`. |
| Grounded displayed-card validity | `confirmed_known / (confirmed_known + duplicate_known + false_positive)`, averaged over eligible PRs. | Pooled diagnostic, `augmentedValidity`, `distinctClaimPrecision`, `duplicateShare`, `novelConfirmedYield`, and `silentDefectRate`. |
| Clean-PR quietness | For each clean PR, average zero-alert outcomes across repeats. Average those PR values as `cleanQuietRate`. | `cleanAlertBurden`, unique alerts per 100 clean attempts, and maximum alert severity. |
| Incremental follow-up fidelity | `recheckBalancedAccuracy = 0.5 * (persistsAcc + addressedAcc)`. | `falseAddressedRate`, `unknownShare`, class counts, and blind follow-up provenance. |

For defect capture, `pass^k` means all selected `k` repeats succeed. For a root
with `H` hits in `K` repeats, its value is `choose(H, k) / choose(K, k)`.
This is a consistency measure, not an at-least-one-hit measure. `pass^n` uses
all scheduled repeats. `K < k` produces `NotApplicable(insufficient-repeats)`.
The report applies the same root and PR aggregation at each severity.

Deterministic loss keys contain only `(caseId, rootId)`. A loss means every
baseline repeat hits the root and no candidate repeat hits it. Pending evidence
that could supply a hit prevents declaring that loss proven. Repeat-indexed
`highMisses` disappears. Critical deterministic loss is a hard veto. High-root
recall also receives a preregistered non-inferiority margin.

Grounded validity uses frozen truth. Novel confirmations cannot improve its
numerator. `augmentedValidity` includes confirmed novel roots and all displayed
duplicate noise. `distinctClaimPrecision` deduplicates adjudicated root claims
before calculating validity. `duplicateShare` divides duplicate cards by all
displayed cards. `novelConfirmedYield` reports unique confirmed novel roots per
attempt. `silentDefectRate` reports defect attempts with no displayed card.
Zero claims produce `Unavailable(no-claims)`, not perfect or zero precision.
The report names PRs omitted from a macro validity calculation and their counts.
A missing validity denominator cannot shield a recall-collapse veto.

All displayed alerts affect clean quietness, including novel claims. A human
confirms a novel defect on a frozen clean PR by emitting `clean-truth-invalidated`.
That batch cannot establish quietness or promotion. A reviewed truth update and
new `truthDigest` are required. A failed clean attempt remains in the End-to-End
denominator and cannot earn quiet success merely by producing no output.
Unlabeled cases contribute operational evidence but no clean-quality credit.

The follow-up schedule includes both persisting and addressed defects.
`unknown-model` and `unknown-not-run` stay in their actual class denominators as
misses. `falseAddressedRate` divides false addressed predictions by actual
persisting cases. Balanced accuracy is unavailable if a required class lacks
observations. External single-shot suites return `NotApplicable(task-absent)`.

The controller supplies a fixed prior finding and a later snapshot to a fresh
recheck session. The session cannot see truth, prior model reasoning, competing
arm output, or expected resolution. Human adjudicators inspect the later code
independently and without model verdicts or route labels. The controller joins
these two records only after they are fixed. Runs reuse production recheck
validation and record real `rechecks` observations instead of empty arrays.
Standard evaluation and Control B execute follow-ups separately from ordinary
review. Each task supplies only its prior finding to an isolated
`eval-recheck-observation` engine request, reusing production preparation,
`prompts/recheck.md`, `validateRecheckValue`, and `completeRechecks`, with discovery
disabled and an old-only budget. Ordinary review supplies no findings and uses
new-only budgets. Recheck receipts retain their own physical usage, duration,
status, and evidence; physical cost includes them, while ordinary latency and
session work exclude them. Unknown rechecks remain misses independently of the
ordinary discovery terminal state. Both Control A arms omit rechecks. Their
required capabilities are discovery and clean, preserving verification policy
as the only treatment factor. Projected paired Arm A wall time cannot establish
standalone latency or efficiency superiority.

Each Java family keeps its original base, defect, normal, and fix SHAs. A separate
persist commit adds an unrelated comment after the defect. All persist oracles
fail, all original fix oracles pass, and no target equals its prior head. Prior
IDs hash only family, reference, root cause, trigger, and consequence. The
`dev-computed:fix` truth independently records its proven high-severity overflow
root while the truncation follow-up remains addressed.

### 4.5 Five-stage monotone comparison

The core checks stages in order. Every gate emits its evidence, bound, threshold,
and stable reason code. A later stage cannot reverse an earlier hard veto.

#### Stage 0: sealed inputs and comparability

`compareMetrics` accepts only `SealedEvaluation` bundles. It requires identical
suite, truth digest, evidence class, matcher, schedule shape, preregistered rules,
and committed registry digest. It rejects conflicting physical-run usage,
unsupported schemas, dirty unregistered inputs, and pooled multi-arm comparison.
Standard promotion requires `changedFactors.length === 1`. Zero changed factors
produce a `reproducibility-check` result and never `promote`. Multiple factors
produce `not-comparable`.

`hashProductSources` excludes tests, fixture controllers, and eval-metric code
from the product hash. A committed registry separately covers evaluation code,
fixture sources, development labels, catalog, configs, dependencies and lockfile,
matcher, and all allowed prompt
and product variants. Both compared treatments reference the same preregistered
registry. `evals/registry.json` binds the evaluator digest and the allowed
variant and config digests. Tests, dated prices, and acceptance label contents
are excluded from evaluator identity. Per-run `versions.json` must bind the
frozen program and prompt digests. `scripts/freeze-eval-registry.ts` replaces
this manifest deterministically before an experiment. Only explicit `--append`
retains old variants. Commit the manifest before model work. Preflight reports
unregistered treatments. Diagnostic runs can preserve their observations, but
Stage 0 rejects their promotion comparisons. The treatment factors include
`verification-policy` for the discovery-only and verified Control A arms;
Control B selects its actual arm discovery policy. Their selected variant digests identify the one changed factor.
This separates a shared experiment registry from the selected prompt treatment,
so a prompt experiment need not pretend that its prompt bytes are identical.
Unexpected source, fixture, or dependency changes fail attribution.

`readHistory` acceptance lookup filters by `truthDigest`. A new holdout truth
starts `first-observation`. The controller records its observation before the
first model call. Crashes cannot make observed truth unseen again.
`previously-observed` acceptance batches cannot receive confirmed promotion.
Existing Segment 4 truth remains observed even after its representation changes.
An audit receipt carries that exposure fact. Relabeling an observed suite is
not a new holdout.

#### Stage 1: completion-invariant vetoes before completeness

The core computes best and worst possible outcomes for unresolved claims under
the frozen constraints. If a hard regression holds under every possible
completion, it immediately returns `keep-baseline`. Pending claims cannot erase
an already proven critical loss or quietness regression.

Otherwise incomplete execution, pending or conflicting adjudication, excess
undecidable share, or missing required coverage prevents promotion. The result
is `inconclusive` when evidence can complete, or `not-comparable` when a required
capability is absent. Per-Protocol diagnostics remain visible. Required
capabilities come from the registry, so an external suite can explicitly omit
clean cases or rechecks without inventing scores for them.

Provenance corruption is never a completion-invariant quality veto. Stage 0
must pass before any Stage 1 outcome can be trusted.

Missing token usage and missing prices block only the affected cost or efficiency
claim. They do not block a pure quality comparison with complete quality evidence.
An independent latency claim still requires complete paired timing evidence.

#### Stage 2: fixed-sequence non-inferiority guardrails

All ratio and threshold decisions use canonical integers and exact rational
cross-multiplication. Serialized rational components are decimal strings where
necessary for safe integer transport. Floating-point values are display-only.
Tests permute repeat indices and schedule order without changing a verdict.

The fixed guardrail order is critical deterministic loss, severity-stratified
high recall, grounded validity, clean quietness, recheck fidelity,
`verificationFalseKillRate`, and per-case regression tails. The config freezes
each margin and the sequence before execution. The follow-up guard also checks
`falseAddressedRate`, so improved addressed accuracy cannot hide unsafe closures. A failed earlier guardrail stops
promotion. A missing required bound produces `inconclusive`.

The non-inferiority decision uses the preregistered one-sided uncertainty bound,
not only a point estimate. Resampling seeds, canonical sample order, integer
sample indices, and rational order statistics make replay deterministic.
`verificationFalseKillRate` uses discovered true roots as its denominator and
counts a root only when verification removes all surviving occurrences.
Unknown evidence never becomes a verified false kill or a verified success.

#### Stage 3: quality superiority or material efficiency gain

A quality promotion requires the preregistered primary endpoint to clear
`δ_min` with every Stage 2 guardrail passing. A separate efficiency promotion
requires all quality guardrails to satisfy non-inferiority and a preregistered
material cost or latency saving. Efficiency does not depend on
`minPrecisionGain === 0`, which is removed from the target decision protocol.

USD savings use the five-category dated micro-USD table and unique physical
runs. Even an arm-selected cost requires settled physical usage. Latency
savings use matched `(caseId, repeat)` ratios: median, p90, maximum, and
per-case caps. The deterministic generator mixes its bits and rejection-samples
bounded integers. Family bootstrap preserves paired leakage clusters intact;
each replacement draw gets distinct synthetic case IDs. Fixed-corpus inference
requires at least three repeats. Single-repeat external pilots remain scoreable.
Missing prices disable USD superiority only. Missing timing disables
latency superiority only. No qualifying improvement returns `keep-baseline`.

#### Stage 4: statistical scope and structured verdict

| Scope | Evidence contract | Maximum promotion tier |
| --- | --- | --- |
| `fixed-corpus` | Within-PR repeat exchangeability and stratified repeat resampling. Small internal suites have 4 to 19 independent families. At least five repeats are recommended. | `provisional`. Claims apply only to the fixed corpus. |
| `family-clustered` | At least 20 independent blind families, paired family-clustered bootstrap, exact sign-flip permutation, and a pre-run MDE check. Acceptance is `first-observation`. | `confirmed`, within the stated evidence class and suite population. |

Stage 4 exact confirmation runs only for a quality gain on the preregistered
primary endpoint. Efficiency-only promotion returns `efficiency-provisional-only`.
Distinct leakage groups define independent clusters; repeated snapshot pairs
across groups block confirmation. Both batches need non-null exposure receipts,
and different batches must share the same receipt. Correlated PRs share a
leakage group. Exact sign-flip inference uses family-level paired differences and an
exact counting method. Equal absolute effects share binomial counts. The
registered computation limit bounds the product of those group state counts. If the configured computation bound
cannot produce an exact result, the gate is unavailable. It does not silently
substitute an approximate test. The pre-run MDE check uses prior or pilot data,
never the held-out candidate outcomes. C1 uses the preregistered pilot-family
sample variance and a conservative one-sided Cantelli criterion. With `N`
families, target effect `d`, and pilot variance `v`, its estimated power lower
bound is `N*d^2 / (4*v + N*d^2)`. The check requires this bound to reach both
`1-alpha` and the registered minimum power. The estimate assumes that the pilot
variance represents the new family population. Missing or undersized pilot data and zero pilot variance fail this
check with an explicit reason. Preflight reports the same calculation used by comparison. A failed MDE check prevents confirmed
promotion. Smaller or already observed suites retain provisional scope.

`ComparisonReport` has `comparisonSchemaVersion: 1`, `verdict`, `promotionTier`,
`inferenceScope`, `evidenceClass`, `gates[]`, `evidenceQuality`, `changedRoots`,
and stable `reasonCodes[]`. Verdicts are `promote`, `keep-baseline`,
`inconclusive`, `not-comparable`, and `reproducibility-check`.
`promotionTier` is `none` unless a promotion succeeds. `changedRoots` uses
repeat-exchangeable `(caseId, rootId)` identities in canonical order.
Human-adjudicated and automated-locator-proxy reports never share a promotion
verdict. A confirmed locator result remains a locator result.

### 4.6 External adapters and locator matching

The source contracts below are import requirements. Implementation pins and
validates the upstream revision and license before any live ingestion.

SWR-Bench uses `ZZR0/SWRench`, under MIT, and includes defect and clean PRs.
The adapter derives head from `pr_commits[-1].sha` and freezes the base comparison.
It parses `change_introducing.code_snippet` hunk headers and remaps their lines
against the fixed PR diff. A failed mapping becomes `location-unresolved`.
It never disappears from the frozen schedule or silently earns a match.

Before preparing model snapshots, the adapter removes `all_commits`, `pr_title`,
`pr_statement`, `pr_commits[].message`, `pr_timeline`, `changes`,
`change_discussion`, and `change_resolve_info`. Model material contains only
permitted source and diff content. Controller truth and source metadata remain
outside the model directory.

AACR-Bench v2 uses `Alibaba-Aone/aacr-bench`, under Apache-2.0. Its accepted
records have `label = 1` and `side = "right"`. It is positive-only.
`cleanQuietRate` is `NotApplicable(no-clean-cases)` and recheck fidelity is
`NotApplicable(task-absent)`.

The AACR importer strips every `.git/` directory and rejects `.git` files from
`aacr-bench-repos` archives. It admits regular source files into a bounded private
directory and reconstructs trusted minimal Git commits. It never opens an
archive-supplied repository. Missing archives, unsupported labels, missing
source pairs, and failed preparation stay as explicit failed scheduled slots.
No fail-open sample dropping is permitted.

The pure matcher builds edges only between compatible fixed-side paths and
resolved locator ranges. It first maximizes match cardinality, then minimizes
integer line distance. A Hungarian assignment uses dummy vertices and a cost
bound that makes cardinality dominate distance. Canonical root and card ordering
breaks remaining ties. Strict overlap and a preregistered tolerant distance each
produce a separate matching. One claim matches at most one root. One root credits
at most one claim. Split and duplicate cards cannot multiply credit.

The proxy report uses `locator_recall`, `locator_validity_strict`,
`locator_validity_tolerant`, `defect_pr_unmatched_rate`, and `clean_pr_fp_rate`.
It does not rename location matches as human-confirmed semantic validity.
`location-unresolved` retains End-to-End loss and exposes mapping coverage.
Matched-location-only diagnostics are explicitly Per-Protocol. Promotion requires
the registry's mapping-coverage threshold. A forced exclusion is a policy loss,
while an incomplete path is an execution or material loss. Both retain scheduled
truth denominators. Locator scores are never compared directly with external
LLM-judge leaderboards.

## 5. Failure, partial, skipped, and terminal states

| Condition | Result | What survives |
| --- | --- | --- |
| Scheduled slot fails, is skipped, or is absent after a crash | Partial batch with an End-to-End miss or unresolved outcome. | Frozen schedule, observation intent, accepted evidence, and execution reason. |
| Required follow-up does not run | `unknown-not-run`, included as a miss. | Actual truth class and the reason that execution did not occur. |
| Human decisions conflict or remain pending | Ledger pending state and generally `inconclusive`. A completion-invariant veto can still return `keep-baseline`. | Every immutable judgment and predecessor link. |
| Novel defect confirmed on a clean PR | `clean-truth-invalidated`, no promotion. | Original truth digest, novel evidence, and required truth-update reason. |
| No claims | Validity unavailable with `no-claims`. | Recall, silent-defect diagnostics, and any proven veto. |
| External source cannot map a locator | `location-unresolved`, never dropped. | Source revision, source locator, failed mapping reason, and scheduled slot. |
| Seal, version, registry, or physical usage conflict | Input rejection or `not-comparable`, depending on the validated boundary. | Immutable input diagnostics. No trusted metric result from corrupt inputs. |
| Missing tokens or prices | Cost unavailable. | Quality comparison and known category subtotals remain usable. |
| Unsupported task | `NotApplicable` with a capability reason. | Explicit suite capabilities, not a fabricated score. |

## 6. Idempotency, retry, recovery, and crash behavior

Imports use checksummed source revisions and canonical case identities.
A failed import leaves no published snapshot manifest. An atomic manifest write
marks a complete import. Rerunning the same import creates identical content
digests in a new output directory. It never mutates a previous snapshot.

The controller commits the frozen batch and observation intent before model
execution. It appends observations only after validation. A crash preserves
missing slots in the schedule. Retrying execution creates a new physical run
with explicit provenance. It cannot overwrite or silently replace a completed
observation. Shared paired-arm work retains one physical receipt.

Acceptance exposure is recorded after local config, catalog, environment,
registry, price, output, and fixture validation, before labels open or model
work begins. Reservations use `O_CREAT | O_EXCL | O_NOFOLLOW`, 0700 directories,
0600 files, and fsync under `acceptance-reservations/<truthDigest>/`. The
exclusive manifest binds schema 1, reservation ID, truth/config/registry digests,
and slots. Exclusive numbered slot files make sequential and concurrent claims
atomic. A crash consumes the claimed slot; malformed or mismatched receipts fail
closed. A failed local preflight consumes nothing. Reopening a partial batch does not restore unseen status.
Adjudication uses immutable IDs and predecessor links. Repeating identical
records is idempotent. Reusing an ID with different bytes is a conflict.

Report export uses temporary files and atomic renames. Journals remain the
source of truth if export crashes. Sealing and scoring have no side effects.
The same canonical inputs, registry, and seed produce identical reports and
gate decisions. Model and Git retries inherit Segment 6 deadlines and cleanup.

## 7. Security and trust boundaries

Dataset metadata and archives are untrusted. Import rejects absolute paths,
traversal, duplicate entries, symlinks, hard links, device files, oversized
entries, and decompression bombs before snapshot publication. Byte and file
limits are preregistered. Source-controlled hooks and configuration never run.
External repository code is read, not executed as tests or build scripts.

Reconstructed Git commands retain Segment 6 hardening and also use
`GIT_CONFIG_SYSTEM=/dev/null`, `GIT_ATTR_NOSYSTEM=1`,
`GIT_PROTOCOL_FROM_USER=0`, and `--no-replace-objects`.
`-c core.fsmonitor=false` is used only on Git versions at least 2.36.
Older versions receive no potentially executable fsmonitor setting.
The importer initializes its own configuration and ignores archive Git metadata.
A missing pre-change source cannot be reconstructed from labels or commit prose.
The adapter requires a validated before-and-after source pair or a pinned patch
that applies to the fixed source. Otherwise the scheduled slot fails explicitly.
Every child command receives the explicit environment and fixed argument array.

Truth labels, adjudication decisions, leak-bearing benchmark fields, and Java
oracles stay outside prepared model material. Canary fixtures prove this
boundary. Internal recheck adjudication is blind to the model verdict.
Provider credentials remain in the runtime environment. Seals, reports, price
rows, and source manifests contain no secrets or authentication headers.

## 8. Invariant ownership and proving checks

| Invariant | Owner | Proof |
| --- | --- | --- |
| One validated normalized contract feeds one zero-I/O core. | Proposed contracts and adapters, `src/eval-metrics.ts` | Boundary checks and pure fixture scoring without filesystem or model dependencies. |
| Every displayed card and frozen root is accounted for once. | Core ledger and loss assignment | Matrix B1, B2, C4, and D2. |
| Attribution and physical accounting cannot accept fabricated inputs. | Seal constructor, registry, `src/product-identity.ts` | Matrix A1 through A8. |
| Pending evidence cannot erase a proven regression. | Comparison Stage 1 | Matrix B8 and C8, including all possible completions of bounded fixtures. |
| Repeat names and ordering cannot alter decisions. | Rational aggregation and comparison | Matrix C1, C2, and C6. |
| Unsupported capabilities never receive perfect scores. | Typed applicability and registry | Matrix B4, B5, B6, and D7. |
| Recheck observations are real and blind. | Internal adapter and controller | Matrix B7 plus `src/eval.test.ts` scripted runtime observations. |
| Exclusions and failed external slots remain in denominators. | External adapter and core | Matrix D1, D2, and external fixture tests. |
| Truth cannot enter model material. | Adapter snapshot preparation | Leakage-canary tests in `src/eval.test.ts` and proposed `src/eval-external.test.ts`. |
| Old eval schemas cannot be interpreted as current data. | Current eval parsers | Version rejection in `src/eval.test.ts` and `src/fixtures/java-eval.test.ts`. |

## 9. Verification for plan acceptance rows

### 9.1 The 34-case red-team acceptance matrix

All 34 rows are required table-driven deterministic proof in
`src/eval-metrics.test.ts`. Rows name input changes and observable outcomes.
They are not live benchmark results. Adapter and archive tests add separate
proof and do not replace these rows.

| ID | Group and adversarial input | Required result |
| --- | --- | --- |
| A1 | Sealing: alter a metric after sealing or supply a mismatched `inputsDigest`. | Recompute from journal inputs or reject. Fabricated metrics cannot affect a verdict. |
| A2 | Sealing: reuse a `physicalRunId` with conflicting five-category `physicalUsage`. | Reject the seal with a physical-usage conflict. |
| A3 | Attribution: share one physical run across two logical arms with identical receipts. | Charge physical cost once, preserve both logical observations, and reject pooled comparison. |
| A4 | Attribution: change no treatment factor. | Emit `reproducibility-check`, never `promote`. |
| A5 | Attribution: change two factors, or use a different registry, truth, matcher, suite, or evidence class. | Emit `not-comparable` with stable mismatch codes. |
| A6 | Attribution: edit only a test or eval metric file, then edit product source. | The product hash ignores the first edits and changes for product edits. The eval registry detects eval changes. |
| A7 | Sealing: compare multi-arm batches without arm selection. | Reject pooling. Explicit matching arms compare independently. |
| A8 | Attribution: add acceptance history for one truth digest, then query a different digest and an observed digest. | New holdout truth starts `first-observation`. Observed truth cannot gain confirmed promotion. |
| B1 | Claims: display one known-root card and four duplicates. | Ledger conserves five cards. Grounded validity is `1/5`, not `1`. |
| B2 | Claims: display known, novel, duplicate, false, undecidable, and pending cards together. | Every card has one disposition. Novel cards cannot increase grounded validity. |
| B3 | Claims: candidate emits no cards and loses every previously captured defect. | Validity is `Unavailable(no-claims)`. The proven capture veto returns `keep-baseline`. |
| B4 | Clean cases: provide a positive-only external suite. | Clean quietness is `NotApplicable(no-clean-cases)`. No zero or perfect value appears. |
| B5 | Clean cases: provide an unlabeled PR with no roots or cards. | It receives no clean-PR credit. |
| B6 | Clean cases: confirm a novel defect on a frozen clean PR. | Emit `clean-truth-invalidated` and require a new truth digest before promotion. |
| B7 | Capabilities: include persists and addressed rechecks with both unknown variants. | Unknown outcomes remain denominator misses. False addressed predictions trigger the safety guardrail. |
| B8 | Claims: add pending cards to a fixture whose worst possible completion still proves a critical loss. | Stage 1 returns `keep-baseline` before its completeness gate. |
| C1 | Aggregation: arbitrarily rename repeat indices and reorder the schedule. | Metrics, changed-root identities, and verdict remain identical. |
| C2 | Aggregation: exchange one hit between repeat indices without changing root hit counts. | No new deterministic loss appears. Root identity excludes repeat indices. |
| C3 | Aggregation: give one PR many roots and another PR one root. | PR-macro capture weights PRs equally. Pooled micro is separately labeled. |
| C4 | Boundaries: place several occurrences of one root at different suppression stages. | The root receives one loss at its furthest proven stage, or no loss if any card captures it. |
| C5 | Thresholds: use rational values exactly at, below, and above each frozen margin. | Integer cross-multiplication gives the specified inclusive non-inferiority and strict superiority decisions. |
| C6 | Aggregation: compute `pass^1`, `pass^3`, and `pass^n` for all-hit, mixed-hit, and insufficient-repeat roots. | Exact combinatorial results and typed insufficient-repeat applicability remain permutation invariant. |
| C7 | Thresholds: preserve all quality guardrails, set a positive quality-gain threshold, and materially reduce USD cost. | Efficiency promotion remains possible independently of the quality-gain threshold. |
| C8 | Boundaries: add undecidable or pending claims that could rescue a suspected regression. | Do not claim a completion-invariant veto. Return `inconclusive` until resolved. |
| C9 | Thresholds: lose one always-hit critical root while aggregate recall improves. | Return `keep-baseline`. Aggregate gain cannot erase critical deterministic loss. |
| C10 | Thresholds: improve the median while p90, maximum, or a per-case ratio violates its cap. | Efficiency promotion fails the frozen latency guardrail. |
| D1 | Completeness: remove, fail, skip, and truncate scheduled defect attempts. | End-to-End denominators retain them. Per-Protocol and completion rate remain separate. |
| D2 | Provenance: exclude one truth path by policy and lose another through material limits. | Both retain denominators with distinct, mutually exclusive loss reasons. |
| D3 | Measurement: omit one token category or session settlement while quality evidence is complete. | Cost becomes unavailable. Pure quality comparison still runs. |
| D4 | Measurement: omit a dated price, then supply exact five-category micro-USD prices. | Missing price blocks USD claims only. The priced result counts cache and reasoning once. |
| D5 | Provenance: use a four-family development suite or an observed acceptance suite with favorable significance. | Maximum promotion tier is provisional. Repeats do not increase independent family count. |
| D6 | Measurement: use at least 20 blind families with first-observation truth, then fail the pre-run MDE check. | Confirmed promotion requires the registered clustered inference and a passing MDE check. |
| D7 | Capabilities: omit recheck tasks in an external suite, then require rechecks in its comparison registry. | Report task-absent applicability. The incompatible required capability yields `not-comparable`. |
| D8 | Completeness: show alerts on a clean PR across repeats and leave another attempt unfinished. | Macro quietness and unique-alert burden use the frozen attempts. Silence from failure earns no quiet success. |

### 9.2 Plan acceptance evidence

| PLAN acceptance row | Deterministic proof | Separate live evidence |
| --- | --- | --- |
| S7-A1: Normalized core and schema cutover | `bun test src/eval-metrics.test.ts src/eval.test.ts src/fixtures/java-eval.test.ts src/model-routing.test.ts`. Current-version parsers reject every old format. | No model evidence is needed to prove schema rejection. A later live batch confirms that current writers produce readable records. |
| S7-A2: Four axes and comparison protocol | All 34 matrix rows, `verificationFalseKillRate` non-inferiority fixtures, exact boundary fixtures, pure replay, and import-boundary checks. | Preregistered internal dev comparisons report all axes, repeat counts, applicability, and provisional scope. |
| S7-A3: Blind incremental follow-up | Scripted persists, addressed, invalid citation, and unknown cases in `src/eval.test.ts` and `src/rechecks.test.ts`. | Real follow-up sessions on fixed persist and fix snapshots, with independent human adjudication and populated observations. |
| S7-A4: External adapters and locator matching | Proposed `src/eval-external.test.ts` and `src/eval-locator.test.ts` cover source fields, leakage, archives, unresolved locations, assignment ties, and failed slots. | One pinned pilot per source records import revision, license, coverage, failures, and proxy metric names. These pilots make no leaderboard-equivalence claim. |
| S7-A5: Statistical scope and measurement | Matrix A8, C5 through C10, and D3 through D6. Exact inference tests include a computation-limit refusal. | A confirmed verdict requires a new blind suite with at least 20 independent families and first-observation truth. If absent, the report explicitly stops at provisional evidence. |
| S7-A6: Integrated acceptance | `bun run verify doctor`, `bun run typecheck`, `bun test`, and `bun run verify`. Pure report replay is byte-identical after canonical export. | `bun run smoke:model`, `bun run smoke:review`, internal dev and follow-up batches, and both external pilots. Run failures remain in published denominators. |

The implementation can satisfy statistical-scope correctness without claiming a
confirmed product improvement. Live evidence must state whether a qualifying new
blind suite exists. Existing four-family acceptance truth cannot establish one.

## 10. Rationale, rejected alternatives, and accepted tradeoffs

One normalized core lets adapters vary without changing what a displayed card,
a scheduled root, or an incomplete attempt means. Two scoring engines would
allow their denominators and verdict rules to diverge.

Human adjudication establishes semantic defects. Locator matching establishes
agreement with annotated locations. Combining them would give a precision number
with no single interpretation. Separate evidence classes preserve that limit.

The four axes expose capture, displayed noise, clean silence, and follow-up
safety independently. A single precision number rewards silence or duplicate
suppression without measuring lost defects. The Claim Ledger and Root-Loss
Waterfall make those losses auditable.

Vetoes precede completeness because unresolved claims cannot undo some proven
regressions. Exact rationals keep threshold decisions stable. PR-macro weighting
prevents a root-heavy PR from dominating the result. Small-suite inference stays
provisional because repeated runs do not create independent families.

A deterministic locator matcher is reproducible and inexpensive, but it cannot
prove semantic correctness. External pilots therefore report their own proxy
metrics. Live runs never substitute for the 34 deterministic acceptance cases.

This segment excludes SARIF export, CI display metadata, runtime retry redesign,
a new product-history schema, automatic code fixes, and an LLM judge that replaces
human adjudication. Prompt and routing treatments are preregistered experiments,
not automatic default changes. A promotion report does not itself publish or
activate a new product configuration.

## 11. Implementation checkpoint order

Each unit ends green before the next begins. Replacing internal evaluation
contracts and callers in one first checkpoint avoids temporary scoring seams,
stub recheck schedules, and parallel decoders.

| Checkpoint | Change and review argument | Before-check | After-check |
| --- | --- | --- | --- |
| C1: Pure core, internal schema cutover, and blind follow-up | Separate product and evaluation provenance, implement the normalized zero-I/O Claim Ledger, four axes, and five-stage veto-first comparator, delete the old scoring engine, and cut over every internal eval schema once (`evalConfigSchema` 3, `frozenBatchSchema` 4, `observationSchema` 2, `metrics-v4`, `comparisonSchemaVersion` 1, `priceTableSchema` 2, `caseCatalogSchema` 2, and `truthSchema` 2). Route the controller through the internal adapter and populate real blind follow-up rechecks. | Segment 6 final acceptance and `bun test src/eval-metrics.test.ts src/eval.test.ts`. | `bun run typecheck`, full `bun test` (including all 34 red-team matrix rows, `verificationFalseKillRate` fixtures, old-version rejection, and scripted blind rechecks in `src/rechecks.test.ts`), and `bun run verify --area cli --area java --area runtime --area orchestration`. |
| C2: External adapters, pilots, and segment acceptance | Add isolated SWR-Bench and AACR-Bench v2 adapters, `externalSnapshotSchema` version 1, and deterministic locator matching without modifying C1 schemas. Run preregistered dev, follow-up, and external pilots, align documentation, and record all `S7-A1` through `S7-A6` evidence separately. | C1 checks pass. | `bun test src/eval-external.test.ts src/eval-locator.test.ts`, every command in `S7-A6`, canonical report replay, and separate live and pilot records stating evidence class and maximum justified tier. |

Only C1 permits scoped temporary type and fixture failures during its uncommitted
cutover. Its affected set is evaluation contracts, controller calls,
configurations, price fixtures, case catalog, truth, blind recheck integration,
and dependent tests. C1 closes with full tests green and real recheck execution
in place, leaving no stub intermediate checkpoint. C2 adds
`externalSnapshotSchema` version 1 and external pilot evidence without modifying
any C1 schema or introducing a legacy decoder.


## 12. C1 checkpoint record

C1 replaces the old scoring engine and its callers in one change. The internal
controller seals normalized records from immutable journals. Report exports use
canonical JSON, and comparison never accepts an exported metric summary as its
input. Config, batch, observation, metrics, comparison, prices, catalog, and
truth use the target versions in Section 4.2.

The 34 matrix rows are executable table-driven tests in
`src/eval-metrics.test.ts`. Additional tests cover exact threshold boundaries,
completion-invariant vetoes, unsafe addressed predictions, verification false
kills, and strict old-version rejection. The scripted follow-up journey in
`src/eval.test.ts` drives production recheck validation on persisting and fixed
snapshots. Unknown results and invalid citations retain their scheduled class
denominators. The existing SDK recheck journey in `src/rechecks.test.ts` remains
a separate check of fresh runtime sessions and batching.

The catalog records both the historical acceptance truth digest and its current
schema representation as already observed. The audit receipt prevents a schema
change from creating a new holdout. Existing acceptance families therefore
cannot establish confirmed promotion.

The corrective C1 pass adds executable proof for the external-shaped proxy
contract, atomic acceptance claims, exact four-repeat bootstrap reference,
non-cloned family confirmation, multi-root pending capacity, paired latency,
registry exclusions, per-run provenance drift, blind packets, all five replayed
exports, and isolated rechecks. The verification record below separates these
deterministic checks from live evidence. C2 remains pending; C1 makes no new live model or
external benchmark claim.

The corrective pass keeps the established C1 schema targets and Segment 6
`CommentState` v4 and history frame v2. New persist commits preserve all earlier
fixture SHAs. Acceptance reservations remain consumed after crashes; an unknown
recheck remains a miss even when its separate discovery attempt completes.

| Corrective checkpoint check (2026-12-12) | Result |
| --- | --- |
| `bun run scripts/freeze-eval-registry.ts` | Passed; current manifest replaces stale variants and binds committed configs. |
| `bun run typecheck` | Passed, including import boundaries. |
| `bun run scripts/check-boundaries.ts` | Passed. |
| Full `bun test` | 840 passed, 0 failed, with 5,556 assertions across 41 files. |
| Focused evaluation, fixture, and boundary suites | 106 passed, 0 failed, with 1,596 assertions across 4 files. |
| `bun run verify --area cli --area java --area runtime --area orchestration` | All six checks passed. Java fixtures: 19 passed. Runtime: 157 passed. Orchestration: 30 passed. |
| Five-file canonical replay | Passed after deleting the original export directory. |
| `git diff --check` | Passed, including the new patch files. |

All mandatory corrective checks pass. No new live model comparison, external
dataset import, or pilot result is part of C1.

## 13. C2 checkpoint record

C2 adds `src/eval-external.ts` and `src/eval-locator.ts`. The importer pins
SWR-Bench `67ae1d4395ac05f800d62b0e13678eadeb9fa5c7` (MIT) and AACR-Bench v2
`372237f3c35ef61e3eeb90e1fcb0eb465c19bef2` (Apache-2.0). Import verifies input
checksums, fixed source commits, the upstream and repository licenses, and the
version-1 external manifest digest. SWR and AACR fields normalize into isolated
locator roots. A locator resolves only when its path and full line range lie in
the fixed before/after source diff and the target source contains those lines.
Leak-bearing annotation text never enters normalized cases,
model material, observations, or report exports.

Source tar archives are bounded and validated before use. Dataset files are
capped at 128 MiB; each source archive is capped at 32 MiB compressed and 128
MiB expanded; a manifest admits at most 512 MiB of unique compressed source
archives, 10,000 entries per archive, and 2 MiB per regular file. Regular files only
enter deterministic, local Git tree and commit construction. Git uses the
explicit isolated environment from the existing Git boundary. Missing source
pairs, invalid source references, and unusable labels remain failed frozen
slots. A failed sample is never silently filtered from the denominator.
Reconstructed commit SHAs and diffs are checked against the fixed manifest
before external reviews run. The pure assignment is maximum-cardinality,
minimum-distance, and canonically tie-broken. Strict and tolerant matches are
independent; duplicate cards can reference a credited root but cannot raise
one-to-one root credit. External reports use the shared scoring core and retain
`automated-locator-proxy` evidence.

The default discovery-plus-verification product path remains the execution
engine. External pilot runs use a preregistered discovery-only config because
AACR is positive-only and does not support clean quietness or follow-up claims.
The run freezes a schema-4 batch, source snapshot, and per-slot intent before
model calls. The source snapshot and observations are committed to immutable
history. Reports can replay after both the imported directory and run output are
deleted. Replay verifies the journaled snapshot digest, fixed revisions,
registry, matcher, and program and prompt versions.

| C2 invariant | Owner | Proof |
| --- | --- | --- |
| Unsupported upstream versions or licenses cannot be imported. | `externalImportSchema` and source pin in `importExternalSnapshot` | Pinned descriptor import and strict schema tests. |
| Untrusted archive members cannot supply executable Git configuration or filesystem links. | `admitSourceArchive`, `externalGitEnvironment`, `reconstructExternalRepository` | Adversarial tar fixtures and deterministic commit reconstruction. |
| Source truth, labels, and discussion remain outside model material. | `parseRecords` and the external runner | Leakage canaries; live worker sees fixed source material and no annotations. |
| A locator match credits at most one root and one primary card. | `matchLocators` and the proxy seal | Exhaustive cardinality/distance reference cases, tie permutations, duplicate-card ledger test. |
| Failed scheduled imports and runs stay in End-to-End denominators. | External schedule and `sealExternalEvaluation` | Missing-source fixture runner test and retained failed metrics. |
| Historical reports do not depend on output or imported source directories. | `observation-run-finished` journal event and `readExternalSnapshot` | Delete both directories and compare canonical replay bytes. |

During implementation, the official source tarballs carried one PAX global
header containing the fixed Git revision. The importer accepts only that exact
bounded metadata record and discards it. All other extension records, links,
devices, and non-regular entries still fail closed. This is a narrow archive
format allowance, not a repository metadata reader.

The AACR archive README documents Git commands used to inspect source history.
This implementation never opens archive-supplied Git metadata. It requires
fixed, separately checksummed before and after source archives instead. A
sample without both archives stays as an explicit failed slot. This preserves
the no-execution boundary and follows the repository's fail-closed input rule.

The first C1 baseline run exposed one stale test expectation: a single defect
case with a config requiring clean cases correctly returns `not-comparable`
because `required-clean-absent` is a Stage 0 mismatch. The test now asserts
that specified verdict and reason directly.

The deterministic C2 checks pass. Live internal review and blind follow-up
pilot slots completed on the registered model route. External source imports
and external live pilot slots also completed; the model worker exhausted its
12-step limit before it submitted a result for each of those three slots. Those
slots remain failed in the End-to-End denominators. They provide no locator
precision or recall evidence. No result here supports comparison with LLM-judge
leaderboards or a generalized quality claim.

| C2 verification (2026-12-12) | Result |
| --- | --- |
| `bun run typecheck` and boundary checks | Passed after C2 source and package wiring. |
| `bun test src/eval-external.test.ts src/eval-locator.test.ts` | 17 passed, 0 failed, including pinned SWR and AACR fixtures, deterministic commit rebuild, one-to-one matching, fixed-diff locator admission, leak canaries, missing-source failures, and replay after deleting both output and snapshot directories. |
| SWR-Bench pinned pilot | Two scheduled cases: one defect and one clean. Both retained `model-format` failures when the 12-step worker limit was reached before result submission. `cleanQuietRate` is 0/1 because the clean case failed. No proxy validity claims. |
| AACR-Bench v2 pinned pilot | One positive-only PR. Its slot retained a `model-format` failure at the same worker limit. Clean and follow-up axes remain `NotApplicable`; no validity claim. |
| Internal blind follow-up pilot | Three complete discovery and persist-recheck observations on `dev-null:defect`. Persists class: 3; addressed class: 0; all three predictions were `persists`. Balanced accuracy is unavailable because the addressed class was absent. The three unadjudicated discoveries remain pending claims. |
| `bun run smoke:model` | Passed against `deepseek-v4.1-flash`; the SDK accepted a model reply. |
| `bun run smoke:review` | Passed: defect complete with one finding, guarded complete with zero findings, incomplete partial with its omitted path. A private temporary history root was required because the pre-existing default root has mode 0755 and is rejected by the storage boundary. |
| C1 area verification | `cli`, `java`, `java-fixtures`, `sdk`, `runtime-tests`, and `orchestration-tests` passed. |

The external failures result from the frozen per-session step cap; C2 does not
change runtime policy. The pilot record preserves every failure and does not
turn an incomplete run into a clean result. These runs establish ingestion,
scheduling, history, failure retention, and report behavior only.
