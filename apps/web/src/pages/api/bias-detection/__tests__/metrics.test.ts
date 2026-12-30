import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  getUserRoles: vi.fn(
    (session: { user?: { role?: string; roles?: string[] } } | null) => {
      if (!session?.user) return []
      return session.user.roles && session.user.roles.length > 0
        ? session.user.roles
        : [session.user.role ?? 'guest']
    },
  ),
  query: vi.fn(),
  resolveInternalUserId: vi.fn(),
  performanceMonitor: {
    getSnapshot: vi.fn(),
    recordRequestTiming: vi.fn(),
  },
}))

vi.mock('@/lib/auth/session', () => ({
  getSession: mocks.getSession,
  getUserRoles: mocks.getUserRoles,
}))
vi.mock('@/lib/auth/internal-identity', () => ({
  resolveInternalUserId: mocks.resolveInternalUserId,
}))
vi.mock('@/lib/db', () => ({
  query: mocks.query,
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
vi.mock('@/lib/ai/bias-detection/performance-monitor', () => ({
  performanceMonitor: mocks.performanceMonitor,
}))

import { GET } from '../metrics'

const USER_ID = '6cf52d73-8188-487f-a1c6-4ebc014328c0'
const WORKSPACE_ID = '00000000-0000-0000-0000-000000000001'
const OTHER_WORKSPACE_ID = '00000000-0000-4000-8000-000000000002'

const sessionFor = (role: string, roles: string[] = [role]) => ({
  user: { id: `auth0|fixture-${role}`, role, roles },
  workspaceId: WORKSPACE_ID,
  expires: new Date(Date.now() + 60_000).toISOString(),
})

const adminSession = sessionFor('admin')
const traineeSession = sessionFor('trainee')

interface BiasAggregateRow {
  total_analyses: number
  avg_bias_score: string | number | null
  max_bias_score: string | number | null
  min_bias_score: string | number | null
  low: number
  medium: number
  high: number
  critical: number
  alerts_triggered: number
  avg_processing_time_ms: string | number | null
  latest_analysis_at: Date | string | null
}

const AGGREGATE_ROW: BiasAggregateRow = {
  total_analyses: 4,
  avg_bias_score: '0.3750',
  max_bias_score: '0.9000',
  min_bias_score: '0.1000',
  low: 1,
  medium: 1,
  high: 1,
  critical: 1,
  alerts_triggered: 2,
  avg_processing_time_ms: '120.5',
  latest_analysis_at: new Date('2026-12-30T12:00:00.000Z'),
}

const latencySnapshot = {
  timestamp: 1_767_000_000_000,
  metrics: [
    { name: 'uptime', value: 123_456, unit: 'ms' },
    { name: 'requests_total', value: 4, unit: 'count' },
    { name: 'errors_total', value: 1, unit: 'count' },
    { name: 'memory_usage', value: 1024, unit: 'bytes' },
    { name: 'p50_latency_ms', value: 10, unit: 'ms' },
    { name: 'p95_latency_ms', value: 20, unit: 'ms' },
    { name: 'p99_latency_ms', value: 30, unit: 'ms' },
    { name: 'consecutive_errors', value: 0, unit: 'count' },
    { name: 'health_status', value: 0, unit: '' },
  ],
  summary: {
    averageResponseTime: 15.5,
    requestCount: 4,
    errorRate: 0.25,
    p50Latency: 10,
    p95Latency: 20,
    p99Latency: 30,
  },
}

function mockBiasDatabase(
  options: {
    rows?: BiasAggregateRow[]
    workspaceId?: string | null
    failWorkspace?: unknown
    failAggregate?: unknown
  } = {},
) {
  const rows = options.rows ?? [AGGREGATE_ROW]
  const workspaceId =
    options.workspaceId === undefined ? WORKSPACE_ID : options.workspaceId
  mocks.query.mockImplementation(async (sql: string) => {
    if (sql.includes('SELECT workspace_id FROM users')) {
      if (options.failWorkspace) throw options.failWorkspace
      return { rows: [{ workspace_id: workspaceId }], rowCount: 1 }
    }
    if (sql.includes('FROM bias_analyses')) {
      if (options.failAggregate) throw options.failAggregate
      return { rows, rowCount: rows.length }
    }
    throw new Error(`Unexpected query: ${sql}`)
  })
}

const invoke = (query = '') =>
  (GET as unknown as (context: { request: Request }) => Promise<Response>)({
    request: new Request(`http://localhost/api/bias-detection/metrics${query}`),
  })

beforeEach(() => {
  vi.clearAllMocks()
  mocks.getSession.mockResolvedValue(adminSession)
  mocks.resolveInternalUserId.mockResolvedValue(USER_ID)
  mocks.performanceMonitor.getSnapshot.mockReturnValue(latencySnapshot)
  mockBiasDatabase()
})

describe('GET /api/bias-detection/metrics', () => {
  it('returns 401 with no-store when unauthenticated and never queries the database', async () => {
    mocks.getSession.mockResolvedValue(null)

    const response = await invoke()

    expect(response.status).toBe(401)
    expect(response.headers.get('cache-control')).toBe('no-store')
    await expect(response.json()).resolves.toEqual({
      error: 'Authentication required',
    })
    expect(mocks.query).not.toHaveBeenCalled()
    expect(mocks.performanceMonitor.getSnapshot).not.toHaveBeenCalled()
  })

  it('returns 403 when the caller workspace cannot be resolved', async () => {
    mockBiasDatabase({ workspaceId: null })

    const response = await invoke()

    expect(response.status).toBe(403)
    expect(response.headers.get('cache-control')).toBe('no-store')
    await expect(response.json()).resolves.toEqual({
      error: 'Workspace not resolved',
    })
    expect(mocks.performanceMonitor.getSnapshot).not.toHaveBeenCalled()
  })

  it('returns real workspace aggregates and labeled per-isolate latency JSON for an authenticated caller', async () => {
    mocks.getSession.mockResolvedValue(traineeSession)

    const response = await invoke()

    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(response.headers.get('content-type')).toBe('application/json')
    const body = (await response.json()) as Record<string, unknown>
    expect(body).toMatchObject({
      format: 'json',
      timeRangeMs: null,
      aggregation: 'summary',
      aggregates: {
        totalAnalyses: 4,
        averageBiasScore: 0.375,
        maxBiasScore: 0.9,
        minBiasScore: 0.1,
        alertsTriggered: 2,
        alertLevels: { low: 1, medium: 1, high: 1, critical: 1 },
        averageProcessingTimeMs: 120.5,
        latestAnalysisAt: '2026-12-30T12:00:00.000Z',
      },
      latency: {
        scope: 'isolate',
        label: 'per-isolate',
        requestCount: 4,
        errorCount: 1,
        errorRate: 0.25,
        averageResponseTimeMs: 15.5,
        p50LatencyMs: 10,
        p95LatencyMs: 20,
        p99LatencyMs: 30,
        uptimeMs: 123_456,
        healthStatus: 'healthy',
      },
      meta: {
        workspaceScoped: true,
        latencyScope: 'isolate',
      },
    })
    expect(typeof body['timestamp']).toBe('string')
    expect(Number.isNaN(Date.parse(String(body['timestamp'])))).toBe(false)

    const aggregateCall = mocks.query.mock.calls.find(([sql]) =>
      String(sql).includes('FROM bias_analyses'),
    )
    expect(aggregateCall).toBeDefined()
    const [sql, params] = aggregateCall as [string, unknown[]]
    expect(sql).toContain('FROM bias_analyses ba')
    expect(sql).toContain('JOIN users u ON u.id = ba.therapist_id')
    expect(sql).toContain('WHERE u.workspace_id = $1')
    expect(params).toEqual([WORKSPACE_ID, null])
    expect(mocks.performanceMonitor.recordRequestTiming).toHaveBeenCalledWith(
      '/api/bias-detection/metrics',
      'GET',
      expect.any(Number),
      200,
    )
    expect(mocks.performanceMonitor.getSnapshot).toHaveBeenCalledWith(
      undefined,
      false,
    )
    expect(
      mocks.query.mock.calls.some(([query]) =>
        String(query).includes('INSERT INTO audit_logs'),
      ),
    ).toBe(false)
  })

  it('returns zeroed aggregates for an empty workspace while still reporting isolate latency', async () => {
    mockBiasDatabase({
      rows: [
        {
          total_analyses: 0,
          avg_bias_score: null,
          max_bias_score: null,
          min_bias_score: null,
          low: 0,
          medium: 0,
          high: 0,
          critical: 0,
          alerts_triggered: 0,
          avg_processing_time_ms: null,
          latest_analysis_at: null,
        },
      ],
    })

    const response = await invoke()

    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      aggregates: Record<string, unknown>
      latency: { scope: string; label: string }
    }
    expect(body.aggregates).toEqual({
      totalAnalyses: 0,
      averageBiasScore: 0,
      maxBiasScore: 0,
      minBiasScore: 0,
      alertsTriggered: 0,
      alertLevels: { low: 0, medium: 0, high: 0, critical: 0 },
      averageProcessingTimeMs: 0,
      latestAnalysisAt: null,
    })
    expect(body.latency.scope).toBe('isolate')
    expect(body.latency.label).toBe('per-isolate')
  })

  it('returns zeroed aggregates when the aggregate query yields no row', async () => {
    mockBiasDatabase({ rows: [] })

    const response = await invoke()

    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      aggregates: { totalAnalyses: number; averageBiasScore: number }
    }
    expect(body.aggregates.totalAnalyses).toBe(0)
    expect(body.aggregates.averageBiasScore).toBe(0)
  })

  it('scopes the aggregate query to the caller workspace, not another workspace', async () => {
    mockBiasDatabase({ workspaceId: OTHER_WORKSPACE_ID })

    const response = await invoke()
    expect(response.status).toBe(200)

    const aggregateCall = mocks.query.mock.calls.find(([sql]) =>
      String(sql).includes('FROM bias_analyses'),
    )
    const params = aggregateCall?.[1] as unknown[] | undefined
    expect(params?.[0]).toBe(OTHER_WORKSPACE_ID)
  })

  it('applies a validated timeRange window to the aggregate query and latency snapshot', async () => {
    const before = Date.now()

    const response = await invoke('?timeRange=60000&aggregation=raw')

    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      timeRangeMs: number
      aggregation: string
    }
    expect(body.timeRangeMs).toBe(60000)
    expect(body.aggregation).toBe('raw')

    const aggregateCall = mocks.query.mock.calls.find(([sql]) =>
      String(sql).includes('FROM bias_analyses'),
    )
    const params = aggregateCall?.[1] as [string, string]
    expect(params[0]).toBe(WORKSPACE_ID)
    const cutoff = Date.parse(params[1])
    expect(cutoff).toBeGreaterThanOrEqual(before - 60_000 - 1000)
    expect(cutoff).toBeLessThanOrEqual(Date.now() - 60_000 + 1000)
    expect(mocks.performanceMonitor.getSnapshot).toHaveBeenCalledWith(
      60000,
      false,
    )
  })

  it.each([
    ['below minimum', '?timeRange=30000'],
    ['above maximum', '?timeRange=86400001'],
    ['not numeric', '?timeRange=abc'],
    ['fractional', '?timeRange=60000.5'],
    ['empty', '?timeRange='],
  ])(
    'returns 400 with no-store for an invalid timeRange (%s)',
    async (_label, query) => {
      const response = await invoke(query)

      expect(response.status).toBe(400)
      expect(response.headers.get('cache-control')).toBe('no-store')
      const body = (await response.json()) as { error: string }
      expect(body.error).toMatch(/invalid|timeRange/i)
      expect(mocks.query).not.toHaveBeenCalled()
      expect(mocks.performanceMonitor.getSnapshot).not.toHaveBeenCalled()
    },
  )

  it.each([
    ['unknown format', '?format=text'],
    ['empty format', '?format='],
    ['unknown aggregation', '?aggregation=detailed'],
    ['empty aggregation', '?aggregation='],
  ])('returns 400 with no-store for %s', async (_label, query) => {
    const response = await invoke(query)

    expect(response.status).toBe(400)
    expect(response.headers.get('cache-control')).toBe('no-store')
    const body = (await response.json()) as { error: string }
    expect(body.error).toMatch(/invalid/i)
    expect(mocks.query).not.toHaveBeenCalled()
  })

  it('renders workspace aggregates and per-isolate latency in Prometheus format', async () => {
    const response = await invoke('?format=prometheus')

    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe(
      'text/plain; version=0.0.4; charset=utf-8',
    )
    expect(response.headers.get('cache-control')).toBe('no-store')
    const text = await response.text()
    expect(text).toContain(
      '# TYPE bias_detection_workspace_analyses_total gauge',
    )
    expect(text).toContain('bias_detection_workspace_analyses_total 4')
    expect(text).toContain('bias_detection_workspace_alerts_triggered 2')
    expect(text).toContain(
      'bias_detection_workspace_alert_level_analyses{level="low"} 1',
    )
    expect(text).toContain(
      'bias_detection_workspace_alert_level_analyses{level="medium"} 1',
    )
    expect(text).toContain(
      'bias_detection_workspace_alert_level_analyses{level="high"} 1',
    )
    expect(text).toContain(
      'bias_detection_workspace_alert_level_analyses{level="critical"} 1',
    )
    expect(text).toContain('bias_detection_workspace_average_bias_score 0.375')
    expect(text).toContain(
      'bias_detection_workspace_average_processing_time_ms 120.5',
    )
    expect(text).toContain(
      'bias_detection_isolate_latency_ms{scope="isolate",quantile="0.5"} 10',
    )
    expect(text).toContain(
      'bias_detection_isolate_latency_ms{scope="isolate",quantile="0.95"} 20',
    )
    expect(text).toContain(
      'bias_detection_isolate_latency_ms{scope="isolate",quantile="0.99"} 30',
    )
    expect(text).toContain(
      'bias_detection_isolate_average_latency_ms{scope="isolate"} 15.5',
    )
    expect(text).toContain(
      'bias_detection_isolate_requests_total{scope="isolate"} 4',
    )
    expect(text).toContain(
      'bias_detection_isolate_errors_total{scope="isolate"} 1',
    )
    expect(text).toContain(
      'bias_detection_isolate_uptime_ms{scope="isolate"} 123456',
    )
    expect(text).toMatch(/per-isolate/i)
    expect(text.endsWith('\n')).toBe(true)
    expect(() => JSON.parse(text)).toThrow()
  })

  it('returns 503 with Retry-After and no-store when actor resolution hits a database outage', async () => {
    mockBiasDatabase({
      failWorkspace: Object.assign(
        new Error('Database connection could not be acquired'),
        { code: 'DB_UNAVAILABLE' },
      ),
    })

    const response = await invoke()

    expect(response.status).toBe(503)
    expect(response.headers.get('retry-after')).toBe('1')
    expect(response.headers.get('cache-control')).toBe('no-store')
    const text = await response.text()
    expect(JSON.parse(text)).toEqual({
      error: 'Bias detection metrics are temporarily unavailable',
    })
    expect(text).not.toMatch(/SELECT|bias_analyses|Database connection/i)
    expect(mocks.performanceMonitor.getSnapshot).not.toHaveBeenCalled()
  })

  it('returns 503 with Retry-After and no-store when the database is unavailable', async () => {
    mockBiasDatabase({
      failAggregate: Object.assign(
        new Error('Database connection could not be acquired'),
        { code: 'DB_UNAVAILABLE' },
      ),
    })

    const response = await invoke()

    expect(response.status).toBe(503)
    expect(response.headers.get('retry-after')).toBe('1')
    expect(response.headers.get('cache-control')).toBe('no-store')
    const text = await response.text()
    expect(JSON.parse(text)).toEqual({
      error: 'Bias detection metrics are temporarily unavailable',
    })
    expect(text).not.toMatch(/SELECT|bias_analyses|Database connection/i)
    expect(mocks.performanceMonitor.getSnapshot).not.toHaveBeenCalled()
  })

  it('returns a generic 500 that never leaks SQL or database error details', async () => {
    mockBiasDatabase({
      failAggregate: new Error(
        'relation "bias_analyses" does not exist: SELECT * FROM bias_analyses',
      ),
    })

    const response = await invoke()

    expect(response.status).toBe(500)
    expect(response.headers.get('cache-control')).toBe('no-store')
    const text = await response.text()
    expect(JSON.parse(text)).toEqual({ error: 'Internal server error' })
    expect(text).not.toMatch(/SELECT|bias_analyses|relation/i)
  })
})
