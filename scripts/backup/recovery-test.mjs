#!/usr/bin/env node
/**
 * Backup recovery test job.
 *
 * Processes queued `recovery_test_runs` rows:
 *
 * - `kind=database`: downloads a stored encrypted backup, decrypts it,
 *   verifies the recorded SHA-256 and size, restores it with
 *   `pg_restore --no-owner --no-privileges` into a scratch database, compares
 *   schema migrations, table counts, and key-table row counts against the
 *   source database, records the real checks, and drops the scratch database.
 * - `kind=auth0_config`: probes the Auth0 management API with the configured
 *   `AUTH0_RECOVERY_*` credentials and records the real outcome.
 *
 * Usage:
 *   node scripts/backup/recovery-test.mjs [--run-id <uuid>] [--backup-run-id <uuid>]
 *
 * Required env for database restore:
 *   DATABASE_URL or DB_HOST/DB_PORT/DB_NAME/DB_USER/DB_PASSWORD
 *   BACKUP_ENCRYPTION_KEY      32-byte key (64 hex chars or base64)
 *   BACKUP_STORAGE_PROVIDER    local | s3 | gcs | azure (+ provider options)
 *   RECOVERY_TEST_DB_NAME      optional pre-provisioned scratch database; when
 *                              absent the database role must have CREATEDB
 * Required env for Auth0 config recovery:
 *   AUTH0_RECOVERY_DOMAIN, AUTH0_RECOVERY_CLIENT_ID, AUTH0_RECOVERY_CLIENT_SECRET
 *
 * Missing required config exits 2 with one JSON line on stderr:
 *   {"code":"<STABLE_CODE>","missing":[...]}
 * Secrets and backup contents are never logged.
 */

import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import pg from 'pg'

import {
  buildPgClientEnv,
  resolveDbConfig,
  resolveEncryptionConfig,
  resolveStorageConfig,
} from './backup-config.mjs'
import { decryptBackupPayload, sha256Hex } from './crypto.mjs'
import { createStorageAdapter } from './storage.mjs'
import { isAuth0RecoveryConfigured, runAuth0Probe } from './recovery-auth0.mjs'
import { RecoveryJobError, truncateMessage } from './recovery-common.mjs'
import {
  checksumMatches,
  collectDatabaseChecks,
  createScratchDatabase,
  dropScratchDatabase,
} from './recovery-database.mjs'

const { Client } = pg

const RUN_COLUMNS = `id, workspace_id, requested_by, kind, backup_run_id,
  status, checks, error_code, error_message, created_at, started_at,
  completed_at`

const BACKUP_COLUMNS = `id, workspace_id, status, storage_key,
  plaintext_size_bytes, sha256`

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SAFE_IDENTIFIER_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/
const MAX_IDENTIFIER_LENGTH = 63
const PG_RESTORE_TIMEOUT_MS = 120_000

function failClosed(code, missing) {
  process.stderr.write(`${JSON.stringify({ code, missing })}\n`)
  process.exit(2)
}

