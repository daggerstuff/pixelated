import type { APIRoute } from 'astro'

import { resolveAuditActor } from '@/lib/audit/postgres'
import { getSession } from '@/lib/auth/session'
import { isDatabaseUnavailableError, query } from '@/lib/db'
import { createBuildSafeLogger } from '@/lib/logging/build-safe-logger'

const logger = createBuildSafeLogger('BiasExportAPI')
const RETRY_AFTER_SECONDS = '1'
const EXPORT_ROW_LIMIT = 500

interface BiasExportRow {
  id: string
  session_id: string | null
  overall_bias_score: number | string | null
  alert_level: string | null
  created_at: Date | string
  scenario: string | null
}

function jsonResponse(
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

function parseTimeRangeHours(raw: string): number {
  const match = /^(\d+)(h|d|w)$/i.exec(raw.trim())
  if (!match) return 24
  const value = Number(match[1])
  const unit = (match[2] ?? 'h').toLowerCase()
  if (!Number.isFinite(value) || value <= 0) return 24
  if (unit === 'd') return value * 24
  if (unit === 'w') return value * 24 * 7
  return value
}

function toIsoString(value: Date | string | null): string {
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'string') {
    const parsed = new Date(value)
    return Number.isNaN(parsed.getTime()) ? value : parsed.toISOString()
  }
  return ''
}

function toScore(value: number | string | null): number {
  const parsed = Number(value ?? 0)
  return Number.isFinite(parsed) ? parsed : 0
}

function isAlertLevel(level: string | null): boolean {
  return level === 'high' || level === 'critical'
}

function csvEscape(value: string): string {
  if (/[",\n\r]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`
  }
  return value
}

function csvValue(value: unknown): string {
  if (typeof value === 'string') return csvEscape(value)
  if (typeof value === 'number' || typeof value === 'boolean') {
    return csvEscape(String(value))
  }
  return ''
}

function convertToCSV(sessions: Array<Record<string, unknown>>): string {
  const headers = [
    'sessionId',
    'timestamp',
    'biasScore',
    'alertLevel',
    'scenario',
  ]
  const csvRows = [
    headers.join(','),
    ...sessions.map((session) =>
      [
        csvValue(session['sessionId']),
        csvValue(session['timestamp']),
        csvValue(session['biasScore']),
        csvValue(session['alertLevel']),
        csvValue(session['scenario']),
      ].join(','),
    ),
  ]
  return csvRows.join('\n')
}

const EXPORT_QUERY = `
  SELECT
    ba.id,
    ba.session_id,
    ba.overall_bias_score,
    ba.alert_level,
    ba.created_at,
    COALESCE(s.context->>'scenario', s.session_type) AS scenario
  FROM bias_analyses ba
  JOIN users u ON u.id = ba.therapist_id
  LEFT JOIN sessions s ON s.id = ba.session_id
  WHERE u.workspace_id = $1
    AND ba.created_at >= $2
  ORDER BY ba.created_at DESC
  LIMIT ${EXPORT_ROW_LIMIT}
`

export const GET: APIRoute = async ({ request }) => {
  const startTime = Date.now()

  const session = await getSession(request)
  if (!session?.user) {
    return jsonResponse({ error: 'Authentication required' }, 401)
  }

  try {
    const actor = await resolveAuditActor(session, {
      propagateDatabaseErrors: true,
    })
    if (!actor.userId || !actor.workspaceId) {
      return jsonResponse({ error: 'Workspace not resolved' }, 403)
    }

    const url = new URL(request.url)
    const format = url.searchParams.get('format') ?? 'json'
    const timeRange = url.searchParams.get('timeRange') ?? '24h'
    const includeDetails = url.searchParams.get('includeDetails') === 'true'

    const cutoff = new Date(
      Date.now() - parseTimeRangeHours(timeRange) * 60 * 60 * 1000,
    ).toISOString()

    const result = await query<BiasExportRow>(EXPORT_QUERY, [
      actor.workspaceId,
      cutoff,
    ])
    const rows = result.rows

    const sessions = rows.map((row) => ({
      sessionId: row.session_id,
      timestamp: toIsoString(row.created_at),
      biasScore: toScore(row.overall_bias_score),
      alertLevel: row.alert_level,
      scenario: row.scenario,
    }))

    const alerts = rows
      .filter((row) => isAlertLevel(row.alert_level))
      .map((row) => ({
        id: row.id,
        sessionId: row.session_id,
        timestamp: toIsoString(row.created_at),
        level: row.alert_level,
        message: `Bias analysis flagged ${row.alert_level} alert`,
      }))

    const scores = rows.map((row) => toScore(row.overall_bias_score))
    const averageBiasScore =
      scores.length > 0
        ? scores.reduce((sum, score) => sum + score, 0) / scores.length
        : 0
    const dayAgo = Date.now() - 24 * 60 * 60 * 1000
    const alertsLast24h = rows.filter(
      (row) =>
        isAlertLevel(row.alert_level) &&
        new Date(toIsoString(row.created_at)).getTime() >= dayAgo,
    ).length
    const totalAlerts = rows.filter((row) =>
      isAlertLevel(row.alert_level),
    ).length

    const exportData = {
      exportMetadata: {
        timestamp: new Date().toISOString(),
        format,
        timeRange,
        includeDetails,
        recordCount: rows.length,
        version: '1.0.0',
      },
      sessions,
      alerts,
      summary: {
        totalSessions: rows.length,
        averageBiasScore: Number(averageBiasScore.toFixed(4)),
        alertsLast24h,
        totalAlerts,
      },
    }

    const processingTime = Math.max(Date.now() - startTime, 1)

    if (format === 'csv') {
      return new Response(convertToCSV(sessions), {
        status: 200,
        headers: {
          'Content-Type': 'text/csv',
          'Content-Disposition':
            'attachment; filename="bias-detection-export.csv"',
          'Cache-Control': 'no-store',
        },
      })
    }

    return jsonResponse({
      success: true,
      data: exportData,
      processingTime,
    })
  } catch (error: unknown) {
    logger.error('Export failed', {
      error: error instanceof Error ? error.message : String(error),
    })

    if (isDatabaseUnavailableError(error)) {
      return jsonResponse(
        {
          success: false,
          error: 'Bias detection export is temporarily unavailable',
        },
        503,
        { 'Retry-After': RETRY_AFTER_SECONDS },
      )
    }

    const processingTime = Math.max(Date.now() - startTime, 1)
    return jsonResponse(
      {
        success: false,
        error: 'Export Failed',
        message: 'Unable to export bias detection data',
        processingTime,
      },
      500,
    )
  }
}
