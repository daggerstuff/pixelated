/**
 * Shared configuration resolution for the backup job scripts.
 *
 * All configuration is read from the environment. Resolvers return structured
 * results so callers can fail closed with a stable code and never print
 * secret values.
 */

import path from 'node:path'

const BACKUP_PROVIDERS = new Set(['local', 's3', 'gcs', 'azure'])

export function parseEncryptionKey(raw) {
  const value = typeof raw === 'string' ? raw.trim() : ''
  if (!value) return null
  if (/^[0-9a-fA-F]{64}$/.test(value)) {
    return Buffer.from(value, 'hex')
  }
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/')
  if (/^[A-Za-z0-9+/]+={0,2}$/.test(normalized)) {
    const decoded = Buffer.from(normalized, 'base64')
    if (decoded.length === 32) return decoded
  }
  return null
}

export function resolveEncryptionConfig(env = process.env) {
  const raw = env.BACKUP_ENCRYPTION_KEY
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return {
      ok: false,
      code: 'BACKUP_ENCRYPTION_KEY_MISSING',
      missing: ['BACKUP_ENCRYPTION_KEY'],
    }
  }
  const key = parseEncryptionKey(raw)
  if (!key) {
    return {
      ok: false,
      code: 'BACKUP_ENCRYPTION_KEY_INVALID',
      missing: ['BACKUP_ENCRYPTION_KEY'],
    }
  }
  const keyId = (env.BACKUP_ENCRYPTION_KEY_ID ?? '').trim() || 'default'
  return { ok: true, key, keyId }
}

function normalizePrefix(raw) {
  const value = (raw ?? '').trim().replace(/^\/+/, '')
  if (!value) return ''
  return value.endsWith('/') ? value : `${value}/`
}

