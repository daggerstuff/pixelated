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

import { GET } from '../events'

const USER_ID = '6cf52d73-8188-487f-a1c6-4ebc014328c0'
const WORKSPACE_ID = '00000000-0000-0000-0000-000000000001'
const OTHER_WORKSPACE_ID = '00000000-0000-4000-8000-000000000002'

const sessionFor = (role: string, roles: string[] = [role]) => ({
  user: { id: `auth0|fixture-${role}`, role, roles },
  workspaceId: WORKSPACE_ID,
  expires: new Date(Date.now() + 60_000).toISOString(),
})

const adminSession = sessionFor('admin')
const therapistSession = sessionFor('therapist')
const facultySession = sessionFor('faculty')
const traineeRoleSession = sessionFor('trainee')

interface SecurityStatsRow {
  total: number
  last_24h: number
  last_7d: number
  high: number
  medium: number
  low: number
}

interface SecurityEventRow {
  id: string
  created_at: Date | string | null
  action: string | null
  user_id: string | null
  resource_type: string | null
  resource_id: string | null
  changes: unknown
  status: string | null
  severity: string | null
}

const EMPTY_STATS: SecurityStatsRow = {
  total: 0,
  last_24h: 0,
  last_7d: 0,
  high: 0,
  medium: 0,
  low: 0,
}

function mockSecurityDatabase(
  options: {
    stats?: SecurityStatsRow
    events?: SecurityEventRow[]
    workspaceId?: string | null
    failWorkspace?: unknown
    failStats?: unknown
    failEvents?: unknown
  } = {},
) {
  const stats = options.stats ?? EMPTY_STATS
  const events = options.events ?? []
  const workspaceId =
    options.workspaceId === undefined ? WORKSPACE_ID : options.workspaceId
  mocks.query.mockImplementation(async (sql: string) => {
    if (sql.includes('SELECT workspace_id FROM users')) {
      if (options.failWorkspace) throw options.failWorkspace
      return { rows: [{ workspace_id: workspaceId }], rowCount: 1 }
    }
    if (sql.includes('FROM audit_logs') && sql.includes('AS last_24h')) {
      if (options.failStats) throw options.failStats
      return { rows: [stats], rowCount: 1 }
    }
    if (
      sql.includes('FROM audit_logs') &&
      sql.includes('ORDER BY created_at DESC')
    ) {
      if (options.failEvents) throw options.failEvents
      const rows = sql.includes('AND FALSE') ? [] : events
      return { rows, rowCount: rows.length }
    }
    throw new Error(`Unexpected query: ${sql}`)
  })
}

const invoke = (query = '') =>
  (GET as unknown as (context: { request: Request }) => Promise<Response>)({
    request: new Request(`http://localhost/api/security/events${query}`),
  })

beforeEach(() => {
  vi.clearAllMocks()
  mocks.getSession.mockResolvedValue(adminSession)
  mocks.resolveInternalUserId.mockResolvedValue(USER_ID)
  mockSecurityDatabase()
})

