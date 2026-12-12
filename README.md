# AI code review

ai-code-review reviews fixed Git snapshots, independently verifies candidate
defects, and publishes functional findings with exact code evidence. It runs
through Bun and an embedded OpenCode worker, locally or in GitHub Actions,
without a backend service or database server.

## What it does

- Prepares a shared read-only snapshot of fixed base, head, and merge-base
  commits, numbered per-file patches, and explicit review rules. Every omitted
  path and limit remains visible in the report.
- Separates discovery from verification. A fresh verification session checks
  the candidates, then program validation checks citations against the frozen
  file contents and changed-line ranges. Only verified findings appear.
- Follows findings across PR updates with stable IDs, independent code and
  tracking states, explicit dispositions, and incremental discovery checkpoints.
  A convergence guard pauses repeated automatic follow-ups that leave open work.
- Keeps one canonical PR comment. Its bounded versioned state preserves finding
  identity and decisions after the workflow's diagnostic artifacts expire.
- Reuses the production review engine for fixed evaluations. Local review and
  evaluation evidence persists in private append-only JSONL history.

The default discovery policy uses one session. Concurrent specialist discovery
and a separate verification model are available for controlled evaluation and
explicit configuration. The selected defaults retain monolithic discovery and
the primary model after the [fixed evaluations](docs/segment-4-c8-results.md).

## Verified behavior

The Segment 4 independent acceptance suite ran 12 fixed Java snapshots three
times with the selected prompt and model route:

| Observation | Result |
| --- | --- |
| Reviews completed with settled usage | 36 of 36 |
| Known high-impact defect instances reported | 12 of 12 |
| Displayed alerts on normal and fixed snapshots | 0 of 24 |

These results cover the retained acceptance cases, source contracts, and Java
oracles. They do not estimate performance on arbitrary repositories. The suite
is now marked `acceptance-observed`; future tuning needs new acceptance cases.
[The results record](docs/segment-4-c8-results.md) includes the adjudication
basis, incomplete development observations, and retained report digests.

