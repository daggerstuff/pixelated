#!/usr/bin/env node
/**
 * Encrypted database backup job.
 *
 * Claims one queued `backup_runs` row (oldest first, or the row named by
 * `--run-id`), runs `pg_dump --format=custom --no-owner --no-privileges`,
 * encrypts the dump with AES-256-GCM using the persistent
 * `BACKUP_ENCRYPTION_KEY`, stores the ciphertext through the configured
 * storage adapter, and records checksum/size/key metadata on the row.
 *
 * Usage:
 *   node scripts/backup/db-backup.mjs [--run-id <uuid>]
 *
 * Required env:
 *   BACKUP_ENCRYPTION_KEY      32-byte key (64 hex chars or base64)
 *   BACKUP_ENCRYPTION_KEY_ID   optional non-secret key id (default: "default")
 *   BACKUP_STORAGE_PROVIDER    local | s3 | gcs | azure
 *   BACKUP_LOCAL_DIR           local provider directory
 *   BACKUP_S3_BUCKET           s3 bucket
 *   BACKUP_GCS_BUCKET          gcs bucket
 *   BACKUP_AZURE_CONTAINER     azure container (+ connection string or account key)
 *   DATABASE_URL or DB_HOST/DB_PORT/DB_NAME/DB_USER/DB_PASSWORD
 *
 * The database role must be able to read every table. EHR tables use FORCE
 * ROW LEVEL SECURITY, so the backup role needs BYPASSRLS (or superuser);
 * the least-privilege application role cannot dump them.
 *
 * Missing required config exits 2 with one JSON line on stderr:
 *   {"code":"<STABLE_CODE>","missing":[...]}
 * Secrets and dump contents are never logged.
 */

import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import pg from 'pg'

import {
  buildPgClientEnv,
  resolveBackupConfig,
} from './backup-config.mjs'
import { encryptBackupPayload, sha256Hex } from './crypto.mjs'
import { createStorageAdapter } from './storage.mjs'

const { Client } = pg

const RUN_COLUMNS = `id, workspace_id, requested_by, kind, status,
  storage_provider, storage_key, encryption_key_id, encryption_algorithm,
  encryption_iv, size_bytes, plaintext_size_bytes, sha256, verification,
  verification_detail, verified_at, error_code, error_message, created_at,
  started_at, completed_at`

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MAX_ERROR_MESSAGE_LENGTH = 500
const PG_DUMP_TIMEOUT_MS = 120_000

class BackupJobError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'BackupJobError'
    this.code = code
  }
}

function failClosed(code, missing) {
  process.stderr.write(`${JSON.stringify({ code, missing })}\n`)
  process.exit(2)
}

