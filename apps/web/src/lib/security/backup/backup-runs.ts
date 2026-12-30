import { resolveInternalUserId } from '@/lib/auth/internal-identity'
import type { Session } from '@/lib/auth/session'
import { query } from '@/lib/db'

const BACKUP_RUN_HISTORY_LIMIT = 50

const BACKUP_RUN_COLUMNS = `id, workspace_id, requested_by, kind, status,
  storage_provider, storage_key, encryption_key_id, encryption_algorithm,
  encryption_iv, size_bytes, plaintext_size_bytes, sha256, verification,
  verification_detail, verified_at, error_code, error_message, created_at,
  started_at, completed_at`

const LIST_BACKUP_RUNS_SQL = `SELECT ${BACKUP_RUN_COLUMNS}
  FROM backup_runs
 WHERE workspace_id = $1
 ORDER BY created_at DESC, id DESC
 LIMIT $2`

const INSERT_BACKUP_RUN_SQL = `INSERT INTO backup_runs
  (workspace_id, requested_by, kind)
VALUES ($1, $2, 'database')
RETURNING ${BACKUP_RUN_COLUMNS}`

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

export interface BackupRunPayload {
  id: string
  kind: string
  status: string
  verification: string
  storageProvider: string | null
  storageKey: string | null
  encryptionKeyId: string | null
  encryptionAlgorithm: string
  encryptionIv: string | null
  sizeBytes: number | null
  plaintextSizeBytes: number | null
  sha256: string | null
  verificationDetail: Record<string, unknown> | null
  verifiedAt: string | null
  errorCode: string | null
  errorMessage: string | null
  requestedBy: string | null
  createdAt: string | null
  startedAt: string | null
  completedAt: string | null
}

export interface BackupActor {
  userId: string | null
  workspaceId: string | null
}

type BackupProvider = 'local' | 's3' | 'gcs' | 'azure'

interface BackupStorageConfiguration {
  configured: boolean
  provider: BackupProvider | null
  missing: string[]
}

function toNullableCount(value: unknown): number | null {
  if (value === null || value === undefined) return null
  const parsed = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(parsed) && parsed >= 0 ? Math.trunc(parsed) : null
}

function toIsoOrNull(value: Date | string | null): string | null {
  if (value === null) return null
  const parsed = value instanceof Date ? value : new Date(value)
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString()
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeJsonRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value)
      return isRecord(parsed) ? parsed : null
    } catch {
      return null
    }
  }
  return isRecord(value) ? value : null
}

function mapBackupRunRow(row: BackupRunRow): BackupRunPayload {
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    verification: row.verification,
    storageProvider: row.storage_provider,
    storageKey: row.storage_key,
    encryptionKeyId: row.encryption_key_id,
    encryptionAlgorithm: row.encryption_algorithm,
    encryptionIv: row.encryption_iv,
    sizeBytes: toNullableCount(row.size_bytes),
    plaintextSizeBytes: toNullableCount(row.plaintext_size_bytes),
    sha256: row.sha256,
    verificationDetail: normalizeJsonRecord(row.verification_detail),
    verifiedAt: toIsoOrNull(row.verified_at),
    errorCode: row.error_code,
    errorMessage: row.error_message,
    requestedBy: row.requested_by,
    createdAt: toIsoOrNull(row.created_at),
    startedAt: toIsoOrNull(row.started_at),
    completedAt: toIsoOrNull(row.completed_at),
  }
}

function parseBackupEncryptionKey(raw: string | undefined): Buffer | null {
  const value = (raw ?? '').trim()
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

function resolveBackupStorageConfig(
  env: NodeJS.ProcessEnv = process.env,
): BackupStorageConfiguration {
  const explicitProvider = (env['BACKUP_STORAGE_PROVIDER'] ?? '')
    .trim()
    .toLowerCase()
  const localDir = (env['BACKUP_LOCAL_DIR'] ?? '').trim()
  const providerName = explicitProvider || (localDir ? 'local' : '')
  if (
    providerName !== 'local' &&
    providerName !== 's3' &&
    providerName !== 'gcs' &&
    providerName !== 'azure'
  ) {
    return {
      configured: false,
      provider: null,
      missing: ['BACKUP_STORAGE_PROVIDER'],
    }
  }

  if (providerName === 'local') {
    const missing: string[] = []
    if (!localDir) missing.push('BACKUP_LOCAL_DIR')
    const isProduction =
      (env['NODE_ENV'] ?? '').trim().toLowerCase() === 'production'
    if (isProduction && (env['BACKUP_ALLOW_LOCAL'] ?? '').trim() !== '1') {
      missing.push('BACKUP_ALLOW_LOCAL')
    }
    return { configured: missing.length === 0, provider: 'local', missing }
  }

  if (providerName === 's3') {
    const missing: string[] = []
    if (!(env['BACKUP_S3_BUCKET'] ?? '').trim()) {
      missing.push('BACKUP_S3_BUCKET')
    }
    return { configured: missing.length === 0, provider: 's3', missing }
  }

  if (providerName === 'gcs') {
    const missing: string[] = []
    if (!(env['BACKUP_GCS_BUCKET'] ?? '').trim()) {
      missing.push('BACKUP_GCS_BUCKET')
    }
    return { configured: missing.length === 0, provider: 'gcs', missing }
  }

  const missing: string[] = []
  if (!(env['BACKUP_AZURE_CONTAINER'] ?? '').trim()) {
    missing.push('BACKUP_AZURE_CONTAINER')
  }
  const connectionString = (env['BACKUP_AZURE_CONNECTION_STRING'] ?? '').trim()
  const accountName = (env['BACKUP_AZURE_ACCOUNT_NAME'] ?? '').trim()
  const accountKey = (env['BACKUP_AZURE_ACCOUNT_KEY'] ?? '').trim()
  if (!connectionString && !(accountName && accountKey)) {
    missing.push('BACKUP_AZURE_CONNECTION_STRING')
  }
  return { configured: missing.length === 0, provider: 'azure', missing }
}

export function isBackupConfigured(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    parseBackupEncryptionKey(env['BACKUP_ENCRYPTION_KEY']) !== null &&
    resolveBackupStorageConfig(env).configured
  )
}

export async function resolveBackupActor(
  session: Session | null | undefined,
): Promise<BackupActor> {
  if (!session?.user) return { userId: null, workspaceId: null }
  const userId = await resolveInternalUserId(session.user, {
    propagateDatabaseErrors: true,
  })
  if (!userId) return { userId: null, workspaceId: null }
  const result = await query<{ workspace_id: string | null }>(
    'SELECT workspace_id FROM users WHERE id = $1',
    [userId],
  )
  return {
    userId,
    workspaceId: result.rows[0]?.workspace_id ?? null,
  }
}

export async function listBackupRuns(
  workspaceId: string,
): Promise<BackupRunPayload[]> {
  const result = await query<BackupRunRow>(LIST_BACKUP_RUNS_SQL, [
    workspaceId,
    BACKUP_RUN_HISTORY_LIMIT,
  ])
  return result.rows.map(mapBackupRunRow)
}

export async function enqueueBackupRun(actor: {
  userId: string
  workspaceId: string
}): Promise<BackupRunPayload> {
  const result = await query<BackupRunRow>(INSERT_BACKUP_RUN_SQL, [
    actor.workspaceId,
    actor.userId,
  ])
  const row = result.rows[0]
  if (!row) {
    throw new Error('Backup run insert returned no row')
  }
  return mapBackupRunRow(row)
}
