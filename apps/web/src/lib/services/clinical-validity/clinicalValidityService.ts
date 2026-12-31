import { resolveInternalUserId } from '@/lib/auth/internal-identity'
import type { Session } from '@/lib/auth/session'
import { query } from '@/lib/db'

const CLINICAL_VALIDITY_RUN_HISTORY_LIMIT = 20

const RUN_COLUMNS = `id, workspace_id, requested_by, scope, status,
  session_count, scored_count, failed_count, aggregate, error_code,
  error_message, created_at, started_at, completed_at`

const LIST_RUNS_SQL = `SELECT ${RUN_COLUMNS}
  FROM clinical_validity_runs
 WHERE workspace_id = $1
 ORDER BY created_at DESC, id DESC
 LIMIT $2`

const INSERT_RUN_SQL = `INSERT INTO clinical_validity_runs
  (workspace_id, requested_by, scope)
VALUES ($1, $2, 'workspace')
RETURNING ${RUN_COLUMNS}`

interface ClinicalValidityRunRow {
  id: string
  workspace_id: string
  requested_by: string | null
  scope: string
  status: string
  session_count: number | string | null
  scored_count: number | string | null
  failed_count: number | string | null
  aggregate: unknown
  error_code: string | null
  error_message: string | null
  created_at: Date | string | null
  started_at: Date | string | null
  completed_at: Date | string | null
}

interface ClinicalValidityRunPayload {
  id: string
  scope: string
  status: string
  sessionCount: number
  scoredCount: number
  failedCount: number
  aggregate: Record<string, unknown> | null
  errorCode: string | null
  errorMessage: string | null
  createdAt: string | null
  startedAt: string | null
  completedAt: string | null
}

interface ClinicalValidityActor {
  userId: string | null
  workspaceId: string | null
}

function toCount(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value ?? 0)
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : 0
}

function toIsoOrNull(value: Date | string | null): string | null {
  if (value === null) return null
  const parsed = value instanceof Date ? value : new Date(value)
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString()
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeAggregate(value: unknown): Record<string, unknown> | null {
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

function mapClinicalValidityRunRow(
  row: ClinicalValidityRunRow,
): ClinicalValidityRunPayload {
  return {
    id: row.id,
    scope: row.scope,
    status: row.status,
    sessionCount: toCount(row.session_count),
    scoredCount: toCount(row.scored_count),
    failedCount: toCount(row.failed_count),
    aggregate: normalizeAggregate(row.aggregate),
    errorCode: row.error_code,
    errorMessage: row.error_message,
    createdAt: toIsoOrNull(row.created_at),
    startedAt: toIsoOrNull(row.started_at),
    completedAt: toIsoOrNull(row.completed_at),
  }
}

export async function resolveClinicalValidityActor(
  session: Session | null | undefined,
): Promise<ClinicalValidityActor> {
  if (!session?.user) return { userId: null, workspaceId: null }
  const userId = await resolveInternalUserId(session.user, {
    propagateDatabaseErrors: true,
  })
  if (!userId) return { userId: null, workspaceId: null }
  const result = await query<{ workspace_id: string | null }>(
    'SELECT workspace_id FROM users WHERE id = $1',
    [userId],
  )
  return {
    userId,
    workspaceId: result.rows[0]?.workspace_id ?? null,
  }
}

export async function listClinicalValidityRuns(workspaceId: string): Promise<{
  latestRun: ClinicalValidityRunPayload | null
  runs: ClinicalValidityRunPayload[]
}> {
  const result = await query<ClinicalValidityRunRow>(LIST_RUNS_SQL, [
    workspaceId,
    CLINICAL_VALIDITY_RUN_HISTORY_LIMIT,
  ])
  const runs = result.rows.map(mapClinicalValidityRunRow)
  return { latestRun: runs[0] ?? null, runs }
}

export async function enqueueClinicalValidityRun(actor: {
  userId: string
  workspaceId: string
}): Promise<ClinicalValidityRunPayload> {
  const result = await query<ClinicalValidityRunRow>(INSERT_RUN_SQL, [
    actor.workspaceId,
    actor.userId,
  ])
  const row = result.rows[0]
  if (!row) {
    throw new Error('Clinical validity run insert returned no row')
  }
  return mapClinicalValidityRunRow(row)
}

export function isClinicalValidityRunnerConfigured(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    (env['CLINICAL_VALIDITY_RUNNER'] ?? '').trim().toLowerCase() === 'local'
  )
}

export function isClinicalValidityActiveRunConflict(error: unknown): boolean {
  if (!isRecord(error)) return false
  if (error['code'] !== '23505') return false
  if (error['constraint'] === 'ux_clinical_validity_runs_active_workspace') {
    return true
  }
  return (
    typeof error['message'] === 'string' &&
    error['message'].includes('ux_clinical_validity_runs_active_workspace')
  )
}
