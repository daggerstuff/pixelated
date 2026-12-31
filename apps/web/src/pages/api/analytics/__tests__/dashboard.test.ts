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
  DASHBOARD_BIAS_AGGREGATES_SQL,
  DASHBOARD_COHORT_DAILY_SQL,
  DASHBOARD_COHORT_FACTS_SQL,
  type DashboardAnalyticsResponse,
} from '@/lib/services/analytics/analytics-query'

import * as dashboardRoute from '../dashboard'

const USER_ID = '6cf52d73-8188-487f-a1c6-4ebc014328c0'
const WORKSPACE_ID = '00000000-0000-0000-0000-000000000001'
const OTHER_WORKSPACE_ID = '00000000-0000-0000-0000-000000000002'

type Handler = (context: { request: Request }) => Promise<Response>

async function invoke(
  method: string,
  urlPath: string,
  body?: unknown,
  rawBody?: string,
): Promise<Response> {
  const handler = (
    dashboardRoute as unknown as Record<string, Handler | undefined>
  )[method]
  expect(handler).toBeTypeOf('function')
  const url = new URL(`http://localhost${urlPath}`)
  const headers: Record<string, string> = {}
  const init: RequestInit = { method, headers }
  if (rawBody !== undefined) {
    headers['Content-Type'] = 'application/json'
    init.body = rawBody
  } else if (body !== undefined) {
    headers['Content-Type'] = 'application/json'
    init.body = JSON.stringify(body)
  }
  return (handler as Handler)({
    request: new Request(url.toString(), init),
  })
}

const session = {
  user: { id: 'auth0|therapist', role: 'therapist', roles: ['therapist'] },
  workspaceId: WORKSPACE_ID,
  expires: new Date(Date.now() + 60_000).toISOString(),
}

