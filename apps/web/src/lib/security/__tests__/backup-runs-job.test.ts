/// <reference types="node" />
/* @vitest-environment node */
import { spawnSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { afterEach, describe, expect, it } from 'vitest'

const REPO_ROOT = path.resolve(process.cwd())
const SCRIPT_DIR = path.join(REPO_ROOT, 'scripts/backup')
const DB_BACKUP_SCRIPT = path.join(SCRIPT_DIR, 'db-backup.mjs')
const VERIFY_SCRIPT = path.join(SCRIPT_DIR, 'verify-backup.mjs')

type JsonObject = Record<string, unknown>

interface CryptoModule {
  encryptBackupPayload: (
    plaintext: Buffer,
    key: Buffer,
  ) => { envelope: Buffer; iv: string; algorithm: string }
  decryptBackupPayload: (envelope: Buffer, key: Buffer) => Buffer
  sha256Hex: (data: Buffer | string) => string
}

interface ConfigModule {
  parseEncryptionKey: (raw: string | undefined) => Buffer | null
  resolveBackupConfig: (env: Record<string, string | undefined>) => {
    ok: boolean
    code?: string
    missing?: string[]
    config?: {
      db: {
        host: string
        port: number
        database: string
        user: string
        password: string
      }
      encryptionKey: Buffer
      encryptionKeyId: string
      storage: { provider: string; options: Record<string, unknown> }
    }
  }
  resolveStorageConfig: (env: Record<string, string | undefined>) => {
    ok: boolean
    code?: string
    missing?: string[]
    provider: string | null
    options?: Record<string, unknown>
  }
}

interface StorageModule {
  createStorageAdapter: (storage: {
    provider: string
    options: Record<string, unknown>
  }) => Promise<{
    name: string
    put: (key: string, bytes: Buffer) => Promise<void>
    get: (key: string) => Promise<Buffer>
    delete: (key: string) => Promise<void>
  }>
}

async function loadModule<T>(filename: string): Promise<T> {
  return (await import(
    pathToFileURL(path.join(SCRIPT_DIR, filename)).href
  )) as T
}

function buildEnv(
  overrides: Record<string, string | undefined>,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env['PATH'] ?? '',
    HOME: process.env['HOME'] ?? '',
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined) env[key] = value
  }
  return env
}

function runScript(
  script: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): ReturnType<typeof spawnSync> {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: REPO_ROOT,
    env,
    encoding: 'utf8',
    timeout: 60_000,
  })
}

function lastStderrJson(result: ReturnType<typeof spawnSync>): JsonObject {
  const line = (result.stderr as string).trim().split('\n').at(-1)
  return JSON.parse(line ?? '{}') as JsonObject
}

function lastStdoutJson(result: ReturnType<typeof spawnSync>): JsonObject {
  const line = (result.stdout as string)
    .trim()
    .split('\n')
    .filter((entry) => entry.trim().length > 0)
    .at(-1)
  return JSON.parse(line ?? '{}') as JsonObject
}

function dbEnv(): Record<string, string | undefined> {
  return {
    DB_HOST: process.env['DB_HOST'] ?? '/var/run/postgresql',
    DB_PORT: process.env['DB_PORT'] ?? '5432',
    DB_NAME: process.env['DB_NAME'],
    DB_USER: process.env['DB_USER'] ?? 'vivi',
    DB_PASSWORD: process.env['DB_PASSWORD'] ?? '',
    DB_SSL_MODE: 'disable',
  }
}

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('backup encryption envelope', () => {
  it('round-trips AES-256-GCM with a random 12-byte IV and rejects tampering', async () => {
    const crypto = await loadModule<CryptoModule>('crypto.mjs')
    const key = randomBytes(32)
    const plaintext = Buffer.from('synthetic pg_dump payload bytes')

    const first = crypto.encryptBackupPayload(plaintext, key)
    const second = crypto.encryptBackupPayload(plaintext, key)

    expect(first.algorithm).toBe('aes-256-gcm')
    expect(first.iv).toMatch(/^[0-9a-f]{24}$/)
    expect(first.iv).not.toBe(second.iv)
    expect(first.envelope.subarray(0, 4).toString('ascii')).toBe('PBK1')
    expect(first.envelope.equals(second.envelope)).toBe(false)
    expect(
      crypto.decryptBackupPayload(first.envelope, key).equals(plaintext),
    ).toBe(true)
    expect(crypto.sha256Hex(plaintext)).toBe(crypto.sha256Hex(plaintext))
    expect(crypto.sha256Hex(plaintext)).toMatch(/^[0-9a-f]{64}$/)

    const tampered = Buffer.from(first.envelope)
    tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 0xff
    expect(() => crypto.decryptBackupPayload(tampered, key)).toThrow()

    const wrongKey = randomBytes(32)
    expect(() =>
      crypto.decryptBackupPayload(first.envelope, wrongKey),
    ).toThrow()
  })
})

