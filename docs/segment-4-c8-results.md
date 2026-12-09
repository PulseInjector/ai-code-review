# Segment 4 C8 results

C8 is complete. The original verification prompt and primary route remain in
use. The prompt treatment lost all five known branch-defect findings. Both
challenger route comparisons are inconclusive because the primary batch has
incomplete observations and unknown usage. The frozen rule therefore retains
primary. The independent acceptance batch passed on the selected prompt and
route.

## Prompt experiment

The frozen baseline used `deepseek-v4.1-flash` for discovery and verification
on the three `dev-branch` snapshots, five repeats each. It completed 15/15
observations and found all five known defects. It also displayed four false
positives across the normal and fix cases. The treatment changed only the
verification prompt in commit `fc1e40f`.

The treatment completed 5 observations and left 10 partial. All five known
defects became verification unknowns, reducing known-defect recall from 5/5 to
0/5. The remaining fix claims were not displayed, but their partial runs do not
prove complete zero-alert outcomes. The comparison was inconclusive, and the
five high-impact misses independently failed the promotion rule. Commit
`9878e7c` restores the original prompt. Both batches and their adjudications
remain in durable history.

## Model comparison

The fixed-prompt development comparison ran five repeats over all 12 snapshots
for each route. All 180 observations reached terminal states. The retained
incompleteness is included below.

| Route | Complete / partial / truncated | Known defects found | Displayed false positives on normal or fix cases | Settled input / output tokens | Median wall time (range) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Primary: `deepseek-v4.1-flash` / `deepseek-v4.1-flash` | 56 / 2 / 2 | 20/20 | 5/40 | 1,690,438 / 131,108, with 2 unknown-usage runs | 34,468 ms (11,093–130,981) |
| Candidate: `claude-haiku-5-5` / `claude-haiku-5-5` | 56 / 4 / 0 | 20/20 | 14/40 | 2,542,986 / 116,051 | 23,363 ms (7,492–41,075) |
| Tiered: `deepseek-v4.1-flash` / `claude-haiku-5-5` | 60 / 0 / 0 | 20/20 | 4/40 | 1,818,366 / 126,432 | 29,992 ms (11,964–81,158) |

All three routes found the 20 known defect instances. The primary route retains
two budget-truncated and two partial observations; the candidate retains four
partial observations. The tiered route completed all 60 observations. Both
challenger comparisons are **inconclusive** because the primary baseline has
incomplete execution and unknown usage. The observed latency and false-positive
differences do not override that gate. The frozen fallback selected primary.
The ranges overlap, so these medians do not establish a latency winner. At
preregistration the machine had 8 logical cores and load averages of
2.33/2.69/2.29. Route order rotated by repeat and only one review ran at a time.
Separate single-review profiles completed with 7–9 model requests and about
4.5–5.0 seconds of sampled worker CPU in 26–38 seconds of wall time. This
indicates that request, SDK, or tool waits dominate worker CPU, but does not
isolate a service-level bottleneck. No latency or cost advantage is claimed.
No monetary cost is reported because dated prices are unavailable.

## Independent acceptance

The selected route ran all 12 independent acceptance snapshots three times,
for 36 observations. All 36 completed with settled usage. The four known
high-impact defects were reported in all three repeats (12/12); the 24 normal
and fixed observations produced no displayed findings. Thirteen candidate
claims were adjudicated: 12 true positives and one undisplayed false positive
that described a correct fix as a regression. There are no pending or
undecidable claims, unknown-usage runs, or verification false kills.

The independent reducer passed and confirmed the report digest after batch
scratch deletion and reconstruction from durable journals. The acceptance set
is now marked observed. Any future tuning needs a new retained acceptance
scenario for formal confirmation. The adjudication basis is the fixed source,
business rules, and Java oracle; this result does not claim independent human
review.

## Verification and retained evidence

`bun run verify` passed typecheck, the test suite, SDK and Java smoke checks,
CLI, snapshot, and history checks. The targeted command
`bun run verify --area runtime --area orchestration --area eval --area github`
passed all five verification groups, including the offline Action journeys.
`bun run verify doctor` passed the pinned toolchain checks.

Reports for the baseline, prompt treatment, three model routes, and acceptance
were rebuilt after deleting their batch scratch directories. Each rebuilt
`inputsDigest` matched its original report. Independent reducers passed for
all six batches and scanned 290 retained evidence files for active secrets.

| Batch | ID | Report `inputsDigest` |
| --- | --- | --- |
| Prompt baseline | `b017eb3b-6535-4165-826c-b8d74a4d7f4d` | `450b8b7953d3b65248dc7f0eb963cf9670bbdf884c633cfbe1ab516de77e4271` |
| Prompt treatment | `4220e3aa-1fc4-4a9f-bf7f-fde78b20b081` | `981b300ffd82b445d055e70f0459d3cf448c2edbb86a8266689e0cbc12406761` |
| Primary route | `2355b1b4-bf54-4253-b50c-7137decae8ad` | `308f56bf63ca9287f2d4989f09227d57ad40415d11b280cb4a22236d9e9eec21` |
| Candidate route | `bbb3ceac-a8c8-4b70-bff7-2e0a54e7eea5` | `452b337730c8765db56c67b670fc852cf794322693ba169805e34b30571c9d23` |
| Tiered route | `71974e64-bf78-4aa7-80bb-0c6c7974fa22` | `65155402d0bd50e2f4c6cf5a349506d164738d40f834629166ab34e37de2a122` |
| Acceptance | `99b496bb-1d19-4ead-a8b2-72f1d8760a3f` | `9ec1e2f3dbe0e39fa1eedc62b2a718a239f89386881d7dea9192309aac17ac6f` |
