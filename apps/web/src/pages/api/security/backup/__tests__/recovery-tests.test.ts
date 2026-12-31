/* @vitest-environment node */
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  getUserRoles: vi.fn(
    (session: { user?: { role?: string; roles?: string[] } } | null) => {
      if (!session?.user) return []
      return session.user.roles && session.user.roles.length > 0
        ? session.user.roles
        : [session.user.role ?? 'guest']
    },
  ),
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

import { GET, POST } from '../recovery-tests'

const USER_ID = '6cf52d73-8188-487f-a1c6-4ebc014328c0'
const WORKSPACE_ID = '00000000-0000-0000-0000-000000000001'
const RUN_ID = '55555555-5555-4555-8555-555555555555'
const BACKUP_RUN_ID = '44444444-4444-4444-8444-444444444444'
const ENCRYPTION_KEY = 'a'.repeat(64)
const SCRATCH_DB = 'pilot_truth_recovery_test'

const sessionFor = (role: string, roles: string[] = [role]) => ({
  user: { id: `auth0|fixture-${role}`, role, roles },
  workspaceId: WORKSPACE_ID,
  expires: new Date(Date.now() + 60_000).toISOString(),
})

const adminSession = sessionFor('admin')
const therapistSession = sessionFor('therapist')
const traineeSession = sessionFor('trainee')
const facultySession = sessionFor('faculty')

interface RecoveryTestRunRow {
  id: string
  workspace_id: string
  requested_by: string | null
  kind: string
  backup_run_id: string | null
  status: string
  checks: unknown
  error_code: string | null
  error_message: string | null
  created_at: Date | string | null
  started_at: Date | string | null
  completed_at: Date | string | null
  updated_at: Date | string | null
}

const passedRow: RecoveryTestRunRow = {
  id: RUN_ID,
  workspace_id: WORKSPACE_ID,
  requested_by: USER_ID,
  kind: 'database',
  backup_run_id: BACKUP_RUN_ID,
  status: 'passed',
  checks: {
    checksumMatch: true,
    restore: { succeeded: true },
    schemaMigrations: { source: 38, restored: 38, match: true },
    tableCount: { source: 40, restored: 40, match: true },
    scratchDatabaseDropped: true,
  },
  error_code: null,
  error_message: null,
  created_at: new Date('2026-12-30T10:00:00.000Z'),
  started_at: new Date('2026-12-30T10:00:01.000Z'),
  completed_at: new Date('2026-12-30T10:00:05.000Z'),
  updated_at: new Date('2026-12-30T10:00:05.000Z'),
}

const queuedRow: RecoveryTestRunRow = {
  id: RUN_ID,
  workspace_id: WORKSPACE_ID,
  requested_by: USER_ID,
  kind: 'database',
  backup_run_id: null,
  status: 'queued',
  checks: null,
  error_code: null,
  error_message: null,
  created_at: new Date('2026-12-30T10:00:00.000Z'),
  started_at: null,
  completed_at: null,
  updated_at: new Date('2026-12-30T10:00:00.000Z'),
}

function mockDatabase(
  options: {
    workspaceId?: string | null
    canCreate?: boolean
    failWorkspace?: unknown
    failList?: unknown
    failInsert?: unknown
    failCapability?: unknown
    runs?: RecoveryTestRunRow[]
    insertedRow?: RecoveryTestRunRow | null
    backupRow?: {
      id: string
      status: string
      storage_key: string | null
      sha256: string | null
    } | null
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
    if (sql.includes('SELECT (rolcreatedb OR rolsuper)')) {
      if (options.failCapability) throw options.failCapability
      return {
        rows: [{ can_create: options.canCreate === true }],
        rowCount: 1,
      }
    }
    if (
      sql.includes('SELECT id, status, storage_key, sha256 FROM backup_runs')
    ) {
      const row = options.backupRow === undefined ? null : options.backupRow
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 }
    }
    if (sql.includes('INSERT INTO recovery_test_runs')) {
      if (options.failInsert) throw options.failInsert
      const row =
        options.insertedRow === undefined ? queuedRow : options.insertedRow
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 }
    }
    if (sql.includes('FROM recovery_test_runs')) {
      if (options.failList) throw options.failList
      return { rows: runs, rowCount: runs.length }
    }
    throw new Error(`Unexpected query: ${sql}`)
  })
}

