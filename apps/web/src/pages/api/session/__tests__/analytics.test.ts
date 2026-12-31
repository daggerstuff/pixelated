import type { APIContext } from 'astro'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { getSession } from '../../../../lib/auth/session'
import { GET, POST } from '../analytics'

const state = vi.hoisted(() => ({
  writes: [] as unknown[][],
  statements: [] as string[],
  failOnInsertNumber: 0,
  query: vi.fn(),
  release: vi.fn(),
}))
vi.mock('../../../../lib/auth/session', () => ({ getSession: vi.fn() }))
vi.mock('../../../../lib/auth/internal-identity', () => ({
  resolveInternalUserId: async (principal: { id?: string } | null) =>
    principal?.id ?? null,
}))
vi.mock('../../../../lib/db', () => ({
  // The route must acquire through acquireClient(); mocking getPool() instead
  // would let a reverted direct borrow pass this suite unnoticed.
  acquireClient: async () => state,
  isDatabaseUnavailableError: () => false,
}))
vi.mock('pg', () => ({
  Pool: class {
    async connect() {
      return state
    }
  },
}))

/**
 * `sessions.id` is a uuid column and the route validates the shape before any
 * statement runs, so fixtures that must pass the guard use real UUIDs. The
 * malformed-identifier group at the bottom asserts the `400` response.
 */
const OWN_SESSION_ID = '7a62430b-a01a-4eaf-8eb8-517e70ffb20d'
const FOREIGN_SESSION_ID = '3b9f2e18-5c47-4a0d-8f6e-91d2c4b7a830'

const context = (
  method: string,
  sessionId: string,
  body?: unknown,
): APIContext =>
  ({
    request: new Request(
      `http://localhost/api/session/analytics?sessionId=${sessionId}&therapistId=victim`,
      {
        method,
        ...(body === undefined
          ? {}
          : {
              body: JSON.stringify(body),
              headers: { 'Content-Type': 'application/json' },
            }),
      },
    ),
  }) as APIContext

const login = (role = 'therapist') =>
  vi
    .mocked(getSession)
    .mockResolvedValue({ user: { id: 'owner', role } } as Awaited<
      ReturnType<typeof getSession>
    >)

