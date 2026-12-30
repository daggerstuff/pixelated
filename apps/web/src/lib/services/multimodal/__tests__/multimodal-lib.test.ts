/* @vitest-environment node */
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  createAudioStorageAdapter,
  isAudioStorageConfigured,
  resolveAudioStorageConfig,
} from '../audio-storage'
import {
  buildAudioStorageKey,
  isUuid,
  resolveAudioCodec,
  resolveAudioFileExtension,
  sha256Hex,
} from '../multimodal-http'
import {
  isSttConfigured,
  resolveSttConfig,
  SttNotConfiguredError,
  SttResponseInvalidError,
  SttUpstreamError,
  transcribeAudio,
} from '../stt-client'
import {
  analyzeTextEmotion,
  isTextEmotionConfigured,
  resolveTextEmotionConfig,
  TextEmotionNotConfiguredError,
  TextEmotionResponseInvalidError,
  TextEmotionUpstreamError,
} from '../text-emotion-client'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'multimodal-lib-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('audio storage configuration', () => {
  it('is unconfigured when no audio storage env is set', () => {
    expect(resolveAudioStorageConfig({})).toBeNull()
    expect(isAudioStorageConfigured({})).toBe(false)
    expect(isAudioStorageConfigured({ AUDIO_AZURE_CONTAINER: 'audio' })).toBe(
      false,
    )
  })

  it('resolves providers in local, s3, gcs, azure order', () => {
    const local = resolveAudioStorageConfig({
      AUDIO_LOCAL_DIR: '/tmp/audio',
      AUDIO_S3_BUCKET: 'bucket',
      AUDIO_GCS_BUCKET: 'gcs-bucket',
      AUDIO_AZURE_CONTAINER: 'container',
      AUDIO_AZURE_CONNECTION_STRING: 'UseDevelopmentStorage=true',
    })
    expect(local).toEqual({ provider: 'local', directory: '/tmp/audio' })

    const s3 = resolveAudioStorageConfig({ AUDIO_S3_BUCKET: 'bucket' })
    expect(s3).toEqual({
      provider: 's3',
      bucket: 'bucket',
      region: 'us-east-1',
      prefix: '',
    })
    const s3Region = resolveAudioStorageConfig({
      AUDIO_S3_BUCKET: 'bucket',
      AWS_REGION: 'us-west-2',
      AUDIO_S3_PREFIX: 'audio/',
    })
    expect(s3Region).toMatchObject({ region: 'us-west-2', prefix: 'audio/' })

    const gcs = resolveAudioStorageConfig({ AUDIO_GCS_BUCKET: 'gcs-bucket' })
    expect(gcs).toEqual({ provider: 'gcs', bucket: 'gcs-bucket', prefix: '' })
    const gcsProject = resolveAudioStorageConfig({
      AUDIO_GCS_BUCKET: 'gcs-bucket',
      AUDIO_GCS_PROJECT_ID: 'project-1',
      AUDIO_GCS_PREFIX: 'p/',
    })
    expect(gcsProject).toMatchObject({ projectId: 'project-1', prefix: 'p/' })

    const azure = resolveAudioStorageConfig({
      AUDIO_AZURE_CONTAINER: 'container',
      AZURE_STORAGE_CONNECTION_STRING: 'UseDevelopmentStorage=true',
      AUDIO_AZURE_PREFIX: 'audio/',
    })
    expect(azure).toEqual({
      provider: 'azure',
      container: 'container',
      connectionString: 'UseDevelopmentStorage=true',
      prefix: 'audio/',
    })
  })
})

