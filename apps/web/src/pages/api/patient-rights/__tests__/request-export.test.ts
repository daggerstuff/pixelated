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

import {
  EXPORT_SECTIONS,
  PatientExportError,
} from '@/lib/services/patient-rights/patientExportService'

import { POST } from '../request-export'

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

const counts = {
  sessions: 1,
  training_session_messages: 2,
  coachAssignments: 0,
  coachResults: 0,
  auditLogs: 1,
  consents: 0,
}

const createResult = {
  exportId: EXPORT_ID,
  status: 'completed' as const,
  format: 'json' as const,
  contentType: 'application/json; charset=utf-8',
  fileName: `patient-export-${EXPORT_ID}.json`,
  fileSha256: 'a'.repeat(64),
  fileSizeBytes: 1234,
  createdAt: '2026-12-29T10:00:00.000Z',
  completedAt: '2026-12-29T10:00:00.000Z',
  expiresAt: '2026-12-30T10:00:00.000Z',
  downloadToken: 'one-time-download-token-value',
  counts,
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

const invoke = (body: unknown) => {
  const request = new Request(
    'http://localhost/api/patient-rights/request-export',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    },
  )
  return (
    POST as unknown as (context: { request: Request }) => Promise<Response>
  )({ request })
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.getSession.mockResolvedValue(session)
  mocks.resolvePatientRightsActor.mockResolvedValue(actor)
  mocks.createExportRequest.mockResolvedValue(createResult)
  mocks.query.mockResolvedValue({ rows: [], rowCount: 1 })
})

