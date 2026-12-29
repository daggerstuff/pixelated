/** @vitest-environment node */

/**
 * Pure view-model helpers for the training journey pages.
 *
 * The pages receive JSON from the journey API and render it; these helpers
 * validate the shapes and map persisted rows to the presentation contract
 * (message author classes, attempt chains, feedback summary). They are pure so
 * the render surfaces can rely on them without trusting unchecked JSON.
 */

import { describe, expect, it } from 'vitest'

import {
  formatUtcTimestamp,
  messageAuthorLabel,
  messageAuthorRole,
  messageBubbleClass,
  normalizeAttemptChain,
  parseFeedbackResponse,
  parseSessionHistoryResponse,
} from '../_journey-data'

const historyFixture = {
  sessions: [
    {
      sessionId: '11111111-1111-4111-8111-111111111111',
      scenarioId: 'synthetic-missed-goal',
      scenarioVersion: '2.0.0',
      scenarioTitle: 'A missed goal',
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
      scenarioTitle: 'A missed goal',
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

describe('parseSessionHistoryResponse', () => {
  it('accepts the list response shape', () => {
    const parsed = parseSessionHistoryResponse(historyFixture)

    expect(parsed).not.toBeNull()
    expect(parsed?.sessions).toHaveLength(1)
    expect(parsed?.attemptGroups[0]?.attempts).toHaveLength(2)
    expect(parsed?.attemptGroups[0]?.latestAttemptNumber).toBe(2)
  })

  it('preserves nullable scenario metadata alongside catalog-backed history', () => {
    const sessionId = '00000000-0000-4000-8000-000000000001'
    const legacyScenario = {
      scenarioId: null,
      scenarioVersion: null,
      scenarioTitle: null,
    }
    const legacySession = {
      sessionId,
      ...legacyScenario,
      difficulty: null,
      attemptNumber: 1,
      parentSessionId: null,
      rootSessionId: sessionId,
      isLatestAttempt: true,
      state: 'completed',
      createdAt: '2026-12-28T10:00:00.000Z',
      startedAt: null,
      endedAt: null,
    }
    const legacyGroup = {
      rootSessionId: sessionId,
      ...legacyScenario,
      attemptCount: 1,
      latestAttemptNumber: 1,
      attempts: [
        {
          sessionId,
          attemptNumber: legacySession.attemptNumber,
          parentSessionId: legacySession.parentSessionId,
          isLatestAttempt: legacySession.isLatestAttempt,
          state: legacySession.state,
          createdAt: legacySession.createdAt,
        },
      ],
    }
    const response = {
      sessions: [...historyFixture.sessions, legacySession],
      attemptGroups: [...historyFixture.attemptGroups, legacyGroup],
    }

    expect(parseSessionHistoryResponse(response)).toEqual(response)
  })

  it('refuses a malformed body instead of rendering unchecked rows', () => {
    for (const value of [
      null,
      [],
      'ready',
      {},
      { sessions: [], attemptGroups: 'nope' },
      {
        sessions: [{ sessionId: 42 }],
        attemptGroups: [],
      },
      {
        sessions: [],
        attemptGroups: [
          {
            rootSessionId: 'root',
            attemptCount: 1,
            latestAttemptNumber: 1,
            attempts: [{ sessionId: 'missing-number' }],
          },
        ],
      },
    ]) {
      expect(parseSessionHistoryResponse(value)).toBeNull()
    }
  })
})

describe('normalizeAttemptChain', () => {
  const currentId = '11111111-1111-4111-8111-111111111111'

  it('falls back to the current session when no chain is returned', () => {
    const chain = normalizeAttemptChain(undefined, {
      sessionId: currentId,
      attemptNumber: 3,
    })

    expect(chain).toEqual([
      {
        sessionId: currentId,
        attemptNumber: 3,
        parentSessionId: null,
        isCurrent: true,
        state: 'active',
        createdAt: null,
      },
    ])
  })

  it('sorts attempts by number and flags only the current session', () => {
    const chain = normalizeAttemptChain(
      [
        {
          sessionId: currentId,
          attemptNumber: 2,
          parentSessionId: '22222222-2222-4222-8222-222222222222',
          isCurrent: true,
          state: 'active',
          createdAt: '2026-12-29T10:00:00.000Z',
        },
        {
          sessionId: '22222222-2222-4222-8222-222222222222',
          attemptNumber: 1,
          parentSessionId: null,
          isCurrent: false,
          state: 'completed',
          createdAt: '2026-12-28T10:00:00.000Z',
        },
      ],
      { sessionId: currentId, attemptNumber: 2 },
    )

    expect(chain.map((attempt) => attempt.attemptNumber)).toEqual([1, 2])
    expect(chain.map((attempt) => attempt.isCurrent)).toEqual([false, true])
  })

  it('adds the current session when the chain omits it', () => {
    const chain = normalizeAttemptChain(
      [
        {
          sessionId: '22222222-2222-4222-8222-222222222222',
          attemptNumber: 1,
          parentSessionId: null,
          isCurrent: false,
          state: 'completed',
          createdAt: '2026-12-28T10:00:00.000Z',
        },
      ],
      { sessionId: currentId, attemptNumber: 2 },
    )

    expect(chain.map((attempt) => attempt.attemptNumber)).toEqual([1, 2])
    expect(chain[1]).toMatchObject({
      sessionId: currentId,
      isCurrent: true,
    })
  })

  it('ignores malformed entries', () => {
    const chain = normalizeAttemptChain(
      [{ sessionId: 42 }, null, { attemptNumber: 9 }],
      { sessionId: currentId, attemptNumber: 1 },
    )

    expect(chain).toHaveLength(1)
    expect(chain[0]?.sessionId).toBe(currentId)
  })
})

describe('parseFeedbackResponse', () => {
  const feedbackFixture = {
    count: 2,
    feedback: [
      {
        id: '33333333-3333-4333-8333-333333333333',
        authorRole: 'system',
        authorUserId: null,
        transcriptRevisionHash: 'a'.repeat(64),
        rubricVersion: '2026.12.1',
        dimensions: [
          {
            id: 'empathy',
            label: 'Empathy',
            description: 'Reflects the client feeling.',
            score: 2,
            maxScore: 3,
            weight: 0.4,
            weightedScore: 0.2667,
            matchedIndicators: ['feel'],
            citedTurnIds: ['44444444-4444-4444-8444-444444444444'],
          },
        ],
        citedTurnIds: ['44444444-4444-4444-8444-444444444444', 7],
        comments: 'Synthetic practice feedback.',
        createdAt: '2026-12-29T11:00:00.000Z',
      },
      {
        id: '55555555-5555-4555-8555-555555555555',
        authorRole: 'faculty',
        authorUserId: '66666666-6666-4666-8666-666666666666',
        transcriptRevisionHash: 'b'.repeat(64),
        rubricVersion: '2026.12.1',
        dimensions: [],
        citedTurnIds: [],
        comments: null,
        createdAt: '2026-12-29T12:00:00.000Z',
      },
    ],
  }

  it('returns null for a missing or malformed payload', () => {
    expect(parseFeedbackResponse(undefined)).toBeNull()
    expect(parseFeedbackResponse({ feedback: 'nope' })).toBeNull()
    expect(
      parseFeedbackResponse({
        feedback: [{ id: 'only-an-id' }],
      }),
    ).toBeNull()
  })

  it('parses stored system and faculty feedback with dimensions and cited turns', () => {
    const parsed = parseFeedbackResponse(feedbackFixture)

    expect(parsed).not.toBeNull()
    expect(parsed?.count).toBe(2)
    expect(parsed?.items).toHaveLength(2)
    expect(parsed?.items[0]).toMatchObject({
      id: '33333333-3333-4333-8333-333333333333',
      authorRole: 'system',
      rubricVersion: '2026.12.1',
      citedTurnIds: ['44444444-4444-4444-8444-444444444444'],
      comments: 'Synthetic practice feedback.',
    })
    expect(parsed?.items[0]?.dimensions[0]).toMatchObject({
      id: 'empathy',
      label: 'Empathy',
      score: 2,
      maxScore: 3,
      citedTurnIds: ['44444444-4444-4444-8444-444444444444'],
    })
    expect(parsed?.items[1]).toMatchObject({
      authorRole: 'faculty',
      comments: '',
      citedTurnIds: [],
    })
  })

  it('rejects a malformed dimension instead of rendering unchecked scores', () => {
    expect(
      parseFeedbackResponse({
        feedback: [
          {
            ...feedbackFixture.feedback[0],
            dimensions: [{ id: 'empathy', label: 'Empathy', score: 'high' }],
          },
        ],
      }),
    ).toBeNull()
  })
})

describe('message author presentation', () => {
  it('renders client rows as client bubbles and everything else as trainee', () => {
    expect(messageAuthorRole({ authorRole: 'client' })).toBe('client')
    expect(messageBubbleClass({ authorRole: 'client' })).toBe('message-client')
    expect(messageAuthorLabel({ authorRole: 'client' })).toBe('Client')

    for (const authorRole of ['trainee', undefined, null, 'other']) {
      expect(messageAuthorRole({ authorRole })).toBe('trainee')
      expect(messageBubbleClass({ authorRole })).toBe('message-therapist')
      expect(messageAuthorLabel({ authorRole })).toBe('Trainee')
    }
  })
})

describe('formatUtcTimestamp', () => {
  it('formats a valid timestamp deterministically in UTC', () => {
    expect(formatUtcTimestamp('2026-12-29T14:05:00.000Z')).toBe(
      '2026-12-29 14:05 UTC',
    )
  })

  it('renders nothing for absent or invalid timestamps', () => {
    expect(formatUtcTimestamp(undefined)).toBe('')
    expect(formatUtcTimestamp(null)).toBe('')
    expect(formatUtcTimestamp('not-a-date')).toBe('')
  })
})