describe('local audio storage adapter', () => {
  it('puts, gets, and deletes objects with private file permissions', async () => {
    const dir = makeTempDir()
    const adapter = await createAudioStorageAdapter({ AUDIO_LOCAL_DIR: dir })
    expect(adapter?.provider).toBe('local')
    if (!adapter) throw new Error('adapter missing')

    const key = 'audio/ws/rec.webm'
    const bytes = Buffer.from('audio-bytes')
    await adapter.put(key, bytes, 'audio/webm')
    const fullPath = path.join(dir, key)
    expect(statSync(fullPath).mode & 0o777).toBe(0o600)
    expect(await adapter.get(key)).toEqual(bytes)

    await adapter.delete(key)
    await expect(adapter.get(key)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(adapter.delete(key)).resolves.toBeUndefined()
  })

  it('rejects traversal and absolute keys', async () => {
    const dir = makeTempDir()
    const adapter = await createAudioStorageAdapter({ AUDIO_LOCAL_DIR: dir })
    if (!adapter) throw new Error('adapter missing')

    for (const key of ['../escape', '/etc/passwd', 'a/../../b', 'a\\b', '']) {
      await expect(
        adapter.put(key, Buffer.from('x'), 'audio/webm'),
      ).rejects.toThrow(/Invalid audio storage key/)
    }
  })
})

describe('STT client', () => {
  it('resolves defaults and reports unconfigured when the endpoint is unset', () => {
    expect(resolveSttConfig({})).toBeNull()
    expect(isSttConfigured({})).toBe(false)
    expect(
      resolveSttConfig({
        STT_ENDPOINT: 'http://127.0.0.1:18737/v1/transcribe',
      }),
    ).toEqual({
      endpoint: 'http://127.0.0.1:18737/v1/transcribe',
      apiKey: '',
      provider: 'openai-compatible',
      model: 'whisper-1',
      timeoutMs: 30_000,
    })
    expect(
      resolveSttConfig({
        STT_ENDPOINT: 'http://127.0.0.1:18737/v1/transcribe',
        STT_API_KEY: 'test-key',
        STT_PROVIDER: 'fixture-stt',
        STT_MODEL: 'whisper-test',
        STT_TIMEOUT_MS: '2500',
      }),
    ).toMatchObject({
      apiKey: 'test-key',
      provider: 'fixture-stt',
      model: 'whisper-test',
      timeoutMs: 2500,
    })
  })

  it('throws SttNotConfiguredError without calling fetch when unset', async () => {
    const fetchImpl = vi.fn()
    await expect(
      transcribeAudio({
        bytes: Buffer.from('audio'),
        filename: 'clip.webm',
        mimeType: 'audio/webm',
        env: {},
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    ).rejects.toBeInstanceOf(SttNotConfiguredError)
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('posts multipart file+model and returns the validated transcript', async () => {
    const bytes = Buffer.from('audio-bytes')
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe('http://127.0.0.1:18737/v1/transcribe')
      expect(init?.method).toBe('POST')
      const headers = (init?.headers ?? {}) as Record<string, string>
      expect(headers['Authorization']).toBe('Bearer test-key')
      const form = init?.body as FormData
      expect(form).toBeInstanceOf(FormData)
      const file = form.get('file') as File
      expect(file.name).toBe('clip.webm')
      expect(file.type).toBe('audio/webm')
      expect(Buffer.from(await file.arrayBuffer())).toEqual(bytes)
      expect(form.get('model')).toBe('whisper-test')
      return new Response(
        JSON.stringify({
          text: 'real transcript',
          language: 'en',
          confidence: 0.9,
        }),
        {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'x-request-id': 'req-42',
          },
        },
      )
    })
    const result = await transcribeAudio({
      bytes,
      filename: 'clip.webm',
      mimeType: 'audio/webm',
      env: {
        STT_ENDPOINT: 'http://127.0.0.1:18737/v1/transcribe',
        STT_API_KEY: 'test-key',
        STT_MODEL: 'whisper-test',
      },
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })
    expect(result).toMatchObject({
      text: 'real transcript',
      language: 'en',
      confidence: 0.9,
      requestId: 'req-42',
      provider: 'openai-compatible',
      model: 'whisper-test',
    })
    expect(typeof result.processingTimeMs).toBe('number')
    expect(result.processingTimeMs).toBeGreaterThanOrEqual(0)
  })

  it('maps HTTP failure and network failure to SttUpstreamError', async () => {
    const env = { STT_ENDPOINT: 'http://127.0.0.1:18737/v1/transcribe' }
    await expect(
      transcribeAudio({
        bytes: Buffer.from('audio'),
        filename: 'clip.webm',
        mimeType: 'audio/webm',
        env,
        fetchImpl: (async () =>
          new Response('upstream down', {
            status: 502,
          })) as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ code: 'STT_UNAVAILABLE', upstreamStatus: 502 })

    await expect(
      transcribeAudio({
        bytes: Buffer.from('audio'),
        filename: 'clip.webm',
        mimeType: 'audio/webm',
        env,
        fetchImpl: (async () => {
          throw new Error('connection refused')
        }) as unknown as typeof fetch,
      }),
    ).rejects.toBeInstanceOf(SttUpstreamError)
  })

  it('rejects malformed or empty transcript payloads', async () => {
    const env = { STT_ENDPOINT: 'http://127.0.0.1:18737/v1/transcribe' }
    for (const body of [
      '{}',
      '{"text":""}',
      '{"text":"ok","confidence":2}',
      'not-json',
    ]) {
      await expect(
        transcribeAudio({
          bytes: Buffer.from('audio'),
          filename: 'clip.webm',
          mimeType: 'audio/webm',
          env,
          fetchImpl: (async () =>
            new Response(body, {
              status: 200,
              headers: { 'content-type': 'application/json' },
            })) as unknown as typeof fetch,
        }),
      ).rejects.toBeInstanceOf(SttResponseInvalidError)
    }
  })
})

describe('text-emotion client', () => {
  it('resolves config and reports unconfigured when the endpoint is unset', () => {
    expect(resolveTextEmotionConfig({})).toBeNull()
    expect(isTextEmotionConfigured({})).toBe(false)
    expect(
      resolveTextEmotionConfig({
        TEXT_EMOTION_ENDPOINT: 'http://127.0.0.1:18737/text-emotion',
      }),
    ).toEqual({
      endpoint: 'http://127.0.0.1:18737/text-emotion',
      apiKey: '',
      timeoutMs: 30_000,
    })
  })

  it('throws TextEmotionNotConfiguredError without calling fetch when unset', async () => {
    const fetchImpl = vi.fn()
    await expect(
      analyzeTextEmotion({
        text: 'hello',
        env: {},
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    ).rejects.toBeInstanceOf(TextEmotionNotConfiguredError)
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('accepts a direct emotion object and sends the transcript as JSON', async () => {
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe('http://127.0.0.1:18737/text-emotion')
      expect(init?.method).toBe('POST')
      const headers = (init?.headers ?? {}) as Record<string, string>
      expect(headers['Content-Type']).toBe('application/json')
      expect(headers['Authorization']).toBe('Bearer emotion-key')
      expect(
        JSON.parse(typeof init?.body === 'string' ? init.body : ''),
      ).toEqual({ text: 'the transcript' })
      return new Response(
        JSON.stringify({
          primary_emotion: 'sadness',
          valence: -0.4,
          arousal: 0.6,
          dominance: 0.2,
          confidence: 0.8,
        }),
        {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'x-request-id': 'emotion-req-1',
          },
        },
      )
    })
    const result = await analyzeTextEmotion({
      text: 'the transcript',
      env: {
        TEXT_EMOTION_ENDPOINT: 'http://127.0.0.1:18737/text-emotion',
        TEXT_EMOTION_API_KEY: 'emotion-key',
      },
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })
    expect(result).toMatchObject({
      textEmotion: {
        primary_emotion: 'sadness',
        valence: -0.4,
        arousal: 0.6,
        dominance: 0.2,
        confidence: 0.8,
      },
      fusedEmotion: null,
      conflictScore: null,
      textContribution: null,
      audioContribution: null,
      requestId: 'emotion-req-1',
    })
  })

  it('extracts nested text_emotion/fused_emotion and numeric contributions', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            text_emotion: { primary_emotion: 'anger', confidence: 0.7 },
            fused_emotion: { primary_emotion: 'frustration', confidence: 0.65 },
            conflict_score: 0.3,
            text_contribution: 0.6,
            audio_contribution: 0.4,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    )
    const result = await analyzeTextEmotion({
      text: 'the transcript',
      env: { TEXT_EMOTION_ENDPOINT: 'http://127.0.0.1:18737/text-emotion' },
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })
    expect(result).toMatchObject({
      textEmotion: { primary_emotion: 'anger', confidence: 0.7 },
      fusedEmotion: { primary_emotion: 'frustration', confidence: 0.65 },
      conflictScore: 0.3,
      textContribution: 0.6,
      audioContribution: 0.4,
    })
  })

  it('maps HTTP and network failures to TextEmotionUpstreamError', async () => {
    const env = { TEXT_EMOTION_ENDPOINT: 'http://127.0.0.1:18737/text-emotion' }
    await expect(
      analyzeTextEmotion({
        text: 'hello',
        env,
        fetchImpl: (async () =>
          new Response('down', { status: 503 })) as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({
      code: 'TEXT_EMOTION_UNAVAILABLE',
      upstreamStatus: 503,
    })

    await expect(
      analyzeTextEmotion({
        text: 'hello',
        env,
        fetchImpl: (async () => {
          throw new Error('socket hang up')
        }) as unknown as typeof fetch,
      }),
    ).rejects.toBeInstanceOf(TextEmotionUpstreamError)
  })

  it('rejects empty, non-object, or non-JSON bodies', async () => {
    const env = { TEXT_EMOTION_ENDPOINT: 'http://127.0.0.1:18737/text-emotion' }
    for (const body of ['{}', 'null', '[]', 'not-json']) {
      await expect(
        analyzeTextEmotion({
          text: 'hello',
          env,
          fetchImpl: (async () =>
            new Response(body, {
              status: 200,
              headers: { 'content-type': 'application/json' },
            })) as unknown as typeof fetch,
        }),
      ).rejects.toBeInstanceOf(TextEmotionResponseInvalidError)
    }
  })
})

describe('multimodal HTTP helpers', () => {
  it('validates UUIDs and computes sha256', () => {
    expect(isUuid('11111111-1111-4111-8111-111111111111')).toBe(true)
    expect(isUuid('not-a-uuid')).toBe(false)
    expect(sha256Hex(Buffer.from(''))).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    )
    expect(sha256Hex(Buffer.from('abc'))).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    )
  })

  it('resolves audio extension, codec, and storage keys', () => {
    expect(resolveAudioFileExtension('clip.MP3', 'audio/webm')).toBe('mp3')
    expect(resolveAudioFileExtension('', 'audio/mpeg')).toBe('mp3')
    expect(resolveAudioFileExtension('', 'audio/x-wav')).toBe('wav')
    expect(resolveAudioFileExtension('', 'audio/webm;codecs=opus')).toBe('webm')
    expect(resolveAudioFileExtension('', 'application/octet-stream')).toBe(
      'bin',
    )
    expect(resolveAudioCodec('audio/mpeg')).toBe('mp3')
    expect(resolveAudioCodec('audio/x-wav')).toBe('wav')
    expect(resolveAudioCodec('audio/webm;codecs=opus')).toBe('webm')
    expect(resolveAudioCodec('audio/')).toBeNull()

    const key = buildAudioStorageKey({
      workspaceId: '00000000-0000-0000-0000-000000000001',
      recordingId: '11111111-1111-4111-8111-111111111111',
      extension: 'webm',
    })
    expect(key).toEqual({
      recordingId: '11111111-1111-4111-8111-111111111111',
      storageKey:
        'audio/00000000-0000-0000-0000-000000000001/11111111-1111-4111-8111-111111111111.webm',
    })
    const generated = buildAudioStorageKey({
      workspaceId: '00000000-0000-0000-0000-000000000001',
      extension: 'wav',
    })
    expect(generated.recordingId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    )
    expect(generated.storageKey).toBe(
      `audio/00000000-0000-0000-0000-000000000001/${generated.recordingId}.wav`,
    )
  })
})
