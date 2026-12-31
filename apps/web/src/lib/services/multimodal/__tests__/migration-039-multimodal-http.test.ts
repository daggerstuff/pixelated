/// <reference types="node" />
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'

import { describe, expect, it } from 'vitest'

const REPO_ROOT = path.resolve(process.cwd())
const BASE_MIGRATION_PATH = path.join(
  REPO_ROOT,
  'db/migrations/006_add_multimodal_audio.sql',
)
const MIGRATION_PATH = path.join(
  REPO_ROOT,
  'db/migrations/039_multimodal_http.sql',
)
const ROLLBACK_PATH = path.join(
  REPO_ROOT,
  'db/migrations/039_multimodal_http.rollback.sql',
)

const readMigration = (): string => readFileSync(MIGRATION_PATH, 'utf8')
const readRollback = (): string => readFileSync(ROLLBACK_PATH, 'utf8')

describe('migration 039 multimodal HTTP artifacts', () => {
  it('extends audio_recordings with workspace, uploader, status, hash, and error columns', () => {
    const sql = readMigration()

    expect(sql).toMatch(/ALTER TABLE audio_recordings/)
    expect(sql).toMatch(
      /ADD COLUMN IF NOT EXISTS workspace_id UUID\s+REFERENCES workspaces\(id\) ON DELETE CASCADE/,
    )
    expect(sql).toMatch(
      /ADD COLUMN IF NOT EXISTS uploaded_by UUID\s+REFERENCES users\(id\) ON DELETE SET NULL/,
    )
    expect(sql).toMatch(
      /ADD COLUMN IF NOT EXISTS status VARCHAR\(16\) NOT NULL DEFAULT 'uploaded'\s+CHECK \(status IN \('uploaded', 'processing', 'completed', 'failed'\)\)/,
    )
    expect(sql).toMatch(/ADD COLUMN IF NOT EXISTS sha256 CHAR\(64\)/)
    expect(sql).toMatch(/ADD COLUMN IF NOT EXISTS error_code TEXT/)
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT);/m)
  })

  it('extends transcriptions and multimodal_fusion_results', () => {
    const sql = readMigration()

    expect(sql).toMatch(/ALTER TABLE transcriptions/)
    expect(sql).toMatch(
      /ADD COLUMN IF NOT EXISTS status VARCHAR\(16\) NOT NULL DEFAULT 'completed'\s+CHECK \(status IN \('pending', 'processing', 'completed', 'failed'\)\)/,
    )
    expect(sql).toMatch(/ADD COLUMN IF NOT EXISTS error_code TEXT/)
    expect(sql).toMatch(/ADD COLUMN IF NOT EXISTS error_message TEXT/)
    expect(sql).toMatch(/ADD COLUMN IF NOT EXISTS request_id TEXT/)
    expect(sql).toMatch(/ALTER TABLE multimodal_fusion_results/)
    expect(sql).toMatch(
      /ADD COLUMN IF NOT EXISTS workspace_id UUID\s+REFERENCES workspaces\(id\) ON DELETE CASCADE/,
    )
  })

  it('indexes workspace lookups and grants the app role behind an existence guard', () => {
    const sql = readMigration()

    expect(sql).toMatch(
      /CREATE INDEX IF NOT EXISTS idx_audio_recordings_workspace_created\s+ON audio_recordings \(workspace_id, created_at DESC\)/,
    )
    expect(sql).toMatch(
      /CREATE INDEX IF NOT EXISTS idx_audio_recordings_workspace_session\s+ON audio_recordings \(workspace_id, session_id\)/,
    )
    expect(sql).toMatch(
      /CREATE INDEX IF NOT EXISTS idx_audio_recordings_sha256\s+ON audio_recordings \(sha256\)/,
    )
    expect(sql).toMatch(
      /CREATE INDEX IF NOT EXISTS idx_transcriptions_recording_created\s+ON transcriptions \(audio_recording_id, created_at DESC\)/,
    )
    expect(sql).toMatch(
      /CREATE INDEX IF NOT EXISTS idx_fusion_workspace_created\s+ON multimodal_fusion_results \(workspace_id, created_at DESC\)/,
    )
    expect(sql).toMatch(
      /IF EXISTS \(SELECT 1 FROM pg_roles WHERE rolname = 'pixelated_ehr_app'\)/,
    )
    expect(sql).toMatch(
      /GRANT SELECT, INSERT, UPDATE, DELETE\s+ON audio_recordings, transcriptions, multimodal_fusion_results\s+TO pixelated_ehr_app/,
    )
  })

  it('rolls back the added columns and indexes', () => {
    const rollback = readRollback()

    expect(rollback).toContain(
      'DROP INDEX IF EXISTS idx_audio_recordings_workspace_created;',
    )
    expect(rollback).toContain('ALTER TABLE multimodal_fusion_results')
    expect(rollback).toMatch(/DROP COLUMN IF EXISTS workspace_id\s*;/)
    expect(rollback).toMatch(/DROP COLUMN IF EXISTS sha256\s*[,;]/)
    expect(rollback).toMatch(/DROP COLUMN IF EXISTS request_id\s*[,;]/)
  })
})

