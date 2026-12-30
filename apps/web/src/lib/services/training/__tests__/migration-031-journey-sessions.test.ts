/// <reference types="node" />
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'

import { describe, expect, it } from 'vitest'

const REPO_ROOT = path.resolve(process.cwd())
const MIGRATION_PATH = path.join(
  REPO_ROOT,
  'db/migrations/031_training_journey_sessions.sql',
)
const ROLLBACK_PATH = path.join(
  REPO_ROOT,
  'db/migrations/031_training_journey_sessions.rollback.sql',
)
const SESSION_SCHEMA_PATH = path.join(REPO_ROOT, 'db/session.sql')

const readMigration = (): string => readFileSync(MIGRATION_PATH, 'utf8')
const readRollback = (): string => readFileSync(ROLLBACK_PATH, 'utf8')
const readSessionSchema = (): string =>
  readFileSync(SESSION_SCHEMA_PATH, 'utf8')

describe('migration 031 journey session artifacts', () => {
  it('adds the journey session columns, attempt-chain trigger, and indexes', () => {
    const sql = readMigration()

    expect(sql).toMatch(
      /ADD COLUMN IF NOT EXISTS workspace_id UUID REFERENCES workspaces\(id\)/,
    )
    expect(sql).toMatch(/ADD COLUMN IF NOT EXISTS scenario_id TEXT/)
    expect(sql).toMatch(/ADD COLUMN IF NOT EXISTS scenario_version TEXT/)
    expect(sql).toMatch(
      /ADD COLUMN IF NOT EXISTS attempt_number INTEGER NOT NULL DEFAULT 1/,
    )
    expect(sql).toMatch(
      /ADD COLUMN IF NOT EXISTS parent_session_id UUID REFERENCES sessions\(id\)/,
    )
    expect(sql).toMatch(
      /CREATE OR REPLACE FUNCTION enforce_sessions_attempt_chain/,
    )
    expect(sql).toMatch(/CREATE TRIGGER enforce_sessions_attempt_chain/)
    expect(sql).toMatch(/idx_sessions_workspace_id/)
    expect(sql).toMatch(/idx_sessions_therapist_id/)
    expect(sql).toMatch(/idx_sessions_scenario_id/)
    expect(sql).toMatch(/idx_sessions_parent_session_id/)
    expect(sql).toMatch(/ARRAY\['practice', 'synthetic'\]/)
    expect(sql).toMatch(/jsonb_typeof\(context->flag\.key\)/)
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT);/m)
  })

  it('repairs a same-named non-unique parent index instead of skipping on collision', () => {
    const sql = readMigration()

    expect(sql).toMatch(/indisunique/)
    expect(sql).toMatch(/DROP INDEX IF EXISTS idx_sessions_parent_session_id/)
  })

  it('rolls back every object added by migration 031', () => {
    const rollback = readRollback()

    for (const object of [
      'DROP TRIGGER IF EXISTS enforce_sessions_attempt_chain',
      'DROP FUNCTION IF EXISTS enforce_sessions_attempt_chain',
      'DROP INDEX IF EXISTS idx_sessions_parent_session_id',
      'DROP INDEX IF EXISTS idx_sessions_scenario_id',
      'DROP INDEX IF EXISTS idx_sessions_therapist_id',
      'DROP INDEX IF EXISTS idx_sessions_workspace_id',
      'DROP COLUMN IF EXISTS parent_session_id',
      'DROP COLUMN IF EXISTS attempt_number',
      'DROP COLUMN IF EXISTS scenario_version',
      'DROP COLUMN IF EXISTS scenario_id',
      'DROP COLUMN IF EXISTS workspace_id',
    ]) {
      expect(rollback).toContain(object)
    }
  })

  it('keeps db/session.sql aligned with the migrated sessions schema', () => {
    const schema = readSessionSchema()

    expect(schema).toContain(
      'workspace_id UUID NOT NULL REFERENCES workspaces(id)',
    )
    expect(schema).toContain('scenario_id TEXT')
    expect(schema).toContain('scenario_version TEXT')
    expect(schema).toContain('attempt_number INTEGER NOT NULL DEFAULT 1')
    expect(schema).toContain(
      'CONSTRAINT sessions_attempt_number_check CHECK (attempt_number >= 1)',
    )
    expect(schema).toContain('parent_session_id UUID REFERENCES sessions(id)')
    expect(schema).toMatch(
      /CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_parent_session_id\s+ON sessions \(parent_session_id\)\s+WHERE parent_session_id IS NOT NULL/,
    )
    expect(schema).toMatch(
      /CREATE OR REPLACE FUNCTION normalize_sessions_synthetic/,
    )
    expect(schema).toMatch(
      /DROP TRIGGER IF EXISTS normalize_sessions_synthetic ON sessions;\s+CREATE TRIGGER normalize_sessions_synthetic/,
    )
    expect(schema).toMatch(
      /CREATE OR REPLACE FUNCTION enforce_sessions_attempt_chain/,
    )
    expect(schema).toMatch(
      /DROP TRIGGER IF EXISTS enforce_sessions_attempt_chain ON sessions;\s+CREATE TRIGGER enforce_sessions_attempt_chain/,
    )
    expect(schema).toContain('training_session_messages')
    expect(schema).toMatch(/db\/migrations\/ is the authoritative/)
    expect(schema).toMatch(
      /reconcile any change here with the matching migration/,
    )
    expect(schema).not.toMatch(
      /attempt-chain trigger and indexes mirrored below/,
    )
  })
})

