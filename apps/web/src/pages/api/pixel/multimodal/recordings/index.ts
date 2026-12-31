import type { APIRoute } from 'astro'

import {
  AUDIT_RETRY_AFTER_SECONDS,
  auditJsonResponse,
} from '@/lib/audit/route-support'
import { getSession } from '@/lib/auth/session'
import { isDatabaseUnavailableError } from '@/lib/db'
import { isUuid } from '@/lib/services/multimodal/multimodal-http'
import {
  listAudioRecordings,
  resolveMultimodalActor,
} from '@/lib/services/multimodal/multimodal-service'

export const prerender = false

export const GET: APIRoute = async ({ request }) => {
  const session = await getSession(request)
  if (!session?.user) {
    return auditJsonResponse({ error: 'Authentication required' }, 401)
  }

  const url = new URL(request.url)
  const rawSessionId = (url.searchParams.get('sessionId') ?? '').trim()
  if (rawSessionId && !isUuid(rawSessionId)) {
    return auditJsonResponse(
      { error: 'sessionId must be a UUID', code: 'INVALID_SESSION_ID' },
      400,
    )
  }
  const sessionId = rawSessionId || null

  try {
    const actor = await resolveMultimodalActor(session)
    if (!actor.userId) {
      return auditJsonResponse({ error: 'User identity not resolved' }, 403)
    }
    if (!actor.workspaceId) {
      return auditJsonResponse({ error: 'Workspace not resolved' }, 403)
    }

    const recordings = await listAudioRecordings(actor.workspaceId, sessionId)
    return auditJsonResponse({ recordings }, 200)
  } catch (error: unknown) {
    if (isDatabaseUnavailableError(error)) {
      console.error('Multimodal recordings database unavailable:', error)
      return auditJsonResponse(
        {
          error: 'Multimodal storage is temporarily unavailable',
          code: 'MULTIMODAL_STORAGE_UNAVAILABLE',
        },
        503,
        { 'Retry-After': AUDIT_RETRY_AFTER_SECONDS },
      )
    }
    console.error('Error loading audio recordings:', error)
    return auditJsonResponse({ error: 'Internal server error' }, 500)
  }
}
