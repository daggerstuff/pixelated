import type { APIRoute } from 'astro'

import { getSession } from '@/lib/auth/session'
import { createBuildSafeLogger } from '@/lib/logging/build-safe-logger'

const logger = createBuildSafeLogger('pixel-stats-api')
const PIXEL_API_URL = process.env['PIXEL_API_URL'] ?? 'http://localhost:8001'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function unavailableResponse(): Response {
  return jsonResponse(
    {
      available: false,
      error: 'Agent stats backend is unavailable',
    },
    503,
  )
}

export const GET: APIRoute = async ({ request }) => {
  const session = await getSession(request)
  if (!session?.user) {
    return jsonResponse({ error: 'Authentication required' }, 401)
  }

  try {
    const response = await fetch(`${PIXEL_API_URL}/agent-stats`, {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json',
      },
    })

    if (!response.ok) {
      logger.warn('Agent stats backend returned an error', {
        status: response.status,
      })
      return unavailableResponse()
    }

    const data: unknown = await response.json()
    return jsonResponse(data, 200)
  } catch (error: unknown) {
    logger.error('Stats error', {
      error: error instanceof Error ? error.message : String(error),
    })
    return unavailableResponse()
  }
}

export const POST: APIRoute = async ({ request }) => {
  const session = await getSession(request)
  if (!session?.user) {
    return jsonResponse({ error: 'Authentication required' }, 401)
  }

  try {
    const response = await fetch(`${PIXEL_API_URL}/reset-stats`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
    })

    if (!response.ok) {
      logger.warn('Agent stats reset backend returned an error', {
        status: response.status,
      })
      return unavailableResponse()
    }

    return jsonResponse({ success: true }, 200)
  } catch (error: unknown) {
    logger.error('Reset stats error', {
      error: error instanceof Error ? error.message : String(error),
    })
    return unavailableResponse()
  }
}
