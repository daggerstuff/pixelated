import { beforeEach, describe, expect, it, vi } from 'vitest'

import { deriveDeterministicUuidV8 } from '@/lib/services/training/session-http'

import {
  createFakeMessageDb,
  type FakeMessageDb,
} from './message-route-fixtures'

const {
  mockQuery,
  mockClientQuery,
  mockTransaction,
  mockGetPoolQuery,
  mockGetSession,
  mockResolveInternalUserId,
  mockResolveAuditWorkspace,
  mockWriteAuditEvent,
  mockWriteAuditEventStrict,
} = vi.hoisted(() => ({
  mockQuery: vi.fn(),
  mockClientQuery: vi.fn(),
  mockTransaction: vi.fn(),
  mockGetPoolQuery: vi.fn(),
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
  getPool: () => ({ query: mockGetPoolQuery }),
  query: mockQuery,
  transaction: mockTransaction,
  isDatabaseUnavailableError: (error: unknown) =>
    (error as { code?: string } | null)?.code === 'DB_UNAVAILABLE',
}))

import { POST } from '../[sessionId]/messages'

const USER_ID = '6cf52d73-8188-487f-a1c6-4ebc014328c0'
const OTHER_USER_ID = '9d1f0a54-1c7e-4a25-9f6b-2f0f9d1c7a11'
const WORKSPACE_ID = '00000000-0000-0000-0000-000000000001'
const OTHER_WORKSPACE_ID = '00000000-0000-0000-0000-000000000002'
const SESSION_ID = '7a62430b-a01a-4eaf-8eb8-517e70ffb20d'
const SCENARIO_ID = 'synthetic-meeting-discomfort'
const UUID_V8 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

const invoke = (context: object) =>
  (POST as unknown as (value: object) => Promise<Response>)(context)

const request = (
  body: unknown,
  options: { sessionId?: string; submissionId?: string; origin?: string } = {},
) =>
  new Request(
    `http://localhost/api/training/sessions/${options.sessionId ?? SESSION_ID}/messages`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(options.origin === undefined
          ? { Origin: 'http://localhost' }
          : options.origin === ''
            ? {}
            : { Origin: options.origin }),
        ...(options.submissionId
          ? { 'X-Message-Submission-Id': options.submissionId }
          : {}),
      },
      body: JSON.stringify(body),
    },
  )

const post = (content: unknown, options: Parameters<typeof request>[1] = {}) =>
  invoke({
    request: request({ content }, options),
    params: { sessionId: options.sessionId ?? SESSION_ID },
  })

const actorRow = (role = 'trainee', workspaceId = WORKSPACE_ID) => ({
  rows: [{ workspace_id: workspaceId, role }],
  rowCount: 1,
})

let db: FakeMessageDb

const seedOwnedSession = (
  overrides: Partial<Parameters<FakeMessageDb['seedSession']>[0]> = {},
) =>
  db.seedSession({
    id: SESSION_ID,
    therapist_id: USER_ID,
    workspace_id: WORKSPACE_ID,
    scenario_id: SCENARIO_ID,
    scenario_version: '2.0.0',
    context: { synthetic: true },
    ...overrides,
  })

beforeEach(() => {
  vi.clearAllMocks()
  db = createFakeMessageDb()
  seedOwnedSession()
  mockGetSession.mockResolvedValue({
    user: { id: 'auth0|trainee', role: 'trainee' },
  })
  mockResolveInternalUserId.mockResolvedValue(USER_ID)
  mockResolveAuditWorkspace.mockResolvedValue(WORKSPACE_ID)
  mockWriteAuditEvent.mockResolvedValue(undefined)
  mockWriteAuditEventStrict.mockResolvedValue(undefined)
  mockQuery.mockResolvedValue(actorRow())
  mockClientQuery.mockImplementation((sql: string, params?: unknown[]) =>
    db.query(sql, params),
  )
  mockTransaction.mockImplementation(
    async (
      callback: (client: { query: typeof mockClientQuery }) => Promise<unknown>,
    ) => callback({ query: mockClientQuery }),
  )
})

