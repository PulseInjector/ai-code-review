import { expect, test } from "bun:test"
import { readFile, readdir } from "node:fs/promises"
import { join } from "node:path"
import { safeLoad } from "js-yaml"
import { gitShaSchema } from "../src/identity"
import { renderCallerWorkflow, renderReusableWorkflow } from "./workflows"

const actionCommit = gitShaSchema.parse("62cb46daff641c63eff8fbc2f93d919c48cef26d")
const workflowCommit = gitShaSchema.parse("1234567890abcdef1234567890abcdef12345678")

test("the reusable workflow preserves the two-job privilege boundary and failure evidence", () => {
  expect(safeLoad(renderReusableWorkflow(actionCommit))).toEqual({
    name: "Reliable PR review",
    on: {
      workflow_call: {
        inputs: {
          pr: { type: "string", required: true },
          config: { type: "string", default: "review.config.json" },
          "model-provider-id": { type: "string", required: false, default: "openai-compatible" },
          "model-base-url": { type: "string", required: true },
          "model-id": { type: "string", required: true },
          "verification-model-id": { type: "string", default: "" },
          "automatic-follow-up-limit": { type: "string", default: "2" },
        },
        secrets: { "model-api-key": { required: true } },
      },
    },
    permissions: {},
    concurrency: {
      group: "ai-code-review-v1-${{ github.repository_id }}-pr-${{ inputs.pr }}",
      "cancel-in-progress": false,
    },
    jobs: {
      review: {
        "runs-on": "ubuntu-24.04",
        "timeout-minutes": 15,
        permissions: { contents: "read", "pull-requests": "read", actions: "read" },
        outputs: { admission: "${{ steps.review.outputs.admission }}" },
        steps: [
          {
            name: "Review current PR",
            id: "review",
            uses: `PulseInjector/ai-code-review@${actionCommit}`,
            with: {
              mode: "review",
              config: "${{ inputs.config }}",
              pr: "${{ inputs.pr }}",
              "verification-model-id": "${{ inputs.verification-model-id }}",
              "automatic-follow-up-limit": "${{ inputs.automatic-follow-up-limit }}",
              "model-api-key": "${{ secrets.model-api-key }}",
            },
            env: {
              GITHUB_TOKEN: "${{ github.token }}",
              REVIEW_MODEL_PROVIDER_ID: "${{ inputs.model-provider-id }}",
              REVIEW_MODEL_BASE_URL: "${{ inputs.model-base-url }}",
              REVIEW_MODEL_ID: "${{ inputs.model-id }}",
            },
          },
          {
            name: "Upload publication handoff",
            if: "${{ always() && !cancelled() && steps.review.outputs.admission != 'pause' && steps.review.outputs.admission != 'ignore' }}",
            id: "handoff",
            uses: "actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02",
            with: {
              name: "ai-code-review-handoff-${{ github.run_id }}-${{ github.run_attempt }}",
              path: "${{ runner.temp }}/ai-code-review-${{ github.run_id }}-${{ github.run_attempt }}/handoff/",
              "if-no-files-found": "warn",
              "retention-days": 7,
            },
          },
          {
            name: "Upload replay evidence",
            if: "${{ always() && !cancelled() && steps.review.outputs.admission != 'pause' && steps.review.outputs.admission != 'ignore' }}",
            uses: "actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02",
            with: {
              name: "ai-code-review-replay-${{ github.run_id }}-${{ github.run_attempt }}",
              path: "${{ runner.temp }}/ai-code-review-${{ github.run_id }}-${{ github.run_attempt }}/replay-export/",
              "if-no-files-found": "warn",
              "retention-days": 7,
            },
          },
        ],
      },
      publish: {
        needs: "review",
        if: "${{ always() && !cancelled() && needs.review.outputs.admission != 'pause' && needs.review.outputs.admission != 'ignore' }}",
        "runs-on": "ubuntu-24.04",
        "timeout-minutes": 4,
        permissions: { contents: "read", "pull-requests": "write", actions: "read" },
        steps: [
          {
            name: "Download this execution's handoff",
            id: "download",
            "continue-on-error": true,
            uses: "actions/download-artifact@d3f86a106a0bac45b974a628896c90dbdf5c8093",
            with: {
              name: "ai-code-review-handoff-${{ github.run_id }}-${{ github.run_attempt }}",
              path: "${{ runner.temp }}/ai-code-review-download",
            },
          },
          {
            name: "Publish validated feedback",
            if: "${{ !cancelled() }}",
            uses: `PulseInjector/ai-code-review@${actionCommit}`,
            with: { mode: "publish", config: "${{ inputs.config }}", pr: "${{ inputs.pr }}" },
            env: {
              GITHUB_TOKEN: "${{ github.token }}",
              REVIEW_JOB_RESULT: "${{ needs.review.result }}",
              REVIEW_DOWNLOAD_OUTCOME: "${{ steps.download.outcome }}",
            },
          },
          {
            name: "Upload publication evidence",
            if: "${{ always() && !cancelled() }}",
            uses: "actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02",
            with: {
              name: "ai-code-review-publish-${{ github.run_id }}-${{ github.run_attempt }}",
              path: "${{ runner.temp }}/ai-code-review-${{ github.run_id }}-${{ github.run_attempt }}/publish-evidence/",
              "if-no-files-found": "warn",
              "retention-days": 7,
            },
          },
        ],
      },
    },
  })
})

