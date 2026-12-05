import { randomUUID } from 'node:crypto'

import {
  openFromStorage,
  sealForStorage,
} from '../../security/field-encryption'
import { observationSchema, type Observation } from '../types'
import {
  BaseRepository,
  type RLSContext,
  type VersionedResource,
  stampCreatedResource,
} from './base-repository'
import { fhirDateTimeToInstant } from './fhir-time'

/**
 * Repository for EHR Observation resources backed by the `ehr_observation` table.
 *
 * The `ehr_observation` table stores the full FHIR Observation resource as JSONB
 * alongside denormalized columns (`patient_id`, `encounter_id`, `status`,
 * `code`, `effective_date`) for efficient clinical data queries.
 *
 * RLS: SELECT requires active patient consent via `ehr_patient_has_consent()`
 * OR break-glass OR complianceOfficer/systemAdmin role.
 */
export class ObservationRepository extends BaseRepository<Observation> {
  protected readonly tableName = 'ehr_observation'
  protected readonly idColumn = 'observation_id'

  constructor(rlsContext: RLSContext) {
    super(rlsContext)
  }

  /**
   * Creates a new observation record with FHIR resource validation.
   */
  async create(observation: unknown): Promise<Observation> {
    const validated = observationSchema.parse(observation)
    const id = randomUUID()
    const stamped = stampCreatedResource(validated, id)
    const patientId =
      validated.subject?.reference?.replace('Patient/', '') ?? null
    const encounterId =
      validated.encounter?.reference?.replace('Encounter/', '') ?? null
    const code =
      validated.code?.coding?.[0]?.code ?? validated.code?.text ?? null
    const effectiveDate = fhirDateTimeToInstant(validated.effectiveDateTime)

    return this.withRLS(async (client) => {
      const res = await client.query<{ fhir_resource: Observation }>(
        `INSERT INTO ehr_observation (observation_id, tenant_id, patient_id, encounter_id, status, code, effective_date, fhir_resource)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING fhir_resource`,
        [
          id,
          this.rlsContext.tenantId,
          patientId,
          encounterId,
          validated.status ?? 'final',
          code,
          effectiveDate,
          sealForStorage(stamped),
        ],
      )
      return openFromStorage(res.rows[0].fhir_resource)
    })
  }

  /**
   * Updates an existing observation's FHIR resource and denormalized columns.
   *
   * The write is guarded by the caller's `If-Match` precondition so a stale
   * client cannot overwrite a concurrent change.
   */
  async update(
    id: string,
    observation: Partial<Observation>,
    ifMatch: string | null = null,
  ): Promise<VersionedResource<Observation> | null> {
    const existing = await this.findById(id)
    if (!existing) return null
    const merged = observationSchema.parse({
      ...existing,
      ...observation,
      resourceType: 'Observation',
    })
    const patientId = merged.subject?.reference?.replace('Patient/', '') ?? null
    const encounterId =
      merged.encounter?.reference?.replace('Encounter/', '') ?? null
    const code = merged.code?.coding?.[0]?.code ?? merged.code?.text ?? null
    const effectiveDate = fhirDateTimeToInstant(merged.effectiveDateTime)

    return this.updateVersioned(
      id,
      ifMatch,
      [
        { column: 'patient_id', value: patientId },
        { column: 'encounter_id', value: encounterId },
        { column: 'status', value: merged.status ?? 'final' },
        { column: 'code', value: code },
        { column: 'effective_date', value: effectiveDate },
      ],
      merged,
    )
  }

  /**
   * Finds observations by status within the tenant.
   */
  async findByStatus(
    status: string,
    limit = 50,
    offset = 0,
  ): Promise<Observation[]> {
    return this.withRLS(async (client) => {
      const res = await client.query<{ fhir_resource: Observation }>(
        `SELECT fhir_resource FROM ehr_observation
         WHERE status = $1 AND active = true
         ORDER BY effective_date DESC NULLS LAST
         LIMIT $2 OFFSET $3`,
        [status, limit, offset],
      )
      return res.rows.map((r) => openFromStorage(r.fhir_resource))
    })
  }

