/** @vitest-environment node */

/**
 * Rendered-output tests for the training journey view components.
 *
 * The pages themselves import `Layout`, which pulls in the UnoCSS reset through
 * Vite, so they cannot be rendered in the test container (see
 * `scaffold-faculty-review.test.ts`). The components below import no stylesheet
 * and are rendered through the real Astro pipeline, asserting the stable ids
 * and the honest empty/unavailable states the journey contract requires.
 */

import { experimental_AstroContainer as AstroContainer } from 'astro/container'
import { describe, expect, it } from 'vitest'

import AttemptHistoryModule from '../_AttemptHistory.astro'
import ClientReplyStateModule from '../_ClientReplyState.astro'
import FeedbackSummaryModule from '../_FeedbackSummary.astro'
import { parseSessionHistoryResponse } from '../_journey-data'
import { loadApprovedScenarioCatalog } from '../_scenario-catalog'
import ScenarioPickerModule from '../_ScenarioPicker.astro'
import SessionHistoryModule from '../_SessionHistory.astro'

type RenderableComponent = Parameters<
  Awaited<ReturnType<typeof AstroContainer.create>>['renderToString']
>[0]

// The shared `*.astro` ambient declaration types components as `unknown`.
const AttemptHistory = AttemptHistoryModule as RenderableComponent
const ClientReplyState = ClientReplyStateModule as RenderableComponent
const FeedbackSummary = FeedbackSummaryModule as RenderableComponent
const ScenarioPicker = ScenarioPickerModule as RenderableComponent
const SessionHistory = SessionHistoryModule as RenderableComponent

const render = async (
  component: RenderableComponent,
  props: Record<string, unknown>,
): Promise<string> => {
  const container = await AstroContainer.create()
  return container.renderToString(component, { props })
}

const historyResponse = {
  sessions: [
    {
      sessionId: '11111111-1111-4111-8111-111111111111',
      scenarioId: 'synthetic-missed-goal',
      scenarioVersion: '2.0.0',
      scenarioTitle: 'When a goal was missed',
      difficulty: 'intermediate',
      attemptNumber: 2,
      parentSessionId: '22222222-2222-4222-8222-222222222222',
      rootSessionId: '22222222-2222-4222-8222-222222222222',
      isLatestAttempt: true,
      state: 'active',
      createdAt: '2026-12-29T10:00:00.000Z',
      startedAt: null,
      endedAt: null,
    },
  ],
  attemptGroups: [
    {
      rootSessionId: '22222222-2222-4222-8222-222222222222',
      scenarioId: 'synthetic-missed-goal',
      scenarioVersion: '2.0.0',
      scenarioTitle: 'When a goal was missed',
      attemptCount: 2,
      latestAttemptNumber: 2,
      attempts: [
        {
          sessionId: '22222222-2222-4222-8222-222222222222',
          attemptNumber: 1,
          parentSessionId: null,
          isLatestAttempt: false,
          state: 'completed',
          createdAt: '2026-12-28T10:00:00.000Z',
        },
        {
          sessionId: '11111111-1111-4111-8111-111111111111',
          attemptNumber: 2,
          parentSessionId: '22222222-2222-4222-8222-222222222222',
          isLatestAttempt: true,
          state: 'active',
          createdAt: '2026-12-29T10:00:00.000Z',
        },
      ],
    },
  ],
}

describe('ScenarioPicker', () => {
  it('renders the three approved scenarios with difficulty and disclaimer', async () => {
    const html = await render(ScenarioPicker, {
      catalog: loadApprovedScenarioCatalog(),
      canCreate: true,
    })

    expect(html).toContain('id="scenario-list"')
    for (const id of [
      'synthetic-meeting-discomfort',
      'synthetic-missed-goal',
      'synthetic-asking-help',
    ]) {
      expect(html).toContain(`id="scenario-option-${id}"`)
      expect(html).toContain(`value="${id}"`)
    }
    expect(html).toContain('Discomfort in a team meeting')
    expect(html).toContain('When a goal was missed')
    expect(html).toContain('Asking for help')
    expect(html).toContain('beginner')
    expect(html).toContain('intermediate')
    expect(html).toContain('advanced')
    expect(html).toContain(
      'Synthetic training content for educational practice only',
    )
    expect(html).toContain('id="create-session"')
    expect(html).toContain('action="/training/sessions/new"')
    expect(html).toContain('href="/training/scenarios"')
    expect(html).toContain('href="/training/sessions/new"')
    expect(html).not.toContain('scenario-catalog-not-approved')
  })

  it('renders the fail-closed blocker and no scenarios when the catalog is unapproved', async () => {
    const html = await render(ScenarioPicker, {
      catalog: loadApprovedScenarioCatalog(null),
      canCreate: true,
    })

    expect(html).toContain('scenario-catalog-not-approved')
    expect(html).toContain('The approved scenario catalog could not be loaded')
    expect(html).not.toContain('id="scenario-option-')
    expect(html).not.toContain('id="create-session"')
  })

  it('omits the create control for callers who cannot create sessions', async () => {
    const html = await render(ScenarioPicker, {
      catalog: loadApprovedScenarioCatalog(),
      canCreate: false,
    })

    expect(html).not.toContain('id="create-session"')
    expect(html).toContain('trainee account')
  })
})

