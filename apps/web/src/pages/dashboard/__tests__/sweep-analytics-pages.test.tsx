/** @vitest-environment jsdom */

import { readFileSync } from 'node:fs'
import path from 'node:path'

import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import EmotionDimensionalAnalysis from '@/components/dashboard/EmotionDimensionalAnalysis'

function readRepoFile(relativePath: string): string {
  return readFileSync(path.resolve(process.cwd(), relativePath), 'utf8')
}

const clinicalValiditySource = readRepoFile(
  'apps/web/src/pages/dashboard/clinical-validity.astro',
)
const agentMonitorSource = readRepoFile(
  'apps/web/src/pages/dashboard/agent-monitor.astro',
)
const dimensionalPageSource = readRepoFile(
  'apps/web/src/pages/dashboard/emotions/dimensional-analysis.astro',
)
const dimensionalComponentSource = readRepoFile(
  'apps/web/src/components/dashboard/EmotionDimensionalAnalysis.tsx',
)

const USER_ID = '00000000-0000-4000-8000-0000000000a1'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('swept analytics pages', () => {
  it('mounts clinical validity on an authenticated page without mock pass rates', () => {
    expect(clinicalValiditySource).toContain(
      '<WorkspaceClinicalValidity client:load />',
    )
    expect(clinicalValiditySource).toContain('resolvePageSession')
    expect(clinicalValiditySource).toContain(
      '/login?redirect=/dashboard/clinical-validity',
    )

    for (const literal of [
      'mockData',
      'passRate: 0.72',
      'scoreDistribution',
      'queueDepth: 14',
      'weeklyTrend',
      '1,247',
      '+2.1%',
      '+1.5%',
      '+42',
      'degradation',
      'Showing mock data',
    ]) {
      expect(clinicalValiditySource).not.toContain(literal)
    }
  })

  it('requires auth on agent-monitor and renders an unavailable state instead of polling', () => {
    expect(agentMonitorSource).toContain('resolvePageSession')
    expect(agentMonitorSource).toContain('providerUnavailableResponse')
    expect(agentMonitorSource).toMatch(
      /Astro\.redirect\([^)]*\/login\?redirect=\/dashboard\/agent-monitor/,
    )
    expect(agentMonitorSource).toContain('agent-monitor-unavailable')
    expect(agentMonitorSource).not.toContain('AgentMonitorDemo')
    expect(agentMonitorSource).not.toContain('setInterval')
    expect(agentMonitorSource).not.toContain('fetch(')
  })

  it('removes injected mock data from dimensional analysis and calls the real emotions API', () => {
    expect(dimensionalPageSource).toContain('resolvePageSession')
    expect(dimensionalPageSource).toContain('EmotionDimensionalAnalysis')
    expect(dimensionalComponentSource).toContain('/api/emotions/dimensional')
    expect(dimensionalComponentSource).not.toContain(
      'Mock data for demonstration',
    )
    expect(dimensionalComponentSource).not.toContain('2024-01-15')
    expect(dimensionalComponentSource).not.toContain('valence: 0.7')
    expect(dimensionalComponentSource).not.toContain('setTimeout(')
  })
})

describe('EmotionDimensionalAnalysis honest states', () => {
  it('renders an explicit empty state when the emotions API returns no points', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            data: [],
            meta: { totalCount: 0, available: true },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      ),
    )

    render(<EmotionDimensionalAnalysis userId={USER_ID} />)

    await waitFor(() =>
      expect(
        screen.getByText(/No dimensional emotion data available/i),
      ).toBeInTheDocument(),
    )
    expect(screen.queryByText(/joy/i)).toBeNull()
    expect(screen.queryByText(/2024/)).toBeNull()
  })

  it('renders an explicit unavailable state when the emotions store is unavailable', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            data: [],
            meta: { totalCount: 0, available: false },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      ),
    )

    render(<EmotionDimensionalAnalysis userId={USER_ID} />)

    await waitFor(() =>
      expect(
        screen.getByText(/Dimensional emotion data unavailable/i),
      ).toBeInTheDocument(),
    )
  })

  it('renders real API points when present', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            data: [
              {
                timestamp: 1767000000000,
                dimensions: { valence: 0.4, arousal: 0.5, dominance: 0.6 },
                mappedEmotion: 'positive',
              },
            ],
            meta: { totalCount: 1, available: true },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      ),
    )

    render(<EmotionDimensionalAnalysis userId={USER_ID} />)

    await waitFor(() =>
      expect(screen.getAllByText(/positive/i).length).toBeGreaterThan(0),
    )
    expect(screen.queryByText(/joy/i)).toBeNull()
  })
})
