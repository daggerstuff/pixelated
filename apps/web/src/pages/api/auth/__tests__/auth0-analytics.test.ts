import { readFileSync } from 'node:fs'
import path from 'node:path'

import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  query: vi.fn(),
  resolveAuditActor: vi.fn(),
  writeAuditEvent: vi.fn(),
}))

vi.mock('@/lib/auth/session', () => ({
  getSession: mocks.getSession,
}))
vi.mock('@/lib/db', () => ({
  query: mocks.query,
  isDatabaseUnavailableError: (error: unknown) =>
    (error as { code?: string } | null)?.code === 'DB_UNAVAILABLE',
}))
vi.mock('@/lib/audit/postgres', () => ({
  resolveAuditActor: mocks.resolveAuditActor,
  writeAuditEvent: mocks.writeAuditEvent,
}))

import {
  CHART_COHORT_DAILY_SQL,
  EMOTION_DISTRIBUTION_SQL,
  ENGAGEMENT_DURATION_DAILY_SQL,
  ENGAGEMENT_RECENT_ACTIVITY_SQL,
  ENGAGEMENT_SUMMARY_SQL,
  JOURNEY_DAILY_EVENTS_SQL,
  type AnalyticsChartResponse,
  type EngagementAnalyticsResponse,
} from '@/lib/services/analytics/analytics-query'

import * as auth0AnalyticsCharts from '../auth0-analytics-charts'
import * as auth0EngagementAnalytics from '../auth0-engagement-analytics'

const USER_ID = '6cf52d73-8188-487f-a1c6-4ebc014328c0'
const WORKSPACE_ID = '00000000-0000-0000-0000-000000000001'
const OTHER_WORKSPACE_ID = '00000000-0000-0000-0000-000000000002'

type Handler = (context: { request: Request }) => Promise<Response>

async function invoke(
  module: { GET?: unknown },
  urlPath: string,
): Promise<Response> {
  const handler = module.GET
  expect(handler).toBeTypeOf('function')
  const url = new URL(`http://localhost${urlPath}`)
  return (handler as Handler)({
    request: new Request(url.toString(), { method: 'GET' }),
  })
}

const session = {
  user: { id: 'auth0|therapist', role: 'therapist', roles: ['therapist'] },
  workspaceId: WORKSPACE_ID,
  expires: new Date(Date.now() + 60_000).toISOString(),
}

const cohortDailyRows = [
  {
    cohort_day: '2026-12-29',
    session_count: '1',
    retry_count: '0',
    completed_session_count: '1',
    message_count: '4',
    trainee_message_count: '2',
    client_message_count: '2',
    feedback_count: '1',
    system_feedback_count: '1',
    faculty_feedback_count: '0',
  },
  {
    cohort_day: '2026-12-30',
    session_count: '2',
    retry_count: '1',
    completed_session_count: '1',
    message_count: '8',
    trainee_message_count: '3',
    client_message_count: '5',
    feedback_count: '2',
    system_feedback_count: '1',
    faculty_feedback_count: '1',
  },
]

const journeyDailyRows = [
  {
    event_day: '2026-12-29',
    event_type: 'TRAINING_SESSION_CREATED',
    event_count: 1,
  },
  {
    event_day: '2026-12-29',
    event_type: 'trainee_message_sent',
    event_count: 2,
  },
  {
    event_day: '2026-12-29',
    event_type: 'client_reply_sent',
    event_count: 2,
  },
  {
    event_day: '2026-12-29',
    event_type: 'TRAINING_FEEDBACK_GENERATED',
    event_count: 1,
  },
  {
    event_day: '2026-12-30',
    event_type: 'TRAINING_SESSION_CREATED',
    event_count: 2,
  },
  {
    event_day: '2026-12-30',
    event_type: 'TRAINING_RETRY_CREATED',
    event_count: 1,
  },
  {
    event_day: '2026-12-30',
    event_type: 'trainee_message_sent',
    event_count: 3,
  },
  {
    event_day: '2026-12-30',
    event_type: 'client_reply_sent',
    event_count: 5,
  },
  {
    event_day: '2026-12-30',
    event_type: 'TRAINING_FEEDBACK_GENERATED',
    event_count: 1,
  },
  {
    event_day: '2026-12-30',
    event_type: 'FACULTY_FEEDBACK_CREATED',
    event_count: 1,
  },
]

const emotionDistributionRows = [
  { emotion: 'joy', emotion_count: 3 },
  { emotion: 'sadness', emotion_count: 1 },
]

