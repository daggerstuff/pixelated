import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  SEAL_MARKER,
  isSealedValue,
  openFromStorage,
  sealForStorage,
} from './field-encryption'

const KEY = 'a'.repeat(32)

describe('field-encryption', () => {
  const originalKey = process.env['ENCRYPTION_KEY']

  beforeEach(() => {
    process.env['ENCRYPTION_KEY'] = KEY
  })

  afterEach(() => {
    if (originalKey === undefined) delete process.env['ENCRYPTION_KEY']
    else process.env['ENCRYPTION_KEY'] = originalKey
  })

  it('round-trips a JSON payload through seal/open', () => {
    const value = { resourceType: 'Patient', name: [{ family: 'Doe' }] }
    const sealed = sealForStorage(value)
    expect(sealed).not.toContain('Doe')
    const parsed = JSON.parse(sealed) as Record<string, unknown>
    expect(isSealedValue(parsed)).toBe(true)
    // pg returns jsonb as an object; both shapes must open
    expect(openFromStorage(parsed)).toEqual(value)
    expect(openFromStorage(sealed)).toEqual(value)
  })

  it('detects tampering via the GCM auth tag', () => {
    const sealed = JSON.parse(
      sealForStorage({ secret: 'x'.repeat(64) }),
    ) as Record<string, string>
    const raw = Buffer.from(sealed[SEAL_MARKER], 'base64')
    raw[raw.length - 1] = raw[raw.length - 1] ^ 0xff
    expect(() =>
      openFromStorage({ [SEAL_MARKER]: raw.toString('base64') }),
    ).toThrow()
  })

  it('passes plaintext JSONB through unchanged for legacy rows', () => {
    const legacy = { resourceType: 'Patient', id: 'p-1' }
    expect(openFromStorage(legacy)).toBe(legacy)
  })

  it('seals different ciphertexts for identical input (random IV)', () => {
    const a = sealForStorage({ a: 1 })
    const b = sealForStorage({ a: 1 })
    expect(a).not.toEqual(b)
    expect(openFromStorage(a)).toEqual({ a: 1 })
    expect(openFromStorage(b)).toEqual({ a: 1 })
  })

  it('passes values through untouched when no key is set outside production', () => {
    delete process.env['ENCRYPTION_KEY']
    const value = { resourceType: 'Patient' }
    expect(sealForStorage(value)).toBe(JSON.stringify(value))
    expect(openFromStorage(value)).toBe(value)
  })

  it('fails closed in production when no key is set', () => {
    delete process.env['ENCRYPTION_KEY']
    const originalEnv = process.env['NODE_ENV']
    process.env['NODE_ENV'] = 'production'
    try {
      expect(() => sealForStorage({ a: 1 })).toThrow(/ENCRYPTION_KEY/)
    } finally {
      process.env['NODE_ENV'] = originalEnv
    }
  })

  it('throws opening a sealed value when no key is set', () => {
    const sealed = sealForStorage({ a: 1 })
    delete process.env['ENCRYPTION_KEY']
    expect(() => openFromStorage(sealed)).toThrow(/ENCRYPTION_KEY/)
  })
})
