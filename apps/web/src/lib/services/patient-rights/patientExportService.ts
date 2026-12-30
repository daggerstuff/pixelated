/**
 * Patient-rights data export service (Postgres only).
 *
 * Stores a bounded, synchronous export payload in `data_exports` with a
 * SHA-256 content hash and a SHA-256-hashed one-time download token, and
 * enforces relationship-based access control.
 */
import { randomUUID } from 'node:crypto'

import { transaction } from '@/lib/db'

import {
  assertUuid,
  canAccessSubject,
  defaultExecutor,
  execQuery,
  executorForClient,
  type ExportQueryClient,
  type PatientRightsActor,
} from './patientExportAccess'
import {
  EXPORT_STATEMENT_TIMEOUT_MS,
  EXPORT_TTL_MS,
  PatientExportError,
  type ExportFormat,
  type ExportStatus,
} from './patientExportErrors'
import {
  buildExportPayload,
  generateDownloadToken,
  serializeExportPayload,
  sha256Hex,
  verifyDownloadToken,
  type ExportCounts,
} from './patientExportPayload'

export interface CreateExportRequestInput {
  actor: PatientRightsActor
  subjectUserId: string
  format?: ExportFormat
  dataTypes?: string[]
  reason?: string | null
  priority?: string | null
  now?: Date
}

export interface CreateExportResult {
  exportId: string
  status: 'completed'
  format: ExportFormat
  contentType: string
  fileName: string
  fileSha256: string
  fileSizeBytes: number
  createdAt: string
  completedAt: string
  expiresAt: string
  downloadToken: string
  counts: ExportCounts
}

const INSERT_EXPORT_SQL = `INSERT INTO data_exports (
  id, requested_by, subject_user_id, workspace_id, status, format,
  data_types, reason, priority, content, content_type, file_name,
  file_sha256, file_size_bytes, error_code, download_token_hash,
  download_token_expires_at, created_at, updated_at, completed_at
) VALUES (
  $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16,
  $17, $18, $19, $20
) RETURNING id`

/**
 * Generate and store a completed export in a single transaction. Exceeding a
 * row cap or the 4 MiB payload cap throws `413` and leaves no row behind.
 */
export async function createExportRequest(
  input: CreateExportRequestInput,
): Promise<CreateExportResult> {
  const { actor, subjectUserId } = input
  if (!actor?.userId) {
    throw new PatientExportError(403, 'forbidden', 'Actor is not authorized')
  }
  assertUuid(subjectUserId, 'subjectUserId')

  const format: ExportFormat = input.format === 'csv' ? 'csv' : 'json'
  const now = input.now ?? new Date()
  const expiresAt = new Date(now.getTime() + EXPORT_TTL_MS)
  const exportId = randomUUID()
  const downloadToken = generateDownloadToken()
  const downloadTokenHash = sha256Hex(downloadToken)

  return transaction(async (client) => {
    const executor = executorForClient(client)
    await executor.query(
      `SELECT set_config('statement_timeout', '${EXPORT_STATEMENT_TIMEOUT_MS}', true)`,
    )

    const allowed = await canAccessSubject(actor, subjectUserId, executor)
    if (!allowed) {
      throw new PatientExportError(
        403,
        'forbidden',
        'Not authorized to export this subject',
      )
    }

    const payload = await buildExportPayload({
      client: executor,
      subjectUserId,
      exportId,
      requestedBy: actor.userId,
      format,
      dataTypes: input.dataTypes,
      generatedAt: now,
    })

    const serialized = serializeExportPayload(payload, format)
    const fileSha256 = sha256Hex(serialized.content)
    const workspaceId =
      payload.profile?.workspace_id ??
      (typeof payload.workspace?.['id'] === 'string'
        ? payload.workspace['id']
        : null) ??
      actor.workspaceId
    if (!workspaceId) {
      throw new PatientExportError(
        400,
        'invalid-request',
        'Subject has no workspace',
      )
    }

    const fileName = `patient-export-${exportId}.${format}`
    await execQuery(executor, INSERT_EXPORT_SQL, [
      exportId,
      actor.userId,
      subjectUserId,
      workspaceId,
      'completed',
      format,
      payload.metadata.dataTypes,
      input.reason ?? null,
      input.priority ?? 'normal',
      serialized.content,
      serialized.contentType,
      fileName,
      fileSha256,
      serialized.fileSizeBytes,
      null,
      downloadTokenHash,
      expiresAt,
      now,
      now,
      now,
    ])

    return {
      exportId,
      status: 'completed',
      format,
      contentType: serialized.contentType,
      fileName,
      fileSha256,
      fileSizeBytes: serialized.fileSizeBytes,
      createdAt: now.toISOString(),
      completedAt: now.toISOString(),
      expiresAt: expiresAt.toISOString(),
      downloadToken,
      counts: payload.metadata.counts,
    }
  })
}

