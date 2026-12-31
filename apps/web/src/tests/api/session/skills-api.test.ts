import type { APIContext } from 'astro'
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'

import { AstroCookies } from '../../../../../../node_modules/astro/dist/core/cookies/cookies.js'
import { getSession } from '../../../lib/auth/session'
import { initializeDatabase } from '../../../lib/db'
import { POST, GET } from '../../../pages/api/session/skills'

type MockPoolClient = {
  query: ReturnType<typeof vi.fn<QueryFn>>
  release: ReturnType<typeof vi.fn>
}

type QueryFn = (
  query: string,
  values?: unknown[],
) => Promise<{
  rowCount?: number
  rows?: unknown[]
}>

type SkillRecord = Record<string, number>

type SkillsPostRequest = {
  sessionId?: string
  therapistId?: string
  skillScores?: SkillRecord
}

type PostSuccessResponse = {
  success: true
  sessionId: string
  therapistId: string
}

type ErrorResponse = {
  error: string
}

type SessionSkillsResponse = {
  sessionId: string
  skillScores: SkillRecord
}

type TherapistSkillRow = {
  skill_name: string
  skill_category: string
  current_score: number
  practice_sessions: number
  last_practiced: string
  created_at: string
}

type TherapistSkillsResponse = {
  therapistId: string
  skills: TherapistSkillRow[]
}

const OWN_SESSION_ID = '7a62430b-a01a-4eaf-8eb8-517e70ffb20d'
const FOREIGN_SESSION_ID = '3b9f2e18-5c47-4a0d-8f6e-91d2c4b7a830'
const MISSING_SESSION_ID = 'f1c0d0d4-6f0a-4e2c-9c56-2d5b1a0e7c11'
const MALFORMED_SESSION_ID = 'not-a-uuid'
const INVALID_REQUEST_CODE = 'LEGACY_SESSION_INVALID_REQUEST'

const mockClient: MockPoolClient = {
  query: vi.fn<QueryFn>(),
  release: vi.fn(),
}

const { mockConnect } = vi.hoisted(() => ({
  // A fresh object per connect keeps lib/db's pooled-client liveness probe out
  // of these handler assertions: it only probes a client the pool has already
  // handed out, and the shared query/release spies are what the assertions read.
  mockConnect: vi.fn(async () => ({
    query: mockClient.query,
    release: mockClient.release,
  })),
}))

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null

const parseResponseBody = async <T>(
  response: Response,
  isShape: (value: unknown) => value is T,
): Promise<T> => {
  const body = (await response.json()) as unknown
  if (!isShape(body)) {
    throw new Error(`Unexpected response shape: ${JSON.stringify(body)}`)
  }
  return body
}

const hasErrorResponse = (value: unknown): value is ErrorResponse =>
  isObject(value) && typeof value['error'] === 'string'

const hasPostSuccessResponse = (value: unknown): value is PostSuccessResponse =>
  isObject(value) &&
  typeof value['success'] === 'boolean' &&
  typeof value['sessionId'] === 'string' &&
  typeof value['therapistId'] === 'string'

const hasSessionSkillsResponse = (
  value: unknown,
): value is SessionSkillsResponse =>
  isObject(value) &&
  typeof value['sessionId'] === 'string' &&
  isObject(value['skillScores'])

const hasTherapistSkillRow = (value: unknown): value is TherapistSkillRow =>
  isObject(value) &&
  typeof value['skill_name'] === 'string' &&
  typeof value['skill_category'] === 'string' &&
  typeof value['current_score'] === 'number' &&
  typeof value['practice_sessions'] === 'number' &&
  typeof value['last_practiced'] === 'string' &&
  typeof value['created_at'] === 'string'

const hasTherapistSkillsResponse = (
  value: unknown,
): value is TherapistSkillsResponse =>
  isObject(value) &&
  typeof value['therapistId'] === 'string' &&
  Array.isArray(value['skills']) &&
  value['skills'].every(hasTherapistSkillRow)

const createRequestContext = (request: Request): APIContext => ({
  site: undefined,
  generator: 'test',
  clientAddress: '127.0.0.1',
  cookies: new AstroCookies(request, { warn: () => undefined }),
  session: undefined,
  cache: {
    enabled: false,
    set: () => undefined,
    tags: [],
    options: {},
    invalidate: async () => undefined,
  },
  request,
  url: new URL(request.url),
  originPathname: new URL(request.url).pathname,
  getActionResult: () => {
    throw new Error('not implemented in tests')
  },
  callAction: async () => {
    throw new Error('not implemented in tests')
  },
  params: {},
  props: {},
  redirect: (path: string, status = 302) =>
    new Response(null, { status, headers: { Location: path } }),
  rewrite: async () => new Response(null),
  locals: {
    requestId: 'test-request',
    timestamp: new Date().toISOString(),
    user: null,
    session: null,
  },
  preferredLocale: undefined,
  preferredLocaleList: undefined,
  currentLocale: undefined,
  isPrerendered: false,
  csp: undefined,
  logger: {
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  },
  routePattern: '/api/session/skills',
})

