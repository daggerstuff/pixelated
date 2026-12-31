/** @vitest-environment node */
/// <reference types="node" />
/**
 * Live-database proof for journey events and cohort metrics on migrated
 * PostgreSQL (migrations 001-034 applied):
 *
 * - a seeded journey (session create, messages with model-backed client
 *   replies, system feedback, retry, faculty feedback) writes journey events in the
 *   mutation transactions whose counts equal the source rows;
 * - the cohort metrics endpoint returns persisted measurements matching the
 *   events/source tables and an empty workspace returns honest zeros;
 * - the cohort views exclude transcript text and PII;
 * - a failed mutation (conflicting event id) rolls back the mutation and
 *   leaves no new event row.
 *
 * Run against a disposable database:
 *   TRAINING_COHORT_SQL_TEST=1 DB_NAME=<disposable> \
 *     pnpm vitest run -c config/vitest.config.ts \
 *     apps/web/src/lib/services/training/__tests__/cohort-metrics-live.test.ts
 */
import { randomUUID } from 'node:crypto'

import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest'

const { mockGetSession, mockResolveInternalUserId } = vi.hoisted(() => ({
  mockGetSession: vi.fn(),
  mockResolveInternalUserId: vi.fn(),
}))

vi.mock('@/lib/auth/session', () => ({ getSession: mockGetSession }))
vi.mock('@/lib/auth/internal-identity', () => ({
  resolveInternalUserId: mockResolveInternalUserId,
}))

import { closeDatabase, initializeDatabase, query } from '@/lib/db'
import { deriveDeterministicUuidV8 } from '@/lib/services/training/session-http'

import { GET as getCohortMetrics } from '../../../../pages/api/training/cohort-metrics'
import { POST as postFacultyFeedback } from '../../../../pages/api/training/faculty/sessions/[sessionId]/feedback'
import { POST as postFeedback } from '../../../../pages/api/training/sessions/[sessionId]/feedback'
import { POST as postMessage } from '../../../../pages/api/training/sessions/[sessionId]/messages'
import { POST as postRetry } from '../../../../pages/api/training/sessions/[sessionId]/retry'
import { POST as createSession } from '../../../../pages/api/training/sessions/index'

const sqlTestEnabled = process.env['TRAINING_COHORT_SQL_TEST'] === '1'

const SCENARIO_ID = 'synthetic-meeting-discomfort'

type RouteHandler = (value: object) => Promise<Response>

const parseModelPrompt = (
  init: RequestInit | undefined,
): Record<string, unknown> => {
  if (typeof init?.body !== 'string') {
    throw new Error('Training model request is missing a JSON body')
  }
  const request = JSON.parse(init.body) as {
    messages?: Array<{ role?: unknown; content?: unknown }>
  }
  const user = request.messages?.findLast((message) => message?.role === 'user')
  if (typeof user?.content !== 'string') {
    throw new Error('Training model request is missing a user prompt')
  }
  return JSON.parse(user.content) as Record<string, unknown>
}

const buildModelCompletion = (prompt: Record<string, unknown>): unknown => {
  const rawTurns = Array.isArray(prompt['turns']) ? prompt['turns'] : []
  const traineeTurn = rawTurns
    .filter(
      (turn): turn is Record<string, unknown> =>
        typeof turn === 'object' && turn !== null,
    )
    .findLast((turn) => {
      const authorRole = turn['authorRole'] ?? turn['role']
      return (
        authorRole === 'trainee' &&
        typeof turn['id'] === 'string' &&
        turn['id'].length > 0
      )
    })
  const traineeTurnId =
    traineeTurn && typeof traineeTurn['id'] === 'string'
      ? traineeTurn['id']
      : null
  if (!traineeTurnId) {
    throw new Error('Training model prompt has no persisted trainee turn')
  }

  const rawRubric = prompt['rubric']
  if (rawRubric === undefined) {
    return { content: 'I need a moment to think about that.' }
  }

  const rubric =
    typeof rawRubric === 'object' && rawRubric !== null
      ? (rawRubric as Record<string, unknown>)
      : {}
  const rawDimensions = Array.isArray(rubric['dimensions'])
    ? rubric['dimensions']
    : []
  if (rawDimensions.length === 0) {
    throw new Error('Training model rubric prompt has no dimensions')
  }
  const dimensions = rawDimensions.map((dimension) => {
    const entry =
      typeof dimension === 'object' && dimension !== null
        ? (dimension as Record<string, unknown>)
        : {}
    const id = entry['id']
    const maxScore = entry['maxScore']
    if (
      typeof id !== 'string' ||
      id.length === 0 ||
      typeof maxScore !== 'number' ||
      !Number.isFinite(maxScore) ||
      maxScore <= 0
    ) {
      throw new Error('Training model rubric prompt has an invalid dimension')
    }
    return {
      id,
      score: Math.min(1, maxScore),
      matchedIndicators: [],
      citedTurnIds: [traineeTurnId],
    }
  })
  return {
    dimensions,
    comments: 'Feedback citing the persisted trainee turns.',
  }
}

