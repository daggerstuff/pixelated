import type { APIRoute } from 'astro'
import { z } from 'zod'

import { writeAuditEvent } from '@/lib/audit/postgres'
import { getSession } from '@/lib/auth/session'
import {
  conversationExportErrorResponse,
  conversationExportJsonResponse,
  readConversationExportJsonBody,
} from '@/lib/services/export/conversationExportHttp'
import {
  CONVERSATION_EXPORT_DATA_TYPE,
  createConversationExport,
  resolveConversationExportActor,
} from '@/lib/services/export/conversationExportService'

export const prerender = false

const conversationExportSchema = z.object({
  sessionId: z.string().uuid(),
  format: z.literal('json').optional(),
})

export const POST: APIRoute = async ({ request }) => {
  const session = await getSession(request)
  if (!session?.user) {
    return conversationExportJsonResponse(
      { error: 'Authentication required', code: 'unauthenticated' },
      401,
    )
  }

  try {
    const actor = await resolveConversationExportActor(session.user)
    if (!actor) {
      return conversationExportJsonResponse(
        { error: 'User identity not resolved', code: 'forbidden' },
        403,
      )
    }

    const body = await readConversationExportJsonBody(request)
    if (!body.ok) {
      return conversationExportJsonResponse(
        { error: 'Invalid JSON in request body', code: 'invalid-request' },
        400,
      )
    }

    const parsed = conversationExportSchema.safeParse(body.data)
    if (!parsed.success) {
      return conversationExportJsonResponse(
        {
          error: 'Invalid conversation export request',
          code: 'invalid-request',
          details: parsed.error.issues.map((issue) => ({
            path: issue.path.join('.'),
            message: issue.message,
          })),
        },
        400,
      )
    }

    const result = await createConversationExport({
      actor,
      sessionId: parsed.data.sessionId,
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
        format: 'json',
        dataTypes: [CONVERSATION_EXPORT_DATA_TYPE],
        counts: result.counts,
      },
    })

    return conversationExportJsonResponse(result, 201, {
      'X-Export-Token': result.downloadToken,
    })
  } catch (error: unknown) {
    return conversationExportErrorResponse(error)
  }
}
