import type { APIRoute } from 'astro'

import {
  AUDIT_RETRY_AFTER_SECONDS,
  auditJsonResponse,
} from '@/lib/audit/route-support'
import { getSession } from '@/lib/auth/session'
import { isDatabaseUnavailableError } from '@/lib/db'
import {
  listClinicalValidityRuns,
  resolveClinicalValidityActor,
} from '@/lib/services/clinical-validity/clinicalValidityService'

export const prerender = false

export const GET: APIRoute = async ({ request }) => {
  const session = await getSession(request)
  if (!session?.user) {
    return auditJsonResponse({ error: 'Authentication required' }, 401)
  }

  try {
    const actor = await resolveClinicalValidityActor(session)
    if (!actor.userId) {
      return auditJsonResponse({ error: 'User identity not resolved' }, 403)
    }
    if (!actor.workspaceId) {
      return auditJsonResponse({ error: 'Workspace not resolved' }, 403)
    }

    const { latestRun, runs } = await listClinicalValidityRuns(
      actor.workspaceId,
    )
    return auditJsonResponse({ latestRun, runs }, 200)
  } catch (error: unknown) {
    if (isDatabaseUnavailableError(error)) {
      console.error('Clinical validity database unavailable:', error)
      return auditJsonResponse(
        {
          error: 'Clinical validity data is temporarily unavailable',
          code: 'CLINICAL_VALIDITY_STORAGE_UNAVAILABLE',
        },
        503,
        { 'Retry-After': AUDIT_RETRY_AFTER_SECONDS },
      )
    }
    console.error('Error loading clinical validity runs:', error)
    return auditJsonResponse({ error: 'Internal server error' }, 500)
  }
}
