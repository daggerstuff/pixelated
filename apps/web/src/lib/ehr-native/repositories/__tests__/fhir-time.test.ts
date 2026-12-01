import { describe, it, expect } from 'vitest'

import { fhirDateTimeToInstant } from '../fhir-time'

describe('fhirDateTimeToInstant', () => {
  it('binds a year-only date at the start of that year', () => {
    expect(fhirDateTimeToInstant('2024')).toBe('2024-01-01T00:00:00.000Z')
  })

  it('binds a year-month date at the start of that month', () => {
    expect(fhirDateTimeToInstant('2024-03')).toBe('2024-03-01T00:00:00.000Z')
  })

  it('binds a full date at the start of that day', () => {
    expect(fhirDateTimeToInstant('2024-03-09')).toBe('2024-03-09T00:00:00.000Z')
  })

  it('keeps the instant of a zoned dateTime', () => {
    expect(fhirDateTimeToInstant('2025-01-15T10:00:00Z')).toBe(
      '2025-01-15T10:00:00.000Z',
    )
    expect(fhirDateTimeToInstant('2025-01-15T10:00:00+02:00')).toBe(
      '2025-01-15T08:00:00.000Z',
    )
  })

  it('reads a zone-less dateTime as UTC', () => {
    expect(fhirDateTimeToInstant('2025-01-15T10:00:00')).toBe(
      '2025-01-15T10:00:00.000Z',
    )
  })

  it('returns null for an absent value', () => {
    expect(fhirDateTimeToInstant(null)).toBeNull()
    expect(fhirDateTimeToInstant(undefined)).toBeNull()
    expect(fhirDateTimeToInstant('')).toBeNull()
  })

  it('rejects text that is not a FHIR dateTime', () => {
    expect(() => fhirDateTimeToInstant('not-a-date')).toThrow(RangeError)
  })
})
