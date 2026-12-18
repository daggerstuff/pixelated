/* @vitest-environment node */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => {
  const complete = vi.fn()
  const modelFn = vi.fn((id: string, opts?: Record<string, unknown>) => ({
    id,
    api: 'cloudflare-ai',
    provider: 'cloudflare',
    ...opts,
  }))
  const aiInstance = Object.assign(modelFn, {
    complete,
    stream: vi.fn(),
    streamSimple: vi.fn(),
    completeSimple: vi.fn(),
    streamFn: vi.fn(),
    provider: {},
    model: modelFn,
    images: vi.fn(),
    generateImages: vi.fn(),
  })
  const createAI = vi.fn(() => aiInstance)
  return { complete, modelFn, aiInstance, createAI }
})

vi.mock('agents/models/pi-ai', () => ({
  createAI: mocks.createAI,
}))

import {
  WORKERS_AI_DEFAULT_MODEL_OPTIONS,
  WORKERS_AI_DEFAULT_PI_MODEL,
  completeWorkersPiText,
  createWorkersPiAI,
  extractAssistantText,
  requireWorkersPiAI,
  resolveWorkersAiBinding,
  resolveWorkersAiCredentials,
} from '../workers-ai-pi'

describe('workers-ai-pi', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubEnv('CLOUDFLARE_ACCOUNT_ID', '')
    vi.stubEnv('CLOUDFLARE_API_TOKEN', '')
    vi.stubEnv('CLOUDFLARE_AI_API_KEY', '')
    vi.stubEnv('CLOUDFLARE_AI_GATEWAY_ID', '')
    vi.stubEnv('KIMIFLARE_AI_GATEWAY_ID', '')
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('resolves the AI binding from Astro locals.runtime.env.AI', async () => {
    const binding = { run: vi.fn() }
    const resolved = await resolveWorkersAiBinding({
      runtime: { env: { AI: binding } },
    })

    expect(resolved).toBe(binding)
  })

  it('returns null when Astro locals throws on runtime access and cloudflare:workers is unavailable', async () => {
    const locals = {}
    Object.defineProperty(locals, 'runtime', {
      get() {
        throw new Error('runtime getter unavailable')
      },
    })

    const resolved = await resolveWorkersAiBinding(locals)
    expect(resolved).toBeNull()
  })

  it('creates a Pi AI provider using the Worker AI binding and gateway id', async () => {
    const binding = { run: vi.fn() }
    const ai = await createWorkersPiAI({
      locals: { runtime: { env: { AI: binding } } },
      gatewayId: 'my-gateway',
    })

    expect(ai).toBe(mocks.aiInstance)
    expect(mocks.createAI).toHaveBeenCalledWith({
      binding,
      id: 'my-gateway',
    })
  })

  it('falls back to accountId and apiToken from env outside Workers', async () => {
    vi.stubEnv('CLOUDFLARE_ACCOUNT_ID', 'acct-123')
    vi.stubEnv('CLOUDFLARE_API_TOKEN', 'tok-456')
    vi.stubEnv('CLOUDFLARE_AI_GATEWAY_ID', 'gw-prod')

    expect(resolveWorkersAiCredentials()).toEqual({
      accountId: 'acct-123',
      apiToken: 'tok-456',
      gatewayId: 'gw-prod',
    })

    const ai = await createWorkersPiAI()
    expect(ai).toBe(mocks.aiInstance)
    expect(mocks.createAI).toHaveBeenCalledWith({
      accountId: 'acct-123',
      apiToken: 'tok-456',
      id: 'gw-prod',
    })
  })

  it('returns null when neither binding nor credentials are configured, and requireWorkersPiAI throws', async () => {
    await expect(createWorkersPiAI()).resolves.toBeNull()
    await expect(requireWorkersPiAI()).rejects.toThrow(
      /Cloudflare Workers AI is not configured/,
    )
  })

  it('extracts concatenated text parts from an AssistantMessage', () => {
    const text = extractAssistantText({
      content: [
        { type: 'thinking', thinking: 'internal' },
        { type: 'text', text: 'Hello ' },
        { type: 'text', text: 'Cloudflare!' },
      ],
    })

    expect(text).toBe('Hello Cloudflare!')
  })

  it('completes a prompt using the default GLM 4.7 Flash model and metadata', async () => {
    mocks.complete.mockResolvedValue({
      role: 'assistant',
      content: [{ type: 'text', text: 'Workers AI response' }],
    })

    const result = await completeWorkersPiText({
      binding: { run: vi.fn() },
      prompt: 'What is Cloudflare?',
      systemPrompt: 'Be concise.',
    })

    expect(mocks.modelFn).toHaveBeenCalledWith(
      WORKERS_AI_DEFAULT_PI_MODEL,
      WORKERS_AI_DEFAULT_MODEL_OPTIONS,
    )
    expect(mocks.complete).toHaveBeenCalledWith(
      expect.objectContaining({ id: WORKERS_AI_DEFAULT_PI_MODEL }),
      expect.objectContaining({
        systemPrompt: 'Be concise.',
        messages: [
          expect.objectContaining({
            role: 'user',
            content: 'What is Cloudflare?',
          }),
        ],
      }),
      undefined,
    )
    expect(result.text).toBe('Workers AI response')
  })
})
