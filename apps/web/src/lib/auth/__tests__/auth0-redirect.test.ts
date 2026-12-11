// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest'

import {
  resolveAuth0CallbackUri,
  sanitizeAuthRedirectPath,
} from '../auth0-redirect'

describe('auth0-redirect', () => {
  const originalCallbackUrl = process.env['AUTH0_CALLBACK_URL']

  afterEach(() => {
    if (originalCallbackUrl === undefined) {
      delete process.env['AUTH0_CALLBACK_URL']
    } else {
      process.env['AUTH0_CALLBACK_URL'] = originalCallbackUrl
    }
  })

  it('resolves callback URI from request origin when AUTH0_CALLBACK_URL is unset', () => {
    delete process.env['AUTH0_CALLBACK_URL']
    expect(
      resolveAuth0CallbackUri(new URL('http://localhost:5173/api/auth/login')),
    ).toBe('http://localhost:5173/api/auth/auth0-callback')
    expect(
      resolveAuth0CallbackUri(
        new URL('https://preview-123.pixelatedempathy.com/api/auth/login'),
      ),
    ).toBe('https://preview-123.pixelatedempathy.com/api/auth/auth0-callback')
  })

  it('prefers explicit AUTH0_CALLBACK_URL when configured', () => {
    process.env['AUTH0_CALLBACK_URL'] =
      'https://pixelatedempathy.com/api/auth/auth0-callback'
    expect(
      resolveAuth0CallbackUri(new URL('http://localhost:5173/api/auth/login')),
    ).toBe('https://pixelatedempathy.com/api/auth/auth0-callback')
  })

  it('allows relative paths and strips open-redirect attempts', () => {
    const origin = 'https://pixelatedempathy.com'

    expect(sanitizeAuthRedirectPath('/training?tab=1#top', origin)).toBe(
      '/training?tab=1#top',
    )
    expect(
      sanitizeAuthRedirectPath(encodeURIComponent('/admin/users'), origin),
    ).toBe('/admin/users')
    expect(sanitizeAuthRedirectPath('//evil.com/phish', origin)).toBe(
      '/dashboard',
    )
    expect(sanitizeAuthRedirectPath('https://evil.com/phish', origin)).toBe(
      '/dashboard',
    )
    expect(sanitizeAuthRedirectPath(null, origin)).toBe('/dashboard')
  })
})
