import { describe, expect, it, vi } from 'vitest'

import type { AuditQueryExecutor } from '@/lib/audit/postgres'

import {
  JOURNEY_EVENTS_TABLE_SQL,
  normalizeJourneyEventType,
  writeClientReplyJourneyEvent,
  writeJourneyEventStrict,
  writeMessageJourneyEvents,
  writeOpeningClientTurnJourneyEvent,
} from '../journey-events'

type RecordedQuery = { sql: string; params: unknown[] }

const createExecutor = (
  present: boolean,
  recorded: RecordedQuery[],
): AuditQueryExecutor => ({
  query: vi.fn(async (sql: string, params?: unknown[]) => {
    recorded.push({ sql, params: params ?? [] })
    if (sql === JOURNEY_EVENTS_TABLE_SQL) {
      return { rows: [{ present }] }
    }
    return { rows: [] }
  }),
})

const SESSION_ID = '7a62430b-a01a-4eaf-8eb8-517e70ffb20d'
const WORKSPACE_ID = '00000000-0000-0000-0000-000000000001'
const ACTOR_ID = '6cf52d73-8188-487f-a1c6-4ebc014328c0'
const MESSAGE_ID = '11111111-1111-4111-8111-111111111111'

describe('normalizeJourneyEventType', () => {
  it('aliases mixed-case stored event types onto canonical uppercase names', () => {
    expect(normalizeJourneyEventType('trainee_message_sent')).toBe(
      'TRAINEE_MESSAGE_SENT',
    )
    expect(normalizeJourneyEventType('client_reply_sent')).toBe(
      'CLIENT_REPLY_SENT',
    )
    expect(normalizeJourneyEventType('TRAINING_SESSION_CREATED')).toBe(
      'TRAINING_SESSION_CREATED',
    )
    expect(normalizeJourneyEventType('training_feedback_generated')).toBe(
      'TRAINING_FEEDBACK_GENERATED',
    )
    expect(normalizeJourneyEventType('  TRAINING_RETRY_CREATED  ')).toBe(
      'TRAINING_RETRY_CREATED',
    )
    expect(normalizeJourneyEventType('faculty_feedback_created')).toBe(
      'FACULTY_FEEDBACK_CREATED',
    )
  })

  it('keeps unknown event types visible in canonical uppercase form', () => {
    expect(normalizeJourneyEventType('custom_probe')).toBe('CUSTOM_PROBE')
  })
})

describe('writeJourneyEventStrict', () => {
  it('derives a deterministic id from event type, session, and message', async () => {
    const recorded: RecordedQuery[] = []
    const executor = createExecutor(true, recorded)

    await writeJourneyEventStrict(
      {
        eventType: 'client_reply_sent',
        sessionId: SESSION_ID,
        workspaceId: WORKSPACE_ID,
        actorUserId: ACTOR_ID,
        messageId: MESSAGE_ID,
        metadata: {
          messageId: MESSAGE_ID,
          authorRole: 'client',
          scenarioTurnIndex: 0,
        },
      },
      executor,
    )
    await writeJourneyEventStrict(
      {
        eventType: 'client_reply_sent',
        sessionId: SESSION_ID,
        workspaceId: WORKSPACE_ID,
        actorUserId: ACTOR_ID,
        messageId: MESSAGE_ID,
        metadata: {
          messageId: MESSAGE_ID,
          authorRole: 'client',
          scenarioTurnIndex: 0,
        },
      },
      executor,
    )

    const inserts = recorded.filter((entry) =>
      entry.sql.includes('INSERT INTO training_journey_events'),
    )
    expect(inserts).toHaveLength(2)
    expect(inserts[0]?.params[0]).toBe(inserts[1]?.params[0])
    expect(inserts[0]?.params.slice(1)).toEqual([
      SESSION_ID,
      WORKSPACE_ID,
      'client_reply_sent',
      ACTOR_ID,
      JSON.stringify({
        messageId: MESSAGE_ID,
        authorRole: 'client',
        scenarioTurnIndex: 0,
      }),
    ])
  })
})

describe('writeOpeningClientTurnJourneyEvent', () => {
  it('writes a client_reply_sent event for the opening client turn on the passed client', async () => {
    const recorded: RecordedQuery[] = []
    const executor = createExecutor(true, recorded)

    await writeOpeningClientTurnJourneyEvent(executor, {
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
      actorUserId: ACTOR_ID,
      messageId: MESSAGE_ID,
    })

    const inserts = recorded.filter((entry) =>
      entry.sql.includes('INSERT INTO training_journey_events'),
    )
    expect(inserts).toHaveLength(1)
    expect(inserts[0]?.params).toEqual([
      expect.any(String),
      SESSION_ID,
      WORKSPACE_ID,
      'client_reply_sent',
      ACTOR_ID,
      JSON.stringify({
        messageId: MESSAGE_ID,
        authorRole: 'client',
        scenarioTurnIndex: 0,
      }),
    ])
  })
})

