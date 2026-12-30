/* @vitest-environment node */
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  resolveInternalUserId: vi.fn(),
  query: vi.fn(),
  writeAuditEvent: vi.fn(),
}))

vi.mock('@/lib/auth/session', () => ({
  getSession: mocks.getSession,
}))
vi.mock('@/lib/auth/internal-identity', () => ({
  resolveInternalUserId: mocks.resolveInternalUserId,
}))
vi.mock('@/lib/db', () => ({
  query: mocks.query,
  isDatabaseUnavailableError: (error: unknown) =>
    (error as { code?: string } | null)?.code === 'DB_UNAVAILABLE',
}))
vi.mock('@/lib/audit/postgres', () => ({
  writeAuditEvent: mocks.writeAuditEvent,
}))

import { GET as listRecordings } from '../recordings/index'
import { POST as uploadRecording } from '../uploads'

const USER_ID = '6cf52d73-8188-487f-a1c6-4ebc014328c0'
const WORKSPACE_ID = '00000000-0000-0000-0000-000000000001'
const OTHER_WORKSPACE_ID = '00000000-0000-0000-0000-000000000002'
const SESSION_ID = '00000000-0000-4000-8000-000000000001'
const RECORDING_ID = '11111111-1111-4111-8111-111111111111'
const AUDIO_BYTES = Buffer.from('synthetic-audio-bytes-0123456789')
const AUDIO_SHA256 = createHash('sha256').update(AUDIO_BYTES).digest('hex')

const sessionFor = (role = 'therapist') => ({
  user: { id: `auth0|fixture-${role}`, role, roles: [role] },
  workspaceId: WORKSPACE_ID,
  expires: new Date(Date.now() + 60_000).toISOString(),
})

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'multimodal-upload-'))
  tempDirs.push(dir)
  return dir
}

function configureLocalStorage(dir: string | null): void {
  vi.stubEnv('AUDIO_LOCAL_DIR', dir ?? '')
  vi.stubEnv('AUDIO_S3_BUCKET', '')
  vi.stubEnv('AUDIO_GCS_BUCKET', '')
  vi.stubEnv('AUDIO_AZURE_CONTAINER', '')
  vi.stubEnv('AUDIO_AZURE_CONNECTION_STRING', '')
  vi.stubEnv('AZURE_STORAGE_CONNECTION_STRING', '')
}

function buildForm(
  options: { file?: boolean; sessionId?: string; type?: string } = {},
): FormData {
  const form = new FormData()
  if (options.file !== false) {
    form.append(
      'file',
      new File([new Uint8Array(AUDIO_BYTES)], 'clip.webm', {
        type: options.type ?? 'audio/webm',
      }),
    )
  }
  if (options.sessionId) form.append('sessionId', options.sessionId)
  return form
}

function invokeUpload(form: FormData): Promise<Response> {
  const request = new Request('http://localhost/api/pixel/multimodal/uploads', {
    method: 'POST',
    body: form,
  })
  return (
    uploadRecording as unknown as (context: {
      request: Request
      params: Record<string, string | undefined>
    }) => Promise<Response>
  )({ request, params: {} })
}

function invokeList(query = ''): Promise<Response> {
  const request = new Request(
    `http://localhost/api/pixel/multimodal/recordings${query}`,
  )
  return (
    listRecordings as unknown as (context: {
      request: Request
      params: Record<string, string | undefined>
    }) => Promise<Response>
  )({ request, params: {} })
}

interface MockOptions {
  workspaceId?: string | null
  sessionExists?: boolean
  failWorkspace?: unknown
  failInsert?: unknown
  failList?: unknown
  recordings?: Array<Record<string, unknown>>
}

function recordingRow(
  overrides: Partial<Record<string, unknown>> = {},
): Record<string, unknown> {
  return {
    id: RECORDING_ID,
    workspace_id: WORKSPACE_ID,
    uploaded_by: USER_ID,
    session_id: SESSION_ID,
    user_id: USER_ID,
    duration_seconds: null,
    sample_rate: null,
    channel_count: 1,
    codec: 'webm',
    mime_type: 'audio/webm',
    size_bytes: AUDIO_BYTES.length,
    storage_path: `audio/${WORKSPACE_ID}/${RECORDING_ID}.webm`,
    status: 'uploaded',
    sha256: AUDIO_SHA256,
    error_code: null,
    created_at: new Date('2026-12-30T12:00:00.000Z'),
    ...overrides,
  }
}

