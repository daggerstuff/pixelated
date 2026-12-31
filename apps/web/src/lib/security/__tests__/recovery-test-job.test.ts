/// <reference types="node" />
/* @vitest-environment node */
import { spawn, spawnSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { afterEach, describe, expect, it } from 'vitest'

const REPO_ROOT = path.resolve(process.cwd())
const SCRIPT_DIR = path.join(REPO_ROOT, 'scripts/backup')
const DB_BACKUP_SCRIPT = path.join(SCRIPT_DIR, 'db-backup.mjs')
const RECOVERY_SCRIPT = path.join(SCRIPT_DIR, 'recovery-test.mjs')
const RECOVERY_DATABASE_MODULE = path.join(SCRIPT_DIR, 'recovery-database.mjs')

type JsonObject = Record<string, unknown>

interface RecoveryDatabaseModule {
  checksumMatches: unknown
  collectDatabaseChecks: unknown
  createScratchDatabase: unknown
  dropScratchDatabase: unknown
  selectBackupRun: unknown
  runPgRestore: unknown
}

async function loadRecoveryDatabaseModule(): Promise<RecoveryDatabaseModule> {
  return (await import(
    pathToFileURL(RECOVERY_DATABASE_MODULE).href
  )) as RecoveryDatabaseModule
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
    timeout: 120_000,
  })
}

function scriptOutput(value: string | Buffer | null | undefined): string {
  if (typeof value === 'string') return value
  if (value instanceof Uint8Array) return Buffer.from(value).toString('utf8')
  return ''
}

function lastStderrJson(result: {
  stdout?: string | Buffer | null
  stderr?: string | Buffer | null
}): JsonObject {
  const line = scriptOutput(result.stderr).trim().split('\n').at(-1)
  return JSON.parse(line ?? '{}') as JsonObject
}

function lastStdoutJson(result: {
  stdout?: string | Buffer | null
  stderr?: string | Buffer | null
}): JsonObject {
  const line = scriptOutput(result.stdout)
    .trim()
    .split('\n')
    .filter((entry) => entry.trim().length > 0)
    .at(-1)
  return JSON.parse(line ?? '{}') as JsonObject
}

function runScriptAsync(
  script: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], {
      cwd: REPO_ROOT,
      env,
      timeout: 120_000,
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk
    })
    child.on('error', reject)
    child.on('close', (code) => resolve({ status: code, stdout, stderr }))
  })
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

describe('recovery-database module exports', () => {
  it('exports selectBackupRun and runPgRestore alongside the restore helpers', async () => {
    const recoveryDatabase = await loadRecoveryDatabaseModule()

    expect(typeof recoveryDatabase.selectBackupRun).toBe('function')
    expect(typeof recoveryDatabase.runPgRestore).toBe('function')
    expect(typeof recoveryDatabase.checksumMatches).toBe('function')
    expect(typeof recoveryDatabase.collectDatabaseChecks).toBe('function')
    expect(typeof recoveryDatabase.createScratchDatabase).toBe('function')
    expect(typeof recoveryDatabase.dropScratchDatabase).toBe('function')
  })
})

