import { query } from '@/lib/db'

const RECOVERY_TEST_HISTORY_LIMIT = 50

const RECOVERY_TEST_COLUMNS = `id, workspace_id, requested_by, kind,
  backup_run_id, status, checks, error_code, error_message, created_at,
  started_at, completed_at`

const LIST_RECOVERY_TEST_RUNS_SQL = `SELECT ${RECOVERY_TEST_COLUMNS}
  FROM recovery_test_runs
 WHERE workspace_id = $1
 ORDER BY created_at DESC, id DESC
 LIMIT $2`

const INSERT_RECOVERY_TEST_RUN_SQL = `INSERT INTO recovery_test_runs
  (workspace_id, requested_by, kind, backup_run_id)
VALUES ($1, $2, $3, $4)
RETURNING ${RECOVERY_TEST_COLUMNS}`

const SELECT_BACKUP_RUN_FOR_RECOVERY_SQL =
  'SELECT id, status, storage_key, sha256 FROM backup_runs WHERE id = $1 AND workspace_id = $2'

const PROBE_SCRATCH_CAPABILITY_SQL = `SELECT (rolcreatedb OR rolsuper) AS can_create
  FROM pg_roles
 WHERE rolname = current_user`

export type RecoveryTestKind = 'database' | 'auth0_config'

interface RecoveryTestRunRow {
  id: string
  workspace_id: string
  requested_by: string | null
  kind: string
  backup_run_id: string | null
  status: string
  checks: unknown
  error_code: string | null
  error_message: string | null
  created_at: Date | string | null
  started_at: Date | string | null
  completed_at: Date | string | null
}

export interface RecoveryTestRunPayload {
  id: string
  kind: string
  status: string
  backupRunId: string | null
  checks: Record<string, unknown> | null
  errorCode: string | null
  errorMessage: string | null
  requestedBy: string | null
  createdAt: string | null
  startedAt: string | null
  completedAt: string | null
}

export interface RecoveryBackupRun {
  id: string
  status: string
  storageKey: string | null
  sha256: string | null
}

function toIsoOrNull(value: Date | string | null): string | null {
  if (value === null) return null
  const parsed = value instanceof Date ? value : new Date(value)
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString()
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeJsonRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value)
      return isRecord(parsed) ? parsed : null
    } catch {
      return null
    }
  }
  return isRecord(value) ? value : null
}

function mapRecoveryTestRunRow(
  row: RecoveryTestRunRow,
): RecoveryTestRunPayload {
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    backupRunId: row.backup_run_id,
    checks: normalizeJsonRecord(row.checks),
    errorCode: row.error_code,
    errorMessage: row.error_message,
    requestedBy: row.requested_by,
    createdAt: toIsoOrNull(row.created_at),
    startedAt: toIsoOrNull(row.started_at),
    completedAt: toIsoOrNull(row.completed_at),
  }
}

export function isAuth0RecoveryConfigured(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    (env['AUTH0_RECOVERY_DOMAIN'] ?? '').trim().length > 0 &&
    (env['AUTH0_RECOVERY_CLIENT_ID'] ?? '').trim().length > 0 &&
    (env['AUTH0_RECOVERY_CLIENT_SECRET'] ?? '').trim().length > 0
  )
}

async function canCreateRecoveryScratchDatabase(): Promise<boolean> {
  const result = await query<{ can_create: boolean }>(
    PROBE_SCRATCH_CAPABILITY_SQL,
  )
  return result.rows[0]?.can_create ?? false
}

export async function isRecoveryTestEnvironmentAvailable(
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  if ((env['RECOVERY_TEST_DB_NAME'] ?? '').trim().length > 0) return true
  return canCreateRecoveryScratchDatabase()
}

export async function listRecoveryTestRuns(
  workspaceId: string,
): Promise<RecoveryTestRunPayload[]> {
  const result = await query<RecoveryTestRunRow>(LIST_RECOVERY_TEST_RUNS_SQL, [
    workspaceId,
    RECOVERY_TEST_HISTORY_LIMIT,
  ])
  return result.rows.map(mapRecoveryTestRunRow)
}

export async function enqueueRecoveryTestRun(input: {
  userId: string
  workspaceId: string
  kind: RecoveryTestKind
  backupRunId: string | null
}): Promise<RecoveryTestRunPayload> {
  const result = await query<RecoveryTestRunRow>(INSERT_RECOVERY_TEST_RUN_SQL, [
    input.workspaceId,
    input.userId,
    input.kind,
    input.backupRunId,
  ])
  const row = result.rows[0]
  if (!row) {
    throw new Error('Recovery test run insert returned no row')
  }
  return mapRecoveryTestRunRow(row)
}

export async function getBackupRunForRecovery(
  backupRunId: string,
  workspaceId: string,
): Promise<RecoveryBackupRun | null> {
  const result = await query<{
    id: string
    status: string
    storage_key: string | null
    sha256: string | null
  }>(SELECT_BACKUP_RUN_FOR_RECOVERY_SQL, [backupRunId, workspaceId])
  const row = result.rows[0]
  if (!row) return null
  return {
    id: row.id,
    status: row.status,
    storageKey: row.storage_key,
    sha256: row.sha256,
  }
}

export function isRestorableBackupRun(run: RecoveryBackupRun): boolean {
  return (
    (run.status === 'succeeded' || run.status === 'verified') &&
    typeof run.storageKey === 'string' &&
    run.storageKey.length > 0 &&
    typeof run.sha256 === 'string' &&
    run.sha256.length > 0
  )
}
