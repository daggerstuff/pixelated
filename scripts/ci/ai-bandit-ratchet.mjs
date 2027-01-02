#!/usr/bin/env node
/**
 * Security ratchet for the ai submodule (bandit).
 *
 * Bandit used to run only in the retired Bitbucket pipeline, so nothing has
 * gated it since. A full scan of tracked production Python files in ai/
 * finds ~1.5k legacy findings (including B324 MD5/SHA1 at non-security call
 * sites on older pins). Clearing them is real work tracked separately.
 *
 * So this pins the per-rule count and fails CI only when a rule grows. Fixing
 * sites shrinks the baseline naturally; re-pin intentionally with:
 *   node scripts/ci/ai-bandit-ratchet.mjs -- --update
 *
 * Scans git-tracked .py files only (filtered by [tool.bandit] exclude_dirs)
 * and runs dependency-light (uv --no-project --with bandit), so local
 * untracked checkpoints/venvs never skew results against CI.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

const ROOT = new URL('../..', import.meta.url).pathname
const AI_DIR = resolve(ROOT, 'ai')
const BASELINE_PATH = new URL('./ai-bandit-baseline.json', import.meta.url).pathname
const LOCK_PATH = new URL('../../ai/uv.lock', import.meta.url).pathname
const CONFIG_PATH = new URL('../../ai/pyproject.toml', import.meta.url).pathname
const DEFAULT_BANDIT_VERSION = '1.9.4'
const CHUNK_SIZE = 500
const DEFAULT_EXCLUDE_DIRS = [
  '*/.venv/*',
  '*/venv/*',
  '*/node_modules/*',
  '*/site-packages/*',
  '*/DataDesigner/*',
  '*/wandb_runs/*',
  '*/archive/*',
  '*/tests/*',
  '*/testing/*',
  '*/tests_e2e/*',
  '*/legacy_tests/*',
  '*/conftest.py',
  '*/test_*.py',
]

const update = process.argv.slice(2).includes('--update')

if (!update && !existsSync(BASELINE_PATH)) {
  console.error(
    `Error: ai bandit baseline not found at ${BASELINE_PATH}. ` +
      'Refusing to self-create a baseline; run with --update to pin it intentionally.',
  )
  process.exit(1)
}

/** Run the same bandit the lockfile pins, without resolving the project env. */
function pinnedBanditVersion() {
  try {
    const lock = readFileSync(LOCK_PATH, 'utf8')
    return lock.match(/^name = "bandit"\nversion = "([^"]+)"/m)?.[1] ?? null
  } catch {
    return null
  }
}