const invokeGet = () =>
  (GET as unknown as (context: { request: Request }) => Promise<Response>)({
    request: new Request('http://localhost/api/security/backup/recovery-tests'),
  })

const invokePost = (body?: unknown, rawBody?: string) =>
  (POST as unknown as (context: { request: Request }) => Promise<Response>)({
    request: new Request(
      'http://localhost/api/security/backup/recovery-tests',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body:
          rawBody ?? (body === undefined ? undefined : JSON.stringify(body)),
      },
    ),
  })

function clearRecoveryEnv(): void {
  vi.stubEnv('RECOVERY_TEST_DB_NAME', '')
  vi.stubEnv('BACKUP_ENCRYPTION_KEY', '')
  vi.stubEnv('BACKUP_ENCRYPTION_KEY_ID', '')
  vi.stubEnv('BACKUP_STORAGE_PROVIDER', '')
  vi.stubEnv('BACKUP_LOCAL_DIR', '')
  vi.stubEnv('AUTH0_RECOVERY_DOMAIN', '')
  vi.stubEnv('AUTH0_RECOVERY_CLIENT_ID', '')
  vi.stubEnv('AUTH0_RECOVERY_CLIENT_SECRET', '')
}

function configureDatabaseRecovery(): void {
  vi.stubEnv('RECOVERY_TEST_DB_NAME', SCRATCH_DB)
  vi.stubEnv('BACKUP_ENCRYPTION_KEY', ENCRYPTION_KEY)
  vi.stubEnv('BACKUP_ENCRYPTION_KEY_ID', 'validation-1')
  vi.stubEnv('BACKUP_STORAGE_PROVIDER', 'local')
  vi.stubEnv('BACKUP_LOCAL_DIR', '/tmp/pilot-truth-backup-test')
}

function configureAuth0Recovery(): void {
  vi.stubEnv('AUTH0_RECOVERY_DOMAIN', 'recovery.example.test')
  vi.stubEnv('AUTH0_RECOVERY_CLIENT_ID', 'recovery-client')
  vi.stubEnv('AUTH0_RECOVERY_CLIENT_SECRET', 'recovery-secret')
}