export function resolveStorageConfig(env = process.env) {
  const explicitProvider = (env.BACKUP_STORAGE_PROVIDER ?? '')
    .trim()
    .toLowerCase()
  const localDir = (env.BACKUP_LOCAL_DIR ?? '').trim()
  const provider = explicitProvider || (localDir ? 'local' : '')

  if (!provider || !BACKUP_PROVIDERS.has(provider)) {
    return {
      ok: false,
      code: 'BACKUP_NOT_CONFIGURED',
      missing: ['BACKUP_STORAGE_PROVIDER'],
      provider: provider || null,
    }
  }

  if (provider === 'local') {
    const missing = []
    if (!localDir) missing.push('BACKUP_LOCAL_DIR')
    const isProduction =
      (env.NODE_ENV ?? '').trim().toLowerCase() === 'production'
    if (isProduction && (env.BACKUP_ALLOW_LOCAL ?? '').trim() !== '1') {
      missing.push('BACKUP_ALLOW_LOCAL')
    }
    if (missing.length > 0) {
      return { ok: false, code: 'BACKUP_NOT_CONFIGURED', missing, provider }
    }
    return {
      ok: true,
      provider: 'local',
      options: { directory: path.resolve(localDir) },
    }
  }

  if (provider === 's3') {
    const bucket = (env.BACKUP_S3_BUCKET ?? '').trim()
    if (!bucket) {
      return {
        ok: false,
        code: 'BACKUP_NOT_CONFIGURED',
        missing: ['BACKUP_S3_BUCKET'],
        provider,
      }
    }
    const endpoint = (env.BACKUP_S3_ENDPOINT ?? '').trim() || undefined
    return {
      ok: true,
      provider: 's3',
      options: {
        bucket,
        region:
          (
            env.BACKUP_S3_REGION ??
            env.AWS_REGION ??
            env.AWS_DEFAULT_REGION ??
            'us-east-1'
          ).trim() || 'us-east-1',
        endpoint,
        forcePathStyle:
          (env.BACKUP_S3_FORCE_PATH_STYLE ?? '').trim() === '1' ||
          Boolean(endpoint),
        prefix: normalizePrefix(env.BACKUP_S3_PREFIX),
        accessKeyId:
          (
            env.BACKUP_S3_ACCESS_KEY_ID ??
            env.AWS_ACCESS_KEY_ID ??
            ''
          ).trim() || undefined,
        secretAccessKey:
          (
            env.BACKUP_S3_SECRET_ACCESS_KEY ??
            env.AWS_SECRET_ACCESS_KEY ??
            ''
          ).trim() || undefined,
        sessionToken:
          (
            env.BACKUP_S3_SESSION_TOKEN ??
            env.AWS_SESSION_TOKEN ??
            ''
          ).trim() || undefined,
      },
    }
  }

  if (provider === 'gcs') {
    const bucket = (env.BACKUP_GCS_BUCKET ?? '').trim()
    if (!bucket) {
      return {
        ok: false,
        code: 'BACKUP_NOT_CONFIGURED',
        missing: ['BACKUP_GCS_BUCKET'],
        provider,
      }
    }
    let credentials
    const credentialsJson = (env.BACKUP_GCS_CREDENTIALS_JSON ?? '').trim()
    if (credentialsJson) {
      try {
        credentials = JSON.parse(credentialsJson)
      } catch {
        return {
          ok: false,
          code: 'BACKUP_NOT_CONFIGURED',
          missing: ['BACKUP_GCS_CREDENTIALS_JSON'],
          provider,
        }
      }
    }
    const projectId =
      (env.BACKUP_GCS_PROJECT_ID ?? '').trim() ||
      (credentials && typeof credentials.project_id === 'string'
        ? credentials.project_id
        : '') ||
      undefined
    const keyFilename = (env.BACKUP_GCS_KEY_FILENAME ?? '').trim() || undefined
    return {
      ok: true,
      provider: 'gcs',
      options: {
        bucket,
        projectId,
        keyFilename,
        credentials,
        prefix: normalizePrefix(env.BACKUP_GCS_PREFIX),
      },
    }
  }

  const container = (env.BACKUP_AZURE_CONTAINER ?? '').trim()
  const connectionString = (env.BACKUP_AZURE_CONNECTION_STRING ?? '').trim()
  const accountName = (env.BACKUP_AZURE_ACCOUNT_NAME ?? '').trim()
  const accountKey = (env.BACKUP_AZURE_ACCOUNT_KEY ?? '').trim()
  const missing = []
  if (!container) missing.push('BACKUP_AZURE_CONTAINER')
  if (!connectionString && !(accountName && accountKey)) {
    missing.push('BACKUP_AZURE_CONNECTION_STRING')
  }
  if (missing.length > 0) {
    return { ok: false, code: 'BACKUP_NOT_CONFIGURED', missing, provider }
  }
  return {
    ok: true,
    provider: 'azure',
    options: {
      container,
      connectionString: connectionString || undefined,
      accountName: accountName || undefined,
      accountKey: accountKey || undefined,
      endpoint: (env.BACKUP_AZURE_ENDPOINT ?? '').trim() || undefined,
      prefix: normalizePrefix(env.BACKUP_AZURE_PREFIX),
    },
  }
}

function resolveSsl(sslMode, host) {
  const mode = (sslMode ?? '').trim().toLowerCase()
  if (mode === 'disable') return { ssl: false, sslmode: 'disable' }
  if (mode === 'no-verify') {
    return { ssl: { rejectUnauthorized: false }, sslmode: 'require' }
  }
  if (mode) return { ssl: { rejectUnauthorized: true }, sslmode: 'require' }
  const localHosts = new Set([
    'localhost',
    '127.0.0.1',
    '::1',
    '/var/run/postgresql',
  ])
  return localHosts.has(host)
    ? { ssl: false, sslmode: 'disable' }
    : { ssl: { rejectUnauthorized: true }, sslmode: 'require' }
}

