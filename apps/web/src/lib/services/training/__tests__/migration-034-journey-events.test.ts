/// <reference types="node" />
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'

import { describe, expect, it } from 'vitest'

const REPO_ROOT = path.resolve(process.cwd())
const MIGRATION_PATH = path.join(
  REPO_ROOT,
  'db/migrations/034_training_journey_events.sql',
)
const ROLLBACK_PATH = path.join(
  REPO_ROOT,
  'db/migrations/034_training_journey_events.rollback.sql',
)
const SESSION_SCHEMA_PATH = path.join(REPO_ROOT, 'db/session.sql')

const readMigration = (): string => readFileSync(MIGRATION_PATH, 'utf8')
const readRollback = (): string => readFileSync(ROLLBACK_PATH, 'utf8')

const SESSION_FACT_COLUMNS = [
  'workspace_id',
  'session_id',
  'cohort_day',
  'attempt_number',
  'is_retry',
  'is_completed',
  'message_count',
  'trainee_message_count',
  'client_message_count',
  'feedback_count',
  'system_feedback_count',
  'faculty_feedback_count',
]

const DAILY_COLUMNS = [
  'workspace_id',
  'cohort_day',
  'session_count',
  'retry_count',
  'completed_session_count',
  'message_count',
  'trainee_message_count',
  'client_message_count',
  'feedback_count',
  'system_feedback_count',
  'faculty_feedback_count',
]

