import type { PoolClient } from 'pg'
import { describe, it, expect, vi, beforeEach } from 'vitest'

import { storedResource } from './stored-resource'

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
const { EncounterRepository } = await import('../encounter-repository')

const rlsContext: RLSContext = {
  tenantId: 'tenant-123',
  userId: 'user-456',
  role: 'physician',
  breakGlass: false,
}

const deactivatedRow = {
  fhir_resource: {
    resourceType: 'Encounter',
    id: 'e1',
    meta: { versionId: '3' },
  },
  version_id: 4,
  active: false,
}

const answerDeactivate = () =>
  mockQuery.mockImplementation(async (statement: unknown) =>
    String(statement).includes('UPDATE ehr_encounter')
      ? { rows: [deactivatedRow] }
      : { rows: [] },
  )

describe('BaseRepository soft delete version handling', () => {
  let repo: InstanceType<typeof EncounterRepository>

  beforeEach(() => {
    vi.clearAllMocks()
    mockedTransaction.mockImplementation(async (cb) => cb(mockClient))
    mockQuery.mockReset()
    repo = new EncounterRepository(rlsContext)
  })

  it('advances version_id and meta.versionId while deactivating', async () => {
    // The version bump and meta.versionId are computed in the app layer
    // because the stored fhir_resource is sealed and cannot be merged in SQL.
    let sealedPayload: string | undefined
    mockQuery.mockImplementation(
      async (statement: unknown, params?: unknown[]) => {
        const text = String(statement)
        if (text.includes('FOR UPDATE')) {
          return {
            rows: [
              {
                fhir_resource: {
                  resourceType: 'Encounter',
                  id: 'e1',
                  meta: { versionId: '3' },
                },
                version_id: 4,
              },
            ],
            rowCount: 1,
          }
        }
        if (text.includes('UPDATE ehr_encounter')) {
          sealedPayload = params?.[1] as string
          return {
            rows: [
              {
                fhir_resource: storedResource(sealedPayload),
                version_id: 5,
                active: false,
              },
            ],
            rowCount: 1,
          }
        }
        return { rows: [] }
      },
    )

    const result = await repo.deactivateVersioned('e1')

    expect(sealedPayload).toBeDefined()
    const stored = storedResource<{ meta?: { versionId?: string } }>(
      sealedPayload,
    )
    expect(stored.meta?.versionId).toBe('5')
    expect(result?.active).toBe(false)
    expect(result?.versionId).toBe('5')
    expect(result?.etag).toBe('W/"5"')
    expect(result?.resource.meta?.versionId).toBe('5')
  })

  it('returns null when no row is deactivated', async () => {
    mockQuery.mockImplementation(async () => ({ rows: [] }))
    expect(await repo.deactivateVersioned('e1')).toBeNull()
  })

  it('keeps deactivate returning the plain resource with no version envelope', async () => {
    answerDeactivate()

    const result = await repo.deactivate('e1')

    expect(result?.id).toBe('e1')
    expect(result?.active).toBe(false)
    expect(result).not.toHaveProperty('etag')
    expect(result).not.toHaveProperty('versionId')
  })

  it('keeps deactivate free of version_id on a table without the column', async () => {
    mockQuery.mockImplementation(async (statement: unknown) =>
      String(statement).includes('UPDATE ehr_claim')
        ? {
            rows: [
              {
                fhir_resource: { resourceType: 'Claim', id: 'c1', meta: {} },
                active: false,
              },
            ],
          }
        : { rows: [] },
    )

    const { ClaimRepository } = await import('../claim-repository')
    const claimRepo = new ClaimRepository(rlsContext)
    const result = await claimRepo.deactivate('c1')

    const sql = mockQuery.mock.calls
      .map((call) => String(call[0]))
      .find((statement) => statement.includes('UPDATE ehr_claim'))

    expect(sql).toBeTruthy()
    expect(sql).not.toMatch(/version_id/)
    expect(result?.id).toBe('c1')
    expect(result?.active).toBe(false)
  })
})
