/**
 * Journey-event chart builders for component analytics.
 */
import { normalizeJourneyEventType } from '../training/journey-events'
import {
  buildChartResponse,
  loadCohortDailyRows,
  loadEmotionChartData,
  loadJourneyDailyRows,
  type SeriesSpec,
} from './analytics-charts'
import { computeAnalyticsDateRange, toNumber } from './analytics-params'
import type {
  AnalyticsChartResponse,
  ChartCategory,
  ChartQueryParams,
  CohortDailyMetric,
  JourneyDailyRow,
} from './analytics-query-types'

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

export const sumJourneyEvents = (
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
