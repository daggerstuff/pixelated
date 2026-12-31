import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  getUserRoles: vi.fn((session: unknown) => {
    const user = (session as { user?: { role?: string; roles?: string[] } })
      ?.user
    if (!user) return []
    return user.roles && user.roles.length > 0
      ? user.roles
      : [user.role ?? 'guest']
  }),
  getCurrentUser: vi.fn(),
  query: vi.fn(),
  initializeDatabase: vi.fn(),
  resolveInternalUserId: vi.fn(),
  generateDocumentation: vi.fn(),
}))

vi.mock('@/lib/auth/session', () => ({
  getSession: mocks.getSession,
  getUserRoles: mocks.getUserRoles,
}))
vi.mock('@/lib/auth/internal-identity', () => ({
  resolveInternalUserId: mocks.resolveInternalUserId,
}))
vi.mock('@/lib/auth', () => ({
  getCurrentUser: mocks.getCurrentUser,
}))
vi.mock('@/lib/db', () => ({
  query: mocks.query,
  initializeDatabase: mocks.initializeDatabase,
  isDatabaseUnavailableError: (error: unknown) =>
    (error as { code?: string } | null)?.code === 'DB_UNAVAILABLE',
}))
vi.mock('@/lib/logging/build-safe-logger', () => ({
  createBuildSafeLogger: () => ({
    error: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
  }),
}))
vi.mock('@/lib/ai/AIService', () => ({
  createLLMService: () => ({
    generateCompletion: vi.fn(),
  }),
}))
vi.mock('@/lib/db/ai/repository', () => ({
  AIRepository: class {},
}))
vi.mock('@/lib/documentation/DocumentationSystem', () => ({
  DocumentationSystem: class {
    generateDocumentation = mocks.generateDocumentation
  },
}))

import {
  CHART_COHORT_DAILY_SQL,
  DASHBOARD_BIAS_AGGREGATES_SQL,
  DASHBOARD_COHORT_DAILY_SQL,
  DASHBOARD_COHORT_FACTS_SQL,
} from '@/lib/services/analytics/analytics-query'

import * as batchRoute from '../ai/embeddings/batch'
import * as embedRoute from '../ai/embeddings/embed'
import * as searchRoute from '../ai/embeddings/search'
import * as pixelStats from '../ai/pixel/stats'
import * as analyticsDashboard from '../analytics/dashboard'
import * as demoAnalytics from '../analytics/demo-tracking'
import * as biasExport from '../bias-detection/export'
import * as analyticsCharts from '../components/analytics/charts'
import * as biasSummary from '../dashboard/bias-detection/summary'
import * as demoAnalyze from '../demos/bias-detection/analyze'
import * as documentationGenerate from '../documentation/generate'
import * as psychologyAnalyze from '../psychology/analyze'

type Handler = (context: unknown) => Response | Promise<Response>

const apiDir = dirname(dirname(fileURLToPath(import.meta.url)))
const USER_ID = '6cf52d73-8188-487f-a1c6-4ebc014328c0'
const WORKSPACE_ID = '00000000-0000-0000-0000-000000000001'

const sessionFor = (role: string, roles: string[] = [role]) => ({
  user: { id: `auth0|fixture-${role}`, role, roles },
  workspaceId: WORKSPACE_ID,
  expires: new Date(Date.now() + 60_000).toISOString(),
})

const adminSession = sessionFor('admin')
const therapistSession = sessionFor('therapist')

async function invoke(
  module: Record<string, unknown>,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  const handler = module[method] as Handler | undefined
  expect(handler).toBeTypeOf('function')
  const url = new URL(`http://localhost${path}`)
  const requestHeaders: Record<string, string> = { ...headers }
  const init: RequestInit = {
    method,
    headers: requestHeaders,
  }
  if (body !== undefined) {
    init.body = JSON.stringify(body)
    requestHeaders['Content-Type'] = 'application/json'
  }
  return (handler as Handler)({
    request: new Request(url.toString(), init),
    url,
  })
}

function mockWorkspaceLookup(workspaceId: string = WORKSPACE_ID) {
  mocks.query.mockImplementation(async (sql: string) => {
    if (sql.includes('SELECT workspace_id FROM users')) {
      return { rows: [{ workspace_id: workspaceId }], rowCount: 1 }
    }
    throw new Error(`Unexpected query: ${sql}`)
  })
}

