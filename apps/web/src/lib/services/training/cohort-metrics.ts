/**
 * Persisted cohort metrics for the synthetic training journey.
 *
 * Reads the append-only `training_journey_events` log alongside the source
 * tables and the 034 cohort views, all scoped to the caller's workspace. Event
 * types are stored with mixed casing (uppercase for session/feedback/retry
 * events, lowercase for message events), so both the SQL aggregate and
 * `normalizeJourneyEventType` alias them onto canonical uppercase names before
 * counting. No transcript text, message content, emails, or client profile
 * fields are selected or returned.
 */
import {
  CANONICAL_JOURNEY_EVENT_TYPES,
  normalizeJourneyEventType,
} from './journey-events'

export const COHORT_EVENT_COUNTS_SQL = `SELECT
  UPPER(TRIM(e.event_type)) AS event_type,
  COUNT(*)::int AS event_count
FROM training_journey_events e
JOIN sessions s
  ON s.id = e.session_id
 AND s.workspace_id = e.workspace_id
WHERE e.workspace_id = $1
  AND s.session_type = 'training'
  AND (s.context->>'practice' = 'true' OR s.context->>'synthetic' = 'true')
GROUP BY 1
ORDER BY 1`

export const COHORT_SOURCE_COUNTS_SQL = `WITH scoped_sessions AS (
  SELECT id
  FROM sessions
  WHERE workspace_id = $1
    AND session_type = 'training'
    AND (context->>'practice' = 'true' OR context->>'synthetic' = 'true')
)
SELECT
  (SELECT COUNT(*)::int FROM scoped_sessions) AS session_count,
  (SELECT COUNT(*)::int
     FROM sessions s
     JOIN scoped_sessions ss ON ss.id = s.id
    WHERE s.parent_session_id IS NOT NULL) AS retry_count,
  (SELECT COUNT(*)::int
     FROM training_session_messages m
     JOIN scoped_sessions ss ON ss.id = m.session_id) AS message_count,
  (SELECT COUNT(*)::int
     FROM training_session_messages m
     JOIN scoped_sessions ss ON ss.id = m.session_id
    WHERE m.author_role = 'trainee') AS trainee_message_count,
  (SELECT COUNT(*)::int
     FROM training_session_messages m
     JOIN scoped_sessions ss ON ss.id = m.session_id
    WHERE m.author_role = 'client') AS client_message_count,
  (SELECT COUNT(*)::int
     FROM training_session_feedback f
     JOIN scoped_sessions ss ON ss.id = f.session_id) AS feedback_count,
  (SELECT COUNT(*)::int
     FROM training_session_feedback f
     JOIN scoped_sessions ss ON ss.id = f.session_id
    WHERE f.author_role = 'system') AS system_feedback_count,
  (SELECT COUNT(*)::int
     FROM training_session_feedback f
     JOIN scoped_sessions ss ON ss.id = f.session_id
    WHERE f.author_role = 'faculty') AS faculty_feedback_count`

export const COHORT_FACTS_SQL = `SELECT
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
WHERE workspace_id = $1`

export const COHORT_DAILY_SQL = `SELECT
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
ORDER BY cohort_day ASC`

export interface JourneyEventCountRow {
  readonly event_type: string
  readonly event_count: number | string
}

export interface CohortCountRow {
  readonly session_count: number | string
  readonly retry_count: number | string
  readonly message_count: number | string
  readonly trainee_message_count: number | string
  readonly client_message_count: number | string
  readonly feedback_count: number | string
  readonly system_feedback_count: number | string
  readonly faculty_feedback_count: number | string
}

export interface CohortFactsRow extends CohortCountRow {
  readonly completed_session_count: number | string
}

export interface CohortDailyRow extends CohortFactsRow {
  readonly cohort_day: string
}

export interface CohortEventCounts {
  readonly total: number
  readonly sessions: number
  readonly messages: number
  readonly feedback: number
  readonly retries: number
  readonly byType: Record<string, number>
}

export interface CohortSourceCounts {
  readonly sessions: number
  readonly retries: number
  readonly messages: number
  readonly traineeMessages: number
  readonly clientMessages: number
  readonly feedback: number
  readonly systemFeedback: number
  readonly facultyFeedback: number
}

export interface CohortDailyMetric {
  readonly cohortDay: string
  readonly sessionCount: number
  readonly retryCount: number
  readonly completedSessionCount: number
  readonly messageCount: number
  readonly traineeMessageCount: number
  readonly clientMessageCount: number
  readonly feedbackCount: number
  readonly systemFeedbackCount: number
  readonly facultyFeedbackCount: number
}

