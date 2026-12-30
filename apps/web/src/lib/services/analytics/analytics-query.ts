/**
 * Workspace-scoped analytics reads over the persisted training cohort views,
 * journey event log, bias analyses, and persisted audio emotion rows.
 *
 * Every query binds the caller's workspace id as `$1`. Cohort reads use the
 * 034 practice-or-synthetic views, so no transcript, message content, email,
 * or client profile field is selected or returned.
 */
export {
  analyticsJsonResponse,
  analyticsUnavailableResponse,
  CHART_COHORT_DAILY_SQL,
  DASHBOARD_BIAS_AGGREGATES_SQL,
  DASHBOARD_COHORT_DAILY_SQL,
  DASHBOARD_COHORT_FACTS_SQL,
  EMOTION_DAILY_SQL,
  EMOTION_DISTRIBUTION_SQL,
  ENGAGEMENT_DURATION_DAILY_SQL,
  ENGAGEMENT_RECENT_ACTIVITY_SQL,
  ENGAGEMENT_SUMMARY_SQL,
  JOURNEY_DAILY_EVENTS_SQL,
} from './analytics-sql'
export {
  parseChartParams,
  parseDashboardFilters,
  parseDashboardQuery,
  parseEngagementParams,
} from './analytics-params'
export { loadDashboardAnalytics } from './analytics-dashboard'
export { loadComponentChartAnalytics } from './analytics-charts'
export { loadJourneyChartAnalytics } from './analytics-journey-charts'
export { loadEngagementAnalytics } from './analytics-engagement'
export type {
  AnalyticsChartResponse,
  DashboardAnalyticsResponse,
  DashboardFilters,
  EngagementAnalyticsResponse,
} from './analytics-query-types'
