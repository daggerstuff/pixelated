/** @vitest-environment node */
/// <reference types="node" />
/**
 * Live-database proof that the retry/attempts routes create a linked attempt
 * chain on migrated PostgreSQL: same trainee/workspace/scenario, parent link,
 * incremented attempt number, copied opening client turn, redacted audit row,
 * journey event, the five-attempt cap, ordered attempts read, and owner-only
 * access.
 *
 * Run against a disposable database with all migrations applied:
 *   TRAINING_RETRY_SQL_TEST=1 DB_NAME=<disposable> \
 *     pnpm vitest run -c config/vitest.config.ts \
 *     apps/web/src/lib/services/training/__tests__/retry-live.test.ts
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

import { GET as GET_ATTEMPTS } from '../../../../pages/api/training/sessions/[sessionId]/attempts'
import { POST } from '../../../../pages/api/training/sessions/[sessionId]/retry'

const sqlTestEnabled = process.env['TRAINING_RETRY_SQL_TEST'] === '1'

const OPENING_CONTENT =
  'I have been dreading our team meetings lately. I have things I want to say, but when the room gets quiet and everyone looks at me, I just freeze.'

type RouteHandler = (value: object) => Promise<Response>

const invokeRetry = (sessionId: string) =>
  (POST as unknown as RouteHandler)({
    request: new Request(
      `http://localhost/api/training/sessions/${sessionId}/retry`,
      { method: 'POST' },
    ),
    params: { sessionId },
  })

const invokeAttempts = (sessionId: string) =>
  (GET_ATTEMPTS as unknown as RouteHandler)({
    request: new Request(
      `http://localhost/api/training/sessions/${sessionId}/attempts`,
    ),
    params: { sessionId },
  })

describe.skipIf(!sqlTestEnabled)(
  'training retry/attempts routes on a migrated PostgreSQL database',
  () => {
    const workspaceId = randomUUID()
    const foreignWorkspaceId = randomUUID()
    const ownerId = randomUUID()
    const otherTraineeId = randomUUID()
    const facultyId = randomUUID()
    const foreignTraineeId = randomUUID()
    const rootSessionId = randomUUID()
    const rootOpeningId = randomUUID()
    const secondRootId = randomUUID()
    const secondRootOpeningId = randomUUID()
    const legacySessionId = randomUUID()

    const ownerSub = 'auth0|live-retry-owner'
    const otherSub = 'auth0|live-retry-other'
    const facultySub = 'auth0|live-retry-faculty'
    const foreignSub = 'auth0|live-retry-foreign'

    const identities = new Map<string, string>([
      [ownerSub, ownerId],
      [otherSub, otherTraineeId],
      [facultySub, facultyId],
      [foreignSub, foreignTraineeId],
    ])

    const asUser = (sub: string | null) => {
      mockGetSession.mockResolvedValue(
        sub ? { user: { id: sub, role: 'trainee' } } : null,
      )
    }

    const seedRootSession = async (
      id: string,
      openingId: string,
      scenarioId: string | null = 'synthetic-meeting-discomfort',
      scenarioVersion: string | null = '2.0.0',
      contextJson = '{"synthetic":true}',
    ) => {
      await query(
        `INSERT INTO sessions
           (id, therapist_id, workspace_id, session_type, context, state,
            scenario_id, scenario_version, attempt_number)
         VALUES ($1, $2, $3, 'training', $6::jsonb,
                 'active', $4, $5, 1)`,
        [id, ownerId, workspaceId, scenarioId, scenarioVersion, contextJson],
      )
      if (scenarioId) {
        await query(
          `INSERT INTO training_session_messages
             (id, session_id, therapist_id, content, author_role,
              scenario_turn_index, reply_rule_id, created_at)
           VALUES ($1, $2, $3, $4, 'client', 0, NULL, '2026-12-29T10:00:00Z')`,
          [openingId, id, ownerId, OPENING_CONTENT],
        )
      }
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
           ($1, 'Retry live workspace', $2),
           ($3, 'Retry foreign workspace', $4)`,
        [
          workspaceId,
          `retry-live-${workspaceId}`,
          foreignWorkspaceId,
          `retry-foreign-${foreignWorkspaceId}`,
        ],
      )
      await query(
        `INSERT INTO users
           (id, email, password_hash, role, is_active, workspace_id, email_verified, name)
         VALUES
           ($1, $2, 'not-used', 'trainee', true, $3, true, 'Live Owner'),
           ($4, $5, 'not-used', 'trainee', true, $3, true, 'Live Other'),
           ($6, $7, 'not-used', 'faculty', true, $3, true, 'Live Faculty'),
           ($8, $9, 'not-used', 'trainee', true, $10, true, 'Live Foreign')`,
        [
          ownerId,
          `owner-${ownerId}@example.invalid`,
          workspaceId,
          otherTraineeId,
          `other-${otherTraineeId}@example.invalid`,
          facultyId,
          `faculty-${facultyId}@example.invalid`,
          foreignTraineeId,
          `foreign-${foreignTraineeId}@example.invalid`,
          foreignWorkspaceId,
        ],
      )
      await seedRootSession(
        rootSessionId,
        rootOpeningId,
        'synthetic-meeting-discomfort',
        '2.0.0',
        '{"practice":true}',
      )
      await seedRootSession(secondRootId, secondRootOpeningId)
      await seedRootSession(legacySessionId, randomUUID(), null, null)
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

    it('creates linked attempts with copied openings, audit/events, cap at 5, and ordered attempts', async () => {
      const attemptIds: string[] = [rootSessionId]

      for (let expected = 2; expected <= 5; expected += 1) {
        const parentId = attemptIds[attemptIds.length - 1] ?? rootSessionId
        const response = await invokeRetry(parentId)
        const body = (await response.json()) as {
          sessionId: string
          parentSessionId: string
          rootSessionId: string
          attemptNumber: number
          scenarioId: string
          scenarioVersion: string
          openingMessage: {
            id: string
            content: string
            authorRole: string
            scenarioTurnIndex: number
          } | null
        }

        expect(response.status).toBe(201)
        expect(response.headers.get('Cache-Control')).toBe('no-store')
        expect(body.parentSessionId).toBe(parentId)
        expect(body.rootSessionId).toBe(rootSessionId)
        expect(body.attemptNumber).toBe(expected)
        expect(body.scenarioId).toBe('synthetic-meeting-discomfort')
        expect(body.scenarioVersion).toBe('2.0.0')
        expect(body.openingMessage).toMatchObject({
          content: OPENING_CONTENT,
          authorRole: 'client',
          scenarioTurnIndex: 0,
        })
        attemptIds.push(body.sessionId)
      }

      const stored = await query<{
        id: string
        therapist_id: string
        workspace_id: string
        scenario_id: string
        scenario_version: string
        attempt_number: number
        parent_session_id: string
        practice: boolean
        synthetic: boolean
      }>(
        `SELECT id, therapist_id, workspace_id, scenario_id, scenario_version,
                attempt_number, parent_session_id,
                (context->>'practice')::boolean AS practice,
                (context->>'synthetic')::boolean AS synthetic
           FROM sessions
          WHERE id = $1`,
        [attemptIds[4]],
      )
      expect(stored.rows).toHaveLength(1)
      expect(stored.rows[0]).toMatchObject({
        therapist_id: ownerId,
        workspace_id: workspaceId,
        scenario_id: 'synthetic-meeting-discomfort',
        scenario_version: '2.0.0',
        attempt_number: 5,
        parent_session_id: attemptIds[3],
        practice: true,
        synthetic: true,
      })

      const copiedOpenings = await query<{
        session_id: string
        content: string
        author_role: string
        scenario_turn_index: number
      }>(
        `SELECT session_id, content, author_role, scenario_turn_index
           FROM training_session_messages
          WHERE session_id = ANY($1::uuid[])
            AND author_role = 'client'
          ORDER BY session_id`,
        [attemptIds.slice(1)],
      )
      expect(copiedOpenings.rows).toHaveLength(4)
      for (const row of copiedOpenings.rows) {
        expect(row.content).toBe(OPENING_CONTENT)
        expect(row.scenario_turn_index).toBe(0)
      }

      const audit = await query<{
        action: string
        user_id: string
        workspace_id: string
        resource_id: string
        changes: Record<string, unknown>
      }>(
        `SELECT action, user_id, workspace_id, resource_id, changes
           FROM audit_logs
          WHERE workspace_id = $1 AND action = 'TRAINING_RETRY_CREATED'
          ORDER BY created_at ASC`,
        [workspaceId],
      )
      expect(audit.rows).toHaveLength(4)
      const firstAudit = audit.rows[0]
      expect(firstAudit).toMatchObject({
        action: 'TRAINING_RETRY_CREATED',
        user_id: ownerId,
        workspace_id: workspaceId,
        resource_id: attemptIds[1],
        changes: {
          sessionId: attemptIds[1],
          parentSessionId: rootSessionId,
          attemptNumber: 2,
          scenarioId: 'synthetic-meeting-discomfort',
        },
      })
      expect(JSON.stringify(audit.rows[0]?.changes)).not.toContain(
        'dreading our team meetings',
      )

      const events = await query<{
        session_id: string
        workspace_id: string
        event_type: string
        actor_user_id: string
        metadata: Record<string, unknown>
      }>(
        `SELECT session_id, workspace_id, event_type, actor_user_id, metadata
           FROM training_journey_events
          WHERE workspace_id = $1 AND event_type = 'TRAINING_RETRY_CREATED'
          ORDER BY created_at ASC`,
        [workspaceId],
      )
      expect(events.rows).toHaveLength(4)
      expect(events.rows[0]).toMatchObject({
        session_id: attemptIds[1],
        workspace_id: workspaceId,
        event_type: 'TRAINING_RETRY_CREATED',
        actor_user_id: ownerId,
        metadata: {
          sessionId: attemptIds[1],
          parentSessionId: rootSessionId,
          rootSessionId,
          scenarioId: 'synthetic-meeting-discomfort',
          scenarioVersion: '2.0.0',
          attemptNumber: 2,
        },
      })

      const sessionsBeforeCap = await query<{ count: string }>(
        `SELECT count(*) AS count
           FROM sessions
          WHERE workspace_id = $1 AND therapist_id = $2`,
        [workspaceId, ownerId],
      )
      const capped = await invokeRetry(attemptIds[4] ?? rootSessionId)
      expect(capped.status).toBe(409)
      expect(await capped.json()).toEqual({
        error: 'Training session attempt limit reached',
        code: 'attempt-limit-reached',
        maxAttempts: 5,
      })

      const chainCount = await query<{ count: string }>(
        `SELECT count(*) AS count
           FROM sessions
          WHERE id = ANY($1::uuid[])`,
        [attemptIds],
      )
      expect(chainCount.rows[0]?.count).toBe('5')
      const sessionsAfterCap = await query<{ count: string }>(
        `SELECT count(*) AS count
           FROM sessions
          WHERE workspace_id = $1 AND therapist_id = $2`,
        [workspaceId, ownerId],
      )
      expect(sessionsAfterCap.rows[0]?.count).toBe(
        sessionsBeforeCap.rows[0]?.count,
      )

      const attemptsResponse = await invokeAttempts(
        attemptIds[2] ?? rootSessionId,
      )
      const attemptsBody = (await attemptsResponse.json()) as {
        sessionId: string
        rootSessionId: string
        attemptCount: number
        latestAttemptNumber: number
        attempts: Array<{
          sessionId: string
          attemptNumber: number
          parentSessionId: string | null
          isCurrent: boolean
          isLatestAttempt: boolean
        }>
      }
      expect(attemptsResponse.status).toBe(200)
      expect(attemptsBody.rootSessionId).toBe(rootSessionId)
      expect(attemptsBody.attemptCount).toBe(5)
      expect(attemptsBody.latestAttemptNumber).toBe(5)
      expect(
        attemptsBody.attempts.map((attempt) => [
          attempt.sessionId,
          attempt.attemptNumber,
          attempt.parentSessionId,
        ]),
      ).toEqual([
        [attemptIds[0], 1, null],
        [attemptIds[1], 2, attemptIds[0]],
        [attemptIds[2], 3, attemptIds[1]],
        [attemptIds[3], 4, attemptIds[2]],
        [attemptIds[4], 5, attemptIds[3]],
      ])
      expect(attemptsBody.attempts.map((attempt) => attempt.isCurrent)).toEqual(
        [false, false, true, false, false],
      )
      expect(
        attemptsBody.attempts.map((attempt) => attempt.isLatestAttempt),
      ).toEqual([false, false, false, false, true])
    })

    it('rejects non-latest retry, unknown/legacy sessions, and unauthorized callers', async () => {
      const second = await invokeRetry(secondRootId)
      expect(second.status).toBe(201)

      const branch = await invokeRetry(secondRootId)
      expect(branch.status).toBe(409)
      expect(await branch.json()).toEqual({
        error: 'Only the latest attempt can be retried',
        code: 'attempt-not-latest',
        latestAttemptNumber: 2,
      })

      const legacy = await invokeRetry(legacySessionId)
      expect(legacy.status).toBe(404)
      expect(await legacy.json()).toEqual({
        error: 'Scenario not found',
        code: 'scenario-not-found',
      })

      const unknown = randomUUID()
      expect((await invokeRetry(unknown)).status).toBe(404)
      expect((await invokeAttempts(unknown)).status).toBe(404)

      asUser(otherSub)
      expect((await invokeRetry(secondRootId)).status).toBe(404)
      expect((await invokeAttempts(secondRootId)).status).toBe(404)

      asUser(foreignSub)
      expect((await invokeRetry(secondRootId)).status).toBe(404)
      expect((await invokeAttempts(secondRootId)).status).toBe(404)

      asUser(facultySub)
      expect((await invokeRetry(secondRootId)).status).toBe(403)
      expect((await invokeAttempts(secondRootId)).status).toBe(403)

      asUser(null)
      expect((await invokeRetry(secondRootId)).status).toBe(401)
      expect((await invokeAttempts(secondRootId)).status).toBe(401)
    })
  },
)
