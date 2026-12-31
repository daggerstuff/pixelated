/// <reference types="node" />
/* @vitest-environment node */
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { describe, expect, it } from 'vitest'

const REPO_ROOT = path.resolve(process.cwd())
const SCRIPT_PATH = path.join(
  REPO_ROOT,
  'scripts/clinical-validity/run-scorer.mjs',
)
const AI_DIR = path.join(REPO_ROOT, 'ai')
const DIMENSIONS = [
  'technique',
  'alliance',
  'structure',
  'cultural',
  'ebp',
  'dsm5',
] as const

type JsonObject = Record<string, unknown>

function buildEnv(
  overrides: Record<string, string | undefined>,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env['PATH'] ?? '',
    HOME: process.env['HOME'] ?? '',
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined) env[key] = value
  }
  return env
}

function runJob(
  args: string[],
  env: NodeJS.ProcessEnv,
): ReturnType<typeof spawnSync> {
  return spawnSync(process.execPath, [SCRIPT_PATH, ...args], {
    cwd: REPO_ROOT,
    env,
    encoding: 'utf8',
    timeout: 60_000,
  })
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000
}

function classify(score: number): string {
  if (score < 0.4) return 'excluded'
  if (score < 0.6) return 'annotation_needed'
  return 'accepted'
}

function runScorerDirect(transcript: string): JsonObject {
  const result = spawnSync(
    'python3',
    ['-m', 'training.clinical_validity_scorer', '--detail'],
    {
      cwd: AI_DIR,
      input: transcript,
      encoding: 'utf8',
      timeout: 30_000,
    },
  )
  expect(result.status).toBe(0)
  return JSON.parse(result.stdout) as JsonObject
}

function dbEnv(): NodeJS.ProcessEnv {
  return buildEnv({
    CLINICAL_VALIDITY_PYTHON: 'python3',
    CLINICAL_VALIDITY_AI_DIR: AI_DIR,
    DB_HOST: process.env['DB_HOST'] ?? '/var/run/postgresql',
    DB_PORT: process.env['DB_PORT'] ?? '5432',
    DB_NAME: process.env['DB_NAME'],
    DB_USER: process.env['DB_USER'] ?? 'vivi',
    DB_PASSWORD: process.env['DB_PASSWORD'] ?? '',
    DB_SSL_MODE: 'disable',
  })
}

describe('clinical validity scorer job fail-closed config', () => {
  it('exits 2 with CLINICAL_VALIDITY_PYTHON_MISSING when python is missing', () => {
    const result = runJob(
      [],
      buildEnv({
        CLINICAL_VALIDITY_PYTHON: '/nonexistent/python3',
        CLINICAL_VALIDITY_AI_DIR: AI_DIR,
        DB_HOST: '/var/run/postgresql',
        DB_PORT: '5432',
        DB_NAME: 'unused',
        DB_USER: 'vivi',
      }),
    )

    expect(result.status).toBe(2)
    expect(result.stdout).toBe('')
    const line = (result.stderr as string).trim().split('\n').at(-1)
    const payload = JSON.parse(line ?? '{}') as JsonObject
    expect(payload['code']).toBe('CLINICAL_VALIDITY_PYTHON_MISSING')
    expect(payload['missing']).toContain('CLINICAL_VALIDITY_PYTHON')
  })

  it('exits 2 with CLINICAL_VALIDITY_DB_NOT_CONFIGURED when DB env is missing', () => {
    const result = runJob(
      [],
      buildEnv({
        CLINICAL_VALIDITY_PYTHON: 'python3',
        CLINICAL_VALIDITY_AI_DIR: AI_DIR,
      }),
    )

    expect(result.status).toBe(2)
    const line = (result.stderr as string).trim().split('\n').at(-1)
    const payload = JSON.parse(line ?? '{}') as JsonObject
    expect(payload['code']).toBe('CLINICAL_VALIDITY_DB_NOT_CONFIGURED')
    expect(payload['missing']).toEqual(['DB_HOST', 'DB_NAME', 'DB_USER'])
  })

  it('exits 2 with CLINICAL_VALIDITY_SCORER_MISSING when the ai scorer directory is absent', () => {
    const result = runJob(
      [],
      buildEnv({
        CLINICAL_VALIDITY_PYTHON: 'python3',
        CLINICAL_VALIDITY_AI_DIR: '/nonexistent/ai-dir',
        DB_HOST: '/var/run/postgresql',
        DB_PORT: '5432',
        DB_NAME: 'unused',
        DB_USER: 'vivi',
      }),
    )

    expect(result.status).toBe(2)
    const line = (result.stderr as string).trim().split('\n').at(-1)
    const payload = JSON.parse(line ?? '{}') as JsonObject
    expect(payload['code']).toBe('CLINICAL_VALIDITY_SCORER_MISSING')
    expect(payload['missing']).toContain('CLINICAL_VALIDITY_AI_DIR')
  })
})

