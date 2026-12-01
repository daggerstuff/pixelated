import { claimSchema, type Claim } from '../types'
import { BaseRepository, type RLSContext } from './base-repository'

/**
 * Repository for EHR Claim resources backed by the `ehr_claim` table.
 *
 * The `ehr_claim` table stores the full FHIR Claim resource as JSONB
 * alongside denormalized columns (`patient_id`, `encounter_id`, `status`,
 * `total`, `created_date`) for efficient billing queries.
 *
 * RLS: SELECT requires active patient consent via `ehr_patient_has_consent()`
 * OR break-glass OR complianceOfficer/systemAdmin role.
 */
export class ClaimRepository extends BaseRepository<Claim> {
  protected readonly tableName = 'ehr_claim'
  protected readonly idColumn = 'claim_id'
  protected readonly resourceType = 'Claim'

  constructor(rlsContext: RLSContext) {
    super(rlsContext)
  }

  /**
   * Creates a new claim record with FHIR resource validation.
   */
  async create(claim: unknown): Promise<Claim> {
    const validated = claimSchema.parse(claim)
    const patientId =
      validated.patient?.reference?.replace('Patient/', '') ?? null
    const encounterId =
      (
        validated as Claim & { encounter?: { reference?: string } }
      ).encounter?.reference?.replace('Encounter/', '') ?? null
    const total = validated.total?.value ?? null

    return this.withRLS(async (client) => {
      const res = await client.query<{
        claim_id: string
        fhir_resource: Claim
      }>(
        `INSERT INTO ehr_claim (tenant_id, patient_id, encounter_id, status, total, created_date, fhir_resource)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING claim_id, fhir_resource`,
        [
          this.rlsContext.tenantId,
          patientId,
          encounterId,
          validated.status ?? 'active',
          total,
          validated.created ?? null,
          JSON.stringify(validated),
        ],
      )
      const row = res.rows[0]
      if (!row) {
        throw new Error('Failed to create claim: no row returned')
      }
      // Stamp the DB-generated claim_id into the stored fhir_resource JSONB
      // so subsequent reads return a complete FHIR resource with its id.
      const updateRes = await client.query<{ fhir_resource: Claim }>(
        `UPDATE ehr_claim
         SET fhir_resource = jsonb_set(fhir_resource, '{id}', to_jsonb($2))
         WHERE claim_id = $1
         RETURNING fhir_resource`,
        [row.claim_id, row.claim_id],
      )
      return updateRes.rows[0]?.fhir_resource ?? row.fhir_resource
    })
  }

  /**
   * Updates an existing claim's FHIR resource and denormalized columns.
   */
  async update(id: string, claim: Partial<Claim>): Promise<Claim | null> {
    const existing = await this.findById(id)
    if (!existing) return null
    const merged = claimSchema.parse({
      ...existing,
      ...claim,
      resourceType: 'Claim',
    })
    const patientId = merged.patient?.reference?.replace('Patient/', '') ?? null
    const encounterId =
      (
        merged as Claim & { encounter?: { reference?: string } }
      ).encounter?.reference?.replace('Encounter/', '') ?? null

    return this.withRLS(async (client) => {
      const res = await client.query<{ fhir_resource: Claim }>(
        `UPDATE ehr_claim
         SET patient_id = $2, encounter_id = $3, status = $4, total = $5,
             fhir_resource = $6, updated_at = NOW()
         WHERE claim_id = $1
         RETURNING fhir_resource`,
        [
          id,
          patientId,
          encounterId,
          merged.status ?? 'active',
          merged.total?.value ?? null,
          JSON.stringify(merged),
        ],
      )
      return res.rows[0]?.fhir_resource ?? null
    })
  }

  /**
   * Finds claims by status within the tenant.
   *
   * @param activeOnly - When true (default), excludes soft-deleted claims.
   */
  async findByStatus(
    status: string,
    limit = 50,
    offset = 0,
    activeOnly = true,
  ): Promise<Claim[]> {
    const activeFilter = activeOnly ? ' AND active = true' : ''
    return this.withRLS(async (client) => {
      const res = await client.query<{ fhir_resource: Claim }>(
        `SELECT fhir_resource FROM ehr_claim
         WHERE status = $1${activeFilter}
         ORDER BY created_date DESC
         LIMIT $2 OFFSET $3`,
        [status, limit, offset],
      )
      return res.rows.map((r) => r.fhir_resource)
    })
  }

  /**
   * Finds claims for a patient, ordered by most recent first.
   *
   * @param activeOnly - When true (default), excludes soft-deleted claims.
   */
  override async findByPatient(
    patientId: string,
    limit = 50,
    offset = 0,
    activeOnly = true,
  ): Promise<Claim[]> {
    const activeFilter = activeOnly ? ' AND active = true' : ''
    return this.withRLS(async (client) => {
      const res = await client.query<{ fhir_resource: Claim }>(
        `SELECT fhir_resource FROM ehr_claim
         WHERE patient_id = $1${activeFilter}
         ORDER BY created_date DESC
         LIMIT $2 OFFSET $3`,
        [patientId, limit, offset],
      )
      return res.rows.map((r) => r.fhir_resource)
    })
  }

  /**
   * Counts active claims for a patient.
   */
  override async countByPatient(patientId: string): Promise<number> {
    return this.withRLS(async (client) => {
      const res = await client.query<{ count: string }>(
        `SELECT COUNT(*)::text as count FROM ehr_claim
         WHERE patient_id = $1 AND active = true`,
        [patientId],
      )
      return parseInt(res.rows[0]?.count ?? '0', 10)
    })
  }
}
