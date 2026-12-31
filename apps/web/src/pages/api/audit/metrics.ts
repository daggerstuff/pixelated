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

const AUDIT_METRICS_INTERVALS = ['hour', 'day', 'week', 'month'] as const
type AuditMetricsInterval = (typeof AUDIT_METRICS_INTERVALS)[number]

const AUDIT_METRICS_BUCKET_CAP = 1000

const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/
const ISO_DATETIME_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})$/

const METRICS_AGGREGATE_SQL = `SELECT
  date_trunc($2, created_at, 'UTC') AS bucket,
  count(*)::int AS event_count,
  count(*) FILTER (WHERE severity = 'LOW')::int AS low,
  count(*) FILTER (WHERE severity = 'MEDIUM')::int AS medium,
  count(*) FILTER (WHERE severity = 'HIGH')::int AS high
FROM audit_logs
WHERE workspace_id = $1
  AND created_at >= $3
  AND created_at <= $4
GROUP BY 1
ORDER BY 1 ASC
LIMIT ${AUDIT_METRICS_BUCKET_CAP}`

interface MetricsBucketRow {
  bucket: Date | string
  event_count: number | string
  low: number | string | null
  medium: number | string | null
  high: number | string | null
}

interface MetricsBucket {
  bucket: string
  count: number
  severity: {
    LOW: number
    MEDIUM: number
    HIGH: number
  }
}

function parseIsoTimestamp(raw: string | null): Date | null {
  if (!raw) return null
  const value = raw.trim()
  if (value.length === 0) return null

  let normalized: string
  if (ISO_DATE_PATTERN.test(value)) {
    normalized = `${value}T00:00:00.000Z`
  } else if (ISO_DATETIME_PATTERN.test(value)) {
    normalized = value
  } else {
    return null
  }

  const parsed = new Date(normalized)
  if (Number.isNaN(parsed.getTime())) return null

  if (normalized.endsWith('Z')) {
    const [datePart] = normalized.split('T')
    const [year, month, day] = (datePart ?? '').split('-').map(Number)
    if (!year || !month || !day) return null
    const check = new Date(Date.UTC(year, month - 1, day))
    if (
      check.getUTCFullYear() !== year ||
      check.getUTCMonth() !== month - 1 ||
      check.getUTCDate() !== day
    ) {
      return null
    }
  }

  return parsed
}

function parseInterval(raw: string | null): AuditMetricsInterval | null {
  if (raw === null) return 'day'
  const normalized = raw.trim().toLowerCase()
  return AUDIT_METRICS_INTERVALS.includes(normalized as AuditMetricsInterval)
    ? (normalized as AuditMetricsInterval)
    : null
}

function toCount(value: number | string | null | undefined): number {
  const count = Number(value ?? 0)
  return Number.isFinite(count) ? count : 0
}

export const GET: APIRoute = async ({ request }) => {
  const session = await getSession(request)
  if (!session) {
    return auditJsonResponse({ error: 'Authentication required' }, 401)
  }
  if (!hasAdminRole(session)) {
    return auditJsonResponse({ error: 'Forbidden' }, 403)
  }

  const url = new URL(request.url)
  const startTime = parseIsoTimestamp(url.searchParams.get('startTime'))
  const endTime = parseIsoTimestamp(url.searchParams.get('endTime'))
  if (!startTime || !endTime) {
    return auditJsonResponse(
      {
        error: 'Invalid startTime or endTime; ISO 8601 timestamps are required',
      },
      400,
    )
  }
  if (startTime.getTime() > endTime.getTime()) {
    return auditJsonResponse(
      { error: 'Invalid range; startTime must be before endTime' },
      400,
    )
  }

  const interval = parseInterval(url.searchParams.get('interval'))
  if (!interval) {
    return auditJsonResponse(
      { error: 'Invalid interval; expected hour, day, week, or month' },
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

    const startIso = startTime.toISOString()
    const endIso = endTime.toISOString()
    const result = await query<MetricsBucketRow>(METRICS_AGGREGATE_SQL, [
      actor.workspaceId,
      interval,
      startIso,
      endIso,
    ])

    const buckets: MetricsBucket[] = result.rows.map((row) => ({
      bucket: toIsoTimestamp(row.bucket),
      count: toCount(row.event_count),
      severity: {
        LOW: toCount(row.low),
        MEDIUM: toCount(row.medium),
        HIGH: toCount(row.high),
      },
    }))

    await writeAuditEvent({
      action: 'AUDIT_METRICS_READ',
      userId: actor.userId,
      workspaceId: actor.workspaceId,
      severity: 'LOW',
      resourceType: 'audit_metrics',
      status: 'success',
      metadata: {
        interval,
        startTime: startIso,
        endTime: endIso,
        count: buckets.reduce((sum, bucket) => sum + bucket.count, 0),
      },
    })

    return auditJsonResponse(buckets, 200)
  } catch (error: unknown) {
    if (isDatabaseUnavailableError(error)) {
      console.error('Audit metrics database unavailable:', error)
      return auditJsonResponse(
        { error: 'Audit metrics are temporarily unavailable' },
        503,
        { 'Retry-After': AUDIT_RETRY_AFTER_SECONDS },
      )
    }
    console.error('Error generating audit metrics:', error)
    return auditJsonResponse({ error: 'Internal server error' }, 500)
  }
}
