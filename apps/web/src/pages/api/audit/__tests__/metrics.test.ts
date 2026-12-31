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

import { GET } from '../metrics'

const USER_ID = '6cf52d73-8188-487f-a1c6-4ebc014328c0'
const WORKSPACE_ID = '00000000-0000-0000-0000-000000000001'
const OTHER_WORKSPACE_ID = '00000000-0000-0000-0000-000000000002'
const START = '2026-12-29T00:00:00.000Z'
const END = '2026-12-30T00:00:00.000Z'

const sessionFor = (role: string, roles: string[] = [role]) => ({
  user: { id: `auth0|fixture-${role}`, role, roles },
  workspaceId: WORKSPACE_ID,
  expires: new Date(Date.now() + 60_000).toISOString(),
})

const adminSession = sessionFor('admin')
const therapistSession = sessionFor('therapist')
const facultySession = sessionFor('faculty')
const traineeRoleSession = sessionFor('trainee')

interface BucketRow {
  bucket: Date | string
  event_count: number
  low: number
  medium: number
  high: number
}

function mockAuditDatabase(
  options: {
    buckets?: BucketRow[]
    workspaceId?: string
    failWorkspace?: unknown
    failAggregate?: unknown
  } = {},
) {
  const buckets = options.buckets ?? []
  const workspaceId = options.workspaceId ?? WORKSPACE_ID
  mocks.query.mockImplementation(async (sql: string) => {
    if (sql.includes('SELECT workspace_id FROM users')) {
      if (options.failWorkspace) throw options.failWorkspace
      return { rows: [{ workspace_id: workspaceId }], rowCount: 1 }
    }
    if (sql.includes('FROM audit_logs') && sql.includes('GROUP BY')) {
      if (options.failAggregate) throw options.failAggregate
      return { rows: buckets, rowCount: buckets.length }
    }
    if (sql.includes('INSERT INTO audit_logs')) {
      return { rows: [], rowCount: 1 }
    }
    throw new Error(`Unexpected query: ${sql}`)
  })
}

const invoke = (query = `?startTime=${START}&endTime=${END}&interval=day`) =>
  (GET as unknown as (context: { request: Request }) => Promise<Response>)({
    request: new Request(`http://localhost/api/audit/metrics${query}`),
  })

beforeEach(() => {
  vi.clearAllMocks()
  mocks.getSession.mockResolvedValue(adminSession)
  mocks.resolveInternalUserId.mockResolvedValue(USER_ID)
  mockAuditDatabase()
})

