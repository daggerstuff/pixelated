// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { HealthMonitor } from '../../services/health-monitor'
import {
  assertAuth0ManagementScopes,
  auditAuth0ManagementScopes,
  extractScopesFromTokenResponse,
  findMissingAuth0ManagementScopes,
  isInsufficientScopeError,
  REQUIRED_AUTH0_MANAGEMENT_SCOPES,
  resetAuth0ManagementScopesCache,
  throwIfInsufficientScope,
} from '../auth0-management-scopes'

describe('auth0-management-scopes', () => {
  const originalEnv = { ...process.env }

  beforeEach(() => {
    resetAuth0ManagementScopesCache()
    delete process.env['AUTH0_DOMAIN']
    delete process.env['AUTH0_MANAGEMENT_CLIENT_ID']
    delete process.env['AUTH0_MANAGEMENT_CLIENT_SECRET']
  })

  afterEach(() => {
    process.env = { ...originalEnv }
    vi.restoreAllMocks()
    resetAuth0ManagementScopesCache()
  })

  it('reports unconfigured when management credentials are absent', async () => {
    const result = await auditAuth0ManagementScopes()
    expect(result.configured).toBe(false)
    expect(result.partial).toBe(false)
    expect(result.status).toBe('unconfigured')
    await expect(assertAuth0ManagementScopes()).resolves.toMatchObject({
      status: 'unconfigured',
    })
  })

  it('reports partial configuration error when only clientId is set', async () => {
    process.env['AUTH0_DOMAIN'] = 'tenant.auth0.com'
    process.env['AUTH0_MANAGEMENT_CLIENT_ID'] = 'mgmt-id'

    const result = await auditAuth0ManagementScopes()
    expect(result.configured).toBe(false)
    expect(result.partial).toBe(true)
    expect(result.status).toBe('error')
    expect(result.error).toContain('AUTH0_MANAGEMENT_CLIENT_SECRET')

    await expect(assertAuth0ManagementScopes()).rejects.toThrow(
      /AUTH0_MANAGEMENT_CLIENT_SECRET/,
    )
  })

  it('returns ok and caches when all required scopes are granted', async () => {
    process.env['AUTH0_DOMAIN'] = 'tenant.auth0.com'
    process.env['AUTH0_MANAGEMENT_CLIENT_ID'] = 'mgmt-id'
    process.env['AUTH0_MANAGEMENT_CLIENT_SECRET'] = 'mgmt-secret'

    const allScopes = REQUIRED_AUTH0_MANAGEMENT_SCOPES.map((s) => s.scope).join(
      ' ',
    )
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ access_token: 'tok', scope: allScopes }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    )

    const first = await auditAuth0ManagementScopes()
    const second = await auditAuth0ManagementScopes()
    expect(first.status).toBe('ok')
    expect(first.missingScopes).toEqual([])
    expect(second.status).toBe('ok')
    expect(fetchSpy).toHaveBeenCalledTimes(1)

    await auditAuth0ManagementScopes({ forceRefresh: true })
    expect(fetchSpy).toHaveBeenCalledTimes(2)
  })

  it('extracts scopes from JWT access_token claim when body.scope is omitted', () => {
    const payload = Buffer.from(
      JSON.stringify({ scope: 'read:roles read:logs' }),
    ).toString('base64url')
    const jwt = `header.${payload}.sig`
    expect(extractScopesFromTokenResponse({ access_token: jwt })).toEqual([
      'read:roles',
      'read:logs',
    ])
  })

  it('fails loudly when required scopes are missing from /oauth/token', async () => {
    process.env['AUTH0_DOMAIN'] = 'tenant.auth0.com'
    process.env['AUTH0_MANAGEMENT_CLIENT_ID'] = 'mgmt-id'
    process.env['AUTH0_MANAGEMENT_CLIENT_SECRET'] = 'mgmt-secret'

    const partialScopes = REQUIRED_AUTH0_MANAGEMENT_SCOPES.filter(
      (s) => s.scope !== 'read:logs' && s.scope !== 'read:guardian_factors',
    )
      .map((s) => s.scope)
      .join(' ')

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({ access_token: 'tok', scope: partialScopes }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        },
      ),
    )

    const result = await auditAuth0ManagementScopes()
    expect(result.status).toBe('missing_scopes')
    expect(result.missingScopes.map((s) => s.scope)).toEqual([
      'read:logs',
      'read:guardian_factors',
    ])

    await expect(assertAuth0ManagementScopes()).rejects.toThrow(
      /read:logs.*read:guardian_factors/,
    )
  })

  it('integrates with HealthMonitor and marks /api/v1/health unhealthy on missing scopes', async () => {
    process.env['AUTH0_DOMAIN'] = 'tenant.auth0.com'
    process.env['AUTH0_MANAGEMENT_CLIENT_ID'] = 'mgmt-id'
    process.env['AUTH0_MANAGEMENT_CLIENT_SECRET'] = 'mgmt-secret'

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({ access_token: 'tok', scope: 'read:users' }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        },
      ),
    )

    const monitor = new HealthMonitor()
    const health = await monitor.getHealth()
    const scopeCheck = health.checks.find(
      (c) => c.name === 'auth0-management-scopes',
    )

    expect(scopeCheck).toBeDefined()
    expect(scopeCheck?.status).toBe('unhealthy')
    expect(scopeCheck?.details?.['missingScopes']).toContain('read:logs')
    expect(health.status).toBe('unhealthy')
  })

  it('detects 403 insufficient_scope errors and rethrows loudly', () => {
    const sdkError = Object.assign(new Error('Forbidden'), {
      statusCode: 403,
      body: { error: 'insufficient_scope', message: 'Insufficient scope' },
    })

    expect(isInsufficientScopeError(sdkError)).toBe(true)
    expect(isInsufficientScopeError(new Error('network timeout'))).toBe(false)

    expect(() =>
      throwIfInsufficientScope(sdkError, 'users.roles.list'),
    ).toThrow('Forbidden')
    expect(() =>
      throwIfInsufficientScope(
        new Error('transient error'),
        'users.roles.list',
      ),
    ).not.toThrow()
  })

  it('findMissingAuth0ManagementScopes requires exact scope match', () => {
    const granted = REQUIRED_AUTH0_MANAGEMENT_SCOPES.map((s) =>
      s.scope === 'read:logs' ? 'read:logs_by_user' : s.scope,
    )
    expect(
      findMissingAuth0ManagementScopes(granted).map((s) => s.scope),
    ).toEqual(['read:logs'])
  })
})