const modelCompletionResponse = (init: RequestInit | undefined): Response => {
  const prompt = parseModelPrompt(init)
  const completion = buildModelCompletion(prompt)
  return new Response(
    JSON.stringify({
      choices: [
        {
          message: {
            content: JSON.stringify(completion),
          },
        },
      ],
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  )
}

const asUser = (sub: string | null) => {
  mockGetSession.mockResolvedValue(
    sub ? { user: { id: sub, role: 'trainee' } } : null,
  )
}

const invokeCreate = (sub: string, idempotencyKey: string) => {
  asUser(sub)
  return (createSession as unknown as RouteHandler)({
    request: new Request('http://localhost/api/training/sessions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': idempotencyKey,
      },
      body: JSON.stringify({ scenario: SCENARIO_ID }),
    }),
  })
}

const invokeMessage = (
  sub: string,
  sessionId: string,
  content: string,
  submissionId?: string,
) => {
  asUser(sub)
  return (postMessage as unknown as RouteHandler)({
    request: new Request(
      `http://localhost/api/training/sessions/${sessionId}/messages`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Origin': 'http://localhost',
          ...(submissionId ? { 'X-Message-Submission-Id': submissionId } : {}),
        },
        body: JSON.stringify({ content }),
      },
    ),
    params: { sessionId },
  })
}

const invokeFeedback = (sub: string, sessionId: string) => {
  asUser(sub)
  return (postFeedback as unknown as RouteHandler)({
    request: new Request(
      `http://localhost/api/training/sessions/${sessionId}/feedback`,
      { method: 'POST', headers: { Origin: 'http://localhost' } },
    ),
    params: { sessionId },
  })
}

const invokeRetry = (sub: string, sessionId: string) => {
  asUser(sub)
  return (postRetry as unknown as RouteHandler)({
    request: new Request(
      `http://localhost/api/training/sessions/${sessionId}/retry`,
      { method: 'POST' },
    ),
    params: { sessionId },
  })
}

const invokeFacultyFeedback = (
  sub: string,
  sessionId: string,
  body: unknown,
) => {
  asUser(sub)
  return (postFacultyFeedback as unknown as RouteHandler)({
    request: new Request(
      `http://localhost/api/training/faculty/sessions/${sessionId}/feedback`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
    ),
    params: { sessionId },
  })
}

const invokeCohortMetrics = (sub: string | null) => {
  asUser(sub)
  return (getCohortMetrics as unknown as RouteHandler)({
    request: new Request('http://localhost/api/training/cohort-metrics'),
  })
}

