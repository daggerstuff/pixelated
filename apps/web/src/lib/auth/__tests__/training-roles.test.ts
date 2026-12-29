/** @vitest-environment node */

/**
 * Training capability helpers (VAL-ROLE-004).
 *
 * The training journey has two capabilities that are not simple role-name
 * equality: the trainee journey keeps legacy `therapist` accounts, and faculty
 * review admits `admin` through the existing wildcard permission rather than a
 * hardcoded role branch.
 */

import { describe, expect, it } from 'vitest'

import { hasPermission } from '../roles'
import {
  FACULTY_REVIEW_PERMISSION,
  canUseTraineeJourney,
  isFacultyReviewer,
} from '../training-roles'

describe('canUseTraineeJourney', () => {
  it.each(['trainee', 'therapist'])('allows %s', (role) => {
    expect(canUseTraineeJourney(role)).toBe(true)
  })

  it.each([
    'patient',
    'faculty',
    'admin',
    'researcher',
    'support',
    'guest',
    'supervisor',
    '',
    null,
    undefined,
  ])('denies %s', (role) => {
    expect(canUseTraineeJourney(role)).toBe(false)
  })
})

describe('isFacultyReviewer', () => {
  it.each(['faculty', 'admin'])('allows %s', (role) => {
    expect(isFacultyReviewer(role)).toBe(true)
  })

  it.each([
    'trainee',
    'therapist',
    'patient',
    'researcher',
    'support',
    'guest',
    'supervisor',
    '',
    null,
    undefined,
  ])('denies %s', (role) => {
    expect(isFacultyReviewer(role)).toBe(false)
  })

  it('admits admin through the wildcard permission, not a role-name branch', () => {
    expect(hasPermission('admin', FACULTY_REVIEW_PERMISSION)).toBe(true)
    expect(hasPermission('faculty', FACULTY_REVIEW_PERMISSION)).toBe(true)
    expect(hasPermission('therapist', FACULTY_REVIEW_PERMISSION)).toBe(false)
    expect(hasPermission('trainee', FACULTY_REVIEW_PERMISSION)).toBe(false)
  })
})
