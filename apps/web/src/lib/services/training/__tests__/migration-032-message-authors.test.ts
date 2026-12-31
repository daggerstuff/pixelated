/// <reference types="node" />
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'

import { describe, expect, it } from 'vitest'

const REPO_ROOT = path.resolve(process.cwd())
const MIGRATION_PATH = path.join(
  REPO_ROOT,
  'db/migrations/032_training_message_authors.sql',
)
const ROLLBACK_PATH = path.join(
  REPO_ROOT,
  'db/migrations/032_training_message_authors.rollback.sql',
)
const SESSION_SCHEMA_PATH = path.join(REPO_ROOT, 'db/session.sql')

const readMigration = (): string => readFileSync(MIGRATION_PATH, 'utf8')
const readRollback = (): string => readFileSync(ROLLBACK_PATH, 'utf8')
const readSessionSchema = (): string =>
  readFileSync(SESSION_SCHEMA_PATH, 'utf8')

const PREVIOUS_COACH_VIEW = `
CREATE VIEW coach_current AS
 SELECT a.*, m.turns,
        sha256(convert_to(m.turns::text,'UTF8'))::text AS revision
   FROM coach_assignment a
   JOIN sessions s ON s.id=a.session_id AND s.therapist_id=a.trainee
   CROSS JOIN LATERAL (
     SELECT jsonb_agg(jsonb_build_object('id',id,'text',content) ORDER BY created_at,id) turns
       FROM (SELECT id,content,created_at FROM training_session_messages
         WHERE session_id=s.id AND therapist_id=a.trainee
         ORDER BY created_at,id LIMIT 32) bounded
   ) m
  WHERE NOT a.revoked AND a.expires>clock_timestamp() AND s.session_type='training'
    AND (s.context->>'practice'='true' OR s.context->>'synthetic'='true')
    AND jsonb_array_length(m.turns) BETWEEN 1 AND 31;
`

describe('migration 032 message author artifacts', () => {
  it('adds author role, scripted turn metadata, indexes, and replaces coach_current', () => {
    const sql = readMigration()

    expect(sql).toMatch(
      /ADD COLUMN IF NOT EXISTS author_role VARCHAR NOT NULL DEFAULT 'trainee'/,
    )
    expect(sql).toMatch(/CHECK \(author_role IN \('trainee', 'client'\)\)/)
    expect(sql).toMatch(/ADD COLUMN IF NOT EXISTS scenario_turn_index INTEGER/)
    expect(sql).toMatch(/ADD COLUMN IF NOT EXISTS reply_rule_id TEXT/)
    expect(sql).toMatch(/CREATE OR REPLACE VIEW coach_current AS/)
    expect(sql).toMatch(/author_role='trainee'/)
    expect(sql).toMatch(/idx_training_session_messages_session_author_created/)
    expect(sql).toMatch(/idx_training_session_messages_session_turn/)
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT);/m)
  })

  it('rolls back every object added by migration 032 and restores the prior view', () => {
    const rollback = readRollback()

    for (const object of [
      'DROP INDEX IF EXISTS idx_training_session_messages_session_turn',
      'DROP INDEX IF EXISTS idx_training_session_messages_session_author_created',
      'DROP CONSTRAINT IF EXISTS training_session_messages_author_role_check',
      'DROP COLUMN IF EXISTS reply_rule_id',
      'DROP COLUMN IF EXISTS scenario_turn_index',
      'DROP COLUMN IF EXISTS author_role',
    ]) {
      expect(rollback).toContain(object)
    }
    expect(rollback).toContain('CREATE OR REPLACE VIEW coach_current AS')
    expect(rollback).not.toMatch(/author_role\s*=\s*'trainee'/)
  })

  it('keeps db/session.sql aligned with the migrated message schema', () => {
    const schema = readSessionSchema()

    expect(schema).toContain("author_role VARCHAR NOT NULL DEFAULT 'trainee'")
    expect(schema).toContain("CHECK (author_role IN ('trainee', 'client'))")
    expect(schema).toContain('scenario_turn_index INTEGER')
    expect(schema).toContain('reply_rule_id TEXT')
    expect(schema).toMatch(/migration 032/i)
  })
})

const sqlTestEnabled = process.env['MIGRATION_032_SQL_TEST'] === '1'

