/**
 * Text-emotion client for multimodal fusion.
 *
 * Calls the configured TEXT_EMOTION_ENDPOINT with the persisted transcript and
 * validates that it returns a real emotion object. No emotion is synthesized
 * locally: an unset endpoint, upstream failure, or invalid body becomes a typed
 * error and no fusion row is written.
 */

const DEFAULT_TEXT_EMOTION_TIMEOUT_MS = 30_000

export class TextEmotionNotConfiguredError extends Error {
  readonly code = 'TEXT_EMOTION_NOT_CONFIGURED'
  constructor() {
    super('Text-emotion endpoint is not configured')
  }
}

export class TextEmotionUpstreamError extends Error {
  readonly code = 'TEXT_EMOTION_UNAVAILABLE'
  readonly upstreamStatus: number | null
  constructor(message: string, upstreamStatus: number | null = null) {
    super(message)
    this.upstreamStatus = upstreamStatus
  }
}

export class TextEmotionResponseInvalidError extends Error {
  readonly code = 'TEXT_EMOTION_INVALID'
  constructor(message = 'Text-emotion endpoint returned an invalid body') {
    super(message)
  }
}

export interface TextEmotionConfig {
  endpoint: string
  apiKey: string
  timeoutMs: number
}

export interface TextEmotionResult {
  textEmotion: Record<string, unknown>
  fusedEmotion: Record<string, unknown> | null
  conflictScore: number | null
  textContribution: number | null
  audioContribution: number | null
  requestId: string | null
  processingTimeMs: number
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false
  }
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function hasMeaningfulValue(value: Record<string, unknown>): boolean {
  return Object.values(value).some(
    (entry) => entry !== null && entry !== undefined && entry !== '',
  )
}

function optionalNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  return null
}

export function resolveTextEmotionConfig(
  env: NodeJS.ProcessEnv = process.env,
): TextEmotionConfig | null {
  const endpoint = (env['TEXT_EMOTION_ENDPOINT'] ?? '').trim()
  if (!endpoint) return null
  const timeoutRaw = Number(env['TEXT_EMOTION_TIMEOUT_MS'] ?? '')
  const timeoutMs =
    Number.isFinite(timeoutRaw) && timeoutRaw > 0
      ? Math.trunc(timeoutRaw)
      : DEFAULT_TEXT_EMOTION_TIMEOUT_MS
  return {
    endpoint,
    apiKey: (env['TEXT_EMOTION_API_KEY'] ?? '').trim(),
    timeoutMs,
  }
}

export function isTextEmotionConfigured(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return resolveTextEmotionConfig(env) !== null
}

export async function analyzeTextEmotion(input: {
  text: string
  env?: NodeJS.ProcessEnv
  fetchImpl?: typeof fetch
}): Promise<TextEmotionResult> {
  const config = resolveTextEmotionConfig(input.env ?? process.env)
  if (!config) throw new TextEmotionNotConfiguredError()

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  }
  if (config.apiKey) headers['Authorization'] = `Bearer ${config.apiKey}`

  const fetchImpl = input.fetchImpl ?? fetch
  const startedAt = performance.now()
  let response: Response
  try {
    response = await fetchImpl(config.endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({ text: input.text }),
      signal: AbortSignal.timeout(config.timeoutMs),
    })
  } catch (error: unknown) {
    const message =
      error instanceof Error ? error.message : 'Text-emotion request failed'
    throw new TextEmotionUpstreamError(
      `Text-emotion request failed: ${message}`,
    )
  }
  const processingTimeMs = performance.now() - startedAt

  if (!response.ok) {
    throw new TextEmotionUpstreamError(
      `Text-emotion endpoint returned HTTP ${response.status}`,
      response.status,
    )
  }

  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    throw new TextEmotionResponseInvalidError()
  }
  if (!isPlainObject(payload)) throw new TextEmotionResponseInvalidError()

  const nestedTextEmotion = payload['text_emotion']
  const nestedFusedEmotion = payload['fused_emotion']
  const textEmotion =
    isPlainObject(nestedTextEmotion) && hasMeaningfulValue(nestedTextEmotion)
      ? nestedTextEmotion
      : payload
  if (!hasMeaningfulValue(textEmotion)) {
    throw new TextEmotionResponseInvalidError()
  }

  const fusedEmotion =
    isPlainObject(nestedFusedEmotion) && hasMeaningfulValue(nestedFusedEmotion)
      ? nestedFusedEmotion
      : null

  return {
    textEmotion,
    fusedEmotion,
    conflictScore: optionalNumber(payload['conflict_score']),
    textContribution: optionalNumber(payload['text_contribution']),
    audioContribution: optionalNumber(payload['audio_contribution']),
    requestId: response.headers.get('x-request-id'),
    processingTimeMs,
  }
}
