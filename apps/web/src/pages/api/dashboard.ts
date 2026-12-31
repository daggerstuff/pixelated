export const prerender = false

import type { APIRoute } from 'astro'

import { resolveInternalUserId } from '@/lib/auth/internal-identity'
import { getSession } from '@/lib/auth/session'
import { readDashboardSnapshot } from '@/lib/dashboard/read'
import { isDatabaseUnavailableError } from '@/lib/db'

import { createBuildSafeLogger } from '../../lib/logging/build-safe-logger'

const logger = createBuildSafeLogger('default')
const RETRY_AFTER_SECONDS = '1'

function dashboardJsonResponse(
  body: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      ...extraHeaders,
    },
  })
}

export const GET: APIRoute = async ({ request }) => {
  const session = await getSession(request)
  if (!session?.user) {
    return dashboardJsonResponse({ error: 'Authentication required' }, 401)
  }

  try {
    const therapistId = await resolveInternalUserId(session.user, {
      propagateDatabaseErrors: true,
    })
    if (!therapistId) {
      return dashboardJsonResponse({ error: 'User identity not resolved' }, 403)
    }

    const snapshot = await readDashboardSnapshot(therapistId)

    return dashboardJsonResponse({
      ...snapshot,
      user: {
        id: therapistId,
        email: session.user.email ?? null,
        role: session.user.role,
      },
    })
  } catch (error: unknown) {
    if (isDatabaseUnavailableError(error)) {
      logger.error('Dashboard database unavailable', {
        error: error instanceof Error ? error.message : String(error),
      })
      return dashboardJsonResponse(
        { error: 'Dashboard is temporarily unavailable' },
        503,
        { 'Retry-After': RETRY_AFTER_SECONDS },
      )
    }
    logger.error('Dashboard API error', {
      error: error instanceof Error ? error.message : String(error),
    })
    return dashboardJsonResponse({ error: 'Internal server error' }, 500)
  }
}
