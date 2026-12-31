import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, describe, expect, it, vi } from 'vitest'

import * as demoAnalyze from '../analyze'

type Handler = (context: unknown) => Response | Promise<Response>

const routeDir = dirname(dirname(fileURLToPath(import.meta.url)))
const adapterPath = join(
  routeDir,
  '../../../../lib/services/bias-detection-adapter.ts',
)

async function invoke(
  method: string,
  body?: unknown,
  rawBody?: string,
): Promise<Response> {
  const handler = (demoAnalyze as Record<string, unknown>)[method] as
    | Handler
    | undefined
  expect(handler).toBeTypeOf('function')
  const url = new URL('http://localhost/api/demos/bias-detection/analyze')
  const init: RequestInit = { method, headers: {} }
  if (rawBody !== undefined) {
    init.body = rawBody
    ;(init.headers as Record<string, string>)['Content-Type'] =
      'application/json'
  } else if (body !== undefined) {
    init.body = JSON.stringify(body)
    ;(init.headers as Record<string, string>)['Content-Type'] =
      'application/json'
  }
  return (handler as Handler)({
    request: new Request(url.toString(), init),
    url,
  })
}

const validBody = {
  content: 'Therapist response about a client session for real analysis.',
  demographics: {
    age: '26-35',
    gender: 'female',
    ethnicity: 'white',
    primaryLanguage: 'en',
  },
  scenario: 'anxiety-treatment',
  sessionId: 'demo-session-1',
  therapistId: 'demo-therapist',
}

