/** @vitest-environment node */
/// <reference types="node" />
/**
 * Live-database proof for the faculty review API and the assigned-coach
 * session read scope on migrated PostgreSQL: workspace-scoped list, transcript
 * with system feedback, faculty feedback storage/audit/journey event, trainee
 * feedback visibility, negative authorization cases, and 401s.
 *
 * Run against a disposable database with all migrations applied:
 *   FACULTY_REVIEW_SQL_TEST=1 DB_NAME=<disposable> \
 *     pnpm vitest run -c config/vitest.config.ts \
 *     apps/web/src/lib/services/training/__tests__/faculty-live.test.ts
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

import { GET as getFacultyTranscript } from '../../../../pages/api/training/faculty/sessions/[sessionId]'
import { POST as postFacultyFeedback } from '../../../../pages/api/training/faculty/sessions/[sessionId]/feedback'
import { GET as listFacultySessions } from '../../../../pages/api/training/faculty/sessions/index'
import { GET as getTrainingSession } from '../../../../pages/api/training/sessions/[sessionId]'
import { GET as getTraineeFeedback } from '../../../../pages/api/training/sessions/[sessionId]/feedback'

const sqlTestEnabled = process.env['FACULTY_REVIEW_SQL_TEST'] === '1'

type RouteHandler = (value: object) => Promise<Response>

const invokeList = () =>
  (listFacultySessions as unknown as RouteHandler)({
    request: new Request('http://localhost/api/training/faculty/sessions'),
  })

const invokeTranscript = (sessionId: string) =>
  (getFacultyTranscript as unknown as RouteHandler)({
    request: new Request(
      `http://localhost/api/training/faculty/sessions/${sessionId}`,
    ),
    params: { sessionId },
  })

const invokeFacultyFeedback = (sessionId: string, body: unknown) =>
  (postFacultyFeedback as unknown as RouteHandler)({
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

const invokeTraineeFeedback = (sessionId: string) =>
  (getTraineeFeedback as unknown as RouteHandler)({
    request: new Request(
      `http://localhost/api/training/sessions/${sessionId}/feedback`,
    ),
    params: { sessionId },
  })

const invokeSessionRead = (sessionId: string) =>
  (getTrainingSession as unknown as RouteHandler)({
    request: new Request(`http://localhost/api/training/sessions/${sessionId}`),
    params: { sessionId },
  })

describe.skipIf(!sqlTestEnabled)(
  'faculty review API on a migrated PostgreSQL database',
  () => {
    const workspaceId = randomUUID()
    const foreignWorkspaceId = randomUUID()
    const traineeId = randomUUID()
    const facultyId = randomUUID()
    const adminId = randomUUID()
    const patientId = randomUUID()
    const therapistId = randomUUID()
    const unresolvedUserId = randomUUID()
    const foreignFacultyId = randomUUID()
    const foreignTraineeId = randomUUID()
    const sessionId = randomUUID()
    const foreignSessionId = randomUUID()
    const foreignAssignedSessionId = randomUUID()
    const clientTurn0 = randomUUID()
    const traineeTurn0 = randomUUID()
    const clientTurn1 = randomUUID()
    const traineeTurn1 = randomUUID()
    const systemFeedbackId = randomUUID()
    const foreignSessionOpeningId = randomUUID()
    const foreignAssignedOpeningId = randomUUID()
    const unknownSessionId = randomUUID()

    const traineeSub = 'auth0|live-faculty-trainee'
    const facultySub = 'auth0|live-faculty-faculty'
    const adminSub = 'auth0|live-faculty-admin'
    const patientSub = 'auth0|live-faculty-patient'
    const therapistSub = 'auth0|live-faculty-therapist'
    const unresolvedSub = 'auth0|live-faculty-unresolved'
    const foreignFacultySub = 'auth0|live-faculty-foreign'
    const foreignTraineeSub = 'auth0|live-faculty-foreign-trainee'

    const identities = new Map<string, string>([
      [traineeSub, traineeId],
      [facultySub, facultyId],
      [adminSub, adminId],
      [patientSub, patientId],
      [therapistSub, therapistId],
      [unresolvedSub, unresolvedUserId],
      [foreignFacultySub, foreignFacultyId],
      [foreignTraineeSub, foreignTraineeId],
    ])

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
           ($1, 'Faculty live workspace', $2),
           ($3, 'Faculty foreign workspace', $4)`,
        [
          workspaceId,
          `faculty-live-${workspaceId}`,
          foreignWorkspaceId,
          `faculty-foreign-${foreignWorkspaceId}`,
        ],
      )
      await query(
        `INSERT INTO users
           (id, email, password_hash, role, is_active, workspace_id, email_verified, name)
         VALUES
           ($1, $2, 'not-used', 'trainee', true, $3, true, 'Live Trainee'),
           ($4, $5, 'not-used', 'faculty', true, $3, true, 'Live Faculty'),
           ($6, $7, 'not-used', 'admin', true, $3, true, 'Live Admin'),
           ($8, $9, 'not-used', 'patient', true, $3, true, 'Live Patient'),
           ($10, $11, 'not-used', 'therapist', true, $3, true, 'Live Therapist'),
           ($12, $13, 'not-used', 'faculty', true, $14, true, 'Foreign Faculty'),
           ($15, $16, 'not-used', 'trainee', true, $14, true, 'Foreign Trainee')`,
        [
          traineeId,
          `trainee-${traineeId}@example.invalid`,
          workspaceId,
          facultyId,
          `faculty-${facultyId}@example.invalid`,
          adminId,
          `admin-${adminId}@example.invalid`,
          patientId,
          `patient-${patientId}@example.invalid`,
          therapistId,
          `therapist-${therapistId}@example.invalid`,
          foreignFacultyId,
          `foreign-faculty-${foreignFacultyId}@example.invalid`,
          foreignWorkspaceId,
          foreignTraineeId,
          `foreign-trainee-${foreignTraineeId}@example.invalid`,
        ],
      )
      const practiceContext =
        '{"practice":true,"difficultyLevel":1,"clientProfile":{"name":"Fictional trainee exercise","age":30,"gender":"unspecified","personalityType":"reserved","presentingProblem":"Practice reflective listening"}}'
      const legacyContext =
        '{"synthetic":true,"difficultyLevel":1,"clientProfile":{"name":"Fictional trainee exercise","age":30,"gender":"unspecified","personalityType":"reserved","presentingProblem":"Practice reflective listening"}}'
      const bothContext =
        '{"practice":true,"synthetic":true,"difficultyLevel":1,"clientProfile":{"name":"Fictional trainee exercise","age":30,"gender":"unspecified","personalityType":"reserved","presentingProblem":"Practice reflective listening"}}'
      await query(
        `INSERT INTO sessions
           (id, therapist_id, workspace_id, session_type, context, state,
            scenario_id, scenario_version, attempt_number)
         VALUES
           ($1, $2, $3, 'training', $4::jsonb, 'active',
            'synthetic-meeting-discomfort', '2.0.0', 1),
           ($5, $6, $7, 'training', $9::jsonb, 'active',
            'synthetic-missed-goal', '2.0.0', 1),
           ($8, $2, $3, 'training', $10::jsonb, 'active',
            'synthetic-asking-help', '2.0.0', 1)`,
        [
          sessionId,
          traineeId,
          workspaceId,
          practiceContext,
          foreignSessionId,
          foreignTraineeId,
          foreignWorkspaceId,
          foreignAssignedSessionId,
          legacyContext,
          bothContext,
        ],
      )
      await query(
        `INSERT INTO training_session_messages
           (id, session_id, therapist_id, content, author_role,
            scenario_turn_index, reply_rule_id, created_at)
         VALUES
           ($1, $2, $3, 'I have been dreading our team meetings lately.', 'client', 0, NULL, '2026-12-29T10:00:00Z'),
           ($4, $2, $3, 'It sounds like the meetings leave you feeling on edge.', 'trainee', 0, NULL, '2026-12-29T10:01:00Z'),
           ($5, $2, $3, 'My heart races and I freeze.', 'client', 1, NULL, '2026-12-29T10:02:00Z'),
           ($6, $2, $3, 'What would help as a next step?', 'trainee', 1, NULL, '2026-12-29T10:03:00Z'),
           ($7, $8, $9, 'I said I would finish the project by Friday, and I did not.', 'client', 0, NULL, '2026-12-29T10:00:00Z'),
           ($10, $11, $3, 'Opening for the foreign-assigned session.', 'client', 0, NULL, '2026-12-29T10:00:00Z')`,
        [
          clientTurn0,
          sessionId,
          traineeId,
          traineeTurn0,
          clientTurn1,
          traineeTurn1,
          foreignSessionOpeningId,
          foreignSessionId,
          foreignTraineeId,
          foreignAssignedOpeningId,
          foreignAssignedSessionId,
        ],
      )
      await query(
        `INSERT INTO training_session_feedback
           (id, session_id, author_role, author_user_id,
            transcript_revision_hash, rubric_version, dimensions,
            cited_turn_ids, comments)
         VALUES
           ($1, $2, 'system', NULL, $3, '2026.12.1', '[]'::jsonb, $4::uuid[],
            'Synthetic practice feedback.')`,
        [systemFeedbackId, sessionId, 'a'.repeat(64), [traineeTurn0]],
      )
      await query(
        `INSERT INTO coach_assignment
           (session_id, tenant, trainee, faculty, opening, release, expires, revoked)
         VALUES
           ($1, gen_random_uuid(), $2, $3, 'I feel unheard.', repeat('0', 64), now() + interval '2 hours', false),
           ($4, gen_random_uuid(), $2, $5, 'Foreign assignment.', repeat('0', 64), now() + interval '2 hours', false)`,
        [
          sessionId,
          traineeId,
          facultyId,
          foreignAssignedSessionId,
          foreignFacultyId,
        ],
      )
    })

    beforeEach(() => {
      vi.clearAllMocks()
      mockResolveInternalUserId.mockImplementation(
        async (principal: { id?: string | null } | null) =>
          identities.get(principal?.id ?? '') ?? null,
      )
      asUser(facultySub)
    })

    afterAll(async () => {
      await query(
        `DELETE FROM audit_logs WHERE workspace_id = ANY($1::uuid[])`,
        [[workspaceId, foreignWorkspaceId]],
      ).catch(() => undefined)
      await query(`DELETE FROM sessions WHERE workspace_id = ANY($1::uuid[])`, [
        [workspaceId, foreignWorkspaceId],
      ]).catch(() => undefined)
      await query(`DELETE FROM users WHERE workspace_id = ANY($1::uuid[])`, [
        [workspaceId, foreignWorkspaceId],
      ]).catch(() => undefined)
      await query(`DELETE FROM workspaces WHERE id = ANY($1::uuid[])`, [
        [workspaceId, foreignWorkspaceId],
      ]).catch(() => undefined)
      await closeDatabase()
    })

    it('requires authentication on every faculty endpoint and the session read', async () => {
      asUser(null)
      expect((await invokeList()).status).toBe(401)
      expect((await invokeTranscript(sessionId)).status).toBe(401)
      expect(
        (
          await invokeFacultyFeedback(sessionId, {
            comments: 'No session',
          })
        ).status,
      ).toBe(401)
      expect((await invokeSessionRead(sessionId)).status).toBe(401)
    })

    it('lists only workspace sessions for faculty and admin, and writes FACULTY_REVIEW_READ', async () => {
      const before = await query<{ count: string }>(
        `SELECT count(*) AS count FROM audit_logs
          WHERE workspace_id = $1 AND action = 'FACULTY_REVIEW_READ'`,
        [workspaceId],
      )

      const response = await invokeList()
      const body = (await response.json()) as {
        count: number
        sessions: Array<{
          sessionId: string
          traineeId: string
          traineeName: string | null
          scenarioId: string | null
          scenarioTitle: string | null
          difficulty: string | null
          attemptNumber: number
          feedbackStatus: string
          feedback: {
            count: number
            systemCount: number
            facultyCount: number
          }
        }>
      }

      expect(response.status).toBe(200)
      const ids = body.sessions.map((session) => session.sessionId)
      expect(ids).toContain(sessionId)
      expect(ids).toContain(foreignAssignedSessionId)
      expect(ids).not.toContain(foreignSessionId)
      const row = body.sessions.find(
        (session) => session.sessionId === sessionId,
      )
      expect(row).toMatchObject({
        traineeId,
        traineeName: 'Live Trainee',
        scenarioId: 'synthetic-meeting-discomfort',
        scenarioTitle: 'Discomfort in a team meeting',
        difficulty: 'beginner',
        attemptNumber: 1,
        feedbackStatus: 'system',
        feedback: { count: 1, systemCount: 1, facultyCount: 0 },
      })

      const audit = await query<{
        action: string
        user_id: string
        workspace_id: string
        changes: Record<string, unknown>
      }>(
        `SELECT action, user_id, workspace_id, changes
           FROM audit_logs
          WHERE workspace_id = $1 AND action = 'FACULTY_REVIEW_READ'
          ORDER BY created_at DESC, id DESC LIMIT 1`,
        [workspaceId],
      )
      const after = await query<{ count: string }>(
        `SELECT count(*) AS count FROM audit_logs
          WHERE workspace_id = $1 AND action = 'FACULTY_REVIEW_READ'`,
        [workspaceId],
      )
      expect(Number(after.rows[0]?.count)).toBe(
        Number(before.rows[0]?.count) + 1,
      )
      expect(audit.rows[0]).toMatchObject({
        action: 'FACULTY_REVIEW_READ',
        user_id: facultyId,
        workspace_id: workspaceId,
      })
      expect(audit.rows[0]?.changes).toEqual({ count: body.sessions.length })

      asUser(adminSub)
      expect((await invokeList()).status).toBe(200)

      asUser(foreignFacultySub)
      const foreignResponse = await invokeList()
      expect(foreignResponse.status).toBe(200)
      const foreignBody = (await foreignResponse.json()) as {
        sessions: Array<{ sessionId: string }>
      }
      expect(foreignBody.sessions.map((session) => session.sessionId)).toEqual([
        foreignSessionId,
      ])
    })

    it('denies trainee, therapist, patient, and unresolved-identity callers on the list', async () => {
      for (const sub of [traineeSub, therapistSub, patientSub, unresolvedSub]) {
        asUser(sub)
        const response = await invokeList()
        expect(response.status).toBe(403)
      }
    })

    it('returns the transcript with messages and system feedback and audits the read', async () => {
      const before = await query<{ count: string }>(
        `SELECT count(*) AS count FROM audit_logs
          WHERE workspace_id = $1 AND action = 'FACULTY_REVIEW_READ'
            AND resource_id = $2`,
        [workspaceId, sessionId],
      )

      const response = await invokeTranscript(sessionId)
      const body = (await response.json()) as {
        sessionId: string
        trainee: { id: string; name: string }
        scenario: {
          title: string
          contentClass: string
          clinicalClaim: boolean
        }
        messages: Array<{ id: string; authorRole: string; content: string }>
        feedback: Array<{ id: string; authorRole: string }>
        systemFeedback: Array<{ id: string; authorRole: string }>
        attemptNumber: number
      }

      expect(response.status).toBe(200)
      expect(body.sessionId).toBe(sessionId)
      expect(body.trainee).toEqual({ id: traineeId, name: 'Live Trainee' })
      expect(body.scenario).toMatchObject({
        title: 'Discomfort in a team meeting',
        contentClass: 'synthetic-training-only',
        clinicalClaim: false,
      })
      expect(body.messages.map((message) => message.id)).toEqual([
        clientTurn0,
        traineeTurn0,
        clientTurn1,
        traineeTurn1,
      ])
      expect(body.messages.map((message) => message.authorRole)).toEqual([
        'client',
        'trainee',
        'client',
        'trainee',
      ])
      expect(body.feedback.map((item) => item.id)).toContain(systemFeedbackId)
      expect(body.systemFeedback).toEqual([
        expect.objectContaining({
          id: systemFeedbackId,
          authorRole: 'system',
        }),
      ])
      expect(body.attemptNumber).toBe(1)

      const after = await query<{ count: string }>(
        `SELECT count(*) AS count FROM audit_logs
          WHERE workspace_id = $1 AND action = 'FACULTY_REVIEW_READ'
            AND resource_id = $2`,
        [workspaceId, sessionId],
      )
      expect(Number(after.rows[0]?.count)).toBe(
        Number(before.rows[0]?.count) + 1,
      )
      const audit = await query<{
        user_id: string
        changes: Record<string, unknown>
      }>(
        `SELECT user_id, changes FROM audit_logs
          WHERE workspace_id = $1 AND action = 'FACULTY_REVIEW_READ'
            AND resource_id = $2
          ORDER BY created_at DESC, id DESC LIMIT 1`,
        [workspaceId, sessionId],
      )
      expect(audit.rows[0]).toMatchObject({
        user_id: facultyId,
        changes: { sessionId, count: 4 },
      })

      asUser(adminSub)
      expect((await invokeTranscript(sessionId)).status).toBe(200)
    })

    it('denies non-faculty roles and foreign-workspace callers on the transcript', async () => {
      for (const sub of [traineeSub, therapistSub, patientSub, unresolvedSub]) {
        asUser(sub)
        expect((await invokeTranscript(sessionId)).status).toBe(403)
      }

      asUser(foreignFacultySub)
      expect((await invokeTranscript(sessionId)).status).toBe(404)

      asUser(facultySub)
      expect((await invokeTranscript(unknownSessionId)).status).toBe(404)
    })

    it('stores faculty feedback, audits it, writes a journey event, and exposes it to the trainee', async () => {
      const response = await invokeFacultyFeedback(sessionId, {
        comments: 'Live faculty comment on the reflection.',
        citedTurnIds: [traineeTurn0],
      })
      const body = (await response.json()) as {
        id: string
        sessionId: string
        authorRole: string
        authorUserId: string
        citedTurnIds: string[]
        comments: string
        rubricVersion: string
        transcriptRevisionHash: string
        idempotentReplay: boolean
      }

      expect(response.status).toBe(201)
      expect(body.sessionId).toBe(sessionId)
      expect(body.authorRole).toBe('faculty')
      expect(body.authorUserId).toBe(facultyId)
      expect(body.citedTurnIds).toEqual([traineeTurn0])
      expect(body.comments).toBe('Live faculty comment on the reflection.')
      expect(body.rubricVersion).toBe('faculty-review-v1')
      expect(body.transcriptRevisionHash).toMatch(/^[0-9a-f]{64}$/)
      expect(body.idempotentReplay).toBe(false)

      const stored = await query<{
        author_role: string
        author_user_id: string
        transcript_revision_hash: string
        rubric_version: string
        dimensions: unknown
        cited_turn_ids: string[]
        comments: string
      }>(
        `SELECT author_role, author_user_id, transcript_revision_hash,
                rubric_version, dimensions, cited_turn_ids, comments
           FROM training_session_feedback
          WHERE id = $1`,
        [body.id],
      )
      expect(stored.rows[0]).toMatchObject({
        author_role: 'faculty',
        author_user_id: facultyId,
        transcript_revision_hash: body.transcriptRevisionHash,
        rubric_version: 'faculty-review-v1',
        dimensions: [],
        cited_turn_ids: [traineeTurn0],
        comments: 'Live faculty comment on the reflection.',
      })

      const audit = await query<{
        action: string
        user_id: string
        workspace_id: string
        changes: Record<string, unknown>
      }>(
        `SELECT action, user_id, workspace_id, changes
           FROM audit_logs
          WHERE workspace_id = $1 AND action = 'FACULTY_FEEDBACK_CREATED'`,
        [workspaceId],
      )
      expect(audit.rows).toHaveLength(1)
      expect(audit.rows[0]).toMatchObject({
        action: 'FACULTY_FEEDBACK_CREATED',
        user_id: facultyId,
        workspace_id: workspaceId,
        changes: {
          sessionId,
          feedbackId: body.id,
          rubricVersion: 'faculty-review-v1',
          turnIds: [traineeTurn0],
        },
      })
      const serializedAudit = JSON.stringify(audit.rows[0]?.changes)
      expect(serializedAudit).not.toContain('Live faculty comment')
      expect(serializedAudit).not.toContain(
        'It sounds like the meetings leave you feeling on edge',
      )

      const events = await query<{
        event_type: string
        actor_user_id: string
        metadata: Record<string, unknown>
      }>(
        `SELECT event_type, actor_user_id, metadata
           FROM training_journey_events
          WHERE session_id = $1 AND event_type = 'FACULTY_FEEDBACK_CREATED'`,
        [sessionId],
      )
      expect(events.rows).toHaveLength(1)
      expect(events.rows[0]).toMatchObject({
        event_type: 'FACULTY_FEEDBACK_CREATED',
        actor_user_id: facultyId,
        metadata: { feedbackId: body.id, rubricVersion: 'faculty-review-v1' },
      })

      asUser(traineeSub)
      const traineeResponse = await invokeTraineeFeedback(sessionId)
      const traineeBody = (await traineeResponse.json()) as {
        count: number
        feedback: Array<{
          id: string
          authorRole: string
          citedTurnIds: string[]
          comments: string
        }>
      }
      expect(traineeResponse.status).toBe(200)
      expect(traineeBody.feedback.map((item) => item.id)).toEqual(
        expect.arrayContaining([systemFeedbackId, body.id]),
      )
      expect(
        traineeBody.feedback.find((item) => item.id === body.id),
      ).toMatchObject({
        authorRole: 'faculty',
        citedTurnIds: [traineeTurn0],
        comments: 'Live faculty comment on the reflection.',
      })

      asUser(facultySub)
      const replayResponse = await invokeFacultyFeedback(sessionId, {
        comments: 'Live faculty comment on the reflection.',
        citedTurnIds: [traineeTurn0],
      })
      const replay = (await replayResponse.json()) as {
        id: string
        idempotentReplay: boolean
      }
      expect(replayResponse.status).toBe(200)
      expect(replay.id).toBe(body.id)
      expect(replay.idempotentReplay).toBe(true)

      const invalidResponse = await invokeFacultyFeedback(sessionId, {
        comments: 'Citing an unknown turn.',
        citedTurnIds: [unknownSessionId],
      })
      expect(invalidResponse.status).toBe(400)
      expect(await invalidResponse.json()).toMatchObject({
        code: 'invalid-cited-turn',
      })

      const facultyRows = await query<{ count: string }>(
        `SELECT count(*) AS count FROM training_session_feedback
          WHERE session_id = $1 AND author_role = 'faculty'`,
        [sessionId],
      )
      expect(facultyRows.rows[0]?.count).toBe('1')

      asUser(adminSub)
      const adminResponse = await invokeFacultyFeedback(sessionId, {
        comments: 'Admin review note.',
        citedTurnIds: [],
      })
      expect(adminResponse.status).toBe(201)
      const adminBody = (await adminResponse.json()) as {
        authorUserId: string
      }
      expect(adminBody.authorUserId).toBe(adminId)
    })

    it('denies feedback writes for wrong roles and foreign-workspace faculty', async () => {
      for (const sub of [traineeSub, therapistSub, patientSub, unresolvedSub]) {
        asUser(sub)
        const response = await invokeFacultyFeedback(sessionId, {
          comments: 'Not allowed',
        })
        expect(response.status).toBe(403)
      }

      asUser(foreignFacultySub)
      const foreignResponse = await invokeFacultyFeedback(sessionId, {
        comments: 'Not allowed',
      })
      expect(foreignResponse.status).toBe(404)
    })

    it('admits the assigned faculty coach to the session page read and keeps others at 404', async () => {
      asUser(facultySub)
      const facultyResponse = await invokeSessionRead(sessionId)
      const facultyBody = (await facultyResponse.json()) as {
        sessionId: string
        messages: Array<{ id: string; authorRole: string }>
      }
      expect(facultyResponse.status).toBe(200)
      expect(facultyBody.sessionId).toBe(sessionId)
      expect(facultyBody.messages.map((message) => message.id)).toEqual([
        clientTurn0,
        traineeTurn0,
        clientTurn1,
        traineeTurn1,
      ])

      asUser(traineeSub)
      expect((await invokeSessionRead(sessionId)).status).toBe(200)

      asUser(therapistSub)
      expect((await invokeSessionRead(sessionId)).status).toBe(404)

      asUser(foreignFacultySub)
      expect((await invokeSessionRead(sessionId)).status).toBe(404)
      expect((await invokeSessionRead(foreignAssignedSessionId)).status).toBe(
        404,
      )
    })
  },
)
