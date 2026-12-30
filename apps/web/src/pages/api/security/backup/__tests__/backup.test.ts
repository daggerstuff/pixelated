/* @vitest-environment node */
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

import { GET, POST } from '../index'

const USER_ID = '6cf52d73-8188-487f-a1c6-4ebc014328c0'
const WORKSPACE_ID = '00000000-0000-0000-0000-000000000001'
const RUN_ID = '44444444-4444-4444-8444-444444444444'
const ENCRYPTION_KEY = 'a'.repeat(64)

const sessionFor = (role: string, roles: string[] = [role]) => ({
  user: { id: `auth0|fixture-${role}`, role, roles },
  workspaceId: WORKSPACE_ID,
  expires: new Date(Date.now() + 60_000).toISOString(),
})

const adminSession = sessionFor('admin')
const therapistSession = sessionFor('therapist')
const traineeSession = sessionFor('trainee')
const facultySession = sessionFor('faculty')

interface BackupRunRow {
  id: string
  workspace_id: string
  requested_by: string | null
  kind: string
  status: string
  storage_provider: string | null
  storage_key: string | null
  encryption_key_id: string | null
  encryption_algorithm: string
  encryption_iv: string | null
  size_bytes: number | string | null
  plaintext_size_bytes: number | string | null
  sha256: string | null
  verification: string
  verification_detail: unknown
  verified_at: Date | string | null
  error_code: string | null
  error_message: string | null
  created_at: Date | string | null
  started_at: Date | string | null
  completed_at: Date | string | null
}

const succeededRow: BackupRunRow = {
  id: RUN_ID,
  workspace_id: WORKSPACE_ID,
  requested_by: USER_ID,
  kind: 'database',
  status: 'verified',
  storage_provider: 'local',
  storage_key: `backups/2026/12/${RUN_ID}.dump.enc`,
  encryption_key_id: 'validation-1',
  encryption_algorithm: 'aes-256-gcm',
  encryption_iv: '0123456789abcdef01234567',
  size_bytes: 4096,
  plaintext_size_bytes: 4000,
  sha256: 'b'.repeat(64),
  verification: 'passed',
  verification_detail: {
    checksumMatch: true,
    archiveReadable: true,
    sizeMatch: true,
  },
  verified_at: new Date('2026-12-30T10:05:00.000Z'),
  error_code: null,
  error_message: null,
  created_at: new Date('2026-12-30T10:00:00.000Z'),
  started_at: new Date('2026-12-30T10:00:01.000Z'),
  completed_at: new Date('2026-12-30T10:00:02.000Z'),
}

const queuedRow: BackupRunRow = {
  id: RUN_ID,
  workspace_id: WORKSPACE_ID,
  requested_by: USER_ID,
  kind: 'database',
  status: 'queued',
  storage_provider: null,
  storage_key: null,
  encryption_key_id: null,
  encryption_algorithm: 'aes-256-gcm',
  encryption_iv: null,
  size_bytes: null,
  plaintext_size_bytes: null,
  sha256: null,
  verification: 'pending',
  verification_detail: null,
  verified_at: null,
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
    failList?: unknown
    failInsert?: unknown
    runs?: BackupRunRow[]
    insertedRow?: BackupRunRow | null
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
    if (sql.includes('INSERT INTO backup_runs')) {
      if (options.failInsert) throw options.failInsert
      const row =
        options.insertedRow === undefined ? queuedRow : options.insertedRow
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 }
    }
    if (sql.includes('FROM backup_runs')) {
      if (options.failList) throw options.failList
      return { rows: runs, rowCount: runs.length }
    }
    throw new Error(`Unexpected query: ${sql}`)
  })
}

const invokeGet = () =>
  (GET as unknown as (context: { request: Request }) => Promise<Response>)({
    request: new Request('http://localhost/api/security/backup'),
  })

const invokePost = () =>
  (POST as unknown as (context: { request: Request }) => Promise<Response>)({
    request: new Request('http://localhost/api/security/backup', {
      method: 'POST',
    }),
  })

function configureBackup(): void {
  vi.stubEnv('BACKUP_ENCRYPTION_KEY', ENCRYPTION_KEY)
  vi.stubEnv('BACKUP_ENCRYPTION_KEY_ID', 'validation-1')
  vi.stubEnv('BACKUP_STORAGE_PROVIDER', 'local')
  vi.stubEnv('BACKUP_LOCAL_DIR', '/tmp/pilot-truth-backup-test')
}

function clearBackupEnv(): void {
  vi.stubEnv('BACKUP_ENCRYPTION_KEY', '')
  vi.stubEnv('BACKUP_ENCRYPTION_KEY_ID', '')
  vi.stubEnv('BACKUP_STORAGE_PROVIDER', '')
  vi.stubEnv('BACKUP_LOCAL_DIR', '')
  vi.stubEnv('BACKUP_S3_BUCKET', '')
  vi.stubEnv('BACKUP_GCS_BUCKET', '')
  vi.stubEnv('BACKUP_AZURE_CONTAINER', '')
  vi.stubEnv('BACKUP_AZURE_CONNECTION_STRING', '')
}