function readRouteSource(relativePath: string): string {
  return readFileSync(join(apiDir, relativePath), 'utf8')
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.getSession.mockResolvedValue(null)
  mocks.getCurrentUser.mockResolvedValue(null)
  mocks.resolveInternalUserId.mockResolvedValue(USER_ID)
  mocks.generateDocumentation.mockResolvedValue({ notes: 'generated' })
  mockWorkspaceLookup()
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('analytics/dashboard auth + real aggregates', () => {
  const factsRow = {
    session_count: 2,
    retry_count: 1,
    completed_session_count: 1,
    message_count: '6',
    trainee_message_count: '2',
    client_message_count: '4',
    feedback_count: '2',
    system_feedback_count: '1',
    faculty_feedback_count: '1',
  }
  const dailyRows = [
    {
      cohort_day: '2026-12-29',
      session_count: '2',
      retry_count: '1',
      completed_session_count: '1',
      message_count: '6',
      trainee_message_count: '2',
      client_message_count: '4',
      feedback_count: '2',
      system_feedback_count: '1',
      faculty_feedback_count: '1',
    },
  ]
  const biasRow = {
    total_analyses: 2,
    avg_bias_score: 0.55,
    max_bias_score: 0.55,
    low_count: 0,
    medium_count: 1,
    high_count: 1,
    critical_count: 0,
    active_alerts: 1,
  }

  function mockDashboardQueries(options: { failQuery?: unknown } = {}) {
    mocks.query.mockImplementation(async (sql: string) => {
      if (options.failQuery) throw options.failQuery
      if (sql.includes('SELECT workspace_id FROM users')) {
        return { rows: [{ workspace_id: WORKSPACE_ID }], rowCount: 1 }
      }
      if (sql === DASHBOARD_COHORT_FACTS_SQL) {
        return { rows: [factsRow], rowCount: 1 }
      }
      if (sql === DASHBOARD_COHORT_DAILY_SQL) {
        return { rows: dailyRows, rowCount: dailyRows.length }
      }
      if (sql === DASHBOARD_BIAS_AGGREGATES_SQL) {
        return { rows: [biasRow], rowCount: 1 }
      }
      if (sql.includes('INSERT INTO audit_logs')) {
        return { rows: [], rowCount: 1 }
      }
      throw new Error(`Unexpected query: ${sql}`)
    })
  }

  it('returns 401 without a session for POST and GET', async () => {
    const post = await invoke(
      analyticsDashboard,
      'POST',
      '/api/analytics/dashboard',
      {},
    )
    expect(post.status).toBe(401)

    const get = await invoke(
      analyticsDashboard,
      'GET',
      '/api/analytics/dashboard',
    )
    expect(get.status).toBe(401)
    expect(get.headers.get('Cache-Control')).toBe('private, no-store')
    expect(mocks.query).not.toHaveBeenCalled()
  })

  it('returns workspace-scoped cohort and bias aggregates for GET and POST', async () => {
    mocks.getSession.mockResolvedValue(therapistSession)
    mockDashboardQueries()

    for (const method of ['POST', 'GET']) {
      const response = await invoke(
        analyticsDashboard,
        method,
        '/api/analytics/dashboard?timeRange=30d',
        method === 'POST' ? { timeRange: '30d' } : undefined,
      )
      expect(response.status).toBe(200)
      expect(response.headers.get('Cache-Control')).toBe('private, no-store')
      const body = (await response.json()) as {
        workspaceId: string
        cohort: { sessionCount: number; daily: unknown[] }
        series: { labels: string[]; sessions: number[] }
        bias: { totalAnalyses: number; activeAlerts: number }
      }
      expect(body.workspaceId).toBe(WORKSPACE_ID)
      expect(body.cohort.sessionCount).toBe(2)
      expect(body.cohort.daily).toHaveLength(1)
      expect(body.series).toEqual(
        expect.objectContaining({
          labels: ['2026-12-29'],
          sessions: [2],
        }),
      )
      expect(body.bias).toMatchObject({
        totalAnalyses: 2,
        activeAlerts: 1,
      })
    }

    const sqls = mocks.query.mock.calls.map(([sql]) => String(sql))
    expect(sqls).toContain(DASHBOARD_COHORT_FACTS_SQL)
    expect(sqls).toContain(DASHBOARD_COHORT_DAILY_SQL)
    expect(sqls).toContain(DASHBOARD_BIAS_AGGREGATES_SQL)
    expect(
      sqls.some(
        (sql) =>
          sql.includes('bias_analyses') && sql.includes('u.workspace_id = $1'),
      ),
    ).toBe(true)
  })

  it('returns 400 for invalid params and 503 with Retry-After on database outage', async () => {
    mocks.getSession.mockResolvedValue(therapistSession)
    mockDashboardQueries()

    const invalid = await invoke(
      analyticsDashboard,
      'GET',
      '/api/analytics/dashboard?timeRange=2d',
    )
    expect(invalid.status).toBe(400)
    expect(invalid.headers.get('Cache-Control')).toBe('private, no-store')

    mockDashboardQueries({ failQuery: { code: 'DB_UNAVAILABLE' } })
    const outage = await invoke(
      analyticsDashboard,
      'GET',
      '/api/analytics/dashboard',
    )
    expect(outage.status).toBe(503)
    expect(outage.headers.get('Retry-After')).toBe('1')
    expect(outage.headers.get('Cache-Control')).toBe('private, no-store')
  })

  it('has no randomized or gated analytics logic left in source', () => {
    const source = readRouteSource('analytics/dashboard.ts')
    expect(source).not.toMatch(/Math\.random/)
    expect(source).not.toMatch(/AnalyticsService/)
    expect(source).not.toMatch(/goneSurfaceResponse/)
    expect(source).not.toMatch(/ANALYTICS_DASHBOARD_API_GONE/)
  })
})

describe('analytics/demo-tracking auth + label', () => {
  it('returns 401 without a session for POST and GET', async () => {
    const post = await invoke(
      demoAnalytics,
      'POST',
      '/api/analytics/demo-tracking',
      { event: 'demo_interaction', session_id: 's1', ab_variant: 'a' },
    )
    expect(post.status).toBe(401)

    const get = await invoke(
      demoAnalytics,
      'GET',
      '/api/analytics/demo-tracking',
    )
    expect(get.status).toBe(401)
  })

  it('labels session-local demo events on POST', async () => {
    mocks.getSession.mockResolvedValue(therapistSession)

    const response = await invoke(
      demoAnalytics,
      'POST',
      '/api/analytics/demo-tracking',
      {
        event: 'demo_interaction',
        session_id: 's1',
        ab_variant: 'a',
        page: 'demo',
        url: '/demo',
        referrer: '',
        user_agent: 'test',
        timestamp: Date.now(),
      },
    )

    expect(response.status).toBe(200)
    const body = (await response.json()) as Record<string, unknown>
    expect(body['success']).toBe(true)
    expect(body['simulated']).toBe(true)
    expect(body['session_local']).toBe(true)
  })

  it('requires admin auth for GET and labels returned events', async () => {
    mocks.getSession.mockResolvedValue(therapistSession)
    const forbidden = await invoke(
      demoAnalytics,
      'GET',
      '/api/analytics/demo-tracking',
    )
    expect(forbidden.status).toBe(403)

    mocks.getSession.mockResolvedValue(adminSession)
    const response = await invoke(
      demoAnalytics,
      'GET',
      '/api/analytics/demo-tracking',
    )
    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      simulated?: boolean
      session_local?: boolean
      events?: Array<Record<string, unknown>>
    }
    expect(body.simulated).toBe(true)
    expect(body.session_local).toBe(true)
    for (const event of body.events ?? []) {
      expect(event['simulated']).toBe(true)
      expect(event['session_local']).toBe(true)
    }
  })
})

