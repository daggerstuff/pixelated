/* @vitest-environment node */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../bias-detection')

import {
  ContinuousValidationRunner,
  validationRunner,
  resetValidationRunner,
} from '../ContinuousValidationRunner'
import { GOLDEN_VALIDATION_CASES } from '../validation-suite'

describe('ContinuousValidationRunner', () => {
  let runner: ContinuousValidationRunner

  beforeEach(() => {
    resetValidationRunner()
    runner = new ContinuousValidationRunner()
  })

  afterEach(() => {
    runner.stopScheduledRuns()
    resetValidationRunner()
  })

  it('runs the golden validation cases and reports the real pass counts', async () => {
    const run = await runner.runValidation({ trigger: 'manual' })

    expect(run.status).toBe('passed')
    expect(run.success).toBe(true)
    expect(run.resultsCount).toBe(GOLDEN_VALIDATION_CASES.length)
    expect(run.passedCount).toBe(GOLDEN_VALIDATION_CASES.length)
    expect(run.completedAt).toBeDefined()
    for (const result of run.results) {
      expect(result.actualValid).toBe(result.expectedValid)
    }
  })

  it('fails the run when a case does not match its expectation', async () => {
    const [firstCase] = GOLDEN_VALIDATION_CASES
    const flipped = {
      ...firstCase,
      expectedValid: !firstCase.expectedValid,
    }
    const run = await runner.runValidation({
      trigger: 'manual',
      cases: [flipped],
    })

    expect(run.status).toBe('failed')
    expect(run.success).toBe(false)
    expect(run.resultsCount).toBe(1)
    expect(run.passedCount).toBe(0)
    expect(run.results[0].passed).toBe(false)
  })

  it('returns run history newest-first and honors the limit', async () => {
    const first = await runner.runValidation({ trigger: 'manual' })
    const second = await runner.runValidation({ trigger: 'manual' })

    const history = await runner.getRunHistory(1)
    expect(history).toHaveLength(1)
    expect(history[0].runId).toBe(second.runId)

    const all = await runner.getRunHistory(10)
    expect(all.map((entry) => entry.runId)).toEqual([
      second.runId,
      first.runId,
    ])
    expect(runner.getRun(first.runId)?.runId).toBe(first.runId)
    expect(runner.getLatestRun()?.runId).toBe(second.runId)
  })

  it('rejects malformed webhook payloads and handles valid ones', async () => {
    expect(await runner.handleWebhook(null)).toMatchObject({
      status: 'rejected',
    })
    expect(
      await runner.handleWebhook({ action: 'not-validate' }),
    ).toMatchObject({ status: 'rejected' })
    expect(
      await runner.handleWebhook({ action: 'validate', cases: 'nope' }),
    ).toMatchObject({ status: 'rejected' })

    const handled = await runner.handleWebhook({
      action: 'validate',
      environment: 'staging',
    })
    expect(handled.status).toBe('handled')
    expect(handled.run?.status).toBe('passed')
    expect(handled.run?.environment).toBe('staging')
    expect(handled.run?.trigger).toBe('webhook')
  })

  it('validates and tracks scheduled runs', async () => {
    await expect(
      runner.scheduleValidationRuns('not a cron'),
    ).rejects.toThrow(/Invalid cron schedule/)

    await runner.scheduleValidationRuns('0 0 * * *')
    const scheduled = runner.getState()
    expect(scheduled.isScheduled).toBe(true)
    expect(scheduled.schedule).toBe('0 0 * * *')

    runner.stopScheduledRuns()
    const stopped = runner.getState()
    expect(stopped.isScheduled).toBe(false)
    expect(stopped.schedule).toBeNull()
  })

  it('exposes state for the admin dashboard', async () => {
    const before = validationRunner.getState()
    expect(before.initialised).toBe(false)
    expect(before.historyCount).toBe(0)

    await validationRunner.runValidation({ trigger: 'manual' })
    const after = validationRunner.getState()
    expect(after.initialised).toBe(true)
    expect(after.historyCount).toBe(1)
    expect(after.latestRunStatus).toBe('passed')
  })
})
