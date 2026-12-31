import type { APIRoute } from 'astro'
import { z } from 'zod'

import { getSession } from '@/lib/auth/session'
import {
  cancelExport,
  resolvePatientRightsActor,
} from '@/lib/services/patient-rights/patientExportService'

import {
  exportErrorResponse,
  exportJsonResponse,
  readJsonBody,
} from './_shared'

const cancelExportSchema = z.object({
  exportId: z.string().min(1, 'exportId is required'),
  reason: z.string().max(500).optional(),
})

export const POST: APIRoute = async ({ request }) => {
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

    const body = await readJsonBody(request)
    if (!body.ok) {
      return exportJsonResponse(
        { error: 'Invalid JSON in request body', code: 'invalid-request' },
        400,
      )
    }

    const parsed = cancelExportSchema.safeParse(body.data)
    if (!parsed.success) {
      return exportJsonResponse(
        {
          error: 'Invalid cancel export request',
          code: 'invalid-request',
          details: parsed.error.issues.map((issue) => ({
            path: issue.path.join('.'),
            message: issue.message,
          })),
        },
        400,
      )
    }

    const result = await cancelExport({
      actor,
      exportId: parsed.data.exportId,
      reason: parsed.data.reason ?? null,
    })
    return exportJsonResponse(result, 200)
  } catch (error: unknown) {
    return exportErrorResponse(error)
  }
}
