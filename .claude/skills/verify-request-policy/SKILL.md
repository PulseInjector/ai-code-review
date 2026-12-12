---
name: verify-request-policy
description: "Model-check retry and deadline behavior in the OpenCode model-request policy. Use after changes to request admission, retry classification, retry limits, delay selection, or phase deadlines."
---

# Verify request policy

Use this check after changing the request policy, its deadline inputs, or SDK hook ordering. Run from the repository root.

## Run the checks

1. Read the code mapping below. Compare any changed branch with its model action before running the check.
2. Run the model, real-hook tests, and sensitivity mutations:

   ```sh
   bun run scripts/check-request-policy-model.ts
   ```

3. If the deadline plan, caller, transport, or SDK integration changed, also run the installed runtime checks:

   ```sh
   bun run verify doctor
   bun run verify --area runtime
   ```

The runner downloads the official TLA+ Tools `1.7.4` jar when needed, checks its published SHA-1 checksum, and caches it outside the repository. TLC uses one worker. The runner checks that the model's 15-second admission and 60-second request constants match production defaults before running either normal configuration.

Require both serial configurations, the concurrent-session configuration, and
the breaker configuration to pass. Require twelve model mutations to violate
`PolicyInvariant` with their expected evidence. Require the original
request-policy tests to pass and nine disposable product mutations to fail
their named real-hook tests. A nonzero exit from an expected mutation is evidence that the check detects that defect. The runner exits nonzero if any result differs from its expectation.

The printed evidence directory retains `summary.json`, all `.out` files, the exact model inputs, and the disposable source copies. The runner never edits the product checkout. Read a counterexample as a sequence of hooks, error returns, clock ticks, and backoff completion. Replay an unexpected counterexample against the real code before calling it a product bug. Fix an impossible model step instead of weakening the property.

## Properties and harm

`PolicyInvariant` requires all of the following:

- A logical call sends at most three requests, and every retry has an approval.
- Every send leaves at least 15 seconds before its fresh per-attempt deadline and immutable session deadline.
- A retry approval follows a retryable error and leaves room for its delay and admission window.
- A retry waits at least its configured delay and the representative `Retry-After` value.
- Each retry gets a fresh 60-second attempt deadline, bounded by the immutable session deadline. An old session preserves its registered stage deadline when another session starts.

Extra requests waste provider cost. An attempt deadline above the registered session deadline allows work beyond the phase budget.

The previous production admission minimum was 2 seconds. Segment 3 changed it to 15 seconds and introduced a sticky 60-second logical-call deadline in commit `66c01979057067f8238df922379d86540728e587`. Segment 5 replaces that bound with a fresh 60-second deadline for each attempt, inside the immutable session deadline. The attempt cap, retry classification, and 1-second and 2-second base delays remain unchanged.

## Model and code mapping

The serial model describes one primary call after explicit registration, starting at its first `model.request` hook. Synchronous hook decisions are indivisible model steps. Error delivery, backoff completion, and clock changes are separate steps.

