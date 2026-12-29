import { readFileSync } from 'node:fs'

import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  resolvePatientRightsActor: vi.fn(),
  createExportRequest: vi.fn(),
  getExportStatus: vi.fn(),
  downloadExport: vi.fn(),
  cancelExport: vi.fn(),
  listExports: vi.fn(),
  query: vi.fn(),
  transaction: vi.fn(),
  resolveInternalUserId: vi.fn(),
  loggerError: vi.fn(),
}))

vi.mock('@/lib/auth/session', () => ({
  getSession: mocks.getSession,
}))
vi.mock('@/lib/auth/internal-identity', () => ({
  resolveInternalUserId: mocks.resolveInternalUserId,
}))
vi.mock('@/lib/db', () => ({
  query: mocks.query,
  transaction: mocks.transaction,
  isDatabaseUnavailableError: (error: unknown) =>
    (error as { code?: string } | null)?.code === 'DB_UNAVAILABLE',
}))
vi.mock(
  '@/lib/services/patient-rights/patientExportService',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@/lib/services/patient-rights/patientExportService')
      >()
    return {
      ...actual,
      resolvePatientRightsActor: mocks.resolvePatientRightsActor,
      createExportRequest: mocks.createExportRequest,
      getExportStatus: mocks.getExportStatus,
      downloadExport: mocks.downloadExport,
      cancelExport: mocks.cancelExport,
      listExports: mocks.listExports,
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

import { GET } from '../download-export'

const SUBJECT = '00000000-0000-4000-8000-0000000000b1'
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
  userId: SUBJECT,
  workspaceId: WORKSPACE,
  role: 'therapist',
}

const jsonContent = JSON.stringify(
  {
    metadata: { exportId: EXPORT_ID, counts: { sessions: 1 } },
    profile: { id: SUBJECT },
    sessions: [],
    training_session_messages: [],
    auditLogs: [],
    workspace: { id: WORKSPACE },
  },
  null,
  2,
)

const downloadResult = {
  exportId: EXPORT_ID,
  format: 'json' as const,
  contentType: 'application/json; charset=utf-8',
  fileName: `patient-export-${EXPORT_ID}.json`,
  content: jsonContent,
  fileSha256: 'a'.repeat(64),
  fileSizeBytes: jsonContent.length,
  completedAt: '2026-12-29T10:00:00.000Z',
  expiresAt: '2026-12-30T10:00:00.000Z',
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

const invoke = (query = '', headers: Record<string, string> = {}) => {
  const request = new Request(
    `http://localhost/api/patient-rights/download-export${query}`,
    { headers },
  )
  return (
    GET as unknown as (context: { request: Request }) => Promise<Response>
  )({ request })
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.getSession.mockResolvedValue(session)
  mocks.resolvePatientRightsActor.mockResolvedValue(actor)
  mocks.downloadExport.mockResolvedValue(downloadResult)
  mocks.query.mockResolvedValue({ rows: [], rowCount: 1 })
})

describe('GET /api/patient-rights/download-export', () => {
  it('retains the literal getSession(request) call for auth consolidation', () => {
    const source = readFileSync(
      new URL('../download-export.ts', import.meta.url),
      'utf8',
    )
    expect(source).toContain('getSession(request)')
    expect(source).not.toContain('sessionUtils')
  })

  it('returns 401 with private, no-store when unauthenticated and never calls the service', async () => {
    mocks.getSession.mockResolvedValue(null)

    const response = await invoke(`?exportId=${EXPORT_ID}`)

    expect(response.status).toBe(401)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    await expect(response.json()).resolves.toEqual({
      error: 'Authentication required',
      code: 'unauthenticated',
    })
    expect(mocks.downloadExport).not.toHaveBeenCalled()
    expect(mocks.query).not.toHaveBeenCalled()
  })

  it('returns 403 when the session has no internal user', async () => {
    mocks.resolvePatientRightsActor.mockResolvedValue(null)

    const response = await invoke(`?exportId=${EXPORT_ID}`)

    expect(response.status).toBe(403)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    await expect(response.json()).resolves.toEqual({
      error: 'User identity not resolved',
      code: 'forbidden',
    })
    expect(mocks.downloadExport).not.toHaveBeenCalled()
  })

  it.each([
    `?token=abc&exportId=${EXPORT_ID}`,
    `?exportId=${EXPORT_ID}&token=`,
    '?token=mock-dummy-token&exportId=complete-1',
  ])(
    'rejects query tokens with 400 and never downloads (%s)',
    async (query) => {
      const response = await invoke(query, {
        Cookie: 'auth_token=fixture-token',
      })

      expect(response.status).toBe(400)
      expect(response.headers.get('cache-control')).toBe('private, no-store')
      const body = await response.text()
      expect(body).toContain('token-in-query')
      expect(body).not.toContain('mock-dummy-token')
      expect(body).not.toContain('Jane Doe')
      expect(mocks.downloadExport).not.toHaveBeenCalled()
    },
  )

  it('returns 400 when exportId is missing', async () => {
    const response = await invoke('')

    expect(response.status).toBe(400)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    await expect(response.json()).resolves.toEqual({
      error: 'exportId is required',
      code: 'invalid-request',
    })
    expect(mocks.downloadExport).not.toHaveBeenCalled()
  })

  it('returns 403 for a wrong X-Export-Token and writes no audit row', async () => {
    mocks.downloadExport.mockRejectedValue(
      new PatientExportError(
        403,
        'invalid-export-token',
        'Invalid export download token',
      ),
    )

    const response = await invoke(`?exportId=${EXPORT_ID}`, {
      'X-Export-Token': 'wrong-token',
    })

    expect(response.status).toBe(403)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    await expect(response.json()).resolves.toEqual({
      error: 'Invalid export download token',
      code: 'invalid-export-token',
    })
    expect(mocks.downloadExport).toHaveBeenCalledWith({
      actor,
      exportId: EXPORT_ID,
      headerToken: 'wrong-token',
    })
    expect(auditInsertCalls()).toHaveLength(0)
  })

  it('downloads JSON with the required security headers and writes EXPORT_DOWNLOADED', async () => {
    const response = await invoke(`?exportId=${EXPORT_ID}`, {
      'X-Export-Token': 'correct-token',
    })

    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    expect(response.headers.get('content-type')).toBe(
      'application/json; charset=utf-8',
    )
    expect(response.headers.get('content-disposition')).toBe(
      `attachment; filename="patient-export-${EXPORT_ID}.json"`,
    )
    expect(response.headers.get('content-security-policy')).toBe(
      "default-src 'none'",
    )
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')
    expect(response.headers.get('referrer-policy')).toBe('no-referrer')
    await expect(response.text()).resolves.toBe(jsonContent)
    expect(mocks.downloadExport).toHaveBeenCalledWith({
      actor,
      exportId: EXPORT_ID,
      headerToken: 'correct-token',
    })

    const params = auditInsertParams()
    expect(params[0]).toBe(WORKSPACE)
    expect(params[1]).toBe('EXPORT_DOWNLOADED')
    expect(params[2]).toBe(SUBJECT)
    expect(params[3]).toBe('LOW')
    expect(params[4]).toBe('data_export')
    expect(params[5]).toBe(EXPORT_ID)
    expect(params[7]).toBe('success')
    expect(JSON.parse(String(params[6]))).toEqual({
      exportId: EXPORT_ID,
      format: 'json',
    })
    expect(String(params[6])).not.toContain(jsonContent)
  })

  it('downloads CSV with text/csv and attachment disposition', async () => {
    const csvContent = '# section: metadata\nkey,value\n'
    mocks.downloadExport.mockResolvedValue({
      ...downloadResult,
      format: 'csv' as const,
      contentType: 'text/csv; charset=utf-8',
      fileName: `patient-export-${EXPORT_ID}.csv`,
      content: csvContent,
    })

    const response = await invoke(`?exportId=${EXPORT_ID}`)

    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('text/csv; charset=utf-8')
    expect(response.headers.get('content-disposition')).toBe(
      `attachment; filename="patient-export-${EXPORT_ID}.csv"`,
    )
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    await expect(response.text()).resolves.toBe(csvContent)
  })

  it('allows a download with no X-Export-Token header when access control passes', async () => {
    const response = await invoke(`?exportId=${EXPORT_ID}`)

    expect(response.status).toBe(200)
    expect(mocks.downloadExport).toHaveBeenCalledWith({
      actor,
      exportId: EXPORT_ID,
      headerToken: null,
    })
  })

  it.each([
    [400, 'invalid-request'],
    [403, 'forbidden'],
    [404, 'not-found'],
    [409, 'export-not-ready'],
    [409, 'export-cancelled'],
    [410, 'export-expired'],
  ] as const)(
    'maps PatientExportError %s %s to a no-store JSON error without download headers',
    async (status, code) => {
      mocks.downloadExport.mockRejectedValue(
        new PatientExportError(status, code, 'download refused'),
      )

      const response = await invoke(`?exportId=${EXPORT_ID}`)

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

  it('maps database unavailable errors to 503 with Retry-After and no-store', async () => {
    mocks.downloadExport.mockRejectedValue({ code: 'DB_UNAVAILABLE' })

    const response = await invoke(`?exportId=${EXPORT_ID}`)

    expect(response.status).toBe(503)
    expect(response.headers.get('retry-after')).toBe('1')
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    expect(response.headers.get('content-disposition')).toBeNull()
    await expect(response.json()).resolves.toEqual({
      error: 'Export service is temporarily unavailable',
      code: 'service-unavailable',
    })
  })

  it('maps unexpected errors to a generic 500 without leaking details', async () => {
    mocks.downloadExport.mockRejectedValue(
      new Error('column download_token_hash does not exist'),
    )

    const response = await invoke(`?exportId=${EXPORT_ID}`)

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
