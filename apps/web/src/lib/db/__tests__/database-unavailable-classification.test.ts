import { describe, expect, it } from 'vitest'

import { DatabaseUnavailableError, isDatabaseUnavailableError } from '../index'

const errorWithCode = (code: string, message = 'database error') =>
  Object.assign(new Error(message), { code })

describe('isDatabaseUnavailableError', () => {
  it('classifies SQLSTATE 3D000 (invalid_catalog_name) as database-unavailable', () => {
    expect(
      isDatabaseUnavailableError(
        errorWithCode('3D000', 'database "missing" does not exist'),
      ),
    ).toBe(true)
    expect(isDatabaseUnavailableError({ code: '3D000' })).toBe(true)
  })

  it('keeps the existing transient connection classification', () => {
    expect(isDatabaseUnavailableError(errorWithCode('ECONNREFUSED'))).toBe(true)
    expect(isDatabaseUnavailableError(errorWithCode('08006'))).toBe(true)
    expect(isDatabaseUnavailableError(errorWithCode('57P03'))).toBe(true)
    expect(
      isDatabaseUnavailableError(new DatabaseUnavailableError('timeout')),
    ).toBe(true)
  })

  it('returns false for non-database errors and unrelated SQLSTATEs', () => {
    expect(isDatabaseUnavailableError(new Error('boom'))).toBe(false)
    expect(
      isDatabaseUnavailableError(errorWithCode('23505', 'unique violation')),
    ).toBe(false)
    expect(
      isDatabaseUnavailableError(errorWithCode('42601', 'syntax error')),
    ).toBe(false)
    expect(isDatabaseUnavailableError(null)).toBe(false)
    expect(isDatabaseUnavailableError(undefined)).toBe(false)
    expect(isDatabaseUnavailableError('3D000')).toBe(false)
    expect(isDatabaseUnavailableError({ code: 3 })).toBe(false)
  })
})
