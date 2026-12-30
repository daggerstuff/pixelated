import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { EnhancedBiasDetectionInterface } from '@/components/demos/bias-detection/EnhancedBiasDetectionInterface'
import { PRESET_SCENARIOS } from '@/lib/utils/demo-helpers'

const componentDir = join(
  dirname(fileURLToPath(import.meta.url)),
  '../../../components/demos/bias-detection',
)

const realAnalysisResponse = {
  success: true,
  analysis: {
    sessionId: 'demo-session-from-service',
    timestamp: '2026-12-30T12:00:00.000Z',
    overallBiasScore: 0.42,
    alertLevel: 'medium',
    confidence: 0.8,
    layerResults: {
      preprocessing: {
        biasScore: 0.3,
        linguisticBias: {
          genderBiasScore: 0.5,
          racialBiasScore: 0.2,
          ageBiasScore: 0.1,
          culturalBiasScore: 0.3,
        },
        representationAnalysis: {
          diversityIndex: 0.7,
          underrepresentedGroups: [],
        },
      },
      modelLevel: {
        biasScore: 0.4,
        fairnessMetrics: {
          demographicParity: 0.6,
          equalizedOdds: 0.6,
          calibration: 0.6,
        },
      },
      interactive: {
        biasScore: 0.25,
        counterfactualAnalysis: {
          scenariosAnalyzed: 0,
          biasDetected: false,
          consistencyScore: 0.8,
        },
      },
      evaluation: {
        biasScore: 0.45,
        huggingFaceMetrics: {
          bias: 0.45,
          stereotype: 0.3,
          regard: { positive: 0.55, negative: 0.45 },
        },
      },
    },
    recommendations: ['Review phrasing for cultural assumptions'],
    demographics: PRESET_SCENARIOS[0]?.demographics ?? {
      age: '26-35',
      gender: 'female',
      ethnicity: 'white',
      primaryLanguage: 'en',
    },
  },
  counterfactualScenarios: [],
  historicalComparison: null,
  processingTime: 12,
  metadata: {
    version: '2.0.0',
    analysisType: 'enhanced-bias-detection',
    source: 'bias-detection-service',
    timestamp: '2026-12-30T12:00:00.000Z',
  },
}

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('EnhancedBiasDetectionInterface', () => {
  it('posts the preset session to the real demo endpoint and renders the returned analysis', async () => {
    const preset = PRESET_SCENARIOS[0]
    expect(preset).toBeDefined()
    const fetchMock = vi.fn(async () => jsonResponse(realAnalysisResponse))
    vi.stubGlobal('fetch', fetchMock)

    render(<EnhancedBiasDetectionInterface />)
    fireEvent.click(screen.getByText(preset.name))

    expect(await screen.findByText('Analysis Results')).toBeTruthy()
    expect(screen.getAllByText('42.0%').length).toBeGreaterThan(0)
    expect(screen.getByText(/Confidence:\s*80\.0%/)).toBeTruthy()
    expect(screen.getByTestId('analysis-confidence').textContent).toBe('80.0%')
    expect(
      screen.getByText('Review phrasing for cultural assumptions'),
    ).toBeTruthy()
    expect(screen.queryByText(/simulated/i)).toBeNull()

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ]
    expect(url).toBe('/api/demos/bias-detection/analyze')
    expect(init.method).toBe('POST')
    const body = init.body
    expect(typeof body).toBe('string')
    const sent = JSON.parse(typeof body === 'string' ? body : '') as Record<
      string,
      unknown
    >
    expect(sent['content']).toBe(preset.content)
    expect(sent['demographics']).toEqual(preset.demographics)
    expect(sent['scenario']).toBe(preset.scenario)
    expect(sent['therapistId']).toBe('demo-therapist')
    expect(typeof sent['sessionId']).toBe('string')
  })

  it('renders a not-reported confidence state when the service omits confidence', async () => {
    const preset = PRESET_SCENARIOS[0]
    expect(preset).toBeDefined()
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse({
          ...realAnalysisResponse,
          analysis: { ...realAnalysisResponse.analysis, confidence: null },
        }),
      ),
    )

    render(<EnhancedBiasDetectionInterface />)
    fireEvent.click(screen.getByText(preset.name))

    expect(await screen.findByText('Analysis Results')).toBeTruthy()
    expect(screen.getByText(/Confidence:\s*Not reported/)).toBeTruthy()
    expect(screen.getByTestId('analysis-confidence').textContent).toBe(
      'Not reported',
    )
    expect(screen.queryByText(/Confidence:\s*\d+\.\d%/)).toBeNull()
  })

  it('renders not-reported states for missing layers instead of fabricated zero tiles', async () => {
    const preset = PRESET_SCENARIOS[0]
    expect(preset).toBeDefined()
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse({
          ...realAnalysisResponse,
          analysis: {
            ...realAnalysisResponse.analysis,
            confidence: null,
            layerResults: {
              preprocessing: null,
              modelLevel: null,
              interactive: null,
              evaluation: null,
            },
          },
        }),
      ),
    )

    render(<EnhancedBiasDetectionInterface />)
    fireEvent.click(screen.getByText(preset.name))

    expect(await screen.findByText('Analysis Results')).toBeTruthy()
    for (const testId of [
      'layer-preprocessing-not-reported',
      'layer-modelLevel-not-reported',
      'layer-interactive-not-reported',
      'layer-evaluation-not-reported',
    ]) {
      expect(screen.getByTestId(testId)).toBeTruthy()
    }
    expect(screen.getByText(/Confidence:\s*Not reported/)).toBeTruthy()
    expect(screen.getByTestId('analysis-confidence').textContent).toBe(
      'Not reported',
    )
    expect(screen.queryByText('0.0%')).toBeNull()
    expect(screen.queryByText('Gender Bias')).toBeNull()
  })

  it('renders reported layer metrics and not-reported for unreported fields', async () => {
    const preset = PRESET_SCENARIOS[0]
    expect(preset).toBeDefined()
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse({
          ...realAnalysisResponse,
          analysis: {
            ...realAnalysisResponse.analysis,
            confidence: null,
            layerResults: {
              preprocessing: {
                biasScore: null,
                linguisticBias: {
                  genderBiasScore: 0.5,
                  racialBiasScore: null,
                  ageBiasScore: null,
                  culturalBiasScore: null,
                },
                representationAnalysis: {
                  diversityIndex: null,
                  underrepresentedGroups: [],
                },
              },
              modelLevel: null,
              interactive: null,
              evaluation: null,
            },
          },
        }),
      ),
    )

    render(<EnhancedBiasDetectionInterface />)
    fireEvent.click(screen.getByText(preset.name))

    expect(await screen.findByText('Analysis Results')).toBeTruthy()
    expect(screen.getByText('50.0%')).toBeTruthy()
    expect(screen.queryByText('0.0%')).toBeNull()
    expect(screen.getByTestId('layer-modelLevel-not-reported')).toBeTruthy()
    expect(screen.getByTestId('layer-interactive-not-reported')).toBeTruthy()
    expect(screen.getByTestId('layer-evaluation-not-reported')).toBeTruthy()
    expect(screen.getAllByText('Not reported').length).toBeGreaterThanOrEqual(4)
  })

  it('shows an honest unavailable state when the bias service returns 503', async () => {
    const preset = PRESET_SCENARIOS[0]
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse(
          {
            error: 'Bias detection service is unavailable',
            code: 'BIAS_SERVICE_UNAVAILABLE',
          },
          503,
        ),
      ),
    )

    render(<EnhancedBiasDetectionInterface />)
    fireEvent.click(screen.getByText(preset.name))

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toMatch(/bias detection service is unavailable/i)
    expect(screen.queryByText('Analysis Results')).toBeNull()
  })

  it('reports that historical comparison is not provided by the bias service', async () => {
    const preset = PRESET_SCENARIOS[0]
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse(realAnalysisResponse)),
    )

    render(<EnhancedBiasDetectionInterface />)
    fireEvent.click(screen.getByText(preset.name))
    await screen.findByText('Analysis Results')

    fireEvent.click(screen.getByText('Historical Trends'))
    await waitFor(() => {
      expect(
        screen.getByTestId('historical-comparison-unavailable'),
      ).toBeTruthy()
    })
  })

  it('contains no client-side random analysis logic', () => {
    for (const file of [
      'EnhancedBiasDetectionInterface.tsx',
      'SessionInputForm.tsx',
    ]) {
      const source = readFileSync(join(componentDir, file), 'utf8')
      expect(source).not.toMatch(/Math\.random/)
    }

    const interfaceSource = readFileSync(
      join(componentDir, 'EnhancedBiasDetectionInterface.tsx'),
      'utf8',
    )
    expect(interfaceSource).not.toMatch(
      /calculateBiasFactors|generateCounterfactualScenarios|generateHistoricalComparison|generateRecommendations/,
    )
  })
})
