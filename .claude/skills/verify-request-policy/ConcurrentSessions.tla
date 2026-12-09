-------------------- MODULE ConcurrentSessions --------------------
EXTENDS Naturals, FiniteSets, Sequences, TLC
CONSTANTS AdmissionSeconds, RequestSeconds, LedgerCap
ASSUME AdmissionSeconds = 15 /\ RequestSeconds = 60 /\ LedgerCap = 4
Sessions == {1, 2}
Clock == {0, 1, 14, 15, 16, 29, 30, 31, 44, 45, 46, 59, 60, 61, 75, 90}
Stage(i) == IF i = 1 THEN 30 ELSE 90
Min(a,b) == IF a < b THEN a ELSE b
VARIABLES state, registry, now, ledger
vars == <<state, registry, now, ledger>>
Init ==
 /\ state = [i \in Sessions |-> [registered |-> FALSE, phase |-> "new", attempts |-> 0,
      approved |-> FALSE, deadline |-> 0, started |-> 0, backoff |-> 0, safe |-> TRUE]]
 /\ registry = [i \in Sessions |-> 0]
 /\ now = 0 /\ ledger = <<>>
Register(i) ==
 /\ ~state[i].registered
 /\ registry' = [registry EXCEPT ![i] = Stage(i)]
 /\ state' = [state EXCEPT ![i].registered = TRUE]
 /\ UNCHANGED <<now, ledger>>
ModelRequest(i) ==
 /\ state[i].registered /\ state[i].phase \in {"new", "retry"}
 /\ state' = [state EXCEPT ![i].phase = "prepared",
      ![i].started = IF @ = 0 /\ state[i].deadline = 0 THEN now ELSE @,
      ![i].deadline = IF @ = 0 THEN now + RequestSeconds ELSE @]
 /\ UNCHANGED <<registry, now, ledger>>
Deadline(i) == Min(registry[i], state[i].deadline)
Send(i) ==
 /\ state[i].phase = "prepared" /\ state[i].attempts < 3
 /\ now + AdmissionSeconds <= Deadline(i)
 /\ state[i].attempts = 0 \/ state[i].approved
 /\ Len(ledger) < LedgerCap
 /\ ledger' = Append(ledger, [session |-> i, attempt |-> state[i].attempts + 1])
 /\ state' = [state EXCEPT ![i].phase = "flight", ![i].attempts = @ + 1,
      ![i].approved = FALSE, ![i].safe = @ /\ state[i].registered /\
        now + AdmissionSeconds <= Min(Stage(i), state[i].started + RequestSeconds) /\ now >= state[i].backoff]
 /\ UNCHANGED <<registry, now>>
Return(i) ==
 /\ state[i].phase = "flight"
 /\ state' = [state EXCEPT ![i].phase = "error"]
 /\ UNCHANGED <<registry, now, ledger>>
Approve(i) ==
 /\ state[i].phase = "error" /\ state[i].attempts < 3
 /\ now + state[i].attempts + AdmissionSeconds <= Deadline(i)
 /\ state' = [state EXCEPT ![i].phase = "backoff", ![i].approved = TRUE,
      ![i].backoff = now + state[i].attempts]
 /\ UNCHANGED <<registry, now, ledger>>
Backoff(i) ==
 /\ state[i].phase = "backoff" /\ now >= state[i].backoff
 /\ state' = [state EXCEPT ![i].phase = "retry"]
 /\ UNCHANGED <<registry, now, ledger>>
Finish(i) ==
 /\ state[i].phase # "done"
 /\ state' = [state EXCEPT ![i].phase = "done"]
 /\ UNCHANGED <<registry, now, ledger>>
Tick == \E t \in Clock : t > now /\ now' = t /\ UNCHANGED <<state, registry, ledger>>
Next == Tick \/ (\E i \in Sessions : Register(i) \/ ModelRequest(i) \/ Send(i) \/ Return(i) \/ Approve(i) \/ Backoff(i) \/ Finish(i))
Spec == Init /\ [][Next]_vars
PolicyInvariant ==
 /\ Len(ledger) <= LedgerCap
 /\ \A i \in Sessions :
      /\ state[i].safe
      /\ state[i].registered => registry[i] = Stage(i)
      /\ state[i].attempts <= 3
      /\ state[i].deadline \in {0, state[i].started + RequestSeconds}
      /\ Cardinality({n \in 1..Len(ledger) : ledger[n].session = i}) = state[i].attempts
==================================================================
