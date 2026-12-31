/**
 * Shared plumbing for the training-session API routes.
 *
 * Keeps response shaping, UUID validation, deterministic id derivation, and
 * caller-identity resolution in one place so the create, list, and read
 * handlers apply the same workspace scoping and error conventions.
 */
import { resolveInternalUserId } from '@/lib/auth/internal-identity'
import type { SessionPrincipal } from '@/lib/auth/internal-identity'
import { query } from '@/lib/db'

export const RETRY_AFTER_SECONDS = '1'

export interface TrainingActor {
  readonly userId: string
  readonly workspaceId: string
  readonly role: string
}

export const jsonResponse = (
  body: unknown,
  status: number,
  headers: Record<string, string> = {},
): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  })

export const isUuid = (value: string): boolean =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
    value,
  )

export const toIsoTimestamp = (value: Date | string): string =>
  value instanceof Date ? value.toISOString() : new Date(value).toISOString()

/**
 * Derive an RFC 9562 version-8 UUID from a namespace and ordered inputs.
 *
 * Used for idempotent creation: replaying the same inputs produces the same
 * primary key, so the insert conflicts instead of creating a second row.
 */
export const deriveDeterministicUuidV8 = async (
  namespace: string,
  parts: readonly string[],
): Promise<string> => {
  const input = new TextEncoder().encode([namespace, ...parts].join('\n'))
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', input))
  const hex = Array.from(digest, (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('')
  const variant = ((Number.parseInt(hex.charAt(16), 16) & 0x3) | 0x8).toString(
    16,
  )
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

/**
 * Resolve the authenticated principal to the internal user UUID plus the
 * database-backed role and workspace.
 *
 * API journey gating reads `users.role` (not the token role): a token claim
 * alone must not grant trainee-journey access.
 */
export const resolveTrainingActor = async (
  principal: SessionPrincipal,
): Promise<TrainingActor | null> => {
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
    role: row.role ?? '',
  }
}
