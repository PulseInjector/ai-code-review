# Local history

Run `bun run verify --area history` for private root admission, multi-process
JSONL writes, crash tails, damaged-row quarantine, redaction, newest-first
queries, and safe dry-run/apply pruning. The CLI journey reviews an unchanged
temporary Git repository, deletes its output, and reads identical result and
configuration evidence from durable history. It makes no live model calls.

The subprocess fault checks run on the current operating system and filesystem.
Record that platform explicitly; macOS evidence does not prove Linux behavior.

Current journals use frame version 2. Version 1 frames fail closed and remain untouched. History validates five-category usage, returned read spans, candidate occurrence identities, and reserved salvage and breaker evidence independently from runtime domain types.

`bun test src/cli.test.ts src/local-store.test.ts` also drives `history telemetry`.
It proves empty-store reads create nothing, date/timestamp validation is strict,
all review shards are scanned beyond the normal history limit, inclusive UTC
filtering works, and incomplete tails remain byte-for-byte unchanged. Frame 2
retains active accepted-output salvage and breaker evidence with explicit cap
flags; older frames still fail closed.
