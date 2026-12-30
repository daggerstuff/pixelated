/** @vitest-environment node */
/// <reference types="node" />
/**
 * Live-database proof that the feedback route persists one deterministic
 * system feedback row per transcript revision, writes the redacted audit row
 * and journey event, and enforces owner/faculty workspace access.
 *
 * Run against a disposable database with all migrations applied:
 *   TRAINING_FEEDBACK_SQL_TEST=1 DB_NAME=<disposable> \
 *     pnpm vitest run -c config/vitest.config.ts \
 *     apps/web/src/lib/services/training/__tests__/feedback-live.test.ts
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

import {
  GET,
  POST,
} from '../../../../pages/api/training/sessions/[sessionId]/feedback'

const sqlTestEnabled = process.env['TRAINING_FEEDBACK_SQL_TEST'] === '1'
const UUID_V8 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

type RouteHandler = (value: object) => Promise<Response>

const invokeGet = (sessionId: string) =>
  (GET as unknown as RouteHandler)({
    request: new Request(
      `http://localhost/api/training/sessions/${sessionId}/feedback`,
    ),
    params: { sessionId },
  })

const invokePost = (sessionId: string) =>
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

describe.skipIf(!sqlTestEnabled)(
  'training feedback route on a migrated PostgreSQL database',
  () => {
    const workspaceId = randomUUID()
    const foreignWorkspaceId = randomUUID()
    const ownerId = randomUUID()
    const facultyId = randomUUID()
    const otherTraineeId = randomUUID()
    const foreignFacultyId = randomUUID()
    const sessionId = randomUUID()
    const oneSidedSessionId = randomUUID()
    const clientTurn0 = randomUUID()
    const traineeTurn0 = randomUUID()
    const clientTurn1 = randomUUID()
    const traineeTurn1 = randomUUID()
    const ownerSub = 'auth0|live-feedback-owner'
    const facultySub = 'auth0|live-feedback-faculty'
    const otherSub = 'auth0|live-feedback-other'
    const foreignSub = 'auth0|live-feedback-foreign'

    const identities = new Map<string, string>([
      [ownerSub, ownerId],
      [facultySub, facultyId],
      [otherSub, otherTraineeId],
      [foreignSub, foreignFacultyId],
    ])

    const modelOutput = JSON.stringify({
      dimensions: [
        {
          id: 'open_questions',
          score: 3,
          matchedIndicators: ['what', 'how', 'tell me'],
          citedTurnIds: [traineeTurn0],
        },
        {
          id: 'reflection',
          score: 3,
          matchedIndicators: ['sounds like', 'you feel', 'you notice'],
          citedTurnIds: [traineeTurn0, traineeTurn1],
        },
        {
          id: 'collaboration',
          score: 2,
          matchedIndicators: ['what would help', 'next step'],
          citedTurnIds: [traineeTurn1],
        },
      ],
      comments: 'Live fixture feedback cites persisted trainee turns.',
    })
    const modelFetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content: modelOutput } }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    )

    const asUser = (sub: string | null) => {
      mockGetSession.mockResolvedValue(
        sub ? { user: { id: sub, role: 'trainee' } } : null,
      )
    }

    beforeAll(async () => {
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
           ($1, 'Feedback live workspace', $2),
           ($3, 'Feedback foreign workspace', $4)`,
        [
          workspaceId,
          `feedback-live-${workspaceId}`,
          foreignWorkspaceId,
          `feedback-foreign-${foreignWorkspaceId}`,
        ],
      )
      await query(
        `INSERT INTO users
           (id, email, password_hash, role, is_active, workspace_id, email_verified, name)
         VALUES
           ($1, $2, 'not-used', 'trainee', true, $3, true, 'Live Owner'),
           ($4, $5, 'not-used', 'faculty', true, $3, true, 'Live Faculty'),
           ($6, $7, 'not-used', 'trainee', true, $3, true, 'Live Other'),
           ($8, $9, 'not-used', 'faculty', true, $10, true, 'Live Foreign')`,
        [
          ownerId,
          `owner-${ownerId}@example.invalid`,
          workspaceId,
          facultyId,
          `faculty-${facultyId}@example.invalid`,
          otherTraineeId,
          `other-${otherTraineeId}@example.invalid`,
          foreignFacultyId,
          `foreign-${foreignFacultyId}@example.invalid`,
          foreignWorkspaceId,
        ],
      )
      await query(
        `INSERT INTO sessions
           (id, therapist_id, workspace_id, session_type, context, state,
            scenario_id, scenario_version, attempt_number)
         VALUES
           ($1, $2, $3, 'training', '{"practice":true,"difficultyLevel":1}'::jsonb,
            'active', 'synthetic-meeting-discomfort', '2.0.0', 1),
           ($4, $2, $3, 'training', '{"synthetic":true,"difficultyLevel":1}'::jsonb,
            'active', 'synthetic-meeting-discomfort', '2.0.0', 1)`,
        [sessionId, ownerId, workspaceId, oneSidedSessionId],
      )
      await query(
        `INSERT INTO training_session_messages
           (id, session_id, therapist_id, content, author_role,
            scenario_turn_index, reply_rule_id, created_at)
         VALUES
           ($1, $2, $3, 'I have been dreading our team meetings lately.', 'client', 0, NULL, '2026-12-29T10:00:00Z'),
           ($4, $2, $3, 'What happens when you try to speak? It sounds like you feel worried.', 'trainee', 0, NULL, '2026-12-29T10:01:00Z'),
           ($5, $2, $3, 'My heart races and I freeze.', 'client', 1, NULL, '2026-12-29T10:02:00Z'),
           ($6, $2, $3, 'What would help as a next step? Tell me how you notice it.', 'trainee', 1, NULL, '2026-12-29T10:03:00Z'),
           ($7, $8, $3, 'Only the opening client turn exists.', 'client', 0, NULL, '2026-12-29T10:00:00Z')`,
        [
          clientTurn0,
          sessionId,
          ownerId,
          traineeTurn0,
          clientTurn1,
          traineeTurn1,
          randomUUID(),
          oneSidedSessionId,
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
      vi.stubEnv('TRAINING_LLM_BASE_URL', 'http://127.0.0.1:18736/v1')
      vi.stubEnv('TRAINING_LLM_API_KEY', 'fixture-key')
      vi.stubEnv('TRAINING_LLM_MODEL', 'training-double')
      vi.stubGlobal('fetch', modelFetch)
    })

    afterAll(async () => {
      vi.unstubAllEnvs()
      vi.unstubAllGlobals()
      await query(`DELETE FROM audit_logs WHERE workspace_id = $1`, [
        workspaceId,
      ]).catch(() => undefined)
      await query(`DELETE FROM sessions WHERE workspace_id = $1`, [
        workspaceId,
      ]).catch(() => undefined)
      await query(`DELETE FROM users WHERE workspace_id = $1`, [
        workspaceId,
      ]).catch(() => undefined)
      await query(`DELETE FROM users WHERE workspace_id = $1`, [
        foreignWorkspaceId,
      ]).catch(() => undefined)
      await query(`DELETE FROM workspaces WHERE id = ANY($1::uuid[])`, [
        [workspaceId, foreignWorkspaceId],
      ]).catch(() => undefined)
      await closeDatabase()
    })

    it('persists one deterministic row, audits it, writes the journey event, and replays idempotently', async () => {
      const firstResponse = await invokePost(sessionId)
      const first = (await firstResponse.json()) as {
        id: string
        sessionId: string
        authorRole: string
        transcriptRevisionHash: string
        rubricVersion: string
        dimensions: Array<{ id: string; score: number }>
        citedTurnIds: string[]
        comments: string
        idempotentReplay: boolean
      }

      expect(firstResponse.status).toBe(201)
      expect(modelFetch).toHaveBeenCalledTimes(1)
      expect(first.id).toMatch(UUID_V8)
      expect(first.sessionId).toBe(sessionId)
      expect(first.authorRole).toBe('system')
      expect(first.rubricVersion).toBe('2026.12.1')
      expect(first.transcriptRevisionHash).toMatch(/^[0-9a-f]{64}$/)
      expect(first.dimensions.map((dimension) => dimension.id)).toEqual([
        'open_questions',
        'reflection',
        'collaboration',
      ])
      expect(first.dimensions.map((dimension) => dimension.score)).toEqual([
        3, 3, 2,
      ])
      expect(first.citedTurnIds).toEqual([traineeTurn0, traineeTurn1])
      expect(first.citedTurnIds).not.toContain(clientTurn0)
      expect(first.citedTurnIds).not.toContain(clientTurn1)
      expect(first.idempotentReplay).toBe(false)

      const stored = await query<{
        id: string
        transcript_revision_hash: string
        rubric_version: string
        dimensions: unknown
        cited_turn_ids: string[]
        comments: string
      }>(
        `SELECT id, transcript_revision_hash, rubric_version, dimensions,
                cited_turn_ids, comments
           FROM training_session_feedback
          WHERE session_id = $1`,
        [sessionId],
      )
      expect(stored.rows).toHaveLength(1)
      expect(stored.rows[0]).toMatchObject({
        id: first.id,
        transcript_revision_hash: first.transcriptRevisionHash,
        rubric_version: '2026.12.1',
        cited_turn_ids: first.citedTurnIds,
        comments: first.comments,
      })

      const audit = await query<{
        action: string
        user_id: string
        workspace_id: string
        changes: Record<string, unknown>
      }>(
        `SELECT action, user_id, workspace_id, changes
           FROM audit_logs
          WHERE workspace_id = $1 AND action = 'TRAINING_FEEDBACK_GENERATED'`,
        [workspaceId],
      )
      expect(audit.rows).toHaveLength(1)
      expect(audit.rows[0]).toMatchObject({
        action: 'TRAINING_FEEDBACK_GENERATED',
        user_id: ownerId,
        workspace_id: workspaceId,
        changes: {
          sessionId,
          feedbackId: first.id,
          scenarioId: 'synthetic-meeting-discomfort',
          rubricVersion: '2026.12.1',
          turnIds: first.citedTurnIds,
        },
      })
      expect(JSON.stringify(audit.rows[0]?.changes)).not.toContain(
        'What happens when you try to speak',
      )

      const provenance = await query<{
        kind: string
        message_id: string | null
        feedback_id: string | null
        model: string
        attempts: number
      }>(
        `SELECT kind, message_id, feedback_id, model, attempts
           FROM training_generation_provenance
          WHERE feedback_id = $1`,
        [first.id],
      )
      expect(provenance.rows).toHaveLength(1)
      expect(provenance.rows[0]).toMatchObject({
        kind: 'rubric',
        message_id: null,
        feedback_id: first.id,
        model: 'training-double',
        attempts: 1,
      })

      const events = await query<{
        event_type: string
        actor_user_id: string
        metadata: Record<string, unknown>
      }>(
        `SELECT event_type, actor_user_id, metadata
           FROM training_journey_events
          WHERE session_id = $1`,
        [sessionId],
      )
      expect(events.rows).toHaveLength(1)
      expect(events.rows[0]).toMatchObject({
        event_type: 'TRAINING_FEEDBACK_GENERATED',
        actor_user_id: ownerId,
        metadata: { feedbackId: first.id, rubricVersion: '2026.12.1' },
      })

      const replayResponse = await invokePost(sessionId)
      const replay = (await replayResponse.json()) as {
        id: string
        transcriptRevisionHash: string
        dimensions: unknown
        idempotentReplay: boolean
      }
      expect(replayResponse.status).toBe(200)
      expect(replay.id).toBe(first.id)
      expect(replay.transcriptRevisionHash).toBe(first.transcriptRevisionHash)
      expect(replay.dimensions).toEqual(first.dimensions)
      expect(replay.idempotentReplay).toBe(true)
      expect(modelFetch).toHaveBeenCalledTimes(1)

      const counts = await query<{
        feedback: string
        events: string
        audit: string
      }>(
        `SELECT
           (SELECT count(*) FROM training_session_feedback WHERE session_id = $1) AS feedback,
           (SELECT count(*) FROM training_journey_events WHERE session_id = $1) AS events,
           (SELECT count(*) FROM audit_logs
             WHERE workspace_id = $2 AND action = 'TRAINING_FEEDBACK_GENERATED') AS audit`,
        [sessionId, workspaceId],
      )
      expect(counts.rows[0]).toEqual({ feedback: '1', events: '1', audit: '1' })

      const getResponse = await invokeGet(sessionId)
      const list = (await getResponse.json()) as {
        count: number
        latest: {
          id: string
          transcriptRevisionHash: string
          dimensions: unknown
          citedTurnIds: string[]
        }
      }
      expect(getResponse.status).toBe(200)
      expect(list.count).toBe(1)
      expect(list.latest.id).toBe(first.id)
      expect(list.latest.transcriptRevisionHash).toBe(
        first.transcriptRevisionHash,
      )
      expect(list.latest.dimensions).toEqual(first.dimensions)
      expect(list.latest.citedTurnIds).toEqual(first.citedTurnIds)
    })

    it('returns 409 coaching-transcript-one-sided and stores nothing for a one-sided transcript', async () => {
      const before = await query<{ count: string }>(
        `SELECT count(*) AS count FROM training_session_feedback WHERE session_id = $1`,
        [oneSidedSessionId],
      )
      expect(before.rows[0]?.count).toBe('0')

      const response = await invokePost(oneSidedSessionId)
      expect(response.status).toBe(409)
      expect(await response.json()).toEqual({
        error: 'Transcript needs both trainee and client turns',
        code: 'coaching-transcript-one-sided',
      })

      const after = await query<{ count: string }>(
        `SELECT count(*) AS count FROM training_session_feedback WHERE session_id = $1`,
        [oneSidedSessionId],
      )
      expect(after.rows[0]?.count).toBe('0')
    })

    it('denies non-owner trainees and foreign-workspace faculty, and allows same-workspace faculty reads', async () => {
      asUser(otherSub)
      expect((await invokeGet(sessionId)).status).toBe(404)
      expect((await invokePost(sessionId)).status).toBe(404)

      asUser(foreignSub)
      expect((await invokeGet(sessionId)).status).toBe(404)
      expect((await invokePost(sessionId)).status).toBe(404)

      asUser(facultySub)
      const facultyGet = await invokeGet(sessionId)
      const body = (await facultyGet.json()) as { count: number }
      expect(facultyGet.status).toBe(200)
      expect(body.count).toBe(1)

      asUser(null)
      expect((await invokeGet(sessionId)).status).toBe(401)
      expect((await invokePost(sessionId)).status).toBe(401)
    })
  },
)