const payload = (sessionId: string) => ({
  sessionId,
  analyticsData: {
    sessionMetrics: [{ metricName: 'duration', metricValue: 42 }],
    skillProgress: [],
  },
})
beforeEach(() => {
  login()
  state.writes = []
  state.statements = []
  state.failOnInsertNumber = 0
  state.query.mockImplementation(
    async (sql: string, values: unknown[] = []) => {
      state.statements.push(sql)
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
        return { rows: [], rowCount: 0 }
      }
      if (sql.includes('FROM sessions')) {
        const owner = values[0] === OWN_SESSION_ID ? 'owner' : 'victim'
        const scoped = /therapist_id\s*=/.test(sql)
        const rows =
          scoped && values[1] !== owner ? [] : [{ therapist_id: owner }]
        return { rows, rowCount: rows.length }
      }
      if (sql.includes('INSERT INTO session_analytics')) {
        if (
          state.failOnInsertNumber > 0 &&
          state.writes.length + 1 === state.failOnInsertNumber
        ) {
          throw new Error('insert failed')
        }
        state.writes.push(values)
        return { rows: [], rowCount: 1 }
      }
      return {
        rows: [
          {
            metric_name: 'duration',
            metric_value: 42,
            metric_category: 'session',
            recorded_at: '2026-01-01T00:00:00Z',
            metadata: {},
          },
        ],
        rowCount: 1,
      }
    },
  )
})
describe('analytics owner boundary', () => {
  it.each(['GET', 'POST'])('rejects unauthenticated %s', async (method) => {
    vi.mocked(getSession).mockResolvedValue(null)
    const response = await (method === 'GET'
      ? GET(context(method, OWN_SESSION_ID))
      : POST(context(method, OWN_SESSION_ID, payload(OWN_SESSION_ID))))
    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({ error: 'Authentication required' })
    expect(state.writes).toEqual([])
  })
  it.each(
    ['therapist', 'admin', 'supervisor'].flatMap((role) =>
      ['GET', 'POST'].map((method) => [role, method]),
    ),
  )('denies foreign %s %s', async (role, method) => {
    login(role)
    const response = await (method === 'GET'
      ? GET(context(method, FOREIGN_SESSION_ID))
      : POST(context(method, FOREIGN_SESSION_ID, payload(FOREIGN_SESSION_ID))))
    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: 'Session not found' })
    expect(state.writes).toEqual([])
  })
  it('preserves own analytics read/write contract', async () => {
    const saved = await POST(
      context('POST', OWN_SESSION_ID, payload(OWN_SESSION_ID)),
    )
    expect(saved.status).toBe(200)
    expect(await saved.json()).toEqual({
      success: true,
      sessionId: OWN_SESSION_ID,
    })
    expect(state.writes).toHaveLength(1)
    expect(state.writes[0].slice(0, 3)).toEqual([
      OWN_SESSION_ID,
      'duration',
      42,
    ])
    const response = await GET(context('GET', OWN_SESSION_ID))
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      sessionId: OWN_SESSION_ID,
      analyticsData: {
        sessionMetrics: [{ metricName: 'duration', metricValue: 42 }],
        skillProgress: [],
      },
    })
  })

  it('writes every analytics row inside one transaction in statement order', async () => {
    const response = await POST(
      context('POST', OWN_SESSION_ID, {
        sessionId: OWN_SESSION_ID,
        analyticsData: {
          sessionMetrics: [
            { metricName: 'duration', metricValue: 42 },
            { metricName: 'engagement', metricValue: 7 },
          ],
          skillProgress: [{ skill: 'Empathy', score: 88 }],
        },
      }),
    )

    expect(response.status).toBe(200)
    expect(state.statements[0]).toBe('BEGIN')
    expect(state.statements.at(-1)).toBe('COMMIT')
    expect(
      state.statements.filter((sql) =>
        sql.includes('INSERT INTO session_analytics'),
      ),
    ).toHaveLength(3)
    expect(state.statements).not.toContain('ROLLBACK')
    expect(state.writes).toHaveLength(3)
  })

  it('rolls back the whole analytics batch when a later insert fails', async () => {
    state.failOnInsertNumber = 2

    const response = await POST(
      context('POST', OWN_SESSION_ID, {
        sessionId: OWN_SESSION_ID,
        analyticsData: {
          sessionMetrics: [
            { metricName: 'duration', metricValue: 42 },
            { metricName: 'engagement', metricValue: 7 },
          ],
          skillProgress: [],
        },
      }),
    )

    expect(response.status).toBe(500)
    expect(state.statements).toContain('BEGIN')
    expect(state.statements).toContain('ROLLBACK')
    expect(state.statements).not.toContain('COMMIT')
  })
})

describe('analytics malformed identifier', () => {
  const MALFORMED_SESSION_ID = 'not-a-uuid'

  const expectInvalidRequest = async (response: Response) => {
    expect(response.status).toBe(400)
    expect(response.headers.get('Retry-After')).toBeNull()
    expect(await response.json()).toEqual({
      error: 'Invalid sessionId: expected a UUID',
      code: 'LEGACY_SESSION_INVALID_REQUEST',
    })
    expect(state.writes).toEqual([])
  }

  it('answers 400 for a non-UUID sessionId on POST', async () => {
    const response = await POST(
      context('POST', MALFORMED_SESSION_ID, payload(MALFORMED_SESSION_ID)),
    )

    await expectInvalidRequest(response)
  })

  it('answers 400 for a non-UUID sessionId on GET', async () => {
    const response = await GET(context('GET', MALFORMED_SESSION_ID))

    await expectInvalidRequest(response)
  })

  it('answers 400 for a malformed id even when analyticsData is invalid', async () => {
    // The identifier is classified before the payload shape is judged.
    const response = await POST(
      context('POST', MALFORMED_SESSION_ID, {
        sessionId: MALFORMED_SESSION_ID,
      }),
    )

    await expectInvalidRequest(response)
  })
})
