/**
 * Workspace-scoped analytics reads over the persisted training cohort views,
 * journey event log, bias analyses, and persisted audio emotion rows.
 *
 * Every query binds the caller's workspace id as `$1`. Cohort reads use the
 * 034 practice-or-synthetic views, so no transcript, message content, email,
 * or client profile field is selected or returned.
 */
import { query } from '@/lib/db'
import type { MetricSummary, SkillProgressData } from '@/types/analytics'

import { normalizeJourneyEventType } from '../training/journey-events'

const ANALYTICS_RETRY_AFTER_SECONDS = '1'
const ANALYTICS_CACHE_CONTROL = 'private, no-store'

export const analyticsJsonResponse = (
  body: unknown,
  status: number,
  headers: Record<string, string> = {},
): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': ANALYTICS_CACHE_CONTROL,
      ...headers,
    },
  })

export const analyticsUnavailableResponse = (): Response =>
  analyticsJsonResponse({ error: 'Analytics temporarily unavailable' }, 503, {
    'Retry-After': ANALYTICS_RETRY_AFTER_SECONDS,
  })

export const DASHBOARD_COHORT_FACTS_SQL = `SELECT
  COUNT(*)::int AS session_count,
  COUNT(*) FILTER (WHERE is_retry)::int AS retry_count,
  COUNT(*) FILTER (WHERE is_completed)::int AS completed_session_count,
  COALESCE(SUM(message_count), 0)::bigint AS message_count,
  COALESCE(SUM(trainee_message_count), 0)::bigint AS trainee_message_count,
  COALESCE(SUM(client_message_count), 0)::bigint AS client_message_count,
  COALESCE(SUM(feedback_count), 0)::bigint AS feedback_count,
  COALESCE(SUM(system_feedback_count), 0)::bigint AS system_feedback_count,
  COALESCE(SUM(faculty_feedback_count), 0)::bigint AS faculty_feedback_count
FROM training_cohort_session_facts
WHERE workspace_id = $1
  AND cohort_day >= $2::date
  AND cohort_day <= $3::date`

export const DASHBOARD_COHORT_DAILY_SQL = `SELECT
  cohort_day::text AS cohort_day,
  session_count::bigint AS session_count,
  retry_count::bigint AS retry_count,
  completed_session_count::bigint AS completed_session_count,
  message_count::bigint AS message_count,
  trainee_message_count::bigint AS trainee_message_count,
  client_message_count::bigint AS client_message_count,
  feedback_count::bigint AS feedback_count,
  system_feedback_count::bigint AS system_feedback_count,
  faculty_feedback_count::bigint AS faculty_feedback_count
FROM training_cohort_daily
WHERE workspace_id = $1
  AND cohort_day >= $2::date
  AND cohort_day <= $3::date
ORDER BY cohort_day ASC`

export const DASHBOARD_BIAS_AGGREGATES_SQL = `SELECT
  COUNT(*)::int AS total_analyses,
  COALESCE(AVG(ba.overall_bias_score), 0)::float AS avg_bias_score,
  COALESCE(MAX(ba.overall_bias_score), 0)::float AS max_bias_score,
  COUNT(*) FILTER (WHERE ba.alert_level = 'low')::int AS low_count,
  COUNT(*) FILTER (WHERE ba.alert_level = 'medium')::int AS medium_count,
  COUNT(*) FILTER (WHERE ba.alert_level = 'high')::int AS high_count,
  COUNT(*) FILTER (WHERE ba.alert_level = 'critical')::int AS critical_count,
  COUNT(*) FILTER (WHERE ba.alert_level IN ('high', 'critical'))::int AS active_alerts
FROM bias_analyses ba
JOIN users u ON u.id = ba.therapist_id
JOIN sessions s ON s.id = ba.session_id
WHERE u.workspace_id = $1
  AND s.workspace_id = $1`

export const CHART_COHORT_DAILY_SQL = `SELECT
  cohort_day::text AS cohort_day,
  session_count::bigint AS session_count,
  retry_count::bigint AS retry_count,
  completed_session_count::bigint AS completed_session_count,
  message_count::bigint AS message_count,
  trainee_message_count::bigint AS trainee_message_count,
  client_message_count::bigint AS client_message_count,
  feedback_count::bigint AS feedback_count,
  system_feedback_count::bigint AS system_feedback_count,
  faculty_feedback_count::bigint AS faculty_feedback_count
FROM training_cohort_daily
WHERE workspace_id = $1
  AND cohort_day >= $2::date
  AND cohort_day <= $3::date
ORDER BY cohort_day ASC`

export const JOURNEY_DAILY_EVENTS_SQL = `SELECT
  (e.created_at AT TIME ZONE 'UTC')::date::text AS event_day,
  e.event_type,
  COUNT(*)::int AS event_count
FROM training_journey_events e
JOIN sessions s
  ON s.id = e.session_id
 AND s.workspace_id = e.workspace_id
WHERE e.workspace_id = $1
  AND s.session_type = 'training'
  AND (s.context->>'practice' = 'true' OR s.context->>'synthetic' = 'true')
  AND e.created_at >= $2::date
  AND e.created_at < ($3::date + INTERVAL '1 day')
GROUP BY 1, 2
ORDER BY 1 ASC, 2 ASC`

export const EMOTION_DISTRIBUTION_SQL = `SELECT
  COALESCE(NULLIF(TRIM(ae.primary_emotion), ''), 'unknown') AS emotion,
  COUNT(*)::int AS emotion_count
FROM audio_emotions ae
JOIN audio_recordings ar ON ar.id = ae.audio_recording_id
LEFT JOIN sessions s ON s.id = ar.session_id
LEFT JOIN users u ON u.id = ar.user_id
WHERE COALESCE(s.workspace_id, u.workspace_id) = $1
  AND ae.created_at >= $2::date
  AND ae.created_at < ($3::date + INTERVAL '1 day')
  AND ($4::uuid IS NULL OR ar.session_id = $4::uuid)
  AND ($5::uuid IS NULL OR ar.user_id = $5::uuid)
GROUP BY 1
ORDER BY 2 DESC, 1 ASC
LIMIT $6`