const createPostContext = (
  body: SkillsPostRequest,
): Parameters<typeof POST>[0] =>
  createRequestContext(
    new Request('http://localhost/api/session/skills', {
      method: 'POST',
      body: JSON.stringify(body),
      headers: {
        'Content-Type': 'application/json',
      },
    }),
  )

const createGetContext = (url: string): Parameters<typeof GET>[0] =>
  createRequestContext(new Request(url))

vi.mock('../../../lib/auth/session', () => ({ getSession: vi.fn() }))
vi.mock('../../../lib/auth/internal-identity', () => ({
  resolveInternalUserId: async (principal: { id?: string } | null) =>
    principal?.id ?? null,
}))

vi.mock('pg', () => ({
  Pool: class {
    // initializeDatabase() registers pool error/connect listeners.
    on() {
      return this
    }

    async connect() {
      return mockConnect()
    }
  },
}))

// lib/db requires initializeDatabase() before getPool() will return a pool
// (gate added 2026-08-26). With 'pg' mocked above this only constructs the
// mock pool and sets the module flag; no real connection is made.
initializeDatabase()

describe('Session Skills API', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(getSession).mockResolvedValue({
      user: { id: 'therapist-123', role: 'therapist' },
    } as Awaited<ReturnType<typeof getSession>>)
    mockClient.query.mockReset()
    mockClient.release.mockReset()
    mockConnect.mockReset()
  })

  afterEach(() => {
    vi.resetAllMocks()
  })

  describe('POST /api/session/skills', () => {
    it('should save skill scores with batched INSERT query', async () => {
      const skillScores = {
        'Active Listening': 85,
        'Empathy': 90,
        'Technical Skills': 75,
        'Interpersonal Communication': 80,
      }

      const mockRequest = {
        sessionId: OWN_SESSION_ID,
        therapistId: 'therapist-123',
        skillScores,
      }

      const mockClient = await mockConnect()
      mockClient.query.mockResolvedValueOnce({ rowCount: 0 }) // BEGIN
      mockClient.query.mockResolvedValueOnce({ rowCount: 1 }) // Session update
      mockClient.query.mockResolvedValueOnce({ rowCount: 4 }) // Batched insert
      mockClient.query.mockResolvedValueOnce({ rowCount: 0 }) // COMMIT

      const response = await POST(createPostContext(mockRequest))
      const responseBody = await parseResponseBody(
        response,
        hasPostSuccessResponse,
      )

      expect(response.status).toBe(200)
      expect(responseBody.success).toBe(true)
      expect(responseBody.sessionId).toBe(OWN_SESSION_ID)

      expect(mockClient.query).toHaveBeenNthCalledWith(1, 'BEGIN')
      // Verify session update query
      expect(mockClient.query).toHaveBeenNthCalledWith(
        2,
        expect.stringContaining('UPDATE sessions'),
        [JSON.stringify(skillScores), OWN_SESSION_ID, 'therapist-123'],
      )

      // Verify batched skill insert query
      expect(mockClient.query).toHaveBeenNthCalledWith(
        3,
        expect.stringContaining('INSERT INTO skill_development'),
        expect.arrayContaining([
          'therapist-123',
          'Active Listening',
          'interpersonal',
          85,
          1,
          'therapist-123',
          'Empathy',
          'interpersonal',
          90,
          1,
          'therapist-123',
          'Technical Skills',
          'technical',
          75,
          1,
          'therapist-123',
          'Interpersonal Communication',
          'interpersonal',
          80,
          1,
        ]),
      )
      expect(mockClient.query).toHaveBeenNthCalledWith(4, 'COMMIT')

      // BEGIN, one UPDATE, one batched INSERT, COMMIT (not N+1)
      expect(mockClient.query).toHaveBeenCalledTimes(4)
    })

    it('should handle skill category classification correctly', async () => {
      const skillScores = {
        'Active Listening': 85,
        'Technical Analysis': 75,
        'Interpersonal Skills': 80,
        'Therapeutic Intervention': 90,
      }

      const mockRequest = {
        sessionId: OWN_SESSION_ID,
        therapistId: 'therapist-123',
        skillScores,
      }

      const mockClient = await mockConnect()
      mockClient.query.mockResolvedValueOnce({ rowCount: 0 }) // BEGIN
      mockClient.query.mockResolvedValueOnce({ rowCount: 1 }) // Session update
      mockClient.query.mockResolvedValueOnce({ rowCount: 4 }) // Batched insert
      mockClient.query.mockResolvedValueOnce({ rowCount: 0 }) // COMMIT

      await POST(createPostContext(mockRequest))

      // Verify the batched query parameters include correct categories
      expect(mockClient.query).toHaveBeenNthCalledWith(
        3,
        expect.any(String),
        expect.arrayContaining([
          'therapist-123',
          'Active Listening',
          'interpersonal',
          85,
          1,
          'therapist-123',
          'Technical Analysis',
          'technical',
          75,
          1,
          'therapist-123',
          'Interpersonal Skills',
          'interpersonal',
          80,
          1,
          'therapist-123',
          'Therapeutic Intervention',
          'therapeutic',
          90,
          1,
        ]),
      )
    })

    it('should return 400 for missing required fields', async () => {
      const mockRequest = {
        sessionId: OWN_SESSION_ID,
        // Missing therapistId and skillScores
      }

      const response = await POST(createPostContext(mockRequest))
      const responseBody = await parseResponseBody(response, hasErrorResponse)

      expect(response.status).toBe(400)
      expect(responseBody.error).toBe(
        'Missing required fields: sessionId, skillScores',
      )
    })

    it('should return 404 for session not found', async () => {
      const mockRequest = {
        sessionId: MISSING_SESSION_ID,
        therapistId: 'therapist-123',
        skillScores: { 'Test Skill': 50 },
      }

      const mockClient = await mockConnect()
      mockClient.query.mockResolvedValueOnce({ rowCount: 0 }) // BEGIN
      mockClient.query.mockResolvedValueOnce({ rowCount: 0 }) // Session not found
      mockClient.query.mockResolvedValueOnce({ rowCount: 0 }) // ROLLBACK

      const response = await POST(createPostContext(mockRequest))
      const responseBody = await parseResponseBody(response, hasErrorResponse)

      expect(response.status).toBe(404)
      expect(responseBody.error).toBe('Session not found')
      expect(mockClient.query).toHaveBeenLastCalledWith('ROLLBACK')
    })

    it('should handle empty skill scores gracefully', async () => {
      const mockRequest = {
        sessionId: OWN_SESSION_ID,
        therapistId: 'therapist-123',
        skillScores: {},
      }

      const mockClient = await mockConnect()
      mockClient.query.mockResolvedValueOnce({ rowCount: 0 }) // BEGIN
      mockClient.query.mockResolvedValueOnce({ rowCount: 1 }) // Session update
      mockClient.query.mockResolvedValueOnce({ rowCount: 0 }) // COMMIT

      const response = await POST(createPostContext(mockRequest))
      const responseBody = await parseResponseBody(
        response,
        hasPostSuccessResponse,
      )

      expect(response.status).toBe(200)
      expect(responseBody.success).toBe(true)

      // BEGIN, session update, COMMIT — no skill insert
      expect(mockClient.query).toHaveBeenCalledTimes(3)
      expect(mockClient.query).not.toHaveBeenCalledWith(
        expect.stringContaining('INSERT INTO skill_development'),
        expect.anything(),
      )
    })

    it('should roll back the session update when the skill insert fails', async () => {
      const mockRequest = {
        sessionId: OWN_SESSION_ID,
        therapistId: 'therapist-123',
        skillScores: { 'Test Skill': 50 },
      }

      const mockClient = await mockConnect()
      mockClient.query.mockImplementation(async (sql: string) => {
        if (sql === 'BEGIN' || sql === 'ROLLBACK') return { rowCount: 0 }
        if (sql.includes('UPDATE sessions')) return { rowCount: 1 }
        if (sql.includes('INSERT INTO skill_development')) {
          throw new Error('insert failed')
        }
        throw new Error(`unexpected statement: ${sql}`)
      })

      const response = await POST(createPostContext(mockRequest))
      const responseBody = await parseResponseBody(response, hasErrorResponse)

      expect(response.status).toBe(500)
      expect(responseBody.error).toBe('Internal server error')
      const statements = mockClient.query.mock.calls.map(([sql]) => sql)
      expect(statements[0]).toBe('BEGIN')
      expect(statements).toContain('ROLLBACK')
      expect(statements).not.toContain('COMMIT')
      expect(mockClient.release).toHaveBeenCalledWith()
    })

    it('should handle database errors', async () => {
      const mockRequest = {
        sessionId: OWN_SESSION_ID,
        therapistId: 'therapist-123',
        skillScores: { 'Test Skill': 50 },
      }

      const mockClient = await mockConnect()
      mockClient.query.mockRejectedValueOnce(new Error('Database error'))
      mockClient.query.mockResolvedValueOnce({ rowCount: 0 })

      const response = await POST(createPostContext(mockRequest))
      const responseBody = await parseResponseBody(response, hasErrorResponse)

      expect(response.status).toBe(500)
      expect(responseBody.error).toBe('Internal server error')
    })
  })

  describe('GET /api/session/skills', () => {
    it('should retrieve skill scores from specific session', async () => {
      const mockRequest = {
        url: `http://localhost:3000/api/session/skills?sessionId=${OWN_SESSION_ID}`,
      }

      const mockClient = await mockConnect()
      mockClient.query.mockResolvedValueOnce({
        rowCount: 1,
        rows: [
          {
            skill_scores: { 'Active Listening': 85, 'Empathy': 90 },
          },
        ],
      })

      const response = await GET(createGetContext(mockRequest.url))
      const responseBody = await parseResponseBody(
        response,
        hasSessionSkillsResponse,
      )

      expect(response.status).toBe(200)
      expect(responseBody.sessionId).toBe(OWN_SESSION_ID)
      expect(responseBody.skillScores).toEqual({
        'Active Listening': 85,
        'Empathy': 90,
      })
    })

    it("should retrieve therapist's skill development history", async () => {
      const mockRequest = {
        url: 'http://localhost:3000/api/session/skills?therapistId=therapist-123',
      }

      const mockClient = await mockConnect()
      mockClient.query.mockResolvedValueOnce({
        rowCount: 2,
        rows: [
          {
            skill_name: 'Active Listening',
            skill_category: 'therapeutic',
            current_score: 85,
            practice_sessions: 5,
            last_practiced: '2025-01-01T10:00:00Z',
            created_at: '2025-01-01T09:00:00Z',
          },
          {
            skill_name: 'Empathy',
            skill_category: 'therapeutic',
            current_score: 90,
            practice_sessions: 3,
            last_practiced: '2025-01-02T10:00:00Z',
            created_at: '2025-01-02T09:00:00Z',
          },
        ],
      })

      const response = await GET(createGetContext(mockRequest.url))
      const responseBody = await parseResponseBody(
        response,
        hasTherapistSkillsResponse,
      )

      expect(response.status).toBe(200)
      expect(responseBody.therapistId).toBe('therapist-123')
      expect(responseBody.skills).toHaveLength(2)
      expect(responseBody?.skills[0].skill_name).toBe('Active Listening')
    })

    it('should return 400 for missing parameters', async () => {
      const mockRequest = {
        url: 'http://localhost:3000/api/session/skills',
      }

      const response = await GET(createGetContext(mockRequest.url))
      const responseBody = await parseResponseBody(response, hasErrorResponse)

      expect(response.status).toBe(400)
      expect(responseBody.error).toBe(
        'Missing sessionId or therapistId parameter',
      )
    })

    it('should return 404 for session not found', async () => {
      const mockRequest = {
        url: `http://localhost:3000/api/session/skills?sessionId=${MISSING_SESSION_ID}`,
      }

      const mockClient = await mockConnect()
      mockClient.query.mockResolvedValueOnce({ rowCount: 0 })

      const response = await GET(createGetContext(mockRequest.url))
      const responseBody = await parseResponseBody(response, hasErrorResponse)

      expect(response.status).toBe(404)
      expect(responseBody.error).toBe('Session not found')
    })

    it('should handle database errors', async () => {
      const mockRequest = {
        url: `http://localhost:3000/api/session/skills?sessionId=${OWN_SESSION_ID}`,
      }

      const mockClient = await mockConnect()
      mockClient.query.mockRejectedValueOnce(new Error('Database error'))

      const response = await GET(createGetContext(mockRequest.url))
      const responseBody = await parseResponseBody(response, hasErrorResponse)

      expect(response.status).toBe(500)
      expect(responseBody.error).toBe('Internal server error')
    })
  })

  describe('skills malformed identifier', () => {
    const expectInvalidRequest = async (response: Response) => {
      expect(response.status).toBe(400)
      expect(await response.json()).toEqual({
        error: 'Invalid sessionId: expected a UUID',
        code: INVALID_REQUEST_CODE,
      })
      expect(mockConnect).not.toHaveBeenCalled()
    }

    it('answers 400 for a non-UUID sessionId on POST before acquiring a client', async () => {
      const response = await POST(
        createPostContext({
          sessionId: MALFORMED_SESSION_ID,
          skillScores: { Empathy: 80 },
        }),
      )

      await expectInvalidRequest(response)
    })

    it('answers 400 for a non-UUID sessionId on GET before acquiring a client', async () => {
      const response = await GET(
        createGetContext(
          `http://localhost:3000/api/session/skills?sessionId=${MALFORMED_SESSION_ID}`,
        ),
      )

      await expectInvalidRequest(response)
    })
  })
})

