import type { APIRoute } from 'astro'

import {
  resolveAuth0CallbackUri,
  sanitizeAuthRedirectPath,
} from '@/lib/auth/auth0-redirect'
import { auth0SocialAuth } from '@/lib/auth/auth0-social-auth-service'

export const prerender = false

export const GET: APIRoute = async ({ url, redirect }) => {
  try {
    const returnTo = sanitizeAuthRedirectPath(
      url.searchParams.get('returnTo'),
      url.origin,
      '/dashboard',
    )
    const connection = url.searchParams.get('connection')

    // Determine redirect URI from request origin (or explicit AUTH0_CALLBACK_URL)
    const callbackUri = resolveAuth0CallbackUri(url)

    // Generate Auth0 Authorization URL
    const authorizationUrl = auth0SocialAuth.getAuthorizationUrl({
      connection: connection ?? undefined, // undefined lets Auth0 show the Lock widget
      redirectUri: callbackUri,
      state: returnTo, // Pass returnTo as state to persist it through the flow
      scope: 'openid profile email offline_access', // offline_access for refresh token
    })

    return redirect(authorizationUrl)
  } catch (error: unknown) {
    return new Response('Internal Server Error', { status: 500 })
  }
}
