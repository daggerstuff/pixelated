import { readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')
const WORKFLOW_DIR = join(REPO_ROOT, '.github', 'workflows')

type WorkflowStep = {
  uses?: string
  with?: Record<string, unknown>
  run?: string
}

type WorkflowJob = {
  steps?: WorkflowStep[]
}

type Workflow = {
  jobs?: Record<string, WorkflowJob>
}

const CHANGED_FILE_COMMAND =
  /(?:scripts\/ci\/get-changed-files\.sh|pnpm lint:ci(?::[a-z-]+)?|pnpm lint:markdown:ci|pnpm format:check:changed)/

describe('workflows that resolve changed files fetch full history', () => {
  it('uses fetch-depth 0 for every job that runs changed-file checks', () => {
    const workflowFiles = readdirSync(WORKFLOW_DIR)
      .filter((file) => /\.ya?ml$/.test(file))
      .sort()
    const failures: string[] = []
    let checkedJobs = 0

    for (const file of workflowFiles) {
      const workflow = parse(
        readFileSync(join(WORKFLOW_DIR, file), 'utf8'),
      ) as Workflow
      for (const [jobName, job] of Object.entries(workflow.jobs ?? {})) {
        const steps = job.steps ?? []
        const resolvesChangedFiles = steps.some(
          (step) =>
            typeof step.run === 'string' && CHANGED_FILE_COMMAND.test(step.run),
        )
        if (!resolvesChangedFiles) continue

        checkedJobs += 1
        const checkout = steps.find(
          (step) =>
            typeof step.uses === 'string' &&
            step.uses.startsWith('actions/checkout@'),
        )
        if (!checkout) {
          failures.push(`${file} job ${jobName}: no checkout step`)
          continue
        }
        const fetchDepth = String(checkout.with?.['fetch-depth'])
        if (fetchDepth !== '0') {
          failures.push(
            `${file} job ${jobName}: checkout fetch-depth is ${fetchDepth}`,
          )
        }
      }
    }

    expect(checkedJobs).toBeGreaterThan(0)
    expect(failures).toEqual([])
  })
})
