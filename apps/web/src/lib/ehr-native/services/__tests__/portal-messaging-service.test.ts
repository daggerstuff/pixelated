// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest'

import type { RLSContext } from '@/lib/ehr-native/repositories/base-repository'

// Mock client.query — the private CommunicationRepository overrides call this.withRLS(client => client.query(...))
const mockClientQuery = vi.fn()
const mockClient = { query: mockClientQuery }

// findById is delegated to super.findById() which we mock here
// It must return a DocumentReference (the fhir_resource), NOT a DB row
// It models the unfiltered base read: it answers with the row even when it is
// soft-deleted, which is what the repository override has to prevent.
const mockFindById = vi.fn()
const mockDeactivate = vi.fn()

vi.mock('@/lib/db', () => ({
  query: vi.fn(),
  transaction: vi.fn(async (cb: (client: unknown) => Promise<unknown>) =>
    cb(mockClient),
  ),
}))

vi.mock('@/lib/ehr-native/repositories/base-repository', () => ({
  BaseRepository: class MockBaseRepository {
    protected rlsContext: RLSContext
    protected readonly tableName = 'ehr_document_reference'
    protected readonly idColumn = 'document_id'
    protected readonly resourceType = 'DocumentReference'
    constructor(rlsContext: RLSContext) {
      this.rlsContext = rlsContext
    }
    withRLS = vi.fn(async (cb: (client: unknown) => Promise<unknown>) =>
      cb(mockClient),
    )
    // A prototype method, not an own field: an own field would shadow the
    // subclass override and hide the repository's own read path.
    findById(id: string): Promise<unknown> {
      return mockFindById(id)
    }
    deactivate = mockDeactivate
  },
}))

const { PortalMessagingService } = await import('../portal-messaging-service')

const rlsContext: RLSContext = {
  tenantId: 'tenant-123',
  userId: 'patient-456',
  role: 'patient',
  breakGlass: false,
}

const VALID_THREAD_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
const VALID_PATIENT_ID = 'ffffffff-1111-2222-3333-444444444444'

// Mock DocumentReference — must match what toThread() accesses
function makeMockDocRef(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    resourceType: 'DocumentReference',
    status: 'current',
    category: [
      { coding: [{ code: 'communication' }], text: 'Secure Message Thread' },
    ],
    subject: { reference: `Patient/${VALID_PATIENT_ID}` },
    description: 'Test Thread',
    date: '2024-01-01T00:00:00.000Z',
    author: [{ reference: `Patient/${VALID_PATIENT_ID}` }],
    content: [
      {
        attachment: {
          contentType: 'text/plain',
          data: Buffer.from('Hello doctor').toString('base64'),
          title: 'Initial message',
        },
      },
    ],
    context: { related: [{ ref: { reference: 'Practitioner/doc-1' } }] },
    ...overrides,
  }
}

// Statements that write, as opposed to the filtered reads the guards use.
function writesIn(mock: { mock: { calls: unknown[][] } }): unknown[][] {
  return mock.mock.calls.filter((call) =>
    /^\s*(UPDATE|INSERT)/i.test(String(call[0])),
  )
}