describe('SessionHistory', () => {
  it('renders attempt-grouped rows with links to each attempt', async () => {
    const html = await render(SessionHistory, {
      history: historyResponse,
      unavailable: false,
    })

    expect(html).toContain('id="session-history"')
    expect(html).toContain('When a goal was missed')
    expect(html).toContain(
      'id="session-row-22222222-2222-4222-8222-222222222222"',
    )
    expect(html).toContain(
      'id="session-row-11111111-1111-4111-8111-111111111111"',
    )
    expect(html).toContain(
      '/training/session/11111111-1111-4111-8111-111111111111',
    )
    expect(html).toContain('Attempt 2')
    expect(html).not.toContain('No training sessions yet')
  })

  it.each([
    [null, 'Training session'],
    ['retired-scenario', 'retired-scenario'],
  ])(
    'renders history with a legacy scenario ID of %s',
    async (scenarioId, label) => {
      const sessionId = '00000000-0000-4000-8000-000000000001'
      const scenario = {
        scenarioId,
        scenarioVersion: null,
        scenarioTitle: null,
      }
      const attempt = {
        sessionId,
        attemptNumber: 1,
        parentSessionId: null,
        isLatestAttempt: true,
        state: 'completed',
        createdAt: '2026-12-28T10:00:00.000Z',
      }
      const history = parseSessionHistoryResponse({
        sessions: [
          ...historyResponse.sessions,
          {
            ...attempt,
            ...scenario,
            rootSessionId: sessionId,
            difficulty: null,
            startedAt: null,
            endedAt: null,
          },
        ],
        attemptGroups: [
          ...historyResponse.attemptGroups,
          {
            ...scenario,
            rootSessionId: sessionId,
            attemptCount: 1,
            latestAttemptNumber: 1,
            attempts: [attempt],
          },
        ],
      })

      const html = await render(SessionHistory, { history })

      expect(html).toContain('id="session-history"')
      expect(html).toContain('When a goal was missed')
      expect(html).toContain(
        'id="session-row-11111111-1111-4111-8111-111111111111"',
      )
      expect(html).toContain(`href="/training/session/${sessionId}"`)
      expect(html).toMatch(new RegExp(`>\\s*${label}\\s*</h3>`))
      expect(html).not.toContain('id="session-history-unavailable"')
    },
  )

  it('renders an honest empty state for a fresh account', async () => {
    const html = await render(SessionHistory, {
      history: { sessions: [], attemptGroups: [] },
      unavailable: false,
    })

    expect(html).toContain('id="session-history-empty"')
    expect(html).toContain('No training sessions yet')
    expect(html).not.toContain('id="session-row-')
  })

  it('renders an honest unavailable state instead of inventing rows', async () => {
    const html = await render(SessionHistory, {
      history: null,
      unavailable: true,
    })

    expect(html).toContain('id="session-history-unavailable"')
    expect(html).toContain('Session history is temporarily unavailable')
    expect(html).toContain('Retry loading session history')
    expect(html).not.toContain('id="session-row-')
  })
})

describe('AttemptHistory', () => {
  it('renders the attempt badge and links to every attempt in the chain', async () => {
    const html = await render(AttemptHistory, {
      attempts: [
        {
          sessionId: '22222222-2222-4222-8222-222222222222',
          attemptNumber: 1,
          parentSessionId: null,
          isCurrent: false,
          state: 'completed',
          createdAt: '2026-12-28T10:00:00.000Z',
        },
        {
          sessionId: '11111111-1111-4111-8111-111111111111',
          attemptNumber: 2,
          parentSessionId: '22222222-2222-4222-8222-222222222222',
          isCurrent: true,
          state: 'active',
          createdAt: '2026-12-29T10:00:00.000Z',
        },
      ],
      currentSessionId: '11111111-1111-4111-8111-111111111111',
    })

    expect(html).toContain('id="attempt-badge"')
    expect(html).toContain('Attempt 2')
    expect(html).toContain('id="attempt-history"')
    expect(html).toContain('aria-current="page"')
    expect(html).toContain(
      '/training/session/22222222-2222-4222-8222-222222222222',
    )
    expect(html).toContain(
      '/training/session/11111111-1111-4111-8111-111111111111',
    )
  })
})

describe('FeedbackSummary', () => {
  it('renders an honest empty slot when no feedback is stored', async () => {
    const html = await render(FeedbackSummary, {
      summary: { count: 0, latest: null },
    })

    expect(html).toContain('id="feedback-panel"')
    expect(html).toContain(
      'No feedback has been requested for this session yet.',
    )
  })

  it('renders the stored feedback summary with cited turns', async () => {
    const html = await render(FeedbackSummary, {
      summary: {
        count: 1,
        latest: {
          id: '33333333-3333-4333-8333-333333333333',
          authorRole: 'faculty',
          rubricVersion: '2026.12.1',
          citedTurnIds: ['44444444-4444-4444-8444-444444444444'],
          comments: 'Strong open question.',
          createdAt: '2026-12-29T11:00:00.000Z',
        },
      },
    })

    expect(html).toContain('2026.12.1')
    expect(html).toContain('1 cited turn')
    expect(html).toContain('Strong open question.')
  })
})

describe('ClientReplyState', () => {
  it('discloses that client replies are scripted, not a live model', async () => {
    const html = await render(ClientReplyState, {
      scenarioTitle: 'When a goal was missed',
    })

    expect(html).toContain('id="client-reply-state"')
    expect(html).toContain('scripted')
    expect(html).toContain('When a goal was missed')
    expect(html).not.toMatch(/not approved|awaiting the approved/i)
  })
})
