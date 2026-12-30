/**
 * Stored deterministic rubric feedback for training sessions.
 *
 * POST evaluates a two-sided transcript once and persists one system feedback
 * row per transcript revision. Replays and reloads read the stored row; the
 * rubric engine is never re-run for an already-stored revision.
 */
import { writeAuditEventStrict } from '@/lib/audit/postgres'
import { getSession } from '@/lib/auth/session'
import {
  canUseTraineeJourney,
  isFacultyReviewer,
} from '@/lib/auth/training-roles'
import { isDatabaseUnavailableError, query, transaction } from '@/lib/db'
import {
  journeyEventsTableExists,
  writeJourneyEventStrict,
} from '@/lib/services/training/journey-events'
import {
  TrainingDataDeadlineExceededError,
  TRAINING_DATA_DEADLINE_MS,
  withDeadline,
} from '@/lib/services/training/session-api'
import {
  isUuid,
  jsonResponse,
  resolveTrainingActor,
  RETRY_AFTER_SECONDS,
  toIsoTimestamp,
  type TrainingActor,
} from '@/lib/services/training/session-http'
import { loadScenarioCatalog, selectScenario } from '@/lib/training/catalog'
import { evaluateRubric } from '@/lib/training/rubric'

const FEEDBACK_COLUMNS = `id, session_id, author_role, author_user_id,
       transcript_revision_hash, rubric_version, dimensions, cited_turn_ids,
       comments, created_at`

const SELECT_OWNED_SESSION_SQL = `SELECT id, therapist_id, workspace_id, scenario_id, scenario_version
FROM sessions
WHERE id = $1
  AND workspace_id = $2
  AND session_type = 'training'
  AND (context->>'practice' = 'true' OR context->>'synthetic' = 'true')
FOR UPDATE`

const SELECT_VISIBLE_SESSION_SQL = `SELECT id, therapist_id, workspace_id
FROM sessions
WHERE id = $1
  AND workspace_id = $2
  AND session_type = 'training'
  AND (context->>'practice' = 'true' OR context->>'synthetic' = 'true')
LIMIT 1`

const SELECT_SESSION_MESSAGES_SQL = `SELECT id, content, author_role, scenario_turn_index, reply_rule_id, created_at
FROM training_session_messages
WHERE session_id = $1 AND therapist_id = $2
ORDER BY created_at ASC, id ASC
LIMIT 500`

const SELECT_SYSTEM_FEEDBACK_BY_REVISION_SQL = `SELECT ${FEEDBACK_COLUMNS}
FROM training_session_feedback
WHERE session_id = $1
  AND transcript_revision_hash = $2
  AND author_role = 'system'
LIMIT 1`

const SELECT_FEEDBACK_ROWS_SQL = `SELECT ${FEEDBACK_COLUMNS}
FROM training_session_feedback
WHERE session_id = $1
ORDER BY created_at DESC, id ASC
LIMIT 100`

const INSERT_FEEDBACK_SQL = `INSERT INTO training_session_feedback
  (id, session_id, author_role, author_user_id, transcript_revision_hash,
   rubric_version, dimensions, cited_turn_ids, comments)
VALUES ($1, $2, 'system', NULL, $3, $4, $5::jsonb, $6::uuid[], $7)
ON CONFLICT DO NOTHING
RETURNING ${FEEDBACK_COLUMNS}`

type FeedbackSessionRow = {
  id: string
  therapist_id: string
  workspace_id: string
  scenario_id: string | null
  scenario_version: string | null
}

type FeedbackMessageRow = {
  id: string
  content: string
  author_role: string | null
  scenario_turn_index: number | null
  reply_rule_id: string | null
  created_at: Date
}

type FeedbackRow = {
  id: string
  session_id: string
  author_role: string
  author_user_id: string | null
  transcript_revision_hash: string
  rubric_version: string
  dimensions: unknown
  cited_turn_ids: string[] | null
  comments: string | null
  created_at: Date
}

type FeedbackOutcome =
  | { readonly status: 'not-found' }
  | { readonly status: 'one-sided' }
  | { readonly status: 'scenario-not-found' }
  | {
      readonly status: 'ok'
      readonly row: FeedbackRow
      readonly created: boolean
    }

const isUndefinedTableError = (error: unknown): boolean =>
  (error as { code?: string } | null)?.code === '42P01'

const canAccessSession = (
  actor: TrainingActor,
  session: FeedbackSessionRow,
): boolean =>
  session.therapist_id === actor.userId || isFacultyReviewer(actor.role)

const canUseFeedback = (actor: TrainingActor): boolean =>
  canUseTraineeJourney(actor.role) || isFacultyReviewer(actor.role)

