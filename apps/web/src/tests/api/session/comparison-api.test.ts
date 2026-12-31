import type { APIContext } from 'astro'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { getSession } from '../../../lib/auth/session'
import { GET, POST } from '../../../pages/api/session/comparison'

const state = vi.hoisted(() => {
  process.env['DATABASE_URL'] ??= 'postgres://test:test@localhost/test'
  const hoistedState: {
    writes: unknown[][]
    comparisonId: number | string
    query: ReturnType<typeof vi.fn>
    release: ReturnType<typeof vi.fn>
  } = {
    writes: [],
    comparisonId: 42,
    query: vi.fn(),
    release: vi.fn(),
  }
  return hoistedState
})
vi.mock('../../../lib/auth/session', () => ({ getSession: vi.fn() }))
vi.mock('../../../lib/auth/internal-identity', () => ({
  resolveInternalUserId: async (principal: { id?: string } | null) =>
    principal?.id ?? null,
}))
vi.mock('../../../lib/db', () => ({
  acquireClient: async () => state,
  isDatabaseUnavailableError: () => false,
}))

/**
 * `sessions.id` is a uuid column and the route validates the shape before any
 * statement runs, so fixtures that must pass the guard use real UUIDs. The
 * malformed-identifier group at the bottom asserts the `400` response.
 */
const OWN_SESSION_ID = '7a62430b-a01a-4eaf-8eb8-517e70ffb20d'
const PREVIOUS_SESSION_ID = 'f1c0d0d4-6f0a-4e2c-9c56-2d5b1a0e7c11'
const FOREIGN_SESSION_ID = '3b9f2e18-5c47-4a0d-8f6e-91d2c4b7a830'
const OWNED_SESSION_IDS = [OWN_SESSION_ID, PREVIOUS_SESSION_ID]

const context = (
  method: string,
  sessionId: string,
  body?: unknown,
): APIContext =>
  ({
    request: new Request(
      `http://localhost/api/session/comparison?sessionId=${sessionId}&therapistId=victim`,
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

const payload = (
  currentSessionId = OWN_SESSION_ID,
  previousSessionId: string | undefined = PREVIOUS_SESSION_ID,
) => ({
  therapistId: 'victim',
  currentSessionId,
  previousSessionId,
  improvementScore: 5,
  metrics: { empathy: 80 },
})
beforeEach(() => {
  login()
  state.writes = []
  state.comparisonId = 42
  state.query.mockImplementation(
    async (sql: string, values: unknown[] = []) => {
      if (sql.includes('INSERT INTO session_comparisons')) {
        state.writes.push(values)
        return { rows: [{ id: state.comparisonId }], rowCount: 1 }
      }
      if (sql.includes('FROM sessions')) {
        const owner = OWNED_SESSION_IDS.includes(String(values[0]))
          ? 'owner'
          : 'victim'
        const scoped = /therapist_id\s*=/.test(sql)
        const rows =
          !scoped || values[1] === owner
            ? [{ id: values[0], therapist_id: owner }]
            : []
        return { rows, rowCount: rows.length }
      }
      const scoped = /sc.therapist_id\s*=/.test(sql) && values.includes('owner')
      const rows =
        scoped && values[0] === FOREIGN_SESSION_ID
          ? []
          : [
              {
                id: 42,
                therapist_id: scoped ? 'owner' : 'victim',
                current_session_id: scoped
                  ? OWN_SESSION_ID
                  : FOREIGN_SESSION_ID,
                improvement_score: 5,
                comparison_metrics: {},
              },
            ]
      return { rows, rowCount: rows.length }
    },
  )
})
describe('comparison owner boundary', () => {
  it.each([null, [], 'invalid', 42, true].map((body) => ({ body })))(
    'rejects non-object JSON payload $body',
    async ({ body }) => {
      const response = await POST(context('POST', OWN_SESSION_ID, body))
      expect(response.status).toBe(400)
      expect(await response.json()).toEqual({ error: 'Invalid payload' })
      expect(state.writes).toEqual([])
    },
  )

  it.each(['GET', 'POST'])('rejects unauthenticated %s', async (method) => {
    vi.mocked(getSession).mockResolvedValue(null)
    const response = await (method === 'GET'
      ? GET(context(method, OWN_SESSION_ID))
      : POST(context(method, OWN_SESSION_ID, payload())))
    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({ error: 'Authentication required' })
    expect(state.writes).toEqual([])
  })
  it.each([
    [FOREIGN_SESSION_ID, PREVIOUS_SESSION_ID],
    [OWN_SESSION_ID, FOREIGN_SESSION_ID],
  ])(
    'denies foreign current/previous session %s %s',
    async (current, previous) => {
      const response = await POST(
        context('POST', current, payload(current, previous)),
      )
      expect(response.status).toBe(404)
      expect(await response.json()).toEqual({ error: 'Session not found' })
      expect(state.writes).toEqual([])
    },
  )
  it.each([PREVIOUS_SESSION_ID, undefined])(
    'saves own comparison with optional previous %s',
    async (previous) => {
      const body = { ...payload(), previousSessionId: previous }
      const response = await POST(context('POST', OWN_SESSION_ID, body))
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({
        success: true,
        comparisonId: 42,
        therapistId: 'owner',
        currentSessionId: OWN_SESSION_ID,
      })
      expect(state.writes).toEqual([
        [
          'owner',
          OWN_SESSION_ID,
          previous ?? null,
          5,
          JSON.stringify(body.metrics),
        ],
      ])
    },
  )
  it('passes a string comparison id through as returned', async () => {
    state.comparisonId = 'saved'
    const response = await POST(context('POST', OWN_SESSION_ID, payload()))
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ comparisonId: 'saved' })
  })
  it('does not expose foreign comparisons by session ID', async () => {
    const response = await GET(context('GET', FOREIGN_SESSION_ID))
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      therapistId: 'owner',
      comparisons: [],
    })
  })
  it.each([OWN_SESSION_ID, ''])(
    'filters GET by authenticated owner with spoofed therapistId (%s)',
    async (id) => {
      const response = await GET(context('GET', id))
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({
        therapistId: 'owner',
        comparisons: [
          {
            id: 42,
            therapistId: 'owner',
            currentSessionId: OWN_SESSION_ID,
            trend: 'improving',
          },
        ],
      })
    },
  )
})

describe('comparison malformed identifier', () => {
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

  it('answers 400 for a non-UUID currentSessionId on POST', async () => {
    const response = await POST(
      context(
        'POST',
        MALFORMED_SESSION_ID,
        payload(MALFORMED_SESSION_ID, PREVIOUS_SESSION_ID),
      ),
    )

    await expectInvalidRequest(response)
  })

  it('answers 400 for a non-UUID previousSessionId on POST', async () => {
    const response = await POST(
      context(
        'POST',
        OWN_SESSION_ID,
        payload(OWN_SESSION_ID, MALFORMED_SESSION_ID),
      ),
    )

    await expectInvalidRequest(response)
  })

  it('answers 400 for a non-UUID sessionId on GET', async () => {
    const response = await GET(context('GET', MALFORMED_SESSION_ID))

    await expectInvalidRequest(response)
  })

  it('answers 400 for a malformed id even when the rest of the body is invalid', async () => {
    // The identifier is classified before the required-field check rather than
    // after it.
    const response = await POST(
      context('POST', MALFORMED_SESSION_ID, {
        currentSessionId: MALFORMED_SESSION_ID,
      }),
    )

    await expectInvalidRequest(response)
  })
})
