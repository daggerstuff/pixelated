/**
 * Strict journey-event writer for the training journey.
 *
 * `training_journey_events` is introduced by the journey-events migration. Until
 * that migration is applied, callers check for the table inside the same
 * transaction and skip event writes instead of failing a journey mutation.
 * Metadata contains only identifiers, roles, and counters. Transcript and
 * profile content stay in their source tables.
 *
 * Reconciliation choice: session creation and retry write a `client_reply_sent`
 * event for the copied opening client turn inside the same transaction, so raw
 * message-event counts equal `training_session_messages` rows with no
 * per-session offset. Stored event types mix uppercase and lowercase names;
 * `normalizeJourneyEventType` aliases them onto canonical uppercase names for
 * cohort reads.
 */
import type { AuditQueryExecutor } from '@/lib/audit/postgres'

import { deriveDeterministicUuidV8 } from './session-http'

type JourneyEventType =
  | 'TRAINING_SESSION_CREATED'
  | 'trainee_message_sent'
  | 'client_reply_sent'
  | 'TRAINING_FEEDBACK_GENERATED'
  | 'TRAINING_RETRY_CREATED'
  | 'FACULTY_FEEDBACK_CREATED'

export const CANONICAL_JOURNEY_EVENT_TYPES = [
  'TRAINING_SESSION_CREATED',
  'TRAINEE_MESSAGE_SENT',
  'CLIENT_REPLY_SENT',
  'TRAINING_FEEDBACK_GENERATED',
  'TRAINING_RETRY_CREATED',
  'FACULTY_FEEDBACK_CREATED',
] as const

type CanonicalJourneyEventType = (typeof CANONICAL_JOURNEY_EVENT_TYPES)[number]

const JOURNEY_EVENT_TYPE_ALIASES: Readonly<
  Record<string, CanonicalJourneyEventType>
> = {
  TRAINING_SESSION_CREATED: 'TRAINING_SESSION_CREATED',
  TRAINEE_MESSAGE_SENT: 'TRAINEE_MESSAGE_SENT',
  CLIENT_REPLY_SENT: 'CLIENT_REPLY_SENT',
  TRAINING_FEEDBACK_GENERATED: 'TRAINING_FEEDBACK_GENERATED',
  TRAINING_RETRY_CREATED: 'TRAINING_RETRY_CREATED',
  FACULTY_FEEDBACK_CREATED: 'FACULTY_FEEDBACK_CREATED',
}

export const normalizeJourneyEventType = (eventType: string): string => {
  const normalized = eventType.trim().toUpperCase()
  return JOURNEY_EVENT_TYPE_ALIASES[normalized] ?? normalized
}

export interface JourneyEventInput {
  readonly eventType: JourneyEventType
  readonly sessionId: string
  readonly workspaceId: string
  readonly actorUserId: string
  readonly messageId: string
  readonly metadata: Record<string, unknown>
}

export interface MessageJourneyEventsInput {
  readonly sessionId: string
  readonly workspaceId: string
  readonly actorUserId: string
  readonly traineeMessageId: string
  readonly traineeTurnIndex: number
  readonly clientReplyId: string | null
  readonly replyRuleId: string | null
}

export interface OpeningClientTurnJourneyEventInput {
  readonly sessionId: string
  readonly workspaceId: string
  readonly actorUserId: string
  readonly messageId: string
}

export const JOURNEY_EVENTS_TABLE_SQL = `SELECT to_regclass('public.training_journey_events') IS NOT NULL AS present`

export const journeyEventsTableExists = async (
  client: AuditQueryExecutor,
): Promise<boolean> => {
  const result = (await client.query(JOURNEY_EVENTS_TABLE_SQL)) as
    | { rows?: Array<{ present?: unknown }> }
    | undefined
  return result?.rows?.[0]?.present === true
}

export const writeJourneyEventStrict = async (
  event: JourneyEventInput,
  client: AuditQueryExecutor,
): Promise<void> => {
  const id = await deriveDeterministicUuidV8('training-journey-event:v1', [
    event.eventType,
    event.sessionId,
    event.messageId,
  ])
  await client.query(
    `INSERT INTO training_journey_events
       (id, session_id, workspace_id, event_type, actor_user_id, metadata)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
    [
      id,
      event.sessionId,
      event.workspaceId,
      event.eventType,
      event.actorUserId,
      JSON.stringify(event.metadata),
    ],
  )
}

/**
 * Write the `client_reply_sent` event for the opening client turn created with
 * a session or copied by a retry. Callers must already be inside the mutation
 * transaction and have confirmed the events table exists.
 */
export const writeOpeningClientTurnJourneyEvent = async (
  client: AuditQueryExecutor,
  input: OpeningClientTurnJourneyEventInput,
): Promise<void> => {
  await writeJourneyEventStrict(
    {
      eventType: 'client_reply_sent',
      sessionId: input.sessionId,
      workspaceId: input.workspaceId,
      actorUserId: input.actorUserId,
      messageId: input.messageId,
      metadata: {
        messageId: input.messageId,
        authorRole: 'client',
        scenarioTurnIndex: 0,
      },
    },
    client,
  )
}

const writeTraineeMessageEvent = async (
  client: AuditQueryExecutor,
  input: MessageJourneyEventsInput,
): Promise<void> => {
  await writeJourneyEventStrict(
    {
      eventType: 'trainee_message_sent',
      sessionId: input.sessionId,
      workspaceId: input.workspaceId,
      actorUserId: input.actorUserId,
      messageId: input.traineeMessageId,
      metadata: {
        messageId: input.traineeMessageId,
        authorRole: 'trainee',
        scenarioTurnIndex: input.traineeTurnIndex,
      },
    },
    client,
  )
}

const writeClientReplyEvent = async (
  client: AuditQueryExecutor,
  input: MessageJourneyEventsInput,
): Promise<void> => {
  if (!input.clientReplyId) return
  await writeJourneyEventStrict(
    {
      eventType: 'client_reply_sent',
      sessionId: input.sessionId,
      workspaceId: input.workspaceId,
      actorUserId: input.actorUserId,
      messageId: input.clientReplyId,
      metadata: {
        messageId: input.clientReplyId,
        replyToMessageId: input.traineeMessageId,
        authorRole: 'client',
        scenarioTurnIndex: input.traineeTurnIndex + 1,
        replyRuleId: input.replyRuleId,
      },
    },
    client,
  )
}

export const writeMessageJourneyEvents = async (
  client: AuditQueryExecutor,
  input: MessageJourneyEventsInput,
): Promise<void> => {
  if (!(await journeyEventsTableExists(client))) return

  await writeTraineeMessageEvent(client, input)
  await writeClientReplyEvent(client, input)
}

export const writeClientReplyJourneyEvent = async (
  client: AuditQueryExecutor,
  input: MessageJourneyEventsInput,
): Promise<void> => {
  if (!(await journeyEventsTableExists(client))) return
  await writeClientReplyEvent(client, input)
}
