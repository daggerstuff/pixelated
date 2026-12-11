/**
 * Auth0 Management API Scope Audit & Runtime Enforcement
 *
 * A ManagementClient can authenticate with valid client credentials while
 * still missing one or more API v2 scopes in a tenant environment. Calls that
 * require a missing scope fail with 403 insufficient_scope, which catch
 * blocks can silently turn into empty lists (`[]`).
 *
 * This module defines the canonical required scope contract, audits granted
 * scopes against Auth0's `/oauth/token` endpoint (for startup and health
 * checks), and ensures 403 insufficient_scope errors fail loudly.
 */

import { createBuildSafeLogger } from '../logging/build-safe-logger'
import { readAuth0Secret } from './auth0-config'

const logger = createBuildSafeLogger('auth0-management-scopes')

export interface Auth0ScopeRequirement {
  scope: string
  usedBy: string
}

/**
 * Canonical list of Auth0 Management API v2 scopes required by the runtime
 * services. Keep in sync with `scripts/devops/check-auth0-scopes.mjs`.
 */
export const REQUIRED_AUTH0_MANAGEMENT_SCOPES: readonly Auth0ScopeRequirement[] =
  [
    {
      scope: 'read:roles',
      usedBy: 'auth0-rbac-service roles.list / getUserRoles',
    },
    {
      scope: 'read:users',
      usedBy:
        'auth0-rbac-service users.roles.list; auth0.service users.get / list / listUsersByEmail / update; auth0-mfa-service users.enrollments.get',
    },
    {
      scope: 'update:users',
      usedBy:
        'auth0-rbac-service users.roles.assign / delete; auth0.service users.update (profile and password)',
    },
    {
      scope: 'read:sessions',
      usedBy:
        'auth0-activity-tracking-service getUserSessions (users.sessions)',
    },
    {
      scope: 'delete:sessions',
      usedBy:
        'auth0-activity-tracking-service terminateUserSessions (users.sessions)',
    },
    {
      scope: 'create:users',
      usedBy: 'auth0.service users.create (signup)',
    },
    {
      scope: 'create:roles',
      usedBy: 'auth0-rbac-service roles.create (role bootstrap)',
    },
    {
      scope: 'create:user_tickets',
      usedBy: 'auth0.service tickets.changePassword (password reset)',
    },
    {
      scope: 'read:logs',
      usedBy:
        'auth0-adaptive-mfa-service / auth0-activity-tracking-service logs.list (IP and behaviour lookups)',
    },
    {
      scope: 'read:guardian_factors',
      usedBy: 'auth0-mfa-service guardian.factors.list',
    },
    {
      scope: 'create:guardian_enrollment_tickets',
      usedBy: 'auth0-mfa-service guardian.enrollments.createTicket',
    },
    {
      scope: 'delete:guardian_enrollments',
      usedBy: 'auth0-mfa-service guardian.enrollments.delete',
    },
  ]

type Auth0ManagementScopeAuditStatus =
  | 'unconfigured'
  | 'ok'
  | 'missing_scopes'
  | 'error'

export interface Auth0ManagementScopeAuditResult {
  configured: boolean
  partial: boolean
  status: Auth0ManagementScopeAuditStatus
  grantedScopes: string[]
  missingScopes: Auth0ScopeRequirement[]
  checkedAt: string
  error?: string
}

const AUDIT_CACHE_TTL_MS = 5 * 60 * 1000
const DEFAULT_TOKEN_TIMEOUT_MS = 5000

interface CachedAuditEntry {
  cacheKey: string
  expiresAt: number
  result: Auth0ManagementScopeAuditResult
}

let cachedAudit: CachedAuditEntry | null = null

export function resetAuth0ManagementScopesCache(): void {
  cachedAudit = null
}

