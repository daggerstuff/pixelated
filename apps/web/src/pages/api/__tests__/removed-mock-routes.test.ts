import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

const apiDir = dirname(dirname(fileURLToPath(import.meta.url)))
const webSrc = join(apiDir, '..', '..')

const removedRoutes = [
  'export/download/[id].ts',
  'mock-client-response.ts',
  'analytics/index.ts',
] as const

const removedConsumerFiles = [
  '../components/TrainingSession.tsx',
  '../pages/TrainingSession.astro',
] as const

const forbiddenPatterns = [
  {
    name: 'imports the deleted mock-client-response module',
    pattern:
      /pages\/api\/mock-client-response|from ['"][^'"]*mock-client-response['"]/,
  },
  {
    name: 'imports the deleted export download module',
    pattern:
      /pages\/api\/export\/download|from ['"][^'"]*export\/download\/\[id\]['"]/,
  },
  {
    name: 'imports the deleted analytics index module',
    pattern:
      /pages\/api\/analytics\/index|from ['"][^'"]*api\/analytics\/index['"]/,
  },
  {
    name: 'calls the deleted mock-client-response endpoint',
    pattern: /\/api\/mock-client-response/,
  },
  {
    name: 'calls the deleted export download endpoint',
    pattern: /\/api\/export\/download\//,
  },
  {
    name: 'calls the deleted analytics index endpoint',
    pattern: /['"`]\/api\/analytics['"`]/,
  },
  {
    name: 'imports the deleted TrainingSession mock consumer',
    pattern: /from ['"][^'"]*\/TrainingSession(?:\.tsx)?['"]/,
  },
] as const

function listSourceFiles(dir: string): string[] {
  const files: string[] = []
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) {
      if (
        entry === '__tests__' ||
        entry === 'node_modules' ||
        entry === 'test'
      ) {
        continue
      }
      files.push(...listSourceFiles(full))
      continue
    }
    if (!/\.(astro|ts|tsx)$/.test(entry)) {
      continue
    }
    if (/\.(test|spec)\.(ts|tsx)$/.test(entry)) {
      continue
    }
    files.push(full)
  }
  return files
}

describe('removed dead/mock API routes and consumer', () => {
  it('deletes the three dead/mock API route files', () => {
    const remaining = removedRoutes.filter((file) =>
      existsSync(join(apiDir, file)),
    )
    expect(remaining).toEqual([])
  })

  it('deletes the legacy TrainingSession mock consumer and its page', () => {
    const remaining = removedConsumerFiles.filter((file) =>
      existsSync(join(apiDir, file)),
    )
    expect(remaining).toEqual([])
  })

  it('leaves no source imports or fetches targeting the deleted routes', () => {
    const offenders: string[] = []
    for (const file of listSourceFiles(webSrc)) {
      const source = readFileSync(file, 'utf8')
      for (const { name, pattern } of forbiddenPatterns) {
        if (pattern.test(source)) {
          offenders.push(`${relative(webSrc, file)}: ${name}`)
        }
      }
    }
    expect(offenders).toEqual([])
  })
})
