import { beforeEach, describe, expect, it, vi } from 'vitest'

import { createFakeRetryDb, type FakeRetryDb } from './retry-route-fixtures'

const {
  mockQuery,
  mockTransaction,
  mockGetSession,
  mockResolveInternalUserId,
  mockWriteAuditEventStrict,
} = vi.hoisted(() => ({
  mockQuery: vi.fn(),
  mockTransaction: vi.fn(),
  mockGetSession: vi.fn(),
  mockResolveInternalUserId: vi.fn(),
  mockWriteAuditEventStrict: vi.fn(),
}))

vi.mock('@/lib/auth/session', () => ({ getSession: mockGetSession }))
vi.mock('@/lib/auth/internal-identity', () => ({
  resolveInternalUserId: mockResolveInternalUserId,
}))
vi.mock('@/lib/audit/postgres', () => ({
  resolveAuditWorkspace: vi.fn(),
  writeAuditEvent: vi.fn(),
  writeAuditEventStrict: mockWriteAuditEventStrict,
}))
vi.mock('@/lib/db', () => ({
  getPool: () => ({ query: mockQuery }),
  query: mockQuery,
  transaction: mockTransaction,
  isDatabaseUnavailableError: (error: unknown) =>
    (error as { code?: string } | null)?.code === 'DB_UNAVAILABLE',
}))

import { GET as getAttempts } from '../[sessionId]/attempts'
import { POST as postRetry } from '../[sessionId]/retry'

const OWNER_ID = '6cf52d73-8188-487f-a1c6-4ebc014328c0'
const OTHER_USER_ID = '2a1f7f0b-8c4c-4a5f-9a3b-6f5a1c2d3e4f'
const WORKSPACE_ID = '00000000-0000-0000-0000-000000000001'
const OTHER_WORKSPACE_ID = '00000000-0000-0000-0000-000000000002'
const ROOT_SESSION_ID = '7a62430b-a01a-4eaf-8eb8-517e70ffb20d'
const SCENARIO_ID = 'synthetic-meeting-discomfort'
const OPENING_CONTENT =
  'I have been dreading our team meetings lately. I have things I want to say, but when the room gets quiet and everyone looks at me, I just freeze.'

type RouteHandler = (value: object) => Promise<Response>

const invokeRetry = (sessionId = ROOT_SESSION_ID) =>
  (postRetry as unknown as RouteHandler)({
    request: new Request(
      `http://localhost/api/training/sessions/${sessionId}/retry`,
      { method: 'POST' },
    ),
    params: { sessionId },
  })

const invokeAttempts = (sessionId = ROOT_SESSION_ID) =>
  (getAttempts as unknown as RouteHandler)({
    request: new Request(
      `http://localhost/api/training/sessions/${sessionId}/attempts`,
    ),
    params: { sessionId },
  })

let db: FakeRetryDb
let actorRole = 'trainee'
let actorWorkspace = WORKSPACE_ID
let actorUserId = OWNER_ID

const seedRoot = () => {
  db.seedSession({
    id: ROOT_SESSION_ID,
    therapist_id: OWNER_ID,
    workspace_id: WORKSPACE_ID,
    scenario_id: SCENARIO_ID,
    scenario_version: '2.0.0',
    attempt_number: 1,
  })
  db.seedMessage({
    id: '11111111-1111-4111-8111-111111111111',
    session_id: ROOT_SESSION_ID,
    therapist_id: OWNER_ID,
    content: OPENING_CONTENT,
    author_role: 'client',
    scenario_turn_index: 0,
  })
}

const seedChain = (length: number) => {
  let parentId: string | null = null
  const ids: string[] = []
  for (let attempt = 1; attempt <= length; attempt += 1) {
    const id = `00000000-0000-4000-8000-0000000000${String(attempt).padStart(2, '0')}`
    ids.push(id)
    db.seedSession({
      id,
      therapist_id: OWNER_ID,
      workspace_id: WORKSPACE_ID,
      scenario_id: SCENARIO_ID,
      scenario_version: '2.0.0',
      attempt_number: attempt,
      parent_session_id: parentId,
    })
    if (attempt === 1) {
      db.seedMessage({
        id: '11111111-1111-4111-8111-111111111111',
        session_id: id,
        therapist_id: OWNER_ID,
        content: OPENING_CONTENT,
        author_role: 'client',
        scenario_turn_index: 0,
      })
    }
    parentId = id
  }
  return ids
}