export const EMOTION_DAILY_SQL = `SELECT
  (ae.created_at AT TIME ZONE 'UTC')::date::text AS day,
  AVG(ae.valence)::float AS avg_valence,
  AVG(ae.arousal)::float AS avg_arousal,
  COUNT(*)::int AS sample_count
FROM audio_emotions ae
JOIN audio_recordings ar ON ar.id = ae.audio_recording_id
LEFT JOIN sessions s ON s.id = ar.session_id
LEFT JOIN users u ON u.id = ar.user_id
WHERE COALESCE(s.workspace_id, u.workspace_id) = $1
  AND ae.created_at >= $2::date
  AND ae.created_at < ($3::date + INTERVAL '1 day')
  AND ($4::uuid IS NULL OR ar.session_id = $4::uuid)
  AND ($5::uuid IS NULL OR ar.user_id = $5::uuid)
GROUP BY 1
ORDER BY 1 ASC`

export const ENGAGEMENT_SUMMARY_SQL = `SELECT
  COUNT(*)::int AS total_sessions,
  COUNT(DISTINCT s.therapist_id)::int AS active_users,
  COUNT(*) FILTER (WHERE s.state IS NOT DISTINCT FROM 'completed')::int AS completed_sessions,
  COALESCE(
    AVG(EXTRACT(EPOCH FROM (s.ended_at - s.started_at)) / 60.0)
      FILTER (
        WHERE s.ended_at IS NOT NULL
          AND s.started_at IS NOT NULL
          AND s.ended_at >= s.started_at
      ),
    0
  )::float AS avg_duration_minutes
FROM sessions s
WHERE s.workspace_id = $1
  AND s.session_type = 'training'
  AND (s.context->>'practice' = 'true' OR s.context->>'synthetic' = 'true')
  AND s.created_at >= $2::date
  AND s.created_at < ($3::date + INTERVAL '1 day')`

export const ENGAGEMENT_DURATION_DAILY_SQL = `SELECT
  (s.created_at AT TIME ZONE 'UTC')::date::text AS day,
  COALESCE(
    AVG(EXTRACT(EPOCH FROM (s.ended_at - s.started_at)) / 60.0)
      FILTER (
        WHERE s.ended_at IS NOT NULL
          AND s.started_at IS NOT NULL
          AND s.ended_at >= s.started_at
      ),
    0
  )::float AS avg_duration_minutes
FROM sessions s
WHERE s.workspace_id = $1
  AND s.session_type = 'training'
  AND (s.context->>'practice' = 'true' OR s.context->>'synthetic' = 'true')
  AND s.created_at >= $2::date
  AND s.created_at < ($3::date + INTERVAL '1 day')
GROUP BY 1
ORDER BY 1 ASC`

export const ENGAGEMENT_RECENT_ACTIVITY_SQL = `SELECT
  f.session_id::text AS session_id,
  s.therapist_id::text AS user_id,
  f.is_completed,
  f.message_count::int AS message_count,
  f.feedback_count::int AS feedback_count,
  s.started_at,
  s.ended_at,
  s.created_at
FROM training_cohort_session_facts f
JOIN sessions s
  ON s.id = f.session_id
 AND s.workspace_id = f.workspace_id
WHERE f.workspace_id = $1
  AND f.cohort_day >= $2::date
  AND f.cohort_day <= $3::date
ORDER BY s.created_at DESC, f.session_id DESC
LIMIT 5`

type DashboardTimeRange = '7d' | '30d' | '90d' | '1y'
type DashboardUserSegment = 'all' | 'new' | 'returning'
type DashboardSkillCategory =
  | 'all'
  | 'therapeutic'
  | 'technical'
  | 'interpersonal'

export interface DashboardFilters {
  timeRange: DashboardTimeRange
  userSegment: DashboardUserSegment
  skillCategory: DashboardSkillCategory
}

type ChartType = 'line' | 'bar' | 'pie' | 'scatter'
type ChartCategory = 'progress' | 'emotions' | 'sessions' | 'outcomes'

interface ChartQueryParams {
  type: ChartType
  category: ChartCategory
  timeRangeDays: number
  dataPoints: number
  clientId?: string
  sessionId?: string
}

interface ChartDataset {
  label: string
  data: number[] | Array<{ x: string | number; y: number }>
}

export interface AnalyticsChartResponse {
  data: {
    labels: string[]
    datasets: ChartDataset[]
  }
  metadata: {
    totalDataPoints: number
    timeRange: string
    lastUpdated: string
    source: string
    category: ChartCategory
    chartType: ChartType
    workspaceId: string
  }
}

interface CohortDailyMetric {
  cohortDay: string
  sessionCount: number
  retryCount: number
  completedSessionCount: number
  messageCount: number
  traineeMessageCount: number
  clientMessageCount: number
  feedbackCount: number
  systemFeedbackCount: number
  facultyFeedbackCount: number
}

export interface DashboardAnalyticsResponse {
  workspaceId: string
  generatedAt: string
  filters: DashboardFilters
  range: { startDate: string; endDate: string }
  cohort: {
    sessionCount: number
    retryCount: number
    completedSessionCount: number
    messageCount: number
    traineeMessageCount: number
    clientMessageCount: number
    feedbackCount: number
    systemFeedbackCount: number
    facultyFeedbackCount: number
    daily: CohortDailyMetric[]
  }
  series: {
    labels: string[]
    sessions: number[]
    retries: number[]
    completedSessions: number[]
    messages: number[]
    traineeMessages: number[]
    clientMessages: number[]
    feedback: number[]
    systemFeedback: number[]
    facultyFeedback: number[]
  }
  bias: {
    totalAnalyses: number
    avgBiasScore: number
    maxBiasScore: number
    activeAlerts: number
    alertLevels: {
      low: number
      medium: number
      high: number
      critical: number
    }
  }
  summary: {
    totalSessions: number
    completedSessions: number
    completionRate: number
    totalMessages: number
    totalFeedback: number
    totalRetries: number
    averageBiasScore: number
    activeBiasAlerts: number
  }
  sessionMetrics: Array<{ date: string; sessions: number }>
  skillProgress: SkillProgressData[]
  summaryStats: MetricSummary[]
}

