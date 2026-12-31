import type { APIRoute } from 'astro'

import { writeAuditEvent } from '@/lib/audit/postgres'
import { getSession } from '@/lib/auth/session'
import {
  conversationExportDownloadResponse,
  conversationExportErrorResponse,
  conversationExportJsonResponse,
} from '@/lib/services/export/conversationExportHttp'
import {
  downloadConversationExport,
  resolveConversationExportActor,
} from '@/lib/services/export/conversationExportService'

export const prerender = false

export const GET: APIRoute = async ({ params, request }) => {
  const url = new URL(request.url)

  // `getSession` reads `?token=` ahead of the cookie, so reject it before
  // authenticating: download tokens belong only in `X-Export-Token`.
  if (url.searchParams.has('token')) {
    return conversationExportJsonResponse(
      {
        error: 'Download tokens must be sent in the X-Export-Token header',
        code: 'token-in-query',
      },
      400,
    )
  }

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

    const exportId = params['id']
    if (!exportId) {
      return conversationExportJsonResponse(
        { error: 'exportId is required', code: 'invalid-request' },
        400,
      )
    }

    const result = await downloadConversationExport({
      actor,
      exportId,
      headerToken: request.headers.get('X-Export-Token'),
      hasQueryToken: url.searchParams.has('token'),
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

    return conversationExportDownloadResponse(result)
  } catch (error: unknown) {
    return conversationExportErrorResponse(error)
  }
}
