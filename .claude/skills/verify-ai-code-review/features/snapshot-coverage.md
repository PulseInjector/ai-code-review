# Snapshot Coverage

Snapshot coverage tells users which tracked files were prepared from the selected revisions, and whether the review result is complete. Incomplete material is one cause of a partial result; candidate accounting, publication caps, read-budget exhaustion, and pending tool pages are others.

## Sub-features

- `snapshot-fixed` reads committed blobs rather than working-tree content.
- `snapshot-scope` selects an incremental discovery range only from a complete checkpoint that matches the frozen base, merge base, fingerprint, available history, and ancestry.
- `snapshot-excluded` records separate policy exclusions and incomplete material with reasons.
- `status-derivation` decides `complete` versus `partial` from every coverage dimension, with informational notes and policy exclusions kept separate.

## How to get to it (user POV)

- Run the `review` CLI with explicit `--base`, `--head`, and a new `--out` directory.
- Inspect the resulting `manifest.json`, `result.json`, `report.md`, `coverage.json`, `tool-trace.json`, and `material/` directory.

## Driving it with the verification CLI

Preconditions:

- `bun run verify doctor` passes.
- No live model configuration is required; the journey uses a local request-counting endpoint.

- **Prepare revisions.** Run `bun run verify --area snapshot`. The harness commits a tracked note and a changed `.env.example`, then adds an uncommitted edit after recording `HEAD`.
- **Review.** The public CLI exits `0`, reports `skipped` with `all-paths-excluded`, and lists `.env.example` in `excludedPaths` with reason `security-policy`.
- **Prove fixed input.** The `material/head/notes.txt` contains committed content, not the subsequent working edit; the changed `.env.example` is absent from material. Git refs and status match the before-run state.
- **Prove no hidden model work.** The local endpoint request counter is zero and `sessions.json` is empty. Inspect `manifest.json` and `report.md` for matching exclusion and skipped status.
- **Prove status derivation.** `deriveReviewStatus` returns `complete` only when incomplete paths, unverified candidates, unpublished candidates, and stage errors are all empty and pending tool pages are zero. Candidates with missing or `unknown` verification remain unverified. A conclusive rejection leaves no coverage gap. Focus the newer rules with `bun test src/pr-contracts.test.ts src/report.test.ts` and the pending-page and read-budget cases in `src/pr-contracts.test.ts`.
- **Prove checkpoint scope.** `bun test src/state.test.ts src/context.test.ts` covers fallback precedence, missing Git objects, a force-pushed branch, patch source SHAs, same-head work, renames, and required old-finding files. `manifest.json` records the selected range, fingerprint inputs, fallback conditions, and patch source SHAs.

## Gotchas

- A fully included snapshot can still be `partial`: an incomplete changed file, an unverified candidate, a publication-cap overflow, an exhausted tool read budget, or a pending tool page each force it, even when the review command exits `0`.
- Never infer complete coverage from the findings list alone.
- A partial, failed, stale, or unconfirmed publication does not replace the last complete checkpoint. The next review starts from that checkpoint.
- A missing required finding file is incomplete even when the selected discovery range is empty.
- Informational notes do not force partial status. `coverage.json` carries `excludedPaths`, `incompletePaths`, `unverifiedCandidateIds`, `unpublishedCandidateIds`, and the notes; `tool-trace.json` carries the read-budget records. They are the direct evidence for the status derivation.
- This journey proves a known excluded path and fixed-snapshot behavior; size-limit cases remain covered by unit tests and live acceptance, not by this one CLI journey.

`src/git-blobs.test.ts` drives both batch framing modes, fragmented pipes, wrong object metadata, blocked input, saturated stderr, cancellation, and byte admission. `src/coverage.test.ts` checks force-rule precedence. `src/context.test.ts` checks base roots, head attribute attacks, fixed change intervals, and bounded read-ahead.
