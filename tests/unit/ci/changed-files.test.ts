import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')
const GET_CHANGED_FILES = resolve(REPO_ROOT, 'scripts/ci/get-changed-files.sh')
const LINT_CHANGED = resolve(REPO_ROOT, 'scripts/ci/lint-changed.mjs')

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

function git(cwd: string, args: string[]): string {
  const result = spawnSync(
    'git',
    [
      '-c',
      'user.name=CI Test',
      '-c',
      'user.email=ci-test@example.invalid',
      '-c',
      'core.hooksPath=/dev/null',
      ...args,
    ],
    { cwd, encoding: 'utf8' },
  )
  if (result.status !== 0) {
    throw new Error(
      `git ${args.join(' ')} failed: ${result.stderr || result.stdout}`,
    )
  }
  return result.stdout.trim()
}

function initRepo(): string {
  const dir = makeTempDir('changed-files-repo-')
  git(dir, ['init', '-q', '-b', 'main'])
  writeFileSync(join(dir, 'base.ts'), 'export const base = 1\n')
  git(dir, ['add', '.'])
  git(dir, ['commit', '-q', '-m', 'init'])
  return dir
}

function cleanEnv(overrides: Record<string, string>): NodeJS.ProcessEnv {
  const env = { ...process.env }
  for (const key of [
    'GITHUB_EVENT_NAME',
    'GITHUB_EVENT_PATH',
    'GITHUB_SHA',
    'GITHUB_ACTIONS',
    'PR_BASE_SHA',
    'GITHUB_BASE_REF',
  ]) {
    delete env[key]
  }
  return { ...env, ...overrides }
}

function writeEvent(dir: string, payload: unknown): string {
  const path = join(dir, 'event.json')
  writeFileSync(path, JSON.stringify(payload))
  return path
}

function runChangedFiles(cwd: string, env: Record<string, string>) {
  const out = join(cwd, 'changed.txt')
  const result = spawnSync('bash', [GET_CHANGED_FILES, out], {
    cwd,
    encoding: 'utf8',
    env: cleanEnv(env),
  })
  const files = existsSync(out)
    ? readFileSync(out, 'utf8')
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
    : []
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    files,
  }
}

describe('get-changed-files.sh', () => {
  it('uses the push event before SHA', () => {
    const repo = initRepo()
    const before = git(repo, ['rev-parse', 'HEAD'])
    writeFileSync(join(repo, 'pushed.ts'), 'export const pushed = 1\n')
    git(repo, ['add', '.'])
    git(repo, ['commit', '-q', '-m', 'push change'])
    const head = git(repo, ['rev-parse', 'HEAD'])
    const eventPath = writeEvent(repo, { before, after: head })

    const result = runChangedFiles(repo, {
      GITHUB_EVENT_NAME: 'push',
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_SHA: head,
    })

    expect(result.status).toBe(0)
    expect(result.files).toEqual(['pushed.ts'])
  })

  it('uses the pull_request payload base SHA', () => {
    const repo = initRepo()
    const base = git(repo, ['rev-parse', 'HEAD'])
    writeFileSync(join(repo, 'pr.ts'), 'export const pr = 1\n')
    git(repo, ['add', '.'])
    git(repo, ['commit', '-q', '-m', 'pr change'])
    const head = git(repo, ['rev-parse', 'HEAD'])
    const eventPath = writeEvent(repo, {
      pull_request: { base: { sha: base } },
    })

    const result = runChangedFiles(repo, {
      GITHUB_EVENT_NAME: 'pull_request',
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_SHA: head,
    })

    expect(result.status).toBe(0)
    expect(result.files).toEqual(['pr.ts'])
  })

  it('falls back to the origin base ref merge base for local PR runs', () => {
    const repo = initRepo()
    const base = git(repo, ['rev-parse', 'HEAD'])
    git(repo, ['checkout', '-q', '-b', 'feature'])
    writeFileSync(join(repo, 'local-pr.ts'), 'export const localPr = 1\n')
    git(repo, ['add', '.'])
    git(repo, ['commit', '-q', '-m', 'local pr change'])
    git(repo, ['update-ref', 'refs/remotes/origin/staging', base])

    const result = runChangedFiles(repo, {
      GITHUB_EVENT_NAME: 'pull_request',
      GITHUB_BASE_REF: 'staging',
    })

    expect(result.status).toBe(0)
    expect(result.files).toEqual(['local-pr.ts'])
  })

  it('diffs a merge commit against its first parent when no event base is usable', () => {
    const repo = initRepo()
    git(repo, ['checkout', '-q', '-b', 'feature'])
    writeFileSync(join(repo, 'feature.ts'), 'export const feature = 1\n')
    git(repo, ['add', '.'])
    git(repo, ['commit', '-q', '-m', 'feature change'])
    git(repo, ['checkout', '-q', 'main'])
    writeFileSync(join(repo, 'main-only.ts'), 'export const mainOnly = 1\n')
    git(repo, ['add', '.'])
    git(repo, ['commit', '-q', '-m', 'main change'])
    git(repo, ['merge', '-q', '--no-ff', 'feature', '-m', 'merge feature'])
    const mergeSha = git(repo, ['rev-parse', 'HEAD'])
    const firstParent = git(repo, ['rev-parse', 'HEAD^1'])

    const fallback = runChangedFiles(repo, {
      GITHUB_EVENT_NAME: 'workflow_dispatch',
      GITHUB_SHA: mergeSha,
    })
    expect(fallback.status).toBe(0)
    expect(fallback.files).toEqual(['feature.ts'])

    const eventPath = writeEvent(repo, { before: firstParent, after: mergeSha })
    const pushMerge = runChangedFiles(repo, {
      GITHUB_EVENT_NAME: 'push',
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_SHA: mergeSha,
    })
    expect(pushMerge.status).toBe(0)
    expect(pushMerge.files).toEqual(['feature.ts'])
  })

  it('treats a verified empty diff as success with no files', () => {
    const repo = initRepo()
    const sha = git(repo, ['rev-parse', 'HEAD'])
    const eventPath = writeEvent(repo, { before: sha, after: sha })

    const result = runChangedFiles(repo, {
      GITHUB_EVENT_NAME: 'push',
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_SHA: sha,
    })

    expect(result.status).toBe(0)
    expect(result.files).toEqual([])
  })

  it('fails nonzero when the event base commit cannot be resolved', () => {
    const repo = initRepo()
    const sha = git(repo, ['rev-parse', 'HEAD'])
    const missingBase = 'deadbeef'.repeat(5)
    const eventPath = writeEvent(repo, { before: missingBase, after: sha })

    const result = runChangedFiles(repo, {
      GITHUB_EVENT_NAME: 'push',
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_SHA: sha,
    })

    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('base commit')
  })
})