interface ExportRow {
  id: string
  requested_by: string
  subject_user_id: string
  workspace_id: string
  status: ExportStatus
  format: ExportFormat
  data_types: string[] | null
  reason: string | null
  priority: string | null
  content: string | null
  content_type: string | null
  file_name: string | null
  file_sha256: string | null
  file_size_bytes: string | number | null
  error_code: string | null
  download_token_hash: string | null
  download_token_expires_at: Date | string | null
  created_at: Date | string | null
  updated_at: Date | string | null
  completed_at: Date | string | null
}

const EXPORT_ROW_COLUMNS = `id, requested_by, subject_user_id, workspace_id,
  status, format, data_types, reason, priority, content, content_type,
  file_name, file_sha256, file_size_bytes, error_code, download_token_hash,
  download_token_expires_at, created_at, updated_at, completed_at`

async function loadExportRow(
  executor: ExportQueryClient,
  exportId: string,
): Promise<ExportRow | null> {
  const rows = await execQuery<ExportRow>(
    executor,
    `SELECT ${EXPORT_ROW_COLUMNS} FROM data_exports WHERE id = $1`,
    [exportId],
  )
  return rows[0] ?? null
}

async function assertCanAccessExportRow(
  actor: PatientRightsActor,
  row: ExportRow,
  executor: ExportQueryClient,
): Promise<void> {
  if (
    actor.userId === row.requested_by ||
    actor.userId === row.subject_user_id
  ) {
    return
  }
  const allowed = await canAccessSubject(actor, row.subject_user_id, executor)
  if (!allowed) {
    throw new PatientExportError(
      403,
      'forbidden',
      'Not authorized to access this export',
    )
  }
}

