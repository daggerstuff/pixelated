import { randomUUID } from 'node:crypto'

import {
  openFromStorage,
  sealForStorage,
} from '../../security/field-encryption'
import { appointmentSchema, type Appointment } from '../types'
import {
  BaseRepository,
  type RLSContext,
  type VersionedResource,
  stampCreatedResource,
} from './base-repository'
import { fhirDateTimeToInstant } from './fhir-time'

/**
 * Repository for EHR Appointment resources backed by the `ehr_appointment` table.
 *
 * The `ehr_appointment` table stores the full FHIR Appointment resource as JSONB
 * alongside denormalized columns (`patient_id`, `practitioner_id`, `status`,
 * `start_time`, `end_time`) for efficient scheduling queries.
 *
 * RLS: No consent check required (schedule management). Accessible to
 * physician, nurse, medicalAssistant, careCoordinator, frontDesk, and systemAdmin roles.
 */
export class AppointmentRepository extends BaseRepository<Appointment> {
  protected readonly tableName = 'ehr_appointment'
  protected readonly idColumn = 'appointment_id'

  constructor(rlsContext: RLSContext) {
    super(rlsContext)
  }

  /**
   * Creates a new appointment record with FHIR resource validation.
   */
  async create(appointment: unknown): Promise<Appointment> {
    const validated = appointmentSchema.parse(appointment)
    const id = randomUUID()
    const stamped = stampCreatedResource(validated, id)
    const patientId =
      validated.participant
        ?.find((p) => p.actor?.reference?.startsWith('Patient/'))
        ?.actor?.reference?.replace('Patient/', '') ?? null
    const practitionerId =
      validated.participant
        ?.find((p) => p.actor?.reference?.startsWith('Practitioner/'))
        ?.actor?.reference?.replace('Practitioner/', '') ?? null
    const startTime = fhirDateTimeToInstant(validated.start)
    const endTime = fhirDateTimeToInstant(validated.end)

    return this.withRLS(async (client) => {
      const res = await client.query<{ fhir_resource: Appointment }>(
        `INSERT INTO ehr_appointment (appointment_id, tenant_id, patient_id, practitioner_id, status, start_time, end_time, fhir_resource)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING fhir_resource`,
        [
          id,
          this.rlsContext.tenantId,
          patientId,
          practitionerId,
          validated.status ?? 'proposed',
          startTime,
          endTime,
          sealForStorage(stamped),
        ],
      )
      return openFromStorage(res.rows[0].fhir_resource)
    })
  }

  /**
   * Updates an existing appointment's FHIR resource and denormalized columns.
   *
   * The write is guarded by the caller's `If-Match` precondition so a stale
   * client cannot overwrite a concurrent change.
   */
  async update(
    id: string,
    appointment: Partial<Appointment>,
    ifMatch: string | null = null,
  ): Promise<VersionedResource<Appointment> | null> {
    const existing = await this.findById(id)
    if (!existing) return null
    const merged = appointmentSchema.parse({
      ...existing,
      ...appointment,
      resourceType: 'Appointment',
    })
    const patientId =
      merged.participant?.[0]?.actor?.reference?.replace('Patient/', '') ?? null
    const practitionerId =
      merged.participant
        ?.find((p) => p.actor?.reference?.startsWith('Practitioner/'))
        ?.actor?.reference?.replace('Practitioner/', '') ?? null
    const startTime = fhirDateTimeToInstant(merged.start)
    const endTime = fhirDateTimeToInstant(merged.end)

    return this.updateVersioned(
      id,
      ifMatch,
      [
        { column: 'patient_id', value: patientId },
        { column: 'practitioner_id', value: practitionerId },
        { column: 'status', value: merged.status ?? 'proposed' },
        { column: 'start_time', value: startTime },
        { column: 'end_time', value: endTime },
      ],
      merged,
    )
  }

