/**
 * Tests for EHR Native Claim Service — persistence + soft delete.
 *
 * @vitest-environment node
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'

import type { RLSContext } from '@/lib/ehr-native/repositories/base-repository'

const mockClaimRepo = {
  create: vi.fn(),
  findById: vi.fn(),
  findPatientIdById: vi.fn(),
  update: vi.fn(),
  deactivate: vi.fn(),
  findByPatient: vi.fn(),
  findByStatus: vi.fn(),
  countByPatient: vi.fn(),
}

vi.mock('@/lib/db', () => ({
  query: vi.fn(),
  transaction: vi.fn(),
}))

vi.mock('@/lib/ehr-native/repositories/claim-repository', () => ({
  ClaimRepository: class MockClaimRepository {
    create = mockClaimRepo.create
    findById = mockClaimRepo.findById
    findPatientIdById = mockClaimRepo.findPatientIdById
    update = mockClaimRepo.update
    deactivate = mockClaimRepo.deactivate
    findByPatient = mockClaimRepo.findByPatient
    findByStatus = mockClaimRepo.findByStatus
    countByPatient = mockClaimRepo.countByPatient
  },
}))

const { ClaimService } = await import('../claim-service')

const rlsContext: RLSContext = {
  tenantId: 'tenant-123',
  userId: 'user-456',
  role: 'billingSpecialist',
  breakGlass: false,
}

const CLAIM_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
const PATIENT_ID = 'ffffffff-1111-2222-3333-444444444444'

const validClaim = {
  resourceType: 'Claim' as const,
  status: 'active' as const,
  type: { coding: [{ code: 'professional' }] },
  use: 'claim' as const,
  patient: { reference: `Patient/${PATIENT_ID}` },
  provider: { reference: 'Practitioner/pr-1' },
  priority: { coding: [{ code: 'normal' }] },
  total: { value: 150, currency: 'USD' },
}

describe('ClaimService', () => {
  let service: InstanceType<typeof ClaimService>

  beforeEach(() => {
    vi.clearAllMocks()
    service = new ClaimService(rlsContext)
  })

  describe('deactivateClaim', () => {
    it('soft-deletes via the repository deactivate path', async () => {
      mockClaimRepo.deactivate.mockResolvedValue({
        ...validClaim,
        id: CLAIM_ID,
        active: false,
      })

      const result = await service.deactivateClaim(CLAIM_ID)

      expect(mockClaimRepo.deactivate).toHaveBeenCalledWith(CLAIM_ID)
      expect(result?.active).toBe(false)
    })

    it('returns null when the claim does not exist', async () => {
      mockClaimRepo.deactivate.mockResolvedValue(null)

      expect(await service.deactivateClaim(CLAIM_ID)).toBeNull()
    })

    it('rejects a malformed claim ID', async () => {
      await expect(service.deactivateClaim('not-a-uuid')).rejects.toThrow(
        /Invalid claim ID/,
      )
      expect(mockClaimRepo.deactivate).not.toHaveBeenCalled()
    })
  })

  describe('listClaims', () => {
    it('lists claims for a patient with pagination', async () => {
      mockClaimRepo.findByPatient.mockResolvedValue([{ ...validClaim, id: CLAIM_ID }])

      const result = await service.listClaims({ patientId: PATIENT_ID })

      expect(mockClaimRepo.findByPatient).toHaveBeenCalledWith(
        PATIENT_ID,
        50,
        0,
      )
      expect(result).toHaveLength(1)
    })

    it('filters by status when no patient is given', async () => {
      mockClaimRepo.findByStatus.mockResolvedValue([])

      await service.listClaims({ status: 'active' })

      expect(mockClaimRepo.findByStatus).toHaveBeenCalledWith(
        'active',
        50,
        0,
      )
    })

    it('requires at least one filter', async () => {
      await expect(service.listClaims({})).rejects.toThrow(
        /at least one filter/,
      )
    })
  })

  describe('findClaimPatientId', () => {
    it('resolves the owning patient through the RLS-gated lookup', async () => {
      mockClaimRepo.findPatientIdById.mockResolvedValue(PATIENT_ID)

      const result = await service.findClaimPatientId(CLAIM_ID)

      expect(mockClaimRepo.findPatientIdById).toHaveBeenCalledWith(CLAIM_ID)
      expect(result).toBe(PATIENT_ID)
    })

    it('rejects a malformed claim ID', async () => {
      await expect(service.findClaimPatientId('not-a-uuid')).rejects.toThrow(
        /Invalid claim ID/,
      )
      expect(mockClaimRepo.findPatientIdById).not.toHaveBeenCalled()
    })
  })

  describe('getClaim', () => {
    it('returns the claim from the repository', async () => {
      mockClaimRepo.findById.mockResolvedValue({ ...validClaim, id: CLAIM_ID })

      const result = await service.getClaim(CLAIM_ID)

      expect(mockClaimRepo.findById).toHaveBeenCalledWith(CLAIM_ID)
      expect(result?.id).toBe(CLAIM_ID)
    })

    it('returns null when not found', async () => {
      mockClaimRepo.findById.mockResolvedValue(null)

      expect(await service.getClaim(CLAIM_ID)).toBeNull()
    })
  })
})
