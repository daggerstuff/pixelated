import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

const scriptPath = path.join(
  process.cwd(),
  'scripts',
  'ci',
  'generate-vuln-comment.js',
)

let fixtureRoots: string[] = []

function writeFixture(content: unknown): string {
  const root = mkdtempSync(path.join(tmpdir(), 'vuln-comment-'))
  fixtureRoots.push(root)
  const filePath = path.join(root, 'audit-results.json')
  writeFileSync(
    filePath,
    typeof content === 'string' ? content : JSON.stringify(content),
  )
  return filePath
}

function runCli(args: string[]) {
  return spawnSync(process.execPath, [scriptPath, ...args], {
    cwd: process.cwd(),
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

describe('generate-vuln-comment CLI', () => {
  it('reports pnpm 12 advisories in the PR comment', () => {
    const file = writeFixture({
      advisories: {
        '1241332': {
          id: 1241332,
          module_name: 'shell-quote',
          severity: 'critical',
          title: 'shell-quote command injection',
          url: 'https://github.com/advisories/GHSA-test-critical',
        },
        '1242600': {
          id: 1242600,
          module_name: 'markdown-it',
          severity: 'high',
          title: 'markdown-it quadratic complexity',
          url: 'https://github.com/advisories/GHSA-test-high',
        },
      },
      metadata: {
        vulnerabilities: { info: 0, low: 0, moderate: 0, high: 1, critical: 1 },
      },
    })

    const result = runCli([file])

    expect(result.status).toBe(0)
    expect(result.stdout).toContain('**Total vulnerabilities:** 2')
    expect(result.stdout).toContain('`shell-quote`')
    expect(result.stdout).toContain('`markdown-it`')
    expect(result.stdout).toContain('High or critical vulnerabilities detected')
  })

  it('reports the pnpm 11 vulnerabilities shape', () => {
    const file = writeFixture({
      vulnerabilities: [
        {
          id: 'CVE-2026-1',
          severity: 'high',
          title: 'Example advisory',
          module_name: 'example-package',
        },
      ],
    })

    const result = runCli([file])

    expect(result.status).toBe(0)
    expect(result.stdout).toContain('**Total vulnerabilities:** 1')
    expect(result.stdout).toContain('`example-package`')
  })

  it('reports no vulnerabilities only when the advisories map is empty', () => {
    const file = writeFixture({
      advisories: {},
      metadata: { vulnerabilities: { high: 0, critical: 0 } },
    })

    const result = runCli([file])

    expect(result.status).toBe(0)
    expect(result.stdout).toContain('No vulnerabilities detected.')
  })

  it('fails malformed JSON', () => {
    const file = writeFixture('{not valid json')
    const result = runCli([file])

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Error parsing JSON')
  })

  it('fails an unrecognized schema instead of reporting it clean', () => {
    const file = writeFixture({})
    const result = runCli([file])

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Unrecognized pnpm audit JSON schema')
    expect(result.stdout).not.toContain('No vulnerabilities detected.')
  })

  it('fails when the audit file is missing', () => {
    const result = runCli([
      path.join(tmpdir(), 'does-not-exist-vuln-comment.json'),
    ])

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Usage:')
  })
})
