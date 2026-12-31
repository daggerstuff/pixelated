/**
 * Regression coverage for the bounded trainee message POST.
 *
 * These cases force one stage of the handler to stall and assert the route
 * answers a retryable `503` + `Retry-After` inside its 8 s bound instead of
 * hanging until the runtime cancels it. Every stalled stage is released and
 * every in-flight handler is awaited before the next test runs, so a late
 * continuation cannot leak into the next test's mocks or console assertions.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  createFakeMessageDb,
  type FakeMessageDb,
} from './message-route-fixtures'
import {
  configureTrainingModelEnv,
  createTrainingModelFetch,
  modelCompletionResponse,
  restoreTrainingModelEnv,
  TRAINING_MODEL_REPLY,
} from './model-route-fixtures'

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
vi.mock('@/lib/db', () => ({
  getPool: () => ({ query: mockGetPoolQuery }),
  query: mockQuery,
  transaction: mockTransaction,
  isDatabaseUnavailableError: (error: unknown) =>
    (error as { code?: string } | null)?.code === 'DB_UNAVAILABLE',
}))
vi.mock('@/lib/auth/internal-identity', () => ({
  resolveInternalUserId: mockResolveInternalUserId,
}))

import * as messagesRoute from '../[sessionId]/messages'

const DEADLINE_MS = 8_000
const USER_ID = '6cf52d73-8188-487f-a1c6-4ebc014328c0'
const WORKSPACE_ID = '00000000-0000-0000-0000-000000000001'
const SESSION_ID = '7a62430b-a01a-4eaf-8eb8-517e70ffb20d'
const SCENARIO_ID = 'synthetic-meeting-discomfort'

type Gate = {
  promise: Promise<void>
  release: () => void
  reached: Promise<void>
  markReached: () => void
}

const gates: Gate[] = []
const pendingHandlers: Promise<Response>[] = []
const transactionPromises: Promise<unknown>[] = []

const flushMicrotasks = async () => {
  for (let index = 0; index < 10; index += 1) {
    await Promise.resolve()
  }
}

const createGate = (): Gate => {
  let release!: () => void
  let markReached!: () => void
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  const reached = new Promise<void>((resolve) => {
    markReached = resolve
  })
  const gate: Gate = { promise, release, reached, markReached }
  gates.push(gate)
  return gate
}

const request = (content = 'I feel nervous about the meeting.') =>
  new Request(`http://localhost/api/training/sessions/${SESSION_ID}/messages`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Origin': 'http://localhost',
    },
    body: JSON.stringify({ content }),
  })

const invoke = (context: object = {}) =>
  (messagesRoute.POST as unknown as (value: object) => Promise<Response>)({
    request: request(),
    params: { sessionId: SESSION_ID },
    ...context,
  })

const invokeTracked = (context: object = {}) => {
  const pending = invoke(context)
  pendingHandlers.push(pending)
  return pending
}

let db: FakeMessageDb
let modelFetch: ReturnType<typeof createTrainingModelFetch>

beforeEach(() => {
  vi.clearAllMocks()
  db = createFakeMessageDb()
  db.seedSession({
    id: SESSION_ID,
    therapist_id: USER_ID,
    workspace_id: WORKSPACE_ID,
    scenario_id: SCENARIO_ID,
    scenario_version: '2.0.0',
    context: { synthetic: true },
  })
  mockGetSession.mockResolvedValue({
    user: { id: 'auth0|trainee', role: 'trainee' },
  })
  mockResolveInternalUserId.mockResolvedValue(USER_ID)
  mockResolveAuditWorkspace.mockResolvedValue(WORKSPACE_ID)
  mockWriteAuditEvent.mockResolvedValue(undefined)
  mockWriteAuditEventStrict.mockResolvedValue(undefined)
  mockQuery.mockResolvedValue({
    rows: [{ workspace_id: WORKSPACE_ID, role: 'trainee' }],
    rowCount: 1,
  })
  mockClientQuery.mockImplementation((sql: string, params?: unknown[]) =>
    db.query(sql, params),
  )
  mockTransaction.mockImplementation(
    (
      callback: (client: { query: typeof mockClientQuery }) => Promise<unknown>,
    ) => {
      const work = callback({ query: mockClientQuery })
      transactionPromises.push(work)
      return work
    },
  )
  configureTrainingModelEnv()
  modelFetch = createTrainingModelFetch()
  vi.stubGlobal('fetch', modelFetch)
})

afterEach(async () => {
  for (const gate of gates) gate.release()
  await Promise.allSettled(pendingHandlers)
  for (let pass = 0; pass < 5; pass += 1) {
    await Promise.allSettled([...transactionPromises])
    await flushMicrotasks()
  }
  gates.length = 0
  pendingHandlers.length = 0
  transactionPromises.length = 0
  vi.useRealTimers()
  restoreTrainingModelEnv()
})

describe('trainee message POST deadline', () => {
  it('exposes the configured bound', () => {
    expect(messagesRoute.MESSAGE_POST_DEADLINE_MS).toBe(DEADLINE_MS)
  })

  it('returns 503 with Retry-After when the auth session lookup never settles', async () => {
    vi.useFakeTimers()
    const gate = createGate()
    mockGetSession.mockImplementation(async () => {
      gate.markReached()
      await gate.promise
      return null
    })

    const pending = invokeTracked()
    await gate.reached
    await vi.advanceTimersByTimeAsync(DEADLINE_MS)
    const response = await pending

    expect(response.status).toBe(503)
    expect(response.headers.get('retry-after')).toBe('1')
    await expect(response.json()).resolves.toEqual({
      error: 'Training message temporarily unavailable',
    })
    expect(mockResolveInternalUserId).not.toHaveBeenCalled()
    expect(mockTransaction).not.toHaveBeenCalled()
  })

  it('returns 503 with Retry-After when identity resolution never settles', async () => {
    vi.useFakeTimers()
    const gate = createGate()
    mockResolveInternalUserId.mockImplementation(async () => {
      gate.markReached()
      await gate.promise
      return null
    })

    const pending = invokeTracked()
    await gate.reached
    await vi.advanceTimersByTimeAsync(DEADLINE_MS)
    const response = await pending

    expect(response.status).toBe(503)
    expect(response.headers.get('retry-after')).toBe('1')
    expect(mockQuery).not.toHaveBeenCalled()
    expect(mockTransaction).not.toHaveBeenCalled()
  })

  it('returns 503 with Retry-After when the database session lookup never settles', async () => {
    vi.useFakeTimers()
    const gate = createGate()
    mockClientQuery.mockImplementation(
      async (sql: string, params?: unknown[]) => {
        if (/FROM sessions/.test(sql)) {
          gate.markReached()
          await gate.promise
        }
        return db.query(sql, params)
      },
    )

    const pending = invokeTracked()
    await gate.reached
    await vi.advanceTimersByTimeAsync(DEADLINE_MS)
    const response = await pending

    expect(response.status).toBe(503)
    expect(response.headers.get('retry-after')).toBe('1')
    expect(db.messages).toHaveLength(0)
  })

  it('returns 503 with Retry-After when the trainee insert never settles', async () => {
    vi.useFakeTimers()
    const gate = createGate()
    mockClientQuery.mockImplementation(
      async (sql: string, params?: unknown[]) => {
        if (
          /INSERT INTO training_session_messages/.test(sql) &&
          /'trainee'/.test(sql)
        ) {
          gate.markReached()
          await gate.promise
        }
        return db.query(sql, params)
      },
    )

    const pending = invokeTracked()
    await gate.reached
    await vi.advanceTimersByTimeAsync(DEADLINE_MS)
    const response = await pending

    expect(response.status).toBe(503)
    expect(response.headers.get('retry-after')).toBe('1')
    expect(mockWriteAuditEventStrict).not.toHaveBeenCalled()
  })

  it('returns 503 with Retry-After when the model call never settles', async () => {
    vi.useFakeTimers()
    const gate = createGate()
    modelFetch.mockImplementation(async () => {
      gate.markReached()
      await gate.promise
      return modelCompletionResponse()
    })
    vi.stubGlobal('fetch', modelFetch)

    const pending = invokeTracked()
    await gate.reached
    await vi.advanceTimersByTimeAsync(DEADLINE_MS)
    const response = await pending

    expect(response.status).toBe(503)
    expect(response.headers.get('retry-after')).toBe('1')
    await expect(response.json()).resolves.toEqual({
      error: 'Training message temporarily unavailable',
    })
    expect(db.messages).toHaveLength(1)
    expect(db.messages[0]?.author_role).toBe('trainee')
    expect(db.provenance).toHaveLength(0)
  })

  it('logs only a fixed diagnostic when the database is unavailable', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    mockQuery.mockRejectedValue(
      Object.assign(new Error('synthetic-canary-error-message'), {
        code: 'DB_UNAVAILABLE',
        detail: 'synthetic-canary-private-row',
      }),
    )

    try {
      const response = await invoke()
      expect(response.status).toBe(503)
      expect(response.headers.get('retry-after')).toBe('1')
      await expect(response.json()).resolves.toEqual({
        error: 'Training message temporarily unavailable',
      })
      expect(mockTransaction).not.toHaveBeenCalled()
      expect(log.mock.calls).toEqual([
        ['Training message database unavailable'],
      ])
    } finally {
      log.mockRestore()
    }
  })

  it('returns 503 when identity resolution cannot acquire a database client', async () => {
    // Identity resolution performs the first Postgres round-trip, so its
    // acquisition stall must be retryable rather than a 403 denial.
    mockResolveInternalUserId.mockRejectedValue(
      Object.assign(new Error('Database connection could not be acquired'), {
        code: 'DB_UNAVAILABLE',
      }),
    )

    const response = await invoke()

    expect(response.status).toBe(503)
    expect(response.headers.get('retry-after')).toBe('1')
    expect(mockQuery).not.toHaveBeenCalled()
    expect(mockTransaction).not.toHaveBeenCalled()
  })

  it('answers inside the bound when the work settles', async () => {
    const response = await invoke()
    const body = (await response.json()) as {
      content: string
      clientReply: { content: string; authorRole: string }
    }

    expect(response.status).toBe(201)
    expect(body.content).toBe('I feel nervous about the meeting.')
    expect(body.clientReply).toMatchObject({
      authorRole: 'client',
      content: TRAINING_MODEL_REPLY,
    })
    expect(modelFetch).toHaveBeenCalledTimes(1)
  })

  it('uses the bounded transaction helper for both transactions, not a raw pool checkout', async () => {
    // `transaction()` acquires through the bounded pool helper. A raw
    // `getPool().query()` would bypass that bound.
    const response = await invoke()

    expect(response.status).toBe(201)
    expect(mockTransaction).toHaveBeenCalledTimes(2)
    expect(mockQuery).toHaveBeenCalledOnce()
    expect(mockGetPoolQuery).not.toHaveBeenCalled()
  })
})

describe('trainee message validation before database access', () => {
  it.each([
    [
      'malformed session UUID',
      'invalid-uuid',
      undefined,
      '{"content":"Practice"}',
    ],
    [
      'malformed submission UUID',
      SESSION_ID,
      'invalid-uuid',
      '{"content":"Practice"}',
    ],
    ['invalid JSON', SESSION_ID, undefined, '{'],
    ['missing content', SESSION_ID, undefined, '{}'],
    ['non-string content', SESSION_ID, undefined, '{"content":7}'],
    ['blank content', SESSION_ID, undefined, '{"content":"   "}'],
    [
      'overlong content',
      SESSION_ID,
      undefined,
      JSON.stringify({ content: 'x'.repeat(1001) }),
    ],
    [
      'NUL in content',
      SESSION_ID,
      undefined,
      JSON.stringify({ content: 'Practice\0response' }),
    ],
  ] as const)('rejects %s', async (_label, sessionId, submissionId, body) => {
    const headers = new Headers(request().headers)
    if (submissionId !== undefined)
      headers.set('X-Message-Submission-Id', submissionId)
    const response = await invoke({
      params: { sessionId },
      request: new Request(request().url, { method: 'POST', headers, body }),
    })
    expect(response.status).toBe(400)
    expect(mockResolveInternalUserId).not.toHaveBeenCalled()
    expect(mockQuery).not.toHaveBeenCalled()
    expect(mockTransaction).not.toHaveBeenCalled()
    expect(mockGetPoolQuery).not.toHaveBeenCalled()
  })

  it('binds valid synthetic content in a scoped transaction', async () => {
    const response = await invoke()

    expect(response.status).toBe(201)
    expect(mockResolveInternalUserId).toHaveBeenCalledOnce()
    const sessionLookup = mockClientQuery.mock.calls.find(([sql]) =>
      String(sql).includes('FROM sessions'),
    )
    expect(String(sessionLookup?.[0])).toContain('therapist_id = $2')
    expect(String(sessionLookup?.[0])).toContain('workspace_id = $3')
    expect(sessionLookup?.[1]).toEqual([SESSION_ID, USER_ID, WORKSPACE_ID])

    const traineeInsert = mockClientQuery.mock.calls.find(
      ([sql]) =>
        String(sql).includes('INSERT INTO training_session_messages') &&
        String(sql).includes("'trainee'"),
    )
    expect(traineeInsert?.[1]).toEqual([
      expect.stringMatching(
        /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      ),
      SESSION_ID,
      USER_ID,
      'I feel nervous about the meeting.',
    ])
  })
})
