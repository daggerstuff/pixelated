/**
 * Cloudflare Workers AI provider built on `agents/models/pi-ai`.
 *
 * Uses the Worker `AI` binding (declared in `wrangler.jsonc`) when running
 * inside Cloudflare Workers, and falls back to `{ accountId, apiToken }` REST /
 * AI Gateway access when running in Node, Vercel, or local scripts.
 *
 * See: https://developers.cloudflare.com/workers-ai/configuration/pi-ai/
 */

import type {
  AssistantMessage,
  Context,
  StreamOptions,
} from '@earendil-works/pi-ai'
import {
  createAI,
  type AI,
  type GatewayOptions,
  type PiModelOptions,
  type WorkersAIModelId,
} from 'agents/models/pi-ai'

/**
 * Minimal structural shape of the Cloudflare Workers `AI` binding (`env.AI`).
 * Kept structural so tests and Node/Vercel callers work without ambient
 * `@cloudflare/workers-types`.
 */
export interface WorkersAiBinding {
  run(
    model: string,
    inputs: Record<string, unknown>,
    options?: Record<string, unknown>,
  ): Promise<unknown>
}

/** Binding name declared in `wrangler.jsonc` (`ai.binding`). */
export const WORKERS_AI_BINDING_NAME = 'AI'

/** Default Workers AI chat model configured for Pi AI. */
export const WORKERS_AI_DEFAULT_PI_MODEL: WorkersAIModelId =
  '@cf/zai-org/glm-4.7-flash'

/** Default metadata for `WORKERS_AI_DEFAULT_PI_MODEL` when not overridden. */
export const WORKERS_AI_DEFAULT_MODEL_OPTIONS: Readonly<PiModelOptions> = {
  contextWindow: 131_072,
  maxTokens: 16_384,
}

export interface WorkersAiRestCredentials {
  accountId: string
  apiToken: string
  gatewayId?: string
}

export interface WorkersPiAIOptions extends Omit<GatewayOptions, 'id'> {
  /** Explicit Worker `AI` binding (takes precedence over `locals` and env). */
  binding?: WorkersAiBinding
  /** Astro `APIContext.locals` used to probe `locals.runtime.env.AI`. */
  locals?: unknown
  /** Cloudflare account ID for off-Worker REST / AI Gateway calls. */
  accountId?: string
  /** Cloudflare API token for off-Worker REST / AI Gateway calls. */
  apiToken?: string
  /** AI Gateway ID (`id` in `createAI`). Defaults to Cloudflare's `"default"`. */
  gatewayId?: string
  /** Alias for `gatewayId` matching `createAI({ id })`. */
  id?: string
  /** Nested gateway options forwarded to `createAI`. */
  gateway?: string | GatewayOptions
}

export interface CompleteWorkersPiTextOptions extends WorkersPiAIOptions {
  /** Pre-constructed Pi AI provider instance; created automatically if omitted. */
  ai?: AI
  /** User prompt text. */
  prompt: string
  /** Optional system prompt. */
  systemPrompt?: string
  /** Workers AI model ID (defaults to `@cf/zai-org/glm-4.7-flash`). */
  modelId?: WorkersAIModelId
  /** Per-model metadata/gateway overrides. */
  modelOptions?: PiModelOptions
  /** Per-call Pi AI stream/completion options. */
  streamOptions?: StreamOptions
}

function readEnvVar(key: string): string | undefined {
  const metaEnv = import.meta.env as Record<string, unknown> | undefined
  const viteValue = metaEnv?.[key]
  if (typeof viteValue === 'string' && viteValue.length > 0) {
    return viteValue
  }

  const processValue = process.env[key]
  if (typeof processValue === 'string' && processValue.length > 0) {
    return processValue
  }

  return undefined
}

function asAiBinding(value: unknown): WorkersAiBinding | null {
  if (!value || typeof value !== 'object') return null
  const candidate = value as Partial<WorkersAiBinding>
  if (typeof candidate.run !== 'function') return null
  return candidate as WorkersAiBinding
}

function bindingFromLocals(locals: unknown): WorkersAiBinding | null {
  if (!locals || typeof locals !== 'object') return null
  try {
    const runtime = (locals as { runtime?: { env?: Record<string, unknown> } })
      .runtime
    const env = runtime?.env
    if (!env || typeof env !== 'object') return null
    return asAiBinding(env[WORKERS_AI_BINDING_NAME])
  } catch {
    return null
  }
}

async function bindingFromWorkerRuntime(): Promise<WorkersAiBinding | null> {
  try {
    const workerEnv = (await import('cloudflare:workers')) as {
      env?: Record<string, unknown>
    }
    return asAiBinding(workerEnv.env?.[WORKERS_AI_BINDING_NAME])
  } catch {
    return null
  }
}