describe('backup configuration resolution', () => {
  it('accepts a 64-hex key, a base64 32-byte key, and rejects malformed keys', async () => {
    const config = await loadModule<ConfigModule>('backup-config.mjs')
    const key = randomBytes(32)

    expect(config.parseEncryptionKey(key.toString('hex'))?.length).toBe(32)
    expect(config.parseEncryptionKey(key.toString('base64'))?.length).toBe(32)
    expect(config.parseEncryptionKey(undefined)).toBeNull()
    expect(config.parseEncryptionKey('short')).toBeNull()
    expect(config.parseEncryptionKey('z'.repeat(64))).toBeNull()
  })

  it('fails closed with stable codes when key or storage config is missing', async () => {
    const config = await loadModule<ConfigModule>('backup-config.mjs')
    const key = 'a'.repeat(64)

    const missingKey = config.resolveBackupConfig({
      BACKUP_STORAGE_PROVIDER: 'local',
      BACKUP_LOCAL_DIR: '/tmp/backup',
    })
    expect(missingKey.ok).toBe(false)
    expect(missingKey.code).toBe('BACKUP_ENCRYPTION_KEY_MISSING')
    expect(missingKey.missing).toEqual(['BACKUP_ENCRYPTION_KEY'])

    const invalidKey = config.resolveBackupConfig({
      BACKUP_ENCRYPTION_KEY: 'not-a-key',
      BACKUP_STORAGE_PROVIDER: 'local',
      BACKUP_LOCAL_DIR: '/tmp/backup',
    })
    expect(invalidKey.ok).toBe(false)
    expect(invalidKey.code).toBe('BACKUP_ENCRYPTION_KEY_INVALID')

    const missingStorage = config.resolveBackupConfig({
      BACKUP_ENCRYPTION_KEY: key,
    })
    expect(missingStorage.ok).toBe(false)
    expect(missingStorage.code).toBe('BACKUP_NOT_CONFIGURED')
    expect(missingStorage.missing).toContain('BACKUP_STORAGE_PROVIDER')

    const missingLocalDir = config.resolveBackupConfig({
      BACKUP_ENCRYPTION_KEY: key,
      BACKUP_STORAGE_PROVIDER: 'local',
    })
    expect(missingLocalDir.ok).toBe(false)
    expect(missingLocalDir.code).toBe('BACKUP_NOT_CONFIGURED')
    expect(missingLocalDir.missing).toContain('BACKUP_LOCAL_DIR')
  })

  it('refuses local storage in production unless BACKUP_ALLOW_LOCAL=1', async () => {
    const config = await loadModule<ConfigModule>('backup-config.mjs')
    const base = {
      BACKUP_ENCRYPTION_KEY: 'a'.repeat(64),
      BACKUP_STORAGE_PROVIDER: 'local',
      BACKUP_LOCAL_DIR: '/tmp/backup',
      NODE_ENV: 'production',
      DB_HOST: '/var/run/postgresql',
      DB_PORT: '5432',
      DB_NAME: 'backup_test',
      DB_USER: 'vivi',
    }

    const refused = config.resolveBackupConfig(base)
    expect(refused.ok).toBe(false)
    expect(refused.code).toBe('BACKUP_NOT_CONFIGURED')
    expect(refused.missing).toContain('BACKUP_ALLOW_LOCAL')

    const allowed = config.resolveBackupConfig({
      ...base,
      BACKUP_ALLOW_LOCAL: '1',
    })
    expect(allowed.ok).toBe(true)
    expect(allowed.config?.storage.provider).toBe('local')
  })

  it('validates s3, gcs, and azure storage configuration without logging secrets', async () => {
    const config = await loadModule<ConfigModule>('backup-config.mjs')
    const key = 'a'.repeat(64)

    const s3Missing = config.resolveStorageConfig({
      BACKUP_STORAGE_PROVIDER: 's3',
    })
    expect(s3Missing.ok).toBe(false)
    expect(s3Missing.missing).toContain('BACKUP_S3_BUCKET')

    const s3 = config.resolveBackupConfig({
      BACKUP_ENCRYPTION_KEY: key,
      BACKUP_STORAGE_PROVIDER: 's3',
      BACKUP_S3_BUCKET: 'backup-bucket',
      BACKUP_S3_REGION: 'us-east-2',
      DB_HOST: '/var/run/postgresql',
      DB_NAME: 'backup_test',
      DB_USER: 'vivi',
    })
    expect(s3.ok).toBe(true)
    expect(s3.config?.storage.provider).toBe('s3')
    expect(JSON.stringify(s3.config?.storage.options)).not.toContain(key)

    const gcsMissing = config.resolveStorageConfig({
      BACKUP_STORAGE_PROVIDER: 'gcs',
    })
    expect(gcsMissing.ok).toBe(false)
    expect(gcsMissing.missing).toContain('BACKUP_GCS_BUCKET')

    const gcs = config.resolveBackupConfig({
      BACKUP_ENCRYPTION_KEY: key,
      BACKUP_STORAGE_PROVIDER: 'gcs',
      BACKUP_GCS_BUCKET: 'backup-bucket',
      DB_HOST: '/var/run/postgresql',
      DB_NAME: 'backup_test',
      DB_USER: 'vivi',
    })
    expect(gcs.ok).toBe(true)
    expect(gcs.config?.storage.provider).toBe('gcs')

    const azureMissing = config.resolveStorageConfig({
      BACKUP_STORAGE_PROVIDER: 'azure',
    })
    expect(azureMissing.ok).toBe(false)
    expect(azureMissing.missing).toContain('BACKUP_AZURE_CONTAINER')

    const azure = config.resolveBackupConfig({
      BACKUP_ENCRYPTION_KEY: key,
      BACKUP_STORAGE_PROVIDER: 'azure',
      BACKUP_AZURE_CONTAINER: 'backup-container',
      BACKUP_AZURE_CONNECTION_STRING: 'UseDevelopmentStorage=true',
      DB_HOST: '/var/run/postgresql',
      DB_NAME: 'backup_test',
      DB_USER: 'vivi',
    })
    expect(azure.ok).toBe(true)
    expect(azure.config?.storage.provider).toBe('azure')
  })
})

