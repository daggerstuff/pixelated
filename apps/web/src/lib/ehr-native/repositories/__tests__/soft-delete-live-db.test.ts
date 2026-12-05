/**
 * Live-database soft-delete integration test.
 *
 * Runs the REAL repositories/services (no mocks) against a real PostgreSQL
 * (migrations 015 + 019 applied, RLS active, connected as a non-owner role so
 * RLS is enforced), verifying the documented soft-delete contract:
 * deactivate() sets active=false; default reads (findByPatient /
 * countByPatient / status / practitioner / date-range queries) exclude the
 * row; findById still returns it for audit.
 *
 * Oracle: migration 019's `active BOOLEAN NOT NULL DEFAULT true` plus the
 * documented contract on BaseRepository.deactivate(). Wrong behavior
 * rejected: a deactivated row leaking into any default read, or a deactivate
 * that hard-deletes (findById then null) or no-ops (still active).
 *
 * No harness: `setRLSContext` issues `SELECT set_config(name, $1, true)`, which
 * binds, so the repositories under test run their real production SQL against
 * the RLS-enabled database instead of a rewritten statement.
 *
 * Requires TEST_DATABASE_URL; skipped when unset so CI without the harness
 * is unaffected.
 *
 * @vitest-environment node
 */

import type { Pool } from 'pg'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'

const dsn = process.env['TEST_DATABASE_URL'] ?? ''
const TENANT = 'aaaaaaa1-0000-0000-0000-000000000001'
const OTHER_TENANT = 'bbbbbbb1-0000-0000-0000-000000000002'
const PATIENT = '22222222-2222-2222-2222-222222222222'
const PRACTITIONER = '11111111-1111-1111-1111-111111111111'
const CONSENT_ID = '33333333-3333-3333-3333-333333333333'

const ENCOUNTER_A = '44444444-4444-4444-4444-444444444441'
const ENCOUNTER_B = '44444444-4444-4444-4444-444444444442'
const OBSERVATION_A = '55555555-5555-5555-5555-555555555551'
const OBSERVATION_B = '55555555-5555-5555-5555-555555555552'
const APPOINTMENT_A = '66666666-6666-6666-6666-666666666661'
const APPOINTMENT_B = '66666666-6666-6666-6666-666666666662'
const CLAIM_A = '77777777-7777-7777-7777-777777777771'
const CLAIM_B = '77777777-7777-7777-7777-777777777772'
const SERVICE_REQUEST_A = '88888888-8888-8888-8888-888888888881'
const SERVICE_REQUEST_B = '88888888-8888-8888-8888-888888888882'

const PHYSICIAN_CTX = {
  tenantId: TENANT,
  userId: 'user-physician',
  role: 'physician',
  breakGlass: false,
} as const

const BILLING_CTX = {
  tenantId: TENANT,
  userId: 'user-billing',
  role: 'billingSpecialist',
  breakGlass: false,
} as const

const runIfDb = dsn ? describe : describe.skip

