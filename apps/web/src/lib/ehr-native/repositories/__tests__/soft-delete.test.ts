/**
 * Soft-delete coverage for EHR repositories.
 *
 * Every resource that gained an `active` column must:
 *  - deactivate via `BaseRepository.deactivate()` (UPDATE ... SET active = false)
 *  - exclude soft-deleted rows from default read paths
 *  - accept an explicit opt-in to include inactive rows
 *
 * @vitest-environment node
 */

import type { PoolClient } from 'pg'
import { describe, it, expect, vi, beforeEach } from 'vitest'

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
const { AppointmentRepository } = await import('../appointment-repository')
const { ObservationRepository } = await import('../observation-repository')
const { ClaimRepository } = await import('../claim-repository')
const { ServiceRequestRepository } =
  await import('../service-request-repository')

const rlsContext: RLSContext = {
  tenantId: 'tenant-123',
  userId: 'user-456',
  role: 'physician',
  breakGlass: false,
}

// Each entry: repository class, table name, id column, and a read method
// that is expected to filter on `active = true` by default.
const RESOURCES = [
  {
    name: 'Encounter',
    Repo: EncounterRepository,
    table: 'ehr_encounter',
    idColumn: 'encounter_id',
    id: 'e-1',
  },
  {
    name: 'Appointment',
    Repo: AppointmentRepository,
    table: 'ehr_appointment',
    idColumn: 'appointment_id',
    id: 'a-1',
  },
  {
    name: 'Observation',
    Repo: ObservationRepository,
    table: 'ehr_observation',
    idColumn: 'observation_id',
    id: 'o-1',
  },
  {
    name: 'Claim',
    Repo: ClaimRepository,
    table: 'ehr_claim',
    idColumn: 'claim_id',
    id: 'c-1',
  },
  {
    name: 'ServiceRequest',
    Repo: ServiceRequestRepository,
    table: 'ehr_service_request',
    idColumn: 'service_request_id',
    id: 's-1',
  },
] as const

describe.each(RESOURCES)(
  '$name soft-delete',
  ({ Repo, table, idColumn, id }) => {
    let repo: InstanceType<typeof Repo>

    beforeEach(() => {
      vi.clearAllMocks()
      mockedTransaction.mockImplementation(async (cb) => cb(mockClient))
      mockQuery.mockReset()
      repo = new Repo(rlsContext) as InstanceType<typeof Repo>
    })

    it('deactivate() sets active = false and returns the stored resource', async () => {
      mockQuery
        .mockResolvedValueOnce({ rows: [] }) // SET LOCAL app.tenant_id
        .mockResolvedValueOnce({ rows: [] }) // SET LOCAL request.jwt.claims
        .mockResolvedValueOnce({
          rows: [{ fhir_resource: { id, active: false } }],
          rowCount: 1,
        })

      const result = await repo.deactivate(id)

      expect(result).toEqual({ id, active: false })
      const updateCall = mockQuery.mock.calls[2]
      expect(updateCall[0]).toContain(`UPDATE ${table}`)
      expect(updateCall[0]).toContain('SET active = false')
      expect(updateCall[0]).toContain(`WHERE ${idColumn} = $1`)
      expect(updateCall[0]).toContain('RETURNING fhir_resource')
      expect(updateCall[1]).toEqual([id])
    })

    it('deactivate() returns null when the row is not found', async () => {
      mockQuery
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [], rowCount: 0 })

      const result = await repo.deactivate('missing')

      expect(result).toBeNull()
    })

    it('deactivate() never issues a hard DELETE', async () => {
      mockQuery
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({
          rows: [{ fhir_resource: { id, active: false } }],
          rowCount: 1,
        })

      await repo.deactivate(id)

      for (const call of mockQuery.mock.calls) {
        expect(call[0]).not.toContain('DELETE FROM')
      }
    })

    it('findByPatient() filters to active rows by default', async () => {
      mockQuery
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [], rowCount: 0 })

      await repo.findByPatient('p-1', 10, 0)

      const selectCall = mockQuery.mock.calls[2]
      expect(selectCall[0]).toContain(`FROM ${table}`)
      expect(selectCall[0]).toContain('active = true')
    })

    it('findByPatient() includes inactive rows when activeOnly is false', async () => {
      mockQuery
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [], rowCount: 0 })

      await repo.findByPatient('p-1', 10, 0, false)

      const selectCall = mockQuery.mock.calls[2]
      expect(selectCall[0]).not.toContain('active = true')
    })

    it('countByPatient() counts only active rows', async () => {
      mockQuery
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({
          rows: [{ count: '2' }],
          rowCount: 1,
        })

      const count = await repo.countByPatient('p-1')

      expect(count).toBe(2)
      const countCall = mockQuery.mock.calls[2]
      expect(countCall[0]).toContain('COUNT(*)')
      expect(countCall[0]).toContain('active = true')
    })
  },
)

describe('resource-specific status/date filters exclude inactive rows', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockedTransaction.mockImplementation(async (cb) => cb(mockClient))
    mockQuery.mockReset()
  })

  it('EncounterRepository.findByStatus filters on active', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })

    await new EncounterRepository(rlsContext).findByStatus('finished')

    expect(mockQuery.mock.calls[2][0]).toContain('active = true')
  })

  it('AppointmentRepository.findByStatus filters on active', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })

    await new AppointmentRepository(rlsContext).findByStatus('booked')

    expect(mockQuery.mock.calls[2][0]).toContain('active = true')
  })

  it('ObservationRepository.findByCode filters on active', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })

    await new ObservationRepository(rlsContext).findByCode('2951-2')

    expect(mockQuery.mock.calls[2][0]).toContain('active = true')
  })

  it('ClaimRepository.findByStatus filters on active', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })

    await new ClaimRepository(rlsContext).findByStatus('active')

    expect(mockQuery.mock.calls[2][0]).toContain('active = true')
  })

  it('ServiceRequestRepository.findByPractitioner filters on active', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })

    await new ServiceRequestRepository(rlsContext).findByPractitioner('pr-1')

    expect(mockQuery.mock.calls[2][0]).toContain('active = true')
  })
})
