-------------------- MODULE CircuitBreaker --------------------
EXTENDS Naturals, FiniteSets, Sequences, TLC
CONSTANTS FailureThreshold, FailureWindow, Cooldown, AdmissionSeconds
ASSUME FailureThreshold = 3 /\ FailureWindow = 30 /\ Cooldown = 30 /\ AdmissionSeconds = 15
Sessions == 1..3
Routes == {1, 2}
Route(i) == IF i = 3 THEN 2 ELSE 1
RouteKey(i) == Route(i)
Clock == {0, 30, 31, 60, 90}
Deadline(i) == IF i = 2 THEN 90 ELSE 120
Qualifies(c) == c \in {"transport", "timeout", "server-error"}
Classes == {"transport", "rate-limit", "auth"}
VARIABLES state, breakers, now, ledger, seen, evidence, safe
vars == <<state, breakers, now, ledger, seen, evidence, safe>>
Init ==
 /\ state = [i \in Sessions |-> [phase |-> "ready", attempts |-> 0, current |-> 0]]
 /\ breakers = [r \in Routes |-> [mode |-> "closed", failures |-> IF r = 1 THEN <<[wire |-> 1, at |-> 0], [wire |-> 2, at |-> 0]>> ELSE <<>>, until |-> 0, probe |-> 0]]
 /\ now = 0 /\ ledger = <<[session |-> 1, route |-> 1, deadline |-> 120, at |-> 0], [session |-> 1, route |-> 1, deadline |-> 120, at |-> 0]>>
 /\ seen = {1,2} /\ evidence = <<[wire |-> 1, class |-> "transport", route |-> 1], [wire |-> 2, class |-> "transport", route |-> 1]>> /\ safe = [routeSafe |-> TRUE, deadlineSafe |-> TRUE, probeSafe |-> TRUE, dedupSafe |-> TRUE, rateSafe |-> TRUE, ownershipSafe |-> TRUE, completionSafe |-> TRUE, continuationSafe |-> TRUE, settlementSafe |-> TRUE, cancellationSafe |-> TRUE]
CloseProbe(i) ==
 LET r == RouteKey(i) IN
 IF breakers[r].probe = state[i].current /\ state[i].current # 0
 THEN [breakers EXCEPT ![r] = [mode |-> "closed", failures |-> <<>>, until |-> 0, probe |-> 0]]
 ELSE breakers
ReleaseProbe(i) ==
 LET r == RouteKey(i) IN
 IF breakers[r].probe = state[i].current /\ state[i].current # 0
 THEN [breakers EXCEPT ![r].mode = "open", ![r].until = now + Cooldown, ![r].probe = 0]
 ELSE breakers
ClosedProbePostcondition(i) ==
 LET r == RouteKey(i) IN
 IF breakers[r].probe = state[i].current /\ state[i].current # 0
 THEN /\ breakers'[r].mode = "closed" /\ breakers'[r].probe = 0
      /\ breakers'[r].failures = <<>> /\ breakers'[r].until = 0
      /\ \A other \in Routes \ {r} : breakers'[other] = breakers[other]
 ELSE breakers' = breakers
CancelledProbePostcondition(i) ==
 LET r == RouteKey(i) IN
 IF breakers[r].probe = state[i].current /\ state[i].current # 0
 THEN /\ breakers'[r].mode = "open" /\ breakers'[r].probe = 0
      /\ breakers'[r].failures = breakers[r].failures /\ breakers'[r].until = now + Cooldown
      /\ \A other \in Routes \ {r} : breakers'[other] = breakers[other]
 ELSE breakers' = breakers
Admit(i) ==
 /\ state[i].phase = "ready" /\ state[i].attempts < 2 /\ Len(ledger) < 5
 /\ now + AdmissionSeconds <= Deadline(i)
 /\ LET r == RouteKey(i) IN
    /\ breakers[r].mode = "closed" \/ (breakers[r].mode = "open" /\ now >= breakers[r].until)
    /\ ledger' = Append(ledger, [session |-> i, route |-> Route(i), deadline |-> Deadline(i), at |-> now])
    /\ state' = [state EXCEPT ![i].phase = "flight", ![i].attempts = @ + 1, ![i].current = Len(ledger) + 1]
    /\ breakers' = IF breakers[r].mode = "closed" THEN breakers ELSE
         [breakers EXCEPT ![r].mode = "half-open", ![r].probe = Len(ledger) + 1]
    /\ safe' = [safe EXCEPT !.routeSafe = @ /\ r = Route(i), !.deadlineSafe = @ /\ now + AdmissionSeconds <= Deadline(i), !.probeSafe = @ /\ breakers[r].mode # "half-open"]
 /\ UNCHANGED <<now, seen, evidence>>
