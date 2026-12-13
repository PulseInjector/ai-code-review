# Discovery orchestration

Run `bun run verify --area orchestration` after `bun run verify doctor`. The journey uses the installed SDK and loopback providers, with zero live calls.

## Planning

`planDiscovery` classifies the fixed snapshot before any model work. A partial context forces the `full` tier. A docs-only change with no rename or delete is `trivial`. At most two code files with at most 60 changed lines, complete patch statistics, and no rename or delete is `lite`. Every other case is `full`. Trivial changes still receive model review; the tiered policy uses a six-step monolithic session for them. Lite changes keep monolithic review. A forced-specialist policy always selects the three roles: boundary, logic, and contract. The tiered policy selects them only for the full tier.

## Merge

Specialist candidates merge round-robin in registry order (boundary, logic, and contract) and in canonical candidate order inside each role. The merge deduplicates by change location and normalized root cause, keeps every origin for exact duplicates, admits at most eight candidates, and retains capped candidates with their origins in the merge evidence. Completion order does not change the admitted set. Incomplete roles stay explicit with a cause.

## Runtime

Runtime tests start three requests together and preserve completed peers after a role failure or a discovery-group signal. Authentication failure stops discovery before verification. The sessions share a 512 KiB read ceiling, a 32 KiB per-read cap, a request ledger, and a breaker scoped to the validated route. One session cannot clear another session's unread page. The parent independently merges specialist output, recomputes candidate IDs, deduplication, and admission order, and rejects verification that refers to a different candidate merge.

## Control B

`bun run verify --area eval` runs Control B through the public CLI path. It freezes three arms and three repeats before any request, keeps separate physical run IDs, scans every request for controller-only labels, and reconstructs the report after batch output deletion. Live quality evidence uses `evals/configs/control-b.json` separately.

## Driving it

- `bun run verify --area orchestration` runs `src/orchestration.test.ts`, `src/discovery.test.ts`, and `src/runtime/specialists.test.ts`.
- The pure planning and merge tests run without a model.
- The specialist tests use loopback providers and the installed SDK.
