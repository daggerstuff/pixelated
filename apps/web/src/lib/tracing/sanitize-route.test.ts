import { describe, expect, it } from 'vitest'

import { sanitizeRoutePath } from './sanitize-route'

describe('sanitizeRoutePath', () => {
  it('replaces UUID path segments with :id', () => {
    expect(
      sanitizeRoutePath(
        '/api/ehr/v1/patients/123e4567-e89b-12d3-a456-426655440000',
      ),
    ).toBe('/api/ehr/v1/patients/:id')
  })

  it('replaces numeric segments with :id', () => {
    expect(sanitizeRoutePath('/api/ehr/v1/appointments/12345')).toBe(
      '/api/ehr/v1/appointments/:id',
    )
  })

  it('replaces long opaque tokens with :id', () => {
    expect(
      sanitizeRoutePath('/api/ehr/v1/files/abcdefghijklmnopqrstuvwxyz1234567'),
    ).toBe('/api/ehr/v1/files/:id')
  })

  it('keeps plain route words intact', () => {
    expect(sanitizeRoutePath('/api/ehr/v1/patients')).toBe(
      '/api/ehr/v1/patients',
    )
  })

  it('keeps trailing slash shape', () => {
    expect(sanitizeRoutePath('/api/ehr/v1/patients/')).toBe(
      '/api/ehr/v1/patients/',
    )
  })

  it('redacts any segment directly under a PHI collection, even names', () => {
    expect(sanitizeRoutePath('/api/ehr/v1/patients/John%20Doe')).toBe(
      '/api/ehr/v1/patients/:id',
    )
    expect(sanitizeRoutePath('/api/ehr/v1/patients/jane/encounters')).toBe(
      '/api/ehr/v1/patients/:id/encounters',
    )
    expect(sanitizeRoutePath('/api/ehr/v1/encounters/office-visit-2024')).toBe(
      '/api/ehr/v1/encounters/:id',
    )
  })

  it('keeps known route literals after a redacted segment', () => {
    expect(sanitizeRoutePath('/api/ehr/v1/patients/John%20Doe/chart')).toBe(
      '/api/ehr/v1/patients/:id/chart',
    )
  })
})