const engagementSummaryRow = {
  total_sessions: 3,
  active_users: 2,
  completed_sessions: 2,
  avg_duration_minutes: 14.5,
}

const durationDailyRows = [
  { day: '2026-12-29', avg_duration_minutes: 12.5 },
  { day: '2026-12-30', avg_duration_minutes: 16.5 },
]

const recentActivityRows = [
  {
    session_id: '11111111-1111-4111-8111-111111111111',
    user_id: '22222222-2222-4222-8222-222222222222',
    state: 'completed',
    is_completed: true,
    message_count: 4,
    feedback_count: 1,
    started_at: '2026-12-30T10:00:00.000Z',
    ended_at: '2026-12-30T10:15:00.000Z',
    created_at: '2026-12-30T10:00:00.000Z',
  },
  {
    session_id: '33333333-3333-4333-8333-333333333333',
    user_id: '44444444-4444-4444-8444-444444444444',
    state: 'active',
    is_completed: false,
    message_count: 2,
    feedback_count: 0,
    started_at: '2026-12-30T11:00:00.000Z',
    ended_at: null,
    created_at: '2026-12-30T11:00:00.000Z',
  },
]

const emptyEngagementSummaryRow = {
  total_sessions: 0,
  active_users: 0,
  completed_sessions: 0,
  avg_duration_minutes: 0,
}

