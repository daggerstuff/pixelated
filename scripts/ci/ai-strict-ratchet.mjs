#!/usr/bin/env node
/**
 * Strict-typing ratchet for the ai submodule's live legacy-exempt trees.
 *
 * The parent repo's mypy gate (scripts/ci/python-typecheck.sh) enforces
 * --strict on the pe service, scripts/, and tools/, but the ai/ submodule
 * tree is exempted — the pinned trees carry ~7k strict errors
 * in legacy code. This ratchet makes that debt visible and shrink-only.
 *
 * It pins two things, and both can only shrink:
 *
 * 1. Which files are legacy. Any NEW .py file under the pinned trees must pass
 *    `mypy --strict` or CI fails — the exemption never expands.
 * 2. How many strict errors each legacy file carries, per error code. Any
 *    NEW error, or an increased count, fails CI. Fixes show up as
 *    "cleaned" entries; --update is required to re-pin, and every change
 *    is visible in review.
 *
 * mypy runs dependency-light on purpose: `uv run --no-project --with mypy`
 * with --ignore-missing-imports and --no-site-packages, so CI does not
 * need the submodule's heavy ML dependency tree (torch, transformers) to
 * enforce typing, and the pinned counts are identical on dev machines
 * and bare CI runners. Third-party imports resolve to Any; the pinned
 * counts reflect the submodule's own code, consistently everywhere.
 *
 * Usage:
 *   node scripts/ci/ai-strict-ratchet.mjs            # enforce
 *   node scripts/ci/ai-strict-ratchet.mjs --update   # re-pin (deliberate)
 *   node scripts/ci/ai-strict-ratchet.mjs --prune    # drop deleted files
 */

import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve, sep } from 'node:path'

const ROOT = resolve(import.meta.dirname, '../..')
const AI_DIR = join(ROOT, 'ai')
const BASELINE_PATH = join(ROOT, 'scripts/ci/ai-strict-baseline.json')
const IGNORE_DIRS = new Set(['__pycache__', '.venv', 'venv', 'node_modules', '.git', 'data', 'wandb', 'output'])

/** The live trees the parent imports (research/quadit, pipelines, training). */
const TREES = ['research', 'pipelines', 'training']

/** Third-party libraries the pinned trees import directly, installed as real
 * wheels so mypy --strict type-checks against the same API the code runs on.
 * Versions are the resolutions in ai/uv.lock; bump them with it. fastmcp is
 * installed as fastmcp-slim: since 4.x the `fastmcp` distribution is an empty
 * meta-package and the importable, py.typed package ships in fastmcp-slim.
 * Everything is installed with --no-deps on purpose — pytest's and fastmcp's
 * own dependencies (httpx, anyio, starlette, mcp, …) are not part of the ai
 * tree's contract, and letting them resolve would make this gate's error set
 * move with every release of an unrelated HTTP client. */
const TYPE_DEPS = ['pytest==9.1.1', 'pydantic==2.13.4', 'fastmcp-slim==4.1.3']

/** The mypy release the pinned counts were measured with. `--with mypy` floats
 * to whatever release is newest at run time, and a new release shifts the error
 * set (2.5.0 added twelve errors and cleaned eight across these trees), which
 * fails the ratchet on a tree nobody touched. Bump this and re-pin the baseline
 * together. */
const MYPY_VERSION = '2.4.1'

const mypyConfig = (typeDepsPath) => `[mypy]
python_version = 3.14
strict = True
ignore_missing_imports = True
mypy_path = ${typeDepsPath}
# __main__ scripts collide on module names. training/output (and any other
# output/ dir under the pinned trees) and wandb/ run-artifact dirs hold
# gitignored files a clean CI checkout never has (training/models/ holds
# downloaded checkpoint copies of the same modules); their duplicated copies of
# the same module would otherwise collide on module names.
exclude = (__main__\\.py$|/output/|/wandb/|training/models/)

# Dev machines carry a gitignored wandb/ run-artifacts directory that
# namespace-package resolution turns into a phantom wandb module
# (attr-defined errors a clean CI checkout never sees). Treat wandb as
# untyped in both environments.
[mypy-wandb]
follow_imports = skip
`

if (!existsSync(AI_DIR)) {
  console.error('❌ ai submodule not checked out (git submodule update --init ai).')
  process.exit(1)
}

/** Recursively collect .py files, skipping build/venv and gitignored artifact
 * directories (data/, output/, wandb/) that a clean CI checkout never has. */
function collectPythonFiles(dir, acc = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (IGNORE_DIRS.has(entry.name)) continue
      collectPythonFiles(join(dir, entry.name), acc)
    } else if (entry.name.endsWith('.py')) {
      acc.push(join(dir, entry.name))
    }
  }
  return acc
}

/** Files tracked by git in the submodule (index paths, repo-relative).
 * Untracked and gitignored files exist only on dev machines — CI's clean
 * checkout never has them, so counting them makes dev runs diverge from CI.
 * Index paths (not ls-tree HEAD) so staged-but-uncommitted files are still
 * checked locally before they land. */
