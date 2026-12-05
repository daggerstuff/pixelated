/**
 * Live-PostgreSQL test for the portal consent gate and the consent
 * provisioning route.
 *
 * Oracle: the FHIR-style API contract — an unconsented portal tenant gets an
 * explicit 403 consent message instead of a silent empty list, and POST
 * /api/ehr/v1/consents provisions a row that flips that same read to 200.
 * Wrong behavior rejected: an empty 200 for an unconsented tenant (the
 * silent-dimming bug the review found), or a consent route that cannot
 * actually create a row.
 *
 * Drives the real Astro route handlers with the Auth0 boundary mocked (same
 * harness as soft-delete-routes-live-db.test.ts): the portal homework GET
 * and the consents POST run their production tenant-resolution, RBAC, consent
 * gate, service, and repository code against the real database. The app pool
 * connects as pixelated_ehr_app so the forced RLS consent clauses execute;
 * seeding and row-state assertions run on a BYPASSRLS admin connection.
 *
 * Requires TEST_ROUTE_DATABASE_URL and TEST_ADMIN_DATABASE_URL; skipped when
 * either is unset.
 *
 * @vitest-environment node
 */

import type { Pool } from 'pg'
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'

const dsn = process.env['TEST_ROUTE_DATABASE_URL'] ?? ''
const adminDsn = process.env['TEST_ADMIN_DATABASE_URL'] ?? ''
const TENANT = 'c0dec0de-0000-0000-0000-000000000001'
const PATIENT = 'c0dec0de-0000-0000-0000-000000000002'

const runIfDb = dsn && adminDsn ? describe : describe.skip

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

runIfDb('portal consent gate + provisioning (live PostgreSQL)', () => {
  let adminQuery: (
    text: string,
    params?: unknown[],
  ) => Promise<{ rows: Record<string, unknown>[] }>

  const PORTAL_PATIENT = {
    user: { id: PATIENT, role: 'patient', accountId: TENANT },
  } as const

  const PHYSICIAN = {
    user: { id: 'user-physician', role: 'physician', accountId: TENANT },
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
    ;(globalThis as Record<string, unknown>)['portalConsentAdminPool'] =
      adminPool

    await adminQuery(
      `INSERT INTO ehr_patient (patient_id, tenant_id, fhir_resource)
       VALUES ($1::uuid, $2::uuid, jsonb_set('{"resourceType":"Patient"}', '{id}', to_jsonb($3::text)))
       ON CONFLICT (patient_id) DO NOTHING`,
      [PATIENT, TENANT, PATIENT],
    )
  })

  afterAll(async () => {
    vi.restoreAllMocks()
    const { closeDatabase } = await import('@/lib/db')
    await closeDatabase()
    const pool = (globalThis as Record<string, unknown>)[
      'portalConsentAdminPool'
    ] as { end: () => Promise<unknown> } | undefined
    await pool?.end()
  })

  it('an unconsented tenant gets an explicit 403, not an empty list', async () => {
    await adminQuery(`DELETE FROM ehr_consent WHERE tenant_id = $1`, [TENANT])

    const homework = await import('@/pages/api/portal/v1/homework/index.ts')
    const res = await (
      homework.GET as unknown as (
        ctx: { request: Request },
        caller: unknown,
      ) => Promise<Response>
    )(
      { request: new Request('http://localhost/api/portal/v1/homework') },
      PORTAL_PATIENT,
    )
    expect(res.status).toBe(403)
    const body = (await res.json()) as {
      error?: { code?: string; message?: string }
    }
    expect(body.error?.code).toBe('forbidden')
    expect(body.error?.message).toContain('consent')
  })

  it('after provisioning consent through the route, the same read succeeds', async () => {
    const consents = await import('@/pages/api/ehr/v1/consents/index.ts')
    const created = await (
      consents.POST as unknown as (
        ctx: { request: Request },
        caller: unknown,
      ) => Promise<Response>
    )(
      {
        request: new Request('http://localhost/api/ehr/v1/consents', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            patientId: PATIENT,
            consentLevel: 'full',
          }),
        }),
      },
      PHYSICIAN,
    )
    expect(created.status).toBe(201)
    const createdBody = (await created.json()) as { data?: unknown }
    expect(createdBody.data).toBeDefined()

    const homework = await import('@/pages/api/portal/v1/homework/index.ts')
    const res = await (
      homework.GET as unknown as (
        ctx: { request: Request },
        caller: unknown,
      ) => Promise<Response>
    )(
      { request: new Request('http://localhost/api/portal/v1/homework') },
      PORTAL_PATIENT,
    )
    expect(res.status).toBe(200)
    const body = (await res.json()) as { data?: unknown[] }
    expect(Array.isArray(body.data)).toBe(true)

    await adminQuery(`DELETE FROM ehr_consent WHERE tenant_id = $1`, [TENANT])
  })
})