export function resolveDbConfig(env = process.env) {
  const databaseUrl = (env.DATABASE_URL ?? '').trim()
  if (databaseUrl) {
    let parsed
    try {
      parsed = new URL(databaseUrl)
    } catch {
      return {
        ok: false,
        code: 'BACKUP_DB_NOT_CONFIGURED',
        missing: ['DATABASE_URL'],
      }
    }
    const database = decodeURIComponent(parsed.pathname.replace(/^\//, ''))
    if (!database) {
      return {
        ok: false,
        code: 'BACKUP_DB_NOT_CONFIGURED',
        missing: ['DATABASE_URL'],
      }
    }
    const sslMode = parsed.searchParams.get('sslmode')
    const ssl = resolveSsl(sslMode, parsed.hostname)
    return {
      ok: true,
      config: {
        host: parsed.hostname,
        port: parsed.port ? Number(parsed.port) : 5432,
        database,
        user: decodeURIComponent(parsed.username),
        password: decodeURIComponent(parsed.password),
        ssl: ssl.ssl,
        sslmode: ssl.sslmode,
        connectionTimeoutMillis: 10_000,
      },
    }
  }

  const host = (env.DB_HOST ?? '').trim()
  const database = (env.DB_NAME ?? '').trim()
  const user = (env.DB_USER ?? '').trim()
  const missing = []
  if (!host) missing.push('DB_HOST')
  if (!database) missing.push('DB_NAME')
  if (!user) missing.push('DB_USER')
  if (missing.length > 0) {
    return { ok: false, code: 'BACKUP_DB_NOT_CONFIGURED', missing }
  }
  const portValue = Number((env.DB_PORT ?? '').trim() || '5432')
  const port =
    Number.isInteger(portValue) && portValue > 0 && portValue <= 65_535
      ? portValue
      : 5432
  const ssl = resolveSsl(env.DB_SSL_MODE, host)
  return {
    ok: true,
    config: {
      host,
      port,
      database,
      user,
      password: env.DB_PASSWORD ?? '',
      ssl: ssl.ssl,
      sslmode: ssl.sslmode,
      connectionTimeoutMillis: 10_000,
    },
  }
}

export function resolveBackupConfig(env = process.env) {
  const encryption = resolveEncryptionConfig(env)
  if (!encryption.ok) {
    return {
      ok: false,
      code: encryption.code,
      missing: encryption.missing,
    }
  }
  const storage = resolveStorageConfig(env)
  if (!storage.ok) {
    return { ok: false, code: storage.code, missing: storage.missing }
  }
  const db = resolveDbConfig(env)
  if (!db.ok) {
    return { ok: false, code: db.code, missing: db.missing }
  }
  return {
    ok: true,
    config: {
      db: db.config,
      encryptionKey: encryption.key,
      encryptionKeyId: encryption.keyId,
      storage: { provider: storage.provider, options: storage.options },
    },
  }
}

export function buildPgClientEnv(dbConfig, baseEnv = process.env) {
  const childEnv = { ...baseEnv }
  delete childEnv.PGSERVICE
  delete childEnv.DATABASE_URL
  // Never hand backup encryption/storage secrets to pg_dump or pg_restore.
  delete childEnv.BACKUP_ENCRYPTION_KEY
  delete childEnv.BACKUP_ENCRYPTION_KEY_ID
  delete childEnv.BACKUP_S3_SECRET_ACCESS_KEY
  delete childEnv.BACKUP_S3_SESSION_TOKEN
  delete childEnv.BACKUP_GCS_CREDENTIALS_JSON
  delete childEnv.BACKUP_AZURE_CONNECTION_STRING
  delete childEnv.BACKUP_AZURE_ACCOUNT_KEY
  childEnv.PGHOST = dbConfig.host
  childEnv.PGPORT = String(dbConfig.port)
  childEnv.PGUSER = dbConfig.user
  childEnv.PGDATABASE = dbConfig.database
  if (dbConfig.password) {
    childEnv.PGPASSWORD = dbConfig.password
  } else {
    delete childEnv.PGPASSWORD
  }
  if (dbConfig.sslmode) {
    childEnv.PGSSLMODE = dbConfig.sslmode
  }
  return childEnv
}
