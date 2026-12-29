import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  createFakeFacultyDb,
  type FakeFacultyDb,
} from './faculty-route-fixtures'

const {
  mockQuery,
  mockTransaction,
  mockGetSession,
  mockResolveInternalUserId,
  mockWriteAuditEvent,
  mockWriteAuditEventStrict,
} = vi.hoisted(() => ({
  mockQuery: vi.fn(),
  mockTransaction: vi.fn(),
  mockGetSession: vi.fn(),
  mockResolveInternalUserId: vi.fn(),
  mockWriteAuditEvent: vi.fn(),
  mockWriteAuditEventStrict: vi.fn(),
}))

vi.mock('@/lib/auth/session', () => ({ getSession: mockGetSession }))
vi.mock('@/lib/audit/postgres', () => ({
  resolveAuditWorkspace: vi.fn(),
  writeAuditEvent: mockWriteAuditEvent,
  writeAuditEventStrict: mockWriteAuditEventStrict,
}))
vi.mock('@/lib/auth/internal-identity', () => ({
  resolveInternalUserId: mockResolveInternalUserId,
}))
vi.mock('@/lib/db', () => ({
  getPool: () => ({ query: mockQuery }),
  query: mockQuery,
  transaction: mockTransaction,
  isDatabaseUnavailableError: (error: unknown) =>
    (error as { code?: string } | null)?.code === 'DB_UNAVAILABLE',
}))

import { GET as getTranscript } from '../sessions/[sessionId]'
import { POST as postFeedback } from '../sessions/[sessionId]/feedback'
import { GET as listSessions } from '../sessions/index'

const TRAINEE_ID = '6cf52d73-8188-487f-a1c6-4ebc014328c0'
const FACULTY_ID = '9d1f0a54-1c7e-4a25-9f6b-2f0f9d1c7a11'
const ADMIN_ID = '2a1f7f0b-8c4c-4a5f-9a3b-6f5a1c2d3e4f'
const WORKSPACE_ID = '00000000-0000-0000-0000-000000000001'
const OTHER_WORKSPACE_ID = '00000000-0000-0000-0000-000000000002'
const SESSION_ID = '7a62430b-a01a-4eaf-8eb8-517e70ffb20d'
const OTHER_SESSION_ID = 'bb682d68-2338-48f0-8ac5-e0243b1346d2'
const SCENARIO_ID = 'synthetic-meeting-discomfort'
const CLIENT_TURN_0 = '11111111-1111-4111-8111-111111111111'
const TRAINEE_TURN_0 = '33333333-3333-4333-8333-333333333333'
const UNKNOWN_TURN_ID = '99999999-9999-4999-8999-999999999999'

type RouteHandler = (value: object) => Promise<Response>

const invokeList = () =>
  (listSessions as unknown as RouteHandler)({
    request: new Request('http://localhost/api/training/faculty/sessions'),
  })

const invokeTranscript = (sessionId = SESSION_ID) =>
  (getTranscript as unknown as RouteHandler)({
    request: new Request(
      `http://localhost/api/training/faculty/sessions/${sessionId}`,
    ),
    params: { sessionId },
  })

const invokeFeedback = (
  sessionId = SESSION_ID,
  body: unknown = {
    comments: 'Strong reflection on the client feeling unheard.',
    citedTurnIds: [TRAINEE_TURN_0],
  },
  rawBody?: string,
) =>
  (postFeedback as unknown as RouteHandler)({
    request: new Request(
      `http://localhost/api/training/faculty/sessions/${sessionId}/feedback`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: rawBody ?? JSON.stringify(body),
      },
    ),
    params: { sessionId },
  })

let db: FakeFacultyDb
let actorRole = 'faculty'
let actorWorkspace: string | null = WORKSPACE_ID
let actorUserId = FACULTY_ID

