/**
 * Actor resolution and relationship-based access control for exports.
 */
import type { PoolClient } from 'pg'

import { resolveInternalUserId } from '@/lib/auth/internal-identity'
import type { SessionPrincipal } from '@/lib/auth/internal-identity'
import { query } from '@/lib/db'

import { PatientExportError } from './patientExportErrors'

export interface ExportQueryClient {
  query(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: Record<string, unknown>[] }>
}

export const defaultExecutor: ExportQueryClient = {
  query: async (text, values) => {
    const result = await query(text, values)
    return { rows: result.rows }
  },
}

export function executorForClient(client: PoolClient): ExportQueryClient {
  return {
    query: async (text, values) => {
      const result = await client.query<Record<string, unknown>>(text, values)
      return { rows: result.rows }
    },
  }
}

export async function execQuery<T>(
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

export function assertUuid(value: unknown, field = 'exportId'): string {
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
