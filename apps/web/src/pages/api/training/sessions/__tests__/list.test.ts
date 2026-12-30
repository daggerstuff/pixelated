import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { mockQuery, mockGetSession, mockResolveInternalUserId } = vi.hoisted(
  () => ({
    mockQuery: vi.fn(),
    mockGetSession: vi.fn(),
    mockResolveInternalUserId: vi.fn(),
  }),
)

vi.mock('@/lib/auth/session', () => ({ getSession: mockGetSession }))
vi.mock('@/lib/auth/internal-identity', () => ({
  resolveInternalUserId: mockResolveInternalUserId,
}))
vi.mock('@/lib/db', () => ({
  getPool: () => ({ query: mockQuery }),
  query: mockQuery,
  isDatabaseUnavailableError: (error: unknown) =>
    (error as { code?: string } | null)?.code === 'DB_UNAVAILABLE',
}))

import { GET } from '../index'

const USER_ID = '6cf52d73-8188-487f-a1c6-4ebc014328c0'
const WORKSPACE_ID = '00000000-0000-0000-0000-000000000001'

const invoke = () =>
  (GET as unknown as (value: object) => Promise<Response>)({
    request: new Request('http://localhost/api/training/sessions'),
  })

const actorRow = () => ({
  rows: [{ workspace_id: WORKSPACE_ID, role: 'trainee' }],
})

const row = (
  id: string,
  attempt: number,
  parent: string | null,
  createdAt: string,
  scenarioId = 'synthetic-missed-goal',
) => ({
  id,
  scenario_id: scenarioId,
  scenario_version: '2.0.0',
  attempt_number: attempt,
  parent_session_id: parent,
  state: 'active',
  created_at: new Date(createdAt),
  started_at: new Date(createdAt),
  ended_at: null,
})

beforeEach(() => {
  vi.clearAllMocks()
  mockGetSession.mockResolvedValue({
    user: { id: 'auth0|trainee', role: 'trainee' },
  })
  mockResolveInternalUserId.mockResolvedValue(USER_ID)
})

afterEach(() => {
  vi.useRealTimers()
})

describe('GET /api/training/sessions', () => {
  it('requires authentication', async () => {
    mockGetSession.mockResolvedValue(null)

    const response = await invoke()

    expect(response.status).toBe(401)
    expect(mockQuery).not.toHaveBeenCalled()
  })

  it('returns the caller workspace sessions newest first with attempt grouping', async () => {
    const rootId = '11111111-1111-4111-8111-111111111111'
    const attemptId = '22222222-2222-4222-8222-222222222222'
    const otherId = '33333333-3333-4333-8333-333333333333'
    mockQuery.mockResolvedValueOnce(actorRow()).mockResolvedValueOnce({
      rows: [
        row(
          otherId,
          1,
          null,
          '2026-12-29T11:00:00.000Z',
          'synthetic-asking-help',
        ),
        row(attemptId, 2, rootId, '2026-12-29T10:05:00.000Z'),
        row(rootId, 1, null, '2026-12-29T10:00:00.000Z'),
      ],
    })

    const response = await invoke()
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(
      body.sessions.map((s: { sessionId: string }) => s.sessionId),
    ).toEqual([otherId, attemptId, rootId])
    expect(body.sessions[0]).toMatchObject({
      sessionId: otherId,
      rootSessionId: otherId,
      attemptNumber: 1,
      parentSessionId: null,
      isLatestAttempt: true,
      scenarioTitle: 'Asking for help',
    })
    expect(body.sessions[1]).toMatchObject({
      sessionId: attemptId,
      rootSessionId: rootId,
      attemptNumber: 2,
      parentSessionId: rootId,
      isLatestAttempt: true,
    })
    expect(body.sessions[2]).toMatchObject({
      sessionId: rootId,
      rootSessionId: rootId,
      attemptNumber: 1,
      isLatestAttempt: false,
    })

    expect(body.attemptGroups).toHaveLength(2)
    expect(body.attemptGroups[0]).toMatchObject({
      rootSessionId: otherId,
      attemptCount: 1,
      latestAttemptNumber: 1,
    })
    expect(body.attemptGroups[1]).toMatchObject({
      rootSessionId: rootId,
      scenarioId: 'synthetic-missed-goal',
      attemptCount: 2,
      latestAttemptNumber: 2,
    })
    expect(
      body.attemptGroups[1].attempts.map(
        (attempt: { sessionId: string; attemptNumber: number }) => [
          attempt.sessionId,
          attempt.attemptNumber,
        ],
      ),
    ).toEqual([
      [rootId, 1],
      [attemptId, 2],
    ])

    const listQuery = mockQuery.mock.calls[1]
    expect(String(listQuery?.[0])).toContain('therapist_id = $1')
    expect(String(listQuery?.[0])).toContain('workspace_id = $2')
    expect(String(listQuery?.[0])).toContain("session_type = 'training'")
    expect(String(listQuery?.[0])).toContain(
      "(context->>'practice' = 'true' OR context->>'synthetic' = 'true')",
    )
    expect(String(listQuery?.[0])).toContain('ORDER BY created_at DESC')
    expect(listQuery?.[1]).toEqual([USER_ID, WORKSPACE_ID])
  })

  it('returns an honest empty list for a caller with no sessions', async () => {
    mockQuery
      .mockResolvedValueOnce(actorRow())
      .mockResolvedValueOnce({ rows: [] })

    const response = await invoke()
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body).toEqual({ sessions: [], attemptGroups: [] })
  })

  it('maps a database outage to 503 with Retry-After', async () => {
    mockQuery.mockRejectedValueOnce(
      Object.assign(new Error('Database connection could not be acquired'), {
        code: 'DB_UNAVAILABLE',
      }),
    )

    const response = await invoke()

    expect(response.status).toBe(503)
    expect(response.headers.get('retry-after')).toBe('1')
  })

  it('maps a stalled query to the 8s deadline 503', async () => {
    vi.useFakeTimers()
    mockResolveInternalUserId.mockReturnValue(new Promise(() => {}))

    const pending = invoke()
    await vi.advanceTimersByTimeAsync(8_000)
    const response = await pending

    expect(response.status).toBe(503)
    expect(response.headers.get('retry-after')).toBe('1')
  })
})
