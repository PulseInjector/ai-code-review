-------------------- MODULE RequestPolicy --------------------
EXTENDS Naturals, TLC
\* Segment 6: CircuitBreaker.tla composes route admission/completion separately.
\* These serial models retain the complete integer-second retry/deadline bounds.

CONSTANTS MaxAttempts, ExpectedAttemptLimit, AdmissionSeconds, RequestSeconds,
          InitialRemaining, LaterRemaining, RetryAfterValues,
          RetryDelay2, RetryDelay3, ExtraFourthDelay, RetryDelay4

\* Seconds; production milliseconds and fractional boundaries need real-hook tests.
ASSUME MaxAttempts \in 1..4 /\ ExpectedAttemptLimit = 3
ASSUME AdmissionSeconds = 15 /\ RequestSeconds = 60
ASSUME InitialRemaining \in {30, 90}
ASSUME LaterRemaining \in {InitialRemaining + 30, InitialRemaining + 60}
ASSUME RetryAfterValues = {0, 3}
ASSUME RetryDelay2 = 1 /\ RetryDelay3 = 2 /\ RetryDelay4 = 3
ASSUME ExtraFourthDelay \in BOOLEAN

Errors == {
  [kind |-> "provider.transport", status |-> 0],
  [kind |-> "provider.timeout", status |-> 0],
  [kind |-> "provider.rate-limit", status |-> 429],
  [kind |-> "provider.quota", status |-> 429],
  [kind |-> "provider.auth", status |-> 401],
  [kind |-> "provider.invalid-request", status |-> 400],
  [kind |-> "provider.content-filter", status |-> 0],
  [kind |-> "provider.internal", status |-> 500],
  [kind |-> "provider.internal", status |-> 404],
  [kind |-> "provider.unknown", status |-> 500],
  [kind |-> "provider.unknown", status |-> 404]
}
RetriableKinds == {"provider.transport", "provider.timeout", "provider.rate-limit"}
NonRetriableKinds == {
  "provider.auth", "provider.quota", "provider.free-limit", "provider.go-limit",
  "provider.budget-limit", "provider.model-budget-limit", "provider.chatgpt-limit",
  "provider.no-route", "provider.content-filter", "provider.invalid-output",
  "provider.invalid-request", "provider.unsupported-operation"
}
RetriableStatuses == {429, 500, 502, 503, 504, 529}
Phases == {"modelCall", "prepared", "inFlight", "retryHook", "backoff", "done"}
Outcomes == {"none", "success", "failed", "timeout", "retry-exhausted", "retry-refused"}
NoError == [kind |-> "none", status |-> 0]

VARIABLES s, wireAttempts, approvals
vars == <<s, wireAttempts, approvals>>
Max(a, b) == IF a >= b THEN a ELSE b
Min(a, b) == IF a <= b THEN a ELSE b
NextAttempt == s.lastAttempt + 1
SessionDeadline == IF s.sessionDeadline = 0 THEN s.activeDeadline ELSE s.sessionDeadline
AttemptDeadline == s.attemptDeadline
AttemptDeadlineForSend == Min(SessionDeadline, s.now + RequestSeconds)
IsRetriable(error) ==
  /\ error.kind \notin NonRetriableKinds
  /\ (error.kind \in RetriableKinds \/ error.status \in RetriableStatuses)
DelayFor(attempt, retryAfter) ==
  IF attempt = 2 THEN Max(RetryDelay2, retryAfter)
  ELSE IF attempt = 3 THEN Max(RetryDelay3, retryAfter)
  ELSE IF ExtraFourthDelay THEN Max(RetryDelay4, retryAfter) ELSE 0
HasDelay(attempt) == attempt = 2 \/ attempt = 3 \/ (attempt = 4 /\ ExtraFourthDelay)
RetryDelay == DelayFor(NextAttempt, s.pendingRetryAfter)
RetryEligible == IsRetriable(s.pendingError) /\ NextAttempt <= MaxAttempts /\ HasDelay(NextAttempt)

