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
  EMOTION_DAILY_SQL,
  EMOTION_DISTRIBUTION_SQL,
  type AnalyticsChartResponse,
} from '@/lib/services/analytics/analytics-query'

import * as chartsRoute from '../charts'

const USER_ID = '6cf52d73-8188-487f-a1c6-4ebc014328c0'
const WORKSPACE_ID = '00000000-0000-0000-0000-000000000001'
const OTHER_WORKSPACE_ID = '00000000-0000-0000-0000-000000000002'

type Handler = (context: { request: Request }) => Promise<Response>

async function invoke(urlPath: string): Promise<Response> {
  const handler = chartsRoute.GET as unknown as Handler | undefined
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

const dailyRows = [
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

const emotionDailyRows = [
  {
    day: '2026-12-29',
    avg_valence: 0.4,
    avg_arousal: 0.6,
    sample_count: 2,
  },
]

const emotionDistributionRows = [
  { emotion: 'joy', emotion_count: 3 },
  { emotion: 'sadness', emotion_count: 1 },
]

function mockChartsDatabase(
  options: {
    workspaceId?: string
    daily?: typeof dailyRows
    emotionDaily?: typeof emotionDailyRows
    emotionDistribution?: typeof emotionDistributionRows
    failQuery?: unknown
  } = {},
) {
  const workspaceId = options.workspaceId ?? WORKSPACE_ID
  const daily = options.daily ?? dailyRows
  const emotionDaily = options.emotionDaily ?? emotionDailyRows
  const emotionDistribution =
    options.emotionDistribution ?? emotionDistributionRows
  mocks.resolveAuditActor.mockResolvedValue({
    userId: USER_ID,
    workspaceId,
  })
  mocks.query.mockImplementation(async (sql: string) => {
    if (options.failQuery) throw options.failQuery
    if (sql === CHART_COHORT_DAILY_SQL) {
      return { rows: daily, rowCount: daily.length }
    }
    if (sql === EMOTION_DAILY_SQL) {
      return { rows: emotionDaily, rowCount: emotionDaily.length }
    }
    if (sql === EMOTION_DISTRIBUTION_SQL) {
      return {
        rows: emotionDistribution,
        rowCount: emotionDistribution.length,
      }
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

describe('GET /api/components/analytics/charts', () => {
  it('returns 401 with private no-store without a session and never queries', async () => {
    const response = await invoke('/api/components/analytics/charts')

    expect(response.status).toBe(401)
    expect(response.headers.get('Cache-Control')).toBe('private, no-store')
    await expect(response.json()).resolves.toEqual({
      error: 'Authentication required',
    })
    expect(mocks.query).not.toHaveBeenCalled()
  })

  it.each([
    'type=doughnut',
    'category=unknown',
    'timeRange=abc',
    'timeRange=0',
    'timeRange=999',
    'dataPoints=abc',
    'dataPoints=0',
    'dataPoints=9999',
    'sessionId=not-a-uuid',
    'clientId=not-a-uuid',
  ])(
    'returns 400 with private no-store for invalid params %s',
    async (query) => {
      mocks.getSession.mockResolvedValue(session)

      const response = await invoke(`/api/components/analytics/charts?${query}`)

      expect(response.status).toBe(400)
      expect(response.headers.get('Cache-Control')).toBe('private, no-store')
      await expect(response.json()).resolves.toMatchObject({
        code: 'invalid-query-params',
      })
      expect(mocks.query).not.toHaveBeenCalled()
    },
  )

  it('returns real session chart series from training_cohort_daily for the caller workspace', async () => {
    mocks.getSession.mockResolvedValue(session)
    mockChartsDatabase()

    const response = await invoke(
      '/api/components/analytics/charts?category=sessions&type=line&timeRange=30&dataPoints=50',
    )

    expect(response.status).toBe(200)
    expect(response.headers.get('Cache-Control')).toBe('private, no-store')
    const body = (await response.json()) as AnalyticsChartResponse

    expect(body.data).toEqual({
      labels: ['2026-12-29', '2026-12-30'],
      datasets: [
        { label: 'Sessions', data: [1, 2] },
        { label: 'Retries', data: [0, 1] },
        { label: 'Completed Sessions', data: [1, 1] },
      ],
    })
    expect(body.metadata).toMatchObject({
      totalDataPoints: 2,
      timeRange: '30 days',
      source: 'training_cohort_daily',
      category: 'sessions',
      chartType: 'line',
      workspaceId: WORKSPACE_ID,
    })

    expect(mocks.query).toHaveBeenCalledTimes(1)
    const [sql, params] = mocks.query.mock.calls[0] as [string, unknown[]]
    expect(sql).toBe(CHART_COHORT_DAILY_SQL)
    expect(params[0]).toBe(WORKSPACE_ID)
    expect(params.slice(1)).toEqual([expect.any(String), expect.any(String)])
    expect(mocks.writeAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'ANALYTICS_COMPONENTS_CHARTS_READ',
        userId: USER_ID,
        workspaceId: WORKSPACE_ID,
      }),
    )
  })

  it.each([
    [
      'progress',
      {
        labels: ['2026-12-29', '2026-12-30'],
        datasets: [
          { label: 'Messages', data: [4, 8] },
          { label: 'Feedback', data: [1, 2] },
          { label: 'Completed Sessions', data: [1, 1] },
        ],
      },
    ],
    [
      'outcomes',
      {
        labels: ['2026-12-29', '2026-12-30'],
        datasets: [
          { label: 'Completed Sessions', data: [1, 1] },
          { label: 'Faculty Feedback', data: [0, 1] },
          { label: 'Retries', data: [0, 1] },
        ],
      },
    ],
  ])('returns real %s category chart data', async (category, expectedData) => {
    mocks.getSession.mockResolvedValue(session)
    mockChartsDatabase()

    const response = await invoke(
      `/api/components/analytics/charts?category=${category}&type=bar`,
    )

    expect(response.status).toBe(200)
    const body = (await response.json()) as AnalyticsChartResponse
    expect(body.data).toEqual(expectedData)
    expect(body.metadata.category).toBe(category)
    expect(body.metadata.chartType).toBe('bar')
  })

  it('returns a real pie distribution and scatter points for cohort categories', async () => {
    mocks.getSession.mockResolvedValue(session)
    mockChartsDatabase()

    const pie = await invoke(
      '/api/components/analytics/charts?category=sessions&type=pie',
    )
    expect(pie.status).toBe(200)
    const pieBody = (await pie.json()) as AnalyticsChartResponse
    expect(pieBody.data).toEqual({
      labels: ['Completed Sessions', 'Incomplete Sessions'],
      datasets: [{ label: 'Sessions', data: [2, 1] }],
    })
    expect(pieBody.metadata.totalDataPoints).toBe(2)

    const scatter = await invoke(
      '/api/components/analytics/charts?category=sessions&type=scatter',
    )
    expect(scatter.status).toBe(200)
    const scatterBody = (await scatter.json()) as AnalyticsChartResponse
    expect(scatterBody.data).toEqual({
      labels: [],
      datasets: [
        {
          label: 'Sessions',
          data: [
            { x: '2026-12-29', y: 1 },
            { x: '2026-12-30', y: 2 },
          ],
        },
      ],
    })
    expect(scatterBody.metadata.totalDataPoints).toBe(2)
  })

  it('returns real emotion chart data from audio_emotions with workspace scoping', async () => {
    mocks.getSession.mockResolvedValue(session)
    mockChartsDatabase()

    const line = await invoke(
      '/api/components/analytics/charts?category=emotions&type=line&sessionId=11111111-1111-4111-8111-111111111111',
    )
    expect(line.status).toBe(200)
    const lineBody = (await line.json()) as AnalyticsChartResponse
    expect(lineBody.data).toEqual({
      labels: ['2026-12-29'],
      datasets: [
        { label: 'Valence', data: [0.4] },
        { label: 'Arousal', data: [0.6] },
      ],
    })
    expect(lineBody.metadata.source).toBe('audio_emotions')

    const pie = await invoke(
      '/api/components/analytics/charts?category=emotions&type=pie',
    )
    expect(pie.status).toBe(200)
    const pieBody = (await pie.json()) as AnalyticsChartResponse
    expect(pieBody.data).toEqual({
      labels: ['joy', 'sadness'],
      datasets: [{ label: 'Emotion Distribution', data: [3, 1] }],
    })
    expect(pieBody.metadata.source).toBe('audio_emotions')

    const sqls = mocks.query.mock.calls.map(([sql]) => String(sql))
    expect(sqls).toContain(EMOTION_DAILY_SQL)
    expect(sqls).toContain(EMOTION_DISTRIBUTION_SQL)
    for (const [, params] of mocks.query.mock.calls as Array<
      [string, unknown[]]
    >) {
      expect(params[0]).toBe(WORKSPACE_ID)
    }
  })

  it('returns zero series for an empty workspace scoped to the caller workspace', async () => {
    mocks.getSession.mockResolvedValue(session)
    mockChartsDatabase({
      workspaceId: OTHER_WORKSPACE_ID,
      daily: [],
      emotionDaily: [],
      emotionDistribution: [],
    })

    const response = await invoke(
      '/api/components/analytics/charts?category=sessions&type=line',
    )

    expect(response.status).toBe(200)
    const body = (await response.json()) as AnalyticsChartResponse
    expect(body.metadata.workspaceId).toBe(OTHER_WORKSPACE_ID)
    expect(body.metadata.totalDataPoints).toBe(0)
    expect(body.data).toEqual({
      labels: [],
      datasets: [
        { label: 'Sessions', data: [] },
        { label: 'Retries', data: [] },
        { label: 'Completed Sessions', data: [] },
      ],
    })
    const [, params] = mocks.query.mock.calls[0] as [string, unknown[]]
    expect(params[0]).toBe(OTHER_WORKSPACE_ID)
  })

  it('maps a database outage to 503 with Retry-After and private no-store', async () => {
    mocks.getSession.mockResolvedValue(session)
    mockChartsDatabase({ failQuery: { code: 'DB_UNAVAILABLE' } })

    const response = await invoke('/api/components/analytics/charts')

    expect(response.status).toBe(503)
    expect(response.headers.get('Retry-After')).toBe('1')
    expect(response.headers.get('Cache-Control')).toBe('private, no-store')
    expect(mocks.writeAuditEvent).not.toHaveBeenCalled()
  })

  it('contains no randomized or gated chart logic in source', () => {
    const repoRoot = process.cwd()
    const routeSource = readFileSync(
      path.join(
        repoRoot,
        'apps/web/src/pages/api/components/analytics/charts.ts',
      ),
      'utf8',
    )
    expect(routeSource).not.toMatch(/Math\.random/)
    expect(routeSource).not.toMatch(/generateProgressChartData/)
    expect(routeSource).not.toMatch(/goneSurfaceResponse/)
    expect(routeSource).not.toMatch(/COMPONENTS_ANALYTICS_CHARTS_API_GONE/)
  })
})
