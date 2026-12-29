/**
 * Auth0 Role-Based Access Control (RBAC) Service
 * Integrates with Auth0's built-in RBAC features to manage roles and permissions
 */

import { ManagementClient } from 'auth0'

import { createBuildSafeLogger } from '../logging/build-safe-logger'
import { updatePhase6AuthenticationProgress } from '../mcp/phase6-integration'
import { logSecurityEvent, SecurityEventType } from '../security/index'
import { auth0Config } from './auth0-config'
import { throwIfInsufficientScope } from './auth0-management-scopes'
const logger = createBuildSafeLogger('auth0-rbac-service')

// Type alias for auth0 v5+ compatibility
export type ManagementClientOptionsWithClientCredentials = {
  domain: string
  clientId: string
  clientSecret: string
  audience?: string
}

// Auth0 Configuration

interface Auth0ManagementRole {
  id?: string | null
  name?: unknown
}

interface Auth0UserRole {
  name?: unknown
}

type UnknownRecord = Record<string, unknown>

function isRecord(value: unknown): value is UnknownRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function toAuth0ManagementRoles(value: unknown): Auth0ManagementRole[] {
  if (!Array.isArray(value)) {
    return []
  }

  const roles: Auth0ManagementRole[] = []
  for (const entry of value) {
    if (isRecord(entry)) {
      const role = entry
      roles.push({
        id: typeof role['id'] === 'string' ? role['id'] : undefined,
        name:
          typeof role['name'] === 'string' || Array.isArray(role['name'])
            ? role['name']
            : undefined,
      })
    }
  }
  return roles
}

function toAuth0UserRoles(value: unknown): Auth0UserRole[] {
  if (!Array.isArray(value)) {
    return []
  }

  const roles: Auth0UserRole[] = []
  for (const entry of value) {
    if (isRecord(entry)) {
      const userRole = entry
      roles.push({
        name:
          typeof userRole['name'] === 'string' ||
          typeof userRole['name'] === 'number' ||
          typeof userRole['name'] === 'boolean'
            ? String(userRole['name'])
            : userRole['name'],
      })
    }
  }
  return roles
}

function getPermissionDefinition(permission: string): Permission | undefined {
  for (const [permissionName, definition] of Object.entries(
    AUTH0_PERMISSION_DEFINITIONS,
  )) {
    if (permissionName === permission) {
      return definition
    }
  }
  return undefined
}

// Initialize Auth0 management client
let auth0Management: ManagementClient | null = null

function getAuth0ManagementConfig() {
  return {
    domain: process.env['AUTH0_DOMAIN'] ?? auth0Config.domain,
    managementClientId:
      process.env['AUTH0_MANAGEMENT_CLIENT_ID'] ??
      auth0Config.managementClientId,
    managementClientSecret:
      process.env['AUTH0_MANAGEMENT_CLIENT_SECRET'] ??
      auth0Config.managementClientSecret,
  }
}

/**
 * Initialize Auth0 management client
 */
function initializeAuth0Management() {
  if (auth0Management) {
    return
  }

  const { domain, managementClientId, managementClientSecret } =
    getAuth0ManagementConfig()

  if (!domain || !managementClientId || !managementClientSecret) {
    logger.warn(
      'Auth0 management configuration is incomplete. RBAC features may not work.',
    )
    return
  }

  auth0Management ??= new ManagementClient({
    domain,
    clientId: managementClientId,
    clientSecret: managementClientSecret,
    audience: `https://${domain}/api/v2/`,
  })
}

function requireAuth0ManagementClient() {
  initializeAuth0Management()
  if (!auth0Management) {
    throw new Error('Auth0 management client not initialized')
  }
  return auth0Management
}

// Initialize the management client
initializeAuth0Management()

// Types
export type UserRole =
  | 'admin'
  | 'faculty'
  | 'therapist'
  | 'trainee'
  | 'patient'
  | 'researcher'
  | 'support'
  | 'guest'

function isUserRole(value: unknown): value is UserRole {
  return (
    value === 'admin' ||
    value === 'faculty' ||
    value === 'therapist' ||
    value === 'trainee' ||
    value === 'patient' ||
    value === 'researcher' ||
    value === 'support' ||
    value === 'guest'
  )
}

function getRoleDefinition(roleName: string): RoleDefinition | undefined {
  if (!isUserRole(roleName)) {
    return undefined
  }
  return AUTH0_ROLE_DEFINITIONS[roleName]
}

