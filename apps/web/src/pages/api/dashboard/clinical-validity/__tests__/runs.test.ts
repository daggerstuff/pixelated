/* @vitest-environment node */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  getUserRoles: vi.fn(() => []),
  query: vi.fn(),
  resolveInternalUserId: vi.fn(),
  writeAuditEvent: vi.fn(),
}))

vi.mock('@/lib/auth/session', () => ({
  getSession: mocks.getSession,
  getUserRoles: mocks.getUserRoles,
}))
vi.mock('@/lib/auth/internal-identity', () => ({
  resolveInternalUserId: mocks.resolveInternalUserId,
}))
vi.mock('@/lib/db', () => ({
  query: mocks.query,
  isDatabaseUnavailableError: (error: unknown) =>
    (error as { code?: string } | null)?.code === 'DB_UNAVAILABLE',
}))
vi.mock('@/lib/audit/postgres', () => ({
  writeAuditEvent: mocks.writeAuditEvent,
}))

import { POST } from '../runs'

const USER_ID = '6cf52d73-8188-487f-a1c6-4ebc014328c0'
const WORKSPACE_ID = '00000000-0000-0000-0000-000000000001'
const RUN_ID = '33333333-3333-4333-8333-333333333333'

const session = {
  user: {
    id: 'auth0|fixture-therapist',
    role: 'therapist',
    roles: ['therapist'],
  },
  workspaceId: WORKSPACE_ID,
  expires: new Date(Date.now() + 60_000).toISOString(),
}

const insertedRunRow = {
  id: RUN_ID,
  workspace_id: WORKSPACE_ID,
  requested_by: USER_ID,
  scope: 'workspace',
  status: 'queued',
  session_count: 0,
  scored_count: 0,
  failed_count: 0,
  aggregate: null,
  error_code: null,
  error_message: null,
  created_at: new Date('2026-12-30T10:00:00.000Z'),
  started_at: null,
  completed_at: null,
}

function mockDatabase(
  options: {
    workspaceId?: string | null
    failWorkspace?: unknown
    insertError?: unknown
    runRow?: typeof insertedRunRow | null
  } = {},
) {
  const workspaceId =
    options.workspaceId === undefined ? WORKSPACE_ID : options.workspaceId
  mocks.query.mockImplementation(async (sql: string) => {
    if (sql.includes('SELECT workspace_id FROM users')) {
      if (options.failWorkspace) throw options.failWorkspace
      return { rows: [{ workspace_id: workspaceId }], rowCount: 1 }
    }
    if (sql.includes('INSERT INTO clinical_validity_runs')) {
      if (options.insertError) throw options.insertError
      const row = options.runRow === undefined ? insertedRunRow : options.runRow
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 }
    }
    throw new Error(`Unexpected query: ${sql}`)
  })
}