function trackedFiles() {
  const res = spawnSync('git', ['ls-files', '-z'], { cwd: AI_DIR })
  if (res.status !== 0) {
    console.error('❌ git ls-files failed in the ai submodule.')
    process.exit(1)
  }
  return new Set(res.stdout.toString().split('\0').filter(Boolean))
}

function readBaseline() {
  if (!existsSync(BASELINE_PATH)) return { files: [], errors: {} }
  const raw = JSON.parse(readFileSync(BASELINE_PATH, 'utf8'))
  return { files: raw.files ?? [], errors: raw.errors ?? {} }
}

function writeBaseline(baseline) {
  const files = [...new Set(baseline.files)].sort()
  const errors = {}
  for (const key of Object.keys(baseline.errors).sort()) {
    errors[key] = baseline.errors[key]
  }
  writeBaselineContent(files, errors)
}

function writeBaselineContent(files, errors) {
  writeFileSync(
    BASELINE_PATH,
    `${JSON.stringify(
      {
        $schema:
          'Legacy strict-typing debt in the ai submodule research tree, pinned by scripts/ci/ai-strict-ratchet.mjs.',
        description:
          'files: legacy .py files under the pinned ai trees. errors: "file :: code" → pinned strict-error count. ' +
          'The ratchet fails CI on any new file with strict errors, any new error key, or any ' +
          'increased count. Fixes shrink these maps; --update re-pins deliberately.',
        generatedAt: new Date().toISOString(),
        files,
        errors,
      },
      null,
      2,
    )}\n`,
    'utf8',
  )
}

/** Run dependency-light mypy --strict on the pinned trees. */
function runStrictMypy() {
  const workDir = mkdtempSync(join(tmpdir(), 'ai-strict-ratchet-'))
  const typeDepsPath = join(workDir, 'lib')
  const configPath = join(workDir, 'mypy.ini')

  const install = spawnSync(
    'uv',
    ['pip', 'install', '--python', '3.14', '--target', typeDepsPath, '--no-deps', '--quiet', ...TYPE_DEPS],
    { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 10 * 60 * 1000 },
  )
  if (install.status !== 0) {
    console.error('❌ Could not install the pinned type dependencies:')
    console.error(install.stderr || install.stdout)
    process.exit(1)
  }

  writeFileSync(configPath, mypyConfig(typeDepsPath), 'utf8')

  return spawnSync(
    'uv',
    [
      'run',
      '--no-project',
      // Pin the interpreter: unpinned, uv picks the newest available and
      // runners diverge from dev machines, shifting mypy's error set.
      '--python',
      '3.14',
      '--with',
      `mypy==${MYPY_VERSION}`,
      '--',
      'mypy',
      '--config-file',
      configPath,
      // Isolated analysis: without this, mypy searches the target
      // interpreter's site-packages, so dev machines with pytest et al.
      // installed type third-party decorators that CI's bare interpreter
      // cannot — the error set diverges between environments. The three
      // pinned libraries reach mypy through mypy_path instead, so a laptop
      // and a runner see the same view.
      '--no-site-packages',
      '--explicit-package-bases',
      '--follow-imports',
      'silent',
      '--no-error-summary',
      // Color codes break the `path:line: error: ...` parser below, which
      // reads as "zero errors" and silently passes the gate. mypy colors when
      // FORCE_COLOR/CLICOLOR_FORCE is set in the caller's shell, so pin it off.
      '--no-color-output',
      ...TREES,
    ],
    { cwd: AI_DIR, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 20 * 60 * 1000 },
  )
}

/** Strip ANSI SGR escapes so a colored mypy report still parses. */
function stripAnsi(text) {
  return text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
}

/** Parse `path:line: error: msg [code]` lines into `file :: code` counts.
 *
 * When `tracked` is provided, errors in files outside it are dropped — mypy
 * walks the trees itself, so on dev machines it also analyzes untracked and
 * gitignored files that CI's clean checkout never has. */
function parseErrorCounts(output, treePrefixes, tracked) {
  const counts = new Map()
  const perFile = new Map()
  const lineRe = new RegExp(
    `^(${treePrefixes.join('|')})/[^:]+:\\d+(?::\\d+)?: error: .*\\[([a-z-]+)\\]$`,
  )
  for (const line of stripAnsi(output).split('\n')) {
    const m = line.match(lineRe)
    if (!m) continue
    const file = line.slice(0, line.indexOf(':'))
    if (tracked && !tracked.has(file)) continue
    const code = m[2]
    const key = `${file} :: ${code}`
    counts.set(key, (counts.get(key) ?? 0) + 1)
    perFile.set(file, (perFile.get(file) ?? 0) + 1)
  }
  return { counts, perFile }
}

