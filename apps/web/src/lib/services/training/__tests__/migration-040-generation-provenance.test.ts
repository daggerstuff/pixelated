/// <reference types="node" />
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'

import { describe, expect, it } from 'vitest'

const REPO_ROOT = path.resolve(process.cwd())
const MIGRATION_PATH = path.join(
  REPO_ROOT,
  'db/migrations/040_training_generation_provenance.sql',
)
const ROLLBACK_PATH = path.join(
  REPO_ROOT,
  'db/migrations/040_training_generation_provenance.rollback.sql',
)
const SESSION_SCHEMA_PATH = path.join(REPO_ROOT, 'db/session.sql')

const readMigration = (): string => readFileSync(MIGRATION_PATH, 'utf8')
const readRollback = (): string => readFileSync(ROLLBACK_PATH, 'utf8')

describe('migration 040 generation provenance artifacts', () => {
  it('creates the provenance table with kind, target, and model constraints', () => {
    const sql = readMigration()

    expect(sql).toMatch(
      /CREATE TABLE IF NOT EXISTS training_generation_provenance/,
    )
    expect(sql).toMatch(/id UUID PRIMARY KEY/)
    expect(sql).toMatch(/session_id UUID NOT NULL/)
    expect(sql).toMatch(/workspace_id UUID NOT NULL/)
    expect(sql).toMatch(/kind TEXT NOT NULL/)
    expect(sql).toMatch(/CHECK \(kind IN \('client_reply', 'rubric'\)\)/)
    expect(sql).toMatch(/message_id UUID/)
    expect(sql).toMatch(/feedback_id UUID/)
    expect(sql).toMatch(/model TEXT NOT NULL/)
    expect(sql).toMatch(/char_length\(model\) BETWEEN 1 AND 200/)
    expect(sql).toMatch(/attempts INTEGER NOT NULL DEFAULT 1/)
    expect(sql).toMatch(/CHECK \(attempts >= 1\)/)
    expect(sql).toMatch(/created_at TIMESTAMPTZ NOT NULL DEFAULT NOW\(\)/)
    expect(sql).toMatch(
      /FOREIGN KEY \(session_id, workspace_id\)\s+REFERENCES sessions \(id, workspace_id\) ON DELETE CASCADE/,
    )
    expect(sql).toMatch(
      /FOREIGN KEY \(message_id\)\s+REFERENCES training_session_messages \(id\) ON DELETE CASCADE/,
    )
    expect(sql).toMatch(
      /FOREIGN KEY \(feedback_id\)\s+REFERENCES training_session_feedback \(id\) ON DELETE CASCADE/,
    )
    expect(sql).toMatch(
      /kind = 'client_reply' AND message_id IS NOT NULL AND feedback_id IS NULL/,
    )
    expect(sql).toMatch(
      /kind = 'rubric' AND feedback_id IS NOT NULL AND message_id IS NULL/,
    )
  })

  it('creates unique target indexes, lookup indexes, and guarded grants', () => {
    const sql = readMigration()

    expect(sql).toMatch(
      /CREATE UNIQUE INDEX IF NOT EXISTS idx_training_generation_provenance_message\s+ON training_generation_provenance \(message_id\)\s+WHERE message_id IS NOT NULL/,
    )
    expect(sql).toMatch(
      /CREATE UNIQUE INDEX IF NOT EXISTS idx_training_generation_provenance_feedback\s+ON training_generation_provenance \(feedback_id\)\s+WHERE feedback_id IS NOT NULL/,
    )
    expect(sql).toMatch(
      /CREATE INDEX IF NOT EXISTS idx_training_generation_provenance_session_created\s+ON training_generation_provenance \(session_id, created_at\)/,
    )
    expect(sql).toMatch(
      /CREATE INDEX IF NOT EXISTS idx_training_generation_provenance_workspace_kind_created\s+ON training_generation_provenance \(workspace_id, kind, created_at\)/,
    )
    expect(sql).toMatch(
      /IF EXISTS \(SELECT 1 FROM pg_roles WHERE rolname = 'pixelated_ehr_app'\)/,
    )
    expect(sql).toMatch(
      /REVOKE UPDATE, DELETE ON training_generation_provenance FROM pixelated_ehr_app/,
    )
    expect(sql).toMatch(
      /GRANT SELECT, INSERT ON training_generation_provenance TO pixelated_ehr_app/,
    )
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT);/m)
  })

  it('keeps db/session.sql aligned with the provenance table', () => {
    const sql = readFileSync(SESSION_SCHEMA_PATH, 'utf8')

    expect(sql).toMatch(
      /CREATE TABLE IF NOT EXISTS training_generation_provenance/,
    )
    expect(sql).toMatch(
      /CONSTRAINT training_generation_provenance_target_check CHECK/,
    )
    expect(sql).toMatch(
      /CREATE UNIQUE INDEX IF NOT EXISTS idx_training_generation_provenance_message/,
    )
    expect(sql).toMatch(
      /CREATE INDEX IF NOT EXISTS idx_training_generation_provenance_workspace_kind_created/,
    )
  })

  it('rolls back by dropping the provenance table', () => {
    const rollback = readRollback()

    expect(rollback).toContain(
      'DROP TABLE IF EXISTS training_generation_provenance',
    )
  })
})