/**
 * Resolve the Cloudflare Workers `AI` binding from Astro `locals` or the
 * Workers runtime `cloudflare:workers` env, returning `null` outside Workers.
 */
export async function resolveWorkersAiBinding(
  locals?: unknown,
): Promise<WorkersAiBinding | null> {
  return bindingFromLocals(locals) ?? (await bindingFromWorkerRuntime())
}

/**
 * Resolve Cloudflare account ID, API token, and optional AI Gateway ID from env
 * for off-Worker REST calls.
 */
export function resolveWorkersAiCredentials(): WorkersAiRestCredentials | null {
  const accountId = readEnvVar('CLOUDFLARE_ACCOUNT_ID')
  const apiToken =
    readEnvVar('CLOUDFLARE_API_TOKEN') ?? readEnvVar('CLOUDFLARE_AI_API_KEY')

  if (!accountId || !apiToken) {
    return null
  }

  const gatewayId =
    readEnvVar('CLOUDFLARE_AI_GATEWAY_ID') ??
    readEnvVar('KIMIFLARE_AI_GATEWAY_ID')

  return {
    accountId,
    apiToken,
    ...(gatewayId ? { gatewayId } : {}),
  }
}

function buildGatewaySettings(
  options: WorkersPiAIOptions,
  envGatewayId?: string,
): GatewayOptions & { gateway?: string | GatewayOptions } {
  const {
    binding: _binding,
    locals: _locals,
    accountId: _accountId,
    apiToken: _apiToken,
    gatewayId,
    id,
    gateway,
    ...gatewayRest
  } = options

  const resolvedId = id ?? gatewayId ?? envGatewayId
  return {
    ...gatewayRest,
    ...(resolvedId ? { id: resolvedId } : {}),
    ...(gateway !== undefined ? { gateway } : {}),
  }
}

/**
 * Create a Pi AI provider backed by the Worker `AI` binding or REST
 * credentials, returning `null` if neither is configured.
 */
export async function createWorkersPiAI(
  options: WorkersPiAIOptions = {},
): Promise<AI | null> {
  const binding =
    asAiBinding(options.binding) ??
    (await resolveWorkersAiBinding(options.locals))

  if (binding) {
    const gatewaySettings = buildGatewaySettings(
      options,
      readEnvVar('CLOUDFLARE_AI_GATEWAY_ID') ??
        readEnvVar('KIMIFLARE_AI_GATEWAY_ID'),
    )
    return createAI({
      binding,
      ...gatewaySettings,
    })
  }

  const envCredentials = resolveWorkersAiCredentials()
  const accountId = options.accountId ?? envCredentials?.accountId
  const apiToken = options.apiToken ?? envCredentials?.apiToken

  if (!accountId || !apiToken) {
    return null
  }

  const gatewaySettings = buildGatewaySettings(
    options,
    envCredentials?.gatewayId,
  )
  return createAI({
    accountId,
    apiToken,
    ...gatewaySettings,
  })
}

/**
 * Create a Pi AI provider or throw a descriptive error when neither a Workers
 * `AI` binding nor Cloudflare REST credentials are available.
 */
export async function requireWorkersPiAI(
  options: WorkersPiAIOptions = {},
): Promise<AI> {
  const ai = await createWorkersPiAI(options)
  if (!ai) {
    throw new Error(
      'Cloudflare Workers AI is not configured: bind `AI` in wrangler.jsonc or set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN (or CLOUDFLARE_AI_API_KEY).',
    )
  }
  return ai
}

/** Extract concatenated text parts from a Pi AI `AssistantMessage`. */
export function extractAssistantText(
  message: Pick<AssistantMessage, 'content'>,
): string {
  return message.content
    .filter((part): part is Extract<typeof part, { type: 'text' }> => {
      return part.type === 'text'
    })
    .map((part) => part.text)
    .join('')
}

/**
 * Complete a text prompt with Workers AI through Pi AI (`agents/models/pi-ai`).
 */
export async function completeWorkersPiText(
  options: CompleteWorkersPiTextOptions,
): Promise<{ text: string; message: AssistantMessage }> {
  const ai = options.ai ?? (await requireWorkersPiAI(options))
  const modelId = options.modelId ?? WORKERS_AI_DEFAULT_PI_MODEL
  const modelOptions =
    options.modelOptions ??
    (modelId === WORKERS_AI_DEFAULT_PI_MODEL
      ? WORKERS_AI_DEFAULT_MODEL_OPTIONS
      : undefined)

  const model = ai(modelId, modelOptions)
  const context: Context = {
    ...(options.systemPrompt ? { systemPrompt: options.systemPrompt } : {}),
    messages: [
      {
        role: 'user',
        content: options.prompt,
        timestamp: Date.now(),
      },
    ],
  }

  const message = await ai.complete(model, context, options.streamOptions)
  return {
    text: extractAssistantText(message),
    message,
  }
}