const liveSqlEnabled =
  process.env['CLINICAL_VALIDITY_SQL_TEST'] === '1' &&
  Boolean(process.env['DB_NAME'])

describe.skipIf(!liveSqlEnabled)(
  'clinical validity scorer job against a migrated disposable database',
  () => {
    it('claims a queued run, scores real persisted transcripts, and persists aggregate plus items', async () => {
      const { Client } = await import('pg')
      const client = new Client({
        host: process.env['DB_HOST'] ?? '/var/run/postgresql',
        port: Number(process.env['DB_PORT'] ?? '5432'),
        database: process.env['DB_NAME'],
        user: process.env['DB_USER'] ?? 'vivi',
        password: process.env['DB_PASSWORD'] ?? '',
      })
      await client.connect()

      const workspaceId = randomUUID()
      const foreignWorkspaceId = randomUUID()
      const userId = randomUUID()
      const foreignUserId = randomUUID()
      const sessionA = randomUUID()
      const sessionB = randomUUID()
      const nonPracticeSession = randomUUID()
      const clientOnlySession = randomUUID()
      const foreignSession = randomUUID()
      const runId = randomUUID()

      const richTurnOne =
        'I hear how overwhelming this feels for you. Together we can use cognitive restructuring to examine the thought that nothing will improve, and practice a grounding exercise while respecting your cultural context and daily routines.'
      const richTurnTwo =
        'Let us review the evidence for and against that belief, set one measurable goal for the week, and build a relaxation plan you can use before the next session.'
      const sparseTurn = 'How are you feeling today?'
      const transcriptA = `${richTurnOne}\n\n${richTurnTwo}`
      const transcriptB = sparseTurn

      try {
        await client.query(
          `INSERT INTO workspaces (id, name, slug)
           VALUES ($1, 'Clinical Validity Test', $2), ($3, 'Clinical Validity Foreign', $4)`,
          [
            workspaceId,
            `cv-test-${workspaceId.slice(0, 8)}`,
            foreignWorkspaceId,
            `cv-foreign-${foreignWorkspaceId.slice(0, 8)}`,
          ],
        )
        await client.query(
          `INSERT INTO users (id, email, password_hash, role, workspace_id)
           VALUES ($1, $2, 'fixture-only', 'therapist', $3),
                  ($4, $5, 'fixture-only', 'therapist', $6)`,
          [
            userId,
            `cv-${userId}@example.test`,
            workspaceId,
            foreignUserId,
            `cv-${foreignUserId}@example.test`,
            foreignWorkspaceId,
          ],
        )
        await client.query(
          `INSERT INTO sessions (id, therapist_id, workspace_id, session_type, context, state)
           VALUES
             ($1, $2, $3, 'training', '{"practice": true, "synthetic": true}'::jsonb, 'completed'),
             ($4, $2, $3, 'training', '{"synthetic": true}'::jsonb, 'completed'),
             ($5, $2, $3, 'training', '{"practice": false, "synthetic": false}'::jsonb, 'completed'),
             ($6, $2, $3, 'training', '{"practice": true}'::jsonb, 'completed'),
             ($7, $8, $9, 'training', '{"practice": true}'::jsonb, 'completed')`,
          [
            sessionA,
            userId,
            workspaceId,
            sessionB,
            nonPracticeSession,
            clientOnlySession,
            foreignSession,
            foreignUserId,
            foreignWorkspaceId,
          ],
        )
        await client.query(
          `INSERT INTO training_session_messages
             (id, session_id, therapist_id, author_role, content, created_at)
           VALUES
             ($1, $2, $3, 'trainee', $4, '2026-12-30T10:00:01.000Z'),
             ($5, $2, $3, 'client', 'I feel anxious about everything lately.', '2026-12-30T10:00:02.000Z'),
             ($6, $2, $3, 'trainee', $7, '2026-12-30T10:00:03.000Z'),
             ($8, $9, $3, 'trainee', $10, '2026-12-30T10:01:01.000Z'),
             ($11, $9, $3, 'client', 'Work has been stressful.', '2026-12-30T10:01:02.000Z'),
             ($12, $13, $3, 'trainee', $14, '2026-12-30T10:02:01.000Z'),
             ($15, $16, $3, 'client', 'I am not sure what to say.', '2026-12-30T10:03:01.000Z'),
             ($17, $18, $20, 'trainee', $19, '2026-12-30T10:04:01.000Z')`,
          [
            randomUUID(),
            sessionA,
            userId,
            richTurnOne,
            randomUUID(),
            randomUUID(),
            richTurnTwo,
            randomUUID(),
            sessionB,
            sparseTurn,
            randomUUID(),
            randomUUID(),
            nonPracticeSession,
            richTurnOne,
            randomUUID(),
            clientOnlySession,
            randomUUID(),
            foreignSession,
            richTurnTwo,
            foreignUserId,
          ],
        )
        await client.query(
          `INSERT INTO clinical_validity_runs (id, workspace_id, requested_by, scope)
           VALUES ($1, $2, $3, 'workspace')`,
          [runId, workspaceId, userId],
        )

        const result = runJob([], dbEnv())
        expect(result.status).toBe(0)

        const summaryLine = (result.stdout as string)
          .trim()
          .split('\n')
          .filter((line) => line.trim().length > 0)
          .at(-1)
        const summary = JSON.parse(summaryLine ?? '{}') as JsonObject
        expect(summary['runId']).toBe(runId)
        expect(summary['status']).toBe('succeeded')
        expect(summary['sessionCount']).toBe(2)
        expect(summary['scoredCount']).toBe(2)
        expect(summary['failedCount']).toBe(0)

        const runResult = await client.query<{
          id: string
          status: string
          session_count: number
          scored_count: number
          failed_count: number
          aggregate: JsonObject | null
          error_code: string | null
          error_message: string | null
          started_at: Date | null
          completed_at: Date | null
        }>(
          `SELECT id, status, session_count, scored_count, failed_count, aggregate,
                  error_code, error_message, started_at, completed_at
             FROM clinical_validity_runs
            WHERE id = $1`,
          [runId],
        )
        const run = runResult.rows[0]
        expect(run).toBeDefined()
        expect(run?.status).toBe('succeeded')
        expect(run?.session_count).toBe(2)
        expect(run?.scored_count).toBe(2)
        expect(run?.failed_count).toBe(0)
        expect(run?.error_code).toBeNull()
        expect(run?.started_at).not.toBeNull()
        expect(run?.completed_at).not.toBeNull()

        const expectedA = runScorerDirect(transcriptA)
        const expectedB = runScorerDirect(transcriptB)
        const expectedScores = [
          expectedA['validity_score'] as number,
          expectedB['validity_score'] as number,
        ]
        const expectedClassifications = expectedScores.map(classify)
        const expectedDetailA = expectedA['detail'] as Record<string, number>
        const expectedDetailB = expectedB['detail'] as Record<string, number>

        const aggregate = run?.aggregate as JsonObject
        expect(aggregate).toBeDefined()
        expect(aggregate['sessionCount']).toBe(2)
        expect(aggregate['scoredCount']).toBe(2)
        expect(aggregate['failedCount']).toBe(0)
        expect(aggregate['meanValidityScore'] as number).toBeCloseTo(
          round4((expectedScores[0] + expectedScores[1]) / 2),
          6,
        )
        expect(aggregate['classificationCounts']).toEqual({
          accepted: expectedClassifications.filter((c) => c === 'accepted')
            .length,
          annotation_needed: expectedClassifications.filter(
            (c) => c === 'annotation_needed',
          ).length,
          excluded: expectedClassifications.filter((c) => c === 'excluded')
            .length,
        })
        const dimensionMeans = aggregate['dimensionMeans'] as Record<
          string,
          number
        >
        for (const dimension of DIMENSIONS) {
          expect(dimensionMeans[dimension]).toBeCloseTo(
            round4(
              ((expectedDetailA[dimension] ?? 0) +
                (expectedDetailB[dimension] ?? 0)) /
                2,
            ),
            4,
          )
        }
        expect(aggregate).not.toHaveProperty('passRate')
        expect(aggregate).not.toHaveProperty('mockData')

        const itemResult = await client.query<{
          run_id: string
          workspace_id: string
          session_id: string
          transcript_sha256: string
          message_count: number
          status: string
          validity_score: number | null
          classification: string | null
          category: string | null
          flags: unknown
          detail: unknown
          error_code: string | null
        }>(
          `SELECT run_id, workspace_id, session_id, transcript_sha256,
                  message_count, status, validity_score, classification,
                  category, flags, detail, error_code
             FROM clinical_validity_run_items
            WHERE run_id = $1
            ORDER BY session_id`,
          [runId],
        )
        expect(itemResult.rows).toHaveLength(2)
        const itemsBySession = new Map(
          itemResult.rows.map((row) => [row.session_id, row]),
        )
        expect([...itemsBySession.keys()].sort()).toEqual(
          [sessionA, sessionB].sort(),
        )
        expect(itemsBySession.has(foreignSession)).toBe(false)
        expect(itemsBySession.has(nonPracticeSession)).toBe(false)
        expect(itemsBySession.has(clientOnlySession)).toBe(false)

        const itemA = itemsBySession.get(sessionA)
        expect(itemA).toMatchObject({
          run_id: runId,
          workspace_id: workspaceId,
          status: 'scored',
          message_count: 2,
          classification: expectedClassifications[0],
          category: expectedA['category'],
          error_code: null,
        })
        expect(itemA?.transcript_sha256.trim()).toBe(sha256Hex(transcriptA))
        expect(itemA?.validity_score).toBeCloseTo(expectedScores[0], 6)
        expect(itemA?.flags).toEqual(expectedA['flags'])
        expect(itemA?.detail).toEqual(expectedDetailA)

        const itemB = itemsBySession.get(sessionB)
        expect(itemB).toMatchObject({
          run_id: runId,
          workspace_id: workspaceId,
          status: 'scored',
          message_count: 1,
          classification: expectedClassifications[1],
          category: expectedB['category'],
          error_code: null,
        })
        expect(itemB?.transcript_sha256.trim()).toBe(sha256Hex(transcriptB))
        expect(itemB?.validity_score).toBeCloseTo(expectedScores[1], 6)
        expect(itemB?.flags).toEqual(expectedB['flags'])
        expect(itemB?.detail).toEqual(expectedDetailB)
      } finally {
        const workspaces = [workspaceId, foreignWorkspaceId]
        await client
          .query(
            `DELETE FROM clinical_validity_run_items
              WHERE workspace_id = ANY($1::uuid[])`,
            [workspaces],
          )
          .catch(() => {})
        await client
          .query(
            `DELETE FROM clinical_validity_runs
              WHERE workspace_id = ANY($1::uuid[])`,
            [workspaces],
          )
          .catch(() => {})
        await client
          .query(
            `DELETE FROM training_session_messages
              WHERE session_id IN (
                SELECT id FROM sessions WHERE workspace_id = ANY($1::uuid[])
              )`,
            [workspaces],
          )
          .catch(() => {})
        await client
          .query(`DELETE FROM sessions WHERE workspace_id = ANY($1::uuid[])`, [
            workspaces,
          ])
          .catch(() => {})
        await client
          .query(`DELETE FROM users WHERE workspace_id = ANY($1::uuid[])`, [
            workspaces,
          ])
          .catch(() => {})
        await client
          .query(`DELETE FROM workspaces WHERE id = ANY($1::uuid[])`, [
            workspaces,
          ])
          .catch(() => {})
        await client.end().catch(() => {})
      }
    }, 90_000)

    it('records per-session scorer failures without aborting and fails a run when every transcript fails', async () => {
      const { Client } = await import('pg')
      const client = new Client({
        host: process.env['DB_HOST'] ?? '/var/run/postgresql',
        port: Number(process.env['DB_PORT'] ?? '5432'),
        database: process.env['DB_NAME'],
        user: process.env['DB_USER'] ?? 'vivi',
        password: process.env['DB_PASSWORD'] ?? '',
      })
      await client.connect()

      const workspaceId = randomUUID()
      const userId = randomUUID()
      const validSession = randomUUID()
      const failingSession = randomUUID()
      const allFailingSession = randomUUID()
      const partialRunId = randomUUID()
      const allFailedRunId = randomUUID()
      const wrapperDir = mkdtempSync(path.join(tmpdir(), 'cv-job-'))
      const wrapperPath = path.join(wrapperDir, 'python-wrapper.sh')
      writeFileSync(
        wrapperPath,
        `#!/bin/sh
input=$(cat)
case "$input" in
  *SCORER_FAILURE_MARKER*) echo "simulated scorer failure" >&2; exit 3 ;;
  *) printf '%s' "$input" | exec python3 -m training.clinical_validity_scorer --detail ;;
esac
`,
      )
      chmodSync(wrapperPath, 0o755)

      const goodTranscript =
        'Let us explore the thought pattern together, practice a breathing exercise, and agree on a measurable goal for the week.'
      const failingTranscript =
        'SCORER_FAILURE_MARKER this transcript makes the scorer exit non-zero.'

      try {
        await client.query(
          `INSERT INTO workspaces (id, name, slug)
           VALUES ($1, 'Clinical Validity Failure Test', $2)`,
          [workspaceId, `cv-fail-${workspaceId.slice(0, 8)}`],
        )
        await client.query(
          `INSERT INTO users (id, email, password_hash, role, workspace_id)
           VALUES ($1, $2, 'fixture-only', 'therapist', $3)`,
          [userId, `cv-fail-${userId}@example.test`, workspaceId],
        )
        await client.query(
          `INSERT INTO sessions (id, therapist_id, workspace_id, session_type, context, state)
           VALUES
             ($1, $2, $3, 'training', '{"practice": true}'::jsonb, 'completed'),
             ($4, $2, $3, 'training', '{"synthetic": true}'::jsonb, 'completed'),
             ($5, $2, $3, 'training', '{"practice": true}'::jsonb, 'completed')`,
          [
            validSession,
            userId,
            workspaceId,
            failingSession,
            allFailingSession,
          ],
        )
        await client.query(
          `INSERT INTO training_session_messages
             (id, session_id, therapist_id, author_role, content, created_at)
           VALUES
             ($1, $2, $3, 'trainee', $4, '2026-12-30T11:00:01.000Z'),
             ($5, $6, $3, 'trainee', $7, '2026-12-30T11:00:02.000Z'),
             ($8, $9, $3, 'trainee', $10, '2026-12-30T11:00:03.000Z')`,
          [
            randomUUID(),
            validSession,
            userId,
            goodTranscript,
            randomUUID(),
            failingSession,
            failingTranscript,
            randomUUID(),
            allFailingSession,
            failingTranscript,
          ],
        )
        await client.query(
          `INSERT INTO clinical_validity_runs (id, workspace_id, requested_by, scope)
           VALUES ($1, $2, $3, 'workspace')`,
          [partialRunId, workspaceId, userId],
        )

        const partial = runJob(['--run-id', partialRunId], {
          ...dbEnv(),
          CLINICAL_VALIDITY_PYTHON: wrapperPath,
        })
        expect(partial.status).toBe(0)
        const partialSummary = JSON.parse(
          (partial.stdout as string).trim().split('\n').at(-1) ?? '{}',
        ) as JsonObject
        expect(partialSummary['status']).toBe('succeeded')
        expect(partialSummary['sessionCount']).toBe(3)
        expect(partialSummary['scoredCount']).toBe(1)
        expect(partialSummary['failedCount']).toBe(2)

        const partialRun = await client.query<{
          status: string
          session_count: number
          scored_count: number
          failed_count: number
          aggregate: JsonObject
        }>(
          `SELECT status, session_count, scored_count, failed_count, aggregate
             FROM clinical_validity_runs WHERE id = $1`,
          [partialRunId],
        )
        expect(partialRun.rows[0]).toMatchObject({
          status: 'succeeded',
          session_count: 3,
          scored_count: 1,
          failed_count: 2,
        })
        expect(partialRun.rows[0]?.aggregate['scoredCount']).toBe(1)
        expect(partialRun.rows[0]?.aggregate['failedCount']).toBe(2)

        const partialItems = await client.query<{
          session_id: string
          status: string
          validity_score: number | null
          classification: string | null
          error_code: string | null
          error_message: string | null
          transcript_sha256: string
        }>(
          `SELECT session_id, status, validity_score, classification,
                  error_code, error_message, transcript_sha256
             FROM clinical_validity_run_items
            WHERE run_id = $1`,
          [partialRunId],
        )
        const bySession = new Map(
          partialItems.rows.map((row) => [row.session_id, row]),
        )
        expect(bySession.get(validSession)).toMatchObject({
          status: 'scored',
          error_code: null,
        })
        expect(bySession.get(failingSession)).toMatchObject({
          status: 'failed',
          validity_score: null,
          classification: null,
          error_code: 'CLINICAL_VALIDITY_SCORER_FAILED',
        })
        expect(bySession.get(failingSession)?.transcript_sha256.trim()).toBe(
          sha256Hex(failingTranscript),
        )
        expect(bySession.get(failingSession)?.error_message).not.toContain(
          'SCORER_FAILURE_MARKER',
        )

        // A new queued run is allowed once the first run completed.
        await client.query(
          `INSERT INTO clinical_validity_runs (id, workspace_id, requested_by, scope)
           VALUES ($1, $2, $3, 'workspace')`,
          [allFailedRunId, workspaceId, userId],
        )
        // Remove the valid session from the workspace by deleting its transcript
        // so the second run only sees failing transcripts.
        await client.query(
          `DELETE FROM training_session_messages WHERE session_id = $1`,
          [validSession],
        )

        const allFailed = runJob([], {
          ...dbEnv(),
          CLINICAL_VALIDITY_PYTHON: wrapperPath,
        })
        expect(allFailed.status).toBe(0)
        const allFailedSummary = JSON.parse(
          (allFailed.stdout as string).trim().split('\n').at(-1) ?? '{}',
        ) as JsonObject
        expect(allFailedSummary['runId']).toBe(allFailedRunId)
        expect(allFailedSummary['status']).toBe('failed')
        expect(allFailedSummary['sessionCount']).toBe(2)
        expect(allFailedSummary['scoredCount']).toBe(0)
        expect(allFailedSummary['failedCount']).toBe(2)

        const failedRun = await client.query<{
          status: string
          error_code: string | null
          error_message: string | null
          aggregate: JsonObject
        }>(
          `SELECT status, error_code, error_message, aggregate
             FROM clinical_validity_runs WHERE id = $1`,
          [allFailedRunId],
        )
        expect(failedRun.rows[0]).toMatchObject({
          status: 'failed',
          error_code: 'CLINICAL_VALIDITY_SCORER_FAILED',
        })
        expect(failedRun.rows[0]?.aggregate['meanValidityScore']).toBeNull()
        expect(failedRun.rows[0]?.aggregate['scoredCount']).toBe(0)
        expect(failedRun.rows[0]?.aggregate['failedCount']).toBe(2)
      } finally {
        rmSync(wrapperDir, { recursive: true, force: true })
        await client
          .query(
            `DELETE FROM clinical_validity_run_items WHERE workspace_id = $1`,
            [workspaceId],
          )
          .catch(() => {})
        await client
          .query(`DELETE FROM clinical_validity_runs WHERE workspace_id = $1`, [
            workspaceId,
          ])
          .catch(() => {})
        await client
          .query(
            `DELETE FROM training_session_messages
              WHERE session_id IN (SELECT id FROM sessions WHERE workspace_id = $1)`,
            [workspaceId],
          )
          .catch(() => {})
        await client
          .query(`DELETE FROM sessions WHERE workspace_id = $1`, [workspaceId])
          .catch(() => {})
        await client
          .query(`DELETE FROM users WHERE workspace_id = $1`, [workspaceId])
          .catch(() => {})
        await client
          .query(`DELETE FROM workspaces WHERE id = $1`, [workspaceId])
          .catch(() => {})
        await client.end().catch(() => {})
      }
    }, 90_000)
  },
)