/** Read [tool.bandit] exclude_dirs from ai/pyproject.toml, or fall back to defaults. */
function readExcludeGlobs() {
  try {
    const pyproject = readFileSync(CONFIG_PATH, 'utf8')
    const idx = pyproject.search(/^\[tool\.bandit\]/m)
    if (idx === -1) return DEFAULT_EXCLUDE_DIRS
    const rest = pyproject.slice(idx + '[tool.bandit]'.length)
    const nextHeader = rest.search(/^\[/m)
    const section = nextHeader === -1 ? rest : rest.slice(0, nextHeader)
    const listMatch = section.match(/exclude_dirs\s*=\s*\[([\s\S]*?)\]/)
    if (!listMatch) return DEFAULT_EXCLUDE_DIRS
    const globs = [...listMatch[1].matchAll(/"([^"]+)"/g)].map((m) => m[1])
    return globs.length > 0 ? globs : DEFAULT_EXCLUDE_DIRS
  } catch {
    return DEFAULT_EXCLUDE_DIRS
  }
}

/** Convert a bandit fnmatch-style glob (e.g. "*\/tests\/*") into a RegExp over "./<relpath>". */
function globToRegex(glob) {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.')
  return new RegExp(`^${escaped}$`)
}

function listTrackedPythonFiles() {
  const raw = execFileSync('git', ['ls-files', '-z', '--', '*.py'], {
    cwd: AI_DIR,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  })
  const excludeMatchers = readExcludeGlobs().map(globToRegex)
  return raw
    .split('\0')
    .filter(Boolean)
    .filter((rel) => {
      const normalized = `./${rel}`
      return !excludeMatchers.some((re) => re.test(normalized)) && existsSync(resolve(AI_DIR, rel))
    })
}

function runBanditChunk(version, hasConfig, files) {
  const args = ['run', '--no-project', '--with', `bandit==${version}`, '--', 'bandit']
  if (hasConfig) args.push('-c', 'pyproject.toml')
  args.push('-f', 'json', '-q', '--', ...files)

  let stdout
  try {
    stdout = execFileSync('uv', args, {
      cwd: AI_DIR,
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
    }).toString()
  } catch (err) {
    // bandit exits 1 when findings exist; the JSON report is still on stdout
    if (err.status !== 1 || !err.stdout) throw err
    stdout = err.stdout.toString()
  }
  return JSON.parse(stdout).results ?? []
}

function countByRule() {
  const version = pinnedBanditVersion() ?? DEFAULT_BANDIT_VERSION
  const hasConfig = (() => {
    try {
      return /^\[tool\.bandit\]/m.test(readFileSync(CONFIG_PATH, 'utf8'))
    } catch {
      return false
    }
  })()
  const files = listTrackedPythonFiles()
  const byRule = {}
  const bySeverity = {}
  const filesByRule = {}

  for (let i = 0; i < files.length; i += CHUNK_SIZE) {
    const chunk = files.slice(i, i + CHUNK_SIZE)
    for (const finding of runBanditChunk(version, hasConfig, chunk)) {
      const rule = finding.test_id ?? 'unknown'
      byRule[rule] = (byRule[rule] ?? 0) + 1
      bySeverity[finding.issue_severity] = (bySeverity[finding.issue_severity] ?? 0) + 1
      const file = finding.filename.replace(ROOT, '')
      if (!filesByRule[rule]) filesByRule[rule] = []
      if (filesByRule[rule].length < 5 && !filesByRule[rule].includes(file)) {
        filesByRule[rule].push(file)
      }
    }
  }
  return { byRule, bySeverity, filesByRule }
}

const { byRule: current, bySeverity, filesByRule } = countByRule()
const total = Object.values(current).reduce((sum, n) => sum + n, 0)

if (update) {
  const ordered = Object.fromEntries(
    Object.entries(current).sort(([a], [b]) => a.localeCompare(b)),
  )
  writeFileSync(BASELINE_PATH, JSON.stringify(ordered, null, 2) + '\n')
  console.log(`Baseline written: ${Object.keys(ordered).length} rules, ${total} findings`)
  process.exit(0)
}

const baseline = JSON.parse(readFileSync(BASELINE_PATH, 'utf8'))
const baseTotal = Object.values(baseline).reduce((sum, n) => sum + n, 0)

const grown = []
for (const [rule, count] of Object.entries(current)) {
  const pinned = baseline[rule] ?? 0
  if (count > pinned) grown.push([rule, pinned, count])
}

console.log('ai bandit security ratchet')
console.log(`  findings  baseline ${baseTotal}  current ${total}`)
console.log(`  severity  ${JSON.stringify(bySeverity)}`)

for (const [rule, pinned] of Object.entries(baseline)) {
  const now = current[rule] ?? 0
  if (now < pinned) console.log(`  shrunk  ${rule}  ${pinned} -> ${now} (re-pin to bank it)`)
}

if (grown.length > 0) {
  console.log('')
  for (const [rule, pinned, now] of grown.sort((a, b) => b[2] - b[1] - (a[2] - a[1]))) {
    console.log(`  GREW  ${rule}  ${pinned} -> ${now}`)
    for (const file of filesByRule[rule] ?? []) console.log(`          ${file}`)
  }
  console.log('\nFix the new findings, or re-pin after an intentional change:')
  console.log('  node scripts/ci/ai-bandit-ratchet.mjs -- --update')
  process.exit(1)
}

console.log('\nOK: no rule grew past its pinned count.')
