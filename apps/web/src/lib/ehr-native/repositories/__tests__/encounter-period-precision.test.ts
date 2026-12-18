/**
 * @vitest-environment node
 */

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

const reducedPrecisionEncounter = {
  resourceType: 'Encounter' as const,
  status: 'planned' as const,
  class: {
    system: 'http://terminology.hl7.org/CodeSystem/v3-ActCode',
    code: 'AMB',
  },
  subject: { reference: 'Patient/p-1' },
  period: { start: '2024', end: '2024-03' },
}

function insertParams(): unknown[] {
  const insertCall = mockQuery.mock.calls.find(([text]) =>
    /INSERT INTO ehr_encounter/i.test(String(text)),
  )
  if (!insertCall)
    throw new Error('no INSERT INTO ehr_encounter statement was issued')
  return insertCall[1] as unknown[]
}

describe('EncounterRepository period columns', () => {
  let repo: InstanceType<typeof EncounterRepository>

  beforeEach(() => {
    vi.clearAllMocks()
    mockedTransaction.mockImplementation(async (cb) => cb(mockClient))
    mockQuery.mockReset()
    mockQuery.mockImplementation(async (text: unknown) => {
      const sql = String(text)
      if (/INSERT INTO ehr_encounter/i.test(sql)) {
        return {
          rows: [{ fhir_resource: reducedPrecisionEncounter }],
          rowCount: 1,
        }
      }
      return { rows: [], rowCount: 0 }
    })
    repo = new EncounterRepository(rlsContext)
  })

  it('binds a reduced-precision period at the start of its period', async () => {
    await repo.create(reducedPrecisionEncounter)

    const params = insertParams()
    expect(params[6]).toBe('2024-01-01T00:00:00.000Z')
    expect(params[7]).toBe('2024-03-01T00:00:00.000Z')
  })

  it('keeps the authored period precision in the stored resource', async () => {
    await repo.create(reducedPrecisionEncounter)

    const stored = storedResource(insertParams()[8])
    expect(stored.period).toEqual({ start: '2024', end: '2024-03' })
  })
})