describe('PortalMessagingService', () => {
  let service: InstanceType<typeof PortalMessagingService>

  beforeEach(() => {
    vi.clearAllMocks()
    service = new PortalMessagingService(rlsContext)
  })

  describe('listThreads', () => {
    it('returns paginated threads for a patient', async () => {
      const mockDocRef = makeMockDocRef()
      // findByPatient query runs first (Promise.all order), then countByPatient
      mockClientQuery
        .mockResolvedValueOnce({
          rows: [{ fhir_resource: mockDocRef }],
          rowCount: 1,
        })
        .mockResolvedValueOnce({
          rows: [{ fhir_resource: mockDocRef }],
          rowCount: 1,
        })

      const result = await service.listThreads(VALID_PATIENT_ID, {
        limit: 20,
        offset: 0,
      })
      expect(result.threads).toHaveLength(1)
      expect(result.total).toBe(1)
    })

    it('returns empty array when no threads exist', async () => {
      mockClientQuery
        .mockResolvedValueOnce({ rows: [], rowCount: 0 })
        .mockResolvedValueOnce({ rows: [] })

      const result = await service.listThreads(VALID_PATIENT_ID, {
        limit: 20,
        offset: 0,
      })
      expect(result.threads).toHaveLength(0)
      expect(result.total).toBe(0)
    })
  })

  describe('createThread', () => {
    it('creates a new thread with initial message', async () => {
      const mockDocRef = makeMockDocRef()
      // CommunicationRepository.createThread calls documentReferenceSchema.parse then withRLS → client.query(INSERT...RETURNING)
      mockClientQuery.mockResolvedValueOnce({
        rows: [{ fhir_resource: mockDocRef }],
        rowCount: 1,
      })

      const result = await service.createThread({
        patientId: VALID_PATIENT_ID,
        subject: 'Test Thread',
        practitionerReference: 'Practitioner/doc-1',
        initialMessage: 'Hello doctor',
      })

      expect(mockClientQuery).toHaveBeenCalledOnce()
      expect(result).toBeTruthy()
      expect(result.subject).toBe('Test Thread')
    })
  })

  describe('getThread', () => {
    it('returns thread when found', async () => {
      const mockDocRef = makeMockDocRef()
      mockClientQuery.mockResolvedValueOnce({
        rows: [{ fhir_resource: mockDocRef }],
        rowCount: 1,
      })

      const result = await service.getThread(VALID_THREAD_ID, VALID_PATIENT_ID)
      expect(result).not.toBeNull()
      expect(result?.patientId).toBe(VALID_PATIENT_ID)
    })

    it('returns null when thread not found', async () => {
      mockClientQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 })
      const result = await service.getThread(VALID_THREAD_ID, VALID_PATIENT_ID)
      expect(result).toBeNull()
    })

    it('returns null for a thread owned by another patient', async () => {
      const otherPatient = 'aaaaaaaa-1111-2222-3333-444444444444'
      // The thread is active, and it belongs to VALID_PATIENT_ID.
      mockClientQuery.mockResolvedValueOnce({
        rows: [{ fhir_resource: makeMockDocRef() }],
        rowCount: 1,
      })

      const result = await service.getThread(VALID_THREAD_ID, otherPatient)
      expect(result).toBeNull()
    })

    it('filters on active and hides a soft-deleted thread', async () => {
      // The row exists, but only the unfiltered base read can see it.
      mockFindById.mockResolvedValue(makeMockDocRef())
      mockClientQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 })

      const result = await service.getThread(VALID_THREAD_ID, VALID_PATIENT_ID)
      expect(result).toBeNull()
      expect(mockClientQuery.mock.calls[0]?.[0]).toContain('active = true')
    })

    it('refuses to append a message to a soft-deleted thread', async () => {
      mockFindById.mockResolvedValue(makeMockDocRef())
      mockClientQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 })
      // Answer any UPDATE that slips through, so a failure reads as "the guard
      // let the write happen" rather than as an unmocked query.
      mockClientQuery.mockResolvedValue({
        rows: [{ fhir_resource: makeMockDocRef() }],
        rowCount: 1,
      })

      const result = await service.addMessage({
        threadId: VALID_THREAD_ID,
        patientId: VALID_PATIENT_ID,
        senderReference: `Patient/${VALID_PATIENT_ID}`,
        recipientReference: 'Practitioner/doc-1',
        body: 'Hello again',
      })

      expect(result).toBeNull()
      expect(writesIn(mockClientQuery)).toHaveLength(0)

      mockClientQuery.mockReset()
    })

    it('refuses to append a message to another patient thread', async () => {
      const otherPatient = 'aaaaaaaa-1111-2222-3333-444444444444'
      mockClientQuery.mockResolvedValue({
        rows: [{ fhir_resource: makeMockDocRef() }],
        rowCount: 1,
      })

      const result = await service.addMessage({
        threadId: VALID_THREAD_ID,
        patientId: otherPatient,
        senderReference: `Patient/${otherPatient}`,
        recipientReference: 'Practitioner/doc-1',
        body: 'Hello again',
      })

      expect(result).toBeNull()
      expect(writesIn(mockClientQuery)).toHaveLength(0)

      mockClientQuery.mockReset()
    })

    it('appends a message to the thread the patient owns', async () => {
      // First read is the ownership check; the append re-reads and updates.
      const appended = makeMockDocRef()
      mockClientQuery
        .mockResolvedValueOnce({
          rows: [{ fhir_resource: makeMockDocRef() }],
          rowCount: 1,
        })
        .mockResolvedValue({
          rows: [{ fhir_resource: appended }],
          rowCount: 1,
        })

      const result = await service.addMessage({
        threadId: VALID_THREAD_ID,
        patientId: VALID_PATIENT_ID,
        senderReference: `Patient/${VALID_PATIENT_ID}`,
        recipientReference: 'Practitioner/doc-1',
        body: '  Hello again  ',
      })

      expect(result).not.toBeNull()
      expect(writesIn(mockClientQuery)).toHaveLength(1)

      mockClientQuery.mockReset()
    })
  })

  describe('deleteThread', () => {
    it('soft-deletes the thread via the repository deactivate path', async () => {
      const mockDocRef = makeMockDocRef()
      mockClientQuery.mockResolvedValueOnce({
        rows: [{ fhir_resource: mockDocRef }],
        rowCount: 1,
      })
      mockDeactivate.mockResolvedValueOnce(mockDocRef)

      const result = await service.deleteThread(
        VALID_THREAD_ID,
        VALID_PATIENT_ID,
      )
      expect(result).toBe(true)
      expect(mockDeactivate).toHaveBeenCalledWith(VALID_THREAD_ID)
    })

    it('returns false when thread not found', async () => {
      mockClientQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 })
      const result = await service.deleteThread(
        VALID_THREAD_ID,
        VALID_PATIENT_ID,
      )
      expect(result).toBe(false)
    })

    it('does not deactivate a soft-deleted thread', async () => {
      // The row survives for the unfiltered base read; the override hides it.
      mockFindById.mockResolvedValue(makeMockDocRef())
      mockClientQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 })

      const result = await service.deleteThread(
        VALID_THREAD_ID,
        VALID_PATIENT_ID,
      )
      expect(result).toBe(false)
      expect(mockDeactivate).not.toHaveBeenCalled()
    })
  })
})