describe('local backup storage adapter', () => {
  it('stores, retrieves, and deletes ciphertext without escaping the base directory', async () => {
    const storage = await loadModule<StorageModule>('storage.mjs')
    const directory = makeTempDir('pilot-truth-storage-')
    const adapter = await storage.createStorageAdapter({
      provider: 'local',
      options: { directory },
    })

    expect(adapter.name).toBe('local')
    const bytes = Buffer.from('ciphertext-bytes')
    await adapter.put('backups/2026/12/run.dump.enc', bytes)
    expect(
      existsSync(path.join(directory, 'backups/2026/12/run.dump.enc')),
    ).toBe(true)
    expect(
      (await adapter.get('backups/2026/12/run.dump.enc')).equals(bytes),
    ).toBe(true)
    await expect(adapter.put('../escape.enc', bytes)).rejects.toThrow()
    await expect(adapter.put('/absolute.enc', bytes)).rejects.toThrow()
    await adapter.delete('backups/2026/12/run.dump.enc')
    expect(
      existsSync(path.join(directory, 'backups/2026/12/run.dump.enc')),
    ).toBe(false)
  })
})

describe('backup job scripts fail closed on missing configuration', () => {
  it('db-backup exits 2 BACKUP_ENCRYPTION_KEY_MISSING and writes nothing when the key is unset', () => {
    const backupDir = makeTempDir('pilot-truth-backup-missing-key-')
    const result = runScript(
      DB_BACKUP_SCRIPT,
      [],
      buildEnv({
        ...dbEnv(),
        BACKUP_STORAGE_PROVIDER: 'local',
        BACKUP_LOCAL_DIR: backupDir,
      }),
    )

    expect(result.status).toBe(2)
    expect(result.stdout).toBe('')
    const payload = lastStderrJson(result)
    expect(payload['code']).toBe('BACKUP_ENCRYPTION_KEY_MISSING')
    expect(payload['missing']).toContain('BACKUP_ENCRYPTION_KEY')
    expect(readdirSync(backupDir)).toEqual([])
  })

  it('db-backup exits 2 BACKUP_NOT_CONFIGURED when storage is unset', () => {
    const result = runScript(
      DB_BACKUP_SCRIPT,
      [],
      buildEnv({
        ...dbEnv(),
        BACKUP_ENCRYPTION_KEY: 'a'.repeat(64),
      }),
    )

    expect(result.status).toBe(2)
    const payload = lastStderrJson(result)
    expect(payload['code']).toBe('BACKUP_NOT_CONFIGURED')
    expect(payload['missing']).toContain('BACKUP_STORAGE_PROVIDER')
  })

  it('db-backup exits 2 BACKUP_ENCRYPTION_KEY_INVALID for a malformed key', () => {
    const backupDir = makeTempDir('pilot-truth-backup-invalid-key-')
    const result = runScript(
      DB_BACKUP_SCRIPT,
      [],
      buildEnv({
        ...dbEnv(),
        BACKUP_ENCRYPTION_KEY: 'not-a-valid-key',
        BACKUP_STORAGE_PROVIDER: 'local',
        BACKUP_LOCAL_DIR: backupDir,
      }),
    )

    expect(result.status).toBe(2)
    const payload = lastStderrJson(result)
    expect(payload['code']).toBe('BACKUP_ENCRYPTION_KEY_INVALID')
    expect(readdirSync(backupDir)).toEqual([])
  })

  it('verify-backup exits 2 BACKUP_ENCRYPTION_KEY_MISSING when the key is unset', () => {
    const backupDir = makeTempDir('pilot-truth-verify-missing-key-')
    const result = runScript(
      VERIFY_SCRIPT,
      [],
      buildEnv({
        ...dbEnv(),
        BACKUP_STORAGE_PROVIDER: 'local',
        BACKUP_LOCAL_DIR: backupDir,
      }),
    )

    expect(result.status).toBe(2)
    expect(result.stdout).toBe('')
    const payload = lastStderrJson(result)
    expect(payload['code']).toBe('BACKUP_ENCRYPTION_KEY_MISSING')
  })
})

