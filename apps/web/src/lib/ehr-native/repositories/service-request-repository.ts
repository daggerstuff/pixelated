import { serviceRequestSchema, type ServiceRequest } from '../types'
import { BaseRepository, type RLSContext } from './base-repository'

/**
 * Repository for EHR ServiceRequest resources backed by the
 * `ehr_service_request` table.
 *
 * The `ehr_service_request` table stores the full FHIR ServiceRequest
 * resource as JSONB alongside denormalized columns (`patient_id`,
 * `practitioner_id`, `status`, `intent`, `category`, `code`) for efficient
 * order queries.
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
   * Creates a new service request record with FHIR resource validation.
   */
  async create(serviceRequest: unknown): Promise<ServiceRequest> {
    const validated = serviceRequestSchema.parse(serviceRequest)
    const patientId =
      validated.subject?.reference?.replace('Patient/', '') ?? null
    const practitionerId =
      validated.performer
        ?.find((p) => p.reference?.startsWith('Practitioner/'))
        ?.reference?.replace('Practitioner/', '') ?? null
    const category = validated.category?.[0]?.text ?? null
    const code =
      validated.code?.coding?.[0]?.code ?? validated.code?.text ?? null

    return this.withRLS(async (client) => {
      const res = await client.query<{
        service_request_id: string
        fhir_resource: ServiceRequest
      }>(
        `INSERT INTO ehr_service_request (tenant_id, patient_id, practitioner_id, status, intent, category, code, fhir_resource)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING service_request_id, fhir_resource`,
        [
          this.rlsContext.tenantId,
          patientId,
          practitionerId,
          validated.status ?? 'active',
          validated.intent ?? 'order',
          category,
          code,
          JSON.stringify(validated),
        ],
      )
      const row = res.rows[0]
      if (!row) {
        throw new Error('Failed to create service request: no row returned')
      }
      // Stamp the DB-generated id into the stored fhir_resource JSONB so
      // subsequent reads return a complete FHIR resource with its id.
      const updateRes = await client.query<{ fhir_resource: ServiceRequest }>(
        `UPDATE ehr_service_request
         SET fhir_resource = jsonb_set(fhir_resource, '{id}', to_jsonb($2))
         WHERE service_request_id = $1
         RETURNING fhir_resource`,
        [row.service_request_id, row.service_request_id],
      )
      return updateRes.rows[0]?.fhir_resource ?? row.fhir_resource
    })
  }

  /**
   * Updates an existing service request's FHIR resource and denormalized columns.
   */
  async update(
    id: string,
    serviceRequest: Partial<ServiceRequest>,
  ): Promise<ServiceRequest | null> {
    const existing = await this.findById(id)
    if (!existing) return null
    const merged = serviceRequestSchema.parse({
      ...existing,
      ...serviceRequest,
      resourceType: 'ServiceRequest',
    })
    const patientId = merged.subject?.reference?.replace('Patient/', '') ?? null
    const practitionerId =
      merged.performer
        ?.find((p) => p.reference?.startsWith('Practitioner/'))
        ?.reference?.replace('Practitioner/', '') ?? null
    const category = merged.category?.[0]?.text ?? null
    const code = merged.code?.coding?.[0]?.code ?? merged.code?.text ?? null

    return this.withRLS(async (client) => {
      const res = await client.query<{ fhir_resource: ServiceRequest }>(
        `UPDATE ehr_service_request
         SET patient_id = $2, practitioner_id = $3, status = $4, intent = $5,
             category = $6, code = $7, fhir_resource = $8, updated_at = NOW()
         WHERE service_request_id = $1
         RETURNING fhir_resource`,
        [
          id,
          patientId,
          practitionerId,
          merged.status ?? 'active',
          merged.intent ?? 'order',
          category,
          code,
          JSON.stringify(merged),
        ],
      )
      return res.rows[0]?.fhir_resource ?? null
    })
  }

  /**
   * Finds service requests by status within the tenant.
   *
   * @param activeOnly - When true (default), excludes soft-deleted requests.
   */
  async findByStatus(
    status: string,
    limit = 50,
    offset = 0,
    activeOnly = true,
  ): Promise<ServiceRequest[]> {
    const activeFilter = activeOnly ? ' AND active = true' : ''
    return this.withRLS(async (client) => {
      const res = await client.query<{ fhir_resource: ServiceRequest }>(
        `SELECT fhir_resource FROM ehr_service_request
         WHERE status = $1${activeFilter}
         ORDER BY created_at DESC
         LIMIT $2 OFFSET $3`,
        [status, limit, offset],
      )
      return res.rows.map((r) => r.fhir_resource)
    })
  }

  /**
   * Finds service requests by practitioner ID.
   *
   * @param activeOnly - When true (default), excludes soft-deleted requests.
   */
  async findByPractitioner(
    practitionerId: string,
    limit = 50,
    offset = 0,
    activeOnly = true,
  ): Promise<ServiceRequest[]> {
    const activeFilter = activeOnly ? ' AND active = true' : ''
    return this.withRLS(async (client) => {
      const res = await client.query<{ fhir_resource: ServiceRequest }>(
        `SELECT fhir_resource FROM ehr_service_request
         WHERE practitioner_id = $1${activeFilter}
         ORDER BY created_at DESC
         LIMIT $2 OFFSET $3`,
        [practitionerId, limit, offset],
      )
      return res.rows.map((r) => r.fhir_resource)
    })
  }

  /**
   * Finds service requests for a patient, ordered by most recent first.
   *
   * @param activeOnly - When true (default), excludes soft-deleted requests.
   */
  override async findByPatient(
    patientId: string,
    limit = 50,
    offset = 0,
    activeOnly = true,
  ): Promise<ServiceRequest[]> {
    const activeFilter = activeOnly ? ' AND active = true' : ''
    return this.withRLS(async (client) => {
      const res = await client.query<{ fhir_resource: ServiceRequest }>(
        `SELECT fhir_resource FROM ehr_service_request
         WHERE patient_id = $1${activeFilter}
         ORDER BY created_at DESC
         LIMIT $2 OFFSET $3`,
        [patientId, limit, offset],
      )
      return res.rows.map((r) => r.fhir_resource)
    })
  }

  /**
   * Counts active service requests for a patient.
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
