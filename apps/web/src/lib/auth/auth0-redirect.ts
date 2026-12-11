/**
 * Shared OAuth callback URI and post-login redirect sanitization helpers.
 * Keeps `/api/auth/login` and `/api/auth/auth0-callback` aligned across
 * local dev ports, preview deployments, and production origins.
 */

const DEFAULT_POST_AUTH_PATH = '/dashboard'
const AUTH0_CALLBACK_PATH = '/api/auth/auth0-callback'

export function resolveAuth0CallbackUri(requestUrl: URL): string {
  const configured =
    typeof process !== 'undefined'
      ? process.env?.['AUTH0_CALLBACK_URL']?.trim()
      : undefined
  if (configured) {
    return configured
  }

  return `${requestUrl.origin}${AUTH0_CALLBACK_PATH}`
}

export function sanitizeAuthRedirectPath(
  rawState: string | null | undefined,
  origin: string,
  fallback: string = DEFAULT_POST_AUTH_PATH,
): string {
  if (!rawState) {
    return fallback
  }

  let candidate = rawState.trim()
  try {
    candidate = decodeURIComponent(candidate)
  } catch {
    return fallback
  }

  // Reject protocol-relative URLs (e.g. //evil.com) and non-relative inputs.
  if (!candidate.startsWith('/') || candidate.startsWith('//')) {
    return fallback
  }

  try {
    const base = new URL(origin)
    const resolved = new URL(candidate, base)
    if (resolved.origin !== base.origin) {
      return fallback
    }
    return `${resolved.pathname}${resolved.search}${resolved.hash}`
  } catch {
    return fallback
  }
}
