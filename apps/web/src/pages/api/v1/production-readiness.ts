import type { APIRoute } from 'astro'

import {
  AUDIT_RETRY_AFTER_SECONDS,
  auditJsonResponse,
  hasAdminRole,
  toIsoTimestamp,
} from '@/lib/audit/route-support'
import { getSession } from '@/lib/auth/session'
import { isDatabaseUnavailableError, query } from '@/lib/db'

export const prerender = false

const SERVICE_NAME = 'pixelated-empathy-web'

const ENV_VARIABLE_NAMES = [
  'NODE_ENV',
  'DATABASE_URL',
  'DB_HOST',
  'DB_PORT',
  'DB_NAME',
  'DB_USER',
  'DB_PASSWORD',
  'AUTH0_DOMAIN',
  'AUTH0_AUDIENCE',
  'AUTH0_CLIENT_ID',
  'AUTH0_CLIENT_SECRET',
  'AUTH0_MANAGEMENT_CLIENT_ID',
  'AUTH0_MANAGEMENT_CLIENT_SECRET',
  'REDIS_URL',
  'SENTRY_DSN',
  'TRAINING_LLM_BASE_URL',
  'TRAINING_LLM_API_KEY',
  'TRAINING_LLM_MODEL',
  'LLM_BASE_URL',
  'LLM_API_KEY',
  'LLM_DEFAULT_MODEL',
  'STT_ENDPOINT',
  'TEXT_EMOTION_ENDPOINT',
  'BIAS_DETECTION_SERVICE_URL',
  'BACKUP_ENCRYPTION_KEY',
  'BACKUP_STORAGE_PROVIDER',
  'COACH_CANARY',
  'COACH_RELEASE',
  'COACH_LOCAL_KEY',
] as const

const SCHEMA_MIGRATIONS_STATE_SQL = `SELECT
  (SELECT count(*)::int FROM schema_migrations) AS applied_count,
  (SELECT name FROM schema_migrations ORDER BY executed_at DESC NULLS LAST, id DESC LIMIT 1) AS latest_migration,
  (SELECT max(executed_at) FROM schema_migrations) AS latest_executed_at`

interface SchemaMigrationStateRow {
  applied_count: number | string | null
  latest_migration: string | null
  latest_executed_at: Date | string | null
}

type ProbeStatus = 'ok' | 'unavailable'

interface DatabaseProbe {
  status: ProbeStatus
  latencyMs: number
  checkedAt: string
  code?: string
}

interface SchemaMigrationsProbe {
  status: ProbeStatus
  latencyMs: number
  appliedCount: number | null
  latestMigration: string | null
  latestExecutedAt: string | null
  code?: string
}

interface EnvironmentVariablePresence {
  name: string
  present: boolean
}

interface EnvironmentProbe {
  status: 'ok'
  variables: EnvironmentVariablePresence[]
  missing: string[]
}

interface BuildManifest {
  service: string
  version: string | null
  release: string | null
  commit: string | null
  runtime: 'node'
  nodeVersion: string
  environment: string
  platform: string
  architecture: string
}

function toCount(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.trunc(value)
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return Math.trunc(parsed)
  }
  return 0
}

function roundNumber(value: number): number {
  return Math.round(value * 100) / 100
}

function firstNonEmpty(values: Array<string | undefined>): string | null {
  for (const value of values) {
    const trimmed = value?.trim()
    if (trimmed) return trimmed
  }
  return null
}

function probeEnvironment(): EnvironmentProbe {
  const env = process.env
  const variables = ENV_VARIABLE_NAMES.map((name) => {
    const raw = env[name]
    return {
      name,
      present: typeof raw === 'string' && raw.trim().length > 0,
    }
  })
  return {
    status: 'ok',
    variables,
    missing: variables
      .filter((variable) => !variable.present)
      .map((variable) => variable.name),
  }
}

