/**
 * OpenAI-compatible chat-completions client for synthetic training generation.
 *
 * Calls `POST {base}/v1/chat/completions` configured by `TRAINING_LLM_*` with
 * `LLM_*` fallbacks, bounds each attempt with a timeout and at most one retry,
 * and validates the model's JSON output with zod. There is no scripted
 * fallback: configuration, upstream, and malformed-output failures become a
 * typed `TrainingModelError` carrying the stable HTTP status/code the routes
 * map onto their responses.
 */

import { z } from 'zod'

type TrainingModelKind = 'client_reply' | 'rubric'

export type TrainingModelErrorCode =
  | 'LLM_NOT_CONFIGURED'
  | 'CLIENT_REPLY_UNAVAILABLE'
  | 'CLIENT_REPLY_INVALID'
  | 'RUBRIC_INVALID'

const DEFAULT_TRAINING_MODEL_TIMEOUT_MS = 5_000
const MAX_TRAINING_MODEL_RETRIES = 1
const TRAINING_MODEL_RETRY_AFTER_SECONDS = '1'
const MAX_CLIENT_REPLY_CHARS = 4_000
const MAX_COMPLETION_TOKENS = 700

export class TrainingModelError extends Error {
  readonly code: TrainingModelErrorCode
  readonly status: number
  readonly retryAfterSeconds: string | null
  readonly upstreamStatus: number | null

  constructor(
    code: TrainingModelErrorCode,
    message: string,
    options: {
      readonly retryAfterSeconds?: string | null
      readonly upstreamStatus?: number | null
    } = {},
  ) {
    super(message)
    this.name = 'TrainingModelError'
    this.code = code
    this.status =
      code === 'CLIENT_REPLY_INVALID' || code === 'RUBRIC_INVALID' ? 502 : 503
    this.retryAfterSeconds = options.retryAfterSeconds ?? null
    this.upstreamStatus = options.upstreamStatus ?? null
  }
}

export interface TrainingModelConfig {
  readonly baseUrl: string
  readonly endpoint: string
  readonly apiKey: string
  readonly model: string
}

export interface TrainingModelTurn {
  readonly id: string
  readonly authorRole?: string | null
  readonly role?: string | null
  readonly content: string
}

export interface TrainingModelScenarioPrompt {
  readonly id?: string | null
  readonly title?: string | null
  readonly difficulty?: string | null
  readonly personaSummary?: string | null
}

export interface GenerateClientReplyInput {
  readonly turns: readonly TrainingModelTurn[]
  readonly scenario?: TrainingModelScenarioPrompt
  readonly traineeMessage?: string
  readonly env?: NodeJS.ProcessEnv
  readonly fetchImpl?: typeof fetch
  readonly timeoutMs?: number
  readonly maxRetries?: number
}

export interface ClientReplyGeneration {
  readonly content: string
  readonly model: string
  readonly attempts: number
}

export interface TrainingModelRubricDimension {
  readonly id: string
  readonly label?: string
  readonly description?: string
  readonly maxScore: number
  readonly weight?: number
  readonly indicators?: readonly string[]
}

export interface GenerateRubricEvaluationInput {
  readonly sessionId?: string
  readonly rubricVersion?: string
  readonly turns: readonly TrainingModelTurn[]
  readonly rubric: {
    readonly dimensions: readonly TrainingModelRubricDimension[]
  }
  readonly env?: NodeJS.ProcessEnv
  readonly fetchImpl?: typeof fetch
  readonly timeoutMs?: number
  readonly maxRetries?: number
}

export interface GeneratedRubricDimension {
  readonly id: string
  readonly score: number
  readonly matchedIndicators: readonly string[]
  readonly citedTurnIds: readonly string[]
}

export interface RubricGeneration {
  readonly dimensions: readonly GeneratedRubricDimension[]
  readonly comments: string | null
  readonly model: string
  readonly attempts: number
}

interface ModelMessage {
  readonly role: 'system' | 'user'
  readonly content: string
}

interface ModelRequestInput {
  readonly kind: TrainingModelKind
  readonly config: TrainingModelConfig
  readonly messages: readonly ModelMessage[]
  readonly fetchImpl: typeof fetch
  readonly timeoutMs: number
  readonly maxRetries: number
}

interface ModelRequestResult {
  readonly content: string
  readonly attempts: number
}

