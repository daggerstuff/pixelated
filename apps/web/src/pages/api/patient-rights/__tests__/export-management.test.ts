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

import { POST as cancelExportRoute } from '../cancel-export'
import { GET as getExportStatusRoute } from '../get-export-status'
import { GET as listExportsRoute } from '../list-exports'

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

const statusResult = {
  exportId: EXPORT_ID,
  status: 'completed' as const,
  format: 'json' as const,
  dataTypes: ['profile'],
  reason: null,
  priority: 'normal',
  subjectUserId: SUBJECT,
  requestedBy: SUBJECT,
  workspaceId: WORKSPACE,
  createdAt: '2026-12-29T10:00:00.000Z',
  updatedAt: '2026-12-29T10:00:00.000Z',
  completedAt: '2026-12-29T10:00:00.000Z',
  expiresAt: '2026-12-30T10:00:00.000Z',
  fileName: `patient-export-${EXPORT_ID}.json`,
  fileSizeBytes: 1234,
  fileSha256: 'a'.repeat(64),
  errorCode: null,
}

const cancelResult = {
  exportId: EXPORT_ID,
  status: 'cancelled' as const,
  updatedAt: '2026-12-29T10:05:00.000Z',
  reason: 'no longer needed',
}

const listResult = {
  exports: [
    {
      exportId: EXPORT_ID,
      subjectUserId: SUBJECT,
      requestedBy: SUBJECT,
      workspaceId: WORKSPACE,
      status: 'completed' as const,
      format: 'json' as const,
      dataTypes: ['profile'],
      reason: null,
      priority: 'normal',
      createdAt: '2026-12-29T10:00:00.000Z',
      updatedAt: '2026-12-29T10:00:00.000Z',
      completedAt: '2026-12-29T10:00:00.000Z',
      expiresAt: '2026-12-30T10:00:00.000Z',
      fileName: `patient-export-${EXPORT_ID}.json`,
      fileSizeBytes: 1234,
      fileSha256: 'a'.repeat(64),
      errorCode: null,
    },
  ],
  total: 1,
}

const invokeStatus = (query = '') => {
  const request = new Request(
    `http://localhost/api/patient-rights/get-export-status${query}`,
  )
  return (
    getExportStatusRoute as unknown as (context: {
      request: Request
    }) => Promise<Response>
  )({ request })
}

const invokeCancel = (body: unknown) => {
  const request = new Request(
    'http://localhost/api/patient-rights/cancel-export',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    },
  )
  return (
    cancelExportRoute as unknown as (context: {
      request: Request
    }) => Promise<Response>
  )({ request })
}

const invokeList = (query = '') => {
  const request = new Request(
    `http://localhost/api/patient-rights/list-exports${query}`,
  )
  return (
    listExportsRoute as unknown as (context: {
      request: Request
    }) => Promise<Response>
  )({ request })
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.getSession.mockResolvedValue(session)
  mocks.resolvePatientRightsActor.mockResolvedValue(actor)
  mocks.getExportStatus.mockResolvedValue(statusResult)
  mocks.cancelExport.mockResolvedValue(cancelResult)
  mocks.listExports.mockResolvedValue(listResult)
  mocks.query.mockResolvedValue({ rows: [], rowCount: 1 })
})

describe('GET /api/patient-rights/get-export-status', () => {
  it('returns 401 with private, no-store when unauthenticated', async () => {
    mocks.getSession.mockResolvedValue(null)

    const response = await invokeStatus(`?exportId=${EXPORT_ID}`)

    expect(response.status).toBe(401)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    await expect(response.json()).resolves.toEqual({
      error: 'Authentication required',
      code: 'unauthenticated',
    })
    expect(mocks.getExportStatus).not.toHaveBeenCalled()
  })

  it('returns 403 when the session has no internal user', async () => {
    mocks.resolvePatientRightsActor.mockResolvedValue(null)

    const response = await invokeStatus(`?exportId=${EXPORT_ID}`)

    expect(response.status).toBe(403)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    expect(mocks.getExportStatus).not.toHaveBeenCalled()
  })

  it('returns 400 when exportId is missing', async () => {
    const response = await invokeStatus('')

    expect(response.status).toBe(400)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    await expect(response.json()).resolves.toEqual({
      error: 'exportId is required',
      code: 'invalid-request',
    })
    expect(mocks.getExportStatus).not.toHaveBeenCalled()
  })

  it('returns the export status for the caller', async () => {
    const response = await invokeStatus(`?exportId=${EXPORT_ID}`)

    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    expect(response.headers.get('content-type')).toContain('application/json')
    await expect(response.json()).resolves.toEqual(statusResult)
    expect(mocks.getExportStatus).toHaveBeenCalledWith({
      actor,
      exportId: EXPORT_ID,
    })
  })

  it('reports an expired export status', async () => {
    mocks.getExportStatus.mockResolvedValue({
      ...statusResult,
      status: 'expired' as const,
    })

    const response = await invokeStatus(`?exportId=${EXPORT_ID}`)

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({
      exportId: EXPORT_ID,
      status: 'expired',
    })
  })

  it.each([
    [400, 'invalid-request'],
    [403, 'forbidden'],
    [404, 'not-found'],
  ] as const)(
    'maps PatientExportError %s to a no-store JSON error',
    async (status, code) => {
      mocks.getExportStatus.mockRejectedValue(
        new PatientExportError(status, code, 'status refused'),
      )

      const response = await invokeStatus(`?exportId=${EXPORT_ID}`)

      expect(response.status).toBe(status)
      expect(response.headers.get('cache-control')).toBe('private, no-store')
      await expect(response.json()).resolves.toEqual({
        error: 'status refused',
        code,
      })
    },
  )
})

