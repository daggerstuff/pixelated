import type { APIRoute } from 'astro'

import { getSession } from '@/lib/auth/session'
import {
  listExports,
  resolvePatientRightsActor,
} from '@/lib/services/patient-rights/patientExportService'

import { exportErrorResponse, exportJsonResponse } from './_shared'

function parseBoundedQueryInt(
  raw: string | null,
  min: number,
  max: number,
): number | undefined | null {
  if (raw === null) return undefined
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return null
  const value = Number(trimmed)
  if (!Number.isSafeInteger(value) || value < min || value > max) return null
  return value
}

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

    const params = new URL(request.url).searchParams
    const limit = parseBoundedQueryInt(params.get('limit'), 1, 500)
    if (limit === null) {
      return exportJsonResponse(
        {
          error: 'Invalid limit; expected an integer between 1 and 500',
          code: 'invalid-request',
        },
        400,
      )
    }
    const offset = parseBoundedQueryInt(params.get('offset'), 0, 10000)
    if (offset === null) {
      return exportJsonResponse(
        {
          error: 'Invalid offset; expected an integer between 0 and 10000',
          code: 'invalid-request',
        },
        400,
      )
    }

    const result = await listExports({ actor, limit, offset })
    return exportJsonResponse(result, 200)
  } catch (error: unknown) {
    return exportErrorResponse(error)
  }
}
