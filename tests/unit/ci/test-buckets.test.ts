import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

import { describe, expect, it } from 'vitest'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')
const require = createRequire(import.meta.url)
const blockingRunner = require(
  resolve(REPO_ROOT, 'scripts/testing/blocking-test-runner.cjs'),
) as {
  BLOCKING_BUCKETS: { core: string[]; security: string[] }
  ALL_BLOCKING_TESTS: string[]
  resolveBlockingTests: (bucket?: string) => string[]
}

function cleanEnv(overrides: Record<string, string>): NodeJS.ProcessEnv {
  const env = { ...process.env }
  delete env['VITEST_BUCKET']
  delete env['VITEST_SUITE']
  delete env['SKIP_TESTS']
  delete env['ALLOW_TEST_SKIP']
  return { ...env, ...overrides }
}

describe('blocking test buckets', () => {
  it('defines disjoint core and security buckets covering all blocking tests', () => {
    const core = blockingRunner.BLOCKING_BUCKETS.core
    const security = blockingRunner.BLOCKING_BUCKETS.security
    expect(core.length).toBeGreaterThan(0)
    expect(security.length).toBeGreaterThan(0)
    expect(core.filter((file) => security.includes(file))).toEqual([])
    expect([...core, ...security].sort()).toEqual(
      [...blockingRunner.ALL_BLOCKING_TESTS].sort(),
    )
  })

  it('selects different files for different buckets', () => {
    const core = blockingRunner.resolveBlockingTests('core')
    const security = blockingRunner.resolveBlockingTests('security')
    expect(core).not.toEqual(security)
    expect(core).toEqual(blockingRunner.BLOCKING_BUCKETS.core)
    expect(security).toEqual(blockingRunner.BLOCKING_BUCKETS.security)
    expect(blockingRunner.resolveBlockingTests()).toEqual(
      blockingRunner.ALL_BLOCKING_TESTS,
    )
  })

  it('rejects an unknown bucket instead of falling back to defaults', () => {
    expect(() => blockingRunner.resolveBlockingTests('nope')).toThrow(
      /Unknown VITEST_BUCKET/,
    )

    const result = spawnSync(
      process.execPath,
      [resolve(REPO_ROOT, 'scripts/testing/blocking-test-runner.cjs')],
      {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        env: cleanEnv({ VITEST_BUCKET: 'nope' }),
      },
    )
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('Unknown VITEST_BUCKET="nope"')
  })
})

describe('local test runner skip guard', () => {
  it('fails instead of exiting 0 when SKIP_TESTS is set', () => {
    const result = spawnSync(
      process.execPath,
      [resolve(REPO_ROOT, 'scripts/testing/local-test-runner.cjs')],
      {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        env: cleanEnv({ SKIP_TESTS: 'true' }),
      },
    )
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('skipping required tests is not allowed')
  })
})
