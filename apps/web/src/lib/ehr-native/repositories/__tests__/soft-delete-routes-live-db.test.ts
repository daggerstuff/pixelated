/**
 * Route-level live test for the new soft-delete DELETE endpoints.
 *
 * Drives the REAL Astro route handlers (withV1Contract wrappers replaced by a
 * direct handler invocation with a synthetic authenticated caller — the
 * production `requireAuthenticatedMemoryCaller` needs Auth0, which no local
 * harness can satisfy) against the real PostgreSQL. The app pool connects as
 * the non-owner role `pixelated_ehr_app` so forced RLS executes for every
 * handler query; seeding and row-state assertions run on a separate
 * BYPASSRLS admin connection (`TEST_ADMIN_DATABASE_URL`) so they never
 * depend on RLS session variables.
 *
 * What this proves that the repository-level file cannot: the full route
 * wiring — resolve tenant → resolve patient context via findPatientIdById →
 * consent-aware RBAC check (requireEHRPermission WITH patientId) →
 * service deactivate → 200/404/403 envelopes — i.e. the review-fix commit's
 * "resolve patient context BEFORE consent-gated RBAC checks" behavior.
 *
 * Oracle: the FHIR-style API contract (ehrSuccess/ehrNotFound/403 envelopes)
 * plus the soft-delete contract (200 + resource, row active=false afterwards).
 * Wrong behavior rejected: 403 'no patient context' (the pre-fix bug), a 200
 * that did not actually deactivate the row, or a denied write reported as 404
 * when the row is readable.
 *
 * No query rewriting: `setRLSContext` issues a bindable
 * `SELECT set_config(name, $1, true)`, so the handlers run their real SQL.
 *
 * Requires TEST_ROUTE_DATABASE_URL; skipped when unset.
 *
 * @vitest-environment node
 */

import type { Pool } from 'pg'
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'

const dsn = process.env['TEST_ROUTE_DATABASE_URL'] ?? ''
const adminDsn = process.env['TEST_ADMIN_DATABASE_URL'] ?? ''
const TENANT = 'aaaaaaa1-0000-0000-0000-000000000001'
const PATIENT = '22222222-2222-2222-2222-222222222222'
const CONSENT_ID = '33333333-3333-3333-3333-333333333333'
const PRACTITIONER = '11111111-1111-1111-1111-111111111111'

const ENCOUNTER_A = '44444444-4444-4444-4444-444444444441'
const OBSERVATION_A = '55555555-5555-5555-5555-555555555551'
const APPOINTMENT_A = '66666666-6666-6666-6666-666666666661'
const CLAIM_A = '77777777-7777-7777-7777-777777777771'
const SERVICE_REQUEST_A = '88888888-8888-8888-8888-888888888881'

const runIfDb = dsn && adminDsn ? describe : describe.skip

// The route modules import withV1Contract, which resolves the caller via
// Auth0 session validation (unreachable from any local harness). Replace only
// that auth boundary so the real handlers run with a synthetic authenticated
// clinical caller; everything below the auth line (tenant resolution,
// patient-context resolution, RBAC consent check, service, repository, SQL) is
// production code.
vi.mock('@/lib/middleware/with-v1-contract', () => ({
  withV1Contract: (
    _action: string,
    handler: (
      ctx: { request: Request; params?: Record<string, string | undefined> },
      caller: unknown,
    ) => Promise<Response>,
  ) => handler,
}))
vi.mock('@/lib/memory/contract/route-helpers', () => ({
  requireAuthenticatedMemoryCaller: async () => ({
    ok: false,
    response: new Response('unused'),
  }),
}))