function mockDatabase(options: MockOptions = {}): void {
  const workspaceId =
    options.workspaceId === undefined ? WORKSPACE_ID : options.workspaceId
  mocks.query.mockImplementation(
    async (sql: string, params: unknown[] = []) => {
      if (sql.includes('SELECT workspace_id FROM users')) {
        if (options.failWorkspace) throw options.failWorkspace
        return { rows: [{ workspace_id: workspaceId }], rowCount: 1 }
      }
      if (sql.includes('SELECT id FROM sessions')) {
        return {
          rows: options.sessionExists === false ? [] : [{ id: params[0] }],
          rowCount: options.sessionExists === false ? 0 : 1,
        }
      }
      if (sql.includes('INSERT INTO audio_recordings')) {
        if (options.failInsert) throw options.failInsert
        const row = recordingRow({
          id: params[0],
          workspace_id: params[1],
          uploaded_by: params[2],
          user_id: params[3],
          session_id: params[4],
          status: params[5],
          sha256: params[6],
          mime_type: params[7],
          size_bytes: params[8],
          storage_path: params[9],
          codec: params[10],
        })
        return { rows: [row], rowCount: 1 }
      }
      if (sql.includes('FROM audio_recordings')) {
        if (options.failList) throw options.failList
        return {
          rows: options.recordings ?? [],
          rowCount: (options.recordings ?? []).length,
        }
      }
      throw new Error(`Unexpected query: ${sql}`)
    },
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.getSession.mockResolvedValue(sessionFor())
  mocks.resolveInternalUserId.mockResolvedValue(USER_ID)
  mocks.writeAuditEvent.mockResolvedValue(undefined)
})

afterEach(() => {
  vi.unstubAllEnvs()
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('POST /api/pixel/multimodal/uploads', () => {
  it('rejects unauthenticated callers with 401', async () => {
    mocks.getSession.mockResolvedValue(null)
    const response = await invokeUpload(buildForm())
    expect(response.status).toBe(401)
  })

  it('returns 503 AUDIO_STORAGE_NOT_CONFIGURED when storage is unset', async () => {
    configureLocalStorage(null)
    const response = await invokeUpload(buildForm({ sessionId: SESSION_ID }))
    expect(response.status).toBe(503)
    expect(response.headers.get('Retry-After')).toBeTruthy()
    await expect(response.json()).resolves.toMatchObject({
      code: 'AUDIO_STORAGE_NOT_CONFIGURED',
    })
    expect(mocks.query).not.toHaveBeenCalled()
  })

  it('rejects a missing file or non-audio mime type with 400', async () => {
    configureLocalStorage(makeTempDir())
    const missing = await invokeUpload(buildForm({ file: false }))
    expect(missing.status).toBe(400)
    const wrongType = await invokeUpload(buildForm({ type: 'text/plain' }))
    expect(wrongType.status).toBe(400)
    await expect(wrongType.json()).resolves.toMatchObject({
      code: 'INVALID_AUDIO_TYPE',
    })
  })

  it('rejects a malformed sessionId with 400 and a foreign session with 404', async () => {
    configureLocalStorage(makeTempDir())
    const invalid = await invokeUpload(buildForm({ sessionId: 'not-a-uuid' }))
    expect(invalid.status).toBe(400)

    mockDatabase({ sessionExists: false })
    const foreign = await invokeUpload(buildForm({ sessionId: SESSION_ID }))
    expect(foreign.status).toBe(404)
    await expect(foreign.json()).resolves.toMatchObject({
      code: 'SESSION_NOT_FOUND',
    })
  })

  it('persists the recording with workspace/status/sha256, writes the object, and audits', async () => {
    const dir = makeTempDir()
    configureLocalStorage(dir)
    mockDatabase({ sessionExists: true })

    const response = await invokeUpload(buildForm({ sessionId: SESSION_ID }))
    expect(response.status).toBe(201)
    const body = (await response.json()) as {
      recordingId: string
      status: string
      recording: Record<string, unknown>
    }
    expect(body.status).toBe('uploaded')
    expect(body.recordingId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    )
    expect(body.recording).toMatchObject({
      id: body.recordingId,
      workspaceId: WORKSPACE_ID,
      sessionId: SESSION_ID,
      uploadedBy: USER_ID,
      status: 'uploaded',
      sha256: AUDIO_SHA256,
      mimeType: 'audio/webm',
      sizeBytes: AUDIO_BYTES.length,
    })

    const insertCall = (
      mocks.query.mock.calls as unknown as Array<[string, unknown[]]>
    ).find(([sql]) => sql.includes('INSERT INTO audio_recordings'))
    expect(insertCall).toBeTruthy()
    const params = insertCall?.[1] ?? []
    expect(params[1]).toBe(WORKSPACE_ID)
    expect(params[4]).toBe(SESSION_ID)
    expect(params[5]).toBe('uploaded')
    expect(params[6]).toBe(AUDIO_SHA256)

    const storagePath = String(params[9])
    expect(storagePath.startsWith(`audio/${WORKSPACE_ID}/`)).toBe(true)
    const storedFile = path.join(dir, storagePath)
    expect(existsSync(storedFile)).toBe(true)
    expect(readFileSync(storedFile).equals(AUDIO_BYTES)).toBe(true)

    expect(mocks.writeAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'MULTIMODAL_RECORDING_UPLOADED',
        userId: USER_ID,
        workspaceId: WORKSPACE_ID,
        metadata: {
          recordingId: body.recordingId,
          sessionId: SESSION_ID,
          sizeBytes: AUDIO_BYTES.length,
        },
      }),
    )
  })

  it('rejects an audio file over the 25MB cap with 413 before touching storage', async () => {
    configureLocalStorage(makeTempDir())
    const form = new FormData()
    form.append(
      'file',
      new File([new ArrayBuffer(25 * 1024 * 1024 + 1)], 'big.webm', {
        type: 'audio/webm',
      }),
    )
    const response = await invokeUpload(form)
    expect(response.status).toBe(413)
    await expect(response.json()).resolves.toMatchObject({
      code: 'AUDIO_TOO_LARGE',
    })
    expect(mocks.query).not.toHaveBeenCalled()
  })

  it('returns 503 AUDIO_STORAGE_UNAVAILABLE when the storage write fails', async () => {
    const dir = makeTempDir()
    const notADirectory = path.join(dir, 'not-a-dir')
    writeFileSync(notADirectory, 'occupied')
    configureLocalStorage(notADirectory)
    mockDatabase()

    const response = await invokeUpload(buildForm())
    expect(response.status).toBe(503)
    expect(response.headers.get('Retry-After')).toBeTruthy()
    await expect(response.json()).resolves.toMatchObject({
      code: 'AUDIO_STORAGE_UNAVAILABLE',
    })
    const insertCalls = (
      mocks.query.mock.calls as unknown as Array<[string, unknown[]]>
    ).filter(([sql]) => sql.includes('INSERT INTO audio_recordings'))
    expect(insertCalls).toEqual([])
  })

  it('removes the stored object and returns 503 on a database outage', async () => {
    const dir = makeTempDir()
    configureLocalStorage(dir)
    mockDatabase({
      failInsert: Object.assign(new Error('down'), { code: 'DB_UNAVAILABLE' }),
    })

    const response = await invokeUpload(buildForm())
    expect(response.status).toBe(503)
    expect(response.headers.get('Retry-After')).toBeTruthy()
    await expect(response.json()).resolves.toMatchObject({
      code: 'MULTIMODAL_STORAGE_UNAVAILABLE',
    })
    const workspaceDir = path.join(dir, 'audio', WORKSPACE_ID)
    const remaining = existsSync(workspaceDir) ? readdirSync(workspaceDir) : []
    expect(remaining).toEqual([])
  })
})

