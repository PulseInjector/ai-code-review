# Snapshot coverage

Snapshot coverage tells you which tracked files the selected revisions prepared and whether the review result is complete. Incomplete material is one cause of a partial result. Candidate accounting, publication caps, an exhausted read budget, and pending tool pages are others.

## Sub-features

- `snapshot-fixed` reads committed blobs, not working-tree content.
- `snapshot-scope` selects an incremental discovery range only from a complete checkpoint that matches the frozen base, merge base, fingerprint, available history, and ancestry.
- `snapshot-excluded` records policy exclusions and incomplete material as separate lists with reasons.
- `status-derivation` decides `complete` or `partial` from every coverage dimension. Informational notes and policy exclusions stay separate.

## How to get to it (user POV)

- Run the `review` CLI with explicit `--base`, `--head`, and a new `--out` directory.
- Inspect the resulting `manifest.json`, `result.json`, `report.md`, `coverage.json`, `tool-trace.json`, and `material/` directory.

## Driving it with the verification CLI

Preconditions:

- `bun run verify doctor` passes.
- No live model configuration is required. The journey uses a local request-counting endpoint that rejects every request.

- **Prepare revisions.** Run `bun run verify --area snapshot`. The harness commits a tracked note and a changed `.env.example`, then adds an uncommitted edit after recording `HEAD`.
- **Review.** The public CLI exits `0`, reports `skipped` with `all-paths-excluded`, and lists `.env.example` in `excludedPaths`. `src/coverage.test.ts` proves the path classification rules, including `security-policy` exclusions for sensitive input.
- **Prove fixed input.** `material/head/notes.txt` holds the committed content, not the working edit. The changed `.env.example` is absent from material. Git refs and status match the before-run state.
- **Prove no hidden model work.** The endpoint request counter is zero and `sessions.json` is empty. `manifest.json` and `report.md` show the matching exclusion and skipped status.
- **Prove status derivation.** `deriveReviewStatus` returns `complete` only when incomplete paths, unverified candidates, unpublished candidates, stage errors, and pending tool pages are all empty. A candidate with missing or `unknown` verification stays unverified. A conclusive rejection leaves no coverage gap. `bun test src/pr-contracts.test.ts src/report.test.ts` covers these rules, including six verified keeps reduced to five published candidates and pending tool pages.
- **Prove read-budget handling.** An exhausted read budget can reach status derivation as an incomplete path with reason `runtime-limit` or as a stage error. `src/pr-contracts.test.ts` proves the incomplete path forces `partial` and that relabeling the result `complete` is rejected.
- **Prove checkpoint scope.** `bun test src/state.test.ts src/context.test.ts` covers fallback precedence, missing Git objects, a force-pushed branch, patch source SHAs, same-head work, renames, and required old-finding files. `manifest.json` records the selected range, fingerprint inputs, fallback conditions, and patch source SHAs.

## Gotchas

- A fully included snapshot can still be `partial`. An incomplete changed file, an unverified candidate, a publication-cap overflow, an exhausted read budget recorded as an incomplete path, or a pending tool page each forces it, even when the review command exits `0`.
- Never infer complete coverage from the findings list alone.
- A partial, failed, stale, or unconfirmed publication does not replace the last complete checkpoint. The next review starts from that checkpoint.
- A missing required finding file is incomplete even when the selected discovery range is empty.
- Informational notes do not force partial status. `coverage.json` carries `includedPaths`, `excludedPaths`, `incompletePaths`, `unverifiedCandidateIds`, `unpublishedCandidateIds`, and the notes. `tool-trace.json` carries the read-budget records. Both are direct evidence for the status derivation.
- This journey proves a known excluded path and fixed-snapshot behavior. Unit tests and live acceptance cover size-limit cases; this one CLI journey does not.

`src/git-blobs.test.ts` drives both batch framing modes, fragmented pipes, wrong object metadata, blocked input, saturated stderr, cancellation, and byte admission. `src/coverage.test.ts` checks force-rule precedence. `src/context.test.ts` checks base roots, head attribute attacks, fixed change intervals, and bounded read-ahead.
