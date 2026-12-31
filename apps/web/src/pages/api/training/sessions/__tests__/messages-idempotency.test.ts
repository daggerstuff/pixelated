/**
 * Idempotency coverage for the trainee message POST.
 *
 * `withDeadline` races the handler against a timer; it does not abort the work
 * it wrapped. A statement that overruns the 8 000 ms bound can still commit
 * after the client has received the retryable `503`, so the retry must resolve
 * to the same trainee row and the same model-backed client reply instead of
 * stacking duplicates. A replay that already has its reply never calls the
 * model again.
 *
 * The fake table honours the SQL the route issues: deterministic primary-key
 * conflicts, workspace/owner scoping, author-role turn counting, and the
 * optional journey-events table.
 */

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

import { MESSAGE_POST_DEADLINE_MS, POST } from '../[sessionId]/messages'

const USER_ID = '6cf52d73-8188-487f-a1c6-4ebc014328c0'
const OTHER_USER_ID = '9d1f0a54-1c7e-4a25-9f6b-2f0f9d1c7a11'
const WORKSPACE_ID = '00000000-0000-0000-0000-000000000001'
const SESSION_ID = '7a62430b-a01a-4eaf-8eb8-517e70ffb20d'
const OTHER_SESSION_ID = '9b1f2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d'
const SCENARIO_ID = 'synthetic-meeting-discomfort'

type Gate = {
  promise: Promise<void>
  release: () => void
  reached: Promise<void>
  markReached: () => void
}
const gates: Gate[] = []
const transactionPromises: Promise<unknown>[] = []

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

const SUBMISSION_HEADER = 'X-Message-Submission-Id'

const request = (
  content: string,
  sessionId = SESSION_ID,
  submissionId?: string,
) =>
  new Request(`http://localhost/api/training/sessions/${sessionId}/messages`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Origin': 'http://localhost',
      ...(submissionId ? { [SUBMISSION_HEADER]: submissionId } : {}),
    },
    body: JSON.stringify({ content }),
  })

const invoke = (
  content: string,
  sessionId = SESSION_ID,
  submissionId?: string,
) =>
  (POST as unknown as (value: object) => Promise<Response>)({
    request: request(content, sessionId, submissionId),
    params: { sessionId },
  })

/**
 * The key derivation that shipped with the first idempotency change
 * (`training-message:v1`). Reproduced so a case can prove a row written under
 * the old scheme is not mistaken for a row under the current one.
 */
