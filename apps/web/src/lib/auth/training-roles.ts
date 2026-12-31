/**
 * Training role vocabulary and capability checks.
 *
 * The training journey distinguishes trainees from patients and faculty
 * reviewers from administrators. Legacy Auth0 role names are mapped here at
 * the boundary so callers only ever compare against the canonical vocabulary.
 */

import { hasPermission, type UserRole } from './roles'

export const FACULTY_REVIEW_PERMISSION = 'review:training_sessions'

const TRAINEE_JOURNEY_ROLES: ReadonlySet<UserRole> = new Set([
  'trainee',
  'therapist',
])

export function mapAuth0RoleToUserRole(role: string): UserRole {
  switch (role.trim().toLowerCase()) {
    case 'admin':
      return 'admin'
    case 'faculty':
    case 'supervisor':
      return 'faculty'
    case 'therapist':
      return 'therapist'
    case 'trainee':
      return 'trainee'
    case 'patient':
      return 'patient'
    case 'researcher':
      return 'researcher'
    case 'support':
      return 'support'
    case 'user':
    case 'staff':
      return 'patient'
    case 'guest':
    default:
      return 'guest'
  }
}

export function canUseTraineeJourney(role: string | null | undefined): boolean {
  if (!role) {
    return false
  }
  return TRAINEE_JOURNEY_ROLES.has(role as UserRole)
}

export function isFacultyReviewer(role: string | null | undefined): boolean {
  if (!role) {
    return false
  }
  return hasPermission(role as UserRole, FACULTY_REVIEW_PERMISSION)
}
