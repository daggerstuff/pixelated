import { randomUUID } from 'node:crypto'

import * as cron from 'node-cron'

import { createBuildSafeLogger } from '../../logging/build-safe-logger'
import { emotionValidationPipeline } from '../emotions/EmotionValidationPipeline'
import {
  GOLDEN_VALIDATION_CASES,
  type ValidationCase,
} from './validation-suite'

const appLogger = createBuildSafeLogger('app')

const MAX_RUN_HISTORY = 100

type ValidationRunStatus = 'running' | 'passed' | 'failed'
type ValidationTrigger = 'webhook' | 'manual' | 'schedule'

interface ValidationCaseResult {
  caseId: string
  description: string
  expectedValid: boolean
  actualValid: boolean
  confidence: number
  passed: boolean
  issues: string[]
  recommendations: string[]
}

interface ValidationRunRecord {
  runId: string
  timestamp: string
  environment: string
  trigger: ValidationTrigger
  status: ValidationRunStatus
  success: boolean
  resultsCount: number
  passedCount: number
  results: ValidationCaseResult[]
  startedAt: string
  completedAt?: string
  error?: string
}

interface ValidationRunnerState {
  initialised: boolean
  historyCount: number
  isScheduled: boolean
  schedule: string | null
  runCount: number
  lastRun: string | null
  latestRunStatus: ValidationRunStatus | null
}

interface WebhookResult {
  status: 'handled' | 'rejected'
  reason?: string
  run?: ValidationRunRecord
}

