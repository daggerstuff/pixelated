/**
 * Conversation export service (Postgres only).
 *
 * Builds a transcript artifact from `training_session_messages` for a session
 * owned by the caller, stores it in `data_exports` with a SHA-256 content hash
 * and a SHA-256-hashed one-time download token, and serves the persisted
 * artifact under ownership, token, and 24-hour expiry rules.
 */

import { randomUUID } from 'node:crypto'

import type { PoolClient } from 'pg'

import { resolveInternalUserId } from '@/lib/auth/internal-identity'
import type { SessionPrincipal } from '@/lib/auth/internal-identity'
import { query, transaction } from '@/lib/db'
import {
  EXPORT_ROW_CAPS,
  EXPORT_TTL_MS,
  PatientExportError,
  generateDownloadToken,
  isUuid,
  sha256Hex,
  verifyDownloadToken,
} from '@/lib/services/patient-rights/patientExportService'

export const CONVERSATION_EXPORT_TTL_MS = EXPORT_TTL_MS
export const CONVERSATION_EXPORT_DATA_TYPE = 'session_messages'
const CONVERSATION_EXPORT_CONTENT_TYPE = 'application/json; charset=utf-8'

export interface ConversationExportActor {
  userId: string
  workspaceId: string
  role: string | null
}

interface QueryExecutor {
  query(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: Record<string, unknown>[] }>
}

function executorForClient(client: PoolClient): QueryExecutor {
  return {
    query: async (text, values) => {
      const result = await client.query<Record<string, unknown>>(text, values)
      return { rows: result.rows }
    },
  }
}

async function execQuery<T>(
  executor: QueryExecutor,
  text: string,
  values?: unknown[],
): Promise<T[]> {
  const result = await executor.query(text, values)
  return result.rows as T[]
}

/**
 * Resolve the authenticated session to the internal `users.id` UUID plus the
 * database-backed workspace and role. Database outages propagate so routes can
 * answer with a retryable 503 instead of a misleading 403.
 */
export async function resolveConversationExportActor(
  principal: SessionPrincipal | null | undefined,
): Promise<ConversationExportActor | null> {
  const userId = await resolveInternalUserId(principal, {
    propagateDatabaseErrors: true,
  })
  if (!userId) return null

  const result = await query<{
    workspace_id: string | null
    role: string | null
  }>('SELECT workspace_id, role FROM users WHERE id = $1', [userId])
  const row = result.rows[0]
  if (!row?.workspace_id) return null

  return {
    userId,
    workspaceId: row.workspace_id,
    role: row.role ?? principal?.role ?? null,
  }
}

interface SessionRow {
  id: string
  therapist_id: string | null
  workspace_id: string | null
  scenario_id: string | null
  scenario_version: string | null
  attempt_number: number | null
  parent_session_id: string | null
  state: string | null
  started_at: Date | string | null
  ended_at: Date | string | null
  created_at: Date | string | null
  updated_at: Date | string | null
}

interface MessageRow {
  id: string
  session_id: string
  content: string
  author_role: string | null
  scenario_turn_index: number | null
  reply_rule_id: string | null
  created_at: Date | string | null
}

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

