import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

const componentDir = dirname(fileURLToPath(import.meta.url))
const componentPath = join(componentDir, 'TrainingSession.tsx')
const pagePath = join(componentDir, '..', 'pages', 'TrainingSession.astro')

describe('legacy TrainingSession mock consumer', () => {
  it('is removed together with the mock-client-response dependency', () => {
    expect(existsSync(componentPath)).toBe(false)
    expect(existsSync(pagePath)).toBe(false)
  })
})
