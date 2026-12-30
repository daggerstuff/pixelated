/* @vitest-environment node */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  getUserRoles: vi.fn(() => []),
  query: vi.fn(),
  resolveInternalUserId: vi.fn(),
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

import { GET } from '../clinical-validity'

const USER_ID = '6cf52d73-8188-487f-a1c6-4ebc014328c0'
const WORKSPACE_ID = '00000000-0000-0000-0000-000000000001'
const OTHER_WORKSPACE_ID = '00000000-0000-4000-8000-000000000002'
const LATEST_RUN_ID = '11111111-1111-4111-8111-111111111111'
const OLDER_RUN_ID = '22222222-2222-4222-8222-222222222222'

const session = {
  user: {
    id: 'auth0|fixture-therapist',
    role: 'therapist',
    roles: ['therapist'],
  },
  workspaceId: WORKSPACE_ID,
  expires: new Date(Date.now() + 60_000).toISOString(),
}

const AGGREGATE = {
  sessionCount: 2,
  scoredCount: 2,
  failedCount: 0,
  meanValidityScore: 0.52,
  classificationCounts: {
    accepted: 1,
    annotation_needed: 1,
    excluded: 0,
  },
  dimensionMeans: {
    technique: 0.25,
    alliance: 0.5,
    structure: 0.1,
    cultural: 0.05,
    ebp: 0.2,
    dsm5: 0.3,
  },
  categoryCounts: {
    technique: 1,
    alliance: 1,
    structure: 0,
    cultural: 0,
    ebp: 0,
    dsm5: 0,
    unknown: 0,
  },
}

interface RunRow {
  id: string
  workspace_id: string
  requested_by: string | null
  scope: string
  status: string
  session_count: number
  scored_count: number
  failed_count: number
  aggregate: unknown
  error_code: string | null
  error_message: string | null
  created_at: Date | string | null
  started_at: Date | string | null
  completed_at: Date | string | null
}

const latestRunRow: RunRow = {
  id: LATEST_RUN_ID,
  workspace_id: WORKSPACE_ID,
  requested_by: USER_ID,
  scope: 'workspace',
  status: 'succeeded',
  session_count: 2,
  scored_count: 2,
  failed_count: 0,
  aggregate: AGGREGATE,
  error_code: null,
  error_message: null,
  created_at: new Date('2026-12-30T10:00:00.000Z'),
  started_at: new Date('2026-12-30T10:00:01.000Z'),
  completed_at: new Date('2026-12-30T10:00:02.000Z'),
}

const olderRunRow: RunRow = {
  ...latestRunRow,
  id: OLDER_RUN_ID,
  status: 'failed',
  session_count: 0,
  scored_count: 0,
  failed_count: 0,
  aggregate: null,
  error_code: 'CLINICAL_VALIDITY_SCORER_FAILED',
  error_message: 'Scorer failed for every transcript',
  created_at: new Date('2026-12-29T10:00:00.000Z'),
  started_at: null,
  completed_at: new Date('2026-12-29T10:00:05.000Z'),
}

function mockDatabase(
  options: {
    runs?: RunRow[]
    workspaceId?: string | null
    failWorkspace?: unknown
    failRuns?: unknown
  } = {},
) {
  const runs = options.runs ?? []
  const workspaceId =
    options.workspaceId === undefined ? WORKSPACE_ID : options.workspaceId
  mocks.query.mockImplementation(async (sql: string) => {
    if (sql.includes('SELECT workspace_id FROM users')) {
      if (options.failWorkspace) throw options.failWorkspace
      return { rows: [{ workspace_id: workspaceId }], rowCount: 1 }
    }
    if (sql.includes('FROM clinical_validity_runs')) {
      if (options.failRuns) throw options.failRuns
      return { rows: runs, rowCount: runs.length }
    }
    throw new Error(`Unexpected query: ${sql}`)
  })
}

const invoke = (query = '') =>
  (GET as unknown as (context: { request: Request }) => Promise<Response>)({
    request: new Request(
      `http://localhost/api/dashboard/clinical-validity${query}`,
    ),
  })