export interface RoleDefinition {
  name: UserRole
  displayName: string
  description: string
  hierarchyLevel: number
  permissions: string[]
  restrictions: string[]
  isAssignable: boolean
  requiresApproval: boolean
}

export interface Permission {
  name: string
  description: string
  category: PermissionCategory
  requiresMFA?: boolean
  auditRequired: boolean
}

export type PermissionCategory =
  | 'user_management'
  | 'patient_data'
  | 'therapy_sessions'
  | 'research_data'
  | 'system_admin'
  | 'content_management'
  | 'analytics'
  | 'security'
  | 'training'

/**
 * 8-Role Permission Matrix for Mental Health Platform (Auth0 Compatible)
 */
export const AUTH0_ROLE_DEFINITIONS: Record<UserRole, RoleDefinition> = {
  admin: {
    name: 'admin',
    displayName: 'Administrator',
    description: 'Full system access with administrative privileges',
    hierarchyLevel: 100,
    permissions: ['*'], // All permissions
    restrictions: [],
    isAssignable: false, // Only through secure admin creation process
    requiresApproval: false,
  },

  faculty: {
    name: 'faculty',
    displayName: 'Faculty Reviewer',
    description:
      'Faculty reviewers who review trainee sessions and leave coaching feedback',
    hierarchyLevel: 90,
    permissions: ['review:training_sessions', 'write:training_feedback'],
    restrictions: [
      'cannot_access_admin_functions',
      'cannot_modify_training_content',
      'limited_to_assigned_workspace',
    ],
    isAssignable: true,
    requiresApproval: true,
  },

  therapist: {
    name: 'therapist',
    displayName: 'Mental Health Professional',
    description:
      'Licensed mental health professionals providing therapy services',
    hierarchyLevel: 80,
    permissions: [
      'read:patients',
      'write:patient_notes',
      'read:patient_assessments',
      'write:therapy_sessions',
      'read:therapy_analytics',
      'manage:patient_appointments',
      'access:therapeutic_tools',
      'read:ai_recommendations',
      'write:session_notes',
      'read:patient_history',
      'manage:therapy_goals',
      'access:crisis_intervention_tools',
      'read:own_training_sessions',
      'write:training_feedback',
    ],
    restrictions: [
      'cannot_delete_patient_data',
      'cannot_access_admin_functions',
      'cannot_view_other_therapist_sessions',
      'limited_to_assigned_patients',
    ],
    isAssignable: true,
    requiresApproval: true,
  },

  patient: {
    name: 'patient',
    displayName: 'Patient',
    description:
      'Individuals receiving mental health support and therapy services',
    hierarchyLevel: 40,
    permissions: [
      'read:own_profile',
      'write:own_profile',
      'read:own_sessions',
      'write:own_notes',
      'read:own_assessments',
      'access:therapeutic_resources',
      'book:appointments',
      'read:assigned_therapist',
      'access:self_help_tools',
      'read:personalized_content',
      'write:feedback',
      'access:crisis_support',
    ],
    restrictions: [
      'cannot_access_other_patient_data',
      'cannot_view_therapist_notes',
      'cannot_access_admin_functions',
      'cannot_view_system_analytics',
    ],
    isAssignable: true,
    requiresApproval: false,
  },

  researcher: {
    name: 'researcher',
    displayName: 'Researcher',
    description: 'Authorized researchers conducting mental health studies',
    hierarchyLevel: 60,
    permissions: [
      'read:anonymized_data',
      'read:research_analytics',
      'export:research_data',
      'access:research_tools',
      'read:study_participants',
      'write:research_notes',
      'manage:research_projects',
      'access:statistical_tools',
      'read:aggregated_insights',
      'start:training_jobs',
      'read:training_jobs',
      'manage:training_data',
    ],
    restrictions: [
      'cannot_access_identifiable_patient_data',
      'cannot_modify_patient_records',
      'cannot_access_individual_therapy_sessions',
      'data_access_limited_to_approved_studies',
    ],
    isAssignable: true,
    requiresApproval: true,
  },

  trainee: {
    name: 'trainee',
    displayName: 'Trainee',
    description:
      'Trainees completing supervised training sessions in the training journey',
    hierarchyLevel: 45,
    permissions: ['read:own_training_sessions'],
    restrictions: [
      'cannot_access_other_trainee_sessions',
      'cannot_access_admin_functions',
      'cannot_review_training_sessions',
      'limited_to_assigned_sessions',
    ],
    isAssignable: true,
    requiresApproval: false,
  },

  support: {
    name: 'support',
    displayName: 'Support Staff',
    description: 'Technical and administrative support personnel',
    hierarchyLevel: 50,
    permissions: [
      'read:user_profiles',
      'write:user_support_notes',
      'access:support_tools',
      'manage:tickets',
      'read:system_logs',
      'access:basic_analytics',
      'manage:announcements',
      'read:platform_metrics',
      'access:help_resources',
    ],
    restrictions: [
      'cannot_access_patient_therapy_data',
      'cannot_modify_user_roles',
      'cannot_access_sensitive_patient_information',
      'cannot_perform_administrative_functions',
    ],
    isAssignable: true,
    requiresApproval: true,
  },

  guest: {
    name: 'guest',
    displayName: 'Guest',
    description: 'Unauthenticated or limited access users',
    hierarchyLevel: 20,
    permissions: [
      'read:public_content',
      'access:basic_resources',
      'read:general_information',
      'access:crisis_hotline',
      'read:educational_materials',
    ],
    restrictions: [
      'cannot_access_personalized_content',
      'cannot_book_appointments',
      'cannot_view_therapist_profiles',
      'cannot_access_patient_portal',
      'session_limited_to_30_minutes',
    ],
    isAssignable: false, // Default role for unauthenticated users
    requiresApproval: false,
  },
}

