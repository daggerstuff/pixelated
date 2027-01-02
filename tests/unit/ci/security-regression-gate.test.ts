import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

const sourceScript = path.join(
  process.cwd(),
  'scripts',
  'ci',
  'security-regression-gate.sh',
)

let fixtureRoots: string[] = []

function createRepo(lockfileContent: string | null): string {
  const root = mkdtempSync(path.join(tmpdir(), 'security-regression-gate-'))
  fixtureRoots.push(root)
  const scriptDir = path.join(root, 'scripts', 'ci')
  mkdirSync(scriptDir, { recursive: true })
  cpSync(sourceScript, path.join(scriptDir, 'security-regression-gate.sh'))
  if (lockfileContent !== null) {
    writeFileSync(path.join(root, 'pnpm-lock.yaml'), lockfileContent)
  }
  return root
}

function runGate(root: string) {
  return spawnSync('bash', ['scripts/ci/security-regression-gate.sh'], {
    cwd: root,
    encoding: 'utf8',
    timeout: 30_000,
  })
}

afterEach(() => {
  for (const root of fixtureRoots) {
    rmSync(root, { recursive: true, force: true })
  }
  fixtureRoots = []
})

describe('security-regression-gate.sh', () => {
  it('fails closed when pnpm-lock.yaml is missing', () => {
    const root = createRepo(null)
    const result = runGate(root)

    expect(result.status).toBe(1)
    expect(result.stdout).toContain('missing or unreadable')
  })

  it('fails closed when pnpm-lock.yaml is not a readable file', () => {
    const root = createRepo(null)
    mkdirSync(path.join(root, 'pnpm-lock.yaml'))
    const result = runGate(root)

    expect(result.status).toBe(1)
    expect(result.stdout).toContain('missing or unreadable')
  })

  it('passes a clean lockfile', () => {
    const root = createRepo(
      "lockfileVersion: '9.0'\npackages:\n  react@19.3.0: {}\n",
    )
    const result = runGate(root)

    expect(result.status).toBe(0)
    expect(result.stdout).toContain('Security regression gate passed')
  })

  it('fails when react-router is present in the lockfile', () => {
    const root = createRepo(
      "lockfileVersion: '9.0'\npackages:\n  react-router@7.0.0: {}\n",
    )
    const result = runGate(root)

    expect(result.status).toBe(1)
    expect(result.stdout).toContain('react-router / react-router-dom detected')
  })

  it('fails when react-router-dom is present in the lockfile', () => {
    const root = createRepo(
      "lockfileVersion: '9.0'\npackages:\n  react-router-dom@7.0.0: {}\n",
    )
    const result = runGate(root)

    expect(result.status).toBe(1)
    expect(result.stdout).toContain('react-router / react-router-dom detected')
  })

  it('fails when a remediated vulnerable version is resolved again', () => {
    const root = createRepo(
      "lockfileVersion: '9.0'\npackages:\n  shell-quote@1.9.0: {}\n",
    )
    const result = runGate(root)

    expect(result.status).toBe(1)
    expect(result.stdout).toContain(
      'known-vulnerable lockfile resolution reintroduced: shell-quote@1\\.9\\.0',
    )
  })

  it('does not confuse an override selector with a resolved version', () => {
    const root = createRepo(
      "lockfileVersion: '9.0'\noverrides:\n  semver@6.3.1: 6.3.2\npackages:\n  semver@6.3.2: {}\n",
    )
    const result = runGate(root)

    expect(result.status).toBe(0)
    expect(result.stdout).toContain('Security regression gate passed')
  })
})
