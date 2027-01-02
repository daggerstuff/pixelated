import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  ADVISORY_BUCKET_DIRS,
  buildAdvisoryTargets,
  findTestFilesInDir,
  validateBucketDirs,
} from '../../../scripts/testing/local-test-runner.mjs'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')

const tempRoots: string[] = []

function makeTempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'advisory-bucket-'))
  tempRoots.push(root)
  return root
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const root = tempRoots.pop()
    if (root) rmSync(root, { recursive: true, force: true })
  }
})

describe('findTestFilesInDir', () => {
  it('returns null for a directory that does not exist', () => {
    const root = makeTempRoot()

    expect(findTestFilesInDir(root, 'apps/web/src/lib/styles')).toBeNull()
  })

  it('recursively lists only test files with forward-slash paths', () => {
    const root = makeTempRoot()
    mkdirSync(join(root, 'apps/web/src/hooks/nested'), { recursive: true })
    writeFileSync(join(root, 'apps/web/src/hooks/a.test.ts'), '')
    writeFileSync(join(root, 'apps/web/src/hooks/nested/b.spec.jsx'), '')
    writeFileSync(join(root, 'apps/web/src/hooks/helper.ts'), '')
    writeFileSync(join(root, 'apps/web/src/hooks/README.md'), '')

    expect(findTestFilesInDir(root, 'apps/web/src/hooks')).toEqual([
      'apps/web/src/hooks/a.test.ts',
      'apps/web/src/hooks/nested/b.spec.jsx',
    ])
  })
})

describe('validateBucketDirs', () => {
  it('separates missing directories, empty directories, and matched files', () => {
    const root = makeTempRoot()
    mkdirSync(join(root, 'empty-dir'), { recursive: true })
    mkdirSync(join(root, 'with-tests'), { recursive: true })
    writeFileSync(join(root, 'with-tests/one.test.ts'), '')

    const result = validateBucketDirs(
      ['missing-dir', 'empty-dir', 'with-tests'],
      root,
    )

    expect(result.missingDirs).toEqual(['missing-dir'])
    expect(result.emptyDirs).toEqual(['empty-dir'])
    expect(result.matchedFiles).toEqual(['with-tests/one.test.ts'])
  })
})

describe('buildAdvisoryTargets', () => {
  it('rejects an unknown bucket and names the known buckets', () => {
    const result = buildAdvisoryTargets('not-a-bucket', REPO_ROOT)

    expect(result.error).toMatch(/Unknown VITEST_BUCKET="not-a-bucket"/)
    expect(result.error).toContain('core')
    expect(result.dirs).toBeUndefined()
  })

  it('fails when a configured bucket directory is missing', () => {
    const root = makeTempRoot()
    const result = buildAdvisoryTargets('frontend-hooks', root)

    expect(result.error).toContain('missing directories: apps/web/src/hooks')
  })

  it('fails when a configured bucket directory contains no tests', () => {
    const root = makeTempRoot()
    mkdirSync(join(root, 'apps/web/src/hooks'), { recursive: true })
    writeFileSync(join(root, 'apps/web/src/hooks/not-a-test.ts'), '')

    const result = buildAdvisoryTargets('frontend-hooks', root)

    expect(result.error).toContain(
      'directories with no test files: apps/web/src/hooks',
    )
  })

  it('resolves every configured bucket in this repository to real tests', () => {
    for (const bucket of Object.keys(ADVISORY_BUCKET_DIRS)) {
      const result = buildAdvisoryTargets(bucket, REPO_ROOT)

      expect(result.error, `bucket ${bucket}`).toBeUndefined()
      expect(result.matchedFiles?.length ?? 0).toBeGreaterThan(0)
    }
  })

  it('emits one include glob per configured directory', () => {
    const result = buildAdvisoryTargets('frontend-hooks', REPO_ROOT)

    expect(result.patterns).toEqual([
      'apps/web/src/hooks/**/*.{test,spec}.{js,mjs,cjs,ts,mts,cts,jsx,tsx}',
    ])
  })

  it('keeps bucket directories disjoint so no test runs in two matrix jobs', () => {
    const entries = Object.entries(ADVISORY_BUCKET_DIRS)
    for (const [bucketA, dirsA] of entries) {
      for (const [bucketB, dirsB] of entries) {
        if (bucketA >= bucketB) continue
        for (const dirA of dirsA) {
          for (const dirB of dirsB) {
            const overlaps =
              dirA === dirB ||
              dirA.startsWith(`${dirB}/`) ||
              dirB.startsWith(`${dirA}/`)
            expect(
              overlaps,
              `${bucketA}:${dirA} overlaps ${bucketB}:${dirB}`,
            ).toBe(false)
          }
        }
      }
    }
  })
})

describe('local-test-runner CLI', () => {
  it('exits non-zero before spawning vitest for an unknown bucket', () => {
    const result = spawnSync(
      process.execPath,
      ['scripts/testing/local-test-runner.mjs'],
      {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        env: {
          ...process.env,
          VITEST_SUITE: 'advisory',
          VITEST_BUCKET: 'not-a-bucket',
        },
      },
    )

    expect(result.status).toBe(2)
    expect(result.stderr).toContain('Unknown VITEST_BUCKET="not-a-bucket"')
  })
})