export const ROLE_DEFINITIONS = AUTH0_ROLE_DEFINITIONS

/**
 * Detailed permission definitions with security requirements
 */
export const AUTH0_PERMISSION_DEFINITIONS: Record<string, Permission> = {
  // User Management Permissions
  'read:users': {
    name: 'read:users',
    description: 'View user account information',
    category: 'user_management',
    auditRequired: true,
  },
  'write:users': {
    name: 'write:users',
    description: 'Modify user account information',
    category: 'user_management',
    requiresMFA: true,
    auditRequired: true,
  },
  'delete:users': {
    name: 'delete:users',
    description: 'Delete user accounts',
    category: 'user_management',
    requiresMFA: true,
    auditRequired: true,
  },

  // Patient Data Permissions
  'read:patients': {
    name: 'read:patients',
    description: 'View patient medical records and profiles',
    category: 'patient_data',
    auditRequired: true,
  },
  'write:patient_notes': {
    name: 'write:patient_notes',
    description: 'Add clinical notes to patient records',
    category: 'patient_data',
    requiresMFA: true,
    auditRequired: true,
  },
  'read:patient_assessments': {
    name: 'read:patient_assessments',
    description: 'View patient psychological assessments',
    category: 'patient_data',
    auditRequired: true,
  },

  // Therapy Session Permissions
  'write:therapy_sessions': {
    name: 'write:therapy_sessions',
    description: 'Conduct and document therapy sessions',
    category: 'therapy_sessions',
    requiresMFA: true,
    auditRequired: true,
  },
  'read:therapy_analytics': {
    name: 'read:therapy_analytics',
    description: 'View therapy session analytics and insights',
    category: 'therapy_sessions',
    auditRequired: true,
  },

  // Research Data Permissions
  'read:anonymized_data': {
    name: 'read:anonymized_data',
    description: 'Access anonymized research datasets',
    category: 'research_data',
    auditRequired: true,
  },
  'export:research_data': {
    name: 'export:research_data',
    description: 'Export research data for analysis',
    category: 'research_data',
    requiresMFA: true,
    auditRequired: true,
  },

  // System Administration Permissions
  'manage:roles': {
    name: 'manage:roles',
    description: 'Assign and modify user roles',
    category: 'system_admin',
    requiresMFA: true,
    auditRequired: true,
  },
  'access:system_logs': {
    name: 'access:system_logs',
    description: 'View system logs and audit trails',
    category: 'system_admin',
    auditRequired: true,
  },

  // Content Management Permissions
  'manage:announcements': {
    name: 'manage:announcements',
    description: 'Create and manage platform announcements',
    category: 'content_management',
    auditRequired: true,
  },

  // Analytics Permissions
  'read:analytics': {
    name: 'read:analytics',
    description: 'View platform analytics and metrics',
    category: 'analytics',
    auditRequired: true,
  },
  'read:research_analytics': {
    name: 'read:research_analytics',
    description: 'View research-specific analytics',
    category: 'analytics',
    auditRequired: true,
  },

  // Security Permissions
  'manage:security_settings': {
    name: 'manage:security_settings',
    description: 'Configure security settings and policies',
    category: 'security',
    requiresMFA: true,
    auditRequired: true,
  },

  // Training Pipeline Permissions — PIX-3938
  'manage:fine_tuning': {
    name: 'manage:fine_tuning',
    description: 'Create, cancel, and monitor fine-tuning jobs',
    category: 'training',
    requiresMFA: true,
    auditRequired: true,
  },
  'start:training_jobs': {
    name: 'start:training_jobs',
    description: 'Submit training jobs for execution',
    category: 'training',
    auditRequired: true,
  },
  'read:training_jobs': {
    name: 'read:training_jobs',
    description: 'View training job status and results',
    category: 'training',
    auditRequired: true,
  },
  'cancel:training_jobs': {
    name: 'cancel:training_jobs',
    description: 'Cancel running training jobs',
    category: 'training',
    requiresMFA: true,
    auditRequired: true,
  },
  'manage:training_sessions': {
    name: 'manage:training_sessions',
    description: 'Create and update fishbowl training sessions',
    category: 'training',
    requiresMFA: true,
    auditRequired: true,
  },
  'read:own_training_sessions': {
    name: 'read:own_training_sessions',
    description: 'View your own training sessions',
    category: 'training',
    auditRequired: true,
  },
  'write:training_feedback': {
    name: 'write:training_feedback',
    description: 'Submit coaching feedback on training sessions',
    category: 'training',
    auditRequired: true,
  },
  'manage:training_data': {
    name: 'manage:training_data',
    description: 'Merge and prepare training datasets',
    category: 'training',
    requiresMFA: true,
    auditRequired: true,
  },
  'review:training_sessions': {
    name: 'review:training_sessions',
    description: 'Review trainee training sessions as faculty',
    category: 'training',
    auditRequired: true,
  },
}

