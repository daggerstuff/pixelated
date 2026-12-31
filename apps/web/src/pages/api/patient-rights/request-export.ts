import type { APIRoute } from 'astro'
import { z } from 'zod'

import { writeAuditEvent } from '@/lib/audit/postgres'
import { getSession } from '@/lib/auth/session'
import {
  EXPORT_SECTIONS,
  createExportRequest,
  resolvePatientRightsActor,
} from '@/lib/services/patient-rights/patientExportService'

import {
  exportErrorResponse,
  exportJsonResponse,
  readJsonBody,
} from './_shared'

const requestExportSchema = z.object({
  format: z.enum(['json', 'csv']).optional(),
  subjectUserId: z.string().uuid().optional(),
  patientId: z.string().uuid().optional(),
  dataTypes: z.array(z.string().min(1).max(100)).max(32).optional(),
  reason: z.string().max(500).optional(),
  priority: z.enum(['normal', 'high']).optional(),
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

    const parsed = requestExportSchema.safeParse(body.data)
    if (!parsed.success) {
      return exportJsonResponse(
        {
          error: 'Invalid export request',
          code: 'invalid-request',
          details: parsed.error.issues.map((issue) => ({
            path: issue.path.join('.'),
            message: issue.message,
          })),
        },
        400,
      )
    }

    const input = parsed.data
    const subjectUserId = input.subjectUserId ?? input.patientId ?? actor.userId
    const format = input.format ?? 'json'
    const dataTypes = input.dataTypes ?? [...EXPORT_SECTIONS]

    const result = await createExportRequest({
      actor,
      subjectUserId,
      format,
      dataTypes,
      reason: input.reason ?? null,
      priority: input.priority ?? null,
    })

    await writeAuditEvent({
      action: 'EXPORT_REQUESTED',
      userId: actor.userId,
      workspaceId: actor.workspaceId,
      severity: 'LOW',
      resourceType: 'data_export',
      resourceId: result.exportId,
      status: 'success',
      metadata: {
        exportId: result.exportId,
        format: result.format,
        dataTypes,
        counts: result.counts,
      },
    })

    return exportJsonResponse(result, 201)
  } catch (error: unknown) {
    return exportErrorResponse(error)
  }
}