function buildBuildManifest(): BuildManifest {
  const env = process.env
  const version = firstNonEmpty([
    env['PUBLIC_APP_VERSION'],
    env['npm_package_version'],
  ])
  const release = firstNonEmpty([
    env['SENTRY_RELEASE'],
    env['PUBLIC_SENTRY_RELEASE'],
    version ?? undefined,
  ])
  const commit = firstNonEmpty([
    env['VERCEL_GIT_COMMIT_SHA'],
    env['RAILWAY_GIT_COMMIT_SHA'],
    env['RENDER_GIT_COMMIT'],
    env['GITHUB_SHA'],
    env['CI_COMMIT_SHA'],
  ])
  return {
    service: SERVICE_NAME,
    version,
    release,
    commit,
    runtime: 'node',
    nodeVersion: process.version,
    environment: firstNonEmpty([env['NODE_ENV']]) ?? 'unknown',
    platform: process.platform,
    architecture: process.arch,
  }
}

/**
 * A nonexistent database (SQLSTATE 3D000) is a configuration failure, not a
 * transient outage. The probe keeps its distinct DB_PROBE_FAILED code even
 * though isDatabaseUnavailableError() classifies 3D000 for route responses.
 */
const isNonexistentDatabaseError = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  (error as { code?: unknown }).code === '3D000'

async function runDatabaseProbe(): Promise<DatabaseProbe> {
  const startedAt = Date.now()
  try {
    await query('SELECT 1 AS ok')
    return {
      status: 'ok',
      latencyMs: roundNumber(Math.max(Date.now() - startedAt, 0)),
      checkedAt: new Date().toISOString(),
    }
  } catch (error: unknown) {
    console.error('Production readiness database probe failed:', error)
    return {
      status: 'unavailable',
      latencyMs: roundNumber(Math.max(Date.now() - startedAt, 0)),
      checkedAt: new Date().toISOString(),
      code:
        isDatabaseUnavailableError(error) && !isNonexistentDatabaseError(error)
          ? 'DB_UNAVAILABLE'
          : 'DB_PROBE_FAILED',
    }
  }
}

async function runSchemaMigrationsProbe(
  databaseReachable: boolean,
): Promise<SchemaMigrationsProbe> {
  const startedAt = Date.now()
  if (!databaseReachable) {
    return {
      status: 'unavailable',
      latencyMs: 0,
      appliedCount: null,
      latestMigration: null,
      latestExecutedAt: null,
      code: 'DB_UNAVAILABLE',
    }
  }
  try {
    const result = await query<SchemaMigrationStateRow>(
      SCHEMA_MIGRATIONS_STATE_SQL,
    )
    const row = result.rows[0]
    return {
      status: 'ok',
      latencyMs: roundNumber(Math.max(Date.now() - startedAt, 0)),
      appliedCount: toCount(row?.applied_count),
      latestMigration:
        typeof row?.latest_migration === 'string' ? row.latest_migration : null,
      latestExecutedAt: toIsoTimestamp(row?.latest_executed_at) || null,
    }
  } catch (error: unknown) {
    console.error('Production readiness schema_migrations probe failed:', error)
    return {
      status: 'unavailable',
      latencyMs: roundNumber(Math.max(Date.now() - startedAt, 0)),
      appliedCount: null,
      latestMigration: null,
      latestExecutedAt: null,
      code: isDatabaseUnavailableError(error)
        ? 'DB_UNAVAILABLE'
        : 'SCHEMA_MIGRATIONS_UNAVAILABLE',
    }
  }
}

export const GET: APIRoute = async ({ request }) => {
  const session = await getSession(request)
  if (!session?.user) {
    return auditJsonResponse({ error: 'Authentication required' }, 401)
  }
  if (!hasAdminRole(session)) {
    return auditJsonResponse({ error: 'Forbidden' }, 403)
  }

  const database = await runDatabaseProbe()
  const schemaMigrations = await runSchemaMigrationsProbe(
    database.status === 'ok',
  )
  const degraded = database.status !== 'ok' || schemaMigrations.status !== 'ok'
  const uptimeSeconds = roundNumber(process.uptime())

  const body = {
    status: degraded ? 'degraded' : 'ready',
    timestamp: new Date().toISOString(),
    uptimeSeconds,
    probes: {
      database,
      schemaMigrations,
      environment: probeEnvironment(),
    },
    buildManifest: buildBuildManifest(),
  }

  if (degraded) {
    return auditJsonResponse(body, 503, {
      'Retry-After': AUDIT_RETRY_AFTER_SECONDS,
    })
  }
  return auditJsonResponse(body, 200)
}
