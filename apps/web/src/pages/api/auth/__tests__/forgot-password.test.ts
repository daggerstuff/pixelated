/* @vitest-environment node */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { POST } from '../forgot-password'

const CSRF_TOKEN = 'c'.repeat(64)

vi.mock('../../../../lib/auth/auth0-jwt-service', () => ({
  validateToken: vi.fn(),
}))

vi.mock('../../../../lib/redis', () => ({
  getFromCache: vi.fn(async () => null),
  setInCache: vi.fn(async () => true),
}))

interface FakeKv {
  get(key: string): Promise<string | null>
  put(key: string, value: string): Promise<void>
}

function createFakeKv(expiresAt: number): FakeKv {
  const values = new Map<string, string>([
    [`csrf:${CSRF_TOKEN}`, JSON.stringify({ token: CSRF_TOKEN, expiresAt })],
  ])
  return {
    async get(key: string) {
      return values.get(key) ?? null
    },
    async put(key: string, value: string) {
      values.set(key, value)
    },
  }
}

function callForgotPassword(
  body: Record<string, unknown>,
  options: { csrfToken?: string } = {},
) {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'Origin': 'https://pixelatedempathy.com',
  }
  if (options.csrfToken !== undefined) {
    headers['X-CSRF-Token'] = options.csrfToken
  }
  const request = new Request(
    'https://pixelatedempathy.com/api/auth/forgot-password',
    {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    },
  )

  return POST({
    request,
    locals: {
      runtime: {
        env: {
          CSRF_TOKENS: createFakeKv(Date.now() + 3_600_000),
        },
      },
    },
  })
}

describe('POST /api/auth/forgot-password', () => {
  const originalEnv = { ...process.env }

  beforeEach(() => {
    process.env['AUTH0_DOMAIN'] = 'tenant.auth0.com'
    process.env['AUTH0_CLIENT_ID'] = 'client-id'
  })

  afterEach(() => {
    process.env = { ...originalEnv }
    vi.restoreAllMocks()
  })

  it('rejects requests without a valid CSRF token', async () => {
    const res = await callForgotPassword({ email: 'user@example.com' })
    expect(res.status).toBe(403)
  })

  it('validates email format', async () => {
    const res = await callForgotPassword(
      { email: 'not-an-email' },
      { csrfToken: CSRF_TOKEN },
    )
    expect(res.status).toBe(400)
  })

  it('calls Auth0 /dbconnections/change_password and returns success', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('ok', { status: 200 }))

    const res = await callForgotPassword(
      { email: 'user@example.com' },
      { csrfToken: CSRF_TOKEN },
    )
    expect(res.status).toBe(200)
    const json = (await res.json()) as { success: boolean }
    expect(json.success).toBe(true)
    expect(fetchSpy).toHaveBeenCalledWith(
      'https://tenant.auth0.com/dbconnections/change_password',
      expect.objectContaining({ method: 'POST' }),
    )
  })

  it('returns 503 when Auth0 is unconfigured', async () => {
    delete process.env['AUTH0_DOMAIN']
    delete process.env['AUTH0_CLIENT_ID']

    const res = await callForgotPassword(
      { email: 'user@example.com' },
      { csrfToken: CSRF_TOKEN },
    )
    expect(res.status).toBe(503)
  })
})