describe('POST /api/patient-rights/request-export', () => {
  it('returns 401 with private, no-store when unauthenticated and never calls the service', async () => {
    mocks.getSession.mockResolvedValue(null)

    const response = await invoke({ format: 'json' })

    expect(response.status).toBe(401)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    await expect(response.json()).resolves.toEqual({
      error: 'Authentication required',
      code: 'unauthenticated',
    })
    expect(mocks.resolvePatientRightsActor).not.toHaveBeenCalled()
    expect(mocks.createExportRequest).not.toHaveBeenCalled()
    expect(mocks.query).not.toHaveBeenCalled()
  })

  it('returns 403 with private, no-store when the session has no internal user', async () => {
    mocks.resolvePatientRightsActor.mockResolvedValue(null)

    const response = await invoke({ format: 'json' })

    expect(response.status).toBe(403)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    await expect(response.json()).resolves.toEqual({
      error: 'User identity not resolved',
      code: 'forbidden',
    })
    expect(mocks.createExportRequest).not.toHaveBeenCalled()
  })

  it('creates a JSON export for the caller and writes EXPORT_REQUESTED with redacted metadata', async () => {
    const response = await invoke({ format: 'json' })

    expect(response.status).toBe(201)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    expect(response.headers.get('content-type')).toContain('application/json')
    await expect(response.json()).resolves.toEqual(createResult)
    expect(mocks.createExportRequest).toHaveBeenCalledWith({
      actor,
      subjectUserId: SUBJECT,
      format: 'json',
      dataTypes: [...EXPORT_SECTIONS],
      reason: null,
      priority: null,
    })

    const params = auditInsertParams()
    expect(params[0]).toBe(WORKSPACE)
    expect(params[1]).toBe('EXPORT_REQUESTED')
    expect(params[2]).toBe(SUBJECT)
    expect(params[3]).toBe('LOW')
    expect(params[4]).toBe('data_export')
    expect(params[5]).toBe(EXPORT_ID)
    expect(params[7]).toBe('success')
    expect(JSON.parse(String(params[6]))).toEqual({
      exportId: EXPORT_ID,
      format: 'json',
      dataTypes: [...EXPORT_SECTIONS],
      counts,
    })
    expect(String(params[6])).not.toContain(createResult.downloadToken)
    expect(String(params[6])).not.toMatch(/token|content|email/i)
  })

  it('accepts an explicit subject, CSV format, dataTypes, reason, and priority', async () => {
    const csvResult = {
      ...createResult,
      format: 'csv' as const,
      contentType: 'text/csv; charset=utf-8',
      fileName: `patient-export-${EXPORT_ID}.csv`,
    }
    mocks.createExportRequest.mockResolvedValue(csvResult)

    const response = await invoke({
      format: 'csv',
      subjectUserId: SUBJECT,
      dataTypes: ['profile', 'sessions'],
      reason: 'care transfer',
      priority: 'high',
    })

    expect(response.status).toBe(201)
    await expect(response.json()).resolves.toEqual(csvResult)
    expect(mocks.createExportRequest).toHaveBeenCalledWith({
      actor,
      subjectUserId: SUBJECT,
      format: 'csv',
      dataTypes: ['profile', 'sessions'],
      reason: 'care transfer',
      priority: 'high',
    })
  })

  it('accepts the legacy patientId field as the subject identifier', async () => {
    await invoke({ patientId: SUBJECT })

    expect(mocks.createExportRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        subjectUserId: SUBJECT,
        format: 'json',
      }),
    )
  })

  it('returns 400 with private, no-store for invalid JSON', async () => {
    const response = await invoke('{')

    expect(response.status).toBe(400)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    await expect(response.json()).resolves.toMatchObject({
      code: 'invalid-request',
    })
    expect(mocks.createExportRequest).not.toHaveBeenCalled()
  })

  it('returns 400 for an unsupported format', async () => {
    const response = await invoke({ format: 'pdf' })

    expect(response.status).toBe(400)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    await expect(response.json()).resolves.toMatchObject({
      code: 'invalid-request',
    })
    expect(mocks.createExportRequest).not.toHaveBeenCalled()
  })

  it('returns 400 for a non-UUID subject identifier', async () => {
    const response = await invoke({ subjectUserId: 'not-a-uuid' })

    expect(response.status).toBe(400)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    await expect(response.json()).resolves.toMatchObject({
      code: 'invalid-request',
    })
    expect(mocks.createExportRequest).not.toHaveBeenCalled()
  })

  it.each([
    [403, 'forbidden'],
    [404, 'not-found'],
    [409, 'export-not-ready'],
    [410, 'export-expired'],
    [413, 'export-too-large'],
  ] as const)(
    'maps PatientExportError %s to a no-store JSON error',
    async (status, code) => {
      mocks.createExportRequest.mockRejectedValue(
        new PatientExportError(status, code, 'export failure'),
      )

      const response = await invoke({ format: 'json' })

      expect(response.status).toBe(status)
      expect(response.headers.get('cache-control')).toBe('private, no-store')
      await expect(response.json()).resolves.toEqual({
        error: 'export failure',
        code,
      })
      expect(auditInsertCalls()).toHaveLength(0)
    },
  )

  it('maps database unavailable errors to 503 with Retry-After and no-store', async () => {
    mocks.createExportRequest.mockRejectedValue({ code: 'DB_UNAVAILABLE' })

    const response = await invoke({ format: 'json' })

    expect(response.status).toBe(503)
    expect(response.headers.get('retry-after')).toBe('1')
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    await expect(response.json()).resolves.toEqual({
      error: 'Export service is temporarily unavailable',
      code: 'service-unavailable',
    })
  })

  it('maps unexpected errors to a generic 500 without leaking details', async () => {
    mocks.createExportRequest.mockRejectedValue(
      new Error('relation data_exports does not exist'),
    )

    const response = await invoke({ format: 'json' })

    expect(response.status).toBe(500)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    const body = await response.text()
    expect(body).not.toContain('data_exports')
    expect(JSON.parse(body)).toEqual({
      error: 'Internal server error',
      code: 'internal-error',
    })
    expect(mocks.loggerError).toHaveBeenCalled()
  })
})
