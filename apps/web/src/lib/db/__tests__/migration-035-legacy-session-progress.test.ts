/// <reference types="node" />
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'

import { describe, expect, it } from 'vitest'

const REPO_ROOT = path.resolve(process.cwd())
const MIGRATION_PATH = path.join(
  REPO_ROOT,
  'db/migrations/035_legacy_session_progress.sql',
)
const ROLLBACK_PATH = path.join(
  REPO_ROOT,
  'db/migrations/035_legacy_session_progress.rollback.sql',
)
const SESSION_PROGRESS_SQL_PATH = path.join(
  REPO_ROOT,
  'db/session-progress.sql',
)
const SESSION_SCHEMA_PATH = path.join(REPO_ROOT, 'db/session.sql')

const readMigration = (): string => readFileSync(MIGRATION_PATH, 'utf8')
const readRollback = (): string => readFileSync(ROLLBACK_PATH, 'utf8')
const readSessionProgress = (): string =>
  readFileSync(SESSION_PROGRESS_SQL_PATH, 'utf8')
const readSessionSchema = (): string =>
  readFileSync(SESSION_SCHEMA_PATH, 'utf8')

const LEGACY_TABLES = [
  'evaluations',
  'session_analytics',
  'skill_development',
  'session_milestones',
  'session_comparisons',
] as const

const EVALUATIONS_OWNERSHIP_MARKER =
  'pixelated:migration-035:legacy_session_progress'

describe('migration 035 legacy session progress artifacts', () => {
  it('creates the progress columns and every legacy session-progress table', () => {
    const sql = readMigration()

    expect(sql).toMatch(/ADD COLUMN IF NOT EXISTS progress_metrics JSONB/)
    expect(sql).toMatch(/ADD COLUMN IF NOT EXISTS progress_snapshots JSONB/)
    expect(sql).toMatch(/ADD COLUMN IF NOT EXISTS skill_scores JSONB/)
    expect(sql).toContain('idx_sessions_therapist_progress')
    for (const table of LEGACY_TABLES) {
      expect(sql).toMatch(new RegExp(`CREATE TABLE IF NOT EXISTS ${table}\\b`))
    }
    expect(sql).toContain('idx_session_analytics_session')
    expect(sql).toContain('idx_session_analytics_metric')
    expect(sql).toContain('idx_session_milestones_session')
    expect(sql).toContain('idx_session_comparisons_therapist')
    expect(sql).toContain('ux_skill_development_therapist_skill')
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT);/m)
  })

  it('grants the application role only behind an existence guard', () => {
    const sql = readMigration()

    expect(sql).toMatch(
      /IF EXISTS \(SELECT 1 FROM pg_roles WHERE rolname = 'pixelated_ehr_app'\)/,
    )
    expect(sql).toMatch(/GRANT SELECT, INSERT, UPDATE, DELETE/)
    expect(sql).toMatch(/GRANT USAGE, SELECT ON SEQUENCE/)
  })

  it('records migration ownership on evaluations only when 035 creates it', () => {
    const sql = readMigration()

    expect(sql).toContain(
      `COMMENT ON TABLE evaluations IS '${EVALUATIONS_OWNERSHIP_MARKER}'`,
    )
    expect(sql).toMatch(/IF to_regclass\('evaluations'\) IS NULL THEN/)
    expect(
      sql.indexOf("IF to_regclass('evaluations') IS NULL THEN"),
    ).toBeLessThan(sql.indexOf('COMMENT ON TABLE evaluations IS'))
  })

  it('rolls back every table, index, and column added by migration 035', () => {
    const rollback = readRollback()

    for (const table of LEGACY_TABLES) {
      expect(rollback).toContain(`DROP TABLE IF EXISTS ${table};`)
    }
    expect(rollback).toContain(
      'DROP INDEX IF EXISTS idx_sessions_therapist_progress;',
    )
    expect(rollback).toContain('DROP COLUMN IF EXISTS progress_metrics')
    expect(rollback).toContain('DROP COLUMN IF EXISTS progress_snapshots')
    expect(rollback).toContain('DROP COLUMN IF EXISTS skill_scores')
  })

  it('gates the evaluations rollback drop on the migration ownership marker', () => {
    const rollback = readRollback()

    expect(rollback).toContain(EVALUATIONS_OWNERSHIP_MARKER)
    expect(rollback).toMatch(/obj_description\(/)
    const markerIndex = rollback.indexOf(EVALUATIONS_OWNERSHIP_MARKER)
    const dropIndex = rollback.indexOf('DROP TABLE IF EXISTS evaluations;')
    expect(markerIndex).toBeGreaterThanOrEqual(0)
    expect(dropIndex).toBeGreaterThan(markerIndex)
  })

  it('keeps db/session-progress.sql syntactically balanced', () => {
    const sql = readSessionProgress()

    expect(sql).not.toMatch(/END\$\$;\s*EXCEPTION/)
    expect(sql.match(/END\$\$;/g)?.length).toBe(sql.match(/DO \$\$/g)?.length)
    expect(sql).toContain('ux_skill_development_therapist_skill')
  })

  it('keeps db/session.sql aligned with the migrated schema', () => {
    const schema = readSessionSchema()

    expect(schema).toMatch(/migration 035/i)
    expect(schema).toContain('progress_metrics JSONB')
    expect(schema).toContain('progress_snapshots JSONB')
    expect(schema).toContain('skill_scores JSONB')
    expect(schema).toContain('idx_sessions_therapist_progress')
    for (const table of LEGACY_TABLES) {
      expect(schema).toMatch(
        new RegExp(`CREATE TABLE IF NOT EXISTS ${table}\\b`),
      )
    }
    expect(schema).not.toContain(EVALUATIONS_OWNERSHIP_MARKER)
  })
})

