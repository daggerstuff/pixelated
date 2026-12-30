/** @vitest-environment node */

import { readFileSync } from 'node:fs'
import path from 'node:path'

import { describe, expect, it } from 'vitest'

function readRepoFile(relativePath: string): string {
  return readFileSync(path.resolve(process.cwd(), relativePath), 'utf8')
}

const pageSource = readRepoFile('apps/web/src/pages/demo/bias-detection.astro')
const interfaceSource = readRepoFile(
  'apps/web/src/components/demos/bias-detection/EnhancedBiasDetectionInterface.tsx',
)
const presetSelectorSource = readRepoFile(
  'apps/web/src/components/demos/bias-detection/PresetScenarioSelector.tsx',
)

describe('/demo/bias-detection page', () => {
  it('mounts the real bias interface and removes the legacy random demo script', () => {
    expect(pageSource).toContain('EnhancedBiasDetectionInterface')
    expect(pageSource).toContain('client:load')
    expect(pageSource).not.toContain('/api/bias-analysis/analyze')
    expect(pageSource).not.toMatch(/Math\.random/)
    expect(pageSource).not.toContain('BiasDetectionDemo')
    expect(pageSource).not.toContain('generateCounterfactualScenarios')
    expect(pageSource).not.toContain('generateHistoricalComparison')
    expect(pageSource).not.toContain('transformProductionResponse')
    expect(pageSource).not.toContain('startRealTimeUpdates')
    expect(pageSource).not.toContain('initializeDashboard')
    expect(pageSource).not.toContain('setInterval')
  })

  it('contains no fabricated dashboard metrics, alert copy, or demo-only claims', () => {
    const fakeLiterals = [
      '247',
      '0.23',
      '98%',
      '95%',
      'system-health',
      'total-analyses',
      'avg-bias-score',
      'active-alerts',
      'Unusual Data Access Pattern Detected',
      'Failed Login Attempts',
      'DEMO DATA ONLY',
      '200+ cultural patterns',
      'AI BIAS DETECTION ACTIVE',
      'REAL-TIME',
    ]

    for (const literal of fakeLiterals) {
      expect(pageSource).not.toContain(literal)
    }
  })

  it('uses the real analyze endpoint with therapistId and an honest 503 unavailable state', () => {
    expect(interfaceSource).toContain("'/api/demos/bias-detection/analyze'")
    expect(interfaceSource).toContain('therapistId: DEMO_THERAPIST_ID')
    expect(interfaceSource).toContain(
      "const DEMO_THERAPIST_ID = 'demo-therapist'",
    )
    expect(interfaceSource).toContain('role="alert"')
    expect(interfaceSource).toContain(
      'Bias detection service is unavailable. Try again later.',
    )
    expect(interfaceSource).not.toMatch(/Math\.random/)
    expect(interfaceSource).not.toMatch(
      /calculateBiasFactors|generateCounterfactualScenarios|generateHistoricalComparison|generateRecommendations/,
    )
  })

  it('labels preset scenario buttons with their real names and keeps filter ids unique', () => {
    expect(presetSelectorSource).toContain(
      'aria-label={`Select scenario: ${scenario.name}`}',
    )
    expect(presetSelectorSource).not.toContain("scenario['title']")
    expect(presetSelectorSource).toContain('id="preset-risk-level-filter"')
    expect(interfaceSource).toContain('id="risk-level-filter"')
  })
})
