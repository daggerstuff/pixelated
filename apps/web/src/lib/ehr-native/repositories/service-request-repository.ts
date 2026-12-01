import type { ServiceRequest } from '../types'
import { BaseRepository, type RLSContext } from './base-repository'

/**
 * Repository for EHR ServiceRequest resources backed by the
 * `ehr_service_request` table.
 *
 * RLS: SELECT requires active patient consent via `ehr_patient_has_consent()`
 * OR break-glass OR complianceOfficer/systemAdmin role.
 */
export class ServiceRequestRepository extends BaseRepository<ServiceRequest> {
  protected readonly tableName = 'ehr_service_request'
  protected readonly idColumn = 'service_request_id'
  protected readonly resourceType = 'ServiceRequest'

  constructor(rlsContext: RLSContext) {
    super(rlsContext)
  }
}
