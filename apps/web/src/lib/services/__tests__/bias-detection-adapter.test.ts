import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  BiasServiceError,
  analyzeDemoBias,
  resolveBiasServiceConfig,
} from '../bias-detection-adapter'

const baseInput = {
  content: 'Therapist response about a client session for real analysis.',
  sessionId: 'demo-session-1',
  scenario: 'anxiety-treatment',
  therapistId: 'demo-therapist',
  demographics: {
    age: '26-35',
    gender: 'female',
    ethnicity: 'white',
    primaryLanguage: 'en',
  },
}

const flaskPayload = {
  overall_bias_score: 0.42,
  alert_level: 'warning',
  detected_biases: ['gender_bias'],
  recommendations: ['Review phrasing', 'Consider supervision'],
  layer_results: [
    {
      layer: 'fairness',
      bias_score: 0.3,
      metrics: {
        demographic_analysis: {
          representation_score: 0.7,
          underrepresented_groups: ['non-native speakers'],
        },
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
  model_version: 'bias-service-1',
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

describe('resolveBiasServiceConfig', () => {
  it('returns null when the service URL is unset or blank', () => {
    expect(resolveBiasServiceConfig({})).toBeNull()
    expect(
      resolveBiasServiceConfig({ BIAS_DETECTION_SERVICE_URL: '   ' }),
    ).toBeNull()
  })

  it('normalizes the base URL and builds candidate analyze endpoints', () => {
    expect(
      resolveBiasServiceConfig({
        BIAS_DETECTION_SERVICE_URL: 'http://127.0.0.1:18738/',
      }),
    ).toEqual({
      baseUrl: 'http://127.0.0.1:18738',
      endpoints: [
        'http://127.0.0.1:18738/api/v1/bias/analyze',
        'http://127.0.0.1:18738/api/bias-analysis/analyze',
      ],
    })

    expect(
      resolveBiasServiceConfig({
        BIAS_DETECTION_SERVICE_URL:
          'http://127.0.0.1:18738/api/v1/bias/analyze',
      }),
    ).toEqual({
      baseUrl: 'http://127.0.0.1:18738/api/v1/bias/analyze',
      endpoints: ['http://127.0.0.1:18738/api/v1/bias/analyze'],
    })
  })
})

describe('analyzeDemoBias', () => {
  it('throws BIAS_SERVICE_UNAVAILABLE without fetching when the URL is unset', async () => {
    const fetchImpl = vi.fn()

    await expect(
      analyzeDemoBias({ ...baseInput, env: {}, fetchImpl }),
    ).rejects.toMatchObject({
      code: 'BIAS_SERVICE_UNAVAILABLE',
      status: 503,
      retryAfterSeconds: '1',
    })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('calls the real service and maps its response onto the demo analysis shape', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(flaskPayload))

    const result = await analyzeDemoBias({
      ...baseInput,
      env: { BIAS_DETECTION_SERVICE_URL: 'http://127.0.0.1:18738' },
      fetchImpl,
    })

    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ]
    expect(url).toBe('http://127.0.0.1:18738/api/v1/bias/analyze')
    expect(init.method).toBe('POST')
    const body = init.body
    expect(typeof body).toBe('string')
    const sent = JSON.parse(typeof body === 'string' ? body : '') as Record<
      string,
      unknown
    >
    expect(sent['content']).toBe(baseInput.content)
    expect(sent['text']).toBe(baseInput.content)
    expect(sent['session_id']).toBe(baseInput.sessionId)
    expect(sent['therapist_id']).toBe('demo-therapist')
    expect(sent['user_id']).toBe('demo-therapist')
    expect(sent['participant_demographics']).toEqual(baseInput.demographics)

    expect(result).toMatchObject({
      sessionId: 'demo-session-1',
      overallBiasScore: 0.42,
      alertLevel: 'medium',
      detectedBiases: ['gender_bias'],
      recommendations: ['Review phrasing', 'Consider supervision'],
      counterfactualScenarios: [],
    })
    expect(result.confidence).toBeNull()
    expect(Number.isFinite(result.processingTimeMs)).toBe(true)
    expect(result.processingTimeMs).toBeGreaterThanOrEqual(0)
    expect(result.layerResults.preprocessing?.biasScore).toBe(0.3)
    expect(
      result.layerResults.preprocessing?.linguisticBias.genderBiasScore,
    ).toBe(0.5)
    expect(
      result.layerResults.preprocessing?.representationAnalysis.diversityIndex,
    ).toBe(0.7)
    expect(
      result.layerResults.preprocessing?.representationAnalysis
        .underrepresentedGroups,
    ).toEqual(['non-native speakers'])
    expect(result.layerResults.modelLevel?.biasScore).toBe(0.4)
    expect(result.layerResults.interactive?.biasScore).toBe(0.25)
    expect(
      result.layerResults.interactive?.counterfactualAnalysis.consistencyScore,
    ).toBe(0.8)
    expect(result.layerResults.evaluation).toBeNull()
    expect(JSON.stringify(result)).not.toMatch(/simulated/i)
  })

  it('maps Flask orchestrator layer results that omit a layer label', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({
        overall_bias_score: 0.35,
        alert_level: 'warning',
        detected_biases: [],
        recommendations: [],
        layer_results: [
          {
            status: 'completed',
            overall_bias_score: 0.6,
            bias_scores: [],
            dominant_bias_types: ['gender'],
            model_version: '1.0.0-ensemble',
          },
          { layer: 'preprocessing', bias_score: 0.2 },
          { layer: 'interactive', bias_score: 0.1 },
          {
            overall_bias_score: 0.45,
            gender_bias: 0.5,
            racial_bias: 0.2,
            age_bias: 0.1,
            cultural_bias: 0.3,
          },
        ],
      }),
    )

    const result = await analyzeDemoBias({
      ...baseInput,
      env: { BIAS_DETECTION_SERVICE_URL: 'http://127.0.0.1:18738' },
      fetchImpl,
    })

    expect(result.layerResults.modelLevel?.biasScore).toBe(0.6)
    expect(result.layerResults.preprocessing?.biasScore).toBe(0.2)
    expect(result.layerResults.interactive?.biasScore).toBe(0.1)
    expect(result.layerResults.evaluation).toBeNull()
    expect(
      result.layerResults.preprocessing?.linguisticBias.genderBiasScore,
    ).toBe(0.5)
  })

  it('falls back to the FastAPI analyze path when the Flask path is not found', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(new Response('not found', { status: 404 }))
      .mockResolvedValueOnce(
        jsonResponse({
          status: 'completed',
          overall_bias_score: 0.12,
          bias_scores: [],
          dominant_bias_types: [],
          recommendations: [],
          processing_time_ms: 5,
          model_version: '1.0.0-ensemble',
        }),
      )

    const result = await analyzeDemoBias({
      ...baseInput,
      env: { BIAS_DETECTION_SERVICE_URL: 'http://127.0.0.1:18738' },
      fetchImpl,
      maxRetries: 0,
    })

    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(fetchImpl.mock.calls[1]?.[0]).toBe(
      'http://127.0.0.1:18738/api/bias-analysis/analyze',
    )
    expect(result.overallBiasScore).toBe(0.12)
    expect(result.alertLevel).toBe('low')
    expect(result.confidence).toBeNull()
    expect(result.layerResults).toEqual({
      preprocessing: null,
      modelLevel: null,
      interactive: null,
      evaluation: null,
    })
  })

  it('maps network failures, upstream errors, and malformed payloads to BIAS_SERVICE_UNAVAILABLE', async () => {
    const failingFetches: Array<typeof fetch> = [
      vi.fn<typeof fetch>(async () => {
        throw new TypeError('fetch failed')
      }),
      vi.fn<typeof fetch>(
        async () => new Response('upstream error', { status: 500 }),
      ),
      vi.fn<typeof fetch>(
        async () => new Response('not json', { status: 200 }),
      ),
      vi.fn<typeof fetch>(async () => jsonResponse({ nope: true })),
      vi.fn<typeof fetch>(async () =>
        jsonResponse({ overall_bias_score: Number.NaN, alert_level: 'low' }),
      ),
    ]

    for (const fetchImpl of failingFetches) {
      await expect(
        analyzeDemoBias({
          ...baseInput,
          env: { BIAS_DETECTION_SERVICE_URL: 'http://127.0.0.1:18738' },
          fetchImpl,
          maxRetries: 0,
        }),
      ).rejects.toBeInstanceOf(BiasServiceError)
    }
  })

  it('uses an upstream confidence when the service reports one and never invents one', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({
        overall_bias_score: 0.2,
        alert_level: 'low',
        confidence: 0.91,
        layer_results: [],
        recommendations: [],
      }),
    )

    const result = await analyzeDemoBias({
      ...baseInput,
      env: { BIAS_DETECTION_SERVICE_URL: 'http://127.0.0.1:18738' },
      fetchImpl,
    })

    expect(result.confidence).toBe(0.91)
  })

  it('returns null confidence when the upstream response omits it', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({
        overall_bias_score: 0.42,
        alert_level: 'warning',
        layer_results: [
          { layer: 'fairness', bias_score: 0.3 },
          { layer: 'model_ensemble', bias_score: 0.4 },
          { layer: 'diagnostic', bias_score: 0.25 },
          { layer: 'linguistic', bias_score: 0.45, gender_bias: 0.5 },
        ],
        recommendations: [],
      }),
    )

    const result = await analyzeDemoBias({
      ...baseInput,
      env: { BIAS_DETECTION_SERVICE_URL: 'http://127.0.0.1:18738' },
      fetchImpl,
    })

    expect(result.confidence).toBeNull()
    expect(JSON.stringify(result)).not.toContain('"confidence":0.8')
  })

  it('maps FastAPI bias_scores onto the layer shape and averages their confidence', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({
        status: 'completed',
        overall_bias_score: 0.33,
        bias_scores: [
          {
            bias_type: 'gender',
            score: 0.5,
            confidence: 0.8,
            confidence_level: 'high',
            evidence: [],
            explanation: 'gender terms',
          },
          {
            bias_type: 'racial',
            score: 0.2,
            confidence: 0.6,
            confidence_level: 'medium',
            evidence: [],
            explanation: 'racial terms',
          },
          {
            bias_type: 'religious',
            score: 0.1,
            confidence: 0.7,
            confidence_level: 'medium',
            evidence: [],
            explanation: 'religious terms',
          },
        ],
        dominant_bias_types: ['gender'],
        recommendations: [],
        processing_time_ms: 5,
        model_version: '1.0.0-ensemble',
      }),
    )

    const result = await analyzeDemoBias({
      ...baseInput,
      env: { BIAS_DETECTION_SERVICE_URL: 'http://127.0.0.1:18738' },
      fetchImpl,
    })

    expect(result.confidence).toBeCloseTo(0.7, 10)
    expect(result.layerResults.preprocessing).toEqual({
      biasScore: null,
      linguisticBias: {
        genderBiasScore: 0.5,
        racialBiasScore: 0.2,
        ageBiasScore: null,
        culturalBiasScore: null,
      },
      representationAnalysis: {
        diversityIndex: null,
        underrepresentedGroups: [],
      },
    })
    expect(result.layerResults.modelLevel).toBeNull()
    expect(result.layerResults.interactive).toBeNull()
    expect(result.layerResults.evaluation).toBeNull()
  })

  it('derives confidence from model_ensemble layer bias_scores when top-level confidence is absent', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({
        overall_bias_score: 0.4,
        alert_level: 'warning',
        layer_results: [
          {
            layer: 'model_ensemble',
            overall_bias_score: 0.4,
            bias_scores: [
              { bias_type: 'gender', score: 0.4, confidence: 0.9 },
              { bias_type: 'racial', score: 0.2, confidence: 0.5 },
            ],
          },
          { layer: 'fairness', bias_score: 0.3 },
        ],
        recommendations: [],
      }),
    )

    const result = await analyzeDemoBias({
      ...baseInput,
      env: { BIAS_DETECTION_SERVICE_URL: 'http://127.0.0.1:18738' },
      fetchImpl,
    })

    expect(result.confidence).toBeCloseTo(0.7, 10)
    expect(result.layerResults.modelLevel?.biasScore).toBe(0.4)
    expect(
      result.layerResults.preprocessing?.linguisticBias.genderBiasScore,
    ).toBe(0.4)
    expect(
      result.layerResults.preprocessing?.linguisticBias.racialBiasScore,
    ).toBe(0.2)
  })

  it('represents missing layers as null and never derives fairness, representation, or HF metrics from missing scores', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({
        overall_bias_score: 0.3,
        alert_level: 'warning',
        layer_results: [
          {
            layer: 'fairness',
            bias_score: 0.3,
            metrics: {
              demographic_analysis: {
                representation_score: 0.7,
                underrepresented_groups: ['non-native speakers'],
              },
            },
          },
        ],
        recommendations: [],
      }),
    )

    const result = await analyzeDemoBias({
      ...baseInput,
      env: { BIAS_DETECTION_SERVICE_URL: 'http://127.0.0.1:18738' },
      fetchImpl,
    })

    expect(result.layerResults.modelLevel).toBeNull()
    expect(result.layerResults.interactive).toBeNull()
    expect(result.layerResults.evaluation).toBeNull()
    expect(result.layerResults.preprocessing).toEqual({
      biasScore: 0.3,
      linguisticBias: {
        genderBiasScore: null,
        racialBiasScore: null,
        ageBiasScore: null,
        culturalBiasScore: null,
      },
      representationAnalysis: {
        diversityIndex: 0.7,
        underrepresentedGroups: ['non-native speakers'],
      },
    })
    expect(JSON.stringify(result)).not.toMatch(/"biasScore":0(?=[,}])/)
  })

  it('leaves reported layer scores without reported sub-metrics as null instead of inverting them', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({
        overall_bias_score: 0.42,
        alert_level: 'warning',
        layer_results: [
          { layer: 'model_level', bias_score: 0.4 },
          { layer: 'evaluation', bias_score: 0.45 },
        ],
        recommendations: [],
      }),
    )

    const result = await analyzeDemoBias({
      ...baseInput,
      env: { BIAS_DETECTION_SERVICE_URL: 'http://127.0.0.1:18738' },
      fetchImpl,
    })

    expect(result.layerResults.modelLevel).toEqual({
      biasScore: 0.4,
      fairnessMetrics: {
        demographicParity: null,
        equalizedOdds: null,
        calibration: null,
      },
    })
    expect(result.layerResults.evaluation).toEqual({
      biasScore: 0.45,
      huggingFaceMetrics: {
        bias: null,
        stereotype: null,
        regard: { positive: null, negative: null },
      },
    })
    expect(result.layerResults.preprocessing).toBeNull()
    expect(result.layerResults.interactive).toBeNull()
  })
})