function mockAuthAnalyticsDatabase(
  options: {
    workspaceId?: string
    cohortDaily?: typeof cohortDailyRows
    journeyDaily?: typeof journeyDailyRows
    emotionDistribution?: typeof emotionDistributionRows
    engagementSummary?: typeof engagementSummaryRow
    durationDaily?: typeof durationDailyRows
    recentActivity?: typeof recentActivityRows
    failQuery?: unknown
  } = {},
) {
  const workspaceId = options.workspaceId ?? WORKSPACE_ID
  const cohortDaily = options.cohortDaily ?? cohortDailyRows
  const journeyDaily = options.journeyDaily ?? journeyDailyRows
  const emotionDistribution =
    options.emotionDistribution ?? emotionDistributionRows
  const engagementSummary = options.engagementSummary ?? engagementSummaryRow
  const durationDaily = options.durationDaily ?? durationDailyRows
  const recentActivity = options.recentActivity ?? recentActivityRows
  mocks.resolveAuditActor.mockResolvedValue({
    userId: USER_ID,
    workspaceId,
  })
  mocks.query.mockImplementation(async (sql: string) => {
    if (options.failQuery) throw options.failQuery
    if (sql === CHART_COHORT_DAILY_SQL) {
      return { rows: cohortDaily, rowCount: cohortDaily.length }
    }
    if (sql === JOURNEY_DAILY_EVENTS_SQL) {
      return { rows: journeyDaily, rowCount: journeyDaily.length }
    }
    if (sql === EMOTION_DISTRIBUTION_SQL) {
      return {
        rows: emotionDistribution,
        rowCount: emotionDistribution.length,
      }
    }
    if (sql === ENGAGEMENT_SUMMARY_SQL) {
      return { rows: [engagementSummary], rowCount: 1 }
    }
    if (sql === ENGAGEMENT_DURATION_DAILY_SQL) {
      return { rows: durationDaily, rowCount: durationDaily.length }
    }
    if (sql === ENGAGEMENT_RECENT_ACTIVITY_SQL) {
      return { rows: recentActivity, rowCount: recentActivity.length }
    }
    throw new Error(`Unexpected query: ${sql}`)
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.getSession.mockResolvedValue(null)
  mocks.resolveAuditActor.mockResolvedValue({
    userId: null,
    workspaceId: null,
  })
  mocks.writeAuditEvent.mockResolvedValue(undefined)
  mocks.query.mockImplementation(async (sql: string) => {
    throw new Error(`Unexpected query: ${sql}`)
  })
})

describe('GET /api/auth/auth0-analytics-charts', () => {
  it('returns 401 with private no-store without a session and never queries', async () => {
    const response = await invoke(
      auth0AnalyticsCharts,
      '/api/auth/auth0-analytics-charts',
    )

    expect(response.status).toBe(401)
    expect(response.headers.get('Cache-Control')).toBe('private, no-store')
    expect(mocks.query).not.toHaveBeenCalled()
  })

  it.each([
    'category=unknown',
    'type=doughnut',
    'timeRange=abc',
    'timeRange=0',
    'dataPoints=0',
  ])(
    'returns 400 with private no-store for invalid params %s',
    async (query) => {
      mocks.getSession.mockResolvedValue(session)

      const response = await invoke(
        auth0AnalyticsCharts,
        `/api/auth/auth0-analytics-charts?${query}`,
      )

      expect(response.status).toBe(400)
      expect(response.headers.get('Cache-Control')).toBe('private, no-store')
      expect(mocks.query).not.toHaveBeenCalled()
    },
  )

  it('returns real cohort and journey event series for progress', async () => {
    mocks.getSession.mockResolvedValue(session)
    mockAuthAnalyticsDatabase()

    const response = await invoke(
      auth0AnalyticsCharts,
      '/api/auth/auth0-analytics-charts?category=progress&type=line&timeRange=30',
    )

    expect(response.status).toBe(200)
    expect(response.headers.get('Cache-Control')).toBe('private, no-store')
    const body = (await response.json()) as AnalyticsChartResponse

    expect(body.data).toEqual({
      labels: ['2026-12-29', '2026-12-30'],
      datasets: [
        { label: 'Messages', data: [4, 8] },
        { label: 'Feedback', data: [1, 2] },
        { label: 'Completed Sessions', data: [1, 1] },
      ],
    })
    expect(body.metadata).toMatchObject({
      totalDataPoints: 2,
      timeRange: '30 days',
      source: 'training_cohort_daily+training_journey_events',
      category: 'progress',
      chartType: 'line',
      workspaceId: WORKSPACE_ID,
    })

    const sqls = mocks.query.mock.calls.map(([sql]) => String(sql))
    expect(sqls).toContain(CHART_COHORT_DAILY_SQL)
    expect(sqls).toContain(JOURNEY_DAILY_EVENTS_SQL)
    for (const [, params] of mocks.query.mock.calls as Array<
      [string, unknown[]]
    >) {
      expect(params[0]).toBe(WORKSPACE_ID)
    }
    expect(mocks.writeAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'AUTH0_ANALYTICS_CHARTS_READ',
        userId: USER_ID,
        workspaceId: WORKSPACE_ID,
      }),
    )
  })

  it('returns real session and outcome series from journey events', async () => {
    mocks.getSession.mockResolvedValue(session)
    mockAuthAnalyticsDatabase()

    const sessionsResponse = await invoke(
      auth0AnalyticsCharts,
      '/api/auth/auth0-analytics-charts?category=sessions&type=bar',
    )
    expect(sessionsResponse.status).toBe(200)
    const sessionsBody =
      (await sessionsResponse.json()) as AnalyticsChartResponse
    expect(sessionsBody.data).toEqual({
      labels: ['2026-12-29', '2026-12-30'],
      datasets: [
        { label: 'Sessions', data: [1, 2] },
        { label: 'Retries', data: [0, 1] },
        { label: 'Journey Events', data: [6, 13] },
      ],
    })

    const outcomesResponse = await invoke(
      auth0AnalyticsCharts,
      '/api/auth/auth0-analytics-charts?category=outcomes&type=line',
    )
    expect(outcomesResponse.status).toBe(200)
    const outcomesBody =
      (await outcomesResponse.json()) as AnalyticsChartResponse
    expect(outcomesBody.data).toEqual({
      labels: ['2026-12-29', '2026-12-30'],
      datasets: [
        { label: 'Completed Sessions', data: [1, 1] },
        { label: 'Faculty Feedback', data: [0, 1] },
        { label: 'Retries', data: [0, 1] },
      ],
    })
  })

  it('returns real emotion distribution for the emotions category', async () => {
    mocks.getSession.mockResolvedValue(session)
    mockAuthAnalyticsDatabase()

    const response = await invoke(
      auth0AnalyticsCharts,
      '/api/auth/auth0-analytics-charts?category=emotions&type=pie',
    )

    expect(response.status).toBe(200)
    const body = (await response.json()) as AnalyticsChartResponse
    expect(body.data).toEqual({
      labels: ['joy', 'sadness'],
      datasets: [{ label: 'Emotion Distribution', data: [3, 1] }],
    })
    expect(body.metadata.source).toBe('audio_emotions')
  })

  it('returns zero series for an empty workspace', async () => {
    mocks.getSession.mockResolvedValue(session)
    mockAuthAnalyticsDatabase({
      workspaceId: OTHER_WORKSPACE_ID,
      cohortDaily: [],
      journeyDaily: [],
      emotionDistribution: [],
    })

    const response = await invoke(
      auth0AnalyticsCharts,
      '/api/auth/auth0-analytics-charts?category=progress&type=line',
    )

    expect(response.status).toBe(200)
    const body = (await response.json()) as AnalyticsChartResponse
    expect(body.metadata.workspaceId).toBe(OTHER_WORKSPACE_ID)
    expect(body.metadata.totalDataPoints).toBe(0)
    expect(body.data.labels).toEqual([])
    for (const dataset of body.data.datasets) {
      expect(dataset.data).toEqual([])
    }
    for (const [, params] of mocks.query.mock.calls as Array<
      [string, unknown[]]
    >) {
      expect(params[0]).toBe(OTHER_WORKSPACE_ID)
    }
  })

  it('maps a database outage to 503 with Retry-After and private no-store', async () => {
    mocks.getSession.mockResolvedValue(session)
    mockAuthAnalyticsDatabase({ failQuery: { code: 'DB_UNAVAILABLE' } })

    const response = await invoke(
      auth0AnalyticsCharts,
      '/api/auth/auth0-analytics-charts',
    )

    expect(response.status).toBe(503)
    expect(response.headers.get('Retry-After')).toBe('1')
    expect(response.headers.get('Cache-Control')).toBe('private, no-store')
  })

  it('contains no randomized or gated chart logic in source', () => {
    const source = readFileSync(
      path.join(
        process.cwd(),
        'apps/web/src/pages/api/auth/auth0-analytics-charts.ts',
      ),
      'utf8',
    )
    expect(source).not.toMatch(/Math\.random/)
    expect(source).not.toMatch(/goneSurfaceResponse/)
    expect(source).not.toMatch(/AUTH0_ANALYTICS_CHARTS_API_GONE/)
  })
})

