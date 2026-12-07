# Fixed Java evaluation cases

The catalog in `evals/cases.json` defines eight scenario families and 24 review
ranges. Each family has a base, a defect commit, a normal alternative, and a
fix whose parent is the defect commit. The four development families and four
acceptance families cover distinct business conditions in the same four defect
categories. No family or leakage group crosses the split.

`bun run scripts/generate-java-eval.ts` regenerates the sources, patches, fixed
commit catalog, and truth files. Git author, committer, timestamp, hash format,
file modes, and line endings are fixed. The fixture builder copies only the
business Java paths listed in the catalog.

Labels are under `evals/labels/{dev,acceptance}/`. Behavioral assertions compile
from `evals/assertions/{dev,acceptance}/` against a disposable checkout. Neither
directory enters the generated repository or model material. Maintainer
attribution identifies the authorized agent. It does not claim independent
human participation. Reading the external oracle for engineering checks is
separate from executing acceptance cases against a model.

Run `bun run verify --area java` for fixed SHAs, all four oracle outcomes per
family, real fix diffs, split validation, and label-free material and prompts.
Prices remain unavailable until a dated, sourced entry is added to
`evals/prices.json`.

The initial catalog freezes known roots, not an exhaustive correctness claim.
C4 live evaluation found an additional `int` overflow in `dev-computed:fix`:
`charge(100_000_000, 31, 31)` returns `-38547332`. The external assertion under
`evals/assertions/regressions/proration-overflow/` preserves this discovery as
an engineering regression. It passes on the divide-first defect and widened
normal snapshots and fails on the multiply-first fix. The original small-input
oracle still proves that the intended truncation root was fixed. Completed
batches retain their original commits and truth digest; the overflow is a novel
confirmed TP and does not change their known-defect recall denominator. A future
truth revision needs a new digest and a new batch.