describe('migration 034 journey events artifacts', () => {
  it('creates the append-only events table, workspace integrity, indexes, and guarded grants', () => {
    const sql = readMigration()

    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS training_journey_events/)
    expect(sql).toMatch(/id UUID PRIMARY KEY/)
    expect(sql).toMatch(/session_id UUID NOT NULL/)
    expect(sql).toMatch(/workspace_id UUID NOT NULL/)
    expect(sql).toMatch(/event_type TEXT NOT NULL/)
    expect(sql).toMatch(/actor_user_id UUID NOT NULL/)
    expect(sql).toMatch(/metadata JSONB NOT NULL DEFAULT '\{\}'::jsonb/)
    expect(sql).toMatch(/created_at TIMESTAMPTZ NOT NULL DEFAULT NOW\(\)/)
    expect(sql).toMatch(
      /FOREIGN KEY \(session_id, workspace_id\)\s+REFERENCES sessions \(id, workspace_id\) ON DELETE CASCADE/,
    )
    expect(sql).toMatch(
      /CREATE UNIQUE INDEX IF NOT EXISTS idx_training_journey_sessions_id_workspace\s+ON sessions \(id, workspace_id\)/,
    )
    expect(sql).toMatch(
      /CREATE INDEX IF NOT EXISTS idx_training_journey_events_workspace_created\s+ON training_journey_events \(workspace_id, created_at\)/,
    )
    expect(sql).toMatch(
      /CREATE INDEX IF NOT EXISTS idx_training_journey_events_workspace_type_created\s+ON training_journey_events \(workspace_id, event_type, created_at\)/,
    )
    expect(sql).toMatch(
      /CREATE INDEX IF NOT EXISTS idx_training_journey_events_session_created\s+ON training_journey_events \(session_id, created_at\)/,
    )
    expect(sql).toMatch(
      /CONSTRAINT training_journey_events_metadata_check CHECK/,
    )
    expect(sql).toMatch(/jsonb_typeof\(metadata\) = 'object'/)
    expect(sql).toMatch(/metadata - ARRAY\[/)
    expect(sql).toMatch(/jsonb_path_exists/)
    expect(sql).toMatch(/like_regex/)
    expect(sql).toMatch(
      /IF EXISTS \(SELECT 1 FROM pg_roles WHERE rolname = 'pixelated_ehr_app'\)/,
    )
    expect(sql).toMatch(
      /REVOKE UPDATE, DELETE ON training_journey_events FROM pixelated_ehr_app/,
    )
    expect(sql).toMatch(
      /GRANT SELECT, INSERT ON training_journey_events TO pixelated_ehr_app/,
    )
    expect(sql).toMatch(
      /REVOKE INSERT, UPDATE, DELETE\s+ON training_cohort_session_facts, training_cohort_daily FROM pixelated_ehr_app/,
    )
    expect(sql).toMatch(
      /GRANT SELECT ON training_cohort_session_facts, training_cohort_daily TO pixelated_ehr_app/,
    )
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT);/m)
  })

  it('keeps db/session.sql aligned with the events table and cohort views', () => {
    const sql = readFileSync(SESSION_SCHEMA_PATH, 'utf8')

    expect(sql).toMatch(
      /CREATE UNIQUE INDEX IF NOT EXISTS idx_training_journey_sessions_id_workspace\s+ON sessions \(id, workspace_id\)/,
    )
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS training_session_feedback/)
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS training_journey_events/)
    expect(sql).toMatch(
      /CONSTRAINT training_journey_events_metadata_check CHECK/,
    )
    expect(sql).toMatch(
      /CREATE OR REPLACE VIEW training_cohort_session_facts AS/,
    )
    expect(sql).toMatch(/CREATE OR REPLACE VIEW training_cohort_daily AS/)
  })

  it('defines cohort views over stored practice facts without transcript or PII columns', () => {
    const sql = readMigration()
    const viewStart = sql.indexOf(
      'CREATE OR REPLACE VIEW training_cohort_session_facts',
    )
    const viewEnd = sql.indexOf('DO $$')
    expect(viewStart).toBeGreaterThan(-1)
    expect(viewEnd).toBeGreaterThan(viewStart)
    const viewSql = sql.slice(viewStart, viewEnd)

    expect(sql).toMatch(
      /CREATE OR REPLACE VIEW training_cohort_session_facts AS/,
    )
    expect(sql).toMatch(/CREATE OR REPLACE VIEW training_cohort_daily AS/)
    for (const column of SESSION_FACT_COLUMNS) {
      expect(viewSql).toMatch(new RegExp(`\\b${column}\\b`))
    }
    for (const column of DAILY_COLUMNS) {
      expect(viewSql).toMatch(new RegExp(`\\b${column}\\b`))
    }
    expect(viewSql).toMatch(/s\.session_type = 'training'/)
    expect(viewSql).toMatch(
      /s\.context->>'practice' = 'true' OR s\.context->>'synthetic' = 'true'/,
    )
    expect(viewSql).toMatch(/AT TIME ZONE 'UTC'/)
    expect(viewSql).not.toMatch(
      /\b(content|transcript|email|comments|summary|client_profile|metadata)\b/i,
    )
  })

  it('rolls back by dropping both views, the events table, and the sessions index', () => {
    const rollback = readRollback()

    expect(rollback).toContain('DROP VIEW IF EXISTS training_cohort_daily')
    expect(rollback).toContain(
      'DROP VIEW IF EXISTS training_cohort_session_facts',
    )
    expect(rollback).toContain('DROP TABLE IF EXISTS training_journey_events')
    expect(rollback).toContain(
      'DROP INDEX IF EXISTS idx_training_journey_sessions_id_workspace',
    )
    expect(
      rollback.indexOf('DROP TABLE IF EXISTS training_journey_events'),
    ).toBeLessThan(
      rollback.indexOf(
        'DROP INDEX IF EXISTS idx_training_journey_sessions_id_workspace',
      ),
    )
  })
})

const sqlTestEnabled = process.env['MIGRATION_034_SQL_TEST'] === '1'

