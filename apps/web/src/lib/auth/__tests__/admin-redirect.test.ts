import { describe, it, expect, vi } from 'vitest'

vi.mock('astro:middleware', () => ({
  sequence:
    (...handlers: any[]) =>
    async (context: any, next: any) => {
      let index = 0
      const dispatch: any = async () => {
        if (index >= handlers.length) return next()
        const handler = handlers[index++]
        return handler(context, dispatch)
      }
      return dispatch()
    },
  defineMiddleware: (fn: any) => fn,
}))

import { onRequest } from '../../../middleware'

function authenticatedLocals(role: string) {
  return {
    user: {
      id: 'user-1',
      email: 'user@example.com',
      emailVerified: true,
      role,
    },
    session: {
      id: 'sess-user-1',
      userId: 'user-1',
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    },
  }
}

function adminContext(pathname: string, locals: Record<string, unknown> = {}) {
  const url = `http://localhost:5173${pathname}`
  const request = new Request(url)
  return {
    request,
    url: new URL(url),
    locals,
    redirect: (path: string, status = 302) =>
      new Response(null, { status, headers: { Location: path } }),
  }
}

function asResponse(response: Response | void): Response {
  if (!(response instanceof Response)) {
    throw new Error('Expected middleware to return a Response')
  }
  return response
}

describe('Admin middleware redirect', () => {
  it('redirects unauthenticated /admin/dashboard requests to /login', async () => {
    const context: any = adminContext('/admin/dashboard')

    let nextCalled = false
    const next = async () => {
      nextCalled = true
      return new Response('ok', { status: 200 })
    }

    const response = asResponse(await onRequest(context, next))
    expect(nextCalled).toBe(false)
    expect(response.status).toBe(302)
    expect(response.headers.get('location')).toBe(
      '/login?redirect=%2Fadmin%2Fdashboard',
    )
  })

  it.each(['/admin', '/admin/dashboard'])(
    'returns 403 for an authenticated non-admin on %s without redirecting to /login',
    async (pathname) => {
      const context: any = adminContext(
        pathname,
        authenticatedLocals('therapist'),
      )

      let nextCalled = false
      const next = async () => {
        nextCalled = true
        return new Response('ok', { status: 200 })
      }

      const response = asResponse(await onRequest(context, next))
      expect(nextCalled).toBe(false)
      expect(response.status).toBe(403)
      expect(response.headers.get('location')).toBeNull()
      expect(await response.text()).toContain(
        'Forbidden: admin access required',
      )
    },
  )

  it.each(['/admin', '/admin/dashboard'])(
    'allows an authenticated admin on %s through to the page',
    async (pathname) => {
      const context: any = adminContext(pathname, authenticatedLocals('admin'))

      let nextCalled = false
      const next = async () => {
        nextCalled = true
        return new Response('ok', { status: 200 })
      }

      const response = asResponse(await onRequest(context, next))
      expect(nextCalled).toBe(true)
      expect(response.status).toBe(200)
    },
  )

  it('does not treat non-admin prefixes like /administrator as admin routes', async () => {
    const context: any = adminContext('/administrator')

    let nextCalled = false
    const next = async () => {
      nextCalled = true
      return new Response('ok', { status: 200 })
    }

    const response = asResponse(await onRequest(context, next))
    expect(nextCalled).toBe(true)
    expect(response.status).toBe(200)
  })

  it('handles immutable headers on Response.redirect safely in securityHeaders', async () => {
    const request = new Request('http://localhost:5173/some-redirect')
    const context: any = {
      request,
      url: new URL('http://localhost:5173/some-redirect'),
      locals: {},
    }

    const next = async () =>
      Response.redirect('https://pixelatedempathy.com/login', 302)
    const response = asResponse(await onRequest(context, next))
    expect(response.status).toBe(302)
    expect(response.headers.get('location')).toBe(
      'https://pixelatedempathy.com/login',
    )
    expect(response.headers.get('X-Frame-Options')).toBe('DENY')
  })
})