describe('recovery-test job script fail-closed behavior', () => {
  it('has no randomized outcomes or simulated pass/fail literals across scripts/backup/*.mjs', () => {
    const moduleFiles = readdirSync(SCRIPT_DIR)
      .filter((entry) => entry.endsWith('.mjs'))
      .sort()
    expect(moduleFiles.length).toBeGreaterThan(0)
    const violations: string[] = []
    for (const file of moduleFiles) {
      const source = readFileSync(path.join(SCRIPT_DIR, file), 'utf8')
      if (/Math\.random/.test(source)) violations.push(`${file}: Math.random`)
      if (/simulateRecoveryTest/.test(source)) {
        violations.push(`${file}: simulateRecoveryTest`)
      }
      if (/RecoveryTestStatus\.(PASSED|FAILED)/.test(source)) {
        violations.push(`${file}: RecoveryTestStatus literal`)
      }
    }
    expect(violations).toEqual([])
  })

  it('prints usage and exits 0 for --help', () => {
    const result = runScript(RECOVERY_SCRIPT, ['--help'], buildEnv({}))

    expect(result.status).toBe(0)
    expect(result.stdout as string).toContain(
      'Usage: node scripts/backup/recovery-test.mjs',
    )
  })

  it('rejects a malformed --run-id before touching the database', () => {
    const result = runScript(
      RECOVERY_SCRIPT,
      ['--run-id', 'not-a-uuid'],
      buildEnv({}),
    )

    expect(result.status).toBe(2)
    expect(lastStderrJson(result)['code']).toBe(
      'RECOVERY_TEST_INVALID_ARGUMENT',
    )
  })

  it('exits 2 BACKUP_DB_NOT_CONFIGURED when database configuration is missing', () => {
    const result = runScript(RECOVERY_SCRIPT, [], buildEnv({}))

    expect(result.status).toBe(2)
    expect(result.stdout).toBe('')
    const payload = lastStderrJson(result)
    expect(payload['code']).toBe('BACKUP_DB_NOT_CONFIGURED')
    expect(payload['missing']).toEqual(
      expect.arrayContaining(['DB_HOST', 'DB_NAME', 'DB_USER']),
    )
  })
})

const liveSqlEnabled =
  process.env['RECOVERY_TEST_SQL_TEST'] === '1' &&
  Boolean(process.env['DB_NAME'])

function createScratchDatabase(name: string, user: string): boolean {
  const result = spawnSync(
    'sudo',
    ['-n', '-u', 'postgres', 'createdb', '-O', user, name],
    { encoding: 'utf8', timeout: 30_000 },
  )
  return result.status === 0
}

function dropScratchDatabase(name: string): void {
  spawnSync('sudo', ['-n', '-u', 'postgres', 'dropdb', '--if-exists', name], {
    encoding: 'utf8',
    timeout: 30_000,
  })
}

