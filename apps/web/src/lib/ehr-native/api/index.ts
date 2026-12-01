/**
 * EHR Native — API Surface (F1.6)
 *
 * Shared helpers for EHR REST API route handlers. Provides RBAC enforcement
 * and RLS context resolution so every endpoint at /api/ehr/v1/ enforces
 * permission checks per ADR-005 before touching patient data.
 *
 * Routes use `withV1Contract` from the platform middleware for auth + error
 * boundary, then call `createEHRRLSContext` and `requireEHRPermission` inside
 * the handler body.
 */

import {
  checkPermission,
  checkPermissionWithBreakGlass,
} from '../auth/ehr-rbac'
import type { EHRPermission, BreakGlassParams } from '../auth/types'
import type { RLSContext } from '../repositories'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Shape returned by `requireEHRPermission` — either allowed or a 403 Response. */
export type EHRPermissionResult =
  | { allowed: true; rlsContext: RLSContext }
  | { allowed: false; response: Response }

// ---------------------------------------------------------------------------
// RLS context resolution
// ---------------------------------------------------------------------------

/**
 * Build an RLSContext from the authenticated caller's user identity.
 *
 * @param userId - The caller's platform user ID.
 * @param role - The caller's clinical role.
 * @param tenantId - The caller's tenant/account ID.
 * @param breakGlass - Whether break-glass access is active.
 * @returns RLSContext for repository queries.
 */
export function createEHRRLSContext(
  userId: string,
  role: string,
  tenantId: string,
  breakGlass = false,
): RLSContext {
  return { tenantId, userId, role, breakGlass }
}

// ---------------------------------------------------------------------------
// RBAC enforcement
// ---------------------------------------------------------------------------

/**
 * Check an EHR permission and return either an RLS context (allowed) or a
 * 403 Response (denied). Every route handler calls this before accessing
 * patient data.
 *
 * @param role - The caller's clinical role.
 * @param permission - The required EHR permission.
 * @param userId - The caller's platform user ID.
 * @param tenantId - The caller's tenant ID.
 * @param patientId - Optional patient ID for patient-scoped checks.
 * @param stateCode - Optional state code for state-rule checks.
 * @returns Either `{ allowed: true, rlsContext }` or `{ allowed: false, response }`.
 */
export async function requireEHRPermission(
  role: string,
  permission: EHRPermission,
  userId: string,
  tenantId: string,
  patientId?: string,
  stateCode?: string,
): Promise<EHRPermissionResult> {
  const result = await checkPermission(
    role as never,
    permission,
    patientId,
    tenantId,
    stateCode,
  )

  if (!result.granted) {
    return {
      allowed: false,
      response: ehrForbidden(
        result.reason ?? 'Insufficient permissions for this operation.',
      ),
    }
  }

  return {
    allowed: true,
    rlsContext: createEHRRLSContext(userId, role, tenantId, false),
  }
}

/**
 * Check an EHR permission with break-glass support. If the caller has
 * break-glass access, the RLS context will have `breakGlass: true`.
 *
 * @param role - The caller's clinical role.
 * @param permission - The required EHR permission.
 * @param userId - The caller's platform user ID.
 * @param tenantId - The caller's tenant ID.
 * @param patientId - Optional patient ID for patient-scoped checks.
 * @param breakGlassParams - Optional break-glass justification.
 * @param stateCode - Optional state code for state-rule checks.
 * @returns Either `{ allowed: true, rlsContext }` or `{ allowed: false, response }`.
 */
export async function requireEHRPermissionWithBreakGlass(
  role: string,
  permission: EHRPermission,
  userId: string,
  tenantId: string,
  patientId: string,
  breakGlassParams?: Omit<
    BreakGlassParams,
    'role' | 'patientId' | 'permission'
  >,
  stateCode?: string,
): Promise<EHRPermissionResult> {
  const result = await checkPermissionWithBreakGlass(
    role as never,
    permission,
    patientId,
    breakGlassParams,
    tenantId,
    stateCode,
  )

  if (!result.granted) {
    return {
      allowed: false,
      response: ehrForbidden(
        result.reason ?? 'Insufficient permissions for this operation.',
      ),
    }
  }

  return {
    allowed: true,
    rlsContext: createEHRRLSContext(
      userId,
      role,
      tenantId,
      result.breakGlassActivated,
    ),
  }
}