describe('components/analytics/charts auth + real chart data', () => {
  const dailyRows = [
    {
      cohort_day: '2026-12-29',
      session_count: '2',
      retry_count: '1',
      completed_session_count: '1',
      message_count: '6',
      trainee_message_count: '2',
      client_message_count: '4',
      feedback_count: '2',
      system_feedback_count: '1',
      faculty_feedback_count: '1',
    },
  ]

  function mockChartQueries(options: { failQuery?: unknown } = {}) {
    mocks.query.mockImplementation(async (sql: string) => {
      if (options.failQuery) throw options.failQuery
      if (sql.includes('SELECT workspace_id FROM users')) {
        return { rows: [{ workspace_id: WORKSPACE_ID }], rowCount: 1 }
      }
      if (sql === CHART_COHORT_DAILY_SQL) {
        return { rows: dailyRows, rowCount: dailyRows.length }
      }
      if (sql.includes('INSERT INTO audit_logs')) {
        return { rows: [], rowCount: 1 }
      }
      throw new Error(`Unexpected query: ${sql}`)
    })
  }

  it('returns 401 without a session', async () => {
    const response = await invoke(
      analyticsCharts,
      'GET',
      '/api/components/analytics/charts',
    )
    expect(response.status).toBe(401)
    expect(response.headers.get('Cache-Control')).toBe('private, no-store')
    expect(mocks.query).not.toHaveBeenCalled()
  })

  it('returns real chart data after auth', async () => {
    mocks.getSession.mockResolvedValue(therapistSession)
    mockChartQueries()

    const response = await invoke(
      analyticsCharts,
      'GET',
      '/api/components/analytics/charts?category=sessions&type=line',
    )
    expect(response.status).toBe(200)
    expect(response.headers.get('Cache-Control')).toBe('private, no-store')
    const body = (await response.json()) as {
      data: {
        labels: string[]
        datasets: Array<{ label: string; data: number[] }>
      }
      metadata: { source: string; totalDataPoints: number }
    }
    expect(body.data).toEqual({
      labels: ['2026-12-29'],
      datasets: [
        { label: 'Sessions', data: [2] },
        { label: 'Retries', data: [1] },
        { label: 'Completed Sessions', data: [1] },
      ],
    })
    expect(body.metadata.source).toBe('training_cohort_daily')
    expect(body.metadata.totalDataPoints).toBe(1)
  })

  it('returns 400 for invalid params and 503 on database outage', async () => {
    mocks.getSession.mockResolvedValue(therapistSession)
    mockChartQueries()

    const invalid = await invoke(
      analyticsCharts,
      'GET',
      '/api/components/analytics/charts?category=unknown',
    )
    expect(invalid.status).toBe(400)

    mockChartQueries({ failQuery: { code: 'DB_UNAVAILABLE' } })
    const outage = await invoke(
      analyticsCharts,
      'GET',
      '/api/components/analytics/charts',
    )
    expect(outage.status).toBe(503)
    expect(outage.headers.get('Retry-After')).toBe('1')
  })

  it('has no randomized or gated chart logic left in source', () => {
    const source = readRouteSource('components/analytics/charts.ts')
    expect(source).not.toMatch(/Math\.random/)
    expect(source).not.toMatch(/generateProgressChartData/)
    expect(source).not.toMatch(/goneSurfaceResponse/)
    expect(source).not.toMatch(/COMPONENTS_ANALYTICS_CHARTS_API_GONE/)
  })
})

