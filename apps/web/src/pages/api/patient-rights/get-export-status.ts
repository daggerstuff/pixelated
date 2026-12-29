import type { APIRoute } from 'astro'

import { getSession } from '@/lib/auth/session'
import {
  getExportStatus,
  resolvePatientRightsActor,
} from '@/lib/services/patient-rights/patientExportService'

import { exportErrorResponse, exportJsonResponse } from './_shared'

export const GET: APIRoute = async ({ request }) => {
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

    const exportId = new URL(request.url).searchParams.get('exportId')?.trim()
    if (!exportId) {
      return exportJsonResponse(
        { error: 'exportId is required', code: 'invalid-request' },
        400,
      )
    }

    const result = await getExportStatus({ actor, exportId })
    return exportJsonResponse(result, 200)
  } catch (error: unknown) {
    return exportErrorResponse(error)
  }
}
