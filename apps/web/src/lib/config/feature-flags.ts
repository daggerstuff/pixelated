/**
 * Feature-flag registry — the single source of truth for runtime feature flags.
 *
 * Every flag is declared here with the environment variable that overrides it
 * and a safe default (off). Evaluation is a pure function of the environment,
 * so flags resolve identically on the server, in scripts, and under test.
 *
 * The registry is intentionally empty: a flag that no production code reads is
 * dead config, and `scripts/ci/flag-audit.mjs` fails on flags born dead (and
 * warns loudly when the registry is empty, so an empty audit is never reported
 * as a silent pass). The first real flag lands here together with the code it
 * gates.
 *
 * Adding a flag:
 *   1. Add an entry to `FEATURE_FLAG_REGISTRY` below with a default of `false`.
 *   2. Land the consumer in the same change, read via
 *      `isFeatureEnabled('myFlag')` — export it (and `resolveFeatureFlag`) from
 *      this module with the first flag, and never read the env var directly at
 *      the call site.
 *   3. `pnpm lint:flags` fails if the flag has no references.
 */

export interface FeatureFlagDefinition {
  /** Environment variable that overrides the default. `FEATURE_*` by convention. */
  readonly envVar: string
  /** Safe default when the env var is unset. Always ship `false`. */
  readonly default: boolean
  /** One sentence: what behavior the flag gates. */
  readonly description: string
}

export const FEATURE_FLAG_REGISTRY = {
  // Entries are added together with the production code that reads them; the
  // dead-flag audit (scripts/ci/flag-audit.mjs) rejects entries with zero
  // references.
} as const satisfies Record<string, FeatureFlagDefinition>

type FeatureFlagName = keyof typeof FEATURE_FLAG_REGISTRY

// Mapped alias, not `Record<FeatureFlagName, boolean>`: Record collapses to the
// empty object type while the registry is empty, which trips lint.
type FeatureFlags = { [K in FeatureFlagName]: boolean }

/** Explicit `"true"`/`"false"` strings; anything else falls back to the default. */
export function parseOverride(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined
  const normalized = raw.trim().toLowerCase()
  if (normalized === 'true') return true
  if (normalized === 'false') return false
  return undefined
}

/** Pure evaluation of a single definition against an environment. */
export function evaluateFlag(
  definition: FeatureFlagDefinition,
  env: Record<string, string | undefined>,
): boolean {
  const override = parseOverride(env[definition.envVar])
  return override ?? definition.default
}

/**
 * Resolve a declared flag from `process.env`. Pure; not exported until a flag
 * exists, when the first consumer exports it alongside its test coverage.
 */
function resolveFeatureFlag(
  name: FeatureFlagName,
  env: Record<string, string | undefined> = process.env,
): boolean {
  return evaluateFlag(FEATURE_FLAG_REGISTRY[name], env)
}

/** All flags at once, e.g. for config bootstrap or diagnostics endpoints. */
export function getFeatureFlags(
  env: Record<string, string | undefined> = process.env,
): FeatureFlags {
  const entries = Object.entries<FeatureFlagDefinition>(
    FEATURE_FLAG_REGISTRY,
  ).map(([name, definition]): [string, boolean] => [
    name,
    evaluateFlag(definition, env),
  ])
  return Object.fromEntries(entries) as FeatureFlags
}

/**
 * Read a flag at runtime. Prefer this over caching `getFeatureFlags()`. Not
 * exported until a flag exists, when the first consumer exports it.
 */
function isFeatureEnabled(name: FeatureFlagName): boolean {
  return resolveFeatureFlag(name)
}