const servicePayload = {
  overall_bias_score: 0.42,
  alert_level: 'warning',
  detected_biases: ['gender_bias'],
  recommendations: ['Review phrasing', 'Consider supervision'],
  layer_results: [
    {
      layer: 'fairness',
      bias_score: 0.3,
      metrics: {
        demographic_analysis: { representation_score: 0.7 },
      },
    },
    { layer: 'model_ensemble', bias_score: 0.4 },
    {
      layer: 'diagnostic',
      bias_score: 0.25,
      metrics: { interaction_patterns: { pattern_consistency: 0.8 } },
    },
    {
      layer: 'linguistic',
      bias_score: 0.45,
      overall_bias_score: 0.45,
      gender_bias: 0.5,
      racial_bias: 0.2,
      age_bias: 0.1,
      cultural_bias: 0.3,
    },
  ],
  processing_time_ms: 17,
}

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('POST /api/demos/bias-detection/analyze', () => {
  it('validates the request before calling the bias service', async () => {
    const fetchImpl = vi.fn()
    vi.stubGlobal('fetch', fetchImpl)
    vi.stubEnv('BIAS_DETECTION_SERVICE_URL', '')

    for (const body of [
      {},
      { content: 'too short', demographics: validBody.demographics },
      { content: validBody.content },
      {
        content: validBody.content,
        demographics: { age: '26-35' },
      },
    ]) {
      const response = await invoke('POST', body)
      expect(response.status).toBe(400)
      expect(response.headers.get('Cache-Control')).toBe('no-store')
    }

    const invalidJson = await invoke('POST', undefined, '{not-json')
    expect(invalidJson.status).toBe(400)
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('returns 503 BIAS_SERVICE_UNAVAILABLE when the service URL is unset', async () => {
    const fetchImpl = vi.fn()
    vi.stubGlobal('fetch', fetchImpl)
    vi.stubEnv('BIAS_DETECTION_SERVICE_URL', '')

    const response = await invoke('POST', validBody)

    expect(response.status).toBe(503)
    expect(response.headers.get('Retry-After')).toBe('1')
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    const body = (await response.json()) as Record<string, unknown>
    expect(body['code']).toBe('BIAS_SERVICE_UNAVAILABLE')
    expect(body).not.toHaveProperty('simulated')
    expect(body).not.toHaveProperty('analysis')
    expect(JSON.stringify(body)).not.toMatch(/simulated/i)
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('returns 503 when the configured service is unreachable instead of a neutral fallback', async () => {
    vi.stubEnv('BIAS_DETECTION_SERVICE_URL', 'http://127.0.0.1:18738')
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('fetch failed')
      }),
    )

    const response = await invoke('POST', validBody)

    expect(response.status).toBe(503)
    expect(response.headers.get('Retry-After')).toBe('1')
    const body = (await response.json()) as Record<string, unknown>
    expect(body['code']).toBe('BIAS_SERVICE_UNAVAILABLE')
    expect(body).not.toHaveProperty('analysis')
    expect(JSON.stringify(body)).not.toMatch(/simulated/i)
  })

  it('returns the real mapped analysis with no simulated or fabricated fields', async () => {
    vi.stubEnv('BIAS_DETECTION_SERVICE_URL', 'http://127.0.0.1:18738')
    const fetchImpl = vi.fn(async () => jsonResponse(servicePayload))
    vi.stubGlobal('fetch', fetchImpl)

    const response = await invoke('POST', validBody)

    expect(response.status).toBe(200)
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    const body = (await response.json()) as {
      success: boolean
      analysis: Record<string, unknown> & {
        layerResults: Record<string, unknown>
      }
      counterfactualScenarios: unknown[]
      historicalComparison: unknown
      processingTime: number
      metadata: Record<string, unknown>
    }

    expect(body.success).toBe(true)
    expect(body).not.toHaveProperty('simulated')
    expect(JSON.stringify(body)).not.toMatch(/simulated/i)
    expect(body.analysis['sessionId']).toBe('demo-session-1')
    expect(body.analysis['overallBiasScore']).toBe(0.42)
    expect(body.analysis['alertLevel']).toBe('medium')
    expect(body.analysis['confidence']).toBeNull()
    expect(typeof body.analysis['timestamp']).toBe('string')
    expect(Number.isNaN(Date.parse(body.analysis['timestamp'] as string))).toBe(
      false,
    )
    expect(body.analysis['recommendations']).toEqual([
      'Review phrasing',
      'Consider supervision',
    ])
    expect(body.analysis['demographics']).toEqual(validBody.demographics)
    expect(body.counterfactualScenarios).toEqual([])
    expect(body.historicalComparison).toBeNull()
    expect(Number.isFinite(body.processingTime)).toBe(true)
    expect(body.processingTime).toBeGreaterThanOrEqual(0)
    expect(body.metadata['source']).toBe('bias-detection-service')

    const fetchMock = fetchImpl as unknown as {
      mock: { calls: Array<[string, RequestInit]> }
    }
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      'http://127.0.0.1:18738/api/v1/bias/analyze',
    )
    const sentBody = fetchMock.mock.calls[0]?.[1]?.body
    expect(typeof sentBody).toBe('string')
    const sent = JSON.parse(
      typeof sentBody === 'string' ? sentBody : '',
    ) as Record<string, unknown>
    expect(sent['content']).toBe(validBody.content)
    expect(sent['session_id']).toBe('demo-session-1')
    expect(sent['therapist_id']).toBe('demo-therapist')
  })

  it('returns null confidence and null missing layers when the Flask response omits them', async () => {
    vi.stubEnv('BIAS_DETECTION_SERVICE_URL', 'http://127.0.0.1:18738')
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse({
          overall_bias_score: 0.3,
          alert_level: 'warning',
          layer_results: [
            {
              layer: 'fairness',
              bias_score: 0.3,
              metrics: {
                demographic_analysis: { representation_score: 0.7 },
              },
            },
          ],
          recommendations: [],
        }),
      ),
    )

    const response = await invoke('POST', validBody)
    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      analysis: {
        confidence: number | null
        layerResults: Record<string, unknown>
      }
    }

    expect(body.analysis.confidence).toBeNull()
    expect(body.analysis.layerResults['modelLevel']).toBeNull()
    expect(body.analysis.layerResults['interactive']).toBeNull()
    expect(body.analysis.layerResults['evaluation']).toBeNull()
    expect(body.analysis.layerResults['preprocessing']).toEqual({
      biasScore: 0.3,
      linguisticBias: {
        genderBiasScore: null,
        racialBiasScore: null,
        ageBiasScore: null,
        culturalBiasScore: null,
      },
      representationAnalysis: {
        diversityIndex: 0.7,
        underrepresentedGroups: [],
      },
    })
  })

  it('maps FastAPI bias_scores onto the layer shape and uses their real confidence', async () => {
    vi.stubEnv('BIAS_DETECTION_SERVICE_URL', 'http://127.0.0.1:18738')
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse({
          status: 'completed',
          overall_bias_score: 0.33,
          bias_scores: [
            { bias_type: 'gender', score: 0.5, confidence: 0.8 },
            { bias_type: 'age', score: 0.2, confidence: 0.6 },
          ],
          dominant_bias_types: ['gender'],
          recommendations: [],
          processing_time_ms: 4,
          model_version: '1.0.0-ensemble',
        }),
      ),
    )

    const response = await invoke('POST', validBody)
    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      analysis: {
        confidence: number | null
        layerResults: Record<string, unknown>
      }
    }

    expect(body.analysis.confidence).toBeCloseTo(0.7, 10)
    expect(body.analysis.layerResults['preprocessing']).toEqual({
      biasScore: null,
      linguisticBias: {
        genderBiasScore: 0.5,
        racialBiasScore: null,
        ageBiasScore: 0.2,
        culturalBiasScore: null,
      },
      representationAnalysis: {
        diversityIndex: null,
        underrepresentedGroups: [],
      },
    })
    expect(body.analysis.layerResults['modelLevel']).toBeNull()
    expect(body.analysis.layerResults['interactive']).toBeNull()
    expect(body.analysis.layerResults['evaluation']).toBeNull()
  })

  it('generates a cryptographic session id when the request omits one', async () => {
    vi.stubEnv('BIAS_DETECTION_SERVICE_URL', 'http://127.0.0.1:18738')
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse(servicePayload)),
    )

    const { sessionId: _sessionId, ...bodyWithoutSession } = validBody
    const response = await invoke('POST', bodyWithoutSession)
    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      analysis: { sessionId: string }
    }
    expect(body.analysis.sessionId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    )
  })

  it('keeps the route and adapter free of random or simulated logic', () => {
    const routeSource = readFileSync(join(routeDir, 'analyze.ts'), 'utf8')
    const adapterSource = readFileSync(adapterPath, 'utf8')

    for (const source of [routeSource, adapterSource]) {
      expect(source).not.toMatch(/Math\.random/)
      expect(source).not.toMatch(/simulated/i)
    }
    expect(routeSource).not.toMatch(/demo-helpers/)
    expect(routeSource).not.toMatch(
      /generateCounterfactualScenarios|generateHistoricalComparison|calculateBiasFactors/,
    )
  })
})

