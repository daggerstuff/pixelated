/* @vitest-environment node */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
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

import { POST as fuseRecording } from '../recordings/[id]/fuse'
import { POST as transcribeRecording } from '../recordings/[id]/transcribe'

const USER_ID = '6cf52d73-8188-487f-a1c6-4ebc014328c0'
const WORKSPACE_ID = '00000000-0000-0000-0000-000000000001'
const SESSION_ID = '00000000-0000-4000-8000-000000000001'
const RECORDING_ID = '11111111-1111-4111-8111-111111111111'
const TRANSCRIPTION_ID = '22222222-2222-4222-8222-222222222222'
const FUSION_ID = '33333333-3333-4333-8333-333333333333'
const AUDIO_BYTES = Buffer.from('synthetic-audio-bytes-0123456789')
const STORAGE_PATH = `audio/${WORKSPACE_ID}/${RECORDING_ID}.webm`
const TRANSCRIPT_TEXT = `Synthetic validation transcript ${'a'.repeat(64)}`
const STT_ENDPOINT = 'http://127.0.0.1:18737/v1/transcribe'
const TEXT_EMOTION_ENDPOINT = 'http://127.0.0.1:18737/text-emotion'

const sessionFor = (role = 'therapist') => ({
  user: { id: `auth0|fixture-${role}`, role, roles: [role] },
  workspaceId: WORKSPACE_ID,
  expires: new Date(Date.now() + 60_000).toISOString(),
})

const tempDirs: string[] = []

function makeStorageDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'multimodal-transcribe-'))
  tempDirs.push(dir)
  const filePath = path.join(dir, STORAGE_PATH)
  mkdirSync(path.dirname(filePath), { recursive: true })
  writeFileSync(filePath, AUDIO_BYTES)
  return dir
}

function configureEnv(
  options: { storage?: string | null; stt?: string; textEmotion?: string } = {},
): void {
  vi.stubEnv('AUDIO_LOCAL_DIR', options.storage ?? '')
  vi.stubEnv('AUDIO_S3_BUCKET', '')
  vi.stubEnv('AUDIO_GCS_BUCKET', '')
  vi.stubEnv('AUDIO_AZURE_CONTAINER', '')
  vi.stubEnv('AUDIO_AZURE_CONNECTION_STRING', '')
  vi.stubEnv('AZURE_STORAGE_CONNECTION_STRING', '')
  vi.stubEnv('STT_ENDPOINT', options.stt ?? '')
  vi.stubEnv('STT_MODEL', 'whisper-test')
  vi.stubEnv('STT_API_KEY', '')
  vi.stubEnv('TEXT_EMOTION_ENDPOINT', options.textEmotion ?? '')
  vi.stubEnv('TEXT_EMOTION_API_KEY', '')
}

function recordingRow(): Record<string, unknown> {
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
    storage_path: STORAGE_PATH,
    status: 'uploaded',
    sha256: 'b'.repeat(64),
    error_code: null,
    created_at: new Date('2026-12-30T12:00:00.000Z'),
  }
}

function transcriptionRow(
  overrides: Partial<Record<string, unknown>> = {},
): Record<string, unknown> {
  return {
    id: TRANSCRIPTION_ID,
    audio_recording_id: RECORDING_ID,
    full_text: TRANSCRIPT_TEXT,
    language: 'en',
    overall_confidence: 0.9,
    processing_time_ms: 12.5,
    provider: 'openai-compatible',
    model_name: 'whisper-test',
    status: 'completed',
    request_id: 'req-1',
    error_code: null,
    error_message: null,
    created_at: new Date('2026-12-30T12:00:01.000Z'),
    ...overrides,
  }
}

interface MockOptions {
  workspaceId?: string | null
  recording?: Record<string, unknown> | null
  transcription?: Record<string, unknown> | null
  audioEmotion?: Record<string, unknown> | null
  failWorkspace?: unknown
  failRecording?: unknown
  failTranscriptionInsert?: unknown
  failFusionInsert?: unknown
}

