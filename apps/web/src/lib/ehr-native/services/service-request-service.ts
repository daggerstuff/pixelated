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

// ---------------------------------------------------------------------------
// ServiceRequest Service
// ---------------------------------------------------------------------------

export class ServiceRequestService {
  private readonly serviceRequestRepo: ServiceRequestRepository

  constructor(rlsContext: RLSContext) {
    this.serviceRequestRepo = new ServiceRequestRepository(rlsContext)
  }

  /**
   * Resolves the owning patient of a service request for RBAC consent checks.
   */
  async findServiceRequestPatientId(
    serviceRequestId: string,
  ): Promise<string | null> {
    return this.serviceRequestRepo.findPatientIdById(
      validateServiceRequestId(serviceRequestId),
    )
  }

  /**
   * Soft-deletes a service request by setting active = false.
   * The record remains for audit purposes.
   */
  async deactivateServiceRequest(
    serviceRequestId: string,
  ): Promise<(ServiceRequest & { active: boolean }) | null> {
    return this.serviceRequestRepo.deactivate(
      validateServiceRequestId(serviceRequestId),
    )
  }
}