const chatCompletionEnvelopeSchema = z.object({
  choices: z
    .array(
      z.object({
        message: z.object({
          content: z.string(),
        }),
      }),
    )
    .min(1),
})

const clientReplySchema = z.object({
  content: z.string().trim().min(1).max(MAX_CLIENT_REPLY_CHARS),
})

const rubricDimensionResultSchema = z.object({
  id: z.string().trim().min(1),
  score: z.number().min(0),
  matchedIndicators: z.array(z.string()).default([]),
  citedTurnIds: z.array(z.string().trim().min(1)).min(1),
})

const rubricResultSchema = z.object({
  dimensions: z.array(rubricDimensionResultSchema).min(1),
  comments: z.string().optional(),
})

const CLIENT_REPLY_SYSTEM_PROMPT = [
  'You are simulating a synthetic client in a therapist education role-play.',
  'Respond only as the client, never as the therapist or supervisor.',
  'Return a single JSON object: {"content": "<client reply>"} with no other text.',
  'Do not include clinical advice, diagnosis, or real patient data; this is synthetic practice only.',
  'Keep the reply under 120 words.',
].join(' ')

const RUBRIC_SYSTEM_PROMPT = [
  'You are scoring a synthetic therapist-training transcript against a rubric.',
  'Return a single JSON object with a "dimensions" array and an optional "comments" string.',
  'Each dimension item must contain "id", "score" (between 0 and the supplied maxScore), "matchedIndicators" (string array), and "citedTurnIds" (non-empty array of persisted trainee turn ids that support the score).',
  'Cite only trainee turn ids supplied in the transcript; never cite client turns or invented ids.',
  'Do not include markdown or any text outside the JSON object.',
].join(' ')

const firstNonEmpty = (
  env: NodeJS.ProcessEnv,
  keys: readonly string[],
): string => {
  for (const key of keys) {
    const value = (env[key] ?? '').trim()
    if (value.length > 0) return value
  }
  return ''
}

const normalizeTrainingModelBaseUrl = (baseUrl: string): string => {
  const trimmed = baseUrl.trim().replace(/\/+$/, '')
  return trimmed.endsWith('/v1') ? trimmed.slice(0, -3) : trimmed
}

export const buildTrainingModelEndpoint = (baseUrl: string): string => {
  const normalized = normalizeTrainingModelBaseUrl(baseUrl)
  return `${normalized}/v1/chat/completions`
}

export const resolveTrainingModelConfig = (
  env: NodeJS.ProcessEnv = process.env,
): TrainingModelConfig | null => {
  const rawBaseUrl = firstNonEmpty(env, [
    'TRAINING_LLM_BASE_URL',
    'LLM_BASE_URL',
  ])
  const apiKey = firstNonEmpty(env, ['TRAINING_LLM_API_KEY', 'LLM_API_KEY'])
  const model = firstNonEmpty(env, ['TRAINING_LLM_MODEL', 'LLM_DEFAULT_MODEL'])
  if (!rawBaseUrl || !apiKey || !model) return null

  const baseUrl = normalizeTrainingModelBaseUrl(rawBaseUrl)
  if (!baseUrl) return null

  return {
    baseUrl,
    endpoint: buildTrainingModelEndpoint(baseUrl),
    apiKey,
    model,
  }
}

export const isTrainingModelConfigured = (
  env: NodeJS.ProcessEnv = process.env,
): boolean => resolveTrainingModelConfig(env) !== null

const resolveTimeoutMs = (value: number | undefined): number => {
  if (value === undefined || !Number.isFinite(value) || value <= 0) {
    return DEFAULT_TRAINING_MODEL_TIMEOUT_MS
  }
  return Math.max(1, Math.trunc(value))
}

const resolveMaxRetries = (value: number | undefined): number => {
  if (value === undefined) return MAX_TRAINING_MODEL_RETRIES
  if (!Number.isFinite(value) || value <= 0) return 0
  return Math.min(MAX_TRAINING_MODEL_RETRIES, Math.trunc(value))
}

const normalizeTurns = (turns: readonly TrainingModelTurn[]) =>
  turns.map((turn) => ({
    id: turn.id,
    authorRole: turn.authorRole ?? turn.role ?? 'trainee',
    content: turn.content,
  }))

