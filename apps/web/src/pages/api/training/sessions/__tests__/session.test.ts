import { beforeEach, describe, expect, it, vi } from 'vitest'

const {
  mockQuery,
  mockGetSession,
  mockResolveAuditWorkspace,
  mockWriteAuditEvent,
} = vi.hoisted(() => ({
  mockQuery: vi.fn(),
  mockGetSession: vi.fn(),
  mockResolveAuditWorkspace: vi.fn(),
  mockWriteAuditEvent: vi.fn(),
}))

vi.mock('@/lib/auth/session', () => ({ getSession: mockGetSession }))
vi.mock('@/lib/audit/postgres', () => ({
  resolveAuditWorkspace: mockResolveAuditWorkspace,
  writeAuditEvent: mockWriteAuditEvent,
}))
vi.mock('@/lib/auth/internal-identity', () => ({
  resolveInternalUserId: async (principal: { id?: string } | null) =>
    principal?.id ?? null,
}))
vi.mock('@/lib/db', () => ({
  getPool: () => ({ query: mockQuery }),
  query: mockQuery,
  isDatabaseUnavailableError: () => false,
}))

import { GET } from '../[sessionId]'

const USER_ID = '6cf52d73-8188-487f-a1c6-4ebc014328c0'
const FACULTY_ID = '9d1f0a54-1c7e-4a25-9f6b-2f0f9d1c7a11'
const UNRELATED_ID = '2a1f7f0b-8c4c-4a5f-9a3b-6f5a1c2d3e4f'
const WORKSPACE_ID = '00000000-0000-0000-0000-000000000001'
const SESSION_ID = '7a62430b-a01a-4eaf-8eb8-517e70ffb20d'
const ROOT_SESSION_ID = '7a62430b-a01a-4eaf-8eb8-517e70ffb20c'

const authenticatedSession = {
  user: { id: USER_ID, role: 'therapist' },
  expires: new Date(Date.now() + 60_000).toISOString(),
}

const invoke = (context: object) =>
  (GET as unknown as (value: object) => Promise<Response>)(context)

const request = () =>
  new Request(`http://localhost/api/training/sessions/${SESSION_ID}`)

const sessionRow = (overrides: Record<string, unknown> = {}) => ({
  id: SESSION_ID,
  scenario_id: 'synthetic-meeting-discomfort',
  scenario_version: '2.0.0',
  attempt_number: 2,
  parent_session_id: ROOT_SESSION_ID,
  state: 'active',
  created_at: new Date('2026-12-29T10:05:00.000Z'),
  context: {
    internalMetadata: 'not exposed',
    practice: true,
    clientProfile: {
      name: 'Dana Whitfield',
      age: 31,
      gender: 'unspecified',
      personalityType: 'reflective',
      presentingProblem: 'Work stress',
      triggers: ['workplace conflict'],
      strengths: ['support network'],
    },
    difficultyLevel: 'intermediate',
  },
  ...overrides,
})

beforeEach(() => {
  vi.clearAllMocks()
  mockGetSession.mockResolvedValue(authenticatedSession)
  mockResolveAuditWorkspace.mockResolvedValue(WORKSPACE_ID)
  mockWriteAuditEvent.mockResolvedValue(undefined)
})

