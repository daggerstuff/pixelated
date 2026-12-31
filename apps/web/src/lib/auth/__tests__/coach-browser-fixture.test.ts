/* @vitest-environment node */

import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { request as httpsRequest } from 'node:https'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../../../..',
)
const scriptPath = path.join(
  repoRoot,
  'scripts/testing/coach-browser-fixture.cjs',
)
const seedPath = path.join(repoRoot, 'scripts/testing/pilot-truth-seed.sql')
const fixturePassword = 'fixture-password'

interface FixtureUser {
  sub: string
  email: string
  permissions: string[]
  role: string
  workspaceId: string
}

function reservePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (!address || typeof address === 'string') {
        server.close(() => reject(new Error('No port assigned')))
        return
      }
      const { port } = address
      server.close(() => resolve(port))
    })
  })
}

function isFixtureUser(value: unknown): value is FixtureUser {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as Record<string, unknown>
  const permissions = candidate['permissions']
  return (
    typeof candidate['sub'] === 'string' &&
    typeof candidate['email'] === 'string' &&
    Array.isArray(permissions) &&
    permissions.every((permission) => typeof permission === 'string') &&
    typeof candidate['role'] === 'string' &&
    typeof candidate['workspaceId'] === 'string'
  )
}

function requestJson(
  port: number,
  ca: string,
  pathname: string,
  options: {
    method?: string
    headers?: Record<string, string>
    body?: string
  } = {},
): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      {
        host: '127.0.0.1',
        port,
        path: pathname,
        method: options.method ?? 'GET',
        headers: options.headers,
        ca,
      },
      (res) => {
        let raw = ''
        res.setEncoding('utf8')
        res.on('data', (chunk: string) => {
          raw += chunk
        })
        res.on('end', () => {
          try {
            resolve({
              status: res.statusCode ?? 0,
              body: JSON.parse(raw) as unknown,
            })
          } catch (error) {
            reject(
              error instanceof Error
                ? error
                : new Error('Invalid JSON response'),
            )
          }
        })
      },
    )
    req.on('error', reject)
    if (options.body) req.write(options.body)
    req.end()
  })
}

