# Local history

Run `bun run verify --area history` for private root admission, multi-process JSONL writes, crash tails, damaged-row quarantine, redaction, newest-first queries, and safe dry-run and apply pruning. The area runs `src/redact.test.ts`, `src/local-store.test.ts`, and a CLI journey. It makes no model calls.

The CLI journey reviews an unchanged temporary Git repository, reports `history.kind: committed`, deletes the run output, and reads the run back with `history --run <runId>`. It asserts that `finished.evidence.result` deep-equals the result printed by the review and that `resultDigest` equals `hashJson(result)`. It separately asserts that `configuration.budgetPolicyVersion` is `segment-3-budget-v1`, and it requires no history issues. A match on the budget field alone would not pass this check. A prune preview with `--older-than 0d --keep-min 0` then exits `0`, reports `applied: false`, and plans one shard.

Current frames use version 2. Any other frame version is reported as `unsupported-version` and left untouched. History validates five-category usage, returned read spans, candidate occurrence identities, and active salvage and breaker evidence with its own wire schemas, independent of runtime domain types. Incomplete tails remain diagnostics; they cannot establish completed runs.

`bun test src/cli.test.ts src/local-store.test.ts` also drives `history telemetry`. It proves that an empty-store read creates no files, that date and timestamp validation is strict, that telemetry scans every review shard even beyond the normal query limit, that `--since` filtering is inclusive in UTC, and that incomplete tails remain byte-for-byte unchanged. Frame 2 retains active accepted-output salvage and breaker evidence with explicit cap flags.

The subprocess fault checks run on the current operating system and filesystem. Record that platform with the evidence. macOS evidence does not prove Linux behavior.

## Commands

```sh
bun run history -- --limit 20
bun run history -- --run <run-uuid>
bun run history -- prune
bun run history -- prune --older-than 90d --max-size 200MB --keep-min 20 --apply
```

`history prune` previews deletions by default. It deletes eligible whole review shards only with `--apply`, preserves the newest `keep-min` sealed shards and active writers, and never deletes evaluation journals. `REVIEW_HISTORY_DIRECTORY` selects an absolute root outside Git checkouts. The root must have no symlink components and private `0700` permissions. History survives deletion of a review's output directory. A successful review whose history cannot be committed exits `1` and reports `history.kind: failed`.
