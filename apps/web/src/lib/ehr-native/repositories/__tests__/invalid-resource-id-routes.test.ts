/**
 * Route-level invalid-identifier guard (no database required).
 *
 * Every /api/ehr/v1/<resource>/[id] handler that passes its path parameter to a
 * repository whose key column is a UUID — and every portal handler that does the
 * same — must answer 400 for a non-UUID value, and claims/[id] additionally
 * passes the caller-supplied `patient.reference` suffix. A value that is not a
 * UUID is a malformed REQUEST, so the handler must answer 400 before any query.
 *
 * `claims/[id]` GET and PATCH are the exception: they are stateless (the path id
 * is echoed back, never queried), so the documented `ResourceId` parameter
 * (`^[A-Za-z0-9\-.]{1,64}$`, example `patient-001`) is what they must accept.
 * Their DELETE sibling does look the claim up by `claim_id`, so it keeps the
 * guard.
 *
 * Oracle: 400 `validation_failed` for a malformed identifier. Before the
 * guard, the same call fails differently: PostgreSQL answers `22P02 invalid
 * input syntax for type uuid`, which the `withV1Contract` crash boundary maps
 * to 500 `internal_error` (and, in this file, the uninitialised `@/lib/db`
 * throws first).
 *
 * The database is deliberately never initialised: a handler that reaches
 * `db.query` throws, so a green run proves no query was attempted.
 *
 * @vitest-environment node
 */
import { beforeAll, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/middleware/with-v1-contract', () => ({
  withV1Contract: (
    _action: string,
    handler: (ctx: Ctx, caller: unknown) => Promise<Response>,
  ) => handler,
}))
vi.mock('@/lib/memory/contract/route-helpers', () => ({
  requireAuthenticatedMemoryCaller: async () => ({
    ok: false,
    response: new Response('unused'),
  }),
}))

type Ctx = { request: Request; params?: Record<string, string | undefined> }
type Handler = (ctx: Ctx, caller: unknown) => Promise<Response>

const TENANT = 'aaaaaaa1-0000-0000-0000-000000000001'
const CLAIM_ID = '77777777-0000-0000-0000-000000000001'
const MALFORMED = 'not-a-uuid'

const CALLER = {
  user: {
    id: 'user-physician',
    role: 'physician',
    accountId: TENANT,
    workspaceId: TENANT,
  },
}

const ctxFor = (
  id: string,
  url = `http://localhost/api/ehr/v1/resource/${id}`,
): Ctx => ({
  request: new Request(url),
  params: { id },
})

// Portal routes resolve the patient from the caller, so the caller itself has
// to be a patient. The identifier under test is still the malformed one.
const PATIENT = 'aaaaaaa2-0000-0000-0000-000000000002'

const PORTAL_CALLER = {
  user: {
    id: PATIENT,
    role: 'patient',
    accountId: TENANT,
    workspaceId: TENANT,
  },
}

const portalCtxFor = (param: string, id: string): Ctx => ({
  request: new Request(`http://localhost/api/portal/v1/resource/${id}`),
  params: { [param]: id },
})

let routes: Record<string, Record<string, Handler>>

beforeAll(async () => {
  routes = {
    appointment: await import('@/pages/api/ehr/v1/appointments/[id]'),
    serviceRequest: await import('@/pages/api/ehr/v1/service-requests/[id]'),
    observation: await import('@/pages/api/ehr/v1/observations/[id]'),
    encounter: await import('@/pages/api/ehr/v1/encounters/[id]'),
    patient: await import('@/pages/api/ehr/v1/patients/[id]'),
    consent: await import('@/pages/api/ehr/v1/consents/[id]'),
    claim: await import('@/pages/api/ehr/v1/claims/[id]'),
    noteSign: await import('@/pages/api/ehr/v1/notes/[id]/sign'),
    portalHomework:
      await import('@/pages/api/portal/v1/homework/[assignmentId]'),
    portalMessaging: await import('@/pages/api/portal/v1/messaging/[threadId]'),
    portalScheduling: await import('@/pages/api/portal/v1/scheduling/[id]'),
    portalStatements:
      await import('@/pages/api/portal/v1/statements/[statementId]'),
  }
})

const GUARDED: ReadonlyArray<readonly [string, string, string]> = [
  ['appointment', 'GET', 'Appointment'],
  ['appointment', 'PATCH', 'Appointment'],
  ['appointment', 'DELETE', 'Appointment'],
  ['serviceRequest', 'DELETE', 'Service request'],
  ['observation', 'GET', 'Observation'],
  ['observation', 'PATCH', 'Observation'],
  ['observation', 'DELETE', 'Observation'],
  ['encounter', 'GET', 'Encounter'],
  ['encounter', 'PATCH', 'Encounter'],
  ['encounter', 'DELETE', 'Encounter'],
  ['patient', 'GET', 'Patient'],
  ['patient', 'PATCH', 'Patient'],
  ['patient', 'DELETE', 'Patient'],
  ['consent', 'GET', 'Patient'],
  ['consent', 'DELETE', 'Consent'],
  ['claim', 'DELETE', 'Claim'],
  ['noteSign', 'POST', 'note ID'],
]