Failure(i, c) ==
 /\ state[i].phase \in {"flight", "headers", "eof", "failed"} /\ c \in Classes
 /\ LET n == state[i].current r == RouteKey(i)
        fresh == n \notin seen
        qualifying == Qualifies(c)
        failures == Append(SelectSeq(breakers[r].failures, LAMBDA f : now - f.at <= FailureWindow), [wire |-> n, at |-> now])
        trip == fresh /\ qualifying /\ (breakers[r].probe = n \/ (breakers[r].mode = "closed" /\ Len(failures) >= FailureThreshold))
    IN
    /\ seen' = seen \cup {n}
    /\ evidence' = IF fresh /\ qualifying THEN Append(evidence, [wire |-> n, class |-> c, route |-> r]) ELSE evidence
    /\ breakers' = IF trip THEN [breakers EXCEPT ![r] = [mode |-> "open", failures |-> failures, until |-> now + Cooldown, probe |-> 0]]
        ELSE IF fresh /\ qualifying THEN [breakers EXCEPT ![r].failures = failures]
        ELSE IF breakers[r].probe = n THEN [breakers EXCEPT ![r].mode = "open", ![r].until = now + Cooldown, ![r].probe = 0]
        ELSE breakers
    /\ safe' = [safe EXCEPT
         !.dedupSafe = @ /\ (n \in seen => evidence' = evidence),
         !.rateSafe = @ /\ (c = "rate-limit" => evidence' = evidence),
         !.ownershipSafe = @ /\ ((breakers[r].probe # 0 /\ breakers[r].probe # n) =>
           (breakers'[r].probe = breakers[r].probe /\ breakers'[r].mode = "half-open"))]
 /\ state' = [state EXCEPT ![i].phase = "failed"]
 /\ UNCHANGED <<now, ledger>>
Headers(i) ==
 /\ state[i].phase = "flight"
 /\ breakers' = breakers
 /\ state' = [state EXCEPT ![i].phase = "headers"]
 /\ safe' = [safe EXCEPT !.completionSafe = @ /\ breakers' = breakers]
 /\ UNCHANGED <<now, ledger, seen, evidence>>
BodyEOF(i) ==
 /\ state[i].phase = "headers"
 /\ breakers' = breakers
 /\ state' = [state EXCEPT ![i].phase = "eof"]
 /\ safe' = [safe EXCEPT !.completionSafe = @ /\ breakers' = breakers]
 /\ UNCHANGED <<now, ledger, seen, evidence>>
Settle(i) ==
 /\ state[i].phase \in {"flight", "headers", "eof", "failed"}
 /\ breakers' = IF state[i].phase = "eof" THEN CloseProbe(i) ELSE breakers
 /\ state' = IF state[i].phase = "eof" THEN [state EXCEPT ![i].phase = "done"] ELSE state
 /\ safe' = [safe EXCEPT
      !.completionSafe = @ /\ (state[i].phase # "eof" => breakers' = breakers),
      !.settlementSafe = @ /\ (state[i].phase = "eof" => ClosedProbePostcondition(i))]
 /\ UNCHANGED <<now, ledger, seen, evidence>>
Cancel(i) ==
 /\ state[i].phase \in {"flight", "headers", "eof"}
 /\ breakers' = ReleaseProbe(i)
 /\ state' = [state EXCEPT ![i].phase = "done"]
 /\ safe' = [safe EXCEPT !.cancellationSafe = @ /\ CancelledProbePostcondition(i)]
 /\ UNCHANGED <<now, ledger, seen, evidence>>
ModelRequest(i) ==
 /\ state[i].phase = "eof" \/ (state[i].phase = "failed" /\ state[i].attempts < 2)
 /\ breakers' = IF state[i].phase = "eof" THEN CloseProbe(i) ELSE breakers
 /\ state' = [state EXCEPT ![i].phase = "ready"]
 /\ safe' = [safe EXCEPT !.continuationSafe = @ /\ (state[i].phase = "eof" => ClosedProbePostcondition(i))]
 /\ UNCHANGED <<now, ledger, seen, evidence>>
Tick == \E t \in Clock : t > now /\ now' = t /\ UNCHANGED <<state, breakers, ledger, seen, evidence, safe>>
Next == Tick \/ (\E i \in Sessions : Admit(i) \/ Headers(i) \/ BodyEOF(i) \/ Settle(i) \/ Cancel(i) \/ ModelRequest(i) \/ (\E c \in Classes : Failure(i,c)))
Spec == Init /\ [][Next]_vars
PolicyInvariant ==
 /\ \A key \in DOMAIN safe : safe[key]
 /\ \A n \in 1..Len(evidence) : evidence[n].class # "rate-limit" /\ Qualifies(evidence[n].class) /\ evidence[n].route = ledger[evidence[n].wire].route
 /\ Cardinality({evidence[n].wire : n \in 1..Len(evidence)}) = Len(evidence)
 /\ \A r \in Routes : breakers[r].probe # 0 =>
      /\ breakers[r].mode = "half-open"
      /\ ledger[breakers[r].probe].route = r
      /\ state[ledger[breakers[r].probe].session].phase \in {"flight", "headers", "eof"}
 /\ \A n \in 1..Len(ledger) : ledger[n].at + AdmissionSeconds <= ledger[n].deadline
==================================================================
