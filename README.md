# AI code review

ai-code-review is a CI-native, zero-backend AI code review tool. It reviews a
fixed Git or pull request snapshot and publishes one quiet, high-signal summary
comment with verified functional defects, code evidence, and unreviewed scope.
The first release assists human review; it does not merge, fix, or gate a pull
request.

The supported scope is collaborator branches in one repository and ordinary
functional correctness. Hosted PR state lives in one canonical comment that
survives Actions artifact expiration. Local CLI and evaluation runs append
durable JSONL history under a user-local data directory, with no standalone
backend or database server. Automatic fixes, generated tests, production
monitoring, fork PRs, multi-model voting, cross-repository indexing, and a
standalone backend are out of scope.

## Quick start

Needs Bun `1.4.4`; the Java checks also need `javac` and `java`.

```sh
bun install --frozen-lockfile
bun run verify
```

Run a local review against a Git repository and a fixed commit range:

```sh
bun run review -- --repo /path/to/repo --base <revision> --head <revision> --out /path/to/new-run-directory
```

[ENVIRONMENT.md](ENVIRONMENT.md) covers the full CLI, pull request, and Action
setup. [PLAN.md](PLAN.md) records the roadmap and current status.
