/**
 * Database restore verification helpers for the backup recovery test job.
 */
import { spawnSync } from 'node:child_process'

import pg from 'pg'

import { buildPgClientEnv } from './backup-config.mjs'
import { RecoveryJobError, truncateMessage } from './recovery-common.mjs'

const { Client } = pg

const KEY_TABLES = ['workspaces', 'users', 'backup_runs']
const BACKUP_COLUMNS = `id, workspace_id, status, storage_key,
  plaintext_size_bytes, sha256`
const PG_RESTORE_TIMEOUT_MS = 120_000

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

async function selectBackupRun(client, workspaceId, backupRunId) {
  if (backupRunId) {
    const result = await client.query(
      `SELECT ${BACKUP_COLUMNS}
         FROM backup_runs
        WHERE id = $1 AND workspace_id = $2`,
      [backupRunId, workspaceId],
    )
    return result.rows[0] ?? null
  }
  const result = await client.query(
    `SELECT ${BACKUP_COLUMNS}
       FROM backup_runs
      WHERE workspace_id = $1
        AND storage_key IS NOT NULL
        AND sha256 IS NOT NULL
        AND status IN ('succeeded', 'verified')
      ORDER BY created_at DESC, id DESC
      LIMIT 1`,
    [workspaceId],
  )
  return result.rows[0] ?? null
}

function sanitizedChildBaseEnv() {
  const childEnv = { ...process.env }
  delete childEnv.AUTH0_RECOVERY_CLIENT_SECRET
  delete childEnv.AUTH0_RECOVERY_CLIENT_ID
  delete childEnv.AUTH0_RECOVERY_DOMAIN
  return childEnv
}

function runPgRestore(dbConfig, scratchDatabase, dumpPath) {
  const result = spawnSync(
    'pg_restore',
    [
      '--no-owner',
      '--no-privileges',
      '--exit-on-error',
      '--dbname',
      scratchDatabase,
      dumpPath,
    ],
    {
      env: buildPgClientEnv(
        { ...dbConfig, database: scratchDatabase },
        sanitizedChildBaseEnv(),
      ),
      encoding: 'utf8',
      timeout: PG_RESTORE_TIMEOUT_MS,
    },
  )
  if (result.error) {
    return { succeeded: false, detail: 'pg_restore could not be executed' }
  }
  if (result.status !== 0) {
    return {
      succeeded: false,
      detail: truncateMessage(
        result.stderr || `pg_restore exited with status ${result.status}`,
      ),
    }
  }
  return { succeeded: true, detail: null }
}

async function countSchemaMigrations(client) {
  try {
    const result = await client.query(
      'SELECT COUNT(*)::int AS count FROM schema_migrations',
    )
    const count = Number(result.rows[0]?.count)
    return Number.isFinite(count) ? count : null
  } catch {
    return null
  }
}

async function countPublicTables(client) {
  try {
    const result = await client.query(
      `SELECT COUNT(*)::int AS count
         FROM information_schema.tables
        WHERE table_schema = 'public'
          AND table_type = 'BASE TABLE'`,
    )
    const count = Number(result.rows[0]?.count)
    return Number.isFinite(count) ? count : null
  } catch {
    return null
  }
}

async function tableRowCount(client, table) {
  try {
    const exists = await client.query(
      'SELECT to_regclass($1) AS relation',
      [`public.${table}`],
    )
    if (!exists.rows[0]?.relation) return null
    const result = await client.query(
      `SELECT COUNT(*)::int AS count FROM "${table}"`,
    )
    const count = Number(result.rows[0]?.count)
    return Number.isFinite(count) ? count : null
  } catch {
    return null
  }
}

async function collectDatabaseChecks(sourceClient, scratchConfig) {
  const scratchClient = new Client(scratchConfig)
  try {
    await scratchClient.connect()
  } catch (error) {
    throw new RecoveryJobError(
      'RECOVERY_TEST_SCRATCH_UNAVAILABLE',
      truncateMessage(error instanceof Error ? error.message : error),
    )
  }
  try {
    const sourceMigrations = await countSchemaMigrations(sourceClient)
    const restoredMigrations = await countSchemaMigrations(scratchClient)
    const sourceTables = await countPublicTables(sourceClient)
    const restoredTables = await countPublicTables(scratchClient)

    const tableCounts = {}
    let comparedTables = 0
    let rowCountsMatch = true
    for (const table of KEY_TABLES) {
      const sourceRows = await tableRowCount(sourceClient, table)
      const restoredRows = await tableRowCount(scratchClient, table)
      if (sourceRows !== null || restoredRows !== null) {
        tableCounts[table] = { source: sourceRows, restored: restoredRows }
        comparedTables += 1
        if (sourceRows !== restoredRows) rowCountsMatch = false
      }
    }
    if (comparedTables === 0) rowCountsMatch = false

    return {
      schemaMigrations: {
        source: sourceMigrations,
        restored: restoredMigrations,
        match:
          sourceMigrations !== null &&
          restoredMigrations !== null &&
          sourceMigrations === restoredMigrations,
      },
      tableCount: {
        source: sourceTables,
        restored: restoredTables,
        match:
          sourceTables !== null &&
          restoredTables !== null &&
          sourceTables === restoredTables,
      },
      rowCounts: {
        tables: tableCounts,
        match: rowCountsMatch,
      },
    }
  } finally {
    await scratchClient.end().catch(() => {})
  }
}

async function createScratchDatabase(client, scratchDatabase) {
  try {
    await client.query(`CREATE DATABASE "${scratchDatabase}"`)
  } catch (error) {
    throw new RecoveryJobError(
      'RECOVERY_TEST_SCRATCH_CREATE_FAILED',
      truncateMessage(error instanceof Error ? error.message : error),
    )
  }
}

async function dropScratchDatabase(client, scratchDatabase) {
  try {
    await client.query(`DROP DATABASE IF EXISTS "${scratchDatabase}" WITH (FORCE)`)
  } catch (error) {
    return {
      dropped: false,
      detail: truncateMessage(error instanceof Error ? error.message : error),
    }
  }
  try {
    const remaining = await client.query(
      'SELECT 1 FROM pg_database WHERE datname = $1',
      [scratchDatabase],
    )
    if (remaining.rows.length > 0) {
      return { dropped: false, detail: 'Scratch database still exists' }
    }
    return { dropped: true, detail: null }
  } catch (error) {
    return {
      dropped: false,
      detail: truncateMessage(error instanceof Error ? error.message : error),
    }
  }
}

export {
  checksumMatches,
  collectDatabaseChecks,
  createScratchDatabase,
  dropScratchDatabase,
  runPgRestore,
  selectBackupRun,
}