function toDate(value: Date | string | null | undefined): Date | null {
  if (!value) return null
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

function toIso(value: Date | string | null | undefined): string | null {
  const date = toDate(value)
  return date ? date.toISOString() : null
}

function computeExpiresAt(row: ExportRow): Date | null {
  const candidates: Date[] = []
  const tokenExpiry = toDate(row.download_token_expires_at)
  if (tokenExpiry) candidates.push(tokenExpiry)
  const completedAt = toDate(row.completed_at)
  if (completedAt) {
    candidates.push(new Date(completedAt.getTime() + EXPORT_TTL_MS))
  }
  if (candidates.length === 0) return null
  return new Date(Math.min(...candidates.map((date) => date.getTime())))
}

async function applyLazyExpiry(
  executor: ExportQueryClient,
  row: ExportRow,
  now: Date,
): Promise<ExportRow> {
  if (
    row.status !== 'completed' &&
    row.status !== 'pending' &&
    row.status !== 'processing'
  ) {
    return row
  }
  const expiresAt = computeExpiresAt(row)
  if (!expiresAt || expiresAt.getTime() > now.getTime()) return row

  await executor.query(
    `UPDATE data_exports SET status = 'expired', updated_at = $2 WHERE id = $1`,
    [row.id, now],
  )
  return { ...row, status: 'expired', updated_at: now }
}

export interface ExportStatusResult {
  exportId: string
  status: ExportStatus
  format: ExportFormat
  dataTypes: string[]
  reason: string | null
  priority: string | null
  subjectUserId: string
  requestedBy: string
  workspaceId: string
  createdAt: string | null
  updatedAt: string | null
  completedAt: string | null
  expiresAt: string | null
  fileName: string | null
  fileSizeBytes: number | null
  fileSha256: string | null
  errorCode: string | null
}

function mapStatus(row: ExportRow): ExportStatusResult {
  return {
    exportId: row.id,
    status: row.status,
    format: row.format,
    dataTypes: row.data_types ?? [],
    reason: row.reason,
    priority: row.priority,
    subjectUserId: row.subject_user_id,
    requestedBy: row.requested_by,
    workspaceId: row.workspace_id,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
    completedAt: toIso(row.completed_at),
    expiresAt: computeExpiresAt(row)?.toISOString() ?? null,
    fileName: row.file_name,
    fileSizeBytes:
      row.file_size_bytes === null || row.file_size_bytes === undefined
        ? null
        : Number(row.file_size_bytes),
    fileSha256: row.file_sha256,
    errorCode: row.error_code,
  }
}

export interface GetExportStatusInput {
  actor: PatientRightsActor
  exportId: string
  now?: Date
}

export async function getExportStatus(
  input: GetExportStatusInput,
): Promise<ExportStatusResult> {
  const exportId = assertUuid(input.exportId)
  const now = input.now ?? new Date()
  const executor = defaultExecutor
  const row = await loadExportRow(executor, exportId)
  if (!row) {
    throw new PatientExportError(404, 'not-found', 'Export not found')
  }
  await assertCanAccessExportRow(input.actor, row, executor)
  const effective = await applyLazyExpiry(executor, row, now)
  return mapStatus(effective)
}

export interface DownloadExportInput {
  actor: PatientRightsActor
  exportId: string
  headerToken?: string | null
  queryToken?: string | null
  hasQueryToken?: boolean
  now?: Date
}

export interface ExportDownloadResult {
  exportId: string
  format: ExportFormat
  contentType: string
  fileName: string
  content: string
  fileSha256: string | null
  fileSizeBytes: number | null
  completedAt: string | null
  expiresAt: string | null
}

export async function downloadExport(
  input: DownloadExportInput,
): Promise<ExportDownloadResult> {
  if (
    input.hasQueryToken === true ||
    (input.queryToken !== undefined && input.queryToken !== null)
  ) {
    throw new PatientExportError(
      400,
      'token-in-query',
      'Download tokens must be sent in the X-Export-Token header',
    )
  }

  const exportId = assertUuid(input.exportId)
  const now = input.now ?? new Date()
  const executor = defaultExecutor
  const row = await loadExportRow(executor, exportId)
  if (!row) {
    throw new PatientExportError(404, 'not-found', 'Export not found')
  }
  await assertCanAccessExportRow(input.actor, row, executor)

  const effective = await applyLazyExpiry(executor, row, now)
  if (effective.status === 'expired') {
    throw new PatientExportError(410, 'export-expired', 'Export has expired')
  }
  if (effective.status === 'cancelled') {
    throw new PatientExportError(
      409,
      'export-cancelled',
      'Export has been cancelled',
    )
  }
  if (effective.status !== 'completed') {
    throw new PatientExportError(
      409,
      'export-not-ready',
      `Export is not ready (status: ${effective.status})`,
    )
  }

  const headerToken = input.headerToken
  if (
    headerToken !== undefined &&
    headerToken !== null &&
    effective.download_token_hash
  ) {
    if (!verifyDownloadToken(headerToken, effective.download_token_hash)) {
      throw new PatientExportError(
        403,
        'invalid-export-token',
        'Invalid export download token',
      )
    }
  }

  if (effective.content === null || effective.content === undefined) {
    throw new PatientExportError(
      409,
      'export-not-ready',
      'Export content is unavailable',
    )
  }

  return {
    exportId: effective.id,
    format: effective.format,
    contentType:
      effective.content_type ??
      (effective.format === 'csv'
        ? 'text/csv; charset=utf-8'
        : 'application/json; charset=utf-8'),
    fileName:
      effective.file_name ??
      `patient-export-${effective.id}.${effective.format}`,
    content: effective.content,
    fileSha256: effective.file_sha256,
    fileSizeBytes:
      effective.file_size_bytes === null ||
      effective.file_size_bytes === undefined
        ? null
        : Number(effective.file_size_bytes),
    completedAt: toIso(effective.completed_at),
    expiresAt: computeExpiresAt(effective)?.toISOString() ?? null,
  }
}

export interface CancelExportInput {
  actor: PatientRightsActor
  exportId: string
  reason?: string | null
  now?: Date
}

export interface CancelExportResult {
  exportId: string
  status: 'cancelled'
  updatedAt: string
  reason: string | null
}

export async function cancelExport(
  input: CancelExportInput,
): Promise<CancelExportResult> {
  const exportId = assertUuid(input.exportId)
  const now = input.now ?? new Date()
  const executor = defaultExecutor
  const row = await loadExportRow(executor, exportId)
  if (!row) {
    throw new PatientExportError(404, 'not-found', 'Export not found')
  }
  await assertCanAccessExportRow(input.actor, row, executor)

  if (row.status === 'cancelled') {
    return {
      exportId: row.id,
      status: 'cancelled',
      updatedAt: toIso(row.updated_at) ?? now.toISOString(),
      reason: input.reason ?? null,
    }
  }

  const effective = await applyLazyExpiry(executor, row, now)
  if (effective.status === 'expired') {
    throw new PatientExportError(410, 'export-expired', 'Export has expired')
  }
  if (effective.status === 'failed') {
    throw new PatientExportError(
      409,
      'export-not-cancellable',
      'Failed exports cannot be cancelled',
    )
  }

  await executor.query(
    `UPDATE data_exports SET status = 'cancelled', updated_at = $2 WHERE id = $1`,
    [exportId, now],
  )
  return {
    exportId,
    status: 'cancelled',
    updatedAt: now.toISOString(),
    reason: input.reason ?? null,
  }
}

export interface ExportListItem {
  exportId: string
  subjectUserId: string
  requestedBy: string
  workspaceId: string
  status: ExportStatus
  format: ExportFormat
  dataTypes: string[]
  reason: string | null
  priority: string | null
  createdAt: string | null
  updatedAt: string | null
  completedAt: string | null
  expiresAt: string | null
  fileName: string | null
  fileSizeBytes: number | null
  fileSha256: string | null
  errorCode: string | null
}

export interface ListExportsInput {
  actor: PatientRightsActor
  limit?: number
  offset?: number
  now?: Date
}

export interface ListExportsResult {
  exports: ExportListItem[]
  total: number
}

function clampInteger(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(value)))
}

