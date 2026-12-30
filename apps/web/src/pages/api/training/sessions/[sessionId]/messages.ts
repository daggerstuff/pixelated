import type { APIRoute } from 'astro'

import { writeAuditEventStrict } from '@/lib/audit/postgres'
import { getSession } from '@/lib/auth/session'
import { canUseTraineeJourney } from '@/lib/auth/training-roles'
import { isDatabaseUnavailableError, transaction } from '@/lib/db'
import { writeGenerationProvenance } from '@/lib/services/training/generation-provenance'
import {
  writeClientReplyJourneyEvent,
  writeMessageJourneyEvents,
} from '@/lib/services/training/journey-events'
import {
  TrainingDataDeadlineExceededError,
  withDeadline,
} from '@/lib/services/training/session-api'
import {
  deriveDeterministicUuidV8,
  isUuid,
  jsonResponse,
  resolveTrainingActor,
  RETRY_AFTER_SECONDS,
  toIsoTimestamp,
} from '@/lib/services/training/session-http'
import {
  loadScenarioCatalog,
  selectScenario,
  type ApprovedScenario,
} from '@/lib/training/catalog'
import {
  generateClientReply,
  TrainingModelError,
  type TrainingModelErrorCode,
  type TrainingModelScenarioPrompt,
} from '@/lib/training/model-client'

/**
 * Upper bound on one trainee message POST.
 *
 * This route had no bound at all. Measured on the pinned release
 * (`bdee5c364` / Worker `547855bc`) on 2026-11-10, 2 of 8 message POSTs were
 * cancelled by the Workers runtime after 60 426 ms and 68 747 ms with no row
 * persisted, while a healthy POST completed in 2.7–4.5 s. The runtime does not
 * return an error the route can map; it kills the request.
 *
 * The deadline reuses the training data load's shape: a bounded wait that
 * answers the existing retryable `503` + `Retry-After` instead of leaving the
 * request to be cancelled. `lib/db` bounds client acquisition separately
 * (`DB_ACQUIRE_TIMEOUT_MS` × `DB_ACQUIRE_ATTEMPTS`, 5 000 ms) and the
 * statement at 5 000 ms, so a hung Postgres stage fails fast inside this bound.
 *
 * It is a guard, not a fix: a bounded `503` is not a persisted row.
 */
export const MESSAGE_POST_DEADLINE_MS = 8_000

/**
 * Header carrying the composer's submission identity, one value per send
 * action.
 *
 * It is optional: a client that sends nothing keeps the payload-derived key, so
 * the dedupe the first idempotency change established still holds.
 */
const MESSAGE_SUBMISSION_HEADER = 'x-message-submission-id'

/**
 * Namespace for the deterministic trainee message key.
 *
 * Bump the version suffix whenever the key inputs change. `v2` adds the
 * client-supplied submission identity, so ids derived under `v1` (payload only)
 * can never collide with ids derived under this scheme: a v1 row is a different
 * submission from a v2 send of the same text, and reusing its id would silently
 * swallow the new message.
 */
const MESSAGE_KEY_NAMESPACE = 'training-message:v2'

/**
 * Namespace for the deterministic client reply key.
 *
 * The reply id includes the session, the trainee turn, and the trainee message
 * id (itself derived from the submission identity and content). A retry of the
 * same submission therefore resolves to the same reply row even when the model
 * output differs, while a later trainee turn can never reuse an earlier reply
 * row.
 */
const CLIENT_REPLY_KEY_NAMESPACE = 'training-client-reply:v1'

const MAX_MESSAGE_CHARS = 1_000

type SessionRow = {
  id: string
  therapist_id: string
  workspace_id: string
  scenario_id: string | null
  scenario_version: string | null
}

type MessageRow = {
  id: string
  content: string
  author_role: string
  scenario_turn_index: number | null
  reply_rule_id: string | null
  created_at: Date
}

type TranscriptTurnRow = {
  id: string
  content: string
  author_role: string
}

type MessageReplyStatus = 'generated'

const messageSubmissionId = async (
  sessionId: string,
  therapistId: string,
  content: string,
  submissionId?: string,
): Promise<string> =>
  deriveDeterministicUuidV8(MESSAGE_KEY_NAMESPACE, [
    // The identity is placed ahead of the free-text content: every field before
    // it is a uuid (or the empty string), so content can never forge an input
    // that concatenates to the same bytes as a different submission.
    submissionId ?? '',
    sessionId,
    therapistId,
    content,
  ])

const clientReplyId = async (
  sessionId: string,
  traineeTurnIndex: number,
  traineeMessageId: string,
): Promise<string> =>
  deriveDeterministicUuidV8(CLIENT_REPLY_KEY_NAMESPACE, [
    sessionId,
    String(traineeTurnIndex),
    traineeMessageId,
  ])

