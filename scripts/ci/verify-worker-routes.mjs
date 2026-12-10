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

const configPath = process.argv[2]
if (!configPath) {
  console.error('usage: verify-worker-routes.mjs <config-path>')
  process.exit(2)
}

const config = JSON.parse(fs.readFileSync(configPath, 'utf8'))
const scriptName = config.name
if (config.routes !== undefined && !Array.isArray(config.routes)) {
  console.error('config declares routes that are not an array; refusing to deploy')
  process.exit(1)
}
const routes = (config.routes ?? []).filter(
  (route) => typeof route === 'object' && typeof route.pattern === 'string',
)

if (!scriptName) {
  console.error('config declares no worker name')
  process.exit(1)
}
if (routes.length === 0) {
  console.error('config declares no routes; refusing to deploy without them')
  process.exit(1)
}

const token = process.env.CLOUDFLARE_API_TOKEN
if (!token) {
  console.error('CLOUDFLARE_API_TOKEN is required')
  process.exit(1)
}

async function api(path) {
  const response = await fetch(`${API}${path}`, {
    headers: { Authorization: `Bearer ${token}` },
  })
  const body = await response.json()
  if (!body.success) {
    const reason = (body.errors ?? []).map((error) => error.message).join('; ')
    throw new Error(`${path}: ${response.status} ${reason || 'request failed'}`)
  }
  return body.result
}

const zoneIds = new Map()
for (const route of routes) {
  const zoneName = route.zone_name
  if (!zoneName) {
    console.error(`route ${route.pattern} declares no zone_name`)
    process.exit(1)
  }
  if (!zoneIds.has(zoneName)) {
    const zones = await api(`/zones?name=${encodeURIComponent(zoneName)}`)
    const zone = zones.find((candidate) => candidate.name === zoneName)
    if (!zone) {
      console.error(`zone ${zoneName} is not visible to this token`)
      process.exit(1)
    }
    zoneIds.set(zoneName, zone.id)
  }
  const live = await api(`/zones/${zoneIds.get(zoneName)}/workers/routes`)
  const match = live.find((candidate) => candidate.pattern === route.pattern)
  if (!match) {
    console.error(`route ${route.pattern} is not configured in zone ${zoneName}`)
    process.exit(1)
  }
  if (match.script !== scriptName) {
    console.error(
      `route ${route.pattern} points at ${match.script}, not ${scriptName}`,
    )
    process.exit(1)
  }
  console.log(`route ok: ${route.pattern} -> ${scriptName}`)
}

delete config.routes
fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`)
console.log(`routes verified read-only; removed from ${configPath} for upload`)