function emitJson(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`)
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
        'Usage: node scripts/backup/db-backup.mjs [--run-id <uuid>]\n',
      )
      process.exit(0)
    }
    if (arg === '--run-id') {
      const value = argv[index + 1]
      if (!value) {
        failClosed('BACKUP_INVALID_ARGUMENT', ['--run-id'])
      }
      runId = value
      index += 1
      continue
    }
    failClosed('BACKUP_INVALID_ARGUMENT', [arg])
  }
  if (runId !== null && !UUID_PATTERN.test(runId)) {
    failClosed('BACKUP_INVALID_ARGUMENT', ['--run-id'])
  }
  return { runId }
}

async function claimRun(client, runId) {
  await client.query('BEGIN')
  try {
    const result = runId
      ? await client.query(
          `SELECT ${RUN_COLUMNS}
             FROM backup_runs
            WHERE id = $1 AND status = 'queued'
            FOR UPDATE SKIP LOCKED`,
          [runId],
        )
      : await client.query(
          `SELECT ${RUN_COLUMNS}
             FROM backup_runs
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
      `UPDATE backup_runs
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

async function markRunFailed(client, runId, code, message) {
  await client
    .query(
      `UPDATE backup_runs
          SET status = 'failed',
              error_code = $2,
              error_message = $3,
              completed_at = NOW(),
              updated_at = NOW()
        WHERE id = $1`,
      [runId, code, truncateMessage(message)],
    )
    .catch(() => {})
}

function runPgDump(dbConfig, dumpPath) {
  const result = spawnSync(
    'pg_dump',
    [
      '--format=custom',
      '--no-owner',
      '--no-privileges',
      '--file',
      dumpPath,
    ],
    {
      env: buildPgClientEnv(dbConfig),
      encoding: 'utf8',
      timeout: PG_DUMP_TIMEOUT_MS,
    },
  )
  if (result.error) {
    throw new BackupJobError(
      'PG_DUMP_UNAVAILABLE',
      'pg_dump could not be executed',
    )
  }
  if (result.status !== 0) {
    throw new BackupJobError(
      'BACKUP_DUMP_FAILED',
      truncateMessage(
        result.stderr || `pg_dump exited with status ${result.status}`,
      ),
    )
  }
}

function buildStorageKey(runId, now = new Date()) {
  const year = String(now.getUTCFullYear())
  const month = String(now.getUTCMonth() + 1).padStart(2, '0')
  return `backups/${year}/${month}/${runId}.dump.enc`
}

async function main() {
  const { runId } = parseArgs(process.argv.slice(2))
  const resolved = resolveBackupConfig(process.env)
  if (!resolved.ok) {
    failClosed(resolved.code, resolved.missing)
  }
  const { config } = resolved

  let adapter
  try {
    adapter = await createStorageAdapter(config.storage)
  } catch (error) {
    process.stderr.write(
      `${JSON.stringify({
        code: 'BACKUP_STORAGE_UNAVAILABLE',
        error: truncateMessage(error instanceof Error ? error.message : error),
      })}\n`,
    )
    process.exit(1)
  }

  const client = new Client(config.db)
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

  let claimed = null
  let tempDir = null
  try {
    claimed = await claimRun(client, runId)
    if (!claimed) {
      if (runId) {
        throw new BackupJobError(
          'BACKUP_RUN_NOT_FOUND',
          'No queued backup run matches the requested id',
        )
      }
      emitJson({ status: 'idle', code: 'NO_QUEUED_BACKUP_RUN' })
      return
    }

    tempDir = await mkdtemp(path.join(os.tmpdir(), 'pixelated-backup-'))
    const dumpPath = path.join(tempDir, `${claimed.id}.dump`)

    runPgDump(config.db, dumpPath)

    const dumpStats = await stat(dumpPath)
    if (!dumpStats.isFile() || dumpStats.size === 0) {
      throw new BackupJobError(
        'BACKUP_DUMP_EMPTY',
        'pg_dump produced no dump output',
      )
    }
    const plaintext = await readFile(dumpPath)
    const plaintextSize = plaintext.length
    const checksum = sha256Hex(plaintext)
    const { envelope, iv, algorithm } = encryptBackupPayload(
      plaintext,
      config.encryptionKey,
    )
    const storageKey = buildStorageKey(claimed.id)

    await adapter.put(storageKey, envelope)

    const updated = await client.query(
      `UPDATE backup_runs
          SET status = 'succeeded',
              storage_provider = $2,
              storage_key = $3,
              encryption_key_id = $4,
              encryption_algorithm = $5,
              encryption_iv = $6,
              size_bytes = $7,
              plaintext_size_bytes = $8,
              sha256 = $9,
              verification = 'pending',
              verification_detail = NULL,
              verified_at = NULL,
              error_code = NULL,
              error_message = NULL,
              completed_at = NOW(),
              updated_at = NOW()
        WHERE id = $1
        RETURNING ${RUN_COLUMNS}`,
      [
        claimed.id,
        config.storage.provider,
        storageKey,
        config.encryptionKeyId,
        algorithm,
        iv,
        envelope.length,
        plaintextSize,
        checksum,
      ],
    )
    const row = updated.rows[0]
    if (!row) {
      throw new BackupJobError(
        'BACKUP_RUN_UPDATE_FAILED',
        'Backup run row disappeared before completion',
      )
    }

    emitJson({
      runId: row.id,
      status: row.status,
      storageProvider: row.storage_provider,
      storageKey: row.storage_key,
      encryptionKeyId: row.encryption_key_id,
      encryptionAlgorithm: row.encryption_algorithm,
      encryptionIv: row.encryption_iv,
      sizeBytes: Number(row.size_bytes),
      plaintextSizeBytes: Number(row.plaintext_size_bytes),
      sha256: row.sha256,
    })
  } catch (error) {
    const code =
      error instanceof BackupJobError ? error.code : 'BACKUP_RUN_FAILED'
    const message = truncateMessage(
      error instanceof Error ? error.message : error,
    )
    if (claimed) {
      await markRunFailed(client, claimed.id, code, message)
    }
    process.stderr.write(
      `${JSON.stringify({ code, error: message, runId: claimed?.id ?? null })}\n`,
    )
    process.exitCode = 1
  } finally {
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true }).catch(() => {})
    }
    await client.end().catch(() => {})
  }
}

await main()