const toFeedbackJson = (row: FeedbackRow) => ({
  id: row.id,
  sessionId: row.session_id,
  authorRole: row.author_role,
  authorUserId: row.author_user_id ?? null,
  transcriptRevisionHash: row.transcript_revision_hash,
  rubricVersion: row.rubric_version,
  dimensions: row.dimensions,
  citedTurnIds: row.cited_turn_ids ?? [],
  comments: row.comments ?? null,
  createdAt: toIsoTimestamp(row.created_at),
})

const hasBothTranscriptSides = (messages: readonly FeedbackMessageRow[]) => {
  let hasTrainee = false
  let hasClient = false
  for (const message of messages) {
    if ((message.author_role ?? 'trainee') === 'trainee') hasTrainee = true
    if (message.author_role === 'client') hasClient = true
    if (hasTrainee && hasClient) return true
  }
  return false
}

const loadFeedbackRows = async (sessionId: string): Promise<FeedbackRow[]> => {
  try {
    const result = await query<FeedbackRow>(SELECT_FEEDBACK_ROWS_SQL, [
      sessionId,
    ])
    return result.rows
  } catch (error: unknown) {
    // Migration 033 lands after the foundation routes; until the feedback
    // table exists there are no stored rows to return.
    if (isUndefinedTableError(error)) return []
    throw error
  }
}

const unavailableResponse = () =>
  jsonResponse({ error: 'Training feedback temporarily unavailable' }, 503, {
    'Retry-After': RETRY_AFTER_SECONDS,
  })

const loadTrainingFeedback = async (
  request: Request,
  sessionId: string | undefined,
): Promise<Response> => {
  const session = await getSession(request)
  if (!session) return jsonResponse({ error: 'Authentication required' }, 401)
  if (!sessionId || !isUuid(sessionId)) {
    return jsonResponse({ error: 'Invalid session ID' }, 400)
  }

  try {
    const actor = await resolveTrainingActor(session.user)
    if (!actor) {
      return jsonResponse({ error: 'User identity not resolved' }, 403)
    }
    if (!canUseFeedback(actor)) {
      return jsonResponse(
        {
          error: 'Training feedback access required',
          code: 'forbidden-role',
        },
        403,
      )
    }

    const sessionResult = await query<FeedbackSessionRow>(
      SELECT_VISIBLE_SESSION_SQL,
      [sessionId, actor.workspaceId],
    )
    const sessionRow = sessionResult.rows[0]
    if (!sessionRow || !canAccessSession(actor, sessionRow)) {
      return jsonResponse({ error: 'Training session not found' }, 404)
    }

    const rows = await loadFeedbackRows(sessionId)
    const feedback = rows.map(toFeedbackJson)
    return jsonResponse(
      {
        sessionId,
        count: feedback.length,
        feedback,
        latest: feedback[0] ?? null,
      },
      200,
      { 'Cache-Control': 'no-store' },
    )
  } catch (error: unknown) {
    if (isDatabaseUnavailableError(error)) {
      console.error('Training feedback database unavailable')
      return unavailableResponse()
    }
    console.error('Error loading training feedback:', error)
    return jsonResponse({ error: 'Internal server error' }, 500)
  }
}