// ---------------------------------------------------------------------------
// Input sanitization for FHIR search endpoints
// ---------------------------------------------------------------------------

/**
 * Validate and sanitize a FHIR resource ID. Only allows alphanumeric
 * characters and hyphens, up to 128 characters. Throws on invalid input.
 *
 * @param id - The raw ID from a URL path or query parameter.
 * @param label - Field label for error messages.
 * @returns The sanitized ID.
 */
export function sanitizeFhirId(id: string, label = 'ID'): string {
  const trimmed = id.trim()
  if (!trimmed) throw new Error(`${label} is required.`)
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(trimmed)) {
    throw new Error(
      `Invalid ${label}: must be alphanumeric with hyphens, max 128 chars.`,
    )
  }
  return trimmed
}

/**
 * True when `value` has the canonical 36-character UUID shape that
 * PostgreSQL accepts for a `uuid` column.
 *
 * A route handler checks this before handing a path parameter or a
 * caller-supplied reference to a repository: PostgreSQL rejects any other
 * value with `22P02`, which the `withV1Contract` crash boundary reports as
 * a 500 `internal_error` for what is a malformed request.
 *
 * Version and variant nibbles are deliberately not inspected. PostgreSQL's
 * `uuid` input accepts any 36-character hex-form identifier, and ids minted
 * before `gen_random_uuid()` (or by an external system) do not always carry a v4
 * marker. Matching the column's own acceptance is what keeps a well-formed
 * id from being rejected as malformed; a stricter RFC 4122 check would
 * answer 400 for rows that exist.
 *
 * @param value — Candidate identifier, possibly absent.
 * @returns True when the value is a UUID-shaped identifier.
 */
const FHIR_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function isFhirUuid(value: string | undefined | null): value is string {
  return typeof value === 'string' && FHIR_UUID_PATTERN.test(value)
}

/**
 * Sanitize a free-text search parameter by stripping control characters
 * and limiting length. Used for FHIR search query parameters.
 *
 * @param value - The raw value from a URL query parameter.
 * @param maxLength - Maximum allowed length (default 256).
 * @returns The sanitized value.
 */
export function sanitizeSearchParam(value: string, maxLength = 256): string {
  let result = ''
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code > 0x1f && code !== 0x7f) result += value[i]
  }
  return result.slice(0, maxLength).trim()
}

/**
 * Clamp a pagination limit to a safe range.
 *
 * @param limit - The raw limit value (may be NaN or undefined).
 * @param max - Maximum allowed limit (default 200).
 * @returns The clamped limit (default 50).
 */
export function sanitizeLimitParam(limit: number, max = 200): number {
  return Math.min(Math.max(limit || 50, 1), max)
}

/**
 * Clamp a pagination offset to a non-negative integer.
 *
 * @param offset - The raw offset value (may be NaN or undefined).
 * @returns The clamped offset (default 0).
 */
export function sanitizeOffsetParam(offset: number): number {
  return Math.max(offset || 0, 0)
}

/**
 * Validate an ISO 8601 timestamp string. Rejects non-ISO formats.
 *
 * @param ts - The raw timestamp string.
 * @param label - Field label for error messages.
 * @returns The validated timestamp string.
 */
export function sanitizeIsoTimestamp(ts: string, label = 'timestamp'): string {
  const trimmed = ts.trim()
  if (
    !/^\d{4}-\d{2}-\d{2}([Tt]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:?\d{2})?)?$/.test(
      trimmed,
    )
  ) {
    throw new Error(
      `Invalid ${label}: must be a valid ISO 8601 date or timestamp.`,
    )
  }
  return trimmed
}

// ---------------------------------------------------------------------------
// Tenant resolution
// ---------------------------------------------------------------------------