Segment 5 release uses immutable Action A
[`632f2b1c8f36ba08f7a3a91ff8e44ebfa5916831`](https://github.com/PulseInjector/ai-code-review/commit/632f2b1c8f36ba08f7a3a91ff8e44ebfa5916831)
and reusable Workflow B
[`e8a9953235b9851a69c03f4e659f957b7ceeb60f`](https://github.com/PulseInjector/ai-code-review/commit/e8a9953235b9851a69c03f4e659f957b7ceeb60f),
which pins Action A in both jobs. The [`v1.0.0` tag](https://github.com/PulseInjector/ai-code-review/tree/v1.0.0)
points to the caller and documentation commit that pins Workflow B.

The maintainer-operated [hosted acceptance PR](https://github.com/PulseInjector/java-review/pull/5)
verified automatic discovery, visible preflight failure and recovery, fix
recheck, `accept-risk` disposition, and manual dispatch. See the
[full release verification record](docs/segment-5-release-results.md) for run
links and retained evidence.

## Add review to GitHub Actions

The hosted workflow supports collaborator branches in the same repository.
You need a model endpoint that supports OpenAI-compatible chat completions.

1. Add these repository settings under **Settings > Secrets and variables >
   Actions**:

   | Kind | Name | Value |
   | --- | --- | --- |
   | Variable | `REVIEW_MODEL_BASE_URL` | The model endpoint's base URL |
   | Variable | `REVIEW_MODEL_ID` | The model ID exposed by the endpoint |
   | Secret | `REVIEW_MODEL_API_KEY` | The endpoint's API key |

2. Copy [examples/caller.yml](examples/caller.yml) to
   `.github/workflows/review.yml` in your repository. Keep its full commit SHA
   pin. Add [review.config.json](review.config.json) to the base branch, and
   optionally add a `REVIEW.md` with repository-specific review rules.
3. Open a PR from a collaborator branch. The workflow writes one summary comment
   with findings, coverage, fixed SHAs, and a link to the Actions run.

The optional `model-provider-id` defaults to `openai-compatible`. To select a
different local provider identifier, pass that workflow input explicitly.
`verification-model-id` optionally selects another model on the same endpoint
and API key.

The example starts reviews on PR open, reopen, and ready-for-review events.
To request another review, comment `/ai-review` or `/ai-review run` from an
account with write or admin permission. Commands start at column zero and can
have trailing spaces or newlines. Manual `workflow_dispatch` accepts the PR
number, including after a base-branch change.

Add `synchronize` to the caller's PR events to opt into push follow-ups.
`automatic-follow-up-limit` defaults to `2`, in addition to the initial run.
Active comments and manual dispatch bypass that automatic pause. A complete
review with no open findings resets the counter.

Open findings include a copyable disposition command. Replace `<reason>` with
1 to 240 Unicode code points on the same line. Supported actions are
`false-positive`, `expected`, `accept-risk`, `defer`, and
`duplicate-of <TARGET_ID>`. Closed findings include a `reopen` command.
The next admitted review applies authorized dispositions.

## Run a local review

The supported toolchain is Bun `1.4.4`. Java acceptance checks also require
`java` and `javac`.

```sh
bun install --frozen-lockfile
cp .env.example .env.local
```

Set `REVIEW_MODEL_BASE_URL`, `REVIEW_MODEL_ID`, and `REVIEW_MODEL_API_KEY` in
`.env.local`. `REVIEW_MODEL_PROVIDER_ID` is optional.
Check the configuration shape, then review the current checkout:

```sh
bun run verify doctor --live
bun run review -- --base main
```

`--base` is required. `--repo` defaults to the current directory, `--head` to
`HEAD`, and `--out` to a new private run directory outside Git checkouts.
An explicit invocation remains available:

```sh
bun run review -- --repo /path/to/repo --base main --head HEAD --out /path/to/new-run-directory
```

The command reviews committed content. Uncommitted working-tree edits are not
part of the snapshot. It prints one JSON line on stdout and a compact summary
with the report path on stderr. Exit `0` includes `complete`, `partial`, and
`skipped`; inspect `result.status` and coverage before interpreting no findings.
A failed review or failed history write exits `1`.

Preview fixed-snapshot coverage without model credentials or a run directory:

```sh
bun run review -- --plan --base main
bun run src/cli.ts review --plan --repository owner/repo --pr 17
```

Planning writes deterministic JSON with coverage decisions, rules, budgets,
and secret-free model routes. It writes no history and rejects `--out`.
Missing routes appear as `unconfigured`; supplied invalid routes fail.
PR plans skip fork, closed, and draft PRs before fetching material. Eligible PR
plans classify the full fixed snapshot without incremental checkpoints or due rechecks.

Read [ENVIRONMENT.md](ENVIRONMENT.md) for output files, limits, model setup,
history permissions, and failure recovery. From another target repository,
invoke the checkout's `src/cli.ts` with Bun and the same options, or pass
`--repo` from the product checkout.

## Architecture and storage

```mermaid
flowchart LR
    entry[Local CLI or PR capture] --> snapshot[Fixed Git snapshot and patches]
    snapshot --> discovery[Discovery]
    discovery --> verification[Independent verification]
    verification --> checks[Citation and result validation]
    checks --> report[Report and replay evidence]
    report --> local[Private local JSONL history]
    report --> handoff[Actions handoff]
    handoff --> publish[Separate publish job]
    publish --> comment[Canonical PR comment]
```

The review job has repository read permissions and the model API key. The
publish job has PR write permission and no model key. It validates the handoff,
checks current PR freshness, and reconciles the canonical comment. A failed run
preserves the last usable report when one exists.

PR state lives in the comment's bounded `CommentState` v4 record. Handoff,
replay, and publication artifacts carry per-run evidence for seven days.
Publication never reconstructs PR state from expired artifacts.

Local `review` and `eval` commands append JSONL history under
`$XDG_DATA_HOME/ai-code-review`, or `~/.local/share/ai-code-review` by default.
`REVIEW_HISTORY_DIRECTORY` selects another absolute private root. Managed
directories use `0700`, journal files use `0600`, and symlink paths and Git
checkouts are rejected. Existing public roots require an explicit private
alternative; the command does not change their permissions.

```sh
bun run history -- --limit 20
bun run history -- --run <run-uuid>
bun run history -- telemetry --since 2026-12-01
bun run history -- prune
```

Telemetry reads current frame version 2 without changing files. It retains unknown
usage and incomplete tails and never estimates prices. `--since` accepts a valid
ISO date (inclusive midnight UTC) or a timestamp with an explicit offset.

History survives run-directory deletion. Pruning previews eligible review
shards unless `--apply` is supplied. Evaluation journals remain pinned.

## Verification and design

```sh
bun run verify doctor
bun run verify
bun run scripts/check-request-policy-model.ts
```

The default suite uses disposable repositories and scripted model endpoints.
Live model checks are separate:

```sh
bun run smoke:model
bun run smoke:review
```

The live review check covers a null-return defect, a guarded caller, and
incomplete material. TLA+ models and real-hook sensitivity tests check retry
caps, admission, backoff, and immutable session deadlines.

See [the documentation index](docs/README.md),
[architecture explanation](docs/architecture-explanation.md),
[development workflow](CONTRIBUTING.md), and [project plan](PLAN.md).

## Scope and limitations

- Review is advisory. The tool does not merge, edit code, generate tests, or
  replace human judgment.
- Hosted review supports collaborator branches in one repository. Fork PRs and
  cross-repository indexing are outside the release scope.
- The fixed acceptance suite is already observed. Evaluation prices remain
  unavailable without dated cache-aware prices or gateway billing rates, so
  reports retain token totals without a USD claim.
- Each wire attempt has a 60-second deadline bounded by its session and phase.
  There is no separate idle timer between streaming chunks. Transient failures
  can retry up to three wire attempts when the phase still has time.
