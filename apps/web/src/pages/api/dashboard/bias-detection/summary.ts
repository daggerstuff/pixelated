import type { APIRoute } from 'astro'

import { resolveAuditActor } from '@/lib/audit/postgres'
import { getSession } from '@/lib/auth/session'
import { readBiasDetectionSummary } from '@/lib/dashboard/bias-detection'
import { initializeDatabase, isDatabaseUnavailableError } from '@/lib/db'
import { createBuildSafeLogger } from '@/lib/logging/build-safe-logger'

const logger = createBuildSafeLogger('bias-detection-summary-api')
const RETRY_AFTER_SECONDS = '1'

function jsonResponse(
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
    return jsonResponse({ error: 'Authentication required' }, 401)
  }

  try {
    initializeDatabase()

    const actor = await resolveAuditActor(session, {
      propagateDatabaseErrors: true,
    })
    if (!actor.userId || !actor.workspaceId) {
      return jsonResponse({ error: 'Workspace not resolved' }, 403)
    }

    const response = await readBiasDetectionSummary(actor.workspaceId)
    return jsonResponse(response, 200)
  } catch (error: unknown) {
    if (isDatabaseUnavailableError(error)) {
      logger.error('Bias detection summary database unavailable', {
        error: error instanceof Error ? error.message : String(error),
      })
      return jsonResponse(
        { error: 'Bias detection summary is temporarily unavailable' },
        503,
        { 'Retry-After': RETRY_AFTER_SECONDS },
      )
    }

    logger.error('Failed to fetch bias detection dashboard summary', {
      error: error instanceof Error ? error.message : String(error),
    })
    return jsonResponse({ error: 'Failed to fetch dashboard data' }, 500)
  }
}