/**
 * Role hierarchy for permission inheritance
 */
export const AUTH0_ROLE_HIERARCHY: UserRole[] = [
  'guest',
  'patient',
  'support',
  'trainee',
  'researcher',
  'therapist',
  'faculty',
  'admin',
]

/**
 * Initialize Auth0 roles and permissions
 * This should be run once during setup to create roles and permissions in Auth0
 */
export async function initializeAuth0RolesAndPermissions(): Promise<void> {
  if (!auth0Management) {
    throw new Error('Auth0 management client not initialized')
  }

  try {
    // Create permissions first (Note: Auth0 v5 manages permissions as scopes on Resource Servers)
    logger.info('Creating permissions in Auth0...')

    // Create roles and assign permissions
    logger.info('Creating roles in Auth0...')
    for (const [roleName, roleDef] of Object.entries(AUTH0_ROLE_DEFINITIONS)) {
      try {
        // Check if role already exists
        const { data: existingRoles } = await auth0Management.roles.list({
          name_filter: roleName,
        })
        const existingRole = existingRoles.find(
          (r): r is Record<string, unknown> => {
            return (
              isRecord(r) &&
              Object.hasOwn(r, 'name') &&
              typeof r['name'] === 'string' &&
              r['name'] === roleName
            )
          },
        )

        if (!existingRole) {
          // Create new role
          await auth0Management.roles.create({
            name: roleName,
            description: roleDef.description,
          })
          logger.info(`Created role: ${roleName}`)
        } else {
          logger.info(`Role already exists: ${roleName}`)
        }
      } catch (error: unknown) {
        throwIfInsufficientScope(error, `roles.create(${roleName})`)
        logger.warn(`Failed to create role ${roleName}:`, error)
      }
    }

    logger.info('Auth0 roles initialization completed')
  } catch (error: unknown) {
    logger.error('Failed to initialize Auth0 roles and permissions:', error)
    throw error
  }
}

/**
 * Assign a role to a user in Auth0
 */