describe('GET /api/pixel/multimodal/recordings', () => {
  it('rejects unauthenticated callers with 401', async () => {
    mocks.getSession.mockResolvedValue(null)
    const response = await invokeList()
    expect(response.status).toBe(401)
  })

  it('returns workspace-scoped recordings and passes the optional session filter', async () => {
    mockDatabase({ recordings: [recordingRow()] })
    const response = await invokeList(`?sessionId=${SESSION_ID}`)
    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      recordings: Array<Record<string, unknown>>
    }
    expect(body.recordings).toHaveLength(1)
    expect(body.recordings[0]).toMatchObject({
      id: RECORDING_ID,
      workspaceId: WORKSPACE_ID,
      sessionId: SESSION_ID,
      status: 'uploaded',
      sha256: AUDIO_SHA256,
    })
    const call = (
      mocks.query.mock.calls as unknown as Array<[string, unknown[]]>
    ).find(([sql]) => sql.includes('FROM audio_recordings'))
    expect(call?.[1]).toEqual([WORKSPACE_ID, SESSION_ID])
  })

  it('returns an empty list for a workspace with no recordings', async () => {
    mockDatabase({ recordings: [] })
    const response = await invokeList()
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ recordings: [] })
  })

  it('scopes a second workspace to its own rows and rejects invalid sessionId', async () => {
    mockDatabase({
      workspaceId: OTHER_WORKSPACE_ID,
      recordings: [
        recordingRow({ id: RECORDING_ID, workspace_id: OTHER_WORKSPACE_ID }),
      ],
    })
    const response = await invokeList()
    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      recordings: Array<Record<string, unknown>>
    }
    expect(body.recordings).toHaveLength(1)
    expect(body.recordings[0]?.['workspaceId']).toBe(OTHER_WORKSPACE_ID)
    const call = (
      mocks.query.mock.calls as unknown as Array<[string, unknown[]]>
    ).find(([sql]) => sql.includes('FROM audio_recordings'))
    expect(call?.[1]).toEqual([OTHER_WORKSPACE_ID, null])

    const invalid = await invokeList('?sessionId=not-a-uuid')
    expect(invalid.status).toBe(400)
  })

  it('returns 503 on a database outage', async () => {
    mockDatabase({
      failList: Object.assign(new Error('down'), { code: 'DB_UNAVAILABLE' }),
    })
    const response = await invokeList()
    expect(response.status).toBe(503)
    expect(response.headers.get('Retry-After')).toBeTruthy()
  })
})
