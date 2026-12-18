import type { AstroCookies } from 'astro'

import { isAuthenticated as isSessionAuthenticated } from './index'

export interface LegacyAuthUser {
  role?: string
  roles?: string[]
  appMetadata?: {
    roles?: string[]
  }
}

/**
 * Legacy compatibility helper for authentication checks.
 * Delegates to the canonical cookie/session validator in `./index`.
 */
export async function isAuthenticated(
  cookies?: AstroCookies | Request,
): Promise<boolean> {
  if (!cookies) return false

  try {
    return await isSessionAuthenticated(cookies)
  } catch {
    return false
  }
}

export async function hasAdminRole(
  user: LegacyAuthUser | null | undefined,
): Promise<boolean> {
  if (!user) return false

  if (user.role === 'admin') {
    return true
  }

  if (Array.isArray(user.roles) && user.roles.includes('admin')) {
    return true
  }

  const appRoles = user.appMetadata?.roles
  return (
    Array.isArray(appRoles) && appRoles.some((r) => r.toLowerCase() === 'admin')
  )
}
