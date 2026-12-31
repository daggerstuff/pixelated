/**
 * Workspace engagement analytics read.
 */
import { query } from '@/lib/db'

import { toCohortDailyMetric } from './analytics-dashboard'
import { sumJourneyEvents } from './analytics-journey-charts'
import {
  computeAnalyticsDateRange,
  roundTo,
  toBoolean,
  toNumber,
} from './analytics-params'
import type {
  DashboardDailyRow,
  EngagementAnalyticsResponse,
  EngagementDurationRow,
  EngagementInteractionMetric,
  EngagementRecentRow,
  EngagementSummaryRow,
  JourneyDailyRow,
} from './analytics-query-types'
import {
  CHART_COHORT_DAILY_SQL,
  ENGAGEMENT_DURATION_DAILY_SQL,
  ENGAGEMENT_RECENT_ACTIVITY_SQL,
  ENGAGEMENT_SUMMARY_SQL,
  JOURNEY_DAILY_EVENTS_SQL,
} from './analytics-sql'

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