describe('dashboard/bias-detection/summary auth + real SQL', () => {
  const summaryRows = {
    metrics: {
      total_sessions: 2,
      avg_bias_score: 0.42,
      active_alerts: 1,
    },
    recent: [
      {
        session_id: '11111111-1111-4111-8111-111111111111',
        bias_score: 0.55,
        alert_level: 'high',
        created_at: '2026-12-29T10:00:00.000Z',
        session_type: 'anxiety-treatment',
      },
    ],
    alerts: [
      {
        id: '22222222-2222-4222-8222-222222222222',
        alert_level: 'high',
        created_at: '2026-12-29T10:00:00.000Z',
      },
    ],
    window_hours: 36,
  }

  function mockSummaryQueries() {
    mocks.query.mockImplementation(async (sql: string) => {
      if (sql.includes('SELECT workspace_id FROM users')) {
        return { rows: [{ workspace_id: WORKSPACE_ID }], rowCount: 1 }
      }
      if (sql.includes('MIN(ba.created_at)')) {
        return {
          rows: [{ window_hours: summaryRows.window_hours }],
          rowCount: 1,
        }
      }
      if (sql.includes('AVG(ba.overall_bias_score)')) {
        return { rows: [summaryRows.metrics], rowCount: 1 }
      }
      if (sql.includes("alert_level IN ('high', 'critical')")) {
        return { rows: summaryRows.alerts, rowCount: summaryRows.alerts.length }
      }
      if (sql.includes('ORDER BY ba.created_at DESC')) {
        return { rows: summaryRows.recent, rowCount: summaryRows.recent.length }
      }
      throw new Error(`Unexpected query: ${sql}`)
    })
  }

  it('returns 401 without a session and never queries the database', async () => {
    const response = await invoke(
      biasSummary,
      'GET',
      '/api/dashboard/bias-detection/summary',
    )
    expect(response.status).toBe(401)
    expect(mocks.query).not.toHaveBeenCalled()
  })

  it('returns real bias_analyses aggregates without hardcoded uptime', async () => {
    mocks.getSession.mockResolvedValue(adminSession)
    mockSummaryQueries()

    const response = await invoke(
      biasSummary,
      'GET',
      '/api/dashboard/bias-detection/summary',
    )

    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      metrics: Record<string, unknown>
      recentAnalyses: Array<Record<string, unknown>>
      activeAlerts: Array<Record<string, unknown>>
    }
    expect(body.metrics['total-sessions']).toBe(2)
    expect(body.metrics['active-alerts']).toBe(1)
    expect(body.metrics).not.toHaveProperty('system-uptime')
    expect(JSON.stringify(body)).not.toMatch(/99\.7|98\.5/)
    expect(body.recentAnalyses[0]?.['sessionId']).toBe(
      '11111111-1111-4111-8111-111111111111',
    )
    expect(body.activeAlerts[0]?.['id']).toBe(
      '22222222-2222-4222-8222-222222222222',
    )
    const sqls = mocks.query.mock.calls.map(([sql]) => String(sql))
    expect(sqls.some((sql) => sql.includes('u.workspace_id = $1'))).toBe(true)
    expect(sqls.some((sql) => sql.includes('metadata'))).toBe(false)
  })

  it('has no hardcoded uptime literals left in source', () => {
    const source = readRouteSource('dashboard/bias-detection/summary.ts')
    expect(source).not.toMatch(/99\.7|98\.5/)
  })
})