describe('POST /api/training/sessions/:sessionId/messages', () => {
  it('requires authentication before touching the database', async () => {
    mockGetSession.mockResolvedValue(null)

    const response = await post('Practice response')

    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({ error: 'Authentication required' })
    expect(mockQuery).not.toHaveBeenCalled()
    expect(mockTransaction).not.toHaveBeenCalled()
  })

  it('rejects a missing or cross-origin request before touching the database', async () => {
    const missingOrigin = await post('Practice response', { origin: '' })
    const foreignOrigin = await post('Practice response', {
      origin: 'https://evil.example',
    })

    expect(missingOrigin.status).toBe(403)
    expect(foreignOrigin.status).toBe(403)
    expect(await missingOrigin.json()).toEqual({
      error: 'Invalid request origin',
    })
    expect(mockQuery).not.toHaveBeenCalled()
    expect(mockTransaction).not.toHaveBeenCalled()
  })

  it('rejects non-trainee database roles with 403 before writing', async () => {
    for (const role of ['admin', 'faculty', 'patient', 'guest', '']) {
      mockQuery.mockResolvedValueOnce(actorRow(role))

      const response = await post('Practice response')

      expect(response.status).toBe(403)
      expect(await response.json()).toEqual({
        error: 'Trainee journey access required',
        code: 'forbidden-role',
      })
      expect(mockTransaction).not.toHaveBeenCalled()
    }
    expect(db.messages).toHaveLength(0)
  })

  it('denies an unresolvable identity without reaching the transaction', async () => {
    mockResolveInternalUserId.mockResolvedValue(null)

    const response = await post('Practice response')

    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({
      error: 'User identity not resolved',
    })
    expect(mockQuery).not.toHaveBeenCalled()
    expect(mockTransaction).not.toHaveBeenCalled()
  })

  it('writes the trainee message and keyword-matched client reply atomically', async () => {
    const content = 'I feel so nervous about speaking in the meeting.'
    const response = await post(`  ${content}  `)
    const body = (await response.json()) as {
      id: string
      content: string
      createdAt: string
      authorRole: string
      scenarioTurnIndex: number
      replyRuleId: string | null
      replyStatus: string
      idempotentReplay: boolean
      clientReply: {
        id: string
        content: string
        createdAt: string
        authorRole: string
        scenarioTurnIndex: number
        replyRuleId: string | null
      }
    }

    expect(response.status).toBe(201)
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    const expectedTraineeId = await deriveDeterministicUuidV8(
      'training-message:v2',
      ['', SESSION_ID, USER_ID, content],
    )
    const expectedReplyContent =
      'Honestly, my heart races. I worry that if I say the wrong thing, everyone will think I do not know what I am doing.'
    const expectedReplyId = await deriveDeterministicUuidV8(
      'training-client-reply:v1',
      [SESSION_ID, '0', expectedTraineeId],
    )

    expect(body).toMatchObject({
      id: expectedTraineeId,
      content,
      authorRole: 'trainee',
      scenarioTurnIndex: 0,
      replyRuleId: null,
      replyStatus: 'generated',
      idempotentReplay: false,
      clientReply: {
        id: expectedReplyId,
        content: expectedReplyContent,
        authorRole: 'client',
        scenarioTurnIndex: 1,
        replyRuleId: 'meeting-discomfort-t0-feelings',
      },
    })
    expect(body.id).toMatch(UUID_V8)
    expect(body.clientReply.id).toMatch(UUID_V8)
    expect(Number.isNaN(Date.parse(body.createdAt))).toBe(false)
    expect(Number.isNaN(Date.parse(body.clientReply.createdAt))).toBe(false)

    expect(db.messages).toHaveLength(2)
    expect(db.messages.map((row) => row.author_role)).toEqual([
      'trainee',
      'client',
    ])
    expect(db.messages.map((row) => row.scenario_turn_index)).toEqual([0, 1])
    expect(db.messages.map((row) => row.content)).toEqual([
      content,
      expectedReplyContent,
    ])
    expect(db.messages[1]?.reply_rule_id).toBe('meeting-discomfort-t0-feelings')

    const sessionLookup = mockClientQuery.mock.calls.find(([sql]) =>
      String(sql).includes('FROM sessions'),
    )
    expect(String(sessionLookup?.[0])).toContain('therapist_id = $2')
    expect(String(sessionLookup?.[0])).toContain('workspace_id = $3')
    expect(String(sessionLookup?.[0])).toContain(
      "(context->>'practice' = 'true' OR context->>'synthetic' = 'true')",
    )
    expect(String(sessionLookup?.[0])).toContain('FOR UPDATE')
    expect(sessionLookup?.[1]).toEqual([SESSION_ID, USER_ID, WORKSPACE_ID])

    const traineeInsert = mockClientQuery.mock.calls.find(
      ([sql]) =>
        String(sql).includes('INSERT INTO training_session_messages') &&
        String(sql).includes("'trainee'"),
    )
    expect(String(traineeInsert?.[0])).toContain('ON CONFLICT (id) DO NOTHING')
    expect(String(traineeInsert?.[0])).toContain('COUNT(*)')
    expect(traineeInsert?.[1]).toEqual([
      expectedTraineeId,
      SESSION_ID,
      USER_ID,
      content,
    ])

    const clientInsert = mockClientQuery.mock.calls.find(
      ([sql]) =>
        String(sql).includes('INSERT INTO training_session_messages') &&
        String(sql).includes("'client'"),
    )
    expect(String(clientInsert?.[0])).toContain('scenario_turn_index')
    expect(String(clientInsert?.[0])).toContain('reply_rule_id')
    expect(String(clientInsert?.[0])).toContain('ON CONFLICT (id) DO NOTHING')
    expect(clientInsert?.[1]).toEqual([
      expectedReplyId,
      SESSION_ID,
      USER_ID,
      expectedReplyContent,
      1,
      'meeting-discomfort-t0-feelings',
    ])

    expect(mockWriteAuditEventStrict).toHaveBeenCalledTimes(1)
    const [event, auditClient] = mockWriteAuditEventStrict.mock.calls[0] as [
      {
        action: string
        userId: string
        workspaceId: string
        metadata: Record<string, unknown>
      },
      unknown,
    ]
    expect(event.action).toBe('TRAINING_MESSAGE_SENT')
    expect(event.userId).toBe(USER_ID)
    expect(event.workspaceId).toBe(WORKSPACE_ID)
    expect(event.metadata).toEqual({
      sessionId: SESSION_ID,
      messageId: expectedTraineeId,
      turnIndex: 0,
    })
    expect(auditClient).toBeDefined()
    const serialized = JSON.stringify(event.metadata)
    expect(serialized).not.toContain(content)
    expect(serialized).not.toMatch(/email|token|cookie|content|transcript/i)
    expect(mockWriteAuditEvent).not.toHaveBeenCalled()
    expect(db.events).toHaveLength(0)
  })

  it('returns the scripted turn default reply when no keyword matches', async () => {
    db.seedMessage({
      session_id: SESSION_ID,
      therapist_id: USER_ID,
      content: 'I feel nervous.',
      author_role: 'trainee',
      scenario_turn_index: 0,
      reply_rule_id: null,
    })

    const response = await post('zzzz qqqq')
    const body = (await response.json()) as {
      id: string
      scenarioTurnIndex: number
      replyStatus: string
      clientReply: {
        content: string
        scenarioTurnIndex: number
        replyRuleId: string | null
      }
    }

    expect(response.status).toBe(201)
    expect(body.scenarioTurnIndex).toBe(1)
    expect(body.replyStatus).toBe('generated')
    expect(body.clientReply).toEqual({
      id: expect.stringMatching(UUID_V8),
      content:
        'That makes sense. I want to feel less caught off guard next time.',
      createdAt: expect.any(String),
      authorRole: 'client',
      scenarioTurnIndex: 2,
      replyRuleId: null,
    })
    expect(db.messages).toHaveLength(3)
    expect(db.messages[2]?.reply_rule_id).toBeNull()
    expect(db.messages[2]?.scenario_turn_index).toBe(2)
  })

  it('returns the scenario fallback reply when the trainee turns are exhausted', async () => {
    for (const turnIndex of [0, 1, 2]) {
      db.seedMessage({
        session_id: SESSION_ID,
        therapist_id: USER_ID,
        content: `trainee turn ${turnIndex}`,
        author_role: 'trainee',
        scenario_turn_index: turnIndex,
        reply_rule_id: null,
      })
    }

    const response = await post('zzzz qqqq')
    const body = (await response.json()) as {
      scenarioTurnIndex: number
      clientReply: {
        content: string
        scenarioTurnIndex: number
        replyRuleId: string | null
      }
    }

    expect(response.status).toBe(201)
    expect(body.scenarioTurnIndex).toBe(3)
    expect(body.clientReply).toEqual({
      id: expect.stringMatching(UUID_V8),
      content:
        'I am still thinking that through. Could you ask me a little more about what you mean?',
      createdAt: expect.any(String),
      authorRole: 'client',
      scenarioTurnIndex: 4,
      replyRuleId: null,
    })
    expect(db.messages).toHaveLength(5)
  })

  it('keeps legacy sessions without a scenario sendable with a null client reply', async () => {
    db = createFakeMessageDb()
    seedOwnedSession({ scenario_id: null, scenario_version: null })
    mockClientQuery.mockImplementation((sql: string, params?: unknown[]) =>
      db.query(sql, params),
    )

    const response = await post('Practice response')
    const body = (await response.json()) as {
      id: string
      authorRole: string
      replyStatus: string
      clientReply: unknown
    }

    expect(response.status).toBe(201)
    expect(body.authorRole).toBe('trainee')
    expect(body.replyStatus).toBe('scenario-unavailable')
    expect(body.clientReply).toBeNull()
    expect(db.messages).toHaveLength(1)
    expect(db.messages[0]?.author_role).toBe('trainee')
    expect(mockWriteAuditEventStrict).toHaveBeenCalledTimes(1)
  })

  it('answers 404 when the session belongs to another trainee', async () => {
    db = createFakeMessageDb()
    seedOwnedSession({ therapist_id: OTHER_USER_ID })
    mockClientQuery.mockImplementation((sql: string, params?: unknown[]) =>
      db.query(sql, params),
    )

    const response = await post('Practice response')

    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({
      error: 'Training session not found',
    })
    expect(db.messages).toHaveLength(0)
    expect(mockWriteAuditEventStrict).not.toHaveBeenCalled()
  })

  it('answers 404 when the session is in another workspace', async () => {
    db = createFakeMessageDb()
    seedOwnedSession({ workspace_id: OTHER_WORKSPACE_ID })
    mockClientQuery.mockImplementation((sql: string, params?: unknown[]) =>
      db.query(sql, params),
    )

    const response = await post('Practice response')

    expect(response.status).toBe(404)
    expect(db.messages).toHaveLength(0)
  })

  it('accepts a practice-only session without the legacy synthetic flag', async () => {
    db = createFakeMessageDb()
    seedOwnedSession({ context: { practice: true } })
    mockClientQuery.mockImplementation((sql: string, params?: unknown[]) =>
      db.query(sql, params),
    )

    const response = await post('Practice response')

    expect(response.status).toBe(201)
    expect(db.messages).toHaveLength(2)
  })

  it('answers 404 for non-training or non-practice sessions', async () => {
    for (const overrides of [
      { session_type: 'therapy' },
      { context: { synthetic: false } },
      { context: { practice: false } },
      { context: {} },
    ] as const) {
      db = createFakeMessageDb()
      seedOwnedSession(overrides)
      mockClientQuery.mockImplementation((sql: string, params?: unknown[]) =>
        db.query(sql, params),
      )

      const response = await post('Practice response')

      expect(response.status).toBe(404)
      expect(db.messages).toHaveLength(0)
    }
  })

  it('writes TRAINING_MESSAGE_SENT journey events when the events table exists', async () => {
    db.setEventsTableExists(true)
    const content = 'I feel nervous about speaking in the meeting.'
    const response = await post(content)
    const body = (await response.json()) as {
      id: string
      clientReply: { id: string; replyRuleId: string | null }
    }

    expect(response.status).toBe(201)
    expect(body.clientReply.replyRuleId).toBe('meeting-discomfort-t0-feelings')
    expect(db.events).toHaveLength(2)
    expect(db.events.map((event) => event.event_type)).toEqual([
      'trainee_message_sent',
      'client_reply_sent',
    ])
    expect(db.events[0]).toMatchObject({
      session_id: SESSION_ID,
      workspace_id: WORKSPACE_ID,
      actor_user_id: USER_ID,
      metadata: {
        messageId: body.id,
        authorRole: 'trainee',
        scenarioTurnIndex: 0,
      },
    })
    expect(db.events[1]).toMatchObject({
      session_id: SESSION_ID,
      workspace_id: WORKSPACE_ID,
      actor_user_id: USER_ID,
      metadata: {
        messageId: body.clientReply.id,
        replyToMessageId: body.id,
        authorRole: 'client',
        scenarioTurnIndex: 1,
        replyRuleId: body.clientReply.replyRuleId,
      },
    })
    expect(JSON.stringify(db.events)).not.toContain(content)
  })

  it('rejects invalid inputs before identity resolution or database access', async () => {
    const cases: Array<[string, Parameters<typeof request>[1], unknown]> = [
      ['malformed session UUID', { sessionId: 'invalid-uuid' }, 'Practice'],
      [
        'malformed submission UUID',
        { submissionId: 'invalid-uuid' },
        'Practice',
      ],
      ['missing content', {}, undefined],
      ['non-string content', {}, 7],
      ['blank content', {}, '   '],
      ['overlong content', {}, 'x'.repeat(1001)],
      ['NUL in content', {}, 'Practice\0response'],
    ]

    for (const [, options, content] of cases) {
      const response = await post(content, options)
      expect(response.status).toBe(400)
    }

    const invalidJson = await invoke({
      request: new Request(
        `http://localhost/api/training/sessions/${SESSION_ID}/messages`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Origin': 'http://localhost',
          },
          body: '{',
        },
      ),
      params: { sessionId: SESSION_ID },
    })
    expect(invalidJson.status).toBe(400)
    expect(mockResolveInternalUserId).not.toHaveBeenCalled()
    expect(mockQuery).not.toHaveBeenCalled()
    expect(mockTransaction).not.toHaveBeenCalled()
    expect(mockGetPoolQuery).not.toHaveBeenCalled()
  })
})
