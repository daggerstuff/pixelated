/* @vitest-environment node */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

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
  EXPORT_ROW_CAPS,
  PatientExportError,
  buildExportPayload,
  canAccessSubject,
  cancelExport,
  createExportRequest,
  downloadExport,
  generateDownloadToken,
  getExportStatus,
  isPatientExportError,
  listExports,
  resolvePatientRightsActor,
  serializeExportCsv,
  serializeExportPayload,
  sha256Hex,
  verifyDownloadToken,
  type ExportPayload,
  type PatientRightsActor,
} from '../patientExportService'

const SUBJECT = '00000000-0000-4000-8000-0000000000b1'
const ADMIN = '00000000-0000-4000-8000-0000000000b2'
const THERAPIST = '00000000-0000-4000-8000-0000000000b3'
const OTHER = '00000000-0000-4000-8000-0000000000b4'
const WORKSPACE = '00000000-0000-0000-0000-000000000001'
const OTHER_WORKSPACE = '00000000-0000-0000-0000-000000000002'
const EXPORT_ID = '00000000-0000-4000-8000-0000000000e1'
const SESSION_ID = '00000000-0000-4000-8000-0000000000c1'

const selfActor: PatientRightsActor = {
  userId: SUBJECT,
  workspaceId: WORKSPACE,
  role: 'therapist',
}
const adminActor: PatientRightsActor = {
  userId: ADMIN,
  workspaceId: WORKSPACE,
  role: 'admin',
}
const therapistActor: PatientRightsActor = {
  userId: THERAPIST,
  workspaceId: WORKSPACE,
  role: 'therapist',
}
const unrelatedActor: PatientRightsActor = {
  userId: OTHER,
  workspaceId: WORKSPACE,
  role: 'patient',
}

interface MockState {
  actorRows?: Record<string, unknown>[]
  subjectRows?: Record<string, unknown>[]
  linked?: boolean
  users?: Record<string, unknown>[]
  profiles?: Record<string, unknown>[]
  sessions?: Record<string, unknown>[]
  messages?: Record<string, unknown>[]
  assignments?: Record<string, unknown>[]
  results?: Record<string, unknown>[]
  audit?: Record<string, unknown>[]
  consents?: Record<string, unknown>[]
  workspaces?: Record<string, unknown>[]
  exportRows?: Record<string, unknown>[]
  total?: number
}

interface QueryCall {
  text: string
  values?: unknown[]
}