function emitJson(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`)
}

function parseArgs(argv) {
  let runId = null
  let backupRunId = null
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') {
      process.stdout.write(
        'Usage: node scripts/backup/recovery-test.mjs [--run-id <uuid>] [--backup-run-id <uuid>]\n',
      )
      process.exit(0)
    }
    if (arg === '--run-id' || arg === '--backup-run-id') {
      const value = argv[index + 1]
      if (!value) {
        failClosed('RECOVERY_TEST_INVALID_ARGUMENT', [arg])
      }
      if (arg === '--run-id') runId = value
      else backupRunId = value
      index += 1
      continue
    }
    failClosed('RECOVERY_TEST_INVALID_ARGUMENT', [arg])
  }
  if (runId !== null && !UUID_PATTERN.test(runId)) {
    failClosed('RECOVERY_TEST_INVALID_ARGUMENT', ['--run-id'])
  }
  if (backupRunId !== null && !UUID_PATTERN.test(backupRunId)) {
    failClosed('RECOVERY_TEST_INVALID_ARGUMENT', ['--backup-run-id'])
  }
  return { runId, backupRunId }
}

function assertSafeScratchName(name) {
  if (
    !SAFE_IDENTIFIER_PATTERN.test(name) ||
    name.length > MAX_IDENTIFIER_LENGTH
  ) {
    failClosed('RECOVERY_TEST_INVALID_ARGUMENT', ['RECOVERY_TEST_DB_NAME'])
  }
}

function deriveScratchName(databaseName) {
  const suffix = randomBytes(4).toString('hex')
  const fixedLength = '_recovery_'.length + suffix.length
  const base = databaseName
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '_')
    .slice(0, MAX_IDENTIFIER_LENGTH - fixedLength)
  const prefix = /^[a-z_]/.test(base) ? base : `db_${base}`
  return `${prefix}_recovery_${suffix}`
}

function sanitizedChildBaseEnv() {
  const childEnv = { ...process.env }
  delete childEnv.AUTH0_RECOVERY_CLIENT_SECRET
  delete childEnv.AUTH0_RECOVERY_CLIENT_ID
  delete childEnv.AUTH0_RECOVERY_DOMAIN
  return childEnv
}

async function peekNextQueuedRun(client, runId) {
  const result = runId
    ? await client.query(
        `SELECT ${RUN_COLUMNS}
           FROM recovery_test_runs
          WHERE id = $1 AND status = 'queued'`,
        [runId],
      )
    : await client.query(
        `SELECT ${RUN_COLUMNS}
           FROM recovery_test_runs
          WHERE status = 'queued'
          ORDER BY created_at ASC, id ASC
          LIMIT 1`,
      )
  return result.rows[0] ?? null
}

async function claimRun(client, runId) {
  await client.query('BEGIN')
  try {
    const selected = await client.query(
      `SELECT ${RUN_COLUMNS}
         FROM recovery_test_runs
        WHERE id = $1 AND status = 'queued'
        FOR UPDATE SKIP LOCKED`,
      [runId],
    )
    const row = selected.rows[0]
    if (!row) {
      await client.query('COMMIT')
      return null
    }
    const updated = await client.query(
      `UPDATE recovery_test_runs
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

async function recordRunResult(client, runId, status, checks, errorCode, errorMessage) {
  await client.query(
    `UPDATE recovery_test_runs
        SET status = $2,
            checks = $3::jsonb,
            error_code = $4,
            error_message = $5,
            completed_at = NOW(),
            updated_at = NOW()
      WHERE id = $1`,
    [
      runId,
      status,
      JSON.stringify(checks),
      errorCode,
      errorMessage ? truncateMessage(errorMessage) : null,
    ],
  )
}

async function processDatabaseRun({
  client,
  claimed,
  dbConfig,
  env,
  explicitScratch,
  scratchDatabase,
  backupRunIdArg,
}) {
  const checks = {
    backupRunId: claimed.backup_run_id ?? null,
    checksumMatch: false,
    sizeMatch: false,
    restore: { succeeded: false },
    schemaMigrations: null,
    tableCount: null,
    rowCounts: null,
    scratchDatabaseDropped: false,
  }
  let failureCode = null
  let failureMessage = null
  let tempDir = null
  let scratchCreatedHere = false

  try {
    const encryption = resolveEncryptionConfig(env)
    if (!encryption.ok) {
      throw new RecoveryJobError(encryption.code, 'Backup encryption key is not configured')
    }
    const storage = resolveStorageConfig(env)
    if (!storage.ok) {
      throw new RecoveryJobError(
        'BACKUP_NOT_CONFIGURED',
        'Backup storage is not configured',
      )
    }
    const adapter = await createStorageAdapter({
      provider: storage.provider,
      options: storage.options,
    })

    const backupRow = await selectBackupRun(
      client,
      claimed.workspace_id,
      backupRunIdArg ?? claimed.backup_run_id ?? null,
    )
    if (!backupRow) {
      throw new RecoveryJobError(
        'BACKUP_RUN_NOT_FOUND',
        'No backup run matches the recovery test',
      )
    }
    checks.backupRunId = backupRow.id
    if (!backupRow.storage_key || !backupRow.sha256) {
      throw new RecoveryJobError(
        'BACKUP_RUN_NOT_RESTORABLE',
        'Backup run has no stored artifact or checksum',
      )
    }

    if (!explicitScratch) {
      await createScratchDatabase(client, scratchDatabase)
      scratchCreatedHere = true
    }

    const ciphertext = await adapter.get(backupRow.storage_key)
    const plaintext = decryptBackupPayload(ciphertext, encryption.key)
    const actualSha256 = sha256Hex(plaintext)
    checks.checksumMatch = checksumMatches(backupRow.sha256, actualSha256)
    const recordedSize =
      backupRow.plaintext_size_bytes === null ||
      backupRow.plaintext_size_bytes === undefined
        ? null
        : Number(backupRow.plaintext_size_bytes)
    checks.sizeMatch =
      recordedSize === null || recordedSize === plaintext.length

    if (!checks.checksumMatch) {
      failureCode = 'RECOVERY_TEST_CHECKSUM_MISMATCH'
      failureMessage =
        'Decrypted backup checksum does not match the recorded sha256'
      checks.restore = { succeeded: false, skipped: true }
    } else if (!checks.sizeMatch) {
      failureCode = 'RECOVERY_TEST_SIZE_MISMATCH'
      failureMessage =
        'Decrypted backup size does not match the recorded plaintext size'
      checks.restore = { succeeded: false, skipped: true }
    } else {
      tempDir = await mkdtemp(path.join(os.tmpdir(), 'pixelated-recovery-'))
      const dumpPath = path.join(tempDir, `${claimed.id}.dump`)
      await writeFile(dumpPath, plaintext, { mode: 0o600 })

      const restore = runPgRestore(dbConfig, scratchDatabase, dumpPath)
      checks.restore = {
        succeeded: restore.succeeded,
        ...(restore.detail ? { detail: restore.detail } : {}),
      }
      if (!restore.succeeded) {
        failureCode = 'RECOVERY_TEST_RESTORE_FAILED'
        failureMessage = restore.detail ?? 'pg_restore could not restore the backup'
      } else {
        const scratchConfig = { ...dbConfig, database: scratchDatabase }
        const dbChecks = await collectDatabaseChecks(client, scratchConfig)
        checks.schemaMigrations = dbChecks.schemaMigrations
        checks.tableCount = dbChecks.tableCount
        checks.rowCounts = dbChecks.rowCounts

        if (!dbChecks.schemaMigrations.match) {
          failureCode = 'RECOVERY_TEST_SCHEMA_MISMATCH'
          failureMessage =
            'Restored schema_migrations count does not match the source database'
        } else if (!dbChecks.tableCount.match) {
          failureCode = 'RECOVERY_TEST_TABLE_MISMATCH'
          failureMessage =
            'Restored public table count does not match the source database'
        } else if (!dbChecks.rowCounts.match) {
          failureCode = 'RECOVERY_TEST_ROW_COUNT_MISMATCH'
          failureMessage =
            'Restored key-table row counts do not match the source database'
        }
      }
    }
  } catch (error) {
    failureCode =
      error instanceof RecoveryJobError
        ? error.code
        : 'RECOVERY_TEST_FAILED'
    failureMessage = truncateMessage(
      error instanceof Error ? error.message : error,
    )
  } finally {
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true }).catch(() => {})
    }
    if (explicitScratch || scratchCreatedHere) {
      const drop = await dropScratchDatabase(client, scratchDatabase)
      checks.scratchDatabaseDropped = drop.dropped
      if (!drop.dropped) {
        if (failureCode === null) {
          failureCode = 'RECOVERY_TEST_SCRATCH_DROP_FAILED'
          failureMessage =
            drop.detail ?? 'Scratch database could not be dropped'
        }
      }
    }
  }

  const passed = failureCode === null && checks.scratchDatabaseDropped
  if (!passed && failureCode === null) {
    failureCode = 'RECOVERY_TEST_FAILED'
    failureMessage = failureMessage ?? 'Recovery test did not pass'
  }
  const status = passed ? 'passed' : 'failed'
  await recordRunResult(
    client,
    claimed.id,
    status,
    checks,
    passed ? null : failureCode,
    passed ? null : failureMessage,
  )
  return {
    runId: claimed.id,
    status,
    kind: claimed.kind,
    backupRunId: checks.backupRunId,
    checks,
    errorCode: passed ? null : failureCode,
  }
}

