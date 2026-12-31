/**
 * Response helpers for the conversation export API routes.
 *
 * Every export response is private and uncacheable; downloads additionally
 * carry attachment and hardening headers so a browser never renders the file.
 */

import { isDatabaseUnavailableError } from '@/lib/db'
import { createBuildSafeLogger } from '@/lib/logging/build-safe-logger'
import {
  isPatientExportError,
  type ExportDownloadResult,
} from '@/lib/services/patient-rights/patientExportService'

const logger = createBuildSafeLogger('conversation-export')

const CONVERSATION_EXPORT_CACHE_CONTROL = 'private, no-store'
const CONVERSATION_EXPORT_RETRY_AFTER_SECONDS = '1'

export function conversationExportJsonResponse(
  body: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': CONVERSATION_EXPORT_CACHE_CONTROL,
      ...extraHeaders,
    },
  })
}

function sanitizeFileName(fileName: string): string {
  const cleaned = fileName.replace(/[^A-Za-z0-9._-]/g, '_')
  return cleaned.length > 0 ? cleaned : 'conversation-export'
}

export function conversationExportDownloadResponse(
  result: ExportDownloadResult,
): Response {
  return new Response(result.content, {
    status: 200,
    headers: {
      'Content-Type': result.contentType,
      'Content-Disposition': `attachment; filename="${sanitizeFileName(result.fileName)}"`,
      'Cache-Control': CONVERSATION_EXPORT_CACHE_CONTROL,
      'Content-Security-Policy': "default-src 'none'",
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    },
  })
}

export function conversationExportErrorResponse(error: unknown): Response {
  if (isPatientExportError(error)) {
    return conversationExportJsonResponse(
      { error: error.message, code: error.code },
      error.status,
    )
  }
  if (isDatabaseUnavailableError(error)) {
    return conversationExportJsonResponse(
      {
        error: 'Export service is temporarily unavailable',
        code: 'service-unavailable',
      },
      503,
      { 'Retry-After': CONVERSATION_EXPORT_RETRY_AFTER_SECONDS },
    )
  }
  logger.error('Unexpected conversation export error', {
    error: error instanceof Error ? error.message : String(error),
  })
  return conversationExportJsonResponse(
    { error: 'Internal server error', code: 'internal-error' },
    500,
  )
}

export async function readConversationExportJsonBody(
  request: Request,
): Promise<{ ok: true; data: unknown } | { ok: false }> {
  try {
    const text = await request.text()
    if (text.trim().length === 0) return { ok: false }
    return { ok: true, data: JSON.parse(text) as unknown }
  } catch {
    return { ok: false }
  }
}