Init ==
  /\ wireAttempts = 0 /\ approvals = 0
  /\ s = [phase |-> "modelCall", lastAttempt |-> 0, retrying |-> FALSE, now |-> 0,
           pendingError |-> NoError, pendingRetryAfter |-> 0, lastDelay |-> 0,
           outcome |-> "none", activeDeadline |-> InitialRemaining,
           sessionDeadline |-> 0, attemptDeadline |-> 0, backoffUntil |-> 0,
           admissionSafe |-> TRUE, approvalSafe |-> TRUE, delaySafe |-> TRUE]

ModelRequest ==
  /\ s.phase = "modelCall"
  /\ s' = [s EXCEPT !.phase = "prepared",
             !.sessionDeadline = SessionDeadline,
             !.lastAttempt = IF s.retrying THEN s.lastAttempt ELSE 0]
  /\ UNCHANGED <<wireAttempts, approvals>>

\* opencode-v227.ts: runPhase advances the shared callback while an old session's
\* late hook may still run. Other sessions' requests and the ledger are excluded.
AdvancePhase ==
  /\ s.phase # "done" /\ s.sessionDeadline # 0 /\ s.activeDeadline = InitialRemaining
  /\ s' = [s EXCEPT !.activeDeadline = LaterRemaining]
  /\ UNCHANGED <<wireAttempts, approvals>>

\* request-policy.ts: requestHook. Ghost booleans remember violations at sends;
\* their promises use the ORIGINAL bounds, independently of the current guards.
SendRequest ==
  /\ s.phase = "prepared" /\ NextAttempt <= MaxAttempts
  /\ s.now + AdmissionSeconds <= AttemptDeadlineForSend /\ (NextAttempt = 1 \/ s.retrying)
  /\ wireAttempts' = wireAttempts + 1 /\ UNCHANGED approvals
  /\ s' = [s EXCEPT !.phase = "inFlight", !.lastAttempt = NextAttempt,
             !.attemptDeadline = AttemptDeadlineForSend,
             !.admissionSafe = @ /\ s.now + AdmissionSeconds <= Min(InitialRemaining, s.now + RequestSeconds),
             !.delaySafe = @ /\ (NextAttempt = 1 \/ s.now >= s.backoffUntil),
             !.retrying = FALSE, !.pendingError = NoError,
             !.pendingRetryAfter = 0, !.lastDelay = 0, !.backoffUntil = 0]

Stop(result) ==
  /\ s' = [s EXCEPT !.phase = "done", !.outcome = result, !.retrying = FALSE]
  /\ UNCHANGED <<wireAttempts, approvals>>
RejectRequestCap == s.phase = "prepared" /\ NextAttempt > MaxAttempts /\ Stop("retry-exhausted")
RejectAdmission == s.phase = "prepared" /\ NextAttempt <= MaxAttempts /\
                   s.now + AdmissionSeconds > AttemptDeadlineForSend /\ Stop("timeout")
RejectUnapprovedRetry == s.phase = "prepared" /\ NextAttempt > 1 /\ ~s.retrying /\
                        NextAttempt <= MaxAttempts /\ s.now + AdmissionSeconds <= AttemptDeadlineForSend /\ Stop("failed")
ReturnSuccess == s.phase = "inFlight" /\ s.now < AttemptDeadline /\ Stop("success")
ReturnError(error, retryAfter) ==
  /\ s.phase = "inFlight" /\ error \in Errors /\ retryAfter \in RetryAfterValues
  /\ s' = [s EXCEPT !.phase = "retryHook", !.pendingError = error, !.pendingRetryAfter = retryAfter]
  /\ UNCHANGED <<wireAttempts, approvals>>
RejectNonRetriable == s.phase = "retryHook" /\ ~IsRetriable(s.pendingError) /\ Stop("failed")
RejectRetryCap == s.phase = "retryHook" /\ IsRetriable(s.pendingError) /\
                  NextAttempt > MaxAttempts /\ Stop("retry-exhausted")
RejectRetryDelay == s.phase = "retryHook" /\ IsRetriable(s.pendingError) /\
                   NextAttempt <= MaxAttempts /\ ~HasDelay(NextAttempt) /\ Stop("retry-refused")
