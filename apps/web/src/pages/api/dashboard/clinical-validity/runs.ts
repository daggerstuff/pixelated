import type { APIRoute } from 'astro'

import { writeAuditEvent } from '@/lib/audit/postgres'
import {
  AUDIT_RETRY_AFTER_SECONDS,
  auditJsonResponse,
} from '@/lib/audit/route-support'
import { getSession } from '@/lib/auth/session'
import { isDatabaseUnavailableError } from '@/lib/db'
import {
  enqueueClinicalValidityRun,
  isClinicalValidityActiveRunConflict,
  isClinicalValidityRunnerConfigured,
  resolveClinicalValidityActor,
} from '@/lib/services/clinical-validity/clinicalValidityService'

export const prerender = false

export const POST: APIRoute = async ({ request }) => {
  const session = await getSession(request)
  if (!session?.user) {
    return auditJsonResponse({ error: 'Authentication required' }, 401)
  }
  if (!isClinicalValidityRunnerConfigured()) {
    return auditJsonResponse(
      {
        error: 'Clinical validity runner is not configured',
        code: 'CLINICAL_VALIDITY_RUNNER_NOT_CONFIGURED',
      },
      503,
      { 'Retry-After': AUDIT_RETRY_AFTER_SECONDS },
    )
  }

  try {
    const actor = await resolveClinicalValidityActor(session)
    if (!actor.userId) {
      return auditJsonResponse({ error: 'User identity not resolved' }, 403)
    }
    if (!actor.workspaceId) {
      return auditJsonResponse({ error: 'Workspace not resolved' }, 403)
    }

    const run = await enqueueClinicalValidityRun({
      userId: actor.userId,
      workspaceId: actor.workspaceId,
    })

    await writeAuditEvent({
      action: 'CLINICAL_VALIDITY_RUN_REQUESTED',
      userId: actor.userId,
      workspaceId: actor.workspaceId,
      severity: 'LOW',
      resourceType: 'clinical_validity_run',
      resourceId: run.id,
      status: 'success',
      metadata: { runId: run.id, scope: run.scope },
    })

    return auditJsonResponse({ runId: run.id, status: run.status, run }, 202)
  } catch (error: unknown) {
    if (isClinicalValidityActiveRunConflict(error)) {
      return auditJsonResponse(
        {
          error: 'A clinical validity run is already active',
          code: 'CLINICAL_VALIDITY_RUN_ACTIVE',
        },
        409,
      )
    }
    if (isDatabaseUnavailableError(error)) {
      console.error('Clinical validity enqueue database unavailable:', error)
      return auditJsonResponse(
        {
          error: 'Clinical validity data is temporarily unavailable',
          code: 'CLINICAL_VALIDITY_STORAGE_UNAVAILABLE',
        },
        503,
        { 'Retry-After': AUDIT_RETRY_AFTER_SECONDS },
      )
    }
    console.error('Error enqueuing clinical validity run:', error)
    return auditJsonResponse({ error: 'Internal server error' }, 500)
  }
}
