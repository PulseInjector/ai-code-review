# Runtime Checks

The runtime runs an isolated SDK worker under a shared phase plan, bounds tool reads and the 600-second review budget, gates model requests through a retry and admission policy, and records cleanup, usage, and request-ledger state for review runs.

## Sub-features

- `runtime-rechecks` freezes the due list, runs batches of at most four, validates current-head evidence, and records each missing result.
- `runtime-timeout` stops a stalled worker within the configured deadline.
- `runtime-cleanup` closes SDK hosts, records `hostClosed`, `forced`, and `closeFailure`, and leaves no worker process group; forced termination sets usage to `unknown`.
- `runtime-proxy` inherits the operator's uppercase and lowercase `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, and `NO_PROXY` settings while keeping isolated home and configuration directories. Proxy values stay out of run inputs and configuration artifacts.
- `runtime-submission` requires an accepted phase-specific tool result for discovery, verification, and rechecks. It validates snapshot evidence, rejects wrong-phase or conflicting results, and retains bounded submission traces.
- `runtime-request-policy` admits requests only while phase time remains, caps a logical call at three wire attempts within 60 seconds, applies deterministic retry delays, disables model-request redirects while allowing SDK dependency redirects, blocks standalone `generate`, and records a bounded request ledger.
- `runtime-specialists` uses one shared event subscription, immutable session registration, per-session prompt acceptance, independent discovery cancellation, and a shared read budget.
- `runtime-recovery` identifies an accepted prompt from the durable message list in the same session after a lost response. It never resubmits the accepted prompt.
- `runtime-live-review` runs discovery and verification against the configured model.

## How to get to it (user POV)

- Run `bun run verify --area runtime` for the local worker, timeout, SDK, request-policy, and scripted-provider checks, including old-finding rechecks.
- Run `bun run verify` for the full local suite, which also includes the request-policy and scripted-provider tests.
- Run `bun run verify --live` for the model smoke and three-case review acceptance.
- Run `bun run verify doctor --live` to check model settings are present and parseable.

## Driving it with the verification CLI

Preconditions:

- `bun run verify doctor` passes for local runtime tests.
- Live checks require all four `REVIEW_MODEL_*` values from `ENVIRONMENT.md`; model connectivity is confirmed only by `--live`.

- **Local timeout.** Run `bun run verify --area runtime`. The stalled local endpoint must receive a request, worker status must be `timeout`, usage must be `unknown`, the credential sentinel must not appear in artifacts, and the process group must be gone. The same area runs `smoke:sdk`; it must report a passed lifecycle and clean host close.
- **Proxy and result submission.** The worker-process tests route a real worker through a loopback proxy and exercise malformed, mismatched, duplicate, conflicting, wrong-phase, prose-only, and truncated results. They also check required tool choice and the step cap.
- **Policy checks.** The area command runs both request-policy and scripted-provider tests. They cover admission gating, the three-attempt cap, retry delays, the ledger cap, model and dependency redirect handling, compaction, title calls, blocked `generate`, and same-session recovery.
- **Live phases.** Run `bun run verify --live`. It runs `smoke:model`, then acceptance cases for defect, guarded, and incomplete coverage. Confirm the case statuses and retained reports; a failed model smoke causes acceptance to be skipped.

## Gotchas

- `doctor --live` does not make a network request and does not validate provider credentials. Its model-settings check runs only when every earlier doctor check passes first.
- Live tests can incur provider charges and must not run as part of the default local suite.
- Timeout usage must remain unknown when a request is interrupted before the SDK settles the terminal turn.
- Request admission, retry classification, retry caps, delay selection, and phase deadlines have a separate TLA+ gate in the `verify-request-policy` skill. Run `bun run scripts/check-request-policy-model.ts` after changing `src/runtime/request-policy.ts` or the deadline set. Surfaces the model excludes, such as provider response duration, compaction, title and `generate` calls, redirects, and ledger capacity, are covered by the TypeScript tests above, not by the model.

## Specialist concurrency

`bun run verify --area orchestration` drives three installed SDK sessions against
loopback providers. It proves overlapping requests, surviving peers after invalid
output or `SIGUSR2`, fatal authentication cancellation, six-step trivial review,
512 KiB aggregate and 32 KiB tool caps, and per-session pending-page ownership.
The parent independently validates specialist outputs and recomputes candidate
IDs, deduplication, and admission order before validating verification output.
Replay retains per-session `submissions`, model IDs, read bytes by phase,
wall time, and summed session work.

## Total settled usage

The runtime regression supplies both uncached input and cache read/write
counters, plus visible output and reasoning. It checks phase and aggregate
usage, including sessions with zero uncached input and zero visible output.
Live model comparisons use these totals and remain separate from this proof.

Segment 6 adds installed-SDK deadline salvage, forced supervisor recovery,
post-acceptance citation/content-filter failures, and concurrent shared-breaker
checks. The runtime-tests subprocess uses the same 300-second verification
allowance as the full suite so deliberate deadline waits can settle. This test
runner allowance does not change any product phase or request deadline.
