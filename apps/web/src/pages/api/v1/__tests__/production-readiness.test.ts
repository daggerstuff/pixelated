import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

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
}))

vi.mock('@/lib/auth/session', () => ({
  getSession: mocks.getSession,
  getUserRoles: mocks.getUserRoles,
}))
vi.mock('@/lib/db', () => ({
  query: mocks.query,
  isDatabaseUnavailableError: (error: unknown) =>
    ['DB_UNAVAILABLE', '3D000'].includes(
      (error as { code?: string } | null)?.code ?? '',
    ),
}))

import { GET } from '../production-readiness'

const WORKSPACE_ID = '00000000-0000-0000-0000-000000000001'
const SESSION_EXPIRES = new Date(Date.now() + 60_000).toISOString()

const sessionFor = (role: string, roles: string[] = [role]) => ({
  user: { id: `auth0|fixture-${role}`, role, roles },
  workspaceId: WORKSPACE_ID,
  expires: SESSION_EXPIRES,
})

const adminSession = sessionFor('admin')
const therapistSession = sessionFor('therapist')
const facultySession = sessionFor('faculty')
const traineeSession = sessionFor('trainee')

const MIGRATION_ROW = {
  applied_count: 40,
  latest_migration: '040_training_generation_provenance.sql',
  latest_executed_at: '2026-12-30T08:00:00.000Z',
}

function mockDatabase(
  options: {
    failPing?: unknown
    failMigrations?: unknown
    migrationRow?: typeof MIGRATION_ROW
  } = {},
) {
  mocks.query.mockImplementation(async (sql: string) => {
    if (sql.includes('SELECT 1 AS ok')) {
      if (options.failPing) throw options.failPing
      return { rows: [{ ok: 1 }], rowCount: 1 }
    }
    if (sql.includes('FROM schema_migrations')) {
      if (options.failMigrations) throw options.failMigrations
      const rows = [options.migrationRow ?? MIGRATION_ROW]
      return { rows, rowCount: rows.length }
    }
    throw new Error(`Unexpected query: ${sql}`)
  })
}

const invoke = () =>
  (GET as unknown as (context: { request: Request }) => Promise<Response>)({
    request: new Request('http://localhost/api/v1/production-readiness'),
  })

const routeSource = readFileSync(
  join(
    dirname(fileURLToPath(import.meta.url)),
    '..',
    'production-readiness.ts',
  ),
  'utf8',
)

type JsonRecord = Record<string, unknown>

