import type { APIRoute } from 'astro'

import { writeAuditEvent } from '@/lib/audit/postgres'
import { getSession } from '@/lib/auth/session'
import {
  downloadExport,
  resolvePatientRightsActor,
} from '@/lib/services/patient-rights/patientExportService'

import {
  exportDownloadResponse,
  exportErrorResponse,
  exportJsonResponse,
} from './_shared'

export const GET: APIRoute = async ({ request }) => {
  const url = new URL(request.url)

  // `getSession` reads `?token=` ahead of the cookie, so reject it before
  // authenticating: download tokens belong only in `X-Export-Token`.
  if (url.searchParams.has('token')) {
    return exportJsonResponse(
      {
        error: 'Download tokens must be sent in the X-Export-Token header',
        code: 'token-in-query',
      },
      400,
    )
  }

  const session = await getSession(request)
  if (!session?.user) {
    return exportJsonResponse(
      { error: 'Authentication required', code: 'unauthenticated' },
      401,
    )
  }

  try {
    const actor = await resolvePatientRightsActor(session)
    if (!actor) {
      return exportJsonResponse(
        { error: 'User identity not resolved', code: 'forbidden' },
        403,
      )
    }

    const exportId = url.searchParams.get('exportId')?.trim()
    if (!exportId) {
      return exportJsonResponse(
        { error: 'exportId is required', code: 'invalid-request' },
        400,
      )
    }

    const result = await downloadExport({
      actor,
      exportId,
      headerToken: request.headers.get('X-Export-Token'),
    })

    await writeAuditEvent({
      action: 'EXPORT_DOWNLOADED',
      userId: actor.userId,
      workspaceId: actor.workspaceId,
      severity: 'LOW',
      resourceType: 'data_export',
      resourceId: result.exportId,
      status: 'success',
      metadata: { exportId: result.exportId, format: result.format },
    })

    return exportDownloadResponse(result)
  } catch (error: unknown) {
    return exportErrorResponse(error)
  }
}