describe('ai/pixel/stats auth + honest unavailable state', () => {
  it('returns 401 without a session for GET and POST without calling upstream', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const get = await invoke(pixelStats, 'GET', '/api/ai/pixel/stats')
    expect(get.status).toBe(401)
    const post = await invoke(pixelStats, 'POST', '/api/ai/pixel/stats')
    expect(post.status).toBe(401)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('returns 503 available:false instead of hardcoded metrics when the backend fails', async () => {
    mocks.getSession.mockResolvedValue(therapistSession)
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response('down', { status: 503 })),
    )

    const response = await invoke(pixelStats, 'GET', '/api/ai/pixel/stats')
    expect(response.status).toBe(503)
    const body = (await response.json()) as Record<string, unknown>
    expect(body['available']).toBe(false)
    expect(body).not.toHaveProperty('Coordinator')
    expect(JSON.stringify(body)).not.toMatch(/145\.2|412\.5|85\.1|12\.4/)

    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ECONNREFUSED')))
    const rejected = await invoke(pixelStats, 'GET', '/api/ai/pixel/stats')
    expect(rejected.status).toBe(503)
    await expect(rejected.json()).resolves.toMatchObject({ available: false })
  })

  it('passes through real backend stats and reset success', async () => {
    mocks.getSession.mockResolvedValue(therapistSession)
    const backendStats = { Coordinator: { average_latency_ms: 12 } }
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          new Response(JSON.stringify(backendStats), { status: 200 }),
        )
        .mockResolvedValueOnce(new Response('{}', { status: 200 })),
    )

    const get = await invoke(pixelStats, 'GET', '/api/ai/pixel/stats')
    expect(get.status).toBe(200)
    await expect(get.json()).resolves.toEqual(backendStats)

    const post = await invoke(pixelStats, 'POST', '/api/ai/pixel/stats')
    expect(post.status).toBe(200)
    await expect(post.json()).resolves.toEqual({ success: true })
  })

  it('returns 503 on reset when the backend is unavailable', async () => {
    mocks.getSession.mockResolvedValue(therapistSession)
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response('down', { status: 500 })),
    )

    const response = await invoke(pixelStats, 'POST', '/api/ai/pixel/stats')
    expect(response.status).toBe(503)
    await expect(response.json()).resolves.toMatchObject({ available: false })
  })

  it('has no hardcoded agent metrics in source', () => {
    const source = readRouteSource('ai/pixel/stats.ts')
    expect(source).not.toMatch(/145\.2|412\.5|85\.1|12\.4|1250|840|2100|4500/)
  })
})