function mockDatabase(options: MockOptions = {}): void {
  const workspaceId =
    options.workspaceId === undefined ? WORKSPACE_ID : options.workspaceId
  const recording =
    options.recording === undefined ? recordingRow() : options.recording
  const transcription =
    options.transcription === undefined
      ? transcriptionRow()
      : options.transcription
  mocks.query.mockImplementation(
    async (sql: string, params: unknown[] = []) => {
      if (sql.includes('SELECT workspace_id FROM users')) {
        if (options.failWorkspace) throw options.failWorkspace
        return { rows: [{ workspace_id: workspaceId }], rowCount: 1 }
      }
      if (sql.includes('INSERT INTO audio_recordings')) {
        throw new Error('unexpected audio insert')
      }
      if (sql.includes('INSERT INTO transcriptions')) {
        if (options.failTranscriptionInsert) {
          throw options.failTranscriptionInsert
        }
        const row = transcriptionRow({
          audio_recording_id: params[0],
          full_text: params[1],
          language: params[2],
          overall_confidence: params[3],
          processing_time_ms: params[4],
          provider: params[5],
          model_name: params[6],
          status: params[7],
          request_id: params[8],
          error_code: params[9],
          error_message: params[10],
        })
        return { rows: [row], rowCount: 1 }
      }
      if (sql.includes('INSERT INTO multimodal_fusion_results')) {
        if (options.failFusionInsert) throw options.failFusionInsert
        const row = {
          id: FUSION_ID,
          workspace_id: params[0],
          session_id: params[1],
          audio_recording_id: params[2],
          text_emotion: params[3],
          audio_emotion: params[4],
          fused_emotion: params[5],
          conflict_score: params[6],
          text_contribution: params[7],
          audio_contribution: params[8],
          created_at: new Date('2026-12-30T12:00:02.000Z'),
        }
        return { rows: [row], rowCount: 1 }
      }
      if (sql.includes('UPDATE audio_recordings')) {
        return { rows: [], rowCount: 1 }
      }
      if (sql.includes('FROM audio_recordings')) {
        if (options.failRecording) throw options.failRecording
        return {
          rows: recording ? [recording] : [],
          rowCount: recording ? 1 : 0,
        }
      }
      if (sql.includes('FROM transcriptions')) {
        return {
          rows: transcription ? [transcription] : [],
          rowCount: transcription ? 1 : 0,
        }
      }
      if (sql.includes('FROM audio_emotions')) {
        const audioEmotion = options.audioEmotion ?? null
        return {
          rows: audioEmotion ? [audioEmotion] : [],
          rowCount: audioEmotion ? 1 : 0,
        }
      }
      throw new Error(`Unexpected query: ${sql}`)
    },
  )
}

function invokeTranscribe(id = RECORDING_ID): Promise<Response> {
  const request = new Request(
    `http://localhost/api/pixel/multimodal/recordings/${id}/transcribe`,
    { method: 'POST' },
  )
  return (
    transcribeRecording as unknown as (context: {
      request: Request
      params: Record<string, string | undefined>
    }) => Promise<Response>
  )({ request, params: { id } })
}

function invokeFuse(id = RECORDING_ID): Promise<Response> {
  const request = new Request(
    `http://localhost/api/pixel/multimodal/recordings/${id}/fuse`,
    { method: 'POST' },
  )
  return (
    fuseRecording as unknown as (context: {
      request: Request
      params: Record<string, string | undefined>
    }) => Promise<Response>
  )({ request, params: { id } })
}

function queryCalls(): Array<[string, unknown[]]> {
  return mocks.query.mock.calls as unknown as Array<[string, unknown[]]>
}