const sqlTestEnabled = process.env['MIGRATION_039_SQL_TEST'] === '1'

describe.skipIf(!sqlTestEnabled)(
  'migration 039 on a live PostgreSQL schema',
  () => {
    it('applies idempotently, backfills legacy rows, enforces constraints, and round-trips rollback', async () => {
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
      const schema = `mig039_${randomUUID().replaceAll('-', '')}`
      const workspaceId = randomUUID()
      const userId = randomUUID()
      const sessionId = randomUUID()
      const legacyRecordingId = randomUUID()
      const legacyFusionId = randomUUID()
      await client.connect()
      try {
        await client.query(`CREATE SCHEMA ${schema}`)
        await client.query(`SET search_path TO ${schema}`)
        await client.query(`
          CREATE TABLE workspaces (id UUID PRIMARY KEY);
          CREATE TABLE users (
            id UUID PRIMARY KEY,
            workspace_id UUID REFERENCES workspaces(id)
          );
          CREATE TABLE sessions (
            id UUID PRIMARY KEY,
            workspace_id UUID REFERENCES workspaces(id)
          );
        `)
        await client.query(readFileSync(BASE_MIGRATION_PATH, 'utf8'))

        await client.query(`INSERT INTO workspaces (id) VALUES ($1)`, [
          workspaceId,
        ])
        await client.query(
          `INSERT INTO users (id, workspace_id) VALUES ($1, $2)`,
          [userId, workspaceId],
        )
        await client.query(
          `INSERT INTO sessions (id, workspace_id) VALUES ($1, $2)`,
          [sessionId, workspaceId],
        )
        await client.query(
          `INSERT INTO audio_recordings (id, session_id, user_id, mime_type, size_bytes)
           VALUES ($1, $2, $3, 'audio/webm', 4)`,
          [legacyRecordingId, sessionId, userId],
        )
        await client.query(
          `INSERT INTO multimodal_fusion_results (id, session_id, audio_recording_id)
           VALUES ($1, $2, $3)`,
          [legacyFusionId, sessionId, legacyRecordingId],
        )

        const migrationSql = readMigration()
        await client.query(migrationSql)
        await client.query(migrationSql)

        const columns = await client.query<{
          table_name: string
          column_name: string
        }>(
          `SELECT table_name, column_name
             FROM information_schema.columns
            WHERE table_schema = $1
              AND table_name IN ('audio_recordings', 'transcriptions', 'multimodal_fusion_results')`,
          [schema],
        )
        const columnSet = new Set(
          columns.rows.map((row) => `${row.table_name}.${row.column_name}`),
        )
        for (const expected of [
          'audio_recordings.workspace_id',
          'audio_recordings.uploaded_by',
          'audio_recordings.status',
          'audio_recordings.sha256',
          'audio_recordings.error_code',
          'transcriptions.status',
          'transcriptions.error_code',
          'transcriptions.error_message',
          'transcriptions.request_id',
          'multimodal_fusion_results.workspace_id',
        ]) {
          expect(columnSet.has(expected), `missing ${expected}`).toBe(true)
        }

        const indexes = await client.query<{ indexname: string }>(
          `SELECT indexname
             FROM pg_indexes
            WHERE schemaname = $1`,
          [schema],
        )
        const indexNames = indexes.rows.map((row) => row.indexname)
        expect(indexNames).toContain('idx_audio_recordings_workspace_created')
        expect(indexNames).toContain('idx_audio_recordings_workspace_session')
        expect(indexNames).toContain('idx_audio_recordings_sha256')
        expect(indexNames).toContain('idx_transcriptions_recording_created')
        expect(indexNames).toContain('idx_fusion_workspace_created')

        const backfilledRecording = await client.query<{
          workspace_id: string | null
          status: string
        }>(`SELECT workspace_id, status FROM audio_recordings WHERE id = $1`, [
          legacyRecordingId,
        ])
        expect(backfilledRecording.rows[0]).toEqual({
          workspace_id: workspaceId,
          status: 'uploaded',
        })
        const backfilledFusion = await client.query<{
          workspace_id: string | null
        }>(`SELECT workspace_id FROM multimodal_fusion_results WHERE id = $1`, [
          legacyFusionId,
        ])
        expect(backfilledFusion.rows[0]?.workspace_id).toBe(workspaceId)

        const inserted = await client.query<{
          id: string
          status: string
          sha256: string
        }>(
          `INSERT INTO audio_recordings
             (workspace_id, uploaded_by, user_id, status, sha256, mime_type, size_bytes, storage_path)
           VALUES ($1, $2, $2, 'uploaded', $3, 'audio/webm', 4, 'audio/test.webm')
           RETURNING id, status, sha256`,
          [workspaceId, userId, 'a'.repeat(64)],
        )
        expect(inserted.rows[0]?.status).toBe('uploaded')
        expect(inserted.rows[0]?.sha256).toBe('a'.repeat(64))

        await expect(
          client.query(
            `INSERT INTO audio_recordings (workspace_id, status)
             VALUES ($1, 'bogus')`,
            [workspaceId],
          ),
        ).rejects.toMatchObject({ code: '23514' })
        await expect(
          client.query(
            `INSERT INTO audio_recordings (workspace_id, sha256)
             VALUES ($1, 'not-a-sha')`,
            [workspaceId],
          ),
        ).rejects.toMatchObject({ code: '23514' })
        await expect(
          client.query(
            `INSERT INTO transcriptions (audio_recording_id, status)
             VALUES ($1, 'bogus')`,
            [inserted.rows[0]?.id],
          ),
        ).rejects.toMatchObject({ code: '23514' })

        await client.query(readRollback())
        const remaining = await client.query<{
          table_name: string
          column_name: string
        }>(
          `SELECT table_name, column_name
             FROM information_schema.columns
            WHERE table_schema = $1
              AND table_name IN ('audio_recordings', 'transcriptions', 'multimodal_fusion_results')
              AND column_name IN ('workspace_id', 'uploaded_by', 'status', 'sha256', 'error_code', 'error_message', 'request_id')`,
          [schema],
        )
        expect(remaining.rows).toEqual([])

        await client.query(migrationSql)
        const reapplied = await client.query<{ count: string }>(
          `SELECT count(*)::text AS count
             FROM information_schema.columns
            WHERE table_schema = $1
              AND table_name = 'audio_recordings'
              AND column_name = 'workspace_id'`,
          [schema],
        )
        expect(reapplied.rows[0]?.count).toBe('1')
      } finally {
        await client
          .query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
          .catch(() => {})
        await client.end().catch(() => {})
      }
    })
  },
)