function toDate(value: Date | string | null | undefined): Date | null {
  if (!value) return null
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

interface ConversationExportCounts {
  messages: number
  traineeMessages: number
  clientMessages: number
}

export interface CreateConversationExportInput {
  actor: ConversationExportActor
  sessionId: string
  now?: Date
}

export interface CreateConversationExportResult {
  exportId: string
  downloadUrl: string
  expiresAt: string
  downloadToken: string
  counts: ConversationExportCounts
}

const INSERT_CONVERSATION_EXPORT_SQL = `INSERT INTO data_exports (
  id, requested_by, subject_user_id, workspace_id, status, format,
  data_types, reason, priority, content, content_type, file_name,
  file_sha256, file_size_bytes, error_code, download_token_hash,
  download_token_expires_at, created_at, updated_at, completed_at
) VALUES (
  $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16,
  $17, $18, $19, $20
) RETURNING id`

/**
 * Build and persist a completed conversation transcript export for a session
 * owned by the caller. Foreign or unowned sessions never write a row.
 */
export async function createConversationExport(
  input: CreateConversationExportInput,
): Promise<CreateConversationExportResult> {
  const { actor, sessionId } = input
  if (!actor?.userId || !actor.workspaceId) {
    throw new PatientExportError(403, 'forbidden', 'Actor is not authorized')
  }
  if (!isUuid(sessionId)) {
    throw new PatientExportError(
      400,
      'invalid-request',
      'sessionId must be a valid UUID',
    )
  }

  const now = input.now ?? new Date()
  const expiresAt = new Date(now.getTime() + CONVERSATION_EXPORT_TTL_MS)
  const exportId = randomUUID()
  const downloadToken = generateDownloadToken()
  const downloadTokenHash = sha256Hex(downloadToken)

  return transaction(async (client) => {
    const executor = executorForClient(client)

    const sessionRows = await execQuery<SessionRow>(
      executor,
      `SELECT id, therapist_id, workspace_id, scenario_id, scenario_version,
              attempt_number, parent_session_id, state, started_at, ended_at,
              created_at, updated_at
         FROM sessions
        WHERE id = $1`,
      [sessionId],
    )
    const session = sessionRows[0]
    if (!session || session.workspace_id !== actor.workspaceId) {
      throw new PatientExportError(404, 'not-found', 'Session not found')
    }
    if (session.therapist_id !== actor.userId) {
      throw new PatientExportError(
        403,
        'forbidden',
        'Not authorized to export this session',
      )
    }

    const messageRows = await execQuery<MessageRow>(
      executor,
      `SELECT id, session_id, content, author_role, scenario_turn_index,
              reply_rule_id, created_at
         FROM training_session_messages
        WHERE session_id = $1
        ORDER BY created_at ASC, id ASC
        LIMIT $2`,
      [sessionId, EXPORT_ROW_CAPS.training_session_messages + 1],
    )
    if (messageRows.length > EXPORT_ROW_CAPS.training_session_messages) {
      throw new PatientExportError(
        413,
        'export-too-large',
        `Export exceeds the ${EXPORT_ROW_CAPS.training_session_messages}-row cap for training_session_messages`,
      )
    }

    const messages = messageRows.map((message) => ({
      id: message.id,
      sessionId: message.session_id,
      authorRole: message.author_role ?? 'trainee',
      content: message.content,
      scenarioTurnIndex: message.scenario_turn_index ?? null,
      replyRuleId: message.reply_rule_id ?? null,
      createdAt: toIso(message.created_at),
    }))
    const counts: ConversationExportCounts = {
      messages: messages.length,
      traineeMessages: messages.filter(
        (message) => message.authorRole === 'trainee',
      ).length,
      clientMessages: messages.filter(
        (message) => message.authorRole === 'client',
      ).length,
    }

    const payload = {
      metadata: {
        exportId,
        sessionId,
        generatedAt: now.toISOString(),
        requestedBy: actor.userId,
        subjectUserId: actor.userId,
        format: 'json',
        dataTypes: [CONVERSATION_EXPORT_DATA_TYPE],
        counts,
      },
      session: {
        id: session.id,
        scenarioId: session.scenario_id ?? null,
        scenarioVersion: session.scenario_version ?? null,
        attemptNumber: session.attempt_number ?? 1,
        parentSessionId: session.parent_session_id ?? null,
        state: session.state ?? 'active',
        startedAt: toIso(session.started_at),
        endedAt: toIso(session.ended_at),
        createdAt: toIso(session.created_at),
        updatedAt: toIso(session.updated_at),
      },
      messages,
    }

    const content = JSON.stringify(payload, null, 2)
    const fileSha256 = sha256Hex(content)
    const fileSizeBytes = Buffer.byteLength(content, 'utf8')
    const fileName = `conversation-export-${exportId}.json`

    await execQuery(executor, INSERT_CONVERSATION_EXPORT_SQL, [
      exportId,
      actor.userId,
      actor.userId,
      actor.workspaceId,
      'completed',
      'json',
      [CONVERSATION_EXPORT_DATA_TYPE],
      'conversation_export',
      'normal',
      content,
      CONVERSATION_EXPORT_CONTENT_TYPE,
      fileName,
      fileSha256,
      fileSizeBytes,
      null,
      downloadTokenHash,
      expiresAt,
      now,
      now,
      now,
    ])

    return {
      exportId,
      downloadUrl: `/api/export/download/${exportId}`,
      expiresAt: expiresAt.toISOString(),
      downloadToken,
      counts,
    }
  })
}

interface ExportRow {
  id: string
  requested_by: string
  subject_user_id: string
  workspace_id: string
  status: string
  format: string
  content: string | null
  content_type: string | null
  file_name: string | null
  file_sha256: string | null
  file_size_bytes: string | number | null
  download_token_hash: string | null
  download_token_expires_at: Date | string | null
  completed_at: Date | string | null
}

const EXPORT_ROW_COLUMNS = `id, requested_by, subject_user_id, workspace_id,
  status, format, content, content_type, file_name, file_sha256,
  file_size_bytes, download_token_hash, download_token_expires_at,
  completed_at`

function computeExpiresAt(row: ExportRow): Date | null {
  const candidates: Date[] = []
  const tokenExpiry = toDate(row.download_token_expires_at)
  if (tokenExpiry) candidates.push(tokenExpiry)
  const completedAt = toDate(row.completed_at)
  if (completedAt) {
    candidates.push(
      new Date(completedAt.getTime() + CONVERSATION_EXPORT_TTL_MS),
    )
  }
  if (candidates.length === 0) return null
  return new Date(Math.min(...candidates.map((date) => date.getTime())))
}

export interface DownloadConversationExportInput {
  actor: ConversationExportActor
  exportId: string
  headerToken?: string | null
  queryToken?: string | null
  hasQueryToken?: boolean
  now?: Date
}

export interface ConversationExportDownloadResult {
  exportId: string
  format: 'json' | 'csv'
  contentType: string
  fileName: string
  content: string
  fileSha256: string | null
  fileSizeBytes: number | null
  completedAt: string | null
  expiresAt: string | null
}

/**
 * Serve a persisted conversation export under ownership, expiry, and token
 * rules. Foreign callers get 404 so export existence is never disclosed.
 */
export async function downloadConversationExport(
  input: DownloadConversationExportInput,
): Promise<ConversationExportDownloadResult> {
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
  if (!input.actor?.userId || !input.actor.workspaceId) {
    throw new PatientExportError(403, 'forbidden', 'Actor is not authorized')
  }
  if (!isUuid(input.exportId)) {
    throw new PatientExportError(
      400,
      'invalid-request',
      'exportId must be a valid UUID',
    )
  }

  const now = input.now ?? new Date()
  const result = await query<ExportRow>(
    `SELECT ${EXPORT_ROW_COLUMNS} FROM data_exports WHERE id = $1`,
    [input.exportId],
  )
  const row = result.rows[0]
  if (!row) {
    throw new PatientExportError(404, 'not-found', 'Export not found')
  }

  const ownsRow =
    row.workspace_id === input.actor.workspaceId &&
    (row.requested_by === input.actor.userId ||
      row.subject_user_id === input.actor.userId)
  if (!ownsRow) {
    throw new PatientExportError(404, 'not-found', 'Export not found')
  }

  let effectiveStatus = row.status
  const expiresAt = computeExpiresAt(row)
  if (
    (effectiveStatus === 'completed' ||
      effectiveStatus === 'pending' ||
      effectiveStatus === 'processing') &&
    expiresAt &&
    expiresAt.getTime() <= now.getTime()
  ) {
    await query(
      `UPDATE data_exports SET status = 'expired', updated_at = $2 WHERE id = $1`,
      [row.id, now],
    )
    effectiveStatus = 'expired'
  }

  if (effectiveStatus === 'expired') {
    throw new PatientExportError(410, 'export-expired', 'Export has expired')
  }
  if (effectiveStatus === 'cancelled') {
    throw new PatientExportError(
      409,
      'export-cancelled',
      'Export has been cancelled',
    )
  }
  if (effectiveStatus !== 'completed') {
    throw new PatientExportError(
      409,
      'export-not-ready',
      `Export is not ready (status: ${effectiveStatus})`,
    )
  }

  const headerToken = input.headerToken
  if (
    headerToken !== undefined &&
    headerToken !== null &&
    (!row.download_token_hash ||
      !verifyDownloadToken(headerToken, row.download_token_hash))
  ) {
    throw new PatientExportError(
      403,
      'invalid-export-token',
      'Invalid export download token',
    )
  }

  if (row.content === null || row.content === undefined) {
    throw new PatientExportError(
      409,
      'export-not-ready',
      'Export content is unavailable',
    )
  }

  return {
    exportId: row.id,
    format: row.format === 'csv' ? 'csv' : 'json',
    contentType: row.content_type ?? CONVERSATION_EXPORT_CONTENT_TYPE,
    fileName: row.file_name ?? `conversation-export-${row.id}.json`,
    content: row.content,
    fileSha256: row.file_sha256,
    fileSizeBytes:
      row.file_size_bytes === null || row.file_size_bytes === undefined
        ? null
        : Number(row.file_size_bytes),
    completedAt: toIso(row.completed_at),
    expiresAt: expiresAt?.toISOString() ?? null,
  }
}
