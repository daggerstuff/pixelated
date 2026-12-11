// @vitest-environment node
import { readFileSync } from 'node:fs'

import { afterEach, describe, expect, it, vi } from 'vitest'

const { validateSessionTokenMock } = vi.hoisted(() => ({
  validateSessionTokenMock: vi.fn(),
}))

vi.mock('../session', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../session')>()
  return {
    ...actual,
    validateSessionToken: validateSessionTokenMock,
    getSession: async (request: Request) => {
      const cookieHeader = request.headers.get('cookie') ?? ''
      const match = cookieHeader.match(
        /(?:^|;\s*)(?:auth-token|auth_token)=([^;]+)/,
      )
      if (!match?.[1]) return null
      const res = await validateSessionTokenMock(decodeURIComponent(match[1]))
      return res.status === 'valid' ? res.session : null
    },
  }
})

import { hasAdminRole, isAuthenticated } from '../authUtils'
import { getUser } from '../sessionUtils'

describe('Phase 3 auth consolidation', () => {
  afterEach(() => {
    vi.clearAllMocks()
  })

  it('legacy authUtils.isAuthenticated accepts canonical auth-token cookies', async () => {
    validateSessionTokenMock.mockResolvedValue({
      status: 'valid',
      session: {
        user: { id: 'usr-1', role: 'admin' },
      },
    })

    const fakeCookies = {
      get: (name: string) =>
        name === 'auth-token' ? { value: 'valid-jwt' } : undefined,
    } as unknown as Parameters<typeof isAuthenticated>[0]

    await expect(isAuthenticated(fakeCookies)).resolves.toBe(true)
    expect(validateSessionTokenMock).toHaveBeenCalledWith('valid-jwt')
  })

  it('legacy authUtils.hasAdminRole checks role, roles[], and appMetadata.roles', async () => {
    await expect(hasAdminRole({ role: 'admin' })).resolves.toBe(true)
    await expect(hasAdminRole({ roles: ['admin'] })).resolves.toBe(true)
    await expect(
      hasAdminRole({ appMetadata: { roles: ['Admin'] } }),
    ).resolves.toBe(true)
    await expect(hasAdminRole({ role: 'patient' })).resolves.toBe(false)
    await expect(hasAdminRole(null)).resolves.toBe(false)
  })

  it('legacy sessionUtils.getUser resolves cookie-backed sessions', async () => {
    validateSessionTokenMock.mockResolvedValue({
      status: 'valid',
      session: {
        user: {
          id: 'usr-42',
          email: 'clinician@pixelatedempathy.com',
          role: 'therapist',
          roles: ['therapist'],
        },
      },
    })

    const request = new Request('https://pixelatedempathy.com/api/export', {
      headers: { cookie: 'auth-token=cookie-jwt' },
    })

    const user = await getUser(request)
    expect(user).toEqual({
      id: 'usr-42',
      email: 'clinician@pixelatedempathy.com',
      role: 'therapist',
      roles: ['therapist'],
    })
  })

  it('uses resolvePageSession instead of hardcoded user-123 or legacy authUtils on consolidated pages', () => {
    const adminLayout = readFileSync(
      new URL('../../../layouts/AdminLayout.astro', import.meta.url),
      'utf8',
    )
    expect(adminLayout).toContain('resolvePageSession')
    expect(adminLayout).not.toContain('authUtils')
    expect(adminLayout).not.toContain('sessionUtils')

    const comparativeProgress = readFileSync(
      new URL(
        '../../../pages/analytics/comparative-progress.astro',
        import.meta.url,
      ),
      'utf8',
    )
    expect(comparativeProgress).toContain('resolvePageSession')
    expect(comparativeProgress).toContain('providerUnavailableResponse')
    expect(comparativeProgress).not.toContain("'user-123'")

    for (const pagePath of [
      '../../../pages/register.astro',
      '../../../pages/reset-password.astro',
      '../../../pages/reset-password-confirm.astro',
      '../../../pages/training/annotation.astro',
      '../../../pages/analytics/index.astro',
      '../../../pages/analytics/conversions.astro',
      '../../../pages/dashboard/emotions/dimensional-analysis.astro',
      '../../../pages/client/[clientId]/temporal-analysis.astro',
      '../../../pages/profile/index.astro',
      '../../../pages/admin/research-query.astro',
      '../../../pages/dashboard/index.astro',
    ]) {
      const source = readFileSync(new URL(pagePath, import.meta.url), 'utf8')
      expect(source).toContain('resolvePageSession')
      expect(source).toContain('providerUnavailableResponse')
      expect(source).not.toMatch(/\bisAuthenticated\s*\(/)
      expect(source).not.toContain('requirePageAuth')
    }

    for (const adminPagePath of [
      '../../../pages/admin/security-settings.astro',
      '../../../pages/admin/consent/index.astro',
      '../../../pages/admin/state-consent-rules/index.astro',
      '../../../pages/admin/state-consent-rules/[ruleId].astro',
    ]) {
      const source = readFileSync(
        new URL(adminPagePath, import.meta.url),
        'utf8',
      )
      expect(source).toContain('AdminLayout')
      expect(source).not.toContain('requirePageAuth')
    }

    const downloadExportRoute = readFileSync(
      new URL(
        '../../../pages/api/patient-rights/download-export.ts',
        import.meta.url,
      ),
      'utf8',
    )
    expect(downloadExportRoute).toContain('getSession(request)')
    expect(downloadExportRoute).not.toContain('sessionUtils')

    const engagementRoute = readFileSync(
      new URL('../../../pages/api/analytics/engagement.ts', import.meta.url),
      'utf8',
    )
    expect(engagementRoute).toContain('getSession(request)')
    expect(engagementRoute).not.toContain('requirePageAuth')

    const auth0ProfileComponent = readFileSync(
      new URL('../../../components/auth/Auth0UserProfile.tsx', import.meta.url),
      'utf8',
    )
    expect(auth0ProfileComponent).toContain('authClient.useSession')
    expect(auth0ProfileComponent).not.toContain('@auth0/auth0-react')
    expect(auth0ProfileComponent).not.toContain('PixelatedAuthProvider')

    const loginPage = readFileSync(
      new URL('../../../pages/login.astro', import.meta.url),
      'utf8',
    )
    expect(loginPage).toContain('sanitizeAuthRedirectPath')
    expect(loginPage).toContain('resolvePageSession')

    const authCallbackPage = readFileSync(
      new URL('../../../pages/auth-callback.astro', import.meta.url),
      'utf8',
    )
    expect(authCallbackPage).toContain('encodeURIComponent(token)')
    expect(authCallbackPage).toContain('encodeURIComponent(email)')

    const signupRoute = readFileSync(
      new URL('../../../pages/api/auth/signup.ts', import.meta.url),
      'utf8',
    )
    expect(signupRoute).toContain('resolveCsrfStore(locals)')

    const profileRoute = readFileSync(
      new URL('../../../pages/api/auth/profile.ts', import.meta.url),
      'utf8',
    )
    expect(profileRoute).toContain('getSession(request)')
    expect(profileRoute).toContain('resolveCsrfStore(locals)')
  })

  it('auth-client deduplicates concurrent getSession calls and sanitizes social returnTo', async () => {
    const { authClient } = await import('../../auth-client')
    authClient.clearSessionCache()

    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input) => {
        const url =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url
        if (url === '/api/auth/auth0-profile') {
          return new Response(
            JSON.stringify({
              user: {
                id: 'usr-100',
                email: 'ada@example.com',
                role: 'therapist',
                fullName: 'Ada Lovelace',
              },
            }),
            { status: 200 },
          )
        }
        return new Response(JSON.stringify({ success: true }), { status: 200 })
      })

    const originalWindow = (globalThis as Record<string, unknown>)['window']
    ;(globalThis as Record<string, unknown>)['window'] = {
      location: {
        origin: 'https://pixelatedempathy.com',
        pathname: '/login',
        href: '/login',
      },
    }

    try {
      const [first, second] = await Promise.all([
        authClient.getSession(),
        authClient.getSession(),
      ])
      expect(first.data?.user.fullName).toBe('Ada Lovelace')
      expect(second.data?.user.id).toBe('usr-100')
      expect(fetchMock).toHaveBeenCalledTimes(1)

      await authClient.signIn.social({
        provider: 'google',
        callbackURL: '//evil.com/phish',
      })
      expect(
        (
          (globalThis as Record<string, unknown>)['window'] as {
            location: { href: string }
          }
        ).location.href,
      ).toBe('/api/auth/login?connection=google-oauth2&returnTo=%2Fdashboard')
    } finally {
      authClient.clearSessionCache()
      if (originalWindow === undefined) {
        delete (globalThis as Record<string, unknown>)['window']
      } else {
        ;(globalThis as Record<string, unknown>)['window'] = originalWindow
      }
      fetchMock.mockRestore()
    }
  })

  it('auth0-activity-tracking-service imports safely without management credentials', async () => {
    const prevDomain = process.env['AUTH0_DOMAIN']
    const prevId = process.env['AUTH0_MANAGEMENT_CLIENT_ID']
    const prevSecret = process.env['AUTH0_MANAGEMENT_CLIENT_SECRET']
    delete process.env['AUTH0_DOMAIN']
    delete process.env['AUTH0_MANAGEMENT_CLIENT_ID']
    delete process.env['AUTH0_MANAGEMENT_CLIENT_SECRET']
    try {
      await expect(
        import('../../monitoring/auth0-activity-tracking-service'),
      ).resolves.toBeDefined()
    } finally {
      if (prevDomain !== undefined) process.env['AUTH0_DOMAIN'] = prevDomain
      if (prevId !== undefined)
        process.env['AUTH0_MANAGEMENT_CLIENT_ID'] = prevId
      if (prevSecret !== undefined)
        process.env['AUTH0_MANAGEMENT_CLIENT_SECRET'] = prevSecret
    }
  })

  it('auth-client signOut posts to /api/auth/signout and forgetPassword posts to /api/auth/forgot-password', async () => {
    const { authClient } = await import('../../auth-client')
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input) => {
        const url =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url
        if (url === '/api/auth/csrf') {
          return new Response(JSON.stringify({ csrfToken: 'csrf-123' }), {
            status: 200,
          })
        }
        return new Response(JSON.stringify({ success: true }), { status: 200 })
      })

    const originalWindow = (globalThis as Record<string, unknown>)['window']
    ;(globalThis as Record<string, unknown>)['window'] = {
      location: { href: '/dashboard' },
    }
    try {
      const res = await authClient.forgetPassword({
        email: 'user@example.com',
      })
      expect(res.success).toBe(true)
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/auth/forgot-password',
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({ 'X-CSRF-Token': 'csrf-123' }),
        }),
      )

      await authClient.signOut()
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/auth/signout',
        expect.objectContaining({
          method: 'POST',
          credentials: 'same-origin',
        }),
      )
      expect(
        (
          (globalThis as Record<string, unknown>)['window'] as {
            location: { href: string }
          }
        ).location.href,
      ).toBe('/')
    } finally {
      if (originalWindow === undefined) {
        delete (globalThis as Record<string, unknown>)['window']
      } else {
        ;(globalThis as Record<string, unknown>)['window'] = originalWindow
      }
      fetchMock.mockRestore()
    }
  })
})
