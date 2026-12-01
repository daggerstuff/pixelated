/**
 * EHR Native — ServiceRequest Service
 *
 * Persistence-backed domain service for FHIR R4 ServiceRequest resources
 * stored in the `ehr_service_request` table.
 *
 * All operations enforce RLS via the injected RLSContext.
 */

import { ServiceRequestRepository, type RLSContext } from '../repositories'
import type { ServiceRequest } from '../types'

// ---------------------------------------------------------------------------
// Input sanitization helpers
// ---------------------------------------------------------------------------

function validateServiceRequestId(serviceRequestId: string): string {
  const sanitized = serviceRequestId.trim()
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      sanitized,
    )
  ) {
    throw new Error('Invalid service request ID format: expected UUID')
  }
  return sanitized
}

function sanitizeLimit(value: number, max = 100): number {
  return Math.max(1, Math.min(max, Math.floor(value)))
}

function sanitizeOffset(value: number): number {
  return Math.max(0, Math.floor(value))
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ServiceRequestSearchParams {
  /** Filter by FHIR ServiceRequest status. */
  readonly status?: string
  /** Filter by patient UUID. */
  readonly patientId?: string
  /** Filter by requesting practitioner UUID. */
  readonly practitionerId?: string
  /** Include soft-deleted requests. Defaults to false. */
  readonly includeInactive?: boolean
  /** Maximum results to return. Defaults to 50. */
  readonly limit?: number
  /** Pagination offset. Defaults to 0. */
  readonly offset?: number
}

// ---------------------------------------------------------------------------
// ServiceRequest Service
// ---------------------------------------------------------------------------

export class ServiceRequestService {
  private readonly serviceRequestRepo: ServiceRequestRepository

  constructor(rlsContext: RLSContext) {
    this.serviceRequestRepo = new ServiceRequestRepository(rlsContext)
  }

  /**
   * Creates a new service request record.
   */
  async createServiceRequest(fhirResource: unknown): Promise<ServiceRequest> {
    return this.serviceRequestRepo.create(fhirResource)
  }

  /**
   * Retrieves a service request by its UUID.
   */
  async getServiceRequest(
    serviceRequestId: string,
  ): Promise<ServiceRequest | null> {
    return this.serviceRequestRepo.findById(
      validateServiceRequestId(serviceRequestId),
    )
  }

  /**
   * Updates an existing service request.
   */
  async updateServiceRequest(
    serviceRequestId: string,
    fhirResource: Partial<ServiceRequest>,
  ): Promise<ServiceRequest | null> {
    return this.serviceRequestRepo.update(
      validateServiceRequestId(serviceRequestId),
      fhirResource,
    )
  }

  /**
   * Lists service requests, optionally filtered by patient, practitioner, or status.
   *
   * Excludes soft-deleted requests unless `includeInactive` is true.
   */
  async listServiceRequests(
    params: ServiceRequestSearchParams = {},
  ): Promise<ServiceRequest[]> {
    const {
      status,
      patientId,
      practitionerId,
      includeInactive = false,
      limit = 50,
      offset = 0,
    } = params
    const activeOnly = !includeInactive
    const safeLimit = sanitizeLimit(limit)
    const safeOffset = sanitizeOffset(offset)

    if (patientId) {
      return this.serviceRequestRepo.findByPatient(
        validateServiceRequestId(patientId),
        safeLimit,
        safeOffset,
        activeOnly,
      )
    }
    if (practitionerId) {
      return this.serviceRequestRepo.findByPractitioner(
        validateServiceRequestId(practitionerId),
        safeLimit,
        safeOffset,
        activeOnly,
      )
    }
    if (status) {
      return this.serviceRequestRepo.findByStatus(
        status,
        safeLimit,
        safeOffset,
        activeOnly,
      )
    }
    throw new Error(
      'Provide at least one filter: patientId, practitionerId, or status.',
    )
  }

  /**
   * Soft-deletes a service request by setting active = false.
   * The record remains for audit purposes.
   */
  async deactivateServiceRequest(
    serviceRequestId: string,
  ): Promise<ServiceRequest | null> {
    return this.serviceRequestRepo.deactivate(
      validateServiceRequestId(serviceRequestId),
    )
  }
}
