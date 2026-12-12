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
 /\ seen = {1,2} /\ evidence = <<[wire |-> 1, class |-> "transport", route |-> 1], [wire |-> 2, class |-> "transport", route |-> 1]>> /\ safe = [routeSafe |-> TRUE, deadlineSafe |-> TRUE, probeSafe |-> TRUE, dedupSafe |-> TRUE, rateSafe |-> TRUE, ownershipSafe |-> TRUE]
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
 /\ state[i].phase \in {"flight", "failed"} /\ c \in Classes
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
Settle(i) ==
 /\ state[i].phase = "flight"
 /\ LET r == RouteKey(i) IN
      breakers' = IF breakers[r].probe = state[i].current THEN [breakers EXCEPT ![r] = [mode |-> "closed", failures |-> <<>>, until |-> 0, probe |-> 0]] ELSE breakers
 /\ state' = [state EXCEPT ![i].phase = "done"]
 /\ UNCHANGED <<now, ledger, seen, evidence, safe>>
Cancel(i) ==
 /\ state[i].phase = "flight"
 /\ LET r == RouteKey(i) IN
      breakers' = IF breakers[r].probe = state[i].current THEN [breakers EXCEPT ![r].mode = "open", ![r].until = now + Cooldown, ![r].probe = 0] ELSE breakers
 /\ state' = [state EXCEPT ![i].phase = "done"]
 /\ UNCHANGED <<now, ledger, seen, evidence, safe>>
Again(i) ==
 /\ state[i].phase = "failed" /\ state[i].attempts < 2
 /\ state' = [state EXCEPT ![i].phase = "ready"]
 /\ UNCHANGED <<breakers, now, ledger, seen, evidence, safe>>
Tick == \E t \in Clock : t > now /\ now' = t /\ UNCHANGED <<state, breakers, ledger, seen, evidence, safe>>
Next == Tick \/ (\E i \in Sessions : Admit(i) \/ Settle(i) \/ Cancel(i) \/ Again(i) \/ (\E c \in Classes : Failure(i,c)))
Spec == Init /\ [][Next]_vars
PolicyInvariant ==
 /\ \A key \in DOMAIN safe : safe[key]
 /\ \A n \in 1..Len(evidence) : evidence[n].class # "rate-limit" /\ Qualifies(evidence[n].class) /\ evidence[n].route = ledger[evidence[n].wire].route
 /\ Cardinality({evidence[n].wire : n \in 1..Len(evidence)}) = Len(evidence)
 /\ \A r \in Routes : breakers[r].probe # 0 =>
      /\ breakers[r].mode = "half-open"
      /\ ledger[breakers[r].probe].route = r
      /\ state[ledger[breakers[r].probe].session].phase = "flight"
 /\ \A n \in 1..Len(ledger) : ledger[n].at + AdmissionSeconds <= ledger[n].deadline
==================================================================
