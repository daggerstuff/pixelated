import { z } from 'zod'

// Deployment tooling often emits blank values for optional env vars. Treat
// empty/whitespace-only strings as unset so optional URLs validate and
// optional credentials resolve to undefined instead of an empty string.
const blankToUndefined = (value: unknown): unknown => {
  if (typeof value !== 'string') return value
  return value.trim().length === 0 ? undefined : value
}

const optionalString = () =>
  z.preprocess(blankToUndefined, z.string().optional())
const optionalUrl = () => z.preprocess(blankToUndefined, z.url().optional())

export const aiEnvSchema = z.object({
  // AI Provider APIs
  OPENAI_API_KEY: optionalString(),
  OPENAI_BASE_URL: optionalUrl(),
  ANTHROPIC_API_KEY: optionalString(),
  LLM_API_KEY: optionalString(),
  LLM_BASE_URL: optionalUrl(),
  LLM_API_URL: optionalUrl(),
  JIGSAWSTACK_API_KEY: optionalString(),
  GOOGLE_API_KEY: optionalString(),
  REPLICATE_API_TOKEN: optionalString(),

  // Neon AI Gateway (free during beta)
  NEON_AI_GATEWAY_TOKEN: optionalString(),
  NEON_AI_GATEWAY_BASE_URL: optionalUrl(),

  // Default LLM model — env-configurable for Neon or any OpenAI-compatible provider
  LLM_DEFAULT_MODEL: optionalString(),
  LLM_PRIMARY_MODEL: optionalString(),
  LLM_SECONDARY_MODEL: optionalString(),

  // Training model client (falls back to the LLM_* values above)
  TRAINING_LLM_BASE_URL: optionalUrl(),
  TRAINING_LLM_API_KEY: optionalString(),
  TRAINING_LLM_MODEL: optionalString(),

  // Azure OpenAI
  AZURE_OPENAI_API_KEY: optionalString(),
  AZURE_OPENAI_ENDPOINT: optionalUrl(),
  AZURE_OPENAI_API_VERSION: optionalString(),
  AZURE_OPENAI_DEPLOYMENT_NAME: optionalString(),

  // MentalHealthAI
  // MentalHealthAI runs on Cloudflare Workers AI.
  CLOUDFLARE_ACCOUNT_ID: optionalString(),
  CLOUDFLARE_AI_API_KEY: optionalString(),
  MENTAL_HEALTH_AI_DEFAULT_MODEL_TIER: z.enum(['7B', '13B']).optional(),
  MENTAL_HEALTH_AI_ENABLE_PYTHON_BRIDGE: z
    .string()
    .transform((val: string) => val === 'true')
    .optional(),
  MENTAL_HEALTH_AI_PYTHON_BRIDGE_SCRIPT_PATH: optionalString(),

  // AI Microservice (PIX-3926)
  AI_SERVICE_URL: optionalUrl(),
  AI_SERVICE_API_KEY: optionalString(),
})