export async function assignRoleToUser(
  userId: string,
  roleName: UserRole,
): Promise<void> {
  const management = requireAuth0ManagementClient()

  try {
    // Get role ID
    const roles = toAuth0ManagementRoles(
      (await management.roles.list({ name_filter: roleName })).data,
    )
    if (roles.length === 0) {
      throw new Error(`Role ${roleName} not found`)
    }

    const roleId = roles[0]?.id
    if (!roleId) {
      throw new Error(`Role ${roleName} did not return a valid id`)
    }

    // Assign role to user
    await management.users.roles.assign(userId, { roles: [roleId] })

    // Log role assignment
    logSecurityEvent(SecurityEventType.ROLE_ASSIGNED, null, {
      userId: userId,
      role: roleName,
      assignedBy: 'system',
    })

    // Update Phase 6 MCP server with role assignment progress
    await updatePhase6AuthenticationProgress(
      userId,
      `role_assigned_${roleName}`,
    )
  } catch (error: unknown) {
    logger.error(`Failed to assign role ${roleName} to user ${userId}:`, error)
    throw error
  }
}

/**
 * Remove a role from a user in Auth0
 */
export async function removeRoleFromUser(
  userId: string,
  roleName: UserRole,
): Promise<void> {
  const management = requireAuth0ManagementClient()

  try {
    // Get role ID
    const roles = toAuth0ManagementRoles(
      (await management.roles.list({ name_filter: roleName })).data,
    )
    if (roles.length === 0) {
      throw new Error(`Role ${roleName} not found`)
    }

    const roleId = roles[0]?.id
    if (!roleId) {
      throw new Error(`Role ${roleName} did not return a valid id`)
    }

    // Remove role from user
    await management.users.roles.delete(userId, { roles: [roleId] })

    // Log role removal
    logSecurityEvent(SecurityEventType.ROLE_REMOVED, null, {
      userId: userId,
      role: roleName,
      removedBy: 'system',
    })

    // Update Phase 6 MCP server with role removal progress
    await updatePhase6AuthenticationProgress(userId, `role_removed_${roleName}`)
  } catch (error: unknown) {
    logger.error(
      `Failed to remove role ${roleName} from user ${userId}:`,
      error,
    )
    throw error
  }
}

/**
 * Get user roles from Auth0
 */
export async function getUserRoles(userId: string): Promise<UserRole[]> {
  const management = requireAuth0ManagementClient()

  try {
    const userRoles = toAuth0UserRoles(
      (await management.users.roles.list(userId)).data,
    )
    return userRoles
      .map((role) => (typeof role.name === 'string' ? role.name : undefined))
      .filter((roleName): roleName is UserRole => isUserRole(roleName))
  } catch (error: unknown) {
    throwIfInsufficientScope(error, 'users.roles.list')
    logger.error(`Failed to get roles for user ${userId}:`, error)
    return []
  }
}

/**
 * Check if a user has a specific role
 */
export async function userHasRole(
  userId: string,
  roleName: UserRole,
): Promise<boolean> {
  const roles = await getUserRoles(userId)
  return roles.includes(roleName)
}

/**
 * Check if a user has a specific permission
 */
export async function userHasPermission(
  userId: string,
  permission: string,
): Promise<boolean> {
  requireAuth0ManagementClient()

  try {
    // Get user's roles
    const userRoles = await getUserRoles(userId)

    // Check if user has admin role (has all permissions)
    if (userRoles.includes('admin')) {
      return true
    }

    // Check if any of the user's roles have the required permission
    for (const roleName of userRoles) {
      const roleDef = AUTH0_ROLE_DEFINITIONS[roleName]
      if (
        roleDef.permissions.includes('*') ||
        roleDef.permissions.includes(permission)
      ) {
        return true
      }
    }

    return false
  } catch (error: unknown) {
    throwIfInsufficientScope(error, `userHasPermission(${permission})`)
    logger.error(
      `Failed to check permission ${permission} for user ${userId}:`,
      error,
    )
    return false
  }
}

/**
 * Get all permissions for a user
 */
export async function getUserPermissions(userId: string): Promise<string[]> {
  requireAuth0ManagementClient()

  try {
    // Get user's roles
    const userRoles = await getUserRoles(userId)

    // If user has admin role, return all permissions
    if (userRoles.includes('admin')) {
      return Object.keys(AUTH0_PERMISSION_DEFINITIONS)
    }

    // Collect permissions from all roles
    const permissions = new Set<string>()
    for (const roleName of userRoles) {
      const roleDef = AUTH0_ROLE_DEFINITIONS[roleName]
      if (roleDef.permissions.includes('*')) {
        // Add all permissions
        Object.keys(AUTH0_PERMISSION_DEFINITIONS).forEach((p) =>
          permissions.add(p),
        )
      } else {
        // Add specific permissions
        roleDef.permissions.forEach((p) => permissions.add(p))
      }
    }

    return Array.from(permissions)
  } catch (error: unknown) {
    throwIfInsufficientScope(error, 'getUserPermissions')
    logger.error(`Failed to get permissions for user ${userId}:`, error)
    return []
  }
}

