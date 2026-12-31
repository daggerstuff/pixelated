/** @vitest-environment node */

import { readFileSync } from 'node:fs'
import path from 'node:path'

import { experimental_AstroContainer as AstroContainer } from 'astro/container'
import { describe, expect, it, vi } from 'vitest'

import TemporalAnalysisViewModule from '@/components/client/TemporalAnalysisView.astro'
import BiasDetectionOverviewModule from '@/components/dashboard/BiasDetectionOverview.astro'
import type {
  ClientEmotionObservation,
  ClientTemporalProfile,
  ClientTemporalSession,
} from '@/lib/client/temporal-analysis'
import type { BiasDetectionSummary } from '@/lib/dashboard/bias-detection'
import TrainingSessionModule from '@/pages/training-session.astro'

const { resolvePageSession } = vi.hoisted(() => ({
  resolvePageSession: vi.fn(),
}))
vi.mock('@/lib/auth/session', () => ({ resolvePageSession }))

type RenderableComponent = Parameters<
  Awaited<ReturnType<typeof AstroContainer.create>>['renderToString']
>[0]

// The shared `*.astro` ambient declaration types components as `unknown`.
const BiasDetectionOverview =
  BiasDetectionOverviewModule as unknown as RenderableComponent
const TemporalAnalysisView =
  TemporalAnalysisViewModule as unknown as RenderableComponent

function readRepoFile(relativePath: string): string {
  return readFileSync(path.resolve(process.cwd(), relativePath), 'utf8')
}

const HTML_ENTITIES: Record<string, string> = {
  '&amp;': '&',
  '&#39;': "'",
  '&quot;': '"',
  '&lt;': '<',
  '&gt;': '>',
}