runIfDb('EHR soft-delete (live PostgreSQL, RLS active)', () => {
  // Bare admin queries (seed cleanup / row-state assertions) run on a
  // dedicated BYPASSRLS connection so they never depend on RLS session vars;
  // every repository call below runs as the RLS-enforced app role.
  let adminQuery: (
    text: string,
    params?: unknown[],
  ) => Promise<{ rows: Record<string, unknown>[] }>
  beforeAll(async () => {
    const pgModule = (await import('pg')) as typeof import('pg')

    const db = await import('@/lib/db')
    const { parseDatabaseUrl } = await import('@/lib/db/parse-database-url')
    db.initializeDatabase({ ...parseDatabaseUrl(dsn), max: 5 })

    const adminDsn = process.env['TEST_ADMIN_DATABASE_URL'] ?? ''
    const adminPool: Pool = new pgModule.Pool({
      ...parseDatabaseUrl(adminDsn),
      max: 2,
    })
    adminQuery = ((text: string, params?: unknown[]) =>
      adminPool.query(text, params)) as unknown as typeof adminQuery
    ;(globalThis as Record<string, unknown>)['ehrAdminPool'] = adminPool
  })

  afterAll(async () => {
    const { closeDatabase } = await import('@/lib/db')
    await closeDatabase()
    const pool = (globalThis as Record<string, unknown>)['ehrAdminPool'] as
      | { end: () => Promise<unknown> }
      | undefined
    await pool?.end()
  })

  async function reactivate(table: string, idColumn: string, id: string) {
    await adminQuery(
      `UPDATE ${table} SET active = true WHERE ${idColumn} = $1`,
      [id],
    )
  }

  async function isActive(table: string, idColumn: string, id: string) {
    const res = await adminQuery(
      `SELECT active FROM ${table} WHERE ${idColumn} = $1`,
      [id],
    )
    return res.rows[0]?.['active'] === true
  }

  describe('EncounterRepository', () => {
    it('deactivates one encounter; default reads exclude it, findById keeps it', async () => {
      const { EncounterRepository } = await import('../encounter-repository')
      const repo = new EncounterRepository({ ...PHYSICIAN_CTX })

      await reactivate('ehr_encounter', 'encounter_id', ENCOUNTER_A)
      const before = await repo.findByPatient(PATIENT)
      expect(before.map((e) => e.id)).toContain(ENCOUNTER_A)

      const deactivated = await repo.deactivate(ENCOUNTER_A)
      expect(deactivated?.id).toBe(ENCOUNTER_A)
      expect(deactivated?.active).toBe(false)
      expect(await isActive('ehr_encounter', 'encounter_id', ENCOUNTER_A)).toBe(
        false,
      )

      const afterList = await repo.findByPatient(PATIENT)
      expect(afterList.map((e) => e.id)).not.toContain(ENCOUNTER_A)
      expect(afterList.map((e) => e.id)).toContain(ENCOUNTER_B)

      expect(await repo.countByPatient(PATIENT)).toBe(1)

      const audit = await repo.findById(ENCOUNTER_A)
      expect(audit?.id).toBe(ENCOUNTER_A)

      await reactivate('ehr_encounter', 'encounter_id', ENCOUNTER_A)
    })

    it('excludes deactivated encounters from status/practitioner/date-range reads', async () => {
      const { EncounterRepository } = await import('../encounter-repository')
      const repo = new EncounterRepository({ ...PHYSICIAN_CTX })

      await repo.deactivate(ENCOUNTER_A)
      try {
        const byStatus = await repo.findByStatus('in-progress')
        expect(byStatus.map((e) => e.id)).not.toContain(ENCOUNTER_A)

        const byPractitioner = await repo.findByPractitioner(PRACTITIONER)
        expect(byPractitioner.map((e) => e.id)).not.toContain(ENCOUNTER_A)
        expect(byPractitioner.map((e) => e.id)).toContain(ENCOUNTER_B)

        const byRange = await repo.findByDateRange(
          new Date(Date.now() - 7 * 864e5).toISOString(),
          new Date().toISOString(),
        )
        expect(byRange.map((e) => e.id)).not.toContain(ENCOUNTER_A)
      } finally {
        await reactivate('ehr_encounter', 'encounter_id', ENCOUNTER_A)
      }
    })
  })

  describe('ObservationRepository', () => {
    it('deactivates one observation; default reads exclude it, findById keeps it', async () => {
      const { ObservationRepository } =
        await import('../observation-repository')
      const repo = new ObservationRepository({ ...PHYSICIAN_CTX })

      await reactivate('ehr_observation', 'observation_id', OBSERVATION_A)
      const deactivated = await repo.deactivate(OBSERVATION_A)
      expect(deactivated?.id).toBe(OBSERVATION_A)
      expect(deactivated?.active).toBe(false)

      const list = await repo.findByPatient(PATIENT)
      expect(list.map((o) => o.id)).not.toContain(OBSERVATION_A)
      expect(list.map((o) => o.id)).toContain(OBSERVATION_B)

      expect(await repo.countByPatient(PATIENT)).toBe(1)

      const audit = await repo.findById(OBSERVATION_A)
      expect(audit?.id).toBe(OBSERVATION_A)

      await reactivate('ehr_observation', 'observation_id', OBSERVATION_A)
    })
  })

  describe('AppointmentRepository', () => {
    it('deactivates one appointment; default reads exclude it, findById keeps it', async () => {
      const { AppointmentRepository } =
        await import('../appointment-repository')
      const repo = new AppointmentRepository({ ...PHYSICIAN_CTX })

      await reactivate('ehr_appointment', 'appointment_id', APPOINTMENT_A)
      const deactivated = await repo.deactivate(APPOINTMENT_A)
      expect(deactivated?.id).toBe(APPOINTMENT_A)
      expect(deactivated?.active).toBe(false)

      const list = await repo.findByPatient(PATIENT)
      expect(list.map((a) => a.id)).not.toContain(APPOINTMENT_A)
      expect(list.map((a) => a.id)).toContain(APPOINTMENT_B)

      const upcoming = await repo.findUpcomingByPractitioner(PRACTITIONER)
      expect(upcoming.map((a) => a.id)).not.toContain(APPOINTMENT_A)

      expect(await repo.countByPatient(PATIENT)).toBe(1)

      const audit = await repo.findById(APPOINTMENT_A)
      expect(audit?.id).toBe(APPOINTMENT_A)

      await reactivate('ehr_appointment', 'appointment_id', APPOINTMENT_A)
    })
  })

  describe('ClaimRepository / ClaimService', () => {
    it('deactivates one claim; patient and status reads exclude it, findById keeps it', async () => {
      const { ClaimRepository } = await import('../claim-repository')
      const repo = new ClaimRepository({ ...BILLING_CTX })

      await reactivate('ehr_claim', 'claim_id', CLAIM_A)

      expect(await repo.findPatientIdById(CLAIM_A)).toBe(PATIENT)

      const deactivated = await repo.deactivate(CLAIM_A)
      expect(deactivated?.id).toBe(CLAIM_A)
      expect(deactivated?.active).toBe(false)

      const list = await repo.findByPatient(PATIENT)
      expect(list.map((c) => c.id)).not.toContain(CLAIM_A)
      expect(list.map((c) => c.id)).toContain(CLAIM_B)

      const byStatus = await repo.findByStatus('active')
      expect(byStatus.map((c) => c.id)).not.toContain(CLAIM_A)

      expect(await repo.countByPatient(PATIENT)).toBe(1)

      const audit = await repo.findById(CLAIM_A)
      expect(audit?.id).toBe(CLAIM_A)

      await reactivate('ehr_claim', 'claim_id', CLAIM_A)
    })

    it('ClaimService.deactivateClaim soft-deletes and resolves the owning patient', async () => {
      const { ClaimService } = await import('../../services/claim-service')
      const service = new ClaimService({ ...BILLING_CTX })

      await reactivate('ehr_claim', 'claim_id', CLAIM_A)

      expect(await service.findClaimPatientId(CLAIM_A)).toBe(PATIENT)

      const claim = await service.deactivateClaim(CLAIM_A)
      expect(claim?.id).toBe(CLAIM_A)
      expect(claim?.active).toBe(false)

      const list = await service.listClaims({ patientId: PATIENT })
      expect(list.map((c) => c.id)).not.toContain(CLAIM_A)

      await reactivate('ehr_claim', 'claim_id', CLAIM_A)
    })
  })

  describe('ServiceRequestRepository / ServiceRequestService', () => {
    it('deactivates one service request; default reads exclude it, findById keeps it', async () => {
      const { ServiceRequestRepository } =
        await import('../service-request-repository')
      const repo = new ServiceRequestRepository({ ...PHYSICIAN_CTX })

      await reactivate(
        'ehr_service_request',
        'service_request_id',
        SERVICE_REQUEST_A,
      )

      expect(await repo.findPatientIdById(SERVICE_REQUEST_A)).toBe(PATIENT)

      const deactivated = await repo.deactivate(SERVICE_REQUEST_A)
      expect(deactivated?.id).toBe(SERVICE_REQUEST_A)
      expect(deactivated?.active).toBe(false)

      const list = await repo.findByPatient(PATIENT)
      expect(list.map((s) => s.id)).not.toContain(SERVICE_REQUEST_A)
      expect(list.map((s) => s.id)).toContain(SERVICE_REQUEST_B)

      expect(await repo.countByPatient(PATIENT)).toBe(1)

      const audit = await repo.findById(SERVICE_REQUEST_A)
      expect(audit?.id).toBe(SERVICE_REQUEST_A)

      await reactivate(
        'ehr_service_request',
        'service_request_id',
        SERVICE_REQUEST_A,
      )
    })

    it('ServiceRequestService deactivates and resolves the owning patient', async () => {
      const { ServiceRequestService } =
        await import('../../services/service-request-service')
      const service = new ServiceRequestService({ ...PHYSICIAN_CTX })

      await reactivate(
        'ehr_service_request',
        'service_request_id',
        SERVICE_REQUEST_A,
      )

      expect(await service.findServiceRequestPatientId(SERVICE_REQUEST_A)).toBe(
        PATIENT,
      )

      const sr = await service.deactivateServiceRequest(SERVICE_REQUEST_A)
      expect(sr?.id).toBe(SERVICE_REQUEST_A)
      expect(sr?.active).toBe(false)

      await reactivate(
        'ehr_service_request',
        'service_request_id',
        SERVICE_REQUEST_A,
      )
    })
  })

  describe('Consent (status-based deactivation)', () => {
    it('revoking consent flips status to inactive and the consent gate then rejects reads', async () => {
      const { EncounterRepository } = await import('../encounter-repository')

      await adminQuery(
        `UPDATE ehr_consent SET status = 'active' WHERE consent_id = $1`,
        [CONSENT_ID],
      )

      const repo = new EncounterRepository({ ...PHYSICIAN_CTX })
      const listWithConsent = await repo.findByPatient(PATIENT)
      expect(listWithConsent.length).toBeGreaterThan(0)

      // The same SQL gate function every RLS policy and the RBAC consent
      // check consult: ehr_patient_has_consent(patient, tenant, 'minimal').
      const gateBefore = await adminQuery(
        `SELECT ehr_patient_has_consent($1, $2, 'minimal') AS has_consent`,
        [PATIENT, TENANT],
      )
      expect(gateBefore.rows[0]?.['has_consent']).toBe(true)

      // The exact UPDATE the new DELETE /consents/[id] route performs.
      await adminQuery(
        `UPDATE ehr_consent
           SET status = 'inactive', updated_at = NOW()
         WHERE consent_id = $1 AND tenant_id = $2`,
        [CONSENT_ID, TENANT],
      )
      const rowAfter = await adminQuery(
        `SELECT status FROM ehr_consent WHERE consent_id = $1`,
        [CONSENT_ID],
      )
      expect(rowAfter.rows[0]?.['status']).toBe('inactive')

      const gateAfter = await adminQuery(
        `SELECT ehr_patient_has_consent($1, $2, 'minimal') AS has_consent`,
        [PATIENT, TENANT],
      )
      expect(gateAfter.rows[0]?.['has_consent']).toBe(false)

      const listNoConsent = await repo.findByPatient(PATIENT)
      expect(listNoConsent).toHaveLength(0)

      await adminQuery(
        `UPDATE ehr_consent SET status = 'active' WHERE consent_id = $1`,
        [CONSENT_ID],
      )
    })
  })

  describe('Portal homework (DocumentReference soft delete)', () => {
    it('deleteAssignment removes the assignment from lists while the row remains', async () => {
      const { PortalHomeworkService } =
        await import('../../services/portal-homework-service')

      await adminQuery(`UPDATE ehr_document_reference SET active = true`)

      const seeded = {
        resourceType: 'DocumentReference',
        status: 'current',
        type: { coding: [{ system: 'http://loinc.org', code: '77826-2' }] },
        category: [{ coding: [{ code: 'homework' }] }],
        subject: { reference: `Patient/${PATIENT}` },
        date: new Date().toISOString(),
        author: [{ reference: `Practitioner/${PRACTITIONER}` }],
        description: 'Live eval assignment',
        content: [
          {
            attachment: {
              contentType: 'application/json',
              data: Buffer.from(
                JSON.stringify({
                  description: 'd',
                  instructions: 'i',
                  assignedAt: new Date().toISOString(),
                  status: 'assigned',
                }),
              ).toString('base64'),
              title: 'Live eval assignment',
            },
          },
        ],
        context: {
          related: [{ ref: { reference: `Practitioner/${PRACTITIONER}` } }],
        },
      }
      const inserted = await adminQuery(
        `INSERT INTO ehr_document_reference
           (tenant_id, patient_id, status, type, fhir_resource)
         VALUES ($1, $2, 'current', 'homework', $3)
         RETURNING document_id`,
        [TENANT, PATIENT, JSON.stringify(seeded)],
      )
      const homeworkId = (inserted.rows[0] as { document_id: string })[
        'document_id'
      ]
      expect(homeworkId).toBeTruthy()

      // Stamp the DB id into the stored FHIR resource, mirroring the
      // jsonb_set stamping ClaimRepository.create performs, so
      // toAssignment().id matches the row's document_id.
      await adminQuery(
        `UPDATE ehr_document_reference
           SET fhir_resource = jsonb_set(fhir_resource, '{id}', to_jsonb($2::text))
         WHERE document_id = $1`,
        [homeworkId, homeworkId],
      )

      const service = new PortalHomeworkService({
        tenantId: TENANT,
        userId: PATIENT,
        role: 'therapist',
        breakGlass: false,
      })

      const before = await service.listAssignments(PATIENT)
      expect(before.assignments.some((a) => a.id === homeworkId)).toBe(true)

      const deleted = await service.deleteAssignment(homeworkId, PATIENT)
      expect(deleted).toBe(true)

      const after = await service.listAssignments(PATIENT)
      expect(after.assignments.some((a) => a.id === homeworkId)).toBe(false)

      expect(
        await isActive('ehr_document_reference', 'document_id', homeworkId),
      ).toBe(false)

      await adminQuery(
        `DELETE FROM ehr_document_reference WHERE document_id = $1`,
        [homeworkId],
      )
    })
  })

  // The portal services share the ehr_document_reference table and separate
  // their rows by the FHIR `category` coding: messaging owns `communication`,
  // homework owns `homework`. A single-resource read has to keep that
  // predicate, otherwise a patient's own homework id is a valid messaging
  // thread (and the reverse) for read, append and soft-delete alike.
  describe('Portal document category isolation (live PostgreSQL)', () => {
    const seeded: string[] = []

    async function seedDoc(category: 'homework' | 'communication') {
      const isCommunication = category === 'communication'
      const payload = isCommunication
        ? {
            body: 'Live eval seed message',
            sender: `Patient/${PATIENT}`,
            recipient: `Practitioner/${PRACTITIONER}`,
            sentAt: new Date().toISOString(),
          }
        : {
            description: 'd',
            instructions: 'i',
            assignedAt: new Date().toISOString(),
            status: 'assigned',
          }
      const resource = {
        resourceType: 'DocumentReference',
        status: 'current',
        type: {
          coding: [
            {
              system: 'http://loinc.org',
              code: isCommunication ? '59284-0' : '77826-2',
            },
          ],
        },
        category: [{ coding: [{ code: category }] }],
        subject: { reference: `Patient/${PATIENT}` },
        date: new Date().toISOString(),
        author: [{ reference: `Practitioner/${PRACTITIONER}` }],
        description: isCommunication
          ? 'Live eval thread'
          : 'Live eval assignment',
        content: [
          {
            attachment: {
              contentType: 'application/json',
              data: Buffer.from(JSON.stringify(payload)).toString('base64'),
              title: 'Live eval',
            },
          },
        ],
        context: {
          related: [{ ref: { reference: `Practitioner/${PRACTITIONER}` } }],
        },
      }
      const inserted = await adminQuery(
        `INSERT INTO ehr_document_reference
           (tenant_id, patient_id, status, type, fhir_resource)
         VALUES ($1, $2, 'current', $3, $4)
         RETURNING document_id`,
        [TENANT, PATIENT, category, JSON.stringify(resource)],
      )
      const id = (inserted.rows[0] as { document_id: string })['document_id']
      seeded.push(id)
      // Stamp the DB id into the stored FHIR resource so the services'
      // mappers echo the row id back, mirroring ClaimRepository.create.
      await adminQuery(
        `UPDATE ehr_document_reference
           SET fhir_resource = jsonb_set(fhir_resource, '{id}', to_jsonb($2::text))
         WHERE document_id = $1`,
        [id, id],
      )
      return id
    }

    afterAll(async () => {
      for (const id of seeded) {
        await adminQuery(
          `DELETE FROM ehr_document_reference WHERE document_id = $1`,
          [id],
        )
      }
    })

    it('a homework document is not a messaging thread: read, append and delete all refuse it', async () => {
      const { PortalMessagingService } =
        await import('../../services/portal-messaging-service')
      const homeworkId = await seedDoc('homework')
      const messaging = new PortalMessagingService({
        tenantId: TENANT,
        userId: PATIENT,
        role: 'therapist',
        breakGlass: false,
      })

      expect(await messaging.getThread(homeworkId, PATIENT)).toBeNull()

      const before = await adminQuery(
        `SELECT fhir_resource FROM ehr_document_reference WHERE document_id = $1`,
        [homeworkId],
      )
      const appended = await messaging.addMessage({
        threadId: homeworkId,
        patientId: PATIENT,
        body: 'cross-category write',
        senderReference: `Patient/${PATIENT}`,
        recipientReference: `Practitioner/${PRACTITIONER}`,
      })
      expect(appended).toBeNull()
      const after = await adminQuery(
        `SELECT fhir_resource FROM ehr_document_reference WHERE document_id = $1`,
        [homeworkId],
      )
      expect(after.rows[0]?.['fhir_resource']).toEqual(
        before.rows[0]?.['fhir_resource'],
      )

      expect(await messaging.deleteThread(homeworkId, PATIENT)).toBe(false)
      expect(
        await isActive('ehr_document_reference', 'document_id', homeworkId),
      ).toBe(true)
    })

    it('a communication document is not a homework assignment: read and delete refuse it', async () => {
      const { PortalHomeworkService } =
        await import('../../services/portal-homework-service')
      const threadId = await seedDoc('communication')
      const homework = new PortalHomeworkService({
        tenantId: TENANT,
        userId: PATIENT,
        role: 'therapist',
        breakGlass: false,
      })

      expect(await homework.getAssignment(threadId, PATIENT)).toBeNull()

      expect(await homework.deleteAssignment(threadId, PATIENT)).toBe(false)
      expect(
        await isActive('ehr_document_reference', 'document_id', threadId),
      ).toBe(true)
    })

    it('each service still reads its own category', async () => {
      const { PortalMessagingService } =
        await import('../../services/portal-messaging-service')
      const { PortalHomeworkService } =
        await import('../../services/portal-homework-service')
      const threadId = await seedDoc('communication')
      const homeworkId = await seedDoc('homework')
      const ctx = {
        tenantId: TENANT,
        userId: PATIENT,
        role: 'therapist',
        breakGlass: false,
      } as const

      const thread = await new PortalMessagingService(ctx).getThread(
        threadId,
        PATIENT,
      )
      expect(thread?.id).toBe(threadId)

      const assignment = await new PortalHomeworkService(ctx).getAssignment(
        homeworkId,
        PATIENT,
      )
      expect(assignment?.id).toBe(homeworkId)
    })
  })

  describe('RLS isolation (adversarial)', () => {
    it('a physician from a different tenant cannot read or deactivate the row', async () => {
      const { EncounterRepository } = await import('../encounter-repository')
      const repo = new EncounterRepository({
        tenantId: OTHER_TENANT,
        userId: 'user-other',
        role: 'physician',
        breakGlass: false,
      })

      expect(await repo.findPatientIdById(ENCOUNTER_A)).toBeNull()
      expect(await repo.deactivate(ENCOUNTER_A)).toBeNull()

      expect(await isActive('ehr_encounter', 'encounter_id', ENCOUNTER_A)).toBe(
        true,
      )
    })

    it('a consent-gated role with no patient consent gets null reads and cannot deactivate', async () => {
      const { EncounterRepository } = await import('../encounter-repository')

      await adminQuery(
        `UPDATE ehr_consent SET status = 'inactive' WHERE consent_id = $1`,
        [CONSENT_ID],
      )
      try {
        const repo = new EncounterRepository({
          tenantId: TENANT,
          userId: 'user-nurse',
          role: 'nurse',
          breakGlass: false,
        })

        expect(await repo.findPatientIdById(ENCOUNTER_A)).toBeNull()
        expect(await repo.deactivate(ENCOUNTER_A)).toBeNull()

        expect(
          await isActive('ehr_encounter', 'encounter_id', ENCOUNTER_A),
        ).toBe(true)
      } finally {
        await adminQuery(
          `UPDATE ehr_consent SET status = 'active' WHERE consent_id = $1`,
          [CONSENT_ID],
        )
      }
    })
  })
})
