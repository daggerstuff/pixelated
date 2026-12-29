import type { APIRoute } from 'astro'

import { resolveAuditActor } from '@/lib/audit/postgres'
import { getSession } from '@/lib/auth/session'
import { initializeDatabase, isDatabaseUnavailableError, query } from '@/lib/db'
import { createBuildSafeLogger } from '@/lib/logging/build-safe-logger'

const logger = createBuildSafeLogger('bias-detection-summary-api')
const RETRY_AFTER_SECONDS = '1'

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

export const GET: APIRoute = async ({ request }) => {
  const session = await getSession(request)
  if (!session?.user) {
    return jsonResponse({ error: 'Authentication required' }, 401)
  }

  try {
    initializeDatabase()

    const actor = await resolveAuditActor(session, {
      propagateDatabaseErrors: true,
    })
    if (!actor.userId || !actor.workspaceId) {
      return jsonResponse({ error: 'Workspace not resolved' }, 403)
    }

    const metricsQuery = `
      SELECT
        COUNT(*)::int as total_sessions,
        COALESCE(AVG(ba.overall_bias_score), 0) as avg_bias_score,
        COUNT(CASE WHEN ba.alert_level = 'critical' OR ba.alert_level = 'high' THEN 1 END)::int as active_alerts
      FROM bias_analyses ba
      JOIN users u ON u.id = ba.therapist_id
      WHERE u.workspace_id = $1
        AND ba.created_at >= NOW() - INTERVAL '24 hours'
    `
    const metricsResult = await query(metricsQuery, [actor.workspaceId])

    const recentAnalysesQuery = `
      SELECT
        ba.session_id,
        ba.overall_bias_score as bias_score,
        ba.alert_level,
        ba.created_at,
        COALESCE(s.context->>'scenario', s.session_type) as session_type
      FROM bias_analyses ba
      JOIN users u ON u.id = ba.therapist_id
      LEFT JOIN sessions s ON s.id = ba.session_id
      WHERE u.workspace_id = $1
      ORDER BY ba.created_at DESC
      LIMIT 5
    `
    const recentAnalysesResult = await query(recentAnalysesQuery, [
      actor.workspaceId,
    ])

    const alertsQuery = `
      SELECT
        ba.id,
        ba.alert_level as severity,
        ba.created_at
      FROM bias_analyses ba
      JOIN users u ON u.id = ba.therapist_id
      WHERE u.workspace_id = $1
        AND ba.alert_level IN ('high', 'critical')
        AND ba.created_at >= NOW() - INTERVAL '24 hours'
      ORDER BY ba.created_at DESC
      LIMIT 5
    `
    const alertsResult = await query(alertsQuery, [actor.workspaceId])

    const windowQuery = `
      SELECT
        COALESCE(EXTRACT(EPOCH FROM (NOW() - MIN(ba.created_at))) / 3600, 0) as window_hours
      FROM bias_analyses ba
      JOIN users u ON u.id = ba.therapist_id
      WHERE u.workspace_id = $1
        AND ba.created_at >= NOW() - INTERVAL '7 days'
    `
    const windowResult = await query(windowQuery, [actor.workspaceId])

    const metrics =
      (metricsResult.rows[0] as Record<string, unknown> | undefined) ?? {}
    const windowHours = Number(
      (windowResult.rows[0] as { window_hours?: number | string } | undefined)
        ?.window_hours ?? 0,
    )

    const response = {
      metrics: {
        'total-sessions': Number(metrics['total_sessions'] ?? 0),
        'avg-bias-score':
          ((Number(metrics['avg_bias_score'] ?? 0) || 0) * 100).toFixed(1) +
          '%',
        'active-alerts': Number(metrics['active_alerts'] ?? 0),
        'data-window-hours': Number.isFinite(windowHours)
          ? Number(windowHours.toFixed(1))
          : 0,
      },
      recentAnalyses: recentAnalysesResult.rows.map(
        (row: Record<string, unknown>) => ({
          sessionId: row['session_id'],
          biasScore: parseFloat((row['bias_score'] as string) ?? '0'),
          alertLevel: row['alert_level'],
          timestamp: row['created_at'],
          sessionType: (row['session_type'] as string) ?? 'Unknown',
        }),
      ),
      activeAlerts: alertsResult.rows.map((row: Record<string, unknown>) => {
        const severity = (row['severity'] as string) ?? 'high'
        return {
          id: row['id'],
          title:
            severity === 'critical'
              ? 'Critical bias detected'
              : 'High bias detected',
          description: `Bias analysis flagged a ${severity} alert`,
          severity,
          timestamp: row['created_at'],
        }
      }),
      timestamp: new Date().toISOString(),
    }

    return jsonResponse(response, 200)
  } catch (error: unknown) {
    if (isDatabaseUnavailableError(error)) {
      logger.error('Bias detection summary database unavailable', {
        error: error instanceof Error ? error.message : String(error),
      })
      return jsonResponse(
        { error: 'Bias detection summary is temporarily unavailable' },
        503,
        { 'Retry-After': RETRY_AFTER_SECONDS },
      )
    }

    logger.error('Failed to fetch bias detection dashboard summary', {
      error: error instanceof Error ? error.message : String(error),
    })
    return jsonResponse({ error: 'Failed to fetch dashboard data' }, 500)
  }
}
