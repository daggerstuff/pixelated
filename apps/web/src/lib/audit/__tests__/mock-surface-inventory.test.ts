import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'

import { describe, expect, it } from 'vitest'

import * as auth0AnalyticsCharts from '../../../pages/api/auth/auth0-analytics-charts'
import * as auth0EngagementAnalytics from '../../../pages/api/auth/auth0-engagement-analytics'
import * as auth0RecoveryTests from '../../../pages/api/auth/auth0-recovery-tests'
import * as biasDetectionMetrics from '../../../pages/api/bias-detection/metrics'
import * as clinicalValidity from '../../../pages/api/dashboard/clinical-validity'
import * as exportConversation from '../../../pages/api/export/conversation'
import * as backupIndex from '../../../pages/api/security/backup/index'
import * as backupRecoveryTests from '../../../pages/api/security/backup/recovery-tests'
import * as securityEvents from '../../../pages/api/security/events'
import * as productionReadiness from '../../../pages/api/v1/production-readiness'
import * as multimodalStream from '../../../pages/api/ws/pixel/multimodal-stream'

interface Probe {
  method: string
  path: string
  body?: unknown
  auth?: string
}

interface InventorySurface {
  i: number
  kind: 'api' | 'page'
  route: string
  path: string
  additionalPaths?: string[]
  auth: string
  risk: string
  treatment: string
  disposition: 'real' | 'gated' | 'removed' | 'honest-empty'
  state: string
  code?: string
  honestMarkers?: string[]
  markerPaths?: string[]
  allowNotFound?: boolean
  allowsSimulatedVariance?: boolean
  note: string
  probes: Probe[]
  [key: string]: unknown
}

interface InventoryRegistry {
  schemaVersion: number
  allowedDispositions: string[]
  allowedTreatments: string[]
  sweptScopes: string[]
  allowedUnregisteredFiles: { path: string; reason: string }[]
  surfaces: InventorySurface[]
}

type Handler = (context: unknown) => Response | Promise<Response>

const repoRoot = process.cwd()
const registryPath = path.join(
  repoRoot,
  'apps/web/src/lib/audit/mock-surface-inventory.json',
)
const registry = JSON.parse(
  readFileSync(registryPath, 'utf8'),
) as InventoryRegistry

