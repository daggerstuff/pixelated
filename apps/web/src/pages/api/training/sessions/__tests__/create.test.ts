import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const {
  mockQuery,
  mockTransaction,
  mockGetSession,
  mockResolveInternalUserId,
  mockWriteAuditEventStrict,
  mockWriteAuditEvent,
} = vi.hoisted(() => ({
  mockQuery: vi.fn(),
  mockTransaction: vi.fn(),
  mockGetSession: vi.fn(),
  mockResolveInternalUserId: vi.fn(),
  mockWriteAuditEventStrict: vi.fn(),
  mockWriteAuditEvent: vi.fn(),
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

import { JOURNEY_EVENTS_TABLE_SQL } from '@/lib/services/training/journey-events'
import { resolveScenarioForCreation } from '@/lib/services/training/session-create'
import { deriveDeterministicUuidV8 } from '@/lib/services/training/session-http'
import { loadScenarioCatalog } from '@/lib/training/catalog'

import { POST } from '../index'

const USER_ID = '6cf52d73-8188-487f-a1c6-4ebc014328c0'
const WORKSPACE_ID = '00000000-0000-0000-0000-000000000001'
const SCENARIO_ID = 'synthetic-missed-goal'

const invoke = (request: Request) =>
  (POST as unknown as (value: object) => Promise<Response>)({ request })

const jsonRequest = (body: unknown, headers: Record<string, string> = {}) =>
  new Request('http://localhost/api/training/sessions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })

const actorRow = (role = 'therapist') => ({
  rows: [{ workspace_id: WORKSPACE_ID, role }],
})

const sessionRow = (id: string) => ({
  id,
  scenario_id: SCENARIO_ID,
  scenario_version: '2.0.0',
  attempt_number: 1,
  parent_session_id: null,
  state: 'active',
  created_at: new Date('2026-12-29T10:00:00.000Z'),
})

const openingMessageRow = (id = '11111111-1111-4111-8111-111111111111') => ({
  id,
  content:
    'I said I would finish the project by Friday, and I did not. I keep going over what I got wrong. I do not want to make excuses, but I feel stuck.',
  author_role: 'client',
  scenario_turn_index: 0,
  reply_rule_id: null,
  created_at: new Date('2026-12-29T10:00:00.000Z'),
})

beforeEach(() => {
  vi.clearAllMocks()
  mockQuery.mockReset()
  mockGetSession.mockResolvedValue({
    user: { id: 'auth0|trainee', role: 'trainee' },
  })
  mockResolveInternalUserId.mockResolvedValue(USER_ID)
  mockWriteAuditEventStrict.mockResolvedValue(undefined)
  mockWriteAuditEvent.mockResolvedValue(undefined)
  mockTransaction.mockImplementation(
    async (
      callback: (client: { query: typeof mockQuery }) => Promise<unknown>,
    ) => callback({ query: mockQuery }),
  )
})

afterEach(() => {
  vi.useRealTimers()
})

describe('POST /api/training/sessions', () => {
  it('requires authentication before parsing or querying', async () => {
    mockGetSession.mockResolvedValue(null)

    const response = await invoke(jsonRequest({ scenario: SCENARIO_ID }))

    expect(response.status).toBe(401)
    expect(mockQuery).not.toHaveBeenCalled()
    expect(mockTransaction).not.toHaveBeenCalled()
  })

  it('rejects non-trainee database roles with 403 before creating anything', async () => {
    for (const role of ['admin', 'faculty', 'patient']) {
      mockQuery.mockReset()
      mockQuery.mockResolvedValueOnce(actorRow(role))

      const response = await invoke(jsonRequest({ scenario: SCENARIO_ID }))

      expect(response.status).toBe(403)
      expect(mockTransaction).not.toHaveBeenCalled()
    }
  })

  it('rejects an unknown scenario with 404 and creates nothing', async () => {
    mockQuery.mockResolvedValueOnce(actorRow('trainee'))

    const response = await invoke(
      jsonRequest({ scenario: 'synthetic-not-a-scenario' }),
    )
    const body = await response.json()

    expect(response.status).toBe(404)
    expect(body).toEqual({
      error: 'Scenario not found',
      code: 'scenario-not-found',
    })
    expect(mockTransaction).not.toHaveBeenCalled()
    expect(mockWriteAuditEventStrict).not.toHaveBeenCalled()
  })

  it('rejects a missing scenario with 400', async () => {
    const response = await invoke(jsonRequest({}))

    expect(response.status).toBe(400)
    expect(mockQuery).not.toHaveBeenCalled()
  })

  it('creates the session, opening turn, and audit event before migration 034', async () => {
    const sessionId = await deriveDeterministicUuidV8('training-session:v1', [
      WORKSPACE_ID,
      USER_ID,
      'create-1',
    ])
    mockQuery
      .mockResolvedValueOnce(actorRow('trainee'))
      .mockResolvedValueOnce({ rows: [sessionRow(sessionId)] })
      .mockResolvedValueOnce({ rows: [openingMessageRow()] })
      .mockResolvedValueOnce({ rows: [{ present: false }] })

    const response = await invoke(
      jsonRequest({ scenario: SCENARIO_ID }, { 'Idempotency-Key': 'create-1' }),
    )
    const body = await response.json()

    expect(response.status).toBe(201)
    expect(body).toMatchObject({
      sessionId,
      scenarioId: SCENARIO_ID,
      scenarioVersion: '2.0.0',
      attemptNumber: 1,
      parentSessionId: null,
      state: 'active',
      createdAt: '2026-12-29T10:00:00.000Z',
      idempotentReplay: false,
      scenario: {
        id: SCENARIO_ID,
        version: '2.0.0',
        title: 'When a goal was missed',
        difficulty: 'intermediate',
      },
      openingMessage: {
        authorRole: 'client',
        scenarioTurnIndex: 0,
        content:
          'I said I would finish the project by Friday, and I did not. I keep going over what I got wrong. I do not want to make excuses, but I feel stuck.',
      },
    })
    const sessionInsert = mockQuery.mock.calls.find(([sql]) =>
      String(sql).includes('INSERT INTO sessions'),
    )
    expect(sessionInsert?.[1]?.[0]).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    )
    expect(sessionInsert?.[0]).toContain('workspace_id')
    expect(sessionInsert?.[0]).toContain('scenario_id')
    expect(sessionInsert?.[0]).toContain('scenario_version')
    expect(sessionInsert?.[0]).toContain('ON CONFLICT (id) DO NOTHING')
    const sessionParams = sessionInsert?.[1] as unknown[]
    expect(sessionParams.slice(0, 3)).toEqual([
      sessionId,
      USER_ID,
      WORKSPACE_ID,
    ])
    const context = JSON.parse(sessionParams[3] as string) as {
      practice: boolean
      synthetic: boolean
      clientProfile: { name: string; age: number }
      difficultyLevel: string
    }
    expect(context.practice).toBe(true)
    expect(context.synthetic).toBe(true)
    expect(context.clientProfile.name).toBe('Sam')
    expect(context.difficultyLevel).toBe('intermediate')
    expect(sessionParams.slice(4)).toEqual([SCENARIO_ID, '2.0.0'])

    const messageInsert = mockQuery.mock.calls.find(([sql]) =>
      String(sql).includes('INSERT INTO training_session_messages'),
    )
    expect(messageInsert?.[0]).toContain("'client'")
    expect(messageInsert?.[0]).toContain('scenario_turn_index')
    const messageParams = messageInsert?.[1]
    expect(Array.isArray(messageParams)).toBe(true)
    expect((messageParams as unknown[]).slice(1, 3)).toEqual([
      sessionId,
      USER_ID,
    ])

    expect(mockWriteAuditEventStrict).toHaveBeenCalledTimes(1)
    const auditCall = mockWriteAuditEventStrict.mock.calls[0]
    expect(auditCall?.[0]).toMatchObject({
      action: 'TRAINING_SESSION_CREATED',
      userId: USER_ID,
      workspaceId: WORKSPACE_ID,
      resourceType: 'training_session',
      resourceId: sessionId,
      metadata: {
        sessionId,
        scenarioId: SCENARIO_ID,
        scenarioVersion: '2.0.0',
        attemptNumber: 1,
      },
    })
    expect(auditCall?.[1]).toBeDefined()
    expect(mockQuery).toHaveBeenCalledWith(JOURNEY_EVENTS_TABLE_SQL)
    expect(mockQuery).not.toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO training_journey_events'),
      expect.any(Array),
    )
  })

  it('writes session and opening client-turn journey events and replays without repeating any writes', async () => {
    const sessions = new Map<string, ReturnType<typeof sessionRow>>()
    mockQuery.mockImplementation(
      async (sql: string, params: unknown[] = []) => {
        if (sql.includes('SELECT workspace_id, role FROM users')) {
          return actorRow('trainee')
        }
        if (sql.includes('INSERT INTO sessions')) {
          const id = params[0] as string
          if (sessions.has(id)) return { rows: [] }
          const row = sessionRow(id)
          sessions.set(id, row)
          return { rows: [row] }
        }
        if (sql.includes('INSERT INTO training_session_messages')) {
          return { rows: [openingMessageRow()] }
        }
        if (sql === JOURNEY_EVENTS_TABLE_SQL) {
          return { rows: [{ present: true }] }
        }
        if (sql.includes('FROM sessions') && sql.includes('WHERE id = $1')) {
          const row = sessions.get(params[0] as string)
          return { rows: row ? [row] : [] }
        }
        if (sql.includes('FROM training_session_messages')) {
          return { rows: [openingMessageRow()] }
        }
        return { rows: [] }
      },
    )

    const headers = { 'Idempotency-Key': 'replay-key-1' }
    const first = await invoke(jsonRequest({ scenario: SCENARIO_ID }, headers))
    const second = await invoke(jsonRequest({ scenario: SCENARIO_ID }, headers))
    const firstBody = await first.json()
    const secondBody = await second.json()

    expect(first.status).toBe(201)
    expect(second.status).toBe(201)
    expect(secondBody.sessionId).toBe(firstBody.sessionId)
    expect(secondBody.idempotentReplay).toBe(true)
    expect(sessions.size).toBe(1)
    expect(mockWriteAuditEventStrict).toHaveBeenCalledTimes(1)
    expect(
      mockQuery.mock.calls.filter(([sql]) =>
        String(sql).includes('INSERT INTO training_session_messages'),
      ),
    ).toHaveLength(1)
    const openingInsert = mockQuery.mock.calls.find(([sql]) =>
      String(sql).includes('INSERT INTO training_session_messages'),
    )
    const openingMessageId = (openingInsert?.[1] as unknown[] | undefined)?.[0]
    const eventWrites = mockQuery.mock.calls.filter(([sql]) =>
      String(sql).includes('INSERT INTO training_journey_events'),
    )
    expect(eventWrites).toEqual([
      [
        expect.any(String),
        [
          expect.any(String),
          firstBody.sessionId,
          WORKSPACE_ID,
          'TRAINING_SESSION_CREATED',
          USER_ID,
          JSON.stringify({
            sessionId: firstBody.sessionId,
            scenarioId: SCENARIO_ID,
            scenarioVersion: '2.0.0',
            attemptNumber: 1,
          }),
        ],
      ],
      [
        expect.any(String),
        [
          expect.any(String),
          firstBody.sessionId,
          WORKSPACE_ID,
          'client_reply_sent',
          USER_ID,
          JSON.stringify({
            messageId: openingMessageId,
            authorRole: 'client',
            scenarioTurnIndex: 0,
          }),
        ],
      ],
    ])
  })

  it('answers form submissions with a 303 redirect to the created session', async () => {
    const sessionId = '33333333-3333-4333-8333-333333333333'
    mockQuery
      .mockResolvedValueOnce(actorRow('therapist'))
      .mockResolvedValueOnce({ rows: [sessionRow(sessionId)] })
      .mockResolvedValueOnce({ rows: [openingMessageRow()] })

    const request = new Request('http://localhost/api/training/sessions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ scenario: SCENARIO_ID }).toString(),
    })

    const response = await invoke(request)

    expect(response.status).toBe(303)
    expect(response.headers.get('location')).toBe(
      `/training/session/${sessionId}`,
    )
    expect(response.headers.get('cache-control')).toBe('no-store')
  })

  it('reads the scenario from the query string when the body is absent', async () => {
    mockQuery
      .mockResolvedValueOnce(actorRow('trainee'))
      .mockResolvedValueOnce({
        rows: [sessionRow('44444444-4444-4444-8444-444444444444')],
      })
      .mockResolvedValueOnce({ rows: [openingMessageRow()] })

    const response = await invoke(
      new Request(
        `http://localhost/api/training/sessions?scenario=${SCENARIO_ID}`,
        { method: 'POST' },
      ),
    )

    expect(response.status).toBe(201)
  })

  it('maps a database outage to 503 with Retry-After', async () => {
    mockQuery.mockRejectedValueOnce(
      Object.assign(new Error('Database connection could not be acquired'), {
        code: 'DB_UNAVAILABLE',
      }),
    )

    const response = await invoke(jsonRequest({ scenario: SCENARIO_ID }))

    expect(response.status).toBe(503)
    expect(response.headers.get('retry-after')).toBe('1')
  })

  it('maps a stalled identity lookup to the 8s deadline 503', async () => {
    vi.useFakeTimers()
    mockResolveInternalUserId.mockReturnValue(new Promise(() => {}))

    const pending = invoke(jsonRequest({ scenario: SCENARIO_ID }))
    await vi.advanceTimersByTimeAsync(8_000)
    const response = await pending

    expect(response.status).toBe(503)
    expect(response.headers.get('retry-after')).toBe('1')
  })
})

describe('resolveScenarioForCreation', () => {
  it('refuses an unapproved catalog and unknown scenario ids', () => {
    const unapproved = loadScenarioCatalog({ schemaVersion: 1 })
    expect(resolveScenarioForCreation(unapproved, SCENARIO_ID)).toEqual({
      status: 'catalog-not-approved',
      reason: 'schema-version-unsupported',
    })

    const approved = loadScenarioCatalog()
    expect(resolveScenarioForCreation(approved, 'unknown-scenario')).toEqual({
      status: 'scenario-not-found',
    })
  })
})