const PORTAL_GUARDED: ReadonlyArray<readonly [string, string, string, string]> =
  [
    ['portalHomework', 'GET', 'assignmentId', 'Assignment'],
    ['portalHomework', 'PATCH', 'assignmentId', 'Assignment'],
    ['portalHomework', 'POST', 'assignmentId', 'Assignment'],
    ['portalHomework', 'DELETE', 'assignmentId', 'Assignment'],
    ['portalMessaging', 'GET', 'threadId', 'Thread'],
    ['portalMessaging', 'DELETE', 'threadId', 'Thread'],
    ['portalMessaging', 'POST', 'threadId', 'Thread'],
    ['portalScheduling', 'GET', 'id', 'Appointment'],
    ['portalScheduling', 'POST', 'id', 'Appointment'],
    ['portalStatements', 'GET', 'statementId', 'Statement'],
  ]

describe('EHR v1 [id] routes reject a non-UUID identifier with 400', () => {
  for (const [resource, method, label] of GUARDED) {
    it(`${resource} ${method}`, async () => {
      const handler = routes[resource][method]
      const res = await handler(ctxFor(MALFORMED), CALLER)
      expect(res.status).toBe(400)
      const body = (await res.json()) as {
        error: { code: string; message: string }
      }
      expect(body.error.code).toBe('validation_failed')
      expect(body.error.message).toContain(label)
    })
  }

  it('claim GET rejects a non-UUID patient reference with 400', async () => {
    const claim = { patient: { reference: 'Patient/not-a-uuid' } }
    const url = `http://localhost/api/ehr/v1/claims/${CLAIM_ID}?claim=${encodeURIComponent(
      JSON.stringify(claim),
    )}`
    const res = await routes['claim']['GET'](ctxFor(CLAIM_ID, url), CALLER)
    expect(res.status).toBe(400)
    const body = (await res.json()) as {
      error: { code: string; message: string }
    }
    expect(body.error.code).toBe('validation_failed')
    expect(body.error.message).toContain('Patient/')
  })

  for (const reference of [123, true, {}, ['Patient/x'], null] as const) {
    it(`claim GET rejects the non-string patient reference ${JSON.stringify(
      reference,
    )} with 400`, async () => {
      const claim = { patient: { reference } }
      const url = `http://localhost/api/ehr/v1/claims/${CLAIM_ID}?claim=${encodeURIComponent(
        JSON.stringify(claim),
      )}`
      const res = await routes['claim']['GET'](ctxFor(CLAIM_ID, url), CALLER)
      expect(res.status).toBe(400)
      const body = (await res.json()) as {
        error: { code: string; message: string }
      }
      expect(body.error.code).toBe('validation_failed')
    })
  }
})

describe('claims/[id] GET and PATCH serve any documented ResourceId', () => {
  // OpenAPI `ResourceId`: `^[A-Za-z0-9\-.]{1,64}$`, example `patient-001`.
  const DOCUMENTED_ID = 'patient-001'

  it('GET reaches the stateless claim validation', async () => {
    const res = await routes['claim']['GET'](ctxFor(DOCUMENTED_ID), CALLER)
    expect(res.status).toBe(400)
    const body = (await res.json()) as {
      error: { code: string; message: string }
    }
    expect(body.error.code).toBe('validation_failed')
    expect(body.error.message).toContain('`claim` query parameter')
  })

  it('PATCH reaches the body validation', async () => {
    const res = await routes['claim']['PATCH'](ctxFor(DOCUMENTED_ID), CALLER)
    expect(res.status).toBe(400)
    const body = (await res.json()) as {
      error: { code: string; message: string }
    }
    expect(body.error.code).toBe('validation_failed')
    expect(body.error.message).toContain('Request body must be a JSON object')
  })
})

describe('Portal v1 [id] routes reject a non-UUID identifier with 400', () => {
  for (const [resource, method, param, label] of PORTAL_GUARDED) {
    it(`${resource} ${method}`, async () => {
      const handler = routes[resource][method]
      const res = await handler(portalCtxFor(param, MALFORMED), PORTAL_CALLER)
      expect(res.status).toBe(400)
      const body = (await res.json()) as {
        error: { code: string; message: string }
      }
      expect(body.error.code).toBe('validation_failed')
      expect(body.error.message).toContain(label)
    })
  }
})
