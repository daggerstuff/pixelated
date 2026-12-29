import { readFileSync } from 'node:fs'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  query: vi.fn(),
  resolveInternalUserId: vi.fn(),
}))

vi.mock('@/lib/auth/session', () => ({
  getSession: mocks.getSession,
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

import { GET } from '../../dashboard'

const THERAPIST_A = '00000000-0000-4000-8000-0000000000a1'
const THERAPIST_B = '00000000-0000-4000-8000-0000000000a2'

const sessionFor = (sub: string, role = 'therapist') => ({
  user: { id: sub, email: `${sub}@example.invalid`, role, roles: [role] },
  expires: new Date(Date.now() + 60_000).toISOString(),
})

interface SummaryRow {
  total_sessions: number
  sessions_this_week: number
  completed_sessions: number
  timed_sessions: number
  practice_seconds: number
}

interface MessagesRow {
  total_messages: number
  messages_this_week: number
}

interface RecentRow {
  id: string
  session_type: string | null
  state: string | null
  started_at: Date | string | null
  ended_at: Date | string | null
  created_at: Date | string | null
  message_count: number
}

const EMPTY_SUMMARY: SummaryRow = {
  total_sessions: 0,
  sessions_this_week: 0,
  completed_sessions: 0,
  timed_sessions: 0,
  practice_seconds: 0,
}

const EMPTY_MESSAGES: MessagesRow = {
  total_messages: 0,
  messages_this_week: 0,
}

function mockDashboardDatabase(
  options: {
    summary?: SummaryRow
    messages?: MessagesRow
    recent?: RecentRow[]
    failOnSql?: string
    failError?: unknown
  } = {},
) {
  const summary = options.summary ?? EMPTY_SUMMARY
  const messages = options.messages ?? EMPTY_MESSAGES
  const recent = options.recent ?? []
  mocks.query.mockImplementation(async (sql: string) => {
    if (options.failError && sql.includes(options.failOnSql ?? '')) {
      throw options.failError
    }
    if (sql.includes('AS total_sessions')) {
      return { rows: [summary], rowCount: 1 }
    }
    if (sql.includes('AS total_messages')) {
      return { rows: [messages], rowCount: 1 }
    }
    if (sql.includes('LEFT JOIN')) {
      return { rows: recent, rowCount: recent.length }
    }
    throw new Error(`Unexpected query: ${sql}`)
  })
}

const invoke = () =>
  (GET as unknown as (context: { request: Request }) => Promise<Response>)({
    request: new Request('http://localhost/api/dashboard'),
  })

beforeEach(() => {
  vi.clearAllMocks()
  mocks.getSession.mockResolvedValue(sessionFor('auth0|fixture-a'))
  mocks.resolveInternalUserId.mockResolvedValue(THERAPIST_A)
  mockDashboardDatabase()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('GET /api/dashboard', () => {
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

  it('returns 403 when the authenticated identity cannot be resolved', async () => {
    mocks.resolveInternalUserId.mockResolvedValue(null)

    const response = await invoke()

    expect(response.status).toBe(403)
    expect(response.headers.get('cache-control')).toBe('no-store')
    await expect(response.json()).resolves.toEqual({
      error: 'User identity not resolved',
    })
    expect(mocks.query).not.toHaveBeenCalled()
  })

  it('returns real persisted counts and recent sessions scoped to the caller', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-29T12:00:00.000Z'))
    mockDashboardDatabase({
      summary: {
        total_sessions: 4,
        sessions_this_week: 2,
        completed_sessions: 1,
        timed_sessions: 1,
        practice_seconds: 5400,
      },
      messages: { total_messages: 7, messages_this_week: 5 },
      recent: [
        {
          id: '11111111-1111-4111-8111-111111111111',
          session_type: 'training',
          state: 'active',
          started_at: new Date('2026-12-28T10:00:00.000Z'),
          ended_at: null,
          created_at: new Date('2026-12-28T10:00:00.000Z'),
          message_count: 2,
        },
      ],
    })

    const response = await invoke()

    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    await expect(response.json()).resolves.toEqual({
      stats: {
        sessionsThisWeek: 2,
        totalSessions: 4,
        completedSessions: 1,
        messagesCount: 7,
        messagesThisWeek: 5,
        totalPracticeMinutes: 90,
        totalPracticeHours: 1.5,
        progressScore: 25,
      },
      practice: {
        seconds: 5400,
        minutes: 90,
        hours: 1.5,
        timedSessions: 1,
        basis: 'sessions.started_at/ended_at',
      },
      progress: {
        score: 25,
        basis: 'completed_sessions_ratio',
        completedSessions: 1,
        totalSessions: 4,
      },
      recentSessions: [
        {
          id: '11111111-1111-4111-8111-111111111111',
          type: 'training',
          title: 'Training session',
          timestamp: '2026-12-28T10:00:00.000Z',
          startedAt: '2026-12-28T10:00:00.000Z',
          endedAt: null,
          state: 'active',
          messageCount: 2,
        },
      ],
      securityLevel: 'session-authenticated',
      security: {
        posture: 'session-authenticated',
        authentication: 'session',
        sessionRequired: true,
        dataStore: 'postgres',
        complianceClaims: [],
      },
      user: {
        id: THERAPIST_A,
        email: 'auth0|fixture-a@example.invalid',
        role: 'therapist',
      },
    })

    const summaryCall = mocks.query.mock.calls.find(([sql]) =>
      String(sql).includes('AS total_sessions'),
    )
    expect(summaryCall).toBeDefined()
    expect(String(summaryCall?.[0])).toContain('WHERE therapist_id = $1')
    expect(summaryCall?.[1]).toEqual([THERAPIST_A, '2026-12-28T00:00:00.000Z'])

    const messagesCall = mocks.query.mock.calls.find(([sql]) =>
      String(sql).includes('AS total_messages'),
    )
    expect(messagesCall).toBeDefined()
    expect(String(messagesCall?.[0])).toContain('WHERE therapist_id = $1')
    expect(messagesCall?.[1]).toEqual([THERAPIST_A, '2026-12-28T00:00:00.000Z'])

    const recentCall = mocks.query.mock.calls.find(([sql]) =>
      String(sql).includes('LEFT JOIN'),
    )
    expect(recentCall).toBeDefined()
    expect(String(recentCall?.[0])).toContain('WHERE s.therapist_id = $1')
    expect(recentCall?.[1]).toEqual([THERAPIST_A, 5])
  })

  it('returns different counts for two callers with different persisted rows', async () => {
    const dataByTherapist: Record<
      string,
      {
        summary: SummaryRow
        messages: MessagesRow
        recent: RecentRow[]
      }
    > = {
      [THERAPIST_A]: {
        summary: {
          total_sessions: 2,
          sessions_this_week: 1,
          completed_sessions: 1,
          timed_sessions: 1,
          practice_seconds: 1800,
        },
        messages: { total_messages: 3, messages_this_week: 2 },
        recent: [
          {
            id: '11111111-1111-4111-8111-111111111111',
            session_type: 'training',
            state: 'completed',
            started_at: new Date('2026-12-28T09:00:00.000Z'),
            ended_at: new Date('2026-12-28T09:30:00.000Z'),
            created_at: new Date('2026-12-28T09:00:00.000Z'),
            message_count: 3,
          },
        ],
      },
      [THERAPIST_B]: {
        summary: {
          total_sessions: 1,
          sessions_this_week: 0,
          completed_sessions: 0,
          timed_sessions: 0,
          practice_seconds: 0,
        },
        messages: { total_messages: 0, messages_this_week: 0 },
        recent: [
          {
            id: '22222222-2222-4222-8222-222222222222',
            session_type: 'individual',
            state: 'active',
            started_at: new Date('2026-12-01T09:00:00.000Z'),
            ended_at: null,
            created_at: new Date('2026-12-01T09:00:00.000Z'),
            message_count: 0,
          },
        ],
      },
    }

    mocks.resolveInternalUserId.mockImplementation(
      async (principal: { id?: string } | null) =>
        principal?.id === 'auth0|fixture-b' ? THERAPIST_B : THERAPIST_A,
    )
    mocks.query.mockImplementation(async (sql: string, params?: unknown[]) => {
      const data = dataByTherapist[String(params?.[0])]
      if (!data) throw new Error(`Unexpected therapist: ${String(params?.[0])}`)
      if (sql.includes('AS total_sessions')) {
        return { rows: [data.summary], rowCount: 1 }
      }
      if (sql.includes('AS total_messages')) {
        return { rows: [data.messages], rowCount: 1 }
      }
      if (sql.includes('LEFT JOIN')) {
        return { rows: data.recent, rowCount: data.recent.length }
      }
      throw new Error(`Unexpected query: ${sql}`)
    })

    mocks.getSession.mockResolvedValue(sessionFor('auth0|fixture-a'))
    const responseA = await invoke()
    const bodyA = (await responseA.json()) as {
      stats: { sessionsThisWeek: number; totalSessions: number }
      recentSessions: Array<{ id: string }>
    }

    mocks.getSession.mockResolvedValue(sessionFor('auth0|fixture-b'))
    const responseB = await invoke()
    const bodyB = (await responseB.json()) as {
      stats: { sessionsThisWeek: number; totalSessions: number }
      recentSessions: Array<{ id: string }>
    }

    expect(responseA.status).toBe(200)
    expect(responseB.status).toBe(200)
    expect(bodyA.stats.sessionsThisWeek).toBe(1)
    expect(bodyA.stats.totalSessions).toBe(2)
    expect(bodyB.stats.sessionsThisWeek).toBe(0)
    expect(bodyB.stats.totalSessions).toBe(1)
    expect(bodyA.stats).not.toEqual(bodyB.stats)
    expect(bodyA.recentSessions[0]?.id).toBe(
      '11111111-1111-4111-8111-111111111111',
    )
    expect(bodyB.recentSessions[0]?.id).toBe(
      '22222222-2222-4222-8222-222222222222',
    )
  })

  it('returns an honest empty state for a user with no sessions', async () => {
    mockDashboardDatabase()

    const response = await invoke()

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({
      stats: {
        sessionsThisWeek: 0,
        totalSessions: 0,
        completedSessions: 0,
        messagesCount: 0,
        messagesThisWeek: 0,
        totalPracticeMinutes: 0,
        totalPracticeHours: 0,
        progressScore: null,
      },
      practice: {
        seconds: 0,
        minutes: 0,
        hours: 0,
        timedSessions: 0,
        basis: 'sessions.started_at/ended_at',
      },
      progress: null,
      recentSessions: [],
      securityLevel: 'session-authenticated',
      security: {
        posture: 'session-authenticated',
        authentication: 'session',
        sessionRequired: true,
        dataStore: 'postgres',
        complianceClaims: [],
      },
      user: {
        id: THERAPIST_A,
        email: 'auth0|fixture-a@example.invalid',
        role: 'therapist',
      },
    })
  })

  it('returns 503 with Retry-After and no-store when the database is unavailable', async () => {
    mockDashboardDatabase({
      failOnSql: 'AS total_sessions',
      failError: Object.assign(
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
      error: 'Dashboard is temporarily unavailable',
    })
    expect(text).not.toMatch(/SELECT|sessions|Database connection/i)
  })

  it('returns a generic 500 that never leaks SQL or database error details', async () => {
    mockDashboardDatabase({
      failOnSql: 'AS total_sessions',
      failError: new Error(
        'column "secret" does not exist: SELECT * FROM sessions',
      ),
    })

    const response = await invoke()

    expect(response.status).toBe(500)
    expect(response.headers.get('cache-control')).toBe('no-store')
    const text = await response.text()
    expect(JSON.parse(text)).toEqual({ error: 'Internal server error' })
    expect(text).not.toMatch(/SELECT|sessions|column/i)
  })

  it('contains no hardcoded dashboard literals in the route or service source', () => {
    const routeSource = readFileSync(
      new URL('../../dashboard.ts', import.meta.url),
      'utf8',
    )
    const serviceSource = readFileSync(
      new URL('../../../../lib/dashboard/read.ts', import.meta.url),
      'utf8',
    )

    for (const source of [routeSource, serviceSource]) {
      expect(source).not.toMatch(/['"]hipaa['"]/i)
      expect(source).not.toMatch(/\b12\.5\b/)
      expect(source).not.toMatch(/\b85\b/)
      expect(source).not.toMatch(/sessionsThisWeek\s*:\s*3\b/)
    }
  })
})