export function findMissingAuth0ManagementScopes(
  grantedScopes: readonly string[],
  requiredScopes: readonly Auth0ScopeRequirement[] = REQUIRED_AUTH0_MANAGEMENT_SCOPES,
): Auth0ScopeRequirement[] {
  const grantedSet = new Set(grantedScopes)
  return requiredScopes.filter((entry) => !grantedSet.has(entry.scope))
}

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.split('.')
  if (parts.length < 2 || !parts[1]) {
    return null
  }
  try {
    const normalized = parts[1].replace(/-/g, '+').replace(/_/g, '/')
    const padded = normalized.padEnd(
      normalized.length + ((4 - (normalized.length % 4)) % 4),
      '=',
    )
    const json = Buffer.from(padded, 'base64').toString('utf8')
    const parsed: unknown = JSON.parse(json)
    return parsed !== null &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

export function extractScopesFromTokenResponse(body: unknown): string[] | null {
  if (body === null || typeof body !== 'object') {
    return null
  }

  const record = body as Record<string, unknown>
  if (typeof record['scope'] === 'string') {
    return record['scope'].split(/\s+/).filter(Boolean)
  }

  if (typeof record['access_token'] === 'string') {
    const payload = decodeJwtPayload(record['access_token'])
    if (payload) {
      if (typeof payload['scope'] === 'string') {
        return payload['scope'].split(/\s+/).filter(Boolean)
      }
      if (Array.isArray(payload['scp'])) {
        return payload['scp'].filter(
          (item): item is string => typeof item === 'string' && item.length > 0,
        )
      }
    }
  }

  return null
}

function getRuntimeManagementCredentials() {
  return {
    domain: readAuth0Secret('AUTH0_DOMAIN', 'AUTH0_DOMAIN_FILE'),
    clientId: readAuth0Secret(
      'AUTH0_MANAGEMENT_CLIENT_ID',
      'AUTH0_MANAGEMENT_CLIENT_ID_FILE',
    ),
    clientSecret: readAuth0Secret(
      'AUTH0_MANAGEMENT_CLIENT_SECRET',
      'AUTH0_MANAGEMENT_CLIENT_SECRET_FILE',
    ),
  }
}

export async function auditAuth0ManagementScopes(options?: {
  forceRefresh?: boolean
  timeoutMs?: number
}): Promise<Auth0ManagementScopeAuditResult> {
  const { domain, clientId, clientSecret } = getRuntimeManagementCredentials()
  const checkedAt = new Date().toISOString()

  if (!clientId && !clientSecret) {
    return {
      configured: false,
      partial: false,
      status: 'unconfigured',
      grantedScopes: [],
      missingScopes: [],
      checkedAt,
    }
  }

  if (!domain || !clientId || !clientSecret) {
    const missingVars: string[] = []
    if (!domain) missingVars.push('AUTH0_DOMAIN')
    if (!clientId) missingVars.push('AUTH0_MANAGEMENT_CLIENT_ID')
    if (!clientSecret) missingVars.push('AUTH0_MANAGEMENT_CLIENT_SECRET')
    return {
      configured: false,
      partial: true,
      status: 'error',
      grantedScopes: [],
      missingScopes: [],
      checkedAt,
      error: `Auth0 management configuration is incomplete: missing ${missingVars.join(', ')}`,
    }
  }

  const cacheKey = `${domain}:${clientId}`
  if (
    !options?.forceRefresh &&
    cachedAudit?.cacheKey === cacheKey &&
    cachedAudit.expiresAt > Date.now()
  ) {
    return cachedAudit.result
  }

  const timeoutMs = options?.timeoutMs ?? DEFAULT_TOKEN_TIMEOUT_MS

  try {
    const response = await fetch(`https://${domain}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'client_credentials',
        client_id: clientId,
        client_secret: clientSecret,
        audience: `https://${domain}/api/v2/`,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    })

    const body = (await response.json().catch(() => ({}))) as Record<
      string,
      unknown
    >

    if (!response.ok) {
      const detail =
        (typeof body['error_description'] === 'string' &&
          body['error_description']) ||
        (typeof body['error'] === 'string' && body['error']) ||
        `HTTP ${response.status}`
      const errorResult: Auth0ManagementScopeAuditResult = {
        configured: true,
        partial: false,
        status: 'error',
        grantedScopes: [],
        missingScopes: [],
        checkedAt,
        error: `Failed to obtain Auth0 management token: ${detail}`,
      }
      cachedAudit = {
        cacheKey,
        expiresAt: Date.now() + 30_000,
        result: errorResult,
      }
      return errorResult
    }

    const grantedScopes = extractScopesFromTokenResponse(body)
    if (grantedScopes === null) {
      const unknownResult: Auth0ManagementScopeAuditResult = {
        configured: true,
        partial: false,
        status: 'error',
        grantedScopes: [],
        missingScopes: [],
        checkedAt,
        error:
          'Auth0 management token response carried no scope claim; granted scopes cannot be verified',
      }
      cachedAudit = {
        cacheKey,
        expiresAt: Date.now() + 30_000,
        result: unknownResult,
      }
      return unknownResult
    }

    const missingScopes = findMissingAuth0ManagementScopes(grantedScopes)
    const result: Auth0ManagementScopeAuditResult = {
      configured: true,
      partial: false,
      status: missingScopes.length === 0 ? 'ok' : 'missing_scopes',
      grantedScopes,
      missingScopes,
      checkedAt,
      ...(missingScopes.length > 0
        ? {
            error: `Missing ${missingScopes.length} required Auth0 management scope(s): ${missingScopes.map((s) => s.scope).join(', ')}`,
          }
        : {}),
    }

    cachedAudit = {
      cacheKey,
      expiresAt: Date.now() + AUDIT_CACHE_TTL_MS,
      result,
    }
    return result
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error)
    const errorResult: Auth0ManagementScopeAuditResult = {
      configured: true,
      partial: false,
      status: 'error',
      grantedScopes: [],
      missingScopes: [],
      checkedAt,
      error: `Auth0 management scope audit failed: ${message}`,
    }
    cachedAudit = {
      cacheKey,
      expiresAt: Date.now() + 30_000,
      result: errorResult,
    }
    return errorResult
  }
}

export async function assertAuth0ManagementScopes(options?: {
  forceRefresh?: boolean
  timeoutMs?: number
}): Promise<Auth0ManagementScopeAuditResult> {
  const result = await auditAuth0ManagementScopes(options)
  if (result.status === 'unconfigured' || result.status === 'ok') {
    return result
  }

  if (result.status === 'missing_scopes') {
    const details = result.missingScopes
      .map((entry) => `${entry.scope} (${entry.usedBy})`)
      .join('; ')
    const message = `Auth0 management client is missing required scopes: ${details}`
    logger.error(message)
    throw new Error(message)
  }

  const message = result.error ?? 'Auth0 management scope audit failed'
  logger.error(message)
  throw new Error(message)
}

function getStringProp(record: Record<string, unknown>, key: string): string {
  const val = record[key]
  return typeof val === 'string' ? val : ''
}

export function isInsufficientScopeError(error: unknown): boolean {
  if (error === null || error === undefined) {
    return false
  }

  if (typeof error === 'string') {
    return /insufficient[_\s]scope/i.test(error)
  }

  if (typeof error !== 'object') {
    return false
  }

  const record = error as Record<string, unknown>
  const statusCode =
    typeof record['statusCode'] === 'number'
      ? record['statusCode']
      : typeof record['status'] === 'number'
        ? record['status']
        : undefined

  const body =
    record['body'] !== null && typeof record['body'] === 'object'
      ? (record['body'] as Record<string, unknown>)
      : undefined

  const combinedText = [
    getStringProp(record, 'message'),
    getStringProp(record, 'error'),
    getStringProp(record, 'errorCode'),
    body ? getStringProp(body, 'error') : '',
    body ? getStringProp(body, 'errorCode') : '',
    body ? getStringProp(body, 'message') : '',
  ].join(' ')

  if (/insufficient[_\s]scope/i.test(combinedText)) {
    return true
  }

  return statusCode === 403 && /\bscope(s)?\b/i.test(combinedText)
}

export function throwIfInsufficientScope(
  error: unknown,
  operation: string,
): void {
  if (!isInsufficientScopeError(error)) {
    return
  }

  logger.error(
    `Auth0 Management API failed with 403 insufficient_scope during ${operation}; refusing to degrade silently`,
    error,
  )
  throw error instanceof Error
    ? error
    : new Error(`Auth0 Management API insufficient_scope during ${operation}`)
}
