/* @vitest-environment node */
import { spawnSync } from 'node:child_process'
import path from 'node:path'

import { describe, expect, it } from 'vitest'

import { formatExpiryCheckOutputs } from '../../../scripts/consent/expiry-check-output'

describe('consent expiry check outputs', () => {
  it('marks needs-issue false when no records need follow-up', () => {
    expect(
      formatExpiryCheckOutputs({
        expired: 0,
        expiringCritical: 0,
        expiringSoon: 0,
      }),
    ).toBe(
      [
        'expired-count=0',
        'expiring-critical=0',
        'expiring-soon=0',
        'needs-issue=false',
        '',
      ].join('\n'),
    )
  })

  it('marks needs-issue true for critical-only and soon-only states', () => {
    expect(
      formatExpiryCheckOutputs({
        expired: 0,
        expiringCritical: 2,
        expiringSoon: 0,
      }),
    ).toContain('needs-issue=true')
    expect(
      formatExpiryCheckOutputs({
        expired: 0,
        expiringCritical: 0,
        expiringSoon: 4,
      }),
    ).toContain('needs-issue=true')
  })

  it('writes all three counts plus needs-issue', () => {
    const output = formatExpiryCheckOutputs({
      expired: 1,
      expiringCritical: 2,
      expiringSoon: 3,
    })
    expect(output).toContain('expired-count=1')
    expect(output).toContain('expiring-critical=2')
    expect(output).toContain('expiring-soon=3')
    expect(output).toContain('needs-issue=true')
    expect(output.endsWith('\n')).toBe(true)
  })
})

describe('consent expiry check script', () => {
  it('fails non-zero with a clear message when DATABASE_URL is missing', () => {
    const tsx = path.resolve(process.cwd(), 'node_modules/.bin/tsx')
    const script = path.resolve(
      process.cwd(),
      'scripts/consent/run-expiry-check.ts',
    )
    const env: Record<string, string> = {
      PATH: process.env['PATH'] ?? '',
      NODE_ENV: 'test',
    }
    const result = spawnSync(tsx, [script], {
      cwd: process.cwd(),
      env,
      encoding: 'utf8',
    })
    expect(result.status).toBe(1)
    expect(`${result.stdout}${result.stderr}`).toContain(
      'DATABASE_URL is not set',
    )
  }, 30_000)
})
