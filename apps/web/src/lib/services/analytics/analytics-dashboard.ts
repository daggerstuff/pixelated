/**
 * Workspace-scoped dashboard analytics aggregate read.
 */
import { query } from '@/lib/db'
import type { MetricSummary } from '@/types/analytics'

import {
  computeAnalyticsDateRange,
  roundTo,
  TIME_RANGE_DAYS,
  toNumber,
} from './analytics-params'
import type {
  CohortDailyMetric,
  DashboardAnalyticsResponse,
  DashboardBiasRow,
  DashboardDailyRow,
  DashboardFactsRow,
  DashboardFilters,
} from './analytics-query-types'
import {
  DASHBOARD_BIAS_AGGREGATES_SQL,
  DASHBOARD_COHORT_DAILY_SQL,
  DASHBOARD_COHORT_FACTS_SQL,
} from './analytics-sql'

export const toCohortDailyMetric = (
  row: DashboardDailyRow,
): CohortDailyMetric => ({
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
