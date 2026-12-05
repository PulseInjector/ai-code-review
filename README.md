# AI code review

This project is a CI-native, zero-backend AI code review tool that reviews a
fixed Git or pull request snapshot and publishes one quiet, high-signal summary
comment with verified functional defects, code evidence, and the scope that was
not reviewed. The first release assists human review. It does not merge, fix, or
gate a pull request.

The current architecture stores hosted PR state in one canonical PR comment so
it survives seven-day Actions artifact expiration. Segment 4 adds durable local
append-only JSONL history for CLI review and evaluation runs, with no standalone
backend or database server. The supported scope covers collaborator branches in
one repository and ordinary functional correctness. Automatic fixes, generated
tests, production deployment monitoring, fork pull requests, multi-model voting,
cross-repository indexing, and a standalone backend are out of scope for the
first release.

## Quick start

The local review path needs Bun `1.4.4`. The Java fixture checks also need
`javac` and `java`.

```sh
bun install --frozen-lockfile
bun run verify
```

Run a local review against a Git repository and a fixed commit range:

```sh
bun run review -- --repo /path/to/repo --base <revision> --head <revision> --out /path/to/new-run-directory
```

For the pull request command, the Action, and the model configuration, read
[ENVIRONMENT.md](ENVIRONMENT.md).

## Documentation

- [Newcomer guide](docs/newcomer-guide.md): a three-hour route through the
  product, failure investigation, architecture, and current Segment 3–4 status.
- [AGENTS.md](AGENTS.md): repository rules and the segment design standard.
- [PLAN.md](PLAN.md): foundational architecture, segment order, and
  acceptance criteria across Segments 1 through 5.
- [CONTRIBUTING.md](CONTRIBUTING.md): branch, design, check, and pull request
  workflow.
- [ENVIRONMENT.md](ENVIRONMENT.md): toolchain, commands, model configuration,
  storage boundaries, and the GitHub Action contract.
- [docs/segment-2-design.md](docs/segment-2-design.md): Segment 2 design
  record (historical, merged in PR #15).
- [Segment 3 design](docs/segment-3-design.md): detailed contracts, checkpoints,
  and two-layer live acceptance criteria.

This README is the initial entry point. Segment 5 covers the versioned release
and independent onboarding trial. Current progress is in
[PLAN.md](PLAN.md#current-state).
