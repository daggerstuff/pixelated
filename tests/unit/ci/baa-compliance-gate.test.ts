/* @vitest-environment node */
import { spawnSync } from 'node:child_process'
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

const REPO_ROOT = process.cwd()
const SCRIPT = path.join(
  REPO_ROOT,
  'scripts/compliance/check_baa_compliance.sh',
)

const VALID_ENV = {
  BAA_NIM_HETZNER_CONFIRMED: 'true',
  BAA_NVIDIA_CONFIRMED: 'true',
  BAA_EMBEDDING_CONFIRMED: 'true',
  BAA_TRANSCRIPTION_CONFIRMED: 'true',
  BAA_BIAS_DETECTION_CONFIRMED: 'true',
  PHI_ENCRYPTION_IN_TRANSIT: 'tls1.3',
  PHI_ENCRYPTION_AT_REST: 'aes-256',
  PHI_RETENTION_POLICY: 'documented',
  PHI_REQUIRES_BAA: 'true',
} as const

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

function runGate(
  overrides: Record<string, string | undefined> = {},
  options: { script?: string; cwd?: string; args?: string[] } = {},
) {
  const env: Record<string, string> = {
    PATH: process.env['PATH'] ?? '',
    ...VALID_ENV,
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete env[key]
    } else {
      env[key] = value
    }
  }
  return spawnSync(
    'bash',
    [options.script ?? SCRIPT, ...(options.args ?? [])],
    {
      cwd: options.cwd ?? REPO_ROOT,
      env,
      encoding: 'utf8',
    },
  )
}

function createFixtureRepo(): {
  root: string
  script: string
  evidenceFile: string
} {
  const root = mkdtempSync(path.join(os.tmpdir(), 'baa-gate-'))
  tempDirs.push(root)
  const script = path.join(root, 'scripts/compliance/check_baa_compliance.sh')
  mkdirSync(path.dirname(script), { recursive: true })
  copyFileSync(SCRIPT, script)

  const sentryConfig = path.join(root, 'apps/web/src/lib/sentry/config.ts')
  mkdirSync(path.dirname(sentryConfig), { recursive: true })
  writeFileSync(
    sentryConfig,
    'export const sentryConfig = { sendDefaultPii: false }\n',
  )

  const tracing = path.join(root, 'apps/web/src/lib/tracing/middleware.ts')
  mkdirSync(path.dirname(tracing), { recursive: true })
  writeFileSync(
    tracing,
    '// tracing middleware without URL query/full attributes\n',
  )

  const fieldEncryption = path.join(
    root,
    'apps/web/src/lib/security/field-encryption.ts',
  )
  mkdirSync(path.dirname(fieldEncryption), { recursive: true })
  writeFileSync(fieldEncryption, '// field encryption module\n')

  return {
    root,
    script,
    evidenceFile: path.join(
      root,
      'scripts/compliance/at-rest-verification.json',
    ),
  }
}

describe('BAA compliance gate script', () => {
  it('passes when all required assertions are supplied explicitly', () => {
    const result = runGate({}, { args: ['--strict'] })
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('BAA Compliance Gate PASSED')
    expect(result.stdout).toContain(
      'at-rest encryption cannot be verified from CI',
    )
    expect(result.stdout).not.toContain('at-rest-verification.json')
  })

  it('fails closed and names an unset BAA confirmation', () => {
    const result = runGate({ BAA_NIM_HETZNER_CONFIRMED: undefined })
    expect(result.status).toBe(1)
    expect(result.stdout).toContain('BAA_NIM_HETZNER_CONFIRMED is NOT SET')
    expect(result.stdout).toContain('BAA Compliance Gate FAILED')
  })

  it('fails closed when a confirmation is not true', () => {
    const result = runGate({ BAA_NVIDIA_CONFIRMED: 'false' })
    expect(result.status).toBe(1)
    expect(result.stdout).toContain(
      "BAA_NVIDIA_CONFIRMED is 'false' (expected 'true')",
    )
  })

  it('fails closed when an encryption assertion is missing', () => {
    const result = runGate({ PHI_ENCRYPTION_AT_REST: undefined })
    expect(result.status).toBe(1)
    expect(result.stdout).toContain('PHI_ENCRYPTION_AT_REST is NOT SET')
  })

  it('rejects an unrecognized AT_REST_EVIDENCE_REQUIRED value', () => {
    const result = runGate({ AT_REST_EVIDENCE_REQUIRED: 'yes' })
    expect(result.status).toBe(1)
    expect(result.stdout).toContain(
      "AT_REST_EVIDENCE_REQUIRED is 'yes' (expected 'true' or 'false')",
    )
  })

  it('requires a complete evidence record when AT_REST_EVIDENCE_REQUIRED=true', () => {
    const fixture = createFixtureRepo()
    const options = { script: fixture.script, cwd: fixture.root }
    const env = { AT_REST_EVIDENCE_REQUIRED: 'true' }

    const missing = runGate(env, options)
    expect(missing.status).toBe(1)
    expect(missing.stdout).toContain('missing or malformed')

    writeFileSync(
      fixture.evidenceFile,
      JSON.stringify({ verifiedAt: '2026-01-01', provider: 'test' }),
    )
    const incomplete = runGate(env, options)
    expect(incomplete.status).toBe(1)
    expect(incomplete.stdout).toContain('missing or malformed')

    writeFileSync(
      fixture.evidenceFile,
      JSON.stringify({
        verifiedAt: '2026-01-01',
        provider: 'test-provider',
        verifier: 'test-verifier',
        method: 'provider-console',
      }),
    )
    const complete = runGate(env, options)
    expect(complete.status).toBe(0)
    expect(complete.stdout).toContain('at-rest encryption evidence present')
  })
})