beforeEach(() => {
  vi.clearAllMocks()
  db = createFakeRetryDb()
  seedRoot()
  actorRole = 'trainee'
  actorWorkspace = WORKSPACE_ID
  actorUserId = OWNER_ID
  mockGetSession.mockResolvedValue({
    user: { id: 'auth0|fixture-trainee', role: 'trainee' },
  })
  mockResolveInternalUserId.mockResolvedValue(OWNER_ID)
  mockWriteAuditEventStrict.mockResolvedValue(undefined)
  mockQuery.mockImplementation((sql: string, params?: unknown[]) => {
    if (/SELECT workspace_id, role FROM users WHERE id = \$1/.test(sql)) {
      return Promise.resolve({
        rows: [{ workspace_id: actorWorkspace, role: actorRole }],
        rowCount: 1,
      })
    }
    return db.query(sql, params)
  })
  mockTransaction.mockImplementation(
    async (
      callback: (client: { query: typeof mockQuery }) => Promise<unknown>,
    ) => callback({ query: mockQuery }),
  )
})

describe('training retry and attempts routes', () => {
  it('requires authentication before touching the database', async () => {
    mockGetSession.mockResolvedValue(null)

    const retryResponse = await invokeRetry()
    const attemptsResponse = await invokeAttempts()

    expect(retryResponse.status).toBe(401)
    expect(attemptsResponse.status).toBe(401)
    expect(await retryResponse.json()).toEqual({
      error: 'Authentication required',
    })
    expect(await attemptsResponse.json()).toEqual({
      error: 'Authentication required',
    })
    expect(mockTransaction).not.toHaveBeenCalled()
    expect(mockQuery).not.toHaveBeenCalled()
  })

  it('rejects malformed session ids with 400', async () => {
    const retryResponse = await invokeRetry('not-a-uuid')
    const attemptsResponse = await invokeAttempts('not-a-uuid')

    expect(retryResponse.status).toBe(400)
    expect(attemptsResponse.status).toBe(400)
    expect(mockTransaction).not.toHaveBeenCalled()
  })

  it('rejects roles outside the trainee journey with 403', async () => {
    for (const role of ['faculty', 'admin', 'patient', 'guest', '']) {
      actorRole = role

      const retryResponse = await invokeRetry()
      const attemptsResponse = await invokeAttempts()

      expect(retryResponse.status).toBe(403)
      expect(attemptsResponse.status).toBe(403)
      expect(await retryResponse.json()).toEqual({
        error: 'Trainee journey access required',
        code: 'forbidden-role',
      })
    }
    expect(mockTransaction).not.toHaveBeenCalled()
  })

  it('creates the next linked attempt with a copied opening, audit row, and journey event', async () => {
    db.setEventsTableExists(true)

    const response = await invokeRetry()
    const body = (await response.json()) as {
      sessionId: string
      parentSessionId: string
      rootSessionId: string
      attemptNumber: number
      scenarioId: string
      scenarioVersion: string
      state: string
      createdAt: string
      idempotentReplay: boolean
      scenario: {
        id: string
        version: string
        title: string
        contentClass: string
        clinicalClaim: boolean
      }
      openingMessage: {
        id: string
        content: string
        authorRole: string
        scenarioTurnIndex: number
      }
    }

    expect(response.status).toBe(201)
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    expect(body.sessionId).not.toBe(ROOT_SESSION_ID)
    expect(body.parentSessionId).toBe(ROOT_SESSION_ID)
    expect(body.rootSessionId).toBe(ROOT_SESSION_ID)
    expect(body.attemptNumber).toBe(2)
    expect(body.scenarioId).toBe(SCENARIO_ID)
    expect(body.scenarioVersion).toBe('2.0.0')
    expect(body.state).toBe('active')
    expect(body.idempotentReplay).toBe(false)
    expect(new Date(body.createdAt).toISOString()).toBe(body.createdAt)
    expect(body.scenario).toMatchObject({
      id: SCENARIO_ID,
      version: '2.0.0',
      title: 'Discomfort in a team meeting',
      contentClass: 'synthetic-training-only',
      clinicalClaim: false,
    })
    expect(body.openingMessage).toMatchObject({
      content: OPENING_CONTENT,
      authorRole: 'client',
      scenarioTurnIndex: 0,
    })

    const stored = db.sessions.get(body.sessionId)
    expect(stored).toMatchObject({
      therapist_id: OWNER_ID,
      workspace_id: WORKSPACE_ID,
      scenario_id: SCENARIO_ID,
      scenario_version: '2.0.0',
      attempt_number: 2,
      parent_session_id: ROOT_SESSION_ID,
    })
    expect(stored?.context['practice']).toBe(true)
    expect(stored?.context['synthetic']).toBe(true)
    expect(stored?.context['clientProfile']).toMatchObject({
      name: expect.any(String),
    })

    const openingRows = db.messages.filter(
      (message) => message.session_id === body.sessionId,
    )
    expect(openingRows).toHaveLength(1)
    expect(openingRows[0]).toMatchObject({
      content: OPENING_CONTENT,
      author_role: 'client',
      scenario_turn_index: 0,
      therapist_id: OWNER_ID,
    })

    expect(mockWriteAuditEventStrict).toHaveBeenCalledTimes(1)
    expect(mockWriteAuditEventStrict).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'TRAINING_RETRY_CREATED',
        userId: OWNER_ID,
        workspaceId: WORKSPACE_ID,
        severity: 'LOW',
        resourceType: 'training_session',
        resourceId: body.sessionId,
        status: 'success',
        metadata: {
          sessionId: body.sessionId,
          parentSessionId: ROOT_SESSION_ID,
          attemptNumber: 2,
          scenarioId: SCENARIO_ID,
        },
      }),
      expect.anything(),
    )

    expect(db.events).toHaveLength(2)
    expect(db.events[0]).toMatchObject({
      session_id: body.sessionId,
      workspace_id: WORKSPACE_ID,
      event_type: 'TRAINING_RETRY_CREATED',
      actor_user_id: OWNER_ID,
      metadata: {
        sessionId: body.sessionId,
        parentSessionId: ROOT_SESSION_ID,
        rootSessionId: ROOT_SESSION_ID,
        scenarioId: SCENARIO_ID,
        scenarioVersion: '2.0.0',
        attemptNumber: 2,
      },
    })
    expect(db.events[1]).toMatchObject({
      session_id: body.sessionId,
      workspace_id: WORKSPACE_ID,
      event_type: 'client_reply_sent',
      actor_user_id: OWNER_ID,
      metadata: {
        messageId: body.openingMessage.id,
        authorRole: 'client',
        scenarioTurnIndex: 0,
      },
    })
  })

  it('retries a practice-only session without the legacy synthetic flag', async () => {
    db.sessions.clear()
    db.messages.length = 0
    db.seedSession({
      id: ROOT_SESSION_ID,
      therapist_id: OWNER_ID,
      workspace_id: WORKSPACE_ID,
      scenario_id: SCENARIO_ID,
      scenario_version: '2.0.0',
      attempt_number: 1,
      context: { practice: true },
    })
    db.seedMessage({
      id: '11111111-1111-4111-8111-111111111111',
      session_id: ROOT_SESSION_ID,
      therapist_id: OWNER_ID,
      content: OPENING_CONTENT,
      author_role: 'client',
      scenario_turn_index: 0,
    })

    const response = await invokeRetry()

    expect(response.status).toBe(201)
    const body = (await response.json()) as { sessionId: string }
    expect(db.sessions.get(body.sessionId)?.context['practice']).toBe(true)
  })

  it('chains attempts and lists the chain in order from any attempt', async () => {
    db.setEventsTableExists(true)

    const second = (await (await invokeRetry(ROOT_SESSION_ID)).json()) as {
      sessionId: string
      attemptNumber: number
    }
    const third = (await (await invokeRetry(second.sessionId)).json()) as {
      sessionId: string
      attemptNumber: number
    }

    expect(second.attemptNumber).toBe(2)
    expect(third.attemptNumber).toBe(3)

    const response = await invokeAttempts(second.sessionId)
    const body = (await response.json()) as {
      sessionId: string
      rootSessionId: string
      attemptCount: number
      latestAttemptNumber: number
      maxAttempts: number
      attempts: Array<{
        sessionId: string
        attemptNumber: number
        parentSessionId: string | null
        isCurrent: boolean
        isLatestAttempt: boolean
        state: string
        createdAt: string
      }>
    }

    expect(response.status).toBe(200)
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    expect(body.sessionId).toBe(second.sessionId)
    expect(body.rootSessionId).toBe(ROOT_SESSION_ID)
    expect(body.attemptCount).toBe(3)
    expect(body.latestAttemptNumber).toBe(3)
    expect(body.maxAttempts).toBe(5)
    expect(
      body.attempts.map((attempt) => [
        attempt.sessionId,
        attempt.attemptNumber,
        attempt.parentSessionId,
      ]),
    ).toEqual([
      [ROOT_SESSION_ID, 1, null],
      [second.sessionId, 2, ROOT_SESSION_ID],
      [third.sessionId, 3, second.sessionId],
    ])
    expect(body.attempts.map((attempt) => attempt.isCurrent)).toEqual([
      false,
      true,
      false,
    ])
    expect(body.attempts.map((attempt) => attempt.isLatestAttempt)).toEqual([
      false,
      false,
      true,
    ])

    const fromRoot = (await (await invokeAttempts(ROOT_SESSION_ID)).json()) as {
      attempts: Array<{ sessionId: string; isCurrent: boolean }>
    }
    expect(fromRoot.attempts.map((attempt) => attempt.sessionId)).toEqual([
      ROOT_SESSION_ID,
      second.sessionId,
      third.sessionId,
    ])
    expect(fromRoot.attempts[0]?.isCurrent).toBe(true)
  })

  it('rejects a sixth attempt with 409 and creates no sixth session', async () => {
    db.setEventsTableExists(true)
    db.sessions.clear()
    db.messages.length = 0
    const ids = seedChain(5)
    const fifthId = ids[4] ?? ''

    const response = await invokeRetry(fifthId)
    const body = await response.json()

    expect(response.status).toBe(409)
    expect(body).toEqual({
      error: 'Training session attempt limit reached',
      code: 'attempt-limit-reached',
      maxAttempts: 5,
    })
    expect(db.sessions.size).toBe(5)
    expect(db.events).toHaveLength(0)
    expect(mockWriteAuditEventStrict).not.toHaveBeenCalled()

    const fromEarlier = await invokeRetry(ids[0] ?? '')
    expect(fromEarlier.status).toBe(409)
    expect(db.sessions.size).toBe(5)
  })

  it('rejects retrying a non-latest attempt without branching', async () => {
    db.setEventsTableExists(true)
    const second = (await (await invokeRetry(ROOT_SESSION_ID)).json()) as {
      sessionId: string
    }

    const response = await invokeRetry(ROOT_SESSION_ID)
    const body = await response.json()

    expect(response.status).toBe(409)
    expect(body).toEqual({
      error: 'Only the latest attempt can be retried',
      code: 'attempt-not-latest',
      latestAttemptNumber: 2,
    })
    expect(db.sessions.size).toBe(2)
    expect(db.events).toHaveLength(2)
    expect(second.sessionId).toBeTruthy()
  })

  it('returns 404 when the session scenario is not in the approved catalog', async () => {
    db.sessions.clear()
    db.seedSession({
      id: ROOT_SESSION_ID,
      therapist_id: OWNER_ID,
      workspace_id: WORKSPACE_ID,
      scenario_id: null,
      scenario_version: null,
      attempt_number: 1,
    })

    const response = await invokeRetry()
    const body = await response.json()

    expect(response.status).toBe(404)
    expect(body).toEqual({
      error: 'Scenario not found',
      code: 'scenario-not-found',
    })
    expect(db.sessions.size).toBe(1)
    expect(mockWriteAuditEventStrict).not.toHaveBeenCalled()
  })

  it('denies non-owner trainees and foreign-workspace callers', async () => {
    db.setEventsTableExists(true)

    actorUserId = OTHER_USER_ID
    mockResolveInternalUserId.mockResolvedValue(OTHER_USER_ID)
    const nonOwnerRetry = await invokeRetry()
    const nonOwnerAttempts = await invokeAttempts()

    expect(nonOwnerRetry.status).toBe(404)
    expect(nonOwnerAttempts.status).toBe(404)

    actorWorkspace = OTHER_WORKSPACE_ID
    const foreignRetry = await invokeRetry()
    const foreignAttempts = await invokeAttempts()

    expect(foreignRetry.status).toBe(404)
    expect(foreignAttempts.status).toBe(404)
    expect(db.sessions.size).toBe(1)
    expect(db.events).toHaveLength(0)
    expect(mockWriteAuditEventStrict).not.toHaveBeenCalled()

    const unknownAttempts = await invokeAttempts(
      '00000000-0000-4000-8000-0000000000ff',
    )
    expect(unknownAttempts.status).toBe(404)
  })

  it('maps database unavailability to a retryable 503', async () => {
    mockQuery.mockRejectedValue(
      Object.assign(new Error('Database unavailable'), {
        code: 'DB_UNAVAILABLE',
      }),
    )

    const retryResponse = await invokeRetry()
    const attemptsResponse = await invokeAttempts()

    expect(retryResponse.status).toBe(503)
    expect(retryResponse.headers.get('Retry-After')).toBe('1')
    expect(attemptsResponse.status).toBe(503)
    expect(attemptsResponse.headers.get('Retry-After')).toBe('1')
  })
})
