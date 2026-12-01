import type { PoolClient } from 'pg'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/db', () => ({
  query: vi.fn(),
  transaction: vi.fn(),
}))

const mockQuery = vi.fn()
const mockClient = {
  query: mockQuery,
} as unknown as PoolClient

const { transaction } = await import('@/lib/db')
const mockedTransaction = vi.mocked(transaction)

import type { RLSContext } from '../base-repository'
const { PreconditionFailedError, WriteForbiddenError } =
  await import('../base-repository')
const { PatientRepository } = await import('../patient-repository')

const rlsContext: RLSContext = {
  tenantId: 'tenant-123',
  userId: 'user-456',
  role: 'physician',
  breakGlass: false,
}

const validPatient = {
  resourceType: 'Patient' as const,
  identifier: [{ system: 'http://hospital.example.org/mrn', value: 'MRN-001' }],
  active: true,
  name: [{ family: 'Doe', given: ['John'] }],
  gender: 'male',
  birthDate: '1990-01-15',
}

/**
 * Queues the statements one `update()` call issues inside its transaction:
 * two RLS SET LOCALs, the read of the existing row, then the guarded UPDATE.
 */
function queueUpdate(opts: {
  existing: object | null
  updated?: { fhir_resource: object; version_id: number } | null
  storedVersion?: number
}) {
  mockQuery.mockResolvedValueOnce({ rows: [] }) // SET LOCAL app.tenant_id
  mockQuery.mockResolvedValueOnce({ rows: [] }) // SET LOCAL request.jwt.claims
  mockQuery.mockResolvedValueOnce({
    rows: opts.existing ? [{ fhir_resource: opts.existing }] : [],
    rowCount: opts.existing ? 1 : 0,
  })
  if (!opts.existing) return

  mockQuery.mockResolvedValueOnce({ rows: [] }) // SET LOCAL (second transaction)
  mockQuery.mockResolvedValueOnce({ rows: [] }) // SET LOCAL
  mockQuery.mockResolvedValueOnce({
    rows: opts.updated ? [opts.updated] : [],
    rowCount: opts.updated ? 1 : 0,
  })
  if (opts.updated) return

  // A guarded UPDATE that matched nothing re-reads the row to decide
  // 404 (invisible), 403 (visible, write refused) or 412 (stale precondition).
  mockQuery.mockResolvedValueOnce({
    rows:
      opts.storedVersion === undefined
        ? []
        : [{ version_id: opts.storedVersion }],
    rowCount: opts.storedVersion === undefined ? 0 : 1,
  })
}

