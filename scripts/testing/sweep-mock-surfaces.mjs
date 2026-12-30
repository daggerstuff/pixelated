#!/usr/bin/env node
/**
 * Live validation sweep for the mock-surface inventory.
 *
 * Reads `apps/web/src/lib/audit/mock-surface-inventory.json`, probes every
 * registered route on a running Astro server, and classifies each response as
 * real, gated, removed, or honest-empty. Exits non-zero if any surface
 * mismatches its registered disposition or returns fabricated data.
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

import { readFileSync } from 'node:fs'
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

function matchesProbe(probe, result) {
  return result.status === probe.expectedStatus &&
    (probe.expectedLocation === undefined || result.location === probe.expectedLocation)
}

function classifySurface(surface, results) {
  if (results.some((result) => result.fabricated)) return 'fabricated'
  if (results.some((result) => result.status === 0)) return 'unreachable'
  if (results.every((result) => [404, 405].includes(result.status))) {
    return 'removed'
  }
  if (results.every((result) => result.status === 410)) return 'gated'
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
    return surface.disposition === 'gated' ? 'gated' : 'real'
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
  if (results.some((result) => result.fabricated)) return false
  if (results.some((result) => result.status === 0)) return false
  if (surface.probes.some((probe, index) =>
    probe.expectedStatus !== undefined && !matchesProbe(probe, results[index]),
  )) return false
  if (classifySurface(surface, results) !== surface.disposition) return false
  const needsAuth = requiresAuth(surface)

  switch (surface.disposition) {
    case 'removed':
      return results.every((result) => [404, 405].includes(result.status))
    case 'gated':
      return results.every((result) => {
        if (result.status === 410) {
          if (surface.code && result.json?.code !== surface.code) return false
          if (
            surface.honestMarkers?.length &&
            !surface.honestMarkers.some((marker) =>
              result.text.includes(marker),
            )
          ) {
            return false
          }
          return true
        }
        return needsAuth && authRefusal(result)
      })
    case 'honest-empty':
      return results.every((result) => {
        if (authRefusal(result)) return needsAuth
        if ([400, 409, 422, 503].includes(result.status)) return true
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
        if (authRefusal(result)) return needsAuth
        if ([400, 409, 422, 503].includes(result.status)) return true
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

async function main() {
  const options = parseArgs(process.argv.slice(2))
  const registry = JSON.parse(readFileSync(registryPath, 'utf8'))
  const surfaces = registry.surfaces
  const counts = { real: 0, gated: 0, removed: 0, 'honest-empty': 0, failed: 0 }

  console.log(
    `Sweep target: ${options.baseUrl} (${surfaces.length} inventory surfaces)`,
  )

  for (const surface of surfaces) {
    const results = await probeSurface(surface, options)
    const observed = classifySurface(surface, results)
    const passed = surfacePasses(surface, results)
    if (passed) {
      counts[observed] = (counts[observed] ?? 0) + 1
    } else {
      counts.failed += 1
    }
    const detail =
      surface.code && observed === 'gated'
        ? ` code=${surface.code}`
        : surface.honestMarkers?.length && observed === 'honest-empty'
          ? ` marker=${surface.honestMarkers.find((marker) =>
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
