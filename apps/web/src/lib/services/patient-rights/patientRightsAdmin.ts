/**
 * Server-side reads for the patient-rights admin page.
 *
 * Both datasets are scoped to the caller's workspace: export request metadata
 * from `data_exports` (never the stored payload or token hash) and recent
 * `audit_logs` rows. Deletion requests have no backing table and are rendered
 * as an honest unavailable state by the page.
 */

import { query } from '@/lib/db'

const EXPORT_TTL_MS = 24 * 60 * 60 * 1000

export const PATIENT_RIGHTS_EXPORT_LIMIT = 50
export const PATIENT_RIGHTS_AUDIT_LIMIT = 25

export interface PatientRightsExportRow {
  exportId: string
  requestedBy: string
  subjectUserId: string
  status: string
  format: string
  dataTypes: string[]
  reason: string | null
  priority: string | null
  createdAt: string | null
  updatedAt: string | null
  completedAt: string | null
  expiresAt: string | null
  fileName: string | null
  fileSizeBytes: number | null
  errorCode: string | null
}

export interface PatientRightsAuditEvent {
  id: string
  timestamp: string
  action: string
  userId: string | null
  resourceType: string | null
  resourceId: string | null
  status: string | null
  severity: string | null
}

export interface PatientRightsSummary {
  total: number
  completed: number
  inProgress: number
  closedUnsuccessful: number
}

export interface PatientRightsAdminData {
  workspaceId: string
  exports: PatientRightsExportRow[]
  auditEvents: PatientRightsAuditEvent[]
  summary: PatientRightsSummary
}

export interface PatientRightsQueryClient {
  query(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: Record<string, unknown>[] }>
}

const defaultClient: PatientRightsQueryClient = {
  query: async (text, values) => {
    const result = await query(text, values)
    return { rows: result.rows }
  },
}

async function execQuery<T>(
  client: PatientRightsQueryClient,
  text: string,
  values?: unknown[],
): Promise<T[]> {
  const result = await client.query(text, values)
  return result.rows as T[]
}

interface ExportRow {
  id: string
  requested_by: string
  subject_user_id: string
  status: string
  format: string
  data_types: string[] | null
  reason: string | null
  priority: string | null
  created_at: Date | string | null
  updated_at: Date | string | null
  completed_at: Date | string | null
  download_token_expires_at: Date | string | null
  file_name: string | null
  file_size_bytes: string | number | null
  error_code: string | null
}

interface ExportSummaryRow {
  total: number | string | null
  completed: number | string | null
  in_progress: number | string | null
  closed_unsuccessful: number | string | null
}

interface AuditRow {
  id: string
  created_at: Date | string | null
  action: string
  user_id: string | null
  resource_type: string | null
  resource_id: string | null
  status: string | null
  severity: string | null
}

const EXPORT_COLUMNS = `id, requested_by, subject_user_id, status, format,
  data_types, reason, priority, created_at, updated_at, completed_at,
  download_token_expires_at, file_name, file_size_bytes, error_code`

const AUDIT_COLUMNS =
  'id, created_at, action, user_id, resource_type, resource_id, status, severity'

function toDate(value: Date | string | null | undefined): Date | null {
  if (!value) return null
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

function toIso(value: Date | string | null | undefined): string | null {
  const date = toDate(value)
  return date ? date.toISOString() : null
}

function computeExpiresAt(row: ExportRow): string | null {
  const candidates: number[] = []
  const tokenExpiry = toDate(row.download_token_expires_at)
  if (tokenExpiry) candidates.push(tokenExpiry.getTime())
  const completedAt = toDate(row.completed_at)
  if (completedAt) candidates.push(completedAt.getTime() + EXPORT_TTL_MS)
  if (candidates.length === 0) return null
  return new Date(Math.min(...candidates)).toISOString()
}

function toCount(value: number | string | null | undefined): number {
  const parsed = Number(value ?? 0)
  return Number.isFinite(parsed) ? parsed : 0
}

export async function loadPatientRightsAdminData(
  workspaceId: string,
  client: PatientRightsQueryClient = defaultClient,
): Promise<PatientRightsAdminData> {
  const [exportRows, summaryRows, auditRows] = await Promise.all([
    execQuery<ExportRow>(
      client,
      `SELECT ${EXPORT_COLUMNS}
         FROM data_exports
        WHERE workspace_id = $1
        ORDER BY created_at DESC, id DESC
        LIMIT $2`,
      [workspaceId, PATIENT_RIGHTS_EXPORT_LIMIT],
    ),
    execQuery<ExportSummaryRow>(
      client,
      `SELECT
         COUNT(*)::int AS total,
         COUNT(*) FILTER (WHERE status = 'completed')::int AS completed,
         COUNT(*) FILTER (WHERE status IN ('pending', 'processing'))::int AS in_progress,
         COUNT(*) FILTER (WHERE status IN ('failed', 'expired', 'cancelled'))::int AS closed_unsuccessful
       FROM data_exports
       WHERE workspace_id = $1`,
      [workspaceId],
    ),
    execQuery<AuditRow>(
      client,
      `SELECT ${AUDIT_COLUMNS}
         FROM audit_logs
        WHERE workspace_id = $1
        ORDER BY created_at DESC, id DESC
        LIMIT $2`,
      [workspaceId, PATIENT_RIGHTS_AUDIT_LIMIT],
    ),
  ])

  const summaryRow = summaryRows[0]

  return {
    workspaceId,
    exports: exportRows.map((row) => ({
      exportId: row.id,
      requestedBy: row.requested_by,
      subjectUserId: row.subject_user_id,
      status: row.status,
      format: row.format,
      dataTypes: Array.isArray(row.data_types) ? row.data_types : [],
      reason: row.reason,
      priority: row.priority,
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
      completedAt: toIso(row.completed_at),
      expiresAt: computeExpiresAt(row),
      fileName: row.file_name,
      fileSizeBytes:
        row.file_size_bytes === null || row.file_size_bytes === undefined
          ? null
          : Number(row.file_size_bytes),
      errorCode: row.error_code,
    })),
    auditEvents: auditRows.map((row) => ({
      id: row.id,
      timestamp: toIso(row.created_at) ?? '',
      action: row.action,
      userId: row.user_id,
      resourceType: row.resource_type,
      resourceId: row.resource_id,
      status: row.status,
      severity: row.severity,
    })),
    summary: {
      total: toCount(summaryRow?.total),
      completed: toCount(summaryRow?.completed),
      inProgress: toCount(summaryRow?.in_progress),
      closedUnsuccessful: toCount(summaryRow?.closed_unsuccessful),
    },
  }
}