describe.skipIf(!sqlTestEnabled)(
  'migration 034 on a live PostgreSQL schema',
  () => {
    it('applies idempotently, aggregates UTC cohort facts, rejects disallowed metadata, enforces grants, and round-trips rollback', async () => {
      const { Client } = await import('pg')
      const client = new Client({
        host: process.env['DB_HOST'] ?? '/var/run/postgresql',
        port: Number(process.env['DB_PORT'] ?? '5432'),
        database: process.env['DB_NAME'] ?? 'postgres',
        ...(process.env['DB_USER'] ? { user: process.env['DB_USER'] } : {}),
        ...(process.env['DB_PASSWORD']
          ? { password: process.env['DB_PASSWORD'] }
          : {}),
      })
      const schema = `mig034_${randomUUID().replaceAll('-', '')}`
      await client.connect()
      try {
        await client.query(`CREATE SCHEMA ${schema}`)
        await client.query(`SET search_path TO ${schema}`)
        await client.query(`
          CREATE TABLE sessions (
            id UUID PRIMARY KEY,
            workspace_id UUID NOT NULL,
            session_type VARCHAR(50) DEFAULT 'individual',
            context JSONB,
            state VARCHAR(20) DEFAULT 'active',
            attempt_number INTEGER NOT NULL DEFAULT 1,
            parent_session_id UUID REFERENCES sessions(id),
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
          );
          CREATE TABLE training_session_messages (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            session_id UUID NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
            author_role VARCHAR NOT NULL DEFAULT 'trainee',
            content TEXT NOT NULL,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
          );
          CREATE TABLE training_session_feedback (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            session_id UUID NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
            author_role TEXT NOT NULL,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
          );
        `)

        const migrationSql = readMigration()
        await client.query(migrationSql)
        // Applying twice must be idempotent.
        await client.query(migrationSql)

        const columns = await client.query<{
          column_name: string
          data_type: string
          is_nullable: string
          column_default: string | null
        }>(
          `SELECT column_name, data_type, is_nullable, column_default
             FROM information_schema.columns
             WHERE table_schema = $1
               AND table_name = 'training_journey_events'
             ORDER BY ordinal_position`,
          [schema],
        )
        expect(columns.rows).toEqual([
          {
            column_name: 'id',
            data_type: 'uuid',
            is_nullable: 'NO',
            column_default: null,
          },
          {
            column_name: 'session_id',
            data_type: 'uuid',
            is_nullable: 'NO',
            column_default: null,
          },
          {
            column_name: 'workspace_id',
            data_type: 'uuid',
            is_nullable: 'NO',
            column_default: null,
          },
          {
            column_name: 'event_type',
            data_type: 'text',
            is_nullable: 'NO',
            column_default: null,
          },
          {
            column_name: 'actor_user_id',
            data_type: 'uuid',
            is_nullable: 'NO',
            column_default: null,
          },
          {
            column_name: 'metadata',
            data_type: 'jsonb',
            is_nullable: 'NO',
            column_default: "'{}'::jsonb",
          },
          {
            column_name: 'created_at',
            data_type: 'timestamp with time zone',
            is_nullable: 'NO',
            column_default: 'now()',
          },
        ])

        const indexes = await client.query<{ indexname: string }>(
          `SELECT indexname
             FROM pg_indexes
             WHERE schemaname = $1
               AND tablename = 'training_journey_events'`,
          [schema],
        )
        expect(indexes.rows.map((row) => row.indexname)).toEqual(
          expect.arrayContaining([
            'idx_training_journey_events_workspace_created',
            'idx_training_journey_events_workspace_type_created',
            'idx_training_journey_events_session_created',
          ]),
        )

        const sessionIndex = await client.query<{ indisunique: boolean }>(
          `SELECT i.indisunique
             FROM pg_index i
             JOIN pg_class c ON c.oid = i.indexrelid
             JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = $1
              AND c.relname = 'idx_training_journey_sessions_id_workspace'`,
          [schema],
        )
        expect(sessionIndex.rows).toEqual([{ indisunique: true }])

        const factsColumns = await client.query<{ column_name: string }>(
          `SELECT column_name
             FROM information_schema.columns
             WHERE table_schema = $1
               AND table_name = 'training_cohort_session_facts'
             ORDER BY ordinal_position`,
          [schema],
        )
        expect(factsColumns.rows.map((row) => row.column_name)).toEqual(
          SESSION_FACT_COLUMNS,
        )

        const dailyColumns = await client.query<{ column_name: string }>(
          `SELECT column_name
             FROM information_schema.columns
             WHERE table_schema = $1
               AND table_name = 'training_cohort_daily'
             ORDER BY ordinal_position`,
          [schema],
        )
        expect(dailyColumns.rows.map((row) => row.column_name)).toEqual(
          DAILY_COLUMNS,
        )

        const roleExists = await client.query(
          `SELECT 1 FROM pg_roles WHERE rolname = 'pixelated_ehr_app'`,
        )
        if (roleExists.rows.length > 0) {
          const privileges = await client.query<{
            events_select: boolean
            events_insert: boolean
            events_update: boolean
            events_delete: boolean
            facts_select: boolean
            facts_insert: boolean
            daily_select: boolean
            daily_insert: boolean
          }>(
            `SELECT has_table_privilege('pixelated_ehr_app', $1, 'SELECT') AS events_select,
                    has_table_privilege('pixelated_ehr_app', $1, 'INSERT') AS events_insert,
                    has_table_privilege('pixelated_ehr_app', $1, 'UPDATE') AS events_update,
                    has_table_privilege('pixelated_ehr_app', $1, 'DELETE') AS events_delete,
                    has_table_privilege('pixelated_ehr_app', $2, 'SELECT') AS facts_select,
                    has_table_privilege('pixelated_ehr_app', $2, 'INSERT') AS facts_insert,
                    has_table_privilege('pixelated_ehr_app', $3, 'SELECT') AS daily_select,
                    has_table_privilege('pixelated_ehr_app', $3, 'INSERT') AS daily_insert`,
            [
              `${schema}.training_journey_events`,
              `${schema}.training_cohort_session_facts`,
              `${schema}.training_cohort_daily`,
            ],
          )
          expect(privileges.rows[0]).toEqual({
            events_select: true,
            events_insert: true,
            events_update: false,
            events_delete: false,
            facts_select: true,
            facts_insert: false,
            daily_select: true,
            daily_insert: false,
          })
        }

        await client.query(`SET TIME ZONE 'America/Los_Angeles'`)
        const workspaceA = randomUUID()
        const workspaceB = randomUUID()
        const sessionA1 = randomUUID()
        const sessionA2 = randomUUID()
        const sessionANonSynthetic = randomUUID()
        const sessionB1 = randomUUID()
        await client.query(
          `INSERT INTO sessions (id, workspace_id, session_type, context, state, created_at)
           VALUES ($1, $2, 'training', '{"practice": true}'::jsonb, 'completed', '2026-12-29 00:30:00+00'),
                  ($3, $2, 'training', '{"practice": false}'::jsonb, 'active', '2026-12-29 00:45:00+00'),
                  ($4, $5, 'training', '{"synthetic": true}'::jsonb, 'active', '2026-12-29 00:45:00+00')`,
          [sessionA1, workspaceA, sessionANonSynthetic, sessionB1, workspaceB],
        )
        await client.query(
          `INSERT INTO sessions
             (id, workspace_id, session_type, context, state, attempt_number,
              parent_session_id, created_at)
           VALUES ($1, $2, 'training', '{"synthetic": true}'::jsonb, 'active', 2,
                   $3, '2026-12-29 00:45:00+00')`,
          [sessionA2, workspaceA, sessionA1],
        )
        await client.query(
          `INSERT INTO training_session_messages (id, session_id, author_role, content)
           VALUES (gen_random_uuid(), $1, 'trainee', 'Synthetic trainee text'),
                  (gen_random_uuid(), $1, 'client', 'Synthetic client text')`,
          [sessionA1],
        )
        await client.query(
          `INSERT INTO training_session_feedback (id, session_id, author_role)
           VALUES (gen_random_uuid(), $1, 'system'),
                  (gen_random_uuid(), $1, 'faculty')`,
          [sessionA1],
        )

        const facts = await client.query<{
          workspace_id: string
          session_id: string
          cohort_day: string
          attempt_number: number
          is_retry: boolean
          is_completed: boolean
          message_count: string
          trainee_message_count: string
          client_message_count: string
          feedback_count: string
          system_feedback_count: string
          faculty_feedback_count: string
        }>(
          `SELECT workspace_id, session_id, cohort_day::text, attempt_number,
                  is_retry, is_completed, message_count, trainee_message_count,
                  client_message_count, feedback_count, system_feedback_count,
                  faculty_feedback_count
             FROM training_cohort_session_facts
            WHERE workspace_id = $1
            ORDER BY attempt_number`,
          [workspaceA],
        )
        expect(facts.rows).toEqual([
          {
            workspace_id: workspaceA,
            session_id: sessionA1,
            cohort_day: '2026-12-29',
            attempt_number: 1,
            is_retry: false,
            is_completed: true,
            message_count: '2',
            trainee_message_count: '1',
            client_message_count: '1',
            feedback_count: '2',
            system_feedback_count: '1',
            faculty_feedback_count: '1',
          },
          {
            workspace_id: workspaceA,
            session_id: sessionA2,
            cohort_day: '2026-12-29',
            attempt_number: 2,
            is_retry: true,
            is_completed: false,
            message_count: '0',
            trainee_message_count: '0',
            client_message_count: '0',
            feedback_count: '0',
            system_feedback_count: '0',
            faculty_feedback_count: '0',
          },
        ])

        const daily = await client.query<{
          workspace_id: string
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
          `SELECT workspace_id, cohort_day::text, session_count, retry_count,
                  completed_session_count, message_count, trainee_message_count,
                  client_message_count, feedback_count, system_feedback_count,
                  faculty_feedback_count
             FROM training_cohort_daily`,
        )
        expect(daily.rows).toHaveLength(2)
        expect(daily.rows).toEqual(
          expect.arrayContaining([
            {
              workspace_id: workspaceA,
              cohort_day: '2026-12-29',
              session_count: '2',
              retry_count: '1',
              completed_session_count: '1',
              message_count: '2',
              trainee_message_count: '1',
              client_message_count: '1',
              feedback_count: '2',
              system_feedback_count: '1',
              faculty_feedback_count: '1',
            },
            {
              workspace_id: workspaceB,
              cohort_day: '2026-12-29',
              session_count: '1',
              retry_count: '0',
              completed_session_count: '0',
              message_count: '0',
              trainee_message_count: '0',
              client_message_count: '0',
              feedback_count: '0',
              system_feedback_count: '0',
              faculty_feedback_count: '0',
            },
          ]),
        )

        const actor = randomUUID()
        const allowedEvents: Array<[string, string, string]> = [
          [
            sessionA1,
            'TRAINING_SESSION_CREATED',
            JSON.stringify({
              sessionId: sessionA1,
              scenarioId: 'synthetic-missed-goal',
              scenarioVersion: '2.0.0',
              attemptNumber: 1,
            }),
          ],
          [
            sessionA1,
            'trainee_message_sent',
            JSON.stringify({
              messageId: randomUUID(),
              authorRole: 'trainee',
              scenarioTurnIndex: 1,
            }),
          ],
          [
            sessionA1,
            'client_reply_sent',
            JSON.stringify({
              messageId: randomUUID(),
              replyToMessageId: randomUUID(),
              authorRole: 'client',
              scenarioTurnIndex: 2,
              replyRuleId: 'meeting-discomfort-t0-feelings',
            }),
          ],
          [
            sessionA1,
            'client_reply_sent',
            JSON.stringify({
              messageId: randomUUID(),
              authorRole: 'client',
              scenarioTurnIndex: 2,
              replyRuleId: null,
            }),
          ],
          [
            sessionA1,
            'TRAINING_FEEDBACK_GENERATED',
            JSON.stringify({
              feedbackId: randomUUID(),
              rubricVersion: '2026.12.1',
            }),
          ],
          [
            sessionA2,
            'TRAINING_RETRY_CREATED',
            JSON.stringify({
              sessionId: sessionA2,
              parentSessionId: sessionA1,
              rootSessionId: sessionA1,
              scenarioId: 'synthetic-missed-goal',
              scenarioVersion: '2.0.0',
              attemptNumber: 2,
            }),
          ],
          [
            sessionA1,
            'FACULTY_FEEDBACK_CREATED',
            JSON.stringify({
              feedbackId: randomUUID(),
              rubricVersion: 'faculty-review-v1',
            }),
          ],
        ]
        for (const [sessionId, eventType, metadata] of allowedEvents) {
          await client.query(
            `INSERT INTO training_journey_events
               (id, session_id, workspace_id, event_type, actor_user_id, metadata)
             VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
            [randomUUID(), sessionId, workspaceA, eventType, actor, metadata],
          )
        }
        const eventCount = await client.query<{ total: string }>(
          `SELECT count(*) AS total FROM training_journey_events`,
        )
        expect(eventCount.rows[0]?.total).toBe(String(allowedEvents.length))

        const disallowedMetadata = [
          { transcript: 'Synthetic full text' },
          { replyRuleId: { content: 'fixture' } },
          { replyRuleId: 'trainee@example.invalid' },
          { scenarioId: ['fixture'] },
          { email: 'trainee@example.invalid' },
        ]
        for (const metadata of disallowedMetadata) {
          await expect(
            client.query(
              `INSERT INTO training_journey_events
                 (id, session_id, workspace_id, event_type, actor_user_id, metadata)
               VALUES ($1, $2, $3, 'probe', $4, $5::jsonb)`,
              [
                randomUUID(),
                sessionA1,
                workspaceA,
                actor,
                JSON.stringify(metadata),
              ],
            ),
          ).rejects.toMatchObject({ code: '23514' })
        }

        await expect(
          client.query(
            `INSERT INTO training_journey_events
               (id, session_id, workspace_id, event_type, actor_user_id)
             VALUES ($1, $2, $3, 'wrong-workspace', $4)`,
            [randomUUID(), sessionA1, workspaceB, actor],
          ),
        ).rejects.toMatchObject({ code: '23503' })

        const rollbackSql = readRollback()
        await client.query(rollbackSql)

        const remaining = await client.query<{
          events: string | null
          facts: string | null
          daily: string | null
          index: string | null
        }>(
          `SELECT to_regclass($1)::text AS events,
                  to_regclass($2)::text AS facts,
                  to_regclass($3)::text AS daily,
                  to_regclass($4)::text AS index`,
          [
            `${schema}.training_journey_events`,
            `${schema}.training_cohort_session_facts`,
            `${schema}.training_cohort_daily`,
            `${schema}.idx_training_journey_sessions_id_workspace`,
          ],
        )
        expect(remaining.rows[0]).toEqual({
          events: null,
          facts: null,
          daily: null,
          index: null,
        })

        await client.query(migrationSql)
        const reapplied = await client.query<{
          events: string | null
          facts: string | null
          daily: string | null
        }>(
          `SELECT to_regclass($1)::text AS events,
                  to_regclass($2)::text AS facts,
                  to_regclass($3)::text AS daily`,
          [
            `${schema}.training_journey_events`,
            `${schema}.training_cohort_session_facts`,
            `${schema}.training_cohort_daily`,
          ],
        )
        expect(reapplied.rows[0]).toEqual({
          events: 'training_journey_events',
          facts: 'training_cohort_session_facts',
          daily: 'training_cohort_daily',
        })

        const reappliedDaily = await client.query<{ total: string }>(
          `SELECT count(*) AS total FROM training_cohort_daily`,
        )
        expect(reappliedDaily.rows[0]?.total).toBe('2')
      } finally {
        await client.query('SET search_path TO public').catch(() => undefined)
        await client
          .query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
          .catch(() => undefined)
        await client.end()
      }
    }, 30000)
  },
)
