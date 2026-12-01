# Prepare to contribute in three hours

This guide helps a senior engineer run ai-code-review, trace a failed result, and prepare the first Segment 3 design task. The tutorial, architecture explanation, and development plan stay separate so each page serves one purpose.

## Follow the three-hour route

1. **0:00-0:45. Run the local product checks.** Follow the [run and debug tutorial](newcomer-tutorial.md). Start with `bun run verify doctor` and `bun run verify --area cli`. These commands need no provider credentials and make no live model or GitHub calls.
2. **0:45-1:25. Trace a result.** Use the tutorial to inspect the verification evidence and learn which product artifacts distinguish a partial review from a failed review.
3. **1:25-2:05. Read the architecture explanation.** Follow the local command and GitHub workflow from their public entry points to their output and trust boundaries.
4. **2:05-3:00. Prepare Segment 3.** Read [the Segment 3 implementation plan](segment-3-design.md). Inspect the current comment state in `src/comment.ts` and compare it with the plan. Get the design reviewed and approved before changing source code.

## Know the current status

The recorded product checks below ran on November 24, 2026. Use [the Segment 3 implementation plan](segment-3-design.md) for its current planning status.

| Status | Evidence |
| --- | --- |
| Implemented | Segment 1 passed its recorded acceptance on November 18. Segment 2 merged as pull request #15 on November 22. The product has a local review command, a GitHub Action review and publish flow, and deterministic GitHub-area verification. |
| Planned | The Segment 3 implementation plan is ready for design review. Source implementation has not started. The current comment parser accepts state schema version 1. |
| Cancelled | The verification collector release was cancelled and was not delivered. Collector Units 4, 5, and 6 have no scheduled next action. Do not resume them or make them a product prerequisite. |
| Unverified | The required live Segment 2 review and publish acceptance remains incomplete. The Segment 3 implementation plan records the remaining live prerequisites. |

On November 24, `bun run verify doctor`, the default `bun run verify` suite, and `bun run verify --area github` passed on `b66f159`. The default suite passed typecheck, tests, SDK lifecycle, Java toolchain, CLI, and snapshot checks. The GitHub area passed its handoff, admission, comment publication, and composite Action journeys. These local checks do not establish provider-backed review or hosted GitHub acceptance.

## Use the right plan

[The newcomer tutorial](newcomer-tutorial.md) is a tutorial for running and investigating the product. [The architecture explanation](architecture-explanation.md) explains the existing product. [The Segment 3 implementation plan](segment-3-design.md) is the sole source for Segment 3 contracts, checkpoints, and acceptance. Maintain those details there.

When the plan leaves a product choice open, write the question in the Segment 3 design for the product owner. Do not turn an unresolved preference into an implementation assumption.