describe('PatientRepository optimistic concurrency', () => {
  let repo: InstanceType<typeof PatientRepository>

  beforeEach(() => {
    vi.clearAllMocks()
    mockedTransaction.mockImplementation(async (cb) => cb(mockClient))
    mockQuery.mockReset()
    repo = new PatientRepository(rlsContext)
  })

  describe('findByIdVersioned', () => {
    it('returns the resource with its version and weak ETag', async () => {
      mockQuery
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({
          rows: [
            {
              fhir_resource: { ...validPatient, id: 'p-1' },
              version_id: 4,
            },
          ],
          rowCount: 1,
        })

      const result = await repo.findByIdVersioned('p-1')

      expect(result).not.toBeNull()
      expect(result?.versionId).toBe('4')
      expect(result?.etag).toBe('W/"4"')
      expect(result?.resource.meta?.versionId).toBe('4')
    })

    it('returns null when the resource does not exist', async () => {
      mockQuery
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [], rowCount: 0 })

      expect(await repo.findByIdVersioned('missing')).toBeNull()
    })
  })

  describe('update with a matching If-Match', () => {
    it('writes and returns the incremented version and its ETag', async () => {
      queueUpdate({
        existing: { ...validPatient, id: 'p-1' },
        updated: {
          fhir_resource: {
            ...validPatient,
            id: 'p-1',
            name: [{ family: 'Smith', given: ['John'] }],
          },
          version_id: 5,
        },
      })

      const result = await repo.update(
        'p-1',
        { name: [{ family: 'Smith' }] },
        'W/"4"',
      )

      expect(result).not.toBeNull()
      expect(result?.resource.name?.[0]?.family).toBe('Smith')
      expect(result?.versionId).toBe('5')
      expect(result?.etag).toBe('W/"5"')
      expect(result?.resource.meta?.versionId).toBe('5')
    })
  })

  describe('update with a stale If-Match', () => {
    it('throws PreconditionFailedError naming the version that won', async () => {
      queueUpdate({
        existing: { ...validPatient, id: 'p-1' },
        updated: null,
        storedVersion: 5,
      })

      const error = await repo
        .update('p-1', { name: [{ family: 'Smith' }] }, 'W/"4"')
        .catch((err: unknown) => err)

      expect(error).toBeInstanceOf(PreconditionFailedError)
      expect(
        (error as InstanceType<typeof PreconditionFailedError>).actualVersionId,
      ).toBe('5')
    })

    it('reports the version that actually won', async () => {
      queueUpdate({
        existing: { ...validPatient, id: 'p-1' },
        updated: null,
        storedVersion: 9,
      })

      const error = await repo
        .update('p-1', { active: false }, 'W/"4"')
        .catch((err: unknown) => err)

      expect(error).toBeInstanceOf(PreconditionFailedError)
      expect(
        (error as InstanceType<typeof PreconditionFailedError>).actualVersionId,
      ).toBe('9')
    })

    it('rejects a version beyond the int4 column range as 412, not a 500', async () => {
      mockQuery
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({
          rows: [{ fhir_resource: { ...validPatient, id: 'p-1' } }],
          rowCount: 1,
        })

      const error = await repo
        .update('p-1', { active: false }, 'W/"2147483648"')
        .catch((err: unknown) => err)

      expect(error).toBeInstanceOf(PreconditionFailedError)
      expect(
        (error as InstanceType<typeof PreconditionFailedError>).actualVersionId,
      ).toBeNull()
      // The read of the existing row ran, but no guarded UPDATE was issued.
      expect(mockQuery).toHaveBeenCalledTimes(3)
    })

    it('reports a policy-denied write as forbidden, not as absence', async () => {
      queueUpdate({
        existing: { ...validPatient, id: 'p-1' },
        updated: null,
        storedVersion: 4,
      })

      const error = await repo
        .update('p-1', { name: [{ family: 'Smith' }] }, 'W/"4"')
        .catch((err: unknown) => err)

      expect(error).toBeInstanceOf(WriteForbiddenError)
      expect(
        (error as InstanceType<typeof WriteForbiddenError>).resourceId,
      ).toBe('p-1')
    })
  })

  describe('update without If-Match', () => {
    it('writes unconditionally and still returns the new version', async () => {
      queueUpdate({
        existing: { ...validPatient, id: 'p-1' },
        updated: {
          fhir_resource: { ...validPatient, id: 'p-1', active: false },
          version_id: 6,
        },
      })

      const result = await repo.update('p-1', { active: false })

      expect(result?.resource.active).toBe(false)
      expect(result?.versionId).toBe('6')
      expect(result?.etag).toBe('W/"6"')
    })
  })

  describe('update without If-Match where the write is policy-denied', () => {
    it('throws WriteForbiddenError for a readable row that did not update', async () => {
      queueUpdate({
        existing: { ...validPatient, id: 'p-1' },
        updated: null,
        storedVersion: 4,
      })

      const error = await repo
        .update('p-1', { active: false })
        .catch((err: unknown) => err)

      expect(error).toBeInstanceOf(WriteForbiddenError)
    })
  })

  describe('update with an unusable If-Match value', () => {
    it('rejects an empty If-Match as 412 without issuing the guarded UPDATE', async () => {
      queueUpdate({ existing: { ...validPatient, id: 'p-1' } })

      const error = await repo
        .update('p-1', { active: false }, '')
        .catch((err: unknown) => err)

      expect(error).toBeInstanceOf(PreconditionFailedError)
      const issued = mockQuery.mock.calls.map((call) => String(call[0]))
      expect(issued.some((text) => /^\s*UPDATE\s/i.test(text))).toBe(false)
    })

    it('rejects a whitespace-only If-Match as 412 without issuing the guarded UPDATE', async () => {
      queueUpdate({ existing: { ...validPatient, id: 'p-1' } })

      const error = await repo
        .update('p-1', { active: false }, '   ')
        .catch((err: unknown) => err)

      expect(error).toBeInstanceOf(PreconditionFailedError)
      const issued = mockQuery.mock.calls.map((call) => String(call[0]))
      expect(issued.some((text) => /^\s*UPDATE\s/i.test(text))).toBe(false)
    })
  })

  describe('update with a comma-separated If-Match', () => {
    it('writes when one member of the list matches the stored version', async () => {
      queueUpdate({
        existing: { ...validPatient, id: 'p-1' },
        updated: {
          fhir_resource: { ...validPatient, id: 'p-1', active: false },
          version_id: 5,
        },
      })

      const result = await repo.update('p-1', { active: false }, 'W/"4", W/"6"')

      expect(result?.versionId).toBe('5')
      const update = mockQuery.mock.calls.find((call) =>
        /^\s*UPDATE\s/i.test(String(call[0])),
      )
      expect(update?.[1]?.[1]).toEqual([4, 6])
    })

    it('rejects a list holding an unusable member as 412 without an UPDATE', async () => {
      queueUpdate({ existing: { ...validPatient, id: 'p-1' } })

      const error = await repo
        .update('p-1', { active: false }, 'W/"4", nope')
        .catch((err: unknown) => err)

      expect(error).toBeInstanceOf(PreconditionFailedError)
      const issued = mockQuery.mock.calls.map((call) => String(call[0]))
      expect(issued.some((text) => /^\s*UPDATE\s/i.test(text))).toBe(false)
    })
  })

  describe('update of a missing resource', () => {
    it('returns null so the caller can answer 404', async () => {
      mockQuery
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [], rowCount: 0 })

      expect(await repo.update('missing', { active: false })).toBeNull()
    })
  })
})
