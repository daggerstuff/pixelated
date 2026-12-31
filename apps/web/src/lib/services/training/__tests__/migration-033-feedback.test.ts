/// <reference types="node" />
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'

import { describe, expect, it } from 'vitest'

const REPO_ROOT = path.resolve(process.cwd())
const MIGRATION_PATH = path.join(
  REPO_ROOT,
  'db/migrations/033_training_feedback.sql',
)
const ROLLBACK_PATH = path.join(
  REPO_ROOT,
  'db/migrations/033_training_feedback.rollback.sql',
)

const readMigration = (): string => readFileSync(MIGRATION_PATH, 'utf8')
const readRollback = (): string => readFileSync(ROLLBACK_PATH, 'utf8')

describe('migration 033 training feedback artifacts', () => {
  it('creates the feedback table, indexes, and guarded grant', () => {
    const sql = readMigration()

    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS training_session_feedback/)
    expect(sql).toMatch(/id UUID PRIMARY KEY/)
    expect(sql).toMatch(/session_id UUID NOT NULL REFERENCES sessions\(id\)/)
    expect(sql).toMatch(/CHECK \(author_role IN \('system', 'faculty'\)\)/)
    expect(sql).toMatch(/author_user_id UUID/)
    expect(sql).toMatch(/transcript_revision_hash CHAR\(64\) NOT NULL/)
    expect(sql).toMatch(/rubric_version TEXT NOT NULL/)
    expect(sql).toMatch(/dimensions JSONB NOT NULL/)
    expect(sql).toMatch(/cited_turn_ids UUID\[\] NOT NULL/)
    expect(sql).toMatch(/comments TEXT/)
    expect(sql).toMatch(/created_at TIMESTAMPTZ NOT NULL DEFAULT NOW\(\)/)
    expect(sql).toMatch(
      /CREATE UNIQUE INDEX IF NOT EXISTS idx_training_session_feedback_system_revision\s+ON training_session_feedback \(session_id, transcript_revision_hash\)\s+WHERE author_role = 'system'/,
    )
    expect(sql).toMatch(
      /CREATE INDEX IF NOT EXISTS idx_training_session_feedback_session_created\s+ON training_session_feedback \(session_id, created_at DESC\)/,
    )
    expect(sql).toMatch(
      /CREATE INDEX IF NOT EXISTS idx_training_session_feedback_author\s+ON training_session_feedback \(author_user_id\)/,
    )
    expect(sql).toMatch(
      /IF EXISTS \(SELECT 1 FROM pg_roles WHERE rolname = 'pixelated_ehr_app'\)/,
    )
    expect(sql).toMatch(
      /GRANT SELECT, INSERT ON training_session_feedback TO pixelated_ehr_app/,
    )
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT);/m)
  })

  it('rolls back by dropping the feedback table', () => {
    const rollback = readRollback()

    expect(rollback).toMatch(/DROP TABLE IF EXISTS training_session_feedback/)
  })
})

const sqlTestEnabled = process.env['MIGRATION_033_SQL_TEST'] === '1'

