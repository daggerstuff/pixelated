/** @vitest-environment node */
/// <reference types="node" />
/**
 * Live-database proof for the analytics query layer on migrated PostgreSQL
 * (migrations 001-035 applied):
 *
 * - dashboard GET/POST return workspace-scoped cohort and bias aggregates
 *   matching independent SQL aggregates over the cohort views;
 * - component charts, journey charts, and engagement analytics return real
 *   series from cohort rows, journey events, sessions, and audio emotions;
 * - an empty workspace returns zero series and a second workspace's rows do
 *   not leak across the workspace boundary;
 * - unauthenticated and invalid-parameter requests fail before querying.
 *
 * Run against a disposable database:
 *   ANALYTICS_LIVE_SQL_TEST=1 DB_NAME=<disposable> \
 *     pnpm vitest run -c config/vitest.config.ts \
 *     apps/web/src/pages/api/analytics/__tests__/analytics-live.test.ts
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
import * as dashboardRoute from '@/pages/api/analytics/dashboard'
import * as auth0ChartsRoute from '@/pages/api/auth/auth0-analytics-charts'
import * as auth0EngagementRoute from '@/pages/api/auth/auth0-engagement-analytics'
import * as chartsRoute from '@/pages/api/components/analytics/charts'

const liveSqlEnabled = process.env['ANALYTICS_LIVE_SQL_TEST'] === '1'

type Handler = (context: unknown) => Promise<Response> | Response

const invoke = async (
  module: Record<string, unknown>,
  method: string,
  urlPath: string,
  body?: string,
): Promise<Response> => {
  const handler = module[method] as Handler
  const init: RequestInit = { method }
  if (body !== undefined) {
    init.body = body
    init.headers = { 'Content-Type': 'application/json' }
  }
  return handler({
    request: new Request(`http://localhost${urlPath}`, init),
  })
}

const utcDay = (offsetDays: number): string => {
  const now = new Date()
  const endUtc = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
  )
  return new Date(endUtc + offsetDays * 86_400_000).toISOString().slice(0, 10)
}

const atUtc = (day: string, time: string): string => `${day}T${time}:00.000Z`

describe.skipIf(!liveSqlEnabled)(
  'analytics routes against migrated PostgreSQL',
  () => {
    const workspaceA = randomUUID()
    const workspaceB = randomUUID()
    const workspaceC = randomUUID()
    const userA = randomUUID()
    const userB = randomUUID()
    const userC = randomUUID()
    const subA = 'auth0|analytics-live-a'
    const subB = 'auth0|analytics-live-b'
    const subC = 'auth0|analytics-live-c'
    const identities = new Map<string, string>([
      [subA, userA],
      [subB, userB],
      [subC, userC],
    ])

    const day2 = utcDay(-2)
    const day1 = utcDay(-1)
    const day0 = utcDay(0)
    const days = [day2, day1, day0]

    const session1 = randomUUID()
    const session2 = randomUUID()
    const session3 = randomUUID()
    const session4 = randomUUID()
    const session5 = randomUUID()
    const sessionC = randomUUID()
    const recording1 = randomUUID()
    const recording2 = randomUUID()
    const recording3 = randomUUID()
    const recordingC = randomUUID()

    const asUser = (sub: string | null) => {
      mockGetSession.mockResolvedValue(
        sub
          ? {
              user: {
                id: sub,
                email: `${sub.replace('auth0|', '')}@example.invalid`,
                role: 'therapist',
              },
            }
          : null,
      )
    }

    beforeAll(async () => {
      // The disposable test database may be owned by the local migration user;
      // production connections still enforce the non-owner app role.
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
        allowOwnerRole: true,
      })

      await query(
        `INSERT INTO workspaces (id, name, slug) VALUES
           ($1, 'Analytics live A', $2),
           ($3, 'Analytics live empty', $4),
           ($5, 'Analytics live C', $6)`,
        [
          workspaceA,
          `analytics-live-a-${workspaceA}`,
          workspaceB,
          `analytics-live-empty-${workspaceB}`,
          workspaceC,
          `analytics-live-c-${workspaceC}`,
        ],
      )
      await query(
        `INSERT INTO users
           (id, email, password_hash, role, is_active, workspace_id, email_verified, name)
         VALUES
           ($1, $2, 'not-used', 'therapist', true, $3, true, 'Analytics A'),
           ($4, $5, 'not-used', 'therapist', true, $6, true, 'Analytics B'),
           ($7, $8, 'not-used', 'therapist', true, $9, true, 'Analytics C')`,
        [
          userA,
          `analytics-a-${userA}@example.invalid`,
          workspaceA,
          userB,
          `analytics-b-${userB}@example.invalid`,
          workspaceB,
          userC,
          `analytics-c-${userC}@example.invalid`,
          workspaceC,
        ],
      )
      await query(
        `INSERT INTO sessions
           (id, therapist_id, workspace_id, session_type, context, state,
            attempt_number, parent_session_id, started_at, ended_at, created_at)
         VALUES
           ($1, $2, $3, 'training', '{"practice": true}'::jsonb, 'completed', 1, NULL,
            $4, $5, $4),
           ($6, $2, $3, 'training', '{"practice": true}'::jsonb, 'completed', 1, NULL,
            $7, $8, $7),
           ($9, $2, $3, 'training', '{"practice": true}'::jsonb, 'active', 2, $1,
            $10, $11, $10),
           ($12, $2, $3, 'individual', '{}'::jsonb, 'completed', 1, NULL,
            $7, $13, $7),
           ($14, $2, $3, 'training', '{}'::jsonb, 'completed', 1, NULL,
            $10, $15, $10),
           ($16, $17, $18, 'training', '{"practice": true}'::jsonb, 'completed', 1, NULL,
            $19, $20, $19)`,
        [
          session1,
          userA,
          workspaceA,
          atUtc(day2, '10:00'),
          atUtc(day2, '10:30'),
          session2,
          atUtc(day1, '11:00'),
          atUtc(day1, '11:45'),
          session3,
          atUtc(day0, '12:00'),
          atUtc(day0, '12:20'),
          session4,
          atUtc(day1, '15:30'),
          session5,
          atUtc(day0, '16:15'),
          sessionC,
          userC,
          workspaceC,
          atUtc(day1, '08:00'),
          atUtc(day1, '08:15'),
        ],
      )
      await query(
        `INSERT INTO training_session_messages
           (session_id, therapist_id, content, author_role, created_at)
         VALUES
           ($1, $2, 'trainee turn 1', 'trainee', $3),
           ($1, $2, 'trainee turn 2', 'trainee', $4),
           ($1, $2, 'client reply 1', 'client', $5),
           ($6, $2, 'trainee turn 3', 'trainee', $7),
           ($6, $2, 'client reply 2', 'client', $8),
           ($9, $2, 'trainee retry turn', 'trainee', $10),
           ($11, $12, 'workspace c trainee turn', 'trainee', $13)`,
        [
          session1,
          userA,
          atUtc(day2, '10:01'),
          atUtc(day2, '10:02'),
          atUtc(day2, '10:03'),
          session2,
          atUtc(day1, '11:01'),
          atUtc(day1, '11:02'),
          session3,
          atUtc(day0, '12:01'),
          sessionC,
          userC,
          atUtc(day1, '08:01'),
        ],
      )
      await query(
        `INSERT INTO training_session_feedback
           (id, session_id, author_role, author_user_id, transcript_revision_hash,
            rubric_version, dimensions, cited_turn_ids, comments, created_at)
         VALUES
           ($1, $2, 'system', NULL, repeat('a', 64), 'v1', '{}'::jsonb, '{}'::uuid[], 'system 1', $3),
           ($4, $5, 'system', NULL, repeat('b', 64), 'v1', '{}'::jsonb, '{}'::uuid[], 'system 2', $6),
           ($7, $5, 'faculty', $8, repeat('c', 64), 'v1', '{}'::jsonb, '{}'::uuid[], 'faculty', $9),
           ($10, $11, 'system', NULL, repeat('d', 64), 'v1', '{}'::jsonb, '{}'::uuid[], 'workspace c', $12)`,
        [
          randomUUID(),
          session1,
          atUtc(day2, '10:05'),
          randomUUID(),
          session2,
          atUtc(day1, '11:05'),
          randomUUID(),
          userA,
          atUtc(day1, '11:10'),
          randomUUID(),
          sessionC,
          atUtc(day1, '08:05'),
        ],
      )
      await query(
        `INSERT INTO training_journey_events
           (id, session_id, workspace_id, event_type, actor_user_id, metadata, created_at)
         VALUES
           ($1, $2, $3, 'TRAINING_SESSION_CREATED', $4, '{}'::jsonb, $5),
           ($6, $2, $3, 'trainee_message_sent', $4, '{}'::jsonb, $7),
           ($8, $2, $3, 'TRAINEE_MESSAGE_SENT', $4, '{}'::jsonb, $9),
           ($10, $2, $3, 'client_reply_sent', $4, '{}'::jsonb, $11),
           ($12, $2, $3, 'TRAINING_FEEDBACK_GENERATED', $4, '{}'::jsonb, $13),
           ($14, $15, $3, 'TRAINING_SESSION_CREATED', $4, '{}'::jsonb, $16),
           ($17, $15, $3, 'trainee_message_sent', $4, '{}'::jsonb, $18),
           ($19, $15, $3, 'client_reply_sent', $4, '{}'::jsonb, $20),
           ($21, $15, $3, 'TRAINING_FEEDBACK_GENERATED', $4, '{}'::jsonb, $22),
           ($23, $15, $3, 'FACULTY_FEEDBACK_CREATED', $4, '{}'::jsonb, $24),
           ($25, $26, $3, 'TRAINING_SESSION_CREATED', $4, '{}'::jsonb, $27),
           ($28, $26, $3, 'TRAINING_RETRY_CREATED', $4, '{}'::jsonb, $29),
           ($30, $26, $3, 'trainee_message_sent', $4, '{}'::jsonb, $31),
           ($32, $33, $3, 'TRAINING_SESSION_CREATED', $4, '{}'::jsonb, $34),
           ($35, $36, $37, 'TRAINING_SESSION_CREATED', $38, '{}'::jsonb, $39),
           ($40, $36, $37, 'trainee_message_sent', $38, '{}'::jsonb, $41),
           ($42, $36, $37, 'TRAINING_FEEDBACK_GENERATED', $38, '{}'::jsonb, $43)`,
        [
          randomUUID(),
          session1,
          workspaceA,
          userA,
          atUtc(day2, '10:00'),
          randomUUID(),
          atUtc(day2, '10:01'),
          randomUUID(),
          atUtc(day2, '10:02'),
          randomUUID(),
          atUtc(day2, '10:03'),
          randomUUID(),
          atUtc(day2, '10:05'),
          randomUUID(),
          session2,
          atUtc(day1, '11:00'),
          randomUUID(),
          atUtc(day1, '11:01'),
          randomUUID(),
          atUtc(day1, '11:02'),
          randomUUID(),
          atUtc(day1, '11:05'),
          randomUUID(),
          atUtc(day1, '11:10'),
          randomUUID(),
          session3,
          atUtc(day0, '12:00'),
          randomUUID(),
          atUtc(day0, '12:00'),
          randomUUID(),
          atUtc(day0, '12:01'),
          randomUUID(),
          session4,
          atUtc(day1, '15:00'),
          randomUUID(),
          sessionC,
          workspaceC,
          userC,
          atUtc(day1, '08:00'),
          randomUUID(),
          atUtc(day1, '08:01'),
          randomUUID(),
          atUtc(day1, '08:05'),
        ],
      )
      await query(
        `INSERT INTO bias_analyses
           (id, session_id, therapist_id, overall_bias_score, alert_level, created_at)
         VALUES
           ($1, $2, $3, 0.1200, 'low', $4),
           ($5, $6, $3, 0.4500, 'medium', $7),
           ($8, $9, $3, 0.7200, 'high', $10),
           ($11, $2, $3, 0.9100, 'critical', $12),
           ($13, $14, $15, 0.2000, 'low', $16)`,
        [
          randomUUID(),
          session1,
          userA,
          atUtc(day2, '10:06'),
          randomUUID(),
          session2,
          atUtc(day1, '11:06'),
          randomUUID(),
          session3,
          atUtc(day0, '12:06'),
          randomUUID(),
          atUtc(day0, '12:07'),
          randomUUID(),
          sessionC,
          userC,
          atUtc(day1, '08:06'),
        ],
      )
      await query(
        `INSERT INTO audio_recordings (id, session_id, user_id, created_at) VALUES
           ($1, $2, $3, $4),
           ($5, $6, $3, $7),
           ($8, NULL, $3, $9),
           ($10, $11, $12, $13)`,
        [
          recording1,
          session1,
          userA,
          atUtc(day2, '10:15'),
          recording2,
          session2,
          atUtc(day1, '11:15'),
          recording3,
          atUtc(day1, '12:15'),
          recordingC,
          sessionC,
          userC,
          atUtc(day1, '08:10'),
        ],
      )
      await query(
        `INSERT INTO audio_emotions
           (id, audio_recording_id, valence, arousal, primary_emotion, created_at)
         VALUES
           ($1, $2, 0.800, 0.600, 'joy', $3),
           ($4, $2, 0.600, 0.400, 'joy', $5),
           ($6, $7, 0.200, 0.300, 'sadness', $8),
           ($9, $7, 0.700, 0.500, 'joy', $10),
           ($11, $12, -0.400, 0.900, 'anger', $13),
           ($14, $15, 0.100, 0.800, 'fear', $16)`,
        [
          randomUUID(),
          recording1,
          atUtc(day2, '10:16'),
          randomUUID(),
          atUtc(day2, '10:17'),
          randomUUID(),
          recording2,
          atUtc(day1, '11:16'),
          randomUUID(),
          atUtc(day1, '11:17'),
          randomUUID(),
          recording3,
          atUtc(day1, '12:16'),
          randomUUID(),
          recordingC,
          atUtc(day1, '08:11'),
        ],
      )
    })

    beforeEach(() => {
      vi.clearAllMocks()
      mockResolveInternalUserId.mockImplementation(
        async (principal: { id?: string | null } | null) =>
          identities.get(principal?.id ?? '') ?? null,
      )
      asUser(subA)
    })

    afterAll(async () => {
      await query(
        `DELETE FROM audio_emotions
          WHERE audio_recording_id IN (
            SELECT id FROM audio_recordings
             WHERE user_id = ANY($1::uuid[])
                OR session_id = ANY($2::uuid[])
          )`,
        [
          [userA, userB, userC],
          [session1, session2, session3, session4, session5, sessionC],
        ],
      ).catch(() => undefined)
      await query(
        `DELETE FROM audio_recordings
          WHERE user_id = ANY($1::uuid[]) OR session_id = ANY($2::uuid[])`,
        [
          [userA, userB, userC],
          [session1, session2, session3, session4, session5, sessionC],
        ],
      ).catch(() => undefined)
      await query(
        `DELETE FROM bias_analyses WHERE therapist_id = ANY($1::uuid[])`,
        [[userA, userB, userC]],
      ).catch(() => undefined)
      await query(
        `DELETE FROM audit_logs WHERE workspace_id = ANY($1::uuid[])`,
        [[workspaceA, workspaceB, workspaceC]],
      ).catch(() => undefined)
      await query(`DELETE FROM sessions WHERE workspace_id = ANY($1::uuid[])`, [
        [workspaceA, workspaceB, workspaceC],
      ]).catch(() => undefined)
      await query(`DELETE FROM users WHERE workspace_id = ANY($1::uuid[])`, [
        [workspaceA, workspaceB, workspaceC],
      ]).catch(() => undefined)
      await query(`DELETE FROM workspaces WHERE id = ANY($1::uuid[])`, [
        [workspaceA, workspaceB, workspaceC],
      ]).catch(() => undefined)
      await closeDatabase()
    })

    it('serves workspace-scoped dashboard aggregates matching the cohort views and bias rows', async () => {
      const cohort = await query<Record<string, number>>(
        `SELECT SUM(session_count)::int AS sessions,
                SUM(completed_session_count)::int AS completed,
                SUM(retry_count)::int AS retries,
                SUM(message_count)::int AS messages,
                SUM(trainee_message_count)::int AS trainee_messages,
                SUM(client_message_count)::int AS client_messages,
                SUM(feedback_count)::int AS feedback,
                SUM(system_feedback_count)::int AS system_feedback,
                SUM(faculty_feedback_count)::int AS faculty_feedback
           FROM training_cohort_daily
          WHERE workspace_id = $1
            AND cohort_day BETWEEN $2::date AND $3::date`,
        [workspaceA, utcDay(-6), day0],
      )
      expect(cohort.rows[0]).toEqual({
        sessions: 3,
        completed: 2,
        retries: 1,
        messages: 6,
        trainee_messages: 4,
        client_messages: 2,
        feedback: 3,
        system_feedback: 2,
        faculty_feedback: 1,
      })

      const response = await invoke(
        dashboardRoute,
        'GET',
        '/api/analytics/dashboard',
      )
      expect(response.status).toBe(200)
      expect(response.headers.get('cache-control')).toBe('private, no-store')
      const data = (await response.json()) as {
        workspaceId: string
        range: { startDate: string; endDate: string }
        cohort: Record<string, unknown> & { daily: unknown[] }
        series: {
          labels: string[]
          sessions: number[]
          completedSessions: number[]
          retries: number[]
          messages: number[]
        }
        bias: {
          totalAnalyses: number
          avgBiasScore: number
          maxBiasScore: number
          activeAlerts: number
          alertLevels: Record<string, number>
        }
        summary: { totalSessions: number; completionRate: number }
      }
      expect(data.workspaceId).toBe(workspaceA)
      expect(data.range).toEqual({ startDate: utcDay(-6), endDate: day0 })
      expect(data.cohort).toMatchObject({
        sessionCount: 3,
        completedSessionCount: 2,
        retryCount: 1,
        messageCount: 6,
        traineeMessageCount: 4,
        clientMessageCount: 2,
        feedbackCount: 3,
        systemFeedbackCount: 2,
        facultyFeedbackCount: 1,
      })
      expect(data.series.labels).toEqual(days)
      expect(data.series.sessions).toEqual([1, 1, 1])
      expect(data.series.completedSessions).toEqual([1, 1, 0])
      expect(data.series.retries).toEqual([0, 0, 1])
      expect(data.series.messages).toEqual([3, 2, 1])
      expect(data.bias).toMatchObject({
        totalAnalyses: 4,
        avgBiasScore: 0.55,
        maxBiasScore: 0.91,
        activeAlerts: 2,
        alertLevels: { low: 1, medium: 1, high: 1, critical: 1 },
      })
      expect(data.summary).toMatchObject({
        totalSessions: 3,
        completionRate: 66.7,
      })

      const postResponse = await invoke(
        dashboardRoute,
        'POST',
        '/api/analytics/dashboard',
        JSON.stringify({
          timeRange: '7d',
          userSegment: 'all',
          skillCategory: 'all',
        }),
      )
      expect(postResponse.status).toBe(200)
      const posted = (await postResponse.json()) as {
        summary: { totalSessions: number }
      }
      expect(posted.summary.totalSessions).toBe(3)

      asUser(subB)
      const emptyResponse = await invoke(
        dashboardRoute,
        'GET',
        '/api/analytics/dashboard',
      )
      expect(emptyResponse.status).toBe(200)
      const empty = (await emptyResponse.json()) as {
        workspaceId: string
        cohort: { sessionCount: number; daily: unknown[] }
        series: { labels: string[]; sessions: number[] }
        bias: { totalAnalyses: number }
        summary: { totalSessions: number }
      }
      expect(empty.workspaceId).toBe(workspaceB)
      expect(empty.cohort).toMatchObject({ sessionCount: 0, daily: [] })
      expect(empty.series).toMatchObject({ labels: [], sessions: [] })
      expect(empty.bias.totalAnalyses).toBe(0)
      expect(empty.summary.totalSessions).toBe(0)

      asUser(subC)
      const otherResponse = await invoke(
        dashboardRoute,
        'GET',
        '/api/analytics/dashboard',
      )
      expect(otherResponse.status).toBe(200)
      const other = (await otherResponse.json()) as {
        workspaceId: string
        cohort: { sessionCount: number; messageCount: number }
        bias: { totalAnalyses: number }
      }
      expect(other.workspaceId).toBe(workspaceC)
      expect(other.cohort).toMatchObject({ sessionCount: 1, messageCount: 1 })
      expect(other.bias.totalAnalyses).toBe(1)
    })

    it('serves real component chart data by category with empty and isolation states', async () => {
      for (const category of ['progress', 'sessions', 'outcomes', 'emotions']) {
        const response = await invoke(
          chartsRoute,
          'GET',
          `/api/components/analytics/charts?category=${category}&type=line&timeRange=30`,
        )
        expect(response.status).toBe(200)
        expect(response.headers.get('cache-control')).toBe('private, no-store')
        const body = (await response.json()) as {
          data: { labels: string[]; datasets: Array<{ data: unknown[] }> }
          metadata: {
            workspaceId: string
            totalDataPoints: number
            source: string
          }
        }
        expect(body.metadata.workspaceId).toBe(workspaceA)
        expect(body.metadata.totalDataPoints).toBeGreaterThan(0)
        expect(body.data.labels.length).toBeGreaterThan(0)
        expect(
          body.data.datasets.every(
            (dataset) => dataset.data.length === body.data.labels.length,
          ),
        ).toBe(true)
      }

      asUser(subB)
      const emptyResponse = await invoke(
        chartsRoute,
        'GET',
        '/api/components/analytics/charts?category=sessions&type=line&timeRange=30',
      )
      expect(emptyResponse.status).toBe(200)
      const empty = (await emptyResponse.json()) as {
        data: { labels: string[]; datasets: Array<{ data: unknown[] }> }
        metadata: { totalDataPoints: number }
      }
      expect(empty.data.labels).toEqual([])
      expect(empty.metadata.totalDataPoints).toBe(0)
      expect(
        empty.data.datasets.every((dataset) => dataset.data.length === 0),
      ).toBe(true)

      asUser(subC)
      const otherResponse = await invoke(
        chartsRoute,
        'GET',
        '/api/components/analytics/charts?category=sessions&type=line&timeRange=30',
      )
      expect(otherResponse.status).toBe(200)
      const other = (await otherResponse.json()) as {
        data: { labels: string[]; datasets: Array<{ data: number[] }> }
      }
      expect(other.data.labels).toEqual([day1])
      expect(other.data.datasets[0]?.data).toEqual([1])
    })

    it('serves real journey charts and engagement analytics with workspace isolation', async () => {
      const journeyResponse = await invoke(
        auth0ChartsRoute,
        'GET',
        '/api/auth/auth0-analytics-charts?category=sessions&type=line&timeRange=30',
      )
      expect(journeyResponse.status).toBe(200)
      expect(journeyResponse.headers.get('cache-control')).toBe(
        'private, no-store',
      )
      const journey = (await journeyResponse.json()) as {
        data: {
          labels: string[]
          datasets: Array<{ label: string; data: number[] }>
        }
        metadata: { workspaceId: string; source: string }
      }
      expect(journey.metadata).toMatchObject({
        workspaceId: workspaceA,
        source: 'training_cohort_daily+training_journey_events',
      })
      expect(journey.data.labels).toEqual(days)
      expect(
        journey.data.datasets.find(
          (dataset) => dataset.label === 'Journey Events',
        )?.data,
      ).toEqual([5, 5, 3])

      const engagementResponse = await invoke(
        auth0EngagementRoute,
        'GET',
        '/api/auth/auth0-engagement-analytics?timeRange=7',
      )
      expect(engagementResponse.status).toBe(200)
      expect(engagementResponse.headers.get('cache-control')).toBe(
        'private, no-store',
      )
      const engagement = (await engagementResponse.json()) as {
        workspaceId: string
        totalSessions: number
        completedSessions: number
        engagementRate: number
        avgSessionDuration: number
        activeUsers: number
        sessionTrends: {
          labels: string[]
          series: Array<{ name: string; data: number[] }>
        }
        sessionDurationTrend: { series: Array<{ data: number[] }> }
        interactionBreakdown: Array<{ label: string; value: number }>
        recentActivity: Array<{
          sessionId: string
          action: string
          completed: boolean
        }>
        source: string
      }
      expect(engagement.workspaceId).toBe(workspaceA)
      expect(engagement).toMatchObject({
        totalSessions: 3,
        completedSessions: 2,
        engagementRate: 66.7,
        avgSessionDuration: 31.67,
        activeUsers: 1,
        source: 'sessions+training_journey_events',
      })
      expect(engagement.sessionTrends.labels).toEqual(days)
      expect(engagement.sessionTrends.series).toEqual([
        { name: 'Sessions', data: [1, 1, 1] },
        { name: 'Completed Sessions', data: [1, 1, 0] },
      ])
      expect(engagement.sessionDurationTrend.series[0]?.data).toEqual([
        30, 45, 20,
      ])
      expect(engagement.interactionBreakdown).toEqual([
        { label: 'Sessions', value: 3 },
        { label: 'Retries', value: 1 },
        { label: 'Trainee Messages', value: 4 },
        { label: 'Client Replies', value: 2 },
        { label: 'Feedback', value: 3 },
      ])
      expect(engagement.recentActivity.map((entry) => entry.sessionId)).toEqual(
        [session3, session2, session1],
      )

      asUser(subB)
      const emptyResponse = await invoke(
        auth0EngagementRoute,
        'GET',
        '/api/auth/auth0-engagement-analytics?timeRange=7',
      )
      expect(emptyResponse.status).toBe(200)
      const empty = (await emptyResponse.json()) as {
        totalSessions: number
        sessionTrends: { labels: string[] }
        interactionBreakdown: unknown[]
        recentActivity: unknown[]
      }
      expect(empty.totalSessions).toBe(0)
      expect(empty.sessionTrends.labels).toEqual([])
      expect(empty.interactionBreakdown).toEqual([])
      expect(empty.recentActivity).toEqual([])

      asUser(subC)
      const otherResponse = await invoke(
        auth0EngagementRoute,
        'GET',
        '/api/auth/auth0-engagement-analytics?timeRange=7',
      )
      expect(otherResponse.status).toBe(200)
      const other = (await otherResponse.json()) as {
        totalSessions: number
        completedSessions: number
        avgSessionDuration: number
        recentActivity: Array<{ sessionId: string }>
      }
      expect(other).toMatchObject({
        totalSessions: 1,
        completedSessions: 1,
        avgSessionDuration: 15,
      })
      expect(other.recentActivity.map((entry) => entry.sessionId)).toEqual([
        sessionC,
      ])
    })

    it('rejects unauthenticated and invalid-parameter requests before querying', async () => {
      const invalidDashboard = await invoke(
        dashboardRoute,
        'GET',
        '/api/analytics/dashboard?timeRange=2d',
      )
      expect(invalidDashboard.status).toBe(400)
      expect(invalidDashboard.headers.get('cache-control')).toBe(
        'private, no-store',
      )

      const invalidPost = await invoke(
        dashboardRoute,
        'POST',
        '/api/analytics/dashboard',
        '{not json',
      )
      expect(invalidPost.status).toBe(400)

      const invalidChart = await invoke(
        chartsRoute,
        'GET',
        '/api/components/analytics/charts?category=nope',
      )
      expect(invalidChart.status).toBe(400)

      const invalidJourney = await invoke(
        auth0ChartsRoute,
        'GET',
        '/api/auth/auth0-analytics-charts?timeRange=0',
      )
      expect(invalidJourney.status).toBe(400)

      const invalidEngagement = await invoke(
        auth0EngagementRoute,
        'GET',
        '/api/auth/auth0-engagement-analytics?timeRange=366',
      )
      expect(invalidEngagement.status).toBe(400)

      asUser(null)
      for (const [module, path] of [
        [dashboardRoute, '/api/analytics/dashboard'],
        [chartsRoute, '/api/components/analytics/charts'],
        [auth0ChartsRoute, '/api/auth/auth0-analytics-charts'],
        [auth0EngagementRoute, '/api/auth/auth0-engagement-analytics'],
      ] as const) {
        const response = await invoke(module, 'GET', path)
        expect(response.status).toBe(401)
        expect(response.headers.get('cache-control')).toBe('private, no-store')
      }
    })
  },
)