  /**
   * Finds observations by LOINC code (e.g., "2951-2" for sodium).
   */
  async findByCode(
    code: string,
    limit = 50,
    offset = 0,
  ): Promise<Observation[]> {
    return this.withRLS(async (client) => {
      const res = await client.query<{ fhir_resource: Observation }>(
        `SELECT fhir_resource FROM ehr_observation
         WHERE code = $1 AND active = true
         ORDER BY effective_date DESC NULLS LAST
         LIMIT $2 OFFSET $3`,
        [code, limit, offset],
      )
      return res.rows.map((r) => openFromStorage(r.fhir_resource))
    })
  }

  /**
   * Finds observations for a specific patient filtered by LOINC code.
   * Used for outcome measure queries (e.g., all PHQ-9 observations for a patient).
   */
  async findByPatientAndCode(
    patientId: string,
    code: string,
    limit = 100,
    offset = 0,
  ): Promise<Observation[]> {
    return this.withRLS(async (client) => {
      const res = await client.query<{ fhir_resource: Observation }>(
        `SELECT fhir_resource FROM ehr_observation
         WHERE patient_id = $1 AND code = $2 AND active = true
         ORDER BY effective_date DESC NULLS LAST
         LIMIT $3 OFFSET $4`,
        [patientId, code, limit, offset],
      )
      return res.rows.map((r) => openFromStorage(r.fhir_resource))
    })
  }

  /**
   * Finds observations for a patient within a date range.
   */
  async findByPatientAndDateRange(
    patientId: string,
    start: string,
    end: string,
    limit = 50,
    offset = 0,
  ): Promise<Observation[]> {
    return this.withRLS(async (client) => {
      const res = await client.query<{ fhir_resource: Observation }>(
        `SELECT fhir_resource FROM ehr_observation
         WHERE patient_id = $1 AND effective_date >= $2 AND effective_date <= $3 AND active = true
         ORDER BY effective_date DESC
         LIMIT $4 OFFSET $5`,
        [patientId, start, end, limit, offset],
      )
      return res.rows.map((r) => openFromStorage(r.fhir_resource))
    })
  }

  /**
   * Finds observations by encounter ID.
   */
  async findByEncounter(
    encounterId: string,
    limit = 100,
    offset = 0,
  ): Promise<Observation[]> {
    return this.withRLS(async (client) => {
      const res = await client.query<{ fhir_resource: Observation }>(
        `SELECT fhir_resource FROM ehr_observation
         WHERE encounter_id = $1 AND active = true
         ORDER BY effective_date DESC NULLS LAST
         LIMIT $2 OFFSET $3`,
        [encounterId, limit, offset],
      )
      return res.rows.map((r) => openFromStorage(r.fhir_resource))
    })
  }

  /**
   * Finds observations for a patient, ordered by most recent first.
   */
  override async findByPatient(
    patientId: string,
    limit = 50,
    offset = 0,
  ): Promise<Observation[]> {
    return this.withRLS(async (client) => {
      const res = await client.query<{ fhir_resource: Observation }>(
        `SELECT fhir_resource FROM ehr_observation
         WHERE patient_id = $1 AND active = true
         ORDER BY created_at DESC
         LIMIT $2 OFFSET $3`,
        [patientId, limit, offset],
      )
      return res.rows.map((r) => openFromStorage(r.fhir_resource))
    })
  }

  /**
   * Counts active observations for a patient.
   */
  override async countByPatient(patientId: string): Promise<number> {
    return this.withRLS(async (client) => {
      const res = await client.query<{ count: string }>(
        `SELECT COUNT(*)::text as count FROM ehr_observation
         WHERE patient_id = $1 AND active = true`,
        [patientId],
      )
      return parseInt(res.rows[0]?.count ?? '0', 10)
    })
  }
}
