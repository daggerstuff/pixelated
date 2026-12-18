/* @vitest-environment node */
/**
 * Route-level coverage for FHIR R4 optimistic concurrency.
 *
 * Exercises the HTTP surface: GET returns a weak ETag, PATCH with a matching
 * If-Match succeeds, and PATCH with a stale If-Match answers 412 without
 * writing. The repositories are mocked at the RLS boundary so the test covers
 * the route's precondition handling, not the SQL.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

const {
  mockRequireCaller,
  mockFindVersioned,
  mockFindPatientId,
  mockUpdate,
  mockGetPatientVersioned,
  mockUpdatePatient,
} = vi.hoisted(() => ({
  mockRequireCaller: vi.fn(),
  mockFindVersioned: vi.fn(),
  mockFindPatientId: vi.fn(),
  mockUpdate: vi.fn(),
  mockGetPatientVersioned: vi.fn(),
  mockUpdatePatient: vi.fn(),
}))

vi.mock('@/lib/memory/contract/route-helpers', () => ({
  requireAuthenticatedMemoryCaller: mockRequireCaller,
  handleGatewayError: (_action: string, err: unknown) => {
    const message = err instanceof Error ? err.message : String(err)
    return new Response(JSON.stringify({ error: { message } }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    })
  },
}))

vi.mock('@/lib/ehr-native/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/ehr-native/api')>()
  return {
    ...actual,
    requireEHRPermission: vi.fn(async () => ({
      allowed: true as const,
      rlsContext: {
        tenantId: 'tenant-1',
        userId: 'user-1',
        role: 'physician',
        breakGlass: false,
      },
    })),
  }
})

vi.mock('@/lib/ehr-native/repositories', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/lib/ehr-native/repositories')>()
  class FakeEncounterRepository {
    findByIdVersioned = mockFindVersioned
    findPatientIdById = mockFindPatientId
    update = mockUpdate
  }
  class FakeObservationRepository {
    findByIdVersioned = mockFindVersioned
    findPatientIdById = mockFindPatientId
    update = mockUpdate
  }
  return {
    ...actual,
    EncounterRepository: FakeEncounterRepository,
    ObservationRepository: FakeObservationRepository,
  }
})

vi.mock('@/lib/ehr-native/services', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/lib/ehr-native/services')>()
  class FakePatientService {
    getPatientVersioned = mockGetPatientVersioned
    updatePatient = mockUpdatePatient
  }
  return { ...actual, PatientService: FakePatientService }
})

import {
  PreconditionFailedError,
  WriteForbiddenError,
} from '@/lib/ehr-native/repositories'
import {
  GET as getEncounter,
  PATCH as patchEncounter,
} from '@/pages/api/ehr/v1/encounters/[id]'
import {
  GET as getObservation,
  PATCH as patchObservation,
} from '@/pages/api/ehr/v1/observations/[id]'
import {
  GET as getPatient,
  PATCH as patchPatient,
} from '@/pages/api/ehr/v1/patients/[id]'

const caller = {
  user: {
    id: 'user-1',
    accountId: 'tenant-1',
    workspaceId: 'workspace-1',
    role: 'physician',
  },
  scope: {
    userId: 'user-1',
    accountId: 'tenant-1',
    workspaceId: 'workspace-1',
    includeShared: true,
  },
}

const resourceId = '11111111-1111-4111-8111-111111111111'

const patient = {
  resourceType: 'Patient',
  id: resourceId,
  active: true,
  name: [{ family: 'Doe', given: ['John'] }],
  meta: { versionId: '4' },
}

function makeRequest(opts: {
  body?: unknown
  ifMatch?: string
  method?: string
}): Request {
  const headers: Record<string, string> = {}
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json'
  if (opts.ifMatch !== undefined) headers['If-Match'] = opts.ifMatch
  return new Request(`http://localhost/api/ehr/v1/patients/${resourceId}`, {
    method: opts.method ?? 'GET',
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  })
}

function invoke(
  handler: (ctx: never) => Promise<Response>,
  request: Request,
): Promise<Response> {
  return (handler as unknown as (c: object) => Promise<Response>)({
    request,
    params: { id: resourceId },
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  mockRequireCaller.mockResolvedValue({ ok: true, caller })
  mockFindPatientId.mockResolvedValue(resourceId)
})

describe('GET returns the resource validator', () => {
  it('sends the weak ETag on a patient read', async () => {
    mockGetPatientVersioned.mockResolvedValue({
      resource: patient,
      versionId: '4',
      etag: 'W/"4"',
    })

    const res = await invoke(getPatient, makeRequest({}))

    expect(res.status).toBe(200)
    expect(res.headers.get('ETag')).toBe('W/"4"')
    const body = (await res.json()) as { data: typeof patient }
    expect(body.data.meta?.versionId).toBe('4')
  })

  it('sends the weak ETag on an encounter read', async () => {
    mockFindVersioned.mockResolvedValue({
      resource: { resourceType: 'Encounter', id: resourceId },
      versionId: '2',
      etag: 'W/"2"',
    })

    const res = await invoke(getEncounter, makeRequest({}))

    expect(res.status).toBe(200)
    expect(res.headers.get('ETag')).toBe('W/"2"')
  })

  it('sends the weak ETag on an observation read', async () => {
    mockFindVersioned.mockResolvedValue({
      resource: { resourceType: 'Observation', id: resourceId },
      versionId: '7',
      etag: 'W/"7"',
    })

    const res = await invoke(getObservation, makeRequest({}))

    expect(res.status).toBe(200)
    expect(res.headers.get('ETag')).toBe('W/"7"')
  })
})

describe('PATCH with a matching If-Match', () => {
  it('applies the update and returns the new validator', async () => {
    mockUpdatePatient.mockResolvedValue({
      resource: { ...patient, active: false },
      versionId: '5',
      etag: 'W/"5"',
    })

    const res = await invoke(
      patchPatient,
      makeRequest({
        method: 'PATCH',
        body: { active: false },
        ifMatch: 'W/"4"',
      }),
    )

    expect(res.status).toBe(200)
    expect(res.headers.get('ETag')).toBe('W/"5"')
    const body = (await res.json()) as { data: typeof patient }
    expect(body.data.active).toBe(false)
    expect(mockUpdatePatient).toHaveBeenCalledWith(
      resourceId,
      expect.objectContaining({ ifMatch: 'W/"4"' }),
    )
  })

  it('passes the precondition through for encounters', async () => {
    mockUpdate.mockResolvedValue({
      resource: { resourceType: 'Encounter', id: resourceId },
      versionId: '3',
      etag: 'W/"3"',
    })

    const res = await invoke(
      patchEncounter,
      makeRequest({
        method: 'PATCH',
        body: { status: 'finished' },
        ifMatch: 'W/"2"',
      }),
    )

    expect(res.status).toBe(200)
    expect(res.headers.get('ETag')).toBe('W/"3"')
    expect(mockUpdate).toHaveBeenCalledWith(
      resourceId,
      { status: 'finished' },
      'W/"2"',
    )
  })

  it('passes the precondition through for observations', async () => {
    mockUpdate.mockResolvedValue({
      resource: { resourceType: 'Observation', id: resourceId },
      versionId: '8',
      etag: 'W/"8"',
    })

    const res = await invoke(
      patchObservation,
      makeRequest({
        method: 'PATCH',
        body: { status: 'amended' },
        ifMatch: 'W/"7"',
      }),
    )

    expect(res.status).toBe(200)
    expect(res.headers.get('ETag')).toBe('W/"8"')
    expect(mockUpdate).toHaveBeenCalledWith(
      resourceId,
      { status: 'amended' },
      'W/"7"',
    )
  })
})

describe('PATCH with a stale If-Match', () => {
  it('answers 412 for a patient', async () => {
    mockUpdatePatient.mockRejectedValue(
      new PreconditionFailedError('W/"3"', '4'),
    )

    const res = await invoke(
      patchPatient,
      makeRequest({
        method: 'PATCH',
        body: { active: false },
        ifMatch: 'W/"3"',
      }),
    )

    expect(res.status).toBe(412)
    expect(res.headers.get('ETag')).toBe('W/"4"')
    const body = (await res.json()) as {
      error: { code: string; message: string }
    }
    expect(body.error.code).toBe('precondition_failed')
  })

  it('answers 412 for an encounter', async () => {
    mockUpdate.mockRejectedValue(new PreconditionFailedError('W/"1"', '2'))

    const res = await invoke(
      patchEncounter,
      makeRequest({
        method: 'PATCH',
        body: { status: 'finished' },
        ifMatch: 'W/"1"',
      }),
    )

    expect(res.status).toBe(412)
    expect(res.headers.get('ETag')).toBe('W/"2"')
  })

  it('answers 412 for an observation', async () => {
    mockUpdate.mockRejectedValue(new PreconditionFailedError('W/"6"', '7'))

    const res = await invoke(
      patchObservation,
      makeRequest({
        method: 'PATCH',
        body: { status: 'amended' },
        ifMatch: 'W/"6"',
      }),
    )

    expect(res.status).toBe(412)
    expect(res.headers.get('ETag')).toBe('W/"7"')
  })
})

describe('PATCH where the write policy denies a readable row', () => {
  it('answers 403 for a patient', async () => {
    mockUpdatePatient.mockRejectedValue(
      new WriteForbiddenError('ehr_patient', resourceId),
    )

    const res = await invoke(
      patchPatient,
      makeRequest({
        method: 'PATCH',
        body: { active: false },
        ifMatch: 'W/"4"',
      }),
    )

    expect(res.status).toBe(403)
    const body = (await res.json()) as { error: { code: string } }
    expect(body.error.code).toBe('forbidden')
  })

  it('answers 403 for an encounter', async () => {
    mockUpdate.mockRejectedValue(
      new WriteForbiddenError('ehr_encounter', resourceId),
    )

    const res = await invoke(
      patchEncounter,
      makeRequest({
        method: 'PATCH',
        body: { status: 'finished' },
        ifMatch: 'W/"2"',
      }),
    )

    expect(res.status).toBe(403)
    const body = (await res.json()) as { error: { code: string } }
    expect(body.error.code).toBe('forbidden')
  })

  it('answers 403 for an observation', async () => {
    mockUpdate.mockRejectedValue(
      new WriteForbiddenError('ehr_observation', resourceId),
    )

    const res = await invoke(
      patchObservation,
      makeRequest({
        method: 'PATCH',
        body: { status: 'amended' },
        ifMatch: 'W/"7"',
      }),
    )

    expect(res.status).toBe(403)
    const body = (await res.json()) as { error: { code: string } }
    expect(body.error.code).toBe('forbidden')
  })
})

describe('PATCH without If-Match', () => {
  it('performs an unconditional update', async () => {
    mockUpdatePatient.mockResolvedValue({
      resource: { ...patient, active: false },
      versionId: '5',
      etag: 'W/"5"',
    })

    const res = await invoke(
      patchPatient,
      makeRequest({ method: 'PATCH', body: { active: false } }),
    )

    expect(res.status).toBe(200)
    expect(res.headers.get('ETag')).toBe('W/"5"')
    expect(mockUpdatePatient).toHaveBeenCalledWith(
      resourceId,
      expect.objectContaining({ ifMatch: null }),
    )
  })
})