/**
 * Resolve the tenant ID from the authenticated caller. Returns null if the
 * caller has no tenant association, which means EHR access is denied.
 *
 * @param accountId - The caller's account ID (from caller.user.accountId).
 * @returns The tenant ID or null if unavailable.
 */
export function resolveTenantId(accountId?: string): string | null {
  if (!accountId || accountId.trim() === '') {
    return null
  }
  return accountId
}

// ---------------------------------------------------------------------------
// Response helpers
// ---------------------------------------------------------------------------

/**
 * Build a 400 validation error response.
 *
 * @param message - The validation error message.
 * @returns 400 Response with error envelope.
 */
export function ehrValidationError(message: string): Response {
  return new Response(
    JSON.stringify({ error: { code: 'validation_failed', message } }),
    { status: 400, headers: { 'Content-Type': 'application/json' } },
  )
}

/**
 * Build a 404 not-found response.
 *
 * @param resource - The resource type that was not found.
 * @param id - The resource ID that was not found.
 * @returns 404 Response with error envelope.
 */
export function ehrNotFound(resource: string, id: string): Response {
  return new Response(
    JSON.stringify({
      error: { code: 'not_found', message: `${resource} ${id} not found.` },
    }),
    { status: 404, headers: { 'Content-Type': 'application/json' } },
  )
}

/**
 * Build a 403 forbidden response for a row the caller may read but not mutate.
 *
 * RLS filters writes independently of reads, so an UPDATE that matches nothing
 * is either an absent row or one the role may not write. Endpoints that read
 * the row first use this helper for the second case instead of reporting a
 * denied write as a missing record.
 *
 * @param message - Why the caller may not perform the operation.
 * @returns 403 Response with error envelope.
 */
export function ehrForbidden(message: string): Response {
  return new Response(
    JSON.stringify({ error: { code: 'forbidden', message } }),
    { status: 403, headers: { 'Content-Type': 'application/json' } },
  )
}

/**
 * Build a 200 success response with data.
 *
 * @param data - The response data.
 * @returns 200 Response with data envelope.
 */
export function ehrSuccess<T>(data: T): Response {
  return new Response(JSON.stringify({ data }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })
}

/**
 * Build a 412 Precondition Failed response for a failed `If-Match` update.
 *
 * The current validator is returned in `ETag` so the client can re-read and
 * retry against the version that actually won.
 *
 * @param etag - The resource's current weak ETag, when known.
 * @returns 412 Response with the error envelope and current ETag.
 */
export function ehrPreconditionFailed(etag?: string): Response {
  return new Response(
    JSON.stringify({
      error: {
        code: 'precondition_failed',
        message:
          'The resource has changed since it was read. Re-read it and retry the update with the current ETag.',
      },
    }),
    {
      status: 412,
      headers: {
        'Content-Type': 'application/json',
        ...(etag ? { ETag: etag } : {}),
      },
    },
  )
}

/**
 * Attach a resource's weak ETag to a successful response.
 *
 * @param response - The response to annotate.
 * @param etag - The resource's current weak ETag.
 * @returns A new response with the same body, status, and `ETag` header.
 */
export function withETag(response: Response, etag: string): Response {
  const annotated = new Response(response.body, response)
  annotated.headers.set('ETag', etag)
  return annotated
}

/**
 * Build a 201 created response with data.
 *
 * @param data - The created resource.
 * @returns 201 Response with data envelope.
 */
export function ehrCreated<T>(data: T): Response {
  return new Response(JSON.stringify({ data }), {
    status: 201,
    headers: { 'Content-Type': 'application/json' },
  })
}

/**
 * Build a 200 success response with data and pagination.
 *
 * @param data - The response data array.
 * @param pagination - Pagination metadata.
 * @returns 200 Response with data + pagination envelope.
 */
export function ehrPaginated<T>(
  data: T[],
  pagination: { limit: number; offset: number; total?: number },
): Response {
  return new Response(JSON.stringify({ data, pagination }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })
}
