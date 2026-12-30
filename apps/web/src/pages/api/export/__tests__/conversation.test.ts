import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  resolveConversationExportActor: vi.fn(),
  createConversationExport: vi.fn(),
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
      createConversationExport: mocks.createConversationExport,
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

import { POST } from '../conversation'

const OWNER_ID = '00000000-0000-4000-8000-0000000000a1'
const WORKSPACE = '00000000-0000-0000-0000-000000000001'
const SESSION_ID = '00000000-0000-4000-8000-000000000001'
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

const createResult = {
  exportId: EXPORT_ID,
  downloadUrl: `/api/export/download/${EXPORT_ID}`,
  expiresAt: '2026-12-31T12:00:00.000Z',
  downloadToken: 'one-time-download-token-value',
  counts: {
    messages: 3,
    traineeMessages: 2,
    clientMessages: 1,
  },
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

function invoke(body: unknown, rawBody?: string) {
  const request = new Request('http://localhost/api/export/conversation', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: rawBody ?? JSON.stringify(body),
  })
  return (
    POST as unknown as (context: { request: Request }) => Promise<Response>
  )({ request })
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.getSession.mockResolvedValue(session)
  mocks.resolveConversationExportActor.mockResolvedValue(actor)
  mocks.createConversationExport.mockResolvedValue(createResult)
  mocks.query.mockResolvedValue({ rows: [], rowCount: 1 })
})

describe('POST /api/export/conversation', () => {
  it('returns 401 with private, no-store when unauthenticated and never calls the service', async () => {
    mocks.getSession.mockResolvedValue(null)

    const response = await invoke({ sessionId: SESSION_ID })

    expect(response.status).toBe(401)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    await expect(response.json()).resolves.toEqual({
      error: 'Authentication required',
      code: 'unauthenticated',
    })
    expect(mocks.createConversationExport).not.toHaveBeenCalled()
    expect(auditInsertCalls()).toHaveLength(0)
  })

  it('returns 403 when the session has no internal user', async () => {
    mocks.resolveConversationExportActor.mockResolvedValue(null)

    const response = await invoke({ sessionId: SESSION_ID })

    expect(response.status).toBe(403)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    await expect(response.json()).resolves.toEqual({
      error: 'User identity not resolved',
      code: 'forbidden',
    })
    expect(mocks.createConversationExport).not.toHaveBeenCalled()
  })

  it('returns 400 for invalid JSON and for an empty body', async () => {
    const invalid = await invoke(undefined, '{not-json')
    expect(invalid.status).toBe(400)
    expect(invalid.headers.get('cache-control')).toBe('private, no-store')
    await expect(invalid.json()).resolves.toMatchObject({
      code: 'invalid-request',
    })

    const empty = await invoke(undefined, '')
    expect(empty.status).toBe(400)
    expect(mocks.createConversationExport).not.toHaveBeenCalled()
  })

  it.each([
    {},
    { sessionId: 'not-a-uuid' },
    { sessionId: SESSION_ID, format: 'csv' },
  ])('returns 400 for an invalid body (%j)', async (body) => {
    const response = await invoke(body)

    expect(response.status).toBe(400)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    await expect(response.json()).resolves.toMatchObject({
      code: 'invalid-request',
    })
    expect(mocks.createConversationExport).not.toHaveBeenCalled()
    expect(auditInsertCalls()).toHaveLength(0)
  })

  it('creates the export, returns 201 with download info, and writes EXPORT_REQUESTED', async () => {
    const response = await invoke({ sessionId: SESSION_ID })

    expect(response.status).toBe(201)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    expect(response.headers.get('x-export-token')).toBe(
      createResult.downloadToken,
    )
    await expect(response.json()).resolves.toEqual(createResult)
    expect(mocks.createConversationExport).toHaveBeenCalledWith({
      actor,
      sessionId: SESSION_ID,
    })

    const params = auditInsertParams()
    expect(params[0]).toBe(WORKSPACE)
    expect(params[1]).toBe('EXPORT_REQUESTED')
    expect(params[2]).toBe(OWNER_ID)
    expect(params[3]).toBe('LOW')
    expect(params[4]).toBe('data_export')
    expect(params[5]).toBe(EXPORT_ID)
    expect(params[7]).toBe('success')

    const metadata = JSON.parse(String(params[6])) as Record<string, unknown>
    expect(metadata).toEqual({
      exportId: EXPORT_ID,
      format: 'json',
      dataTypes: ['session_messages'],
      counts: createResult.counts,
    })
    expect(String(params[6])).not.toContain('I feel nervous about the meeting.')
    expect(String(params[6])).not.toContain(createResult.downloadToken)
  })

  it.each([
    [404, 'not-found'],
    [403, 'forbidden'],
    [413, 'export-too-large'],
  ] as const)(
    'maps PatientExportError %s %s to a no-store JSON refusal without audit',
    async (status, code) => {
      mocks.createConversationExport.mockRejectedValue(
        new PatientExportError(status, code, 'export refused'),
      )

      const response = await invoke({ sessionId: SESSION_ID })

      expect(response.status).toBe(status)
      expect(response.headers.get('cache-control')).toBe('private, no-store')
      await expect(response.json()).resolves.toEqual({
        error: 'export refused',
        code,
      })
      expect(auditInsertCalls()).toHaveLength(0)
    },
  )

  it('maps database unavailable errors to 503 with Retry-After and no-store', async () => {
    mocks.createConversationExport.mockRejectedValue({ code: 'DB_UNAVAILABLE' })

    const response = await invoke({ sessionId: SESSION_ID })

    expect(response.status).toBe(503)
    expect(response.headers.get('retry-after')).toBe('1')
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    await expect(response.json()).resolves.toEqual({
      error: 'Export service is temporarily unavailable',
      code: 'service-unavailable',
    })
    expect(auditInsertCalls()).toHaveLength(0)
  })

  it('maps unexpected errors to a generic 500 without leaking details', async () => {
    mocks.createConversationExport.mockRejectedValue(
      new Error('relation data_exports does not exist'),
    )

    const response = await invoke({ sessionId: SESSION_ID })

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