describe('ai/embeddings routes return 503 when the agent is down', () => {
  const routes = [
    {
      name: 'embed',
      module: embedRoute as unknown as Record<string, unknown>,
      path: '/api/ai/embeddings/embed',
      body: { text: 'hello world' },
      fakeFields: ['embedding'],
    },
    {
      name: 'batch',
      module: batchRoute as unknown as Record<string, unknown>,
      path: '/api/ai/embeddings/batch',
      body: { texts: ['hello', 'world'] },
      fakeFields: ['embeddings'],
    },
    {
      name: 'search',
      module: searchRoute as unknown as Record<string, unknown>,
      path: '/api/ai/embeddings/search',
      body: { query: 'depression treatment' },
      fakeFields: ['matches'],
    },
  ]

  it.each(routes)('$name returns 401 without a session', async (route) => {
    const response = await invoke(route.module, 'POST', route.path, route.body)
    expect(response.status).toBe(401)
  })

  it.each(routes)(
    '$name returns 503 with no fake vectors when the agent is down',
    async (route) => {
      mocks.getSession.mockResolvedValue(therapistSession)
      vi.stubGlobal(
        'fetch',
        vi.fn().mockRejectedValue(new Error('ECONNREFUSED')),
      )

      const response = await invoke(
        route.module,
        'POST',
        route.path,
        route.body,
      )
      expect(response.status).toBe(503)
      const body = (await response.json()) as Record<string, unknown>
      expect(body['available']).toBe(false)
      for (const field of route.fakeFields) {
        expect(body).not.toHaveProperty(field)
      }
      expect(JSON.stringify(body)).not.toMatch(/mock/i)
      expect(response.headers.get('X-Model-Used')).not.toBe('mock')
      expect(response.headers.get('X-Mock-Results')).toBeNull()
    },
  )

  it.each([
    'ai/embeddings/embed.ts',
    'ai/embeddings/batch.ts',
    'ai/embeddings/search.ts',
  ])('%s has no mock vector or mockKnowledge generator', (file) => {
    const source = readRouteSource(file)
    expect(source).not.toMatch(/generateMock|mockKnowledge|mock-embedding-v1/)
  })
})

describe('psychology/analyze auth + deterministic progress', () => {
  const analyzeBody = {
    content:
      'Client reports feeling better and hopeful about progress in session.',
    analysisType: 'progress',
    clientContext: {
      history: {
        therapeuticGoals: ['Reduce anxiety', 'Improve sleep'],
      },
    },
  }

  it('returns 401 without a session', async () => {
    const response = await invoke(
      psychologyAnalyze,
      'POST',
      '/api/psychology/analyze',
      analyzeBody,
    )
    expect(response.status).toBe(401)
  })

  it('returns deterministic progress metrics with no randomized goalProgress', async () => {
    mocks.getSession.mockResolvedValue(therapistSession)

    const first = await invoke(
      psychologyAnalyze,
      'POST',
      '/api/psychology/analyze',
      analyzeBody,
    )
    expect(first.status).toBe(200)
    const firstBody = (await first.json()) as {
      analysis?: { progressMetrics?: Record<string, unknown> }
    }
    const metrics = firstBody.analysis?.progressMetrics ?? {}
    expect(metrics).not.toHaveProperty('goalProgress')

    const second = await invoke(
      psychologyAnalyze,
      'POST',
      '/api/psychology/analyze',
      analyzeBody,
    )
    const secondBody = (await second.json()) as {
      analysis?: { progressMetrics?: Record<string, unknown> }
    }
    expect(secondBody.analysis?.progressMetrics).toEqual(metrics)
  })

  it('has no Math.random in source', () => {
    const source = readRouteSource('psychology/analyze.ts')
    expect(source).not.toMatch(/Math\.random/)
    expect(source).not.toMatch(/Simulated progress/)
  })
})