export interface CohortAggregate {
  readonly sessionCount: number
  readonly retryCount: number
  readonly completedSessionCount: number
  readonly messageCount: number
  readonly traineeMessageCount: number
  readonly clientMessageCount: number
  readonly feedbackCount: number
  readonly systemFeedbackCount: number
  readonly facultyFeedbackCount: number
  readonly daily: CohortDailyMetric[]
}

export interface CohortReconciliation {
  readonly sessionsMatch: boolean
  readonly messagesMatch: boolean
  readonly feedbackMatch: boolean
  readonly retriesMatch: boolean
  readonly balanced: boolean
}

export interface CohortMetrics {
  readonly workspaceId: string
  readonly events: CohortEventCounts
  readonly source: CohortSourceCounts
  readonly cohort: CohortAggregate
  readonly reconciliation: CohortReconciliation
}

export interface CohortMetricsInput {
  readonly workspaceId: string
  readonly eventRows: readonly JourneyEventCountRow[]
  readonly sourceRow: CohortCountRow | undefined
  readonly factsRow: CohortFactsRow | undefined
  readonly dailyRows: readonly CohortDailyRow[]
}

const toCount = (value: unknown): number => {
  const parsed = typeof value === 'number' ? value : Number(value ?? 0)
  return Number.isFinite(parsed) ? parsed : 0
}

export const summarizeJourneyEventCounts = (
  rows: readonly JourneyEventCountRow[],
): CohortEventCounts => {
  const byType: Record<string, number> = {}
  for (const type of CANONICAL_JOURNEY_EVENT_TYPES) {
    byType[type] = 0
  }
  let total = 0
  for (const row of rows) {
    const type = normalizeJourneyEventType(row.event_type)
    const count = toCount(row.event_count)
    byType[type] = (byType[type] ?? 0) + count
    total += count
  }

  const sessions =
    (byType['TRAINING_SESSION_CREATED'] ?? 0) +
    (byType['TRAINING_RETRY_CREATED'] ?? 0)
  const messages =
    (byType['TRAINEE_MESSAGE_SENT'] ?? 0) + (byType['CLIENT_REPLY_SENT'] ?? 0)
  const feedback =
    (byType['TRAINING_FEEDBACK_GENERATED'] ?? 0) +
    (byType['FACULTY_FEEDBACK_CREATED'] ?? 0)
  const retries = byType['TRAINING_RETRY_CREATED'] ?? 0

  return { total, sessions, messages, feedback, retries, byType }
}

export const computeCohortReconciliation = (
  events: CohortEventCounts,
  source: CohortSourceCounts,
): CohortReconciliation => {
  const sessionsMatch = events.sessions === source.sessions
  const messagesMatch = events.messages === source.messages
  const feedbackMatch = events.feedback === source.feedback
  const retriesMatch = events.retries === source.retries
  return {
    sessionsMatch,
    messagesMatch,
    feedbackMatch,
    retriesMatch,
    balanced: sessionsMatch && messagesMatch && feedbackMatch && retriesMatch,
  }
}

const toSourceCounts = (
  row: CohortCountRow | undefined,
): CohortSourceCounts => ({
  sessions: toCount(row?.session_count),
  retries: toCount(row?.retry_count),
  messages: toCount(row?.message_count),
  traineeMessages: toCount(row?.trainee_message_count),
  clientMessages: toCount(row?.client_message_count),
  feedback: toCount(row?.feedback_count),
  systemFeedback: toCount(row?.system_feedback_count),
  facultyFeedback: toCount(row?.faculty_feedback_count),
})

const toFactsCounts = (
  row: CohortFactsRow | undefined,
): Omit<CohortDailyMetric, 'cohortDay'> => ({
  sessionCount: toCount(row?.session_count),
  retryCount: toCount(row?.retry_count),
  completedSessionCount: toCount(row?.completed_session_count),
  messageCount: toCount(row?.message_count),
  traineeMessageCount: toCount(row?.trainee_message_count),
  clientMessageCount: toCount(row?.client_message_count),
  feedbackCount: toCount(row?.feedback_count),
  systemFeedbackCount: toCount(row?.system_feedback_count),
  facultyFeedbackCount: toCount(row?.faculty_feedback_count),
})

export const buildCohortMetrics = (
  input: CohortMetricsInput,
): CohortMetrics => {
  const events = summarizeJourneyEventCounts(input.eventRows)
  const source = toSourceCounts(input.sourceRow)
  const cohort: CohortAggregate = {
    ...toFactsCounts(input.factsRow),
    daily: input.dailyRows.map((row) => ({
      cohortDay: row.cohort_day,
      ...toFactsCounts(row),
    })),
  }
  return {
    workspaceId: input.workspaceId,
    events,
    source,
    cohort,
    reconciliation: computeCohortReconciliation(events, source),
  }
}
