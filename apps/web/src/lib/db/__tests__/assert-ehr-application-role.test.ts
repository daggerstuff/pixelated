/**
 * The EHR application-role guard: production fails closed when the connected
 * database role is a superuser, holds BYPASSRLS, or owns a table migration
 * 022 put under FORCE ROW LEVEL SECURITY, because any of the three would let
 * it sidestep the EHR row-level security policies.
 *
 * pg is mocked with a fake pool whose client `query` is scripted per case, so
 * the pg_roles verdict can be driven without a database.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { FakePool, FakePoolClient, mockClientQuery } = vi.hoisted(() => {
  const mockClientQuery = vi.fn()

  class FakePoolClient {
    releasedWith: unknown[] = []
    query = mockClientQuery
    release = (destroy?: unknown) => {
      this.releasedWith.push(destroy)
    }
  }

  class FakePool {
    static instances: FakePool[] = []

    readonly options: Record<string, unknown>
    readonly clients: FakePoolClient[] = []

    constructor(options: Record<string, unknown>) {
      this.options = options
      FakePool.instances.push(this)
    }

    on(): this {
      return this
    }

    async connect(): Promise<FakePoolClient> {
      const client = new FakePoolClient()
      this.clients.push(client)
      return client
    }

    async end(): Promise<void> {}
  }

  return { FakePool, FakePoolClient, mockClientQuery }
})

vi.mock('pg', () => ({
  Pool: FakePool,
  PoolClient: FakePoolClient,
}))

import {
  assertEhrApplicationRole,
  closeDatabase,
  EhrApplicationRoleError,
  FORCED_EHR_TABLES,
  initializeDatabase,
} from '../index'

interface RoleRow {
  role: string
  superuser: boolean
  bypassrls: boolean
  owns_forced_table: boolean
}

const resolveWith = (row: RoleRow): void => {
  mockClientQuery.mockResolvedValue({ rows: [row], rowCount: 1 })
}

beforeEach(() => {
  FakePool.instances = []
  mockClientQuery.mockReset()
  vi.stubEnv('NODE_ENV', 'test')
  vi.stubEnv('DATABASE_URL', '')
  vi.stubEnv('DB_HOST', 'localhost')
  // Pin the numeric knobs so the assertions test the code, not the local
  // environment.
  vi.stubEnv('DB_CONNECTION_TIMEOUT', '')
  vi.stubEnv('DB_ACQUIRE_TIMEOUT', '')
  vi.stubEnv('DB_STATEMENT_TIMEOUT', '')
  vi.stubEnv('DB_QUERY_TIMEOUT', '')
  vi.stubEnv('DB_IDLE_TIMEOUT', '')
  vi.stubEnv('DB_MAX_CONNECTIONS', '')
  vi.stubEnv('DB_PORT', '')
  initializeDatabase()
})

afterEach(async () => {
  await closeDatabase()
  vi.unstubAllEnvs()
})

describe('assertEhrApplicationRole', () => {
  it('resolves and returns the role info when the role is clean', async () => {
    resolveWith({
      role: 'pixelated_ehr_app',
      superuser: false,
      bypassrls: false,
      owns_forced_table: false,
    })

    await expect(assertEhrApplicationRole()).resolves.toEqual({
      role: 'pixelated_ehr_app',
      superuser: false,
      bypassrls: false,
      ownsForcedTable: false,
    })
    // The client is released whether or not the guard throws.
    expect(FakePool.instances[0]?.clients[0]?.releasedWith).toHaveLength(1)
  })

  it('throws EhrApplicationRoleError naming the role when it is a superuser', async () => {
    resolveWith({
      role: 'postgres',
      superuser: true,
      bypassrls: false,
      owns_forced_table: false,
    })

    await expect(assertEhrApplicationRole()).rejects.toBeInstanceOf(
      EhrApplicationRoleError,
    )
    await expect(assertEhrApplicationRole()).rejects.toMatchObject({
      role: 'postgres',
      reason: 'is a superuser',
    })
    await expect(assertEhrApplicationRole()).rejects.toThrow(
      'connected as "postgres", which is a superuser',
    )
  })

  it('throws when the role holds BYPASSRLS', async () => {
    resolveWith({
      role: 'ehr_admin',
      superuser: false,
      bypassrls: true,
      owns_forced_table: false,
    })

    await expect(assertEhrApplicationRole()).rejects.toBeInstanceOf(
      EhrApplicationRoleError,
    )
    await expect(assertEhrApplicationRole()).rejects.toMatchObject({
      role: 'ehr_admin',
      reason: 'holds BYPASSRLS',
    })
  })

  it('throws when the role owns a table under FORCE ROW LEVEL SECURITY', async () => {
    resolveWith({
      role: 'ehr_owner',
      superuser: false,
      bypassrls: false,
      owns_forced_table: true,
    })

    await expect(assertEhrApplicationRole()).rejects.toBeInstanceOf(
      EhrApplicationRoleError,
    )
    await expect(assertEhrApplicationRole()).rejects.toMatchObject({
      role: 'ehr_owner',
      reason: 'owns a table under FORCE ROW LEVEL SECURITY',
    })
    await expect(assertEhrApplicationRole()).rejects.toThrow(
      'FORCE ROW LEVEL SECURITY',
    )
  })

  it('parameterizes the guard query with the forced-table list', async () => {
    resolveWith({
      role: 'pixelated_ehr_app',
      superuser: false,
      bypassrls: false,
      owns_forced_table: false,
    })

    await assertEhrApplicationRole()

    expect(mockClientQuery).toHaveBeenCalledTimes(1)
    const params = mockClientQuery.mock.calls[0][1] as unknown[]
    expect(params).toEqual([FORCED_EHR_TABLES])
  })
})

describe('migration runner exemption', () => {
  it('refuses an owner connection on the serving path and allows the opted-out runner path', async () => {
    await closeDatabase()
    vi.stubEnv('NODE_ENV', 'production')
    vi.resetModules()
    const fresh = await import('../index')
    const ownerRow = {
      role: 'postgres',
      superuser: true,
      bypassrls: true,
      owns_forced_table: true,
    }

    // Serving path: no exemption, so the first query runs the guard and
    // fails closed on the owner role.
    mockClientQuery.mockReset()
    mockClientQuery.mockResolvedValue({ rows: [ownerRow], rowCount: 1 })
    fresh.initializeDatabase()
    await expect(fresh.query('SELECT 1')).rejects.toBeInstanceOf(
      fresh.EhrApplicationRoleError,
    )
    await fresh.closeDatabase()

    // Runner path: the explicit allowOwnerRole option skips the guard. The
    // owner row stays scripted, so a guard that ran would throw here — the
    // exemption is the only thing that lets the query succeed.
    mockClientQuery.mockReset()
    mockClientQuery.mockResolvedValue({ rows: [ownerRow], rowCount: 1 })
    fresh.initializeDatabase({ allowOwnerRole: true })
    await expect(fresh.query('SELECT 1')).resolves.toBeTruthy()
    await fresh.closeDatabase()
    vi.unstubAllEnvs()
    vi.resetModules()
  })

  it('drives the transaction gate: serving path refuses, runner path proceeds', async () => {
    await closeDatabase()
    vi.stubEnv('NODE_ENV', 'production')
    vi.resetModules()
    const fresh = await import('../index')
    const ownerRow = {
      role: 'postgres',
      superuser: true,
      bypassrls: true,
      owns_forced_table: true,
    }
    mockClientQuery.mockReset()
    mockClientQuery.mockResolvedValue({ rows: [ownerRow], rowCount: 1 })

    fresh.initializeDatabase()
    await expect(fresh.transaction(async () => 'done')).rejects.toBeInstanceOf(
      fresh.EhrApplicationRoleError,
    )
    await fresh.closeDatabase()

    mockClientQuery.mockReset()
    mockClientQuery.mockResolvedValue({ rows: [ownerRow], rowCount: 1 })
    fresh.initializeDatabase({ allowOwnerRole: true })
    await expect(fresh.transaction(async () => 'done')).resolves.toBe('done')
    await fresh.closeDatabase()
    vi.unstubAllEnvs()
    vi.resetModules()
  })
})
