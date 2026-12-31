import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

const routeDir = dirname(dirname(fileURLToPath(import.meta.url)))
const webSrc = join(routeDir, '..', '..', '..')

const canonicalRoutes = [
  'request-export.ts',
  'list-exports.ts',
  'get-export-status.ts',
  'download-export.ts',
  'cancel-export.ts',
] as const

const deletedRoutes = [
  'export-status.ts',
  'export-request.ts',
  'initiate-export.ts',
  'create-export.ts',
  'update-export.ts',
] as const

describe('patient-rights export route contract', () => {
  it('keeps the five canonical route files', () => {
    const missing = canonicalRoutes.filter(
      (file) => !existsSync(join(routeDir, file)),
    )
    expect(missing).toEqual([])
  })

  it('deletes the five legacy mock route files', () => {
    const remaining = deletedRoutes.filter((file) =>
      existsSync(join(routeDir, file)),
    )
    expect(remaining).toEqual([])
  })

  it('removes fabricated PHI and Mongo service imports from the canonical routes', () => {
    const forbidden = [
      'dataPortabilityService',
      'mock-dummy-token',
      'Jane Doe',
      'password_hash',
    ]
    const offenders = [...canonicalRoutes, '_shared.ts'].filter((file) => {
      const source = readFileSync(join(routeDir, file), 'utf8')
      return forbidden.some((token) => source.includes(token))
    })
    expect(offenders).toEqual([])
  })

  it('removes /api/patient-rights from jwtOnly while keeping it session-bearing', () => {
    const middleware = readFileSync(join(webSrc, 'middleware.ts'), 'utf8')
    expect(middleware).not.toMatch(/pattern:\s*\/\^\\\/api\\\/patient-rights/)
    expect(middleware).toContain("'/api/patient-rights/'")
  })
})
