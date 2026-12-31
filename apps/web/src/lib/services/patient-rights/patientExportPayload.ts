/**
 * Export payload building and serialization (JSON and sectioned CSV).
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

import { redactAuditMetadata } from '@/lib/audit/redaction'

import { execQuery, type ExportQueryClient } from './patientExportAccess'
import {
  EXPORT_ROW_CAPS,
  EXPORT_SECTIONS,
  MAX_EXPORT_BYTES,
  PatientExportError,
  type ExportFormat,
} from './patientExportErrors'

export interface ExportCounts {
  sessions: number
  training_session_messages: number
  coachAssignments: number
  coachResults: number
  auditLogs: number
  consents: number
}

export interface ExportProfile {
  id: string
  email: string | null
  first_name: string | null
  last_name: string | null
  name: string | null
  role: string | null
  institution: string | null
  license_number: string | null
  is_active: boolean | null
  email_verified: boolean | null
  workspace_id: string | null
  created_at: unknown
  updated_at: unknown
  user_profile: Record<string, unknown> | null
}

export interface ExportAuditLogEntry {
  id: string
  user_id: string | null
  action: string
  resource_type: string | null
  resource_id: string | null
  status: string | null
  severity: string | null
  created_at: unknown
  metadata: Record<string, unknown>
}

export interface ExportPayload {
  metadata: {
    exportId: string
    generatedAt: string
    subjectUserId: string
    requestedBy: string
    format: ExportFormat
    dataTypes: string[]
    counts: ExportCounts
  }
  profile: ExportProfile | null
  sessions: Record<string, unknown>[]
  training_session_messages: Record<string, unknown>[]
  coachAssignments: Record<string, unknown>[]
  coachResults: Record<string, unknown>[]
  auditLogs: ExportAuditLogEntry[]
  consents: Record<string, unknown>[]
  workspace: Record<string, unknown> | null
}

export interface BuildExportPayloadParams {
  client: ExportQueryClient
  subjectUserId: string
  exportId: string
  requestedBy: string
  format: ExportFormat
  dataTypes?: string[]
  generatedAt?: Date
}

function parseJsonObject(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value)
      if (
        typeof parsed === 'object' &&
        parsed !== null &&
        !Array.isArray(parsed)
      ) {
        return parsed as Record<string, unknown>
      }
    } catch {
      return {}
    }
    return {}
  }
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
  return {}
}

function assertRowCap(
  section: keyof typeof EXPORT_ROW_CAPS,
  rows: unknown[],
): void {
  const cap = EXPORT_ROW_CAPS[section]
  if (rows.length > cap) {
    throw new PatientExportError(
      413,
      'export-too-large',
      `Export exceeds the ${cap}-row cap for ${section}`,
    )
  }
}

/**
 * Build the export payload from Postgres inside the caller's transaction
 * executor. Exceeding a row cap throws `413 export-too-large` before any row
 * is written.
 */
