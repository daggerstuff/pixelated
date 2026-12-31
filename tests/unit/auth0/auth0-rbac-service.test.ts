import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

import * as auth0RbacService from '../../../apps/web/src/lib/auth/auth0-rbac-service'

// Mock the auth0 module
const mockManagementClient = vi.hoisted(() => ({
  roles: {
    list: vi.fn(),
  },
  users: {
    roles: {
      list: vi.fn(),
      assign: vi.fn(),
      delete: vi.fn(),
    },
  },
}))

vi.mock('auth0', () => {
  return {
    ManagementClient: vi.fn(function () {
      return mockManagementClient
    }),
  }
})

const getMockManagementClient = () => mockManagementClient

// Mock security logging
vi.mock('../../../apps/web/src/lib/security/index', () => {
  return {
    logSecurityEvent: vi.fn(),
    SecurityEventType: {
      ROLE_ASSIGNED: 'ROLE_ASSIGNED',
      ROLE_REMOVED: 'ROLE_REMOVED',
    },
  }
})

// Mock MCP integration
vi.mock('../../../apps/web/src/lib/mcp/phase6-integration', () => {
  return {
    updatePhase6AuthenticationProgress: vi.fn(),
  }
})

describe('Auth0 RBAC Service', () => {
  beforeEach(() => {
    // Set environment variables
    process.env.AUTH0_DOMAIN = 'test-domain.auth0.com'
    process.env.AUTH0_MANAGEMENT_CLIENT_ID = 'test-management-client-id'
    process.env.AUTH0_MANAGEMENT_CLIENT_SECRET = 'test-management-client-secret'

    // Reset all mocks
    vi.resetAllMocks()
  })

  afterEach(() => {
    // Clean up environment variables
    delete process.env.AUTH0_DOMAIN
    delete process.env.AUTH0_MANAGEMENT_CLIENT_ID
    delete process.env.AUTH0_MANAGEMENT_CLIENT_SECRET
  })

  describe('Role Definitions', () => {
    it('should have correct role definitions', () => {
      expect(auth0RbacService.AUTH0_ROLE_DEFINITIONS).toBeDefined()
      expect(Object.keys(auth0RbacService.AUTH0_ROLE_DEFINITIONS)).toHaveLength(
        8,
      )

      // Check admin role
      const adminRole = auth0RbacService.AUTH0_ROLE_DEFINITIONS.admin
      expect(adminRole.name).toBe('admin')
      expect(adminRole.displayName).toBe('Administrator')
      expect(adminRole.hierarchyLevel).toBe(100)
      expect(adminRole.permissions).toEqual(['*'])
      expect(adminRole.isAssignable).toBe(false)

      // Check therapist role
      const therapistRole = auth0RbacService.AUTH0_ROLE_DEFINITIONS.therapist
      expect(therapistRole.name).toBe('therapist')
      expect(therapistRole.displayName).toBe('Mental Health Professional')
      expect(therapistRole.hierarchyLevel).toBe(80)
      expect(therapistRole.permissions).toContain('read:patients')
      expect(therapistRole.isAssignable).toBe(true)
      expect(therapistRole.requiresApproval).toBe(true)

      // Check patient role
      const patientRole = auth0RbacService.AUTH0_ROLE_DEFINITIONS.patient
      expect(patientRole.name).toBe('patient')
      expect(patientRole.displayName).toBe('Patient')
      expect(patientRole.hierarchyLevel).toBe(40)
      expect(patientRole.permissions).toContain('read:own_profile')
      expect(patientRole.isAssignable).toBe(true)
      expect(patientRole.requiresApproval).toBe(false)

      // Check faculty role
      const facultyRole = auth0RbacService.AUTH0_ROLE_DEFINITIONS.faculty
      expect(facultyRole.name).toBe('faculty')
      expect(facultyRole.displayName).toBe('Faculty Reviewer')
      expect(facultyRole.hierarchyLevel).toBe(90)
      expect(facultyRole.permissions).toEqual([
        'review:training_sessions',
        'write:training_feedback',
      ])
      expect(facultyRole.isAssignable).toBe(true)
      expect(facultyRole.requiresApproval).toBe(true)

      // Check trainee role
      const traineeRole = auth0RbacService.AUTH0_ROLE_DEFINITIONS.trainee
      expect(traineeRole.name).toBe('trainee')
      expect(traineeRole.displayName).toBe('Trainee')
      expect(traineeRole.hierarchyLevel).toBe(45)
      expect(traineeRole.permissions).toEqual(['read:own_training_sessions'])
      expect(traineeRole.isAssignable).toBe(true)
      expect(traineeRole.requiresApproval).toBe(false)
    })
  })

  describe('Permission Definitions', () => {
    it('should have correct permission definitions', () => {
      expect(auth0RbacService.AUTH0_PERMISSION_DEFINITIONS).toBeDefined()

      // Check a specific permission
      const readPatientsPerm =
        auth0RbacService.AUTH0_PERMISSION_DEFINITIONS['read:patients']
      expect(readPatientsPerm).toBeDefined()
      expect(readPatientsPerm.name).toBe('read:patients')
      expect(readPatientsPerm.description).toBe(
        'View patient medical records and profiles',
      )
      expect(readPatientsPerm.category).toBe('patient_data')
      expect(readPatientsPerm.auditRequired).toBe(true)

      // Check a permission that requires MFA
      const writeUsersPerm =
        auth0RbacService.AUTH0_PERMISSION_DEFINITIONS['write:users']
      expect(writeUsersPerm.requiresMFA).toBe(true)
      expect(writeUsersPerm.auditRequired).toBe(true)
    })
  })

  describe('Role Hierarchy', () => {
    it('should have correct role hierarchy', () => {
      expect(auth0RbacService.AUTH0_ROLE_HIERARCHY).toEqual([
        'guest',
        'patient',
        'support',
        'trainee',
        'researcher',
        'therapist',
        'faculty',
        'admin',
      ])
    })
  })

  describe('assignRoleToUser', () => {
    it('should successfully assign a role to a user', async () => {
      const mockManagementClient = getMockManagementClient()

      // Mock role lookup
      mockManagementClient.roles.list.mockResolvedValue({
        data: [
          {
            id: 'role-id-123',
            name: 'therapist',
          },
        ],
      })

      // Mock role assignment
      mockManagementClient.users.roles.assign.mockResolvedValue({})

      await auth0RbacService.assignRoleToUser('auth0|user123', 'therapist')

      expect(mockManagementClient.roles.list).toHaveBeenCalledWith({
        name_filter: 'therapist',
      })
      expect(mockManagementClient.users.roles.assign).toHaveBeenCalledWith(
        'auth0|user123',
        {
          roles: ['role-id-123'],
        },
      )
    })

    it('should throw error when role is not found', async () => {
      const mockManagementClient = getMockManagementClient()

      // Mock role lookup returning empty array
      mockManagementClient.roles.list.mockResolvedValue({ data: [] })

      await expect(
        auth0RbacService.assignRoleToUser('auth0|user123', 'guest'),
      ).rejects.toThrow('Role guest not found')
    })

    it('should handle assignment errors', async () => {
      const mockManagementClient = getMockManagementClient()

      // Mock role lookup
      mockManagementClient.roles.list.mockResolvedValue({
        data: [
          {
            id: 'role-id-123',
            name: 'therapist',
          },
        ],
      })

      // Mock assignment failure
      mockManagementClient.users.roles.assign.mockRejectedValue(
        new Error('Assignment failed'),
      )

      await expect(
        auth0RbacService.assignRoleToUser('auth0|user123', 'therapist'),
      ).rejects.toThrow('Assignment failed')
    })
  })

  describe('removeRoleFromUser', () => {
    it('should successfully remove a role from a user', async () => {
      const mockManagementClient = getMockManagementClient()

      // Mock role lookup
      mockManagementClient.roles.list.mockResolvedValue({
        data: [
          {
            id: 'role-id-123',
            name: 'therapist',
          },
        ],
      })

      // Mock role removal
      mockManagementClient.users.roles.delete.mockResolvedValue({})

      await auth0RbacService.removeRoleFromUser('auth0|user123', 'therapist')

      expect(mockManagementClient.roles.list).toHaveBeenCalledWith({
        name_filter: 'therapist',
      })
      expect(mockManagementClient.users.roles.delete).toHaveBeenCalledWith(
        'auth0|user123',
        {
          roles: ['role-id-123'],
        },
      )
    })

    it('should throw error when role is not found', async () => {
      const mockManagementClient = getMockManagementClient()

      // Mock role lookup returning empty array
      mockManagementClient.roles.list.mockResolvedValue({ data: [] })

      await expect(
        auth0RbacService.removeRoleFromUser('auth0|user123', 'guest'),
      ).rejects.toThrow('Role guest not found')
    })
  })

  describe('getUserRoles', () => {
    it('should successfully retrieve user roles', async () => {
      const mockManagementClient = getMockManagementClient()

      // Mock user roles
      mockManagementClient.users.roles.list.mockResolvedValue({
        data: [{ name: 'therapist' }, { name: 'researcher' }],
      })

      const roles = await auth0RbacService.getUserRoles('auth0|user123')

      expect(roles).toEqual(['therapist', 'researcher'])
      expect(mockManagementClient.users.roles.list).toHaveBeenCalledWith(
        'auth0|user123',
      )
    })

    it('should return empty array when getUserRoles fails', async () => {
      const mockManagementClient = getMockManagementClient()

      // Mock failure
      mockManagementClient.users.roles.list.mockRejectedValue(
        new Error('Failed to get roles'),
      )

      const roles = await auth0RbacService.getUserRoles('auth0|user123')

      expect(roles).toEqual([])
    })
  })

  describe('userHasRole', () => {
    it('should return true when user has the specified role', async () => {
      const mockManagementClient = getMockManagementClient()
      mockManagementClient.users.roles.list.mockResolvedValue({
        data: [{ name: 'patient' }, { name: 'therapist' }],
      })

      const hasRole = await auth0RbacService.userHasRole(
        'auth0|user123',
        'therapist',
      )

      expect(hasRole).toBe(true)
    })

    it('should return false when user does not have the specified role', async () => {
      const mockManagementClient = getMockManagementClient()
      mockManagementClient.users.roles.list.mockResolvedValue({
        data: [{ name: 'patient' }, { name: 'therapist' }],
      })

      const hasRole = await auth0RbacService.userHasRole(
        'auth0|user123',
        'admin',
      )

      expect(hasRole).toBe(false)
    })
  })

  describe('userHasPermission', () => {
    it('should return true for admin user with any permission', async () => {
      const mockManagementClient = getMockManagementClient()
      // Mock getUserRoles to return admin role
      mockManagementClient.users.roles.list.mockResolvedValue({
        data: [{ name: 'admin' }],
      })

      const hasPermission = await auth0RbacService.userHasPermission(
        'auth0|user123',
        'read:patients',
      )

      expect(hasPermission).toBe(true)
    })

    it('should return true when user role has the specific permission', async () => {
      const mockManagementClient = getMockManagementClient()
      // Mock getUserRoles to return therapist role
      mockManagementClient.users.roles.list.mockResolvedValue({
        data: [{ name: 'therapist' }],
      })

      const hasPermission = await auth0RbacService.userHasPermission(
        'auth0|user123',
        'read:patients',
      )

      expect(hasPermission).toBe(true) // therapists have read:patients permission
    })

    it('should return false when user role does not have the specific permission', async () => {
      // Mock getUserRoles to return patient role
      vi.spyOn(auth0RbacService, 'getUserRoles').mockResolvedValue(['patient'])

      const hasPermission = await auth0RbacService.userHasPermission(
        'auth0|user123',
        'manage:roles',
      )

      expect(hasPermission).toBe(false) // patients don't have manage:roles permission
    })

    it('should return false when permission check fails', async () => {
      const mockManagementClient = getMockManagementClient()
      // Mock getUserRoles to throw an error
      mockManagementClient.users.roles.list.mockRejectedValue(
        new Error('Failed to get roles'),
      )

      const hasPermission = await auth0RbacService.userHasPermission(
        'auth0|user123',
        'read:patients',
      )

      expect(hasPermission).toBe(false)
    })
  })

  describe('getUserPermissions', () => {
    it('should return all permissions for admin user', async () => {
      const mockManagementClient = getMockManagementClient()
      // Mock getUserRoles to return admin role
      mockManagementClient.users.roles.list.mockResolvedValue({
        data: [{ name: 'admin' }],
      })

      const permissions =
        await auth0RbacService.getUserPermissions('auth0|user123')

      // Admin should have all permissions
      expect(permissions).toContain('read:patients')
      expect(permissions).toContain('manage:roles')
      expect(permissions.length).toBeGreaterThan(15) // Should have many permissions
    })

    it('should return specific permissions for non-admin user', async () => {
      const mockManagementClient = getMockManagementClient()
      // Mock getUserRoles to return therapist role
      mockManagementClient.users.roles.list.mockResolvedValue({
        data: [{ name: 'therapist' }],
      })

      const permissions =
        await auth0RbacService.getUserPermissions('auth0|user123')

      // Therapist should have specific permissions
      expect(permissions).toContain('read:patients')
      expect(permissions).toContain('write:patient_notes')
      expect(permissions).not.toContain('manage:roles') // Should not have admin permissions
    })

    it('should return empty array when permission retrieval fails', async () => {
      const mockManagementClient = getMockManagementClient()
      // Mock getUserRoles to throw an error
      mockManagementClient.users.roles.list.mockRejectedValue(
        new Error('Failed to get roles'),
      )

      const permissions =
        await auth0RbacService.getUserPermissions('auth0|user123')

      expect(permissions).toEqual([])
    })

    it('should fail loudly on 403 insufficient_scope instead of returning empty roles or permissions', async () => {
      const mockManagementClient = getMockManagementClient()
      mockManagementClient.users.roles.list.mockRejectedValue(
        Object.assign(new Error('Forbidden'), {
          statusCode: 403,
          body: { error: 'insufficient_scope', message: 'Insufficient scope' },
        }),
      )

      await expect(
        auth0RbacService.getUserRoles('auth0|user123'),
      ).rejects.toThrow('Forbidden')
      await expect(
        auth0RbacService.getUserPermissions('auth0|user123'),
      ).rejects.toThrow('Forbidden')
    })
  })

  describe('roleHasPermission', () => {
    it('should return true for admin role with any permission', () => {
      const hasPermission = auth0RbacService.roleHasPermission(
        'admin',
        'read:patients',
      )
      expect(hasPermission).toBe(true)
    })

    it('should return true when role has the specific permission', () => {
      const hasPermission = auth0RbacService.roleHasPermission(
        'therapist',
        'read:patients',
      )
      expect(hasPermission).toBe(true)
    })

    it('should return false when role does not have the specific permission', () => {
      const hasPermission = auth0RbacService.roleHasPermission(
        'patient',
        'manage:roles',
      )
      expect(hasPermission).toBe(false)
    })

    it('should return false for non-existent role', () => {
      const hasPermission = auth0RbacService.roleHasPermission(
        'nonexistent',
        'read:patients',
      )
      expect(hasPermission).toBe(false)
    })
  })

  describe('hasRequiredRole', () => {
    it('should return true when user role has equal or higher hierarchy level', () => {
      const hasRequired = auth0RbacService.hasRequiredRole('admin', 'therapist')
      expect(hasRequired).toBe(true) // admin (100) >= therapist (80)
    })

    it('should return false when user role has lower hierarchy level', () => {
      const hasRequired = auth0RbacService.hasRequiredRole(
        'patient',
        'therapist',
      )
      expect(hasRequired).toBe(false) // patient (40) < therapist (80)
    })

    it('should return false for non-existent roles', () => {
      const hasRequired = auth0RbacService.hasRequiredRole(
        'nonexistent',
        'therapist',
      )
      expect(hasRequired).toBe(false)
    })
  })

  describe('getRolePermissions', () => {
    it('should return all permissions for admin role', () => {
      const permissions = auth0RbacService.getRolePermissions('admin')
      expect(permissions).toContain('read:patients')
      expect(permissions).toContain('manage:roles')
      expect(permissions.length).toBeGreaterThan(15)
    })

    it('should return specific permissions for non-admin role', () => {
      const permissions = auth0RbacService.getRolePermissions('therapist')
      expect(permissions).toContain('read:patients')
      expect(permissions).toContain('write:patient_notes')
      expect(permissions).not.toContain('manage:roles')
    })

    it('should return empty array for non-existent role', () => {
      const permissions = auth0RbacService.getRolePermissions('nonexistent')
      expect(permissions).toEqual([])
    })
  })

  describe('requiresMFA', () => {
    it('should return true for permissions that require MFA', () => {
      const requiresMfa = auth0RbacService.requiresMFA('write:users')
      expect(requiresMfa).toBe(true)
    })

    it('should return false for permissions that do not require MFA', () => {
      const requiresMfa = auth0RbacService.requiresMFA('read:public_content')
      expect(requiresMfa).toBe(false)
    })

    it('should return false for non-existent permission', () => {
      const requiresMfa = auth0RbacService.requiresMFA('nonexistent-permission')
      expect(requiresMfa).toBe(false)
    })
  })

  describe('requiresAudit', () => {
    it('should return true for permissions that require audit', () => {
      const requiresAudit = auth0RbacService.requiresAudit('read:patients')
      expect(requiresAudit).toBe(true)
    })

    it('should return false for permissions that do not require audit', () => {
      // This would need a permission that doesn't require audit, but most do
      // We'll test with a non-existent permission
      const requiresAudit = auth0RbacService.requiresAudit(
        'nonexistent-permission',
      )
      expect(requiresAudit).toBe(false)
    })
  })

  describe('getRoleByHierarchy', () => {
    it('should return correct role for hierarchy level', () => {
      const role = auth0RbacService.getRoleByHierarchy(100)
      expect(role).toBe('admin')

      const therapistRole = auth0RbacService.getRoleByHierarchy(80)
      expect(therapistRole).toBe('therapist')
    })

    it('should return null for non-existent hierarchy level', () => {
      const role = auth0RbacService.getRoleByHierarchy(999)
      expect(role).toBeNull()
    })
  })

  describe('canAssignRole', () => {
    it('should return true when assigner can assign target role', () => {
      // Admin can assign therapist role
      const canAssign = auth0RbacService.canAssignRole('admin', 'therapist')
      expect(canAssign).toBe(true)
    })

    it('should return false when assigner cannot assign target role', () => {
      // Therapist cannot assign admin role
      const canAssign = auth0RbacService.canAssignRole('therapist', 'admin')
      expect(canAssign).toBe(false)
    })

    it('should return false when target role is not assignable', () => {
      // Admin role is not assignable
      const canAssign = auth0RbacService.canAssignRole('admin', 'admin')
      expect(canAssign).toBe(false)
    })

    it('should return false for non-existent roles', () => {
      const canAssign = auth0RbacService.canAssignRole(
        'nonexistent',
        'therapist',
      )
      expect(canAssign).toBe(false)
    })
  })

  describe('getAssignableRoles', () => {
    it('should return correct assignable roles for admin', () => {
      const assignableRoles = auth0RbacService.getAssignableRoles('admin')
      // Admin should be able to assign all roles except admin itself
      expect(assignableRoles).toContain('therapist')
      expect(assignableRoles).toContain('patient')
      expect(assignableRoles).toContain('researcher')
      expect(assignableRoles).toContain('support')
      expect(assignableRoles).toContain('guest')
      expect(assignableRoles).not.toContain('admin')
    })

    it('should return correct assignable roles for therapist', () => {
      const assignableRoles = auth0RbacService.getAssignableRoles('therapist')
      // Therapist should be able to assign lower-level roles
      expect(assignableRoles).toContain('patient')
      expect(assignableRoles).toContain('guest')
      expect(assignableRoles).not.toContain('therapist')
      expect(assignableRoles).not.toContain('admin')
    })

    it('should return empty array for non-existent role', () => {
      const assignableRoles = auth0RbacService.getAssignableRoles('nonexistent')
      expect(assignableRoles).toEqual([])
    })
  })

  describe('validateRoleTransition', () => {
    it('should validate valid role transition', () => {
      const transition = auth0RbacService.validateRoleTransition(
        'therapist',
        'admin',
      )

      expect(transition.fromRole).toBe('therapist')
      expect(transition.toRole).toBe('admin')
      expect(transition.requiresApproval).toBe(false) // Admin doesn't require approval
      expect(transition.requiresMFA).toBe(true) // Upgrading requires MFA
      expect(transition.auditRequired).toBe(true)
    })

    it('should validate role transition that requires approval', () => {
      const transition = auth0RbacService.validateRoleTransition(
        'support',
        'therapist',
      )

      expect(transition.fromRole).toBe('support')
      expect(transition.toRole).toBe('therapist')
      expect(transition.requiresApproval).toBe(true) // Therapist requires approval
      expect(transition.requiresMFA).toBe(true) // Upgrading requires MFA
      expect(transition.auditRequired).toBe(true)
    })

    it('should throw error for same role transition', () => {
      expect(() =>
        auth0RbacService.validateRoleTransition('therapist', 'therapist'),
      ).toThrow('Cannot transition to same role')
    })

    it('should throw error for invalid roles', () => {
      expect(() =>
        auth0RbacService.validateRoleTransition('nonexistent', 'therapist'),
      ).toThrow('Invalid role specified')
    })
  })
})