/**
 * Check if a role has a specific permission
 */
export function roleHasPermission(role: string, permission: string): boolean {
  const roleDef = getRoleDefinition(role)
  if (!roleDef) {
    return false
  }

  // Admin has all permissions
  if (roleDef.permissions.includes('*')) return true

  return roleDef.permissions.includes(permission)
}

/**
 * Check if a role has required hierarchy level
 */
export function hasRequiredRole(
  userRole: string,
  requiredRole: string,
): boolean {
  const userRoleDef = getRoleDefinition(userRole)
  const requiredRoleDef = getRoleDefinition(requiredRole)
  if (!userRoleDef || !requiredRoleDef) {
    return false
  }

  return userRoleDef.hierarchyLevel >= requiredRoleDef.hierarchyLevel
}

/**
 * Get all permissions for a role
 */
export function getRolePermissions(role: string): string[] {
  const roleDef = getRoleDefinition(role)
  if (!roleDef) {
    return []
  }

  if (roleDef.permissions.includes('*')) {
    // Return all available permissions for admin
    return Object.keys(AUTH0_PERMISSION_DEFINITIONS)
  }

  return [...roleDef.permissions]
}

/**
 * Check if permission requires MFA
 */
export function requiresMFA(permission: string): boolean {
  const permDef = getPermissionDefinition(permission)
  return Boolean(permDef?.requiresMFA)
}

/**
 * Check if permission requires audit logging
 */
export function requiresAudit(permission: string): boolean {
  const permDef = getPermissionDefinition(permission)
  return Boolean(permDef?.auditRequired)
}

/**
 * Get role by hierarchy level
 */
export function getRoleByHierarchy(level: number): UserRole | null {
  for (const [role, def] of Object.entries(AUTH0_ROLE_DEFINITIONS)) {
    if (def.hierarchyLevel === level) {
      if (isUserRole(role)) {
        return role
      }
    }
  }
  return null
}

/**
 * Validate role assignment
 */
export function canAssignRole(
  assignerRole: string,
  targetRole: string,
): boolean {
  const assignerDef = getRoleDefinition(assignerRole)
  const targetDef = getRoleDefinition(targetRole)
  if (!assignerDef || !targetDef) {
    return false
  }

  // Cannot assign roles higher than your own
  if (targetDef.hierarchyLevel >= assignerDef.hierarchyLevel) return false

  // Target role must be assignable
  if (!targetDef.isAssignable && targetRole !== 'guest') return false

  return true
}

/**
 * Get assignable roles for a given role
 */
export function getAssignableRoles(role: string): UserRole[] {
  if (!isUserRole(role)) {
    return []
  }
  return AUTH0_ROLE_HIERARCHY.filter((targetRole) =>
    canAssignRole(role, targetRole),
  )
}

/**
 * Role transition validation
 */
export interface RoleTransition {
  fromRole: UserRole
  toRole: UserRole
  requiresApproval: boolean
  requiresMFA: boolean
  auditRequired: boolean
}

export function validateRoleTransition(
  fromRole: string,
  toRole: string,
): RoleTransition {
  if (!isUserRole(fromRole) || !isUserRole(toRole)) {
    throw new Error('Invalid role specified')
  }
  const fromDef = AUTH0_ROLE_DEFINITIONS[fromRole]
  const toDef = AUTH0_ROLE_DEFINITIONS[toRole]

  // Cannot transition to same role
  if (fromRole === toRole) {
    throw new Error('Cannot transition to same role')
  }

  // Check if target role requires approval
  const requiresApproval = toDef.requiresApproval

  // MFA required for sensitive role transitions
  const requiresMFA =
    toDef.hierarchyLevel > fromDef.hierarchyLevel ||
    toDef.permissions.includes('manage:roles') ||
    toDef.permissions.includes('*')

  // All role transitions require audit logging
  const auditRequired = true

  return {
    fromRole,
    toRole,
    requiresApproval,
    requiresMFA,
    auditRequired,
  }
}
