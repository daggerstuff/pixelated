/**
 * Shared types for workspace-scoped analytics responses.
 */
import type { MetricSummary, SkillProgressData } from '@/types/analytics'

export type DashboardTimeRange = '7d' | '30d' | '90d' | '1y'
export type DashboardUserSegment = 'all' | 'new' | 'returning'
export type DashboardSkillCategory =
  | 'all'
  | 'therapeutic'
  | 'technical'
  | 'interpersonal'

export interface DashboardFilters {
  timeRange: DashboardTimeRange
  userSegment: DashboardUserSegment
  skillCategory: DashboardSkillCategory
}

export type ChartType = 'line' | 'bar' | 'pie' | 'scatter'
export type ChartCategory = 'progress' | 'emotions' | 'sessions' | 'outcomes'

export interface ChartQueryParams {
  type: ChartType
  category: ChartCategory
  timeRangeDays: number
  dataPoints: number
  clientId?: string
  sessionId?: string
}

export interface ChartDataset {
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

export interface CohortDailyMetric {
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

export interface EngagementInteractionMetric {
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

export interface DashboardFactsRow {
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

export interface DashboardDailyRow {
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

export interface DashboardBiasRow {
  total_analyses?: number | string | null
  avg_bias_score?: number | string | null
  max_bias_score?: number | string | null
  low_count?: number | string | null
  medium_count?: number | string | null
  high_count?: number | string | null
  critical_count?: number | string | null
  active_alerts?: number | string | null
}

export interface JourneyDailyRow {
  event_day: string
  event_type: string
  event_count?: number | string | null
}

export interface EmotionDailyRow {
  day: string
  avg_valence?: number | string | null
  avg_arousal?: number | string | null
  sample_count?: number | string | null
}

export interface EmotionDistributionRow {
  emotion: string
  emotion_count?: number | string | null
}

export interface EngagementSummaryRow {
  total_sessions?: number | string | null
  active_users?: number | string | null
  completed_sessions?: number | string | null
  avg_duration_minutes?: number | string | null
}

export interface EngagementDurationRow {
  day: string
  avg_duration_minutes?: number | string | null
}

export interface EngagementRecentRow {
  session_id: string
  user_id: string
  is_completed?: boolean | string | null
  message_count?: number | string | null
  feedback_count?: number | string | null
  started_at?: string | Date | null
  ended_at?: string | Date | null
  created_at: string | Date
}

export type ParseResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string }