interface EngagementChartSeries {
  name: string
  data: number[]
}

interface EngagementChartData {
  labels: string[]
  series: EngagementChartSeries[]
}

interface EngagementInteractionMetric {
  label: string
  value: number
}

interface EngagementActivityEntry {
  sessionId: string
  user: string
  action: string
  duration: number
  timestamp: number
  completed: boolean
  messageCount: number
  feedbackCount: number
}

export interface EngagementAnalyticsResponse {
  workspaceId: string
  generatedAt: string
  range: { startDate: string; endDate: string }
  totalSessions: number
  completedSessions: number
  engagementRate: number
  avgSessionDuration: number
  activeUsers: number
  sessionTrends: EngagementChartData
  engagementRateTrend: EngagementChartData
  sessionDurationTrend: EngagementChartData
  interactionBreakdown: EngagementInteractionMetric[]
  recentActivity: EngagementActivityEntry[]
  source: string
}

interface DashboardFactsRow {
  session_count?: number | string | null
  retry_count?: number | string | null
  completed_session_count?: number | string | null
  message_count?: number | string | null
  trainee_message_count?: number | string | null
  client_message_count?: number | string | null
  feedback_count?: number | string | null
  system_feedback_count?: number | string | null
  faculty_feedback_count?: number | string | null
}

interface DashboardDailyRow {
  cohort_day: string
  session_count?: number | string | null
  retry_count?: number | string | null
  completed_session_count?: number | string | null
  message_count?: number | string | null
  trainee_message_count?: number | string | null
  client_message_count?: number | string | null
  feedback_count?: number | string | null
  system_feedback_count?: number | string | null
  faculty_feedback_count?: number | string | null
}

interface DashboardBiasRow {
  total_analyses?: number | string | null
  avg_bias_score?: number | string | null
  max_bias_score?: number | string | null
  low_count?: number | string | null
  medium_count?: number | string | null
  high_count?: number | string | null
  critical_count?: number | string | null
  active_alerts?: number | string | null
}

interface JourneyDailyRow {
  event_day: string
  event_type: string
  event_count?: number | string | null
}

interface EmotionDailyRow {
  day: string
  avg_valence?: number | string | null
  avg_arousal?: number | string | null
  sample_count?: number | string | null
}

interface EmotionDistributionRow {
  emotion: string
  emotion_count?: number | string | null
}

interface EngagementSummaryRow {
  total_sessions?: number | string | null
  active_users?: number | string | null
  completed_sessions?: number | string | null
  avg_duration_minutes?: number | string | null
}

interface EngagementDurationRow {
  day: string
  avg_duration_minutes?: number | string | null
}

interface EngagementRecentRow {
  session_id: string
  user_id: string
  is_completed?: boolean | string | null
  message_count?: number | string | null
  feedback_count?: number | string | null
  started_at?: string | Date | null
  ended_at?: string | Date | null
  created_at: string | Date
}

type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string }

const TIME_RANGE_DAYS: Readonly<Record<DashboardTimeRange, number>> = {
  '7d': 7,
  '30d': 30,
  '90d': 90,
  '1y': 365,
}

const USER_SEGMENTS: readonly DashboardUserSegment[] = [
  'all',
  'new',
  'returning',
]
const SKILL_CATEGORIES: readonly DashboardSkillCategory[] = [
  'all',
  'therapeutic',
  'technical',
  'interpersonal',
]
const CHART_TYPES: readonly ChartType[] = ['line', 'bar', 'pie', 'scatter']
const CHART_CATEGORIES: readonly ChartCategory[] = [
  'progress',
  'emotions',
  'sessions',
  'outcomes',
]
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const toNumber = (value: unknown): number => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0
  if (typeof value === 'string') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : 0
  }
  return 0
}

const toBoolean = (value: unknown): boolean =>
  value === true || value === 't' || value === 'true'

const roundTo = (value: number, digits: number): number => {
  if (!Number.isFinite(value)) return 0
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

const parseBoundedInteger = (
  raw: string,
  min: number,
  max: number,
): number | null => {
  if (!/^\d+$/.test(raw)) return null
  const value = Number.parseInt(raw, 10)
  if (!Number.isSafeInteger(value) || value < min || value > max) return null
  return value
}

const computeAnalyticsDateRange = (
  days: number,
  now: Date,
): { startDate: string; endDate: string } => {
  const endUtc = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
  )
  const startUtc = endUtc - (Math.max(1, Math.trunc(days)) - 1) * 86_400_000
  return {
    startDate: new Date(startUtc).toISOString().slice(0, 10),
    endDate: new Date(endUtc).toISOString().slice(0, 10),
  }
}

export const parseDashboardFilters = (
  input: unknown,
): ParseResult<DashboardFilters> => {
  if (!isRecord(input)) {
    return {
      ok: false,
      error: 'Invalid analytics filters: expected a JSON object',
    }
  }

  const { timeRange, userSegment, skillCategory } = input

  let resolvedTimeRange: DashboardTimeRange = '7d'
  if (timeRange !== undefined) {
    if (
      typeof timeRange !== 'string' ||
      !Object.prototype.hasOwnProperty.call(TIME_RANGE_DAYS, timeRange)
    ) {
      return {
        ok: false,
        error: 'Invalid timeRange. Must be one of: 7d, 30d, 90d, 1y',
      }
    }
    resolvedTimeRange = timeRange as DashboardTimeRange
  }

  let resolvedUserSegment: DashboardUserSegment = 'all'
  if (userSegment !== undefined) {
    if (
      typeof userSegment !== 'string' ||
      !USER_SEGMENTS.includes(userSegment as DashboardUserSegment)
    ) {
      return {
        ok: false,
        error: 'Invalid userSegment. Must be one of: all, new, returning',
      }
    }
    resolvedUserSegment = userSegment as DashboardUserSegment
  }

  let resolvedSkillCategory: DashboardSkillCategory = 'all'
  if (skillCategory !== undefined) {
    if (
      typeof skillCategory !== 'string' ||
      !SKILL_CATEGORIES.includes(skillCategory as DashboardSkillCategory)
    ) {
      return {
        ok: false,
        error:
          'Invalid skillCategory. Must be one of: all, therapeutic, technical, interpersonal',
      }
    }
    resolvedSkillCategory = skillCategory as DashboardSkillCategory
  }

  return {
    ok: true,
    value: {
      timeRange: resolvedTimeRange,
      userSegment: resolvedUserSegment,
      skillCategory: resolvedSkillCategory,
    },
  }
}