  /**
   * Finds appointments by status within the tenant.
   */
  async findByStatus(
    status: string,
    limit = 50,
    offset = 0,
  ): Promise<Appointment[]> {
    return this.withRLS(async (client) => {
      const res = await client.query<{ fhir_resource: Appointment }>(
        `SELECT fhir_resource FROM ehr_appointment
         WHERE status = $1 AND active = true
         ORDER BY start_time ASC NULLS LAST
         LIMIT $2 OFFSET $3`,
        [status, limit, offset],
      )
      return res.rows.map((r) => openFromStorage(r.fhir_resource))
    })
  }

  /**
   * Finds appointments within a date range (by start_time).
   */
  async findByDateRange(
    start: string,
    end: string,
    limit = 50,
    offset = 0,
  ): Promise<Appointment[]> {
    return this.withRLS(async (client) => {
      const res = await client.query<{ fhir_resource: Appointment }>(
        `SELECT fhir_resource FROM ehr_appointment
         WHERE start_time >= $1 AND start_time <= $2 AND active = true
         ORDER BY start_time ASC
         LIMIT $3 OFFSET $4`,
        [start, end, limit, offset],
      )
      return res.rows.map((r) => openFromStorage(r.fhir_resource))
    })
  }

  /**
   * Finds upcoming appointments for a practitioner.
   */
  async findUpcomingByPractitioner(
    practitionerId: string,
    limit = 20,
    offset = 0,
  ): Promise<Appointment[]> {
    return this.withRLS(async (client) => {
      const res = await client.query<{ fhir_resource: Appointment }>(
        `SELECT fhir_resource FROM ehr_appointment
         WHERE practitioner_id = $1 AND start_time >= NOW() AND active = true
         ORDER BY start_time ASC
         LIMIT $2 OFFSET $3`,
        [practitionerId, limit, offset],
      )
      return res.rows.map((r) => openFromStorage(r.fhir_resource))
    })
  }

  /**
   * Finds all appointments for a specific practitioner (no time constraint).
   */
  async findByPractitioner(
    practitionerId: string,
    limit = 50,
    offset = 0,
  ): Promise<Appointment[]> {
    return this.withRLS(async (client) => {
      const res = await client.query<{ fhir_resource: Appointment }>(
        `SELECT fhir_resource FROM ehr_appointment
         WHERE practitioner_id = $1 AND active = true
         ORDER BY start_time DESC NULLS LAST
         LIMIT $2 OFFSET $3`,
        [practitionerId, limit, offset],
      )
      return res.rows.map((r) => openFromStorage(r.fhir_resource))
    })
  }

  /**
   * Finds appointments for a practitioner within a date range.
   */
  async findByDateRangeAndPractitioner(
    start: string,
    end: string,
    practitionerId: string,
    limit = 100,
    offset = 0,
  ): Promise<Appointment[]> {
    return this.withRLS(async (client) => {
      const res = await client.query<{ fhir_resource: Appointment }>(
        `SELECT fhir_resource FROM ehr_appointment
         WHERE practitioner_id = $1 AND start_time >= $2 AND start_time <= $3 AND active = true
         ORDER BY start_time ASC
         LIMIT $4 OFFSET $5`,
        [practitionerId, start, end, limit, offset],
      )
      return res.rows.map((r) => openFromStorage(r.fhir_resource))
    })
  }

  /**
   * Finds appointments for a specific patient.
   */
  override async findByPatient(
    patientId: string,
    limit = 50,
    offset = 0,
  ): Promise<Appointment[]> {
    return this.withRLS(async (client) => {
      const res = await client.query<{ fhir_resource: Appointment }>(
        `SELECT fhir_resource FROM ehr_appointment
         WHERE patient_id = $1 AND active = true
         ORDER BY start_time DESC NULLS LAST
         LIMIT $2 OFFSET $3`,
        [patientId, limit, offset],
      )
      return res.rows.map((r) => openFromStorage(r.fhir_resource))
    })
  }

  /**
   * Counts active appointments for a patient.
   */
  override async countByPatient(patientId: string): Promise<number> {
    return this.withRLS(async (client) => {
      const res = await client.query<{ count: string }>(
        `SELECT COUNT(*)::text as count FROM ehr_appointment
         WHERE patient_id = $1 AND active = true`,
        [patientId],
      )
      return parseInt(res.rows[0]?.count ?? '0', 10)
    })
  }
}
