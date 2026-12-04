import { openFromStorage } from '../../security/field-encryption'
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

  /**
   * Finds service requests for a patient, ordered by most recent first,
   * excluding soft-deleted rows.
   */
  override async findByPatient(
    patientId: string,
    limit = 50,
    offset = 0,
  ): Promise<ServiceRequest[]> {
    return this.withRLS(async (client) => {
      const res = await client.query<{ fhir_resource: ServiceRequest }>(
        `SELECT fhir_resource FROM ehr_service_request
         WHERE patient_id = $1 AND active = true
         ORDER BY created_at DESC
         LIMIT $2 OFFSET $3`,
        [patientId, limit, offset],
      )
      return res.rows.map((r) => openFromStorage(r.fhir_resource))
    })
  }

  /**
   * Counts active (non-deleted) service requests for a patient.
   */
  override async countByPatient(patientId: string): Promise<number> {
    return this.withRLS(async (client) => {
      const res = await client.query<{ count: string }>(
        `SELECT COUNT(*)::text as count FROM ehr_service_request
         WHERE patient_id = $1 AND active = true`,
        [patientId],
      )
      return parseInt(res.rows[0]?.count ?? '0', 10)
    })
  }
}
