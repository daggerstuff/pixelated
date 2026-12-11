export const prerender = false
import { z } from 'zod'

import { readAuth0Secret } from '../../../lib/auth/auth0-config'
import {
  csrfProtection,
  rateLimitMiddleware,
} from '../../../lib/auth/middleware'
import { isValidEmail, sanitizeInput } from '../../../lib/auth/utils'
import { createBuildSafeLogger } from '../../../lib/logging/build-safe-logger'
import { resolveCsrfStore } from '../../../lib/security/csrf-store'
import { validateRequestBody } from '../../../lib/validation/validateRequestBody'

const logger = createBuildSafeLogger('forgot-password-api')

const forgotPasswordSchema = z.object({
  email: z.string().min(1, 'Email is required'),
})

/**
 * Password Reset Request endpoint using Auth0 Database Connections
 * POST /api/auth/forgot-password
 */
export const POST = async ({
  request,
  locals,
}: {
  request: Request
  locals?: unknown
}) => {
  try {
    const csrfStore = await resolveCsrfStore(locals)
    const csrfResult = await csrfProtection(request, { csrfStore })
    if (!csrfResult.success) {
      return csrfResult.response!
    }

    const rateLimitResult = await rateLimitMiddleware(
      request,
      'forgot_password',
      5,
      60,
    )
    if (!rateLimitResult.success) {
      return rateLimitResult.response!
    }

    const [body, validationError] = await validateRequestBody(
      request,
      forgotPasswordSchema,
    )
    if (validationError || !body) {
      const firstError = validationError
        ? (Object.values(validationError.details)[0] ?? 'Email is required')
        : 'Email is required'
      return new Response(JSON.stringify({ error: firstError }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      })
    }

    const email = sanitizeInput(body.email)
    if (!isValidEmail(email)) {
      return new Response(JSON.stringify({ error: 'Invalid email format' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      })
    }

    const domain = readAuth0Secret('AUTH0_DOMAIN', 'AUTH0_DOMAIN_FILE')
    const clientId = readAuth0Secret('AUTH0_CLIENT_ID', 'AUTH0_CLIENT_ID_FILE')

    if (!domain || !clientId) {
      logger.error('Auth0 is not configured for password reset requests')
      return new Response(
        JSON.stringify({ error: 'Password reset service is not configured' }),
        {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        },
      )
    }

    const connection =
      process.env['AUTH0_DB_CONNECTION'] ?? 'Username-Password-Authentication'

    const response = await fetch(
      `https://${domain}/dbconnections/change_password`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_id: clientId,
          email,
          connection,
        }),
        signal: AbortSignal.timeout(5000),
      },
    )

    if (!response.ok) {
      const detail = await response.text().catch(() => response.statusText)
      logger.error('Auth0 change_password request failed', {
        status: response.status,
        detail,
      })
      return new Response(
        JSON.stringify({ error: 'Failed to initiate password reset' }),
        {
          status: 502,
          headers: { 'Content-Type': 'application/json' },
        },
      )
    }

    return new Response(
      JSON.stringify({
        success: true,
        message:
          'If an account exists for that email, a password reset link has been sent.',
      }),
      {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      },
    )
  } catch (error: unknown) {
    logger.error('Password reset request error:', error)
    return new Response(
      JSON.stringify({ error: 'Failed to process password reset request' }),
      {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      },
    )
  }
}
