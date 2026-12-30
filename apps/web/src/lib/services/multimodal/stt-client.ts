/**
 * Speech-to-text client for the multimodal HTTP flow.
 *
 * Posts multipart audio + model to the configured STT_ENDPOINT and validates
 * the returned transcript. No fallback transcript is ever synthesized: an
 * unconfigured endpoint, upstream failure, or invalid body is surfaced to the
 * caller as a typed error.
 */

import { z } from 'zod'

const DEFAULT_STT_MODEL = 'whisper-1'
const DEFAULT_STT_PROVIDER = 'openai-compatible'
const DEFAULT_STT_TIMEOUT_MS = 30_000

const sttResponseSchema = z.object({
  text: z.string().trim().min(1),
  language: z.string().trim().min(1).max(32).optional(),
  confidence: z.number().min(0).max(1).optional(),
})

export class SttNotConfiguredError extends Error {
  readonly code = 'STT_NOT_CONFIGURED'
  constructor() {
    super('Speech-to-text endpoint is not configured')
  }
}

export class SttUpstreamError extends Error {
  readonly code = 'STT_UNAVAILABLE'
  readonly upstreamStatus: number | null
  constructor(message: string, upstreamStatus: number | null = null) {
    super(message)
    this.upstreamStatus = upstreamStatus
  }
}

export class SttResponseInvalidError extends Error {
  readonly code = 'STT_RESPONSE_INVALID'
  constructor(message = 'STT endpoint returned an invalid transcript') {
    super(message)
  }
}

export interface SttConfig {
  endpoint: string
  apiKey: string
  provider: string
  model: string
  timeoutMs: number
}

export interface SttTranscriptionResult {
  text: string
  language: string | null
  confidence: number | null
  requestId: string | null
  processingTimeMs: number
  provider: string
  model: string
}

export function resolveSttConfig(
  env: NodeJS.ProcessEnv = process.env,
): SttConfig | null {
  const endpoint = (env['STT_ENDPOINT'] ?? '').trim()
  if (!endpoint) return null
  const timeoutRaw = Number(env['STT_TIMEOUT_MS'] ?? '')
  const timeoutMs =
    Number.isFinite(timeoutRaw) && timeoutRaw > 0
      ? Math.trunc(timeoutRaw)
      : DEFAULT_STT_TIMEOUT_MS
  return {
    endpoint,
    apiKey: (env['STT_API_KEY'] ?? '').trim(),
    provider: (env['STT_PROVIDER'] ?? '').trim() || DEFAULT_STT_PROVIDER,
    model: (env['STT_MODEL'] ?? '').trim() || DEFAULT_STT_MODEL,
    timeoutMs,
  }
}

export function isSttConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return resolveSttConfig(env) !== null
}

export async function transcribeAudio(input: {
  bytes: Buffer
  filename: string
  mimeType: string
  env?: NodeJS.ProcessEnv
  fetchImpl?: typeof fetch
}): Promise<SttTranscriptionResult> {
  const config = resolveSttConfig(input.env ?? process.env)
  if (!config) throw new SttNotConfiguredError()

  const form = new FormData()
  form.append(
    'file',
    new Blob([new Uint8Array(input.bytes)], { type: input.mimeType }),
    input.filename,
  )
  form.append('model', config.model)

  const headers: Record<string, string> = {}
  if (config.apiKey) headers['Authorization'] = `Bearer ${config.apiKey}`

  const fetchImpl = input.fetchImpl ?? fetch
  const startedAt = performance.now()
  let response: Response
  try {
    response = await fetchImpl(config.endpoint, {
      method: 'POST',
      headers,
      body: form,
      signal: AbortSignal.timeout(config.timeoutMs),
    })
  } catch (error: unknown) {
    const message =
      error instanceof Error ? error.message : 'STT request failed'
    throw new SttUpstreamError(`STT request failed: ${message}`)
  }
  const processingTimeMs = performance.now() - startedAt

  if (!response.ok) {
    throw new SttUpstreamError(
      `STT endpoint returned HTTP ${response.status}`,
      response.status,
    )
  }

  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    throw new SttResponseInvalidError()
  }

  const parsed = sttResponseSchema.safeParse(payload)
  if (!parsed.success) throw new SttResponseInvalidError()

  return {
    text: parsed.data.text,
    language: parsed.data.language ?? null,
    confidence: parsed.data.confidence ?? null,
    requestId: response.headers.get('x-request-id'),
    processingTimeMs,
    provider: config.provider,
    model: config.model,
  }
}
