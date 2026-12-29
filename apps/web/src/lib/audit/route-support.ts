import { getUserRoles, type Session } from '@/lib/auth/session'

export const AUDIT_RETRY_AFTER_SECONDS = '1'

export function auditJsonResponse(
  body: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      ...extraHeaders,
    },
  })
}

export function hasAdminRole(session: Session): boolean {
  return getUserRoles(session).includes('admin')
}

export function toIsoTimestamp(value: unknown): string {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? '' : value.toISOString()
  }
  if (typeof value === 'string' || typeof value === 'number') {
    const parsed = new Date(value)
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString()
    return typeof value === 'string' ? value : ''
  }
  return ''
}