export const parseDashboardQuery = (
  url: URL,
): ParseResult<DashboardFilters> => {
  const input: Record<string, string> = {}
  for (const key of ['timeRange', 'userSegment', 'skillCategory'] as const) {
    if (url.searchParams.has(key)) {
      input[key] = url.searchParams.get(key) ?? ''
    }
  }
  return parseDashboardFilters(input)
}

export const parseChartParams = (url: URL): ParseResult<ChartQueryParams> => {
  const typeRaw = url.searchParams.has('type')
    ? (url.searchParams.get('type') ?? '')
    : 'line'
  if (!CHART_TYPES.includes(typeRaw as ChartType)) {
    return {
      ok: false,
      error: 'Invalid type. Must be one of: line, bar, pie, scatter',
    }
  }

  const categoryRaw = url.searchParams.has('category')
    ? (url.searchParams.get('category') ?? '')
    : 'progress'
  if (!CHART_CATEGORIES.includes(categoryRaw as ChartCategory)) {
    return {
      ok: false,
      error:
        'Invalid category. Must be one of: progress, emotions, sessions, outcomes',
    }
  }

  const timeRangeRaw = url.searchParams.has('timeRange')
    ? (url.searchParams.get('timeRange') ?? '')
    : '30'
  const timeRangeDays = parseBoundedInteger(timeRangeRaw, 1, 365)
  if (timeRangeDays === null) {
    return {
      ok: false,
      error: 'Invalid timeRange. Must be an integer between 1 and 365 days',
    }
  }

  const dataPointsRaw = url.searchParams.has('dataPoints')
    ? (url.searchParams.get('dataPoints') ?? '')
    : '50'
  const dataPoints = parseBoundedInteger(dataPointsRaw, 1, 500)
  if (dataPoints === null) {
    return {
      ok: false,
      error: 'Invalid dataPoints. Must be an integer between 1 and 500',
    }
  }

  const clientIdRaw = (url.searchParams.get('clientId') ?? '').trim()
  const clientId = clientIdRaw.length > 0 ? clientIdRaw : undefined
  if (clientId && !UUID_PATTERN.test(clientId)) {
    return { ok: false, error: 'Invalid clientId. Must be a UUID' }
  }

  const sessionIdRaw = (url.searchParams.get('sessionId') ?? '').trim()
  const sessionId = sessionIdRaw.length > 0 ? sessionIdRaw : undefined
  if (sessionId && !UUID_PATTERN.test(sessionId)) {
    return { ok: false, error: 'Invalid sessionId. Must be a UUID' }
  }

  return {
    ok: true,
    value: {
      type: typeRaw as ChartType,
      category: categoryRaw as ChartCategory,
      timeRangeDays,
      dataPoints,
      ...(clientId ? { clientId } : {}),
      ...(sessionId ? { sessionId } : {}),
    },
  }
}

export const parseEngagementParams = (
  url: URL,
): ParseResult<{ timeRangeDays: number }> => {
  const timeRangeRaw = url.searchParams.has('timeRange')
    ? (url.searchParams.get('timeRange') ?? '')
    : '30'
  const timeRangeDays = parseBoundedInteger(timeRangeRaw, 1, 365)
  if (timeRangeDays === null) {
    return {
      ok: false,
      error: 'Invalid timeRange. Must be an integer between 1 and 365 days',
    }
  }
  return { ok: true, value: { timeRangeDays } }
}

const toCohortDailyMetric = (row: DashboardDailyRow): CohortDailyMetric => ({
  cohortDay: row.cohort_day,
  sessionCount: toNumber(row.session_count),
  retryCount: toNumber(row.retry_count),
  completedSessionCount: toNumber(row.completed_session_count),
  messageCount: toNumber(row.message_count),
  traineeMessageCount: toNumber(row.trainee_message_count),
  clientMessageCount: toNumber(row.client_message_count),
  feedbackCount: toNumber(row.feedback_count),
  systemFeedbackCount: toNumber(row.system_feedback_count),
  facultyFeedbackCount: toNumber(row.faculty_feedback_count),
})