const invalidOutputError = (
  kind: TrainingModelKind,
  message: string,
): TrainingModelError =>
  new TrainingModelError(
    kind === 'rubric' ? 'RUBRIC_INVALID' : 'CLIENT_REPLY_INVALID',
    message,
  )

const unavailableError = (upstreamStatus: number | null): TrainingModelError =>
  new TrainingModelError(
    'CLIENT_REPLY_UNAVAILABLE',
    upstreamStatus === null
      ? 'Training model request failed'
      : `Training model request failed with HTTP ${upstreamStatus}`,
    {
      retryAfterSeconds: TRAINING_MODEL_RETRY_AFTER_SECONDS,
      upstreamStatus,
    },
  )

const discardBody = async (response: Response): Promise<void> => {
  try {
    await response.body?.cancel()
  } catch {
    // The socket is already unusable; retrying opens a fresh request.
  }
}

const requestModelJson = async (
  input: ModelRequestInput,
): Promise<ModelRequestResult> => {
  const body = JSON.stringify({
    model: input.config.model,
    messages: input.messages,
    temperature: 0,
    max_tokens: MAX_COMPLETION_TOKENS,
    stream: false,
  })

  let lastUpstreamStatus: number | null = null
  for (let attempt = 1; attempt <= input.maxRetries + 1; attempt += 1) {
    let response: Response
    try {
      response = await input.fetchImpl(input.config.endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${input.config.apiKey}`,
        },
        body,
        signal: AbortSignal.timeout(input.timeoutMs),
      })
    } catch {
      if (attempt <= input.maxRetries) continue
      throw unavailableError(null)
    }

    if (!response.ok) {
      lastUpstreamStatus = response.status
      await discardBody(response)
      if (response.status >= 500 && attempt <= input.maxRetries) continue
      throw unavailableError(response.status)
    }

    let raw: string
    try {
      raw = await response.text()
    } catch {
      if (attempt <= input.maxRetries) continue
      throw unavailableError(null)
    }

    let payload: unknown
    try {
      payload = JSON.parse(raw)
    } catch {
      throw invalidOutputError(
        input.kind,
        'Training model response was not valid JSON',
      )
    }

    const envelope = chatCompletionEnvelopeSchema.safeParse(payload)
    const content = envelope.success
      ? envelope.data.choices[0]?.message.content
      : undefined
    if (typeof content !== 'string') {
      throw invalidOutputError(
        input.kind,
        'Training model response did not contain a completion',
      )
    }

    return { content, attempts: attempt }
  }

  throw unavailableError(lastUpstreamStatus)
}

export const generateClientReply = async (
  input: GenerateClientReplyInput,
): Promise<ClientReplyGeneration> => {
  const config = resolveTrainingModelConfig(input.env ?? process.env)
  if (!config) {
    throw new TrainingModelError(
      'LLM_NOT_CONFIGURED',
      'Training model is not configured',
    )
  }

  const promptPayload: Record<string, unknown> = {
    kind: 'client_reply',
    turns: normalizeTurns(input.turns),
  }
  if (input.scenario !== undefined) promptPayload['scenario'] = input.scenario
  if (input.traineeMessage !== undefined) {
    promptPayload['traineeMessage'] = input.traineeMessage
  }

  const { content: rawContent, attempts } = await requestModelJson({
    kind: 'client_reply',
    config,
    messages: [
      { role: 'system', content: CLIENT_REPLY_SYSTEM_PROMPT },
      { role: 'user', content: JSON.stringify(promptPayload) },
    ],
    fetchImpl: input.fetchImpl ?? fetch,
    timeoutMs: resolveTimeoutMs(input.timeoutMs),
    maxRetries: resolveMaxRetries(input.maxRetries),
  })

  let parsedPayload: unknown
  try {
    parsedPayload = JSON.parse(rawContent)
  } catch {
    throw invalidOutputError(
      'client_reply',
      'Client reply output was not valid JSON',
    )
  }

  const parsed = clientReplySchema.safeParse(parsedPayload)
  if (!parsed.success) {
    throw invalidOutputError(
      'client_reply',
      'Client reply output did not match the expected schema',
    )
  }

  return {
    content: parsed.data.content,
    model: config.model,
    attempts,
  }
}

export const generateRubricEvaluation = async (
  input: GenerateRubricEvaluationInput,
): Promise<RubricGeneration> => {
  const config = resolveTrainingModelConfig(input.env ?? process.env)
  if (!config) {
    throw new TrainingModelError(
      'LLM_NOT_CONFIGURED',
      'Training model is not configured',
    )
  }

  const requestedDimensions = new Map<string, TrainingModelRubricDimension>()
  for (const dimension of input.rubric.dimensions) {
    requestedDimensions.set(dimension.id, dimension)
  }
  if (requestedDimensions.size === 0) {
    throw new Error('Rubric dimensions are required')
  }

  const turns = normalizeTurns(input.turns)
  const traineeTurnIds = new Set(
    turns
      .filter((turn) => turn.authorRole === 'trainee')
      .map((turn) => turn.id),
  )

  const promptPayload: Record<string, unknown> = {
    kind: 'rubric',
    turns,
    rubric: {
      dimensions: input.rubric.dimensions.map((dimension) => ({
        id: dimension.id,
        label: dimension.label,
        description: dimension.description,
        maxScore: dimension.maxScore,
        weight: dimension.weight,
        indicators: dimension.indicators,
      })),
    },
  }
  if (input.sessionId !== undefined) {
    promptPayload['sessionId'] = input.sessionId
  }
  if (input.rubricVersion !== undefined) {
    promptPayload['rubricVersion'] = input.rubricVersion
  }

  const { content: rawContent, attempts } = await requestModelJson({
    kind: 'rubric',
    config,
    messages: [
      { role: 'system', content: RUBRIC_SYSTEM_PROMPT },
      { role: 'user', content: JSON.stringify(promptPayload) },
    ],
    fetchImpl: input.fetchImpl ?? fetch,
    timeoutMs: resolveTimeoutMs(input.timeoutMs),
    maxRetries: resolveMaxRetries(input.maxRetries),
  })

  let parsedPayload: unknown
  try {
    parsedPayload = JSON.parse(rawContent)
  } catch {
    throw invalidOutputError('rubric', 'Rubric output was not valid JSON')
  }

  const parsed = rubricResultSchema.safeParse(parsedPayload)
  if (!parsed.success) {
    throw invalidOutputError(
      'rubric',
      'Rubric output did not match the expected schema',
    )
  }

  const seenDimensionIds = new Set<string>()
  const dimensions: GeneratedRubricDimension[] = []
  for (const dimension of parsed.data.dimensions) {
    const requested = requestedDimensions.get(dimension.id)
    if (!requested) {
      throw invalidOutputError(
        'rubric',
        'Rubric output referenced an unknown dimension',
      )
    }
    if (seenDimensionIds.has(dimension.id)) {
      throw invalidOutputError('rubric', 'Rubric output repeated a dimension')
    }
    seenDimensionIds.add(dimension.id)

    if (
      !Number.isFinite(dimension.score) ||
      dimension.score < 0 ||
      dimension.score > requested.maxScore
    ) {
      throw invalidOutputError(
        'rubric',
        'Rubric output score was outside the dimension bounds',
      )
    }

    if (traineeTurnIds.size === 0) {
      throw invalidOutputError(
        'rubric',
        'Rubric output cannot cite a trainee turn without persisted trainee turns',
      )
    }

    const citedTurnIds: string[] = []
    for (const citedTurnId of dimension.citedTurnIds) {
      if (!traineeTurnIds.has(citedTurnId)) {
        throw invalidOutputError(
          'rubric',
          'Rubric output cited a turn that is not a persisted trainee turn',
        )
      }
      if (!citedTurnIds.includes(citedTurnId)) {
        citedTurnIds.push(citedTurnId)
      }
    }
    if (citedTurnIds.length === 0) {
      throw invalidOutputError(
        'rubric',
        'Rubric output must cite at least one trainee turn',
      )
    }

    dimensions.push({
      id: dimension.id,
      score: dimension.score,
      matchedIndicators: dimension.matchedIndicators,
      citedTurnIds,
    })
  }

  if (seenDimensionIds.size !== requestedDimensions.size) {
    throw invalidOutputError(
      'rubric',
      'Rubric output omitted a requested dimension',
    )
  }

  const comments = parsed.data.comments?.trim() ?? ''
  return {
    dimensions,
    comments: comments.length > 0 ? comments : null,
    model: config.model,
    attempts,
  }
}
