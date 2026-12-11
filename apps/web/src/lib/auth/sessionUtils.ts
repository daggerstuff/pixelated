import { getSessionFromRequest } from '../../utils/auth'
import { getSession } from './session'

export interface SessionUserCompat {
  id: string
  _id?: string
  email?: string
  role?: string
  roles?: string[]
  permissions?: string[]
}

/**
 * Legacy utility to get user from request.
 * Uses the canonical cookie/header session resolver first, falling back to
 * `getSessionFromRequest` for legacy Authorization-header callers.
 */
export async function getUser(
  request: Request,
): Promise<SessionUserCompat | null> {
  const session = await getSession(request)
  if (session?.user) {
    return {
      id: session.user.id,
      email: session.user.email,
      role: session.user.role,
      roles: session.user.roles,
      permissions: session.user.permissions,
    }
  }

  const legacySession = await getSessionFromRequest(request)
  if (!legacySession?.user) {
    return null
  }

  const legacyUser = legacySession.user as unknown as SessionUserCompat
  return {
    id: legacyUser.id ?? legacyUser._id ?? '',
    email: legacyUser.email,
    role: legacyUser.role,
    roles: legacyUser.roles,
    permissions: legacyUser.permissions,
  }
}
