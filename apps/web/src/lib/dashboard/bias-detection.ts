import { query } from '@/lib/db'

export interface BiasDetectionSummaryMetrics {
  'total-sessions': number
  'avg-bias-score': string
  'active-alerts': number
  'data-window-hours': number
}

export interface BiasDetectionRecentAnalysis {
  sessionId: string | null
  biasScore: number
  alertLevel: string | null
  timestamp: string | null
  sessionType: string
}

export interface BiasDetectionActiveAlert {
  id: string
  title: string
  description: string
  severity: string
  timestamp: string | null
}

export interface BiasDetectionSummary {
  metrics: BiasDetectionSummaryMetrics
  recentAnalyses: BiasDetectionRecentAnalysis[]
  activeAlerts: BiasDetectionActiveAlert[]
  timestamp: string
}

interface MetricsRow {
  total_sessions?: number | string | null
  avg_bias_score?: number | string | null
  active_alerts?: number | string | null
}

interface WindowRow {
  window_hours?: number | string | null
}

interface RecentAnalysisRow {
  session_id?: string | null
  bias_score?: number | string | null
  alert_level?: string | null
  created_at?: Date | string | null
  session_type?: string | null
}

interface AlertRow {
  id: string
  alert_level?: string | null
  created_at?: Date | string | null
}

function toNumber(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value ?? 0)
  return Number.isFinite(parsed) ? parsed : 0
}

function toIsoTimestamp(value: unknown): string | null {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString()
  }
  if (typeof value === 'string' && value.length > 0) {
    const parsed = new Date(value)
    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString()
  }
  return null
}

/**
 * Read the workspace's persisted bias analyses for the dashboard.
 *
 * All figures come from `bias_analyses` rows scoped through the owning
 * therapist's `workspace_id`; there is no uptime or sample fallback.
 */
export async function readBiasDetectionSummary(
  workspaceId: string,
): Promise<BiasDetectionSummary> {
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
  const metricsResult = await query<MetricsRow>(metricsQuery, [workspaceId])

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
  const recentAnalysesResult = await query<RecentAnalysisRow>(
    recentAnalysesQuery,
    [workspaceId],
  )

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
  const alertsResult = await query<AlertRow>(alertsQuery, [workspaceId])

  const windowQuery = `
    SELECT
      COALESCE(EXTRACT(EPOCH FROM (NOW() - MIN(ba.created_at))) / 3600, 0) as window_hours
    FROM bias_analyses ba
    JOIN users u ON u.id = ba.therapist_id
    WHERE u.workspace_id = $1
      AND ba.created_at >= NOW() - INTERVAL '7 days'
  `
  const windowResult = await query<WindowRow>(windowQuery, [workspaceId])

  const metrics = metricsResult.rows[0] ?? {}
  const windowHours = toNumber(windowResult.rows[0]?.window_hours)

  return {
    metrics: {
      'total-sessions': Math.max(
        0,
        Math.trunc(toNumber(metrics.total_sessions)),
      ),
      'avg-bias-score':
        (toNumber(metrics.avg_bias_score) * 100).toFixed(1) + '%',
      'active-alerts': Math.max(0, Math.trunc(toNumber(metrics.active_alerts))),
      'data-window-hours': Number(windowHours.toFixed(1)),
    },
    recentAnalyses: recentAnalysesResult.rows.map((row) => ({
      sessionId: row.session_id ?? null,
      biasScore: toNumber(row.bias_score),
      alertLevel: row.alert_level ?? null,
      timestamp: toIsoTimestamp(row.created_at),
      sessionType: row.session_type ?? 'Unknown',
    })),
    activeAlerts: alertsResult.rows.map((row) => {
      const severity = row.alert_level ?? 'high'
      return {
        id: row.id,
        title:
          severity === 'critical'
            ? 'Critical bias detected'
            : 'High bias detected',
        description: `Bias analysis flagged a ${severity} alert`,
        severity,
        timestamp: toIsoTimestamp(row.created_at),
      }
    }),
    timestamp: new Date().toISOString(),
  }
}
