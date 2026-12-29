import type { APIRoute } from 'astro'

import { createLLMService } from '@/lib/ai/AIService'
import type { AIMessage, AIServiceOptions } from '@/lib/ai/AIService'
import { getCurrentUser } from '@/lib/auth'
import { AIRepository } from '@/lib/db/ai/repository'
import { DocumentationSystem as DocumentationService } from '@/lib/documentation/DocumentationSystem'
import { createBuildSafeLogger } from '@/lib/logging/build-safe-logger'

const logger = createBuildSafeLogger('documentation-api')
const RETRY_AFTER_SECONDS = '60'

function resolveSafeLlmBaseUrl(): string | undefined {
  return (
    process.env['LLM_BASE_URL'] ??
    process.env['LLM_API_URL'] ??
    process.env['OPENAI_BASE_URL'] ??
    'https://api.openai.com/v1'
  )
}

function buildDocumentationService(): DocumentationService {
  const baseAiService = createLLMService({
    apiKey: process.env['LLM_API_KEY'] ?? '',
    baseUrl: resolveSafeLlmBaseUrl(),
  })
  const aiService = {
    ...baseAiService,
    getModelInfo: () => ({
      id: 'documentation-model',
      name: 'Documentation Model',
      provider: 'llm',
      capabilities: ['chat'],
      contextWindow: 2048,
      maxTokens: 1024,
    }),
    generateCompletion: async (
      messages: AIMessage[],
      options: AIServiceOptions | undefined,
    ) => {
      const result = await baseAiService.generateCompletion(messages, options)
      if ('id' in result) {
        return result
      }
      return {
        id: 'completion',
        created: Date.now(),
        model: 'documentation-model',
        choices: [
          {
            message: {
              role: 'assistant' as const,
              content: result.content,
            },
            finishReason: 'stop' as const,
          },
        ],
        usage: result.usage ?? {
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
        },
        provider: 'llm',
        content: result.content,
      } as import('@/lib/ai/models/ai-types').AICompletion
    },
  }

  return new DocumentationService(new AIRepository(), aiService)
}

interface GenerateDocRequestBody {
  section?: string
  options?: Parameters<DocumentationService['generateDocumentation']>[1]
}

export const POST: APIRoute = async ({ request }) => {
  try {
    // Authenticate request
    const user = await getCurrentUser(request)
    if (!user) {
      return new Response(
        JSON.stringify({
          error: 'Unauthorized',
          message: 'You must be authenticated to access this endpoint',
        }),
        {
          status: 401,
          headers: {
            'Content-Type': 'application/json',
          },
        },
      )
    }

    // Check admin permission
    if (user.role !== 'admin') {
      return new Response(
        JSON.stringify({
          error: 'Forbidden',
          message: 'You do not have permission to generate documentation',
        }),
        {
          status: 403,
          headers: {
            'Content-Type': 'application/json',
          },
        },
      )
    }

    if (!process.env['LLM_API_KEY']?.trim()) {
      return new Response(
        JSON.stringify({
          error: 'Documentation generation is unavailable',
          code: 'LLM_NOT_CONFIGURED',
          message: 'LLM_API_KEY is not configured',
        }),
        {
          status: 503,
          headers: {
            'Content-Type': 'application/json',
            'Retry-After': RETRY_AFTER_SECONDS,
          },
        },
      )
    }

    // Parse request body
    const body = (await request.json()) as GenerateDocRequestBody
    const { section, options } = body

    if (!section) {
      return new Response(
        JSON.stringify({
          error: 'Bad Request',
          message: 'section parameter is required',
        }),
        {
          status: 400,
          headers: {
            'Content-Type': 'application/json',
          },
        },
      )
    }

    // Generate documentation
    const documentationService = buildDocumentationService()
    const result = await documentationService.generateDocumentation(
      section,
      options,
    )

    return new Response(JSON.stringify(result), {
      status: 200,
      headers: {
        'Content-Type': 'application/json',
      },
    })
  } catch (error: unknown) {
    logger.error('Error generating documentation:', error)

    return new Response(
      JSON.stringify({
        error: 'Internal Server Error',
        message: error instanceof Error ? error.message : 'Unknown error',
      }),
      {
        status: 500,
        headers: {
          'Content-Type': 'application/json',
        },
      },
    )
  }
}