const SELECT_OWNED_SESSION_SQL = `SELECT id, therapist_id, workspace_id, scenario_id, scenario_version
FROM sessions
WHERE id = $1
  AND therapist_id = $2
  AND workspace_id = $3
  AND session_type = 'training'
  AND (context->>'practice' = 'true' OR context->>'synthetic' = 'true')
FOR UPDATE`

// Trainee rows carry the 0-based trainee turn index (the count of prior
// trainee rows in the session). Client rows use that index plus one so the
// reply is paired with the next transcript turn; the opening client turn
// created with the session is turn 0.
const INSERT_TRAINEE_MESSAGE_SQL = `INSERT INTO training_session_messages
  (id, session_id, therapist_id, content, author_role, scenario_turn_index, reply_rule_id)
SELECT $1, $2, $3, $4, 'trainee',
       (SELECT COUNT(*)::int
          FROM training_session_messages
         WHERE session_id = $2 AND author_role = 'trainee'),
       NULL
ON CONFLICT (id) DO NOTHING
RETURNING id, content, author_role, scenario_turn_index, reply_rule_id, created_at`

// `clock_timestamp()` keeps the reply after the trainee message even when both
// rows are written close together, so transcript ordering by `(created_at, id)`
// cannot place the reply above the message that prompted it.
const INSERT_CLIENT_REPLY_SQL = `INSERT INTO training_session_messages
  (id, session_id, therapist_id, content, author_role, scenario_turn_index, reply_rule_id, created_at)
VALUES ($1, $2, $3, $4, 'client', $5, NULL, clock_timestamp())
ON CONFLICT (id) DO NOTHING
RETURNING id, content, author_role, scenario_turn_index, reply_rule_id, created_at`

const SELECT_SCOPED_MESSAGE_SQL = `SELECT id, content, author_role, scenario_turn_index, reply_rule_id, created_at
FROM training_session_messages
WHERE id = $1 AND session_id = $2 AND therapist_id = $3
LIMIT 1`

const SELECT_SESSION_TURNS_SQL = `SELECT id, content, author_role
FROM training_session_messages
WHERE session_id = $1 AND therapist_id = $2
ORDER BY created_at ASC, id ASC`

const MODEL_ERROR_MESSAGES: Readonly<Record<TrainingModelErrorCode, string>> = {
  LLM_NOT_CONFIGURED: 'Training model is not configured',
  CLIENT_REPLY_UNAVAILABLE: 'Client reply temporarily unavailable',
  CLIENT_REPLY_INVALID: 'Client reply was invalid',
  RUBRIC_INVALID: 'Training model response was invalid',
}

type ClaimOutcome =
  | { readonly status: 'not-found' }
  | {
      readonly status: 'ok'
      readonly sessionRow: SessionRow
      readonly traineeMessage: MessageRow
      readonly traineeTurnIndex: number
      readonly replyId: string
      readonly existingReply: MessageRow | null
      readonly turns: readonly TranscriptTurnRow[]
    }

const buildScenarioPrompt = (
  scenario: ApprovedScenario | null,
): TrainingModelScenarioPrompt | undefined => {
  if (!scenario) return undefined
  return {
    id: scenario.id,
    title: scenario.title,
    difficulty: scenario.difficulty,
    personaSummary: `${scenario.profile.personalityType}. Presenting problem: ${scenario.profile.presentingProblem}. Triggers: ${scenario.profile.triggers.join(', ')}.`,
  }
}

const generateReplyContent = async (
  sessionRow: SessionRow,
  traineeMessage: MessageRow,
  turns: readonly TranscriptTurnRow[],
): Promise<{ content: string; model: string; attempts: number }> => {
  const scenario = selectScenario(loadScenarioCatalog(), sessionRow.scenario_id)
  const scenarioPrompt = buildScenarioPrompt(scenario)
  const generation = await generateClientReply({
    turns: turns.map((turn) => ({
      id: turn.id,
      content: turn.content,
      authorRole: turn.author_role,
    })),
    ...(scenarioPrompt ? { scenario: scenarioPrompt } : {}),
    traineeMessage: traineeMessage.content,
  })

  const content = generation.content.trim()
  if (
    content.length === 0 ||
    content.length > MAX_MESSAGE_CHARS ||
    content.includes('\0')
  ) {
    throw new TrainingModelError(
      'CLIENT_REPLY_INVALID',
      'Client reply output could not be stored as a message',
    )
  }

  return { content, model: generation.model, attempts: generation.attempts }
}