export async function buildExportPayload(
  params: BuildExportPayloadParams,
): Promise<ExportPayload> {
  const { client, subjectUserId, exportId, requestedBy, format } = params
  const generatedAt = params.generatedAt ?? new Date()
  const dataTypes = params.dataTypes ?? [...EXPORT_SECTIONS]

  const userRows = await execQuery<{
    id: string
    email: string | null
    first_name: string | null
    last_name: string | null
    name: string | null
    role: string | null
    institution: string | null
    license_number: string | null
    is_active: boolean | null
    email_verified: boolean | null
    workspace_id: string | null
    created_at: unknown
    updated_at: unknown
  }>(
    client,
    `SELECT id, email, first_name, last_name, name, role, institution,
            license_number, is_active, email_verified, workspace_id,
            created_at, updated_at
       FROM users
      WHERE id = $1`,
    [subjectUserId],
  )
  const userRow = userRows[0]
  if (!userRow) {
    throw new PatientExportError(404, 'not-found', 'Subject user not found')
  }

  const profileRows = await execQuery<Record<string, unknown>>(
    client,
    `SELECT id, user_id, bio, specializations, years_experience,
            certifications, languages, timezone, created_at, updated_at
       FROM user_profiles
      WHERE user_id = $1`,
    [subjectUserId],
  )

  const sessionRows = await execQuery<Record<string, unknown>>(
    client,
    `SELECT id, therapist_id, client_id, session_type, context, state,
            started_at, ended_at, summary, created_at, updated_at
       FROM sessions
      WHERE therapist_id = $1 OR client_id = $1
      ORDER BY created_at DESC, id DESC
      LIMIT $2`,
    [subjectUserId, EXPORT_ROW_CAPS.sessions + 1],
  )
  assertRowCap('sessions', sessionRows)

  const messageRows = await execQuery<Record<string, unknown>>(
    client,
    `SELECT id, session_id, therapist_id, content, created_at
       FROM training_session_messages
      WHERE therapist_id = $1
         OR session_id IN (
           SELECT id FROM sessions WHERE therapist_id = $1 OR client_id = $1
         )
      ORDER BY created_at ASC, id ASC
      LIMIT $2`,
    [subjectUserId, EXPORT_ROW_CAPS.training_session_messages + 1],
  )
  assertRowCap('training_session_messages', messageRows)

  const coachAssignmentRows = await execQuery<Record<string, unknown>>(
    client,
    `SELECT session_id, tenant, trainee, faculty, opening, release, expires,
            revoked, epoch
       FROM coach_assignment
      WHERE trainee = $1 OR faculty = $1
      ORDER BY session_id`,
    [subjectUserId],
  )

  const coachResultRows = await execQuery<Record<string, unknown>>(
    client,
    `SELECT r.session_id, r.tenant, r.epoch, r.revision, r.release, r.ticket,
            r.lease, r.turn_id, r.skill
       FROM coach_result r
      WHERE r.session_id IN (
        SELECT session_id FROM coach_assignment
         WHERE trainee = $1 OR faculty = $1
      )
      ORDER BY r.session_id, r.ticket`,
    [subjectUserId],
  )

  const auditRows = await execQuery<{
    id: string
    user_id: string | null
    action: string
    resource_type: string | null
    resource_id: string | null
    changes: unknown
    status: string | null
    severity: string | null
    created_at: unknown
  }>(
    client,
    `SELECT id, user_id, action, resource_type, resource_id, changes,
            status, severity, created_at
       FROM audit_logs
      WHERE user_id = $1 OR resource_id = $1
      ORDER BY created_at DESC, id DESC
      LIMIT $2`,
    [subjectUserId, EXPORT_ROW_CAPS.auditLogs + 1],
  )
  assertRowCap('auditLogs', auditRows)

  const consentRows = await execQuery<Record<string, unknown>>(
    client,
    `SELECT client_id, current_level, consent_history, last_updated,
            expiration_date, withdrawal_requested, withdrawal_date,
            data_purged, created_at
       FROM consent_records
      WHERE client_id = $1
      ORDER BY created_at DESC`,
    [subjectUserId],
  )

  const workspaceRows = userRow.workspace_id
    ? await execQuery<Record<string, unknown>>(
        client,
        `SELECT id, name, slug, status, created_at
           FROM workspaces
          WHERE id = $1`,
        [userRow.workspace_id],
      )
    : []

  const profile: ExportProfile = {
    id: userRow.id,
    email: userRow.email,
    first_name: userRow.first_name,
    last_name: userRow.last_name,
    name: userRow.name,
    role: userRow.role,
    institution: userRow.institution,
    license_number: userRow.license_number,
    is_active: userRow.is_active,
    email_verified: userRow.email_verified,
    workspace_id: userRow.workspace_id,
    created_at: userRow.created_at,
    updated_at: userRow.updated_at,
    user_profile: profileRows[0] ?? null,
  }

  const auditLogs: ExportAuditLogEntry[] = auditRows.map((row) => ({
    id: row.id,
    user_id: row.user_id,
    action: row.action,
    resource_type: row.resource_type,
    resource_id: row.resource_id,
    status: row.status,
    severity: row.severity,
    created_at: row.created_at,
    metadata: redactAuditMetadata(
      row.action ?? '',
      parseJsonObject(row.changes),
    ),
  }))

  const counts: ExportCounts = {
    sessions: sessionRows.length,
    training_session_messages: messageRows.length,
    coachAssignments: coachAssignmentRows.length,
    coachResults: coachResultRows.length,
    auditLogs: auditLogs.length,
    consents: consentRows.length,
  }

  return {
    metadata: {
      exportId,
      generatedAt: generatedAt.toISOString(),
      subjectUserId,
      requestedBy,
      format,
      dataTypes,
      counts,
    },
    profile,
    sessions: sessionRows,
    training_session_messages: messageRows,
    coachAssignments: coachAssignmentRows,
    coachResults: coachResultRows,
    auditLogs,
    consents: consentRows,
    workspace: workspaceRows[0] ?? null,
  }
}

const CSV_COLUMNS: Record<string, readonly string[]> = {
  profile: [
    'id',
    'email',
    'first_name',
    'last_name',
    'name',
    'role',
    'institution',
    'license_number',
    'is_active',
    'email_verified',
    'workspace_id',
    'created_at',
    'updated_at',
    'user_profile',
  ],
  sessions: [
    'id',
    'therapist_id',
    'client_id',
    'session_type',
    'context',
    'state',
    'started_at',
    'ended_at',
    'summary',
    'created_at',
    'updated_at',
  ],
  training_session_messages: [
    'id',
    'session_id',
    'therapist_id',
    'content',
    'created_at',
  ],
  coachAssignments: [
    'session_id',
    'tenant',
    'trainee',
    'faculty',
    'opening',
    'release',
    'expires',
    'revoked',
    'epoch',
  ],
  coachResults: [
    'session_id',
    'tenant',
    'epoch',
    'revision',
    'release',
    'ticket',
    'lease',
    'turn_id',
    'skill',
  ],
  auditLogs: [
    'id',
    'user_id',
    'action',
    'resource_type',
    'resource_id',
    'status',
    'severity',
    'created_at',
    'metadata',
  ],
  consents: [
    'client_id',
    'current_level',
    'consent_history',
    'last_updated',
    'expiration_date',
    'withdrawal_requested',
    'withdrawal_date',
    'data_purged',
    'created_at',
  ],
  workspace: ['id', 'name', 'slug', 'status', 'created_at'],
}