function visibleText(html: string): string {
  return html
    .replace(/<script[^>]*>[\s\S]*?<\/script[^>]*>/gi, ' ')
    .replace(/<style[^>]*>[\s\S]*?<\/style[^>]*>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(
      /&(?:amp|#39|quot|lt|gt);/g,
      (entity) => HTML_ENTITIES[entity] ?? entity,
    )
    .replace(/\s+/g, ' ')
    .trim()
}

async function render(
  Component: RenderableComponent,
  props: Record<string, unknown>,
): Promise<string> {
  const container = await AstroContainer.create()
  return container.renderToString(Component, { props })
}

const biasPageSource = readRepoFile(
  'apps/web/src/pages/dashboard/bias-detection.astro',
)
const biasOverviewSource = readRepoFile(
  'apps/web/src/components/dashboard/BiasDetectionOverview.astro',
)
const trainingSessionSource = readRepoFile(
  'apps/web/src/pages/training-session.astro',
)
const temporalPageSource = readRepoFile(
  'apps/web/src/pages/client/[clientId]/temporal-analysis.astro',
)
const temporalViewSource = readRepoFile(
  'apps/web/src/components/client/TemporalAnalysisView.astro',
)

const BIAS_FORBIDDEN_LITERALS = [
  'SAMPLE DATA',
  'DEMO ONLY',
  '99.7',
  '1,247',
  '23.4%',
  '+12%',
  '-5%',
  '+0.2%',
  'system-uptime',
  'Performance Trends',
  'Loading recent analyses',
  'Sample values',
  'SYSTEM HEALTHY',
  'Interactive performance charts loading',
]

const populatedSummary: BiasDetectionSummary = {
  metrics: {
    'total-sessions': 4,
    'avg-bias-score': '31.5%',
    'active-alerts': 2,
    'data-window-hours': 42.5,
  },
  recentAnalyses: [
    {
      sessionId: '11111111-1111-4111-8111-111111111111',
      biasScore: 0.62,
      alertLevel: 'high',
      timestamp: '2026-12-29T10:00:00.000Z',
      sessionType: 'anxiety-treatment',
    },
  ],
  activeAlerts: [
    {
      id: '22222222-2222-4222-8222-222222222222',
      title: 'High bias detected',
      description: 'Bias analysis flagged a high alert',
      severity: 'high',
      timestamp: '2026-12-29T10:00:00.000Z',
    },
  ],
  timestamp: '2026-12-29T12:00:00.000Z',
}

const emptySummary: BiasDetectionSummary = {
  metrics: {
    'total-sessions': 0,
    'avg-bias-score': '0.0%',
    'active-alerts': 0,
    'data-window-hours': 0,
  },
  recentAnalyses: [],
  activeAlerts: [],
  timestamp: '2026-12-29T12:00:00.000Z',
}

describe('BiasDetectionOverview', () => {
  it('renders real bias_analyses metrics and recent records without sample labels', async () => {
    const html = await render(BiasDetectionOverview, {
      summary: populatedSummary,
      unavailable: false,
    })
    const text = visibleText(html)

    expect(text).toContain('Bias Detection Dashboard')
    expect(text).toContain('4')
    expect(text).toContain('31.5%')
    expect(text).toContain('2')
    expect(text).toContain('42.5 h')
    expect(text).toContain('anxiety-treatment')
    expect(text).toContain('62.0%')
    expect(text).toContain('2026-12-29 10:00 UTC')
    expect(text).toContain('High bias detected')

    for (const literal of BIAS_FORBIDDEN_LITERALS) {
      expect(text).not.toContain(literal)
    }
  })

  it('renders an explicit empty state when no bias analyses exist', async () => {
    const html = await render(BiasDetectionOverview, {
      summary: emptySummary,
      unavailable: false,
    })
    const text = visibleText(html)

    expect(text).toContain('No bias analyses yet')
    expect(text).toContain('No bias analyses recorded for this workspace.')
    expect(text).toContain('No active alerts')
    expect(text).toContain('0')

    for (const literal of BIAS_FORBIDDEN_LITERALS) {
      expect(text).not.toContain(literal)
    }
  })

  it('renders an honest unavailable state when the summary cannot be read', async () => {
    const html = await render(BiasDetectionOverview, {
      summary: null,
      unavailable: true,
    })
    const text = visibleText(html)

    expect(text).toContain('Bias detection data unavailable')
    expect(text).toContain('No placeholder metrics')

    for (const literal of BIAS_FORBIDDEN_LITERALS) {
      expect(text).not.toContain(literal)
    }
  })
})

describe('bias-detection dashboard page', () => {
  it('requires auth and reads the real workspace summary', () => {
    expect(biasPageSource).toContain('resolvePageSession')
    expect(biasPageSource).toContain('providerUnavailableResponse')
    expect(biasPageSource).toMatch(/Astro\.redirect\([^)]*\/login/)
    expect(biasPageSource).toContain('readBiasDetectionSummary')
    expect(biasPageSource).toContain('BiasDetectionOverview')
    expect(biasPageSource).not.toContain(
      '/api/dashboard/bias-detection/summary',
    )
  })

  it('removes sample labels, hardcoded values, and uptime randomization', () => {
    for (const source of [biasPageSource, biasOverviewSource]) {
      for (const literal of BIAS_FORBIDDEN_LITERALS) {
        expect(source).not.toContain(literal)
      }
      expect(source).not.toMatch(/Math\.random/)
      expect(source).not.toMatch(/setInterval/)
    }
  })
})

describe('legacy training-session page', () => {
  it.each([
    { session: null, target: '/login' },
    { session: { user: { id: 'trainee' } }, target: '/training' },
  ])(
    'redirects to $target with a private 302 response',
    async ({ session, target }) => {
      resolvePageSession.mockResolvedValueOnce({
        session,
        providerUnavailable: false,
      })
      const container = await AstroContainer.create()
      const response = await container.renderToResponse(
        TrainingSessionModule as RenderableComponent,
        { request: new Request('http://localhost/training-session') },
      )
      expect(response.status).toBe(302)
      expect(response.headers.get('Location')).toBe(target)
      expect(response.headers.get('Cache-Control')).toBe('private, no-store')
    },
  )

  it('keeps the provider outage response retryable', async () => {
    resolvePageSession.mockResolvedValueOnce({
      session: null,
      providerUnavailable: true,
    })
    const container = await AstroContainer.create()
    const response = await container.renderToResponse(
      TrainingSessionModule as RenderableComponent,
      { request: new Request('http://localhost/training-session') },
    )
    expect(response.status).toBe(503)
    expect(response.headers.get('Retry-After')).toBe('30')
  })

  it('has no legacy page content', () => {
    expect(trainingSessionSource).not.toContain('410')
    expect(trainingSessionSource).not.toContain('TrainingSessionComponent')
    expect(trainingSessionSource).not.toContain('demo-therapist')
    expect(trainingSessionSource).not.toContain('mock-client-response')
  })
})

const clientProfile: ClientTemporalProfile = {
  id: '33333333-3333-4333-8333-333333333333',
  name: 'Synthetic Client',
  email: 'client@example.invalid',
  avatar: null,
}

const clientSessions: ClientTemporalSession[] = [
  {
    id: '44444444-4444-4444-8444-444444444444',
    clientId: clientProfile.id,
    therapistId: '00000000-0000-4000-8000-0000000000a1',
    startTime: '2026-12-29T09:00:00.000Z',
    status: 'completed',
    title: 'Intake session',
  },
]

const clientEmotions: ClientEmotionObservation[] = [
  {
    id: '55555555-5555-4555-8555-555555555555',
    primaryEmotion: 'calm',
    valence: 0.4,
    arousal: 0.2,
    dominance: 0.5,
    confidence: 0.8,
    createdAt: '2026-12-29T09:30:00.000Z',
  },
]

const TEMPORAL_FORBIDDEN_LITERALS = [
  'Jane Doe',
  'jane.doe@example.com',
  'session-1',
  'Session 1',
  'placeholderData',
  'Anxiety levels show',
  'Mindfulness Techniques',
  'Cognitive Behavioral Therapy',
  'Exposure Therapy',
  'Weekly pattern of increased anxiety',
]

describe('TemporalAnalysisView', () => {
  it('renders the real client, sessions, and audio emotion observations', async () => {
    const html = await render(TemporalAnalysisView, {
      client: clientProfile,
      sessions: clientSessions,
      emotions: clientEmotions,
    })
    const text = visibleText(html)

    expect(text).toContain('Synthetic Client')
    expect(text).toContain('client@example.invalid')
    expect(text).toContain('Intake session')
    expect(text).toContain('calm')
    expect(text).toContain('0.40')
    expect(text).toContain('0.80')
    expect(text).toContain('2026-12-29 09:30 UTC')

    for (const literal of TEMPORAL_FORBIDDEN_LITERALS) {
      expect(text).not.toContain(literal)
    }
  })

  it('renders an explicit empty state when the client has no sessions or emotions', async () => {
    const html = await render(TemporalAnalysisView, {
      client: clientProfile,
      sessions: [],
      emotions: [],
    })
    const text = visibleText(html)

    expect(text).toContain('No temporal analysis data yet')
    expect(text).toContain('No sessions found')

    for (const literal of TEMPORAL_FORBIDDEN_LITERALS) {
      expect(text).not.toContain(literal)
    }
  })
})

describe('client temporal-analysis page', () => {
  it('queries real client data and removes placeholder PHI', () => {
    expect(temporalPageSource).toContain('resolvePageSession')
    expect(temporalPageSource).toContain('providerUnavailableResponse')
    expect(temporalPageSource).toMatch(/Astro\.redirect\([^)]*\/login/)
    expect(temporalPageSource).toContain('readClientTemporalAnalysis')
    expect(temporalPageSource).toContain('TemporalAnalysisView')

    for (const source of [temporalPageSource, temporalViewSource]) {
      for (const literal of TEMPORAL_FORBIDDEN_LITERALS) {
        expect(source).not.toContain(literal)
      }
      expect(source).not.toContain('/img/avatars/')
      expect(source).not.toContain('DynamicEmotionTemporalAnalysisChart')
      expect(source).not.toContain('For demo purposes')
    }
  })
})
