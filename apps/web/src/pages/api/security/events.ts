import type { APIRoute } from 'astro'

import { resolveAuditActor } from '@/lib/audit/postgres'
import {
  AUDIT_RETRY_AFTER_SECONDS,
  auditJsonResponse,
  hasAdminRole,
  toIsoTimestamp,
} from '@/lib/audit/route-support'
import { getSession } from '@/lib/auth/session'
import { isDatabaseUnavailableError, query } from '@/lib/db'

const DEFAULT_LIMIT = 100
const MAX_LIMIT = 500

const SEVERITY_FILTERS = ['low', 'medium', 'high', 'critical'] as const
type SecurityEventSeverity = (typeof SEVERITY_FILTERS)[number]

const EVENT_TYPES = ['login', 'access', 'data', 'system'] as const
type SecurityEventType = (typeof EVENT_TYPES)[number]

const LOGIN_PATTERN = '(AUTH|LOGIN|LOGOUT|SIGNIN|SIGNOUT)'
const ACCESS_PATTERN = '(ACCESS|READ|VIEW|EXPORT|DOWNLOAD|COACH)'
const DATA_PATTERN =
  '(DATA|CREATE|UPDATE|DELETE|RETENTION|CONSENT|FEEDBACK|MESSAGE)'

const LOGIN_SQL = `UPPER(COALESCE(action, '')) ~ '${LOGIN_PATTERN}'`
const ACCESS_SQL = `UPPER(COALESCE(action, '')) ~ '${ACCESS_PATTERN}'`
const DATA_SQL = `UPPER(COALESCE(action, '')) ~ '${DATA_PATTERN}'`

const LOGIN_REGEX = new RegExp(LOGIN_PATTERN)
const ACCESS_REGEX = new RegExp(ACCESS_PATTERN)
const DATA_REGEX = new RegExp(DATA_PATTERN)

const SECURITY_STATS_SQL = `SELECT
  count(*)::int AS total,
  count(*) FILTER (WHERE created_at >= NOW() - INTERVAL '24 hours')::int AS last_24h,
  count(*) FILTER (WHERE created_at >= NOW() - INTERVAL '7 days')::int AS last_7d,
  count(*) FILTER (WHERE severity = 'HIGH')::int AS high,
  count(*) FILTER (WHERE severity = 'MEDIUM')::int AS medium,
  count(*) FILTER (WHERE severity = 'LOW')::int AS low
FROM audit_logs
WHERE workspace_id = $1`

const SECURITY_EVENTS_SELECT_SQL = `SELECT
  id,
  created_at,
  action,
  user_id,
  resource_type,
  resource_id,
  changes,
  status,
  severity
FROM audit_logs`

interface SecurityStatsRow {
  total: number | string | null
  last_24h: number | string | null
  last_7d: number | string | null
  high: number | string | null
  medium: number | string | null
  low: number | string | null
}

interface SecurityEventRow {
  id: string | number
  created_at: Date | string | null
  action: string | null
  user_id: string | null
  resource_type: string | null
  resource_id: string | null
  changes: unknown
  status: string | null
  severity: string | null
}

interface ParsedEventQuery {
  severity: SecurityEventSeverity | null
  type: SecurityEventType | null
  limit: number
}

function toCount(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.trunc(value)
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return Math.trunc(parsed)
  }
  return 0
}

function parseEventQuery(
  searchParams: URLSearchParams,
): ParsedEventQuery | null {
  let severity: SecurityEventSeverity | null = null
  if (searchParams.has('severity')) {
    const raw = (searchParams.get('severity') ?? '').trim().toLowerCase()
    if (!(SEVERITY_FILTERS as readonly string[]).includes(raw)) return null
    severity = raw as SecurityEventSeverity
  }

  let type: SecurityEventType | null = null
  if (searchParams.has('type')) {
    const raw = (searchParams.get('type') ?? '').trim().toLowerCase()
    if (!(EVENT_TYPES as readonly string[]).includes(raw)) return null
    type = raw as SecurityEventType
  }

  let limit = DEFAULT_LIMIT
  if (searchParams.has('limit')) {
    const raw = (searchParams.get('limit') ?? '').trim()
    if (!/^\d+$/.test(raw)) return null
    const parsed = Number.parseInt(raw, 10)
    if (!Number.isSafeInteger(parsed) || parsed < 1) return null
    limit = Math.min(parsed, MAX_LIMIT)
  }

  return { severity, type, limit }
}

function mapAuditSeverity(raw: unknown): SecurityEventSeverity {
  const value = typeof raw === 'string' ? raw.toUpperCase() : ''
  if (value === 'HIGH') return 'high'
  if (value === 'MEDIUM') return 'medium'
  return 'low'
}

