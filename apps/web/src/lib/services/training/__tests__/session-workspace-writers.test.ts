/** @vitest-environment node */

/**
 * Migration 031 makes `sessions.workspace_id` NOT NULL with no default, so
 * every non-journey session writer must resolve it from `users.workspace_id`
 * via the therapist. These tests observe the statements issued by the two
 * application writers that predate migration 031.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

type QueryHandler = (
  text: string,
  params?: unknown[],
) => Promise<{ rows: unknown[]; rowCount: number }>

interface RecordedQuery {
  text: string
  params?: unknown[]
}

interface FakeClient {
  queries: RecordedQuery[]
  query: (text: string, params?: unknown[]) => Promise<unknown>
  release: (destroy?: unknown) => void
}

const { FakePool, hooks } = vi.hoisted(() => {
  const state = { handlers: [] as QueryHandler[] }

  const emptyHandler: QueryHandler = async () => ({ rows: [], rowCount: 0 })

  class FakePoolClient implements FakeClient {
    queries: RecordedQuery[] = []
    handler: QueryHandler

    constructor(handler?: QueryHandler) {
      this.handler = handler ?? emptyHandler
    }

    query = (text: string, params?: unknown[]): Promise<unknown> => {
      this.queries.push({ text, params })
      return this.handler(text, params)
    }

    release = () => undefined
  }

  class FakePool {
    static instances: FakePool[] = []

    readonly clients: FakePoolClient[] = []

    constructor() {
      FakePool.instances.push(this)
    }

    on(): this {
      return this
    }

    connect(): Promise<FakePoolClient> {
      const handler = state.handlers.shift()
      const client = new FakePoolClient(handler)
      this.clients.push(client)
      return Promise.resolve(client)
    }

    async end(): Promise<void> {
      return undefined
    }
  }

  return { FakePool, hooks: state }
})

vi.mock('pg', () => ({
  Pool: FakePool,
  PoolClient: class {},
}))

vi.mock('../../../ai/bias-detection/BiasDetectionEngine', () => ({
  BiasDetectionEngine: class {
    async analyzeSession() {
      return {
        overallBiasScore: 0.12,
        alertLevel: 'low',
        confidence: 0.9,
        layerResults: {},
        recommendations: ['Reflect the client feeling.'],
      }
    }
  },
}))

vi.mock('../../../cache/redis-cache', () => ({
  getCache: () => ({
    get: async () => null,
    set: async () => undefined,
  }),
}))

import { closeDatabase, initializeDatabase, sessionManager } from '@/lib/db'
import { getOptimizedBiasDetectionService } from '@/lib/services/bias-detection-optimized'

const THERAPIST_ID = '11111111-1111-4111-8111-111111111111'
const CLIENT_ID = '22222222-2222-4222-8222-222222222222'
const SESSION_ID = '33333333-3333-4333-8333-333333333333'

const allQueries = (): RecordedQuery[] =>
  FakePool.instances.flatMap((pool) => pool.clients).flatMap((c) => c.queries)

beforeEach(() => {
  FakePool.instances = []
  hooks.handlers = []
  vi.stubEnv('NODE_ENV', 'test')
  vi.stubEnv('DATABASE_URL', '')
  vi.stubEnv('DB_HOST', 'localhost')
  vi.stubEnv('DB_CONNECTION_TIMEOUT', '')
  vi.stubEnv('DB_ACQUIRE_TIMEOUT', '')
  vi.stubEnv('DB_STATEMENT_TIMEOUT', '')
  vi.stubEnv('DB_QUERY_TIMEOUT', '')
  vi.stubEnv('DB_LIVENESS_PROBE_TIMEOUT', '')
})

afterEach(async () => {
  await closeDatabase()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('session INSERT writers after migration 031', () => {
  it('SessionManager.createSession resolves workspace_id from the therapist', async () => {
    initializeDatabase({ livenessProbeTimeoutMillis: 40 })
    hooks.handlers = [async () => ({ rows: [{ id: SESSION_ID }], rowCount: 1 })]

    const sessionId = await sessionManager.createSession({
      therapistId: THERAPIST_ID,
      clientId: CLIENT_ID,
      sessionType: 'individual',
      context: { description: 'probe' },
    })

    expect(sessionId).toBe(SESSION_ID)
    const insert = allQueries().find((entry) =>
      /INSERT\s+INTO\s+sessions/i.test(entry.text),
    )
    expect(insert).toBeDefined()
    expect(insert?.text).toMatch(/workspace_id/i)
    expect(insert?.text).toMatch(/SELECT\s+workspace_id\s+FROM\s+users/i)
    expect(insert?.params?.[0]).toBe(THERAPIST_ID)
  })

  it('OptimizedBiasDetectionService resolves workspace_id when inserting a session', async () => {
    initializeDatabase({ livenessProbeTimeoutMillis: 40 })
    hooks.handlers = [
      async () => ({ rows: [], rowCount: 1 }),
      async () => ({ rows: [], rowCount: 1 }),
      async () => ({ rows: [], rowCount: 1 }),
      async () => ({ rows: [], rowCount: 1 }),
    ]

    const service = getOptimizedBiasDetectionService()
    const result = await service.analyzeBias({
      text: 'I hear that you feel unheard.',
      sessionId: SESSION_ID,
      therapistId: THERAPIST_ID,
      clientId: CLIENT_ID,
      sessionType: 'individual',
    })

    expect(result.sessionId).toBe(SESSION_ID)
    const queries = allQueries()
    const sessionInsert = queries.find((entry) =>
      /INSERT\s+INTO\s+sessions/i.test(entry.text),
    )
    expect(sessionInsert).toBeDefined()
    expect(sessionInsert?.text).toMatch(/workspace_id/i)
    expect(sessionInsert?.text).toMatch(/SELECT\s+workspace_id\s+FROM\s+users/i)
    expect(sessionInsert?.params?.[1]).toBe(THERAPIST_ID)

    const sessionIndex = queries.indexOf(sessionInsert!)
    const analysisIndex = queries.findIndex((entry) =>
      /INSERT\s+INTO\s+bias_analyses/i.test(entry.text),
    )
    expect(analysisIndex).toBeGreaterThan(sessionIndex)
  })
})