interface ValidationRunOptions {
  trigger: ValidationTrigger
  environment?: string
  cases?: readonly ValidationCase[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function validateWebhookPayload(payload: unknown): {
  environment: string
  cases?: ValidationCase[]
} | null {
  if (!isRecord(payload)) return null
  if (payload['action'] !== 'validate') return null

  const environment =
    typeof payload['environment'] === 'string' && payload['environment'].trim()
      ? payload['environment'].trim()
      : 'staging'

  const rawCases = payload['cases']
  if (rawCases === undefined) {
    return { environment }
  }
  if (!Array.isArray(rawCases)) return null

  const cases: ValidationCase[] = []
  for (const rawCase of rawCases) {
    if (!isRecord(rawCase)) return null
    const input = rawCase['input']
    if (!isRecord(input)) return null
    const id = rawCase['id']
    const expectedValid = rawCase['expectedValid']
    if (typeof id !== 'string' || typeof expectedValid !== 'boolean') {
      return null
    }
    const detectedEmotion = input['detectedEmotion']
    const confidence = input['confidence']
    const context = input['context']
    if (
      typeof detectedEmotion !== 'string' ||
      typeof confidence !== 'number' ||
      typeof context !== 'string'
    ) {
      return null
    }
    const description =
      typeof rawCase['description'] === 'string'
        ? rawCase['description']
        : id
    const expectedRecommendationIncludes =
      typeof rawCase['expectedRecommendationIncludes'] === 'string'
        ? rawCase['expectedRecommendationIncludes']
        : undefined
    cases.push({
      id,
      description,
      expectedValid,
      expectedRecommendationIncludes,
      input: {
        sessionId:
          typeof input['sessionId'] === 'string'
            ? input['sessionId']
            : `webhook-${id}`,
        detectedEmotion,
        confidence,
        context,
        responseText:
          typeof input['responseText'] === 'string'
            ? input['responseText']
            : undefined,
        participantDemographics: isRecord(input['participantDemographics'])
          ? input['participantDemographics']
          : undefined,
      },
    })
  }
  return { environment, cases }
}

class ContinuousValidationRunner {
  private initialised = false
  private runs: ValidationRunRecord[] = []
  private scheduledTask: cron.ScheduledTask | null = null
  private scheduleExpression: string | null = null

  async initialize(): Promise<void> {
    if (!this.initialised) {
      appLogger.info('ContinuousValidationRunner initialised')
      this.initialised = true
    }
  }

  async getRunHistory(limit: number): Promise<ValidationRunRecord[]> {
    if (limit <= 0) return []
    return this.runs
      .slice(-limit)
      .reverse()
      .map((run) => ({ ...run, results: [...run.results] }))
  }

  getRun(runId: string): ValidationRunRecord | null {
    const run = this.runs.find((candidate) => candidate.runId === runId)
    return run ? { ...run, results: [...run.results] } : null
  }

  getLatestRun(): ValidationRunRecord | null {
    const run = this.runs[this.runs.length - 1]
    return run ? { ...run, results: [...run.results] } : null
  }

  async runValidation(
    options: ValidationRunOptions = { trigger: 'manual' },
  ): Promise<ValidationRunRecord> {
    await this.initialize()

    const cases = options.cases ?? GOLDEN_VALIDATION_CASES
    const startedAt = new Date()
    const run: ValidationRunRecord = {
      runId: `val-${startedAt.getTime()}-${randomUUID().slice(0, 8)}`,
      timestamp: startedAt.toISOString(),
      environment: options.environment ?? 'staging',
      trigger: options.trigger,
      status: 'running',
      success: false,
      resultsCount: 0,
      passedCount: 0,
      results: [],
      startedAt: startedAt.toISOString(),
    }

    this.runs.push(run)
    if (this.runs.length > MAX_RUN_HISTORY) {
      this.runs = this.runs.slice(-MAX_RUN_HISTORY)
    }

    try {
      if (!emotionValidationPipeline.isInitialized) {
        await emotionValidationPipeline.initialize()
      }

      for (const validationCase of cases) {
        const validation = await emotionValidationPipeline.validateEmotionResult(
          {
            ...validationCase.input,
            sessionId: `${run.runId}-${validationCase.id}`,
          },
        )
        const validityMatched =
          validation.isValid === validationCase.expectedValid
        const expectedRecommendation =
          validationCase.expectedRecommendationIncludes
        const recommendationMatched =
          expectedRecommendation === undefined ||
          validation.recommendations.some((recommendation) =>
            recommendation.includes(expectedRecommendation),
          )
        const passed = validityMatched && recommendationMatched
        run.results.push({
          caseId: validationCase.id,
          description: validationCase.description,
          expectedValid: validationCase.expectedValid,
          actualValid: validation.isValid,
          confidence: validation.confidence,
          passed,
          issues: validation.issues,
          recommendations: validation.recommendations,
        })
      }

      run.resultsCount = run.results.length
      run.passedCount = run.results.filter((result) => result.passed).length
      run.success =
        run.resultsCount > 0 && run.passedCount === run.resultsCount
      run.status = run.success ? 'passed' : 'failed'
    } catch (error: unknown) {
      run.error = error instanceof Error ? error.message : String(error)
      run.success = false
      run.status = 'failed'
      appLogger.error('Validation run failed', { runId: run.runId, error })
    }

    const completedAt = new Date()
    run.completedAt = completedAt.toISOString()
    run.timestamp = completedAt.toISOString()

    appLogger.info('Validation run completed', {
      runId: run.runId,
      status: run.status,
      passedCount: run.passedCount,
      resultsCount: run.resultsCount,
    })

    return { ...run, results: [...run.results] }
  }

  async scheduleValidationRuns(schedule: string): Promise<void> {
    if (typeof schedule !== 'string' || !cron.validate(schedule)) {
      throw new Error(`Invalid cron schedule: ${schedule}`)
    }

    this.stopScheduledRuns()
    this.scheduledTask = cron.schedule(schedule, () => {
      void this.runValidation({ trigger: 'schedule' })
    })
    this.scheduleExpression = schedule
    appLogger.info('Validation schedule registered', { schedule })
  }

  async handleWebhook(payload: unknown): Promise<WebhookResult> {
    const parsed = validateWebhookPayload(payload)
    if (!parsed) {
      return {
        status: 'rejected',
        reason:
          'Invalid webhook payload: expected {"action":"validate","environment":"..."} with optional well-formed cases.',
      }
    }

    const run = await this.runValidation({
      trigger: 'webhook',
      environment: parsed.environment,
      cases: parsed.cases,
    })
    return { status: 'handled', run }
  }

  getState(): ValidationRunnerState {
    const latest = this.runs[this.runs.length - 1]
    return {
      initialised: this.initialised,
      historyCount: this.runs.length,
      isScheduled: this.scheduledTask !== null,
      schedule: this.scheduleExpression,
      runCount: this.runs.length,
      lastRun: latest?.completedAt ?? latest?.startedAt ?? null,
      latestRunStatus: latest?.status ?? null,
    }
  }

  stopScheduledRuns(): void {
    if (this.scheduledTask) {
      this.scheduledTask.stop()
      this.scheduledTask = null
    }
    this.scheduleExpression = null
  }

  reset(): void {
    this.stopScheduledRuns()
    this.runs = []
    this.initialised = false
  }
}

// Export a singleton instance used by API routes
export const validationRunner = new ContinuousValidationRunner()

export { ContinuousValidationRunner }

export function resetValidationRunner(): void {
  validationRunner.reset()
}