describe.skipIf(!liveSqlEnabled)(
  'recovery-test job against a migrated disposable database',
  () => {
    it('restores a backup into a scratch database, records a real pass/fail row, drops the scratch DB, and folds auth0_config recovery', async () => {
      const { Client } = await import('pg')
      const dbUser = process.env['DB_USER'] ?? 'vivi'
      const client = new Client({
        host: process.env['DB_HOST'] ?? '/var/run/postgresql',
        port: Number(process.env['DB_PORT'] ?? '5432'),
        database: process.env['DB_NAME'],
        user: dbUser,
        password: process.env['DB_PASSWORD'] ?? '',
      })
      await client.connect()

      const workspaceId = randomUUID()
      const userId = randomUUID()
      const backupRunId = randomUUID()
      const recoveryRunId = randomUUID()
      const tamperedRecoveryRunId = randomUUID()
      const auth0MissingRunId = randomUUID()
      const auth0PassRunId = randomUUID()
      const auth0FailRunId = randomUUID()
      const encryptionKey = randomBytes(32).toString('hex')
      const backupDir = makeTempDir('pilot-truth-recovery-backup-')
      const scratchDb = `pilot_truth_recovery_${randomUUID().replaceAll('-', '').slice(0, 8)}`
      const auth0ClientSecret = 'recovery-client-secret-value'

      let auth0Server = createServer((request, response) => {
        if (request.url?.startsWith('/oauth/token')) {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ access_token: 'probe-access-token' }))
          return
        }
        if (request.url?.startsWith('/api/v2/clients')) {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ clients: [] }))
          return
        }
        response.writeHead(404)
        response.end()
      })
      let auth0Fail = false

      const baseScriptEnv = buildEnv({
        ...dbEnv(),
        BACKUP_ENCRYPTION_KEY: encryptionKey,
        BACKUP_ENCRYPTION_KEY_ID: 'validation-1',
        BACKUP_STORAGE_PROVIDER: 'local',
        BACKUP_LOCAL_DIR: backupDir,
      })

      try {
        await client.query(
          `INSERT INTO workspaces (id, name, slug) VALUES ($1, 'Recovery Test', $2)`,
          [workspaceId, `recovery-test-${workspaceId.slice(0, 8)}`],
        )
        await client.query(
          `INSERT INTO users (id, email, password_hash, role, workspace_id)
           VALUES ($1, $2, 'fixture-only', 'admin', $3)`,
          [userId, `recovery-${userId}@example.test`, workspaceId],
        )
        await client.query(
          `INSERT INTO backup_runs (id, workspace_id, requested_by, kind)
           VALUES ($1, $2, $3, 'database')`,
          [backupRunId, workspaceId, userId],
        )

        const backupResult = runScript(DB_BACKUP_SCRIPT, [], baseScriptEnv)
        expect(backupResult.status).toBe(0)
        expect(lastStdoutJson(backupResult)['status']).toBe('succeeded')

        const capability = await client.query<{ can_create: boolean }>(
          `SELECT (rolcreatedb OR rolsuper) AS can_create
             FROM pg_roles
            WHERE rolname = current_user`,
        )
        const canCreate = capability.rows[0]?.can_create ?? false

        await client.query(
          `INSERT INTO recovery_test_runs
             (id, workspace_id, requested_by, kind, backup_run_id)
           VALUES ($1, $2, $3, 'database', $4)`,
          [recoveryRunId, workspaceId, userId, backupRunId],
        )

        if (!canCreate) {
          const unavailableEnv = buildEnv({
            ...dbEnv(),
            BACKUP_ENCRYPTION_KEY: encryptionKey,
            BACKUP_ENCRYPTION_KEY_ID: 'validation-1',
            BACKUP_STORAGE_PROVIDER: 'local',
            BACKUP_LOCAL_DIR: backupDir,
          })
          const unavailableResult = runScript(
            RECOVERY_SCRIPT,
            [],
            unavailableEnv,
          )
          expect(unavailableResult.status).toBe(2)
          expect(lastStderrJson(unavailableResult)['code']).toBe(
            'RECOVERY_TEST_ENVIRONMENT_UNAVAILABLE',
          )
          const stillQueued = await client.query<{ status: string }>(
            `SELECT status FROM recovery_test_runs WHERE id = $1`,
            [recoveryRunId],
          )
          expect(stillQueued.rows[0]?.status).toBe('queued')
        }

        if (!createScratchDatabase(scratchDb, dbUser)) {
          throw new Error(
            `Could not create scratch database ${scratchDb} as postgres`,
          )
        }
        const scratchEnv = buildEnv({
          ...dbEnv(),
          BACKUP_ENCRYPTION_KEY: encryptionKey,
          BACKUP_ENCRYPTION_KEY_ID: 'validation-1',
          BACKUP_STORAGE_PROVIDER: 'local',
          BACKUP_LOCAL_DIR: backupDir,
          RECOVERY_TEST_DB_NAME: scratchDb,
        })

        const recoveryResult = runScript(RECOVERY_SCRIPT, [], scratchEnv)
        expect(recoveryResult.status).toBe(0)
        expect(recoveryResult.stdout as string).not.toContain(encryptionKey)
        expect(recoveryResult.stderr as string).not.toContain(encryptionKey)
        const summary = lastStdoutJson(recoveryResult)
        expect(summary['runId']).toBe(recoveryRunId)
        expect(summary['status']).toBe('passed')
        expect(summary['kind']).toBe('database')

        const passed = await client.query<{
          status: string
          checks: JsonObject | null
          error_code: string | null
          started_at: Date | null
          completed_at: Date | null
        }>(
          `SELECT status, checks, error_code, started_at, completed_at
             FROM recovery_test_runs
            WHERE id = $1`,
          [recoveryRunId],
        )
        const passedRow = passed.rows[0]
        expect(passedRow?.status).toBe('passed')
        expect(passedRow?.error_code).toBeNull()
        expect(passedRow?.started_at).not.toBeNull()
        expect(passedRow?.completed_at).not.toBeNull()
        expect(passedRow?.checks).toMatchObject({
          backupRunId,
          checksumMatch: true,
          sizeMatch: true,
          restore: { succeeded: true },
          schemaMigrations: { match: true },
          tableCount: { match: true },
          scratchDatabaseDropped: true,
        })
        expect(
          (passedRow?.checks?.['schemaMigrations'] as JsonObject | undefined)?.[
            'restored'
          ],
        ).toBe(
          (passedRow?.checks?.['schemaMigrations'] as JsonObject | undefined)?.[
            'source'
          ],
        )
        expect(
          Number(
            (passedRow?.checks?.['tableCount'] as JsonObject | undefined)?.[
              'restored'
            ],
          ),
        ).toBeGreaterThan(0)

        const scratchAfter = await client.query(
          `SELECT 1 FROM pg_database WHERE datname = $1`,
          [scratchDb],
        )
        expect(scratchAfter.rows).toEqual([])

        // Tampering with the recorded checksum must produce an honest failed row
        // and still drop the scratch database.
        const tamperedScratch = `pilot_truth_recovery_${randomUUID().replaceAll('-', '').slice(0, 8)}`
        if (!createScratchDatabase(tamperedScratch, dbUser)) {
          throw new Error(
            `Could not create scratch database ${tamperedScratch} as postgres`,
          )
        }
        await client.query(`UPDATE backup_runs SET sha256 = $2 WHERE id = $1`, [
          backupRunId,
          '0'.repeat(64),
        ])
        await client.query(
          `INSERT INTO recovery_test_runs
             (id, workspace_id, requested_by, kind, backup_run_id)
           VALUES ($1, $2, $3, 'database', $4)`,
          [tamperedRecoveryRunId, workspaceId, userId, backupRunId],
        )
        const tamperedResult = runScript(
          RECOVERY_SCRIPT,
          [],
          buildEnv({
            ...scratchEnv,
            RECOVERY_TEST_DB_NAME: tamperedScratch,
          }),
        )
        expect(tamperedResult.status).toBe(1)
        const tamperedSummary = lastStdoutJson(tamperedResult)
        expect(tamperedSummary['status']).toBe('failed')
        expect(tamperedSummary['kind']).toBe('database')
        const tamperedRow = await client.query<{
          status: string
          checks: JsonObject | null
          error_code: string | null
        }>(
          `SELECT status, checks, error_code
             FROM recovery_test_runs
            WHERE id = $1`,
          [tamperedRecoveryRunId],
        )
        expect(tamperedRow.rows[0]?.status).toBe('failed')
        expect(tamperedRow.rows[0]?.checks).toMatchObject({
          checksumMatch: false,
          scratchDatabaseDropped: true,
        })
        expect(tamperedRow.rows[0]?.error_code).toBeTypeOf('string')
        const tamperedScratchAfter = await client.query(
          `SELECT 1 FROM pg_database WHERE datname = $1`,
          [tamperedScratch],
        )
        expect(tamperedScratchAfter.rows).toEqual([])
        await client.query(`UPDATE backup_runs SET sha256 = $2 WHERE id = $1`, [
          backupRunId,
          lastStdoutJson(backupResult)['sha256'],
        ])

        // Auth0 config recovery fails closed when Auth0 recovery env is unset.
        await client.query(
          `INSERT INTO recovery_test_runs
             (id, workspace_id, requested_by, kind)
           VALUES ($1, $2, $3, 'auth0_config')`,
          [auth0MissingRunId, workspaceId, userId],
        )
        const auth0MissingResult = runScript(
          RECOVERY_SCRIPT,
          [],
          buildEnv({ ...dbEnv() }),
        )
        expect(auth0MissingResult.status).toBe(2)
        expect(lastStderrJson(auth0MissingResult)['code']).toBe(
          'AUTH0_RECOVERY_NOT_CONFIGURED',
        )
        const auth0StillQueued = await client.query<{ status: string }>(
          `SELECT status FROM recovery_test_runs WHERE id = $1`,
          [auth0MissingRunId],
        )
        expect(auth0StillQueued.rows[0]?.status).toBe('queued')

        await new Promise<void>((resolve) => {
          auth0Server.listen(0, '127.0.0.1', () => resolve())
        })
        const port = (auth0Server.address() as AddressInfo).port
        const auth0Env = buildEnv({
          ...dbEnv(),
          AUTH0_RECOVERY_DOMAIN: `http://127.0.0.1:${port}`,
          AUTH0_RECOVERY_CLIENT_ID: 'recovery-client',
          AUTH0_RECOVERY_CLIENT_SECRET: auth0ClientSecret,
        })

        await client.query(
          `INSERT INTO recovery_test_runs
             (id, workspace_id, requested_by, kind)
           VALUES ($1, $2, $3, 'auth0_config')`,
          [auth0PassRunId, workspaceId, userId],
        )
        const auth0PassResult = await runScriptAsync(
          RECOVERY_SCRIPT,
          [],
          auth0Env,
        )
        expect(auth0PassResult.status).toBe(0)
        expect(auth0PassResult.stdout).not.toContain(auth0ClientSecret)
        expect(auth0PassResult.stderr).not.toContain(auth0ClientSecret)
        const auth0PassSummary = lastStdoutJson(auth0PassResult)
        expect(auth0PassSummary['status']).toBe('passed')
        expect(auth0PassSummary['kind']).toBe('auth0_config')
        const auth0PassRow = await client.query<{
          status: string
          checks: JsonObject | null
        }>(`SELECT status, checks FROM recovery_test_runs WHERE id = $1`, [
          auth0PassRunId,
        ])
        expect(auth0PassRow.rows[0]?.status).toBe('passed')
        expect(auth0PassRow.rows[0]?.checks).toMatchObject({
          probe: 'auth0_management',
          ok: true,
        })

        auth0Server.removeAllListeners('request')
        auth0Server.on('request', (_request, response) => {
          auth0Fail = true
          response.writeHead(500, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ error: 'server_error' }))
        })
        await client.query(
          `INSERT INTO recovery_test_runs
             (id, workspace_id, requested_by, kind)
           VALUES ($1, $2, $3, 'auth0_config')`,
          [auth0FailRunId, workspaceId, userId],
        )
        const auth0FailResult = await runScriptAsync(
          RECOVERY_SCRIPT,
          [],
          auth0Env,
        )
        expect(auth0Fail).toBe(true)
        expect(auth0FailResult.status).toBe(1)
        const auth0FailSummary = lastStdoutJson(auth0FailResult)
        expect(auth0FailSummary['status']).toBe('failed')
        expect(auth0FailSummary['errorCode']).toBe(
          'AUTH0_RECOVERY_PROBE_FAILED',
        )
        const auth0FailRow = await client.query<{
          status: string
          checks: JsonObject | null
          error_code: string | null
        }>(
          `SELECT status, checks, error_code
             FROM recovery_test_runs
            WHERE id = $1`,
          [auth0FailRunId],
        )
        expect(auth0FailRow.rows[0]?.status).toBe('failed')
        expect(auth0FailRow.rows[0]?.checks).toMatchObject({
          probe: 'auth0_management',
          ok: false,
        })
        expect(auth0FailRow.rows[0]?.error_code).toBe(
          'AUTH0_RECOVERY_PROBE_FAILED',
        )
      } finally {
        auth0Server.close()
        await new Promise<void>((resolve) => {
          auth0Server.close(() => resolve())
        })
        await client
          .query(`DELETE FROM recovery_test_runs WHERE workspace_id = $1`, [
            workspaceId,
          ])
          .catch(() => {})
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
        dropScratchDatabase(scratchDb)
      }
    })
  },
)
