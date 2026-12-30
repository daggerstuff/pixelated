import type { APIRoute } from 'astro'

import { resolveAuditActor, writeAuditEvent } from '@/lib/audit/postgres'
import { getSession } from '@/lib/auth/session'
import { isDatabaseUnavailableError } from '@/lib/db'
import {
  analyticsJsonResponse,
  analyticsUnavailableResponse,
  loadComponentChartAnalytics,
  parseChartParams,
} from '@/lib/services/analytics/analytics-query'
import {
  TrainingDataDeadlineExceededError,
  TRAINING_DATA_DEADLINE_MS,
  withDeadline,
} from '@/lib/services/training/session-api'

export const prerender = false

const handleCharts = async (request: Request): Promise<Response> => {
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

    const data = await loadComponentChartAnalytics({
      workspaceId: actor.workspaceId,
      params,
    })

    await writeAuditEvent({
      action: 'ANALYTICS_COMPONENTS_CHARTS_READ',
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
    console.error('Error loading component analytics charts:', error)
    return analyticsJsonResponse({ error: 'Internal server error' }, 500)
  }
}

export const GET: APIRoute = async ({ request }) => {
  try {
    return await withDeadline(handleCharts(request), TRAINING_DATA_DEADLINE_MS)
  } catch (error: unknown) {
    if (error instanceof TrainingDataDeadlineExceededError) {
      return analyticsUnavailableResponse()
    }
    if (isDatabaseUnavailableError(error)) {
      return analyticsUnavailableResponse()
    }
    console.error('Error handling component analytics charts:', error)
    return analyticsJsonResponse({ error: 'Internal server error' }, 500)
  }
}
