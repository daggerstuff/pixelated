/**
 * Tests for EHR Native ServiceRequest Service — deactivation path.
 *
 * @vitest-environment node
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'

import type { RLSContext } from '@/lib/ehr-native/repositories/base-repository'

const mockServiceRequestRepo = {
  findPatientIdById: vi.fn(),
  deactivate: vi.fn(),
}

vi.mock('@/lib/db', () => ({
  query: vi.fn(),
  transaction: vi.fn(),
}))

vi.mock('@/lib/ehr-native/repositories/service-request-repository', () => ({
  ServiceRequestRepository: class MockServiceRequestRepository {
    findPatientIdById = mockServiceRequestRepo.findPatientIdById
    deactivate = mockServiceRequestRepo.deactivate
  },
}))

const { ServiceRequestService } = await import('../service-request-service')

const rlsContext: RLSContext = {
  tenantId: 'tenant-123',
  userId: 'user-456',
  role: 'physician',
  breakGlass: false,
}

const REQUEST_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
const PATIENT_ID = 'ffffffff-1111-2222-3333-444444444444'

const validServiceRequest = {
  resourceType: 'ServiceRequest' as const,
  status: 'active' as const,
  intent: 'order' as const,
  subject: { reference: `Patient/${PATIENT_ID}` },
}

describe('ServiceRequestService', () => {
  let service: InstanceType<typeof ServiceRequestService>

  beforeEach(() => {
    vi.clearAllMocks()
    service = new ServiceRequestService(rlsContext)
  })

  describe('deactivateServiceRequest', () => {
    it('soft-deletes via the repository deactivate path', async () => {
      mockServiceRequestRepo.deactivate.mockResolvedValue({
        ...validServiceRequest,
        id: REQUEST_ID,
        active: false,
      })

      const result = await service.deactivateServiceRequest(REQUEST_ID)

      expect(mockServiceRequestRepo.deactivate).toHaveBeenCalledWith(REQUEST_ID)
      expect(result?.active).toBe(false)
    })

    it('returns null when the service request does not exist', async () => {
      mockServiceRequestRepo.deactivate.mockResolvedValue(null)

      expect(await service.deactivateServiceRequest(REQUEST_ID)).toBeNull()
    })

    it('rejects a malformed service request ID', async () => {
      await expect(
        service.deactivateServiceRequest('not-a-uuid'),
      ).rejects.toThrow(/Invalid service request ID/)
      expect(mockServiceRequestRepo.deactivate).not.toHaveBeenCalled()
    })
  })

  describe('findServiceRequestPatientId', () => {
    it('resolves the owning patient through the RLS-gated lookup', async () => {
      mockServiceRequestRepo.findPatientIdById.mockResolvedValue(PATIENT_ID)

      const result = await service.findServiceRequestPatientId(REQUEST_ID)

      expect(
        mockServiceRequestRepo.findPatientIdById,
      ).toHaveBeenCalledWith(REQUEST_ID)
      expect(result).toBe(PATIENT_ID)
    })

    it('rejects a malformed service request ID', async () => {
      await expect(
        service.findServiceRequestPatientId('not-a-uuid'),
      ).rejects.toThrow(/Invalid service request ID/)
      expect(mockServiceRequestRepo.findPatientIdById).not.toHaveBeenCalled()
    })
  })
})