describe('GET /api/training/sessions/:sessionId', () => {
  it('requires authentication before querying session data', async () => {
    mockGetSession.mockResolvedValue(null)

    const response = await invoke({
      request: request(),
      params: { sessionId: SESSION_ID },
    })

    expect(response.status).toBe(401)
    expect(mockQuery).not.toHaveBeenCalled()
  })

  it('returns scenario metadata, author roles, attempt chain, and feedback summary', async () => {
    mockQuery
      .mockResolvedValueOnce({
        rowCount: 1,
        rows: [sessionRow()],
      })
      .mockResolvedValueOnce({
        rows: [
          {
            id: 'cf3f44d1-adb0-4db2-96e1-5481fa80872b',
            content: 'Opening client turn',
            author_role: 'client',
            scenario_turn_index: 0,
            reply_rule_id: null,
            created_at: new Date('2026-12-29T10:05:00.000Z'),
          },
          {
            id: 'cf3f44d1-adb0-4db2-96e1-5481fa80872c',
            content: 'Prior practice message',
            author_role: 'trainee',
            scenario_turn_index: null,
            reply_rule_id: null,
            created_at: new Date('2026-12-29T10:06:00.000Z'),
          },
        ],
      })
      .mockResolvedValueOnce({
        rows: [
          {
            id: ROOT_SESSION_ID,
            parent_session_id: null,
            attempt_number: 1,
            state: 'completed',
            created_at: new Date('2026-12-29T10:00:00.000Z'),
          },
          {
            id: SESSION_ID,
            parent_session_id: ROOT_SESSION_ID,
            attempt_number: 2,
            state: 'active',
            created_at: new Date('2026-12-29T10:05:00.000Z'),
          },
        ],
      })
      .mockResolvedValueOnce({
        rows: [
          {
            id: 'f1f1f1f1-1111-4111-8111-111111111111',
            author_role: 'system',
            author_user_id: null,
            transcript_revision_hash: 'a'.repeat(64),
            rubric_version: '2026.12.1',
            dimensions: [{ id: 'empathy', score: 3 }],
            cited_turn_ids: ['cf3f44d1-adb0-4db2-96e1-5481fa80872c'],
            comments: null,
            created_at: new Date('2026-12-29T10:07:00.000Z'),
            total_count: 1,
          },
        ],
      })

    const response = await invoke({
      request: request(),
      params: { sessionId: SESSION_ID },
    })
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body).toMatchObject({
      sessionId: SESSION_ID,
      scenarioId: 'synthetic-meeting-discomfort',
      scenarioVersion: '2.0.0',
      attemptNumber: 2,
      parentSessionId: ROOT_SESSION_ID,
      rootSessionId: ROOT_SESSION_ID,
      state: 'active',
      createdAt: '2026-12-29T10:05:00.000Z',
      scenario: {
        id: 'synthetic-meeting-discomfort',
        version: '2.0.0',
        title: 'Discomfort in a team meeting',
        difficulty: 'beginner',
      },
      clientProfile: {
        name: 'Dana Whitfield',
        age: 31,
        gender: 'unspecified',
        personalityType: 'reflective',
        presentingProblem: 'Work stress',
        triggers: ['workplace conflict'],
        strengths: ['support network'],
      },
      difficultyLevel: 'intermediate',
      messages: [
        {
          id: 'cf3f44d1-adb0-4db2-96e1-5481fa80872b',
          content: 'Opening client turn',
          authorRole: 'client',
          scenarioTurnIndex: 0,
          replyRuleId: null,
          createdAt: '2026-12-29T10:05:00.000Z',
        },
        {
          id: 'cf3f44d1-adb0-4db2-96e1-5481fa80872c',
          content: 'Prior practice message',
          authorRole: 'trainee',
          scenarioTurnIndex: null,
          replyRuleId: null,
          createdAt: '2026-12-29T10:06:00.000Z',
        },
      ],
      attemptChain: [
        {
          sessionId: ROOT_SESSION_ID,
          attemptNumber: 1,
          parentSessionId: null,
          isCurrent: false,
          state: 'completed',
          createdAt: '2026-12-29T10:00:00.000Z',
        },
        {
          sessionId: SESSION_ID,
          attemptNumber: 2,
          parentSessionId: ROOT_SESSION_ID,
          isCurrent: true,
          state: 'active',
          createdAt: '2026-12-29T10:05:00.000Z',
        },
      ],
      feedbackSummary: {
        count: 1,
        latest: {
          id: 'f1f1f1f1-1111-4111-8111-111111111111',
          authorRole: 'system',
          rubricVersion: '2026.12.1',
          transcriptRevisionHash: 'a'.repeat(64),
          citedTurnIds: ['cf3f44d1-adb0-4db2-96e1-5481fa80872c'],
          createdAt: '2026-12-29T10:07:00.000Z',
        },
      },
    })
    expect(mockQuery.mock.calls[0]?.[0]).toContain('therapist_id = $2')
    expect(mockQuery.mock.calls[0]?.[0]).toContain('workspace_id = $3')
    expect(mockQuery.mock.calls[0]?.[0]).toContain("session_type = 'training'")
    expect(mockQuery.mock.calls[0]?.[1]).toEqual([
      SESSION_ID,
      USER_ID,
      WORKSPACE_ID,
    ])

    expect(mockWriteAuditEvent).toHaveBeenCalledTimes(1)
    const event = mockWriteAuditEvent.mock.calls[0]?.[0] as {
      action: string
      userId: string
      workspaceId: string
      metadata: Record<string, unknown>
    }
    expect(event.action).toBe('TRAINING_SESSION_READ')
    expect(event.userId).toBe(USER_ID)
    expect(event.workspaceId).toBe(WORKSPACE_ID)
    expect(event.metadata).toEqual({
      sessionId: SESSION_ID,
      scenarioId: 'synthetic-meeting-discomfort',
      attemptNumber: 2,
    })
    const serialized = JSON.stringify(event.metadata)
    expect(serialized).not.toContain('Synthetic Client')
    expect(serialized).not.toContain('Work stress')
    expect(serialized).not.toContain('Prior practice message')
    expect(serialized).not.toContain('not exposed')
    expect(serialized).not.toMatch(
      /email|token|cookie|content|transcript|clientprofile/i,
    )
  })

  it('returns an empty feedback summary when the feedback table is not migrated yet', async () => {
    mockQuery
      .mockResolvedValueOnce({ rowCount: 1, rows: [sessionRow()] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockRejectedValueOnce(
        Object.assign(
          new Error('relation "training_session_feedback" does not exist'),
          {
            code: '42P01',
          },
        ),
      )

    const response = await invoke({
      request: request(),
      params: { sessionId: SESSION_ID },
    })
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.feedbackSummary).toEqual({ count: 0, latest: null })
    expect(body.messages).toEqual([])
  })

  it('admits the assigned faculty coach to the session read', async () => {
    mockGetSession.mockResolvedValue({
      user: { id: FACULTY_ID, role: 'faculty' },
      expires: new Date(Date.now() + 60_000).toISOString(),
    })
    mockQuery
      .mockResolvedValueOnce({
        rowCount: 1,
        rows: [sessionRow({ therapist_id: USER_ID })],
      })
      .mockResolvedValueOnce({
        rows: [
          {
            id: 'cf3f44d1-adb0-4db2-96e1-5481fa80872b',
            content: 'Opening client turn',
            author_role: 'client',
            scenario_turn_index: 0,
            reply_rule_id: null,
            created_at: new Date('2026-12-29T10:05:00.000Z'),
          },
        ],
      })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })

    const response = await invoke({
      request: request(),
      params: { sessionId: SESSION_ID },
    })
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.sessionId).toBe(SESSION_ID)
    expect(body.messages).toHaveLength(1)
    const firstSql = mockQuery.mock.calls[0]?.[0] as string
    expect(firstSql).toContain('coach_assignment')
    expect(firstSql).toContain('ca.faculty = $2')
    expect(firstSql).toContain('workspace_id = $3')
    expect(mockQuery.mock.calls[0]?.[1]).toEqual([
      SESSION_ID,
      FACULTY_ID,
      WORKSPACE_ID,
    ])
    expect(mockQuery.mock.calls[1]?.[1]).toEqual([SESSION_ID, USER_ID])
    expect(mockWriteAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'TRAINING_SESSION_READ',
        userId: FACULTY_ID,
        workspaceId: WORKSPACE_ID,
      }),
    )
  })

  it('denies a same-workspace caller who is neither owner nor assigned faculty', async () => {
    mockGetSession.mockResolvedValue({
      user: { id: UNRELATED_ID, role: 'therapist' },
      expires: new Date(Date.now() + 60_000).toISOString(),
    })
    mockQuery.mockResolvedValueOnce({ rowCount: 0, rows: [] })

    const response = await invoke({
      request: request(),
      params: { sessionId: SESSION_ID },
    })

    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: 'Session not found' })
    expect(mockQuery.mock.calls[0]?.[1]).toEqual([
      SESSION_ID,
      UNRELATED_ID,
      WORKSPACE_ID,
    ])
  })

  it('returns 404 for a session owned by another user or workspace', async () => {
    mockQuery.mockResolvedValueOnce({ rowCount: 0, rows: [] })

    const response = await invoke({
      request: request(),
      params: { sessionId: SESSION_ID },
    })

    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: 'Session not found' })
  })

  it('returns 404 when the session has no approved training context', async () => {
    mockQuery.mockResolvedValueOnce({
      rowCount: 1,
      rows: [
        sessionRow({
          context: {
            practice: true,
            clientProfile: { name: 'Incomplete' },
          },
        }),
      ],
    })

    const response = await invoke({
      request: request(),
      params: { sessionId: SESSION_ID },
    })

    expect(response.status).toBe(404)
  })

  it('returns a legacy synthetic session while the rename is in transition', async () => {
    mockQuery
      .mockResolvedValueOnce({
        rowCount: 1,
        rows: [
          sessionRow({
            context: {
              synthetic: true,
              clientProfile: {
                name: 'Dana Whitfield',
                age: 31,
                gender: 'unspecified',
                personalityType: 'reflective',
                presentingProblem: 'Work stress',
              },
              difficultyLevel: 'intermediate',
            },
          }),
        ],
      })
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })

    const response = await invoke({
      request: request(),
      params: { sessionId: SESSION_ID },
    })

    expect(response.status).toBe(200)
    const body = (await response.json()) as { clientProfile: { name: string } }
    expect(body.clientProfile.name).toBe('Dana Whitfield')
  })

  it('does not expose ordinary sessions as practice training sessions', async () => {
    mockQuery.mockResolvedValueOnce({
      rowCount: 1,
      rows: [
        sessionRow({
          context: {
            practice: false,
            clientProfile: {
              name: 'Private Session',
              age: 41,
              gender: 'unspecified',
              personalityType: 'reflective',
              presentingProblem: 'Personal information',
            },
            difficultyLevel: 'intermediate',
          },
        }),
      ],
    })

    const response = await invoke({
      request: request(),
      params: { sessionId: SESSION_ID },
    })

    expect(response.status).toBe(404)
  })

  it('rejects malformed session IDs before querying', async () => {
    const response = await invoke({
      request: request(),
      params: { sessionId: 'not-a-uuid' },
    })

    expect(response.status).toBe(400)
    expect(mockQuery).not.toHaveBeenCalled()
  })
})
