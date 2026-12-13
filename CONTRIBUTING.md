# Contributing

## Report a bug or propose a change

Search the existing issues before you open a new one. Use the matching template
in `.github/ISSUE_TEMPLATE/` for a bug report, feature request, or improvement.
For a bug, include steps to reproduce it and the expected and actual results.
For a proposal, describe the problem and who it affects.

## Set up a checkout

Install the [required tools](ENVIRONMENT.md#prerequisites), then run these
commands from the repository root:

```sh
bun install --frozen-lockfile
bun run verify doctor
```

`bun run verify doctor` checks the checkout, locked dependency versions, and
local toolchain without starting the SDK.

The default checks do not need model credentials. For live checks, configure
the [model connection](ENVIRONMENT.md#model-connection). Never commit
`.env.local` or include secrets in an issue or pull request.

## Make a change

Create a branch from `main` with a short, lowercase name such as
`fix/describe-the-change`. Keep commits focused. When you change behavior,
add or update tests and revise the affected user documentation.

## Check the change

Run the checks that cover your change:

- `bun run verify` runs the deterministic default suite: type checking, all
  tests, the SDK and Java smoke checks, and the CLI, snapshot, and history
  journeys.
- `bun run verify --area <name>` limits the run to a specific area. See the
  [verification guide](ENVIRONMENT.md#verification-cli) for areas and results.
- `bun run verify --live` runs the live model smoke check and the three-case
  review acceptance. It contacts the model provider and can incur charges.

Review the diff before committing, and stage only files that belong to the
change.

## Open a pull request

Open a pull request against `main` using the [pull request template](.github/pull_request_template.md).
Explain what changed and why, and link any related issue. List the checks you
ran, their results, and any relevant checks you could not run. Address feedback
on the same branch and rerun the affected checks.
