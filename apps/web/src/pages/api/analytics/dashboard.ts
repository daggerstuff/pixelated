import type { APIRoute } from 'astro'

import { resolveAuditActor, writeAuditEvent } from '@/lib/audit/postgres'
import { getSession } from '@/lib/auth/session'
import { isDatabaseUnavailableError } from '@/lib/db'
import {
  analyticsJsonResponse,
  analyticsUnavailableResponse,
  loadDashboardAnalytics,
  parseDashboardFilters,
  parseDashboardQuery,
  type DashboardFilters,
} from '@/lib/services/analytics/analytics-query'
import {
  TrainingDataDeadlineExceededError,
  TRAINING_DATA_DEADLINE_MS,
  withDeadline,
} from '@/lib/services/training/session-api'

export const prerender = false

const parsePostFilters = async (
  request: Request,
): Promise<
  { ok: true; value: DashboardFilters } | { ok: false; error: string }
> => {
  const rawBody = await request.text()
  let body: unknown = {}
  if (rawBody.trim().length > 0) {
    try {
      body = JSON.parse(rawBody)
    } catch {
      return { ok: false, error: 'Invalid JSON body' }
    }
  }
  return parseDashboardFilters(body)
}

const handleDashboard = async (
  request: Request,
  method: 'GET' | 'POST',
): Promise<Response> => {
  const session = await getSession(request)
  if (!session?.user) {
    return analyticsJsonResponse({ error: 'Authentication required' }, 401)
  }

  const parsed =
    method === 'GET'
      ? parseDashboardQuery(new URL(request.url))
      : await parsePostFilters(request)
  if (!parsed.ok) {
    return analyticsJsonResponse(
      { error: parsed.error, code: 'invalid-query-params' },
      400,
    )
  }
  const filters = parsed.value

  try {
    const actor = await resolveAuditActor(session, {
      propagateDatabaseErrors: true,
    })
    if (!actor.userId || !actor.workspaceId) {
      return analyticsJsonResponse({ error: 'Workspace not resolved' }, 403)
    }

    const data = await loadDashboardAnalytics({
      workspaceId: actor.workspaceId,
      filters,
    })

    await writeAuditEvent({
      action: 'ANALYTICS_DASHBOARD_READ',
      userId: actor.userId,
      workspaceId: actor.workspaceId,
      severity: 'LOW',
      resourceType: 'analytics_dashboard',
      resourceId: actor.workspaceId,
      status: 'success',
      metadata: {
        timeRange: filters.timeRange,
        userSegment: filters.userSegment,
        skillCategory: filters.skillCategory,
        sessionCount: data.cohort.sessionCount,
        biasAnalysisCount: data.bias.totalAnalyses,
      },
    })

    return analyticsJsonResponse(data, 200)
  } catch (error: unknown) {
    if (isDatabaseUnavailableError(error)) {
      return analyticsUnavailableResponse()
    }
    console.error('Error loading analytics dashboard:', error)
    return analyticsJsonResponse({ error: 'Internal server error' }, 500)
  }
}

const handleWithDeadline = async (
  request: Request,
  method: 'GET' | 'POST',
): Promise<Response> => {
  try {
    return await withDeadline(
      handleDashboard(request, method),
      TRAINING_DATA_DEADLINE_MS,
    )
  } catch (error: unknown) {
    if (error instanceof TrainingDataDeadlineExceededError) {
      return analyticsUnavailableResponse()
    }
    if (isDatabaseUnavailableError(error)) {
      return analyticsUnavailableResponse()
    }
    console.error('Error handling analytics dashboard request:', error)
    return analyticsJsonResponse({ error: 'Internal server error' }, 500)
  }
}

export const GET: APIRoute = ({ request }) => handleWithDeadline(request, 'GET')

export const POST: APIRoute = ({ request }) =>
  handleWithDeadline(request, 'POST')
