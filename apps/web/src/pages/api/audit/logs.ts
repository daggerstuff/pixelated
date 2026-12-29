import type { APIRoute } from 'astro'

import { resolveAuditActor, writeAuditEvent } from '@/lib/audit/postgres'
import {
  AUDIT_RETRY_AFTER_SECONDS,
  auditJsonResponse,
  hasAdminRole,
  toIsoTimestamp,
} from '@/lib/audit/route-support'
import { getSession } from '@/lib/auth/session'
import { isDatabaseUnavailableError, query } from '@/lib/db'

const AUDIT_LOGS_DEFAULT_LIMIT = 100
const AUDIT_LOGS_MAX_LIMIT = 500
const AUDIT_LOGS_DEFAULT_OFFSET = 0
const AUDIT_LOGS_MAX_OFFSET = 10000

const AUDIT_LOGS_SEVERITIES = ['LOW', 'MEDIUM', 'HIGH'] as const
const AUDIT_LOGS_STATUSES = ['success', 'failure', 'error'] as const

const LOG_COLUMNS =
  'id, created_at, action, user_id, resource_type, resource_id, changes, status, severity'

interface AuditLogRow {
  id: string
  created_at: Date | string
  action: string
  user_id: string | null
  resource_type: string | null
  resource_id: string | null
  changes: Record<string, unknown> | null
  status: string | null
  severity: string | null
}

interface AuditLogFilters {
  eventType?: string
  userId?: string
  sessionId?: string
  resourceType?: string
  status?: string
  severity?: string
}

interface AuditLogApiEntry {
  id: string
  timestamp: string
  createdAt: string
  eventType: string
  action: string
  userId: string | null
  resourceType: string | null
  resourceId: string | null
  resource: { type: string | null; id: string | null }
  status: string | null
  severity: string | null
  metadata: Record<string, unknown>
}

function parseBoundedInteger(
  raw: string | null,
  fallback: number,
  min: number,
  max: number,
): number | null {
  if (raw === null) return fallback
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return null
  const value = Number(trimmed)
  if (!Number.isSafeInteger(value) || value < min || value > max) return null
  return value
}

function parseFilterText(
  raw: string | null,
  maxLength: number,
): { valid: boolean; value?: string } {
  if (raw === null) return { valid: true }
  const trimmed = raw.trim()
  if (trimmed.length === 0 || trimmed.length > maxLength) {
    return { valid: false }
  }
  return { valid: true, value: trimmed }
}

