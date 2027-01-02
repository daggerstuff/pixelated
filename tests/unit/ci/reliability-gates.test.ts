import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

function cleanEnv(overrides: Record<string, string>): NodeJS.ProcessEnv {
  const env = { ...process.env }
  for (const key of [
    'TEST_PERF_OUT_DIR',
    'TEST_PERF_BASELINE_PATH',
    'COVERAGE_SUMMARY_PATH',
    'TEST_RELIABILITY_OUT_DIR',
  ]) {
    delete env[key]
  }
  return { ...env, ...overrides }
}

function runScript(
  script: string,
  args: string[],
  env: Record<string, string>,
) {
  return spawnSync(process.execPath, [resolve(REPO_ROOT, script), ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env: cleanEnv(env),
  })
}

describe('reliability audits fail closed on missing reports', () => {
  it('test-perf-tracker fails when its report is missing', () => {
    const empty = makeTempDir('perf-empty-')
    const result = runScript('scripts/ci/test-perf-tracker.mjs', ['--no-run'], {
      TEST_PERF_OUT_DIR: empty,
    })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('No test-performance report at')
  })

  it('test-perf-tracker fails when its baseline is missing', () => {
    const empty = makeTempDir('perf-baseline-')
    const result = runScript('scripts/ci/test-perf-tracker.mjs', ['--no-run'], {
      TEST_PERF_OUT_DIR: empty,
      TEST_PERF_BASELINE_PATH: join(empty, 'missing-baseline.json'),
    })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('No test-performance baseline at')
  })

  it('coverage-gate fails when its coverage summary is missing', () => {
    const empty = makeTempDir('coverage-empty-')
    const result = runScript('scripts/ci/coverage-gate.mjs', ['--no-run'], {
      COVERAGE_SUMMARY_PATH: join(empty, 'coverage-summary.json'),
      TEST_RELIABILITY_OUT_DIR: empty,
    })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('No coverage summary at')
  })

  it('flaky-test-audit fails when run reports are missing', () => {
    const empty = makeTempDir('flaky-empty-')
    const result = runScript('scripts/ci/flaky-test-audit.mjs', ['--no-run'], {
      TEST_RELIABILITY_OUT_DIR: empty,
    })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Missing flaky-audit report')
  })

  it('isolation-audit fails when run reports are missing', () => {
    const empty = makeTempDir('isolation-empty-')
    const result = runScript('scripts/ci/isolation-audit.mjs', ['--no-run'], {
      TEST_RELIABILITY_OUT_DIR: empty,
    })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Missing report at')
  })
})
