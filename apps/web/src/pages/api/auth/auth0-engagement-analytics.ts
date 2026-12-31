import type { APIRoute } from 'astro'

import { resolveAuditActor, writeAuditEvent } from '@/lib/audit/postgres'
import { getSession } from '@/lib/auth/session'
import { isDatabaseUnavailableError } from '@/lib/db'
import {
  analyticsJsonResponse,
  analyticsUnavailableResponse,
  loadEngagementAnalytics,
  parseEngagementParams,
} from '@/lib/services/analytics/analytics-query'
import {
  TrainingDataDeadlineExceededError,
  TRAINING_DATA_DEADLINE_MS,
  withDeadline,
} from '@/lib/services/training/session-api'

export const prerender = false

const handleEngagementAnalytics = async (
  request: Request,
): Promise<Response> => {
  const session = await getSession(request)
  if (!session?.user) {
    return analyticsJsonResponse({ error: 'Authentication required' }, 401)
  }

  const parsed = parseEngagementParams(new URL(request.url))
  if (!parsed.ok) {
    return analyticsJsonResponse(
      { error: parsed.error, code: 'invalid-query-params' },
      400,
    )
  }

  try {
    const actor = await resolveAuditActor(session, {
      propagateDatabaseErrors: true,
    })
    if (!actor.userId || !actor.workspaceId) {
      return analyticsJsonResponse({ error: 'Workspace not resolved' }, 403)
    }

    const data = await loadEngagementAnalytics({
      workspaceId: actor.workspaceId,
      timeRangeDays: parsed.value.timeRangeDays,
    })

    await writeAuditEvent({
      action: 'AUTH0_ENGAGEMENT_ANALYTICS_READ',
      userId: actor.userId,
      workspaceId: actor.workspaceId,
      severity: 'LOW',
      resourceType: 'analytics_engagement',
      resourceId: actor.workspaceId,
      status: 'success',
      metadata: {
        timeRangeDays: parsed.value.timeRangeDays,
        totalSessions: data.totalSessions,
        activeUsers: data.activeUsers,
      },
    })

    return analyticsJsonResponse(data, 200)
  } catch (error: unknown) {
    if (isDatabaseUnavailableError(error)) {
      return analyticsUnavailableResponse()
    }
    console.error('Error loading auth0 engagement analytics:', error)
    return analyticsJsonResponse({ error: 'Internal server error' }, 500)
  }
}

export const GET: APIRoute = async ({ request }) => {
  try {
    return await withDeadline(
      handleEngagementAnalytics(request),
      TRAINING_DATA_DEADLINE_MS,
    )
  } catch (error: unknown) {
    if (error instanceof TrainingDataDeadlineExceededError) {
      return analyticsUnavailableResponse()
    }
    if (isDatabaseUnavailableError(error)) {
      return analyticsUnavailableResponse()
    }
    console.error('Error handling auth0 engagement analytics:', error)
    return analyticsJsonResponse({ error: 'Internal server error' }, 500)
  }
}
