/** @vitest-environment node */

/**
 * Auth0 role vocabulary mapping (VAL-ROLE-004).
 *
 * `trainee` is its own role; `faculty` and the legacy `supervisor` role both
 * resolve to `faculty`; the legacy `user`/`staff` pair keeps resolving to
 * `patient`; `therapist` and `admin` keep their names.
 */

import { describe, expect, it } from 'vitest'

import { mapAuth0RoleToUserRole } from '../training-roles'

describe('Auth0 role mapping', () => {
  it.each([
    ['trainee', 'trainee'],
    ['faculty', 'faculty'],
    ['supervisor', 'faculty'],
    ['user', 'patient'],
    ['staff', 'patient'],
    ['therapist', 'therapist'],
    ['admin', 'admin'],
    ['patient', 'patient'],
    ['researcher', 'researcher'],
    ['guest', 'guest'],
  ])('maps %s to %s', (auth0Role, expected) => {
    expect(mapAuth0RoleToUserRole(auth0Role)).toBe(expected)
  })

  it.each([
    ['Trainee', 'trainee'],
    ['Faculty', 'faculty'],
    ['Supervisor', 'faculty'],
    ['Therapist', 'therapist'],
    ['Admin', 'admin'],
  ])('maps %s case-insensitively to %s', (auth0Role, expected) => {
    expect(mapAuth0RoleToUserRole(auth0Role)).toBe(expected)
  })

  it('maps unknown roles to guest', () => {
    expect(mapAuth0RoleToUserRole('unknown')).toBe('guest')
    expect(mapAuth0RoleToUserRole('')).toBe('guest')
  })
})