const factsRow = {
  session_count: 3,
  retry_count: 1,
  completed_session_count: 2,
  message_count: '12',
  trainee_message_count: '5',
  client_message_count: '7',
  feedback_count: '3',
  system_feedback_count: '2',
  faculty_feedback_count: '1',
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

const biasRow = {
  total_analyses: 4,
  avg_bias_score: 0.42,
  max_bias_score: 0.8,
  low_count: 1,
  medium_count: 1,
  high_count: 1,
  critical_count: 1,
  active_alerts: 2,
}

const emptyFactsRow = {
  session_count: 0,
  retry_count: 0,
  completed_session_count: 0,
  message_count: '0',
  trainee_message_count: '0',
  client_message_count: '0',
  feedback_count: '0',
  system_feedback_count: '0',
  faculty_feedback_count: '0',
}

const emptyBiasRow = {
  total_analyses: 0,
  avg_bias_score: 0,
  max_bias_score: 0,
  low_count: 0,
  medium_count: 0,
  high_count: 0,
  critical_count: 0,
  active_alerts: 0,
}

function mockAnalyticsDatabase(
  options: {
    workspaceId?: string
    facts?: typeof factsRow
    daily?: typeof dailyRows
    bias?: typeof biasRow
    failQuery?: unknown
  } = {},
) {
  const workspaceId = options.workspaceId ?? WORKSPACE_ID
  const facts = options.facts ?? factsRow
  const daily = options.daily ?? dailyRows
  const bias = options.bias ?? biasRow
  mocks.resolveAuditActor.mockResolvedValue({
    userId: USER_ID,
    workspaceId,
  })
  mocks.query.mockImplementation(async (sql: string) => {
    if (options.failQuery) throw options.failQuery
    if (sql === DASHBOARD_COHORT_FACTS_SQL) {
      return { rows: [facts], rowCount: 1 }
    }
    if (sql === DASHBOARD_COHORT_DAILY_SQL) {
      return { rows: daily, rowCount: daily.length }
    }
    if (sql === DASHBOARD_BIAS_AGGREGATES_SQL) {
      return { rows: [bias], rowCount: 1 }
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

describe('GET/POST /api/analytics/dashboard', () => {
  it('returns 401 with private no-store for GET and POST without a session', async () => {
    const get = await invoke('GET', '/api/analytics/dashboard')
    expect(get.status).toBe(401)
    expect(get.headers.get('Cache-Control')).toBe('private, no-store')
    await expect(get.json()).resolves.toEqual({
      error: 'Authentication required',
    })

    const post = await invoke('POST', '/api/analytics/dashboard', {})
    expect(post.status).toBe(401)
    expect(post.headers.get('Cache-Control')).toBe('private, no-store')

    expect(mocks.query).not.toHaveBeenCalled()
    expect(mocks.writeAuditEvent).not.toHaveBeenCalled()
  })

  it.each([
    ['GET invalid timeRange', 'GET', '?timeRange=2d', undefined],
    ['GET invalid userSegment', 'GET', '?userSegment=everyone', undefined],
    ['GET invalid skillCategory', 'GET', '?skillCategory=unknown', undefined],
    ['GET empty timeRange', 'GET', '?timeRange=', undefined],
    [
      'POST invalid timeRange',
      'POST',
      '',
      { timeRange: '2d', userSegment: 'all', skillCategory: 'all' },
    ],
    ['POST numeric timeRange', 'POST', '', { timeRange: 30 }],
    ['POST invalid userSegment', 'POST', '', { userSegment: 'everyone' }],
    ['POST array body', 'POST', '', []],
  ])(
    'returns 400 with private no-store for %s',
    async (_name, method, query, body) => {
      mocks.getSession.mockResolvedValue(session)

      const response = await invoke(
        method,
        `/api/analytics/dashboard${query}`,
        body,
      )

      expect(response.status).toBe(400)
      expect(response.headers.get('Cache-Control')).toBe('private, no-store')
      const parsed = (await response.json()) as { error: string; code: string }
      expect(parsed.code).toBe('invalid-query-params')
      expect(parsed.error).toBeTruthy()
      expect(mocks.query).not.toHaveBeenCalled()
      expect(mocks.writeAuditEvent).not.toHaveBeenCalled()
    },
  )

  it('returns 400 for malformed JSON POST bodies', async () => {
    mocks.getSession.mockResolvedValue(session)

    const response = await invoke(
      'POST',
      '/api/analytics/dashboard',
      undefined,
      '{"timeRange":',
    )

    expect(response.status).toBe(400)
    expect(response.headers.get('Cache-Control')).toBe('private, no-store')
    await expect(response.json()).resolves.toMatchObject({
      code: 'invalid-query-params',
    })
  })

  it.each(['GET', 'POST'] as const)(
    'returns real workspace-scoped cohort and bias aggregates for %s',
    async (method) => {
      mocks.getSession.mockResolvedValue(session)
      mockAnalyticsDatabase()

      const response = await invoke(
        method,
        '/api/analytics/dashboard?timeRange=30d&userSegment=returning&skillCategory=therapeutic',
        method === 'POST'
          ? {
              timeRange: '30d',
              userSegment: 'returning',
              skillCategory: 'therapeutic',
            }
          : undefined,
      )

      expect(response.status).toBe(200)
      expect(response.headers.get('Cache-Control')).toBe('private, no-store')
      const body = (await response.json()) as DashboardAnalyticsResponse

      expect(body.workspaceId).toBe(WORKSPACE_ID)
      expect(body.filters).toEqual({
        timeRange: '30d',
        userSegment: 'returning',
        skillCategory: 'therapeutic',
      })
      expect(body.range.endDate).toMatch(/^\d{4}-\d{2}-\d{2}$/)
      expect(body.range.startDate <= body.range.endDate).toBe(true)

      expect(body.cohort).toMatchObject({
        sessionCount: 3,
        retryCount: 1,
        completedSessionCount: 2,
        messageCount: 12,
        traineeMessageCount: 5,
        clientMessageCount: 7,
        feedbackCount: 3,
        systemFeedbackCount: 2,
        facultyFeedbackCount: 1,
      })
      expect(body.cohort.daily).toHaveLength(2)
      expect(body.cohort.daily[0]).toMatchObject({
        cohortDay: '2026-12-29',
        sessionCount: 1,
      })
      expect(body.series).toEqual({
        labels: ['2026-12-29', '2026-12-30'],
        sessions: [1, 2],
        retries: [0, 1],
        completedSessions: [1, 1],
        messages: [4, 8],
        traineeMessages: [2, 3],
        clientMessages: [2, 5],
        feedback: [1, 2],
        systemFeedback: [1, 1],
        facultyFeedback: [0, 1],
      })

      expect(body.bias).toEqual({
        totalAnalyses: 4,
        avgBiasScore: 0.42,
        maxBiasScore: 0.8,
        activeAlerts: 2,
        alertLevels: {
          low: 1,
          medium: 1,
          high: 1,
          critical: 1,
        },
      })
      expect(body.summary).toEqual({
        totalSessions: 3,
        completedSessions: 2,
        completionRate: 66.7,
        totalMessages: 12,
        totalFeedback: 3,
        totalRetries: 1,
        averageBiasScore: 0.42,
        activeBiasAlerts: 2,
      })
      expect(body.sessionMetrics).toEqual([
        { date: '2026-12-29', sessions: 1 },
        { date: '2026-12-30', sessions: 2 },
      ])
      expect(body.skillProgress).toEqual([])
      expect(body.summaryStats).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ label: 'Total Sessions', value: 3 }),
          expect.objectContaining({
            label: 'Completion Rate (%)',
            value: 66.7,
          }),
          expect.objectContaining({ label: 'Total Messages', value: 12 }),
          expect.objectContaining({ label: 'Total Feedback', value: 3 }),
          expect.objectContaining({ label: 'Active Bias Alerts', value: 2 }),
        ]),
      )

      expect(mocks.query).toHaveBeenCalledTimes(3)
      for (const [sql, params] of mocks.query.mock.calls as Array<
        [string, unknown[]]
      >) {
        expect(params[0]).toBe(WORKSPACE_ID)
        if (sql === DASHBOARD_COHORT_FACTS_SQL) {
          expect(sql).toContain('training_cohort_session_facts')
          expect(params.slice(1)).toEqual([
            body.range.startDate,
            body.range.endDate,
          ])
        } else if (sql === DASHBOARD_COHORT_DAILY_SQL) {
          expect(sql).toContain('training_cohort_daily')
          expect(params.slice(1)).toEqual([
            body.range.startDate,
            body.range.endDate,
          ])
        } else if (sql === DASHBOARD_BIAS_AGGREGATES_SQL) {
          expect(sql).toContain('bias_analyses')
          expect(sql).toContain('u.workspace_id = $1')
          expect(params).toEqual([WORKSPACE_ID])
        } else {
          throw new Error(`Unexpected SQL: ${sql}`)
        }
      }

      expect(mocks.resolveAuditActor).toHaveBeenCalledWith(session, {
        propagateDatabaseErrors: true,
      })
      expect(mocks.writeAuditEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'ANALYTICS_DASHBOARD_READ',
          userId: USER_ID,
          workspaceId: WORKSPACE_ID,
          status: 'success',
        }),
      )
    },
  )

  it('returns zero series for an empty workspace scoped to the caller workspace', async () => {
    mocks.getSession.mockResolvedValue(session)
    mockAnalyticsDatabase({
      workspaceId: OTHER_WORKSPACE_ID,
      facts: emptyFactsRow,
      daily: [],
      bias: emptyBiasRow,
    })

    const response = await invoke(
      'GET',
      '/api/analytics/dashboard?timeRange=7d',
    )

    expect(response.status).toBe(200)
    const body = (await response.json()) as DashboardAnalyticsResponse

    expect(body.workspaceId).toBe(OTHER_WORKSPACE_ID)
    expect(body.cohort.sessionCount).toBe(0)
    expect(body.cohort.daily).toEqual([])
    expect(body.series).toEqual({
      labels: [],
      sessions: [],
      retries: [],
      completedSessions: [],
      messages: [],
      traineeMessages: [],
      clientMessages: [],
      feedback: [],
      systemFeedback: [],
      facultyFeedback: [],
    })
    expect(body.bias).toEqual({
      totalAnalyses: 0,
      avgBiasScore: 0,
      maxBiasScore: 0,
      activeAlerts: 0,
      alertLevels: { low: 0, medium: 0, high: 0, critical: 0 },
    })
    expect(body.sessionMetrics).toEqual([])
    expect(body.skillProgress).toEqual([])
    expect(body.summary.totalSessions).toBe(0)
    expect(body.summary.completionRate).toBe(0)

    for (const [, params] of mocks.query.mock.calls as Array<
      [string, unknown[]]
    >) {
      expect(params[0]).toBe(OTHER_WORKSPACE_ID)
    }
  })

  it('maps a database outage to 503 with Retry-After and private no-store', async () => {
    mocks.getSession.mockResolvedValue(session)
    mocks.resolveAuditActor.mockRejectedValue({ code: 'DB_UNAVAILABLE' })

    const actorOutage = await invoke('GET', '/api/analytics/dashboard')
    expect(actorOutage.status).toBe(503)
    expect(actorOutage.headers.get('Retry-After')).toBe('1')
    expect(actorOutage.headers.get('Cache-Control')).toBe('private, no-store')

    mocks.resolveAuditActor.mockResolvedValue({
      userId: USER_ID,
      workspaceId: WORKSPACE_ID,
    })
    mocks.query.mockRejectedValue({ code: 'DB_UNAVAILABLE' })

    const queryOutage = await invoke('POST', '/api/analytics/dashboard', {
      timeRange: '7d',
    })
    expect(queryOutage.status).toBe(503)
    expect(queryOutage.headers.get('Retry-After')).toBe('1')
    expect(queryOutage.headers.get('Cache-Control')).toBe('private, no-store')
    await expect(queryOutage.json()).resolves.toMatchObject({
      error: 'Analytics temporarily unavailable',
    })
    expect(mocks.writeAuditEvent).not.toHaveBeenCalled()
  })

  it('contains no randomized or gated analytics logic in source', () => {
    const repoRoot = process.cwd()
    const routeSource = readFileSync(
      path.join(repoRoot, 'apps/web/src/pages/api/analytics/dashboard.ts'),
      'utf8',
    )
    const querySource = readFileSync(
      path.join(
        repoRoot,
        'apps/web/src/lib/services/analytics/analytics-query.ts',
      ),
      'utf8',
    )
    expect(routeSource).not.toMatch(/Math\.random/)
    expect(routeSource).not.toMatch(/AnalyticsService/)
    expect(routeSource).not.toMatch(/goneSurfaceResponse/)
    expect(routeSource).not.toMatch(/ANALYTICS_DASHBOARD_API_GONE/)
    expect(querySource).not.toMatch(/Math\.random/)
    expect(querySource).not.toMatch(/12,\s*19,\s*15,\s*22,\s*24,\s*28/)
    expect(querySource).not.toMatch(/SAMPLE DATA/)
  })
})