describe('GET /api/auth/auth0-engagement-analytics', () => {
  it('returns 401 with private no-store without a session and never queries', async () => {
    const response = await invoke(
      auth0EngagementAnalytics,
      '/api/auth/auth0-engagement-analytics',
    )

    expect(response.status).toBe(401)
    expect(response.headers.get('Cache-Control')).toBe('private, no-store')
    expect(mocks.query).not.toHaveBeenCalled()
  })

  it('returns 400 with private no-store for invalid timeRange', async () => {
    mocks.getSession.mockResolvedValue(session)

    const response = await invoke(
      auth0EngagementAnalytics,
      '/api/auth/auth0-engagement-analytics?timeRange=abc',
    )

    expect(response.status).toBe(400)
    expect(response.headers.get('Cache-Control')).toBe('private, no-store')
    expect(mocks.query).not.toHaveBeenCalled()
  })

  it('returns real Postgres-backed engagement metrics for an authenticated caller', async () => {
    mocks.getSession.mockResolvedValue(session)
    mockAuthAnalyticsDatabase()

    const response = await invoke(
      auth0EngagementAnalytics,
      '/api/auth/auth0-engagement-analytics?timeRange=30',
    )

    expect(response.status).toBe(200)
    expect(response.headers.get('Cache-Control')).toBe('private, no-store')
    const body = (await response.json()) as EngagementAnalyticsResponse

    expect(body.workspaceId).toBe(WORKSPACE_ID)
    expect(body.range.endDate).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(body.totalSessions).toBe(3)
    expect(body.completedSessions).toBe(2)
    expect(body.engagementRate).toBe(66.7)
    expect(body.avgSessionDuration).toBe(14.5)
    expect(body.activeUsers).toBe(2)

    expect(body.sessionTrends).toEqual({
      labels: ['2026-12-29', '2026-12-30'],
      series: [
        { name: 'Sessions', data: [1, 2] },
        { name: 'Completed Sessions', data: [1, 1] },
      ],
    })
    expect(body.engagementRateTrend).toEqual({
      labels: ['2026-12-29', '2026-12-30'],
      series: [{ name: 'Engagement Rate (%)', data: [100, 50] }],
    })
    expect(body.sessionDurationTrend).toEqual({
      labels: ['2026-12-29', '2026-12-30'],
      series: [{ name: 'Average Duration (min)', data: [12.5, 16.5] }],
    })
    expect(body.interactionBreakdown).toEqual([
      { label: 'Sessions', value: 3 },
      { label: 'Retries', value: 1 },
      { label: 'Trainee Messages', value: 5 },
      { label: 'Client Replies', value: 7 },
      { label: 'Feedback', value: 3 },
    ])
    expect(body.recentActivity).toEqual([
      {
        sessionId: '11111111-1111-4111-8111-111111111111',
        user: '22222222-2222-4222-8222-222222222222',
        action: 'Session Completed',
        duration: 15,
        timestamp: Date.parse('2026-12-30T10:00:00.000Z'),
        completed: true,
        messageCount: 4,
        feedbackCount: 1,
      },
      {
        sessionId: '33333333-3333-4333-8333-333333333333',
        user: '44444444-4444-4444-8444-444444444444',
        action: 'Session Started',
        duration: 0,
        timestamp: Date.parse('2026-12-30T11:00:00.000Z'),
        completed: false,
        messageCount: 2,
        feedbackCount: 0,
      },
    ])
    expect(body.source).toBe('sessions+training_journey_events')

    const sqls = mocks.query.mock.calls.map(([sql]) => String(sql))
    expect(sqls).toContain(ENGAGEMENT_SUMMARY_SQL)
    expect(sqls).toContain(CHART_COHORT_DAILY_SQL)
    expect(sqls).toContain(JOURNEY_DAILY_EVENTS_SQL)
    expect(sqls).toContain(ENGAGEMENT_DURATION_DAILY_SQL)
    expect(sqls).toContain(ENGAGEMENT_RECENT_ACTIVITY_SQL)
    for (const [, params] of mocks.query.mock.calls as Array<
      [string, unknown[]]
    >) {
      expect(params[0]).toBe(WORKSPACE_ID)
    }
    expect(mocks.writeAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'AUTH0_ENGAGEMENT_ANALYTICS_READ',
        userId: USER_ID,
        workspaceId: WORKSPACE_ID,
      }),
    )
  })

  it('returns zero series for an empty workspace', async () => {
    mocks.getSession.mockResolvedValue(session)
    mockAuthAnalyticsDatabase({
      workspaceId: OTHER_WORKSPACE_ID,
      cohortDaily: [],
      journeyDaily: [],
      engagementSummary: emptyEngagementSummaryRow,
      durationDaily: [],
      recentActivity: [],
    })

    const response = await invoke(
      auth0EngagementAnalytics,
      '/api/auth/auth0-engagement-analytics',
    )

    expect(response.status).toBe(200)
    const body = (await response.json()) as EngagementAnalyticsResponse

    expect(body.workspaceId).toBe(OTHER_WORKSPACE_ID)
    expect(body.totalSessions).toBe(0)
    expect(body.completedSessions).toBe(0)
    expect(body.engagementRate).toBe(0)
    expect(body.avgSessionDuration).toBe(0)
    expect(body.activeUsers).toBe(0)
    expect(body.sessionTrends).toEqual({
      labels: [],
      series: [
        { name: 'Sessions', data: [] },
        { name: 'Completed Sessions', data: [] },
      ],
    })
    expect(body.engagementRateTrend).toEqual({
      labels: [],
      series: [{ name: 'Engagement Rate (%)', data: [] }],
    })
    expect(body.sessionDurationTrend).toEqual({
      labels: [],
      series: [{ name: 'Average Duration (min)', data: [] }],
    })
    expect(body.interactionBreakdown).toEqual([])
    expect(body.recentActivity).toEqual([])
    for (const [, params] of mocks.query.mock.calls as Array<
      [string, unknown[]]
    >) {
      expect(params[0]).toBe(OTHER_WORKSPACE_ID)
    }
  })

  it('maps a database outage to 503 with Retry-After and private no-store', async () => {
    mocks.getSession.mockResolvedValue(session)
    mockAuthAnalyticsDatabase({ failQuery: { code: 'DB_UNAVAILABLE' } })

    const response = await invoke(
      auth0EngagementAnalytics,
      '/api/auth/auth0-engagement-analytics',
    )

    expect(response.status).toBe(503)
    expect(response.headers.get('Retry-After')).toBe('1')
    expect(response.headers.get('Cache-Control')).toBe('private, no-store')
  })

  it('contains no fabricated or gated engagement literals in source', () => {
    const source = readFileSync(
      path.join(
        process.cwd(),
        'apps/web/src/pages/api/auth/auth0-engagement-analytics.ts',
      ),
      'utf8',
    )
    expect(source).not.toMatch(/Math\.random/)
    expect(source).not.toMatch(/goneSurfaceResponse/)
    expect(source).not.toMatch(/AUTH0_ENGAGEMENT_ANALYTICS_API_GONE/)
    expect(source).not.toMatch(/235|48\.5|182|User 123/)
  })
})
