import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const {
  mockQuery,
  mockGetSession,
  mockResolveInternalUserId,
  mockWriteAuditEvent,
  mockWriteAuditEventStrict,
} = vi.hoisted(() => ({
  mockQuery: vi.fn(),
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
  transaction: vi.fn(),
  isDatabaseUnavailableError: (error: unknown) =>
    (error as { code?: string } | null)?.code === 'DB_UNAVAILABLE',
}))

import {
  COHORT_DAILY_SQL,
  COHORT_EVENT_COUNTS_SQL,
  COHORT_FACTS_SQL,
  COHORT_SOURCE_COUNTS_SQL,
} from '@/lib/services/training/cohort-metrics'

import { GET } from '../cohort-metrics'

const USER_ID = '6cf52d73-8188-487f-a1c6-4ebc014328c0'
const WORKSPACE_ID = '00000000-0000-0000-0000-000000000001'

const invoke = () =>
  (GET as unknown as (value: object) => Promise<Response>)({
    request: new Request('http://localhost/api/training/cohort-metrics'),
  })

type EventRow = { event_type: string; event_count: number | string }
type CountRow = {
  session_count: number | string
  retry_count: number | string
  message_count: number | string
  trainee_message_count: number | string
  client_message_count: number | string
  feedback_count: number | string
  system_feedback_count: number | string
  faculty_feedback_count: number | string
}
type FactsRow = CountRow & { completed_session_count: number | string }
type DailyRow = FactsRow & { cohort_day: string }

let actorRole = 'faculty'
let actorWorkspace = WORKSPACE_ID
let eventRows: EventRow[] = []
let sourceRow: CountRow = {
  session_count: 0,
  retry_count: 0,
  message_count: 0,
  trainee_message_count: 0,
  client_message_count: 0,
  feedback_count: 0,
  system_feedback_count: 0,
  faculty_feedback_count: 0,
}
let factsRow: FactsRow = { ...sourceRow, completed_session_count: 0 }
let dailyRows: DailyRow[] = []

const seedJourneyCounts = () => {
  eventRows = [
    { event_type: 'TRAINING_SESSION_CREATED', event_count: 1 },
    { event_type: 'trainee_message_sent', event_count: 2 },
    { event_type: 'client_reply_sent', event_count: 4 },
    { event_type: 'TRAINING_FEEDBACK_GENERATED', event_count: 1 },
    { event_type: 'TRAINING_RETRY_CREATED', event_count: 1 },
    { event_type: 'FACULTY_FEEDBACK_CREATED', event_count: 1 },
  ]
  sourceRow = {
    session_count: 2,
    retry_count: 1,
    message_count: 6,
    trainee_message_count: 2,
    client_message_count: 4,
    feedback_count: 2,
    system_feedback_count: 1,
    faculty_feedback_count: 1,
  }
  factsRow = { ...sourceRow, completed_session_count: 0 }
  dailyRows = [
    {
      cohort_day: '2026-12-29',
      session_count: '2',
      retry_count: '1',
      completed_session_count: '0',
      message_count: '6',
      trainee_message_count: '2',
      client_message_count: '4',
      feedback_count: '2',
      system_feedback_count: '1',
      faculty_feedback_count: '1',
    },
  ]
}

const seedEmptyWorkspace = () => {
  eventRows = []
  sourceRow = {
    session_count: 0,
    retry_count: 0,
    message_count: 0,
    trainee_message_count: 0,
    client_message_count: 0,
    feedback_count: 0,
    system_feedback_count: 0,
    faculty_feedback_count: 0,
  }
  factsRow = { ...sourceRow, completed_session_count: 0 }
  dailyRows = []
}

