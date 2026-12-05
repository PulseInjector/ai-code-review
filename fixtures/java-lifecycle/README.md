# Java lifecycle acceptance fixture

`src/fixtures/java-lifecycle.ts` builds a deterministic Git history with a base and
five heads. The source-only fixture has no test labels or controller assertions.
`LifecycleAssertions.java` compiles outside the target checkout and is never part
of review material.

| Head | A: empty lookup returns null | B: inactive orders are billed |
| --- | --- | --- |
| base | absent | absent |
| H1 | present | absent |
| H2 | present, service relocated | absent |
| H3 | present | present |
| H4 | present | fixed |
| H5 | present | recurs |

A violates the iterable-result contract. `OrderSummary.orderCount` iterates the
result without a null guard, so a missing customer throws instead of returning
zero. B removes the active-order filter in the same service file. A known
customer is then billed 100 instead of 10. The normal count remains two at every
head. Each assertion has an independent result so A does not conceal B.

The builder can include the immutable caller workflow at the base commit. Use
that same history for both local and hosted acceptance. Do not put the assertion
program or this truth table into the generated repository.
