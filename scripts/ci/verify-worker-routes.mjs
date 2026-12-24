#!/usr/bin/env node
/**
 * Assert the Worker's routes are live, then drop them from the deploy config.
 *
 * The deploy token carries Workers Scripts:Edit but not Workers Routes:Edit, so
 * `wrangler deploy` uploads the script and then fails the trigger sync:
 *
 *   A request to the Cloudflare API (/accounts/<account>/workers/scripts/<name>/routes)
 *   failed. - No access to the specified resource.
 *
 * Wrangler only calls the routes API when the deploy config carries routes
 * (`publishRoutes` runs when `partitionRoutes(routes).routesOnly` is non-empty),
 * and it never deletes a route that is absent from the config. So this script
 * verifies every declared route still exists and points at this Worker, then
 * removes the `routes` key so the upload step does not attempt the write.
 *
 * Usage: node scripts/ci/verify-worker-routes.mjs <config-path>
 * Environment: CLOUDFLARE_API_TOKEN
 */
import fs from 'node:fs'

const API = 'https://api.cloudflare.com/client/v4'

function fail(message) {
  console.error(message)
  process.exit(1)
}

async function api(token, path) {
  let response
  try {
    response = await fetch(`${API}${path}`, {
      headers: { Authorization: `Bearer ${token}` },
    })
  } catch (error) {
    fail(
      `Cloudflare API request failed for ${path}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  const body = await response.json().catch(() => null)
  if (!response.ok || !body?.success) {
    const reason = (body?.errors ?? [])
      .map((error) => error.message)
      .join('; ')
    fail(
      `Cloudflare API rejected ${path} (HTTP ${response.status}): ${
        reason || 'no reason returned'
      }${response.status === 403 ? ' - check CLOUDFLARE_API_TOKEN' : ''}`,
    )
  }
  return body.result
}

async function main() {
  const configPath = process.argv[2]
  if (!configPath) fail('usage: verify-worker-routes.mjs <config-path>')

  let config
  try {
    config = JSON.parse(fs.readFileSync(configPath, 'utf8'))
  } catch (error) {
    fail(
      `cannot read ${configPath}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }

  const scriptName = config.name
  if (!scriptName) fail('config declares no worker name; refusing to deploy')

  if (config.routes !== undefined && !Array.isArray(config.routes)) {
    fail('config declares routes that are not an array; refusing to deploy')
  }
  // Build Output (cloudflare.config.ts) carries no routes key; the routes are
  // managed outside the deploy, so fall back to the production pair.
  const declared = config.routes ?? [
    { pattern: 'pixelatedempathy.com/*', zone_name: 'pixelatedempathy.com' },
    { pattern: 'www.pixelatedempathy.com/*', zone_name: 'pixelatedempathy.com' },
  ]
  const routes = declared.filter(
    (route) => typeof route === 'object' && route !== null && typeof route.pattern === 'string',
  )
  if (routes.length === 0) {
    fail('config declares no routes; refusing to deploy without them')
  }

  const token = process.env.CLOUDFLARE_API_TOKEN
  if (!token) fail('CLOUDFLARE_API_TOKEN is required')

  const zoneIds = new Map()
  for (const route of routes) {
    const zoneName = route.zone_name
    if (!zoneName) fail(`route ${route.pattern} declares no zone_name`)
    if (!zoneIds.has(zoneName)) {
      const zones = await api(token, `/zones?name=${encodeURIComponent(zoneName)}`)
      const zone = zones.find((candidate) => candidate.name === zoneName)
      if (!zone) fail(`zone ${zoneName} is not visible to this token`)
      zoneIds.set(zoneName, zone.id)
    }
    const live = await api(token, `/zones/${zoneIds.get(zoneName)}/workers/routes`)
    const match = live.find((candidate) => candidate.pattern === route.pattern)
    if (!match) fail(`route ${route.pattern} is not configured in zone ${zoneName}`)
    if (match.script !== scriptName) {
      fail(`route ${route.pattern} points at ${match.script}, not ${scriptName}`)
    }
    console.log(`route ok: ${route.pattern} -> ${scriptName}`)
  }

  if (config.routes !== undefined) {
    delete config.routes
    fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`)
    console.log(`routes verified read-only; removed from ${configPath} for upload`)
  } else {
    console.log('routes verified read-only; Build Output carries no routes key to strip')
  }
}

main().catch((error) => {
  fail(error instanceof Error ? error.message : String(error))
})
