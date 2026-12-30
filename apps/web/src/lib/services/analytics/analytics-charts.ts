/**
 * Cohort and emotion chart builders for component analytics.
 */
import { query } from '@/lib/db'

import { toCohortDailyMetric } from './analytics-dashboard'
import {
  computeAnalyticsDateRange,
  roundTo,
  toNumber,
} from './analytics-params'
import type {
  AnalyticsChartResponse,
  ChartCategory,
  ChartDataset,
  ChartQueryParams,
  ChartType,
  CohortDailyMetric,
  DashboardDailyRow,
  EmotionDailyRow,
  EmotionDistributionRow,
  JourneyDailyRow,
} from './analytics-query-types'
import {
  CHART_COHORT_DAILY_SQL,
  EMOTION_DAILY_SQL,
  EMOTION_DISTRIBUTION_SQL,
  JOURNEY_DAILY_EVENTS_SQL,
} from './analytics-sql'

export const loadCohortDailyRows = async (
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

export const loadJourneyDailyRows = async (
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

export const buildChartResponse = ({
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

export interface SeriesSpec {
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

export const loadEmotionChartData = async ({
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
