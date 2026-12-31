import type { APIRoute } from 'astro'

import { performanceMonitor } from '@/lib/ai/bias-detection/performance-monitor'
import type { PerformanceSnapshot } from '@/lib/ai/bias-detection/types'
import { resolveAuditActor } from '@/lib/audit/postgres'
import {
  AUDIT_RETRY_AFTER_SECONDS,
  auditJsonResponse,
  toIsoTimestamp,
} from '@/lib/audit/route-support'
import { getSession } from '@/lib/auth/session'
import { isDatabaseUnavailableError, query } from '@/lib/db'

const MIN_TIME_RANGE_MS = 60_000
const MAX_TIME_RANGE_MS = 86_400_000

const OUTPUT_FORMATS = ['json', 'prometheus'] as const
type OutputFormat = (typeof OUTPUT_FORMATS)[number]

const AGGREGATIONS = ['raw', 'summary'] as const
type MetricsAggregation = (typeof AGGREGATIONS)[number]

const BIAS_METRICS_AGGREGATE_SQL = `SELECT
  count(*)::int AS total_analyses,
  avg(ba.overall_bias_score) AS avg_bias_score,
  max(ba.overall_bias_score) AS max_bias_score,
  min(ba.overall_bias_score) AS min_bias_score,
  count(*) FILTER (WHERE LOWER(COALESCE(ba.alert_level, '')) = 'low')::int AS low,
  count(*) FILTER (WHERE LOWER(COALESCE(ba.alert_level, '')) = 'medium')::int AS medium,
  count(*) FILTER (WHERE LOWER(COALESCE(ba.alert_level, '')) = 'high')::int AS high,
  count(*) FILTER (WHERE LOWER(COALESCE(ba.alert_level, '')) = 'critical')::int AS critical,
  count(*) FILTER (WHERE LOWER(COALESCE(ba.alert_level, '')) IN ('high', 'critical'))::int AS alerts_triggered,
  avg(ba.processing_time_ms) AS avg_processing_time_ms,
  max(ba.created_at) AS latest_analysis_at
FROM bias_analyses ba
JOIN users u ON u.id = ba.therapist_id
WHERE u.workspace_id = $1
  AND ($2::timestamptz IS NULL OR ba.created_at >= $2::timestamptz)`

interface BiasAggregateRow {
  total_analyses: number | string | null
  avg_bias_score: number | string | null
  max_bias_score: number | string | null
  min_bias_score: number | string | null
  low: number | string | null
  medium: number | string | null
  high: number | string | null
  critical: number | string | null
  alerts_triggered: number | string | null
  avg_processing_time_ms: number | string | null
  latest_analysis_at: Date | string | null
}

interface ParsedMetricsQuery {
  format: OutputFormat
  timeRangeMs: number | null
  aggregation: MetricsAggregation
}

interface BiasAggregates {
  totalAnalyses: number
  averageBiasScore: number
  maxBiasScore: number
  minBiasScore: number
  alertsTriggered: number
  alertLevels: {
    low: number
    medium: number
    high: number
    critical: number
  }
  averageProcessingTimeMs: number
  latestAnalysisAt: string | null
}

interface IsolateLatency {
  scope: 'isolate'
  label: 'per-isolate'
  requestCount: number
  errorCount: number
  errorRate: number
  averageResponseTimeMs: number
  p50LatencyMs: number
  p95LatencyMs: number
  p99LatencyMs: number
  uptimeMs: number
  healthStatus: 'healthy' | 'degraded' | 'unhealthy' | 'unknown'
}

function toNumber(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return 0
}

function toCount(value: unknown): number {
  return Math.trunc(toNumber(value))
}

function roundTo(value: number, digits: number): number {
  const factor = 10 ** digits
  return Math.round((value + Number.EPSILON) * factor) / factor
}

function parseMetricsQuery(
  searchParams: URLSearchParams,
): ParsedMetricsQuery | null {
  let format: OutputFormat = 'json'
  if (searchParams.has('format')) {
    const raw = (searchParams.get('format') ?? '').trim().toLowerCase()
    if (!(OUTPUT_FORMATS as readonly string[]).includes(raw)) return null
    format = raw as OutputFormat
  }

  let timeRangeMs: number | null = null
  if (searchParams.has('timeRange')) {
    const raw = (searchParams.get('timeRange') ?? '').trim()
    if (!/^\d+$/.test(raw)) return null
    const parsed = Number.parseInt(raw, 10)
    if (
      !Number.isSafeInteger(parsed) ||
      parsed < MIN_TIME_RANGE_MS ||
      parsed > MAX_TIME_RANGE_MS
    ) {
      return null
    }
    timeRangeMs = parsed
  }

  let aggregation: MetricsAggregation = 'summary'
  if (searchParams.has('aggregation')) {
    const raw = (searchParams.get('aggregation') ?? '').trim().toLowerCase()
    if (!(AGGREGATIONS as readonly string[]).includes(raw)) return null
    aggregation = raw as MetricsAggregation
  }

  return { format, timeRangeMs, aggregation }
}

