import type { APIRoute } from 'astro'

import { resolveAuditActor, writeAuditEvent } from '@/lib/audit/postgres'
import { getSession } from '@/lib/auth/session'
import { isDatabaseUnavailableError } from '@/lib/db'
import {
  analyticsJsonResponse,
  analyticsUnavailableResponse,
  loadJourneyChartAnalytics,
  parseChartParams,
} from '@/lib/services/analytics/analytics-query'
import {
  TrainingDataDeadlineExceededError,
  TRAINING_DATA_DEADLINE_MS,
  withDeadline,
} from '@/lib/services/training/session-api'

export const prerender = false

const handleAuth0AnalyticsCharts = async (
  request: Request,
): Promise<Response> => {
  const session = await getSession(request)
  if (!session?.user) {
    return analyticsJsonResponse({ error: 'Authentication required' }, 401)
  }

  const parsed = parseChartParams(new URL(request.url))
  if (!parsed.ok) {
    return analyticsJsonResponse(
      { error: parsed.error, code: 'invalid-query-params' },
      400,
    )
  }
  const params = parsed.value

  try {
    const actor = await resolveAuditActor(session, {
      propagateDatabaseErrors: true,
    })
    if (!actor.userId || !actor.workspaceId) {
      return analyticsJsonResponse({ error: 'Workspace not resolved' }, 403)
    }

    const data = await loadJourneyChartAnalytics({
      workspaceId: actor.workspaceId,
      params,
    })

    await writeAuditEvent({
      action: 'AUTH0_ANALYTICS_CHARTS_READ',
      userId: actor.userId,
      workspaceId: actor.workspaceId,
      severity: 'LOW',
      resourceType: 'analytics_charts',
      resourceId: actor.workspaceId,
      status: 'success',
      metadata: {
        category: params.category,
        chartType: params.type,
        timeRangeDays: params.timeRangeDays,
        totalDataPoints: data.metadata.totalDataPoints,
      },
    })

    return analyticsJsonResponse(data, 200)
  } catch (error: unknown) {
    if (isDatabaseUnavailableError(error)) {
      return analyticsUnavailableResponse()
    }
    console.error('Error loading auth0 analytics charts:', error)
    return analyticsJsonResponse({ error: 'Internal server error' }, 500)
  }
}

export const GET: APIRoute = async ({ request }) => {
  try {
    return await withDeadline(
      handleAuth0AnalyticsCharts(request),
      TRAINING_DATA_DEADLINE_MS,
    )
  } catch (error: unknown) {
    if (error instanceof TrainingDataDeadlineExceededError) {
      return analyticsUnavailableResponse()
    }
    if (isDatabaseUnavailableError(error)) {
      return analyticsUnavailableResponse()
    }
    console.error('Error handling auth0 analytics charts:', error)
    return analyticsJsonResponse({ error: 'Internal server error' }, 500)
  }
}
