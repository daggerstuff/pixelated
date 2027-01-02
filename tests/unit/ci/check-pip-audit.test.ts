import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  buildMarkdownSummary,
  evaluatePipAudit,
  evaluatePipAuditProjects,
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

function makeTempPath(name: string): string {
  const root = mkdtempSync(path.join(tmpdir(), 'pip-audit-'))
  fixtureRoots.push(root)
  return path.join(root, name)
}

function runCli(args: string[], env: Record<string, string | undefined> = {}) {
  return spawnSync(process.execPath, [scriptPath, ...args], {
    cwd: process.cwd(),
    encoding: 'utf8',
    timeout: 30_000,
    env: {
      ...process.env,
      GITHUB_ACTIONS: '',
      GITHUB_STEP_SUMMARY: '',
      ...env,
    },
  })
}

afterEach(() => {
  for (const root of fixtureRoots) {
    rmSync(root, { recursive: true, force: true })
  }
  fixtureRoots = []
})

const fixableFinding = {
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

const unfixedFinding = {
  dependencies: [
    {
      name: 'pillow',
      version: '13.0.0',
      vulns: [
        {
          id: 'CVE-2026-137940',
          fix_versions: [],
          aliases: ['GHSA-rr9w-vmjp-9cg9'],
          description: 'No fixed release is available.',
        },
      ],
    },
  ],
  fixes: [],
}

const reportOnlyFixableFinding = {
  dependencies: [
    {
      name: 'wcmatch',
      version: '11.2',
      vulns: [
        {
          id: 'CVE-2026-141598',
          fix_versions: ['13.0.0'],
          aliases: [],
          description: 'Fix exists upstream, but ai/uv.lock is pinned.',
        },
      ],
    },
  ],
  fixes: [],
}

describe('validateAuditDocument', () => {
  it('accepts the real pip-audit dependencies/vulns shape', () => {
    expect(validateAuditDocument(fixableFinding)).toEqual({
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

  it('rejects a vuln without a fix_versions array', () => {
    const result = validateAuditDocument({
      dependencies: [
        { name: 'pkg', version: '1.0.0', vulns: [{ id: 'CVE-1' }] },
      ],
    })

    expect(result.valid).toBe(false)
    expect(result.reason).toContain('fix_versions')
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
    const vulns = extractVulnerabilities(fixableFinding)

    expect(vulns).toHaveLength(1)
    expect(vulns[0]).toMatchObject({
      id: 'PYSEC-2026-1873',
      package: 'requests',
      version: '2.31.0',
      fix_versions: ['2.32.0'],
      fixable: true,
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
      fixable: true,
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
    expect(vulns[0].fixable).toBe(true)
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
  it('fails a fixable finding in a blocking project', () => {
    const result = evaluatePipAudit(fixableFinding, 'high')

    expect(result.vulnerabilities).toHaveLength(1)
    expect(result.failing).toHaveLength(1)
    expect(result.unfixed).toEqual([])
    expect(result.reportOnly).toEqual([])
    expect(result.summary.unknown).toBe(1)
  })

  it('reports an unfixed finding without failing the gate', () => {
    const result = evaluatePipAudit(unfixedFinding, 'high')

    expect(result.vulnerabilities).toHaveLength(1)
    expect(result.failing).toEqual([])
    expect(result.unfixed).toHaveLength(1)
    expect(result.unfixed[0]).toMatchObject({
      package: 'pillow',
      version: '13.0.0',
      fixable: false,
      blockingScope: true,
    })
  })

  it('reports but does not fail a fixable finding in a report-only project', () => {
    const result = evaluatePipAudit(reportOnlyFixableFinding, 'high', {
      project: 'ai',
      blocking: false,
      reason: 'pinned ai submodule',
    })

    expect(result.failing).toEqual([])
    expect(result.unfixed).toEqual([])
    expect(result.reportOnly).toHaveLength(1)
    expect(result.reportOnly[0]).toMatchObject({
      project: 'ai',
      package: 'wcmatch',
      fixable: true,
      blockingScope: false,
      scopeReason: 'pinned ai submodule',
    })
  })

  it('fails closed on legacy records with unknown severity', () => {
    const result = evaluatePipAudit(
      {
        vulnerabilities: [{ id: 'CVE-1', package: 'pkg', version: '1.0.0' }],
      },
      'critical',
    )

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

describe('evaluatePipAuditProjects', () => {
  it('aggregates blocking, unfixed, report-only and skipped findings', () => {
    const skipped = {
      dependencies: [
        { name: 'torchaudio', skip_reason: 'not on PyPI' },
        { name: 'safe-package', version: '1.0.0', vulns: [] },
      ],
      fixes: [],
    }
    const result = evaluatePipAuditProjects(
      [
        {
          label: 'bias',
          mode: 'blocking',
          blocking: true,
          reason: '',
          data: unfixedFinding,
        },
        {
          label: 'ai',
          mode: 'report-only',
          blocking: false,
          reason: 'pinned ai submodule',
          data: reportOnlyFixableFinding,
        },
        {
          label: 'torch',
          mode: 'blocking',
          blocking: true,
          reason: '',
          data: skipped,
        },
      ],
      'high',
    )

    expect(result.vulnerabilities).toHaveLength(2)
    expect(result.failing).toEqual([])
    expect(result.unfixed).toHaveLength(1)
    expect(result.reportOnly).toHaveLength(1)
    expect(result.skipped).toEqual([
      {
        name: 'torchaudio',
        skip_reason: 'not on PyPI',
        project: 'torch',
        blockingScope: true,
        scopeReason: '',
      },
    ])
  })
})

describe('buildMarkdownSummary', () => {
  it('shows unfixed and report-only findings with projects and reasons', () => {
    const result = evaluatePipAuditProjects(
      [
        {
          label: 'bias',
          mode: 'blocking',
          blocking: true,
          reason: '',
          data: unfixedFinding,
        },
        {
          label: 'ai',
          mode: 'report-only',
          blocking: false,
          reason: 'pinned ai submodule',
          data: reportOnlyFixableFinding,
        },
      ],
      'high',
    )
    const markdown = buildMarkdownSummary(result)

    expect(markdown).toContain('## Python Dependency Audit')
    expect(markdown).toContain('- Unfixed findings (no fix available): 1')
    expect(markdown).toContain('- Report-only findings: 1')
    expect(markdown).toContain(
      '| ai | report-only: pinned ai submodule | 1 | 1 | 0 |',
    )
    expect(markdown).toContain(
      '[bias] pillow@13.0.0: CVE-2026-137940 (no fix available)',
    )
    expect(markdown).toContain(
      '[ai] wcmatch@11.2: CVE-2026-141598 (fix: 13.0.0; report-only: pinned ai submodule)',
    )
  })
})

describe('check-pip-audit CLI', () => {
  it('fails a fixable finding in a blocking project and prints package details', () => {
    const file = writeFixture(fixableFinding)
    const result = runCli(
      ['--fail-on', 'high', '--project', `bias:blocking:${file}`],
      { GITHUB_ACTIONS: 'true' },
    )

    expect(result.status).toBe(1)
    expect(result.stdout).toContain('Total vulnerabilities: 1')
    expect(result.stdout).toContain(
      'bias [blocking]: 1 findings (fixable: 1, unfixed: 0)',
    )
    expect(result.stderr).toContain(
      '- [bias] requests@2.31.0: PYSEC-2026-1873 (fix: 2.32.0)',
    )
    expect(result.stdout).toContain(
      '::error::Blocking vulnerability [bias] requests@2.31.0: PYSEC-2026-1873 (fix: 2.32.0)',
    )
  })

  it('reports an unfixed finding but passes the gate', () => {
    const file = writeFixture(unfixedFinding)
    const result = runCli([
      '--fail-on',
      'high',
      '--project',
      `bias:blocking:${file}`,
    ])

    expect(result.status).toBe(0)
    expect(result.stdout).toContain(
      'Unfixed findings (no fix available; reported, not blocking): 1',
    )
    expect(result.stdout).toContain(
      '[bias] pillow@13.0.0: CVE-2026-137940 (no fix available)',
    )
    expect(result.stdout).toContain(
      'No fixable vulnerabilities in blocking projects.',
    )
  })

  it('reports a fixable finding in a report-only project but passes', () => {
    const file = writeFixture(reportOnlyFixableFinding)
    const result = runCli([
      '--fail-on',
      'high',
      '--project',
      `ai:report-only:${file}:pinned ai submodule`,
    ])

    expect(result.status).toBe(0)
    expect(result.stdout).toContain(
      'ai [report-only: pinned ai submodule]: 1 findings (fixable: 1, unfixed: 0)',
    )
    expect(result.stdout).toContain(
      'Report-only findings with fixes available (non-blocking scope): 1',
    )
    expect(result.stdout).toContain(
      '[ai] wcmatch@11.2: CVE-2026-141598 (fix: 13.0.0; report-only: pinned ai submodule)',
    )
  })

  it('writes the job summary and annotations for unfixed, report-only and skipped findings', () => {
    const summaryPath = makeTempPath('summary.md')
    const bias = writeFixture(unfixedFinding, 'bias.json')
    const ai = writeFixture(reportOnlyFixableFinding, 'ai.json')
    const skipped = writeFixture(
      {
        dependencies: [
          { name: 'torchaudio', skip_reason: 'not on PyPI' },
          { name: 'safe-package', version: '1.0.0', vulns: [] },
        ],
        fixes: [],
      },
      'skip.json',
    )
    const result = runCli(
      [
        '--fail-on',
        'high',
        '--project',
        `ai:report-only:${ai}:pinned ai submodule`,
        '--project',
        `bias:blocking:${bias}`,
        '--project',
        `torch:blocking:${skipped}`,
      ],
      { GITHUB_ACTIONS: 'true', GITHUB_STEP_SUMMARY: summaryPath },
    )

    expect(result.status).toBe(0)
    const summary = readFileSync(summaryPath, 'utf8')
    expect(summary).toContain('## Python Dependency Audit')
    expect(summary).toContain('- Unfixed findings (no fix available): 1')
    expect(summary).toContain('- Report-only findings: 1')
    expect(summary).toContain(
      '| ai | report-only: pinned ai submodule | 1 | 1 | 0 |',
    )
    expect(summary).toContain(
      '[bias] pillow@13.0.0: CVE-2026-137940 (no fix available)',
    )
    expect(summary).toContain(
      '[ai] wcmatch@11.2: CVE-2026-141598 (fix: 13.0.0; report-only: pinned ai submodule)',
    )
    expect(summary).toContain('[torch] torchaudio: not on PyPI')
    expect(result.stdout).toContain(
      '::warning::Unfixed vulnerability (no fix available) [bias] pillow@13.0.0: CVE-2026-137940 (no fix available)',
    )
    expect(result.stdout).toContain(
      '::warning::Report-only vulnerability [ai] wcmatch@11.2: CVE-2026-141598 (fix: 13.0.0; report-only: pinned ai submodule)',
    )
    expect(result.stdout).toContain(
      '::warning::Skipped dependency [torch] torchaudio: not on PyPI',
    )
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
      'No fixable vulnerabilities in blocking projects.',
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
    const missingFixVersions = runCli([
      '--fail-on',
      'high',
      writeFixture(
        {
          dependencies: [
            {
              name: 'pkg',
              version: '1.0.0',
              vulns: [{ id: 'CVE-1' }],
            },
          ],
        },
        'missing-fix-versions.json',
      ),
    ])

    for (const result of [
      missing,
      empty,
      malformed,
      invalid,
      fallback,
      missingFixVersions,
    ]) {
      expect(result.status).toBe(1)
    }
    expect(missing.stderr).toContain('File not found')
    expect(empty.stderr).toContain('Empty audit file')
    expect(malformed.stderr).toContain('Error parsing JSON')
    expect(invalid.stderr).toContain('Invalid pip-audit schema')
    expect(fallback.stderr).toContain('empty')
    expect(missingFixVersions.stderr).toContain('fix_versions')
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