async function processAuth0Run(client, claimed, env) {
  const probe = await runAuth0Probe(env)
  const status = probe.errorCode === null ? 'passed' : 'failed'
  await recordRunResult(
    client,
    claimed.id,
    status,
    probe.checks,
    probe.errorCode,
    probe.errorMessage,
  )
  return {
    runId: claimed.id,
    status,
    kind: claimed.kind,
    checks: probe.checks,
    errorCode: probe.errorCode,
  }
}

async function main() {
  const { runId, backupRunId } = parseArgs(process.argv.slice(2))
  const dbResolved = resolveDbConfig(process.env)
  if (!dbResolved.ok) {
    failClosed(dbResolved.code, dbResolved.missing)
  }
  const dbConfig = dbResolved.config
  const env = process.env

  const client = new Client(dbConfig)
  try {
    await client.connect()
  } catch (error) {
    process.stderr.write(
      `${JSON.stringify({
        code: 'BACKUP_DB_UNAVAILABLE',
        error: truncateMessage(error instanceof Error ? error.message : error),
      })}\n`,
    )
    process.exit(1)
  }

  let processedCount = 0
  let anyFailed = false
  let lastSummary = null

  try {
    for (;;) {
      const candidate = await peekNextQueuedRun(client, runId)
      if (!candidate) {
        if (runId && processedCount === 0) {
          process.stderr.write(
            `${JSON.stringify({
              code: 'RECOVERY_TEST_RUN_NOT_FOUND',
              runId,
            })}\n`,
          )
          process.exitCode = 1
          return
        }
        break
      }

      if (candidate.kind === 'auth0_config') {
        if (!isAuth0RecoveryConfigured(env)) {
          failClosed('AUTH0_RECOVERY_NOT_CONFIGURED', [
            'AUTH0_RECOVERY_DOMAIN',
            'AUTH0_RECOVERY_CLIENT_ID',
            'AUTH0_RECOVERY_CLIENT_SECRET',
          ])
        }
        const claimed = await claimRun(client, candidate.id)
        if (!claimed) continue
        const summary = await processAuth0Run(client, claimed, env)
        processedCount += 1
        if (summary.status === 'failed') anyFailed = true
        lastSummary = summary
        if (runId) break
        continue
      }

      if (candidate.kind !== 'database') {
        throw new RecoveryJobError(
          'RECOVERY_TEST_UNSUPPORTED_KIND',
          `Unsupported recovery test kind: ${candidate.kind}`,
        )
      }

      const explicitScratch = (env.RECOVERY_TEST_DB_NAME ?? '').trim()
      let scratchDatabase
      if (explicitScratch) {
        assertSafeScratchName(explicitScratch)
        if (explicitScratch === dbConfig.database) {
          failClosed('RECOVERY_TEST_INVALID_ARGUMENT', [
            'RECOVERY_TEST_DB_NAME',
          ])
        }
        scratchDatabase = explicitScratch
      } else {
        const capability = await client.query(
          `SELECT (rolcreatedb OR rolsuper) AS can_create
             FROM pg_roles
            WHERE rolname = current_user`,
        )
        if (capability.rows[0]?.can_create !== true) {
          failClosed('RECOVERY_TEST_ENVIRONMENT_UNAVAILABLE', [
            'RECOVERY_TEST_DB_NAME',
          ])
        }
        scratchDatabase = deriveScratchName(dbConfig.database)
      }

      const encryption = resolveEncryptionConfig(env)
      if (!encryption.ok) {
        failClosed(encryption.code, encryption.missing)
      }
      const storage = resolveStorageConfig(env)
      if (!storage.ok) {
        failClosed(storage.code, storage.missing)
      }

      const claimed = await claimRun(client, candidate.id)
      if (!claimed) continue
      const summary = await processDatabaseRun({
        client,
        claimed,
        dbConfig,
        env,
        explicitScratch: Boolean(explicitScratch),
        scratchDatabase,
        backupRunIdArg: backupRunId,
      })
      processedCount += 1
      if (summary.status === 'failed') anyFailed = true
      lastSummary = summary
      if (runId) break
    }

    if (processedCount === 0) {
      emitJson({ status: 'idle', code: 'NO_QUEUED_RECOVERY_TEST_RUN' })
      return
    }
    emitJson(lastSummary)
    if (anyFailed) process.exitCode = 1
  } catch (error) {
    const code =
      error instanceof RecoveryJobError
        ? error.code
        : 'RECOVERY_TEST_FAILED'
    process.stderr.write(
      `${JSON.stringify({
        code,
        error: truncateMessage(error instanceof Error ? error.message : error),
      })}\n`,
    )
    process.exitCode = 1
  } finally {
    await client.end().catch(() => {})
  }
}

await main()
