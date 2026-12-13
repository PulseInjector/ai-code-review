# Runtime checks

The runtime runs an isolated SDK worker under a shared phase plan. It bounds tool reads and the 600-second review budget, gates model requests through a retry and admission policy, and records cleanup, usage, and request-ledger state.

## Sub-features

- `runtime-rechecks` freezes the due list, runs batches of at most four, validates current-head evidence, and records each missing result.
- `runtime-timeout` stops a stalled worker within the configured deadline.
- `runtime-cleanup` closes SDK hosts, records `hostClosed`, `forced`, and `closeFailure`, and leaves no worker process group. Forced termination sets usage to `unknown`.
- `runtime-proxy` inherits the operator's uppercase and lowercase `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, and `NO_PROXY` settings while keeping isolated home and configuration directories. Proxy values stay out of run inputs and configuration artifacts.
- `runtime-submission` requires an accepted phase-specific tool result for discovery, verification, and rechecks. It validates snapshot evidence, including merge-base citations against recorded deleted anchors, rejects wrong-phase or conflicting results, and retains bounded submission traces.
- `runtime-request-policy` admits a request only while its phase has time for the attempt and its 15-second send admission. Each wire attempt gets a fresh 60-second request deadline, capped by the phase deadline. A logical call has at most three wire attempts. Retries wait 1,000 ms then 2,000 ms, or longer for `Retry-After`. The policy disables model-request redirects while allowing SDK dependency redirects, blocks standalone `generate`, and records a bounded request ledger.
- `runtime-breaker` shares one process-local breaker per validated route, opens it after three qualifying failures in 30 seconds, and closes a half-open probe only after a successful body.
- `runtime-specialists` uses one shared event subscription, immutable session registration, per-session prompt acceptance, independent discovery cancellation, and a shared read budget.
- `runtime-recovery` identifies an accepted prompt from the durable message list in the same session after a lost response. It never resubmits the accepted prompt.
- `runtime-live-review` runs discovery and verification against the configured model.

## How to get to it (user POV)

- Run `bun run verify --area runtime` for the local worker, timeout, SDK, request-policy, and scripted-provider checks, including old-finding rechecks.
- Run `bun run verify` for the full local suite, which also includes these checks.
- Run `bun run verify --live` for the model smoke and three-case review acceptance.
- Run `bun run verify doctor --live` to check that the model settings are present and parseable.

## Driving it with the verification CLI

Preconditions:

- `bun run verify doctor` passes for local runtime tests.
- Live checks require the three required settings (`REVIEW_MODEL_BASE_URL`, `REVIEW_MODEL_ID`, and `REVIEW_MODEL_API_KEY`). `REVIEW_MODEL_PROVIDER_ID` and `REVIEW_VERIFICATION_MODEL_ID` are optional. Only `--live` proves model connectivity.

- **Local timeout.** Run `bun run verify --area runtime`. The stalled local endpoint must receive a request, worker status must be `timeout`, usage must be `unknown`, the credential sentinel must not appear in artifacts, and the process group must be gone. The same area runs `smoke:sdk`; it must report a passed lifecycle and a clean host close.
- **Proxy and result submission.** The worker-process tests route a real worker through a loopback proxy and exercise malformed, mismatched, duplicate, conflicting, wrong-phase, prose-only, and truncated results. They also check required tool choice and the step cap.
- **Policy checks.** The area runs `src/runtime/request-policy.test.ts` and `src/runtime/scripted-provider.test.ts`. They cover admission gating, the three-attempt cap, fresh per-attempt deadlines, retry delays and `Retry-After`, the ledger cap, model and dependency redirect handling, compaction, title calls, blocked `generate`, same-session recovery, and the shared route breaker.
- **Live phases.** Run `bun run verify --live`. It runs `smoke:model`, then acceptance cases for defect, guarded, and incomplete material. Confirm the case statuses and retained reports. A failed model smoke causes acceptance to be skipped.

## Gotchas

- `doctor --live` does not make a network request and does not validate provider credentials. Its model-settings check runs only when every earlier doctor check passes.
- Live tests can incur provider charges and must not run in the default local suite.
- Timeout usage must remain unknown when a request is interrupted before the SDK settles the terminal turn.
- Request admission, retry classification, retry caps, delay selection, and phase deadlines have a separate TLA+ gate in the `verify-request-policy` skill. Run `bun run scripts/check-request-policy-model.ts` after changing `src/runtime/request-policy.ts` or the deadline set. The model does not cover provider response duration, compaction, title and `generate` calls, redirects, or ledger capacity. The TypeScript tests above cover those surfaces.

## Deadline salvage and recovery

Validated structured output is saved at acceptance. A phase timeout can retain that output for remaining verification or a partial report. The session stays timed out, unsettled usage stays unknown, and no complete checkpoint advances. Conflicting output, invalid citations, and content-filter failures cannot salvage. After a forced supervisor kill, recovery reads only accepted output from the atomic progress file.

The runtime test command gets a 300-second runner allowance so deliberate deadline waits can settle. This runner allowance does not change any product phase or request deadline.

## Route breaker

One process-local breaker is shared by sessions with the same validated provider, endpoint, and model. Three transport, timeout, or server-error failures in 30 seconds open the route for 30 seconds. HTTP 429 retains retry pacing without counting toward the threshold. An open route rejects a send without consuming a wire attempt. At cooldown expiry, one request probes the route.

A probe closes only after its body reaches EOF without a failure class. Two paths can close it. The next model request closes an EOF-complete probe before that request sends. Session settlement closes the same EOF-complete probe at final settlement. Header receipt alone does not close the probe. A probe that reaches EOF with a transport or invalid-output failure cannot close at either path. Session cancellation, request abort, or stream cancellation releases the probe as unsuccessful and starts a fresh 30-second cooldown. Other CLI processes start with independent closed breakers.

## Specialist concurrency

`bun run verify --area orchestration` runs three installed SDK sessions against loopback providers. It proves overlapping requests, surviving peers after invalid output or `SIGUSR2`, fatal authentication cancellation, a six-step trivial review, the 512 KiB aggregate and 32 KiB per-read caps, and per-session pending-page ownership. The parent validates specialist outputs and recomputes candidate IDs, deduplication, and admission order before validating verification output. Replay retains per-session submissions, model IDs, read-budget records, and session timing.

## Total settled usage

The runtime regression supplies both uncached input and cache read and write counters, plus visible output and reasoning. It checks phase and aggregate usage, including sessions with zero uncached input and zero visible output. Live model comparisons use these totals and remain separate from this proof.
