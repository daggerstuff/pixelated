/** @vitest-environment node */

import { readFileSync } from 'node:fs'
import path from 'node:path'

import { experimental_AstroContainer as AstroContainer } from 'astro/container'
import { describe, expect, it } from 'vitest'

import DashboardOverviewModule from '@/components/dashboard/DashboardOverview.astro'
import type { DashboardSnapshot } from '@/lib/dashboard/read'

type RenderableComponent = Parameters<
  Awaited<ReturnType<typeof AstroContainer.create>>['renderToString']
>[0]

// The shared `*.astro` ambient declaration types components as `unknown`.
const DashboardOverview =
  DashboardOverviewModule as unknown as RenderableComponent

const pageSource = readFileSync(
  path.resolve(process.cwd(), 'apps/web/src/pages/dashboard/index.astro'),
  'utf8',
)
const overviewSource = readFileSync(
  path.resolve(
    process.cwd(),
    'apps/web/src/components/dashboard/DashboardOverview.astro',
  ),
  'utf8',
)

const FAKE_LITERALS = [
  '42',
  '18.5',
  '4.2',
  '+15%',
  'CBT Practice Session',
  'Therapy Chat Session',
  'Mindfulness Practice',
  'Active Listening',
  'Empathetic Responses',
  'CBT Techniques',
  'Trauma-Informed Care',
  '85%',
  '72%',
  '60%',
  '45%',
]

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

const populatedSnapshot: DashboardSnapshot = {
  stats: {
    sessionsThisWeek: 3,
    totalSessions: 7,
    completedSessions: 4,
    messagesCount: 12,
    messagesThisWeek: 5,
    totalPracticeMinutes: 75,
    totalPracticeHours: 1.25,
    progressScore: 57,
  },
  practice: {
    seconds: 4500,
    minutes: 75,
    hours: 1.25,
    timedSessions: 4,
    basis: 'sessions.started_at/ended_at',
  },
  progress: {
    score: 57,
    basis: 'completed_sessions_ratio',
    completedSessions: 4,
    totalSessions: 7,
  },
  recentSessions: [
    {
      id: '11111111-1111-4111-8111-111111111111',
      type: 'training',
      title: 'Training session',
      timestamp: '2027-01-15T10:30:00.000Z',
      startedAt: '2027-01-15T10:30:00.000Z',
      endedAt: '2027-01-15T11:00:00.000Z',
      state: 'active',
      messageCount: 3,
    },
  ],
  securityLevel: 'session-authenticated',
  security: {
    posture: 'session-authenticated',
    authentication: 'session',
    sessionRequired: true,
    dataStore: 'postgres',
    complianceClaims: [],
  },
}

const emptySnapshot: DashboardSnapshot = {
  stats: {
    sessionsThisWeek: 0,
    totalSessions: 0,
    completedSessions: 0,
    messagesCount: 0,
    messagesThisWeek: 0,
    totalPracticeMinutes: 0,
    totalPracticeHours: 0,
    progressScore: null,
  },
  practice: {
    seconds: 0,
    minutes: 0,
    hours: 0,
    timedSessions: 0,
    basis: 'sessions.started_at/ended_at',
  },
  progress: null,
  recentSessions: [],
  securityLevel: 'session-authenticated',
  security: {
    posture: 'session-authenticated',
    authentication: 'session',
    sessionRequired: true,
    dataStore: 'postgres',
    complianceClaims: [],
  },
}

async function render(props: Record<string, unknown>): Promise<string> {
  const container = await AstroContainer.create()
  return container.renderToString(DashboardOverview, { props })
}

describe('DashboardOverview', () => {
  it('renders real counts and recent sessions from the snapshot', async () => {
    const html = await render({
      userName: 'Fixture Trainee',
      snapshot: populatedSnapshot,
      unavailable: false,
    })
    const text = visibleText(html)

    expect(text).toContain('Welcome, Fixture')
    expect(text).toContain('Total Sessions')
    expect(text).toContain('7')
    expect(text).toContain('Practice Hours')
    expect(text).toContain('1.25')
    expect(text).toContain('Messages')
    expect(text).toContain('12')
    expect(text).toContain('Progress')
    expect(text).toContain('57%')
    expect(text).toContain('Training session')
    expect(text).toContain('3 messages')
    expect(text).toContain('2027-01-15 10:30 UTC')

    for (const literal of FAKE_LITERALS) {
      expect(text).not.toContain(literal)
    }
  })

  it('renders honest empty states when the caller has no sessions', async () => {
    const html = await render({
      userName: 'Fixture Trainee',
      snapshot: emptySnapshot,
      unavailable: false,
    })
    const text = visibleText(html)

    expect(text).toContain('No sessions yet')
    expect(text).toContain('No progress yet')
    expect(text).toContain('0')

    for (const literal of FAKE_LITERALS) {
      expect(text).not.toContain(literal)
    }
  })

  it('renders an honest unavailable state when the snapshot cannot be read', async () => {
    const html = await render({
      userName: 'Fixture Trainee',
      snapshot: null,
      unavailable: true,
    })
    const text = visibleText(html)

    expect(text).toContain('Dashboard unavailable')
    expect(text).toContain('could not be read')

    for (const literal of FAKE_LITERALS) {
      expect(text).not.toContain(literal)
    }
  })
})

describe('dashboard page', () => {
  it('redirects unauthenticated visitors and reads real Postgres data', () => {
    expect(pageSource).toContain('resolvePageSession')
    expect(pageSource).toContain('providerUnavailableResponse')
    expect(pageSource).toMatch(/Astro\.redirect\([^)]*\/login/)
    expect(pageSource).toContain('resolveInternalUserId')
    expect(pageSource).toContain('readDashboardSnapshot')
    expect(pageSource).toContain('DashboardOverview')
    expect(pageSource).not.toContain('AnalyticsCharts')
  })

  it('removes the hardcoded dashboard literals and fake data from the page sources', () => {
    for (const source of [pageSource, overviewSource]) {
      for (const literal of FAKE_LITERALS) {
        expect(source).not.toContain(literal)
      }
    }
    expect(pageSource).not.toContain('18.5')
    expect(pageSource).not.toContain('4.2')
    expect(pageSource).not.toContain('+15%')
  })
})