function main() {
  const args = process.argv.slice(2)
  const update = args.includes('--update')
  const prune = args.includes('--prune')

  if (!update && !prune && !existsSync(BASELINE_PATH)) {
    console.error(
      `Error: ai strict-typing baseline not found at ${BASELINE_PATH}. ` +
        'Refusing to treat a missing baseline as an empty legacy set; run with --update to pin it intentionally.',
    )
    return 1
  }

  const tracked = trackedFiles()
  const allFiles = TREES.flatMap((tree) =>
    existsSync(join(AI_DIR, tree)) ? collectPythonFiles(join(AI_DIR, tree)) : [],
  )
    .map((f) => relative(AI_DIR, f).split(sep).join('/'))
    .filter((f) => tracked.has(f))

  const baseline = readBaseline()
  const legacy = new Set(baseline.files)

  const stale = [...legacy].filter((f) => !allFiles.includes(f))
  const current = allFiles.filter((f) => legacy.has(f))
  const newFiles = allFiles.filter((f) => !legacy.has(f))

  console.log('═════════════════════════════════════════════════════')
  console.log('  ai submodule strict-typing ratchet')
  console.log('═════════════════════════════════════════════════════')
  console.log(`  Trees:            ${TREES.join(', ')} (in the ai submodule)`)
  console.log(`  Total .py files:  ${allFiles.length}`)
  console.log(`  Legacy (exempt):  ${current.length}`)
  if (stale.length > 0) console.log(`  Deleted since:    ${stale.length}`)
  console.log(`  New (must be strict-clean): ${newFiles.length}`)

  if (prune && stale.length > 0) {
    const errors = {}
    for (const [key, count] of Object.entries(baseline.errors)) {
      if (!stale.some((f) => key.startsWith(`${f} ::`))) errors[key] = count
    }
    writeBaseline({ files: current, errors })
    console.log(`\n  Pruned ${stale.length} deleted file(s) from the baseline.`)
    return 0
  }

  if (stale.length > 0 && !update) {
    console.log('\n  Run with --prune to remove deleted files from the baseline.')
  }

  console.log('\n  Running dependency-light mypy --strict on the pinned trees…')
  const result = runStrictMypy()
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`
  const { counts, perFile } = parseErrorCounts(output, TREES, tracked)

  const plain = stripAnsi(output)
  if (result.status !== 0 && counts.size === 0 && !/^\S+:\d+.*error:/m.test(plain)) {
    // mypy itself broke (bad config, syntax crash) — surface raw output.
    console.error(plain)
    console.error('❌ mypy did not produce a usable error report.')
    return 1
  }

  if (counts.size === 0 && /:\d+: error: /.test(plain)) {
    // Error lines exist but none matched the pinned-tree parser: the report
    // shape drifted, and reading that as "zero errors" would pass the gate
    // silently. Fail loudly instead.
    console.error(plain.slice(0, 4000))
    console.error('❌ mypy reported errors the parser could not attribute — refusing to pass.')
    return 1
  }

  const pinned = baseline.errors
  const totalErrors = [...counts.values()].reduce((a, b) => a + b, 0)
  const pinnedTotal = Object.values(pinned).reduce((a, b) => a + b, 0)
  console.log(`\n  Strict errors now:  ${totalErrors} (pinned: ${pinnedTotal})`)

  // Rule 1: no new files may carry errors.
  const newFileWithErrors = [...new Set([...perFile.keys()])].filter((f) => !legacy.has(f))

  // Rule 2: no new error keys, no increased counts.
  const regressions = []
  const cleaned = []
  for (const [key, count] of counts) {
    const pinnedCount = pinned[key]
    if (pinnedCount === undefined) regressions.push(`NEW     ${key} (x${count})`)
    else if (count > pinnedCount) regressions.push(`GREW    ${key} ${pinnedCount} → ${count}`)
    else if (count < pinnedCount) cleaned.push(`${key} ${pinnedCount} → ${count}`)
  }
  for (const key of Object.keys(pinned)) {
    if (!counts.has(key)) cleaned.push(`${key} ${pinned[key]} → 0`)
  }

  if (update) {
    writeBaselineContent(allFiles, Object.fromEntries(counts))
    console.log(`\n  Baseline re-pinned: ${allFiles.length} files, ${totalErrors} errors.`)
    return 0
  }

  if (newFileWithErrors.length > 0) {
    console.log('\n  New files with strict errors (must be fixed, not pinned):')
    for (const file of newFileWithErrors) console.log(`    ${file} (${perFile.get(file)})`)
  }
  if (regressions.length > 0) {
    console.log('\n  Regressions (new keys or grown counts):')
    for (const r of regressions.slice(0, 25)) console.log(`    ${r}`)
    if (regressions.length > 25) console.log(`    … and ${regressions.length - 25} more`)
  }
  if (cleaned.length > 0) {
    console.log(`\n  Cleaned (${cleaned.length}) — re-pin with --update to bank the fixes:`)
    // Every entry, not the first ten: a re-pin from a CI log alone needs the
    // whole list, and a run on a machine whose mypy resolves a different error
    // set has nothing else to go on.
    for (const c of cleaned) console.log(`    ${c}`)
  }

  if (regressions.length > 0 || newFileWithErrors.length > 0) {
    console.error('\n❌ Strict-typing ratchet failed: debt grew.')
    return 1
  }

  console.log('\n✅ Strict-typing ratchet held (debt did not grow).')
  return 0
}

process.exit(main())