export const loadDashboardAnalytics = async ({
  workspaceId,
  filters,
  now = new Date(),
}: {
  workspaceId: string
  filters: DashboardFilters
  now?: Date
}): Promise<DashboardAnalyticsResponse> => {
  const days = TIME_RANGE_DAYS[filters.timeRange]
  const range = computeAnalyticsDateRange(days, now)

  const [factsResult, dailyResult, biasResult] = await Promise.all([
    query<DashboardFactsRow>(DASHBOARD_COHORT_FACTS_SQL, [
      workspaceId,
      range.startDate,
      range.endDate,
    ]),
    query<DashboardDailyRow>(DASHBOARD_COHORT_DAILY_SQL, [
      workspaceId,
      range.startDate,
      range.endDate,
    ]),
    query<DashboardBiasRow>(DASHBOARD_BIAS_AGGREGATES_SQL, [workspaceId]),
  ])

  const facts = factsResult.rows[0]
  const daily = dailyResult.rows.map(toCohortDailyMetric)
  const biasRow = biasResult.rows[0]

  const cohort = {
    sessionCount: toNumber(facts?.session_count),
    retryCount: toNumber(facts?.retry_count),
    completedSessionCount: toNumber(facts?.completed_session_count),
    messageCount: toNumber(facts?.message_count),
    traineeMessageCount: toNumber(facts?.trainee_message_count),
    clientMessageCount: toNumber(facts?.client_message_count),
    feedbackCount: toNumber(facts?.feedback_count),
    systemFeedbackCount: toNumber(facts?.system_feedback_count),
    facultyFeedbackCount: toNumber(facts?.faculty_feedback_count),
    daily,
  }

  const bias = {
    totalAnalyses: toNumber(biasRow?.total_analyses),
    avgBiasScore: roundTo(toNumber(biasRow?.avg_bias_score), 4),
    maxBiasScore: roundTo(toNumber(biasRow?.max_bias_score), 4),
    activeAlerts: toNumber(biasRow?.active_alerts),
    alertLevels: {
      low: toNumber(biasRow?.low_count),
      medium: toNumber(biasRow?.medium_count),
      high: toNumber(biasRow?.high_count),
      critical: toNumber(biasRow?.critical_count),
    },
  }

  const completionRate =
    cohort.sessionCount > 0
      ? roundTo((cohort.completedSessionCount / cohort.sessionCount) * 100, 1)
      : 0

  const summaryStats: MetricSummary[] = [
    { value: cohort.sessionCount, label: 'Total Sessions' },
    { value: completionRate, label: 'Completion Rate (%)' },
    { value: cohort.messageCount, label: 'Total Messages' },
    { value: cohort.feedbackCount, label: 'Total Feedback' },
    { value: bias.activeAlerts, label: 'Active Bias Alerts' },
    { value: bias.avgBiasScore, label: 'Avg Bias Score' },
  ]

  return {
    workspaceId,
    generatedAt: now.toISOString(),
    filters,
    range,
    cohort,
    series: {
      labels: daily.map((day) => day.cohortDay),
      sessions: daily.map((day) => day.sessionCount),
      retries: daily.map((day) => day.retryCount),
      completedSessions: daily.map((day) => day.completedSessionCount),
      messages: daily.map((day) => day.messageCount),
      traineeMessages: daily.map((day) => day.traineeMessageCount),
      clientMessages: daily.map((day) => day.clientMessageCount),
      feedback: daily.map((day) => day.feedbackCount),
      systemFeedback: daily.map((day) => day.systemFeedbackCount),
      facultyFeedback: daily.map((day) => day.facultyFeedbackCount),
    },
    bias,
    summary: {
      totalSessions: cohort.sessionCount,
      completedSessions: cohort.completedSessionCount,
      completionRate,
      totalMessages: cohort.messageCount,
      totalFeedback: cohort.feedbackCount,
      totalRetries: cohort.retryCount,
      averageBiasScore: bias.avgBiasScore,
      activeBiasAlerts: bias.activeAlerts,
    },
    sessionMetrics: daily.map((day) => ({
      date: day.cohortDay,
      sessions: day.sessionCount,
    })),
    skillProgress: [],
    summaryStats,
  }
}

const loadCohortDailyRows = async (
  workspaceId: string,
  range: { startDate: string; endDate: string },
): Promise<CohortDailyMetric[]> => {
  const result = await query<DashboardDailyRow>(CHART_COHORT_DAILY_SQL, [
    workspaceId,
    range.startDate,
    range.endDate,
  ])
  return result.rows.map(toCohortDailyMetric)
}

const loadJourneyDailyRows = async (
  workspaceId: string,
  range: { startDate: string; endDate: string },
): Promise<JourneyDailyRow[]> => {
  const result = await query<JourneyDailyRow>(JOURNEY_DAILY_EVENTS_SQL, [
    workspaceId,
    range.startDate,
    range.endDate,
  ])
  return result.rows
}

const buildChartResponse = ({
  workspaceId,
  category,
  type,
  timeRangeDays,
  source,
  labels,
  datasets,
  now,
}: {
  workspaceId: string
  category: ChartCategory
  type: ChartType
  timeRangeDays: number
  source: string
  labels: string[]
  datasets: ChartDataset[]
  now: Date
}): AnalyticsChartResponse => {
  const totalDataPoints =
    labels.length > 0
      ? labels.length
      : datasets.reduce((max, dataset) => Math.max(max, dataset.data.length), 0)

  return {
    data: { labels, datasets },
    metadata: {
      totalDataPoints,
      timeRange: `${timeRangeDays} days`,
      lastUpdated: now.toISOString(),
      source,
      category,
      chartType: type,
      workspaceId,
    },
  }
}

interface SeriesSpec {
  label: string
  values: number[]
}

const cohortSeriesForCategory = (
  category: ChartCategory,
  rows: readonly CohortDailyMetric[],
): SeriesSpec[] => {
  if (category === 'sessions') {
    return [
      {
        label: 'Sessions',
        values: rows.map((row) => row.sessionCount),
      },
      {
        label: 'Retries',
        values: rows.map((row) => row.retryCount),
      },
      {
        label: 'Completed Sessions',
        values: rows.map((row) => row.completedSessionCount),
      },
    ]
  }
  if (category === 'progress') {
    return [
      {
        label: 'Messages',
        values: rows.map((row) => row.messageCount),
      },
      {
        label: 'Feedback',
        values: rows.map((row) => row.feedbackCount),
      },
      {
        label: 'Completed Sessions',
        values: rows.map((row) => row.completedSessionCount),
      },
    ]
  }
  if (category === 'outcomes') {
    return [
      {
        label: 'Completed Sessions',
        values: rows.map((row) => row.completedSessionCount),
      },
      {
        label: 'Faculty Feedback',
        values: rows.map((row) => row.facultyFeedbackCount),
      },
      {
        label: 'Retries',
        values: rows.map((row) => row.retryCount),
      },
    ]
  }
  return []
}