const sqlTestEnabled = process.env['MIGRATION_035_SQL_TEST'] === '1'

describe.skipIf(!sqlTestEnabled)(
  'migration 035 on a live PostgreSQL schema',
  () => {
    it('applies idempotently, enforces the schema, grants the app role, and round-trips rollback', async () => {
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
      const schema = `mig035_${randomUUID().replaceAll('-', '')}`
      await client.connect()
      try {
        await client.query(`CREATE SCHEMA ${schema}`)
        await client.query(`SET search_path TO ${schema}`)
        await client.query(`
          CREATE TABLE users (
            id UUID PRIMARY KEY
          );
          CREATE TABLE sessions (
            id UUID PRIMARY KEY,
            therapist_id UUID REFERENCES users(id) ON DELETE CASCADE,
            started_at TIMESTAMP NOT NULL DEFAULT NOW()
          );
        `)

        const migrationSql = readMigration()
        await client.query(migrationSql)
        // Applying twice must be idempotent.
        await client.query(migrationSql)

        const tables = await client.query<{ table_name: string }>(
          `SELECT table_name
             FROM information_schema.tables
            WHERE table_schema = $1
              AND table_name = ANY($2::text[])
            ORDER BY table_name`,
          [schema, [...LEGACY_TABLES]],
        )
        expect(tables.rows.map((row) => row.table_name)).toEqual(
          [...LEGACY_TABLES].sort(),
        )

        const evaluationsOwnership = await client.query<{
          table_name: string
          comment: string | null
        }>(
          `SELECT c.relname AS table_name,
                  obj_description(c.oid, 'pg_class') AS comment
             FROM pg_class c
             JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = $1
              AND c.relname = 'evaluations'`,
          [schema],
        )
        expect(evaluationsOwnership.rows).toEqual([
          {
            table_name: 'evaluations',
            comment: EVALUATIONS_OWNERSHIP_MARKER,
          },
        ])

        const progressColumns = await client.query<{
          column_name: string
          data_type: string
          is_nullable: string
        }>(
          `SELECT column_name, data_type, is_nullable
             FROM information_schema.columns
            WHERE table_schema = $1
              AND table_name = 'sessions'
              AND column_name = ANY($2::text[])
            ORDER BY column_name`,
          [schema, ['progress_metrics', 'progress_snapshots', 'skill_scores']],
        )
        expect(progressColumns.rows).toEqual([
          {
            column_name: 'progress_metrics',
            data_type: 'jsonb',
            is_nullable: 'YES',
          },
          {
            column_name: 'progress_snapshots',
            data_type: 'jsonb',
            is_nullable: 'YES',
          },
          {
            column_name: 'skill_scores',
            data_type: 'jsonb',
            is_nullable: 'YES',
          },
        ])

        const evaluationColumns = await client.query<{ column_name: string }>(
          `SELECT column_name
             FROM information_schema.columns
            WHERE table_schema = $1
              AND table_name = 'evaluations'
            ORDER BY ordinal_position`,
          [schema],
        )
        expect(evaluationColumns.rows.map((row) => row.column_name)).toEqual([
          'id',
          'session_id',
          'therapist_id',
          'feedback',
          'rating',
          'feedback_type',
          'is_anonymous',
          'created_at',
        ])

        const unique = await client.query<{ conname: string }>(
          `SELECT conname
             FROM pg_constraint c
             JOIN pg_class t ON t.oid = c.conrelid
             JOIN pg_namespace n ON n.oid = t.relnamespace
            WHERE n.nspname = $1
              AND t.relname = 'skill_development'
              AND c.contype = 'u'`,
          [schema],
        )
        expect(unique.rows.map((row) => row.conname)).toContain(
          'ux_skill_development_therapist_skill',
        )

        const indexes = await client.query<{ indexname: string }>(
          `SELECT indexname
             FROM pg_indexes
            WHERE schemaname = $1
              AND indexname = ANY($2::text[])`,
          [
            schema,
            [
              'idx_sessions_therapist_progress',
              'idx_session_analytics_session',
              'idx_session_analytics_metric',
              'idx_session_milestones_session',
              'idx_session_comparisons_therapist',
            ],
          ],
        )
        expect(indexes.rows.map((row) => row.indexname).sort()).toEqual(
          [
            'idx_session_analytics_metric',
            'idx_session_analytics_session',
            'idx_session_comparisons_therapist',
            'idx_session_milestones_session',
            'idx_sessions_therapist_progress',
          ].sort(),
        )

        const userId = randomUUID()
        const sessionId = randomUUID()
        await client.query('INSERT INTO users (id) VALUES ($1)', [userId])
        await client.query(
          'INSERT INTO sessions (id, therapist_id) VALUES ($1, $2)',
          [sessionId, userId],
        )
        await client.query(
          `INSERT INTO skill_development (therapist_id, skill_name, current_score)
           VALUES ($1, 'Active Listening', 80)
           ON CONFLICT (therapist_id, skill_name)
           DO UPDATE SET current_score = EXCLUDED.current_score`,
          [userId],
        )
        await expect(
          client.query(
            `INSERT INTO skill_development (therapist_id, skill_name, current_score)
             VALUES ($1, 'Active Listening', 90)`,
            [userId],
          ),
        ).rejects.toThrow()
        await expect(
          client.query(
            `INSERT INTO evaluations (session_id, therapist_id, feedback, rating)
             VALUES ($1, $2, 'too high', 6)`,
            [sessionId, userId],
          ),
        ).rejects.toThrow()

        const roleExists = await client.query(
          `SELECT 1 FROM pg_roles WHERE rolname = 'pixelated_ehr_app'`,
        )
        if (roleExists.rows.length > 0) {
          for (const table of LEGACY_TABLES) {
            const privileges = await client.query<{
              can_select: boolean
              can_insert: boolean
              can_update: boolean
              can_delete: boolean
            }>(
              `SELECT has_table_privilege('pixelated_ehr_app', $1, 'SELECT') AS can_select,
                      has_table_privilege('pixelated_ehr_app', $1, 'INSERT') AS can_insert,
                      has_table_privilege('pixelated_ehr_app', $1, 'UPDATE') AS can_update,
                      has_table_privilege('pixelated_ehr_app', $1, 'DELETE') AS can_delete`,
              [`${schema}.${table}`],
            )
            expect(privileges.rows[0]).toEqual({
              can_select: true,
              can_insert: true,
              can_update: true,
              can_delete: true,
            })
          }
          const sequencePrivileges = await client.query<{
            can_usage: boolean
            can_select: boolean
          }>(
            `SELECT has_sequence_privilege('pixelated_ehr_app', $1, 'USAGE') AS can_usage,
                    has_sequence_privilege('pixelated_ehr_app', $1, 'SELECT') AS can_select`,
            [`${schema}.session_analytics_id_seq`],
          )
          expect(sequencePrivileges.rows[0]).toEqual({
            can_usage: true,
            can_select: true,
          })
        }

        await client.query(readRollback())

        const remainingTables = await client.query<{ table_name: string }>(
          `SELECT table_name
             FROM information_schema.tables
            WHERE table_schema = $1
              AND table_name = ANY($2::text[])`,
          [schema, [...LEGACY_TABLES]],
        )
        expect(remainingTables.rows).toEqual([])

        const remainingColumns = await client.query<{ column_name: string }>(
          `SELECT column_name
             FROM information_schema.columns
            WHERE table_schema = $1
              AND table_name = 'sessions'
              AND column_name = ANY($2::text[])`,
          [schema, ['progress_metrics', 'progress_snapshots', 'skill_scores']],
        )
        expect(remainingColumns.rows).toEqual([])

        const remainingIndex = await client.query<{ indexname: string }>(
          `SELECT indexname
             FROM pg_indexes
            WHERE schemaname = $1
              AND indexname = 'idx_sessions_therapist_progress'`,
          [schema],
        )
        expect(remainingIndex.rows).toEqual([])

        await client.query(migrationSql)
        const reapplied = await client.query<{ table_name: string }>(
          `SELECT table_name
             FROM information_schema.tables
            WHERE table_schema = $1
              AND table_name = 'session_analytics'`,
          [schema],
        )
        expect(reapplied.rows).toHaveLength(1)
        const reappliedEvaluations = await client.query<{
          table_name: string
          comment: string | null
        }>(
          `SELECT c.relname AS table_name,
                  obj_description(c.oid, 'pg_class') AS comment
             FROM pg_class c
             JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = $1
              AND c.relname = 'evaluations'`,
          [schema],
        )
        expect(reappliedEvaluations.rows).toEqual([
          {
            table_name: 'evaluations',
            comment: EVALUATIONS_OWNERSHIP_MARKER,
          },
        ])
      } finally {
        await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
        await client.end()
      }
    })

    it('preserves bootstrap-created evaluations and rows on rollback', async () => {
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
      const schema = `mig035boot_${randomUUID().replaceAll('-', '')}`
      await client.connect()
      try {
        await client.query(`CREATE SCHEMA ${schema}`)
        await client.query(`SET search_path TO ${schema}`)
        await client.query(readSessionSchema())
        await client.query(
          `INSERT INTO evaluations (feedback, rating, feedback_type)
           VALUES ('bootstrap-owned evaluation', 4, 'general')`,
        )

        const migrationSql = readMigration()
        await client.query(migrationSql)
        await client.query(migrationSql)

        const bootstrapEvaluations = await client.query<{
          table_name: string
          comment: string | null
        }>(
          `SELECT c.relname AS table_name,
                  obj_description(c.oid, 'pg_class') AS comment
             FROM pg_class c
             JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = $1
              AND c.relname = 'evaluations'`,
          [schema],
        )
        expect(bootstrapEvaluations.rows).toEqual([
          { table_name: 'evaluations', comment: null },
        ])
        const rowsBeforeRollback = await client.query<{
          feedback: string
          rating: number
        }>(`SELECT feedback, rating FROM evaluations ORDER BY id`)
        expect(rowsBeforeRollback.rows).toEqual([
          { feedback: 'bootstrap-owned evaluation', rating: 4 },
        ])

        await client.query(readRollback())

        const rowsAfterRollback = await client.query<{
          feedback: string
          rating: number
        }>(`SELECT feedback, rating FROM evaluations ORDER BY id`)
        expect(rowsAfterRollback.rows).toEqual([
          { feedback: 'bootstrap-owned evaluation', rating: 4 },
        ])
        const remainingTables = await client.query<{ table_name: string }>(
          `SELECT table_name
             FROM information_schema.tables
            WHERE table_schema = $1
              AND table_name = ANY($2::text[])
            ORDER BY table_name`,
          [schema, [...LEGACY_TABLES]],
        )
        expect(remainingTables.rows.map((row) => row.table_name)).toEqual([
          'evaluations',
        ])
      } finally {
        await client.query('SET search_path TO public').catch(() => undefined)
        await client
          .query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
          .catch(() => undefined)
        await client.end()
      }
    }, 60000)
  },
)