function findQueryCall(fragment: string): [string, unknown[]] | undefined {
  return queryCalls().find(([sql]) => sql.includes(fragment))
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.getSession.mockResolvedValue(sessionFor())
  mocks.resolveInternalUserId.mockResolvedValue(USER_ID)
  mocks.writeAuditEvent.mockResolvedValue(undefined)
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('POST /api/pixel/multimodal/recordings/[id]/transcribe', () => {
  it('rejects unauthenticated callers with 401', async () => {
    mocks.getSession.mockResolvedValue(null)
    const response = await invokeTranscribe()
    expect(response.status).toBe(401)
  })

  it('rejects a non-UUID recording id with 400 and a foreign recording with 404', async () => {
    configureEnv({ storage: makeStorageDir(), stt: STT_ENDPOINT })
    const invalid = await invokeTranscribe('not-a-uuid')
    expect(invalid.status).toBe(400)

    mockDatabase({ recording: null })
    const foreign = await invokeTranscribe()
    expect(foreign.status).toBe(404)
    await expect(foreign.json()).resolves.toMatchObject({
      code: 'RECORDING_NOT_FOUND',
    })
  })

  it('returns 503 STT_NOT_CONFIGURED when STT_ENDPOINT is unset', async () => {
    configureEnv({ storage: makeStorageDir(), stt: '' })
    mockDatabase()
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const response = await invokeTranscribe()
    expect(response.status).toBe(503)
    expect(response.headers.get('Retry-After')).toBeTruthy()
    await expect(response.json()).resolves.toMatchObject({
      code: 'STT_NOT_CONFIGURED',
    })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(findQueryCall('INSERT INTO transcriptions')).toBeUndefined()
  })

  it('calls STT_ENDPOINT with multipart file+model and persists the real transcription', async () => {
    configureEnv({ storage: makeStorageDir(), stt: STT_ENDPOINT })
    mockDatabase()
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      expect(init?.method).toBe('POST')
      const body = init?.body
      expect(body).toBeInstanceOf(FormData)
      const form = body as FormData
      const file = form.get('file')
      expect(file).toBeInstanceOf(File)
      expect(
        Buffer.from(await (file as File).arrayBuffer()).equals(AUDIO_BYTES),
      ).toBe(true)
      expect(form.get('model')).toBe('whisper-test')
      return new Response(
        JSON.stringify({
          text: TRANSCRIPT_TEXT,
          language: 'en',
          confidence: 0.9,
        }),
        {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'x-request-id': 'req-1',
          },
        },
      )
    })
    vi.stubGlobal('fetch', fetchMock)

    const response = await invokeTranscribe()
    expect(response.status).toBe(200)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0]?.[0]).toBe(STT_ENDPOINT)

    const body = (await response.json()) as {
      recordingId: string
      transcriptionId: string
      status: string
      transcription: Record<string, unknown>
    }
    expect(body.recordingId).toBe(RECORDING_ID)
    expect(body.status).toBe('completed')
    expect(body.transcription).toMatchObject({
      id: TRANSCRIPTION_ID,
      recordingId: RECORDING_ID,
      fullText: TRANSCRIPT_TEXT,
      language: 'en',
      overallConfidence: 0.9,
      provider: 'openai-compatible',
      modelName: 'whisper-test',
      status: 'completed',
      requestId: 'req-1',
      errorCode: null,
    })

    const insert = findQueryCall('INSERT INTO transcriptions')
    expect(insert?.[1]).toEqual([
      RECORDING_ID,
      TRANSCRIPT_TEXT,
      'en',
      0.9,
      expect.any(Number),
      'openai-compatible',
      'whisper-test',
      'completed',
      'req-1',
      null,
      null,
    ])
    const updates = queryCalls().filter(([sql]) =>
      sql.includes('UPDATE audio_recordings'),
    )
    expect(updates.map(([, params]) => params[2])).toEqual([
      'processing',
      'completed',
    ])
    expect(mocks.writeAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'MULTIMODAL_TRANSCRIPTION_COMPLETED',
        resourceId: TRANSCRIPTION_ID,
        metadata: {
          recordingId: RECORDING_ID,
          transcriptionId: TRANSCRIPTION_ID,
          language: 'en',
          confidence: 0.9,
        },
      }),
    )
  })

  it('maps STT upstream failure to 503 and records a failed transcription with no text', async () => {
    configureEnv({ storage: makeStorageDir(), stt: STT_ENDPOINT })
    mockDatabase()
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('connection refused')
      }),
    )

    const response = await invokeTranscribe()
    expect(response.status).toBe(503)
    expect(response.headers.get('Retry-After')).toBeTruthy()
    await expect(response.json()).resolves.toMatchObject({
      code: 'STT_UNAVAILABLE',
    })
    const insert = findQueryCall('INSERT INTO transcriptions')
    expect(insert?.[1]?.[1]).toBeNull()
    expect(insert?.[1]?.[7]).toBe('failed')
    expect(insert?.[1]?.[9]).toBe('STT_UNAVAILABLE')
  })

  it('maps an invalid STT body to 502 with no fabricated transcript', async () => {
    configureEnv({ storage: makeStorageDir(), stt: STT_ENDPOINT })
    mockDatabase()
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ text: '' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      ),
    )

    const response = await invokeTranscribe()
    expect(response.status).toBe(502)
    await expect(response.json()).resolves.toMatchObject({
      code: 'STT_RESPONSE_INVALID',
    })
    const insert = findQueryCall('INSERT INTO transcriptions')
    expect(insert?.[1]?.[1]).toBeNull()
    expect(insert?.[1]?.[9]).toBe('STT_RESPONSE_INVALID')
  })
})