RejectRetryDeadline == s.phase = "retryHook" /\ RetryEligible /\
                      s.now + RetryDelay + AdmissionSeconds > s.sessionDeadline /\ Stop("timeout")

\* request-policy.ts: retryHook only approves a delay; it does not sleep.
ApproveRetry ==
  /\ s.phase = "retryHook" /\ RetryEligible
  /\ s.now + RetryDelay + AdmissionSeconds <= s.sessionDeadline
  /\ approvals' = approvals + 1 /\ UNCHANGED wireAttempts
  /\ s' = [s EXCEPT !.phase = "backoff", !.retrying = TRUE,
             !.lastDelay = RetryDelay, !.backoffUntil = s.now + RetryDelay,
             !.approvalSafe = @ /\ s.now + RetryDelay + AdmissionSeconds <= InitialRemaining]

\* SDK delay completion is a separate step. Tick may also run AFTER this step
\* and before either retry hook, requiring another admission check.
FinishBackoff ==
  /\ s.phase = "backoff" /\ s.now >= s.backoffUntil
  /\ s' = [s EXCEPT !.phase = "modelCall"]
  /\ UNCHANGED <<wireAttempts, approvals>>
Tick ==
  /\ s.phase # "done" /\ s.attemptDeadline # 0 /\ s.now < LaterRemaining
  /\ s' = [s EXCEPT !.now = @ + 1]
  /\ UNCHANGED <<wireAttempts, approvals>>
\* Abstract transport expiry; fetch/header/stream behavior needs scripted tests.
Expire == s.phase = "inFlight" /\ s.now >= AttemptDeadline /\ Stop("timeout")
Done == s.phase = "done" /\ UNCHANGED vars
Next == Tick \/ AdvancePhase \/ ModelRequest \/ SendRequest \/ RejectRequestCap \/
        RejectAdmission \/ RejectUnapprovedRetry \/ ReturnSuccess \/
        (\E error \in Errors, retryAfter \in RetryAfterValues : ReturnError(error, retryAfter)) \/
        RejectNonRetriable \/ RejectRetryCap \/ RejectRetryDelay \/ RejectRetryDeadline \/
        ApproveRetry \/ FinishBackoff \/ Expire \/ Done
Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ s.phase \in Phases /\ s.outcome \in Outcomes
  /\ s.lastAttempt \in 0..MaxAttempts /\ wireAttempts \in 0..(ExpectedAttemptLimit + 1)
  /\ s.retrying \in BOOLEAN /\ approvals \in 0..MaxAttempts
  /\ s.now \in 0..LaterRemaining
  /\ s.pendingError \in Errors \cup {NoError} /\ s.pendingRetryAfter \in RetryAfterValues
  /\ s.lastDelay \in 0..3 /\ s.backoffUntil \in 0..(LaterRemaining + 3)
  /\ s.activeDeadline \in {InitialRemaining, LaterRemaining}
  /\ s.sessionDeadline \in {0, InitialRemaining, LaterRemaining}
  /\ s.attemptDeadline \in 0..LaterRemaining
  /\ s.admissionSafe \in BOOLEAN /\ s.approvalSafe \in BOOLEAN /\ s.delaySafe \in BOOLEAN
AttemptLimit == wireAttempts <= ExpectedAttemptLimit
OnlyApprovedRetries == wireAttempts <= approvals + 1
AdmissionWindow == s.admissionSafe
RetryApprovalHasEvidence ==
  /\ s.approvalSafe
  /\ s.retrying => /\ s.phase \in {"backoff", "modelCall", "prepared"}
                    /\ IsRetriable(s.pendingError)
RetryDelayHonored ==
  /\ s.delaySafe
  /\ s.retrying => s.lastDelay >= DelayFor(s.lastAttempt + 1, s.pendingRetryAfter)
DeadlineIdentity ==
  /\ s.sessionDeadline \in {0, InitialRemaining}
  /\ s.attemptDeadline <= s.sessionDeadline
PolicyInvariant == AttemptLimit /\ OnlyApprovedRetries /\ AdmissionWindow /\
                   RetryApprovalHasEvidence /\ RetryDelayHonored /\ DeadlineIdentity
===============================================================