beforeEach(() => {
  vi.clearAllMocks()
  configureBackup()
  mocks.getSession.mockResolvedValue(adminSession)
  mocks.resolveInternalUserId.mockResolvedValue(USER_ID)
  mockDatabase()
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('GET /api/security/backup', () => {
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

  it.each([
    ['encryption key unset', () => vi.stubEnv('BACKUP_ENCRYPTION_KEY', '')],
    [
      'storage provider unset',
      () => {
        vi.stubEnv('BACKUP_STORAGE_PROVIDER', '')
        vi.stubEnv('BACKUP_LOCAL_DIR', '')
      },
    ],
    ['local dir unset', () => vi.stubEnv('BACKUP_LOCAL_DIR', '')],
  ])(
    'returns 200 {configured:false, runs:[]} when %s',
    async (_label, unconfigure) => {
      unconfigure()

      const response = await invokeGet()

      expect(response.status).toBe(200)
      expect(response.headers.get('cache-control')).toBe('no-store')
      await expect(response.json()).resolves.toEqual({
        configured: false,
        runs: [],
      })
      expect(mocks.query).not.toHaveBeenCalled()
    },
  )

  it('returns real workspace-scoped rows when configured', async () => {
    mockDatabase({ runs: [succeededRow] })

    const response = await invokeGet()

    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    const body = (await response.json()) as {
      configured: boolean
      runs: Array<Record<string, unknown>>
    }
    expect(body.configured).toBe(true)
    expect(body.runs).toHaveLength(1)
    expect(body.runs[0]).toEqual({
      id: RUN_ID,
      kind: 'database',
      status: 'verified',
      verification: 'passed',
      storageProvider: 'local',
      storageKey: `backups/2026/12/${RUN_ID}.dump.enc`,
      encryptionKeyId: 'validation-1',
      encryptionAlgorithm: 'aes-256-gcm',
      encryptionIv: '0123456789abcdef01234567',
      sizeBytes: 4096,
      plaintextSizeBytes: 4000,
      sha256: 'b'.repeat(64),
      verificationDetail: {
        checksumMatch: true,
        archiveReadable: true,
        sizeMatch: true,
      },
      verifiedAt: '2026-12-30T10:05:00.000Z',
      errorCode: null,
      errorMessage: null,
      requestedBy: USER_ID,
      createdAt: '2026-12-30T10:00:00.000Z',
      startedAt: '2026-12-30T10:00:01.000Z',
      completedAt: '2026-12-30T10:00:02.000Z',
    })
    expect(JSON.stringify(body)).not.toMatch(/mock|fake/i)
    expect(mocks.query).toHaveBeenCalledWith(
      expect.stringContaining('FROM backup_runs'),
      [WORKSPACE_ID, 50],
    )
    expect(mocks.query).toHaveBeenCalledWith(
      expect.stringContaining('WHERE workspace_id = $1'),
      [WORKSPACE_ID, 50],
    )
  })

  it('returns an honest empty list when configured but no runs exist', async () => {
    mockDatabase({ runs: [] })

    const response = await invokeGet()

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({
      configured: true,
      runs: [],
    })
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

describe('POST /api/security/backup', () => {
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

  it.each([
    [
      'encryption key unset',
      () => {
        vi.stubEnv('BACKUP_ENCRYPTION_KEY', '')
      },
    ],
    [
      'storage unset',
      () => {
        vi.stubEnv('BACKUP_STORAGE_PROVIDER', '')
        vi.stubEnv('BACKUP_LOCAL_DIR', '')
      },
    ],
  ])(
    'returns 503 BACKUP_NOT_CONFIGURED when %s',
    async (_label, unconfigure) => {
      unconfigure()

      const response = await invokePost()

      expect(response.status).toBe(503)
      expect(response.headers.get('cache-control')).toBe('no-store')
      expect(response.headers.get('retry-after')).toBe('1')
      await expect(response.json()).resolves.toEqual({
        error: 'Backup storage or encryption key is not configured',
        code: 'BACKUP_NOT_CONFIGURED',
      })
      expect(mocks.query).not.toHaveBeenCalled()
      expect(mocks.writeAuditEvent).not.toHaveBeenCalled()
    },
  )

  it('enqueues a queued backup run with 202 and writes an allowlisted audit event', async () => {
    const response = await invokePost()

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
      verification: 'pending',
      requestedBy: USER_ID,
      createdAt: '2026-12-30T10:00:00.000Z',
    })
    expect(JSON.stringify(body)).not.toMatch(/mock|fake/i)

    expect(mocks.query).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO backup_runs'),
      [WORKSPACE_ID, USER_ID],
    )
    expect(mocks.writeAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'BACKUP_RUN_REQUESTED',
        userId: USER_ID,
        workspaceId: WORKSPACE_ID,
        severity: 'LOW',
        resourceType: 'backup_run',
        resourceId: RUN_ID,
        status: 'success',
        metadata: { runId: RUN_ID, kind: 'database' },
      }),
    )
  })

  it('returns 403 when the caller workspace cannot be resolved', async () => {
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