describe('skills owner boundary', () => {
  beforeEach(() => {
    vi.mocked(getSession).mockResolvedValue({
      user: { id: 'owner', role: 'admin' },
    } as Awaited<ReturnType<typeof getSession>>)
    mockConnect.mockResolvedValue(mockClient)
    mockClient.query.mockReset()
  })

  it.each([null, [], 'invalid', 42, true].map((body) => ({ body })))(
    'rejects non-object JSON payload $body',
    async ({ body }) => {
      const response = await POST(
        createRequestContext(
          new Request('http://localhost/api/session/skills', {
            method: 'POST',
            body: JSON.stringify(body),
            headers: { 'Content-Type': 'application/json' },
          }),
        ),
      )
      expect(response.status).toBe(400)
      expect(await response.json()).toEqual({ error: 'Invalid payload' })
      expect(mockClient.query).not.toHaveBeenCalled()
    },
  )

  it.each(['GET', 'POST'])('rejects unauthenticated %s', async (method) => {
    vi.mocked(getSession).mockResolvedValue(null)
    mockClient.query.mockResolvedValue({
      rowCount: 1,
      rows: [{ skill_scores: { Empathy: 90 } }],
    })
    const response =
      method === 'GET'
        ? await GET(
            createGetContext(
              `http://localhost/api/session/skills?sessionId=${FOREIGN_SESSION_ID}`,
            ),
          )
        : await POST(
            createPostContext({
              sessionId: FOREIGN_SESSION_ID,
              therapistId: 'victim',
              skillScores: {},
            }),
          )
    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({ error: 'Authentication required' })
  })

  it.each(['GET', 'POST'])(
    'denies cross-owner %s without leaking or changing skills',
    async (method) => {
      let changed = false
      mockClient.query.mockImplementation(async (sql, values = []) => {
        const scoped = /therapist_id\s*=/.test(sql) && values.includes('owner')
        if (sql.includes('UPDATE sessions') && !scoped) changed = true
        return scoped
          ? { rowCount: 0, rows: [] }
          : { rowCount: 1, rows: [{ skill_scores: { private: 99 } }] }
      })
      const response =
        method === 'GET'
          ? await GET(
              createGetContext(
                `http://localhost/api/session/skills?sessionId=${FOREIGN_SESSION_ID}`,
              ),
            )
          : await POST(
              createPostContext({
                sessionId: FOREIGN_SESSION_ID,
                therapistId: 'victim',
                skillScores: {},
              }),
            )
      expect(response.status).toBe(404)
      expect(await response.json()).toEqual({ error: 'Session not found' })
      expect(changed).toBe(false)
    },
  )

  it('uses authenticated owner for history even with a spoofed therapistId', async () => {
    mockClient.query.mockImplementation(async (_sql, values) => ({
      rowCount: 1,
      rows: [{ skill_name: values?.[0] === 'owner' ? 'own' : 'private' }],
    }))
    const response = await GET(
      createGetContext(
        'http://localhost/api/session/skills?therapistId=victim',
      ),
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      therapistId: 'owner',
      skills: [{ skill_name: 'own' }],
    })
  })

  it('attributes own-session writes to authenticated owner despite spoofed therapistId', async () => {
    const written: unknown[][] = []
    mockClient.query.mockImplementation(async (sql, values = []) => {
      if (sql.includes('INSERT INTO skill_development')) written.push(values)
      return { rowCount: 1, rows: [] }
    })
    const response = await POST(
      createPostContext({
        sessionId: OWN_SESSION_ID,
        therapistId: 'victim',
        skillScores: { Empathy: 80 },
      }),
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      success: true,
      sessionId: OWN_SESSION_ID,
      therapistId: 'owner',
    })
    expect(written[0][0]).toBe('owner')
  })
})
