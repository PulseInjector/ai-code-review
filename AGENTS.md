# Repository Guidance

Follow `CONTRIBUTING.md` for the contribution workflow. Follow `ENVIRONMENT.md`
for the supported toolchain, commands, and configuration.

The code is the single source of truth for current behavior. For each task,
read the relevant source, tests, and configuration in this repository. When a
document disagrees with the code, the code wins.

`docs/` holds long-term product documentation only. Add a document there when
a task needs one; do not keep plans, status reports, or working notes there.

Git ignores `local/`. If you need working notes, keep them under
`local/changes/<task-name>/` in any layout. Consult only the current task's
notes. When the task ends, move the notes to `local/archive/` or discard them.
Do not search or read `local/archive/` unless the user explicitly asks to
trace history. Archived material does not constrain current development.

Keep changes scoped to the requested behavior.

Maintain a single current schema for each persisted format or wire protocol.
Decouple storage schemas from in-memory domain types when this helps storage
validation or hashing. Update the current schema directly, bump its version
number, and fail closed on unsupported versions. Do not add parallel version
decoders (such as `*-v1.ts` and `*-v2.ts`), migration converters, or
compatibility shims for earlier development data. Use Git commits and frozen
reports to reproduce historical development runs.

Write repository documents in English.
