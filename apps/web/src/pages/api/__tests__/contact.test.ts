/* @vitest-environment node */
/**
 * Verifies POST /api/contact delivers through Resend's HTTP API instead of
 * silently returning a mock success, and fails closed when the key is absent.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('astro:middleware', () => ({
  defineMiddleware: (fn: unknown) => fn,
}))

import { POST } from '../contact'

const validBody = {
  name: 'Jordan Rivera',
  email: 'jordan@example.edu',
  subject: 'Pilot review for our counseling program',
  message: 'We would like to look at one difficult case with a supervisor.',
}

let requestCounter = 0

function makeRequest(
  body: unknown,
  ip = `10.0.0.${++requestCounter}`,
): Request {
  return new Request('https://pixelatedempathy.com/api/contact', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-forwarded-for': ip,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
}

describe('POST /api/contact', () => {
  beforeEach(() => {
    vi.stubEnv('RESEND_API_KEY', 're_test_key')
    vi.stubEnv('EMAIL_FROM', 'Pixelated Empathy <noreply@pixelatedempathy.com>')
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  it('delivers the message through Resend and returns success', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify({ id: 'email_123' }), { status: 200 }),
      )
    vi.stubGlobal('fetch', fetchMock)

    const response = await POST({ request: makeRequest(validBody) } as never)
    const payload = (await response.json()) as {
      success: boolean
      message: string
    }

    expect(response.status).toBe(200)
    expect(payload.success).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(1)

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('https://api.resend.com/emails')
    expect(init.method).toBe('POST')
    if (typeof init.body !== 'string') {
      throw new Error('expected a JSON string request body')
    }
    const sent = JSON.parse(init.body) as {
      to: string[]
      reply_to: string
      subject: string
    }
    expect(sent.to).toEqual(['info@pixelatedempathy.com'])
    expect(sent.reply_to).toBe('jordan@example.edu')
    expect(sent.subject).toContain(validBody.subject)
  })

  it('fails closed with 503 when RESEND_API_KEY is missing', async () => {
    vi.stubEnv('RESEND_API_KEY', '')
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const response = await POST({ request: makeRequest(validBody) } as never)
    const payload = (await response.json()) as { success: boolean }

    expect(response.status).toBe(503)
    expect(payload.success).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('returns 502 when Resend rejects the send', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ message: 'invalid from' }), {
          status: 422,
        }),
      ),
    )

    const response = await POST({ request: makeRequest(validBody) } as never)
    const payload = (await response.json()) as { success: boolean }

    expect(response.status).toBe(502)
    expect(payload.success).toBe(false)
  })

  it('rejects a missing field with 400', async () => {
    const response = await POST({
      request: makeRequest({ ...validBody, message: '' }),
    } as never)

    expect(response.status).toBe(400)
  })

  it('rejects malformed JSON with 400', async () => {
    const response = await POST({ request: makeRequest('not-json') } as never)

    expect(response.status).toBe(400)
  })

  it('rejects an overlong field with 400', async () => {
    const response = await POST({
      request: makeRequest({ ...validBody, message: 'x'.repeat(2001) }),
    } as never)

    expect(response.status).toBe(400)
  })

  it('returns 502 when the Resend request throws a network error', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockRejectedValue(new Error('connection reset')),
    )

    const response = await POST({ request: makeRequest(validBody) } as never)
    const payload = (await response.json()) as { success: boolean }

    expect(response.status).toBe(502)
    expect(payload.success).toBe(false)
  })

  it('returns 429 after repeated submissions from the same IP', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          new Response(JSON.stringify({ id: 'email_123' }), { status: 200 }),
        ),
    )
    const ip = '198.51.100.7'
    for (let i = 0; i < 5; i += 1) {
      const ok = await POST({
        request: makeRequest(validBody, ip),
      } as never)
      expect(ok.status).toBe(200)
    }

    const limited = await POST({
      request: makeRequest(validBody, ip),
    } as never)

    expect(limited.status).toBe(429)
  })
})
