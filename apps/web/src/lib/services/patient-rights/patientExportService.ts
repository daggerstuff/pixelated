/**
 * Patient-rights data export service (Postgres only).
 *
 * Builds a bounded, synchronous export payload from Postgres tables, stores
 * it in `data_exports` with a SHA-256 content hash and a SHA-256-hashed
 * one-time download token, and enforces relationship-based access control.
 */

import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto'

import type { PoolClient } from 'pg'

import { redactAuditMetadata } from '@/lib/audit/redaction'
import { resolveInternalUserId } from '@/lib/auth/internal-identity'
import type { SessionPrincipal } from '@/lib/auth/internal-identity'
import { query, transaction } from '@/lib/db'

export type ExportFormat = 'json' | 'csv'

export type ExportStatus =
  | 'pending'
  | 'processing'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'expired'

export const EXPORT_TTL_MS = 24 * 60 * 60 * 1000
export const MAX_EXPORT_BYTES = 4 * 1024 * 1024
export const EXPORT_STATEMENT_TIMEOUT_MS = 5000

export const EXPORT_ROW_CAPS = {
  sessions: 500,
  training_session_messages: 5000,
  auditLogs: 1000,
} as const

export const EXPORT_SECTIONS = [
  'metadata',
  'profile',
  'sessions',
  'training_session_messages',
  'coachAssignments',
  'coachResults',
  'auditLogs',
  'consents',
  'workspace',
] as const

export type PatientExportErrorCode =
  | 'invalid-request'
  | 'forbidden'
  | 'not-found'
  | 'token-in-query'
  | 'invalid-export-token'
  | 'export-not-ready'
  | 'export-cancelled'
  | 'export-expired'
  | 'export-too-large'
  | 'export-not-cancellable'

export class PatientExportError extends Error {
  readonly status: number
  readonly code: PatientExportErrorCode

  constructor(status: number, code: PatientExportErrorCode, message?: string) {
    super(message ?? code)
    this.name = 'PatientExportError'
    this.status = status
    this.code = code
  }
}

export function isPatientExportError(
  error: unknown,
): error is PatientExportError {
  return error instanceof PatientExportError
}

export interface ExportQueryClient {
  query(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: Record<string, unknown>[] }>
}

const defaultExecutor: ExportQueryClient = {
  query: async (text, values) => {
    const result = await query(text, values)
    return { rows: result.rows }
  },
}

function executorForClient(client: PoolClient): ExportQueryClient {
  return {
    query: async (text, values) => {
      const result = await client.query<Record<string, unknown>>(text, values)
      return { rows: result.rows }
    },
  }
}

async function execQuery<T>(
  executor: ExportQueryClient,
  text: string,
  values?: unknown[],
): Promise<T[]> {
  const result = await executor.query(text, values)
  return result.rows as T[]
}

export type PatientRightsSessionInput =
  | SessionPrincipal
  | { user?: SessionPrincipal | null }
  | null
  | undefined

export interface PatientRightsActor {
  userId: string
  workspaceId: string | null
  role: string | null
}

function extractPrincipal(
  input: PatientRightsSessionInput,
): SessionPrincipal | null {
  if (!input || typeof input !== 'object') return null
  if (Object.prototype.hasOwnProperty.call(input, 'user')) {
    return (input as { user?: SessionPrincipal | null }).user ?? null
  }
  return input as SessionPrincipal
}

/**
 * Resolve the authenticated session to the internal `users.id` UUID plus the
 * user's workspace and role. Returns `null` when the identity cannot be mapped.
 */
export async function resolvePatientRightsActor(
  input: PatientRightsSessionInput,
): Promise<PatientRightsActor | null> {
  const principal = extractPrincipal(input)
  const userId = await resolveInternalUserId(principal)
  if (!userId) return null

  const rows = await execQuery<{
    workspace_id: string | null
    role: string | null
  }>(defaultExecutor, 'SELECT workspace_id, role FROM users WHERE id = $1', [
    userId,
  ])
  const row = rows[0]
  if (!row) return null

  return {
    userId,
    workspaceId: row.workspace_id ?? null,
    role: row.role ?? principal?.role ?? null,
  }
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_PATTERN.test(value)
}

function assertUuid(value: unknown, field = 'exportId'): string {
  if (!isUuid(value)) {
    throw new PatientExportError(
      400,
      'invalid-request',
      `${field} must be a valid UUID`,
    )
  }
  return value
}

function normalizeRole(role: string | null | undefined): string {
  return typeof role === 'string' ? role.trim().toLowerCase() : ''
}

function isAdminRole(role: string | null | undefined): boolean {
  const normalized = normalizeRole(role)
  return normalized === 'admin' || normalized === 'superadmin'
}

function isTherapistRole(role: string | null | undefined): boolean {
  const normalized = normalizeRole(role)
  return normalized === 'therapist' || normalized === 'provider'
}

/**
 * Self, same-workspace admin/superadmin, or a therapist/provider linked to the
 * subject through a non-cancelled `sessions` row. Everything else is denied.
 */
export async function canAccessSubject(
  actor: PatientRightsActor | null | undefined,
  subjectUserId: string,
  executor: ExportQueryClient = defaultExecutor,
): Promise<boolean> {
  if (!actor?.userId || !isUuid(subjectUserId)) return false
  if (actor.userId === subjectUserId) return true

  const subjectRows = await execQuery<{
    id: string
    workspace_id: string | null
  }>(executor, 'SELECT id, workspace_id FROM users WHERE id = $1', [
    subjectUserId,
  ])
  const subject = subjectRows[0]
  if (!subject) return false

  const sameWorkspace =
    actor.workspaceId !== null &&
    subject.workspace_id !== null &&
    actor.workspaceId === subject.workspace_id

  if (isAdminRole(actor.role) && sameWorkspace) return true

  if (isTherapistRole(actor.role)) {
    if (
      actor.workspaceId !== null &&
      subject.workspace_id !== null &&
      actor.workspaceId !== subject.workspace_id
    ) {
      return false
    }
    const linkRows = await execQuery<{ linked: boolean }>(
      executor,
      `SELECT EXISTS (
         SELECT 1 FROM sessions
          WHERE therapist_id = $1
            AND client_id = $2
            AND COALESCE(state, '') <> 'cancelled'
       ) AS linked`,
      [actor.userId, subjectUserId],
    )
    return linkRows[0]?.linked ?? false
  }

  return false
}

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