beforeEach(() => {
  vi.clearAllMocks()
  actorRole = 'faculty'
  actorWorkspace = WORKSPACE_ID
  seedJourneyCounts()
  mockGetSession.mockResolvedValue({
    user: { id: 'auth0|faculty', role: 'faculty' },
  })
  mockResolveInternalUserId.mockResolvedValue(USER_ID)
  mockWriteAuditEvent.mockResolvedValue(undefined)
  mockWriteAuditEventStrict.mockResolvedValue(undefined)
  mockQuery.mockImplementation(async (sql: string) => {
    if (sql.includes('SELECT workspace_id, role FROM users')) {
      return { rows: [{ workspace_id: actorWorkspace, role: actorRole }] }
    }
    if (sql === COHORT_EVENT_COUNTS_SQL) {
      return { rows: eventRows }
    }
    if (sql === COHORT_SOURCE_COUNTS_SQL) {
      return { rows: [sourceRow] }
    }
    if (sql === COHORT_FACTS_SQL) {
      return { rows: [factsRow] }
    }
    if (sql === COHORT_DAILY_SQL) {
      return { rows: dailyRows }
    }
    throw new Error(`Unexpected query: ${sql}`)
  })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('GET /api/training/cohort-metrics', () => {
  it('requires authentication before querying or auditing', async () => {
    mockGetSession.mockResolvedValue(null)

    const response = await invoke()

    expect(response.status).toBe(401)
    expect(mockQuery).not.toHaveBeenCalled()
    expect(mockWriteAuditEvent).not.toHaveBeenCalled()
  })

  it('rejects non-reviewer database roles with 403', async () => {
    for (const role of ['trainee', 'therapist', 'patient', 'guest']) {
      mockQuery.mockClear()
      mockWriteAuditEvent.mockClear()
      actorRole = role

      const response = await invoke()
      const body = (await response.json()) as {
        error: string
        code: string
      }

      expect(response.status).toBe(403)
      expect(body.code).toBe('forbidden-role')
      expect(mockWriteAuditEvent).not.toHaveBeenCalled()
    }
  })

  it('rejects an unresolved identity with 403', async () => {
    mockResolveInternalUserId.mockResolvedValue(null)

    const response = await invoke()

    expect(response.status).toBe(403)
    expect(mockQuery).not.toHaveBeenCalled()
  })

  it('returns persisted measurements with normalized mixed-case event counts for faculty', async () => {
    const response = await invoke()
    const body = (await response.json()) as {
      workspaceId: string
      events: {
        total: number
        sessions: number
        messages: number
        feedback: number
        retries: number
        byType: Record<string, number>
      }
      source: Record<string, number>
      cohort: {
        sessionCount: number
        retryCount: number
        completedSessionCount: number
        messageCount: number
        traineeMessageCount: number
        clientMessageCount: number
        feedbackCount: number
        systemFeedbackCount: number
        facultyFeedbackCount: number
        daily: Array<Record<string, unknown>>
      }
      reconciliation: Record<string, boolean>
    }

    expect(response.status).toBe(200)
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    expect(body.workspaceId).toBe(WORKSPACE_ID)
    expect(body.events).toEqual({
      total: 10,
      sessions: 2,
      messages: 6,
      feedback: 2,
      retries: 1,
      byType: {
        TRAINING_SESSION_CREATED: 1,
        TRAINEE_MESSAGE_SENT: 2,
        CLIENT_REPLY_SENT: 4,
        TRAINING_FEEDBACK_GENERATED: 1,
        TRAINING_RETRY_CREATED: 1,
        FACULTY_FEEDBACK_CREATED: 1,
      },
    })
    expect(body.source).toEqual({
      sessions: 2,
      retries: 1,
      messages: 6,
      traineeMessages: 2,
      clientMessages: 4,
      feedback: 2,
      systemFeedback: 1,
      facultyFeedback: 1,
    })
    expect(body.cohort).toEqual({
      sessionCount: 2,
      retryCount: 1,
      completedSessionCount: 0,
      messageCount: 6,
      traineeMessageCount: 2,
      clientMessageCount: 4,
      feedbackCount: 2,
      systemFeedbackCount: 1,
      facultyFeedbackCount: 1,
      daily: [
        {
          cohortDay: '2026-12-29',
          sessionCount: 2,
          retryCount: 1,
          completedSessionCount: 0,
          messageCount: 6,
          traineeMessageCount: 2,
          clientMessageCount: 4,
          feedbackCount: 2,
          systemFeedbackCount: 1,
          facultyFeedbackCount: 1,
        },
      ],
    })
    expect(body.reconciliation).toEqual({
      sessionsMatch: true,
      messagesMatch: true,
      feedbackMatch: true,
      retriesMatch: true,
      balanced: true,
    })
    expect(JSON.stringify(body)).not.toMatch(
      /content|transcript|email|clientProfile|comments/i,
    )

    expect(mockQuery).toHaveBeenCalledWith(COHORT_EVENT_COUNTS_SQL, [
      WORKSPACE_ID,
    ])
    expect(mockQuery).toHaveBeenCalledWith(COHORT_SOURCE_COUNTS_SQL, [
      WORKSPACE_ID,
    ])
    expect(mockQuery).toHaveBeenCalledWith(COHORT_FACTS_SQL, [WORKSPACE_ID])
    expect(mockQuery).toHaveBeenCalledWith(COHORT_DAILY_SQL, [WORKSPACE_ID])
    expect(mockWriteAuditEvent).toHaveBeenCalledTimes(1)
    expect(mockWriteAuditEvent.mock.calls[0]?.[0]).toMatchObject({
      action: 'TRAINING_COHORT_METRICS_READ',
      userId: USER_ID,
      workspaceId: WORKSPACE_ID,
      severity: 'LOW',
      resourceType: 'training_cohort',
      resourceId: WORKSPACE_ID,
      status: 'success',
      metadata: {
        sessionCount: 2,
        messageCount: 6,
        feedbackCount: 2,
        retryCount: 1,
      },
    })
  })

  it('allows admin via the wildcard permission', async () => {
    actorRole = 'admin'

    const response = await invoke()
    const body = (await response.json()) as {
      reconciliation: { balanced: boolean }
    }

    expect(response.status).toBe(200)
    expect(body.reconciliation.balanced).toBe(true)
  })

  it('scopes every read to the caller workspace', async () => {
    actorWorkspace = '00000000-0000-0000-0000-000000000009'
    seedEmptyWorkspace()

    const response = await invoke()
    const body = (await response.json()) as { workspaceId: string }

    expect(response.status).toBe(200)
    expect(body.workspaceId).toBe(actorWorkspace)
    for (const sql of [
      COHORT_EVENT_COUNTS_SQL,
      COHORT_SOURCE_COUNTS_SQL,
      COHORT_FACTS_SQL,
      COHORT_DAILY_SQL,
    ]) {
      expect(mockQuery).toHaveBeenCalledWith(sql, [actorWorkspace])
    }
  })

  it('returns honest zeros and an empty daily series for an empty workspace', async () => {
    seedEmptyWorkspace()

    const response = await invoke()
    const body = (await response.json()) as {
      events: { total: number; byType: Record<string, number> }
      source: Record<string, number>
      cohort: { sessionCount: number; daily: unknown[] }
      reconciliation: { balanced: boolean }
    }

    expect(response.status).toBe(200)
    expect(body.events.total).toBe(0)
    expect(body.events.byType).toEqual({
      TRAINING_SESSION_CREATED: 0,
      TRAINEE_MESSAGE_SENT: 0,
      CLIENT_REPLY_SENT: 0,
      TRAINING_FEEDBACK_GENERATED: 0,
      TRAINING_RETRY_CREATED: 0,
      FACULTY_FEEDBACK_CREATED: 0,
    })
    expect(body.source['sessions']).toBe(0)
    expect(body.cohort.sessionCount).toBe(0)
    expect(body.cohort.daily).toEqual([])
    expect(body.reconciliation.balanced).toBe(true)
  })

  it('maps database unavailability to 503 with Retry-After and private, no-store', async () => {
    mockQuery.mockRejectedValueOnce(
      Object.assign(new Error('Database connection could not be acquired'), {
        code: 'DB_UNAVAILABLE',
      }),
    )

    const response = await invoke()

    expect(response.status).toBe(503)
    expect(response.headers.get('Retry-After')).toBe('1')
    expect(response.headers.get('Cache-Control')).toBe('private, no-store')
  })

  it('maps a stalled identity lookup to the 8s deadline 503 with Retry-After and private, no-store', async () => {
    vi.useFakeTimers()
    mockResolveInternalUserId.mockReturnValue(new Promise(() => {}))

    const pending = invoke()
    await vi.advanceTimersByTimeAsync(8_000)
    const response = await pending

    expect(response.status).toBe(503)
    expect(response.headers.get('Retry-After')).toBe('1')
    expect(response.headers.get('Cache-Control')).toBe('private, no-store')
  })
})
