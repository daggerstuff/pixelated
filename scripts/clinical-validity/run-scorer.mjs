#!/usr/bin/env node
/**
 * Clinical validity scorer job.
 *
 * Claims one queued `clinical_validity_runs` row (oldest first, or the row
 * named by `--run-id`), builds each workspace session transcript from
 * persisted `training_session_messages` (trainee turns only), runs the
 * stdlib scorer (`python3 -m training.clinical_validity_scorer --detail`
 * with cwd `ai/`), and persists `clinical_validity_run_items` plus the run
 * aggregate. Per-session scorer failures are recorded on the item and never
 * abort the rest of the run. No transcript text or secrets are logged.
 *
 * Usage:
 *   node scripts/clinical-validity/run-scorer.mjs [--run-id <uuid>]
 *
 * Env:
 *   CLINICAL_VALIDITY_PYTHON  python executable (default: python3)
 *   CLINICAL_VALIDITY_AI_DIR  directory containing training/ (default: <repo>/ai)
 *   DATABASE_URL              postgres connection string (takes precedence)
 *   DB_HOST, DB_PORT, DB_NAME, DB_USER, DB_PASSWORD, DB_SSL_MODE
 *
 * Missing required config exits 2 with one JSON line on stderr:
 *   {"code":"<STABLE_CODE>","missing":[...]}
 */

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  statSync,
} from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import pg from 'pg'

const { Client } = pg

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..')
const DEFAULT_AI_DIR = path.join(REPO_ROOT, 'ai')
const SCORER_MODULE = path.join('training', 'clinical_validity_scorer.py')
const SCORER_TIMEOUT_MS = 30_000
const MAX_ERROR_MESSAGE_LENGTH = 500
// Mirrors EXCLUDE_THRESHOLD / ACCEPT_THRESHOLD in
// ai/training/clinical_validity_scorer.py (the scorer CLI's --detail output
// omits the three-tier classification that the default output carries).
const EXCLUDE_THRESHOLD = 0.4
const ACCEPT_THRESHOLD = 0.6
const DIMENSIONS = ['technique', 'alliance', 'structure', 'cultural', 'ebp', 'dsm5']
const RUN_COLUMNS = `id, workspace_id, requested_by, scope, status,
  session_count, scored_count, failed_count, aggregate, error_code,
  error_message, created_at, started_at, completed_at`

class ScorerJobError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'ScorerJobError'
    this.code = code
  }
}

function failClosed(code, missing) {
  process.stderr.write(`${JSON.stringify({ code, missing })}\n`)
  process.exit(2)
}

function truncateMessage(value) {
  const message = typeof value === 'string' ? value : String(value ?? '')
  return message.length > MAX_ERROR_MESSAGE_LENGTH
    ? `${message.slice(0, MAX_ERROR_MESSAGE_LENGTH)}...`
    : message
}

function parseArgs(argv) {
  let runId = null
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') {
      process.stdout.write(
        'Usage: node scripts/clinical-validity/run-scorer.mjs [--run-id <uuid>]\n',
      )
      process.exit(0)
    }
    if (arg === '--run-id') {
      const value = argv[index + 1]
      if (!value) {
        failClosed('CLINICAL_VALIDITY_INVALID_ARGUMENT', ['--run-id'])
      }
      runId = value
      index += 1
      continue
    }
    failClosed('CLINICAL_VALIDITY_INVALID_ARGUMENT', [arg])
  }
  if (
    runId !== null &&
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      runId,
    )
  ) {
    failClosed('CLINICAL_VALIDITY_INVALID_ARGUMENT', ['--run-id'])
  }
  return { runId }
}

