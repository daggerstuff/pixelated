/**
 * SQL queries and response helpers for workspace-scoped analytics reads.
 */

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
