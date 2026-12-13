# Documentation

## Start here

| Task | Document |
| --- | --- |
| Learn what the review does, how to add it to a repository, and what it verifies | [Product overview](../README.md) |
| Set up the toolchain, review commands, model connection, and artifacts | [Development environment](../ENVIRONMENT.md) |
| Prepare a change, run its checks, and open a pull request | [Development workflow](../CONTRIBUTING.md) |
| Check the current scope, status, and acceptance boundaries | [Project plan](../PLAN.md) |
| Understand the runtime flows, module ownership, debugging map, and trust boundaries | [How ai-code-review runs](architecture-explanation.md) |

## Maintainer archive

This section holds frozen records of each development segment: designs,
acceptance evidence, tested commits, and experiment decisions. Read them to
recover past evidence and decisions. They do not describe how to run the
current code. Source and tests define current behavior. Each segment's pull
request records its checks and review outcome. [ENVIRONMENT.md](../ENVIRONMENT.md)
lists the current commands.

| Record | Topic | File |
| --- | --- | --- |
| Segment 2 design | [GitHub publication and trust boundary](segment-2-design.md) | `segment-2-design.md` |
| Segment 3 design | [Incremental discovery and finding lifecycle](segment-3-design.md) | `segment-3-design.md` |
| Segment 3 accepted candidate | [Tested acceptance candidate](segment-3-design.md#accepted-candidate) | `segment-3-design.md#accepted-candidate` |
| Segment 4 C7 results | [Trigger and comment-state acceptance](segment-4-c7-results.md) | `segment-4-c7-results.md` |
| Segment 4 C8 protocol | [Prompt and model comparison protocol](segment-4-c8-protocol.md) | `segment-4-c8-protocol.md` |
| Segment 4 C8 results | [Prompt and model comparison results](segment-4-c8-results.md) | `segment-4-c8-results.md` |
| Segment 4 Control A results | [Paired verification control](segment-4-control-a-results.md) | `segment-4-control-a-results.md` |
| Segment 4 Control B results | [Concurrent specialist discovery control](segment-4-control-b-results.md) | `segment-4-control-b-results.md` |
| Segment 4 design | [Durable history, fixed evaluations, and model routing](segment-4-design.md) | `segment-4-design.md` |
| Segment 5 design | [Runtime hardening and release acceptance](segment-5-design.md) | `segment-5-design.md` |
| Segment 5 release verification | [Release verification](segment-5-release-results.md) | `segment-5-release-results.md` |
| Segment 6 acceptance results | [Product, workflow, and caller acceptance](segment-6-acceptance-results.md) | `segment-6-acceptance-results.md` |
| Segment 6 design | [Deterministic findings, coverage, and planning](segment-6-design.md) | `segment-6-design.md` |
| Segment 7 design | [Evaluation core and external benchmarks](segment-7-design.md) | `segment-7-design.md` |
| Segment 7 C1 record | [Evaluation core and blind follow-up checkpoint](segment-7-design.md#12-c1-checkpoint-record) | `segment-7-design.md#12-c1-checkpoint-record` |
| Segment 7 C2 record | [External adapters, clean-HEAD comparison, pilots, and replay](segment-7-design.md#13-c2-checkpoint-record) | `segment-7-design.md#13-c2-checkpoint-record` |

Segment 1 has no separate design document. Its runtime and CLI contracts live
in [ENVIRONMENT.md](../ENVIRONMENT.md) and the code.

The Segment 4 records name the evaluation configs that were current when they
were written: `evals/configs/c8-models.json`, `evals/configs/c8-prompt.json`,
and `evals/configs/release-candidate.json`. The current configs are
`evals/configs/standard-five-repeats.json` for the five-repeat standard
comparison and `evals/configs/baseline.json` for standard baseline and
acceptance runs.