test("the caller pins the workflow and passes one explicit secret without another concurrency owner", () => {
  expect(safeLoad(renderCallerWorkflow(workflowCommit))).toEqual({
    name: "Code review",
    on: {
      pull_request: { types: ["opened", "reopened", "ready_for_review"] },
      issue_comment: { types: ["created"] },
      workflow_dispatch: {
        inputs: { pr: { description: "Pull request number to review", type: "string", required: true } },
      },
    },
    permissions: { contents: "read", "pull-requests": "write", actions: "read" },
    jobs: {
      review: {
        if: "${{ github.event_name != 'issue_comment' ||\n    (github.event.issue.pull_request != null && github.event.comment.user.type != 'Bot' &&\n     contains(fromJSON('[\"OWNER\",\"MEMBER\",\"COLLABORATOR\"]'), github.event.comment.author_association) &&\n     startsWith(github.event.comment.body, '/ai-review')) }}",
        uses: "PulseInjector/ai-code-review/.github/workflows/review.yml@1234567890abcdef1234567890abcdef12345678",
        with: {
          pr: "${{ github.event.pull_request.number && format('{0}', github.event.pull_request.number) || github.event.issue.number && format('{0}', github.event.issue.number) || inputs.pr }}",
          config: "review.config.json",
          "model-base-url": "${{ vars.REVIEW_MODEL_BASE_URL }}",
          "model-id": "${{ vars.REVIEW_MODEL_ID }}",
        },
        secrets: { "model-api-key": "${{ secrets.REVIEW_MODEL_API_KEY }}" },
      },
    },
  })
})

for (const { name, render, occurrences } of [
  { name: "reusable", render: renderReusableWorkflow, occurrences: 2 },
  { name: "caller", render: renderCallerWorkflow, occurrences: 1 },
]) {
  test(`${name} generation is byte-identical for the same commit and pins each supplied commit literally`, () => {
    for (const commit of [actionCommit, workflowCommit]) {
      const first = render(commit)
      expect(Buffer.from(render(commit))).toEqual(Buffer.from(first))
      expect(first.match(new RegExp(`@${commit}(?= # v1\\.0\\.0)?(?=\\n)`, "g"))).toHaveLength(occurrences)
      expect(first).not.toContain(commit === actionCommit ? workflowCommit : actionCommit)
      expect(first).toEndWith("\n")
      expect(first).not.toContain("\r")
    }
  })
}

test("the committed reusable workflow uses one immutable Action pin and matches the generator", async () => {
  const committed = await readFile(new URL("../.github/workflows/review.yml", import.meta.url))
  const pins = Array.from(committed.toString().matchAll(/uses: PulseInjector\/ai-code-review@([^\n]+)/gu), (match) => gitShaSchema.parse(match[1]))
  expect(pins).toHaveLength(2)
  expect(pins[0]).toBe(pins[1])
  expect(committed).toEqual(Buffer.from(renderReusableWorkflow(pins[0]!)))
})

test("the tagged caller keeps a full SHA and adds only a human-readable release annotation", () => {
  const workflow = renderCallerWorkflow(workflowCommit, "v1.0.0")
  expect(workflow).toContain(`uses: PulseInjector/ai-code-review/.github/workflows/review.yml@${workflowCommit} # v1.0.0`)
  expect(safeLoad(workflow)).toEqual(safeLoad(renderCallerWorkflow(workflowCommit)))
})

test("every action and workflow uses a full immutable 40-character commit SHA", async () => {
  const workflowDirectory = join(import.meta.dir, "../.github/workflows")
  const workflows = (await readdir(workflowDirectory)).filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"))
  const paths = [join(import.meta.dir, "../action.yml"), ...workflows.map((name) => join(workflowDirectory, name)), join(import.meta.dir, "../examples/caller.yml")]
  for (const path of paths) {
    const source = await readFile(path, "utf8")
    const references = source.split("\n").filter((line) => /^\s*(?:-\s+)?uses:/u.test(line)).map((line) => line.replace(/^\s*(?:-\s+)?uses:\s*/u, ""))
    expect(references.length, path).toBeGreaterThan(0)
    for (const reference of references) expect(reference, `${path}: ${reference}`).toMatch(/^[^@\s]+@[0-9a-f]{40}(?:\s+#\s+v\d+(?:\.\d+){0,2})?$/u)
  }
})

test("the committed caller is generated from its pinned workflow SHA", async () => {
  const committed = await readFile(new URL("../examples/caller.yml", import.meta.url), "utf8")
  const pin = /^\s+uses: PulseInjector\/ai-code-review\/\.github\/workflows\/review\.yml@([0-9a-f]{40})(?: # (v\d+\.\d+\.\d+))?$/mu.exec(committed)
  expect(pin).not.toBeNull()
  expect(committed).toBe(renderCallerWorkflow(gitShaSchema.parse(pin![1]), pin![2]))
})