export const GET: APIRoute = async ({ request }) => {
  const session = await getSession(request)
  if (!session) {
    return auditJsonResponse({ error: 'Authentication required' }, 401)
  }
  if (!hasAdminRole(session)) {
    return auditJsonResponse({ error: 'Forbidden' }, 403)
  }

  const params = new URL(request.url).searchParams

  const limit = parseBoundedInteger(
    params.get('limit'),
    AUDIT_LOGS_DEFAULT_LIMIT,
    1,
    AUDIT_LOGS_MAX_LIMIT,
  )
  if (limit === null) {
    return auditJsonResponse(
      {
        error: `Invalid limit; expected an integer between 1 and ${AUDIT_LOGS_MAX_LIMIT}`,
      },
      400,
    )
  }

  const offset = parseBoundedInteger(
    params.get('offset'),
    AUDIT_LOGS_DEFAULT_OFFSET,
    0,
    AUDIT_LOGS_MAX_OFFSET,
  )
  if (offset === null) {
    return auditJsonResponse(
      {
        error: `Invalid offset; expected an integer between 0 and ${AUDIT_LOGS_MAX_OFFSET}`,
      },
      400,
    )
  }

  const eventType = parseFilterText(params.get('eventType'), 50)
  const userId = parseFilterText(params.get('userId'), 255)
  const sessionId = parseFilterText(params.get('sessionId'), 255)
  const resourceType = parseFilterText(params.get('resourceType'), 50)
  const statusRaw = parseFilterText(params.get('status'), 20)
  const severityRaw = parseFilterText(params.get('severity'), 16)

  if (
    !eventType.valid ||
    !userId.valid ||
    !sessionId.valid ||
    !resourceType.valid ||
    !statusRaw.valid ||
    !severityRaw.valid
  ) {
    return auditJsonResponse(
      { error: 'Invalid filter parameter; filter values must be non-empty' },
      400,
    )
  }

  const status = statusRaw.value?.toLowerCase()
  if (
    status !== undefined &&
    !AUDIT_LOGS_STATUSES.includes(
      status as (typeof AUDIT_LOGS_STATUSES)[number],
    )
  ) {
    return auditJsonResponse(
      { error: 'Invalid status; expected success, failure, or error' },
      400,
    )
  }

  const severity = severityRaw.value?.toUpperCase()
  if (
    severity !== undefined &&
    !AUDIT_LOGS_SEVERITIES.includes(
      severity as (typeof AUDIT_LOGS_SEVERITIES)[number],
    )
  ) {
    return auditJsonResponse(
      { error: 'Invalid severity; expected LOW, MEDIUM, or HIGH' },
      400,
    )
  }

  const filters: AuditLogFilters = {
    ...(eventType.value ? { eventType: eventType.value } : {}),
    ...(userId.value ? { userId: userId.value } : {}),
    ...(sessionId.value ? { sessionId: sessionId.value } : {}),
    ...(resourceType.value ? { resourceType: resourceType.value } : {}),
    ...(status ? { status } : {}),
    ...(severity ? { severity } : {}),
  }

  try {
    const actor = await resolveAuditActor(session, {
      propagateDatabaseErrors: true,
    })
    if (!actor.userId) {
      return auditJsonResponse({ error: 'User identity not resolved' }, 403)
    }
    if (!actor.workspaceId) {
      return auditJsonResponse({ error: 'Workspace not resolved' }, 403)
    }

    const whereParams: unknown[] = [actor.workspaceId]
    const clauses: string[] = ['workspace_id = $1']

    const addClause = (
      clause: (placeholder: string) => string,
      value: string,
    ) => {
      whereParams.push(value)
      clauses.push(clause(`$${whereParams.length}`))
    }

    if (filters.eventType) {
      addClause((placeholder) => `action = ${placeholder}`, filters.eventType)
    }
    if (filters.userId) {
      addClause((placeholder) => `user_id = ${placeholder}`, filters.userId)
    }
    if (filters.sessionId) {
      addClause(
        (placeholder) =>
          `(resource_id = ${placeholder} OR changes->>'sessionId' = ${placeholder})`,
        filters.sessionId,
      )
    }
    if (filters.resourceType) {
      addClause(
        (placeholder) => `resource_type = ${placeholder}`,
        filters.resourceType,
      )
    }
    if (filters.status) {
      addClause((placeholder) => `status = ${placeholder}`, filters.status)
    }
    if (filters.severity) {
      addClause((placeholder) => `severity = ${placeholder}`, filters.severity)
    }

    const whereSql = `WHERE ${clauses.join(' AND ')}`

    const countResult = await query<{ total: number | string }>(
      `SELECT count(*)::int AS total FROM audit_logs ${whereSql}`,
      whereParams,
    )
    const total = Number(countResult.rows[0]?.total ?? 0)

    const rowsResult = await query<AuditLogRow>(
      `SELECT ${LOG_COLUMNS} FROM audit_logs ${whereSql}
       ORDER BY created_at DESC, id DESC
       LIMIT $${whereParams.length + 1} OFFSET $${whereParams.length + 2}`,
      [...whereParams, limit, offset],
    )

    const logs: AuditLogApiEntry[] = rowsResult.rows.map((row) => {
      const timestamp = toIsoTimestamp(row.created_at)
      const metadata =
        row.changes &&
        typeof row.changes === 'object' &&
        !Array.isArray(row.changes)
          ? row.changes
          : {}
      return {
        id: row.id,
        timestamp,
        createdAt: timestamp,
        eventType: row.action,
        action: row.action,
        userId: row.user_id,
        resourceType: row.resource_type,
        resourceId: row.resource_id,
        resource: { type: row.resource_type, id: row.resource_id },
        status: row.status,
        severity: row.severity,
        metadata,
      }
    })

    await writeAuditEvent({
      action: 'AUDIT_LOGS_READ',
      userId: actor.userId,
      workspaceId: actor.workspaceId,
      severity: 'LOW',
      resourceType: 'audit_logs',
      status: 'success',
      metadata: {
        limit,
        offset,
        filters,
        count: Number.isFinite(total) ? total : 0,
      },
    })

    return auditJsonResponse(
      {
        logs,
        pagination: {
          limit,
          offset,
          total: Number.isFinite(total) ? total : 0,
          hasMore: offset + logs.length < total,
        },
      },
      200,
    )
  } catch (error: unknown) {
    if (isDatabaseUnavailableError(error)) {
      console.error('Audit logs database unavailable:', error)
      return auditJsonResponse(
        { error: 'Audit logs are temporarily unavailable' },
        503,
        { 'Retry-After': AUDIT_RETRY_AFTER_SECONDS },
      )
    }
    console.error('Error fetching audit logs:', error)
    return auditJsonResponse({ error: 'Internal server error' }, 500)
  }
}
