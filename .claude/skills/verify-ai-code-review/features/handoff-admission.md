# Handoff admission

Admission is the publisher's defense against a corrupted, stale, or forged handoff package. It re-reads the active workflow attempt and artifact receipt, requires an exact two-file package with a matching byte digest, validates strict version 4 schemas and canonical serialization, and rechecks identity, attempt, product provenance, the fixed-snapshot merge base, and citations before any comment mutation. A rejected package causes zero publish writes.

## Sub-features

- `admission-shape` requires exactly `review-result.json` and `run-manifest.json`, each a regular single-link file, within the 32 KiB manifest and 512 KiB result caps.
- `admission-identity` matches repository, PR, run, attempt, and the fixed run URL against the expected Actions context.
- `admission-provenance` recomputes the product source and prompt hashes from the installed files and requires the manifest to match.
- `admission-citations` checks every finding anchor and supporting citation. A head-side `changeLocation` must lie in `changedHeadPaths`. A merge-base-side `changeLocation` must overlap a deleted interval recorded for its path at the merge base. Supporting citations and evidence must resolve to a fixed source file on their side with an in-range span and a matching excerpt. They need no changed path or anchor. Citation sources have an 8 MiB per-file and 16 MiB aggregate cap.
- `admission-receipt` requires one unexpired exact-name artifact receipt for the current run.

## How to get to it (user POV)

- Admission runs inside `bun run review -- publish --repository <owner/name> --pr <number> --package <handoff-dir> --review-job-result <result>`. The dispatcher builds the production dependencies and calls `publishReview`, which calls `admitHandoff`. Admission is not user-invoked alone.
- Its verdict appears as `publication.kind` in the evidence `publish-result.json` and in the process exit code.

## Driving it

Preconditions:

- `bun run verify doctor` passes.
- `bun run verify --area github` runs the GitHub-area test files plus the composite-equivalent Action runner. Those files cover the Action, PR review, handoff, publisher, comment, feedback, churn, state, and workflow paths. The admission unit tests call `admitHandoff` directly with an in-memory reader. The publish dispatcher test covers the command path.

- **Valid admission.** The tests build a package with `writePrHandoff`, admit it against a matching in-progress workflow and one exact-name unexpired receipt, and assert `{ kind: "valid" }` with the expected result digest.
- **Mutation cases.** The tests reject an extra file, a symlink, an oversized file, corrupted result bytes, mismatched identity or attempt, duplicate or wrong-run receipts, and a completed workflow. Inspect each test's assertions for the checked failure kind or code. The publish tests require zero writes for mismatched and inactive attempts.
- **Deleted anchors.** `src/handoff.test.ts` admits a merge-base `changeLocation` that overlaps a recorded deleted interval and rejects the same anchor when the interval moves.
- **Idempotent repeat.** An identical already-committed package returns success without a rewrite; conflicting bytes reject without replacement.

## Gotchas

- The manifest's `result.sha256` must equal the SHA-256 of the exact `review-result.json` bytes including the trailing newline, and `result.bytes` must equal the byte length.
- Both files must re-serialize byte-identically with UTF-8, LF, two-space JSON, and a trailing newline.
- The source also rejects hard links, expired receipts, a mismatched product commit, and a head-side `changeLocation` outside `changedHeadPaths`. The area does not construct those mutations, so a passing run does not prove those individual guards.
- A reviewed outcome requires a non-null capture with a merge base, a non-null config record, and routing that matches its fingerprint. Every Actions manifest requires a non-null routing record, whatever the outcome.
- The expected run URL is the fixed `/actions/runs/<runId>` route. The review execution context stores the un-attempted URL, while the comment state later uses the attempt-qualified route.
- Product identity comes from the fixed Action context and installed files, never from the package. Publish requires `REVIEW_PRODUCT_COMMIT`, absolute `GITHUB_ACTION_PATH` and `REVIEW_PRODUCT_DIRECTORY`, and both real paths must equal the installed product directory.
- A missing artifact is separate from rejection. Publish writes a bounded `artifact-missing` failure note and exits `1`.
