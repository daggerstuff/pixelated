/** @vitest-environment node */

/**
 * Faculty review UI (VAL-FACULTY-004, VAL-FACULTY-005).
 *
 * The faculty review surface reads real workspace sessions through the faculty
 * API, renders the selected transcript (trainee + client turns), and posts
 * faculty feedback. The old scaffold blocker copy is gone; a non-faculty caller
 * gets an explicit denied view with HTTP 403.
 *
 * Astro pages that import `Layout` cannot be rendered in the test container
 * (see `journey-ui-render.test.ts`), so the page control flow is covered by
 * structural assertions over its source while the extracted components are
 * rendered through the real Astro pipeline and the data parsers are exercised
 * directly.
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { experimental_AstroContainer as AstroContainer } from 'astro/container'
import { describe, expect, it } from 'vitest'

import {
  facultyFeedbackStatusLabel,
  parseFacultySessionListResponse,
  parseFacultyTranscriptResponse,
} from '../_faculty-review'
import FacultyFeedbackFormModule from '../_FacultyFeedbackForm.astro'
import FacultyReviewPanelModule from '../_FacultyReviewPanel.astro'
import FacultySessionListModule from '../_FacultySessionList.astro'
import FacultyTranscriptModule from '../_FacultyTranscript.astro'

type RenderableComponent = Parameters<
  Awaited<ReturnType<typeof AstroContainer.create>>['renderToString']
>[0]

// The shared `*.astro` ambient declaration types components as `unknown`.
const FacultyFeedbackForm = FacultyFeedbackFormModule as RenderableComponent
const FacultyReviewPanel = FacultyReviewPanelModule as RenderableComponent
const FacultySessionList = FacultySessionListModule as RenderableComponent
const FacultyTranscript = FacultyTranscriptModule as RenderableComponent

const readFile = (relativePath: string): string =>
  readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), 'utf8')

const render = async (
  component: RenderableComponent,
  props: Record<string, unknown>,
): Promise<string> => {
  const container = await AstroContainer.create()
  return container.renderToString(component, { props })
}

const moduleSource = readFile('../_faculty-review.ts')
const panelComponent = readFile('../_FacultyReviewPanel.astro')
const reviewPage = readFile('../faculty-review/index.astro')
const sessionPage = readFile('../session/[sessionId].astro')
const indexPage = readFile('../index.astro')
const sessionListComponent = readFile('../_FacultySessionList.astro')
const transcriptComponent = readFile('../_FacultyTranscript.astro')
const feedbackFormComponent = readFile('../_FacultyFeedbackForm.astro')

const SESSION_ID = '11111111-1111-4111-8111-111111111111'
const TRAINEE_ID = '22222222-2222-4222-8222-222222222222'
const CLIENT_TURN_ID = '33333333-3333-4333-8333-333333333333'
const TRAINEE_TURN_ID = '44444444-4444-4444-8444-444444444444'
const FEEDBACK_ID = '55555555-5555-4555-8555-555555555555'

const listPayload = {
  count: 2,
  sessions: [
    {
      sessionId: SESSION_ID,
      traineeId: TRAINEE_ID,
      traineeName: 'Fixture Trainee',
      scenarioId: 'synthetic-missed-goal',
      scenarioVersion: '2.0.0',
      scenarioTitle: 'When a goal was missed',
      difficulty: 'intermediate',
      attemptNumber: 2,
      parentSessionId: null,
      state: 'active',
      createdAt: '2026-12-29T10:00:00.000Z',
      feedbackStatus: 'faculty',
      feedback: {
        count: 1,
        systemCount: 0,
        facultyCount: 1,
        latestAt: '2026-12-29T11:00:00.000Z',
      },
    },
    {
      sessionId: '66666666-6666-4666-8666-666666666666',
      traineeId: TRAINEE_ID,
      traineeName: null,
      scenarioId: null,
      scenarioVersion: null,
      scenarioTitle: null,
      difficulty: null,
      attemptNumber: 1,
      parentSessionId: null,
      state: 'active',
      createdAt: '2026-12-28T10:00:00.000Z',
      feedbackStatus: 'none',
      feedback: { count: 0, systemCount: 0, facultyCount: 0, latestAt: null },
    },
  ],
}

const facultyFeedback = {
  id: FEEDBACK_ID,
  sessionId: SESSION_ID,
  authorRole: 'faculty',
  authorUserId: '77777777-7777-4777-8777-777777777777',
  transcriptRevisionHash: 'a'.repeat(64),
  rubricVersion: 'faculty-review-v1',
  dimensions: [
    {
      id: 'reflection',
      label: 'Reflection',
      description: 'Reflects the client feeling.',
      score: 2,
      maxScore: 3,
      weight: 1,
      weightedScore: 0.6667,
      matchedIndicators: ['stuck'],
      citedTurnIds: [TRAINEE_TURN_ID],
    },
  ],
  citedTurnIds: [TRAINEE_TURN_ID],
  comments: 'Faculty review note.',
  createdAt: '2026-12-29T11:00:00.000Z',
}

const transcriptPayload = {
  sessionId: SESSION_ID,
  traineeId: TRAINEE_ID,
  traineeName: 'Fixture Trainee',
  scenarioId: 'synthetic-missed-goal',
  scenarioVersion: '2.0.0',
  scenario: {
    id: 'synthetic-missed-goal',
    version: '2.0.0',
    title: 'When a goal was missed',
    difficulty: 'intermediate',
    description: null,
    disclaimer: 'Synthetic training content for educational practice only',
    contentClass: 'synthetic-training-only',
    clinicalClaim: false,
    approval: null,
  },
  attemptNumber: 2,
  parentSessionId: null,
  rootSessionId: SESSION_ID,
  state: 'active',
  createdAt: '2026-12-29T10:00:00.000Z',
  messages: [
    {
      id: CLIENT_TURN_ID,
      content: 'I said I would finish the project by Friday, and I did not.',
      authorRole: 'client',
      scenarioTurnIndex: 0,
      replyRuleId: null,
      createdAt: '2026-12-29T10:00:00.000Z',
    },
    {
      id: TRAINEE_TURN_ID,
      content: 'It sounds like you feel stuck.',
      authorRole: 'trainee',
      scenarioTurnIndex: 0,
      replyRuleId: null,
      createdAt: '2026-12-29T10:01:00.000Z',
    },
  ],
  feedback: [facultyFeedback],
  systemFeedback: [],
  feedbackSummary: { count: 1, latest: facultyFeedback },
}

describe('faculty review data parsers', () => {
  it('parses the workspace session list, including nullable legacy scenario metadata', () => {
    const parsed = parseFacultySessionListResponse(listPayload)

    expect(parsed).not.toBeNull()
    expect(parsed?.sessions).toHaveLength(2)
    expect(parsed?.sessions[0]).toMatchObject({
      sessionId: SESSION_ID,
      traineeName: 'Fixture Trainee',
      scenarioTitle: 'When a goal was missed',
      attemptNumber: 2,
      feedbackStatus: 'faculty',
    })
    expect(parsed?.sessions[1]).toMatchObject({
      sessionId: '66666666-6666-4666-8666-666666666666',
      scenarioId: null,
      scenarioTitle: null,
      feedbackStatus: 'none',
    })
  })

  it('rejects malformed session list payloads instead of inventing rows', () => {
    expect(parseFacultySessionListResponse(null)).toBeNull()
    expect(parseFacultySessionListResponse({ sessions: 'nope' })).toBeNull()
    expect(
      parseFacultySessionListResponse({
        sessions: [{ ...listPayload.sessions[0], sessionId: 42 }],
      }),
    ).toBeNull()
  })

  it('parses the transcript with trainee + client messages and stored feedback', () => {
    const parsed = parseFacultyTranscriptResponse(transcriptPayload)

    expect(parsed).not.toBeNull()
    expect(parsed?.sessionId).toBe(SESSION_ID)
    expect(parsed?.scenarioTitle).toBe('When a goal was missed')
    expect(parsed?.messages).toHaveLength(2)
    expect(parsed?.messages[0]).toMatchObject({
      id: CLIENT_TURN_ID,
      authorRole: 'client',
    })
    expect(parsed?.messages[1]).toMatchObject({
      id: TRAINEE_TURN_ID,
      authorRole: 'trainee',
    })
    expect(parsed?.feedback).toHaveLength(1)
    expect(parsed?.feedback[0]).toMatchObject({
      id: FEEDBACK_ID,
      authorRole: 'faculty',
      comments: 'Faculty review note.',
      citedTurnIds: [TRAINEE_TURN_ID],
    })
  })

  it('parses a legacy transcript with no scenario metadata and no feedback', () => {
    const parsed = parseFacultyTranscriptResponse({
      ...transcriptPayload,
      scenarioId: null,
      scenarioVersion: null,
      scenario: null,
      feedback: [],
      messages: [transcriptPayload.messages[1]],
    })

    expect(parsed).not.toBeNull()
    expect(parsed?.scenarioTitle).toBeNull()
    expect(parsed?.feedback).toEqual([])
  })

  it('rejects malformed transcript payloads', () => {
    expect(parseFacultyTranscriptResponse(null)).toBeNull()
    expect(
      parseFacultyTranscriptResponse({
        ...transcriptPayload,
        messages: [{ ...transcriptPayload.messages[0], content: 7 }],
      }),
    ).toBeNull()
    expect(
      parseFacultyTranscriptResponse({
        ...transcriptPayload,
        feedback: [{ ...facultyFeedback, dimensions: 'not-an-array' }],
      }),
    ).toBeNull()
  })

  it('labels feedback status for the session list', () => {
    expect(facultyFeedbackStatusLabel('faculty')).toBe(
      'Faculty feedback recorded',
    )
    expect(facultyFeedbackStatusLabel('system')).toBe(
      'System feedback recorded',
    )
    expect(facultyFeedbackStatusLabel('none')).toBe('No feedback yet')
  })
})

describe('FacultySessionList', () => {
  it('renders real workspace sessions with links that select the transcript', async () => {
    const html = await render(FacultySessionList, {
      sessions: parseFacultySessionListResponse(listPayload)?.sessions ?? [],
      selectedSessionId: SESSION_ID,
    })

    expect(html).toContain('id="faculty-session-list"')
    expect(html).toContain(`id="faculty-session-row-${SESSION_ID}"`)
    expect(html).toContain(`/training/faculty-review?sessionId=${SESSION_ID}`)
    expect(html).toContain('Fixture Trainee')
    expect(html).toContain('When a goal was missed')
    expect(html).toContain('Attempt 2')
    expect(html).toContain('Faculty feedback recorded')
    expect(html).toContain('aria-current="page"')
    // Legacy row still renders with fallbacks instead of failing parsing.
    expect(html).toContain(
      'id="faculty-session-row-66666666-6666-4666-8666-666666666666"',
    )
    expect(html).toContain('No feedback yet')
  })

  it('renders an honest empty state when the workspace has no sessions', async () => {
    const html = await render(FacultySessionList, {
      sessions: [],
      selectedSessionId: null,
    })

    expect(html).toContain('id="faculty-session-list-empty"')
    expect(html).toContain('No training sessions in this workspace yet')
    expect(html).not.toContain('id="faculty-session-row-')
  })

  it('renders an honest unavailable state instead of inventing rows', async () => {
    const html = await render(FacultySessionList, {
      sessions: [],
      selectedSessionId: null,
      unavailable: true,
    })

    expect(html).toContain('id="faculty-session-list-unavailable"')
    expect(html).toContain('Faculty session list is temporarily unavailable')
    expect(html).not.toContain('id="faculty-session-row-')
  })
})

describe('FacultyTranscript', () => {
  const transcript = parseFacultyTranscriptResponse(transcriptPayload)
  if (!transcript) {
    throw new Error('fixture transcript failed to parse')
  }

  it('renders trainee and client turns with author roles', async () => {
    const html = await render(FacultyTranscript, { transcript })

    expect(html).toContain('id="faculty-transcript"')
    expect(html).toContain(`data-session-id="${SESSION_ID}"`)
    expect(html).toContain('Fixture Trainee')
    expect(html).toContain('When a goal was missed')
    expect(html).toContain(`data-message-id="${CLIENT_TURN_ID}"`)
    expect(html).toContain(`data-message-id="${TRAINEE_TURN_ID}"`)
    expect(html).toContain('data-author-role="client"')
    expect(html).toContain('data-author-role="trainee"')
    expect(html).toContain('message-client')
    expect(html).toContain('message-therapist')
    expect(html).toContain(
      'I said I would finish the project by Friday, and I did not.',
    )
    expect(html).toContain('It sounds like you feel stuck.')
  })

  it('renders stored faculty feedback with its cited turns', async () => {
    const html = await render(FacultyTranscript, { transcript })

    expect(html).toContain(`id="feedback-item-${FEEDBACK_ID}"`)
    expect(html).toContain('data-feedback-author="faculty"')
    expect(html).toContain('Faculty feedback')
    expect(html).toContain('Faculty review note.')
    expect(html).toContain(`data-cited-turn-id="${TRAINEE_TURN_ID}"`)
  })

  it('renders an honest empty transcript state', async () => {
    const html = await render(FacultyTranscript, {
      transcript: { ...transcript, messages: [] },
    })

    expect(html).toContain('id="faculty-transcript-empty"')
    expect(html).toContain('No transcript messages')
  })
})

describe('FacultyFeedbackForm', () => {
  const transcript = parseFacultyTranscriptResponse(transcriptPayload)
  if (!transcript) {
    throw new Error('fixture transcript failed to parse')
  }

  it('renders the feedback form with cited-turn checkboxes for trainee turns only', async () => {
    const html = await render(FacultyFeedbackForm, {
      sessionId: SESSION_ID,
      messages: transcript.messages,
    })

    expect(html).toContain('id="faculty-feedback-form"')
    expect(html).toContain(`data-session="${SESSION_ID}"`)
    expect(html).toContain('id="faculty-feedback-comment"')
    expect(html).toContain('id="faculty-feedback-submit"')
    expect(html).toContain(`id="faculty-cited-turn-${TRAINEE_TURN_ID}"`)
    expect(html).toContain(`value="${TRAINEE_TURN_ID}"`)
    expect(html).not.toContain(`id="faculty-cited-turn-${CLIENT_TURN_ID}"`)
    expect(html).toContain('It sounds like you feel stuck.')
  })

  it('posts to the faculty feedback API with same-origin JSON', () => {
    expect(feedbackFormComponent).toMatch(
      /\/api\/training\/faculty\/sessions\/\$\{encodeURIComponent\(session\)\}\/feedback/,
    )
    expect(feedbackFormComponent).toMatch(/method: 'POST'/)
    expect(feedbackFormComponent).toContain("credentials: 'same-origin'")
    expect(feedbackFormComponent).toContain(
      "'Content-Type': 'application/json'",
    )
    expect(feedbackFormComponent).toContain('JSON.stringify(')
    expect(feedbackFormComponent).toContain('window.location.reload()')
  })
})

describe('FacultyReviewPanel on the session page', () => {
  it('links to the real faculty review workspace instead of a blocker', async () => {
    const html = await render(FacultyReviewPanel, { sessionId: SESSION_ID })

    expect(html).toContain(`/training/faculty-review?sessionId=${SESSION_ID}`)
    expect(html).toContain('Open faculty review')
    expect(html).not.toMatch(/not available|awaiting/i)
    expect(html).not.toMatch(
      /faculty-review-(?:sessions-workspace|role-vocabulary|session-schema|migration-number)/,
    )
    expect(html).not.toMatch(/<button/i)
    expect(html).not.toMatch(/<form/i)
  })
})

describe('faculty review page control flow', () => {
  it('resolves the page session once and adds no second validation', () => {
    expect(reviewPage.match(/resolvePageSession\(/g)).toHaveLength(1)
    for (const call of ['getSession(', 'isAuthenticated(', 'getCurrentUser(']) {
      expect(reviewPage).not.toContain(call)
    }
  })

  it('gates on the shared faculty capability helper and renders a denied view', () => {
    expect(reviewPage).toMatch(/from '@\/lib\/auth\/training-roles'/)
    expect(reviewPage).toMatch(/isFacultyReviewer\(userRole\)/)
    expect(reviewPage).toContain('id="faculty-review-denied"')
    expect(reviewPage).toMatch(/Access denied/)
    expect(reviewPage).toMatch(/Astro\.response\.status\s*=\s*403/)
  })

  it('reads the real faculty APIs and selects a session through ?sessionId=', () => {
    expect(reviewPage).toContain('getFacultySessionsResponse(')
    expect(reviewPage).toContain('getFacultySessionResponse(')
    expect(reviewPage).toContain("searchParams.get('sessionId')")
    expect(reviewPage).toContain('<FacultySessionList')
    expect(reviewPage).toContain('<FacultyTranscript')
    expect(reviewPage).toContain('<FacultyFeedbackForm')
  })

  it('keeps workspace scoping in the API services, not in the page', () => {
    expect(reviewPage).not.toContain("from '@/lib/db'")
    expect(reviewPage).not.toMatch(/FROM\s+sessions/i)
    expect(reviewPage).not.toMatch(/therapist_id\s*=/i)
  })

  it('removes every old scaffold blocker from the faculty review surface', () => {
    for (const source of [
      moduleSource,
      panelComponent,
      reviewPage,
      sessionListComponent,
      transcriptComponent,
      feedbackFormComponent,
    ]) {
      expect(source).not.toMatch(
        /faculty-review-(?:sessions-workspace|role-vocabulary|session-schema|migration-number)/,
      )
      expect(source).not.toContain('ScaffoldBlocker')
      expect(source).not.toContain('CLOSING_MIGRATION')
      expect(source).not.toContain('refuseUnscopedSessionQuery')
    }
  })

  it('is reachable from the training index and no longer says it is unavailable', () => {
    expect(indexPage).toContain('href="/training/faculty-review"')
    expect(indexPage).not.toContain('Faculty review is not available')
  })

  it('renders one panel inside the session page, in the faculty branch', () => {
    expect(sessionPage).toMatch(/\{isSupervisor &&[\s(]*<FacultyReviewPanel\b/)
    expect(sessionPage.match(/<FacultyReviewPanel\b/g)).toHaveLength(1)
    expect(sessionPage).not.toContain('id="supervisor-dashboard"')
  })

  it('keeps the zero-chroma, 0px-radius, no-shadow design system', () => {
    const chromaticChrome =
      /\b(?:bg|text|border|ring)-(?:emerald|indigo|red|green|blue|amber|purple|slate|gray|neutral|teal|pink|rose|cyan|yellow|orange)-/
    for (const source of [
      sessionListComponent,
      transcriptComponent,
      feedbackFormComponent,
      panelComponent,
    ]) {
      expect(source).not.toMatch(chromaticChrome)
      expect(source).not.toMatch(/\brounded-(?!none)/)
      expect(source).not.toMatch(/\bshadow-/)
    }
  })
})