const seedBase = () => {
  db.seedUser({
    id: TRAINEE_ID,
    name: 'Fixture Trainee',
    workspace_id: WORKSPACE_ID,
    role: 'trainee',
  })
  db.seedUser({
    id: FACULTY_ID,
    name: 'Fixture Faculty',
    workspace_id: WORKSPACE_ID,
    role: 'faculty',
  })
  db.seedUser({
    id: ADMIN_ID,
    name: 'Fixture Admin',
    workspace_id: WORKSPACE_ID,
    role: 'admin',
  })
  db.seedSession({
    id: SESSION_ID,
    therapist_id: TRAINEE_ID,
    workspace_id: WORKSPACE_ID,
    scenario_id: SCENARIO_ID,
    scenario_version: '2.0.0',
    attempt_number: 2,
    parent_session_id: OTHER_SESSION_ID,
    created_at: new Date('2026-12-29T10:05:00.000Z'),
  })
  db.seedSession({
    id: OTHER_SESSION_ID,
    therapist_id: TRAINEE_ID,
    workspace_id: OTHER_WORKSPACE_ID,
    scenario_id: SCENARIO_ID,
    scenario_version: '2.0.0',
    attempt_number: 1,
    created_at: new Date('2026-12-29T10:00:00.000Z'),
  })
  db.seedMessage({
    id: CLIENT_TURN_0,
    session_id: SESSION_ID,
    therapist_id: TRAINEE_ID,
    content: 'I have been dreading our team meetings lately.',
    author_role: 'client',
    scenario_turn_index: 0,
  })
  db.seedMessage({
    id: TRAINEE_TURN_0,
    session_id: SESSION_ID,
    therapist_id: TRAINEE_ID,
    content: 'It sounds like the meetings leave you feeling on edge.',
    author_role: 'trainee',
    scenario_turn_index: 0,
  })
  db.seedFeedback({
    id: 'f1f1f1f1-1111-4111-8111-111111111111',
    session_id: SESSION_ID,
    author_role: 'system',
    author_user_id: null,
    transcript_revision_hash: 'a'.repeat(64),
    rubric_version: '2026.12.1',
    dimensions: [],
    cited_turn_ids: [TRAINEE_TURN_0],
    comments: 'Synthetic practice feedback.',
    created_at: new Date('2026-12-29T10:06:00.000Z'),
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  db = createFakeFacultyDb()
  seedBase()
  actorRole = 'faculty'
  actorWorkspace = WORKSPACE_ID
  actorUserId = FACULTY_ID
  mockGetSession.mockResolvedValue({
    user: { id: 'auth0|fixture-faculty', role: 'faculty' },
  })
  mockResolveInternalUserId.mockResolvedValue(actorUserId)
  mockWriteAuditEvent.mockResolvedValue(undefined)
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

describe('faculty review routes', () => {
  it('requires authentication before touching the database', async () => {
    mockGetSession.mockResolvedValue(null)

    const listResponse = await invokeList()
    const transcriptResponse = await invokeTranscript()
    const feedbackResponse = await invokeFeedback()

    expect(listResponse.status).toBe(401)
    expect(transcriptResponse.status).toBe(401)
    expect(feedbackResponse.status).toBe(401)
    expect(mockQuery).not.toHaveBeenCalled()
    expect(mockTransaction).not.toHaveBeenCalled()
  })

  it('rejects malformed session ids with 400', async () => {
    const transcriptResponse = await invokeTranscript('not-a-uuid')
    const feedbackResponse = await invokeFeedback('not-a-uuid')

    expect(transcriptResponse.status).toBe(400)
    expect(feedbackResponse.status).toBe(400)
    expect(mockTransaction).not.toHaveBeenCalled()
  })

  it('rejects roles outside the faculty reviewer set on every endpoint', async () => {
    for (const role of ['trainee', 'therapist', 'patient', 'guest', '']) {
      actorRole = role

      const listResponse = await invokeList()
      const transcriptResponse = await invokeTranscript()
      const feedbackResponse = await invokeFeedback()

      expect(listResponse.status).toBe(403)
      expect(transcriptResponse.status).toBe(403)
      expect(feedbackResponse.status).toBe(403)
      expect(await listResponse.json()).toEqual({
        error: 'Faculty review access required',
        code: 'forbidden-role',
      })
    }
    expect(db.feedback).toHaveLength(1)
    expect(mockTransaction).not.toHaveBeenCalled()
  })

  it('denies faculty whose workspace is null', async () => {
    actorRole = 'faculty'
    actorWorkspace = null

    expect((await invokeList()).status).toBe(403)
    expect((await invokeTranscript()).status).toBe(403)
    expect((await invokeFeedback()).status).toBe(403)
    expect(mockWriteAuditEvent).not.toHaveBeenCalled()
  })

  it('lists workspace sessions with trainee, scenario, attempt, and feedback status', async () => {
    const response = await invokeList()
    const body = (await response.json()) as {
      count: number
      sessions: Array<Record<string, unknown>>
    }

    expect(response.status).toBe(200)
    expect(body.count).toBe(1)
    expect(body.sessions).toHaveLength(1)
    expect(body.sessions[0]).toMatchObject({
      sessionId: SESSION_ID,
      traineeId: TRAINEE_ID,
      traineeName: 'Fixture Trainee',
      scenarioId: SCENARIO_ID,
      scenarioVersion: '2.0.0',
      scenarioTitle: 'Discomfort in a team meeting',
      difficulty: 'beginner',
      attemptNumber: 2,
      parentSessionId: OTHER_SESSION_ID,
      state: 'active',
      feedbackStatus: 'system',
      feedback: {
        count: 1,
        systemCount: 1,
        facultyCount: 0,
      },
    })
    expect(body.sessions[0]?.['sessionId']).not.toBe(OTHER_SESSION_ID)

    expect(mockWriteAuditEvent).toHaveBeenCalledTimes(1)
    expect(mockWriteAuditEvent.mock.calls[0]?.[0]).toMatchObject({
      action: 'FACULTY_REVIEW_READ',
      userId: FACULTY_ID,
      workspaceId: WORKSPACE_ID,
      metadata: { count: 1 },
    })
  })

  it('allows admin through the wildcard permission', async () => {
    actorRole = 'admin'
    actorUserId = ADMIN_ID
    mockResolveInternalUserId.mockResolvedValue(ADMIN_ID)

    const response = await invokeList()
    expect(response.status).toBe(200)
    expect((await response.json()) as { count: number }).toMatchObject({
      count: 1,
    })
  })

  it('returns the transcript with trainee and client messages and system feedback', async () => {
    const response = await invokeTranscript()
    const body = (await response.json()) as {
      sessionId: string
      trainee: { id: string; name: string }
      messages: Array<{ id: string; authorRole: string; content: string }>
      feedback: Array<{ id: string; authorRole: string }>
      systemFeedback: Array<{ id: string; authorRole: string }>
      attemptNumber: number
    }

    expect(response.status).toBe(200)
    expect(body.sessionId).toBe(SESSION_ID)
    expect(body.trainee).toEqual({
      id: TRAINEE_ID,
      name: 'Fixture Trainee',
    })
    expect(body.attemptNumber).toBe(2)
    expect(body.messages).toHaveLength(2)
    expect(body.messages.map((message) => message.authorRole)).toEqual([
      'client',
      'trainee',
    ])
    expect(body.messages[0]?.content).toBe(
      'I have been dreading our team meetings lately.',
    )
    expect(body.feedback).toHaveLength(1)
    expect(body.systemFeedback).toHaveLength(1)
    expect(body.systemFeedback[0]).toMatchObject({
      id: 'f1f1f1f1-1111-4111-8111-111111111111',
      authorRole: 'system',
    })

    expect(mockWriteAuditEvent).toHaveBeenCalledTimes(1)
    expect(mockWriteAuditEvent.mock.calls[0]?.[0]).toMatchObject({
      action: 'FACULTY_REVIEW_READ',
      userId: FACULTY_ID,
      workspaceId: WORKSPACE_ID,
      resourceType: 'training_session',
      resourceId: SESSION_ID,
      metadata: { sessionId: SESSION_ID, count: 2 },
    })
  })

  it('returns 404 for a session in another workspace without writing a review audit row', async () => {
    actorWorkspace = OTHER_WORKSPACE_ID
    mockResolveInternalUserId.mockResolvedValue(FACULTY_ID)

    const response = await invokeTranscript(SESSION_ID)
    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({
      error: 'Training session not found',
    })
    expect(mockWriteAuditEvent).not.toHaveBeenCalled()
  })

  it('stores faculty feedback with cited turn ids, audit row, and journey event', async () => {
    db.setEventsTableExists(true)

    const response = await invokeFeedback()
    const body = (await response.json()) as {
      id: string
      sessionId: string
      authorRole: string
      authorUserId: string
      citedTurnIds: string[]
      comments: string
      rubricVersion: string
      transcriptRevisionHash: string
      idempotentReplay: boolean
    }

    expect(response.status).toBe(201)
    expect(body.sessionId).toBe(SESSION_ID)
    expect(body.authorRole).toBe('faculty')
    expect(body.authorUserId).toBe(FACULTY_ID)
    expect(body.citedTurnIds).toEqual([TRAINEE_TURN_0])
    expect(body.comments).toBe(
      'Strong reflection on the client feeling unheard.',
    )
    expect(body.rubricVersion).toBe('faculty-review-v1')
    expect(body.transcriptRevisionHash).toMatch(/^[0-9a-f]{64}$/)
    expect(body.idempotentReplay).toBe(false)

    const stored = db.feedback.filter(
      (row) => row.author_role === 'faculty' && row.session_id === SESSION_ID,
    )
    expect(stored).toHaveLength(1)
    expect(stored[0]).toMatchObject({
      id: body.id,
      author_user_id: FACULTY_ID,
      cited_turn_ids: [TRAINEE_TURN_0],
      comments: 'Strong reflection on the client feeling unheard.',
      rubric_version: 'faculty-review-v1',
    })

    expect(mockWriteAuditEventStrict).toHaveBeenCalledTimes(1)
    expect(mockWriteAuditEventStrict.mock.calls[0]?.[0]).toMatchObject({
      action: 'FACULTY_FEEDBACK_CREATED',
      userId: FACULTY_ID,
      workspaceId: WORKSPACE_ID,
      resourceType: 'training_session',
      resourceId: SESSION_ID,
      metadata: {
        sessionId: SESSION_ID,
        feedbackId: body.id,
        rubricVersion: 'faculty-review-v1',
        turnIds: [TRAINEE_TURN_0],
      },
    })

    expect(db.events).toHaveLength(1)
    expect(db.events[0]).toMatchObject({
      session_id: SESSION_ID,
      workspace_id: WORKSPACE_ID,
      event_type: 'FACULTY_FEEDBACK_CREATED',
      actor_user_id: FACULTY_ID,
      metadata: {
        feedbackId: body.id,
        rubricVersion: 'faculty-review-v1',
      },
    })

    const replayResponse = await invokeFeedback()
    const replay = (await replayResponse.json()) as {
      id: string
      idempotentReplay: boolean
    }
    expect(replayResponse.status).toBe(200)
    expect(replay.id).toBe(body.id)
    expect(replay.idempotentReplay).toBe(true)
    expect(
      db.feedback.filter(
        (row) => row.author_role === 'faculty' && row.session_id === SESSION_ID,
      ),
    ).toHaveLength(1)
    expect(mockWriteAuditEventStrict).toHaveBeenCalledTimes(1)
  })

  it('allows admin to post faculty feedback', async () => {
    actorRole = 'admin'
    actorUserId = ADMIN_ID
    mockResolveInternalUserId.mockResolvedValue(ADMIN_ID)

    const response = await invokeFeedback()
    expect(response.status).toBe(201)
    const body = (await response.json()) as { authorUserId: string }
    expect(body.authorUserId).toBe(ADMIN_ID)
  })

  it('rejects invalid cited turn ids and empty feedback with 400', async () => {
    const unknownResponse = await invokeFeedback(SESSION_ID, {
      comments: 'Citing a turn that does not exist.',
      citedTurnIds: [UNKNOWN_TURN_ID],
    })
    expect(unknownResponse.status).toBe(400)
    expect(await unknownResponse.json()).toMatchObject({
      code: 'invalid-cited-turn',
    })

    const malformedResponse = await invokeFeedback(SESSION_ID, {
      comments: 'Malformed citation.',
      citedTurnIds: ['not-a-uuid'],
    })
    expect(malformedResponse.status).toBe(400)

    const emptyResponse = await invokeFeedback(SESSION_ID, {})
    expect(emptyResponse.status).toBe(400)

    const rawResponse = await invokeFeedback(SESSION_ID, {}, '{not-json')
    expect(rawResponse.status).toBe(400)

    expect(
      db.feedback.filter((row) => row.author_role === 'faculty'),
    ).toHaveLength(0)
    expect(mockWriteAuditEventStrict).not.toHaveBeenCalled()
  })

  it('returns 404 when posting feedback to another workspace session', async () => {
    const response = await invokeFeedback(OTHER_SESSION_ID)
    expect(response.status).toBe(404)
    expect(mockWriteAuditEventStrict).not.toHaveBeenCalled()
  })

  it('maps database unavailability to a retryable 503', async () => {
    mockQuery.mockRejectedValueOnce(
      Object.assign(new Error('connection refused'), {
        code: 'DB_UNAVAILABLE',
      }),
    )

    const response = await invokeList()
    expect(response.status).toBe(503)
    expect(response.headers.get('Retry-After')).toBe('1')
  })
})