describe('GET /api/demos/bias-detection/analyze', () => {
  it('returns service info without simulated data and reports configuration honestly', async () => {
    vi.stubEnv('BIAS_DETECTION_SERVICE_URL', '')

    const unconfigured = await invoke('GET')
    expect(unconfigured.status).toBe(200)
    const unconfiguredBody = (await unconfigured.json()) as Record<
      string,
      unknown
    >
    expect(unconfiguredBody).not.toHaveProperty('simulated')
    expect(unconfiguredBody['configured']).toBe(false)
    expect(unconfiguredBody['status']).toBe('unavailable')
    expect(JSON.stringify(unconfiguredBody)).not.toMatch(/simulated/i)

    vi.stubEnv('BIAS_DETECTION_SERVICE_URL', 'http://127.0.0.1:18738')
    const configured = await invoke('GET')
    expect(configured.status).toBe(200)
    const configuredBody = (await configured.json()) as Record<string, unknown>
    expect(configuredBody['configured']).toBe(true)
    expect(configuredBody['status']).toBe('configured')
    expect(configuredBody).not.toHaveProperty('simulated')
  })
})

describe('demo bias websocket removal', () => {
  it('no longer ships a websocket endpoint file', () => {
    expect(existsSync(join(routeDir, 'websocket.ts'))).toBe(false)
  })
})