runIfDb('EHR soft-delete routes (live PostgreSQL, real handlers)', () => {
  let routeDelete: {
    [path: string]: (
      ctx: { request: Request; params?: Record<string, string | undefined> },
      caller: {
        user: {
          id: string
          role: string
          accountId: string
          workspaceId?: string
        }
      },
    ) => Promise<Response>
  }

  let adminQuery: (
    text: string,
    params?: unknown[],
  ) => Promise<{ rows: Record<string, unknown>[] }>

  const PHYSICIAN = {
    user: {
      id: 'user-physician',
      role: 'physician',
      accountId: TENANT,
      workspaceId: TENANT,
    },
  } as const

  const BILLING = {
    user: {
      id: 'user-billing',
      role: 'billingSpecialist',
      accountId: TENANT,
      workspaceId: TENANT,
    },
  } as const

  beforeAll(async () => {
    const pgModule = (await import('pg')) as typeof import('pg')
    const db = await import('@/lib/db')
    const { parseDatabaseUrl } = await import('@/lib/db/parse-database-url')
    db.initializeDatabase({ ...parseDatabaseUrl(dsn), max: 5 })

    const adminPool: Pool = new pgModule.Pool({
      ...parseDatabaseUrl(adminDsn),
      max: 2,
    })
    adminQuery = ((text: string, params?: unknown[]) =>
      adminPool.query(text, params)) as unknown as typeof adminQuery
    ;(globalThis as Record<string, unknown>)['ehrRouteAdminPool'] = adminPool

    const encounters = await import('@/pages/api/ehr/v1/encounters/[id].ts')
    const observations = await import('@/pages/api/ehr/v1/observations/[id].ts')
    const appointments = await import('@/pages/api/ehr/v1/appointments/[id].ts')
    const claims = await import('@/pages/api/ehr/v1/claims/[id].ts')
    const serviceRequests =
      await import('@/pages/api/ehr/v1/service-requests/[id].ts')
    const consents = await import('@/pages/api/ehr/v1/consents/[id].ts')

    routeDelete = {
      encounter: encounters.DELETE,
      observation: observations.DELETE,
      appointment: appointments.DELETE,
      claim: claims.DELETE,
      serviceRequest: serviceRequests.DELETE,
      consent: consents.DELETE,
    }
  })

  afterAll(async () => {
    vi.restoreAllMocks()
    const { closeDatabase } = await import('@/lib/db')
    await closeDatabase()
    const pool = (globalThis as Record<string, unknown>)[
      'ehrRouteAdminPool'
    ] as { end: () => Promise<unknown> } | undefined
    await pool?.end()
  })

  function ctxFor(id: string): {
    request: Request
    params: Record<string, string | undefined>
  } {
    return {
      request: new Request('http://localhost/api/ehr/v1/x/' + id, {
        method: 'DELETE',
      }),
      params: { id },
    }
  }

  async function isActive(table: string, idColumn: string, id: string) {
    const res = await adminQuery(
      `SELECT active FROM ${table} WHERE ${idColumn} = $1`,
      [id],
    )
    return res.rows[0]?.['active'] === true
  }

  async function reactivate(table: string, idColumn: string, id: string) {
    await adminQuery(
      `UPDATE ${table} SET active = true WHERE ${idColumn} = $1`,
      [id],
    )
  }

  it('DELETE encounter: physician deactivates through the full consent-aware route', async () => {
    await reactivate('ehr_encounter', 'encounter_id', ENCOUNTER_A)
    const res = await routeDelete['encounter'](ctxFor(ENCOUNTER_A), PHYSICIAN)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { data?: { id?: string } }
    expect(body.data?.id).toBe(ENCOUNTER_A)
    expect(await isActive('ehr_encounter', 'encounter_id', ENCOUNTER_A)).toBe(
      false,
    )
  })

  it('DELETE observation: physician deactivates through the full route', async () => {
    await reactivate('ehr_observation', 'observation_id', OBSERVATION_A)
    const res = await routeDelete['observation'](
      { ...ctxFor(OBSERVATION_A), params: { id: OBSERVATION_A } },
      PHYSICIAN,
    )
    expect(res.status).toBe(200)
    expect(
      await isActive('ehr_observation', 'observation_id', OBSERVATION_A),
    ).toBe(false)
  })

  it('DELETE appointment: physician deactivates through the full route', async () => {
    await reactivate('ehr_appointment', 'appointment_id', APPOINTMENT_A)
    const res = await routeDelete['appointment'](
      { ...ctxFor(APPOINTMENT_A), params: { id: APPOINTMENT_A } },
      PHYSICIAN,
    )
    expect(res.status).toBe(200)
    expect(
      await isActive('ehr_appointment', 'appointment_id', APPOINTMENT_A),
    ).toBe(false)
  })

  it('answers 403, not 404, when a visible row cannot be updated', async () => {
    const { EncounterRepository } =
      await import('@/lib/ehr-native/repositories/encounter-repository')
    const ctx = {
      tenantId: TENANT,
      userId: 'user-physician',
      role: 'physician',
      breakGlass: false,
    } as const
    // The pre-read the route performs: this row is readable, so a deactivate
    // that returns null can only mean the UPDATE was denied.
    expect(
      await new EncounterRepository({ ...ctx }).findPatientIdById(ENCOUNTER_A),
    ).toBe(PATIENT)

    vi.spyOn(
      EncounterRepository.prototype,
      'deactivateVersioned',
    ).mockResolvedValue(null)
    try {
      const res = await routeDelete['encounter'](ctxFor(ENCOUNTER_A), PHYSICIAN)
      expect(res.status).toBe(403)
      const body = (await res.json()) as {
        data?: unknown
        error?: { code?: string; message?: string }
      }
      expect(body.error?.code).toBe('forbidden')
      expect(body.data).toBeUndefined()
    } finally {
      vi.restoreAllMocks()
    }
  })

  it('answers 404 for an appointment that does not exist', async () => {
    const res = await routeDelete['appointment'](
      ctxFor('99999999-9999-9999-9999-999999999999'),
      PHYSICIAN,
    )
    expect(res.status).toBe(404)
    const body = (await res.json()) as { error?: { code?: string } }
    expect(body.error?.code).toBe('not_found')
  })

  it('DELETE claim: billing specialist deactivates through the full route', async () => {
    await reactivate('ehr_claim', 'claim_id', CLAIM_A)
    const res = await routeDelete['claim'](
      { ...ctxFor(CLAIM_A), params: { id: CLAIM_A } },
      BILLING,
    )
    expect(res.status).toBe(200)
    expect(await isActive('ehr_claim', 'claim_id', CLAIM_A)).toBe(false)
  })

  it('DELETE service request: physician deactivates through the full route', async () => {
    await reactivate(
      'ehr_service_request',
      'service_request_id',
      SERVICE_REQUEST_A,
    )
    const res = await routeDelete['serviceRequest'](
      { ...ctxFor(SERVICE_REQUEST_A), params: { id: SERVICE_REQUEST_A } },
      PHYSICIAN,
    )
    expect(res.status).toBe(200)
    expect(
      await isActive(
        'ehr_service_request',
        'service_request_id',
        SERVICE_REQUEST_A,
      ),
    ).toBe(false)
  })

  it('DELETE consent: revocation flips status to inactive through the full route', async () => {
    await adminQuery(
      `UPDATE ehr_consent SET status = 'active' WHERE consent_id = $1`,
      [CONSENT_ID],
    )
    const res = await routeDelete['consent'](
      { ...ctxFor(CONSENT_ID), params: { id: CONSENT_ID } },
      PHYSICIAN,
    )
    expect(res.status).toBe(200)
    const row = await adminQuery(
      `SELECT status FROM ehr_consent WHERE consent_id = $1`,
      [CONSENT_ID],
    )
    expect(row.rows[0]?.['status']).toBe('inactive')

    const gate = await adminQuery(
      `SELECT ehr_patient_has_consent($1, $2, 'minimal') AS has_consent`,
      [PATIENT, TENANT],
    )
    expect(gate.rows[0]?.['has_consent']).toBe(false)

    await adminQuery(
      `UPDATE ehr_consent SET status = 'active' WHERE consent_id = $1`,
      [CONSENT_ID],
    )
  })

  it('DELETE encounter with a role lacking the permission answers 403, not 500/200', async () => {
    await reactivate('ehr_encounter', 'encounter_id', ENCOUNTER_A)
    const frontDesk = {
      user: { id: 'user-front', role: 'frontDesk', accountId: TENANT },
    }
    const res = await routeDelete['encounter'](ctxFor(ENCOUNTER_A), frontDesk)
    expect(res.status).toBe(403)
    expect(await isActive('ehr_encounter', 'encounter_id', ENCOUNTER_A)).toBe(
      true,
    )
  })

  it('DELETE encounter for a missing id answers 404', async () => {
    const missing = '00000000-0000-0000-0000-000000000009'
    const res = await routeDelete['encounter'](ctxFor(missing), PHYSICIAN)
    expect(res.status).toBe(404)
  })

  it('DELETE claim with revoked consent answers 404 and leaves the row active (RLS consent gate enforced)', async () => {
    await reactivate('ehr_claim', 'claim_id', CLAIM_A)
    await adminQuery(
      `UPDATE ehr_consent SET status = 'inactive' WHERE consent_id = $1`,
      [CONSENT_ID],
    )
    try {
      const res = await routeDelete['claim'](
        { ...ctxFor(CLAIM_A), params: { id: CLAIM_A } },
        BILLING,
      )
      expect(res.status).toBe(404)
      expect(await isActive('ehr_claim', 'claim_id', CLAIM_A)).toBe(true)
    } finally {
      await adminQuery(
        `UPDATE ehr_consent SET status = 'active' WHERE consent_id = $1`,
        [CONSENT_ID],
      )
    }
  })

  it('portal homework DELETE soft-deletes the assignment through the real service', async () => {
    const homework =
      await import('@/pages/api/portal/v1/homework/[assignmentId].ts')
    const seeded = {
      resourceType: 'DocumentReference',
      status: 'current',
      type: { coding: [{ system: 'http://loinc.org', code: '77826-2' }] },
      category: [{ coding: [{ code: 'homework' }] }],
      subject: { reference: `Patient/${PATIENT}` },
      date: new Date().toISOString(),
      author: [{ reference: `Practitioner/${PRACTITIONER}` }],
      description: 'Route eval assignment',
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
            title: 'Route eval assignment',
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
    await adminQuery(
      `UPDATE ehr_document_reference
         SET fhir_resource = jsonb_set(fhir_resource, '{id}', to_jsonb($2::text))
       WHERE document_id = $1`,
      [homeworkId, homeworkId],
    )

    const patient = {
      user: { id: PATIENT, role: 'patient', accountId: TENANT },
    }
    const res = await (
      homework.DELETE as unknown as (
        ctx: { request: Request; params?: Record<string, string | undefined> },
        caller: unknown,
      ) => Promise<Response>
    )(
      {
        request: new Request(
          'http://localhost/api/portal/v1/homework/' + homeworkId,
          { method: 'DELETE' },
        ),
        params: { assignmentId: homeworkId },
      },
      patient,
    )
    expect(res.status).toBe(200)
    expect(
      await isActive('ehr_document_reference', 'document_id', homeworkId),
    ).toBe(false)

    await adminQuery(
      `DELETE FROM ehr_document_reference WHERE document_id = $1`,
      [homeworkId],
    )
  })

  // ── Portal by-id reads must hide soft-deleted rows ──────────────────────
  // BaseRepository.findById had no `active` predicate, so these handlers
  // answered 200 for a deleted row; each case drives the real handler: 200
  // while active, 404 once deleted.

  const PORTAL_PATIENT = {
    user: { id: PATIENT, role: 'patient', accountId: TENANT },
  }

  /**
   * Seed a DocumentReference row and stamp its generated id into the resource.
   * The `type` column mirrors the FHIR category coding, which is what migration
   * 021 backfills and what the portal services filter on.
   */
  async function seedDocumentReference(
    resource: Record<string, unknown>,
  ): Promise<string> {
    const category = (
      resource['category'] as { coding?: { code?: string }[] }[] | undefined
    )?.[0]?.coding?.[0]?.code
    const inserted = await adminQuery(
      `INSERT INTO ehr_document_reference
         (tenant_id, patient_id, status, type, fhir_resource)
       VALUES ($1, $2, 'current', $3, $4)
       RETURNING document_id`,
      [TENANT, PATIENT, category ?? null, JSON.stringify(resource)],
    )
    const id = (inserted.rows[0] as { document_id: string })['document_id']
    await adminQuery(
      `UPDATE ehr_document_reference
         SET fhir_resource = jsonb_set(fhir_resource, '{id}', to_jsonb($2::text))
       WHERE document_id = $1`,
      [id, id],
    )
    return id
  }

  function portalCtx(
    path: string,
    params: Record<string, string>,
    method: string,
  ): { request: Request; params: Record<string, string | undefined> } {
    return {
      request: new Request('http://localhost' + path, { method }),
      params,
    }
  }

  type PortalHandler = (
    ctx: { request: Request; params?: Record<string, string | undefined> },
    caller: unknown,
  ) => Promise<Response>

  function homeworkResource(description: string): Record<string, unknown> {
    return {
      resourceType: 'DocumentReference',
      status: 'current',
      type: { coding: [{ system: 'http://loinc.org', code: '77826-2' }] },
      category: [{ coding: [{ code: 'homework' }] }],
      subject: { reference: `Patient/${PATIENT}` },
      date: new Date().toISOString(),
      author: [{ reference: `Practitioner/${PRACTITIONER}` }],
      description,
      content: [
        {
          attachment: {
            contentType: 'application/json',
            data: Buffer.from(
              JSON.stringify({
                description: description,
                instructions: 'Read chapter 2',
                assignedAt: new Date().toISOString(),
                status: 'assigned',
              }),
            ).toString('base64'),
            title: description,
          },
        },
      ],
      context: {
        related: [{ ref: { reference: `Practitioner/${PRACTITIONER}` } }],
      },
    }
  }

  it('portal homework GET answers 404 once the assignment is soft-deleted', async () => {
    const homework =
      await import('@/pages/api/portal/v1/homework/[assignmentId].ts')
    const get = homework.GET as unknown as PortalHandler
    const remove = homework.DELETE as unknown as PortalHandler
    const assignmentId = await seedDocumentReference(
      homeworkResource('Soft-delete read eval assignment'),
    )
    const ctx = portalCtx(
      '/api/portal/v1/homework/' + assignmentId,
      { assignmentId },
      'GET',
    )

    const before = await get(ctx, PORTAL_PATIENT)
    expect(before.status).toBe(200)

    const deleted = await remove(
      portalCtx(
        '/api/portal/v1/homework/' + assignmentId,
        { assignmentId },
        'DELETE',
      ),
      PORTAL_PATIENT,
    )
    expect(deleted.status).toBe(200)

    const after = await get(ctx, PORTAL_PATIENT)
    expect(after.status).toBe(404)
    const body = (await after.json()) as {
      data?: unknown
      error?: { code?: string }
    }
    expect(body.error?.code).toBe('not_found')
    expect(body.data).toBeUndefined()

    await adminQuery(
      `DELETE FROM ehr_document_reference WHERE document_id = $1`,
      [assignmentId],
    )
  })

  it('portal messaging GET answers 404 once the thread is soft-deleted', async () => {
    const messaging =
      await import('@/pages/api/portal/v1/messaging/[threadId].ts')
    const get = messaging.GET as unknown as PortalHandler
    const remove = messaging.DELETE as unknown as PortalHandler
    const threadId = await seedDocumentReference({
      resourceType: 'DocumentReference',
      status: 'current',
      type: { coding: [{ system: 'http://loinc.org', code: '77826-2' }] },
      category: [{ coding: [{ code: 'communication' }] }],
      subject: { reference: `Patient/${PATIENT}` },
      date: new Date().toISOString(),
      author: [{ reference: `Patient/${PATIENT}` }],
      description: 'Soft-delete read eval thread',
      content: [
        {
          attachment: {
            contentType: 'application/json',
            data: Buffer.from(
              JSON.stringify({
                body: 'Is the new dose still once a day?',
                sender: `Patient/${PATIENT}`,
                recipient: `Practitioner/${PRACTITIONER}`,
                sentAt: new Date().toISOString(),
              }),
            ).toString('base64'),
            title: 'Message',
          },
        },
      ],
      context: {
        related: [{ ref: { reference: `Practitioner/${PRACTITIONER}` } }],
      },
    })
    const ctx = portalCtx(
      '/api/portal/v1/messaging/' + threadId,
      { threadId },
      'GET',
    )

    const before = await get(ctx, PORTAL_PATIENT)
    expect(before.status).toBe(200)

    const deleted = await remove(
      portalCtx('/api/portal/v1/messaging/' + threadId, { threadId }, 'DELETE'),
      PORTAL_PATIENT,
    )
    expect(deleted.status).toBe(200)

    const after = await get(ctx, PORTAL_PATIENT)
    expect(after.status).toBe(404)
    const body = (await after.json()) as {
      data?: unknown
      error?: { code?: string }
    }
    expect(body.error?.code).toBe('not_found')
    expect(body.data).toBeUndefined()

    await adminQuery(
      `DELETE FROM ehr_document_reference WHERE document_id = $1`,
      [threadId],
    )
  })

  it('portal statement GET answers 404 for a claim that was soft-deleted', async () => {
    const statements =
      await import('@/pages/api/portal/v1/statements/[statementId].ts')
    const get = statements.GET as unknown as PortalHandler
    const seeded = {
      resourceType: 'Claim',
      status: 'active',
      use: 'claim',
      patient: { reference: `Patient/${PATIENT}` },
      provider: { reference: `Practitioner/${PRACTITIONER}` },
      created: new Date().toISOString(),
      total: { value: 200, currency: 'USD' },
      item: [
        {
          sequence: 1,
          productOrService: { text: 'Follow-up visit' },
          net: { value: 200, currency: 'USD' },
        },
      ],
      diagnosis: [],
      insurance: [],
    }
    const inserted = await adminQuery(
      `INSERT INTO ehr_claim
         (tenant_id, patient_id, status, total, created_date, fhir_resource)
       VALUES ($1, $2, 'active', 200, NOW(), $3)
       RETURNING claim_id`,
      [TENANT, PATIENT, JSON.stringify(seeded)],
    )
    const claimId = (inserted.rows[0] as { claim_id: string })['claim_id']
    await adminQuery(
      `UPDATE ehr_claim
         SET fhir_resource = jsonb_set(fhir_resource, '{id}', to_jsonb($2::text))
       WHERE claim_id = $1`,
      [claimId, claimId],
    )
    const ctx = portalCtx(
      '/api/portal/v1/statements/' + claimId,
      { statementId: claimId },
      'GET',
    )

    const before = await get(ctx, PORTAL_PATIENT)
    expect(before.status).toBe(200)

    await adminQuery(
      `UPDATE ehr_claim SET active = false WHERE claim_id = $1`,
      [claimId],
    )

    const after = await get(ctx, PORTAL_PATIENT)
    expect(after.status).toBe(404)
    const body = (await after.json()) as {
      data?: unknown
      error?: { code?: string }
    }
    expect(body.error?.code).toBe('not_found')
    expect(body.data).toBeUndefined()

    await adminQuery(`DELETE FROM ehr_claim WHERE claim_id = $1`, [claimId])
  })

  // ── Cross-tenant refusal on the consent-bypass permission path ──────────
  // The reported exposure: a tenant A front-desk user holding `manage_schedule`
  // (a consent-bypass permission) retracting tenant B's appointment. With RLS
  // actually enforced, the pre-read cannot see the row, so the route answers
  // 404 and the tenant B record is untouched — a refusal, not a deletion.
  it("a tenant A front-desk user with manage_schedule cannot delete tenant B's appointment", async () => {
    const OTHER_TENANT = 'bbbbbbb1-0000-0000-0000-000000000002'
    const APPOINTMENT_B = '66666666-6666-6666-6666-666666666663'

    // Seed the victim row on the BYPASSRLS admin connection so the test does
    // not depend on RLS session variables.
    await adminQuery(
      `INSERT INTO ehr_appointment
         (appointment_id, tenant_id, patient_id, start_time, active, fhir_resource)
       VALUES ($1, $2, $3, NOW(), true, '{"resourceType":"Appointment"}')
       ON CONFLICT (appointment_id) DO UPDATE
         SET tenant_id = EXCLUDED.tenant_id, active = true`,
      [APPOINTMENT_B, OTHER_TENANT, PATIENT],
    )

    const frontDeskOfTenantA = {
      user: { id: 'user-front-a', role: 'frontDesk', accountId: TENANT },
    }
    const res = await routeDelete['appointment'](
      { ...ctxFor(APPOINTMENT_B), params: { id: APPOINTMENT_B } },
      frontDeskOfTenantA,
    )

    expect(res.status).toBe(404)
    const body = (await res.json()) as {
      data?: unknown
      error?: { code?: string }
    }
    expect(body.error?.code).toBe('not_found')
    expect(body.data).toBeUndefined()

    // The victim row survives, still active and still owned by tenant B.
    const row = await adminQuery(
      `SELECT tenant_id, active FROM ehr_appointment WHERE appointment_id = $1`,
      [APPOINTMENT_B],
    )
    expect(row.rows[0]?.['tenant_id']).toBe(OTHER_TENANT)
    expect(row.rows[0]?.['active']).toBe(true)

    await adminQuery(`DELETE FROM ehr_appointment WHERE appointment_id = $1`, [
      APPOINTMENT_B,
    ])
  })

  it("a tenant A front-desk user can still delete its own tenant's appointment", async () => {
    const APPOINTMENT_A = '66666666-6666-6666-6666-666666666661'
    await reactivate('ehr_appointment', 'appointment_id', APPOINTMENT_A)

    const frontDeskOfTenantA = {
      user: { id: 'user-front-a', role: 'frontDesk', accountId: TENANT },
    }
    const res = await routeDelete['appointment'](
      { ...ctxFor(APPOINTMENT_A), params: { id: APPOINTMENT_A } },
      frontDeskOfTenantA,
    )

    expect(res.status).toBe(200)
    expect(
      await isActive('ehr_appointment', 'appointment_id', APPOINTMENT_A),
    ).toBe(false)

    await reactivate('ehr_appointment', 'appointment_id', APPOINTMENT_A)
  })
})
