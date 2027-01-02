/* @vitest-environment node */
import { execFileSync } from 'node:child_process'
import path from 'node:path'

import { describe, expect, it } from 'vitest'

import {
  createAiValidationToken,
  verifyAiValidationToken,
} from '../token'

const TEST_SECRET = 'test-ai-validation-secret'
const TSX_BIN = path.resolve(process.cwd(), 'node_modules/.bin/tsx')
const GENERATOR_SCRIPT = path.resolve(
  process.cwd(),
  'scripts/ci/generate-ai-validation-token.ts',
)

describe('AI validation token', () => {
  it('creates a token that verifies with the same secret', () => {
    const token = createAiValidationToken(TEST_SECRET, { now: 1_700_000_000 })
    const payload = verifyAiValidationToken(token, TEST_SECRET, {
      now: 1_700_000_010,
    })
    expect(payload).not.toBeNull()
    expect(payload?.purpose).toBe('ai-validation')
    expect(payload?.scope).toBe('validation:read')
  })

  it('rejects a token signed with a different secret', () => {
    const token = createAiValidationToken(TEST_SECRET)
    expect(verifyAiValidationToken(token, 'other-secret')).toBeNull()
  })

  it('rejects an expired token', () => {
    const token = createAiValidationToken(TEST_SECRET, {
      now: 1_700_000_000,
      expiresIn: 60,
    })
    expect(
      verifyAiValidationToken(token, TEST_SECRET, { now: 1_700_000_061 }),
    ).toBeNull()
  })

  it('rejects a tampered payload or signature', () => {
    const token = createAiValidationToken(TEST_SECRET)
    const [encoded, signature] = token.split('.')
    expect(
      verifyAiValidationToken(`${encoded}.${signature}tampered`, TEST_SECRET),
    ).toBeNull()
    expect(
      verifyAiValidationToken(`tampered.${signature}`, TEST_SECRET),
    ).toBeNull()
    expect(verifyAiValidationToken('not-a-token', TEST_SECRET)).toBeNull()
  })

  it('verifies a token produced by the workflow generator script', () => {
    const env = { ...process.env, AI_VALIDATION_SECRET: TEST_SECRET }
    delete env['GITHUB_OUTPUT']

    const token = execFileSync(TSX_BIN, [GENERATOR_SCRIPT], {
      cwd: process.cwd(),
      env,
      encoding: 'utf8',
    }).trim()

    expect(token).toContain('.')
    const payload = verifyAiValidationToken(token, TEST_SECRET)
    expect(payload?.purpose).toBe('ai-validation')
    expect(payload?.scope).toBe('validation:read')
    expect(verifyAiValidationToken(token, 'wrong-secret')).toBeNull()
  }, 20_000)
})
