import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  createFakeFeedbackDb,
  type FakeFeedbackDb,
} from './feedback-route-fixtures'
import {
  clearTrainingModelEnv,
  configureTrainingModelEnv,
  createTrainingModelFetch,
  modelCompletionResponse,
  restoreTrainingModelEnv,
  TRAINING_MODEL_ENDPOINT,
} from './model-route-fixtures'

const {
  mockQuery,
  mockTransaction,
  mockGetSession,
  mockResolveInternalUserId,
  mockResolveAuditWorkspace,
  mockWriteAuditEvent,
  mockWriteAuditEventStrict,
} = vi.hoisted(() => ({
  mockQuery: vi.fn(),
  mockTransaction: vi.fn(),
  mockGetSession: vi.fn(),
  mockResolveInternalUserId: vi.fn(),
  mockResolveAuditWorkspace: vi.fn(),
  mockWriteAuditEvent: vi.fn(),
  mockWriteAuditEventStrict: vi.fn(),
}))

vi.mock('@/lib/auth/session', () => ({ getSession: mockGetSession }))
vi.mock('@/lib/audit/postgres', () => ({
  resolveAuditWorkspace: mockResolveAuditWorkspace,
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

import { GET, POST } from '../[sessionId]/feedback'

const OWNER_ID = '6cf52d73-8188-487f-a1c6-4ebc014328c0'
const FACULTY_ID = '9d1f0a54-1c7e-4a25-9f6b-2f0f9d1c7a11'
const OTHER_USER_ID = '2a1f7f0b-8c4c-4a5f-9a3b-6f5a1c2d3e4f'
const WORKSPACE_ID = '00000000-0000-0000-0000-000000000001'
const OTHER_WORKSPACE_ID = '00000000-0000-0000-0000-000000000002'
const SESSION_ID = '7a62430b-a01a-4eaf-8eb8-517e70ffb20d'
const SCENARIO_ID = 'synthetic-meeting-discomfort'
const CLIENT_TURN_0 = '11111111-1111-4111-8111-111111111111'
const TRAINEE_TURN_0 = '33333333-3333-4333-8333-333333333333'
const CLIENT_TURN_1 = '22222222-2222-4222-8222-222222222222'
const TRAINEE_TURN_1 = '44444444-4444-4444-8444-444444444444'
const UUID_V8 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

type RubricCompletionDimension = {
  id: string
  score: number
  matchedIndicators: string[]
  citedTurnIds: string[]
}

type RubricCompletion = {
  dimensions: RubricCompletionDimension[]
  comments?: string
}

const rubricModelOutput = (overrides: Partial<RubricCompletion> = {}): string =>
  JSON.stringify({
    dimensions: [
      {
        id: 'open_questions',
        score: 3,
        matchedIndicators: ['what', 'how', 'tell me'],
        citedTurnIds: [TRAINEE_TURN_0],
      },
      {
        id: 'reflection',
        score: 3,
        matchedIndicators: ['sounds like', 'you feel', 'you notice'],
        citedTurnIds: [TRAINEE_TURN_0, TRAINEE_TURN_1],
      },
      {
        id: 'collaboration',
        score: 2,
        matchedIndicators: ['what would help', 'next step'],
        citedTurnIds: [TRAINEE_TURN_1],
      },
    ],
    comments: 'Model feedback citing persisted turns.',
    ...overrides,
  })

type RouteHandler = (value: object) => Promise<Response>

const invokeGet = (sessionId = SESSION_ID) =>
  (GET as unknown as RouteHandler)({
    request: new Request(
      `http://localhost/api/training/sessions/${sessionId}/feedback`,
    ),
    params: { sessionId },
  })

const invokePost = (sessionId = SESSION_ID) =>
  (POST as unknown as RouteHandler)({
    request: new Request(
      `http://localhost/api/training/sessions/${sessionId}/feedback`,
      {
        method: 'POST',
        headers: { Origin: 'http://localhost' },
      },
    ),
    params: { sessionId },
  })

let db: FakeFeedbackDb
let modelFetch: ReturnType<typeof createTrainingModelFetch>
let actorRole = 'trainee'
let actorWorkspace = WORKSPACE_ID
let actorUserId = OWNER_ID

const seedTwoSidedTranscript = (sessionId = SESSION_ID) => {
  db.seedMessage({
    id: CLIENT_TURN_0,
    session_id: sessionId,
    therapist_id: OWNER_ID,
    content: 'I have been dreading our team meetings lately.',
    author_role: 'client',
    scenario_turn_index: 0,
  })
  db.seedMessage({
    id: TRAINEE_TURN_0,
    session_id: sessionId,
    therapist_id: OWNER_ID,
    content:
      'What happens when you try to speak? It sounds like you feel worried.',
    author_role: 'trainee',
    scenario_turn_index: 0,
  })
  db.seedMessage({
    id: CLIENT_TURN_1,
    session_id: sessionId,
    therapist_id: OWNER_ID,
    content: 'My heart races and I freeze.',
    author_role: 'client',
    scenario_turn_index: 1,
  })
  db.seedMessage({
    id: TRAINEE_TURN_1,
    session_id: sessionId,
    therapist_id: OWNER_ID,
    content: 'What would help as a next step? Tell me how you notice it.',
    author_role: 'trainee',
    scenario_turn_index: 1,
  })
}

const seedOwnedSession = (
  overrides: Partial<Parameters<FakeFeedbackDb['seedSession']>[0]> = {},
) =>
  db.seedSession({
    id: SESSION_ID,
    therapist_id: OWNER_ID,
    workspace_id: WORKSPACE_ID,
    scenario_id: SCENARIO_ID,
    scenario_version: '2.0.0',
    context: { synthetic: true },
    ...overrides,
  })

beforeEach(() => {
  vi.clearAllMocks()
  db = createFakeFeedbackDb()
  seedOwnedSession()
  seedTwoSidedTranscript()
  actorRole = 'trainee'
  actorWorkspace = WORKSPACE_ID
  actorUserId = OWNER_ID
  mockGetSession.mockResolvedValue({
    user: { id: 'auth0|fixture-trainee', role: 'trainee' },
  })
  mockResolveInternalUserId.mockResolvedValue(OWNER_ID)
  mockResolveAuditWorkspace.mockResolvedValue(WORKSPACE_ID)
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
  configureTrainingModelEnv()
  modelFetch = createTrainingModelFetch(rubricModelOutput())
  vi.stubGlobal('fetch', modelFetch)
})

afterEach(() => {
  restoreTrainingModelEnv()
})

describe('training feedback routes', () => {
  it('requires authentication before touching the database or the model', async () => {
    mockGetSession.mockResolvedValue(null)

    const getResponse = await invokeGet()
    const postResponse = await invokePost()

    expect(getResponse.status).toBe(401)
    expect(postResponse.status).toBe(401)
    expect(await getResponse.json()).toEqual({
      error: 'Authentication required',
    })
    expect(await postResponse.json()).toEqual({
      error: 'Authentication required',
    })
    expect(mockQuery).not.toHaveBeenCalled()
    expect(mockTransaction).not.toHaveBeenCalled()
    expect(modelFetch).not.toHaveBeenCalled()
  })

  it('rejects malformed session ids with 400', async () => {
    const getResponse = await invokeGet('not-a-uuid')
    const postResponse = await invokePost('not-a-uuid')

    expect(getResponse.status).toBe(400)
    expect(postResponse.status).toBe(400)
    expect(mockTransaction).not.toHaveBeenCalled()
    expect(modelFetch).not.toHaveBeenCalled()
  })

  it('rejects roles outside the trainee journey and faculty reviewer set', async () => {
    for (const role of ['patient', 'guest', 'support', '']) {
      actorRole = role

      const getResponse = await invokeGet()
      const postResponse = await invokePost()

      expect(getResponse.status).toBe(403)
      expect(postResponse.status).toBe(403)
      expect(await postResponse.json()).toEqual({
        error: 'Training feedback access required',
        code: 'forbidden-role',
      })
    }
    expect(mockTransaction).not.toHaveBeenCalled()
    expect(modelFetch).not.toHaveBeenCalled()
    expect(db.feedback).toHaveLength(0)
  })

  it('POST calls the model, validates citations, computes weighted scores server-side, and writes row + provenance + audit + journey event', async () => {
    db.setEventsTableExists(true)

    const response = await invokePost()
    const body = (await response.json()) as {
      id: string
      sessionId: string
      authorRole: string
      authorUserId: string | null
      transcriptRevisionHash: string
      rubricVersion: string
      dimensions: Array<{
        id: string
        score: number
        maxScore: number
        weight: number
        weightedScore: number
        citedTurnIds: string[]
      }>
      overallScore: number
      citedTurnIds: string[]
      comments: string
      createdAt: string
      idempotentReplay: boolean
    }

    expect(response.status).toBe(201)
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    expect(modelFetch).toHaveBeenCalledTimes(1)
    expect(modelFetch.mock.calls[0]?.[0]).toBe(TRAINING_MODEL_ENDPOINT)
    expect(body.id).toMatch(UUID_V8)
    expect(body.sessionId).toBe(SESSION_ID)
    expect(body.authorRole).toBe('system')
    expect(body.authorUserId).toBeNull()
    expect(body.transcriptRevisionHash).toMatch(/^[0-9a-f]{64}$/)
    expect(body.rubricVersion).toBe('2026.12.1')
    expect(body.dimensions.map((dimension) => dimension.id)).toEqual([
      'open_questions',
      'reflection',
      'collaboration',
    ])
    expect(body.dimensions.map((dimension) => dimension.score)).toEqual([
      3, 3, 2,
    ])
    expect(body.dimensions.map((dimension) => dimension.weightedScore)).toEqual(
      [0.2625, 0.2625, 0.15],
    )
    expect(body.overallScore).toBe(67.5)
    expect(body.citedTurnIds).toEqual([TRAINEE_TURN_0, TRAINEE_TURN_1])
    expect(body.citedTurnIds).not.toContain(CLIENT_TURN_0)
    expect(body.citedTurnIds).not.toContain(CLIENT_TURN_1)
    expect(body.comments).toContain('Model feedback citing persisted turns.')
    expect(body.comments).toContain('67.5/100')
    expect(body.comments).toContain('not clinical care')
    expect(body.idempotentReplay).toBe(false)
    expect(new Date(body.createdAt).toISOString()).toBe(body.createdAt)

    expect(db.feedback).toHaveLength(1)
    expect(db.feedback[0]).toMatchObject({
      id: body.id,
      session_id: SESSION_ID,
      author_role: 'system',
      author_user_id: null,
      transcript_revision_hash: body.transcriptRevisionHash,
      rubric_version: '2026.12.1',
      cited_turn_ids: [TRAINEE_TURN_0, TRAINEE_TURN_1],
    })

    expect(db.provenance).toHaveLength(1)
    expect(db.provenance[0]).toMatchObject({
      session_id: SESSION_ID,
      workspace_id: WORKSPACE_ID,
      kind: 'rubric',
      message_id: null,
      feedback_id: body.id,
      model: 'training-double',
      attempts: 1,
    })

    expect(mockWriteAuditEventStrict).toHaveBeenCalledTimes(1)
    expect(mockWriteAuditEventStrict).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'TRAINING_FEEDBACK_GENERATED',
        userId: OWNER_ID,
        workspaceId: WORKSPACE_ID,
        severity: 'LOW',
        resourceType: 'training_session',
        resourceId: SESSION_ID,
        status: 'success',
        metadata: {
          sessionId: SESSION_ID,
          feedbackId: body.id,
          scenarioId: SCENARIO_ID,
          rubricVersion: '2026.12.1',
          turnIds: [TRAINEE_TURN_0, TRAINEE_TURN_1],
        },
      }),
      expect.anything(),
    )
    const auditPayload = JSON.stringify(
      mockWriteAuditEventStrict.mock.calls[0]?.[0],
    )
    expect(auditPayload).not.toContain('What happens when you try to speak')

    expect(db.events).toHaveLength(1)
    expect(db.events[0]).toMatchObject({
      session_id: SESSION_ID,
      workspace_id: WORKSPACE_ID,
      event_type: 'TRAINING_FEEDBACK_GENERATED',
      actor_user_id: OWNER_ID,
      metadata: {
        feedbackId: body.id,
        rubricVersion: '2026.12.1',
      },
    })
    expect(JSON.stringify(db.events)).not.toContain(
      'What happens when you try to speak',
    )
  })

  it('POST accepts a practice-only session without the legacy synthetic flag', async () => {
    db.sessions.clear()
    seedOwnedSession({ context: { practice: true } })

    const response = await invokePost()

    expect(response.status).toBe(201)
    expect(db.feedback).toHaveLength(1)
    expect(db.provenance).toHaveLength(1)
  })

  it('repeating POST for the same transcript revision returns the stored row without calling the model', async () => {
    db.setEventsTableExists(true)

    const firstResponse = await invokePost()
    const first = (await firstResponse.json()) as {
      id: string
      transcriptRevisionHash: string
      dimensions: unknown
      idempotentReplay: boolean
    }
    expect(modelFetch).toHaveBeenCalledTimes(1)

    const secondResponse = await invokePost()
    const second = (await secondResponse.json()) as {
      id: string
      transcriptRevisionHash: string
      dimensions: unknown
      idempotentReplay: boolean
    }

    expect(firstResponse.status).toBe(201)
    expect(secondResponse.status).toBe(200)
    expect(second.id).toBe(first.id)
    expect(second.transcriptRevisionHash).toBe(first.transcriptRevisionHash)
    expect(second.dimensions).toEqual(first.dimensions)
    expect(first.idempotentReplay).toBe(false)
    expect(second.idempotentReplay).toBe(true)
    expect(modelFetch).toHaveBeenCalledTimes(1)
    expect(db.feedback).toHaveLength(1)
    expect(db.provenance).toHaveLength(1)
    expect(mockWriteAuditEventStrict).toHaveBeenCalledTimes(1)
    expect(db.events).toHaveLength(1)
  })

  it('returns 409 coaching-transcript-one-sided and stores nothing for one-sided transcripts', async () => {
    const cases: Array<() => void> = [
      () => {
        db.messages.length = 0
        db.seedMessage({
          id: CLIENT_TURN_0,
          session_id: SESSION_ID,
          therapist_id: OWNER_ID,
          content: 'Only the opening client turn exists.',
          author_role: 'client',
          scenario_turn_index: 0,
        })
      },
      () => {
        db.messages.length = 0
        db.seedMessage({
          id: TRAINEE_TURN_0,
          session_id: SESSION_ID,
          therapist_id: OWNER_ID,
          content: 'Only the trainee spoke.',
          author_role: 'trainee',
          scenario_turn_index: 0,
        })
      },
    ]

    for (const arrange of cases) {
      db.messages.length = 0
      db.feedback.length = 0
      db.provenance.length = 0
      db.events.length = 0
      vi.clearAllMocks()
      arrange()

      const response = await invokePost()
      const body = await response.json()

      expect(response.status).toBe(409)
      expect(body).toEqual({
        error: 'Transcript needs both trainee and client turns',
        code: 'coaching-transcript-one-sided',
      })
      expect(db.feedback).toHaveLength(0)
      expect(db.provenance).toHaveLength(0)
      expect(db.events).toHaveLength(0)
      expect(modelFetch).not.toHaveBeenCalled()
      expect(mockWriteAuditEventStrict).not.toHaveBeenCalled()
    }
  })

  it('returns 404 when a two-sided session has no approved scenario rubric', async () => {
    db.sessions.clear()
    seedOwnedSession({ scenario_id: null })

    const response = await invokePost()

    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({
      error: 'Scenario not found',
      code: 'scenario-not-found',
    })
    expect(modelFetch).not.toHaveBeenCalled()
    expect(db.feedback).toHaveLength(0)
    expect(mockWriteAuditEventStrict).not.toHaveBeenCalled()
  })

  it('rejects model citations to client turns or invented ids with 502 RUBRIC_INVALID and stores nothing', async () => {
    const invalidCitations: string[][] = [
      [CLIENT_TURN_0],
      ['invented-turn-id'],
      [CLIENT_TURN_1, TRAINEE_TURN_0],
    ]

    for (const citedTurnIds of invalidCitations) {
      db.feedback.length = 0
      db.provenance.length = 0
      db.events.length = 0
      vi.clearAllMocks()
      modelFetch = createTrainingModelFetch(
        rubricModelOutput({
          dimensions: [
            {
              id: 'open_questions',
              score: 3,
              matchedIndicators: ['what'],
              citedTurnIds,
            },
            {
              id: 'reflection',
              score: 3,
              matchedIndicators: ['sounds like'],
              citedTurnIds: [TRAINEE_TURN_0],
            },
            {
              id: 'collaboration',
              score: 2,
              matchedIndicators: ['next step'],
              citedTurnIds: [TRAINEE_TURN_1],
            },
          ],
        }),
      )
      vi.stubGlobal('fetch', modelFetch)

      const response = await invokePost()

      expect(response.status).toBe(502)
      expect(response.headers.get('Retry-After')).toBeNull()
      expect(await response.json()).toEqual({
        error: 'Training model response was invalid',
        code: 'RUBRIC_INVALID',
      })
      expect(modelFetch).toHaveBeenCalledTimes(1)
      expect(db.feedback).toHaveLength(0)
      expect(db.provenance).toHaveLength(0)
      expect(db.events).toHaveLength(0)
      expect(mockWriteAuditEventStrict).not.toHaveBeenCalled()
    }
  })

  it('maps malformed model output to 502 RUBRIC_INVALID without persisting a row', async () => {
    modelFetch = createTrainingModelFetch('not-json')
    vi.stubGlobal('fetch', modelFetch)

    const response = await invokePost()

    expect(response.status).toBe(502)
    expect(response.headers.get('Retry-After')).toBeNull()
    expect(await response.json()).toEqual({
      error: 'Training model response was invalid',
      code: 'RUBRIC_INVALID',
    })
    expect(modelFetch).toHaveBeenCalledTimes(1)
    expect(db.feedback).toHaveLength(0)
    expect(db.provenance).toHaveLength(0)
    expect(mockWriteAuditEventStrict).not.toHaveBeenCalled()
  })

  it('maps an unconfigured model to 503 LLM_NOT_CONFIGURED without calling the model', async () => {
    clearTrainingModelEnv()

    const response = await invokePost()

    expect(response.status).toBe(503)
    expect(response.headers.get('Retry-After')).toBeNull()
    expect(await response.json()).toEqual({
      error: 'Training model is not configured',
      code: 'LLM_NOT_CONFIGURED',
    })
    expect(modelFetch).not.toHaveBeenCalled()
    expect(db.feedback).toHaveLength(0)
    expect(db.provenance).toHaveLength(0)
    expect(mockWriteAuditEventStrict).not.toHaveBeenCalled()
  })

  it('maps an upstream model failure to 503 CLIENT_REPLY_UNAVAILABLE with Retry-After and no row', async () => {
    modelFetch = vi.fn(
      async () => new Response('upstream down', { status: 503 }),
    )
    vi.stubGlobal('fetch', modelFetch)

    const response = await invokePost()

    expect(response.status).toBe(503)
    expect(response.headers.get('Retry-After')).toBe('1')
    expect(await response.json()).toEqual({
      error: 'Training feedback temporarily unavailable',
      code: 'CLIENT_REPLY_UNAVAILABLE',
    })
    expect(modelFetch).toHaveBeenCalledTimes(2)
    expect(db.feedback).toHaveLength(0)
    expect(db.provenance).toHaveLength(0)
    expect(db.events).toHaveLength(0)
    expect(mockWriteAuditEventStrict).not.toHaveBeenCalled()
  })

  it('GET returns stored rows without creating, recomputing, or calling the model', async () => {
    const systemRow = db.seedFeedback({
      id: 'f1f1f1f1-1111-4111-8111-111111111111',
      session_id: SESSION_ID,
      transcript_revision_hash: 'a'.repeat(64),
      dimensions: [{ id: 'open_questions', score: 3, maxScore: 4 }],
      cited_turn_ids: [TRAINEE_TURN_0],
      comments: 'Stored system feedback',
    })
    const facultyRow = db.seedFeedback({
      id: 'f2f2f2f2-2222-4222-8222-222222222222',
      session_id: SESSION_ID,
      author_role: 'faculty',
      author_user_id: FACULTY_ID,
      transcript_revision_hash: 'b'.repeat(64),
      dimensions: [{ id: 'reflection', score: 4, maxScore: 4 }],
      cited_turn_ids: [TRAINEE_TURN_1],
      comments: 'Stored faculty feedback',
    })

    const response = await invokeGet()
    const body = (await response.json()) as {
      sessionId: string
      count: number
      feedback: Array<{
        id: string
        authorRole: string
        transcriptRevisionHash: string
        dimensions: unknown
        citedTurnIds: string[]
      }>
      latest: { id: string }
    }

    expect(response.status).toBe(200)
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    expect(modelFetch).not.toHaveBeenCalled()
    expect(body.sessionId).toBe(SESSION_ID)
    expect(body.count).toBe(2)
    expect(body.latest.id).toBe(facultyRow.id)
    expect(body.feedback.map((row) => row.id)).toEqual([
      facultyRow.id,
      systemRow.id,
    ])
    expect(body.feedback[1]).toMatchObject({
      id: systemRow.id,
      authorRole: 'system',
      transcriptRevisionHash: 'a'.repeat(64),
      dimensions: systemRow.dimensions,
      citedTurnIds: [TRAINEE_TURN_0],
    })
    expect(db.feedback).toHaveLength(2)
    expect(mockWriteAuditEventStrict).not.toHaveBeenCalled()
    expect(mockWriteAuditEvent).not.toHaveBeenCalled()
    expect(db.events).toHaveLength(0)
  })

  it('POST then GET reloads the same stored id, hash, and dimensions', async () => {
    const postResponse = await invokePost()
    const posted = (await postResponse.json()) as {
      id: string
      transcriptRevisionHash: string
      dimensions: unknown
      citedTurnIds: string[]
    }

    const getResponse = await invokeGet()
    const body = (await getResponse.json()) as {
      count: number
      latest: {
        id: string
        transcriptRevisionHash: string
        dimensions: unknown
        citedTurnIds: string[]
      }
    }

    expect(getResponse.status).toBe(200)
    expect(modelFetch).toHaveBeenCalledTimes(1)
    expect(body.count).toBe(1)
    expect(body.latest.id).toBe(posted.id)
    expect(body.latest.transcriptRevisionHash).toBe(
      posted.transcriptRevisionHash,
    )
    expect(body.latest.dimensions).toEqual(posted.dimensions)
    expect(body.latest.citedTurnIds).toEqual(posted.citedTurnIds)
    expect(db.feedback).toHaveLength(1)
  })

  it('denies non-owner trainees and foreign-workspace callers', async () => {
    actorUserId = OTHER_USER_ID
    mockResolveInternalUserId.mockResolvedValue(OTHER_USER_ID)

    const nonOwnerGet = await invokeGet()
    const nonOwnerPost = await invokePost()

    expect(nonOwnerGet.status).toBe(404)
    expect(nonOwnerPost.status).toBe(404)
    expect(modelFetch).not.toHaveBeenCalled()
    expect(db.feedback).toHaveLength(0)

    actorWorkspace = OTHER_WORKSPACE_ID
    const foreignGet = await invokeGet()
    const foreignPost = await invokePost()

    expect(foreignGet.status).toBe(404)
    expect(foreignPost.status).toBe(404)
    expect(modelFetch).not.toHaveBeenCalled()
    expect(db.feedback).toHaveLength(0)
    expect(mockWriteAuditEventStrict).not.toHaveBeenCalled()
  })

  it('allows same-workspace faculty reviewers to read and generate feedback', async () => {
    actorRole = 'faculty'
    actorUserId = FACULTY_ID
    mockResolveInternalUserId.mockResolvedValue(FACULTY_ID)

    const postResponse = await invokePost()
    const posted = (await postResponse.json()) as { id: string }
    const getResponse = await invokeGet()
    const body = (await getResponse.json()) as {
      count: number
      latest: { id: string }
    }

    expect(postResponse.status).toBe(201)
    expect(getResponse.status).toBe(200)
    expect(modelFetch).toHaveBeenCalledTimes(1)
    expect(body.count).toBe(1)
    expect(body.latest.id).toBe(posted.id)
    expect(mockWriteAuditEventStrict).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'TRAINING_FEEDBACK_GENERATED',
        userId: FACULTY_ID,
        workspaceId: WORKSPACE_ID,
      }),
      expect.anything(),
    )
  })

  it('maps database unavailability to a retryable 503', async () => {
    mockQuery.mockRejectedValue(
      Object.assign(new Error('Database unavailable'), {
        code: 'DB_UNAVAILABLE',
      }),
    )

    const postResponse = await invokePost()
    const getResponse = await invokeGet()

    expect(postResponse.status).toBe(503)
    expect(postResponse.headers.get('Retry-After')).toBe('1')
    expect(await postResponse.json()).toEqual({
      error: 'Training feedback temporarily unavailable',
    })
    expect(getResponse.status).toBe(503)
    expect(getResponse.headers.get('Retry-After')).toBe('1')
    expect(modelFetch).not.toHaveBeenCalled()
  })
})
