/** @vitest-environment jsdom */

import { readFileSync } from 'node:fs'
import path from 'node:path'

import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { ConversionDashboard } from '@/components/analytics/ConversionDashboard'
import AnalyticsDashboard from '@/components/chat/AnalyticsDashboardReact'

function readRepoFile(relativePath: string): string {
  return readFileSync(path.resolve(process.cwd(), relativePath), 'utf8')
}

const analyticsPageSource = readRepoFile(
  'apps/web/src/pages/analytics/index.astro',
)
const analyticsDashboardSource = readRepoFile(
  'apps/web/src/components/chat/AnalyticsDashboardReact.tsx',
)
const conversionDashboardSource = readRepoFile(
  'apps/web/src/components/analytics/ConversionDashboard.tsx',
)
const privacyDashboardSource = readRepoFile(
  'apps/web/src/components/analytics/PrivacyDashboard.tsx',
)
const combinedAnalyticsSources = `${analyticsPageSource}\n${analyticsDashboardSource}\n${conversionDashboardSource}`

const HARDCODED_SERIES = '[12, 19, 15, 22, 24, 28]'

afterEach(() => {
  cleanup()
})

beforeEach(() => {
  window.localStorage.clear()
})

describe('analytics pages are honest', () => {
  it('mounts workspace analytics on the authenticated page with no fabricated data', () => {
    expect(analyticsPageSource).toContain('<WorkspaceAnalytics client:load />')
    expect(analyticsPageSource).toContain('resolvePageSession')
    expect(analyticsPageSource).toMatch(/Astro\.redirect\([^)]*\/login/)
    expect(combinedAnalyticsSources).not.toContain(HARDCODED_SERIES)

    for (const literal of [
      'mockTopics',
      'mockInterventions',
      'mockEmotionData',
      'Mockup rate',
      'pageViews',
      '0.42',
      '(item.messageIndex % 7)',
      'conversionRate',
    ]) {
      expect(combinedAnalyticsSources).not.toContain(literal)
    }
  })

  it('renders an explicit empty state in AnalyticsDashboardReact when no messages exist', () => {
    render(
      <AnalyticsDashboard
        messages={[]}
        securityLevel="maximum"
        encryptionEnabled
        scenario="analytics"
      />,
    )

    expect(screen.getByText(/analytics data unavailable/i)).toBeInTheDocument()
    expect(screen.queryByText(/mock/i)).toBeNull()
  })

  it('renders an explicit empty conversion state with no fabricated series', async () => {
    render(<ConversionDashboard />)

    await waitFor(() =>
      expect(
        screen.getAllByText(/No conversion data available/i).length,
      ).toBeGreaterThan(0),
    )
    expect(screen.queryByText(/Conversion Rate:/i)).toBeNull()
    expect(screen.queryByText(/\$300/)).toBeNull()
  })

  it('keeps PrivacyDashboard clock reads out of server render to avoid hydration mismatch', () => {
    expect(privacyDashboardSource).not.toContain(
      'useState<Date | null>(() => new Date())',
    )
    expect(privacyDashboardSource).toContain('useState<Date | null>(null)')
  })
})