describe('scripts/testing/coach-browser-fixture.cjs', () => {
  let child: ReturnType<typeof spawn> | undefined
  let dir = ''
  let ca = ''
  let identityPort = 0
  let tokens: string[] = []

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'coach-browser-fixture-test-'))
    const keyPath = path.join(dir, 'key')
    const certPath = path.join(dir, 'cert')
    const generated = spawnSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-days',
        '1',
        '-subj',
        '/CN=localhost',
        '-addext',
        'subjectAltName=IP:127.0.0.1',
        '-keyout',
        keyPath,
        '-out',
        certPath,
      ],
      { encoding: 'utf8' },
    )
    if (generated.status !== 0) {
      throw new Error(`openssl failed: ${generated.stderr}`)
    }
    ca = readFileSync(certPath, 'utf8')
    identityPort = await reservePort()
    const coachPort = await reservePort()
    child = spawn(process.execPath, [scriptPath, dir], {
      cwd: repoRoot,
      env: {
        ...process.env,
        FIXTURE_IDENTITY_PORT: String(identityPort),
        FIXTURE_COACH_PORT: String(coachPort),
        FIXTURE_TTL_SECONDS: '120',
        FIXTURE_PASSWORD: fixturePassword,
      },
      stdio: 'ignore',
    })
    const tokensPath = path.join(dir, 'tokens')
    const deadline = Date.now() + 10000
    let raw = ''
    while (Date.now() < deadline) {
      if (child.exitCode !== null) {
        throw new Error(
          `Identity fixture exited early with code ${child.exitCode}`,
        )
      }
      try {
        raw = readFileSync(tokensPath, 'utf8')
        if (raw.length > 0) break
      } catch {
        // fixture has not written the token file yet
      }
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    const parsed = JSON.parse(raw) as unknown
    if (
      !Array.isArray(parsed) ||
      !parsed.every((token) => typeof token === 'string')
    ) {
      throw new Error('Fixture did not write a token array')
    }
    tokens = parsed
  })

  afterAll(async () => {
    if (child?.exitCode === null) {
      child.kill('SIGTERM')
      await new Promise<void>((resolve) => {
        if (!child) {
          resolve()
          return
        }
        child.once('exit', () => resolve())
        setTimeout(() => {
          if (child?.exitCode === null) child.kill('SIGKILL')
          resolve()
        }, 2000)
      })
    }
    if (dir) rmSync(dir, { recursive: true, force: true })
  })

  const fetchUsers = async (): Promise<FixtureUser[]> => {
    const users: FixtureUser[] = []
    for (const token of tokens) {
      const response = await requestJson(identityPort, ca, '/userinfo', {
        headers: { Authorization: `Bearer ${token}` },
      })
      expect(response.status).toBe(200)
      expect(isFixtureUser(response.body)).toBe(true)
      if (isFixtureUser(response.body)) users.push(response.body)
    }
    return users
  }

  it('mints 22 unique identities across five roles and eight workspaces with 0600 files', async () => {
    expect(tokens).toHaveLength(22)
    expect(new Set(tokens).size).toBe(22)
    const users = await fetchUsers()
    expect(users).toHaveLength(22)
    expect(new Set(users.map((user) => user.role))).toEqual(
      new Set(['trainee', 'faculty', 'admin', 'therapist', 'patient']),
    )
    expect(new Set(users.map((user) => user.workspaceId)).size).toBe(8)
    expect(statSync(path.join(dir, 'tokens')).mode & 0o777).toBe(0o600)
    expect(statSync(path.join(dir, 'bearer')).mode & 0o777).toBe(0o600)
  })

  it('mints identity 21 as a therapist and keeps patient identities 8 and 12', async () => {
    const users = await fetchUsers()
    expect(users[21]?.email).toBe('export-browser-subject@example.invalid')
    expect(users[21]?.role).toBe('therapist')
    expect(users[21]?.permissions).toEqual(['therapist'])
    for (const index of [8, 12]) {
      expect(users[index]?.role).toBe('patient')
      expect(users[index]?.permissions).toEqual(['patient'])
    }
  })

  it('keeps the pilot-truth seed mapped to the same identity 21 therapist user', () => {
    const seed = readFileSync(seedPath, 'utf8')
    expect(seed).toContain(
      "'00000000-0000-4000-8000-0000000000a6','fresh-trainee@example.invalid','not-used','therapist',true,'00000000-0000-0000-0000-000000000001'",
    )
    expect(seed).toMatch(
      /UPDATE auth_accounts SET user_id='00000000-0000-4000-8000-0000000000a6'\s+WHERE id='auth0\|fixture-export-browser-subject';/,
    )
    expect(seed).toContain(
      "'00000000-0000-4000-8000-0000000000c8','export-browser-subject@example.invalid','not-used','patient',true,'00000000-0000-4000-8000-000000000005'",
    )
  })

  it('issues a therapist token for identity 21 through the password grant', async () => {
    const body = new URLSearchParams({
      grant_type: 'http://auth0.com/oauth/grant-type/password-realm',
      username: 'export-browser-subject@example.invalid',
      password: fixturePassword,
    }).toString()
    const response = await requestJson(identityPort, ca, '/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    })
    expect(response.status).toBe(200)
    const payload = response.body as Record<string, unknown>
    const accessToken = payload['access_token']
    expect(typeof accessToken).toBe('string')
    if (typeof accessToken !== 'string') return
    const userinfo = await requestJson(identityPort, ca, '/userinfo', {
      headers: { Authorization: `Bearer ${accessToken}` },
    })
    expect(userinfo.status).toBe(200)
    expect(isFixtureUser(userinfo.body)).toBe(true)
    if (isFixtureUser(userinfo.body)) {
      expect(userinfo.body.role).toBe('therapist')
      expect(userinfo.body.email).toBe('export-browser-subject@example.invalid')
    }
  })
})
