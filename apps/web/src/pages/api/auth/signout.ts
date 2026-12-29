export const prerender = false
import { AuditEventType, createAuditLog } from '../../../lib/audit'
import { resolveAuditActor, writeAuditEvent } from '../../../lib/audit/postgres'
import { extractTokenFromRequest } from '../../../lib/auth/auth0-middleware'
import { auth0UserService } from '../../../lib/services/auth0.service'

/**
 * Unified Sign out endpoint using Auth0
 * POST /api/auth/signout
 */
export const POST = async ({ request }: { request: Request }) => {
  try {
    // Extract refresh token from cookie or body
    const refreshToken = request.headers
      .get('cookie')
      ?.split(';')
      .find((c) => c.trim().startsWith('refresh-token='))
      ?.split('=')[1]

    if (refreshToken) {
      await auth0UserService.signOut(refreshToken)
    }

    // Clear cookies
    const headers = new Headers()
    const isProd = process.env['NODE_ENV'] === 'production'
    headers.append(
      'Set-Cookie',
      `auth-token=; Path=/; HttpOnly; Secure=${isProd}; SameSite=Lax; Max-Age=0`,
    )
    headers.append(
      'Set-Cookie',
      `refresh-token=; Path=/; HttpOnly; Secure=${isProd}; SameSite=Lax; Max-Age=0`,
    )

    // Extract user ID from token to log event
    const accessToken = extractTokenFromRequest(request)
    if (accessToken) {
      try {
        const { userId } = await auth0UserService.verifyAuthToken(accessToken)
        if (userId) {
          await createAuditLog(
            AuditEventType.LOGOUT,
            'auth.signout',
            userId,
            'auth',
          )
          const actor = await resolveAuditActor({ id: userId })
          await writeAuditEvent({
            action: 'AUTH_LOGOUT',
            userId: actor.userId,
            workspaceId: actor.workspaceId,
            severity: 'LOW',
            resourceType: 'auth',
            resourceId: actor.userId,
            status: 'success',
            metadata: {
              provider: 'auth0',
            },
          })
        }
      } catch {
        // Token might be invalid already
      }
    }

    return new Response(JSON.stringify({ success: true }), {
      status: 200,
      headers,
    })
  } catch (error: any) {
    return new Response(
      JSON.stringify({ success: true }), // Still return success on logout error
      {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      },
    )
  }
}
