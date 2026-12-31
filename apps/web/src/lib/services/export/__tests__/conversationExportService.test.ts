/* @vitest-environment node */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  transaction: vi.fn(),
  resolveInternalUserId: vi.fn(),
}))

vi.mock('@/lib/db', () => ({
  query: mocks.query,
  transaction: mocks.transaction,
}))

vi.mock('@/lib/auth/internal-identity', () => ({
  resolveInternalUserId: mocks.resolveInternalUserId,
}))

import {
  PatientExportError,
  sha256Hex,
} from '@/lib/services/patient-rights/patientExportService'

import {
  CONVERSATION_EXPORT_TTL_MS,
  createConversationExport,
  downloadConversationExport,
  resolveConversationExportActor,
  type ConversationExportActor,
} from '../conversationExportService'

const WORKSPACE = '00000000-0000-0000-0000-000000000001'
const OTHER_WORKSPACE = '00000000-0000-4000-8000-000000000002'
const OWNER_ID = '00000000-0000-4000-8000-0000000000a1'
const OTHER_ID = '00000000-0000-4000-8000-0000000000a2'
const FOREIGN_ID = '00000000-0000-4000-8000-0000000000f1'
const SESSION_ID = '00000000-0000-4000-8000-000000000001'
const EXPORT_ID = '00000000-0000-4000-8000-0000000000e1'
const MESSAGE_1 = '00000000-0000-4000-8000-0000000000b1'
const MESSAGE_2 = '00000000-0000-4000-8000-0000000000b2'
const MESSAGE_3 = '00000000-0000-4000-8000-0000000000b3'
const TOKEN = 'one-time-download-token-value'
const NOW = new Date('2026-12-30T12:00:00.000Z')

const ownerActor: ConversationExportActor = {
  userId: OWNER_ID,
  workspaceId: WORKSPACE,
  role: 'therapist',
}

const sessionRow = {
  id: SESSION_ID,
  therapist_id: OWNER_ID,
  workspace_id: WORKSPACE,
  scenario_id: 'synthetic-meeting-discomfort',
  scenario_version: '2.0.0',
  attempt_number: 1,
  parent_session_id: null,
  state: 'active',
  started_at: '2026-12-30T11:00:00.000Z',
  ended_at: null,
  created_at: '2026-12-30T11:00:00.000Z',
  updated_at: '2026-12-30T11:00:00.000Z',
}

const messageRows = [
  {
    id: MESSAGE_1,
    session_id: SESSION_ID,
    content: 'I feel nervous about the meeting.',
    author_role: 'trainee',
    scenario_turn_index: null,
    reply_rule_id: null,
    created_at: '2026-12-30T11:01:00.000Z',
  },
  {
    id: MESSAGE_2,
    session_id: SESSION_ID,
    content: 'I keep thinking everyone will notice my voice shaking.',
    author_role: 'client',
    scenario_turn_index: 0,
    reply_rule_id: 'meeting-discomfort-t0-feelings',
    created_at: '2026-12-30T11:02:00.000Z',
  },
  {
    id: MESSAGE_3,
    session_id: SESSION_ID,
    content: 'What happens right before you speak?',
    author_role: 'trainee',
    scenario_turn_index: null,
    reply_rule_id: null,
    created_at: '2026-12-30T11:03:00.000Z',
  },
]

interface MockState {
  actorRow?: { workspace_id: string | null; role: string | null } | null
  sessionRow?: Record<string, unknown> | null
  messageRows?: Record<string, unknown>[]
  exportRow?: Record<string, unknown> | null
}

interface QueryCall {
  text: string
  values?: unknown[]
}

