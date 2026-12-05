import { randomUUID } from 'node:crypto'

import {
  openFromStorage,
  sealForStorage,
} from '../../security/field-encryption'
import { encounterSchema, type Encounter } from '../types'
import {
  BaseRepository,
  type RLSContext,
  type VersionedResource,
  stampCreatedResource,
} from './base-repository'
import { fhirDateTimeToInstant } from './fhir-time'

/**
 * Repository for EHR Encounter resources backed by the `ehr_encounter` table.
 *
 * The `ehr_encounter` table stores the full FHIR Encounter resource as JSONB
 * alongside denormalized columns (`patient_id`, `practitioner_id`, `status`,
 * `class`, `period_start`, `period_end`) for efficient querying.
 *
 * RLS: SELECT requires active patient consent via `ehr_patient_has_consent()`
 * OR break-glass OR complianceOfficer/systemAdmin role.
 */
export class EncounterRepository extends BaseRepository<Encounter> {
  protected readonly tableName = 'ehr_encounter'
  protected readonly idColumn = 'encounter_id'

  constructor(rlsContext: RLSContext) {
    super(rlsContext)
  }

  /**
   * Creates a new encounter record with FHIR resource validation.
   */
  async create(encounter: unknown): Promise<Encounter> {
    const validated = encounterSchema.parse(encounter)
    const id = randomUUID()
    const stamped = stampCreatedResource(validated, id)
    const patientId =
      validated.subject?.reference?.replace('Patient/', '') ?? null
    const practitionerId =
      validated.participant
        ?.find((p) => p.individual?.reference?.startsWith('Practitioner/'))
        ?.individual?.reference?.replace('Practitioner/', '') ?? null
    const periodStart = fhirDateTimeToInstant(validated.period?.start)
    const periodEnd = fhirDateTimeToInstant(validated.period?.end)
    return this.withRLS(async (client) => {
      const res = await client.query<{ fhir_resource: Encounter }>(
        `INSERT INTO ehr_encounter (encounter_id, tenant_id, patient_id, practitioner_id, status, class, period_start, period_end, fhir_resource)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         RETURNING fhir_resource`,
        [
          id,
          this.rlsContext.tenantId,
          patientId,
          practitionerId,
          validated.status ?? 'planned',
          validated.class?.code ?? null,
          periodStart,
          periodEnd,
          sealForStorage(stamped),
        ],
      )
      return openFromStorage(res.rows[0].fhir_resource)
    })
  }

  /**
   * Updates an existing encounter's FHIR resource and denormalized columns.
   *
   * The write is guarded by the caller's `If-Match` precondition so a stale
   * client cannot overwrite a concurrent change.
   */
  async update(
    id: string,
    encounter: Partial<Encounter>,
    ifMatch: string | null = null,
  ): Promise<VersionedResource<Encounter> | null> {
    const existing = await this.findById(id)
    if (!existing) return null
    const merged = encounterSchema.parse({
      ...existing,
      ...encounter,
      resourceType: 'Encounter',
    })
    const patientId = merged.subject?.reference?.replace('Patient/', '') ?? null
    const practitionerId =
      merged.participant
        ?.find((p) => p.individual?.reference?.startsWith('Practitioner/'))
        ?.individual?.reference?.replace('Practitioner/', '') ?? null

    return this.updateVersioned(
      id,
      ifMatch,
      [
        { column: 'patient_id', value: patientId },
        { column: 'practitioner_id', value: practitionerId },
        { column: 'status', value: merged.status ?? 'planned' },
        { column: 'class', value: merged.class?.code ?? null },
        {
          column: 'period_start',
          value: fhirDateTimeToInstant(merged.period?.start),
        },
        {
          column: 'period_end',
          value: fhirDateTimeToInstant(merged.period?.end),
        },
      ],
      merged,
    )
  }

  /**
   * Finds encounters by status within the tenant.
   */
  async findByStatus(
    status: string,
    limit = 50,
    offset = 0,
  ): Promise<Encounter[]> {
    return this.withRLS(async (client) => {
      const res = await client.query<{ fhir_resource: Encounter }>(
        `SELECT fhir_resource FROM ehr_encounter
         WHERE status = $1 AND active = true
         ORDER BY period_start DESC NULLS LAST
         LIMIT $2 OFFSET $3`,
        [status, limit, offset],
      )
      return res.rows.map((r) => openFromStorage(r.fhir_resource))
    })
  }

  /**
   * Finds encounters within a date range.
   */
  async findByDateRange(
    start: string,
    end: string,
    limit = 50,
    offset = 0,
  ): Promise<Encounter[]> {
    return this.withRLS(async (client) => {
      const res = await client.query<{ fhir_resource: Encounter }>(
        `SELECT fhir_resource FROM ehr_encounter
         WHERE period_start >= $1 AND (period_end <= $2 OR period_end IS NULL) AND active = true
         ORDER BY period_start DESC
         LIMIT $3 OFFSET $4`,
        [start, end, limit, offset],
      )
      return res.rows.map((r) => openFromStorage(r.fhir_resource))
    })
  }

  /**
   * Finds encounters by practitioner ID.
   */
  async findByPractitioner(
    practitionerId: string,
    limit = 50,
    offset = 0,
  ): Promise<Encounter[]> {
    return this.withRLS(async (client) => {
      const res = await client.query<{ fhir_resource: Encounter }>(
        `SELECT fhir_resource FROM ehr_encounter
         WHERE practitioner_id = $1 AND active = true
         ORDER BY period_start DESC NULLS LAST
         LIMIT $2 OFFSET $3`,
        [practitionerId, limit, offset],
      )
      return res.rows.map((r) => openFromStorage(r.fhir_resource))
    })
  }

  /**
   * Finds encounters for a patient, ordered by most recent first.
   */
  override async findByPatient(
    patientId: string,
    limit = 50,
    offset = 0,
  ): Promise<Encounter[]> {
    return this.withRLS(async (client) => {
      const res = await client.query<{ fhir_resource: Encounter }>(
        `SELECT fhir_resource FROM ehr_encounter
         WHERE patient_id = $1 AND active = true
         ORDER BY created_at DESC
         LIMIT $2 OFFSET $3`,
        [patientId, limit, offset],
      )
      return res.rows.map((r) => openFromStorage(r.fhir_resource))
    })
  }

  /**
   * Counts active encounters for a patient.
   */
  override async countByPatient(patientId: string): Promise<number> {
    return this.withRLS(async (client) => {
      const res = await client.query<{ count: string }>(
        `SELECT COUNT(*)::text as count FROM ehr_encounter
         WHERE patient_id = $1 AND active = true`,
        [patientId],
      )
      return parseInt(res.rows[0]?.count ?? '0', 10)
    })
  }
}
