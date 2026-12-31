/// <reference types="node" />
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'

import { describe, expect, it } from 'vitest'

const REPO_ROOT = path.resolve(process.cwd())
const MIGRATION_PATH = path.join(
  REPO_ROOT,
  'db/migrations/038_recovery_test_runs.sql',
)
const ROLLBACK_PATH = path.join(
  REPO_ROOT,
  'db/migrations/038_recovery_test_runs.rollback.sql',
)

const readMigration = (): string => readFileSync(MIGRATION_PATH, 'utf8')
const readRollback = (): string => readFileSync(ROLLBACK_PATH, 'utf8')

describe('migration 038 recovery test runs artifacts', () => {
  it('creates recovery_test_runs with kind, backup reference, status, checks, and error columns', () => {
    const sql = readMigration()

    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS recovery_test_runs\b/)
    expect(sql).toMatch(
      /workspace_id UUID NOT NULL REFERENCES workspaces\(id\) ON DELETE CASCADE/,
    )
    expect(sql).toMatch(
      /requested_by UUID REFERENCES users\(id\) ON DELETE SET NULL/,
    )
    expect(sql).toMatch(
      /kind VARCHAR\(32\) NOT NULL DEFAULT 'database'\s+CHECK \(kind IN \('database', 'auth0_config'\)\)/,
    )
    expect(sql).toMatch(
      /backup_run_id UUID REFERENCES backup_runs\(id\) ON DELETE SET NULL/,
    )
    expect(sql).toMatch(
      /status VARCHAR\(16\) NOT NULL DEFAULT 'queued'\s+CHECK \(status IN \('queued', 'running', 'passed', 'failed'\)\)/,
    )
    expect(sql).toMatch(/checks JSONB/)
    expect(sql).toMatch(/error_code TEXT/)
    expect(sql).toMatch(/error_message TEXT/)
    expect(sql).toMatch(/created_at TIMESTAMPTZ NOT NULL DEFAULT NOW\(\)/)
    expect(sql).toMatch(/started_at TIMESTAMPTZ/)
    expect(sql).toMatch(/completed_at TIMESTAMPTZ/)
    expect(sql).toMatch(/updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW\(\)/)
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT);/m)
  })

  it('indexes workspace, status, and backup references and grants the app role behind an existence guard', () => {
    const sql = readMigration()

    expect(sql).toMatch(
      /CREATE INDEX IF NOT EXISTS idx_recovery_test_runs_workspace_created\s+ON recovery_test_runs \(workspace_id, created_at DESC\)/,
    )
    expect(sql).toMatch(
      /CREATE INDEX IF NOT EXISTS idx_recovery_test_runs_status_created\s+ON recovery_test_runs \(status, created_at\)/,
    )
    expect(sql).toMatch(
      /CREATE INDEX IF NOT EXISTS idx_recovery_test_runs_backup_run\s+ON recovery_test_runs \(backup_run_id\)/,
    )
    expect(sql).toMatch(
      /IF EXISTS \(SELECT 1 FROM pg_roles WHERE rolname = 'pixelated_ehr_app'\)/,
    )
    expect(sql).toMatch(
      /GRANT SELECT, INSERT, UPDATE, DELETE ON recovery_test_runs TO pixelated_ehr_app/,
    )
  })

  it('rolls back recovery_test_runs', () => {
    expect(readRollback()).toContain('DROP TABLE IF EXISTS recovery_test_runs;')
  })
})

const sqlTestEnabled = process.env['MIGRATION_038_SQL_TEST'] === '1'

describe.skipIf(!sqlTestEnabled)(
  'migration 038 on a live PostgreSQL schema',
  () => {
    it('applies idempotently, enforces kind/status constraints, and round-trips rollback', async () => {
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
      const schema = `mig038_${randomUUID().replaceAll('-', '')}`
      const workspaceId = randomUUID()
      const userId = randomUUID()
      const backupRunId = randomUUID()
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
          CREATE TABLE backup_runs (
            id UUID PRIMARY KEY
          );
        `)

        const migrationSql = readMigration()
        await client.query(migrationSql)
        await client.query(migrationSql)

        const tables = await client.query<{ table_name: string }>(
          `SELECT table_name
             FROM information_schema.tables
            WHERE table_schema = $1
              AND table_name = 'recovery_test_runs'`,
          [schema],
        )
        expect(tables.rows.map((row) => row.table_name)).toEqual([
          'recovery_test_runs',
        ])

        const indexes = await client.query<{ indexname: string }>(
          `SELECT indexname
             FROM pg_indexes
            WHERE schemaname = $1
              AND tablename = 'recovery_test_runs'`,
          [schema],
        )
        const indexNames = indexes.rows.map((row) => row.indexname)
        expect(indexNames).toContain('idx_recovery_test_runs_workspace_created')
        expect(indexNames).toContain('idx_recovery_test_runs_status_created')
        expect(indexNames).toContain('idx_recovery_test_runs_backup_run')

        await client.query(`INSERT INTO workspaces (id) VALUES ($1)`, [
          workspaceId,
        ])
        await client.query(
          `INSERT INTO users (id, workspace_id) VALUES ($1, $2)`,
          [userId, workspaceId],
        )
        await client.query(`INSERT INTO backup_runs (id) VALUES ($1)`, [
          backupRunId,
        ])

        const inserted = await client.query<{
          id: string
          kind: string
          status: string
          backup_run_id: string | null
        }>(
          `INSERT INTO recovery_test_runs (workspace_id, requested_by, kind, backup_run_id)
           VALUES ($1, $2, 'database', $3)
           RETURNING id, kind, status, backup_run_id`,
          [workspaceId, userId, backupRunId],
        )
        expect(inserted.rows[0]?.kind).toBe('database')
        expect(inserted.rows[0]?.status).toBe('queued')
        expect(inserted.rows[0]?.backup_run_id).toBe(backupRunId)

        const auth0Row = await client.query<{ kind: string }>(
          `INSERT INTO recovery_test_runs (workspace_id, kind)
           VALUES ($1, 'auth0_config')
           RETURNING kind`,
          [workspaceId],
        )
        expect(auth0Row.rows[0]?.kind).toBe('auth0_config')

        await expect(
          client.query(
            `INSERT INTO recovery_test_runs (workspace_id, kind)
             VALUES ($1, 'bogus')`,
            [workspaceId],
          ),
        ).rejects.toMatchObject({ code: '23514' })

        await expect(
          client.query(
            `INSERT INTO recovery_test_runs (workspace_id, status)
             VALUES ($1, 'succeeded')`,
            [workspaceId],
          ),
        ).rejects.toMatchObject({ code: '23514' })

        await client.query(
          `UPDATE recovery_test_runs
              SET status = 'passed',
                  checks = $2::jsonb,
                  completed_at = NOW(),
                  updated_at = NOW()
            WHERE id = $1`,
          [
            inserted.rows[0]?.id,
            JSON.stringify({
              checksumMatch: true,
              restore: { succeeded: true },
              schemaMigrations: { source: 38, restored: 38, match: true },
              scratchDatabaseDropped: true,
            }),
          ],
        )

        await client.query(readRollback())
        const remaining = await client.query<{ table_name: string }>(
          `SELECT table_name
             FROM information_schema.tables
            WHERE table_schema = $1
              AND table_name = 'recovery_test_runs'`,
          [schema],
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
