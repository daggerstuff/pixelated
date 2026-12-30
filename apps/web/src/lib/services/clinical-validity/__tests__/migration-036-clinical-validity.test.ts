/// <reference types="node" />
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'

import { describe, expect, it } from 'vitest'

const REPO_ROOT = path.resolve(process.cwd())
const MIGRATION_PATH = path.join(
  REPO_ROOT,
  'db/migrations/036_clinical_validity.sql',
)
const ROLLBACK_PATH = path.join(
  REPO_ROOT,
  'db/migrations/036_clinical_validity.rollback.sql',
)

const readMigration = (): string => readFileSync(MIGRATION_PATH, 'utf8')
const readRollback = (): string => readFileSync(ROLLBACK_PATH, 'utf8')

describe('migration 036 clinical validity artifacts', () => {
  it('creates the runs and run-items tables with active-run uniqueness', () => {
    const sql = readMigration()

    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS clinical_validity_runs\b/)
    expect(sql).toMatch(
      /CREATE TABLE IF NOT EXISTS clinical_validity_run_items\b/,
    )
    expect(sql).toMatch(
      /workspace_id UUID NOT NULL REFERENCES workspaces\(id\)/,
    )
    expect(sql).toMatch(/status VARCHAR\(16\) NOT NULL DEFAULT 'queued'/)
    expect(sql).toMatch(/aggregate JSONB/)
    expect(sql).toMatch(/transcript_sha256 CHAR\(64\) NOT NULL/)
    expect(sql).toMatch(/validity_score DOUBLE PRECISION/)
    expect(sql).toMatch(/classification VARCHAR\(32\)/)
    expect(sql).toMatch(/UNIQUE \(run_id, session_id\)/)
    expect(sql).toMatch(
      /CREATE UNIQUE INDEX IF NOT EXISTS ux_clinical_validity_runs_active_workspace\s+ON clinical_validity_runs \(workspace_id\)\s+WHERE status IN \('queued', 'running'\)/,
    )
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT);/m)
  })

  it('grants the application role only behind an existence guard', () => {
    const sql = readMigration()

    expect(sql).toMatch(
      /IF EXISTS \(SELECT 1 FROM pg_roles WHERE rolname = 'pixelated_ehr_app'\)/,
    )
    expect(sql).toMatch(/GRANT SELECT, INSERT, UPDATE, DELETE/)
    expect(sql).toMatch(
      /ON clinical_validity_runs, clinical_validity_run_items/,
    )
  })

  it('rolls back both tables', () => {
    const rollback = readRollback()

    expect(rollback).toContain(
      'DROP TABLE IF EXISTS clinical_validity_run_items;',
    )
    expect(rollback).toContain('DROP TABLE IF EXISTS clinical_validity_runs;')
    expect(
      rollback.indexOf('DROP TABLE IF EXISTS clinical_validity_run_items;'),
    ).toBeLessThan(
      rollback.indexOf('DROP TABLE IF EXISTS clinical_validity_runs;'),
    )
  })
})

const sqlTestEnabled = process.env['MIGRATION_036_SQL_TEST'] === '1'

describe.skipIf(!sqlTestEnabled)(
  'migration 036 on a live PostgreSQL schema',
  () => {
    it('applies idempotently, enforces one active run per workspace, grants the app role, and round-trips rollback', async () => {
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
      const schema = `mig036_${randomUUID().replaceAll('-', '')}`
      const workspaceA = randomUUID()
      const workspaceB = randomUUID()
      const userId = randomUUID()
      const sessionId = randomUUID()
      await client.connect()
      try {
        await client.query(`CREATE SCHEMA ${schema}`)
        await client.query(`SET search_path TO ${schema}`)
        await client.query(`
          CREATE TABLE workspaces (
            id UUID PRIMARY KEY
          );
          CREATE TABLE users (
            id UUID PRIMARY KEY,
            workspace_id UUID REFERENCES workspaces(id)
          );
          CREATE TABLE sessions (
            id UUID PRIMARY KEY,
            workspace_id UUID NOT NULL REFERENCES workspaces(id)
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
          [schema, ['clinical_validity_runs', 'clinical_validity_run_items']],
        )
        expect(tables.rows.map((row) => row.table_name)).toEqual([
          'clinical_validity_run_items',
          'clinical_validity_runs',
        ])

        const activeIndex = await client.query<{ indexname: string }>(
          `SELECT indexname
             FROM pg_indexes
            WHERE schemaname = $1
              AND tablename = 'clinical_validity_runs'`,
          [schema],
        )
        expect(activeIndex.rows.map((row) => row.indexname)).toContain(
          'ux_clinical_validity_runs_active_workspace',
        )

        await client.query(`INSERT INTO workspaces (id) VALUES ($1), ($2)`, [
          workspaceA,
          workspaceB,
        ])
        await client.query(
          `INSERT INTO users (id, workspace_id) VALUES ($1, $2)`,
          [userId, workspaceA],
        )
        await client.query(
          `INSERT INTO sessions (id, workspace_id) VALUES ($1, $2)`,
          [sessionId, workspaceA],
        )

        const firstRun = await client.query<{ id: string }>(
          `INSERT INTO clinical_validity_runs (workspace_id, requested_by, scope)
           VALUES ($1, $2, 'workspace')
           RETURNING id`,
          [workspaceA, userId],
        )
        const runId = firstRun.rows[0]?.id
        expect(runId).toBeTypeOf('string')

        await expect(
          client.query(
            `INSERT INTO clinical_validity_runs (workspace_id, scope)
             VALUES ($1, 'workspace')`,
            [workspaceA],
          ),
        ).rejects.toMatchObject({ code: '23505' })

        // Another workspace may enqueue its own active run.
        await client.query(
          `INSERT INTO clinical_validity_runs (workspace_id, scope)
           VALUES ($1, 'workspace')`,
          [workspaceB],
        )

        await client.query(
          `INSERT INTO clinical_validity_run_items
             (run_id, workspace_id, session_id, transcript_sha256, message_count, status, validity_score, classification, detail, flags)
           VALUES ($1, $2, $3, $4, 2, 'scored', 0.62, 'accepted', '{"technique":0.7}'::jsonb, '["technique_present"]'::jsonb)`,
          [runId, workspaceA, sessionId, 'a'.repeat(64)],
        )
        await expect(
          client.query(
            `INSERT INTO clinical_validity_run_items
               (run_id, workspace_id, session_id, transcript_sha256, message_count)
             VALUES ($1, $2, $3, $4, 1)`,
            [runId, workspaceA, sessionId, 'b'.repeat(64)],
          ),
        ).rejects.toMatchObject({ code: '23505' })

        await client.query(
          `UPDATE clinical_validity_runs SET status = 'succeeded', completed_at = NOW() WHERE id = $1`,
          [runId],
        )
        // A completed run releases the active-run slot.
        await client.query(
          `INSERT INTO clinical_validity_runs (workspace_id, scope)
           VALUES ($1, 'workspace')`,
          [workspaceA],
        )

        await client.query(readRollback())
        const remaining = await client.query<{ table_name: string }>(
          `SELECT table_name
             FROM information_schema.tables
            WHERE table_schema = $1
              AND table_name = ANY($2::text[])`,
          [schema, ['clinical_validity_runs', 'clinical_validity_run_items']],
        )
        expect(remaining.rows).toEqual([])
      } finally {
        await client
          .query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
          .catch(() => {})
        await client.end().catch(() => {})
      }
    })
  },
)