function buildAggregates(row: BiasAggregateRow | undefined): BiasAggregates {
  return {
    totalAnalyses: toCount(row?.total_analyses),
    averageBiasScore: roundTo(toNumber(row?.avg_bias_score), 4),
    maxBiasScore: roundTo(toNumber(row?.max_bias_score), 4),
    minBiasScore: roundTo(toNumber(row?.min_bias_score), 4),
    alertsTriggered: toCount(row?.alerts_triggered),
    alertLevels: {
      low: toCount(row?.low),
      medium: toCount(row?.medium),
      high: toCount(row?.high),
      critical: toCount(row?.critical),
    },
    averageProcessingTimeMs: roundTo(toNumber(row?.avg_processing_time_ms), 2),
    latestAnalysisAt: toIsoTimestamp(row?.latest_analysis_at) || null,
  }
}

function metricValue(snapshot: PerformanceSnapshot, name: string): number {
  const metric = snapshot.metrics.find((entry) => entry.name === name)
  return metric && Number.isFinite(metric.value) ? metric.value : 0
}

function mapHealthStatus(value: number): IsolateLatency['healthStatus'] {
  if (value === 0) return 'healthy'
  if (value === 1) return 'degraded'
  if (value === 2) return 'unhealthy'
  return 'unknown'
}

function buildIsolateLatency(snapshot: PerformanceSnapshot): IsolateLatency {
  return {
    scope: 'isolate',
    label: 'per-isolate',
    requestCount: toCount(snapshot.summary.requestCount),
    errorCount: toCount(metricValue(snapshot, 'errors_total')),
    errorRate: roundTo(snapshot.summary.errorRate, 4),
    averageResponseTimeMs: roundTo(snapshot.summary.averageResponseTime, 2),
    p50LatencyMs: roundTo(snapshot.summary.p50Latency, 2),
    p95LatencyMs: roundTo(snapshot.summary.p95Latency, 2),
    p99LatencyMs: roundTo(snapshot.summary.p99Latency, 2),
    uptimeMs: roundTo(metricValue(snapshot, 'uptime'), 2),
    healthStatus: mapHealthStatus(metricValue(snapshot, 'health_status')),
  }
}