export async function listExports(
  input: ListExportsInput,
): Promise<ListExportsResult> {
  const limit = clampInteger(input.limit, 100, 1, 500)
  const offset = clampInteger(input.offset, 0, 0, 10000)
  const now = input.now ?? new Date()
  const executor = defaultExecutor

  await executor.query(
    `UPDATE data_exports
        SET status = 'expired', updated_at = $2
      WHERE (requested_by = $1 OR subject_user_id = $1)
        AND status IN ('pending', 'processing', 'completed')
        AND (
          (download_token_expires_at IS NOT NULL AND download_token_expires_at <= $2)
          OR (completed_at IS NOT NULL AND completed_at + INTERVAL '24 hours' <= $2)
        )`,
    [input.actor.userId, now],
  )

  const rows = await execQuery<ExportRow>(
    executor,
    `SELECT ${EXPORT_ROW_COLUMNS}
       FROM data_exports
      WHERE requested_by = $1 OR subject_user_id = $1
      ORDER BY created_at DESC, id DESC
      LIMIT $2 OFFSET $3`,
    [input.actor.userId, limit, offset],
  )

  const countRows = await execQuery<{ total: number | string }>(
    executor,
    `SELECT COUNT(*)::int AS total
       FROM data_exports
      WHERE requested_by = $1 OR subject_user_id = $1`,
    [input.actor.userId],
  )

  return {
    exports: rows.map((row) => ({
      exportId: row.id,
      subjectUserId: row.subject_user_id,
      requestedBy: row.requested_by,
      workspaceId: row.workspace_id,
      status: row.status,
      format: row.format,
      dataTypes: row.data_types ?? [],
      reason: row.reason,
      priority: row.priority,
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
      completedAt: toIso(row.completed_at),
      expiresAt: computeExpiresAt(row)?.toISOString() ?? null,
      fileName: row.file_name,
      fileSizeBytes:
        row.file_size_bytes === null || row.file_size_bytes === undefined
          ? null
          : Number(row.file_size_bytes),
      fileSha256: row.file_sha256,
      errorCode: row.error_code,
    })),
    total: Number(countRows[0]?.total ?? 0),
  }
}

export {
  EXPORT_ROW_CAPS,
  EXPORT_SECTIONS,
  EXPORT_STATEMENT_TIMEOUT_MS,
  EXPORT_TTL_MS,
  MAX_EXPORT_BYTES,
  PatientExportError,
  isPatientExportError,
  type ExportFormat,
  type ExportStatus,
  type PatientExportErrorCode,
} from './patientExportErrors'
export {
  canAccessSubject,
  isUuid,
  resolvePatientRightsActor,
  type ExportQueryClient,
  type PatientRightsActor,
  type PatientRightsSessionInput,
} from './patientExportAccess'
export {
  buildExportPayload,
  generateDownloadToken,
  serializeExportCsv,
  serializeExportPayload,
  sha256Hex,
  verifyDownloadToken,
  type BuildExportPayloadParams,
  type ExportAuditLogEntry,
  type ExportCounts,
  type ExportPayload,
  type ExportProfile,
  type SerializedExport,
} from './patientExportPayload'
