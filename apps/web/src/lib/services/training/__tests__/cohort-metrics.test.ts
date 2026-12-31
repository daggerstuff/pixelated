import { describe, expect, it } from 'vitest'

import {
  buildCohortMetrics,
  COHORT_DAILY_SQL,
  COHORT_EVENT_COUNTS_SQL,
  COHORT_FACTS_SQL,
  COHORT_SOURCE_COUNTS_SQL,
  computeCohortReconciliation,
  summarizeJourneyEventCounts,
} from '../cohort-metrics'

const ZERO_SOURCE_ROW = {
  session_count: 0,
  retry_count: 0,
  message_count: 0,
  trainee_message_count: 0,
  client_message_count: 0,
  feedback_count: 0,
  system_feedback_count: 0,
  faculty_feedback_count: 0,
}

const ZERO_FACTS_ROW = {
  ...ZERO_SOURCE_ROW,
  completed_session_count: 0,
}

describe('cohort metric SQL', () => {
  it('normalizes mixed event_type casing and stays free of transcript or PII columns', () => {
    expect(COHORT_EVENT_COUNTS_SQL).toMatch(/UPPER\(/)
    expect(COHORT_EVENT_COUNTS_SQL).toMatch(/FROM training_journey_events/)
    expect(COHORT_EVENT_COUNTS_SQL).toMatch(
      /s\.context->>'practice' = 'true' OR s\.context->>'synthetic' = 'true'/,
    )
    for (const sql of [
      COHORT_EVENT_COUNTS_SQL,
      COHORT_SOURCE_COUNTS_SQL,
      COHORT_FACTS_SQL,
      COHORT_DAILY_SQL,
    ]) {
      expect(sql).not.toMatch(/\bcontent\b/i)
      expect(sql).not.toMatch(/\btranscript\b/i)
      expect(sql).not.toMatch(/\bemail\b/i)
      expect(sql).not.toMatch(/\bcomments\b/i)
      expect(sql).not.toMatch(/\bclient_profile\b/i)
      expect(sql).not.toMatch(/\bmetadata\b/i)
    }
  })

  it('reads persisted measurements from the 034 cohort views', () => {
    expect(COHORT_FACTS_SQL).toMatch(/FROM training_cohort_session_facts/)
    expect(COHORT_DAILY_SQL).toMatch(/FROM training_cohort_daily/)
    expect(COHORT_SOURCE_COUNTS_SQL).toMatch(/FROM training_session_messages/)
    expect(COHORT_SOURCE_COUNTS_SQL).toMatch(/FROM training_session_feedback/)
  })
})

describe('summarizeJourneyEventCounts', () => {
  it('sums mixed-case aliases into canonical event buckets and zero-fills known types', () => {
    const summary = summarizeJourneyEventCounts([
      { event_type: 'TRAINING_SESSION_CREATED', event_count: 1 },
      { event_type: 'trainee_message_sent', event_count: 2 },
      { event_type: 'TRAINEE_MESSAGE_SENT', event_count: 1 },
      { event_type: 'client_reply_sent', event_count: '3' },
      { event_type: 'training_feedback_generated', event_count: 1 },
      { event_type: 'FACULTY_FEEDBACK_CREATED', event_count: 1 },
      { event_type: 'TRAINING_RETRY_CREATED', event_count: 1 },
    ])

    expect(summary.byType).toEqual({
      TRAINING_SESSION_CREATED: 1,
      TRAINEE_MESSAGE_SENT: 3,
      CLIENT_REPLY_SENT: 3,
      TRAINING_FEEDBACK_GENERATED: 1,
      TRAINING_RETRY_CREATED: 1,
      FACULTY_FEEDBACK_CREATED: 1,
    })
    expect(summary.sessions).toBe(2)
    expect(summary.messages).toBe(6)
    expect(summary.feedback).toBe(2)
    expect(summary.retries).toBe(1)
    expect(summary.total).toBe(10)
  })

  it('returns honest zeros for an empty event set', () => {
    const summary = summarizeJourneyEventCounts([])
    expect(summary).toEqual({
      total: 0,
      sessions: 0,
      messages: 0,
      feedback: 0,
      retries: 0,
      byType: {
        TRAINING_SESSION_CREATED: 0,
        TRAINEE_MESSAGE_SENT: 0,
        CLIENT_REPLY_SENT: 0,
        TRAINING_FEEDBACK_GENERATED: 0,
        TRAINING_RETRY_CREATED: 0,
        FACULTY_FEEDBACK_CREATED: 0,
      },
    })
  })
})

describe('computeCohortReconciliation', () => {
  const events = summarizeJourneyEventCounts([
    { event_type: 'TRAINING_SESSION_CREATED', event_count: 1 },
    { event_type: 'TRAINING_RETRY_CREATED', event_count: 1 },
    { event_type: 'trainee_message_sent', event_count: 2 },
    { event_type: 'client_reply_sent', event_count: 4 },
    { event_type: 'TRAINING_FEEDBACK_GENERATED', event_count: 1 },
    { event_type: 'FACULTY_FEEDBACK_CREATED', event_count: 1 },
  ])
  const source = {
    sessions: 2,
    retries: 1,
    messages: 6,
    traineeMessages: 2,
    clientMessages: 4,
    feedback: 2,
    systemFeedback: 1,
    facultyFeedback: 1,
  }

  it('marks matching event and source counts balanced', () => {
    expect(computeCohortReconciliation(events, source)).toEqual({
      sessionsMatch: true,
      messagesMatch: true,
      feedbackMatch: true,
      retriesMatch: true,
      balanced: true,
    })
  })

  it('flags each mismatched bucket', () => {
    expect(
      computeCohortReconciliation(events, {
        ...source,
        sessions: 3,
        messages: 7,
        feedback: 3,
        retries: 2,
      }),
    ).toEqual({
      sessionsMatch: false,
      messagesMatch: false,
      feedbackMatch: false,
      retriesMatch: false,
      balanced: false,
    })
  })
})

describe('buildCohortMetrics', () => {
  it('maps persisted rows into the cohort metrics payload', () => {
    const metrics = buildCohortMetrics({
      workspaceId: '00000000-0000-0000-0000-000000000001',
      eventRows: [
        { event_type: 'TRAINING_SESSION_CREATED', event_count: 1 },
        { event_type: 'trainee_message_sent', event_count: 2 },
        { event_type: 'client_reply_sent', event_count: 4 },
        { event_type: 'TRAINING_FEEDBACK_GENERATED', event_count: 1 },
        { event_type: 'TRAINING_RETRY_CREATED', event_count: 1 },
        { event_type: 'FACULTY_FEEDBACK_CREATED', event_count: 1 },
      ],
      sourceRow: {
        session_count: 2,
        retry_count: 1,
        message_count: 6,
        trainee_message_count: 2,
        client_message_count: 4,
        feedback_count: 2,
        system_feedback_count: 1,
        faculty_feedback_count: 1,
      },
      factsRow: {
        session_count: 2,
        retry_count: 1,
        completed_session_count: 0,
        message_count: 6,
        trainee_message_count: 2,
        client_message_count: 4,
        feedback_count: 2,
        system_feedback_count: 1,
        faculty_feedback_count: 1,
      },
      dailyRows: [
        {
          cohort_day: '2026-12-29',
          session_count: '2',
          retry_count: '1',
          completed_session_count: '0',
          message_count: '6',
          trainee_message_count: '2',
          client_message_count: '4',
          feedback_count: '2',
          system_feedback_count: '1',
          faculty_feedback_count: '1',
        },
      ],
    })

    expect(metrics).toEqual({
      workspaceId: '00000000-0000-0000-0000-000000000001',
      events: {
        total: 10,
        sessions: 2,
        messages: 6,
        feedback: 2,
        retries: 1,
        byType: {
          TRAINING_SESSION_CREATED: 1,
          TRAINEE_MESSAGE_SENT: 2,
          CLIENT_REPLY_SENT: 4,
          TRAINING_FEEDBACK_GENERATED: 1,
          TRAINING_RETRY_CREATED: 1,
          FACULTY_FEEDBACK_CREATED: 1,
        },
      },
      source: {
        sessions: 2,
        retries: 1,
        messages: 6,
        traineeMessages: 2,
        clientMessages: 4,
        feedback: 2,
        systemFeedback: 1,
        facultyFeedback: 1,
      },
      cohort: {
        sessionCount: 2,
        retryCount: 1,
        completedSessionCount: 0,
        messageCount: 6,
        traineeMessageCount: 2,
        clientMessageCount: 4,
        feedbackCount: 2,
        systemFeedbackCount: 1,
        facultyFeedbackCount: 1,
        daily: [
          {
            cohortDay: '2026-12-29',
            sessionCount: 2,
            retryCount: 1,
            completedSessionCount: 0,
            messageCount: 6,
            traineeMessageCount: 2,
            clientMessageCount: 4,
            feedbackCount: 2,
            systemFeedbackCount: 1,
            facultyFeedbackCount: 1,
          },
        ],
      },
      reconciliation: {
        sessionsMatch: true,
        messagesMatch: true,
        feedbackMatch: true,
        retriesMatch: true,
        balanced: true,
      },
    })
  })

  it('returns honest zeros and an empty daily series for an empty workspace', () => {
    const metrics = buildCohortMetrics({
      workspaceId: '00000000-0000-0000-0000-000000000002',
      eventRows: [],
      sourceRow: ZERO_SOURCE_ROW,
      factsRow: ZERO_FACTS_ROW,
      dailyRows: [],
    })

    expect(metrics.events).toMatchObject({
      total: 0,
      sessions: 0,
      messages: 0,
      feedback: 0,
      retries: 0,
    })
    expect(metrics.source).toEqual({
      sessions: 0,
      retries: 0,
      messages: 0,
      traineeMessages: 0,
      clientMessages: 0,
      feedback: 0,
      systemFeedback: 0,
      facultyFeedback: 0,
    })
    expect(metrics.cohort).toMatchObject({
      sessionCount: 0,
      retryCount: 0,
      completedSessionCount: 0,
      messageCount: 0,
      traineeMessageCount: 0,
      clientMessageCount: 0,
      feedbackCount: 0,
      systemFeedbackCount: 0,
      facultyFeedbackCount: 0,
      daily: [],
    })
    expect(metrics.reconciliation.balanced).toBe(true)
  })

  it('tolerates missing aggregate rows by treating them as zeros', () => {
    const metrics = buildCohortMetrics({
      workspaceId: '00000000-0000-0000-0000-000000000003',
      eventRows: [],
      sourceRow: undefined,
      factsRow: undefined,
      dailyRows: [],
    })
    expect(metrics.source.sessions).toBe(0)
    expect(metrics.cohort.sessionCount).toBe(0)
    expect(metrics.reconciliation.balanced).toBe(true)
  })
})
