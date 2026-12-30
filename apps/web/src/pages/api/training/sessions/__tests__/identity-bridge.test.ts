import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  createFakeMessageDb,
  type FakeMessageDb,
} from './message-route-fixtures'
import {
  configureTrainingModelEnv,
  createTrainingModelFetch,
  restoreTrainingModelEnv,
  TRAINING_MODEL_REPLY,
} from './model-route-fixtures'

const {
  mockQuery,
  mockClientQuery,
  mockTransaction,
  mockGetSession,
  mockResolveInternalUserId,
  mockResolveAuditWorkspace,
  mockWriteAuditEvent,
  mockWriteAuditEventStrict,
} = vi.hoisted(() => ({
  mockQuery: vi.fn(),
  mockClientQuery: vi.fn(),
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
vi.mock('@/lib/db', () => ({
  getPool: () => ({ query: mockQuery }),
  query: mockQuery,
  transaction: mockTransaction,
  // Mirrors the real predicate so the route's 503 mapping is exercised.
  isDatabaseUnavailableError: (error: unknown) =>
    (error as { code?: string } | null)?.code === 'DB_UNAVAILABLE',
}))
vi.mock('@/lib/auth/internal-identity', () => ({
  resolveInternalUserId: mockResolveInternalUserId,
}))

import { GET } from '../[sessionId]'
import { POST } from '../[sessionId]/messages'

const ORG_A_UUID = '6cf52d73-8188-487f-a1c6-4ebc014328c0'
const ORG_B_UUID = '9d1f0a54-1c7e-4a25-9f6b-2f0f9d1c7a11'
const WORKSPACE_A = '00000000-0000-0000-0000-000000000001'
const WORKSPACE_B = '00000000-0000-0000-0000-000000000002'
const SESSION_A = '7a62430b-a01a-4eaf-8eb8-517e70ffb20d'
const SESSION_B = 'bb682d68-2338-48f0-8ac5-e0243b1346d2'
const SCENARIO_ID = 'synthetic-meeting-discomfort'

const principal = (id: string) => ({ user: { id, role: 'therapist' } })

const invokeGet = (sessionId: string) =>
  (GET as unknown as (value: object) => Promise<Response>)({
    request: new Request(`http://localhost/api/training/sessions/${sessionId}`),
    params: { sessionId },
  })

const invokePost = (sessionId: string, content = 'Trainee reply') =>
  (POST as unknown as (value: object) => Promise<Response>)({
    request: new Request(
      `http://localhost/api/training/sessions/${sessionId}/messages`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Origin': 'http://localhost',
        },
        body: JSON.stringify({ content }),
      },
    ),
    params: { sessionId },
  })

const actorRow = (userId: string, workspaceId: string) => ({
  rows: [{ workspace_id: workspaceId, role: 'therapist' }],
  rowCount: 1,
})

const sessionRow = (
  id: string,
  flag: 'practice' | 'synthetic' = 'practice',
) => ({
  rowCount: 1,
  rows: [
    {
      id,
      context: {
        ...(flag === 'practice' ? { practice: true } : { synthetic: true }),
        clientProfile: {
          name: 'Synthetic Client',
          age: 31,
          gender: 'unspecified',
          personalityType: 'reflective',
          presentingProblem: 'Work stress',
        },
        difficultyLevel: 'intermediate',
      },
    },
  ],
})

let db: FakeMessageDb
let modelFetch: ReturnType<typeof createTrainingModelFetch>

beforeEach(() => {
  vi.clearAllMocks()
  db = createFakeMessageDb()
  db.seedSession({
    id: SESSION_A,
    therapist_id: ORG_A_UUID,
    workspace_id: WORKSPACE_A,
    scenario_id: SCENARIO_ID,
    scenario_version: '2.0.0',
    context: { synthetic: true },
  })
  db.seedSession({
    id: SESSION_B,
    therapist_id: ORG_B_UUID,
    workspace_id: WORKSPACE_B,
    scenario_id: SCENARIO_ID,
    scenario_version: '2.0.0',
    context: { synthetic: true },
  })
  mockGetSession.mockResolvedValue(principal('auth0|org-a'))
  mockResolveInternalUserId.mockResolvedValue(ORG_A_UUID)
  mockResolveAuditWorkspace.mockResolvedValue(WORKSPACE_A)
  mockWriteAuditEvent.mockResolvedValue(undefined)
  mockWriteAuditEventStrict.mockResolvedValue(undefined)
  mockClientQuery.mockImplementation((sql: string, params?: unknown[]) =>
    db.query(sql, params),
  )
  mockTransaction.mockImplementation(
    async (
      callback: (client: { query: typeof mockClientQuery }) => Promise<unknown>,
    ) => callback({ query: mockClientQuery }),
  )
  configureTrainingModelEnv()
  modelFetch = createTrainingModelFetch()
  vi.stubGlobal('fetch', modelFetch)
})

afterEach(() => {
  restoreTrainingModelEnv()
})

describe('identity bridge — training session read', () => {
  it('resolves the Auth0 sub to the internal UUID before the ownership query', async () => {
    mockQuery
      .mockResolvedValueOnce(sessionRow(SESSION_A))
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })

    const response = await invokeGet(SESSION_A)
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.sessionId).toBe(SESSION_A)
    expect(mockResolveInternalUserId).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'auth0|org-a' }),
      { propagateDatabaseErrors: true },
    )
    expect(mockQuery.mock.calls[0]?.[1]).toEqual([
      SESSION_A,
      ORG_A_UUID,
      WORKSPACE_A,
    ])
    expect(mockQuery.mock.calls[0]?.[1]).not.toContain('auth0|org-a')
    expect(mockWriteAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'TRAINING_SESSION_READ',
        userId: ORG_A_UUID,
        workspaceId: WORKSPACE_A,
        metadata: { sessionId: SESSION_A },
      }),
    )
  })

  it('accepts a legacy synthetic row while the rename is in transition', async () => {
    mockQuery
      .mockResolvedValueOnce(sessionRow(SESSION_A, 'synthetic'))
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })

    const response = await invokeGet(SESSION_A)

    expect(response.status).toBe(200)
  })

  it('answers a retryable 503 when identity resolution stalls on the database', async () => {
    // D3: the first Postgres round-trip is the acquisition. It must reach the
    // client as a retryable failure, not as a denial or a deadline expiry.
    mockResolveInternalUserId.mockRejectedValue(
      Object.assign(new Error('Database connection could not be acquired'), {
        code: 'DB_UNAVAILABLE',
      }),
    )

    const response = await invokeGet(SESSION_A)

    expect(response.status).toBe(503)
    expect(response.headers.get('Retry-After')).toBe('1')
    expect(await response.json()).toEqual({
      error: 'Session temporarily unavailable',
    })
    expect(mockQuery).not.toHaveBeenCalled()
  })

  it('denies a resolved principal whose session belongs to another organization (A to B)', async () => {
    mockQuery.mockResolvedValueOnce({ rowCount: 0, rows: [] })

    const response = await invokeGet(SESSION_B)
    const body = await response.json()

    expect(response.status).toBe(404)
    expect(body).toEqual({ error: 'Session not found' })
    expect(JSON.stringify(body)).not.toContain(SESSION_B)
    expect(mockQuery.mock.calls[0]?.[1]).toEqual([
      SESSION_B,
      ORG_A_UUID,
      WORKSPACE_A,
    ])
  })

  it('denies a resolved principal whose session belongs to another organization (B to A)', async () => {
    mockGetSession.mockResolvedValue(principal('auth0|org-b'))
    mockResolveInternalUserId.mockResolvedValue(ORG_B_UUID)
    mockResolveAuditWorkspace.mockResolvedValue(WORKSPACE_B)
    mockQuery.mockResolvedValueOnce({ rowCount: 0, rows: [] })

    const response = await invokeGet(SESSION_A)
    const body = await response.json()

    expect(response.status).toBe(404)
    expect(body).toEqual({ error: 'Session not found' })
    expect(mockQuery.mock.calls[0]?.[1]).toEqual([
      SESSION_A,
      ORG_B_UUID,
      WORKSPACE_B,
    ])
  })

  it('denies an unmapped principal without returning 5xx', async () => {
    mockResolveInternalUserId.mockResolvedValue(null)

    const response = await invokeGet(SESSION_A)

    expect([401, 403, 404]).toContain(response.status)
    expect(response.status).toBeLessThan(500)
    expect(mockQuery).not.toHaveBeenCalled()
  })
})