const invoke = (query = '') =>
  (POST as unknown as (context: { request: Request }) => Promise<Response>)({
    request: new Request(
      `http://localhost/api/dashboard/clinical-validity/runs${query}`,
      { method: 'POST' },
    ),
  })

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('CLINICAL_VALIDITY_RUNNER', 'local')
  mocks.getSession.mockResolvedValue(session)
  mocks.resolveInternalUserId.mockResolvedValue(USER_ID)
  mockDatabase()
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('POST /api/dashboard/clinical-validity/runs', () => {
  it('returns 401 with no-store when unauthenticated and never touches the database', async () => {
    mocks.getSession.mockResolvedValue(null)

    const response = await invoke()

    expect(response.status).toBe(401)
    expect(response.headers.get('cache-control')).toBe('no-store')
    await expect(response.json()).resolves.toEqual({
      error: 'Authentication required',
    })
    expect(mocks.query).not.toHaveBeenCalled()
    expect(mocks.writeAuditEvent).not.toHaveBeenCalled()
  })

  it.each(['', 'disabled', 'off'])(
    'returns 503 CLINICAL_VALIDITY_RUNNER_NOT_CONFIGURED when runner is %j',
    async (runner) => {
      vi.stubEnv('CLINICAL_VALIDITY_RUNNER', runner)

      const response = await invoke()

      expect(response.status).toBe(503)
      expect(response.headers.get('cache-control')).toBe('no-store')
      expect(response.headers.get('retry-after')).toBe('1')
      await expect(response.json()).resolves.toEqual({
        error: 'Clinical validity runner is not configured',
        code: 'CLINICAL_VALIDITY_RUNNER_NOT_CONFIGURED',
      })
      expect(mocks.query).not.toHaveBeenCalled()
      expect(mocks.writeAuditEvent).not.toHaveBeenCalled()
    },
  )

  it('enqueues a queued run with 202 and writes an allowlisted audit event', async () => {
    const response = await invoke('?mock=true')

    expect(response.status).toBe(202)
    expect(response.headers.get('content-type')).toBe('application/json')
    expect(response.headers.get('cache-control')).toBe('no-store')
    const body = (await response.json()) as {
      runId: string
      status: string
      run: Record<string, unknown>
    }
    expect(body.runId).toBe(RUN_ID)
    expect(body.status).toBe('queued')
    expect(body.run).toEqual({
      id: RUN_ID,
      scope: 'workspace',
      status: 'queued',
      sessionCount: 0,
      scoredCount: 0,
      failedCount: 0,
      aggregate: null,
      errorCode: null,
      errorMessage: null,
      createdAt: '2026-12-30T10:00:00.000Z',
      startedAt: null,
      completedAt: null,
    })
    expect(body).not.toHaveProperty('passRate')
    expect(body).not.toHaveProperty('mockData')
    expect(JSON.stringify(body)).not.toMatch(/mock/i)

    expect(mocks.query).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO clinical_validity_runs'),
      [WORKSPACE_ID, USER_ID],
    )
    expect(mocks.writeAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'CLINICAL_VALIDITY_RUN_REQUESTED',
        userId: USER_ID,
        workspaceId: WORKSPACE_ID,
        severity: 'LOW',
        resourceType: 'clinical_validity_run',
        resourceId: RUN_ID,
        status: 'success',
        metadata: { runId: RUN_ID, scope: 'workspace' },
      }),
    )
  })

  it('returns 409 when the workspace already has an active run', async () => {
    mockDatabase({
      insertError: Object.assign(
        new Error(
          'duplicate key value violates unique constraint "ux_clinical_validity_runs_active_workspace"',
        ),
        {
          code: '23505',
          constraint: 'ux_clinical_validity_runs_active_workspace',
        },
      ),
    })

    const response = await invoke()

    expect(response.status).toBe(409)
    expect(response.headers.get('cache-control')).toBe('no-store')
    await expect(response.json()).resolves.toEqual({
      error: 'A clinical validity run is already active',
      code: 'CLINICAL_VALIDITY_RUN_ACTIVE',
    })
    expect(mocks.writeAuditEvent).not.toHaveBeenCalled()
  })

  it('returns 403 when the caller workspace cannot be resolved', async () => {
    mockDatabase({ workspaceId: null })

    const response = await invoke()

    expect(response.status).toBe(403)
    await expect(response.json()).resolves.toEqual({
      error: 'Workspace not resolved',
    })
    expect(mocks.writeAuditEvent).not.toHaveBeenCalled()
  })

  it.each([
    ['workspace lookup', { failWorkspace: { code: 'DB_UNAVAILABLE' } }],
    ['run insert', { insertError: { code: 'DB_UNAVAILABLE' } }],
  ])(
    'returns 503 with Retry-After on database outage during %s',
    async (_label, failure) => {
      mockDatabase(failure)

      const response = await invoke()

      expect(response.status).toBe(503)
      expect(response.headers.get('cache-control')).toBe('no-store')
      expect(response.headers.get('retry-after')).toBe('1')
      const body = (await response.json()) as Record<string, unknown>
      expect(body['error']).toBeTypeOf('string')
      expect(body).not.toHaveProperty('run')
      expect(body).not.toHaveProperty('runId')
      expect(body).not.toHaveProperty('passRate')
    },
  )
})
