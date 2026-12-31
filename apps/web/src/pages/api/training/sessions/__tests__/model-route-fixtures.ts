import { vi } from 'vitest'

export const TRAINING_MODEL_NAME = 'training-double'
export const TRAINING_MODEL_ENDPOINT =
  'http://127.0.0.1:18736/v1/chat/completions'
export const TRAINING_MODEL_REPLY =
  'I could use a moment to think about what feels hardest.'

const MODEL_ENV: Record<string, string> = {
  TRAINING_LLM_BASE_URL: 'http://127.0.0.1:18736/v1',
  TRAINING_LLM_API_KEY: 'fixture-key',
  TRAINING_LLM_MODEL: TRAINING_MODEL_NAME,
  LLM_BASE_URL: '',
  LLM_API_KEY: '',
  LLM_DEFAULT_MODEL: '',
}

const EMPTY_MODEL_ENV: Record<string, string> = {
  TRAINING_LLM_BASE_URL: '',
  TRAINING_LLM_API_KEY: '',
  TRAINING_LLM_MODEL: '',
  LLM_BASE_URL: '',
  LLM_API_KEY: '',
  LLM_DEFAULT_MODEL: '',
}

export const configureTrainingModelEnv = (): void => {
  for (const [key, value] of Object.entries(MODEL_ENV)) {
    vi.stubEnv(key, value)
  }
}

export const clearTrainingModelEnv = (): void => {
  for (const [key, value] of Object.entries(EMPTY_MODEL_ENV)) {
    vi.stubEnv(key, value)
  }
}

export const restoreTrainingModelEnv = (): void => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
}

export const modelCompletionResponse = (
  completionContent = JSON.stringify({ content: TRAINING_MODEL_REPLY }),
): Response =>
  new Response(
    JSON.stringify({
      choices: [{ message: { content: completionContent } }],
    }),
    {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    },
  )

export const createTrainingModelFetch = (
  completionContent?: string,
): ReturnType<typeof vi.fn> =>
  vi.fn(async () => modelCompletionResponse(completionContent))
