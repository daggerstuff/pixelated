/// <reference types="node" />
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'

import { describe, expect, it } from 'vitest'

const REPO_ROOT = path.resolve(process.cwd())
const MIGRATION_PATH = path.join(REPO_ROOT, 'db/migrations/037_backup_runs.sql')
const ROLLBACK_PATH = path.join(
  REPO_ROOT,
  'db/migrations/037_backup_runs.rollback.sql',
)

const readMigration = (): string => readFileSync(MIGRATION_PATH, 'utf8')
const readRollback = (): string => readFileSync(ROLLBACK_PATH, 'utf8')

describe('migration 037 backup runs artifacts', () => {
  it('creates backup_runs with encryption, checksum, size, and verification columns', () => {
    const sql = readMigration()

    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS backup_runs\b/)
    expect(sql).toMatch(
      /workspace_id UUID NOT NULL REFERENCES workspaces\(id\) ON DELETE CASCADE/,
    )
    expect(sql).toMatch(
      /requested_by UUID REFERENCES users\(id\) ON DELETE SET NULL/,
    )
    expect(sql).toMatch(
      /status VARCHAR\(16\) NOT NULL DEFAULT 'queued'\s+CHECK \(status IN \('queued', 'running', 'succeeded', 'failed', 'verified'\)\)/,
    )
    expect(sql).toMatch(
      /storage_provider VARCHAR\(16\)\s+CHECK \(\s*storage_provider IS NULL\s+OR storage_provider IN \('local', 's3', 'gcs', 'azure'\)\s*\)/,
    )
    expect(sql).toMatch(/storage_key TEXT/)
    expect(sql).toMatch(/encryption_key_id TEXT/)
    expect(sql).toMatch(/encryption_iv TEXT/)
    expect(sql).toMatch(/size_bytes BIGINT/)
    expect(sql).toMatch(/plaintext_size_bytes BIGINT/)
    expect(sql).toMatch(/sha256 CHAR\(64\)/)
    expect(sql).toMatch(/verification VARCHAR\(16\) NOT NULL DEFAULT 'pending'/)
    expect(sql).toMatch(/verified_at TIMESTAMPTZ/)
    expect(sql).toMatch(/error_code TEXT/)
    expect(sql).toMatch(/error_message TEXT/)
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT);/m)
  })

  it('indexes workspace and status queries and grants the app role behind an existence guard', () => {
    const sql = readMigration()

    expect(sql).toMatch(
      /CREATE INDEX IF NOT EXISTS idx_backup_runs_workspace_created\s+ON backup_runs \(workspace_id, created_at DESC\)/,
    )
    expect(sql).toMatch(
      /CREATE INDEX IF NOT EXISTS idx_backup_runs_status_created\s+ON backup_runs \(status, created_at\)/,
    )
    expect(sql).toMatch(
      /IF EXISTS \(SELECT 1 FROM pg_roles WHERE rolname = 'pixelated_ehr_app'\)/,
    )
    expect(sql).toMatch(
      /GRANT SELECT, INSERT, UPDATE, DELETE ON backup_runs TO pixelated_ehr_app/,
    )
  })

  it('rolls back backup_runs', () => {
    expect(readRollback()).toContain('DROP TABLE IF EXISTS backup_runs;')
  })
})

const sqlTestEnabled = process.env['MIGRATION_037_SQL_TEST'] === '1'

describe.skipIf(!sqlTestEnabled)(
  'migration 037 on a live PostgreSQL schema',
  () => {
    it('applies idempotently, enforces status/checksum constraints, and round-trips rollback', async () => {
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
      const schema = `mig037_${randomUUID().replaceAll('-', '')}`
      const workspaceId = randomUUID()
      const userId = randomUUID()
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
        `)

        const migrationSql = readMigration()
        await client.query(migrationSql)
        await client.query(migrationSql)

        const tables = await client.query<{ table_name: string }>(
          `SELECT table_name
             FROM information_schema.tables
            WHERE table_schema = $1
              AND table_name = 'backup_runs'`,
          [schema],
        )
        expect(tables.rows.map((row) => row.table_name)).toEqual([
          'backup_runs',
        ])

        const indexes = await client.query<{ indexname: string }>(
          `SELECT indexname
             FROM pg_indexes
            WHERE schemaname = $1
              AND tablename = 'backup_runs'`,
          [schema],
        )
        const indexNames = indexes.rows.map((row) => row.indexname)
        expect(indexNames).toContain('idx_backup_runs_workspace_created')
        expect(indexNames).toContain('idx_backup_runs_status_created')

        await client.query(`INSERT INTO workspaces (id) VALUES ($1)`, [
          workspaceId,
        ])
        await client.query(
          `INSERT INTO users (id, workspace_id) VALUES ($1, $2)`,
          [userId, workspaceId],
        )

        const inserted = await client.query<{
          id: string
          status: string
          verification: string
          encryption_algorithm: string
        }>(
          `INSERT INTO backup_runs (workspace_id, requested_by)
           VALUES ($1, $2)
           RETURNING id, status, verification, encryption_algorithm`,
          [workspaceId, userId],
        )
        expect(inserted.rows[0]?.status).toBe('queued')
        expect(inserted.rows[0]?.verification).toBe('pending')
        expect(inserted.rows[0]?.encryption_algorithm).toBe('aes-256-gcm')

        await expect(
          client.query(
            `INSERT INTO backup_runs (workspace_id, status)
             VALUES ($1, 'bogus')`,
            [workspaceId],
          ),
        ).rejects.toMatchObject({ code: '23514' })

        await expect(
          client.query(
            `INSERT INTO backup_runs (workspace_id, sha256)
             VALUES ($1, 'not-a-sha')`,
            [workspaceId],
          ),
        ).rejects.toMatchObject({ code: '23514' })

        await client.query(
          `UPDATE backup_runs
              SET status = 'verified',
                  verification = 'passed',
                  sha256 = $2,
                  size_bytes = 1024,
                  plaintext_size_bytes = 992,
                  storage_provider = 'local',
                  storage_key = 'backups/2026/12/test.dump.enc',
                  verified_at = NOW()
            WHERE id = $1`,
          [inserted.rows[0]?.id, 'a'.repeat(64)],
        )

        await client.query(readRollback())
        const remaining = await client.query<{ table_name: string }>(
          `SELECT table_name
             FROM information_schema.tables
            WHERE table_schema = $1
              AND table_name = 'backup_runs'`,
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
