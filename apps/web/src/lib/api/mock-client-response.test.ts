import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

const routePath = join(
  dirname(fileURLToPath(import.meta.url)),
  '../../pages/api/mock-client-response.ts',
)

describe('API /mock-client-response (removed)', () => {
  it('removes the route module so it cannot return a canned client line', () => {
    expect(existsSync(routePath)).toBe(false)
  })
})