const buildCohortChartData = ({
  workspaceId,
  params,
  daily,
  source,
  now,
}: {
  workspaceId: string
  params: ChartQueryParams
  daily: readonly CohortDailyMetric[]
  source: string
  now: Date
}): AnalyticsChartResponse => {
  const rows = daily.slice(-params.dataPoints)
  const seriesSpecs = cohortSeriesForCategory(params.category, rows)

  if (params.type === 'pie') {
    if (rows.length === 0) {
      return buildChartResponse({
        workspaceId,
        category: params.category,
        type: params.type,
        timeRangeDays: params.timeRangeDays,
        source,
        labels: [],
        datasets: [
          {
            label:
              params.category === 'sessions'
                ? 'Sessions'
                : params.category === 'progress'
                  ? 'Progress'
                  : 'Outcomes',
            data: [],
          },
        ],
        now,
      })
    }

    const totals = rows.reduce(
      (acc, row) => ({
        sessions: acc.sessions + row.sessionCount,
        completed: acc.completed + row.completedSessionCount,
        retries: acc.retries + row.retryCount,
        messages: acc.messages + row.messageCount,
        traineeMessages: acc.traineeMessages + row.traineeMessageCount,
        clientMessages: acc.clientMessages + row.clientMessageCount,
        feedback: acc.feedback + row.feedbackCount,
        facultyFeedback: acc.facultyFeedback + row.facultyFeedbackCount,
      }),
      {
        sessions: 0,
        completed: 0,
        retries: 0,
        messages: 0,
        traineeMessages: 0,
        clientMessages: 0,
        feedback: 0,
        facultyFeedback: 0,
      },
    )

    const pie =
      params.category === 'sessions'
        ? {
            label: 'Sessions',
            labels: ['Completed Sessions', 'Incomplete Sessions'],
            data: [
              totals.completed,
              Math.max(totals.sessions - totals.completed, 0),
            ],
          }
        : params.category === 'progress'
          ? {
              label: 'Progress',
              labels: ['Trainee Messages', 'Client Messages', 'Feedback'],
              data: [
                totals.traineeMessages,
                totals.clientMessages,
                totals.feedback,
              ],
            }
          : {
              label: 'Outcomes',
              labels: ['Completed Sessions', 'Faculty Feedback', 'Retries'],
              data: [totals.completed, totals.facultyFeedback, totals.retries],
            }

    return buildChartResponse({
      workspaceId,
      category: params.category,
      type: params.type,
      timeRangeDays: params.timeRangeDays,
      source,
      labels: pie.labels,
      datasets: [{ label: pie.label, data: pie.data }],
      now,
    })
  }

  if (params.type === 'scatter') {
    const primary = seriesSpecs[0]
    return buildChartResponse({
      workspaceId,
      category: params.category,
      type: params.type,
      timeRangeDays: params.timeRangeDays,
      source,
      labels: [],
      datasets: primary
        ? [
            {
              label: primary.label,
              data: rows.map((row, index) => ({
                x: row.cohortDay,
                y: primary.values[index] ?? 0,
              })),
            },
          ]
        : [],
      now,
    })
  }

  return buildChartResponse({
    workspaceId,
    category: params.category,
    type: params.type,
    timeRangeDays: params.timeRangeDays,
    source,
    labels: rows.map((row) => row.cohortDay),
    datasets: seriesSpecs.map((spec) => ({
      label: spec.label,
      data: spec.values,
    })),
    now,
  })
}

const loadEmotionChartData = async ({
  workspaceId,
  params,
  range,
  now,
}: {
  workspaceId: string
  params: ChartQueryParams
  range: { startDate: string; endDate: string }
  now: Date
}): Promise<AnalyticsChartResponse> => {
  if (params.type === 'pie') {
    const result = await query<EmotionDistributionRow>(
      EMOTION_DISTRIBUTION_SQL,
      [
        workspaceId,
        range.startDate,
        range.endDate,
        params.sessionId ?? null,
        params.clientId ?? null,
        params.dataPoints,
      ],
    )
    const rows = result.rows.slice(0, params.dataPoints)
    return buildChartResponse({
      workspaceId,
      category: 'emotions',
      type: params.type,
      timeRangeDays: params.timeRangeDays,
      source: 'audio_emotions',
      labels: rows.map((row) => row.emotion),
      datasets: [
        {
          label: 'Emotion Distribution',
          data: rows.map((row) => toNumber(row.emotion_count)),
        },
      ],
      now,
    })
  }

  const result = await query<EmotionDailyRow>(EMOTION_DAILY_SQL, [
    workspaceId,
    range.startDate,
    range.endDate,
    params.sessionId ?? null,
    params.clientId ?? null,
  ])
  const rows = result.rows.slice(-params.dataPoints)

  if (params.type === 'scatter') {
    return buildChartResponse({
      workspaceId,
      category: 'emotions',
      type: params.type,
      timeRangeDays: params.timeRangeDays,
      source: 'audio_emotions',
      labels: [],
      datasets: [
        {
          label: 'Valence vs Arousal',
          data: rows.map((row) => ({
            x: roundTo(toNumber(row.avg_valence), 3),
            y: roundTo(toNumber(row.avg_arousal), 3),
          })),
        },
      ],
      now,
    })
  }

  return buildChartResponse({
    workspaceId,
    category: 'emotions',
    type: params.type,
    timeRangeDays: params.timeRangeDays,
    source: 'audio_emotions',
    labels: rows.map((row) => row.day),
    datasets: [
      {
        label: 'Valence',
        data: rows.map((row) => roundTo(toNumber(row.avg_valence), 3)),
      },
      {
        label: 'Arousal',
        data: rows.map((row) => roundTo(toNumber(row.avg_arousal), 3)),
      },
    ],
    now,
  })
}