describe.skipIf(!sqlTestEnabled)(
  'migration 033 on a live PostgreSQL schema',
  () => {
    it('enforces one system row per revision, allows faculty rows, and round-trips rollback', async () => {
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
      const schema = `mig033_${randomUUID().replaceAll('-', '')}`
      await client.connect()
      try {
        await client.query(`CREATE SCHEMA ${schema}`)
        await client.query(`SET search_path TO ${schema}`)
        await client.query(`
          CREATE TABLE sessions (
            id UUID PRIMARY KEY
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
        }>(
          `SELECT column_name, data_type, is_nullable
             FROM information_schema.columns
             WHERE table_schema = $1
               AND table_name = 'training_session_feedback'
             ORDER BY ordinal_position`,
          [schema],
        )
        expect(columns.rows).toEqual([
          { column_name: 'id', data_type: 'uuid', is_nullable: 'NO' },
          { column_name: 'session_id', data_type: 'uuid', is_nullable: 'NO' },
          { column_name: 'author_role', data_type: 'text', is_nullable: 'NO' },
          {
            column_name: 'author_user_id',
            data_type: 'uuid',
            is_nullable: 'YES',
          },
          {
            column_name: 'transcript_revision_hash',
            data_type: 'character',
            is_nullable: 'NO',
          },
          {
            column_name: 'rubric_version',
            data_type: 'text',
            is_nullable: 'NO',
          },
          {
            column_name: 'dimensions',
            data_type: 'jsonb',
            is_nullable: 'NO',
          },
          {
            column_name: 'cited_turn_ids',
            data_type: 'ARRAY',
            is_nullable: 'NO',
          },
          { column_name: 'comments', data_type: 'text', is_nullable: 'YES' },
          {
            column_name: 'created_at',
            data_type: 'timestamp with time zone',
            is_nullable: 'NO',
          },
        ])

        const indexes = await client.query<{ indexname: string }>(
          `SELECT indexname
             FROM pg_indexes
             WHERE schemaname = $1
               AND tablename = 'training_session_feedback'`,
          [schema],
        )
        expect(indexes.rows.map((row) => row.indexname)).toEqual(
          expect.arrayContaining([
            'idx_training_session_feedback_system_revision',
            'idx_training_session_feedback_session_created',
            'idx_training_session_feedback_author',
          ]),
        )

        const systemIndex = await client.query<{ indexdef: string }>(
          `SELECT indexdef
             FROM pg_indexes
             WHERE schemaname = $1
               AND indexname = 'idx_training_session_feedback_system_revision'`,
          [schema],
        )
        expect(systemIndex.rows[0]?.indexdef).toMatch(/UNIQUE INDEX/)
        expect(systemIndex.rows[0]?.indexdef).toMatch(
          /WHERE \(author_role = 'system'::text\)/,
        )

        const roleExists = await client.query(
          `SELECT 1 FROM pg_roles WHERE rolname = 'pixelated_ehr_app'`,
        )
        if (roleExists.rows.length > 0) {
          const privileges = await client.query<{
            can_select: boolean
            can_insert: boolean
          }>(
            `SELECT has_table_privilege('pixelated_ehr_app', $1, 'SELECT') AS can_select,
                    has_table_privilege('pixelated_ehr_app', $1, 'INSERT') AS can_insert`,
            [`${schema}.training_session_feedback`],
          )
          expect(privileges.rows[0]).toEqual({
            can_select: true,
            can_insert: true,
          })
        }

        const sessionId = randomUUID()
        await client.query(`INSERT INTO sessions (id) VALUES ($1)`, [sessionId])

        const hash = 'a'.repeat(64)
        const otherHash = 'b'.repeat(64)
        const insertFeedback = (
          id: string,
          revisionHash: string,
          authorRole: string,
          authorUserId: string | null = null,
        ) =>
          client.query(
            `INSERT INTO training_session_feedback
               (id, session_id, author_role, author_user_id,
                transcript_revision_hash, rubric_version, dimensions,
                cited_turn_ids, comments)
             VALUES ($1, $2, $3, $4, $5, 'rubric-v1', '{"empathy":0.8}'::jsonb,
                     ARRAY[$6::uuid], 'Synthetic feedback')`,
            [
              id,
              sessionId,
              authorRole,
              authorUserId,
              revisionHash,
              randomUUID(),
            ],
          )

        await insertFeedback(randomUUID(), hash, 'system')
        await expect(
          insertFeedback(randomUUID(), hash, 'system'),
        ).rejects.toMatchObject({ code: '23505' })
        await insertFeedback(randomUUID(), otherHash, 'system')

        const facultyUserId = randomUUID()
        await insertFeedback(randomUUID(), hash, 'faculty', facultyUserId)
        await insertFeedback(randomUUID(), hash, 'faculty', facultyUserId)
        await insertFeedback(randomUUID(), hash, 'faculty', facultyUserId)

        await expect(
          insertFeedback(randomUUID(), hash, 'client'),
        ).rejects.toMatchObject({ code: '23514' })

        const counts = await client.query<{
          total: string
          system: string
          faculty: string
        }>(
          `SELECT count(*) AS total,
                  count(*) FILTER (WHERE author_role = 'system') AS system,
                  count(*) FILTER (WHERE author_role = 'faculty') AS faculty
             FROM training_session_feedback`,
        )
        expect(counts.rows[0]).toEqual({
          total: '5',
          system: '2',
          faculty: '3',
        })

        const rollbackSql = readRollback()
        await client.query(rollbackSql)

        const remaining = await client.query<{ table_name: string | null }>(
          `SELECT to_regclass($1)::text AS table_name`,
          [`${schema}.training_session_feedback`],
        )
        expect(remaining.rows[0]?.table_name).toBeNull()

        await client.query(migrationSql)
        await insertFeedback(randomUUID(), hash, 'system')
        const reapplied = await client.query<{ total: string }>(
          `SELECT count(*) AS total FROM training_session_feedback`,
        )
        expect(reapplied.rows[0]?.total).toBe('1')

        await client.query(`DELETE FROM sessions WHERE id = $1`, [sessionId])
        const cascaded = await client.query<{ total: string }>(
          `SELECT count(*) AS total FROM training_session_feedback`,
        )
        expect(cascaded.rows[0]?.total).toBe('0')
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
