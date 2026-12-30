// API endpoint for bias detection analysis backed by the real bias service

import { randomUUID } from 'node:crypto'

import type { APIRoute } from 'astro'

import {
  BiasServiceError,
  analyzeDemoBias,
  resolveBiasServiceConfig,
} from '../../../../lib/services/bias-detection-adapter'
import type { SessionData } from '../../../../lib/types/bias-detection'

const DEMOGRAPHIC_FIELDS = [
  'age',
  'gender',
  'ethnicity',
  'primaryLanguage',
] as const

const jsonHeaders = {
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store',
} as const

const jsonResponse = (
  body: unknown,
  status: number,
  headers?: Record<string, string>,
) =>
  new Response(JSON.stringify(body), {
    status,
    headers: headers ? { ...jsonHeaders, ...headers } : jsonHeaders,
  })

const badRequest = (error: string) => jsonResponse({ error }, 400)

const readDemographics = (
  value: unknown,
): SessionData['demographics'] | null => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null
  }
  const record = value as Record<string, unknown>
  const demographics: Partial<SessionData['demographics']> = {}
  for (const field of DEMOGRAPHIC_FIELDS) {
    const fieldValue = record[field]
    if (typeof fieldValue !== 'string' || fieldValue.trim().length === 0) {
      return null
    }
    demographics[field] = fieldValue.trim()
  }
  return demographics as SessionData['demographics']
}

const optionalString = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim().length > 0
    ? value.trim()
    : undefined

export const POST: APIRoute = async ({ request }) => {
  let body: unknown
  try {
    body = await request.json()
  } catch {
    return badRequest('Request body must be valid JSON')
  }

  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return badRequest('Request body must be a JSON object')
  }
  const payload = body as Record<string, unknown>

  const content =
    typeof payload['content'] === 'string' ? payload['content'] : ''
  if (content.trim().length === 0) {
    return badRequest(
      'Missing required fields: content and demographics are required',
    )
  }
  if (content.length < 10) {
    return badRequest('Content must be at least 10 characters long')
  }
  if (content.length > 10000) {
    return badRequest('Content must be less than 10,000 characters')
  }

  const demographics = readDemographics(payload['demographics'])
  if (!demographics) {
    return badRequest(
      'demographics must include age, gender, ethnicity, and primaryLanguage',
    )
  }

  const sessionId = optionalString(payload['sessionId']) ?? randomUUID()
  const scenario = optionalString(payload['scenario'])
  const therapistId = optionalString(payload['therapistId'])

  try {
    const result = await analyzeDemoBias({
      content,
      sessionId,
      scenario,
      therapistId,
      demographics,
    })

    return jsonResponse(
      {
        success: true,
        analysis: {
          sessionId: result.sessionId,
          timestamp: result.analyzedAt,
          overallBiasScore: result.overallBiasScore,
          alertLevel: result.alertLevel,
          confidence: result.confidence,
          layerResults: result.layerResults,
          recommendations: result.recommendations,
          demographics,
        },
        counterfactualScenarios: result.counterfactualScenarios,
        historicalComparison: null,
        processingTime: result.processingTimeMs,
        metadata: {
          version: '2.0.0',
          analysisType: 'enhanced-bias-detection',
          source: 'bias-detection-service',
          timestamp: result.analyzedAt,
        },
      },
      200,
    )
  } catch (error: unknown) {
    if (error instanceof BiasServiceError) {
      return jsonResponse(
        {
          error: error.message,
          code: error.code,
        },
        503,
        { 'Retry-After': error.retryAfterSeconds },
      )
    }
    return jsonResponse({ error: 'Bias analysis request failed' }, 500)
  }
}

// GET endpoint for service info and configuration status
export const GET: APIRoute = async () => {
  const configured = resolveBiasServiceConfig(process.env) !== null

  return jsonResponse(
    {
      service: 'Bias Detection Analysis API',
      version: '2.0.0',
      configured,
      status: configured ? 'configured' : 'unavailable',
      endpoints: {
        analyze: 'POST /api/demos/bias-detection/analyze',
        presets: 'GET /api/demos/bias-detection/presets',
        export: 'POST /api/demos/bias-detection/export',
      },
      capabilities: [
        'Multi-dimensional bias analysis via the bias detection service',
        'Counterfactual scenario mapping when supplied by the service',
        'Layer-level bias scores and recommendations from the service',
      ],
      limits: {
        maxContentLength: 10000,
        minContentLength: 10,
      },
    },
    200,
  )
}