export const loadComponentChartAnalytics = async ({
  workspaceId,
  params,
  now = new Date(),
}: {
  workspaceId: string
  params: ChartQueryParams
  now?: Date
}): Promise<AnalyticsChartResponse> => {
  const range = computeAnalyticsDateRange(params.timeRangeDays, now)
  if (params.category === 'emotions') {
    return loadEmotionChartData({ workspaceId, params, range, now })
  }
  const daily = await loadCohortDailyRows(workspaceId, range)
  return buildCohortChartData({
    workspaceId,
    params,
    daily,
    source: 'training_cohort_daily',
    now,
  })
}

const buildJourneyDayMap = (
  rows: readonly JourneyDailyRow[],
): Map<string, Map<string, number>> => {
  const days = new Map<string, Map<string, number>>()
  for (const row of rows) {
    const eventType = normalizeJourneyEventType(row.event_type)
    const count = toNumber(row.event_count)
    const day = days.get(row.event_day) ?? new Map<string, number>()
    day.set(eventType, (day.get(eventType) ?? 0) + count)
    days.set(row.event_day, day)
  }
  return days
}

const sumJourneyEvents = (
  rows: readonly JourneyDailyRow[],
): Record<string, number> => {
  const totals: Record<string, number> = {}
  for (const row of rows) {
    const eventType = normalizeJourneyEventType(row.event_type)
    totals[eventType] = (totals[eventType] ?? 0) + toNumber(row.event_count)
  }
  return totals
}

const EMPTY_COHORT_DAY: CohortDailyMetric = {
  cohortDay: '',
  sessionCount: 0,
  retryCount: 0,
  completedSessionCount: 0,
  messageCount: 0,
  traineeMessageCount: 0,
  clientMessageCount: 0,
  feedbackCount: 0,
  systemFeedbackCount: 0,
  facultyFeedbackCount: 0,
}

const journeySeriesForCategory = (
  category: ChartCategory,
  days: readonly string[],
  cohortByDay: ReadonlyMap<string, CohortDailyMetric>,
  journeyByDay: ReadonlyMap<string, Map<string, number>>,
): SeriesSpec[] => {
  const cohort = (day: string): CohortDailyMetric =>
    cohortByDay.get(day) ?? EMPTY_COHORT_DAY
  const journey = (day: string, type: string): number =>
    journeyByDay.get(day)?.get(type) ?? 0
  const totalEvents = (day: string): number => {
    let total = 0
    for (const count of journeyByDay.get(day)?.values() ?? []) total += count
    return total
  }

  if (category === 'sessions') {
    return [
      {
        label: 'Sessions',
        values: days.map((day) => cohort(day).sessionCount),
      },
      {
        label: 'Retries',
        values: days.map((day) => journey(day, 'TRAINING_RETRY_CREATED')),
      },
      {
        label: 'Journey Events',
        values: days.map((day) => totalEvents(day)),
      },
    ]
  }
  if (category === 'progress') {
    return [
      {
        label: 'Messages',
        values: days.map(
          (day) =>
            journey(day, 'TRAINEE_MESSAGE_SENT') +
            journey(day, 'CLIENT_REPLY_SENT'),
        ),
      },
      {
        label: 'Feedback',
        values: days.map(
          (day) =>
            journey(day, 'TRAINING_FEEDBACK_GENERATED') +
            journey(day, 'FACULTY_FEEDBACK_CREATED'),
        ),
      },
      {
        label: 'Completed Sessions',
        values: days.map((day) => cohort(day).completedSessionCount),
      },
    ]
  }
  if (category === 'outcomes') {
    return [
      {
        label: 'Completed Sessions',
        values: days.map((day) => cohort(day).completedSessionCount),
      },
      {
        label: 'Faculty Feedback',
        values: days.map((day) => journey(day, 'FACULTY_FEEDBACK_CREATED')),
      },
      {
        label: 'Retries',
        values: days.map((day) => journey(day, 'TRAINING_RETRY_CREATED')),
      },
    ]
  }
  return []
}

const buildJourneyChartData = ({
  workspaceId,
  params,
  cohortDaily,
  journeyRows,
  now,
}: {
  workspaceId: string
  params: ChartQueryParams
  cohortDaily: readonly CohortDailyMetric[]
  journeyRows: readonly JourneyDailyRow[]
  now: Date
}): AnalyticsChartResponse => {
  const cohortByDay = new Map(
    cohortDaily.map((row) => [row.cohortDay, row] as const),
  )
  const journeyByDay = buildJourneyDayMap(journeyRows)
  const allDays = Array.from(
    new Set([...cohortByDay.keys(), ...journeyByDay.keys()]),
  ).sort()
  const days = allDays.slice(-params.dataPoints)
  const seriesSpecs = journeySeriesForCategory(
    params.category,
    days,
    cohortByDay,
    journeyByDay,
  )
  const source = 'training_cohort_daily+training_journey_events'

  if (params.type === 'pie') {
    const pieLabel =
      params.category === 'sessions'
        ? 'Sessions'
        : params.category === 'progress'
          ? 'Progress'
          : 'Outcomes'
    if (days.length === 0) {
      return buildChartResponse({
        workspaceId,
        category: params.category,
        type: params.type,
        timeRangeDays: params.timeRangeDays,
        source,
        labels: [],
        datasets: [{ label: pieLabel, data: [] }],
        now,
      })
    }
    const totals = seriesSpecs.map((spec) =>
      spec.values.reduce((sum, value) => sum + value, 0),
    )
    return buildChartResponse({
      workspaceId,
      category: params.category,
      type: params.type,
      timeRangeDays: params.timeRangeDays,
      source,
      labels: seriesSpecs.map((spec) => spec.label),
      datasets: [{ label: pieLabel, data: totals }],
      now,
    })
  }

  if (params.type === 'scatter') {
    const primary = seriesSpecs[0]
    return buildChartResponse({
      workspaceId,
      category: params.category,
      type: params.type,
      timeRangeDays: params.timeRangeDays,
      source,
      labels: [],
      datasets: primary
        ? [
            {
              label: primary.label,
              data: days.map((day, index) => ({
                x: day,
                y: primary.values[index] ?? 0,
              })),
            },
          ]
        : [],
      now,
    })
  }

  return buildChartResponse({
    workspaceId,
    category: params.category,
    type: params.type,
    timeRangeDays: params.timeRangeDays,
    source,
    labels: days,
    datasets: seriesSpecs.map((spec) => ({
      label: spec.label,
      data: spec.values,
    })),
    now,
  })
}

