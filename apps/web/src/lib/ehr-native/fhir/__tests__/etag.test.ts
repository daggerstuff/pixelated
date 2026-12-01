import { describe, expect, it } from 'vitest'

import { generateETag, getIfMatch, parseETag } from '../etag'

describe('generateETag', () => {
  it('produces the weak validator FHIR mandates', () => {
    expect(generateETag('3')).toBe('W/"3"')
  })

  it('keeps a multi-digit version intact', () => {
    expect(generateETag('42')).toBe('W/"42"')
  })
})

describe('parseETag', () => {
  it('reads the version out of a weak ETag', () => {
    expect(parseETag('W/"7"')).toBe('7')
  })

  it('reads the version out of a strong ETag', () => {
    expect(parseETag('"7"')).toBe('7')
  })

  it('tolerates surrounding whitespace', () => {
    expect(parseETag('  W/"7"  ')).toBe('7')
  })

  it('returns null for the wildcard', () => {
    expect(parseETag('*')).toBeNull()
  })

  it('returns null for a value that is not an entity tag', () => {
    expect(parseETag('7')).toBeNull()
  })
})

describe('getIfMatch', () => {
  it('reads the header from the request', () => {
    const request = new Request('http://localhost/api/ehr/v1/patients/p-1', {
      headers: { 'If-Match': 'W/"3"' },
    })
    expect(getIfMatch(request)).toBe('W/"3"')
  })

  it('returns null when the client sent no precondition', () => {
    const request = new Request('http://localhost/api/ehr/v1/patients/p-1')
    expect(getIfMatch(request)).toBeNull()
  })
})
