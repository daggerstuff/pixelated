#!/usr/bin/env node
/**
 * Live validation sweep for the mock-surface inventory.
 *
 * Reads `apps/web/src/lib/audit/mock-surface-inventory.json`, probes every
 * registered route on a running Astro server, and classifies each response as
 * real, removed, or honest-empty. Exits non-zero if any surface is unregistered,
 * mismatches its disposition, returns 410, returns fabricated data, or returns
 * an undeclared 503 (503 is allowed only for declared unconfigured external
 * dependencies).
 *
 * Usage:
 *   node scripts/testing/sweep-mock-surfaces.mjs \
 *     --base-url http://127.0.0.1:18735 \
 *     --fixture-tokens /tmp/pilot-truth-fixture/tokens \
 *     --client-id 00000000-0000-4000-8000-0000000000a1
 *
 * Tokens may also be supplied with --admin-token/--trainee-token or
 * SWEEP_ADMIN_TOKEN/SWEEP_TRAINEE_TOKEN. Token values are never printed.
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(scriptDir, '..', '..')
const registryPath = path.join(
  repoRoot,
  'apps/web/src/lib/audit/mock-surface-inventory.json',
)

const BROWSER_USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const ALLOWED_DISPOSITIONS = new Set(['real', 'removed', 'honest-empty'])
const SOURCE_EXTENSION = /\.(astro|ts|tsx)$/
const MOCK_FILENAME_PATTERN = /mock/i
const MOCK_MARKER_PATTERN =
  /mockData|mockMetrics|mockEvents|mockStats|mockBackups|mockPolyfillData|demoPending|demoAudit|demoOverrides|SAMPLE DATA|DEMO ONLY|mock-dummy-token|Jane Doe|jane\.doe@example\.com|Math\.random\(/
const FABRICATED_LITERALS = [
  'Jane Doe',
  'jane.doe@example.com',
  'mock-dummy-token',
  'mockData',
  'mockMetrics',
  'mockEvents',
  'mockStats',
  'mockBackups',
  'mockPolyfillData',
  'SAMPLE DATA',
]

function parseArgs(argv) {
  const options = {
    baseUrl:
      process.env['SWEEP_BASE_URL'] ??
      process.env['BASE_URL'] ??
      'http://127.0.0.1:18735',
    adminToken: process.env['SWEEP_ADMIN_TOKEN'] ?? '',
    traineeToken: process.env['SWEEP_TRAINEE_TOKEN'] ?? '',
    fixtureTokens: '',
    clientId:
      process.env['SWEEP_CLIENT_ID'] ?? '00000000-0000-4000-8000-0000000000a1',
    probeSequence: 0,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    const next = argv[i + 1]
    if (arg === '--base-url' && next) {
      options.baseUrl = next
      i += 1
    } else if (arg === '--admin-token' && next) {
      options.adminToken = next
      i += 1
    } else if (arg === '--trainee-token' && next) {
      options.traineeToken = next
      i += 1
    } else if (arg === '--fixture-tokens' && next) {
      options.fixtureTokens = next
      i += 1
    } else if (arg === '--client-id' && next) {
      options.clientId = next
      i += 1
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node scripts/testing/sweep-mock-surfaces.mjs [--base-url URL] [--fixture-tokens FILE] [--admin-token TOKEN] [--trainee-token TOKEN] [--client-id UUID]',
      )
      process.exit(0)
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }
  if (options.fixtureTokens) {
    const tokens = JSON.parse(readFileSync(options.fixtureTokens, 'utf8'))
    if (Array.isArray(tokens)) {
      if (!options.adminToken && typeof tokens[2] === 'string') {
        options.adminToken = tokens[2]
      }
      if (!options.traineeToken && typeof tokens[0] === 'string') {
        options.traineeToken = tokens[0]
      }
    }
  }
  options.baseUrl = options.baseUrl.replace(/\/+$/, '')
  return options
}

function isLoginRedirect(status, location) {
  return (
    [301, 302, 303, 307, 308].includes(status) &&
    typeof location === 'string' &&
    location.includes('/login')
  )
}

function hasFabricated(text) {
  return FABRICATED_LITERALS.some((literal) => text.includes(literal))
}

function parseJson(text, contentType) {
  if (!contentType.includes('application/json') && !text.startsWith('{')) {
    return null
  }
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function authTokenFor(probe, entry, options) {
  const needsAuth =
    probe.auth === 'required' ||
    entry.auth === 'admin' ||
    entry.auth === 'authenticated'
  if (!needsAuth) return ''
  return options.adminToken || options.traineeToken || ''
}

async function probeSurface(surface, options) {
  const results = []
  for (const probe of surface.probes) {
    const probePath = probe.path.replace('{clientId}', options.clientId)
    const url = `${options.baseUrl}${probePath}`
    options.probeSequence += 1
    const headers = {
      Accept: 'text/html,application/json;q=0.9,*/*;q=0.8',
      'User-Agent': BROWSER_USER_AGENT,
      // The dev server rate-limits per client IP across all /api/ paths; a
      // distinct synthetic IP per probe keeps the sweep from tripping its own
      // budget instead of testing the surface.
      'X-Forwarded-For': `198.18.${process.pid % 250}.${(options.probeSequence % 250) + 1}`,
    }
    const token = authTokenFor(probe, surface, options)
    if (token) headers['Cookie'] = `auth_token=${token}`
    const init = {
      method: probe.method,
      headers,
      redirect: 'manual',
    }
    if (probe.body !== undefined) {
      headers['Content-Type'] = 'application/json'
      init.body = JSON.stringify(probe.body)
    }
    try {
      const response = await fetch(url, init)
      const text = await response.text()
      results.push({
        method: probe.method,
        path: probePath,
        status: response.status,
        location: response.headers.get('location') ?? '',
        text,
        json: parseJson(text, response.headers.get('content-type') ?? ''),
        fabricated: hasFabricated(text),
      })
    } catch (error) {
      results.push({
        method: probe.method,
        path: probePath,
        status: 0,
        location: '',
        text: '',
        json: null,
        fabricated: false,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
  return results
}

function normalizeLocation(location) {
  if (!location) return ''
  if (location.startsWith('http://') || location.startsWith('https://')) {
    try {
      const parsed = new URL(location)
      return `${parsed.pathname}${parsed.search}`
    } catch {
      return location
    }
  }
  return location
}

function matchesProbe(probe, result) {
  return (
    result.status === probe.expectedStatus &&
    (probe.expectedLocation === undefined ||
      normalizeLocation(result.location) === probe.expectedLocation)
  )
}

function isHonestExternal503(surface, result) {
  if (result.status !== 503) return true
  const codes = surface.allowed503Codes ?? []
  const markers = surface.allowed503Markers ?? []
  if (codes.length === 0 && markers.length === 0) return false
  const responseCode =
    result.json && typeof result.json.code === 'string'
      ? result.json.code
      : null
  if (codes.length > 0) {
    if (responseCode !== null) return codes.includes(responseCode)
    return markers.some((marker) => result.text.includes(marker))
  }
  return markers.some((marker) => result.text.includes(marker))
}

function classifySurface(surface, results) {
  if (results.some((result) => result.fabricated)) return 'fabricated'
  if (results.some((result) => result.status === 0)) return 'unreachable'
  if (results.some((result) => result.status === 410)) return 'gated'
  if (results.every((result) => [404, 405].includes(result.status))) {
    return 'removed'
  }
  const successes = results.filter(
    (result) => result.status >= 200 && result.status < 300,
  )
  if (successes.length > 0) {
    if (successes.every((result) => /"simulated"\s*:\s*true/.test(result.text))) {
      return 'honest-empty'
    }
    if (surface.disposition === 'real') return 'real'
    return 'honest-empty'
  }
  if (results.every((result) => authRefusal(result))) {
    return surface.disposition === 'real' ? 'real' : 'honest-empty'
  }
  if (surface.disposition === 'real') {
    if (surface.probes.every((probe, index) => matchesProbe(probe, results[index]))) {
      return 'real'
    }
    const legitError = [400, 401, 403, 409, 422, 503]
    if (
      results.every(
        (result) =>
          legitError.includes(result.status) ||
          isLoginRedirect(result.status, result.location),
      )
    ) {
      return 'real'
    }
  }
  if (
    results.every(
      (result) =>
        [400, 401, 403, 409, 422, 426, 503].includes(result.status) ||
        isLoginRedirect(result.status, result.location),
    )
  ) {
    return 'honest-empty'
  }
  return 'other'
}

function requiresAuth(surface) {
  return (
    surface.treatment.includes('auth') ||
    surface.auth === 'admin' ||
    surface.auth === 'authenticated'
  )
}

function authRefusal(result) {
  return (
    [401, 403].includes(result.status) ||
    isLoginRedirect(result.status, result.location)
  )
}

function surfacePasses(surface, results) {
  if (!ALLOWED_DISPOSITIONS.has(surface.disposition)) return false
  if (surface.treatment.includes('gate-410')) return false
  if (results.some((result) => result.status === 410)) return false
  if (results.some((result) => result.fabricated)) return false
  if (results.some((result) => result.status === 0)) return false
  if (
    results.some(
      (result) => result.status === 503 && !isHonestExternal503(surface, result),
    )
  ) {
    return false
  }
  if (surface.probes.some((probe, index) =>
    probe.expectedStatus !== undefined && !matchesProbe(probe, results[index]),
  )) return false
  if (classifySurface(surface, results) !== surface.disposition) return false
  const needsAuth = requiresAuth(surface)

  switch (surface.disposition) {
    case 'removed':
      return results.every((result) => [404, 405].includes(result.status))
    case 'honest-empty':
      return results.every((result) => {
        if (result.status === 503) return isHonestExternal503(surface, result)
        if (authRefusal(result)) return needsAuth
        if ([400, 409, 422].includes(result.status)) return true
        if (result.status === 426) {
          return /"simulated"\s*:\s*true/.test(result.text)
        }
        if (result.status >= 200 && result.status < 300) {
          if (/"simulated"\s*:\s*true/.test(result.text)) return true
          const markers = surface.honestMarkers ?? []
          return (
            markers.length > 0 &&
            markers.some((marker) => result.text.includes(marker))
          )
        }
        return false
      })
    case 'real':
      return results.every((result, index) => {
        if (surface.probes[index].expectedStatus !== undefined) return true
        if (result.status === 503) return isHonestExternal503(surface, result)
        if (authRefusal(result)) return needsAuth
        if ([400, 409, 422].includes(result.status)) return true
        if ([404, 405].includes(result.status)) {
          return surface.allowNotFound === true
        }
        return result.status >= 200 && result.status < 300
      })
    default:
      return false
  }
}

function formatStatuses(results) {
  const unique = [...new Set(results.map((result) => result.status))]
  return unique.map((status) => (status === 0 ? 'ERR' : String(status))).join(',')
}

function listSourceFiles(relativeDir) {
  const root = path.join(repoRoot, relativeDir)
  if (!existsSync(root)) return []
  const files = []
  for (const entry of readdirSync(root)) {
    const full = path.join(root, entry)
    if (statSync(full).isDirectory()) {
      if (entry === '__tests__' || entry === 'node_modules') continue
      files.push(...listSourceFiles(path.join(relativeDir, entry)))
      continue
    }
    if (!SOURCE_EXTENSION.test(entry)) continue
    if (/\.(test|spec)\.(ts|tsx)$/.test(entry)) continue
    files.push(path.relative(repoRoot, full))
  }
  return files
}

function findUnregisteredSurfaces(registry) {
  const registered = new Set()
  for (const surface of registry.surfaces ?? []) {
    registered.add(surface.path)
    for (const extra of surface.additionalPaths ?? []) registered.add(extra)
  }
  const allowed = new Set(
    (registry.allowedUnregisteredFiles ?? []).map((entry) => entry.path),
  )
  const offenders = []
  for (const scope of registry.sweptScopes ?? []) {
    for (const file of listSourceFiles(scope)) {
      if (registered.has(file) || allowed.has(file)) continue
      offenders.push(`unregistered file under swept path: ${file}`)
    }
  }
  for (const file of listSourceFiles('apps/web/src/pages')) {
    if (registered.has(file) || allowed.has(file)) continue
    const source = readFileSync(path.join(repoRoot, file), 'utf8')
    const name = path.basename(file)
    if (MOCK_FILENAME_PATTERN.test(name) || MOCK_MARKER_PATTERN.test(source)) {
      offenders.push(`unregistered mock surface: ${file}`)
    }
  }
  return offenders
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  const registry = JSON.parse(readFileSync(registryPath, 'utf8'))
  const surfaces = registry.surfaces
  const counts = { real: 0, gated: 0, removed: 0, 'honest-empty': 0, failed: 0 }

  console.log(
    `Sweep target: ${options.baseUrl} (${surfaces.length} inventory surfaces)`,
  )

  if ((registry.allowedDispositions ?? []).includes('gated')) {
    console.error('Sweep failed: registry allows gated surfaces (410 is forbidden)')
    process.exit(1)
  }
  const unregistered = findUnregisteredSurfaces(registry)
  if (unregistered.length > 0) {
    console.error(`Sweep failed: ${unregistered.length} unregistered surface(s)`)
    for (const offender of unregistered) console.error(`  ${offender}`)
    process.exit(1)
  }

  for (const surface of surfaces) {
    const results = await probeSurface(surface, options)
    const observed = classifySurface(surface, results)
    let passed = surfacePasses(surface, results)
    if (observed === 'gated' || results.some((result) => result.status === 410)) {
      passed = false
      counts.gated += 1
    }
    if (passed) {
      counts[observed] = (counts[observed] ?? 0) + 1
    } else {
      counts.failed += 1
    }
    const markers = [
      ...(surface.honestMarkers ?? []),
      ...(surface.allowed503Markers ?? []),
    ]
    const detail =
      surface.code && observed === 'gated'
        ? ` code=${surface.code}`
        : markers.length && observed === 'honest-empty'
          ? ` marker=${markers.find((marker) =>
              results.some((result) => result.text.includes(marker)),
            ) ?? 'none'}`
          : ''
    const first = results[0]
    console.log(
      `[${String(surface.i).padStart(2, '0')}] ${passed ? 'PASS' : 'FAIL'} ${observed.padEnd(12)} HTTP ${formatStatuses(results).padEnd(7)} ${first.method.padEnd(4)} ${first.path}${detail} (expected=${surface.disposition})`,
    )
    if (!passed) {
      for (const result of results) {
        const code = result.json?.code ? ` code=${result.json.code}` : ''
        console.log(
          `      ${result.method} ${result.path} -> HTTP ${result.status}${code}${result.error ? ` error=${result.error}` : ''}`,
        )
      }
    }
  }

  console.log(
    `Summary: real=${counts.real} gated=${counts.gated} removed=${counts.removed} honest-empty=${counts['honest-empty']} failed=${counts.failed}`,
  )
  process.exit(counts.failed === 0 ? 0 : 1)
}

main().catch((error) => {
  console.error(
    `Sweep failed to run: ${error instanceof Error ? error.message : String(error)}`,
  )
  process.exit(1)
})
