#!/usr/bin/env node
/**
 * Backup verification job.
 *
 * Downloads the stored ciphertext for a backup run, decrypts it with the
 * persistent `BACKUP_ENCRYPTION_KEY`, verifies the plaintext SHA-256 and size
 * against the recorded row, and confirms `pg_restore --list` reads the
 * archive. Updates `verification`/`verified_at` and sets status `verified`
 * on success; records an honest failure otherwise.
 *
 * Usage:
 *   node scripts/backup/verify-backup.mjs [--run-id <uuid>]
 *
 * Missing required config exits 2 with one JSON line on stderr:
 *   {"code":"<STABLE_CODE>","missing":[...]}
 * Secrets and backup contents are never logged.
 */

import { spawnSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import pg from 'pg'

import { resolveBackupConfig } from './backup-config.mjs'
import { decryptBackupPayload, sha256Hex } from './crypto.mjs'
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
const PG_RESTORE_TIMEOUT_MS = 60_000

class VerifyJobError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'VerifyJobError'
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
        'Usage: node scripts/backup/verify-backup.mjs [--run-id <uuid>]\n',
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

async function selectRun(client, runId) {
  const result = runId
    ? await client.query(
        `SELECT ${RUN_COLUMNS} FROM backup_runs WHERE id = $1`,
        [runId],
      )
    : await client.query(
        `SELECT ${RUN_COLUMNS}
           FROM backup_runs
          WHERE storage_key IS NOT NULL
            AND sha256 IS NOT NULL
            AND status IN ('succeeded', 'verified')
          ORDER BY created_at DESC, id DESC
          LIMIT 1`,
      )
  return result.rows[0] ?? null
}

function checksumMatches(expected, actual) {
  if (typeof expected !== 'string') return false
  const normalized = expected.trim().toLowerCase()
  if (normalized.length !== actual.length) return false
  let mismatch = 0
  for (let index = 0; index < actual.length; index += 1) {
    mismatch |= normalized.charCodeAt(index) ^ actual.charCodeAt(index)
  }
  return mismatch === 0
}

async function checkArchiveReadable(plaintext, tempDir) {
  const dumpPath = path.join(tempDir, 'verify.dump')
  try {
    await writeFile(dumpPath, plaintext, { mode: 0o600 })
  } catch (error) {
    return {
      archiveReadable: false,
      detail: truncateMessage(
        error instanceof Error ? error.message : String(error),
      ),
    }
  }
  const result = spawnSync('pg_restore', ['--list', dumpPath], {
    encoding: 'utf8',
    timeout: PG_RESTORE_TIMEOUT_MS,
  })
  if (result.error) {
    return {
      archiveReadable: false,
      detail: 'pg_restore could not be executed',
    }
  }
  if (result.status !== 0) {
    return {
      archiveReadable: false,
      detail: truncateMessage(
        result.stderr || `pg_restore exited with status ${result.status}`,
      ),
    }
  }
  return { archiveReadable: true, detail: null }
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

  let tempDir = null
  try {
    const row = await selectRun(client, runId)
    if (!row) {
      if (runId) {
        throw new VerifyJobError(
          'BACKUP_RUN_NOT_FOUND',
          'No backup run matches the requested id',
        )
      }
      emitJson({ status: 'idle', code: 'NO_BACKUP_TO_VERIFY' })
      return
    }
    if (!row.storage_key || !row.sha256) {
      throw new VerifyJobError(
        'BACKUP_RUN_NOT_READY',
        'Backup run has no stored artifact or checksum',
      )
    }

    tempDir = await mkdtemp(path.join(os.tmpdir(), 'pixelated-verify-'))
    let failureCode = null
    let failureMessage = null
    let checksumMatch = false
    let sizeMatch = false
    let archiveReadable = false
    let archiveDetail = null
    let actualSha256 = null

    try {
      const ciphertext = await adapter.get(row.storage_key)
      const plaintext = decryptBackupPayload(
        ciphertext,
        config.encryptionKey,
      )
      actualSha256 = sha256Hex(plaintext)
      checksumMatch = checksumMatches(row.sha256, actualSha256)
      const recordedSize =
        row.plaintext_size_bytes === null ||
        row.plaintext_size_bytes === undefined
          ? null
          : Number(row.plaintext_size_bytes)
      sizeMatch =
        recordedSize === null || recordedSize === plaintext.length
      const archive = await checkArchiveReadable(plaintext, tempDir)
      archiveReadable = archive.archiveReadable
      archiveDetail = archive.detail
      if (!checksumMatch) {
        failureCode = 'BACKUP_VERIFICATION_FAILED'
        failureMessage = 'Decrypted backup checksum does not match the recorded sha256'
      } else if (!sizeMatch) {
        failureCode = 'BACKUP_VERIFICATION_FAILED'
        failureMessage = 'Decrypted backup size does not match the recorded size'
      } else if (!archiveReadable) {
        failureCode = 'BACKUP_VERIFICATION_FAILED'
        failureMessage = archiveDetail ?? 'pg_restore could not read the backup archive'
      }
    } catch (error) {
      failureCode = 'BACKUP_VERIFICATION_FAILED'
      failureMessage = truncateMessage(
        error instanceof Error ? error.message : error,
      )
    }

    const passed = failureCode === null
    const verificationDetail = {
      checksumMatch,
      sizeMatch,
      archiveReadable,
      archiveDetail,
      checkedAt: new Date().toISOString(),
    }

    if (passed) {
      await client.query(
        `UPDATE backup_runs
            SET status = 'verified',
                verification = 'passed',
                verification_detail = $2::jsonb,
                verified_at = NOW(),
                error_code = NULL,
                error_message = NULL,
                updated_at = NOW()
          WHERE id = $1`,
        [row.id, JSON.stringify(verificationDetail)],
      )
      emitJson({
        runId: row.id,
        status: 'verified',
        verification: 'passed',
        checksumMatch,
        sizeMatch,
        archiveReadable,
        sha256: actualSha256,
      })
      return
    }

    await client.query(
      `UPDATE backup_runs
          SET status = 'failed',
              verification = 'failed',
              verification_detail = $2::jsonb,
              verified_at = NULL,
              error_code = $3,
              error_message = $4,
              updated_at = NOW()
        WHERE id = $1`,
      [
        row.id,
        JSON.stringify(verificationDetail),
        failureCode,
        failureMessage,
      ],
    )
    emitJson({
      runId: row.id,
      status: 'failed',
      verification: 'failed',
      checksumMatch,
      sizeMatch,
      archiveReadable,
      errorCode: failureCode,
      errorMessage: failureMessage,
      sha256: actualSha256,
    })
    process.exitCode = 1
  } catch (error) {
    const code =
      error instanceof VerifyJobError ? error.code : 'BACKUP_VERIFY_FAILED'
    const message = truncateMessage(
      error instanceof Error ? error.message : error,
    )
    process.stderr.write(
      `${JSON.stringify({ code, error: message, runId: runId ?? null })}\n`,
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