function renderPrometheus(
  aggregates: BiasAggregates,
  latency: IsolateLatency,
): string {
  const lines = [
    '# HELP bias_detection_workspace_analyses_total Total bias analyses in the authenticated workspace',
    '# TYPE bias_detection_workspace_analyses_total gauge',
    `bias_detection_workspace_analyses_total ${aggregates.totalAnalyses}`,
    '# HELP bias_detection_workspace_alerts_triggered Bias analyses with high or critical alert level',
    '# TYPE bias_detection_workspace_alerts_triggered gauge',
    `bias_detection_workspace_alerts_triggered ${aggregates.alertsTriggered}`,
    '# HELP bias_detection_workspace_alert_level_analyses Bias analyses grouped by alert level',
    '# TYPE bias_detection_workspace_alert_level_analyses gauge',
    `bias_detection_workspace_alert_level_analyses{level="low"} ${aggregates.alertLevels.low}`,
    `bias_detection_workspace_alert_level_analyses{level="medium"} ${aggregates.alertLevels.medium}`,
    `bias_detection_workspace_alert_level_analyses{level="high"} ${aggregates.alertLevels.high}`,
    `bias_detection_workspace_alert_level_analyses{level="critical"} ${aggregates.alertLevels.critical}`,
    '# HELP bias_detection_workspace_average_bias_score Mean overall bias score in the workspace',
    '# TYPE bias_detection_workspace_average_bias_score gauge',
    `bias_detection_workspace_average_bias_score ${aggregates.averageBiasScore}`,
    '# HELP bias_detection_workspace_max_bias_score Maximum overall bias score in the workspace',
    '# TYPE bias_detection_workspace_max_bias_score gauge',
    `bias_detection_workspace_max_bias_score ${aggregates.maxBiasScore}`,
    '# HELP bias_detection_workspace_min_bias_score Minimum overall bias score in the workspace',
    '# TYPE bias_detection_workspace_min_bias_score gauge',
    `bias_detection_workspace_min_bias_score ${aggregates.minBiasScore}`,
    '# HELP bias_detection_workspace_average_processing_time_ms Mean analysis processing time in milliseconds',
    '# TYPE bias_detection_workspace_average_processing_time_ms gauge',
    `bias_detection_workspace_average_processing_time_ms ${aggregates.averageProcessingTimeMs}`,
    '# HELP bias_detection_isolate_latency_ms Per-isolate latency percentile in milliseconds for this server isolate only',
    '# TYPE bias_detection_isolate_latency_ms gauge',
    `bias_detection_isolate_latency_ms{scope="isolate",quantile="0.5"} ${latency.p50LatencyMs}`,
    `bias_detection_isolate_latency_ms{scope="isolate",quantile="0.95"} ${latency.p95LatencyMs}`,
    `bias_detection_isolate_latency_ms{scope="isolate",quantile="0.99"} ${latency.p99LatencyMs}`,
    '# HELP bias_detection_isolate_average_latency_ms Per-isolate mean response latency in milliseconds for this server isolate only',
    '# TYPE bias_detection_isolate_average_latency_ms gauge',
    `bias_detection_isolate_average_latency_ms{scope="isolate"} ${latency.averageResponseTimeMs}`,
    '# HELP bias_detection_isolate_requests_total Requests observed by this server isolate',
    '# TYPE bias_detection_isolate_requests_total counter',
    `bias_detection_isolate_requests_total{scope="isolate"} ${latency.requestCount}`,
    '# HELP bias_detection_isolate_errors_total Errors observed by this server isolate',
    '# TYPE bias_detection_isolate_errors_total counter',
    `bias_detection_isolate_errors_total{scope="isolate"} ${latency.errorCount}`,
    '# HELP bias_detection_isolate_uptime_ms Uptime in milliseconds for this server isolate',
    '# TYPE bias_detection_isolate_uptime_ms gauge',
    `bias_detection_isolate_uptime_ms{scope="isolate"} ${latency.uptimeMs}`,
  ]
  return `${lines.join('\n')}\n`
}

export const GET: APIRoute = async ({ request }) => {
  const session = await getSession(request)
  if (!session?.user) {
    return auditJsonResponse({ error: 'Authentication required' }, 401)
  }

  const parsedQuery = parseMetricsQuery(new URL(request.url).searchParams)
  if (!parsedQuery) {
    return auditJsonResponse(
      {
        error:
          'Invalid query; expected format json|prometheus, timeRange 60000..86400000, and aggregation raw|summary',
      },
      400,
    )
  }

  const startedAt = Date.now()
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

    const cutoffIso =
      parsedQuery.timeRangeMs === null
        ? null
        : new Date(Date.now() - parsedQuery.timeRangeMs).toISOString()

    const aggregateResult = await query<BiasAggregateRow>(
      BIAS_METRICS_AGGREGATE_SQL,
      [actor.workspaceId, cutoffIso],
    )
    const aggregates = buildAggregates(aggregateResult.rows[0])

    performanceMonitor.recordRequestTiming(
      '/api/bias-detection/metrics',
      'GET',
      Math.max(Date.now() - startedAt, 0),
      200,
    )
    const snapshot = performanceMonitor.getSnapshot(
      parsedQuery.timeRangeMs ?? undefined,
      false,
    )
    const latency = buildIsolateLatency(snapshot)

    if (parsedQuery.format === 'prometheus') {
      return new Response(renderPrometheus(aggregates, latency), {
        status: 200,
        headers: {
          'Content-Type': 'text/plain; version=0.0.4; charset=utf-8',
          'Cache-Control': 'no-store',
        },
      })
    }

    return auditJsonResponse(
      {
        timestamp: new Date().toISOString(),
        format: 'json',
        timeRangeMs: parsedQuery.timeRangeMs,
        aggregation: parsedQuery.aggregation,
        aggregates,
        latency,
        meta: {
          workspaceScoped: true,
          latencyScope: 'isolate',
        },
      },
      200,
    )
  } catch (error: unknown) {
    if (isDatabaseUnavailableError(error)) {
      console.error('Bias detection metrics database unavailable:', error)
      return auditJsonResponse(
        { error: 'Bias detection metrics are temporarily unavailable' },
        503,
        { 'Retry-After': AUDIT_RETRY_AFTER_SECONDS },
      )
    }
    console.error('Error loading bias detection metrics:', error)
    return auditJsonResponse({ error: 'Internal server error' }, 500)
  }
}
