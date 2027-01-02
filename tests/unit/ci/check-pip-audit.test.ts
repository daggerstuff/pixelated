import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  evaluatePipAudit,
  extractSkippedDependencies,
  extractVulnerabilities,
  validateAuditDocument,
} from '../../../scripts/ci/check-pip-audit.js'

const scriptPath = path.join(
  process.cwd(),
  'scripts',
  'ci',
  'check-pip-audit.js',
)

let fixtureRoots: string[] = []

function writeFixture(content: unknown, name = 'pip-audit.json'): string {
  const root = mkdtempSync(path.join(tmpdir(), 'pip-audit-'))
  fixtureRoots.push(root)
  const filePath = path.join(root, name)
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

const pipAuditRealShape = {
  dependencies: [
    {
      name: 'requests',
      version: '2.31.0',
      vulns: [
        {
          id: 'PYSEC-2026-1873',
          fix_versions: ['2.32.0'],
          aliases: ['GHSA-9wx4-h78v-vm56', 'CVE-2024-35195'],
          description: 'TLS verification may remain disabled.',
        },
      ],
    },
    {
      name: 'safe-package',
      version: '1.0.0',
      vulns: [],
    },
  ],
  fixes: [],
}

describe('validateAuditDocument', () => {
  it('accepts the real pip-audit dependencies/vulns shape', () => {
    expect(validateAuditDocument(pipAuditRealShape)).toEqual({
      valid: true,
      shape: 'dependencies',
    })
  })

  it('accepts the legacy top-level vulnerabilities shape', () => {
    expect(
      validateAuditDocument({
        vulnerabilities: [
          { id: 'CVE-2026-1', severity: 'high', package: 'pkg' },
        ],
      }),
    ).toEqual({ valid: true, shape: 'legacy' })
  })

  it('rejects the old fabricated empty fallback', () => {
    const result = validateAuditDocument({
      dependencies: [],
      vulnerabilities: [],
    })

    expect(result.valid).toBe(false)
    expect(result.reason).toContain('empty')
  })

  it('rejects an empty object and non-object payloads', () => {
    expect(validateAuditDocument({}).valid).toBe(false)
    expect(validateAuditDocument([]).valid).toBe(false)
    expect(validateAuditDocument(null).valid).toBe(false)
  })

  it('rejects dependency records without an id on a vuln', () => {
    const result = validateAuditDocument({
      dependencies: [
        { name: 'pkg', version: '1.0.0', vulns: [{ fix_versions: [] }] },
      ],
    })

    expect(result.valid).toBe(false)
    expect(result.reason).toContain('no id')
  })

  it('accepts a dependency pip-audit skipped with skip_reason and no version', () => {
    const result = validateAuditDocument({
      dependencies: [
        {
          name: 'torchaudio',
          skip_reason:
            'Dependency not found on PyPI and could not be audited: torchaudio (2.11.0+cpu)',
        },
        { name: 'safe-package', version: '1.0.0', vulns: [] },
      ],
      fixes: [],
    })

    expect(result).toEqual({ valid: true, shape: 'dependencies' })
  })

  it('rejects a dependency with neither a version nor a skip_reason', () => {
    const result = validateAuditDocument({
      dependencies: [{ name: 'pkg', vulns: [] }],
    })

    expect(result.valid).toBe(false)
    expect(result.reason).toContain('no version and no skip_reason')
  })
})

describe('extractVulnerabilities', () => {
  it('reads dependencies[].vulns[] with fix versions, aliases and description', () => {
    const vulns = extractVulnerabilities(pipAuditRealShape)

    expect(vulns).toHaveLength(1)
    expect(vulns[0]).toMatchObject({
      id: 'PYSEC-2026-1873',
      package: 'requests',
      version: '2.31.0',
      fix_versions: ['2.32.0'],
      aliases: ['GHSA-9wx4-h78v-vm56', 'CVE-2024-35195'],
      severity: 'unknown',
    })
    expect(vulns[0].description).toContain('TLS verification')
  })

  it('reads the legacy top-level shape with severity', () => {
    const vulns = extractVulnerabilities({
      vulnerabilities: [
        {
          id: 'CVE-2026-1',
          severity: 'moderate',
          package: 'pkg',
          version: '1.0.0',
          fix_versions: ['1.1.0'],
        },
      ],
    })

    expect(vulns).toHaveLength(1)
    expect(vulns[0]).toMatchObject({
      id: 'CVE-2026-1',
      severity: 'moderate',
      package: 'pkg',
      version: '1.0.0',
    })
  })

  it('collapses duplicate advisory records and merges their metadata', () => {
    const vulns = extractVulnerabilities({
      dependencies: [
        {
          name: 'orjson',
          version: '3.12.0',
          vulns: [
            {
              id: 'PYSEC-2026-4406',
              fix_versions: [],
              aliases: ['CVE-2026-120506'],
              description: 'short',
            },
            {
              id: 'PYSEC-2026-4406',
              fix_versions: ['3.12.1'],
              aliases: ['GHSA-x24x-6cph-g679'],
              description: 'a much longer description from the second source',
            },
          ],
        },
      ],
    })

    expect(vulns).toHaveLength(1)
    expect(vulns[0].fix_versions).toEqual(['3.12.1'])
    expect(vulns[0].aliases).toEqual(['CVE-2026-120506', 'GHSA-x24x-6cph-g679'])
    expect(vulns[0].description).toContain('much longer')
  })

  it('reports skipped dependencies separately', () => {
    const skipped = extractSkippedDependencies({
      dependencies: [
        {
          name: 'torchaudio',
          skip_reason: 'not on PyPI',
        },
        { name: 'safe-package', version: '1.0.0', vulns: [] },
      ],
    })

    expect(skipped).toEqual([
      { name: 'torchaudio', skip_reason: 'not on PyPI' },
    ])
  })
})

describe('evaluatePipAudit', () => {
  it('fails every real-shape vulnerability because pip-audit has no severity', () => {
    const result = evaluatePipAudit(pipAuditRealShape, 'high')

    expect(result.vulnerabilities).toHaveLength(1)
    expect(result.failing).toHaveLength(1)
    expect(result.summary.unknown).toBe(1)
  })

  it('still fails unknown severity when the threshold is critical', () => {
    const result = evaluatePipAudit(pipAuditRealShape, 'critical')

    expect(result.failing).toHaveLength(1)
  })

  it('honours severity on legacy records', () => {
    const moderate = evaluatePipAudit(
      {
        vulnerabilities: [
          {
            id: 'CVE-1',
            severity: 'moderate',
            package: 'pkg',
            version: '1.0.0',
          },
        ],
      },
      'high',
    )
    const high = evaluatePipAudit(
      {
        vulnerabilities: [
          { id: 'CVE-1', severity: 'high', package: 'pkg', version: '1.0.0' },
        ],
      },
      'high',
    )

    expect(moderate.failing).toEqual([])
    expect(high.failing).toHaveLength(1)
  })
})

describe('check-pip-audit CLI', () => {
  it('fails on real pip-audit findings and prints package details', () => {
    const file = writeFixture(pipAuditRealShape)
    const result = runCli(['--fail-on', 'high', file])

    expect(result.status).toBe(1)
    expect(result.stdout).toContain('Total vulnerabilities: 1')
    expect(result.stdout).toContain('unknown: 1')
    expect(result.stderr).toContain('requests@2.31.0: PYSEC-2026-1873')
    expect(result.stderr).toContain('fix: 2.32.0')
  })

  it('passes a real audit with dependencies and no vulns', () => {
    const file = writeFixture({
      dependencies: [{ name: 'safe-package', version: '1.0.0', vulns: [] }],
      fixes: [],
    })
    const result = runCli(['--fail-on', 'high', file])

    expect(result.status).toBe(0)
    expect(result.stdout).toContain('Total vulnerabilities: 0')
    expect(result.stdout).toContain('No vulnerabilities found.')
  })

  it('passes a clean audit that also contains a skipped dependency', () => {
    const file = writeFixture({
      dependencies: [
        { name: 'torchaudio', skip_reason: 'Dependency not found on PyPI' },
        { name: 'safe-package', version: '1.0.0', vulns: [] },
      ],
      fixes: [],
    })
    const result = runCli(['--fail-on', 'high', file])

    expect(result.status).toBe(0)
    expect(result.stdout).toContain('Skipped dependencies: 1')
    expect(result.stdout).toContain('torchaudio: Dependency not found on PyPI')
  })

  it('passes below-threshold legacy severities at the high threshold', () => {
    const file = writeFixture({
      vulnerabilities: [
        { id: 'CVE-1', severity: 'moderate', package: 'pkg', version: '1.0.0' },
      ],
    })
    const result = runCli(['--fail-on', 'high', file])

    expect(result.status).toBe(0)
    expect(result.stdout).toContain(
      'No vulnerabilities at or above the threshold.',
    )
  })

  it('fails missing, empty, malformed and schema-invalid files', () => {
    const missing = runCli([
      '--fail-on',
      'high',
      path.join(tmpdir(), 'does-not-exist-pip-audit.json'),
    ])
    const empty = runCli(['--fail-on', 'high', writeFixture('', 'empty.json')])
    const malformed = runCli([
      '--fail-on',
      'high',
      writeFixture('{not valid json', 'malformed.json'),
    ])
    const invalid = runCli([
      '--fail-on',
      'high',
      writeFixture({}, 'invalid.json'),
    ])
    const fallback = runCli([
      '--fail-on',
      'high',
      writeFixture({ dependencies: [], vulnerabilities: [] }, 'fallback.json'),
    ])

    for (const result of [missing, empty, malformed, invalid, fallback]) {
      expect(result.status).toBe(1)
    }
    expect(missing.stderr).toContain('File not found')
    expect(empty.stderr).toContain('Empty audit file')
    expect(malformed.stderr).toContain('Error parsing JSON')
    expect(invalid.stderr).toContain('Invalid pip-audit schema')
    expect(fallback.stderr).toContain('empty')
    expect(invalid.stdout).not.toContain('No vulnerabilities')
  })

  it('fails when any of several audit files is invalid', () => {
    const valid = writeFixture(
      { dependencies: [{ name: 'safe', version: '1.0.0', vulns: [] }] },
      'valid.json',
    )
    const invalid = writeFixture({}, 'invalid.json')
    const result = runCli(['--fail-on', 'high', valid, invalid])

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Invalid pip-audit schema')
  })
})