function asRecord(value: unknown): JsonRecord {
  return value as JsonRecord
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  mocks.getSession.mockResolvedValue(adminSession)
  mockDatabase()
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

describe('GET /api/v1/production-readiness', () => {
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

  it.each([
    ['therapist', therapistSession],
    ['faculty', facultySession],
    ['trainee', traineeSession],
  ])('returns 403 with no-store for a %s caller', async (_label, session) => {
    mocks.getSession.mockResolvedValue(session)

    const response = await invoke()

    expect(response.status).toBe(403)
    expect(response.headers.get('cache-control')).toBe('no-store')
    await expect(response.json()).resolves.toEqual({ error: 'Forbidden' })
    expect(mocks.query).not.toHaveBeenCalled()
  })

  it('returns 200 with runtime probes for an admin caller', async () => {
    vi.stubEnv('PUBLIC_APP_VERSION', '1.2.3')
    vi.stubEnv('GITHUB_SHA', 'abc123def456')

    const response = await invoke()

    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(response.headers.get('content-type')).toBe('application/json')

    const body = asRecord(await response.json())
    expect(body['status']).toBe('ready')
    expect(typeof body['timestamp']).toBe('string')
    expect(typeof body['uptimeSeconds']).toBe('number')
    expect(Number(body['uptimeSeconds'])).toBeGreaterThanOrEqual(0)
    expect(body).not.toHaveProperty('overallScore')
    expect(body).not.toHaveProperty('checks')
    expect(body).not.toHaveProperty('accuracy')
    expect(body).not.toHaveProperty('throughput')
    expect(body).not.toHaveProperty('simulated')

    const probes = asRecord(body['probes'])
    const database = asRecord(probes['database'])
    expect(database['status']).toBe('ok')
    expect(typeof database['latencyMs']).toBe('number')
    expect(typeof database['checkedAt']).toBe('string')

    const schemaMigrations = asRecord(probes['schemaMigrations'])
    expect(schemaMigrations['status']).toBe('ok')
    expect(schemaMigrations['appliedCount']).toBe(40)
    expect(schemaMigrations['latestMigration']).toBe(
      '040_training_generation_provenance.sql',
    )
    expect(schemaMigrations['latestExecutedAt']).toBe(
      '2026-12-30T08:00:00.000Z',
    )

    const environment = asRecord(probes['environment'])
    expect(environment['status']).toBe('ok')
    const variables = environment['variables'] as JsonRecord[]
    expect(Array.isArray(variables)).toBe(true)
    expect(variables.length).toBeGreaterThan(0)
    for (const variable of variables) {
      expect(Object.keys(variable).sort()).toEqual(['name', 'present'])
      expect(typeof variable['name']).toBe('string')
      expect(typeof variable['present']).toBe('boolean')
    }

    const buildManifest = asRecord(body['buildManifest'])
    expect(buildManifest['service']).toBe('pixelated-empathy-web')
    expect(buildManifest['version']).toBe('1.2.3')
    expect(buildManifest['commit']).toBe('abc123def456')
    expect(buildManifest['nodeVersion']).toBe(process.version)
    expect(typeof buildManifest['environment']).toBe('string')

    expect(mocks.query).toHaveBeenCalledTimes(2)
    expect(mocks.query.mock.calls[0]?.[0]).toBe('SELECT 1 AS ok')
    expect(String(mocks.query.mock.calls[1]?.[0])).toContain(
      'FROM schema_migrations',
    )
  })

  it('reports env-name presence without ever exposing env values', async () => {
    vi.stubEnv('AUTH0_CLIENT_SECRET', 'sentinel-auth-secret')
    vi.stubEnv('DB_PASSWORD', 'sentinel-db-password')
    vi.stubEnv('TRAINING_LLM_API_KEY', 'sentinel-llm-key')
    vi.stubEnv('STT_ENDPOINT', '')

    const response = await invoke()
    const text = await response.text()

    expect(response.status).toBe(200)
    expect(text).not.toContain('sentinel-auth-secret')
    expect(text).not.toContain('sentinel-db-password')
    expect(text).not.toContain('sentinel-llm-key')

    const body = JSON.parse(text) as JsonRecord
    const probes = asRecord(body['probes'])
    const environment = asRecord(probes['environment'])
    const variables = environment['variables'] as JsonRecord[]
    const byName = new Map(
      variables.map((variable) => [String(variable['name']), variable]),
    )
    expect(byName.get('AUTH0_CLIENT_SECRET')?.['present']).toBe(true)
    expect(byName.get('DB_PASSWORD')?.['present']).toBe(true)
    expect(byName.get('TRAINING_LLM_API_KEY')?.['present']).toBe(true)
    expect(byName.get('STT_ENDPOINT')?.['present']).toBe(false)
  })

  it('returns an honest 503 degraded status when the database ping fails', async () => {
    mockDatabase({
      failPing: Object.assign(new Error('connection refused'), {
        code: 'DB_UNAVAILABLE',
      }),
    })

    const response = await invoke()

    expect(response.status).toBe(503)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(response.headers.get('retry-after')).toBe('1')

    const body = asRecord(await response.json())
    expect(body['status']).toBe('degraded')
    expect(body).not.toHaveProperty('overallScore')
    expect(body).not.toHaveProperty('accuracy')
    expect(body).not.toHaveProperty('throughput')

    const probes = asRecord(body['probes'])
    const database = asRecord(probes['database'])
    expect(database['status']).toBe('unavailable')
    expect(database['code']).toBe('DB_UNAVAILABLE')

    const schemaMigrations = asRecord(probes['schemaMigrations'])
    expect(schemaMigrations['status']).toBe('unavailable')
    expect(schemaMigrations['code']).toBe('DB_UNAVAILABLE')
    expect(schemaMigrations['appliedCount']).toBeNull()
    expect(schemaMigrations['latestMigration']).toBeNull()

    expect(mocks.query).toHaveBeenCalledTimes(1)
  })

  it('keeps DB_PROBE_FAILED for a nonexistent database while returning 503', async () => {
    mockDatabase({
      failPing: Object.assign(
        new Error('database "pilot_truth_nonexistent_db" does not exist'),
        { code: '3D000' },
      ),
    })

    const response = await invoke()

    expect(response.status).toBe(503)
    expect(response.headers.get('retry-after')).toBe('1')
    expect(response.headers.get('cache-control')).toBe('no-store')

    const body = asRecord(await response.json())
    expect(body['status']).toBe('degraded')
    const probes = asRecord(body['probes'])
    const database = asRecord(probes['database'])
    expect(database['status']).toBe('unavailable')
    expect(database['code']).toBe('DB_PROBE_FAILED')
    const schemaMigrations = asRecord(probes['schemaMigrations'])
    expect(schemaMigrations['status']).toBe('unavailable')
    expect(schemaMigrations['code']).toBe('DB_UNAVAILABLE')
  })

  it('returns a degraded status when schema_migrations state is unavailable', async () => {
    mockDatabase({ failMigrations: new Error('relation does not exist') })

    const response = await invoke()

    expect(response.status).toBe(503)
    expect(response.headers.get('retry-after')).toBe('1')

    const body = asRecord(await response.json())
    expect(body['status']).toBe('degraded')
    const probes = asRecord(body['probes'])
    const database = asRecord(probes['database'])
    expect(database['status']).toBe('ok')
    const schemaMigrations = asRecord(probes['schemaMigrations'])
    expect(schemaMigrations['status']).toBe('unavailable')
    expect(schemaMigrations['code']).toBe('SCHEMA_MIGRATIONS_UNAVAILABLE')
    expect(schemaMigrations['appliedCount']).toBeNull()
  })

  it('performs no filesystem access and contains no fabricated metric logic', () => {
    expect(routeSource).not.toMatch(
      /node:fs|from\s+['"]fs|require\(['"]fs|readFileSync|readFile\(|existsSync/,
    )
    expect(routeSource).not.toMatch(
      /\baccuracy\b|\bthroughput\b|\bsimulated\b|Math\.random\(/i,
    )
    expect(routeSource).not.toContain('goneSurfaceResponse')
    expect(routeSource).not.toContain('410')
  })
})