const sqlTestEnabled = process.env['MIGRATION_040_SQL_TEST'] === '1'

describe.skipIf(!sqlTestEnabled)(
  'migration 040 on a live PostgreSQL schema',
  () => {
    it('applies idempotently, enforces targets and uniqueness, cascades, enforces grants, and round-trips rollback', async () => {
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
      const schema = `mig040_${randomUUID().replaceAll('-', '')}`
      await client.connect()
      try {
        await client.query(`CREATE SCHEMA ${schema}`)
        await client.query(`SET search_path TO ${schema}`)
        await client.query(`
          CREATE TABLE sessions (
            id UUID PRIMARY KEY,
            workspace_id UUID NOT NULL,
            UNIQUE (id, workspace_id)
          );
          CREATE TABLE training_session_messages (
            id UUID PRIMARY KEY,
            session_id UUID NOT NULL REFERENCES sessions(id) ON DELETE CASCADE
          );
          CREATE TABLE training_session_feedback (
            id UUID PRIMARY KEY,
            session_id UUID NOT NULL REFERENCES sessions(id) ON DELETE CASCADE
          );
        `)

        const migrationSql = readMigration()
        await client.query(migrationSql)
        await client.query(migrationSql)

        const workspaceId = randomUUID()
        const sessionId = randomUUID()
        const messageId = randomUUID()
        const feedbackId = randomUUID()
        const secondMessageId = randomUUID()
        await client.query(
          `INSERT INTO sessions (id, workspace_id) VALUES ($1, $2)`,
          [sessionId, workspaceId],
        )
        await client.query(
          `INSERT INTO training_session_messages (id, session_id) VALUES
             ($1, $3), ($2, $3)`,
          [messageId, secondMessageId, sessionId],
        )
        await client.query(
          `INSERT INTO training_session_feedback (id, session_id) VALUES ($1, $2)`,
          [feedbackId, sessionId],
        )

        const clientProvenanceId = randomUUID()
        await client.query(
          `INSERT INTO training_generation_provenance
             (id, session_id, workspace_id, kind, message_id, feedback_id, model, attempts)
           VALUES ($1, $2, $3, 'client_reply', $4, NULL, 'training-double', 1)`,
          [clientProvenanceId, sessionId, workspaceId, messageId],
        )
        const rubricProvenanceId = randomUUID()
        await client.query(
          `INSERT INTO training_generation_provenance
             (id, session_id, workspace_id, kind, message_id, feedback_id, model, attempts)
           VALUES ($1, $2, $3, 'rubric', NULL, $4, 'training-double', 2)`,
          [rubricProvenanceId, sessionId, workspaceId, feedbackId],
        )

        await expect(
          client.query(
            `INSERT INTO training_generation_provenance
               (id, session_id, workspace_id, kind, message_id, feedback_id, model)
             VALUES ($1, $2, $3, 'client_reply', NULL, NULL, 'training-double')`,
            [randomUUID(), sessionId, workspaceId],
          ),
        ).rejects.toThrow(/training_generation_provenance_target_check/)

        await expect(
          client.query(
            `INSERT INTO training_generation_provenance
               (id, session_id, workspace_id, kind, message_id, feedback_id, model)
             VALUES ($1, $2, $3, 'rubric', $4, $5, 'training-double')`,
            [randomUUID(), sessionId, workspaceId, messageId, feedbackId],
          ),
        ).rejects.toThrow(/training_generation_provenance_target_check/)

        await expect(
          client.query(
            `INSERT INTO training_generation_provenance
               (id, session_id, workspace_id, kind, message_id, feedback_id, model)
             VALUES ($1, $2, $3, 'client_reply', $4, NULL, 'training-double')`,
            [randomUUID(), sessionId, workspaceId, messageId],
          ),
        ).rejects.toThrow(/idx_training_generation_provenance_message/)

        await expect(
          client.query(
            `INSERT INTO training_generation_provenance
               (id, session_id, workspace_id, kind, message_id, feedback_id, model)
             VALUES ($1, $2, $3, 'rubric', NULL, $4, 'training-double')`,
            [randomUUID(), sessionId, workspaceId, feedbackId],
          ),
        ).rejects.toThrow(/idx_training_generation_provenance_feedback/)

        await expect(
          client.query(
            `INSERT INTO training_generation_provenance
               (id, session_id, workspace_id, kind, message_id, feedback_id, model)
             VALUES ($1, $2, $3, 'client_reply', $4, NULL, 'training-double')`,
            [randomUUID(), sessionId, randomUUID(), secondMessageId],
          ),
        ).rejects.toThrow(
          /training_generation_provenance_session_workspace_fkey/,
        )

        await expect(
          client.query(
            `INSERT INTO training_generation_provenance
               (id, session_id, workspace_id, kind, message_id, feedback_id, model)
             VALUES ($1, $2, $3, 'other', $4, NULL, 'training-double')`,
            [randomUUID(), sessionId, workspaceId, messageId],
          ),
        ).rejects.toThrow(/training_generation_provenance_kind_check/)

        await expect(
          client.query(
            `INSERT INTO training_generation_provenance
               (id, session_id, workspace_id, kind, message_id, feedback_id, model)
             VALUES ($1, $2, $3, 'client_reply', $4, NULL, '')`,
            [randomUUID(), sessionId, workspaceId, secondMessageId],
          ),
        ).rejects.toThrow(/training_generation_provenance_model_check/)

        await expect(
          client.query(
            `INSERT INTO training_generation_provenance
               (id, session_id, workspace_id, kind, message_id, feedback_id, model, attempts)
             VALUES ($1, $2, $3, 'client_reply', $4, NULL, 'training-double', 0)`,
            [randomUUID(), sessionId, workspaceId, secondMessageId],
          ),
        ).rejects.toThrow(/training_generation_provenance_attempts_check/)

        const role = await client.query<{ present: boolean }>(
          `SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pixelated_ehr_app') AS present`,
        )
        if (role.rows[0]?.present) {
          const privileges = await client.query<{
            can_select: boolean
            can_insert: boolean
            can_update: boolean
            can_delete: boolean
          }>(
            `SELECT
               has_table_privilege('pixelated_ehr_app', 'training_generation_provenance', 'SELECT') AS can_select,
               has_table_privilege('pixelated_ehr_app', 'training_generation_provenance', 'INSERT') AS can_insert,
               has_table_privilege('pixelated_ehr_app', 'training_generation_provenance', 'UPDATE') AS can_update,
               has_table_privilege('pixelated_ehr_app', 'training_generation_provenance', 'DELETE') AS can_delete`,
          )
          expect(privileges.rows[0]).toEqual({
            can_select: true,
            can_insert: true,
            can_update: false,
            can_delete: false,
          })
        }

        await client.query(
          `DELETE FROM training_session_messages WHERE id = $1`,
          [messageId],
        )
        const afterMessageDelete = await client.query<{ count: string }>(
          `SELECT COUNT(*) AS count FROM training_generation_provenance`,
        )
        expect(afterMessageDelete.rows[0]?.count).toBe('1')

        await client.query(
          `DELETE FROM training_session_feedback WHERE id = $1`,
          [feedbackId],
        )
        const afterFeedbackDelete = await client.query<{ count: string }>(
          `SELECT COUNT(*) AS count FROM training_generation_provenance`,
        )
        expect(afterFeedbackDelete.rows[0]?.count).toBe('0')

        await client.query(
          `INSERT INTO training_generation_provenance
             (id, session_id, workspace_id, kind, message_id, feedback_id, model, attempts)
           VALUES ($1, $2, $3, 'client_reply', $4, NULL, 'training-double', 1)`,
          [randomUUID(), sessionId, workspaceId, secondMessageId],
        )
        await client.query(`DELETE FROM sessions WHERE id = $1`, [sessionId])
        const afterSessionDelete = await client.query<{ count: string }>(
          `SELECT COUNT(*) AS count FROM training_generation_provenance`,
        )
        expect(afterSessionDelete.rows[0]?.count).toBe('0')

        await client.query(readRollback())
        const afterRollback = await client.query<{ present: string | null }>(
          `SELECT to_regclass('training_generation_provenance')::text AS present`,
        )
        expect(afterRollback.rows[0]?.present).toBeNull()

        await client.query(migrationSql)
        const afterReapply = await client.query<{ present: string | null }>(
          `SELECT to_regclass('training_generation_provenance')::text AS present`,
        )
        expect(afterReapply.rows[0]?.present).toBe(
          'training_generation_provenance',
        )
      } finally {
        await client
          .query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
          .catch(() => undefined)
        await client.end()
      }
    })
  },
)
