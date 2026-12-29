import { query } from '@/lib/db'

export const DASHBOARD_RECENT_SESSION_LIMIT = 5

export interface DashboardStats {
  sessionsThisWeek: number
  totalSessions: number
  completedSessions: number
  messagesCount: number
  messagesThisWeek: number
  totalPracticeMinutes: number
  totalPracticeHours: number
  progressScore: number | null
}

export interface DashboardPractice {
  seconds: number
  minutes: number
  hours: number
  timedSessions: number
  basis: 'sessions.started_at/ended_at'
}

export interface DashboardProgress {
  score: number
  basis: 'completed_sessions_ratio'
  completedSessions: number
  totalSessions: number
}

export interface DashboardRecentSession {
  id: string
  type: string
  title: string
  timestamp: string | null
  startedAt: string | null
  endedAt: string | null
  state: string | null
  messageCount: number
}

export interface DashboardSecurityPosture {
  posture: 'session-authenticated'
  authentication: 'session'
  sessionRequired: true
  dataStore: 'postgres'
  complianceClaims: readonly string[]
}

export interface DashboardSnapshot {
  stats: DashboardStats
  practice: DashboardPractice
  progress: DashboardProgress | null
  recentSessions: DashboardRecentSession[]
  securityLevel: 'session-authenticated'
  security: DashboardSecurityPosture
}

interface SessionSummaryRow {
  total_sessions: number | string | null
  sessions_this_week: number | string | null
  completed_sessions: number | string | null
  timed_sessions: number | string | null
  practice_seconds: number | string | null
}

interface MessageSummaryRow {
  total_messages: number | string | null
  messages_this_week: number | string | null
}

interface RecentSessionRow {
  id: string
  session_type: string | null
  state: string | null
  started_at: Date | string | null
  ended_at: Date | string | null
  created_at: Date | string | null
  message_count: number | string | null
}

/**
 * Start of the current UTC week (Monday 00:00:00.000Z).
 */
export function startOfUtcWeek(now: Date = new Date()): Date {
  const start = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
  )
  const daysSinceMonday = (start.getUTCDay() + 6) % 7
  start.setUTCDate(start.getUTCDate() - daysSinceMonday)
  return start
}

function toCount(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value ?? 0)
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : 0
}

function toNonNegativeNumber(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value ?? 0)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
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

function formatSessionTitle(sessionType: string | null): string {
  const normalized = typeof sessionType === 'string' ? sessionType.trim() : ''
  if (normalized.length === 0) return 'Session'
  return `${normalized.charAt(0).toUpperCase()}${normalized.slice(1)} session`
}

/**
 * Read the authenticated therapist's dashboard from Postgres.
 *
 * Practice time is derived only from sessions that carry both `started_at`
 * and `ended_at`; no duration is invented for open sessions. Progress is the
 * completed-session ratio when the caller has sessions and is omitted
 * (`null`) when there are no persisted rows to measure.
 */
export async function readDashboardSnapshot(
  therapistId: string,
  options: { now?: Date } = {},
): Promise<DashboardSnapshot> {
  const now = options.now ?? new Date()
  const weekStart = startOfUtcWeek(now).toISOString()

  const summaryResult = await query<SessionSummaryRow>(
    `SELECT
       count(*)::int AS total_sessions,
       count(*) FILTER (WHERE COALESCE(started_at, created_at) >= $2)::int AS sessions_this_week,
       count(*) FILTER (WHERE ended_at IS NOT NULL)::int AS completed_sessions,
       count(*) FILTER (WHERE ended_at IS NOT NULL AND ended_at > started_at)::int AS timed_sessions,
       COALESCE(
         SUM(
           CASE
             WHEN ended_at IS NOT NULL AND started_at IS NOT NULL AND ended_at > started_at
             THEN EXTRACT(EPOCH FROM (ended_at - started_at))
             ELSE 0
           END
         ),
         0
       )::double precision AS practice_seconds
     FROM sessions
     WHERE therapist_id = $1`,
    [therapistId, weekStart],
  )

  const messagesResult = await query<MessageSummaryRow>(
    `SELECT
       count(*)::int AS total_messages,
       count(*) FILTER (WHERE created_at >= $2)::int AS messages_this_week
     FROM training_session_messages
     WHERE therapist_id = $1`,
    [therapistId, weekStart],
  )

  const recentResult = await query<RecentSessionRow>(
    `SELECT
       s.id,
       s.session_type,
       s.state,
       s.started_at,
       s.ended_at,
       s.created_at,
       COALESCE(m.message_count, 0)::int AS message_count
     FROM sessions s
     LEFT JOIN (
       SELECT session_id, count(*)::int AS message_count
       FROM training_session_messages
       WHERE therapist_id = $1
       GROUP BY session_id
     ) m ON m.session_id = s.id
     WHERE s.therapist_id = $1
     ORDER BY COALESCE(s.started_at, s.created_at) DESC, s.id DESC
     LIMIT $2`,
    [therapistId, DASHBOARD_RECENT_SESSION_LIMIT],
  )

  const summary = summaryResult.rows[0]
  const messages = messagesResult.rows[0]

  const totalSessions = toCount(summary?.total_sessions)
  const sessionsThisWeek = toCount(summary?.sessions_this_week)
  const completedSessions = toCount(summary?.completed_sessions)
  const timedSessions = toCount(summary?.timed_sessions)
  const practiceSeconds = toNonNegativeNumber(summary?.practice_seconds)
  const practiceMinutes = Math.round(practiceSeconds / 60)
  const practiceHours = Number((practiceSeconds / 3600).toFixed(2))
  const messagesCount = toCount(messages?.total_messages)
  const messagesThisWeek = toCount(messages?.messages_this_week)

  const progressScore =
    totalSessions > 0
      ? Math.min(100, Math.round((completedSessions / totalSessions) * 100))
      : null

  const recentSessions: DashboardRecentSession[] = recentResult.rows.map(
    (row) => ({
      id: row.id,
      type: row.session_type ?? 'session',
      title: formatSessionTitle(row.session_type),
      timestamp: toIsoTimestamp(row.started_at ?? row.created_at),
      startedAt: toIsoTimestamp(row.started_at),
      endedAt: toIsoTimestamp(row.ended_at),
      state: row.state ?? null,
      messageCount: toCount(row.message_count),
    }),
  )

  return {
    stats: {
      sessionsThisWeek,
      totalSessions,
      completedSessions,
      messagesCount,
      messagesThisWeek,
      totalPracticeMinutes: practiceMinutes,
      totalPracticeHours: practiceHours,
      progressScore,
    },
    practice: {
      seconds: practiceSeconds,
      minutes: practiceMinutes,
      hours: practiceHours,
      timedSessions,
      basis: 'sessions.started_at/ended_at',
    },
    progress:
      progressScore === null
        ? null
        : {
            score: progressScore,
            basis: 'completed_sessions_ratio',
            completedSessions,
            totalSessions,
          },
    recentSessions,
    securityLevel: 'session-authenticated',
    security: {
      posture: 'session-authenticated',
      authentication: 'session',
      sessionRequired: true,
      dataStore: 'postgres',
      complianceClaims: [],
    },
  }
}