const messageResponse = (
  traineeMessage: MessageRow,
  clientMessage: MessageRow,
  replay: boolean,
): Response =>
  jsonResponse(
    {
      id: traineeMessage.id,
      content: traineeMessage.content,
      createdAt: toIsoTimestamp(traineeMessage.created_at),
      authorRole: traineeMessage.author_role,
      scenarioTurnIndex: traineeMessage.scenario_turn_index ?? null,
      replyRuleId: traineeMessage.reply_rule_id ?? null,
      replyStatus: 'generated' satisfies MessageReplyStatus,
      idempotentReplay: replay,
      clientReply: {
        id: clientMessage.id,
        content: clientMessage.content,
        createdAt: toIsoTimestamp(clientMessage.created_at),
        authorRole: clientMessage.author_role,
        scenarioTurnIndex: clientMessage.scenario_turn_index ?? null,
        replyRuleId: clientMessage.reply_rule_id ?? null,
      },
    },
    201,
    { 'Cache-Control': 'no-store' },
  )

const handleMessagePost = async (
  context: Parameters<APIRoute>[0],
): Promise<Response> => {
  const { request, params } = context
  const session = await getSession(request)
  if (!session) return jsonResponse({ error: 'Authentication required' }, 401)

  const origin = request.headers.get('origin')
  if (!origin || new URL(origin).origin !== new URL(request.url).origin) {
    return jsonResponse({ error: 'Invalid request origin' }, 403)
  }

  const sessionId = params['sessionId']
  if (!sessionId || !isUuid(sessionId)) {
    return jsonResponse({ error: 'Invalid session ID' }, 400)
  }

  const payload: unknown = await request.json().catch(() => null)
  if (
    typeof payload !== 'object' ||
    payload === null ||
    !('content' in payload) ||
    typeof payload.content !== 'string'
  ) {
    return jsonResponse({ error: 'Message content is required' }, 400)
  }

  if (payload.content.includes('\0')) {
    return jsonResponse({ error: 'Invalid message content' }, 400)
  }

  const content = payload.content.trim()
  if (content.length === 0 || content.length > MAX_MESSAGE_CHARS) {
    return jsonResponse({ error: 'Message must be 1 to 1000 characters' }, 400)
  }

  const submittedId = request.headers.get(MESSAGE_SUBMISSION_HEADER)?.trim()
  if (submittedId !== undefined && !isUuid(submittedId)) {
    return jsonResponse({ error: 'Invalid message submission ID' }, 400)
  }
  const submissionId = submittedId?.toLowerCase()

  try {
    // getSession() surfaces the Auth0 `sub` as user.id; sessions.therapist_id is
    // a uuid column, so resolve through the auth_accounts bridge first.
    //
    // Identity resolution performs the first Postgres round-trip. A bounded
    // acquisition failure is retryable, not an unresolvable principal, so it is
    // propagated and answered as the 503 below rather than denied as a 403.
    const actor = await resolveTrainingActor(session.user)
    if (!actor) {
      return jsonResponse({ error: 'User identity not resolved' }, 403)
    }
    if (!canUseTraineeJourney(actor.role)) {
      return jsonResponse(
        { error: 'Trainee journey access required', code: 'forbidden-role' },
        403,
      )
    }

    const messageId = await messageSubmissionId(
      sessionId,
      actor.userId,
      content,
      submissionId,
    )

    // Transaction A claims the trainee message and releases the session row
    // lock before any model call. A replay that already has its deterministic
    // reply returns here without touching the model.
    const claim = await transaction<ClaimOutcome>(async (client) => {
      const owned = await client.query<SessionRow>(SELECT_OWNED_SESSION_SQL, [
        sessionId,
        actor.userId,
        actor.workspaceId,
      ])
      const sessionRow = owned.rows[0]
      if (!sessionRow) return { status: 'not-found' }

      const inserted = await client.query<MessageRow>(
        INSERT_TRAINEE_MESSAGE_SQL,
        [messageId, sessionId, actor.userId, content],
      )
      let traineeMessage = inserted.rows[0]
      const created = traineeMessage !== undefined
      if (!traineeMessage) {
        // The insert returns nothing when this submission's deterministic id
        // already exists. Read it back scoped to the owner so a retry answers
        // with the same row instead of writing a second one.
        const existing = await client.query<MessageRow>(
          SELECT_SCOPED_MESSAGE_SQL,
          [messageId, sessionId, actor.userId],
        )
        traineeMessage = existing.rows[0]
        if (!traineeMessage) return { status: 'not-found' }
      }

      const traineeTurnIndex = traineeMessage.scenario_turn_index ?? 0
      const replyId = await clientReplyId(
        sessionId,
        traineeTurnIndex,
        traineeMessage.id,
      )
      const existingReplyResult = await client.query<MessageRow>(
        SELECT_SCOPED_MESSAGE_SQL,
        [replyId, sessionId, actor.userId],
      )
      const existingReply = existingReplyResult.rows[0] ?? null

      if (created) {
        await writeAuditEventStrict(
          {
            action: 'TRAINING_MESSAGE_SENT',
            userId: actor.userId,
            workspaceId: actor.workspaceId,
            severity: 'LOW',
            resourceType: 'training_session',
            resourceId: sessionId,
            status: 'success',
            metadata: {
              sessionId,
              messageId: traineeMessage.id,
              turnIndex: traineeTurnIndex,
            },
          },
          client,
        )
        await writeMessageJourneyEvents(client, {
          sessionId,
          workspaceId: actor.workspaceId,
          actorUserId: actor.userId,
          traineeMessageId: traineeMessage.id,
          traineeTurnIndex,
          clientReplyId: null,
          replyRuleId: null,
        })
      }

      let turns: TranscriptTurnRow[] = []
      if (!existingReply) {
        const turnsResult = await client.query<TranscriptTurnRow>(
          SELECT_SESSION_TURNS_SQL,
          [sessionId, actor.userId],
        )
        turns = turnsResult.rows
      }

      return {
        status: 'ok',
        sessionRow,
        traineeMessage,
        traineeTurnIndex,
        replyId,
        existingReply,
        turns,
      }
    })

    if (claim.status === 'not-found') {
      return jsonResponse({ error: 'Training session not found' }, 404)
    }

    if (claim.existingReply) {
      return messageResponse(claim.traineeMessage, claim.existingReply, true)
    }

    // The model call runs outside any transaction or row lock.
    const generation = await generateReplyContent(
      claim.sessionRow,
      claim.traineeMessage,
      claim.turns,
    )

    // Transaction B persists the validated reply, its provenance, and the
    // client-side journey event atomically. On a model failure this never runs,
    // so no fabricated client reply row is written.
    const persistedReply = await transaction<{
      readonly message: MessageRow
      readonly created: boolean
    }>(async (client) => {
      const inserted = await client.query<MessageRow>(INSERT_CLIENT_REPLY_SQL, [
        claim.replyId,
        sessionId,
        actor.userId,
        generation.content,
        claim.traineeTurnIndex + 1,
      ])
      let persisted = inserted.rows[0]
      const replyCreated = persisted !== undefined
      if (!persisted) {
        const existing = await client.query<MessageRow>(
          SELECT_SCOPED_MESSAGE_SQL,
          [claim.replyId, sessionId, actor.userId],
        )
        persisted = existing.rows[0]
        if (!persisted) throw new Error('Client reply was not persisted')
      }

      if (replyCreated) {
        await writeGenerationProvenance(client, {
          kind: 'client_reply',
          sessionId,
          workspaceId: actor.workspaceId,
          messageId: persisted.id,
          model: generation.model,
          attempts: generation.attempts,
        })
        await writeClientReplyJourneyEvent(client, {
          sessionId,
          workspaceId: actor.workspaceId,
          actorUserId: actor.userId,
          traineeMessageId: claim.traineeMessage.id,
          traineeTurnIndex: claim.traineeTurnIndex,
          clientReplyId: persisted.id,
          replyRuleId: persisted.reply_rule_id ?? null,
        })
      }

      return { message: persisted, created: replyCreated }
    })

    return messageResponse(
      claim.traineeMessage,
      persistedReply.message,
      !persistedReply.created,
    )
  } catch (error: unknown) {
    if (error instanceof TrainingModelError) {
      // The code is safe to log; prompt text, model output, and credentials
      // never enter the log line.
      console.error(`Training client reply generation failed (${error.code})`)
      const headers: Record<string, string> = {}
      if (error.retryAfterSeconds) {
        headers['Retry-After'] = error.retryAfterSeconds
      }
      return jsonResponse(
        {
          error: MODEL_ERROR_MESSAGES[error.code],
          code: error.code,
        },
        error.status,
        headers,
      )
    }
    // The acquisition bound in lib/db turns a hung pool connect into this
    // retryable failure well inside the deadline. Answer the same 503 shape:
    // the next attempt may succeed, so this is not a denial.
    if (isDatabaseUnavailableError(error)) {
      console.error('Training message database unavailable')
      return jsonResponse(
        { error: 'Training message temporarily unavailable' },
        503,
        { 'Retry-After': RETRY_AFTER_SECONDS },
      )
    }
    return jsonResponse({ error: 'Unable to save training message' }, 500)
  }
}

export const POST: APIRoute = async (context) => {
  try {
    return await withDeadline(
      handleMessagePost(context),
      MESSAGE_POST_DEADLINE_MS,
    )
  } catch (error: unknown) {
    if (error instanceof TrainingDataDeadlineExceededError) {
      // No identifier in the log line: the deadline is a transient
      // availability fact, not a statement about the session.
      console.error('Training message post deadline exceeded')
      return jsonResponse(
        { error: 'Training message temporarily unavailable' },
        503,
        { 'Retry-After': RETRY_AFTER_SECONDS },
      )
    }
    throw error
  }
}