const ALLOWED_DISPOSITIONS = [
  'real',
  'gated',
  'removed',
  'honest-empty',
] as const
const ALLOWED_TREATMENTS = new Set([
  'remove',
  'gate-410',
  'auth+gate-410',
  'auth+label',
  'auth+real',
  'auth+empty',
  'empty',
  'label',
  'real',
])
const FABRICATED_FLAGS = [
  'returnsFabricatedData',
  'fabricated',
  'fabricatedData',
  'mockPayload',
] as const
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
  'demoPending',
  'demoAudit',
  'demoOverrides',
  'SAMPLE DATA',
] as const
const MOCK_MARKER_PATTERN =
  /mockData|mockMetrics|mockEvents|mockStats|mockBackups|mockPolyfillData|demoPending|demoAudit|demoOverrides|SAMPLE DATA|DEMO ONLY|mock-dummy-token|Jane Doe|jane\.doe@example\.com|Math\.random\(/
const MOCK_FILENAME_PATTERN = /mock/i
const SOURCE_EXTENSION = /\.(astro|ts|tsx)$/

const unconditionalGatedModules: Record<string, Record<string, unknown>> = {
  'apps/web/src/pages/api/auth/auth0-analytics-charts.ts': auth0AnalyticsCharts,
  'apps/web/src/pages/api/auth/auth0-engagement-analytics.ts':
    auth0EngagementAnalytics,
  'apps/web/src/pages/api/auth/auth0-recovery-tests.ts': auth0RecoveryTests,
  'apps/web/src/pages/api/bias-detection/metrics.ts': biasDetectionMetrics,
  'apps/web/src/pages/api/dashboard/clinical-validity.ts': clinicalValidity,
  'apps/web/src/pages/api/export/conversation.ts': exportConversation,
  'apps/web/src/pages/api/security/backup/index.ts': backupIndex,
  'apps/web/src/pages/api/security/backup/recovery-tests.ts':
    backupRecoveryTests,
  'apps/web/src/pages/api/security/events.ts': securityEvents,
  'apps/web/src/pages/api/v1/production-readiness.ts': productionReadiness,
  'apps/web/src/pages/api/ws/pixel/multimodal-stream.ts': multimodalStream,
}

const DELETED_BACKUP_TABS = [
  'apps/web/src/components/admin/backup/BackupStatusTab.tsx',
  'apps/web/src/components/admin/backup/BackupConfigurationTab.tsx',
  'apps/web/src/components/admin/backup/BackupRecoveryTab.tsx',
  'apps/web/src/components/admin/backup/BackupReportTab.tsx',
  'apps/web/src/components/admin/backup/BackupLocationTab.tsx',
]

function readSource(relativePath: string): string {
  return readFileSync(path.join(repoRoot, relativePath), 'utf8')
}

function listSourceFiles(relativeDir: string): string[] {
  const root = path.join(repoRoot, relativeDir)
  if (!existsSync(root)) return []
  const files: string[] = []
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

function registeredPaths(): Set<string> {
  const paths = new Set<string>()
  for (const surface of registry.surfaces) {
    paths.add(surface.path)
    for (const extra of surface.additionalPaths ?? []) paths.add(extra)
  }
  return paths
}

const registered = registeredPaths()
const allowedUnregistered = new Set(
  registry.allowedUnregisteredFiles.map((entry) => entry.path),
)

describe('mock-surface inventory registry', () => {
  it('registers exactly the 62 inventory surfaces with unique paths and routes', () => {
    expect(registry.surfaces).toHaveLength(62)
    expect(registry.surfaces.map((s) => s.i).sort((a, b) => a - b)).toEqual(
      Array.from({ length: 62 }, (_, index) => index + 1),
    )

    const paths = registry.surfaces.flatMap((s) => [
      s.path,
      ...(s.additionalPaths ?? []),
    ])
    expect(new Set(paths).size).toBe(paths.length)

    const routes = registry.surfaces.map((s) => s.route)
    expect(new Set(routes).size).toBe(routes.length)

    for (const surface of registry.surfaces) {
      expect(['api', 'page']).toContain(surface.kind)
      expect(surface.path.startsWith('apps/web/src/pages/')).toBe(true)
      expect(surface.route.length).toBeGreaterThan(0)
      expect(surface.note.length).toBeGreaterThan(0)
      expect(ALLOWED_TREATMENTS.has(surface.treatment)).toBe(true)
      expect(registry.allowedTreatments).toContain(surface.treatment)
      expect(Array.isArray(surface.probes)).toBe(true)
      expect(surface.probes.length).toBeGreaterThan(0)
    }
  })

  it('classifies every surface as real, gated, removed, or honest-empty and never as fabricated', () => {
    for (const surface of registry.surfaces) {
      expect(
        ALLOWED_DISPOSITIONS,
        `surface #${surface.i} (${surface.route}) has invalid disposition ${surface.disposition}`,
      ).toContain(surface.disposition)
      expect(
        registry.allowedDispositions,
        `surface #${surface.i} disposition is not declared in registry.allowedDispositions`,
      ).toContain(surface.disposition)

      for (const flag of FABRICATED_FLAGS) {
        expect(
          surface[flag],
          `surface #${surface.i} (${surface.route}) is marked as returning fabricated data (${flag})`,
        ).not.toBe(true)
        expect(
          Object.prototype.hasOwnProperty.call(surface, flag),
          `surface #${surface.i} (${surface.route}) must not carry ${flag}`,
        ).toBe(false)
      }
    }
  })

  it('matches the filesystem: removed surfaces are deleted and every other surface file exists', () => {
    for (const surface of registry.surfaces) {
      const files = [surface.path, ...(surface.additionalPaths ?? [])]
      if (surface.disposition === 'removed') {
        for (const file of files) {
          expect(
            existsSync(path.join(repoRoot, file)),
            `removed surface #${surface.i} still exists at ${file}`,
          ).toBe(false)
        }
        continue
      }
      for (const file of files) {
        expect(
          existsSync(path.join(repoRoot, file)),
          `surface #${surface.i} is missing ${file}`,
        ).toBe(true)
      }
    }
  })

  it('keeps gated surfaces on stable 410 refusals with no mock bypass', async () => {
    for (const surface of registry.surfaces) {
      if (surface.disposition !== 'gated') continue
      const source = readSource(surface.path)

      expect(source).not.toMatch(/Math\.random/)
      expect(source).not.toMatch(/searchParams\.get\(['"]mock['"]\)/)
      expect(source).not.toMatch(/\?mock=true/)

      if (surface.kind === 'page') {
        expect(source).toContain('Astro.response.status = 410')
        for (const marker of surface.honestMarkers ?? []) {
          expect(source).toContain(marker)
        }
        continue
      }

      expect(surface.code).toBeTypeOf('string')
      expect(source).toContain('goneSurfaceResponse')
      expect(source).toContain(surface.code as string)

      const module = unconditionalGatedModules[surface.path]
      if (!module) continue
      const handler = module['ALL'] as Handler | undefined
      expect(handler).toBeTypeOf('function')
      for (const method of ['GET', 'POST']) {
        for (const query of ['', '?mock=true']) {
          const url = new URL(
            `http://localhost${surface.probes[0].path}${query}`,
          )
          const response = await (handler as Handler)({
            request: new Request(url.toString(), { method }),
            url,
          })
          expect(response.status).toBe(410)
          const body = (await response.json()) as Record<string, unknown>
          expect(body).toEqual({
            error: expect.any(String),
            code: surface.code,
          })
          expect(body).not.toHaveProperty('mockData')
          expect(body).not.toHaveProperty('data')
          expect(body).not.toHaveProperty('available')
        }
      }
    }
  })

  it('keeps honest-empty and labeled surfaces honest with no fabricated literals', () => {
    for (const surface of registry.surfaces) {
      if (surface.disposition === 'removed') continue
      const files = [surface.path, ...(surface.markerPaths ?? [])]
      const sources = files.map((file) => readSource(file))
      const combined = sources.join('\n')

      for (const source of sources) {
        for (const literal of FABRICATED_LITERALS) {
          expect(
            source.includes(literal),
            `surface #${surface.i} (${surface.path}) still contains fabricated literal "${literal}"`,
          ).toBe(false)
        }
        if (!surface.allowsSimulatedVariance) {
          expect(
            /Math\.random\(/.test(source),
            `surface #${surface.i} (${surface.path}) still uses Math.random()`,
          ).toBe(false)
        }
      }

      if (surface.disposition !== 'honest-empty') continue
      const markers = surface.honestMarkers ?? []
      expect(
        markers.length,
        `honest-empty surface #${surface.i} must declare honest markers`,
      ).toBeGreaterThan(0)
      expect(
        markers.some((marker) => combined.includes(marker)),
        `honest-empty surface #${surface.i} (${surface.path}) lost its honest marker (${markers.join(', ')})`,
      ).toBe(true)
    }
  })

  it('keeps real surfaces authenticated or server-guarded with no fabricated literals', () => {
    for (const surface of registry.surfaces) {
      if (surface.disposition !== 'real') continue
      const source = readSource(surface.path)

      expect(
        /getSession|resolvePageSession|getCurrentUser|Astro\.locals\.user/.test(
          source,
        ),
        `real surface #${surface.i} (${surface.path}) lost its auth/session guard`,
      ).toBe(true)
      for (const literal of FABRICATED_LITERALS) {
        expect(
          source.includes(literal),
          `real surface #${surface.i} (${surface.path}) contains fabricated literal "${literal}"`,
        ).toBe(false)
      }
      expect(source).not.toMatch(/Math\.random\(/)
    }
  })

  it('fails when an unregistered mock surface appears under the swept paths', () => {
    const unregistered: string[] = []

    for (const scope of registry.sweptScopes) {
      for (const file of listSourceFiles(scope)) {
        if (registered.has(file) || allowedUnregistered.has(file)) continue
        unregistered.push(file)
      }
    }
    expect(
      unregistered,
      `unregistered file(s) under swept paths: ${unregistered.join(', ')}`,
    ).toEqual([])

    const markerOffenders: string[] = []
    for (const file of listSourceFiles('apps/web/src/pages')) {
      const source = readSource(file)
      const name = path.basename(file)
      const flagged =
        MOCK_FILENAME_PATTERN.test(name) || MOCK_MARKER_PATTERN.test(source)
      if (!flagged) continue
      if (registered.has(file) || allowedUnregistered.has(file)) continue
      markerOffenders.push(file)
    }
    expect(
      markerOffenders,
      `unregistered mock surface(s) found: ${markerOffenders.join(', ')}`,
    ).toEqual([])
  })

  it('keeps the orphaned backup tab components deleted with no replacement mock tabs', () => {
    for (const file of DELETED_BACKUP_TABS) {
      expect(
        existsSync(path.join(repoRoot, file)),
        `orphaned mock backup tab ${file} was restored`,
      ).toBe(false)
    }
    expect(listSourceFiles('apps/web/src/components/admin/backup')).toEqual([])
  })
})
