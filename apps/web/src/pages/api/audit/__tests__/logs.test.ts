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

import { GET } from '../logs'

const USER_ID = '6cf52d73-8188-487f-a1c6-4ebc014328c0'
const SESSION_ID = '7a62430b-a01a-4eaf-8eb8-517e70ffb20d'
const WORKSPACE_ID = '00000000-0000-0000-0000-000000000001'

const sessionFor = (role: string, roles: string[] = [role]) => ({
  user: { id: `auth0|fixture-${role}`, role, roles },
  workspaceId: WORKSPACE_ID,
  expires: new Date(Date.now() + 60_000).toISOString(),
})

const adminSession = sessionFor('admin')
const therapistSession = sessionFor('therapist')
const facultySession = sessionFor('faculty')
const traineeRoleSession = sessionFor('trainee')

interface AuditLogRow {
  id: string
  created_at: Date | string
  action: string
  user_id: string | null
  resource_type: string | null
  resource_id: string | null
  changes: Record<string, unknown> | null
  status: string | null
  severity: string | null
}

const row = (overrides: Partial<AuditLogRow> = {}): AuditLogRow => ({
  id: '11111111-1111-4111-8111-111111111111',
  created_at: new Date('2026-12-29T07:40:16.000Z'),
  action: 'AUDIT_METRICS_READ',
  user_id: USER_ID,
  resource_type: 'audit_metrics',
  resource_id: null,
  changes: { interval: 'day', count: 3 },
  status: 'success',
  severity: 'LOW',
  ...overrides,
})

function mockAuditDatabase(
  options: {
    rows?: AuditLogRow[]
    total?: number
    failCount?: unknown
    failRows?: unknown
    failWorkspace?: unknown
  } = {},
) {
  const rows = options.rows ?? []
  const total = options.total ?? rows.length
  mocks.query.mockImplementation(async (sql: string) => {
    if (sql.includes('SELECT workspace_id FROM users')) {
      if (options.failWorkspace) throw options.failWorkspace
      return { rows: [{ workspace_id: WORKSPACE_ID }], rowCount: 1 }
    }
    if (sql.includes('SELECT count(*)::int AS total FROM audit_logs')) {
      if (options.failCount) throw options.failCount
      return { rows: [{ total }], rowCount: 1 }
    }
    if (sql.includes('SELECT id, created_at')) {
      if (options.failRows) throw options.failRows
      return { rows, rowCount: rows.length }
    }
    if (sql.includes('INSERT INTO audit_logs')) {
      return { rows: [], rowCount: 1 }
    }
    throw new Error(`Unexpected query: ${sql}`)
  })
}

const invoke = (query = '') =>
  (GET as unknown as (context: { request: Request }) => Promise<Response>)({
    request: new Request(`http://localhost/api/audit/logs${query}`),
  })

beforeEach(() => {
  vi.clearAllMocks()
  mocks.getSession.mockResolvedValue(adminSession)
  mocks.resolveInternalUserId.mockResolvedValue(USER_ID)
  mockAuditDatabase()
})