function csvEscape(value: unknown): string {
  if (value === null || value === undefined) return ''
  let text: string
  if (value instanceof Date) {
    text = value.toISOString()
  } else if (typeof value === 'object') {
    text = JSON.stringify(value)
  } else if (typeof value === 'string') {
    text = value
  } else if (
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    typeof value === 'bigint'
  ) {
    text = String(value)
  } else {
    text = JSON.stringify(value) ?? ''
  }
  if (/[",\r\n]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`
  }
  return text
}

function csvLine(values: readonly unknown[]): string {
  return values.map(csvEscape).join(',')
}

function csvObjectSection(
  name: string,
  row: Record<string, unknown> | null,
  columns: readonly string[],
): string[] {
  const lines = [`# section: ${name}`, csvLine(columns)]
  if (row) {
    lines.push(csvLine(columns.map((column) => row[column])))
  }
  return lines
}

function csvArraySection(
  name: string,
  rows: Record<string, unknown>[],
  columns: readonly string[],
): string[] {
  const lines = [`# section: ${name}`, csvLine(columns)]
  for (const row of rows) {
    lines.push(csvLine(columns.map((column) => row[column])))
  }
  return lines
}

/**
 * Serialize the payload as sectioned CSV. Each section begins with a
 * `# section: <name>` marker followed by a header row and one row per item,
 * so row counts match the JSON arrays exactly.
 */
export function serializeExportCsv(payload: ExportPayload): string {
  const lines: string[] = []

  lines.push('# section: metadata', 'key,value')
  const metadataEntries: Array<[string, unknown]> = [
    ['exportId', payload.metadata.exportId],
    ['generatedAt', payload.metadata.generatedAt],
    ['subjectUserId', payload.metadata.subjectUserId],
    ['requestedBy', payload.metadata.requestedBy],
    ['format', payload.metadata.format],
    ['dataTypes', payload.metadata.dataTypes],
    ['counts', payload.metadata.counts],
  ]
  for (const [key, value] of metadataEntries) {
    lines.push(csvLine([key, value]))
  }

  lines.push(
    ...csvObjectSection(
      'profile',
      payload.profile as unknown as Record<string, unknown> | null,
      CSV_COLUMNS['profile'] ?? [],
    ),
  )
  lines.push(
    ...csvArraySection(
      'sessions',
      payload.sessions,
      CSV_COLUMNS['sessions'] ?? [],
    ),
  )
  lines.push(
    ...csvArraySection(
      'training_session_messages',
      payload.training_session_messages,
      CSV_COLUMNS['training_session_messages'] ?? [],
    ),
  )
  lines.push(
    ...csvArraySection(
      'coachAssignments',
      payload.coachAssignments,
      CSV_COLUMNS['coachAssignments'] ?? [],
    ),
  )
  lines.push(
    ...csvArraySection(
      'coachResults',
      payload.coachResults,
      CSV_COLUMNS['coachResults'] ?? [],
    ),
  )
  lines.push(
    ...csvArraySection(
      'auditLogs',
      payload.auditLogs as unknown as Record<string, unknown>[],
      CSV_COLUMNS['auditLogs'] ?? [],
    ),
  )
  lines.push(
    ...csvArraySection(
      'consents',
      payload.consents,
      CSV_COLUMNS['consents'] ?? [],
    ),
  )
  lines.push(
    ...csvObjectSection(
      'workspace',
      payload.workspace,
      CSV_COLUMNS['workspace'] ?? [],
    ),
  )

  return `${lines.join('\n')}\n`
}

export interface SerializedExport {
  content: string
  contentType: string
  fileSizeBytes: number
}

export function serializeExportPayload(
  payload: ExportPayload,
  format: ExportFormat,
): SerializedExport {
  const content =
    format === 'csv'
      ? serializeExportCsv(payload)
      : JSON.stringify(payload, null, 2)
  const fileSizeBytes = Buffer.byteLength(content, 'utf8')
  if (fileSizeBytes > MAX_EXPORT_BYTES) {
    throw new PatientExportError(
      413,
      'export-too-large',
      'Export exceeds the 4 MiB size cap',
    )
  }
  return {
    content,
    contentType:
      format === 'csv'
        ? 'text/csv; charset=utf-8'
        : 'application/json; charset=utf-8',
    fileSizeBytes,
  }
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

export function generateDownloadToken(): string {
  return randomBytes(32).toString('base64url')
}

export function verifyDownloadToken(
  token: string,
  expectedHash: string,
): boolean {
  const actual = Buffer.from(sha256Hex(token), 'utf8')
  const expected = Buffer.from(expectedHash.trim().toLowerCase(), 'utf8')
  if (actual.length !== expected.length) return false
  return timingSafeEqual(actual, expected)
}
