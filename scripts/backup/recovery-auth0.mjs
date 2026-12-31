/**
 * Auth0 config recovery probe for the backup recovery test job.
 */
import { truncateMessage } from './recovery-common.mjs'

const AUTH0_PROBE_TIMEOUT_MS = 10_000

function isAuth0RecoveryConfigured(env) {
  return (
    (env.AUTH0_RECOVERY_DOMAIN ?? '').trim().length > 0 &&
    (env.AUTH0_RECOVERY_CLIENT_ID ?? '').trim().length > 0 &&
    (env.AUTH0_RECOVERY_CLIENT_SECRET ?? '').trim().length > 0
  )
}

function resolveAuth0BaseUrl(domain) {
  const trimmed = domain.trim()
  const withScheme = /^https?:\/\//i.test(trimmed)
    ? trimmed
    : `https://${trimmed}`
  return withScheme.replace(/\/+$/, '')
}

async function runAuth0Probe(env) {
  const checks = {
    probe: 'auth0_management',
    ok: false,
    tokenObtained: false,
    clientsEndpointOk: false,
    checkedAt: new Date().toISOString(),
  }
  try {
    const baseUrl = resolveAuth0BaseUrl(env.AUTH0_RECOVERY_DOMAIN)
    const tokenResponse = await fetch(`${baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'client_credentials',
        client_id: env.AUTH0_RECOVERY_CLIENT_ID.trim(),
        client_secret: env.AUTH0_RECOVERY_CLIENT_SECRET.trim(),
        audience: `${baseUrl}/api/v2/`,
      }),
      signal: AbortSignal.timeout(AUTH0_PROBE_TIMEOUT_MS),
    })
    if (!tokenResponse.ok) {
      return {
        checks,
        errorCode: 'AUTH0_RECOVERY_PROBE_FAILED',
        errorMessage: `Auth0 token endpoint returned HTTP ${tokenResponse.status}`,
      }
    }
    const tokenPayload = await tokenResponse.json().catch(() => null)
    const accessToken =
      tokenPayload && typeof tokenPayload.access_token === 'string'
        ? tokenPayload.access_token
        : ''
    if (!accessToken) {
      return {
        checks,
        errorCode: 'AUTH0_RECOVERY_PROBE_FAILED',
        errorMessage: 'Auth0 token response did not include an access token',
      }
    }
    checks.tokenObtained = true

    const clientsResponse = await fetch(
      `${baseUrl}/api/v2/clients?per_page=1`,
      {
        headers: { authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(AUTH0_PROBE_TIMEOUT_MS),
      },
    )
    if (!clientsResponse.ok) {
      return {
        checks,
        errorCode: 'AUTH0_RECOVERY_PROBE_FAILED',
        errorMessage: `Auth0 management API returned HTTP ${clientsResponse.status}`,
      }
    }
    checks.clientsEndpointOk = true
    checks.ok = true
    return { checks, errorCode: null, errorMessage: null }
  } catch (error) {
    const message =
      error instanceof Error && error.name === 'TimeoutError'
        ? 'Auth0 management probe timed out'
        : truncateMessage(error instanceof Error ? error.message : error)
    return {
      checks,
      errorCode: 'AUTH0_RECOVERY_PROBE_FAILED',
      errorMessage: message,
    }
  }
}

export { isAuth0RecoveryConfigured, runAuth0Probe }