describe('POST /api/patient-rights/cancel-export', () => {
  it('returns 401 with private, no-store when unauthenticated', async () => {
    mocks.getSession.mockResolvedValue(null)

    const response = await invokeCancel({ exportId: EXPORT_ID })

    expect(response.status).toBe(401)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    await expect(response.json()).resolves.toEqual({
      error: 'Authentication required',
      code: 'unauthenticated',
    })
    expect(mocks.cancelExport).not.toHaveBeenCalled()
  })

  it('returns 403 when the session has no internal user', async () => {
    mocks.resolvePatientRightsActor.mockResolvedValue(null)

    const response = await invokeCancel({ exportId: EXPORT_ID })

    expect(response.status).toBe(403)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    expect(mocks.cancelExport).not.toHaveBeenCalled()
  })

  it('returns 400 for invalid JSON', async () => {
    const response = await invokeCancel('{')

    expect(response.status).toBe(400)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    await expect(response.json()).resolves.toMatchObject({
      code: 'invalid-request',
    })
    expect(mocks.cancelExport).not.toHaveBeenCalled()
  })

  it('returns 400 when exportId is missing', async () => {
    const response = await invokeCancel({})

    expect(response.status).toBe(400)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    expect(mocks.cancelExport).not.toHaveBeenCalled()
  })

  it('cancels an export and returns the cancelled status', async () => {
    const response = await invokeCancel({
      exportId: EXPORT_ID,
      reason: 'no longer needed',
    })

    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    await expect(response.json()).resolves.toEqual(cancelResult)
    expect(mocks.cancelExport).toHaveBeenCalledWith({
      actor,
      exportId: EXPORT_ID,
      reason: 'no longer needed',
    })
  })

  it.each([
    [403, 'forbidden'],
    [404, 'not-found'],
    [409, 'export-not-cancellable'],
    [410, 'export-expired'],
  ] as const)(
    'maps PatientExportError %s to a no-store JSON error',
    async (status, code) => {
      mocks.cancelExport.mockRejectedValue(
        new PatientExportError(status, code, 'cancel refused'),
      )

      const response = await invokeCancel({ exportId: EXPORT_ID })

      expect(response.status).toBe(status)
      expect(response.headers.get('cache-control')).toBe('private, no-store')
      await expect(response.json()).resolves.toEqual({
        error: 'cancel refused',
        code,
      })
    },
  )
})

describe('GET /api/patient-rights/list-exports', () => {
  it('returns 401 with private, no-store when unauthenticated', async () => {
    mocks.getSession.mockResolvedValue(null)

    const response = await invokeList()

    expect(response.status).toBe(401)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    await expect(response.json()).resolves.toEqual({
      error: 'Authentication required',
      code: 'unauthenticated',
    })
    expect(mocks.listExports).not.toHaveBeenCalled()
  })

  it('returns 403 when the session has no internal user', async () => {
    mocks.resolvePatientRightsActor.mockResolvedValue(null)

    const response = await invokeList()

    expect(response.status).toBe(403)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    expect(mocks.listExports).not.toHaveBeenCalled()
  })

  it("returns the caller's exports with default bounds", async () => {
    const response = await invokeList()

    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    await expect(response.json()).resolves.toEqual(listResult)
    expect(mocks.listExports).toHaveBeenCalledWith({
      actor,
      limit: undefined,
      offset: undefined,
    })
  })

  it('passes valid limit and offset to the service', async () => {
    const response = await invokeList('?limit=25&offset=50')

    expect(response.status).toBe(200)
    expect(mocks.listExports).toHaveBeenCalledWith({
      actor,
      limit: 25,
      offset: 50,
    })
  })

  it.each([
    '?limit=0',
    '?limit=501',
    '?limit=abc',
    '?limit=-1',
    '?offset=-1',
    '?offset=10001',
    '?offset=1.5',
  ])('rejects an invalid pagination value with 400 (%s)', async (query) => {
    const response = await invokeList(query)

    expect(response.status).toBe(400)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    await expect(response.json()).resolves.toMatchObject({
      code: 'invalid-request',
    })
    expect(mocks.listExports).not.toHaveBeenCalled()
  })

  it('maps database unavailable errors to 503 with Retry-After and no-store', async () => {
    mocks.listExports.mockRejectedValue({ code: 'DB_UNAVAILABLE' })

    const response = await invokeList()

    expect(response.status).toBe(503)
    expect(response.headers.get('retry-after')).toBe('1')
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    await expect(response.json()).resolves.toEqual({
      error: 'Export service is temporarily unavailable',
      code: 'service-unavailable',
    })
  })
})