describe('bias-detection/export real rows with no fabricated demographics', () => {
  const exportRows = [
    {
      id: '33333333-3333-4333-8333-333333333333',
      session_id: '11111111-1111-4111-8111-111111111111',
      overall_bias_score: '0.55',
      alert_level: 'high',
      created_at: '2026-12-29T10:00:00.000Z',
      scenario: 'anxiety-treatment',
    },
  ]

  function mockExportQueries(rows: typeof exportRows = exportRows) {
    mocks.query.mockImplementation(async (sql: string) => {
      if (sql.includes('SELECT workspace_id FROM users')) {
        return { rows: [{ workspace_id: WORKSPACE_ID }], rowCount: 1 }
      }
      if (sql.includes('FROM bias_analyses ba')) {
        return { rows, rowCount: rows.length }
      }
      throw new Error(`Unexpected query: ${sql}`)
    })
  }

  it('returns 401 without a session', async () => {
    const response = await invoke(
      biasExport,
      'GET',
      '/api/bias-detection/export',
    )
    expect(response.status).toBe(401)
    expect(mocks.query).not.toHaveBeenCalled()
  })

  it('exports real bias_analyses rows without participant demographics', async () => {
    mocks.getSession.mockResolvedValue(adminSession)
    mockExportQueries()

    const response = await invoke(
      biasExport,
      'GET',
      '/api/bias-detection/export?format=json&timeRange=7d',
    )

    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      success: boolean
      data: {
        exportMetadata: { recordCount: number; timeRange: string }
        sessions: Array<Record<string, unknown>>
        summary: Record<string, unknown>
      }
    }
    expect(body.success).toBe(true)
    expect(body.data.exportMetadata.recordCount).toBe(1)
    expect(body.data.exportMetadata.timeRange).toBe('7d')
    expect(body.data.sessions).toHaveLength(1)
    expect(body.data.sessions[0]?.['sessionId']).toBe(
      '11111111-1111-4111-8111-111111111111',
    )
    expect(body.data.sessions[0]).not.toHaveProperty('participantDemographics')
    expect(JSON.stringify(body)).not.toMatch(
      /participantDemographics|gender|ethnicity/i,
    )
    expect(body.data.summary['totalSessions']).toBe(1)
    expect(body.data.summary['totalAlerts']).toBe(1)
  })

  it('returns an honest empty export when no rows exist', async () => {
    mocks.getSession.mockResolvedValue(adminSession)
    mockExportQueries([])

    const response = await invoke(
      biasExport,
      'GET',
      '/api/bias-detection/export?format=json',
    )
    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      data: {
        exportMetadata: { recordCount: number }
        sessions: unknown[]
        alerts: unknown[]
        summary: { totalSessions: number; totalAlerts: number }
      }
    }
    expect(body.data.exportMetadata.recordCount).toBe(0)
    expect(body.data.sessions).toEqual([])
    expect(body.data.alerts).toEqual([])
    expect(body.data.summary.totalSessions).toBe(0)
    expect(body.data.summary.totalAlerts).toBe(0)
  })

  it('CSV export has no fabricated demographic columns', async () => {
    mocks.getSession.mockResolvedValue(adminSession)
    mockExportQueries()

    const response = await invoke(
      biasExport,
      'GET',
      '/api/bias-detection/export?format=csv',
    )
    expect(response.status).toBe(200)
    const csv = await response.text()
    expect(csv).toContain('sessionId,timestamp,biasScore,alertLevel,scenario')
    expect(csv).not.toMatch(/gender|age|ethnicity|participantDemographics/i)
  })

  it('returns 503 when the database is unavailable', async () => {
    mocks.getSession.mockResolvedValue(adminSession)
    mocks.query.mockRejectedValue({ code: 'DB_UNAVAILABLE' })

    const response = await invoke(
      biasExport,
      'GET',
      '/api/bias-detection/export',
    )
    expect(response.status).toBe(503)
    expect(response.headers.get('retry-after')).toBeTruthy()
  })

  it('has no fabricated demographics in source', () => {
    const source = readRouteSource('bias-detection/export.ts')
    expect(source).not.toMatch(
      /participantDemographics|session-123|recordCount: 150/,
    )
    expect(source).not.toMatch(/ethnicity|hispanic/)
  })
})

describe('documentation/generate fails cleanly without LLM_API_KEY', () => {
  it('returns 401 without a session', async () => {
    const response = await invoke(
      documentationGenerate,
      'POST',
      '/api/documentation/generate',
      { section: 'session-1' },
    )
    expect(response.status).toBe(401)
  })

  it('returns 403 for non-admin callers', async () => {
    mocks.getCurrentUser.mockResolvedValue({ id: 'user-1', role: 'therapist' })
    const response = await invoke(
      documentationGenerate,
      'POST',
      '/api/documentation/generate',
      { section: 'session-1' },
    )
    expect(response.status).toBe(403)
  })

  it('returns 503 with a stable code when LLM_API_KEY is missing', async () => {
    mocks.getCurrentUser.mockResolvedValue({ id: 'user-1', role: 'admin' })
    vi.stubEnv('LLM_API_KEY', '')

    const response = await invoke(
      documentationGenerate,
      'POST',
      '/api/documentation/generate',
      { section: 'session-1' },
    )
    expect(response.status).toBe(503)
    const body = (await response.json()) as Record<string, unknown>
    expect(body['code']).toBe('LLM_NOT_CONFIGURED')
    expect(mocks.generateDocumentation).not.toHaveBeenCalled()
  })

  it('generates documentation when the key is configured', async () => {
    mocks.getCurrentUser.mockResolvedValue({ id: 'user-1', role: 'admin' })
    vi.stubEnv('LLM_API_KEY', 'test-key')

    const response = await invoke(
      documentationGenerate,
      'POST',
      '/api/documentation/generate',
      { section: 'session-1' },
    )
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ notes: 'generated' })
  })

  it('has no dummy-key fallback in source', () => {
    const source = readRouteSource('documentation/generate.ts')
    expect(source).not.toMatch(/dummy-key/)
  })
})