function resolveExecutable(command, env) {
  const isFile = (candidate) => {
    try {
      accessSync(candidate, fsConstants.X_OK)
      return statSync(candidate).isFile()
    } catch {
      return false
    }
  }
  if (command.includes(path.sep)) {
    return isFile(command) ? command : null
  }
  for (const dir of (env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue
    const candidate = path.join(dir, command)
    if (isFile(candidate)) return candidate
  }
  return null
}

function resolveSsl(sslMode, host) {
  const mode = (sslMode ?? '').trim().toLowerCase()
  if (mode === 'disable') return false
  if (mode === 'no-verify') return { rejectUnauthorized: false }
  if (mode) return { rejectUnauthorized: true }
  const localHosts = new Set([
    'localhost',
    '127.0.0.1',
    '::1',
    '/var/run/postgresql',
  ])
  return localHosts.has(host) ? false : { rejectUnauthorized: true }
}

function resolveDbConfig(env) {
  const databaseUrl = (env.DATABASE_URL ?? '').trim()
  if (databaseUrl) {
    let parsed
    try {
      parsed = new URL(databaseUrl)
    } catch {
      failClosed('CLINICAL_VALIDITY_DB_NOT_CONFIGURED', ['DATABASE_URL'])
    }
    const sslMode = parsed.searchParams.get('sslmode')
    const database = decodeURIComponent(parsed.pathname.replace(/^\//, ''))
    if (!database) {
      failClosed('CLINICAL_VALIDITY_DB_NOT_CONFIGURED', ['DATABASE_URL'])
    }
    return {
      host: parsed.hostname,
      port: parsed.port ? Number(parsed.port) : 5432,
      database,
      user: decodeURIComponent(parsed.username),
      password: decodeURIComponent(parsed.password),
      ssl: resolveSsl(sslMode, parsed.hostname),
      connectionTimeoutMillis: 10_000,
    }
  }

  const host = (env.DB_HOST ?? '').trim()
  const database = (env.DB_NAME ?? '').trim()
  const user = (env.DB_USER ?? '').trim()
  const missing = []
  if (!host) missing.push('DB_HOST')
  if (!database) missing.push('DB_NAME')
  if (!user) missing.push('DB_USER')
  if (missing.length > 0) {
    failClosed('CLINICAL_VALIDITY_DB_NOT_CONFIGURED', missing)
  }
  const portValue = Number((env.DB_PORT ?? '').trim() || '5432')
  const port =
    Number.isInteger(portValue) && portValue > 0 && portValue <= 65_535
      ? portValue
      : 5432
  return {
    host,
    port,
    database,
    user,
    password: env.DB_PASSWORD ?? '',
    ssl: resolveSsl(env.DB_SSL_MODE, host),
    connectionTimeoutMillis: 10_000,
  }
}

function sha256Hex(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function round4(value) {
  return Math.round(value * 10_000) / 10_000
}

function classify(score) {
  if (score < EXCLUDE_THRESHOLD) return 'excluded'
  return score < ACCEPT_THRESHOLD ? 'annotation_needed' : 'accepted'
}

async function claimRun(client, runId) {
  await client.query('BEGIN')
  try {
    const result = runId
      ? await client.query(
          `SELECT ${RUN_COLUMNS}
             FROM clinical_validity_runs
            WHERE id = $1 AND status = 'queued'
            FOR UPDATE SKIP LOCKED`,
          [runId],
        )
      : await client.query(
          `SELECT ${RUN_COLUMNS}
             FROM clinical_validity_runs
            WHERE status = 'queued'
            ORDER BY created_at ASC, id ASC
            FOR UPDATE SKIP LOCKED
            LIMIT 1`,
        )
    const row = result.rows[0]
    if (!row) {
      await client.query('COMMIT')
      return null
    }
    const updated = await client.query(
      `UPDATE clinical_validity_runs
          SET status = 'running',
              started_at = NOW(),
              updated_at = NOW(),
              error_code = NULL,
              error_message = NULL
        WHERE id = $1
        RETURNING ${RUN_COLUMNS}`,
      [row.id],
    )
    await client.query('COMMIT')
    return updated.rows[0]
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    throw error
  }
}

async function loadWorkspaceTranscripts(client, workspaceId) {
  const sessionsResult = await client.query(
    `SELECT s.id AS session_id
       FROM sessions s
       JOIN users u ON u.id = s.therapist_id
      WHERE s.workspace_id = $1
        AND u.workspace_id = $1
        AND (
          s.context->>'practice' = 'true'
          OR s.context->>'synthetic' = 'true'
        )
        AND EXISTS (
          SELECT 1
            FROM training_session_messages m
           WHERE m.session_id = s.id
             AND m.author_role = 'trainee'
        )
      ORDER BY s.created_at ASC, s.id ASC`,
    [workspaceId],
  )
  const sessionIds = sessionsResult.rows.map((row) => row.session_id)
  if (sessionIds.length === 0) return []

  const messagesResult = await client.query(
    `SELECT session_id, content
       FROM training_session_messages
      WHERE session_id = ANY($1::uuid[])
        AND author_role = 'trainee'
      ORDER BY session_id ASC, created_at ASC, id ASC`,
    [sessionIds],
  )
  const messagesBySession = new Map()
  for (const row of messagesResult.rows) {
    const list = messagesBySession.get(row.session_id) ?? []
    list.push(row.content)
    messagesBySession.set(row.session_id, list)
  }

  const transcripts = []
  for (const sessionId of sessionIds) {
    const contents = messagesBySession.get(sessionId) ?? []
    if (contents.length === 0) continue
    transcripts.push({
      sessionId,
      transcript: contents.join('\n\n'),
      messageCount: contents.length,
    })
  }
  return transcripts
}

function scorerEnv(env) {
  const allowed = [
    'PATH',
    'HOME',
    'LANG',
    'LC_ALL',
    'TMPDIR',
    'PYTHONPATH',
    'PYTHONIOENCODING',
  ]
  const childEnv = { PYTHONIOENCODING: 'utf-8' }
  for (const key of allowed) {
    if (typeof env[key] === 'string' && env[key].length > 0) {
      childEnv[key] = env[key]
    }
  }
  return childEnv
}

function scoreTranscript(pythonPath, aiDir, transcript) {
  const result = spawnSync(
    pythonPath,
    ['-m', 'training.clinical_validity_scorer', '--detail'],
    {
      cwd: aiDir,
      input: transcript,
      encoding: 'utf8',
      timeout: SCORER_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
      env: scorerEnv(process.env),
    },
  )
  if (result.error) {
    const code =
      result.error.code === 'ETIMEDOUT'
        ? 'CLINICAL_VALIDITY_SCORER_TIMEOUT'
        : 'CLINICAL_VALIDITY_SCORER_FAILED'
    throw new ScorerJobError(code, truncateMessage(result.error.message))
  }
  if (result.status !== 0) {
    throw new ScorerJobError(
      'CLINICAL_VALIDITY_SCORER_FAILED',
      `Scorer exited with status ${String(result.status)}`,
    )
  }
  let parsed
  try {
    parsed = JSON.parse(result.stdout)
  } catch {
    throw new ScorerJobError(
      'CLINICAL_VALIDITY_SCORER_INVALID_OUTPUT',
      'Scorer returned invalid JSON',
    )
  }
  const score = parsed?.validity_score
  if (
    typeof score !== 'number' ||
    !Number.isFinite(score) ||
    score < 0 ||
    score > 1
  ) {
    throw new ScorerJobError(
      'CLINICAL_VALIDITY_SCORER_INVALID_OUTPUT',
      'Scorer returned an invalid validity_score',
    )
  }
  const flags = Array.isArray(parsed.flags)
    ? parsed.flags.filter((flag) => typeof flag === 'string')
    : []
  const detail =
    parsed.detail &&
    typeof parsed.detail === 'object' &&
    !Array.isArray(parsed.detail)
      ? parsed.detail
      : {}
  const category =
    typeof parsed.category === 'string' && parsed.category.length > 0
      ? parsed.category
      : 'unknown'
  return {
    validityScore: score,
    classification: classify(score),
    category,
    flags,
    detail,
  }
}

function buildAggregate(items) {
  const scored = items.filter((item) => item.status === 'scored')
  const failed = items.filter((item) => item.status === 'failed')
  const classificationCounts = {
    accepted: 0,
    annotation_needed: 0,
    excluded: 0,
  }
  const categoryCounts = Object.fromEntries(
    [...DIMENSIONS, 'unknown'].map((category) => [category, 0]),
  )
  const dimensionSums = Object.fromEntries(
    DIMENSIONS.map((dimension) => [dimension, 0]),
  )
  const dimensionCounts = Object.fromEntries(
    DIMENSIONS.map((dimension) => [dimension, 0]),
  )
  let scoreSum = 0

  for (const item of scored) {
    scoreSum += item.validityScore
    if (item.classification in classificationCounts) {
      classificationCounts[item.classification] += 1
    }
    if (item.category in categoryCounts) {
      categoryCounts[item.category] += 1
    } else {
      categoryCounts.unknown += 1
    }
    for (const dimension of DIMENSIONS) {
      const value = item.detail?.[dimension]
      if (typeof value === 'number' && Number.isFinite(value)) {
        dimensionSums[dimension] += value
        dimensionCounts[dimension] += 1
      }
    }
  }

  const dimensionMeans = {}
  for (const dimension of DIMENSIONS) {
    dimensionMeans[dimension] =
      dimensionCounts[dimension] > 0
        ? round4(dimensionSums[dimension] / dimensionCounts[dimension])
        : null
  }

  return {
    sessionCount: items.length,
    scoredCount: scored.length,
    failedCount: failed.length,
    meanValidityScore:
      scored.length > 0 ? round4(scoreSum / scored.length) : null,
    classificationCounts,
    dimensionMeans,
    categoryCounts,
  }
}

async function persistRun(client, run, items, aggregate, failure) {
  await client.query('BEGIN')
  try {
    await client.query(
      'DELETE FROM clinical_validity_run_items WHERE run_id = $1',
      [run.id],
    )
    for (const item of items) {
      await client.query(
        `INSERT INTO clinical_validity_run_items
           (run_id, workspace_id, session_id, transcript_sha256,
            message_count, status, validity_score, classification, category,
            flags, detail, error_code, error_message, scored_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11::jsonb, $12, $13, $14)`,
        [
          run.id,
          run.workspace_id,
          item.sessionId,
          item.transcriptSha256,
          item.messageCount,
          item.status,
          item.validityScore,
          item.classification,
          item.category,
          JSON.stringify(item.flags),
          item.detail === null ? null : JSON.stringify(item.detail),
          item.errorCode,
          item.errorMessage,
          item.scoredAt,
        ],
      )
    }
    await client.query(
      `UPDATE clinical_validity_runs
          SET status = $2,
              session_count = $3,
              scored_count = $4,
              failed_count = $5,
              aggregate = $6::jsonb,
              error_code = $7,
              error_message = $8,
              completed_at = NOW(),
              updated_at = NOW()
        WHERE id = $1`,
      [
        run.id,
        failure ? 'failed' : 'succeeded',
        aggregate.sessionCount,
        aggregate.scoredCount,
        aggregate.failedCount,
        JSON.stringify(aggregate),
        failure ? failure.code : null,
        failure ? failure.message : null,
      ],
    )
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    throw error
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const env = process.env

  const pythonExplicit = (env.CLINICAL_VALIDITY_PYTHON ?? '').trim()
  const pythonCommand = pythonExplicit || 'python3'
  const pythonPath = resolveExecutable(pythonCommand, env)
  if (!pythonPath) {
    failClosed('CLINICAL_VALIDITY_PYTHON_MISSING', [
      pythonExplicit ? 'CLINICAL_VALIDITY_PYTHON' : 'python3',
    ])
  }

  const aiDirExplicit = (env.CLINICAL_VALIDITY_AI_DIR ?? '').trim()
  const aiDir = aiDirExplicit
    ? path.resolve(aiDirExplicit)
    : DEFAULT_AI_DIR
  if (!existsSync(path.join(aiDir, SCORER_MODULE))) {
    failClosed('CLINICAL_VALIDITY_SCORER_MISSING', [
      aiDirExplicit ? 'CLINICAL_VALIDITY_AI_DIR' : 'ai',
    ])
  }

  const dbConfig = resolveDbConfig(env)
  const client = new Client(dbConfig)
  let claimedRun = null

  try {
    await client.connect()
    claimedRun = await claimRun(client, args.runId)
    if (!claimedRun) {
      if (args.runId) {
        process.stderr.write(
          `${JSON.stringify({
            code: 'CLINICAL_VALIDITY_RUN_NOT_CLAIMED',
            runId: args.runId,
          })}\n`,
        )
        process.exitCode = 1
        return
      }
      process.stdout.write(
        `${JSON.stringify({ status: 'idle', runId: null })}\n`,
      )
      return
    }

    const transcripts = await loadWorkspaceTranscripts(
      client,
      claimedRun.workspace_id,
    )
    const items = []
    for (const entry of transcripts) {
      const transcriptSha256 = sha256Hex(entry.transcript)
      try {
        const scored = scoreTranscript(
          pythonPath,
          aiDir,
          entry.transcript,
        )
        items.push({
          sessionId: entry.sessionId,
          transcriptSha256,
          messageCount: entry.messageCount,
          status: 'scored',
          validityScore: scored.validityScore,
          classification: scored.classification,
          category: scored.category,
          flags: scored.flags,
          detail: scored.detail,
          errorCode: null,
          errorMessage: null,
          scoredAt: new Date().toISOString(),
        })
      } catch (error) {
        const code =
          error instanceof ScorerJobError
            ? error.code
            : 'CLINICAL_VALIDITY_SCORER_FAILED'
        items.push({
          sessionId: entry.sessionId,
          transcriptSha256,
          messageCount: entry.messageCount,
          status: 'failed',
          validityScore: null,
          classification: null,
          category: null,
          flags: [],
          detail: null,
          errorCode: code,
          errorMessage: truncateMessage(
            error instanceof Error ? error.message : String(error),
          ),
          scoredAt: null,
        })
      }
    }

    const aggregate = buildAggregate(items)
    const failure =
      aggregate.scoredCount === 0 && aggregate.failedCount > 0
        ? {
            code: 'CLINICAL_VALIDITY_SCORER_FAILED',
            message: 'Scorer failed for every transcript',
          }
        : null
    await persistRun(client, claimedRun, items, aggregate, failure)

    process.stdout.write(
      `${JSON.stringify({
        runId: claimedRun.id,
        workspaceId: claimedRun.workspace_id,
        status: failure ? 'failed' : 'succeeded',
        sessionCount: aggregate.sessionCount,
        scoredCount: aggregate.scoredCount,
        failedCount: aggregate.failedCount,
        meanValidityScore: aggregate.meanValidityScore,
      })}\n`,
    )
  } catch (error) {
    const code =
      error instanceof ScorerJobError
        ? error.code
        : 'CLINICAL_VALIDITY_JOB_FAILED'
    const message = truncateMessage(
      error instanceof Error ? error.message : String(error),
    )
    if (claimedRun) {
      await client
        .query(
          `UPDATE clinical_validity_runs
              SET status = 'failed',
                  error_code = $2,
                  error_message = $3,
                  completed_at = NOW(),
                  updated_at = NOW()
            WHERE id = $1`,
          [claimedRun.id, code, message],
        )
        .catch(() => {})
    }
    process.stderr.write(`${JSON.stringify({ code, message })}\n`)
    process.exitCode = 1
  } finally {
    await client.end().catch(() => {})
  }
}

await main()