describe.skipIf(!sqlTestEnabled)(
  'journey events and cohort metrics on a migrated PostgreSQL database',
  () => {
    const workspaceId = randomUUID()
    const emptyWorkspaceId = randomUUID()
    const ownerId = randomUUID()
    const facultyId = randomUUID()
    const adminId = randomUUID()
    const otherTraineeId = randomUUID()
    const emptyFacultyId = randomUUID()

    const ownerSub = 'auth0|cohort-live-owner'
    const facultySub = 'auth0|cohort-live-faculty'
    const adminSub = 'auth0|cohort-live-admin'
    const otherSub = 'auth0|cohort-live-other'
    const emptyFacultySub = 'auth0|cohort-live-empty'

    const identities = new Map<string, string>([
      [ownerSub, ownerId],
      [facultySub, facultyId],
      [adminSub, adminId],
      [otherSub, otherTraineeId],
      [emptyFacultySub, emptyFacultyId],
    ])

    beforeAll(async () => {
      vi.stubEnv('TRAINING_LLM_BASE_URL', 'http://127.0.0.1:18736/v1')
      vi.stubEnv('TRAINING_LLM_API_KEY', 'fixture-key')
      vi.stubEnv('TRAINING_LLM_MODEL', 'training-double')
      vi.stubEnv('LLM_BASE_URL', '')
      vi.stubEnv('LLM_API_KEY', '')
      vi.stubEnv('LLM_DEFAULT_MODEL', '')
      vi.stubGlobal(
        'fetch',
        vi.fn<typeof fetch>(async (_url, init) =>
          modelCompletionResponse(init),
        ),
      )
      initializeDatabase({
        host: process.env['DB_HOST'] ?? '/var/run/postgresql',
        port: Number(process.env['DB_PORT'] ?? '5432'),
        database: process.env['DB_NAME'] ?? 'postgres',
        ...(process.env['DB_USER'] ? { user: process.env['DB_USER'] } : {}),
        ...(process.env['DB_PASSWORD']
          ? { password: process.env['DB_PASSWORD'] }
          : {}),
        ssl: false,
        max: 2,
      })

      await query(
        `INSERT INTO workspaces (id, name, slug) VALUES
           ($1, 'Cohort live workspace', $2),
           ($3, 'Cohort empty workspace', $4)`,
        [
          workspaceId,
          `cohort-live-${workspaceId}`,
          emptyWorkspaceId,
          `cohort-empty-${emptyWorkspaceId}`,
        ],
      )
      await query(
        `INSERT INTO users
           (id, email, password_hash, role, is_active, workspace_id, email_verified, name)
         VALUES
           ($1, $2, 'not-used', 'trainee', true, $3, true, 'Cohort Trainee'),
           ($4, $5, 'not-used', 'faculty', true, $3, true, 'Cohort Faculty'),
           ($6, $7, 'not-used', 'admin', true, $3, true, 'Cohort Admin'),
           ($8, $9, 'not-used', 'trainee', true, $3, true, 'Cohort Other'),
           ($10, $11, 'not-used', 'faculty', true, $12, true, 'Cohort Empty Faculty')`,
        [
          ownerId,
          `owner-${ownerId}@example.invalid`,
          workspaceId,
          facultyId,
          `faculty-${facultyId}@example.invalid`,
          adminId,
          `admin-${adminId}@example.invalid`,
          otherTraineeId,
          `other-${otherTraineeId}@example.invalid`,
          emptyFacultyId,
          `empty-${emptyFacultyId}@example.invalid`,
          emptyWorkspaceId,
        ],
      )
    })

    beforeEach(() => {
      vi.clearAllMocks()
      mockResolveInternalUserId.mockImplementation(
        async (principal: { id?: string | null } | null) =>
          identities.get(principal?.id ?? '') ?? null,
      )
      asUser(ownerSub)
    })

    afterAll(async () => {
      await query(
        `DELETE FROM audit_logs WHERE workspace_id = ANY($1::uuid[])`,
        [[workspaceId, emptyWorkspaceId]],
      ).catch(() => undefined)
      await query(`DELETE FROM sessions WHERE workspace_id = ANY($1::uuid[])`, [
        [workspaceId, emptyWorkspaceId],
      ]).catch(() => undefined)
      await query(`DELETE FROM users WHERE workspace_id = ANY($1::uuid[])`, [
        [workspaceId, emptyWorkspaceId],
      ]).catch(() => undefined)
      await query(`DELETE FROM workspaces WHERE id = ANY($1::uuid[])`, [
        [workspaceId, emptyWorkspaceId],
      ]).catch(() => undefined)
      vi.unstubAllEnvs()
      vi.unstubAllGlobals()
      await closeDatabase()
    })

    it('writes journey events whose counts equal source rows and serves persisted cohort metrics', async () => {
      const createResponse = await invokeCreate(ownerSub, 'cohort-journey-1')
      expect(createResponse.status).toBe(201)
      const created = (await createResponse.json()) as { sessionId: string }
      const sessionId = created.sessionId

      const firstMessage = await invokeMessage(
        ownerSub,
        sessionId,
        'What happens when you try to speak in the meeting?',
      )
      expect(firstMessage.status).toBe(201)
      const firstBody = (await firstMessage.json()) as {
        id: string
        clientReply: { id: string } | null
      }
      expect(firstBody.clientReply).not.toBeNull()

      const secondMessage = await invokeMessage(
        ownerSub,
        sessionId,
        'Tell me how you notice the worry in your body.',
      )
      expect(secondMessage.status).toBe(201)
      const secondBody = (await secondMessage.json()) as {
        id: string
        clientReply: { id: string } | null
      }
      expect(secondBody.clientReply).not.toBeNull()

      const feedbackResponse = await invokeFeedback(ownerSub, sessionId)
      expect(feedbackResponse.status).toBe(201)

      const retryResponse = await invokeRetry(ownerSub, sessionId)
      expect(retryResponse.status).toBe(201)
      const retried = (await retryResponse.json()) as { sessionId: string }
      expect(retried.sessionId).not.toBe(sessionId)

      const facultyResponse = await invokeFacultyFeedback(
        facultySub,
        sessionId,
        {
          comments: 'Clear reflection and open questions.',
          citedTurnIds: [firstBody.id, secondBody.id],
        },
      )
      expect(facultyResponse.status).toBe(201)

      const eventCounts = await query<{
        normalized_event_type: string
        event_count: string
      }>(
        `SELECT UPPER(event_type) AS normalized_event_type,
                COUNT(*) AS event_count
           FROM training_journey_events
          WHERE workspace_id = $1
          GROUP BY 1
          ORDER BY 1`,
        [workspaceId],
      )
      const eventsByType = new Map(
        eventCounts.rows.map((row) => [
          row.normalized_event_type,
          Number(row.event_count),
        ]),
      )
      const eventSessions =
        (eventsByType.get('TRAINING_SESSION_CREATED') ?? 0) +
        (eventsByType.get('TRAINING_RETRY_CREATED') ?? 0)
      const eventMessages =
        (eventsByType.get('TRAINEE_MESSAGE_SENT') ?? 0) +
        (eventsByType.get('CLIENT_REPLY_SENT') ?? 0)
      const eventFeedback =
        (eventsByType.get('TRAINING_FEEDBACK_GENERATED') ?? 0) +
        (eventsByType.get('FACULTY_FEEDBACK_CREATED') ?? 0)
      const eventRetries = eventsByType.get('TRAINING_RETRY_CREATED') ?? 0

      const source = await query<{
        sessions: string
        retries: string
        messages: string
        trainee_messages: string
        client_messages: string
        feedback: string
        system_feedback: string
        faculty_feedback: string
      }>(
        `WITH scoped_sessions AS (
           SELECT id FROM sessions
            WHERE workspace_id = $1
              AND session_type = 'training'
              AND (context->>'practice' = 'true' OR context->>'synthetic' = 'true')
         )
         SELECT
           (SELECT COUNT(*) FROM scoped_sessions) AS sessions,
           (SELECT COUNT(*) FROM sessions s
              JOIN scoped_sessions ss ON ss.id = s.id
             WHERE s.parent_session_id IS NOT NULL) AS retries,
           (SELECT COUNT(*) FROM training_session_messages m
              JOIN scoped_sessions ss ON ss.id = m.session_id) AS messages,
           (SELECT COUNT(*) FROM training_session_messages m
              JOIN scoped_sessions ss ON ss.id = m.session_id
             WHERE m.author_role = 'trainee') AS trainee_messages,
           (SELECT COUNT(*) FROM training_session_messages m
              JOIN scoped_sessions ss ON ss.id = m.session_id
             WHERE m.author_role = 'client') AS client_messages,
           (SELECT COUNT(*) FROM training_session_feedback f
              JOIN scoped_sessions ss ON ss.id = f.session_id) AS feedback,
           (SELECT COUNT(*) FROM training_session_feedback f
              JOIN scoped_sessions ss ON ss.id = f.session_id
             WHERE f.author_role = 'system') AS system_feedback,
           (SELECT COUNT(*) FROM training_session_feedback f
              JOIN scoped_sessions ss ON ss.id = f.session_id
             WHERE f.author_role = 'faculty') AS faculty_feedback`,
        [workspaceId],
      )
      const sourceRow = source.rows[0]
      expect(sourceRow).toBeDefined()
      const sourceCounts = {
        sessions: Number(sourceRow?.sessions),
        retries: Number(sourceRow?.retries),
        messages: Number(sourceRow?.messages),
        traineeMessages: Number(sourceRow?.trainee_messages),
        clientMessages: Number(sourceRow?.client_messages),
        feedback: Number(sourceRow?.feedback),
        systemFeedback: Number(sourceRow?.system_feedback),
        facultyFeedback: Number(sourceRow?.faculty_feedback),
      }

      expect(sourceCounts).toEqual({
        sessions: 2,
        retries: 1,
        messages: 6,
        traineeMessages: 2,
        clientMessages: 4,
        feedback: 2,
        systemFeedback: 1,
        facultyFeedback: 1,
      })
      expect(eventSessions).toBe(sourceCounts.sessions)
      expect(eventMessages).toBe(sourceCounts.messages)
      expect(eventFeedback).toBe(sourceCounts.feedback)
      expect(eventRetries).toBe(sourceCounts.retries)
      expect(Object.fromEntries(eventsByType)).toEqual({
        TRAINING_SESSION_CREATED: 1,
        TRAINING_RETRY_CREATED: 1,
        TRAINEE_MESSAGE_SENT: 2,
        CLIENT_REPLY_SENT: 4,
        TRAINING_FEEDBACK_GENERATED: 1,
        FACULTY_FEEDBACK_CREATED: 1,
      })

      const metricsResponse = await invokeCohortMetrics(facultySub)
      const metrics = (await metricsResponse.json()) as {
        workspaceId: string
        events: {
          total: number
          sessions: number
          messages: number
          feedback: number
          retries: number
          byType: Record<string, number>
        }
        source: typeof sourceCounts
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

      expect(metricsResponse.status).toBe(200)
      expect(metricsResponse.headers.get('Cache-Control')).toBe('no-store')
      expect(metrics.workspaceId).toBe(workspaceId)
      expect(metrics.events).toMatchObject({
        total: 10,
        sessions: 2,
        messages: 6,
        feedback: 2,
        retries: 1,
      })
      expect(metrics.events.byType).toEqual({
        TRAINING_SESSION_CREATED: 1,
        TRAINEE_MESSAGE_SENT: 2,
        CLIENT_REPLY_SENT: 4,
        TRAINING_FEEDBACK_GENERATED: 1,
        TRAINING_RETRY_CREATED: 1,
        FACULTY_FEEDBACK_CREATED: 1,
      })
      expect(metrics.source).toEqual(sourceCounts)
      expect(metrics.reconciliation).toEqual({
        sessionsMatch: true,
        messagesMatch: true,
        feedbackMatch: true,
        retriesMatch: true,
        balanced: true,
      })

      const daily = await query<{
        cohort_day: string
        session_count: string
        retry_count: string
        completed_session_count: string
        message_count: string
        trainee_message_count: string
        client_message_count: string
        feedback_count: string
        system_feedback_count: string
        faculty_feedback_count: string
      }>(
        `SELECT cohort_day::text, session_count, retry_count,
                completed_session_count, message_count, trainee_message_count,
                client_message_count, feedback_count, system_feedback_count,
                faculty_feedback_count
           FROM training_cohort_daily
          WHERE workspace_id = $1
          ORDER BY cohort_day ASC`,
        [workspaceId],
      )
      expect(metrics.cohort).toMatchObject({
        sessionCount: 2,
        retryCount: 1,
        completedSessionCount: 0,
        messageCount: 6,
        traineeMessageCount: 2,
        clientMessageCount: 4,
        feedbackCount: 2,
        systemFeedbackCount: 1,
        facultyFeedbackCount: 1,
      })
      expect(metrics.cohort.daily).toEqual(
        daily.rows.map((row) => ({
          cohortDay: row.cohort_day,
          sessionCount: Number(row.session_count),
          retryCount: Number(row.retry_count),
          completedSessionCount: Number(row.completed_session_count),
          messageCount: Number(row.message_count),
          traineeMessageCount: Number(row.trainee_message_count),
          clientMessageCount: Number(row.client_message_count),
          feedbackCount: Number(row.feedback_count),
          systemFeedbackCount: Number(row.system_feedback_count),
          facultyFeedbackCount: Number(row.faculty_feedback_count),
        })),
      )
      expect(JSON.stringify(metrics)).not.toContain('@example.invalid')
      expect(JSON.stringify(metrics)).not.toContain(
        'What happens when you try to speak',
      )

      const viewColumns = await query<{
        table_name: string
        column_name: string
      }>(
        `SELECT table_name, column_name
           FROM information_schema.columns
          WHERE table_schema = 'public'
            AND table_name IN ('training_cohort_session_facts', 'training_cohort_daily')`,
      )
      expect(viewColumns.rows.length).toBeGreaterThan(0)
      for (const column of viewColumns.rows) {
        expect(column.column_name).not.toMatch(
          /content|transcript|email|comments|summary|client_profile|metadata|trainee_name/i,
        )
      }

      const viewDefinitions = await query<{
        viewname: string
        definition: string
      }>(
        `SELECT c.relname AS viewname, pg_get_viewdef(c.oid, true) AS definition
           FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public'
            AND c.relkind = 'v'
            AND c.relname IN ('training_cohort_session_facts', 'training_cohort_daily')`,
      )
      expect(viewDefinitions.rows).toHaveLength(2)
      for (const definition of viewDefinitions.rows) {
        expect(definition.definition).not.toMatch(
          /\bcontent\b|\btranscript\b|\bemail\b|\bcomments\b|\bclient_profile\b/i,
        )
      }

      const factsRows = await query(
        `SELECT * FROM training_cohort_session_facts WHERE workspace_id = $1`,
        [workspaceId],
      )
      const dailyRows = await query(
        `SELECT * FROM training_cohort_daily WHERE workspace_id = $1`,
        [workspaceId],
      )
      const viewSample = JSON.stringify([factsRows.rows, dailyRows.rows])
      expect(viewSample).not.toContain('What happens when you try to speak')
      expect(viewSample).not.toContain('@example.invalid')
      expect(viewSample).not.toContain('Cohort Trainee')
    })

    it('returns honest zeros for an empty workspace and denies non-reviewers', async () => {
      const emptyResponse = await invokeCohortMetrics(emptyFacultySub)
      const empty = (await emptyResponse.json()) as {
        workspaceId: string
        events: { total: number; byType: Record<string, number> }
        source: Record<string, number>
        cohort: {
          sessionCount: number
          messageCount: number
          feedbackCount: number
          daily: unknown[]
        }
        reconciliation: Record<string, boolean>
      }

      expect(emptyResponse.status).toBe(200)
      expect(empty.workspaceId).toBe(emptyWorkspaceId)
      expect(empty.events.total).toBe(0)
      expect(empty.events.byType).toEqual({
        TRAINING_SESSION_CREATED: 0,
        TRAINEE_MESSAGE_SENT: 0,
        CLIENT_REPLY_SENT: 0,
        TRAINING_FEEDBACK_GENERATED: 0,
        TRAINING_RETRY_CREATED: 0,
        FACULTY_FEEDBACK_CREATED: 0,
      })
      expect(empty.source).toEqual({
        sessions: 0,
        retries: 0,
        messages: 0,
        traineeMessages: 0,
        clientMessages: 0,
        feedback: 0,
        systemFeedback: 0,
        facultyFeedback: 0,
      })
      expect(empty.cohort).toMatchObject({
        sessionCount: 0,
        messageCount: 0,
        feedbackCount: 0,
        daily: [],
      })
      expect(empty.reconciliation['balanced']).toBe(true)

      const traineeResponse = await invokeCohortMetrics(ownerSub)
      expect(traineeResponse.status).toBe(403)

      const adminResponse = await invokeCohortMetrics(adminSub)
      expect(adminResponse.status).toBe(200)

      const anonymousResponse = await invokeCohortMetrics(null)
      expect(anonymousResponse.status).toBe(401)
    })

    it('normalizes lowercase event_type aliases in cohort metric queries', async () => {
      const sessions = await query<{ id: string }>(
        `SELECT id FROM sessions
          WHERE workspace_id = $1 AND parent_session_id IS NULL
          LIMIT 1`,
        [workspaceId],
      )
      const sessionId = sessions.rows[0]?.id
      expect(sessionId).toBeDefined()

      const before = (await (await invokeCohortMetrics(facultySub)).json()) as {
        events: { byType: Record<string, number> }
      }
      const probeId = randomUUID()
      await query(
        `INSERT INTO training_journey_events
           (id, session_id, workspace_id, event_type, actor_user_id, metadata)
         VALUES ($1, $2, $3, 'training_feedback_generated', $4, $5::jsonb)`,
        [
          probeId,
          sessionId,
          workspaceId,
          ownerId,
          JSON.stringify({ feedbackId: randomUUID(), rubricVersion: 'probe' }),
        ],
      )

      try {
        const response = await invokeCohortMetrics(facultySub)
        const body = (await response.json()) as {
          events: {
            byType: Record<string, number>
            feedback: number
          }
          reconciliation: { feedbackMatch: boolean; balanced: boolean }
        }
        expect(response.status).toBe(200)
        expect(body.events.byType['TRAINING_FEEDBACK_GENERATED']).toBe(
          (before.events.byType['TRAINING_FEEDBACK_GENERATED'] ?? 0) + 1,
        )
        expect(body.events.feedback).toBe(3)
        expect(body.reconciliation.feedbackMatch).toBe(false)
        expect(body.reconciliation.balanced).toBe(false)
      } finally {
        await query(`DELETE FROM training_journey_events WHERE id = $1`, [
          probeId,
        ])
      }
    })

    it('rolls back the message mutation when the event write fails', async () => {
      const createResponse = await invokeCreate(ownerSub, 'cohort-atomicity-1')
      expect(createResponse.status).toBe(201)
      const created = (await createResponse.json()) as { sessionId: string }
      const sessionId = created.sessionId

      const beforeMessages = await query<{ count: string }>(
        `SELECT COUNT(*) AS count FROM training_session_messages WHERE session_id = $1`,
        [sessionId],
      )
      const content = 'Atomicity probe message for rollback.'
      const submissionId = randomUUID()
      const traineeMessageId = await deriveDeterministicUuidV8(
        'training-message:v2',
        [submissionId, sessionId, ownerId, content],
      )
      const conflictingEventId = await deriveDeterministicUuidV8(
        'training-journey-event:v1',
        ['trainee_message_sent', sessionId, traineeMessageId],
      )
      await query(
        `INSERT INTO training_journey_events
           (id, session_id, workspace_id, event_type, actor_user_id, metadata)
         VALUES ($1, $2, $3, 'trainee_message_sent', $4, $5::jsonb)`,
        [
          conflictingEventId,
          sessionId,
          workspaceId,
          ownerId,
          JSON.stringify({
            messageId: traineeMessageId,
            authorRole: 'trainee',
            scenarioTurnIndex: 0,
          }),
        ],
      )

      try {
        const eventsBeforeFailure = await query<{ count: string }>(
          `SELECT COUNT(*) AS count FROM training_journey_events WHERE session_id = $1`,
          [sessionId],
        )
        expect(eventsBeforeFailure.rows[0]?.count).toBe('3')

        const response = await invokeMessage(
          ownerSub,
          sessionId,
          content,
          submissionId,
        )
        expect(response.status).toBe(500)

        const afterMessages = await query<{ count: string }>(
          `SELECT COUNT(*) AS count FROM training_session_messages WHERE session_id = $1`,
          [sessionId],
        )
        expect(afterMessages.rows[0]?.count).toBe(beforeMessages.rows[0]?.count)

        const events = await query<{ count: string }>(
          `SELECT COUNT(*) AS count FROM training_journey_events WHERE session_id = $1`,
          [sessionId],
        )
        expect(events.rows[0]?.count).toBe(eventsBeforeFailure.rows[0]?.count)

        const audit = await query<{ count: string }>(
          `SELECT COUNT(*) AS count FROM audit_logs
            WHERE workspace_id = $1 AND resource_id = $2
              AND action = 'TRAINING_MESSAGE_SENT'`,
          [workspaceId, sessionId],
        )
        expect(audit.rows[0]?.count).toBe('0')
      } finally {
        await query(`DELETE FROM training_journey_events WHERE id = $1`, [
          conflictingEventId,
        ])
        await query(`DELETE FROM sessions WHERE id = $1`, [sessionId])
      }
    })
  },
)