function mapEventType(action: string): SecurityEventType {
  const normalized = action.toUpperCase()
  if (LOGIN_REGEX.test(normalized)) return 'login'
  if (ACCESS_REGEX.test(normalized)) return 'access'
  if (DATA_REGEX.test(normalized)) return 'data'
  return 'system'
}

function buildTypeClause(type: SecurityEventType): string {
  if (type === 'login') return LOGIN_SQL
  if (type === 'access') return `(${ACCESS_SQL}) AND NOT (${LOGIN_SQL})`
  if (type === 'data') {
    return `(${DATA_SQL}) AND NOT (${LOGIN_SQL}) AND NOT (${ACCESS_SQL})`
  }
  return `NOT (${LOGIN_SQL} OR ${ACCESS_SQL} OR ${DATA_SQL})`
}

function normalizeChanges(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>
      }
    } catch {
      return {}
    }
  }
  return {}
}

function describeEvent(
  action: string,
  resourceType: string | null,
  status: string,
): string {
  const resource = resourceType ? ` on ${resourceType}` : ''
  return `${action}${resource} (${status})`
}

function toEventPayload(row: SecurityEventRow) {
  const action =
    typeof row.action === 'string' && row.action.trim() !== ''
      ? row.action
      : 'UNKNOWN_ACTION'
  const status =
    typeof row.status === 'string' && row.status.trim() !== ''
      ? row.status
      : 'success'
  const iso = toIsoTimestamp(row.created_at)
  const changes = normalizeChanges(row.changes)
  const existingDetails =
    typeof changes['details'] === 'string' ? changes['details'] : null

  return {
    id: String(row.id),
    timestamp: iso ? Date.parse(iso) : null,
    createdAt: iso || null,
    type: mapEventType(action),
    action,
    severity: mapAuditSeverity(row.severity),
    status,
    userId: row.user_id ?? null,
    resourceType: row.resource_type ?? null,
    resourceId: row.resource_id ?? null,
    metadata: {
      ...changes,
      details:
        existingDetails ?? describeEvent(action, row.resource_type, status),
    },
  }
}

export const GET: APIRoute = async ({ request }) => {
  const session = await getSession(request)
  if (!session?.user) {
    return auditJsonResponse({ error: 'Authentication required' }, 401)
  }
  if (!hasAdminRole(session)) {
    return auditJsonResponse({ error: 'Forbidden' }, 403)
  }

  const parsedQuery = parseEventQuery(new URL(request.url).searchParams)
  if (!parsedQuery) {
    return auditJsonResponse(
      {
        error:
          'Invalid query; expected severity low|medium|high|critical, type login|access|data|system, and a positive integer limit',
      },
      400,
    )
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

    const statsResult = await query<SecurityStatsRow>(SECURITY_STATS_SQL, [
      actor.workspaceId,
    ])
    const statsRow = statsResult.rows[0]

    const conditions: string[] = ['workspace_id = $1']
    const eventParams: unknown[] = [actor.workspaceId]
    if (parsedQuery.severity === 'critical') {
      conditions.push('FALSE')
    } else if (parsedQuery.severity) {
      eventParams.push(parsedQuery.severity.toUpperCase())
      conditions.push(`severity = $${eventParams.length}`)
    }
    if (parsedQuery.type) {
      conditions.push(buildTypeClause(parsedQuery.type))
    }
    eventParams.push(parsedQuery.limit)
    const eventsSql = `${SECURITY_EVENTS_SELECT_SQL}
WHERE ${conditions.join(' AND ')}
ORDER BY created_at DESC, id DESC
LIMIT $${eventParams.length}`

    const eventsResult = await query<SecurityEventRow>(eventsSql, eventParams)

    return auditJsonResponse(
      {
        events: eventsResult.rows.map(toEventPayload),
        stats: {
          total: toCount(statsRow?.total),
          last24h: toCount(statsRow?.last_24h),
          last7d: toCount(statsRow?.last_7d),
          bySeverity: {
            critical: 0,
            high: toCount(statsRow?.high),
            medium: toCount(statsRow?.medium),
            low: toCount(statsRow?.low),
          },
        },
      },
      200,
    )
  } catch (error: unknown) {
    if (isDatabaseUnavailableError(error)) {
      console.error('Security events database unavailable:', error)
      return auditJsonResponse(
        { error: 'Security events are temporarily unavailable' },
        503,
        { 'Retry-After': AUDIT_RETRY_AFTER_SECONDS },
      )
    }
    console.error('Error loading security events:', error)
    return auditJsonResponse({ error: 'Internal server error' }, 500)
  }
}
