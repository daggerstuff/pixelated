/**
 * Tests for EHR Native ServiceRequest Service — persistence + soft delete.
 *
 * @vitest-environment node
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'

import type { RLSContext } from '@/lib/ehr-native/repositories/base-repository'

const mockServiceRequestRepo = {
  create: vi.fn(),
  findById: vi.fn(),
  update: vi.fn(),
  deactivate: vi.fn(),
  findByPatient: vi.fn(),
  findByPractitioner: vi.fn(),
  findByStatus: vi.fn(),
  countByPatient: vi.fn(),
}

vi.mock('@/lib/db', () => ({
  query: vi.fn(),
  transaction: vi.fn(),
}))

vi.mock('@/lib/ehr-native/repositories/service-request-repository', () => ({
  ServiceRequestRepository: class MockServiceRequestRepository {
    create = mockServiceRequestRepo.create
    findById = mockServiceRequestRepo.findById
    update = mockServiceRequestRepo.update
    deactivate = mockServiceRequestRepo.deactivate
    findByPatient = mockServiceRequestRepo.findByPatient
    findByPractitioner = mockServiceRequestRepo.findByPractitioner
    findByStatus = mockServiceRequestRepo.findByStatus
    countByPatient = mockServiceRequestRepo.countByPatient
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
const PRACTITIONER_ID = '99999999-8888-7777-6666-555555555555'

const validServiceRequest = {
  resourceType: 'ServiceRequest' as const,
  status: 'active' as const,
  intent: 'order' as const,
  subject: { reference: `Patient/${PATIENT_ID}` },
  performer: [{ reference: `Practitioner/${PRACTITIONER_ID}` }],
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

  describe('listServiceRequests', () => {
    it('excludes inactive requests by default', async () => {
      mockServiceRequestRepo.findByPatient.mockResolvedValue([])

      await service.listServiceRequests({ patientId: PATIENT_ID })

      expect(mockServiceRequestRepo.findByPatient).toHaveBeenCalledWith(
        PATIENT_ID,
        50,
        0,
        true,
      )
    })

    it('includes inactive requests when includeInactive is true', async () => {
      mockServiceRequestRepo.findByPatient.mockResolvedValue([])

      await service.listServiceRequests({
        patientId: PATIENT_ID,
        includeInactive: true,
      })

      expect(mockServiceRequestRepo.findByPatient).toHaveBeenCalledWith(
        PATIENT_ID,
        50,
        0,
        false,
      )
    })

    it('filters by practitioner', async () => {
      mockServiceRequestRepo.findByPractitioner.mockResolvedValue([])

      await service.listServiceRequests({ practitionerId: PRACTITIONER_ID })

      expect(mockServiceRequestRepo.findByPractitioner).toHaveBeenCalledWith(
        PRACTITIONER_ID,
        50,
        0,
        true,
      )
    })

    it('requires at least one filter', async () => {
      await expect(service.listServiceRequests({})).rejects.toThrow(
        /at least one filter/,
      )
    })
  })

  describe('getServiceRequest', () => {
    it('returns the request from the repository', async () => {
      mockServiceRequestRepo.findById.mockResolvedValue({
        ...validServiceRequest,
        id: REQUEST_ID,
      })

      const result = await service.getServiceRequest(REQUEST_ID)

      expect(mockServiceRequestRepo.findById).toHaveBeenCalledWith(REQUEST_ID)
      expect(result?.id).toBe(REQUEST_ID)
    })

    it('returns null when not found', async () => {
      mockServiceRequestRepo.findById.mockResolvedValue(null)

      expect(await service.getServiceRequest(REQUEST_ID)).toBeNull()
    })
  })
})