const deriveLegacyKey = async (content: string): Promise<string> => {
  const input = new TextEncoder().encode(
    `training-message:v1\n${SESSION_ID}\n${USER_ID}\n${content}`,
  )
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', input))
  const hex = Array.from(digest, (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('')
  const variant = ((Number.parseInt(hex.charAt(16), 16) & 0x3) | 0x8).toString(
    16,
  )
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

const flush = async () => {
  for (let index = 0; index < 5; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

let db: FakeMessageDb
let modelFetch: ReturnType<typeof createTrainingModelFetch>

const seedOwnedSessions = () => {
  for (const [id, context] of [
    [SESSION_ID, { practice: true }],
    [OTHER_SESSION_ID, { synthetic: true }],
  ] as const) {
    db.seedSession({
      id,
      therapist_id: USER_ID,
      workspace_id: WORKSPACE_ID,
      scenario_id: SCENARIO_ID,
      scenario_version: '2.0.0',
      context,
    })
  }
}

const installDefaultMocks = () => {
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
}

beforeEach(() => {
  vi.clearAllMocks()
  db = createFakeMessageDb()
  seedOwnedSessions()
  mockGetSession.mockResolvedValue({
    user: { id: 'auth0|trainee', role: 'trainee' },
  })
  mockResolveInternalUserId.mockResolvedValue(USER_ID)
  mockResolveAuditWorkspace.mockResolvedValue(WORKSPACE_ID)
  mockWriteAuditEvent.mockResolvedValue(undefined)
  mockWriteAuditEventStrict.mockResolvedValue(undefined)
  installDefaultMocks()
  configureTrainingModelEnv()
  modelFetch = createTrainingModelFetch()
  vi.stubGlobal('fetch', modelFetch)
})

afterEach(async () => {
  for (const gate of gates) gate.release()
  await Promise.allSettled(transactionPromises)
  await flush()
  gates.length = 0
  transactionPromises.length = 0
  vi.useRealTimers()
  restoreTrainingModelEnv()
})

describe('trainee message POST idempotency', () => {
  it('writes one trainee message and one client reply when a retry lands before the abandoned first INSERT', async () => {
    const gate = createGate()
    let traineeInsertCalls = 0
    mockClientQuery.mockImplementation(
      async (sql: string, params?: unknown[]) => {
        if (
          /INSERT INTO training_session_messages/.test(sql) &&
          /'trainee'/.test(sql)
        ) {
          traineeInsertCalls += 1
          if (traineeInsertCalls === 1) {
            gate.markReached()
            await gate.promise
          }
        }
        return db.query(sql, params)
      },
    )

    vi.useFakeTimers()
    const firstAttempt = invoke('I feel nervous about the meeting.')
    await gate.reached
    await vi.advanceTimersByTimeAsync(MESSAGE_POST_DEADLINE_MS)
    const firstResponse = await firstAttempt
    expect(firstResponse.status).toBe(503)
    expect(firstResponse.headers.get('retry-after')).toBe('1')
    expect(db.messages).toHaveLength(0)

    // The retry wins the race to insert.
    vi.useRealTimers()
    const retry = await invoke('I feel nervous about the meeting.')
    const retryBody = (await retry.json()) as {
      id: string
      clientReply: { id: string }
    }
    expect(retry.status).toBe(201)
    expect(db.messages).toHaveLength(2)

    // The abandoned first attempt now finishes and conflicts on both ids.
    gate.release()
    await Promise.allSettled(transactionPromises)
    await flush()

    expect(db.messages).toHaveLength(2)
    expect(db.messages.map((row) => row.author_role)).toEqual([
      'trainee',
      'client',
    ])
    expect(db.messages[0]?.id).toBe(retryBody.id)
    expect(db.messages[1]?.id).toBe(retryBody.clientReply.id)
    expect(mockWriteAuditEventStrict).toHaveBeenCalledTimes(1)
    expect(db.provenance).toHaveLength(1)
    expect(modelFetch).toHaveBeenCalledTimes(1)
  })

  it('answers a replay with the same trainee and client rows without duplicating audit or events', async () => {
    db.setEventsTableExists(true)
    const content = 'I feel nervous about the meeting.'
    const first = await invoke(content)
    const firstBody = (await first.json()) as {
      id: string
      createdAt: string
      idempotentReplay: boolean
      clientReply: { id: string; content: string; createdAt: string }
    }
    const replay = await invoke(content)
    const replayBody = (await replay.json()) as {
      id: string
      createdAt: string
      idempotentReplay: boolean
      clientReply: { id: string; content: string; createdAt: string }
    }

    expect(first.status).toBe(201)
    expect(replay.status).toBe(201)
    expect(firstBody.idempotentReplay).toBe(false)
    expect(replayBody.idempotentReplay).toBe(true)
    expect(replayBody.id).toBe(firstBody.id)
    expect(replayBody.createdAt).toBe(firstBody.createdAt)
    expect(replayBody.clientReply.id).toBe(firstBody.clientReply.id)
    expect(replayBody.clientReply.content).toBe(firstBody.clientReply.content)
    expect(replayBody.clientReply.createdAt).toBe(
      firstBody.clientReply.createdAt,
    )

    expect(db.messages).toHaveLength(2)
    expect(mockWriteAuditEventStrict).toHaveBeenCalledTimes(1)
    expect(db.events).toHaveLength(2)
    expect(db.provenance).toHaveLength(1)
    expect(modelFetch).toHaveBeenCalledTimes(1)
  })

  it('keeps distinct submissions in the same session as separate turn pairs', async () => {
    const first = await invoke('I feel nervous about the meeting.')
    const second = await invoke(
      'Maybe we could practice one small comment first.',
    )
    const firstBody = (await first.json()) as {
      id: string
      clientReply: { scenarioTurnIndex: number; replyRuleId: string | null }
    }
    const secondBody = (await second.json()) as {
      id: string
      clientReply: { scenarioTurnIndex: number; replyRuleId: string | null }
    }

    expect(first.status).toBe(201)
    expect(second.status).toBe(201)
    expect(firstBody.clientReply.scenarioTurnIndex).toBe(1)
    expect(firstBody.clientReply.replyRuleId).toBeNull()
    expect(secondBody.clientReply.scenarioTurnIndex).toBe(2)
    expect(secondBody.clientReply.replyRuleId).toBeNull()
    expect(db.messages).toHaveLength(4)
    expect(db.messages.map((row) => row.author_role)).toEqual([
      'trainee',
      'client',
      'trainee',
      'client',
    ])
    expect(db.messages.map((row) => row.scenario_turn_index)).toEqual([
      0, 1, 1, 2,
    ])
    expect(db.messages.map((row) => row.reply_rule_id)).toEqual([
      null,
      null,
      null,
      null,
    ])
    expect(db.messages.map((row) => row.content)).toEqual([
      'I feel nervous about the meeting.',
      TRAINING_MODEL_REPLY,
      'Maybe we could practice one small comment first.',
      TRAINING_MODEL_REPLY,
    ])
    expect(db.provenance).toHaveLength(2)
    expect(modelFetch).toHaveBeenCalledTimes(2)
  })

  it('keeps the same content in different sessions as separate turn pairs', async () => {
    const first = await invoke('I feel nervous about the meeting.', SESSION_ID)
    const second = await invoke(
      'I feel nervous about the meeting.',
      OTHER_SESSION_ID,
    )
    const firstBody = (await first.json()) as {
      id: string
      clientReply: { id: string }
    }
    const secondBody = (await second.json()) as {
      id: string
      clientReply: { id: string }
    }

    expect(first.status).toBe(201)
    expect(second.status).toBe(201)
    expect(secondBody.id).not.toBe(firstBody.id)
    expect(secondBody.clientReply.id).not.toBe(firstBody.clientReply.id)
    expect(db.messages).toHaveLength(4)
    for (const sessionId of [SESSION_ID, OTHER_SESSION_ID]) {
      expect(
        db.messages.filter((row) => row.session_id === sessionId),
      ).toHaveLength(2)
    }
  })

  it('answers 404 without writing when the session is not owned by the caller', async () => {
    db = createFakeMessageDb()
    db.seedSession({
      id: SESSION_ID,
      therapist_id: OTHER_USER_ID,
      workspace_id: WORKSPACE_ID,
      scenario_id: SCENARIO_ID,
      scenario_version: '2.0.0',
      context: { synthetic: true },
    })
    installDefaultMocks()

    const response = await invoke('Practice response')

    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({
      error: 'Training session not found',
    })
    expect(db.messages).toHaveLength(0)
    expect(mockWriteAuditEventStrict).not.toHaveBeenCalled()
    const sessionLookup = mockClientQuery.mock.calls.find(([sql]) =>
      String(sql).includes('FROM sessions'),
    )
    expect(String(sessionLookup?.[0])).toContain('therapist_id = $2')
    expect(String(sessionLookup?.[0])).toContain('workspace_id = $3')
    expect(sessionLookup?.[1]).toEqual([SESSION_ID, USER_ID, WORKSPACE_ID])
  })

  it('treats a retry after the deadline window as the same submission', async () => {
    const first = await invoke('Practice response')
    const firstBody = (await first.json()) as {
      id: string
      clientReply: { id: string }
    }

    // The keys are derived from the payload and turn, not from wall-clock time,
    // so a retry that lands later still resolves to the rows the first attempt
    // wrote instead of stacking a second pair.
    vi.useFakeTimers()
    vi.setSystemTime(new Date(Date.now() + 60 * 60 * 1000))
    const retry = await invoke('Practice response')
    const retryBody = (await retry.json()) as {
      id: string
      clientReply: { id: string }
    }
    vi.useRealTimers()

    expect(first.status).toBe(201)
    expect(retry.status).toBe(201)
    expect(retryBody.id).toBe(firstBody.id)
    expect(retryBody.clientReply.id).toBe(firstBody.clientReply.id)
    expect(db.messages).toHaveLength(2)
    expect(modelFetch).toHaveBeenCalledTimes(1)
  })
})

describe('trainee message POST submission identity', () => {
  const FIRST_SUBMISSION = '3f1a5c2e-8b7d-4f6a-9c1e-2d4b6a8c0e13'
  const SECOND_SUBMISSION = 'c4d2e6f8-1a3b-4c5d-8e7f-9a0b1c2d3e4f'

  it('persists two turn pairs for two deliberate sends of identical content', async () => {
    const first = await invoke(
      'Practice response',
      SESSION_ID,
      FIRST_SUBMISSION,
    )
    const second = await invoke(
      'Practice response',
      SESSION_ID,
      SECOND_SUBMISSION,
    )
    const firstBody = (await first.json()) as { id: string }
    const secondBody = (await second.json()) as { id: string }

    expect(first.status).toBe(201)
    expect(second.status).toBe(201)
    expect(secondBody.id).not.toBe(firstBody.id)
    expect(db.messages).toHaveLength(4)
    expect(
      db.messages
        .filter((row) => row.author_role === 'trainee')
        .map((row) => row.content),
    ).toEqual(['Practice response', 'Practice response'])
    expect(
      db.messages
        .filter((row) => row.author_role === 'trainee')
        .map((row) => row.scenario_turn_index),
    ).toEqual([0, 1])
  })

  it('persists one turn pair when a retry reuses the send action identity', async () => {
    const first = await invoke(
      'Practice response',
      SESSION_ID,
      FIRST_SUBMISSION,
    )
    const retry = await invoke(
      'Practice response',
      SESSION_ID,
      FIRST_SUBMISSION,
    )
    const firstBody = (await first.json()) as {
      id: string
      createdAt: string
      clientReply: { id: string; createdAt: string }
    }
    const retryBody = (await retry.json()) as {
      id: string
      createdAt: string
      clientReply: { id: string; createdAt: string }
    }

    expect(first.status).toBe(201)
    expect(retry.status).toBe(201)
    expect(retryBody.id).toBe(firstBody.id)
    expect(retryBody.createdAt).toBe(firstBody.createdAt)
    expect(retryBody.clientReply.id).toBe(firstBody.clientReply.id)
    expect(retryBody.clientReply.createdAt).toBe(
      firstBody.clientReply.createdAt,
    )
    expect(db.messages).toHaveLength(2)
    expect(mockWriteAuditEventStrict).toHaveBeenCalledTimes(1)
    expect(modelFetch).toHaveBeenCalledTimes(1)
  })

  it('keeps the payload-derived key when the request carries no identity', async () => {
    const first = await invoke('Practice response')
    const retry = await invoke('Practice response')
    const firstBody = (await first.json()) as { id: string }
    const retryBody = (await retry.json()) as { id: string }

    expect(first.status).toBe(201)
    expect(retry.status).toBe(201)
    expect(retryBody.id).toBe(firstBody.id)
    expect(db.messages).toHaveLength(2)
  })

  it('derives a key that cannot collide with the previous namespace', async () => {
    const legacyId = await deriveLegacyKey('Practice response')
    db.seedMessage({
      id: legacyId,
      session_id: SESSION_ID,
      therapist_id: USER_ID,
      content: 'Practice response',
      author_role: 'trainee',
      scenario_turn_index: 0,
      reply_rule_id: null,
    })

    const response = await invoke('Practice response')
    const body = (await response.json()) as { id: string }

    expect(response.status).toBe(201)
    expect(body.id).not.toBe(legacyId)
    expect(db.messages).toHaveLength(3)
    expect(db.messages[0]?.id).toBe(legacyId)
    expect(db.messages[1]?.id).toBe(body.id)
  })

  it('cannot be steered into another submission by the message text', async () => {
    const first = await invoke(
      'Practice response',
      SESSION_ID,
      FIRST_SUBMISSION,
    )
    const firstBody = (await first.json()) as { id: string }
    expect(first.status).toBe(201)

    // Text that imitates the key inputs must not resolve to the row a different
    // submission wrote: the identity is a uuid ahead of the free-text content,
    // so the content cannot forge it.
    const forged = `Practice response\nsubmission:${FIRST_SUBMISSION}`
    const response = await invoke(forged)
    const forgedBody = (await response.json()) as { id: string }

    expect(response.status).toBe(201)
    expect(forgedBody.id).not.toBe(firstBody.id)
    expect(db.messages).toHaveLength(4)
    expect(
      db.messages.filter((row) => row.author_role === 'trainee'),
    ).toHaveLength(2)
  })

  it('keeps the happy path to one insert per message and one turn readback', async () => {
    const response = await invoke(
      'I feel nervous about the meeting.',
      SESSION_ID,
      FIRST_SUBMISSION,
    )

    expect(response.status).toBe(201)
    const messageInserts = mockClientQuery.mock.calls.filter(([sql]) =>
      /INSERT INTO training_session_messages/.test(String(sql)),
    )
    expect(messageInserts).toHaveLength(2)
    const provenanceInserts = mockClientQuery.mock.calls.filter(([sql]) =>
      /INSERT INTO training_generation_provenance/.test(String(sql)),
    )
    expect(provenanceInserts).toHaveLength(1)
    const scopedReadbacks = mockClientQuery.mock.calls.filter(([sql]) =>
      /SELECT id, content, author_role, scenario_turn_index, reply_rule_id, created_at/.test(
        String(sql),
      ),
    )
    expect(scopedReadbacks).toHaveLength(1)
    const turnReadbacks = mockClientQuery.mock.calls.filter(([sql]) =>
      /ORDER BY created_at ASC, id ASC/.test(String(sql)),
    )
    expect(turnReadbacks).toHaveLength(1)
    expect(mockWriteAuditEventStrict).toHaveBeenCalledTimes(1)
    expect(mockGetPoolQuery).not.toHaveBeenCalled()
    expect(modelFetch).toHaveBeenCalledTimes(1)
  })
})
