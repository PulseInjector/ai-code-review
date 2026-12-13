# Fixed Java evaluation cases

The catalog in `evals/cases.json` defines eight scenario families and 24 review
ranges. Each family covers one business condition in one of four defect
categories: cross-file null handling, condition branching, return-field
compatibility, and computed results. The four development families and four
acceptance families cover different business conditions in the same four
categories. No family or leakage group crosses the split.

Each family has checked-in sources under
`fixtures/java-eval/{dev,acceptance}/<family>/`. `base/` holds the business Java
files. `defect.patch` applies to the base, `fix.patch` to the defect,
`normal.patch` to the base, and `persist.patch` to the defect. The persist commit
adds a harmless comment and still fails the behavioral oracle. It supports
`persists` follow-up checks, and the defect-to-fix range supports `addressed`
checks. `commits.json` records the five expected commit SHAs.

The fixture builder in `src/fixtures/java-eval.ts` copies only the business Java
paths listed in the catalog and replays the patches. Git author and committer are
`AI Code Review Fixture <fixture@example.invalid>`, both timestamps are
`2001-01-01T00:00:00Z`, the hash format is SHA-1, file modes are `0644`, and
line-ending conversion is off. The built commits equal `commits.json` and the
catalog.

`bun run verify --area java` checks this fixture. It builds each family, runs the
external oracle at the base, defect, normal, fix, and persist commits, and
requires failure at the defect and persist commits and `JAVA_EVAL_ORACLE_OK` at
the other three. The area also checks that all 24 ranges have changed files
within the listed sources, rejects a family or leakage group that crosses the
split, and confirms that labels and oracle sources stay out of model material
and prompts. The catalog and truth schemas are version 2 and reject version 1.
The development truth digest stays frozen, and observed acceptance truth digests
stay in `observedTruthDigests`. The separate review and lifecycle fixtures run
in the same area.

Labels are under `evals/labels/{dev,acceptance}/`. Behavioral assertions compile
from `evals/assertions/{dev,acceptance}/` against a disposable checkout. Neither
directory enters the generated repository or model material. Maintainer
attribution identifies the authorized agent. It does not claim independent human
participation. Reading the external oracle for engineering checks is separate
from executing acceptance cases against a model.

The evaluator digest covers every file under `fixtures/java-eval/`, including
this README. Re-freeze the registry before a new experiment. A stale digest stops
evaluation, and completed batches keep the digest they recorded.

Prices remain unavailable until a dated, sourced entry is added to
`evals/prices.json`.

The catalog freezes known roots, not an exhaustive correctness claim. An
additional `int` overflow remains in `dev-computed:fix`:
`charge(100_000_000, 31, 31)` returns `-38547332`. The external assertion under
`evals/assertions/regressions/proration-overflow/` preserves this overflow as an
engineering regression. It passes on the divide-first defect and widened normal
snapshot and fails on the multiply-first fix. The original small-input oracle
still proves that the intended truncation root was fixed.
