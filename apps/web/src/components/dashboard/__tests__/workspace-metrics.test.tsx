/** @vitest-environment jsdom */

import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  WorkspaceAnalytics,
  WorkspaceClinicalValidity,
} from '../WorkspaceMetrics'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function respond(body: unknown, status = 200) {
  const fetch = vi.fn().mockResolvedValue(Response.json(body, { status }))
  vi.stubGlobal('fetch', fetch)
  return fetch
}

const day = {
  cohortDay: '2026-12-28',
  sessionCount: 0,
  completedSessionCount: 0,
  messageCount: 0,
  feedbackCount: 0,
  retryCount: 0,
}
const range = { startDate: '2026-12-01', endDate: '2026-12-30' }

describe('workspace analytics render', () => {
  it('renders activity from the authenticated dashboard endpoint', async () => {
    const activity = { ...day, sessionCount: 8, completedSessionCount: 3 }
    const fetch = respond({
      range,
      cohort: { ...activity, daily: [activity] },
      bias: { totalAnalyses: 2, activeAlerts: 1 },
    })

    render(<WorkspaceAnalytics />)

    const row = await screen.findByRole('row', { name: /2026-12-28 8 3/ })
    expect(row).toBeInTheDocument()
    expect(
      screen.getByRole('table', { name: 'Daily training activity' }),
    ).toBeInTheDocument()
    expect(fetch).toHaveBeenCalledWith(
      '/api/analytics/dashboard',
      expect.objectContaining({ credentials: 'same-origin' }),
    )
  })

  it('shows genuine zero counts for an empty workspace', async () => {
    respond({
      range,
      cohort: { ...day, daily: [day] },
      bias: { totalAnalyses: 0, activeAlerts: 0 },
    })
    render(<WorkspaceAnalytics />)

    expect(
      await screen.findByText(/no analytics activity recorded/i),
    ).toBeInTheDocument()
    expect(screen.getAllByText('0')).toHaveLength(7)
    expect(screen.queryByRole('table')).toBeNull()
  })

  it.each([
    [401, /sign in again/i],
    [403, /do not have access/i],
    [503, /temporarily unavailable/i],
    [200, /temporarily unavailable/i],
  ])(
    'does not render zeros for a failed or invalid response (%i)',
    async (status, message) => {
      respond({}, status)
      render(<WorkspaceAnalytics />)

      expect(await screen.findByText(message)).toBeInTheDocument()
      expect(screen.queryByText('0')).toBeNull()
    },
  )
})

describe('workspace clinical validity render', () => {
  it('renders the latest persisted job aggregate', async () => {
    const fetch = respond({
      latestRun: {
        status: 'succeeded',
        sessionCount: 4,
        scoredCount: 4,
        failedCount: 0,
        aggregate: {
          meanValidityScore: 0.625,
          classificationCounts: {
            accepted: 2,
            annotation_needed: 1,
            excluded: 1,
          },
        },
      },
    })
    render(<WorkspaceClinicalValidity />)

    expect(await screen.findByText('Run status: Completed')).toBeInTheDocument()
    expect(screen.getByText('0.625')).toBeInTheDocument()
    expect(screen.getByText('Needs annotation')).toBeInTheDocument()
    expect(fetch).toHaveBeenCalledWith(
      '/api/dashboard/clinical-validity',
      expect.objectContaining({ credentials: 'same-origin' }),
    )
  })

  it('renders an empty workspace with no validity numbers', async () => {
    respond({ latestRun: null })
    render(<WorkspaceClinicalValidity />)

    expect(
      await screen.findByText('No clinical validity runs for this workspace.'),
    ).toBeInTheDocument()
    expect(screen.queryByText(/mean validity score/i)).toBeNull()
  })

  it('renders a queued run without a score', async () => {
    respond({
      latestRun: {
        status: 'queued',
        sessionCount: 0,
        scoredCount: 0,
        failedCount: 0,
        aggregate: null,
      },
    })
    render(<WorkspaceClinicalValidity />)

    expect(await screen.findByText('Run status: Queued')).toBeInTheDocument()
    expect(screen.queryByText(/mean validity score/i)).toBeNull()
  })
})