describe('POST /api/pixel/multimodal/recordings/[id]/fuse', () => {
  it('rejects unauthenticated callers with 401 and foreign recordings with 404', async () => {
    mocks.getSession.mockResolvedValue(null)
    const unauth = await invokeFuse()
    expect(unauth.status).toBe(401)

    mocks.getSession.mockResolvedValue(sessionFor())
    configureEnv({
      storage: makeStorageDir(),
      textEmotion: TEXT_EMOTION_ENDPOINT,
    })
    mockDatabase({ recording: null })
    const foreign = await invokeFuse()
    expect(foreign.status).toBe(404)
  })

  it('returns 409 before transcription even when the text-emotion endpoint is unset', async () => {
    configureEnv({ storage: makeStorageDir(), textEmotion: '' })
    mockDatabase({ transcription: null })
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const response = await invokeFuse()
    expect(response.status).toBe(409)
    await expect(response.json()).resolves.toMatchObject({
      code: 'TRANSCRIPTION_REQUIRED',
    })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(
      findQueryCall('INSERT INTO multimodal_fusion_results'),
    ).toBeUndefined()
  })

  it('returns 503 TEXT_EMOTION_NOT_CONFIGURED when the transcription exists and the endpoint is unset', async () => {
    configureEnv({ storage: makeStorageDir(), textEmotion: '' })
    mockDatabase()
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const response = await invokeFuse()
    expect(response.status).toBe(503)
    expect(response.headers.get('Retry-After')).toBeTruthy()
    await expect(response.json()).resolves.toMatchObject({
      code: 'TEXT_EMOTION_NOT_CONFIGURED',
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('calls the text-emotion endpoint with the transcript and persists the fusion result', async () => {
    configureEnv({
      storage: makeStorageDir(),
      textEmotion: TEXT_EMOTION_ENDPOINT,
    })
    mockDatabase()
    const emotion = {
      primaryEmotion: 'sadness',
      valence: -0.4,
      arousal: 0.6,
      dominance: 0.2,
      confidence: 0.8,
    }
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe(TEXT_EMOTION_ENDPOINT)
      expect(init?.method).toBe('POST')
      expect(
        JSON.parse(typeof init?.body === 'string' ? init.body : ''),
      ).toEqual({ text: TRANSCRIPT_TEXT })
      return new Response(JSON.stringify(emotion), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })
    vi.stubGlobal('fetch', fetchMock)

    const response = await invokeFuse()
    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      fusionId: string
      recordingId: string
      fusion: Record<string, unknown>
    }
    expect(body.fusionId).toBe(FUSION_ID)
    expect(body.recordingId).toBe(RECORDING_ID)
    expect(body.fusion).toMatchObject({
      id: FUSION_ID,
      workspaceId: WORKSPACE_ID,
      sessionId: SESSION_ID,
      recordingId: RECORDING_ID,
      textEmotion: emotion,
      audioEmotion: null,
      fusedEmotion: emotion,
    })

    const insert = findQueryCall('INSERT INTO multimodal_fusion_results')
    expect(insert?.[1]?.[0]).toBe(WORKSPACE_ID)
    expect(insert?.[1]?.[1]).toBe(SESSION_ID)
    expect(insert?.[1]?.[2]).toBe(RECORDING_ID)
    expect(JSON.parse(String(insert?.[1]?.[3]))).toEqual(emotion)
    expect(insert?.[1]?.[4]).toBeNull()
    expect(JSON.parse(String(insert?.[1]?.[5]))).toEqual(emotion)
    expect(mocks.writeAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'MULTIMODAL_FUSION_COMPLETED',
        resourceId: FUSION_ID,
        metadata: {
          recordingId: RECORDING_ID,
          fusionId: FUSION_ID,
          sessionId: SESSION_ID,
        },
      }),
    )
  })

  it('maps text-emotion upstream failure to 503 and invalid output to 502 with no fusion row', async () => {
    configureEnv({
      storage: makeStorageDir(),
      textEmotion: TEXT_EMOTION_ENDPOINT,
    })
    mockDatabase()
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('connection refused')
      }),
    )
    const unavailable = await invokeFuse()
    expect(unavailable.status).toBe(503)
    expect(unavailable.headers.get('Retry-After')).toBeTruthy()
    await expect(unavailable.json()).resolves.toMatchObject({
      code: 'TEXT_EMOTION_UNAVAILABLE',
    })

    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({}), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      ),
    )
    const invalid = await invokeFuse()
    expect(invalid.status).toBe(502)
    await expect(invalid.json()).resolves.toMatchObject({
      code: 'TEXT_EMOTION_INVALID',
    })
    expect(
      findQueryCall('INSERT INTO multimodal_fusion_results'),
    ).toBeUndefined()
  })
})
