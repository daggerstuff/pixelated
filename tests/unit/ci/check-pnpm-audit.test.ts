import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  evaluateAudit,
  extractVulnerabilities,
  hasValidAuditShape,
} from '../../../scripts/utils/check-pnpm-audit.js'

const scriptPath = path.join(
  process.cwd(),
  'scripts',
  'utils',
  'check-pnpm-audit.js',
)

let fixtureRoots: string[] = []

function writeFixture(content: unknown): string {
  const root = mkdtempSync(path.join(tmpdir(), 'pnpm-audit-'))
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

const pnpm12CriticalAndHigh = {
  advisories: {
    '1241332': {
      id: 1241332,
      module_name: 'shell-quote',
      severity: 'critical',
      title: 'shell-quote command injection',
      url: 'https://github.com/advisories/GHSA-test-critical',
      vulnerable_versions: '>=1.8.4 <1.11.0',
      patched_versions: '>=1.11.0',
      findings: [{ version: '1.9.0', paths: ['.>concurrently>shell-quote'] }],
    },
    '1242600': {
      id: 1242600,
      module_name: 'markdown-it',
      severity: 'high',
      title: 'markdown-it quadratic complexity',
      url: 'https://github.com/advisories/GHSA-test-high',
      vulnerable_versions: '<14.3.2',
      patched_versions: '>=14.3.2',
      findings: [
        { version: '14.2.0', paths: ['.>markdownlint-cli>markdown-it'] },
      ],
    },
  },
  metadata: {
    vulnerabilities: { info: 0, low: 0, moderate: 0, high: 1, critical: 1 },
    dependencies: 10,
    devDependencies: 5,
    optionalDependencies: 0,
    totalDependencies: 15,
  },
}

describe('extractVulnerabilities', () => {
  it('reads the pnpm 11 array shape', () => {
    const vulnerabilities = extractVulnerabilities({
      vulnerabilities: [
        {
          id: 'CVE-2026-1',
          severity: 'high',
          title: 'Example advisory',
          module_name: 'example-package',
          url: 'https://example.test/advisory',
        },
      ],
    })

    expect(vulnerabilities).toHaveLength(1)
    expect(vulnerabilities[0]).toMatchObject({
      id: 'CVE-2026-1',
      severity: 'high',
      module_name: 'example-package',
    })
  })

  it('reads the pnpm 11 object shape keyed by package name', () => {
    const vulnerabilities = extractVulnerabilities({
      vulnerabilities: {
        'example-package': {
          severity: 'moderate',
          title: 'Example advisory',
          cves: ['CVE-2026-2'],
          via: [{ url: 'https://example.test/via' }],
        },
      },
    })

    expect(vulnerabilities).toHaveLength(1)
    expect(vulnerabilities[0]).toMatchObject({
      id: 'CVE-2026-2',
      severity: 'moderate',
      module_name: 'example-package',
      url: 'https://example.test/via',
    })
  })

  it('reads pnpm 12 advisories without counting metadata aggregates', () => {
    const vulnerabilities = extractVulnerabilities(pnpm12CriticalAndHigh)

    expect(vulnerabilities).toHaveLength(2)
    expect(
      vulnerabilities.map((v) => v.severity).sort((a, b) => a.localeCompare(b)),
    ).toEqual(['critical', 'high'])
    expect(vulnerabilities[0]).toMatchObject({
      module_name: 'shell-quote',
      patched_versions: '>=1.11.0',
      versions: ['1.9.0'],
    })
  })

  it('returns nothing for an empty advisories object', () => {
    expect(
      extractVulnerabilities({
        advisories: {},
        metadata: { vulnerabilities: { high: 0, critical: 0 } },
      }),
    ).toEqual([])
  })

  it('rejects documents that are not an audit payload', () => {
    expect(hasValidAuditShape({})).toBe(false)
    expect(hasValidAuditShape({ error: 'registry unavailable' })).toBe(false)
    expect(hasValidAuditShape({ advisories: {} })).toBe(true)
    expect(hasValidAuditShape({ vulnerabilities: [] })).toBe(true)
  })
})

describe('evaluateAudit', () => {
  it('fails critical and high advisories at the high threshold', () => {
    const result = evaluateAudit(pnpm12CriticalAndHigh, 'high')

    expect(result.vulnerabilities).toHaveLength(2)
    expect(result.failing).toHaveLength(2)
  })

  it('passes moderate-only advisories at the high threshold', () => {
    const result = evaluateAudit(
      {
        advisories: {
          '1': {
            module_name: 'example-package',
            severity: 'moderate',
            title: 'Moderate advisory',
          },
        },
      },
      'high',
    )

    expect(result.vulnerabilities).toHaveLength(1)
    expect(result.failing).toEqual([])
  })

  it('fails closed on unknown severities', () => {
    const result = evaluateAudit(
      {
        advisories: {
          '1': { module_name: 'example-package', title: 'No severity' },
        },
      },
      'high',
    )

    expect(result.failing).toHaveLength(1)
  })
})

describe('check-pnpm-audit CLI', () => {
  it('fails the gate on pnpm 12 critical/high advisories', () => {
    const file = writeFixture(pnpm12CriticalAndHigh)
    const result = runCli(['--fail-on', 'high', file])

    expect(result.status).toBe(1)
    expect(result.stdout).toContain('Total vulnerabilities: 2')
    expect(result.stderr).toContain('shell-quote')
    expect(result.stderr).toContain('markdown-it')
  })

  it('fails the gate on the pnpm 11 shape', () => {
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
    const result = runCli(['--fail-on', 'high', file])

    expect(result.status).toBe(1)
    expect(result.stdout).toContain('Total vulnerabilities: 1')
    expect(result.stderr).toContain('example-package')
  })

  it('passes when advisories are empty', () => {
    const file = writeFixture({
      advisories: {},
      metadata: {
        vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0 },
      },
    })
    const result = runCli(['--fail-on', 'high', file])

    expect(result.status).toBe(0)
    expect(result.stdout).toContain('Total vulnerabilities: 0')
    expect(result.stdout).toContain('No vulnerabilities found.')
  })

  it('passes moderate-only advisories at the high threshold', () => {
    const file = writeFixture({
      advisories: {
        '1': {
          module_name: 'example-package',
          severity: 'moderate',
          title: 'Moderate advisory',
          url: 'https://example.test/moderate',
        },
      },
    })
    const result = runCli(['--fail-on', 'high', file])

    expect(result.status).toBe(0)
    expect(result.stdout).toContain('Total vulnerabilities: 1')
    expect(result.stdout).toContain(
      'No vulnerabilities at or above the threshold.',
    )
  })

  it('fails malformed JSON', () => {
    const file = writeFixture('{not valid json')
    const result = runCli(['--fail-on', 'high', file])

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Error parsing JSON')
  })

  it('fails an unrecognized JSON schema instead of treating it as clean', () => {
    const file = writeFixture({})
    const result = runCli(['--fail-on', 'high', file])

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Unrecognized pnpm audit JSON schema')
    expect(result.stdout).not.toContain('No vulnerabilities')
  })

  it('fails when the audit file is missing', () => {
    const result = runCli([
      '--fail-on',
      'high',
      path.join(tmpdir(), 'does-not-exist-pnpm-audit.json'),
    ])

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('File not found')
  })
})