describe('GET /api/audit/logs', () => {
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

  it('returns newest-first workspace logs with default pagination and metadata', async () => {
    mockAuditDatabase({
      rows: [
        row({ id: 'newest', created_at: new Date('2026-12-29T08:00:00.000Z') }),
        row({ id: 'older', created_at: new Date('2026-12-29T07:00:00.000Z') }),
      ],
      total: 12,
    })

    const response = await invoke()

    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    await expect(response.json()).resolves.toEqual({
      logs: [
        {
          id: 'newest',
          timestamp: '2026-12-29T08:00:00.000Z',
          createdAt: '2026-12-29T08:00:00.000Z',
          eventType: 'AUDIT_METRICS_READ',
          action: 'AUDIT_METRICS_READ',
          userId: USER_ID,
          resourceType: 'audit_metrics',
          resourceId: null,
          resource: { type: 'audit_metrics', id: null },
          status: 'success',
          severity: 'LOW',
          metadata: { interval: 'day', count: 3 },
        },
        {
          id: 'older',
          timestamp: '2026-12-29T07:00:00.000Z',
          createdAt: '2026-12-29T07:00:00.000Z',
          eventType: 'AUDIT_METRICS_READ',
          action: 'AUDIT_METRICS_READ',
          userId: USER_ID,
          resourceType: 'audit_metrics',
          resourceId: null,
          resource: { type: 'audit_metrics', id: null },
          status: 'success',
          severity: 'LOW',
          metadata: { interval: 'day', count: 3 },
        },
      ],
      pagination: { limit: 100, offset: 0, total: 12, hasMore: true },
    })

    const countCall = mocks.query.mock.calls.find(([sql]) =>
      String(sql).includes('SELECT count(*)::int AS total FROM audit_logs'),
    )
    const rowsCall = mocks.query.mock.calls.find(([sql]) =>
      String(sql).includes('SELECT id, created_at'),
    )
    expect(String(countCall?.[0])).toContain('WHERE workspace_id = $1')
    expect(countCall?.[1]).toEqual([WORKSPACE_ID])
    const rowsSql = String(rowsCall?.[0])
    expect(rowsSql).toContain('WHERE workspace_id = $1')
    expect(rowsSql).toContain('ORDER BY created_at DESC, id DESC')
    expect(rowsSql).toContain('LIMIT $2 OFFSET $3')
    expect(rowsCall?.[1]).toEqual([WORKSPACE_ID, 100, 0])
  })

  it('applies limit and offset and reports hasMore', async () => {
    mockAuditDatabase({
      rows: [row({ id: 'page-row' })],
      total: 5,
    })

    const response = await invoke('?limit=2&offset=2')

    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      logs: unknown[]
      pagination: Record<string, unknown>
    }
    expect(body.logs).toHaveLength(1)
    expect(body.pagination).toEqual({
      limit: 2,
      offset: 2,
      total: 5,
      hasMore: true,
    })

    const rowsCall = mocks.query.mock.calls.find(([sql]) =>
      String(sql).includes('SELECT id, created_at'),
    )
    expect(String(rowsCall?.[0])).toContain('LIMIT $2 OFFSET $3')
    expect(rowsCall?.[1]).toEqual([WORKSPACE_ID, 2, 2])
  })

  it.each([
    ['eventType', '?eventType=AUTH_SUCCESS', 'action = $2', ['AUTH_SUCCESS']],
    ['userId', `?userId=${USER_ID}`, 'user_id = $2', [USER_ID]],
    [
      'sessionId',
      `?sessionId=${SESSION_ID}`,
      "(resource_id = $2 OR changes->>'sessionId' = $2)",
      [SESSION_ID],
    ],
    [
      'resourceType',
      '?resourceType=training_session',
      'resource_type = $2',
      ['training_session'],
    ],
    ['status', '?status=success', 'status = $2', ['success']],
    ['severity', '?severity=HIGH', 'severity = $2', ['HIGH']],
  ])('filters by %s', async (_label, query, clause, expectedParams) => {
    mockAuditDatabase({ rows: [], total: 0 })

    const response = await invoke(query)

    expect(response.status).toBe(200)
    const rowsCall = mocks.query.mock.calls.find(([sql]) =>
      String(sql).includes('SELECT id, created_at'),
    )
    const countCall = mocks.query.mock.calls.find(([sql]) =>
      String(sql).includes('SELECT count(*)::int AS total FROM audit_logs'),
    )
    expect(String(rowsCall?.[0])).toContain(clause)
    expect(String(countCall?.[0])).toContain(clause)
    expect(rowsCall?.[1]).toEqual([WORKSPACE_ID, ...expectedParams, 100, 0])
  })

  it('applies all filters together with normalized status and severity', async () => {
    mockAuditDatabase({ rows: [], total: 0 })

    const response = await invoke(
      `?eventType=AUTH_SUCCESS&userId=${USER_ID}&sessionId=${SESSION_ID}` +
        '&resourceType=training_session&status=SUCCESS&severity=high&limit=2&offset=2',
    )

    expect(response.status).toBe(200)
    const rowsCall = mocks.query.mock.calls.find(([sql]) =>
      String(sql).includes('SELECT id, created_at'),
    )
    const sql = String(rowsCall?.[0])
    expect(sql).toContain('action = $2')
    expect(sql).toContain('user_id = $3')
    expect(sql).toContain("(resource_id = $4 OR changes->>'sessionId' = $4)")
    expect(sql).toContain('resource_type = $5')
    expect(sql).toContain('status = $6')
    expect(sql).toContain('severity = $7')
    expect(sql).toContain('LIMIT $8 OFFSET $9')
    expect(rowsCall?.[1]).toEqual([
      WORKSPACE_ID,
      'AUTH_SUCCESS',
      USER_ID,
      SESSION_ID,
      'training_session',
      'success',
      'HIGH',
      2,
      2,
    ])
  })

  it.each([
    '?limit=0',
    '?limit=501',
    '?limit=abc',
    '?limit=1.5',
    '?limit=',
    '?offset=-1',
    '?offset=10001',
    '?offset=abc',
    '?severity=CRITICAL',
    '?status=bogus',
    '?eventType=',
    '?userId=',
  ])('returns 400 with no-store for invalid params %s', async (query) => {
    const response = await invoke(query)

    expect(response.status).toBe(400)
    expect(response.headers.get('cache-control')).toBe('no-store')
    const body = (await response.json()) as { error: string }
    expect(body.error).toBeTruthy()
    expect(mocks.query).not.toHaveBeenCalled()
  })

  it('writes AUDIT_LOGS_READ with redacted metadata and the caller workspace', async () => {
    mockAuditDatabase({
      rows: [row()],
      total: 12,
    })

    const response = await invoke(
      `?eventType=AUTH_SUCCESS&userId=${USER_ID}&sessionId=${SESSION_ID}` +
        '&resourceType=training_session&status=success&severity=HIGH&limit=2&offset=2',
    )
    expect(response.status).toBe(200)

    const insertCall = mocks.query.mock.calls.find(([sql]) =>
      String(sql).includes('INSERT INTO audit_logs'),
    )
    expect(insertCall).toBeDefined()
    const [, params] = insertCall as [string, unknown[]]
    expect(params[0]).toBe(WORKSPACE_ID)
    expect(params[1]).toBe('AUDIT_LOGS_READ')
    expect(params[2]).toBe(USER_ID)
    expect(JSON.parse(String(params[6]))).toEqual({
      limit: 2,
      offset: 2,
      filters: {
        eventType: 'AUTH_SUCCESS',
        userId: USER_ID,
        sessionId: SESSION_ID,
        resourceType: 'training_session',
        status: 'success',
        severity: 'HIGH',
      },
      count: 12,
    })
  })

  it('returns 503 with Retry-After and no-store when the database is unavailable', async () => {
    mockAuditDatabase({
      failRows: Object.assign(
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
      error: 'Audit logs are temporarily unavailable',
    })
    expect(text).not.toMatch(/SELECT|audit_logs|Database connection/i)
  })

  it('returns a generic 500 that never leaks SQL or database error details', async () => {
    mockAuditDatabase({
      failRows: new Error(
        'column "secret" does not exist: SELECT * FROM audit_logs',
      ),
    })

    const response = await invoke()

    expect(response.status).toBe(500)
    expect(response.headers.get('cache-control')).toBe('no-store')
    const text = await response.text()
    expect(JSON.parse(text)).toEqual({ error: 'Internal server error' })
    expect(text).not.toMatch(/SELECT|audit_logs|column/i)
  })
})
