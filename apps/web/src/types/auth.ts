/**
 * User role types in the application
 */
export type UserRole =
  | 'admin'
  | 'faculty'
  | 'trainee'
  | 'therapist'
  | 'client'
  | 'guest'

/**
 * Authenticated user data structure
 */
interface AuthUser {
  id: string
  email: string
  name: string
  image: string
  role: UserRole
  fullName: string
  roles: UserRole[]
  emailVerified: boolean
  createdAt: string
  lastSignIn: string
  avatarUrl?: string
  metadata?: Record<string, unknown>
}