describe('identity bridge — training message write', () => {
  it('writes as the resolved internal UUID for the session owner', async () => {
    mockQuery.mockResolvedValueOnce(actorRow(ORG_A_UUID, WORKSPACE_A))

    const response = await invokePost(SESSION_A)
    const body = (await response.json()) as {
      id: string
      content: string
      clientReply: { id: string; content: string; replyRuleId: string | null }
    }

    expect(response.status).toBe(201)
    expect(body.content).toBe('Trainee reply')
    expect(body.clientReply.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    )
    expect(body.clientReply.content).toBe(TRAINING_MODEL_REPLY)
    expect(body.clientReply.replyRuleId).toBeNull()
    expect(db.provenance).toHaveLength(1)
    expect(db.provenance[0]?.workspace_id).toBe(WORKSPACE_A)
    expect(modelFetch).toHaveBeenCalledTimes(1)
    expect(mockQuery).toHaveBeenCalledWith(
      'SELECT workspace_id, role FROM users WHERE id = $1',
      [ORG_A_UUID],
    )

    const sessionLookup = mockClientQuery.mock.calls.find(([sql]) =>
      String(sql).includes('FROM sessions'),
    )
    expect(sessionLookup?.[1]).toEqual([SESSION_A, ORG_A_UUID, WORKSPACE_A])
    expect(sessionLookup?.[1]).not.toContain('auth0|org-a')

    const traineeInsert = mockClientQuery.mock.calls.find(
      ([sql]) =>
        String(sql).includes('INSERT INTO training_session_messages') &&
        String(sql).includes("'trainee'"),
    )
    const params = traineeInsert?.[1] as unknown[]
    expect(params).toHaveLength(4)
    expect(params[0]).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    )
    expect(params.slice(1)).toEqual([SESSION_A, ORG_A_UUID, 'Trainee reply'])
    expect(params).not.toContain('auth0|org-a')

    expect(mockWriteAuditEventStrict).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'TRAINING_MESSAGE_SENT',
        userId: ORG_A_UUID,
        workspaceId: WORKSPACE_A,
        metadata: {
          sessionId: SESSION_A,
          messageId: body.id,
          turnIndex: 0,
        },
      }),
      expect.anything(),
    )
  })

  it('denies a cross-owner write and creates no row (A to B)', async () => {
    mockQuery.mockResolvedValueOnce(actorRow(ORG_A_UUID, WORKSPACE_A))

    const response = await invokePost(SESSION_B, 'foreign write')
    const body = await response.json()

    expect(response.status).toBe(404)
    expect(body).toEqual({ error: 'Training session not found' })
    expect(db.messages).toHaveLength(0)
    expect(modelFetch).not.toHaveBeenCalled()
    expect(mockWriteAuditEventStrict).not.toHaveBeenCalled()
    const sessionLookup = mockClientQuery.mock.calls.find(([sql]) =>
      String(sql).includes('FROM sessions'),
    )
    expect(String(sessionLookup?.[0])).toContain('therapist_id = $2')
    expect(String(sessionLookup?.[0])).toContain('workspace_id = $3')
    expect(sessionLookup?.[1]).toEqual([SESSION_B, ORG_A_UUID, WORKSPACE_A])
  })

  it('denies a cross-owner write and creates no row (B to A)', async () => {
    mockGetSession.mockResolvedValue(principal('auth0|org-b'))
    mockResolveInternalUserId.mockResolvedValue(ORG_B_UUID)
    mockResolveAuditWorkspace.mockResolvedValue(WORKSPACE_B)
    mockQuery.mockResolvedValueOnce(actorRow(ORG_B_UUID, WORKSPACE_B))

    const response = await invokePost(SESSION_A, 'foreign write')

    expect(response.status).toBe(404)
    expect(db.messages).toHaveLength(0)
    expect(modelFetch).not.toHaveBeenCalled()
    expect(mockWriteAuditEventStrict).not.toHaveBeenCalled()
    const sessionLookup = mockClientQuery.mock.calls.find(([sql]) =>
      String(sql).includes('FROM sessions'),
    )
    expect(sessionLookup?.[1]).toEqual([SESSION_A, ORG_B_UUID, WORKSPACE_B])
  })

  it('denies an unmapped principal without writing or returning 5xx', async () => {
    mockResolveInternalUserId.mockResolvedValue(null)

    const response = await invokePost(SESSION_A)

    expect([401, 403, 404]).toContain(response.status)
    expect(response.status).toBeLessThan(500)
    expect(mockQuery).not.toHaveBeenCalled()
    expect(mockTransaction).not.toHaveBeenCalled()
    expect(db.messages).toHaveLength(0)
  })
})