const generateTrainingFeedback = async (
  request: Request,
  sessionId: string | undefined,
): Promise<Response> => {
  const session = await getSession(request)
  if (!session) return jsonResponse({ error: 'Authentication required' }, 401)
  if (!sessionId || !isUuid(sessionId)) {
    return jsonResponse({ error: 'Invalid session ID' }, 400)
  }

  try {
    const actor = await resolveTrainingActor(session.user)
    if (!actor) {
      return jsonResponse({ error: 'User identity not resolved' }, 403)
    }
    if (!canUseFeedback(actor)) {
      return jsonResponse(
        {
          error: 'Training feedback access required',
          code: 'forbidden-role',
        },
        403,
      )
    }

    const catalog = loadScenarioCatalog()
    const outcome = await transaction<FeedbackOutcome>(async (client) => {
      const owned = await client.query<FeedbackSessionRow>(
        SELECT_OWNED_SESSION_SQL,
        [sessionId, actor.workspaceId],
      )
      const sessionRow = owned.rows[0]
      if (!sessionRow || !canAccessSession(actor, sessionRow)) {
        return { status: 'not-found' }
      }

      const messages = await client.query<FeedbackMessageRow>(
        SELECT_SESSION_MESSAGES_SQL,
        [sessionId, sessionRow.therapist_id],
      )
      if (!hasBothTranscriptSides(messages.rows)) {
        return { status: 'one-sided' }
      }

      const scenario = selectScenario(catalog, sessionRow.scenario_id)
      if (catalog.status !== 'approved' || !scenario) {
        return { status: 'scenario-not-found' }
      }

      const evaluation = await evaluateRubric({
        sessionId,
        rubric: scenario.rubric,
        rubricVersion: catalog.approval.rubricVersion,
        turns: messages.rows.map((row) => ({
          id: row.id,
          content: row.content,
          authorRole: row.author_role,
        })),
      })

      const existing = await client.query<FeedbackRow>(
        SELECT_SYSTEM_FEEDBACK_BY_REVISION_SQL,
        [sessionId, evaluation.transcriptRevisionHash],
      )
      const existingRow = existing.rows[0]
      if (existingRow) {
        return { status: 'ok', row: existingRow, created: false }
      }

      const inserted = await client.query<FeedbackRow>(INSERT_FEEDBACK_SQL, [
        evaluation.feedbackId,
        sessionId,
        evaluation.transcriptRevisionHash,
        evaluation.rubricVersion,
        JSON.stringify(evaluation.dimensions),
        evaluation.citedTurnIds,
        evaluation.comments,
      ])
      const insertedRow = inserted.rows[0]
      if (!insertedRow) {
        const replay = await client.query<FeedbackRow>(
          SELECT_SYSTEM_FEEDBACK_BY_REVISION_SQL,
          [sessionId, evaluation.transcriptRevisionHash],
        )
        const replayRow = replay.rows[0]
        if (!replayRow) {
          throw new Error('Feedback replay could not be resolved')
        }
        return { status: 'ok', row: replayRow, created: false }
      }

      await writeAuditEventStrict(
        {
          action: 'TRAINING_FEEDBACK_GENERATED',
          userId: actor.userId,
          workspaceId: actor.workspaceId,
          severity: 'LOW',
          resourceType: 'training_session',
          resourceId: sessionId,
          status: 'success',
          metadata: {
            sessionId,
            feedbackId: insertedRow.id,
            scenarioId: scenario.id,
            rubricVersion: insertedRow.rubric_version,
            turnIds: evaluation.citedTurnIds,
          },
        },
        client,
      )
      if (await journeyEventsTableExists(client)) {
        await writeJourneyEventStrict(
          {
            eventType: 'TRAINING_FEEDBACK_GENERATED',
            sessionId,
            workspaceId: actor.workspaceId,
            actorUserId: actor.userId,
            messageId: insertedRow.id,
            metadata: {
              feedbackId: insertedRow.id,
              rubricVersion: insertedRow.rubric_version,
            },
          },
          client,
        )
      }

      return { status: 'ok', row: insertedRow, created: true }
    })

    if (outcome.status === 'not-found') {
      return jsonResponse({ error: 'Training session not found' }, 404)
    }
    if (outcome.status === 'one-sided') {
      return jsonResponse(
        {
          error: 'Transcript needs both trainee and client turns',
          code: 'coaching-transcript-one-sided',
        },
        409,
      )
    }
    if (outcome.status === 'scenario-not-found') {
      return jsonResponse(
        { error: 'Scenario not found', code: 'scenario-not-found' },
        404,
      )
    }

    return jsonResponse(
      {
        ...toFeedbackJson(outcome.row),
        idempotentReplay: !outcome.created,
      },
      outcome.created ? 201 : 200,
      { 'Cache-Control': 'no-store' },
    )
  } catch (error: unknown) {
    if (isDatabaseUnavailableError(error)) {
      console.error('Training feedback database unavailable')
      return unavailableResponse()
    }
    console.error('Error generating training feedback:', error)
    return jsonResponse({ error: 'Internal server error' }, 500)
  }
}

export const getTrainingFeedbackResponse = async (
  request: Request,
  sessionId: string | undefined,
): Promise<Response> => {
  try {
    return await withDeadline(
      loadTrainingFeedback(request, sessionId),
      TRAINING_DATA_DEADLINE_MS,
    )
  } catch (error: unknown) {
    if (error instanceof TrainingDataDeadlineExceededError) {
      console.error('Training feedback load deadline exceeded')
      return unavailableResponse()
    }
    throw error
  }
}

export const postTrainingFeedbackResponse = async (
  request: Request,
  sessionId: string | undefined,
): Promise<Response> => {
  try {
    return await withDeadline(
      generateTrainingFeedback(request, sessionId),
      TRAINING_DATA_DEADLINE_MS,
    )
  } catch (error: unknown) {
    if (error instanceof TrainingDataDeadlineExceededError) {
      console.error('Training feedback generation deadline exceeded')
      return unavailableResponse()
    }
    throw error
  }
}