const sqlTestEnabled = process.env['MIGRATION_031_SQL_TEST'] === '1'

describe.skipIf(!sqlTestEnabled)(
  'migration 031 on a live PostgreSQL schema',
  () => {
    it('backfills, enforces attempt chains, normalizes practice and legacy synthetic context, and round-trips rollback', async () => {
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
      const schema = `mig031_${randomUUID().replaceAll('-', '')}`
      await client.connect()
      try {
        await client.query(`CREATE SCHEMA ${schema}`)
        await client.query(`SET search_path TO ${schema}`)
        await client.query(`
            CREATE TABLE workspaces (
              id UUID PRIMARY KEY,
              slug TEXT NOT NULL
            );
            CREATE TABLE users (
              id UUID PRIMARY KEY,
              workspace_id UUID NOT NULL REFERENCES workspaces(id)
            );
            CREATE TABLE sessions (
              id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
              therapist_id UUID NOT NULL REFERENCES users(id),
              client_id UUID,
              session_type VARCHAR(50) DEFAULT 'individual',
              context JSONB,
              state VARCHAR(20) DEFAULT 'active',
              started_at TIMESTAMPTZ DEFAULT NOW(),
              ended_at TIMESTAMPTZ,
              summary TEXT,
              parent_session_id UUID REFERENCES sessions(id),
              created_at TIMESTAMPTZ DEFAULT NOW(),
              updated_at TIMESTAMPTZ DEFAULT NOW()
            );
            -- Legacy db/session.sql created a non-unique index with this name;
            -- migration 031 must replace it, not skip on the name collision.
            CREATE INDEX idx_sessions_parent_session_id
              ON sessions (parent_session_id);
          `)

        const w1 = randomUUID()
        const w2 = randomUUID()
        const u1 = randomUUID()
        const u2 = randomUUID()
        const u3 = randomUUID()
        const s1 = randomUUID()
        const s2 = randomUUID()
        await client.query(
          `INSERT INTO workspaces (id, slug) VALUES ($1, 'w1'), ($2, 'w2')`,
          [w1, w2],
        )
        await client.query(
          `INSERT INTO users (id, workspace_id) VALUES ($1, $2), ($3, $4), ($5, $2)`,
          [u1, w1, u2, w2, u3],
        )
        await client.query(
          `INSERT INTO sessions (id, therapist_id, context)
             VALUES ($1, $2, '{"synthetic":true,"note":"boolean"}'::jsonb),
                    ($3, $4, '{"practice":"true","note":"string"}'::jsonb)`,
          [s1, u1, s2, u2],
        )

        const migrationSql = readMigration()
        await client.query(migrationSql)

        const seeded = await client.query<{
          id: string
          workspace_id: string
          attempt_number: number
          parent_session_id: string | null
          synthetic_type: string | null
          synthetic_value: boolean | null
          practice_type: string | null
          practice_value: boolean | null
        }>(
          `SELECT id, workspace_id, attempt_number, parent_session_id,
                    jsonb_typeof(context->'synthetic') AS synthetic_type,
                    (context->>'synthetic')::boolean AS synthetic_value,
                    jsonb_typeof(context->'practice') AS practice_type,
                    (context->>'practice')::boolean AS practice_value
             FROM sessions
             ORDER BY id`,
        )
        const byId = new Map(seeded.rows.map((row) => [row.id, row]))
        expect(byId.get(s1)).toMatchObject({
          workspace_id: w1,
          attempt_number: 1,
          parent_session_id: null,
          synthetic_type: 'boolean',
          synthetic_value: true,
          practice_type: null,
          practice_value: null,
        })
        expect(byId.get(s2)).toMatchObject({
          workspace_id: w2,
          attempt_number: 1,
          parent_session_id: null,
          synthetic_type: null,
          synthetic_value: null,
          practice_type: 'boolean',
          practice_value: true,
        })

        const nullable = await client.query<{
          column_name: string
          is_nullable: string
          column_default: string | null
        }>(
          `SELECT column_name, is_nullable, column_default
             FROM information_schema.columns
             WHERE table_schema = $1
               AND table_name = 'sessions'
               AND column_name IN ('workspace_id', 'attempt_number')`,
          [schema],
        )
        expect(nullable.rows).toEqual(
          expect.arrayContaining([
            {
              column_name: 'workspace_id',
              is_nullable: 'NO',
              column_default: null,
            },
            {
              column_name: 'attempt_number',
              is_nullable: 'NO',
              column_default: '1',
            },
          ]),
        )

        const indexes = await client.query<{ indexname: string }>(
          `SELECT indexname
             FROM pg_indexes
             WHERE schemaname = $1 AND tablename = 'sessions'`,
          [schema],
        )
        expect(indexes.rows.map((row) => row.indexname)).toEqual(
          expect.arrayContaining([
            'idx_sessions_workspace_id',
            'idx_sessions_therapist_id',
            'idx_sessions_scenario_id',
            'idx_sessions_parent_session_id',
          ]),
        )

        const parentIndex = await client.query<{
          indisunique: boolean
          indpred: string | null
        }>(
          `SELECT i.indisunique,
                  pg_get_expr(i.indpred, i.indrelid) AS indpred
             FROM pg_index i
             JOIN pg_class c ON c.oid = i.indexrelid
             JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = $1
              AND c.relname = 'idx_sessions_parent_session_id'`,
          [schema],
        )
        expect(parentIndex.rows[0]).toEqual({
          indisunique: true,
          indpred: '(parent_session_id IS NOT NULL)',
        })

        await client.query(
          `UPDATE sessions
             SET scenario_id = 'synthetic-meeting-discomfort',
                 scenario_version = 'v1'
             WHERE id = $1`,
          [s1],
        )

        const root3 = randomUUID()
        await client.query(
          `INSERT INTO sessions (id, therapist_id, workspace_id, scenario_id, scenario_version, context)
             VALUES ($1, $2, $3, 'synthetic-meeting-discomfort', 'v1', '{"practice":"true"}'::jsonb)`,
          [root3, u1, w1],
        )
        const normalizedNew = await client.query<{
          practice_type: string
          attempt_number: number
        }>(
          `SELECT jsonb_typeof(context->'practice') AS practice_type,
                    attempt_number
             FROM sessions WHERE id = $1`,
          [root3],
        )
        expect(normalizedNew.rows[0]).toEqual({
          practice_type: 'boolean',
          attempt_number: 1,
        })

        const child1 = randomUUID()
        await client.query(
          `INSERT INTO sessions (id, therapist_id, workspace_id, scenario_id, scenario_version, attempt_number, parent_session_id)
             VALUES ($1, $2, $3, 'synthetic-meeting-discomfort', 'v1', 2, $4)`,
          [child1, u1, w1, s1],
        )
        const child2 = randomUUID()
        await client.query(
          `INSERT INTO sessions (id, therapist_id, workspace_id, scenario_id, scenario_version, attempt_number, parent_session_id)
             VALUES ($1, $2, $3, 'synthetic-meeting-discomfort', 'v1', 3, $4)`,
          [child2, u1, w1, child1],
        )

        const insertSession = (
          id: string,
          therapistId: string,
          workspaceId: string,
          scenarioId: string,
          scenarioVersion: string,
          attemptNumber: number,
          parentId: string | null,
        ) => ({
          sql: `INSERT INTO sessions (id, therapist_id, workspace_id, scenario_id, scenario_version, attempt_number, parent_session_id)
                  VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          params: [
            id,
            therapistId,
            workspaceId,
            scenarioId,
            scenarioVersion,
            attemptNumber,
            parentId,
          ],
        })

        const rejected = [
          insertSession(
            randomUUID(),
            u1,
            w1,
            'synthetic-meeting-discomfort',
            'v1',
            2,
            null,
          ),
          insertSession(
            randomUUID(),
            u1,
            w1,
            'synthetic-meeting-discomfort',
            'v1',
            3,
            s1,
          ),
          insertSession(
            randomUUID(),
            u3,
            w1,
            'synthetic-meeting-discomfort',
            'v1',
            2,
            s1,
          ),
          insertSession(
            randomUUID(),
            u1,
            w2,
            'synthetic-meeting-discomfort',
            'v1',
            2,
            s1,
          ),
          insertSession(
            randomUUID(),
            u1,
            w1,
            'synthetic-missed-goal',
            'v1',
            2,
            s1,
          ),
          insertSession(
            randomUUID(),
            u1,
            w1,
            'synthetic-meeting-discomfort',
            'v2',
            2,
            s1,
          ),
        ]
        for (const statement of rejected) {
          await expect(
            client.query(statement.sql, statement.params),
          ).rejects.toMatchObject({ code: '23514' })
        }

        const duplicateChild = insertSession(
          randomUUID(),
          u1,
          w1,
          'synthetic-meeting-discomfort',
          'v1',
          2,
          s1,
        )
        await expect(
          client.query(duplicateChild.sql, duplicateChild.params),
        ).rejects.toMatchObject({ code: '23505' })

        const selfId = randomUUID()
        await expect(
          client.query(
            `INSERT INTO sessions (id, therapist_id, workspace_id, attempt_number, parent_session_id)
               VALUES ($1, $2, $3, 2, $1)`,
            [selfId, u1, w1],
          ),
        ).rejects.toMatchObject({ code: '23514' })

        await expect(
          client.query(
            `UPDATE sessions SET scenario_id = 'synthetic-asking-help' WHERE id = $1`,
            [s1],
          ),
        ).rejects.toMatchObject({ code: '23514' })

        const rollbackSql = readRollback()
        await client.query(rollbackSql)

        const remainingColumns = await client.query<{ column_name: string }>(
          `SELECT column_name
             FROM information_schema.columns
             WHERE table_schema = $1
               AND table_name = 'sessions'
               AND column_name IN ('workspace_id', 'scenario_id', 'scenario_version', 'attempt_number', 'parent_session_id')`,
          [schema],
        )
        expect(remainingColumns.rows).toEqual([])

        const remainingIndexes = await client.query<{ indexname: string }>(
          `SELECT indexname
             FROM pg_indexes
             WHERE schemaname = $1
               AND indexname IN ('idx_sessions_workspace_id', 'idx_sessions_therapist_id', 'idx_sessions_scenario_id', 'idx_sessions_parent_session_id')`,
          [schema],
        )
        expect(remainingIndexes.rows).toEqual([])

        const remainingTriggers = await client.query<{ tgname: string }>(
          `SELECT t.tgname
             FROM pg_trigger t
             JOIN pg_class c ON c.oid = t.tgrelid
             JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = $1
               AND t.tgname IN ('enforce_sessions_attempt_chain', 'normalize_sessions_synthetic')`,
          [schema],
        )
        expect(remainingTriggers.rows).toEqual([])

        await client.query(migrationSql)

        const reapplied = await client.query<{
          null_workspaces: string
          min_attempt: number
          synthetic_types: string
          practice_types: string
        }>(
          `SELECT count(*) FILTER (WHERE workspace_id IS NULL) AS null_workspaces,
                    min(attempt_number) AS min_attempt,
                    string_agg(DISTINCT jsonb_typeof(context->'synthetic'), ',') AS synthetic_types,
                    string_agg(DISTINCT jsonb_typeof(context->'practice'), ',') AS practice_types
             FROM sessions`,
        )
        expect(reapplied.rows[0]).toEqual({
          null_workspaces: '0',
          min_attempt: 1,
          synthetic_types: 'boolean',
          practice_types: 'boolean',
        })
      } finally {
        await client.query('SET search_path TO public').catch(() => undefined)
        await client
          .query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
          .catch(() => undefined)
        await client.end()
      }
    }, 30000)

    it('rejects duplicate-parent attempts when db/session.sql bootstraps first', async () => {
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
      const schema = `mig031boot_${randomUUID().replaceAll('-', '')}`
      await client.connect()
      try {
        await client.query(`CREATE SCHEMA ${schema}`)
        await client.query(`SET search_path TO ${schema}`)
        await client.query(readSessionSchema())
        await client.query(readMigration())

        const nullable = await client.query<{
          column_name: string
          is_nullable: string
        }>(
          `SELECT column_name, is_nullable
             FROM information_schema.columns
             WHERE table_schema = $1
               AND table_name = 'sessions'
               AND column_name = 'workspace_id'`,
          [schema],
        )
        expect(nullable.rows).toEqual([
          { column_name: 'workspace_id', is_nullable: 'NO' },
        ])

        const parentIndex = await client.query<{
          indisunique: boolean
          indpred: string | null
        }>(
          `SELECT i.indisunique,
                  pg_get_expr(i.indpred, i.indrelid) AS indpred
             FROM pg_index i
             JOIN pg_class c ON c.oid = i.indexrelid
             JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = $1
              AND c.relname = 'idx_sessions_parent_session_id'`,
          [schema],
        )
        expect(parentIndex.rows[0]).toEqual({
          indisunique: true,
          indpred: '(parent_session_id IS NOT NULL)',
        })

        const triggers = await client.query<{ tgname: string }>(
          `SELECT t.tgname
             FROM pg_trigger t
             JOIN pg_class c ON c.oid = t.tgrelid
             JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = $1
              AND t.tgname IN ('enforce_sessions_attempt_chain', 'normalize_sessions_synthetic')
            ORDER BY t.tgname`,
          [schema],
        )
        expect(triggers.rows.map((row) => row.tgname)).toEqual([
          'enforce_sessions_attempt_chain',
          'normalize_sessions_synthetic',
        ])

        const workspaceId = randomUUID()
        const therapistId = randomUUID()
        const rootId = randomUUID()
        await client.query(
          `INSERT INTO workspaces (id, name, slug) VALUES ($1, 'Bootstrap', $2)`,
          [workspaceId, `bootstrap-${workspaceId}`],
        )
        await client.query(
          `INSERT INTO users (id, email, workspace_id) VALUES ($1, $2, $3)`,
          [therapistId, `${therapistId}@example.invalid`, workspaceId],
        )

        await expect(
          client.query(
            `INSERT INTO sessions (id, therapist_id, started_at)
               VALUES ($1, $2, NOW())`,
            [rootId, therapistId],
          ),
        ).rejects.toMatchObject({ code: '23502' })

        await client.query(
          `INSERT INTO sessions (id, therapist_id, workspace_id, scenario_id, scenario_version, started_at)
             VALUES ($1, $2, $3, 'synthetic-meeting-discomfort', 'v1', NOW())`,
          [rootId, therapistId, workspaceId],
        )

        await client.query(
          `INSERT INTO sessions (id, therapist_id, workspace_id, scenario_id, scenario_version, attempt_number, parent_session_id, started_at)
             VALUES ($1, $2, $3, 'synthetic-meeting-discomfort', 'v1', 2, $4, NOW())`,
          [randomUUID(), therapistId, workspaceId, rootId],
        )

        await expect(
          client.query(
            `INSERT INTO sessions (id, therapist_id, workspace_id, scenario_id, scenario_version, attempt_number, parent_session_id, started_at)
               VALUES ($1, $2, $3, 'synthetic-meeting-discomfort', 'v1', 2, $4, NOW())`,
            [randomUUID(), therapistId, workspaceId, rootId],
          ),
        ).rejects.toMatchObject({ code: '23505' })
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
