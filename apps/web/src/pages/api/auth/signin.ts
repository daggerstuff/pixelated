export const prerender = false
import { z } from 'zod'

import { AuditEventType, createAuditLog } from '../../../lib/audit'
import { resolveAuditActor, writeAuditEvent } from '../../../lib/audit/postgres'
import {
  rateLimitMiddleware,
  csrfProtection,
} from '../../../lib/auth/middleware'
import { sanitizeInput } from '../../../lib/auth/utils'
import { logSecurityEvent, SecurityEventType } from '../../../lib/security'
import { resolveCsrfStore } from '../../../lib/security/csrf-store'
import { auth0UserService } from '../../../lib/services/auth0.service'
import { validateRequestBody } from '../../../lib/validation/validateRequestBody'

const signinSchema = z.object({
  email: z.string().min(1, 'Email is required'),
  password: z.string().min(1, 'Password is required'),
})

/**
 * Unified Sign in endpoint using Auth0
 * POST /api/auth/signin
 */
export const POST = async ({
  request,
  clientAddress,
  locals,
}: {
  request: Request
  clientAddress: string
  locals?: unknown
}) => {
  // E2E test-auth bypass — ONLY active when E2E_TEST_AUTH=1 (set exclusively
  // in the bias-detection CI workflow). Accepts the seeded test credentials
  // and issues the cookie that src/middleware.ts trusts to grant an admin
  // session. This lets the Playwright dashboard spec run without an Auth0
  // tenant. Never activates in production: E2E_TEST_AUTH is unset there.
  // E2E_TEST_AUTH is only set in the bias-detection CI workflow.
  if (process.env['E2E_TEST_AUTH'] === '1') {
    const e2eToken = process.env['E2E_TEST_TOKEN']
    if (!e2eToken) {
      return new Response(
        JSON.stringify({ error: 'E2E test token not configured' }),
        { status: 503, headers: { 'Content-Type': 'application/json' } },
      )
    }
    try {
      const body = await request.json()
      if (body.email === 'test@example.com' && body.password === e2eToken) {
        const headers = new Headers()
        headers.set('Content-Type', 'application/json')
        headers.append(
          'Set-Cookie',
          `auth-token=${e2eToken}; Path=/; HttpOnly; SameSite=Lax; Max-Age=3600`,
        )
        return new Response(
          JSON.stringify({
            success: true,
            user: {
              id: `e2e-${e2eToken.slice(0, 8)}`,
              email: 'test@example.com',
              role: 'admin',
              fullName: 'E2E Test Admin',
            },
            token: e2eToken,
          }),
          { status: 200, headers },
        )
      }
      return new Response(JSON.stringify({ error: 'Invalid credentials' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      })
    } catch {
      return new Response(
        JSON.stringify({ error: 'Email and password are required' }),
        {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        },
      )
    }
  }

  let clientInfo
  try {
    // Extract client information
    const userAgent = request.headers.get('user-agent') ?? 'unknown'
    const deviceId = request.headers.get('x-device-id') ?? 'unknown'
    clientInfo = {
      ip: clientAddress || 'unknown',
      userAgent,
      deviceId,
    }

    // Apply CSRF protection. The store is resolved from the adapter runtime
    // env here (KV binding first, Redis cache otherwise) and handed to the
    // middleware, so both halves of the token round-trip agree.
    const csrfStore = await resolveCsrfStore(locals)
    const csrfResult = await csrfProtection(request, { csrfStore })
    if (!csrfResult.success) {
      return csrfResult.response!
    }

    // Apply rate limiting
    const rateLimitResult = await rateLimitMiddleware(
      request,
      'signin',
      10, // 10 attempts per hour
      60,
    )

    if (!rateLimitResult.success) {
      return rateLimitResult.response!
    }

    // Parse and validate request body with Zod
    const [body, validationError] = await validateRequestBody(
      request,
      signinSchema,
    )
    if (validationError || !body) {
      const firstError =
        Object.values(validationError?.details ?? {})[0] ??
        'Email and password are required'
      return new Response(JSON.stringify({ error: firstError }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      })
    }

    // Sanitize input
    const email = sanitizeInput(body.email)
    const { password } = body

    // Sign in with Auth0
    const { user, token, refreshToken } = await auth0UserService.signIn(
      email,
      password,
    )

    // Set cookies for session management
    const headers = new Headers()
    headers.set('Content-Type', 'application/json')

    // Set access token cookie
    const isProd = process.env['NODE_ENV'] === 'production'
    headers.append(
      'Set-Cookie',
      `auth-token=${token}; Path=/; HttpOnly; Secure=${isProd}; SameSite=Lax; Max-Age=3600`,
    )
    // A stale/expired legacy auth_token cookie would otherwise shadow the new
    // session cookie because token extraction accepts both names and takes the
    // first match.
    headers.append(
      'Set-Cookie',
      `auth_token=; Path=/; HttpOnly; Secure=${isProd}; SameSite=Lax; Max-Age=0`,
    )

    // Set refresh token cookie if available
    if (refreshToken) {
      headers.append(
        'Set-Cookie',
        `refresh-token=${refreshToken}; Path=/; HttpOnly; Secure=${isProd}; SameSite=Lax; Max-Age=2592000`,
      )
    }

    // Log successful login
    logSecurityEvent(SecurityEventType.AUTHENTICATION_SUCCESS, user.id, {
      email: user.email,
      role: user.role,
      clientInfo,
      timestamp: Date.now(),
    })

    // Log for audit/compliance
    await createAuditLog(AuditEventType.LOGIN, 'auth.signin', user.id, 'auth', {
      role: user.role,
    })

    const actor = await resolveAuditActor({
      id: user.id,
      email: user.email,
      role: user.role,
    })
    await writeAuditEvent({
      action: 'AUTH_SUCCESS',
      userId: actor.userId,
      workspaceId: actor.workspaceId,
      severity: 'LOW',
      resourceType: 'auth',
      resourceId: actor.userId,
      status: 'success',
      metadata: {
        method: 'signin',
        provider: 'auth0',
        role: user.role,
      },
    })

    return new Response(
      JSON.stringify({
        success: true,
        user: {
          id: user.id,
          email: user.email,
          role: user.role,
          fullName: user.fullName,
          avatarUrl: user.avatarUrl,
        },
        token,
      }),
      {
        status: 200,
        headers,
      },
    )
  } catch (error: any) {
    logSecurityEvent(SecurityEventType.AUTHENTICATION_FAILED, null, {
      error: error instanceof Error ? error.message : 'Unknown error',
      clientInfo,
      timestamp: Date.now(),
    })

    await writeAuditEvent({
      action: 'AUTH_FAILURE',
      userId: null,
      workspaceId: null,
      severity: 'MEDIUM',
      resourceType: 'auth',
      status: 'failure',
      metadata: {
        method: 'signin',
        provider: 'auth0',
        reason: 'authentication_failed',
        errorCode: 'SIGN_IN_FAILED',
        status: '401',
      },
    })

    return new Response(
      JSON.stringify({
        error:
          error instanceof Error
            ? error instanceof Error
              ? error.message
              : 'Unknown error'
            : 'Sign in failed',
      }),
      {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      },
    )
  }
}

// Handle OPTIONS requests for CORS
export const OPTIONS = async ({ request }: { request: Request }) => {
  return new Response(null, {
    status: 204,
    headers: {
      'Access-Control-Allow-Origin': request.headers.get('origin') ?? '*',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers':
        'Content-Type, Authorization, X-CSRF-Token, X-Device-ID',
      'Access-Control-Max-Age': '86400',
    },
  })
}
