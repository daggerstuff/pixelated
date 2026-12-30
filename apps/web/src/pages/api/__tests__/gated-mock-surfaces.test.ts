import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

const apiDir = dirname(dirname(fileURLToPath(import.meta.url)))
const repoRoot = process.cwd()
const registryPath = join(
  repoRoot,
  'apps/web/src/lib/audit/mock-surface-inventory.json',
)

interface InventorySurface {
  route: string
  path: string
  disposition: string
}

const registry = JSON.parse(readFileSync(registryPath, 'utf8')) as {
  surfaces: InventorySurface[]
}

function listRouteFiles(dir: string): string[] {
  const files: string[] = []
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) {
      if (entry === '__tests__' || entry === 'node_modules') continue
      files.push(...listRouteFiles(full))
      continue
    }
    if (!/\.(astro|ts|tsx)$/.test(entry)) continue
    if (/\.(test|spec)\.(ts|tsx)$/.test(entry)) continue
    files.push(full)
  }
  return files
}

describe('gated mock surface refusals', () => {
  it('keeps no inventory surface on a 410 gate', () => {
    const gated = registry.surfaces.filter(
      (surface) => surface.disposition === 'gated',
    )
    expect(gated.map((surface) => surface.route)).toEqual([])
  })

  it('removes the legacy multimodal websocket route', () => {
    expect(
      existsSync(join(apiDir, 'ws/pixel/multimodal-stream.ts')),
      'legacy /api/ws/pixel/multimodal-stream route still exists',
    ).toBe(false)
  })

  it('has no route source importing goneSurfaceResponse', () => {
    const offenders = listRouteFiles(apiDir)
      .filter((file) =>
        readFileSync(file, 'utf8').includes('goneSurfaceResponse'),
      )
      .map((file) => relative(apiDir, file))
    expect(offenders).toEqual([])
  })
})