describe.skipIf(!sqlTestEnabled)(
  'migration 032 on a live PostgreSQL schema',
  () => {
    it('backfills trainee authors, enforces the check, filters client turns from coach_current, and round-trips rollback', async () => {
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
      const schema = `mig032_${randomUUID().replaceAll('-', '')}`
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
              therapist_id UUID NOT NULL REFERENCES users(id),
              session_type VARCHAR(50) DEFAULT 'training',
              context JSONB
            );
            CREATE TABLE training_session_messages (
              id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
              session_id UUID NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
              therapist_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
              content TEXT NOT NULL CHECK (char_length(content) BETWEEN 1 AND 1000),
              created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
            );
            CREATE INDEX idx_training_session_messages_session_created
              ON training_session_messages (session_id, created_at);
            CREATE TABLE coach_assignment (
              session_id UUID PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
              tenant UUID NOT NULL,
              trainee UUID NOT NULL,
              faculty UUID NOT NULL,
              opening TEXT NOT NULL,
              release TEXT NOT NULL,
              expires TIMESTAMPTZ NOT NULL,
              revoked BOOLEAN NOT NULL DEFAULT true,
              epoch UUID NOT NULL DEFAULT gen_random_uuid(),
              CHECK (trainee <> faculty)
            );
          `)
        await client.query(PREVIOUS_COACH_VIEW)

        const trainee = randomUUID()
        const faculty = randomUUID()
        const sessionId = randomUUID()
        const legacyTraineeMessage = randomUUID()
        const legacyClientMessage = randomUUID()
        await client.query(`INSERT INTO users (id) VALUES ($1), ($2)`, [
          trainee,
          faculty,
        ])
        await client.query(
          `INSERT INTO sessions (id, therapist_id, session_type, context)
             VALUES ($1, $2, 'training', '{"practice":true}'::jsonb)`,
          [sessionId, trainee],
        )
        await client.query(
          `INSERT INTO training_session_messages (id, session_id, therapist_id, content, created_at)
             VALUES ($1, $3, $4, 'Existing trainee turn', now() - interval '2 minutes'),
                    ($2, $3, $4, 'Existing message', now() - interval '1 minute')`,
          [legacyTraineeMessage, legacyClientMessage, sessionId, trainee],
        )
        await client.query(
          `INSERT INTO coach_assignment (session_id, tenant, trainee, faculty, opening, release, expires, revoked)
             VALUES ($1, gen_random_uuid(), $2, $3, 'Opening', repeat('a', 64), now() + interval '1 hour', false)`,
          [sessionId, trainee, faculty],
        )

        const migrationSql = readMigration()
        await client.query(migrationSql)

        const backfilled = await client.query<{
          id: string
          author_role: string
          scenario_turn_index: number | null
          reply_rule_id: string | null
        }>(
          `SELECT id, author_role, scenario_turn_index, reply_rule_id
             FROM training_session_messages
             ORDER BY created_at`,
        )
        expect(backfilled.rows).toEqual([
          {
            id: legacyTraineeMessage,
            author_role: 'trainee',
            scenario_turn_index: null,
            reply_rule_id: null,
          },
          {
            id: legacyClientMessage,
            author_role: 'trainee',
            scenario_turn_index: null,
            reply_rule_id: null,
          },
        ])

        const columns = await client.query<{
          column_name: string
          is_nullable: string
          column_default: string | null
        }>(
          `SELECT column_name, is_nullable, column_default
             FROM information_schema.columns
             WHERE table_schema = $1
               AND table_name = 'training_session_messages'
               AND column_name IN ('author_role', 'scenario_turn_index', 'reply_rule_id')
             ORDER BY column_name`,
          [schema],
        )
        expect(columns.rows).toEqual(
          expect.arrayContaining([
            {
              column_name: 'author_role',
              is_nullable: 'NO',
              column_default: "'trainee'::character varying",
            },
            {
              column_name: 'scenario_turn_index',
              is_nullable: 'YES',
              column_default: null,
            },
            {
              column_name: 'reply_rule_id',
              is_nullable: 'YES',
              column_default: null,
            },
          ]),
        )

        const indexes = await client.query<{ indexname: string }>(
          `SELECT indexname
             FROM pg_indexes
             WHERE schemaname = $1
               AND tablename = 'training_session_messages'`,
          [schema],
        )
        expect(indexes.rows.map((row) => row.indexname)).toEqual(
          expect.arrayContaining([
            'idx_training_session_messages_session_author_created',
            'idx_training_session_messages_session_turn',
          ]),
        )

        await expect(
          client.query(
            `INSERT INTO training_session_messages (session_id, therapist_id, content, author_role)
               VALUES ($1, $2, 'Invalid author', 'assistant')`,
            [sessionId, trainee],
          ),
        ).rejects.toMatchObject({ code: '23514' })

        const clientMessage = randomUUID()
        await client.query(
          `INSERT INTO training_session_messages
             (id, session_id, therapist_id, content, author_role, scenario_turn_index, reply_rule_id, created_at)
             VALUES ($1, $2, $3, 'Client reply', 'client', 1, 'rule-fallback', now() + interval '1 minute')`,
          [clientMessage, sessionId, trainee],
        )
        const defaulted = await client.query<{ author_role: string }>(
          `INSERT INTO training_session_messages (session_id, therapist_id, content)
             VALUES ($1, $2, 'Defaulted trainee turn')
             RETURNING author_role`,
          [sessionId, trainee],
        )
        expect(defaulted.rows[0]).toEqual({ author_role: 'trainee' })

        const current = await client.query<{
          turns: { id: string; text: string }[]
          revision: string
        }>(`SELECT turns, revision FROM coach_current WHERE session_id = $1`, [
          sessionId,
        ])
        expect(current.rows).toHaveLength(1)
        const turnIds = current.rows[0]?.turns.map((turn) => turn.id) ?? []
        expect(turnIds).toEqual([
          legacyTraineeMessage,
          legacyClientMessage,
          expect.any(String),
        ])
        expect(turnIds).not.toContain(clientMessage)

        // Legacy rows still carrying `synthetic: true` stay visible to the
        // coach serving view alongside rows written with `practice: true`.
        const legacySessionId = randomUUID()
        const legacySyntheticTurn = randomUUID()
        await client.query(
          `INSERT INTO sessions (id, therapist_id, session_type, context)
             VALUES ($1, $2, 'training', '{"synthetic":true}'::jsonb)`,
          [legacySessionId, trainee],
        )
        await client.query(
          `INSERT INTO training_session_messages
             (id, session_id, therapist_id, content, author_role, created_at)
             VALUES ($1, $2, $3, 'Legacy synthetic turn', 'trainee', now())`,
          [legacySyntheticTurn, legacySessionId, trainee],
        )
        await client.query(
          `INSERT INTO coach_assignment (session_id, tenant, trainee, faculty, opening, release, expires, revoked)
             VALUES ($1, gen_random_uuid(), $2, $3, 'Opening', repeat('a', 64), now() + interval '1 hour', false)`,
          [legacySessionId, trainee, faculty],
        )
        const legacyCurrent = await client.query<{
          turns: { id: string; text: string }[]
        }>(`SELECT turns FROM coach_current WHERE session_id = $1`, [
          legacySessionId,
        ])
        expect(legacyCurrent.rows).toHaveLength(1)
        expect(legacyCurrent.rows[0]?.turns.map((turn) => turn.id)).toEqual([
          legacySyntheticTurn,
        ])

        const rollbackSql = readRollback()
        await client.query(rollbackSql)

        const remainingColumns = await client.query<{ column_name: string }>(
          `SELECT column_name
             FROM information_schema.columns
             WHERE table_schema = $1
               AND table_name = 'training_session_messages'
               AND column_name IN ('author_role', 'scenario_turn_index', 'reply_rule_id')`,
          [schema],
        )
        expect(remainingColumns.rows).toEqual([])

        const remainingIndexes = await client.query<{ indexname: string }>(
          `SELECT indexname
             FROM pg_indexes
             WHERE schemaname = $1
               AND indexname IN (
                 'idx_training_session_messages_session_author_created',
                 'idx_training_session_messages_session_turn'
               )`,
          [schema],
        )
        expect(remainingIndexes.rows).toEqual([])

        const remainingConstraints = await client.query<{ conname: string }>(
          `SELECT conname
             FROM pg_constraint
             WHERE conrelid = 'training_session_messages'::regclass
               AND conname = 'training_session_messages_author_role_check'`,
        )
        expect(remainingConstraints.rows).toEqual([])

        const restored = await client.query<{
          turns: { id: string; text: string }[]
        }>(`SELECT turns FROM coach_current WHERE session_id = $1`, [sessionId])
        expect(restored.rows).toHaveLength(1)
        expect(restored.rows[0]?.turns.map((turn) => turn.id)).toContain(
          clientMessage,
        )

        await client.query(migrationSql)

        const reapplied = await client.query<{
          null_authors: string
          min_turn_index: number | null
        }>(
          `SELECT count(*) FILTER (WHERE author_role IS NULL) AS null_authors,
                    min(scenario_turn_index) AS min_turn_index
             FROM training_session_messages`,
        )
        expect(reapplied.rows[0]).toEqual({
          null_authors: '0',
          min_turn_index: null,
        })

        await client.query(
          `INSERT INTO training_session_messages
             (id, session_id, therapist_id, content, author_role, scenario_turn_index)
             VALUES ($1, $2, $3, 'New client row', 'client', 2)`,
          [randomUUID(), sessionId, trainee],
        )
        const filteredAgain = await client.query<{
          turns: { id: string; text: string }[]
        }>(`SELECT turns FROM coach_current WHERE session_id = $1`, [sessionId])
        expect(
          filteredAgain.rows[0]?.turns.map((turn) => turn.text),
        ).not.toContain('New client row')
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