function normalizeSql(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function createMockDb(initial: MockState = {}) {
  const state: MockState = { ...initial }
  const calls: QueryCall[] = []

  const query = vi.fn(
    async (
      text: string,
      values?: unknown[],
    ): Promise<{ rows: Record<string, unknown>[] }> => {
      const sql = normalizeSql(text)
      calls.push({ text: sql, values })

      if (
        sql.startsWith('SELECT workspace_id, role FROM users WHERE id = $1')
      ) {
        return { rows: state.actorRow ? [state.actorRow] : [] }
      }
      if (sql.startsWith('SELECT id, therapist_id, workspace_id')) {
        return { rows: state.sessionRow ? [state.sessionRow] : [] }
      }
      if (sql.startsWith('SELECT id, session_id, content')) {
        return { rows: state.messageRows ?? [] }
      }
      if (sql.startsWith('INSERT INTO data_exports')) {
        return { rows: [{ id: values?.[0] }] }
      }
      if (sql.startsWith('SELECT id, requested_by, subject_user_id')) {
        return { rows: state.exportRow ? [state.exportRow] : [] }
      }
      if (sql.startsWith('UPDATE data_exports SET status')) {
        if (state.exportRow) {
          state.exportRow = { ...state.exportRow, status: 'expired' }
        }
        return { rows: [] }
      }
      throw new Error(`Unexpected query: ${sql}`)
    },
  )

  const transaction = vi.fn(
    async (callback: (client: { query: typeof query }) => Promise<unknown>) =>
      callback({ query }),
  )

  return { query, transaction, calls, state }
}

let db: ReturnType<typeof createMockDb>

function useDb(state: MockState = {}) {
  db = createMockDb(state)
  mocks.query.mockImplementation(db.query)
  mocks.transaction.mockImplementation(db.transaction)
  return db
}

function exportContent() {
  return JSON.stringify(
    {
      metadata: {
        exportId: EXPORT_ID,
        sessionId: SESSION_ID,
        format: 'json',
      },
      session: { id: SESSION_ID },
      messages: messageRows.map((row) => ({
        id: row.id,
        sessionId: row.session_id,
        authorRole: row.author_role,
        content: row.content,
      })),
    },
    null,
    2,
  )
}

function completedExportRow(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  const content = exportContent()
  return {
    id: EXPORT_ID,
    requested_by: OWNER_ID,
    subject_user_id: OWNER_ID,
    workspace_id: WORKSPACE,
    status: 'completed',
    format: 'json',
    content,
    content_type: 'application/json; charset=utf-8',
    file_name: `conversation-export-${EXPORT_ID}.json`,
    file_sha256: sha256Hex(content),
    file_size_bytes: Buffer.byteLength(content, 'utf8'),
    download_token_hash: sha256Hex(TOKEN),
    download_token_expires_at: '2026-12-31T12:00:00.000Z',
    completed_at: '2026-12-30T12:00:00.000Z',
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.resolveInternalUserId.mockResolvedValue(OWNER_ID)
  useDb()
})

describe('resolveConversationExportActor', () => {
  it('resolves the internal user UUID plus workspace and role', async () => {
    useDb({
      actorRow: { workspace_id: WORKSPACE, role: 'therapist' },
    })

    await expect(
      resolveConversationExportActor({ id: 'auth0|owner', role: 'therapist' }),
    ).resolves.toEqual({
      userId: OWNER_ID,
      workspaceId: WORKSPACE,
      role: 'therapist',
    })
  })

  it('returns null when the identity has no workspace', async () => {
    useDb({ actorRow: { workspace_id: null, role: 'therapist' } })

    await expect(
      resolveConversationExportActor({ id: 'auth0|owner' }),
    ).resolves.toBeNull()
  })

  it('propagates database availability errors from identity resolution', async () => {
    mocks.resolveInternalUserId.mockRejectedValueOnce({
      code: 'DB_UNAVAILABLE',
    })

    await expect(
      resolveConversationExportActor({ id: 'auth0|owner' }),
    ).rejects.toMatchObject({ code: 'DB_UNAVAILABLE' })
  })
})

describe('createConversationExport', () => {
  it('persists a completed data_exports row with the real transcript, hashed token, and 24h expiry', async () => {
    const testDb = useDb({ sessionRow, messageRows })

    const result = await createConversationExport({
      actor: ownerActor,
      sessionId: SESSION_ID,
      now: NOW,
    })

    expect(result.exportId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    )
    expect(result.downloadUrl).toBe(`/api/export/download/${result.exportId}`)
    expect(result.expiresAt).toBe(
      new Date(NOW.getTime() + CONVERSATION_EXPORT_TTL_MS).toISOString(),
    )
    expect(result.downloadToken.length).toBeGreaterThan(20)
    expect(result.counts).toEqual({
      messages: 3,
      traineeMessages: 2,
      clientMessages: 1,
    })

    const insertCall = testDb.calls.find((call) =>
      call.text.startsWith('INSERT INTO data_exports'),
    )
    expect(insertCall).toBeDefined()
    const params = insertCall?.values ?? []

    expect(params[0]).toBe(result.exportId)
    expect(params[1]).toBe(OWNER_ID)
    expect(params[2]).toBe(OWNER_ID)
    expect(params[3]).toBe(WORKSPACE)
    expect(params[4]).toBe('completed')
    expect(params[5]).toBe('json')
    expect(params[6]).toEqual(['session_messages'])
    expect(params[10]).toBe('application/json; charset=utf-8')
    expect(params[11]).toBe(`conversation-export-${result.exportId}.json`)

    const content = String(params[9])
    const parsed = JSON.parse(content) as {
      metadata: { counts: Record<string, number> }
      session: { id: string; scenarioId: string }
      messages: { content: string; authorRole: string }[]
    }
    expect(parsed.messages.map((message) => message.content)).toEqual(
      messageRows.map((row) => row.content),
    )
    expect(parsed.messages.map((message) => message.authorRole)).toEqual([
      'trainee',
      'client',
      'trainee',
    ])
    expect(parsed.session).toMatchObject({
      id: SESSION_ID,
      scenarioId: 'synthetic-meeting-discomfort',
    })
    expect(parsed.metadata.counts).toEqual({
      messages: 3,
      traineeMessages: 2,
      clientMessages: 1,
    })

    expect(params[12]).toBe(sha256Hex(content))
    expect(params[13]).toBe(Buffer.byteLength(content, 'utf8'))
    expect(params[15]).toBe(sha256Hex(result.downloadToken))
    expect(params[15]).not.toBe(result.downloadToken)
    expect(String(params[15])).toHaveLength(64)
    expect((params[16] as Date).toISOString()).toBe(result.expiresAt)
    expect((params[17] as Date).toISOString()).toBe(NOW.toISOString())
    expect((params[19] as Date).toISOString()).toBe(NOW.toISOString())
  })

  it('returns 404 for an unknown session and writes no row', async () => {
    const testDb = useDb({ sessionRow: null })

    await expect(
      createConversationExport({ actor: ownerActor, sessionId: SESSION_ID }),
    ).rejects.toMatchObject({ status: 404, code: 'not-found' })

    expect(
      testDb.calls.some((call) =>
        call.text.startsWith('INSERT INTO data_exports'),
      ),
    ).toBe(false)
  })

  it('returns 404 for a session in a foreign workspace', async () => {
    const testDb = useDb({
      sessionRow: { ...sessionRow, workspace_id: OTHER_WORKSPACE },
    })

    await expect(
      createConversationExport({ actor: ownerActor, sessionId: SESSION_ID }),
    ).rejects.toMatchObject({ status: 404, code: 'not-found' })

    expect(
      testDb.calls.some((call) =>
        call.text.startsWith('INSERT INTO data_exports'),
      ),
    ).toBe(false)
  })

  it('returns 403 for a same-workspace session owned by another user', async () => {
    const testDb = useDb({
      sessionRow: { ...sessionRow, therapist_id: OTHER_ID },
    })

    await expect(
      createConversationExport({ actor: ownerActor, sessionId: SESSION_ID }),
    ).rejects.toMatchObject({ status: 403, code: 'forbidden' })

    expect(
      testDb.calls.some((call) =>
        call.text.startsWith('INSERT INTO data_exports'),
      ),
    ).toBe(false)
  })

  it('rejects an invalid session id with 400 before querying', async () => {
    const testDb = useDb({ sessionRow })

    await expect(
      createConversationExport({ actor: ownerActor, sessionId: 'not-a-uuid' }),
    ).rejects.toMatchObject({ status: 400, code: 'invalid-request' })

    expect(testDb.calls).toHaveLength(0)
  })

  it('rejects a transcript over the row cap with 413 and writes no row', async () => {
    const tooMany = Array.from({ length: 5001 }, (_, index) => ({
      ...messageRows[0],
      id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    }))
    const testDb = useDb({ sessionRow, messageRows: tooMany })

    await expect(
      createConversationExport({ actor: ownerActor, sessionId: SESSION_ID }),
    ).rejects.toMatchObject({ status: 413, code: 'export-too-large' })

    expect(
      testDb.calls.some((call) =>
        call.text.startsWith('INSERT INTO data_exports'),
      ),
    ).toBe(false)
  })
})

describe('downloadConversationExport', () => {
  const validNow = new Date('2026-12-30T12:30:00.000Z')

  it('rejects a query token with 400 before touching the database', async () => {
    const testDb = useDb({ exportRow: completedExportRow() })

    await expect(
      downloadConversationExport({
        actor: ownerActor,
        exportId: EXPORT_ID,
        hasQueryToken: true,
        headerToken: TOKEN,
      }),
    ).rejects.toMatchObject({ status: 400, code: 'token-in-query' })

    expect(testDb.calls).toHaveLength(0)
  })

  it('rejects an invalid export id with 400', async () => {
    const testDb = useDb({ exportRow: completedExportRow() })

    await expect(
      downloadConversationExport({
        actor: ownerActor,
        exportId: 'example-id',
        headerToken: TOKEN,
      }),
    ).rejects.toMatchObject({ status: 400, code: 'invalid-request' })

    expect(testDb.calls).toHaveLength(0)
  })

  it('returns 404 for an unknown export', async () => {
    useDb({ exportRow: null })

    await expect(
      downloadConversationExport({
        actor: ownerActor,
        exportId: EXPORT_ID,
        headerToken: TOKEN,
        now: validNow,
      }),
    ).rejects.toMatchObject({ status: 404, code: 'not-found' })
  })

  it('returns 404 for a foreign user in the same workspace', async () => {
    useDb({ exportRow: completedExportRow() })

    await expect(
      downloadConversationExport({
        actor: { ...ownerActor, userId: OTHER_ID },
        exportId: EXPORT_ID,
        headerToken: TOKEN,
        now: validNow,
      }),
    ).rejects.toMatchObject({ status: 404, code: 'not-found' })
  })

  it('returns 404 for a caller in a foreign workspace', async () => {
    useDb({ exportRow: completedExportRow() })

    await expect(
      downloadConversationExport({
        actor: {
          ...ownerActor,
          userId: FOREIGN_ID,
          workspaceId: OTHER_WORKSPACE,
        },
        exportId: EXPORT_ID,
        headerToken: TOKEN,
        now: validNow,
      }),
    ).rejects.toMatchObject({ status: 404, code: 'not-found' })
  })

  it('allows a download with no token header once ownership passes', async () => {
    const exportRow = completedExportRow()
    useDb({ exportRow })

    const result = await downloadConversationExport({
      actor: ownerActor,
      exportId: EXPORT_ID,
      now: validNow,
    })

    expect(result.exportId).toBe(EXPORT_ID)
    expect(result.content).toBe(exportRow['content'])
  })

  it('returns 403 when a token header is supplied but the row has no hash', async () => {
    useDb({ exportRow: completedExportRow({ download_token_hash: null }) })

    await expect(
      downloadConversationExport({
        actor: ownerActor,
        exportId: EXPORT_ID,
        headerToken: TOKEN,
        now: validNow,
      }),
    ).rejects.toMatchObject({ status: 403, code: 'invalid-export-token' })
  })

  it('returns 403 for a wrong token', async () => {
    useDb({ exportRow: completedExportRow() })

    await expect(
      downloadConversationExport({
        actor: ownerActor,
        exportId: EXPORT_ID,
        headerToken: 'wrong-token',
        now: validNow,
      }),
    ).rejects.toMatchObject({ status: 403, code: 'invalid-export-token' })
  })

  it('serves the persisted content with the correct token', async () => {
    const exportRow = completedExportRow()
    useDb({ exportRow })

    const result = await downloadConversationExport({
      actor: ownerActor,
      exportId: EXPORT_ID,
      headerToken: TOKEN,
      now: validNow,
    })

    expect(result.exportId).toBe(EXPORT_ID)
    expect(result.format).toBe('json')
    expect(result.contentType).toBe('application/json; charset=utf-8')
    expect(result.fileName).toBe(`conversation-export-${EXPORT_ID}.json`)
    expect(result.content).toBe(exportRow['content'])
    expect(result.fileSha256).toBe(exportRow['file_sha256'])
    expect(result.fileSizeBytes).toBe(exportRow['file_size_bytes'])
    expect(result.expiresAt).toBe('2026-12-31T12:00:00.000Z')
  })

  it('expires a past-due export with 410 and marks the row expired', async () => {
    const testDb = useDb({
      exportRow: completedExportRow({
        download_token_expires_at: '2026-12-30T11:00:00.000Z',
      }),
    })

    await expect(
      downloadConversationExport({
        actor: ownerActor,
        exportId: EXPORT_ID,
        headerToken: TOKEN,
        now: validNow,
      }),
    ).rejects.toMatchObject({ status: 410, code: 'export-expired' })

    const updateCall = testDb.calls.find((call) =>
      call.text.startsWith('UPDATE data_exports SET status'),
    )
    expect(updateCall).toBeDefined()
    expect(testDb.state.exportRow?.['status']).toBe('expired')
  })

  it('expires a row whose completion timestamp is more than 24h old', async () => {
    useDb({
      exportRow: completedExportRow({
        completed_at: '2026-12-29T11:00:00.000Z',
      }),
    })

    await expect(
      downloadConversationExport({
        actor: ownerActor,
        exportId: EXPORT_ID,
        headerToken: TOKEN,
        now: validNow,
      }),
    ).rejects.toMatchObject({ status: 410, code: 'export-expired' })
  })

  it('returns 409 for cancelled and non-completed exports', async () => {
    useDb({ exportRow: completedExportRow({ status: 'cancelled' }) })
    await expect(
      downloadConversationExport({
        actor: ownerActor,
        exportId: EXPORT_ID,
        headerToken: TOKEN,
        now: validNow,
      }),
    ).rejects.toMatchObject({ status: 409, code: 'export-cancelled' })

    useDb({ exportRow: completedExportRow({ status: 'pending' }) })
    await expect(
      downloadConversationExport({
        actor: ownerActor,
        exportId: EXPORT_ID,
        headerToken: TOKEN,
        now: validNow,
      }),
    ).rejects.toMatchObject({ status: 409, code: 'export-not-ready' })
  })

  it('returns 409 when a completed row has no stored content', async () => {
    useDb({ exportRow: completedExportRow({ content: null }) })

    await expect(
      downloadConversationExport({
        actor: ownerActor,
        exportId: EXPORT_ID,
        headerToken: TOKEN,
        now: validNow,
      }),
    ).rejects.toMatchObject({ status: 409, code: 'export-not-ready' })
  })

  it('throws PatientExportError instances for refusal cases', async () => {
    useDb({ exportRow: completedExportRow() })

    const error: unknown = await downloadConversationExport({
      actor: ownerActor,
      exportId: EXPORT_ID,
      headerToken: 'wrong',
      now: validNow,
    }).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(PatientExportError)
  })
})