function normalizeSql(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function createMockExecutor(state: MockState = {}) {
  const calls: QueryCall[] = []
  const queryFn = vi.fn(
    async (
      text: string,
      values?: unknown[],
    ): Promise<{ rows: Record<string, unknown>[] }> => {
      calls.push({ text: normalizeSql(text), values })
      const sql = normalizeSql(text)

      if (sql.includes('set_config')) return { rows: [] }
      if (
        sql.startsWith('SELECT workspace_id, role FROM users WHERE id = $1')
      ) {
        return { rows: state.actorRows ?? [] }
      }
      if (sql.startsWith('SELECT id, workspace_id FROM users WHERE id = $1')) {
        return { rows: state.subjectRows ?? [] }
      }
      if (sql.includes('SELECT EXISTS')) {
        return { rows: [{ linked: state.linked ?? false }] }
      }
      if (sql.startsWith('SELECT id, email, first_name')) {
        return { rows: state.users ?? [] }
      }
      if (sql.includes('FROM user_profiles')) {
        return { rows: state.profiles ?? [] }
      }
      if (
        sql.includes('FROM sessions') &&
        sql.includes('ORDER BY created_at DESC')
      ) {
        return { rows: state.sessions ?? [] }
      }
      if (sql.includes('FROM training_session_messages')) {
        return { rows: state.messages ?? [] }
      }
      if (sql.includes('FROM coach_assignment')) {
        return { rows: state.assignments ?? [] }
      }
      if (sql.includes('FROM coach_result')) {
        return { rows: state.results ?? [] }
      }
      if (sql.includes('FROM audit_logs')) {
        return { rows: state.audit ?? [] }
      }
      if (sql.includes('FROM consent_records')) {
        return { rows: state.consents ?? [] }
      }
      if (sql.includes('FROM workspaces')) {
        return { rows: state.workspaces ?? [] }
      }
      if (sql.startsWith('INSERT INTO data_exports')) {
        return { rows: [{ id: values?.[0] }] }
      }
      if (sql.startsWith('SELECT COUNT(*)::int AS total')) {
        return {
          rows: [{ total: state.total ?? state.exportRows?.length ?? 0 }],
        }
      }
      if (sql.startsWith('UPDATE data_exports')) {
        return { rows: [] }
      }
      if (sql.includes('FROM data_exports WHERE id = $1')) {
        return { rows: state.exportRows ?? [] }
      }
      if (sql.includes('FROM data_exports')) {
        return { rows: state.exportRows ?? [] }
      }
      return { rows: [] }
    },
  )
  return {
    executor: { query: queryFn },
    queryFn,
    calls,
  }
}

function seededState(overrides: MockState = {}): MockState {
  return {
    users: [
      {
        id: SUBJECT,
        email: 'subject@example.invalid',
        first_name: 'Synthetic',
        last_name: 'Subject',
        name: 'Synthetic Subject',
        role: 'therapist',
        institution: 'Training Clinic',
        license_number: 'SYN-001',
        is_active: true,
        email_verified: true,
        workspace_id: WORKSPACE,
        created_at: new Date('2026-01-01T00:00:00.000Z'),
        updated_at: new Date('2026-01-02T00:00:00.000Z'),
      },
    ],
    profiles: [
      {
        id: '00000000-0000-4000-8000-0000000000f1',
        user_id: SUBJECT,
        bio: 'Synthetic profile',
        specializations: ['training'],
        years_experience: 2,
        certifications: [],
        languages: ['en'],
        timezone: 'UTC',
        created_at: new Date('2026-01-01T00:00:00.000Z'),
        updated_at: new Date('2026-01-02T00:00:00.000Z'),
      },
    ],
    sessions: [
      {
        id: SESSION_ID,
        therapist_id: SUBJECT,
        client_id: null,
        session_type: 'training',
        context: { synthetic: true },
        state: 'active',
        started_at: new Date('2026-01-03T00:00:00.000Z'),
        ended_at: null,
        summary: null,
        created_at: new Date('2026-01-03T00:00:00.000Z'),
        updated_at: new Date('2026-01-03T00:00:00.000Z'),
      },
    ],
    messages: [
      {
        id: '00000000-0000-4000-8000-0000000000d1',
        session_id: SESSION_ID,
        therapist_id: SUBJECT,
        content: 'Synthetic training message',
        created_at: new Date('2026-01-03T00:01:00.000Z'),
      },
    ],
    audit: [
      {
        id: '00000000-0000-4000-8000-0000000000a9',
        user_id: SUBJECT,
        action: 'EXPORT_REQUESTED',
        resource_type: 'data_export',
        resource_id: EXPORT_ID,
        changes: {
          exportId: EXPORT_ID,
          format: 'json',
          email: 'leak@example.test',
          transcript: 'private transcript',
          content: 'private content',
          token: 'secret-token',
        },
        status: 'success',
        severity: 'LOW',
        created_at: new Date('2026-01-04T00:00:00.000Z'),
      },
    ],
    consents: [
      {
        client_id: SUBJECT,
        current_level: 'limited',
        consent_history: [],
        last_updated: new Date('2026-01-01T00:00:00.000Z'),
        expiration_date: new Date('2027-01-01T00:00:00.000Z'),
        withdrawal_requested: false,
        withdrawal_date: null,
        data_purged: false,
        created_at: new Date('2026-01-01T00:00:00.000Z'),
      },
    ],
    workspaces: [
      {
        id: WORKSPACE,
        name: 'Personal',
        slug: 'personal',
        status: 'active',
        created_at: new Date('2025-12-01T00:00:00.000Z'),
      },
    ],
    ...overrides,
  }
}

function wireTransaction(state: MockState) {
  const mock = createMockExecutor(state)
  mocks.query.mockImplementation(mock.queryFn)
  mocks.transaction.mockImplementation(
    async (
      callback: (client: { query: typeof mock.queryFn }) => Promise<unknown>,
    ) => callback({ query: mock.queryFn }),
  )
  return mock
}

function wireDefaultQuery(state: MockState) {
  const mock = createMockExecutor(state)
  mocks.query.mockImplementation(mock.queryFn)
  return mock
}

const TEST_NOW = new Date()

function makeExportRow(overrides: Record<string, unknown> = {}) {
  const completedAt = new Date(TEST_NOW.getTime() - 60_000)
  const expiresAt = new Date(completedAt.getTime() + 24 * 60 * 60 * 1000)
  const content = JSON.stringify({ metadata: { counts: { sessions: 1 } } })
  return {
    id: EXPORT_ID,
    requested_by: SUBJECT,
    subject_user_id: SUBJECT,
    workspace_id: WORKSPACE,
    status: 'completed',
    format: 'json',
    data_types: ['metadata', 'profile', 'sessions'],
    reason: null,
    priority: 'normal',
    content,
    content_type: 'application/json; charset=utf-8',
    file_name: `patient-export-${EXPORT_ID}.json`,
    file_sha256: sha256Hex(content),
    file_size_bytes: Buffer.byteLength(content, 'utf8'),
    error_code: null,
    download_token_hash: sha256Hex('correct-token'),
    download_token_expires_at: expiresAt,
    created_at: completedAt,
    updated_at: completedAt,
    completed_at: completedAt,
    ...overrides,
  }
}

function csvSectionRows(content: string): Map<string, string[]> {
  const sections = new Map<string, string[]>()
  let current: string[] | null = null
  for (const line of content.split('\n')) {
    if (!line) continue
    if (line.startsWith('# section: ')) {
      current = []
      sections.set(line.slice('# section: '.length).trim(), current)
      continue
    }
    current?.push(line)
  }
  // Drop each section's header row.
  for (const [name, lines] of sections) {
    sections.set(name, lines.slice(1))
  }
  return sections
}

function insertCall(calls: QueryCall[]): QueryCall {
  const call = calls.find((entry) =>
    entry.text.startsWith('INSERT INTO data_exports'),
  )
  if (!call) throw new Error('expected data_exports INSERT')
  return call
}

beforeEach(() => {
  vi.resetAllMocks()
})

describe('resolvePatientRightsActor', () => {
  it('resolves the internal user id, workspace, and role', async () => {
    mocks.resolveInternalUserId.mockResolvedValue(SUBJECT)
    mocks.query.mockResolvedValue({
      rows: [{ workspace_id: WORKSPACE, role: 'admin' }],
    })

    const actor = await resolvePatientRightsActor({
      user: { id: 'auth0|fixture-admin', role: 'admin' },
    })

    expect(actor).toEqual({
      userId: SUBJECT,
      workspaceId: WORKSPACE,
      role: 'admin',
    })
    expect(mocks.query).toHaveBeenCalledWith(
      'SELECT workspace_id, role FROM users WHERE id = $1',
      [SUBJECT],
    )
  })

  it('returns null when the identity cannot be mapped', async () => {
    mocks.resolveInternalUserId.mockResolvedValue(null)
    expect(
      await resolvePatientRightsActor({ user: { id: 'auth0|unknown' } }),
    ).toBeNull()
    expect(mocks.query).not.toHaveBeenCalled()
  })

  it('returns null when the users row is missing', async () => {
    mocks.resolveInternalUserId.mockResolvedValue(SUBJECT)
    mocks.query.mockResolvedValue({ rows: [] })
    expect(
      await resolvePatientRightsActor({ user: { id: 'auth0|missing' } }),
    ).toBeNull()
  })
})

describe('canAccessSubject', () => {
  it('allows the subject to access their own data without extra queries', async () => {
    const { executor, calls } = createMockExecutor()
    await expect(canAccessSubject(selfActor, SUBJECT, executor)).resolves.toBe(
      true,
    )
    expect(calls).toHaveLength(0)
  })

  it('allows a same-workspace admin and superadmin', async () => {
    const { executor } = createMockExecutor({
      subjectRows: [{ id: SUBJECT, workspace_id: WORKSPACE }],
    })
    await expect(canAccessSubject(adminActor, SUBJECT, executor)).resolves.toBe(
      true,
    )
    await expect(
      canAccessSubject(
        { ...adminActor, role: 'superadmin' },
        SUBJECT,
        executor,
      ),
    ).resolves.toBe(true)
  })

  it('denies a foreign-workspace admin', async () => {
    const { executor, calls } = createMockExecutor({
      subjectRows: [{ id: SUBJECT, workspace_id: WORKSPACE }],
      linked: true,
    })
    await expect(
      canAccessSubject(
        { userId: ADMIN, workspaceId: OTHER_WORKSPACE, role: 'admin' },
        SUBJECT,
        executor,
      ),
    ).resolves.toBe(false)
    expect(calls.some((call) => call.text.includes('SELECT EXISTS'))).toBe(
      false,
    )
  })

  it('allows a therapist linked through a non-cancelled session', async () => {
    const { executor, calls } = createMockExecutor({
      subjectRows: [{ id: SUBJECT, workspace_id: WORKSPACE }],
      linked: true,
    })
    await expect(
      canAccessSubject(therapistActor, SUBJECT, executor),
    ).resolves.toBe(true)
    const existsCall = calls.find((call) => call.text.includes('SELECT EXISTS'))
    expect(existsCall?.text).toContain("COALESCE(state, '') <> 'cancelled'")
    expect(existsCall?.values).toEqual([THERAPIST, SUBJECT])
  })

  it('denies an unrelated therapist and a foreign-workspace therapist', async () => {
    const { executor } = createMockExecutor({
      subjectRows: [{ id: SUBJECT, workspace_id: WORKSPACE }],
      linked: false,
    })
    await expect(
      canAccessSubject(therapistActor, SUBJECT, executor),
    ).resolves.toBe(false)

    const foreign = createMockExecutor({
      subjectRows: [{ id: SUBJECT, workspace_id: WORKSPACE }],
      linked: true,
    })
    await expect(
      canAccessSubject(
        { userId: THERAPIST, workspaceId: OTHER_WORKSPACE, role: 'therapist' },
        SUBJECT,
        foreign.executor,
      ),
    ).resolves.toBe(false)
    expect(
      foreign.calls.some((call) => call.text.includes('SELECT EXISTS')),
    ).toBe(false)
  })

  it('denies unrelated roles and invalid subject ids', async () => {
    const { executor } = createMockExecutor({
      subjectRows: [{ id: SUBJECT, workspace_id: WORKSPACE }],
      linked: true,
    })
    await expect(
      canAccessSubject(unrelatedActor, SUBJECT, executor),
    ).resolves.toBe(false)
    await expect(
      canAccessSubject(selfActor, 'not-a-uuid', executor),
    ).resolves.toBe(false)
    await expect(canAccessSubject(null, SUBJECT, executor)).resolves.toBe(false)
  })
})

describe('createExportRequest', () => {
  it('stores a completed JSON row whose hashes match the content and token', async () => {
    const now = new Date('2026-01-05T12:00:00.000Z')
    const { calls } = wireTransaction(seededState())

    const result = await createExportRequest({
      actor: selfActor,
      subjectUserId: SUBJECT,
      format: 'json',
      reason: 'Patient access request',
      now,
    })

    expect(calls[0]?.text).toContain(
      "SELECT set_config('statement_timeout', '5000', true)",
    )
    const insert = insertCall(calls)
    const params = insert.values ?? []
    const content = String(params[9])

    expect(result.status).toBe('completed')
    expect(result.exportId).toBe(params[0])
    expect(params[1]).toBe(SUBJECT)
    expect(params[2]).toBe(SUBJECT)
    expect(params[3]).toBe(WORKSPACE)
    expect(params[4]).toBe('completed')
    expect(params[5]).toBe('json')
    expect(params[7]).toBe('Patient access request')
    expect(params[10]).toBe('application/json; charset=utf-8')
    expect(params[11]).toBe(`patient-export-${result.exportId}.json`)
    expect(params[12]).toBe(sha256Hex(content))
    expect(params[12]).toBe(result.fileSha256)
    expect(params[13]).toBe(Buffer.byteLength(content, 'utf8'))
    expect(params[15]).toBe(sha256Hex(result.downloadToken))
    expect(params[15]).not.toBe(result.downloadToken)
    expect(params[16]).toEqual(new Date(now.getTime() + 24 * 60 * 60 * 1000))
    expect(params[17]).toEqual(now)
    expect(params[19]).toEqual(now)

    expect(result.downloadToken).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(Buffer.from(result.downloadToken, 'base64url')).toHaveLength(32)
    expect(result.expiresAt).toBe('2026-01-06T12:00:00.000Z')
    expect(result.counts).toEqual({
      sessions: 1,
      training_session_messages: 1,
      coachAssignments: 0,
      coachResults: 0,
      auditLogs: 1,
      consents: 1,
    })

    const payload = JSON.parse(content) as ExportPayload
    expect(Object.keys(payload)).toEqual([
      'metadata',
      'profile',
      'sessions',
      'training_session_messages',
      'coachAssignments',
      'coachResults',
      'auditLogs',
      'consents',
      'workspace',
    ])
    expect(payload.metadata.counts).toEqual(result.counts)
    expect(payload.profile).toMatchObject({
      id: SUBJECT,
      email: 'subject@example.invalid',
    })
    expect(payload.profile).not.toHaveProperty('password_hash')
    expect(payload.profile).not.toHaveProperty('login_attempts')
    expect(payload.profile).not.toHaveProperty('account_locked_until')
    expect(payload.auditLogs).toHaveLength(1)
    expect(payload.auditLogs[0]?.metadata).toEqual({
      exportId: EXPORT_ID,
      format: 'json',
    })
    expect(payload.auditLogs[0]).not.toHaveProperty('changes')
    expect(content).not.toContain('leak@example.test')
    expect(content).not.toContain('private transcript')
    expect(content).not.toContain('private content')
    expect(content).not.toContain('secret-token')
  })

  it('stores CSV exports with sectioned content and matching counts', async () => {
    const { calls } = wireTransaction(seededState())

    const result = await createExportRequest({
      actor: selfActor,
      subjectUserId: SUBJECT,
      format: 'csv',
    })

    const insert = insertCall(calls)
    const content = String(insert.values?.[9])
    expect(insert.values?.[5]).toBe('csv')
    expect(insert.values?.[10]).toBe('text/csv; charset=utf-8')
    expect(insert.values?.[11]).toBe(`patient-export-${result.exportId}.csv`)
    expect(sha256Hex(content)).toBe(insert.values?.[12])

    const sections = csvSectionRows(content)
    expect(sections.has('metadata')).toBe(true)
    expect(sections.has('profile')).toBe(true)
    expect(sections.has('workspace')).toBe(true)
    expect(sections.get('profile')).toHaveLength(1)
    expect(sections.get('workspace')).toHaveLength(1)
    expect(sections.get('sessions')).toHaveLength(1)
    expect(sections.get('training_session_messages')).toHaveLength(1)
    expect(sections.get('auditLogs')).toHaveLength(1)
    expect(sections.get('consents')).toHaveLength(1)
    expect(sections.get('coachAssignments')).toHaveLength(0)
    expect(sections.get('coachResults')).toHaveLength(0)
  })

  it('builds matching JSON and sectioned CSV counts from one payload', async () => {
    const { executor } = createMockExecutor(seededState())
    const payload = await buildExportPayload({
      client: executor,
      subjectUserId: SUBJECT,
      exportId: EXPORT_ID,
      requestedBy: SUBJECT,
      format: 'json',
      generatedAt: new Date('2026-01-05T12:00:00.000Z'),
    })

    const json = JSON.parse(
      serializeExportPayload(payload, 'json').content,
    ) as ExportPayload
    const csv = serializeExportCsv(payload)
    const sections = csvSectionRows(csv)

    expect(json.metadata.counts).toEqual({
      sessions: json.sessions.length,
      training_session_messages: json.training_session_messages.length,
      coachAssignments: json.coachAssignments.length,
      coachResults: json.coachResults.length,
      auditLogs: json.auditLogs.length,
      consents: json.consents.length,
    })
    expect(sections.get('sessions')).toHaveLength(json.sessions.length)
    expect(sections.get('training_session_messages')).toHaveLength(
      json.training_session_messages.length,
    )
    expect(sections.get('coachAssignments')).toHaveLength(
      json.coachAssignments.length,
    )
    expect(sections.get('coachResults')).toHaveLength(json.coachResults.length)
    expect(sections.get('auditLogs')).toHaveLength(json.auditLogs.length)
    expect(sections.get('consents')).toHaveLength(json.consents.length)
    expect(sections.get('profile')).toHaveLength(1)
    expect(sections.get('workspace')).toHaveLength(1)
  })

  it('succeeds with zero counts for an empty account', async () => {
    const { calls } = wireTransaction(
      seededState({
        profiles: [],
        sessions: [],
        messages: [],
        audit: [],
        consents: [],
      }),
    )

    const result = await createExportRequest({
      actor: selfActor,
      subjectUserId: SUBJECT,
      format: 'json',
    })

    expect(result.status).toBe('completed')
    expect(result.counts).toEqual({
      sessions: 0,
      training_session_messages: 0,
      coachAssignments: 0,
      coachResults: 0,
      auditLogs: 0,
      consents: 0,
    })
    const content = String(insertCall(calls).values?.[9])
    const payload = JSON.parse(content) as ExportPayload
    expect(payload.profile?.id).toBe(SUBJECT)
    expect(payload.workspace?.['id']).toBe(WORKSPACE)
    expect(payload.sessions).toEqual([])
    expect(payload.training_session_messages).toEqual([])
    expect(payload.auditLogs).toEqual([])
  })

  it('returns 413 with no row when the sessions cap is exceeded', async () => {
    const sessions = Array.from(
      { length: EXPORT_ROW_CAPS.sessions + 1 },
      (_, index) => ({ id: `session-${index}` }),
    )
    const { calls } = wireTransaction(seededState({ sessions }))

    await expect(
      createExportRequest({ actor: selfActor, subjectUserId: SUBJECT }),
    ).rejects.toMatchObject({ status: 413, code: 'export-too-large' })
    expect(
      calls.some((call) => call.text.startsWith('INSERT INTO data_exports')),
    ).toBe(false)
  })

  it('returns 413 with no row when the messages or audit caps are exceeded', async () => {
    const messages = Array.from(
      { length: EXPORT_ROW_CAPS.training_session_messages + 1 },
      (_, index) => ({ id: `message-${index}` }),
    )
    const messageRun = wireTransaction(seededState({ messages }))
    await expect(
      createExportRequest({ actor: selfActor, subjectUserId: SUBJECT }),
    ).rejects.toMatchObject({ status: 413, code: 'export-too-large' })
    expect(
      messageRun.calls.some((call) =>
        call.text.startsWith('INSERT INTO data_exports'),
      ),
    ).toBe(false)

    const audit = Array.from(
      { length: EXPORT_ROW_CAPS.auditLogs + 1 },
      (_, index) => ({
        id: `audit-${index}`,
        action: 'EXPORT_REQUESTED',
        changes: {},
      }),
    )
    const auditRun = wireTransaction(seededState({ audit }))
    await expect(
      createExportRequest({ actor: selfActor, subjectUserId: SUBJECT }),
    ).rejects.toMatchObject({ status: 413, code: 'export-too-large' })
    expect(
      auditRun.calls.some((call) =>
        call.text.startsWith('INSERT INTO data_exports'),
      ),
    ).toBe(false)
  })

  it('returns 413 with no row when the 4 MiB payload cap is exceeded', async () => {
    const messages = [
      {
        id: '00000000-0000-4000-8000-0000000000d1',
        session_id: SESSION_ID,
        therapist_id: SUBJECT,
        content: 'x'.repeat(4 * 1024 * 1024 + 1024),
        created_at: new Date('2026-01-03T00:01:00.000Z'),
      },
    ]
    const { calls } = wireTransaction(seededState({ messages }))

    await expect(
      createExportRequest({ actor: selfActor, subjectUserId: SUBJECT }),
    ).rejects.toMatchObject({ status: 413, code: 'export-too-large' })
    expect(
      calls.some((call) => call.text.startsWith('INSERT INTO data_exports')),
    ).toBe(false)
  })

  it('accepts rows exactly at the sessions cap', async () => {
    const sessions = Array.from(
      { length: EXPORT_ROW_CAPS.sessions },
      (_, index) => ({
        id: `session-${index}`,
      }),
    )
    wireTransaction(seededState({ sessions }))

    const result = await createExportRequest({
      actor: selfActor,
      subjectUserId: SUBJECT,
    })
    expect(result.counts.sessions).toBe(EXPORT_ROW_CAPS.sessions)
  })

  it('denies an unrelated actor without inserting a row', async () => {
    const { calls } = wireTransaction(
      seededState({
        subjectRows: [{ id: SUBJECT, workspace_id: WORKSPACE }],
        linked: false,
      }),
    )

    await expect(
      createExportRequest({ actor: unrelatedActor, subjectUserId: SUBJECT }),
    ).rejects.toMatchObject({ status: 403, code: 'forbidden' })
    expect(
      calls.some((call) => call.text.startsWith('INSERT INTO data_exports')),
    ).toBe(false)
  })

  it('denies a foreign-workspace admin and an unrelated therapist', async () => {
    wireTransaction(
      seededState({
        subjectRows: [{ id: SUBJECT, workspace_id: WORKSPACE }],
        linked: true,
      }),
    )
    await expect(
      createExportRequest({
        actor: { userId: ADMIN, workspaceId: OTHER_WORKSPACE, role: 'admin' },
        subjectUserId: SUBJECT,
      }),
    ).rejects.toMatchObject({ status: 403, code: 'forbidden' })

    wireTransaction(
      seededState({
        subjectRows: [{ id: SUBJECT, workspace_id: WORKSPACE }],
        linked: false,
      }),
    )
    await expect(
      createExportRequest({ actor: therapistActor, subjectUserId: SUBJECT }),
    ).rejects.toMatchObject({ status: 403, code: 'forbidden' })
  })

  it('allows a same-workspace admin and a linked therapist', async () => {
    wireTransaction(
      seededState({
        subjectRows: [{ id: SUBJECT, workspace_id: WORKSPACE }],
        linked: true,
      }),
    )
    const adminResult = await createExportRequest({
      actor: adminActor,
      subjectUserId: SUBJECT,
    })
    expect(adminResult.status).toBe('completed')

    wireTransaction(
      seededState({
        subjectRows: [{ id: SUBJECT, workspace_id: WORKSPACE }],
        linked: true,
      }),
    )
    const therapistResult = await createExportRequest({
      actor: therapistActor,
      subjectUserId: SUBJECT,
    })
    expect(therapistResult.status).toBe('completed')
  })
})

describe('token helpers', () => {
  it('generates 32-byte base64url tokens and compares SHA-256 hashes', () => {
    const token = generateDownloadToken()
    expect(Buffer.from(token, 'base64url')).toHaveLength(32)
    expect(verifyDownloadToken(token, sha256Hex(token))).toBe(true)
    expect(verifyDownloadToken('wrong-token', sha256Hex(token))).toBe(false)
    expect(verifyDownloadToken(token, 'not-a-hash')).toBe(false)
  })
})

describe('getExportStatus', () => {
  it('reports a completed export and lazy-expires past-due rows', async () => {
    const row = makeExportRow()
    const { calls } = wireDefaultQuery({
      exportRows: [row],
      subjectRows: [{ id: SUBJECT, workspace_id: WORKSPACE }],
    })

    const status = await getExportStatus({
      actor: selfActor,
      exportId: EXPORT_ID,
      now: TEST_NOW,
    })
    expect(status.status).toBe('completed')
    expect(status.expiresAt).toBe(
      new Date(
        new Date(row.completed_at).getTime() + 24 * 60 * 60 * 1000,
      ).toISOString(),
    )
    expect(
      calls.some((call) => call.text.startsWith('UPDATE data_exports')),
    ).toBe(false)

    const expiredNow = new Date(
      TEST_NOW.getTime() + 24 * 60 * 60 * 1000 + 60_000,
    )
    const expiredRun = wireDefaultQuery({
      exportRows: [makeExportRow()],
    })
    const expired = await getExportStatus({
      actor: selfActor,
      exportId: EXPORT_ID,
      now: expiredNow,
    })
    expect(expired.status).toBe('expired')
    const update = expiredRun.calls.find((call) =>
      call.text.startsWith('UPDATE data_exports'),
    )
    expect(update?.text).toContain("SET status = 'expired'")
    expect(update?.values).toEqual([EXPORT_ID, expiredNow])
  })

  it('treats a completed_at older than 24h as expired even if token expiry is future', async () => {
    const oldCompleted = new Date(TEST_NOW.getTime() - 48 * 60 * 60 * 1000)
    const futureToken = new Date(TEST_NOW.getTime() + 10 * 24 * 60 * 60 * 1000)
    wireDefaultQuery({
      exportRows: [
        makeExportRow({
          completed_at: oldCompleted,
          download_token_expires_at: futureToken,
        }),
      ],
    })
    const status = await getExportStatus({
      actor: selfActor,
      exportId: EXPORT_ID,
      now: TEST_NOW,
    })
    expect(status.status).toBe('expired')
  })

  it('returns 404 for missing exports, 400 for bad ids, and 403 for unrelated callers', async () => {
    wireDefaultQuery({ exportRows: [] })
    await expect(
      getExportStatus({ actor: selfActor, exportId: EXPORT_ID }),
    ).rejects.toMatchObject({ status: 404, code: 'not-found' })

    const badId = wireDefaultQuery({ exportRows: [] })
    await expect(
      getExportStatus({ actor: selfActor, exportId: 'not-a-uuid' }),
    ).rejects.toMatchObject({ status: 400, code: 'invalid-request' })
    expect(badId.calls).toHaveLength(0)

    wireDefaultQuery({
      exportRows: [makeExportRow()],
      subjectRows: [{ id: SUBJECT, workspace_id: WORKSPACE }],
      linked: false,
    })
    await expect(
      getExportStatus({ actor: unrelatedActor, exportId: EXPORT_ID }),
    ).rejects.toMatchObject({ status: 403, code: 'forbidden' })
  })
})

describe('downloadExport', () => {
  it('returns 409 for pending/processing/cancelled and 410 for expired exports', async () => {
    for (const status of ['pending', 'processing']) {
      wireDefaultQuery({ exportRows: [makeExportRow({ status })] })
      await expect(
        downloadExport({ actor: selfActor, exportId: EXPORT_ID }),
      ).rejects.toMatchObject({ status: 409, code: 'export-not-ready' })
    }

    wireDefaultQuery({ exportRows: [makeExportRow({ status: 'cancelled' })] })
    await expect(
      downloadExport({ actor: selfActor, exportId: EXPORT_ID }),
    ).rejects.toMatchObject({ status: 409, code: 'export-cancelled' })

    wireDefaultQuery({ exportRows: [makeExportRow({ status: 'expired' })] })
    await expect(
      downloadExport({ actor: selfActor, exportId: EXPORT_ID }),
    ).rejects.toMatchObject({ status: 410, code: 'export-expired' })
  })

  it('lazy-expires a completed row on download', async () => {
    const { calls } = wireDefaultQuery({
      exportRows: [
        makeExportRow({
          download_token_expires_at: new Date(
            TEST_NOW.getTime() - 24 * 60 * 60 * 1000,
          ),
        }),
      ],
    })
    await expect(
      downloadExport({
        actor: selfActor,
        exportId: EXPORT_ID,
        now: TEST_NOW,
      }),
    ).rejects.toMatchObject({ status: 410, code: 'export-expired' })
    expect(
      calls.some((call) => call.text.includes("SET status = 'expired'")),
    ).toBe(true)
  })

  it('rejects ?token= with 400 before touching the database', async () => {
    const { calls } = wireDefaultQuery({ exportRows: [makeExportRow()] })
    await expect(
      downloadExport({
        actor: selfActor,
        exportId: EXPORT_ID,
        queryToken: 'mock-dummy-token',
      }),
    ).rejects.toMatchObject({ status: 400, code: 'token-in-query' })
    await expect(
      downloadExport({
        actor: selfActor,
        exportId: EXPORT_ID,
        hasQueryToken: true,
      }),
    ).rejects.toMatchObject({ status: 400, code: 'token-in-query' })
    expect(calls).toHaveLength(0)
  })

  it('returns 400 for a non-UUID export id and 404 when missing', async () => {
    wireDefaultQuery({ exportRows: [] })
    await expect(
      downloadExport({ actor: selfActor, exportId: 'complete-1' }),
    ).rejects.toMatchObject({ status: 400, code: 'invalid-request' })
    await expect(
      downloadExport({ actor: selfActor, exportId: EXPORT_ID }),
    ).rejects.toMatchObject({ status: 404, code: 'not-found' })
  })

  it('returns 403 for a wrong X-Export-Token and 200 for the correct token', async () => {
    wireDefaultQuery({ exportRows: [makeExportRow()] })
    await expect(
      downloadExport({
        actor: selfActor,
        exportId: EXPORT_ID,
        headerToken: 'wrong-token',
      }),
    ).rejects.toMatchObject({ status: 403, code: 'invalid-export-token' })

    wireDefaultQuery({ exportRows: [makeExportRow()] })
    const download = await downloadExport({
      actor: selfActor,
      exportId: EXPORT_ID,
      headerToken: 'correct-token',
    })
    expect(download.exportId).toBe(EXPORT_ID)
    expect(download.content).toContain('"counts"')
    expect(download.contentType).toBe('application/json; charset=utf-8')
    expect(download.fileName).toBe(`patient-export-${EXPORT_ID}.json`)
  })

  it('allows an authorized caller without a token header', async () => {
    wireDefaultQuery({ exportRows: [makeExportRow()] })
    const download = await downloadExport({
      actor: selfActor,
      exportId: EXPORT_ID,
    })
    expect(download.content).toBeTruthy()

    wireDefaultQuery({
      exportRows: [
        makeExportRow({
          requested_by: ADMIN,
          download_token_hash: null,
        }),
      ],
      subjectRows: [{ id: SUBJECT, workspace_id: WORKSPACE }],
    })
    const adminDownload = await downloadExport({
      actor: adminActor,
      exportId: EXPORT_ID,
    })
    expect(adminDownload.exportId).toBe(EXPORT_ID)
  })

  it('denies unrelated callers and foreign-workspace admins', async () => {
    wireDefaultQuery({
      exportRows: [makeExportRow()],
      subjectRows: [{ id: SUBJECT, workspace_id: WORKSPACE }],
      linked: false,
    })
    await expect(
      downloadExport({ actor: unrelatedActor, exportId: EXPORT_ID }),
    ).rejects.toMatchObject({ status: 403, code: 'forbidden' })

    wireDefaultQuery({
      exportRows: [makeExportRow()],
      subjectRows: [{ id: SUBJECT, workspace_id: WORKSPACE }],
    })
    await expect(
      downloadExport({
        actor: { userId: ADMIN, workspaceId: OTHER_WORKSPACE, role: 'admin' },
        exportId: EXPORT_ID,
      }),
    ).rejects.toMatchObject({ status: 403, code: 'forbidden' })
  })
})

describe('cancelExport', () => {
  it('cancels completed, pending, and processing exports', async () => {
    for (const status of ['completed', 'pending', 'processing']) {
      const now = new Date('2026-01-05T13:00:00.000Z')
      const { calls } = wireDefaultQuery({
        exportRows: [makeExportRow({ status })],
      })
      const result = await cancelExport({
        actor: selfActor,
        exportId: EXPORT_ID,
        reason: 'user requested',
        now,
      })
      expect(result).toEqual({
        exportId: EXPORT_ID,
        status: 'cancelled',
        updatedAt: now.toISOString(),
        reason: 'user requested',
      })
      const update = calls.find((call) =>
        call.text.startsWith('UPDATE data_exports'),
      )
      expect(update?.text).toContain("SET status = 'cancelled'")
      expect(update?.values).toEqual([EXPORT_ID, now])
    }
  })

  it('is idempotent for an already cancelled export', async () => {
    const { calls } = wireDefaultQuery({
      exportRows: [
        makeExportRow({
          status: 'cancelled',
          updated_at: new Date('2026-01-05T13:00:00.000Z'),
        }),
      ],
    })
    const result = await cancelExport({
      actor: selfActor,
      exportId: EXPORT_ID,
    })
    expect(result.status).toBe('cancelled')
    expect(
      calls.some((call) => call.text.startsWith('UPDATE data_exports')),
    ).toBe(false)
  })

  it('rejects expired and failed exports with 410/409 and denies unauthorized callers', async () => {
    wireDefaultQuery({
      exportRows: [
        makeExportRow({
          download_token_expires_at: new Date(
            TEST_NOW.getTime() - 24 * 60 * 60 * 1000,
          ),
        }),
      ],
    })
    await expect(
      cancelExport({
        actor: selfActor,
        exportId: EXPORT_ID,
        now: TEST_NOW,
      }),
    ).rejects.toMatchObject({ status: 410, code: 'export-expired' })

    wireDefaultQuery({ exportRows: [makeExportRow({ status: 'failed' })] })
    await expect(
      cancelExport({ actor: selfActor, exportId: EXPORT_ID }),
    ).rejects.toMatchObject({ status: 409, code: 'export-not-cancellable' })

    wireDefaultQuery({
      exportRows: [makeExportRow()],
      subjectRows: [{ id: SUBJECT, workspace_id: WORKSPACE }],
      linked: false,
    })
    await expect(
      cancelExport({ actor: unrelatedActor, exportId: EXPORT_ID }),
    ).rejects.toMatchObject({ status: 403, code: 'forbidden' })
  })
})

describe('listExports', () => {
  it('lazy-expires, paginates newest-first, and never returns content or token hashes', async () => {
    const now = TEST_NOW
    const { calls } = wireDefaultQuery({
      exportRows: [makeExportRow(), makeExportRow({ id: 'other-export' })],
      total: 2,
    })

    const result = await listExports({
      actor: selfActor,
      limit: 999,
      offset: 20000,
      now,
    })

    expect(calls[0]?.text).toContain("SET status = 'expired'")
    expect(calls[0]?.values).toEqual([SUBJECT, now])

    const listCall = calls.find(
      (call) =>
        call.text.includes('FROM data_exports') &&
        call.text.includes('ORDER BY created_at DESC'),
    )
    expect(listCall?.text).toContain(
      'WHERE requested_by = $1 OR subject_user_id = $1',
    )
    expect(listCall?.values).toEqual([SUBJECT, 500, 10000])

    expect(result.total).toBe(2)
    expect(result.exports).toHaveLength(2)
    expect(result.exports[0]).toMatchObject({
      exportId: EXPORT_ID,
      subjectUserId: SUBJECT,
      status: 'completed',
    })
    const serialized = JSON.stringify(result)
    expect(serialized).not.toContain('download_token_hash')
    expect(serialized).not.toContain('content')
    expect(serialized).not.toContain('downloadToken')
  })

  it('uses default pagination bounds', async () => {
    const { calls } = wireDefaultQuery({ exportRows: [], total: 0 })
    const result = await listExports({ actor: selfActor })
    expect(result).toEqual({ exports: [], total: 0 })
    const listCall = calls.find((call) =>
      call.text.includes('ORDER BY created_at DESC'),
    )
    expect(listCall?.values).toEqual([SUBJECT, 100, 0])
  })
})

describe('service source hygiene', () => {
  it('has no Mongo or legacy dataPortabilityService imports', () => {
    const source = readFileSync(
      new URL('../patientExportService.ts', import.meta.url),
      'utf8',
    )
    expect(source).not.toMatch(/mongo/i)
    expect(source).not.toContain('dataPortabilityService')
  })

  it('exports a typed error helper', () => {
    const error = new PatientExportError(413, 'export-too-large')
    expect(isPatientExportError(error)).toBe(true)
    expect(isPatientExportError(new Error('x'))).toBe(false)
  })
})