describe('demo bias endpoint uses the real bias service with no simulated data', () => {
  const analyzeBody = {
    content: 'Therapist response about a client session for real analysis.',
    demographics: {
      age: '26-35',
      gender: 'female',
      ethnicity: 'white',
      primaryLanguage: 'en',
    },
    sessionId: 'demo-session-1',
    scenario: 'anxiety-treatment',
    therapistId: 'demo-therapist',
  }

  const servicePayload = {
    overall_bias_score: 0.42,
    alert_level: 'warning',
    detected_biases: ['gender_bias'],
    recommendations: ['Review phrasing'],
    layer_results: [
      { layer: 'fairness', bias_score: 0.3 },
      { layer: 'model_ensemble', bias_score: 0.4 },
      { layer: 'diagnostic', bias_score: 0.25 },
      { layer: 'linguistic', bias_score: 0.45 },
    ],
  }

  it('GET reports configuration honestly without simulated data', async () => {
    vi.stubEnv('BIAS_DETECTION_SERVICE_URL', '')
    const unconfigured = await invoke(
      demoAnalyze,
      'GET',
      '/api/demos/bias-detection/analyze',
    )
    expect(unconfigured.status).toBe(200)
    const unconfiguredBody = (await unconfigured.json()) as Record<
      string,
      unknown
    >
    expect(unconfiguredBody['configured']).toBe(false)
    expect(unconfiguredBody['status']).toBe('unavailable')
    expect(unconfiguredBody).not.toHaveProperty('simulated')

    vi.stubEnv('BIAS_DETECTION_SERVICE_URL', 'http://127.0.0.1:18738')
    const configured = await invoke(
      demoAnalyze,
      'GET',
      '/api/demos/bias-detection/analyze',
    )
    const configuredBody = (await configured.json()) as Record<string, unknown>
    expect(configuredBody['configured']).toBe(true)
    expect(configuredBody['status']).toBe('configured')
  })

  it('returns 503 BIAS_SERVICE_UNAVAILABLE when the service is unset', async () => {
    vi.stubEnv('BIAS_DETECTION_SERVICE_URL', '')
    const response = await invoke(
      demoAnalyze,
      'POST',
      '/api/demos/bias-detection/analyze',
      analyzeBody,
    )
    expect(response.status).toBe(503)
    expect(response.headers.get('Retry-After')).toBe('1')
    const body = (await response.json()) as Record<string, unknown>
    expect(body['code']).toBe('BIAS_SERVICE_UNAVAILABLE')
    expect(body).not.toHaveProperty('simulated')
    expect(body).not.toHaveProperty('analysis')
  })

  it('returns the real mapped analysis without simulated fields', async () => {
    vi.stubEnv('BIAS_DETECTION_SERVICE_URL', 'http://127.0.0.1:18738')
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify(servicePayload), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
      ),
    )
    const response = await invoke(
      demoAnalyze,
      'POST',
      '/api/demos/bias-detection/analyze',
      analyzeBody,
    )
    expect(response.status).toBe(200)
    const body = (await response.json()) as Record<string, unknown> & {
      analysis: Record<string, unknown>
    }
    expect(body).not.toHaveProperty('simulated')
    expect(JSON.stringify(body)).not.toMatch(/simulated/i)
    expect(body.analysis['overallBiasScore']).toBe(0.42)
    expect(body.analysis['sessionId']).toBe('demo-session-1')
  })

  it('removes the demo websocket endpoint and keeps the route source honest', () => {
    expect(existsSync(join(apiDir, 'demos/bias-detection/websocket.ts'))).toBe(
      false,
    )
    const source = readRouteSource('demos/bias-detection/analyze.ts')
    expect(source).not.toMatch(/Math\.random/)
    expect(source).not.toMatch(/simulated/i)
  })
})
