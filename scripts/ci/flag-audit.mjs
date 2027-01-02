#!/usr/bin/env node
/**
 * Dead-feature-flag audit.
 *
 * A feature flag that nothing reads is dead config: it ships as an env var and
 * a registry entry but gates no behavior. This audit fails when:
 *   - a NEW flag is added to the registry with zero references (born dead), or
 *   - a flag that was referenced at baseline time loses all its references.
 *
 * Flags that are declared but not yet consumed anywhere can be marked as
 * "staged" in the baseline, which lets work land in two steps (registry +
 * consumer) without disabling the audit; a staged flag that gains references
 * flips to "live" on the next --update.
 *
 * An empty registry is reported as an explicit warning annotation instead of a
 * silent green pass: with zero registered flags there is nothing to audit, so
 * the check must not look like it verified anything.
 *
 * Usage:
 *   node scripts/ci/flag-audit.mjs            # audit and enforce
 *   node scripts/ci/flag-audit.mjs --update   # re-pin the baseline
 *
 * Exit codes: 0 = no dead flags (or empty registry, warned), 1 = dead flags found.
 */

import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { globSync } from 'glob'

const ROOT = resolve(import.meta.dirname, '../..')
const FLAGS_PATH = resolve(ROOT, 'apps/web/src/lib/config/feature-flags.ts')
const BASELINE_PATH = resolve(import.meta.dirname, 'flag-baseline.json')

function sourceFiles() {
  return globSync('apps/web/src/**/*.{ts,tsx,astro}', {
    cwd: ROOT,
    ignore: ['**/*.test.*', 'apps/web/src/lib/config/feature-flags.ts'],
  })
}

/** Registry keys are the property names in FEATURE_FLAG_REGISTRY. */
export function parseRegistryFlagNames(source) {
  const start = source.indexOf('FEATURE_FLAG_REGISTRY = {')
  if (start === -1) throw new Error('FEATURE_FLAG_REGISTRY not found in feature-flags.ts')
  const body = source.slice(start, source.indexOf('\n}', start))
  /** @type {string[]} */
  const names = []
  for (const line of body.split('\n')) {
    const match = line.match(/^\s{2}([a-zA-Z][a-zA-Z0-9]*):\s*{/)
    if (match) names.push(match[1])
  }
  return names
}

/**
 * Count production references to a flag: direct evaluation calls and
 * config.features.<name> access. Test files and the registry itself do not count.
 */
export function countReferences(name, sources) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const patterns = [
    `isFeatureEnabled('${name}')`,
    `isFeatureEnabled("${name}")`,
    `resolveFeatureFlag('${name}'`,
  ]
  const featureAccess = new RegExp(`\\bfeatures\\.${escaped}(?![A-Za-z0-9_])`)
  let count = 0
  for (const source of sources) {
    if (patterns.some((p) => source.includes(p)) || featureAccess.test(source)) {
      count += 1
    }
  }
  return count
}

export function classifyDeadFlags({ names, current, baseline }) {
  /** @type {string[]} */
  const dead = []
  for (const name of names) {
    const refs = current[name].references
    const wasLive = (baseline[name]?.references ?? 0) > 0
    if (refs === 0) {
      if (name in baseline) {
        if (wasLive) dead.push(`${name}: was live at baseline, now has zero references.`)
      } else {
        dead.push(`${name}: added to the registry with no references (born dead).`)
      }
    }
  }
  const retired = Object.keys(baseline).filter((name) => !names.includes(name))
  return { dead, retired, vacuous: names.length === 0 }
}

function main(args = process.argv.slice(2)) {
  const update = args.includes('--update')

  const names = parseRegistryFlagNames(readFileSync(FLAGS_PATH, 'utf8'))
  const sources = sourceFiles().map((file) => readFileSync(resolve(ROOT, file), 'utf8'))
  /** @type {Record<string, {references: number}>} */
  const current = {}
  for (const name of names) current[name] = { references: countReferences(name, sources) }

  console.log('\n══════════════════════════════════════════════')
  console.log('  Dead-feature-flag audit')
  console.log('══════════════════════════════════════════════\n')
  if (names.length === 0) {
    console.log('  Registry is empty — 0 flags registered, so 0 flags were audited.')
    console.log('  This is a vacuous pass: register a flag only together with the')
    console.log('  production code that reads it, and the audit becomes enforcing again.')
    console.log(
      '::warning title=Feature-flag audit::FEATURE_FLAG_REGISTRY is empty; 0 flags audited. Register flags only with the code that reads them.',
    )
  }
  for (const name of names) {
    const refs = current[name].references
    console.log(
      `  ${name.padEnd(22)} ${refs === 0 ? 'staged (no references)' : `live (${refs} reference${refs === 1 ? '' : 's'})`}`,
    )
  }

  if (update) {
    writeFileSync(
      BASELINE_PATH,
      `${JSON.stringify(
        {
          $schema: 'Feature-flag liveness ratchet for scripts/ci/flag-audit.mjs',
          description:
            'Reference counts per registry flag. The gate fails when a new flag ' +
            'has zero references, or when a live flag (references > 0 at pin ' +
            'time) loses all references. Staged flags (0 references) must gain ' +
            'references eventually — re-pin with `node scripts/ci/flag-audit.mjs ' +
            '--update` after wiring or retiring them.',
          generatedAt: new Date().toISOString(),
          flags: current,
        },
        null,
        2,
      )}\n`,
      'utf8',
    )
    console.log(`\nBaseline written to ${BASELINE_PATH}`)
    return 0
  }

  if (!existsSync(BASELINE_PATH)) {
    console.error(`No baseline at ${BASELINE_PATH}. Run with --update first.`)
    return 1
  }
  const baseline = JSON.parse(readFileSync(BASELINE_PATH, 'utf8')).flags ?? {}
  const { dead, retired, vacuous } = classifyDeadFlags({ names, current, baseline })
  for (const name of retired) console.log(`  (retired flag removed from registry: ${name})`)

  if (dead.length > 0) {
    console.error(`\n❌ ${dead.length} dead flag(s):`)
    for (const d of dead) console.error(`  - ${d}`)
    console.error('\nWire the flag into the code it gates, or remove it from the registry.')
    return 1
  }
  if (vacuous) {
    console.log('\n⚠ No flags to audit (registry empty — see warning above).')
    return 0
  }
  console.log('\n✅ No dead feature flags.')
  return 0
}

function isDirectInvocation() {
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isDirectInvocation()) {
  process.exitCode = main()
}