describe('lint-changed.mjs', () => {
  function createFakeOxlint(repo: string): string {
    const binDir = join(repo, 'node_modules', '.bin')
    mkdirSync(binDir, { recursive: true })
    const argsFile = join(repo, 'fake-oxlint-args.txt')
    const binPath = join(binDir, 'oxlint')
    writeFileSync(
      binPath,
      `#!/usr/bin/env bash\nprintf '%s\\n' "$@" > "${argsFile}"\nexit 0\n`,
    )
    chmodSync(binPath, 0o755)
    return argsFile
  }

  it('selects changed files on a merge commit instead of skipping', () => {
    const repo = initRepo()
    git(repo, ['checkout', '-q', '-b', 'feature'])
    writeFileSync(join(repo, 'merged.ts'), 'export const merged = 1\n')
    git(repo, ['add', '.'])
    git(repo, ['commit', '-q', '-m', 'feature change'])
    git(repo, ['checkout', '-q', 'main'])
    git(repo, ['merge', '-q', '--no-ff', 'feature', '-m', 'merge feature'])
    const mergeSha = git(repo, ['rev-parse', 'HEAD'])
    const eventPath = writeEvent(repo, {
      before: '0'.repeat(40),
      after: mergeSha,
    })
    const argsFile = createFakeOxlint(repo)

    const result = spawnSync(process.execPath, [LINT_CHANGED], {
      cwd: repo,
      encoding: 'utf8',
      env: cleanEnv({
        GITHUB_EVENT_NAME: 'push',
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_SHA: mergeSha,
        FAKE_OXLINT_ARGS_FILE: argsFile,
      }),
    })

    expect(result.status).toBe(0)
    expect(existsSync(argsFile)).toBe(true)
    expect(readFileSync(argsFile, 'utf8')).toContain('merged.ts')
  })

  it('fails on a git error instead of returning an empty file list', () => {
    const repo = initRepo()
    const head = git(repo, ['rev-parse', 'HEAD'])
    const eventPath = writeEvent(repo, { before: 'f'.repeat(40), after: head })

    const result = spawnSync(process.execPath, [LINT_CHANGED], {
      cwd: repo,
      encoding: 'utf8',
      env: cleanEnv({
        GITHUB_EVENT_NAME: 'push',
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_SHA: head,
      }),
    })

    expect(result.status).not.toBe(0)
    expect(`${result.stdout}${result.stderr}`).toMatch(
      /base commit|Failed to determine changed files/,
    )
  })
})
