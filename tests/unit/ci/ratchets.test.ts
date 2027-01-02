import { spawnSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
} from 'node:fs'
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

function copyRatchet(scriptName: string): { dir: string; scriptPath: string } {
  const dir = makeTempDir('ratchet-')
  const ciDir = join(dir, 'scripts', 'ci')
  mkdirSync(ciDir, { recursive: true })
  const scriptPath = join(ciDir, scriptName)
  copyFileSync(resolve(REPO_ROOT, 'scripts/ci', scriptName), scriptPath)
  return { dir, scriptPath }
}

describe('ratchets fail closed when the baseline is missing', () => {
  it.each([
    ['oxlint-warnings-ratchet.mjs', 'oxlint-warnings-baseline.json'],
    ['python-ruff-audit.mjs', 'python-ruff-baseline.json'],
    ['ai-ruff-ratchet.mjs', 'ai-ruff-baseline.json'],
    ['ai-bandit-ratchet.mjs', 'ai-bandit-baseline.json'],
    ['ai-strict-ratchet.mjs', 'ai-strict-baseline.json'],
  ])('%s refuses to self-create %s', (scriptName, baselineName) => {
    const { dir, scriptPath } = copyRatchet(scriptName)
    if (scriptName === 'ai-strict-ratchet.mjs') {
      mkdirSync(join(dir, 'ai'), { recursive: true })
    }
    const baselinePath = join(dir, 'scripts', 'ci', baselineName)

    const result = spawnSync(process.execPath, [scriptPath], {
      cwd: dir,
      encoding: 'utf8',
    })

    expect(result.status).not.toBe(0)
    expect(`${result.stdout}${result.stderr}`).toContain('baseline not found')
    expect(existsSync(baselinePath)).toBe(false)
  })
})