const liveSqlEnabled =
  process.env['BACKUP_SQL_TEST'] === '1' && Boolean(process.env['DB_NAME'])

describe.skipIf(!liveSqlEnabled)(
  'backup and verify jobs against a migrated disposable database',
  () => {
    it('dumps, encrypts, stores, records checksum/size, verifies, and reports tamper failure', async () => {
      const { Client } = await import('pg')
      const client = new Client({
        host: process.env['DB_HOST'] ?? '/var/run/postgresql',
        port: Number(process.env['DB_PORT'] ?? '5432'),
        database: process.env['DB_NAME'],
        user: process.env['DB_USER'] ?? 'vivi',
        password: process.env['DB_PASSWORD'] ?? '',
      })
      await client.connect()

      const workspaceId = randomUUID()
      const userId = randomUUID()
      const runId = randomUUID()
      const encryptionKey = randomBytes(32).toString('hex')
      const backupDir = makeTempDir('pilot-truth-backup-live-')
      const scriptEnv = buildEnv({
        ...dbEnv(),
        BACKUP_ENCRYPTION_KEY: encryptionKey,
        BACKUP_ENCRYPTION_KEY_ID: 'validation-1',
        BACKUP_STORAGE_PROVIDER: 'local',
        BACKUP_LOCAL_DIR: backupDir,
      })

      try {
        await client.query(
          `INSERT INTO workspaces (id, name, slug) VALUES ($1, 'Backup Test', $2)`,
          [workspaceId, `backup-test-${workspaceId.slice(0, 8)}`],
        )
        await client.query(
          `INSERT INTO users (id, email, password_hash, role, workspace_id)
           VALUES ($1, $2, 'fixture-only', 'admin', $3)`,
          [userId, `backup-${userId}@example.test`, workspaceId],
        )
        await client.query(
          `INSERT INTO backup_runs (id, workspace_id, requested_by, kind)
           VALUES ($1, $2, $3, 'database')`,
          [runId, workspaceId, userId],
        )

        // Missing key fails closed before claiming the queued run.
        const missingKeyEnv = buildEnv({
          ...dbEnv(),
          BACKUP_STORAGE_PROVIDER: 'local',
          BACKUP_LOCAL_DIR: backupDir,
        })
        const missingKeyRun = runScript(DB_BACKUP_SCRIPT, [], missingKeyEnv)
        expect(missingKeyRun.status).toBe(2)
        expect(lastStderrJson(missingKeyRun)['code']).toBe(
          'BACKUP_ENCRYPTION_KEY_MISSING',
        )
        const queuedAfterRefusal = await client.query<{ status: string }>(
          `SELECT status FROM backup_runs WHERE id = $1`,
          [runId],
        )
        expect(queuedAfterRefusal.rows[0]?.status).toBe('queued')
        expect(readdirSync(backupDir)).toEqual([])

        const backupResult = runScript(DB_BACKUP_SCRIPT, [], scriptEnv)
        expect(backupResult.status).toBe(0)
        expect(backupResult.stdout as string).not.toContain(encryptionKey)
        expect(backupResult.stderr as string).not.toContain(encryptionKey)
        const backupSummary = lastStdoutJson(backupResult)
        expect(backupSummary['runId']).toBe(runId)
        expect(backupSummary['status']).toBe('succeeded')
        expect(backupSummary['storageProvider']).toBe('local')
        expect(backupSummary['sha256']).toMatch(/^[0-9a-f]{64}$/)

        const stored = await client.query<{
          status: string
          storage_provider: string | null
          storage_key: string | null
          encryption_key_id: string | null
          encryption_iv: string | null
          size_bytes: string | number | null
          plaintext_size_bytes: string | number | null
          sha256: string | null
          verification: string
          error_code: string | null
          started_at: Date | null
          completed_at: Date | null
        }>(
          `SELECT status, storage_provider, storage_key, encryption_key_id,
                  encryption_iv, size_bytes, plaintext_size_bytes, sha256,
                  verification, error_code, started_at, completed_at
             FROM backup_runs
            WHERE id = $1`,
          [runId],
        )
        const row = stored.rows[0]
        expect(row?.status).toBe('succeeded')
        expect(row?.storage_provider).toBe('local')
        expect(row?.encryption_key_id).toBe('validation-1')
        expect(row?.encryption_iv).toMatch(/^[0-9a-f]{24}$/)
        expect(row?.sha256).toBe(backupSummary['sha256'])
        expect(Number(row?.size_bytes)).toBeGreaterThan(0)
        expect(Number(row?.plaintext_size_bytes)).toBeGreaterThan(0)
        expect(Number(row?.size_bytes)).toBe(
          Number(row?.plaintext_size_bytes) + 32,
        )
        expect(row?.verification).toBe('pending')
        expect(row?.error_code).toBeNull()
        expect(row?.started_at).not.toBeNull()
        expect(row?.completed_at).not.toBeNull()
        expect(row?.storage_key).toBe(
          `backups/${new Date().getUTCFullYear()}/${String(new Date().getUTCMonth() + 1).padStart(2, '0')}/${runId}.dump.enc`,
        )
        const artifactPath = path.join(backupDir, row?.storage_key ?? '')
        expect(existsSync(artifactPath)).toBe(true)
        expect(statSync(artifactPath).size).toBe(Number(row?.size_bytes))
        expect(readdirSync(backupDir)).toEqual(['backups'])
        const storedFiles = readdirSync(path.dirname(artifactPath))
        expect(storedFiles).toEqual([`${runId}.dump.enc`])

        // Verify fails closed when the key is missing and leaves the row untouched.
        const verifyMissingKey = runScript(
          VERIFY_SCRIPT,
          ['--run-id', runId],
          missingKeyEnv,
        )
        expect(verifyMissingKey.status).toBe(2)
        expect(lastStderrJson(verifyMissingKey)['code']).toBe(
          'BACKUP_ENCRYPTION_KEY_MISSING',
        )
        const stillSucceeded = await client.query<{ status: string }>(
          `SELECT status FROM backup_runs WHERE id = $1`,
          [runId],
        )
        expect(stillSucceeded.rows[0]?.status).toBe('succeeded')

        const verifyResult = runScript(
          VERIFY_SCRIPT,
          ['--run-id', runId],
          scriptEnv,
        )
        expect(verifyResult.status).toBe(0)
        expect(verifyResult.stdout as string).not.toContain(encryptionKey)
        const verifySummary = lastStdoutJson(verifyResult)
        expect(verifySummary['runId']).toBe(runId)
        expect(verifySummary['status']).toBe('verified')
        expect(verifySummary['verification']).toBe('passed')
        expect(verifySummary['checksumMatch']).toBe(true)
        expect(verifySummary['archiveReadable']).toBe(true)

        const verified = await client.query<{
          status: string
          verification: string
          verified_at: Date | null
          verification_detail: JsonObject | null
        }>(
          `SELECT status, verification, verified_at, verification_detail
             FROM backup_runs
            WHERE id = $1`,
          [runId],
        )
        expect(verified.rows[0]?.status).toBe('verified')
        expect(verified.rows[0]?.verification).toBe('passed')
        expect(verified.rows[0]?.verified_at).not.toBeNull()
        expect(verified.rows[0]?.verification_detail).toMatchObject({
          checksumMatch: true,
          archiveReadable: true,
          sizeMatch: true,
        })

        // Tampering with the recorded checksum must fail verification honestly.
        await client.query(`UPDATE backup_runs SET sha256 = $2 WHERE id = $1`, [
          runId,
          '0'.repeat(64),
        ])
        const tamperedResult = runScript(
          VERIFY_SCRIPT,
          ['--run-id', runId],
          scriptEnv,
        )
        expect(tamperedResult.status).toBe(1)
        const tamperedSummary = lastStdoutJson(tamperedResult)
        expect(tamperedSummary['verification']).toBe('failed')
        expect(tamperedSummary['checksumMatch']).toBe(false)
        const failedRow = await client.query<{
          status: string
          verification: string
          verified_at: Date | null
          verification_detail: JsonObject | null
          error_code: string | null
        }>(
          `SELECT status, verification, verified_at, verification_detail, error_code
             FROM backup_runs
            WHERE id = $1`,
          [runId],
        )
        expect(failedRow.rows[0]?.status).toBe('failed')
        expect(failedRow.rows[0]?.verification).toBe('failed')
        expect(failedRow.rows[0]?.verified_at).toBeNull()
        expect(failedRow.rows[0]?.verification_detail).toMatchObject({
          checksumMatch: false,
        })
        expect(failedRow.rows[0]?.error_code).toBe('BACKUP_VERIFICATION_FAILED')
      } finally {
        await client
          .query(`DELETE FROM backup_runs WHERE workspace_id = $1`, [
            workspaceId,
          ])
          .catch(() => {})
        await client
          .query(`DELETE FROM users WHERE id = $1`, [userId])
          .catch(() => {})
        await client
          .query(`DELETE FROM workspaces WHERE id = $1`, [workspaceId])
          .catch(() => {})
        await client.end().catch(() => {})
      }
    })
  },
)