describe('GET /api/security/events', () => {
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

  it('returns 403 when the admin workspace cannot be resolved', async () => {
    mockSecurityDatabase({ workspaceId: null })

    const response = await invoke()

    expect(response.status).toBe(403)
    expect(response.headers.get('cache-control')).toBe('no-store')
    await expect(response.json()).resolves.toEqual({
      error: 'Workspace not resolved',
    })
  })

  it('returns real audit events with severity mapping and workspace stats', async () => {
    mockSecurityDatabase({
      stats: {
        total: 4,
        last_24h: 2,
        last_7d: 3,
        high: 1,
        medium: 1,
        low: 2,
      },
      events: [
        {
          id: '11111111-1111-4111-8111-111111111111',
          created_at: new Date('2026-12-30T12:00:00.000Z'),
          action: 'AUTH_SUCCESS',
          user_id: USER_ID,
          resource_type: 'session',
          resource_id: 'session-1',
          changes: { method: 'password' },
          status: 'success',
          severity: 'HIGH',
        },
        {
          id: '22222222-2222-4222-8222-222222222222',
          created_at: '2026-12-29T12:00:00.000Z',
          action: 'AUDIT_LOGS_READ',
          user_id: USER_ID,
          resource_type: 'audit_logs',
          resource_id: null,
          changes: null,
          status: 'success',
          severity: 'MEDIUM',
        },
        {
          id: '33333333-3333-4333-8333-333333333333',
          created_at: new Date('2026-12-28T12:00:00.000Z'),
          action: 'TRAINING_SESSION_CREATED',
          user_id: USER_ID,
          resource_type: 'training_session',
          resource_id: 'training-1',
          changes: '{"role":"trainee","details":"Custom audit details"}',
          status: 'success',
          severity: 'LOW',
        },
        {
          id: '44444444-4444-4444-8444-444444444444',
          created_at: new Date('2026-12-20T12:00:00.000Z'),
          action: 'CUSTOM_SYSTEM_ACTION',
          user_id: null,
          resource_type: null,
          resource_id: null,
          changes: ['not', 'an', 'object'],
          status: 'failure',
          severity: 'UNEXPECTED',
        },
      ],
    })

    const response = await invoke()

    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    await expect(response.json()).resolves.toEqual({
      events: [
        {
          id: '11111111-1111-4111-8111-111111111111',
          timestamp: Date.parse('2026-12-30T12:00:00.000Z'),
          createdAt: '2026-12-30T12:00:00.000Z',
          type: 'login',
          action: 'AUTH_SUCCESS',
          severity: 'high',
          status: 'success',
          userId: USER_ID,
          resourceType: 'session',
          resourceId: 'session-1',
          metadata: {
            method: 'password',
            details: 'AUTH_SUCCESS on session (success)',
          },
        },
        {
          id: '22222222-2222-4222-8222-222222222222',
          timestamp: Date.parse('2026-12-29T12:00:00.000Z'),
          createdAt: '2026-12-29T12:00:00.000Z',
          type: 'access',
          action: 'AUDIT_LOGS_READ',
          severity: 'medium',
          status: 'success',
          userId: USER_ID,
          resourceType: 'audit_logs',
          resourceId: null,
          metadata: {
            details: 'AUDIT_LOGS_READ on audit_logs (success)',
          },
        },
        {
          id: '33333333-3333-4333-8333-333333333333',
          timestamp: Date.parse('2026-12-28T12:00:00.000Z'),
          createdAt: '2026-12-28T12:00:00.000Z',
          type: 'data',
          action: 'TRAINING_SESSION_CREATED',
          severity: 'low',
          status: 'success',
          userId: USER_ID,
          resourceType: 'training_session',
          resourceId: 'training-1',
          metadata: {
            role: 'trainee',
            details: 'Custom audit details',
          },
        },
        {
          id: '44444444-4444-4444-8444-444444444444',
          timestamp: Date.parse('2026-12-20T12:00:00.000Z'),
          createdAt: '2026-12-20T12:00:00.000Z',
          type: 'system',
          action: 'CUSTOM_SYSTEM_ACTION',
          severity: 'low',
          status: 'failure',
          userId: null,
          resourceType: null,
          resourceId: null,
          metadata: {
            details: 'CUSTOM_SYSTEM_ACTION (failure)',
          },
        },
      ],
      stats: {
        total: 4,
        last24h: 2,
        last7d: 3,
        bySeverity: {
          critical: 0,
          high: 1,
          medium: 1,
          low: 2,
        },
      },
    })

    const statsCall = mocks.query.mock.calls.find(([sql]) =>
      String(sql).includes('AS last_24h'),
    )
    expect(statsCall?.[1]).toEqual([WORKSPACE_ID])
    const eventsCall = mocks.query.mock.calls.find(([sql]) =>
      String(sql).includes('ORDER BY created_at DESC'),
    )
    expect(String(eventsCall?.[0])).toContain('WHERE workspace_id = $1')
    expect(eventsCall?.[1]).toEqual([WORKSPACE_ID, 100])
    expect(
      mocks.query.mock.calls.some(([sql]) =>
        String(sql).includes('INSERT INTO audit_logs'),
      ),
    ).toBe(false)
  })

  it('returns empty events and zeroed stats when the workspace has no audit rows', async () => {
    const response = await invoke()

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({
      events: [],
      stats: {
        total: 0,
        last24h: 0,
        last7d: 0,
        bySeverity: { critical: 0, high: 0, medium: 0, low: 0 },
      },
    })
  })

  it('scopes both queries to the caller workspace, not another workspace', async () => {
    mockSecurityDatabase({ workspaceId: OTHER_WORKSPACE_ID })

    const response = await invoke()
    expect(response.status).toBe(200)

    const statsCall = mocks.query.mock.calls.find(([sql]) =>
      String(sql).includes('AS last_24h'),
    )
    const eventsCall = mocks.query.mock.calls.find(([sql]) =>
      String(sql).includes('ORDER BY created_at DESC'),
    )
    expect(statsCall?.[1]).toEqual([OTHER_WORKSPACE_ID])
    expect(eventsCall?.[1]).toEqual([OTHER_WORKSPACE_ID, 100])
    expect(String(statsCall?.[0])).toContain('WHERE workspace_id = $1')
    expect(String(eventsCall?.[0])).toContain('workspace_id = $1')
  })

  it('filters by severity, type, and limit using parameterized SQL', async () => {
    await invoke('?severity=high&type=login&limit=10')

    const eventsCall = mocks.query.mock.calls.find(([sql]) =>
      String(sql).includes('ORDER BY created_at DESC'),
    )
    const sql = String(eventsCall?.[0])
    expect(sql).toContain('severity = $2')
    expect(sql).toContain("UPPER(COALESCE(action, '')) ~ '(AUTH|LOGIN")
    expect(sql).toContain('LIMIT $3')
    expect(eventsCall?.[1]).toEqual([WORKSPACE_ID, 'HIGH', 10])
  })

  it('returns no events for severity=critical while keeping workspace stats', async () => {
    mockSecurityDatabase({
      stats: { ...EMPTY_STATS, total: 1, high: 1 },
      events: [
        {
          id: '11111111-1111-4111-8111-111111111111',
          created_at: new Date('2026-12-30T12:00:00.000Z'),
          action: 'AUTH_FAILURE',
          user_id: USER_ID,
          resource_type: null,
          resource_id: null,
          changes: null,
          status: 'failure',
          severity: 'HIGH',
        },
      ],
    })

    const response = await invoke('?severity=critical')

    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      events: unknown[]
      stats: { total: number; bySeverity: { high: number } }
    }
    expect(body.events).toEqual([])
    expect(body.stats.total).toBe(1)
    expect(body.stats.bySeverity.high).toBe(1)

    const eventsCall = mocks.query.mock.calls.find(([sql]) =>
      String(sql).includes('ORDER BY created_at DESC'),
    )
    expect(String(eventsCall?.[0])).toContain('AND FALSE')
    expect(eventsCall?.[1]).toEqual([WORKSPACE_ID, 100])
  })

  it('caps limit at 500', async () => {
    await invoke('?limit=9999')

    const eventsCall = mocks.query.mock.calls.find(([sql]) =>
      String(sql).includes('ORDER BY created_at DESC'),
    )
    expect(eventsCall?.[1]).toEqual([WORKSPACE_ID, 500])
  })

  it.each([
    ['non-numeric limit', '?limit=abc'],
    ['zero limit', '?limit=0'],
    ['negative limit', '?limit=-5'],
    ['fractional limit', '?limit=1.5'],
    ['unknown severity', '?severity=urgent'],
    ['empty severity', '?severity='],
    ['unknown type', '?type=bogus'],
    ['empty type', '?type='],
  ])('returns 400 with no-store for %s', async (_label, query) => {
    const response = await invoke(query)

    expect(response.status).toBe(400)
    expect(response.headers.get('cache-control')).toBe('no-store')
    const body = (await response.json()) as { error: string }
    expect(body.error).toMatch(/invalid/i)
    expect(mocks.query).not.toHaveBeenCalled()
  })

  it('returns 503 with Retry-After and no-store when actor resolution hits a database outage', async () => {
    mockSecurityDatabase({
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
      error: 'Security events are temporarily unavailable',
    })
    expect(text).not.toMatch(/SELECT|audit_logs|Database connection/i)
  })

  it('returns 503 with Retry-After and no-store when the database is unavailable', async () => {
    mockSecurityDatabase({
      failStats: Object.assign(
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
      error: 'Security events are temporarily unavailable',
    })
    expect(text).not.toMatch(/SELECT|audit_logs|Database connection/i)
  })

  it('returns a generic 500 that never leaks SQL or database error details', async () => {
    mockSecurityDatabase({
      failEvents: new Error(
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