| Model action or value | Code owner and meaning |
| --- | --- |
| `ModelRequest` | [`modelHook` and `phaseFor`](../../../src/runtime/request-policy.ts) capture the immutable session phase and preserve the slot for an approved retry. |
| `SendRequest` and `RejectRequest*` | `requestHook` computes a fresh `min(now + requestMs, sessionDeadline)` for every wire attempt, checks the cap and admission window, then checks retry approval. A send increments the attempt and consumes the approval. `RejectAdmission` and `RejectUnapprovedRetry` model the other refusals. |
| `ReturnError` | The environment delivers a representative error to the retry hook. Provider parsing is outside the model. |
| `RejectNonRetriable`, `RejectRetryCap`, `RejectRetryDelay`, `RejectRetryDeadline`, and `ApproveRetry` | `retryHook` makes these decisions in code order. Approval records a delay without advancing time. |
| `Tick` and `FinishBackoff` | Time passes independently before, during, and after SDK backoff. `requestHook` checks admission again after the retry's `modelHook`. |
| `AdvancePhase` | [`runRuntime`'s `runPhase`](../../../src/runtime/opencode-v227.ts) registers a later session while an old session can still receive a late hook. The old registration keeps its original deadline. |
| `SessionDeadline` and `AttemptDeadline` | The registration captures the minimum batch, stage, and analysis deadline. Each `http.request` computes `Math.min(now() + limits.requestMs, state.deadlineEpochMs)`; retry approval uses only the captured session deadline. |
| `Expire` and `ReturnSuccess` | Abstract transport expiry and response completion. [`modelTransportFetch`](../../../src/runtime/request-policy.ts) supplies the absolute deadline to fetch. Actual header, body, and abort behavior require runtime tests. |
| `AdmissionSeconds` and `RequestSeconds` | [`requestLimits`](../../../src/budget-policy.ts) owns the defaults. The runner checks their millisecond equivalents and `MODEL_ADMISSION_MS`. |
| `MaxAttempts`, `RetryDelay2`, and `RetryDelay3` | `MAX_ATTEMPTS` and `RETRY_DELAYS_MS`. The real-hook tests check these private constants through observable behavior. |
| `Errors` and `IsRetriable` | `isRetriableRequestError`, including explicit non-retryable type precedence over an otherwise retryable HTTP status. |

[`budget.ts`](../../../src/budget.ts), [`budget-policy.ts`](../../../src/budget-policy.ts), [`runtime/contracts.ts`](../../../src/runtime/contracts.ts), and [`worker-process.ts`](../../../src/runtime/worker-process.ts) construct or transport the deadline inputs. Read changes there even when `request-policy.ts` is unchanged. No other production module writes the policy's slots or cached session phases at the sync commit.

The ghost booleans retain whether any send or approval violated the original bounds. They do not change the modeled policy's decisions. `DeadlineIdentity` separately requires every attempt deadline to stay within the captured session deadline.

## Bounds and assumptions

Time uses integer seconds. The request-bound configuration starts with a 90-second session deadline and a fresh 60-second attempt deadline, with a later phase ending at second 120. The phase-bound configuration starts with a 30-second session deadline and registers a later session with a deadline at second 90. Both check every reachable state within their finite clock ranges. Neither configuration truncates the search with a state constraint.

The earlier model used a six-unit abstract budget, or ten units for its cap mutation. These bounds now use explicit seconds and two independent deadlines. No bound was reduced. The three-attempt contract, 11 representative errors, and `Retry-After` values `{0, 3}` are retained. The deliberately broken cap configuration permits four attempts and a third backoff delay while retaining the required cap of three.

Assume the installed SDK's serialized primary hook order: `model.request`, `http.request`, an error, `retry`, backoff, then the next `model.request`. The installed scripted-provider tests check that integration. The model assumes the SDK's retry ordinal is the next attempt number. It does not check arbitrary malformed hook events.

`ConcurrentSessions.tla` checks two interleaved registered sessions with independent
logical calls, retries, deadlines, and responses, sharing a four-entry abstract
ledger. It uses representative boundary clock values from 0 to 90 seconds.
`PolicyInvariant` also checks immutable registration and exact per-session wire
accounting. A shared-registration mutation must fail. The two original serial
models retain their full integer-second bounds, eleven errors, and retry delays.
The smaller ledger is an explicit concurrency abstraction. The real-hook test
checks the production 256-entry cap; the installed runtime checks three concurrent
specialists and the shared 512 KiB read budget.

The formal checks exclude arbitrary session counts, multiple logical calls per
session, compaction, title and standalone generation, redirects, proxy behavior,
read bytes, transport cancellation timing, scheduler reservations, and SDK
internals. Installed runtime tests cover these concrete boundaries where stated.
A passing bounded model does not prove the excluded behavior.

The scripted-provider test also stalls the first attempt past a short configured request limit, then proves the SDK retries under a fresh attempt deadline while the phase still has time. `Expire` abstracts transport expiry; installed runtime checks cover the concrete abort and retry behavior.

## Sensitivity checks

The runner requires these intentional defects to fail:

| Defect | Required evidence |
| --- | --- |
| Permit a fourth attempt and its delay | TLC reaches `wireAttempts = 4` after `approvals = 3`. The copied product fails the fourth-wire-attempt test. |
| Let an attempt deadline exceed the registered session deadline | TLC reaches `attemptDeadline = 60` with a 30-second session deadline. The copied product fails the test that each retry gets a fresh request deadline bounded by its phase. |
| Read the current phase again for an old session | TLC changes the captured deadline from second 30 to second 90. The copied product stops copying the registration and fails the late-session deadline test. |
| Finish backoff immediately | TLC records `delaySafe = FALSE`. Installed SDK backoff behavior is checked separately by the runtime suite. |
| Share one registration across concurrent sessions | The concurrent model violates immutable per-session registration. |
| Skip admission on retries | TLC sends attempt two with `admissionSafe = FALSE`. The copied product fails the post-backoff request-deadline test. |

Mutation replacements require exactly one source match. If a refactor breaks a replacement, update its mapping from the current code before rerunning. Never treat a failed mutation setup as a passing sensitivity check.

## Coverage record

- Sync commit: `2bcf822` (Segment 5 C1).
- Segment 5 proof: both serial models, the concurrent model, six model mutations, and four real-hook mutations pass. The per-attempt model replaces the old sticky logical-call deadline. Installed runtime checks pass with stalled header and stream retries, immutable session registration, and shared read limits.
- C6 proof: both serial models, the concurrent model, six model mutations, and four real-hook mutations pass.
- Previous sync commit: `5bdd14de7ec38b9103a9d34eb3c1691203a03088`.
- Previous recorded baseline: `d63f9a102a5451ba2ed5e785c05dfdcfdafbe916`. The model also changed in `66c01979057067f8238df922379d86540728e587`, without moving that baseline to the checked commit.
- Covered-code commits read since that baseline: `66c01979057067f8238df922379d86540728e587`, `cc95829408e283a6c01f52986b9309fdbddc5a30`, `0e51192afba78e8af1bb7ff9d438baf8e56c2a6e`, and `80278fa9b083decb1033ce8df86c1d4e0fa6483c`.
- The source at `3a620b9289527918f218621f75c343f36ef8fc9e` was checked first. Concurrent documentation-only commit `5bdd14de7ec38b9103a9d34eb3c1691203a03088` was then inspected and changes no covered source, model, or runner.
- Model files: `RequestPolicy.tla`, `RequestPolicy.cfg`, `RequestPolicy-phase.cfg`, `RequestPolicy-broken.cfg`, `ConcurrentSessions.tla`, and `ConcurrentSessions.cfg`.
- Runner: [`scripts/check-request-policy-model.ts`](../../../scripts/check-request-policy-model.ts).
- Maintenance outcome: **updated**. The old model passed on a stale description. The updated normal configurations and real hooks pass. All deliberate defects produce their expected failures. No product bug was found within this scope.

Move the sync commit only after comparing every covered change with the model and completing the checks above. Leave it unchanged if a check is blocked.

Segment 6 C2 source, models, real hooks, twelve model mutations, and nine
product mutations pass in the current checkpoint. The historical Segment 5
sync commit above remains the parent reference until this C2 checkpoint is
committed. Hosted acceptance is separate from this formal verification.

## Segment 6 breaker verification

`request-policy.ts` now owns a process-local map keyed by validated provider,
normalized endpoint, and model. Registration freezes the route and deadline.
The failure threshold is three within 30 seconds, followed by a 30-second
cooldown. Only transport, timeout, and server-error classes count. Retry-hook
classification preserves quota/auth/content-filter precedence over HTTP status.
Each wire record contributes at most once. An open route rejects admission
without adding a wire record. One expired-cooldown request owns the probe.
Body EOF plus successful session settlement closes it; headers do not.
Cancellation or a non-tripping probe failure releases ownership with cooldown.
Late failures from other sessions preserve an active half-open probe. Each breaker
mutation must show its specific false safety field in the counterexample.

The runner checks `CircuitBreaker.tla` in addition to both unchanged serial
bounds and the concurrent deadline model. The new model has three sessions,
two routes, five ledger entries, representative clock values, and transport,
rate-limit, and auth classes. It starts with two distinct recent transport
failures on route one, then explores threshold crossing, expiry, one probe,
success, failure, cancellation, repeated observations, and route isolation.
This prefix abstraction avoids multiplying the original retry model's complete
integer-second clock by the breaker state space. The existing serial model
retains all eleven error representatives and the three-attempt bound. The
breaker model allows at most two additional sends per session. Concrete hooks
prove empty-start threshold counting, window expiry, all failure classes,
response-body ordering, the full route tuple, and production limits.

The six breaker model mutations must violate `PolicyInvariant`: let 429 count,
admit two probes, count an attempt twice, mix route keys, or bypass its phase
deadline, or let a late non-probe failure evict an active probe. Five additional
disposable product mutations must fail their named real-hook tests for the first
four defects and probe eviction. The existing four product and six
model sensitivity checks remain required. Mutation setup failure is never a pass.

The `.agents/skills/verify-request-policy` directory is a relative symlink to
`.claude/skills/verify-request-policy`; both discovery paths expose the same
models, configuration, and instructions. No copied second source can drift.
