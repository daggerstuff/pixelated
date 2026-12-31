import type { APIRoute } from 'astro'

import { writeAuditEvent } from '@/lib/audit/postgres'
import { getSession } from '@/lib/auth/session'
import { isFacultyReviewer } from '@/lib/auth/training-roles'
import { isDatabaseUnavailableError, query } from '@/lib/db'
import {
  buildCohortMetrics,
  COHORT_DAILY_SQL,
  COHORT_EVENT_COUNTS_SQL,
  COHORT_FACTS_SQL,
  COHORT_SOURCE_COUNTS_SQL,
  type CohortCountRow,
  type CohortDailyRow,
  type CohortFactsRow,
  type CohortMetrics,
  type JourneyEventCountRow,
} from '@/lib/services/training/cohort-metrics'
import {
  TrainingDataDeadlineExceededError,
  TRAINING_DATA_DEADLINE_MS,
  withDeadline,
} from '@/lib/services/training/session-api'
import {
  jsonResponse,
  resolveTrainingActor,
  RETRY_AFTER_SECONDS,
} from '@/lib/services/training/session-http'

const getCohortMetricsForWorkspace = async (
  workspaceId: string,
): Promise<CohortMetrics> => {
  const eventResult = await query<JourneyEventCountRow>(
    COHORT_EVENT_COUNTS_SQL,
    [workspaceId],
  )
  const sourceResult = await query<CohortCountRow>(COHORT_SOURCE_COUNTS_SQL, [
    workspaceId,
  ])
  const factsResult = await query<CohortFactsRow>(COHORT_FACTS_SQL, [
    workspaceId,
  ])
  const dailyResult = await query<CohortDailyRow>(COHORT_DAILY_SQL, [
    workspaceId,
  ])
  return buildCohortMetrics({
    workspaceId,
    eventRows: eventResult.rows,
    sourceRow: sourceResult.rows[0],
    factsRow: factsResult.rows[0],
    dailyRows: dailyResult.rows,
  })
}

const unavailableResponse = () =>
  jsonResponse({ error: 'Cohort metrics temporarily unavailable' }, 503, {
    'Retry-After': RETRY_AFTER_SECONDS,
    'Cache-Control': 'private, no-store',
  })

const handleGetCohortMetrics = async (request: Request): Promise<Response> => {
  const session = await getSession(request)
  if (!session) return jsonResponse({ error: 'Authentication required' }, 401)

  try {
    const actor = await resolveTrainingActor(session.user)
    if (!actor) {
      return jsonResponse({ error: 'User identity not resolved' }, 403)
    }
    if (!isFacultyReviewer(actor.role)) {
      return jsonResponse(
        { error: 'Cohort metrics access required', code: 'forbidden-role' },
        403,
      )
    }

    const metrics = await getCohortMetricsForWorkspace(actor.workspaceId)

    await writeAuditEvent({
      action: 'TRAINING_COHORT_METRICS_READ',
      userId: actor.userId,
      workspaceId: actor.workspaceId,
      severity: 'LOW',
      resourceType: 'training_cohort',
      resourceId: actor.workspaceId,
      status: 'success',
      metadata: {
        sessionCount: metrics.source.sessions,
        messageCount: metrics.source.messages,
        feedbackCount: metrics.source.feedback,
        retryCount: metrics.source.retries,
      },
    })

    return jsonResponse(metrics, 200, { 'Cache-Control': 'no-store' })
  } catch (error: unknown) {
    if (isDatabaseUnavailableError(error)) {
      console.error('Cohort metrics database unavailable')
      return unavailableResponse()
    }
    console.error('Error loading cohort metrics:', error)
    return jsonResponse({ error: 'Internal server error' }, 500)
  }
}

export const GET: APIRoute = async ({ request }) => {
  try {
    return await withDeadline(
      handleGetCohortMetrics(request),
      TRAINING_DATA_DEADLINE_MS,
    )
  } catch (error: unknown) {
    if (error instanceof TrainingDataDeadlineExceededError) {
      console.error('Cohort metrics read deadline exceeded')
      return unavailableResponse()
    }
    throw error
  }
}
