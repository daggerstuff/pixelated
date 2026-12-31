import { readFileSync } from 'node:fs'

import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  resolveConversationExportActor: vi.fn(),
  downloadConversationExport: vi.fn(),
  query: vi.fn(),
  loggerError: vi.fn(),
}))

vi.mock('@/lib/auth/session', () => ({
  getSession: mocks.getSession,
}))
vi.mock('@/lib/db', () => ({
  query: mocks.query,
  transaction: vi.fn(),
  isDatabaseUnavailableError: (error: unknown) =>
    (error as { code?: string } | null)?.code === 'DB_UNAVAILABLE',
}))
vi.mock(
  '@/lib/services/export/conversationExportService',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@/lib/services/export/conversationExportService')
      >()
    return {
      ...actual,
      resolveConversationExportActor: mocks.resolveConversationExportActor,
      downloadConversationExport: mocks.downloadConversationExport,
    }
  },
)
vi.mock('@/lib/logging/build-safe-logger', () => ({
  createBuildSafeLogger: () => ({
    error: mocks.loggerError,
    info: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
  }),
}))

import { PatientExportError } from '@/lib/services/patient-rights/patientExportService'

import { GET } from '../download/[id]'

const OWNER_ID = '00000000-0000-4000-8000-0000000000a1'
const WORKSPACE = '00000000-0000-0000-0000-000000000001'
const EXPORT_ID = '00000000-0000-4000-8000-0000000000e1'

const session = {
  user: {
    id: 'auth0|fixture-trainee',
    role: 'therapist',
    roles: ['therapist'],
  },
  workspaceId: WORKSPACE,
  expires: new Date(Date.now() + 60_000).toISOString(),
}

const actor = {
  userId: OWNER_ID,
  workspaceId: WORKSPACE,
  role: 'therapist',
}

const transcript = JSON.stringify(
  {
    metadata: { exportId: EXPORT_ID, format: 'json' },
    messages: [
      {
        id: 'm1',
        authorRole: 'trainee',
        content: 'I feel nervous about the meeting.',
      },
    ],
  },
  null,
  2,
)

const downloadResult = {
  exportId: EXPORT_ID,
  format: 'json' as const,
  contentType: 'application/json; charset=utf-8',
  fileName: `conversation-export-${EXPORT_ID}.json`,
  content: transcript,
  fileSha256: 'a'.repeat(64),
  fileSizeBytes: transcript.length,
  completedAt: '2026-12-30T12:00:00.000Z',
  expiresAt: '2026-12-31T12:00:00.000Z',
}

type QueryCall = [string, unknown[]?]

function auditInsertCalls(): QueryCall[] {
  const calls = mocks.query.mock.calls as unknown as QueryCall[]
  return calls.filter(
    ([sql]) =>
      typeof sql === 'string' && sql.includes('INSERT INTO audit_logs'),
  )
}

function auditInsertParams(): unknown[] {
  const calls = auditInsertCalls()
  expect(calls).toHaveLength(1)
  return calls[0]?.[1] ?? []
}

function invoke(
  query = '',
  headers: Record<string, string> = {},
  params: Record<string, string | undefined> = { id: EXPORT_ID },
) {
  const request = new Request(
    `http://localhost/api/export/download/${params['id'] ?? ''}${query}`,
    { headers },
  )
  return (
    GET as unknown as (context: {
      request: Request
      params: Record<string, string | undefined>
    }) => Promise<Response>
  )({ request, params })
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.getSession.mockResolvedValue(session)
  mocks.resolveConversationExportActor.mockResolvedValue(actor)
  mocks.downloadConversationExport.mockResolvedValue(downloadResult)
  mocks.query.mockResolvedValue({ rows: [], rowCount: 1 })
})

