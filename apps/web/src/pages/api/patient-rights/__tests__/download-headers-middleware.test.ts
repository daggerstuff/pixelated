import { describe, expect, it } from 'vitest'

import { securityHeaders } from '@/lib/middleware/securityHeaders'

import { exportDownloadResponse } from '../_shared'

const downloadResult = {
  exportId: '00000000-0000-4000-8000-0000000000e1',
  format: 'json' as const,
  contentType: 'application/json; charset=utf-8',
  fileName: 'patient-export-00000000-0000-4000-8000-0000000000e1.json',
  content: '{"metadata":{}}',
  fileSha256: null,
  fileSizeBytes: null,
  completedAt: null,
  expiresAt: null,
}

async function runMiddleware(response: Response): Promise<Response> {
  const context = {
    locals: {},
    request: new Request('http://localhost/api/patient-rights/download-export'),
  } as unknown as Parameters<typeof securityHeaders>[0]
  const next = () => Promise.resolve(response)
  const result = await securityHeaders(context, next)
  if (!(result instanceof Response)) {
    throw new Error('securityHeaders did not return a response')
  }
  return result
}

describe('patient-rights download security headers through middleware', () => {
  it('preserves the strict download CSP and referrer policy', async () => {
    const result = await runMiddleware(exportDownloadResponse(downloadResult))

    expect(result.headers.get('Content-Security-Policy')).toBe(
      "default-src 'none'",
    )
    expect(result.headers.get('Referrer-Policy')).toBe('no-referrer')
    expect(result.headers.get('Cache-Control')).toBe('private, no-store')
    expect(result.headers.get('X-Content-Type-Options')).toBe('nosniff')
    expect(result.headers.get('Content-Disposition')).toMatch(
      /^attachment; filename="patient-export-/,
    )
  })

  it('still applies the site CSP when a route does not set one', async () => {
    const result = await runMiddleware(
      new Response('{}', {
        headers: { 'Content-Type': 'application/json' },
      }),
    )

    expect(result.headers.get('Content-Security-Policy')).toContain(
      "default-src 'self'",
    )
    expect(result.headers.get('Referrer-Policy')).toBe(
      'strict-origin-when-cross-origin',
    )
  })
})