describe('writeMessageJourneyEvents', () => {
  it('skips event writes when the events table does not exist', async () => {
    const recorded: RecordedQuery[] = []
    const executor = createExecutor(false, recorded)

    await writeMessageJourneyEvents(executor, {
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
      actorUserId: ACTOR_ID,
      traineeMessageId: MESSAGE_ID,
      traineeTurnIndex: 0,
      clientReplyId: '22222222-2222-4222-8222-222222222222',
      replyRuleId: 'meeting-discomfort-t0-feelings',
    })

    expect(recorded.map((entry) => entry.sql)).toEqual([
      JOURNEY_EVENTS_TABLE_SQL,
    ])
  })

  it('writes trainee and client events when the table exists', async () => {
    const recorded: RecordedQuery[] = []
    const executor = createExecutor(true, recorded)
    const clientReplyId = '22222222-2222-4222-8222-222222222222'

    await writeMessageJourneyEvents(executor, {
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
      actorUserId: ACTOR_ID,
      traineeMessageId: MESSAGE_ID,
      traineeTurnIndex: 1,
      clientReplyId,
      replyRuleId: 'meeting-discomfort-t0-feelings',
    })

    const inserts = recorded.filter((entry) =>
      entry.sql.includes('INSERT INTO training_journey_events'),
    )
    expect(inserts).toHaveLength(2)
    expect(inserts[0]?.params.slice(3, 5)).toEqual([
      'trainee_message_sent',
      ACTOR_ID,
    ])
    expect(inserts[1]?.params.slice(3, 5)).toEqual([
      'client_reply_sent',
      ACTOR_ID,
    ])
    expect(JSON.parse(String(inserts[1]?.params[5]))).toEqual({
      messageId: clientReplyId,
      replyToMessageId: MESSAGE_ID,
      authorRole: 'client',
      scenarioTurnIndex: 2,
      replyRuleId: 'meeting-discomfort-t0-feelings',
    })
  })

  it('writes only the trainee event when no client reply was produced', async () => {
    const recorded: RecordedQuery[] = []
    const executor = createExecutor(true, recorded)

    await writeMessageJourneyEvents(executor, {
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
      actorUserId: ACTOR_ID,
      traineeMessageId: MESSAGE_ID,
      traineeTurnIndex: 0,
      clientReplyId: null,
      replyRuleId: null,
    })

    const inserts = recorded.filter((entry) =>
      entry.sql.includes('INSERT INTO training_journey_events'),
    )
    expect(inserts).toHaveLength(1)
    expect(inserts[0]?.params[3]).toBe('trainee_message_sent')
  })
})

describe('writeClientReplyJourneyEvent', () => {
  it('skips the client event when the events table does not exist', async () => {
    const recorded: RecordedQuery[] = []
    const executor = createExecutor(false, recorded)

    await writeClientReplyJourneyEvent(executor, {
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
      actorUserId: ACTOR_ID,
      traineeMessageId: MESSAGE_ID,
      traineeTurnIndex: 0,
      clientReplyId: '22222222-2222-4222-8222-222222222222',
      replyRuleId: null,
    })

    expect(recorded.map((entry) => entry.sql)).toEqual([
      JOURNEY_EVENTS_TABLE_SQL,
    ])
  })

  it('writes only the client event with null reply rule provenance', async () => {
    const recorded: RecordedQuery[] = []
    const executor = createExecutor(true, recorded)
    const clientReplyId = '22222222-2222-4222-8222-222222222222'

    await writeClientReplyJourneyEvent(executor, {
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
      actorUserId: ACTOR_ID,
      traineeMessageId: MESSAGE_ID,
      traineeTurnIndex: 1,
      clientReplyId,
      replyRuleId: null,
    })

    const inserts = recorded.filter((entry) =>
      entry.sql.includes('INSERT INTO training_journey_events'),
    )
    expect(inserts).toHaveLength(1)
    expect(inserts[0]?.params.slice(1, 5)).toEqual([
      SESSION_ID,
      WORKSPACE_ID,
      'client_reply_sent',
      ACTOR_ID,
    ])
    expect(JSON.parse(String(inserts[0]?.params[5]))).toEqual({
      messageId: clientReplyId,
      replyToMessageId: MESSAGE_ID,
      authorRole: 'client',
      scenarioTurnIndex: 2,
      replyRuleId: null,
    })
  })

  it('writes nothing when the client reply id is null', async () => {
    const recorded: RecordedQuery[] = []
    const executor = createExecutor(true, recorded)

    await writeClientReplyJourneyEvent(executor, {
      sessionId: SESSION_ID,
      workspaceId: WORKSPACE_ID,
      actorUserId: ACTOR_ID,
      traineeMessageId: MESSAGE_ID,
      traineeTurnIndex: 0,
      clientReplyId: null,
      replyRuleId: null,
    })

    expect(
      recorded.filter((entry) =>
        entry.sql.includes('INSERT INTO training_journey_events'),
      ),
    ).toHaveLength(0)
  })
})