describe('GET /api/export/download/[id]', () => {
  it('retains the literal getSession(request) call', () => {
    const source = readFileSync(
      new URL('../download/[id].ts', import.meta.url),
      'utf8',
    )
    expect(source).toContain('getSession(request)')
  })

  it.each([`?token=${'a'.repeat(32)}`, '?token=', '?token=mock-dummy-token'])(
    'rejects a query token with 400 before auth and never downloads (%s)',
    async (query) => {
      const response = await invoke(query, {
        Cookie: 'auth_token=fixture-token',
      })

      expect(response.status).toBe(400)
      expect(response.headers.get('cache-control')).toBe('private, no-store')
      await expect(response.json()).resolves.toMatchObject({
        code: 'token-in-query',
      })
      expect(mocks.downloadConversationExport).not.toHaveBeenCalled()
      expect(mocks.getSession).not.toHaveBeenCalled()
      expect(auditInsertCalls()).toHaveLength(0)
    },
  )

  it('returns 401 with private, no-store when unauthenticated', async () => {
    mocks.getSession.mockResolvedValue(null)

    const response = await invoke('', { 'X-Export-Token': 'token' })

    expect(response.status).toBe(401)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    await expect(response.json()).resolves.toEqual({
      error: 'Authentication required',
      code: 'unauthenticated',
    })
    expect(mocks.downloadConversationExport).not.toHaveBeenCalled()
  })

  it('returns 403 when the session has no internal user', async () => {
    mocks.resolveConversationExportActor.mockResolvedValue(null)

    const response = await invoke()

    expect(response.status).toBe(403)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    await expect(response.json()).resolves.toEqual({
      error: 'User identity not resolved',
      code: 'forbidden',
    })
    expect(mocks.downloadConversationExport).not.toHaveBeenCalled()
  })

  it('returns 400 when the id param is missing', async () => {
    const response = await invoke('', {}, {})

    expect(response.status).toBe(400)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    await expect(response.json()).resolves.toEqual({
      error: 'exportId is required',
      code: 'invalid-request',
    })
    expect(mocks.downloadConversationExport).not.toHaveBeenCalled()
  })

  it('forwards an omitted token header as null once identity resolves', async () => {
    const response = await invoke()

    expect(response.status).toBe(200)
    expect(mocks.downloadConversationExport).toHaveBeenCalledWith({
      actor,
      exportId: EXPORT_ID,
      headerToken: null,
      hasQueryToken: false,
    })
  })

  it.each([
    [404, 'not-found'],
    [403, 'invalid-export-token'],
    [410, 'export-expired'],
    [409, 'export-not-ready'],
    [409, 'export-cancelled'],
    [400, 'invalid-request'],
  ] as const)(
    'maps PatientExportError %s %s to a no-store refusal without download headers',
    async (status, code) => {
      mocks.downloadConversationExport.mockRejectedValue(
        new PatientExportError(status, code, 'download refused'),
      )

      const response = await invoke('', { 'X-Export-Token': 'token' })

      expect(response.status).toBe(status)
      expect(response.headers.get('cache-control')).toBe('private, no-store')
      expect(response.headers.get('content-disposition')).toBeNull()
      expect(response.headers.get('content-security-policy')).toBeNull()
      await expect(response.json()).resolves.toEqual({
        error: 'download refused',
        code,
      })
      expect(auditInsertCalls()).toHaveLength(0)
    },
  )

  it('serves the persisted artifact with hardening headers and writes EXPORT_DOWNLOADED', async () => {
    const response = await invoke('', { 'X-Export-Token': 'correct-token' })

    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    expect(response.headers.get('content-type')).toBe(
      'application/json; charset=utf-8',
    )
    expect(response.headers.get('content-disposition')).toBe(
      `attachment; filename="conversation-export-${EXPORT_ID}.json"`,
    )
    expect(response.headers.get('content-security-policy')).toBe(
      "default-src 'none'",
    )
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')
    expect(response.headers.get('referrer-policy')).toBe('no-referrer')
    await expect(response.text()).resolves.toBe(transcript)
    expect(mocks.downloadConversationExport).toHaveBeenCalledWith({
      actor,
      exportId: EXPORT_ID,
      headerToken: 'correct-token',
      hasQueryToken: false,
    })

    const params = auditInsertParams()
    expect(params[0]).toBe(WORKSPACE)
    expect(params[1]).toBe('EXPORT_DOWNLOADED')
    expect(params[2]).toBe(OWNER_ID)
    expect(params[3]).toBe('LOW')
    expect(params[4]).toBe('data_export')
    expect(params[5]).toBe(EXPORT_ID)
    expect(params[7]).toBe('success')
    expect(JSON.parse(String(params[6]))).toEqual({
      exportId: EXPORT_ID,
      format: 'json',
    })
    expect(String(params[6])).not.toContain(transcript)
  })

  it('maps database unavailable errors to 503 with Retry-After and no-store', async () => {
    mocks.downloadConversationExport.mockRejectedValue({
      code: 'DB_UNAVAILABLE',
    })

    const response = await invoke('', { 'X-Export-Token': 'token' })

    expect(response.status).toBe(503)
    expect(response.headers.get('retry-after')).toBe('1')
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    expect(response.headers.get('content-disposition')).toBeNull()
    await expect(response.json()).resolves.toEqual({
      error: 'Export service is temporarily unavailable',
      code: 'service-unavailable',
    })
    expect(auditInsertCalls()).toHaveLength(0)
  })

  it('maps unexpected errors to a generic 500 without leaking details', async () => {
    mocks.downloadConversationExport.mockRejectedValue(
      new Error('column download_token_hash does not exist'),
    )

    const response = await invoke('', { 'X-Export-Token': 'token' })

    expect(response.status).toBe(500)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    const body = await response.text()
    expect(body).not.toContain('download_token_hash')
    expect(JSON.parse(body)).toEqual({
      error: 'Internal server error',
      code: 'internal-error',
    })
    expect(mocks.loggerError).toHaveBeenCalled()
  })
})