describe('GET /api/audit/metrics', () => {
  it('returns 401 with no-store when unauthenticated and never queries the database', async () => {
    mocks.getSession.mockResolvedValue(null)

    const response = await invoke()

    expect(response.status).toBe(401)
    expect(response.headers.get('cache-control')).toBe('no-store')
    await expect(response.json()).resolves.toEqual({
      error: 'Authentication required',
    })
    expect(mocks.query).not.toHaveBeenCalled()
  })

  it.each([
    ['therapist', therapistSession],
    ['trainee', traineeRoleSession],
    ['faculty', facultySession],
  ])('returns 403 with no-store for a %s caller', async (_label, session) => {
    mocks.getSession.mockResolvedValue(session)

    const response = await invoke()

    expect(response.status).toBe(403)
    expect(response.headers.get('cache-control')).toBe('no-store')
    await expect(response.json()).resolves.toEqual({ error: 'Forbidden' })
    expect(mocks.query).not.toHaveBeenCalled()
  })

  it.each([
    ['missing startTime', `?endTime=${END}&interval=day`],
    ['missing endTime', `?startTime=${START}&interval=day`],
    ['invalid startTime', `?startTime=not-a-date&endTime=${END}&interval=day`],
    [
      'invalid endTime',
      `?startTime=${START}&endTime=2026-13-45T00:00:00Z&interval=day`,
    ],
    [
      'unsupported interval',
      `?startTime=${START}&endTime=${END}&interval=minute`,
    ],
    ['empty interval', `?startTime=${START}&endTime=${END}&interval=`],
    [
      'startTime after endTime',
      `?startTime=${END}&endTime=${START}&interval=day`,
    ],
  ])('returns 400 with no-store for %s', async (_label, query) => {
    const response = await invoke(query)

    expect(response.status).toBe(400)
    expect(response.headers.get('cache-control')).toBe('no-store')
    const body = (await response.json()) as { error: string }
    expect(body.error).toMatch(/invalid|startTime|interval/i)
    expect(mocks.query).not.toHaveBeenCalled()
  })

  it('returns UTC buckets with counts and severity totals for the caller workspace', async () => {
    mockAuditDatabase({
      buckets: [
        {
          bucket: new Date('2026-12-29T00:00:00.000Z'),
          event_count: 3,
          low: 2,
          medium: 1,
          high: 0,
        },
        {
          bucket: '2026-12-30T00:00:00.000Z',
          event_count: 1,
          low: 0,
          medium: 0,
          high: 1,
        },
      ],
    })

    const response = await invoke()

    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    await expect(response.json()).resolves.toEqual([
      {
        bucket: '2026-12-29T00:00:00.000Z',
        count: 3,
        severity: { LOW: 2, MEDIUM: 1, HIGH: 0 },
      },
      {
        bucket: '2026-12-30T00:00:00.000Z',
        count: 1,
        severity: { LOW: 0, MEDIUM: 0, HIGH: 1 },
      },
    ])

    const aggregateCall = mocks.query.mock.calls.find(([sql]) =>
      String(sql).includes('date_trunc'),
    )
    expect(aggregateCall).toBeDefined()
    const [sql, params] = aggregateCall as [string, unknown[]]
    expect(sql).toContain('FROM audit_logs')
    expect(sql).toContain('WHERE workspace_id = $1')
    expect(sql).toContain("date_trunc($2, created_at, 'UTC')")
    expect(sql).toContain('LIMIT 1000')
    expect(params).toEqual([WORKSPACE_ID, 'day', START, END])
    expect(JSON.stringify(sql)).not.toMatch(/user1|192\.168\.1\.1/)
  })

  it('returns 200 [] for a valid range with no events', async () => {
    const response = await invoke()

    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    await expect(response.json()).resolves.toEqual([])
  })

  it.each(['hour', 'day', 'week', 'month'])(
    'accepts the %s interval',
    async (interval) => {
      const response = await invoke(
        `?startTime=${START}&endTime=${END}&interval=${interval}`,
      )

      expect(response.status).toBe(200)
      const aggregateCall = mocks.query.mock.calls.find(([sql]) =>
        String(sql).includes('date_trunc'),
      )
      const aggregateParams = aggregateCall?.[1] as unknown[] | undefined
      expect(aggregateParams?.[1]).toBe(interval)
    },
  )

  it('caps the bucket count at 1000', async () => {
    await invoke(`?startTime=${START}&endTime=${END}&interval=hour`)

    const aggregateCall = mocks.query.mock.calls.find(([sql]) =>
      String(sql).includes('date_trunc'),
    )
    expect(String(aggregateCall?.[0])).toContain('LIMIT 1000')
  })

  it('scopes the aggregate to the admin caller workspace, not another workspace', async () => {
    mockAuditDatabase({ workspaceId: OTHER_WORKSPACE_ID })

    await invoke()

    const aggregateCall = mocks.query.mock.calls.find(([sql]) =>
      String(sql).includes('date_trunc'),
    )
    const aggregateParams = aggregateCall?.[1] as unknown[] | undefined
    expect(aggregateParams?.[0]).toBe(OTHER_WORKSPACE_ID)
  })

  it('writes AUDIT_METRICS_READ with redacted metadata and the caller workspace', async () => {
    mockAuditDatabase({
      buckets: [
        {
          bucket: new Date('2026-12-29T00:00:00.000Z'),
          event_count: 3,
          low: 2,
          medium: 1,
          high: 0,
        },
        {
          bucket: new Date('2026-12-30T00:00:00.000Z'),
          event_count: 1,
          low: 0,
          medium: 0,
          high: 1,
        },
      ],
    })

    const response = await invoke()
    expect(response.status).toBe(200)

    const insertCall = mocks.query.mock.calls.find(([sql]) =>
      String(sql).includes('INSERT INTO audit_logs'),
    )
    expect(insertCall).toBeDefined()
    const [, params] = insertCall as [string, unknown[]]
    expect(params[0]).toBe(WORKSPACE_ID)
    expect(params[1]).toBe('AUDIT_METRICS_READ')
    expect(params[2]).toBe(USER_ID)
    expect(JSON.parse(String(params[6]))).toEqual({
      interval: 'day',
      startTime: START,
      endTime: END,
      count: 4,
    })
  })

  it('returns 503 with Retry-After and no-store when the database is unavailable', async () => {
    mockAuditDatabase({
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
      error: 'Audit metrics are temporarily unavailable',
    })
    expect(text).not.toMatch(/SELECT|audit_logs|Database connection/i)
  })

  it('returns a generic 500 that never leaks SQL or database error details', async () => {
    mockAuditDatabase({
      failAggregate: new Error(
        'relation "audit_logs" does not exist: SELECT * FROM audit_logs',
      ),
    })

    const response = await invoke()

    expect(response.status).toBe(500)
    expect(response.headers.get('cache-control')).toBe('no-store')
    const text = await response.text()
    expect(JSON.parse(text)).toEqual({ error: 'Internal server error' })
    expect(text).not.toMatch(/SELECT|audit_logs|relation/i)
  })
})