beforeEach(() => {
  vi.clearAllMocks()
  clearRecoveryEnv()
  mocks.getSession.mockResolvedValue(adminSession)
  mocks.resolveInternalUserId.mockResolvedValue(USER_ID)
  mockDatabase()
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('GET /api/security/backup/recovery-tests', () => {
  it('returns 401 with no-store when unauthenticated and never queries the database', async () => {
    mocks.getSession.mockResolvedValue(null)

    const response = await invokeGet()

    expect(response.status).toBe(401)
    expect(response.headers.get('cache-control')).toBe('no-store')
    await expect(response.json()).resolves.toEqual({
      error: 'Authentication required',
    })
    expect(mocks.query).not.toHaveBeenCalled()
  })

  it.each([
    ['therapist', therapistSession],
    ['trainee', traineeSession],
    ['faculty', facultySession],
  ])('returns 403 with no-store for a %s caller', async (_label, session) => {
    mocks.getSession.mockResolvedValue(session)

    const response = await invokeGet()

    expect(response.status).toBe(403)
    expect(response.headers.get('cache-control')).toBe('no-store')
    await expect(response.json()).resolves.toEqual({ error: 'Forbidden' })
    expect(mocks.query).not.toHaveBeenCalled()
  })

  it('returns 200 with an honest empty list and capability flags when no runs exist', async () => {
    mockDatabase({ runs: [], canCreate: false })

    const response = await invokeGet()

    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    await expect(response.json()).resolves.toEqual({
      configured: false,
      environmentAvailable: false,
      backupConfigured: false,
      auth0RecoveryConfigured: false,
      runs: [],
    })
    expect(mocks.query).toHaveBeenCalledWith(
      expect.stringContaining('WHERE workspace_id = $1'),
      [WORKSPACE_ID, 50],
    )
  })

  it('returns real workspace-scoped rows and capability flags', async () => {
    configureDatabaseRecovery()
    configureAuth0Recovery()
    mockDatabase({ runs: [passedRow] })

    const response = await invokeGet()

    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      configured: boolean
      environmentAvailable: boolean
      backupConfigured: boolean
      auth0RecoveryConfigured: boolean
      runs: Array<Record<string, unknown>>
    }
    expect(body.configured).toBe(true)
    expect(body.environmentAvailable).toBe(true)
    expect(body.backupConfigured).toBe(true)
    expect(body.auth0RecoveryConfigured).toBe(true)
    expect(body.runs).toHaveLength(1)
    expect(body.runs[0]).toEqual({
      id: RUN_ID,
      kind: 'database',
      status: 'passed',
      backupRunId: BACKUP_RUN_ID,
      checks: passedRow.checks,
      errorCode: null,
      errorMessage: null,
      requestedBy: USER_ID,
      createdAt: '2026-12-30T10:00:00.000Z',
      startedAt: '2026-12-30T10:00:01.000Z',
      completedAt: '2026-12-30T10:00:05.000Z',
    })
    expect(JSON.stringify(body)).not.toMatch(/mock|fake/i)
  })

  it('reports environmentAvailable true when the database role can create databases', async () => {
    mockDatabase({ runs: [], canCreate: true })

    const response = await invokeGet()

    expect(response.status).toBe(200)
    const body = (await response.json()) as { environmentAvailable: boolean }
    expect(body.environmentAvailable).toBe(true)
  })

  it('returns 403 when the caller workspace cannot be resolved', async () => {
    mockDatabase({ workspaceId: null })

    const response = await invokeGet()

    expect(response.status).toBe(403)
    await expect(response.json()).resolves.toEqual({
      error: 'Workspace not resolved',
    })
  })

  it.each([
    ['workspace lookup', { failWorkspace: { code: 'DB_UNAVAILABLE' } }],
    ['run list', { failList: { code: 'DB_UNAVAILABLE' } }],
    ['capability probe', { failCapability: { code: 'DB_UNAVAILABLE' } }],
  ])(
    'returns 503 with Retry-After on database outage during %s',
    async (_label, failure) => {
      mockDatabase(failure)

      const response = await invokeGet()

      expect(response.status).toBe(503)
      expect(response.headers.get('cache-control')).toBe('no-store')
      expect(response.headers.get('retry-after')).toBe('1')
      const body = (await response.json()) as Record<string, unknown>
      expect(body['error']).toBeTypeOf('string')
      expect(body).not.toHaveProperty('runs')
    },
  )
})

describe('POST /api/security/backup/recovery-tests', () => {
  it('returns 401 when unauthenticated and never touches the database', async () => {
    mocks.getSession.mockResolvedValue(null)

    const response = await invokePost()

    expect(response.status).toBe(401)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(mocks.query).not.toHaveBeenCalled()
    expect(mocks.writeAuditEvent).not.toHaveBeenCalled()
  })

  it.each([
    ['therapist', therapistSession],
    ['trainee', traineeSession],
    ['faculty', facultySession],
  ])('returns 403 for a %s caller', async (_label, session) => {
    mocks.getSession.mockResolvedValue(session)

    const response = await invokePost()

    expect(response.status).toBe(403)
    expect(mocks.query).not.toHaveBeenCalled()
    expect(mocks.writeAuditEvent).not.toHaveBeenCalled()
  })

  it('returns 503 RECOVERY_TEST_ENVIRONMENT_UNAVAILABLE when no scratch DB capability exists', async () => {
    mockDatabase({ canCreate: false })

    const response = await invokePost({})

    expect(response.status).toBe(503)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(response.headers.get('retry-after')).toBe('1')
    await expect(response.json()).resolves.toEqual({
      error: 'Recovery test restore environment is unavailable',
      code: 'RECOVERY_TEST_ENVIRONMENT_UNAVAILABLE',
    })
    expect(mocks.query).not.toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO recovery_test_runs'),
      expect.anything(),
    )
    expect(mocks.writeAuditEvent).not.toHaveBeenCalled()
  })

  it('returns 503 BACKUP_NOT_CONFIGURED when the restore environment exists but backup config is unset', async () => {
    vi.stubEnv('RECOVERY_TEST_DB_NAME', SCRATCH_DB)

    const response = await invokePost({})

    expect(response.status).toBe(503)
    expect(response.headers.get('retry-after')).toBe('1')
    await expect(response.json()).resolves.toEqual({
      error: 'Backup storage or encryption key is not configured',
      code: 'BACKUP_NOT_CONFIGURED',
    })
    expect(mocks.writeAuditEvent).not.toHaveBeenCalled()
  })

  it('enqueues a queued database recovery test with 202 and writes an allowlisted audit event', async () => {
    configureDatabaseRecovery()

    const response = await invokePost({})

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
    expect(body.run).toMatchObject({
      id: RUN_ID,
      kind: 'database',
      status: 'queued',
      backupRunId: null,
      requestedBy: USER_ID,
      createdAt: '2026-12-30T10:00:00.000Z',
    })
    expect(JSON.stringify(body)).not.toMatch(/mock|fake/i)

    expect(mocks.query).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO recovery_test_runs'),
      [WORKSPACE_ID, USER_ID, 'database', null],
    )
    expect(mocks.writeAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'RECOVERY_TEST_REQUESTED',
        userId: USER_ID,
        workspaceId: WORKSPACE_ID,
        severity: 'LOW',
        resourceType: 'recovery_test_run',
        resourceId: RUN_ID,
        status: 'success',
        metadata: { runId: RUN_ID, kind: 'database' },
      }),
    )
  })

  it('accepts a restorable backupRunId for a database recovery test', async () => {
    configureDatabaseRecovery()
    mockDatabase({
      backupRow: {
        id: BACKUP_RUN_ID,
        status: 'verified',
        storage_key: `backups/2026/12/${BACKUP_RUN_ID}.dump.enc`,
        sha256: 'b'.repeat(64),
      },
    })

    const response = await invokePost({ backupRunId: BACKUP_RUN_ID })

    expect(response.status).toBe(202)
    expect(mocks.query).toHaveBeenCalledWith(
      expect.stringContaining(
        'SELECT id, status, storage_key, sha256 FROM backup_runs',
      ),
      [BACKUP_RUN_ID, WORKSPACE_ID],
    )
    expect(mocks.query).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO recovery_test_runs'),
      [WORKSPACE_ID, USER_ID, 'database', BACKUP_RUN_ID],
    )
  })

  it('returns 404 for an unknown or foreign backupRunId', async () => {
    configureDatabaseRecovery()
    mockDatabase({ backupRow: null })

    const response = await invokePost({ backupRunId: BACKUP_RUN_ID })

    expect(response.status).toBe(404)
    await expect(response.json()).resolves.toEqual({
      error: 'Backup run not found',
      code: 'BACKUP_RUN_NOT_FOUND',
    })
    expect(mocks.writeAuditEvent).not.toHaveBeenCalled()
  })

  it('returns 409 for a backup run that is not restorable', async () => {
    configureDatabaseRecovery()
    mockDatabase({
      backupRow: {
        id: BACKUP_RUN_ID,
        status: 'failed',
        storage_key: null,
        sha256: null,
      },
    })

    const response = await invokePost({ backupRunId: BACKUP_RUN_ID })

    expect(response.status).toBe(409)
    await expect(response.json()).resolves.toEqual({
      error: 'Backup run is not restorable',
      code: 'BACKUP_RUN_NOT_RESTORABLE',
    })
    expect(mocks.writeAuditEvent).not.toHaveBeenCalled()
  })

  it('returns 503 AUTH0_RECOVERY_NOT_CONFIGURED for kind=auth0_config when Auth0 recovery env is unset', async () => {
    const response = await invokePost({ kind: 'auth0_config' })

    expect(response.status).toBe(503)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(response.headers.get('retry-after')).toBe('1')
    await expect(response.json()).resolves.toEqual({
      error: 'Auth0 recovery configuration is not set',
      code: 'AUTH0_RECOVERY_NOT_CONFIGURED',
    })
    expect(mocks.query).not.toHaveBeenCalled()
    expect(mocks.writeAuditEvent).not.toHaveBeenCalled()
  })

  it('enqueues a queued auth0_config recovery test with 202 when Auth0 recovery env is set', async () => {
    configureAuth0Recovery()
    mockDatabase({
      insertedRow: {
        ...queuedRow,
        kind: 'auth0_config',
      },
    })

    const response = await invokePost({ kind: 'auth0_config' })

    expect(response.status).toBe(202)
    const body = (await response.json()) as {
      runId: string
      run: Record<string, unknown>
    }
    expect(body.runId).toBe(RUN_ID)
    expect(body.run['kind']).toBe('auth0_config')
    expect(mocks.query).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO recovery_test_runs'),
      [WORKSPACE_ID, USER_ID, 'auth0_config', null],
    )
    expect(mocks.writeAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'RECOVERY_TEST_REQUESTED',
        metadata: { runId: RUN_ID, kind: 'auth0_config' },
      }),
    )
  })

  it('rejects invalid kinds, invalid JSON, and auth0 backupRunId combinations with 400', async () => {
    configureDatabaseRecovery()

    const badKind = await invokePost({ kind: 'randomized' })
    expect(badKind.status).toBe(400)
    await expect(badKind.json()).resolves.toMatchObject({
      code: 'RECOVERY_TEST_INVALID_REQUEST',
    })

    const badJson = await invokePost(undefined, '{not-json')
    expect(badJson.status).toBe(400)
    await expect(badJson.json()).resolves.toMatchObject({
      code: 'RECOVERY_TEST_INVALID_REQUEST',
    })

    const badCombo = await invokePost({
      kind: 'auth0_config',
      backupRunId: BACKUP_RUN_ID,
    })
    expect(badCombo.status).toBe(400)
    await expect(badCombo.json()).resolves.toMatchObject({
      code: 'RECOVERY_TEST_INVALID_REQUEST',
    })
    expect(mocks.writeAuditEvent).not.toHaveBeenCalled()
  })

  it('returns 403 when the caller workspace cannot be resolved', async () => {
    configureDatabaseRecovery()
    mockDatabase({ workspaceId: null })

    const response = await invokePost()

    expect(response.status).toBe(403)
    await expect(response.json()).resolves.toEqual({
      error: 'Workspace not resolved',
    })
    expect(mocks.writeAuditEvent).not.toHaveBeenCalled()
  })

  it.each([
    ['workspace lookup', { failWorkspace: { code: 'DB_UNAVAILABLE' } }],
    ['run insert', { failInsert: { code: 'DB_UNAVAILABLE' } }],
  ])(
    'returns 503 with Retry-After on database outage during %s',
    async (_label, failure) => {
      configureDatabaseRecovery()
      mockDatabase(failure)

      const response = await invokePost()

      expect(response.status).toBe(503)
      expect(response.headers.get('cache-control')).toBe('no-store')
      expect(response.headers.get('retry-after')).toBe('1')
      const body = (await response.json()) as Record<string, unknown>
      expect(body['error']).toBeTypeOf('string')
      expect(body).not.toHaveProperty('runId')
      expect(mocks.writeAuditEvent).not.toHaveBeenCalled()
    },
  )
})

describe('recovery-tests route source and legacy auth0 route removal', () => {
  it('has no randomized outcomes, no 410 gate, and no mock bypass', () => {
    const routePath = path.resolve(
      process.cwd(),
      'apps/web/src/pages/api/security/backup/recovery-tests.ts',
    )
    const source = readFileSync(routePath, 'utf8')

    expect(source).not.toMatch(/Math\.random/)
    expect(source).not.toMatch(/goneSurfaceResponse/)
    expect(source).not.toContain('SECURITY_RECOVERY_TESTS_API_GONE')
    expect(source).not.toContain('AUTH0_RECOVERY_TESTS_API_GONE')
    expect(source).not.toMatch(/searchParams\.get\(['"]mock['"]\)/)
  })

  it('removes the legacy api/auth/auth0-recovery-tests route file', () => {
    const legacyPath = path.resolve(
      process.cwd(),
      'apps/web/src/pages/api/auth/auth0-recovery-tests.ts',
    )
    expect(existsSync(legacyPath)).toBe(false)
  })
})