beforeEach(() => {
  vi.clearAllMocks()
  mocks.getSession.mockResolvedValue(session)
  mocks.resolveInternalUserId.mockResolvedValue(USER_ID)
  mockDatabase()
})

describe('GET /api/dashboard/clinical-validity', () => {
  it('returns 401 with no-store when unauthenticated and never queries the database', async () => {
    mocks.getSession.mockResolvedValue(null)

    const response = await invoke()

    expect(response.status).toBe(401)
    expect(response.headers.get('cache-control')).toBe('no-store')
    await expect(response.json()).resolves.toEqual({
      error: 'Authentication required',
    })
    expect(mocks.query).not.toHaveBeenCalled()
  })

  it('returns an honest empty payload when the workspace has no runs', async () => {
    mockDatabase({ runs: [] })

    const response = await invoke()

    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('application/json')
    expect(response.headers.get('cache-control')).toBe('no-store')
    await expect(response.json()).resolves.toEqual({
      latestRun: null,
      runs: [],
    })
    expect(mocks.query).toHaveBeenCalledWith(
      expect.stringContaining('WHERE workspace_id = $1'),
      [WORKSPACE_ID, 20],
    )
  })

  it('returns the latest workspace run and recent runs in camelCase', async () => {
    mockDatabase({ runs: [latestRunRow, olderRunRow] })

    const response = await invoke()

    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      latestRun: Record<string, unknown>
      runs: Record<string, unknown>[]
    }
    expect(body.latestRun).toEqual({
      id: LATEST_RUN_ID,
      scope: 'workspace',
      status: 'succeeded',
      sessionCount: 2,
      scoredCount: 2,
      failedCount: 0,
      aggregate: AGGREGATE,
      errorCode: null,
      errorMessage: null,
      createdAt: '2026-12-30T10:00:00.000Z',
      startedAt: '2026-12-30T10:00:01.000Z',
      completedAt: '2026-12-30T10:00:02.000Z',
    })
    expect(body.runs).toHaveLength(2)
    expect(body.runs[0]).toEqual(body.latestRun)
    expect(body.runs[1]).toMatchObject({
      id: OLDER_RUN_ID,
      status: 'failed',
      aggregate: null,
      errorCode: 'CLINICAL_VALIDITY_SCORER_FAILED',
      errorMessage: 'Scorer failed for every transcript',
      startedAt: null,
    })
    for (const field of [
      'passRate',
      'scoreDistribution',
      'queueDepth',
      'weeklyTrend',
      'mockData',
      'mockMetrics',
      'metadata',
      'available',
      'data',
    ]) {
      expect(body).not.toHaveProperty(field)
    }
    expect(JSON.stringify(body)).not.toMatch(/mock/i)
  })

  it('ignores ?mock=true and query workspace overrides', async () => {
    mockDatabase({ runs: [latestRunRow] })

    const plain = await invoke()
    const withMock = await invoke(
      `?mock=true&workspaceId=${OTHER_WORKSPACE_ID}`,
    )

    expect(withMock.status).toBe(200)
    expect(await withMock.text()).toBe(await plain.text())
    expect(mocks.query).toHaveBeenCalledWith(
      expect.stringContaining('WHERE workspace_id = $1'),
      [WORKSPACE_ID, 20],
    )
    expect(mocks.query).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.arrayContaining([OTHER_WORKSPACE_ID]),
    )
  })

  it('returns 403 when the caller workspace cannot be resolved', async () => {
    mockDatabase({ workspaceId: null })

    const response = await invoke()

    expect(response.status).toBe(403)
    expect(response.headers.get('cache-control')).toBe('no-store')
    await expect(response.json()).resolves.toEqual({
      error: 'Workspace not resolved',
    })
  })

  it.each([
    ['workspace lookup', { failWorkspace: { code: 'DB_UNAVAILABLE' } }],
    ['runs query', { failRuns: { code: 'DB_UNAVAILABLE' } }],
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
      expect(body).not.toHaveProperty('latestRun')
      expect(body).not.toHaveProperty('runs')
      expect(body).not.toHaveProperty('passRate')
      expect(body).not.toHaveProperty('mockData')
    },
  )
})