export const loadJourneyChartAnalytics = async ({
  workspaceId,
  params,
  now = new Date(),
}: {
  workspaceId: string
  params: ChartQueryParams
  now?: Date
}): Promise<AnalyticsChartResponse> => {
  const range = computeAnalyticsDateRange(params.timeRangeDays, now)
  if (params.category === 'emotions') {
    return loadEmotionChartData({ workspaceId, params, range, now })
  }
  const [cohortDaily, journeyRows] = await Promise.all([
    loadCohortDailyRows(workspaceId, range),
    loadJourneyDailyRows(workspaceId, range),
  ])
  return buildJourneyChartData({
    workspaceId,
    params,
    cohortDaily,
    journeyRows,
    now,
  })
}

export const loadEngagementAnalytics = async ({
  workspaceId,
  timeRangeDays,
  now = new Date(),
}: {
  workspaceId: string
  timeRangeDays: number
  now?: Date
}): Promise<EngagementAnalyticsResponse> => {
  const range = computeAnalyticsDateRange(timeRangeDays, now)

  const [
    summaryResult,
    dailyResult,
    journeyResult,
    durationResult,
    recentResult,
  ] = await Promise.all([
    query<EngagementSummaryRow>(ENGAGEMENT_SUMMARY_SQL, [
      workspaceId,
      range.startDate,
      range.endDate,
    ]),
    query<DashboardDailyRow>(CHART_COHORT_DAILY_SQL, [
      workspaceId,
      range.startDate,
      range.endDate,
    ]),
    query<JourneyDailyRow>(JOURNEY_DAILY_EVENTS_SQL, [
      workspaceId,
      range.startDate,
      range.endDate,
    ]),
    query<EngagementDurationRow>(ENGAGEMENT_DURATION_DAILY_SQL, [
      workspaceId,
      range.startDate,
      range.endDate,
    ]),
    query<EngagementRecentRow>(ENGAGEMENT_RECENT_ACTIVITY_SQL, [
      workspaceId,
      range.startDate,
      range.endDate,
    ]),
  ])

  const summaryRow = summaryResult.rows[0]
  const totalSessions = toNumber(summaryRow?.total_sessions)
  const completedSessions = toNumber(summaryRow?.completed_sessions)
  const activeUsers = toNumber(summaryRow?.active_users)
  const avgSessionDuration = roundTo(
    toNumber(summaryRow?.avg_duration_minutes),
    2,
  )
  const engagementRate =
    totalSessions > 0
      ? roundTo((completedSessions / totalSessions) * 100, 1)
      : 0

  const daily = dailyResult.rows.map(toCohortDailyMetric)
  const labels = daily.map((row) => row.cohortDay)
  const durationRows = durationResult.rows

  const journeyTotals = sumJourneyEvents(journeyResult.rows)
  const interactionBreakdown: EngagementInteractionMetric[] = []
  const addInteraction = (label: string, value: number) => {
    if (value > 0) interactionBreakdown.push({ label, value })
  }
  addInteraction('Sessions', journeyTotals['TRAINING_SESSION_CREATED'] ?? 0)
  addInteraction('Retries', journeyTotals['TRAINING_RETRY_CREATED'] ?? 0)
  addInteraction('Trainee Messages', journeyTotals['TRAINEE_MESSAGE_SENT'] ?? 0)
  addInteraction('Client Replies', journeyTotals['CLIENT_REPLY_SENT'] ?? 0)
  addInteraction(
    'Feedback',
    (journeyTotals['TRAINING_FEEDBACK_GENERATED'] ?? 0) +
      (journeyTotals['FACULTY_FEEDBACK_CREATED'] ?? 0),
  )

  const recentActivity = recentResult.rows.map((row) => {
    const started = row.started_at ? new Date(row.started_at) : null
    const ended = row.ended_at ? new Date(row.ended_at) : null
    const duration =
      started &&
      ended &&
      Number.isFinite(started.getTime()) &&
      Number.isFinite(ended.getTime()) &&
      ended.getTime() >= started.getTime()
        ? roundTo((ended.getTime() - started.getTime()) / 60_000, 2)
        : 0
    const completed = toBoolean(row.is_completed)
    return {
      sessionId: row.session_id,
      user: row.user_id,
      action: completed ? 'Session Completed' : 'Session Started',
      duration,
      timestamp: new Date(row.created_at).getTime(),
      completed,
      messageCount: toNumber(row.message_count),
      feedbackCount: toNumber(row.feedback_count),
    }
  })

  return {
    workspaceId,
    generatedAt: now.toISOString(),
    range,
    totalSessions,
    completedSessions,
    engagementRate,
    avgSessionDuration,
    activeUsers,
    sessionTrends: {
      labels,
      series: [
        {
          name: 'Sessions',
          data: daily.map((row) => row.sessionCount),
        },
        {
          name: 'Completed Sessions',
          data: daily.map((row) => row.completedSessionCount),
        },
      ],
    },
    engagementRateTrend: {
      labels,
      series: [
        {
          name: 'Engagement Rate (%)',
          data: daily.map((row) =>
            row.sessionCount > 0
              ? roundTo((row.completedSessionCount / row.sessionCount) * 100, 1)
              : 0,
          ),
        },
      ],
    },
    sessionDurationTrend: {
      labels: durationRows.map((row) => row.day),
      series: [
        {
          name: 'Average Duration (min)',
          data: durationRows.map((row) =>
            roundTo(toNumber(row.avg_duration_minutes), 2),
          ),
        },
      ],
    },
    interactionBreakdown,
    recentActivity,
    source: 'sessions+training_journey_events',
  }
}
