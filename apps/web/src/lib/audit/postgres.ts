/**
 * Postgres audit writer.
 *
 * Pilot audit events are written explicitly by the route that owns the action
 * (no blanket middleware audit). Metadata always passes through
 * `redactAuditMetadata` before it reaches the `changes` JSONB column.
 */

import {
  resolveInternalUserId,
  type SessionPrincipal,
} from '@/lib/auth/internal-identity'
import { query } from '@/lib/db'

import { createBuildSafeLogger } from '../logging/build-safe-logger'
import { redactAuditMetadata } from './redaction'

const logger = createBuildSafeLogger('audit-postgres')

export type AuditSeverityLevel = 'LOW' | 'MEDIUM' | 'HIGH'

export interface AuditResourceInput {
  type?: string | null
  id?: string | null
}

export interface AuditEventInput {
  action: string
  userId?: string | null
  workspaceId?: string | null
  severity?: string | null
  resourceType?: string | null
  resourceId?: string | null
  resource?: AuditResourceInput | null
  status?: string | null
  metadata?: Record<string, unknown> | null
  ipAddress?: string | null
  userAgent?: string | null
}

export interface AuditQueryExecutor {
  query(text: string, values?: unknown[]): Promise<unknown>
}

export interface ResolveAuditActorOptions {
  propagateDatabaseErrors?: boolean
}

export interface AuditActor {
  userId: string | null
  workspaceId: string | null
}

export type AuditSessionInput =
  | SessionPrincipal
  | { user?: SessionPrincipal | null }
  | null
  | undefined

const INSERT_AUDIT_EVENT_SQL = `INSERT INTO audit_logs
  (workspace_id, action, user_id, severity, resource_type, resource_id, changes, status, ip_address, user_agent)
VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10)`

function normalizeSeverity(value: unknown): AuditSeverityLevel {
  const upper = typeof value === 'string' ? value.toUpperCase() : ''
  if (upper === 'HIGH' || upper === 'MEDIUM' || upper === 'LOW') return upper
  return 'LOW'
}

function buildInsertParams(event: AuditEventInput): unknown[] {
  const resourceType = event.resourceType ?? event.resource?.type ?? null
  const resourceId = event.resourceId ?? event.resource?.id ?? null
  const redactedMetadata = redactAuditMetadata(event.action, event.metadata)

  return [
    event.workspaceId ?? null,
    event.action,
    event.userId ?? null,
    normalizeSeverity(event.severity),
    resourceType,
    resourceId,
    JSON.stringify(redactedMetadata),
    event.status ?? 'success',
    event.ipAddress ?? null,
    event.userAgent ?? null,
  ]
}

async function insertAuditEvent(
  event: AuditEventInput,
  client?: AuditQueryExecutor,
): Promise<void> {
  const params = buildInsertParams(event)
  if (client) {
    await client.query(INSERT_AUDIT_EVENT_SQL, params)
    return
  }
  await query(INSERT_AUDIT_EVENT_SQL, params)
}

/**
 * Write an audit row and throw on failure. Use this inside a transaction
 * (passing the transaction client) when the audit row must be atomic with the
 * mutation it records.
 */
export async function writeAuditEventStrict(
  event: AuditEventInput,
  client?: AuditQueryExecutor,
): Promise<void> {
  await insertAuditEvent(event, client)
}

/**
 * Best-effort audit write: awaited so the insert runs before the response
 * returns, but failures are logged and never thrown to the caller.
 */
export async function writeAuditEvent(
  event: AuditEventInput,
  client?: AuditQueryExecutor,
): Promise<void> {
  try {
    await insertAuditEvent(event, client)
  } catch (error) {
    logger.error('Failed to write audit event', {
      action: event?.action ?? null,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

function extractPrincipal(input: AuditSessionInput): SessionPrincipal | null {
  if (!input || typeof input !== 'object') return null
  if (Object.prototype.hasOwnProperty.call(input, 'user')) {
    return (input as { user?: SessionPrincipal | null }).user ?? null
  }
  return input as SessionPrincipal
}

/**
 * Resolve an internal `users.id` UUID to that user's `workspace_id`. Callers
 * that already hold the internal UUID (e.g. after ownership resolution) use
 * this instead of re-running identity resolution through `resolveAuditActor`.
 */
export async function resolveAuditWorkspace(
  userId: string | null,
  options: ResolveAuditActorOptions = {},
): Promise<string | null> {
  if (!userId) return null
  const propagateDatabaseErrors = options.propagateDatabaseErrors === true

  try {
    const result = await query<{ workspace_id: string | null }>(
      'SELECT workspace_id FROM users WHERE id = $1',
      [userId],
    )
    return result.rows[0]?.workspace_id ?? null
  } catch (error) {
    if (propagateDatabaseErrors) throw error
    logger.error('Failed to resolve audit actor workspace', {
      error: error instanceof Error ? error.message : String(error),
    })
    return null
  }
}

/**
 * Resolve the authenticated session principal to the internal `users.id` UUID
 * and that user's `workspace_id`. Set `propagateDatabaseErrors` when the caller
 * maps database unavailability to a retryable 503.
 */
export async function resolveAuditActor(
  input: AuditSessionInput,
  options: ResolveAuditActorOptions = {},
): Promise<AuditActor> {
  const propagateDatabaseErrors = options.propagateDatabaseErrors === true
  const userId = await resolveInternalUserId(extractPrincipal(input), {
    propagateDatabaseErrors,
  })

  if (!userId) return { userId: null, workspaceId: null }

  const workspaceId = await resolveAuditWorkspace(userId, {
    propagateDatabaseErrors,
  })
  return { userId, workspaceId }
}
