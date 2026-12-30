/**
 * Stored model-backed rubric feedback for training sessions.
 *
 * POST calls the configured training model for dimension scores and citations
 * outside any database row lock, validates the model output and citations
 * against persisted trainee turns, computes weighted/overall scores and the
 * feedback id server-side, and persists one system feedback row per transcript
 * revision with provenance, audit, and journey event rows. Replays and reloads
 * read the stored row without calling the model.
 */
import { writeAuditEventStrict } from '@/lib/audit/postgres'
import { getSession } from '@/lib/auth/session'
import {
  canUseTraineeJourney,
  isFacultyReviewer,
} from '@/lib/auth/training-roles'
import { isDatabaseUnavailableError, query, transaction } from '@/lib/db'
import { writeGenerationProvenance } from '@/lib/services/training/generation-provenance'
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
import {
  loadScenarioCatalog,
  selectScenario,
  type ApprovedScenario,
} from '@/lib/training/catalog'
import {
  generateRubricEvaluation,
  TrainingModelError,
  type TrainingModelErrorCode,
} from '@/lib/training/model-client'
import {
  buildRubricEvaluation,
  RubricInvalidError,
  TRANSCRIPT_ONE_SIDED_CODE,
  transcriptRevisionHash,
  type TranscriptTurnLike,
} from '@/lib/training/rubric'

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

const MODEL_ERROR_MESSAGES: Readonly<Record<TrainingModelErrorCode, string>> = {
  LLM_NOT_CONFIGURED: 'Training model is not configured',
  CLIENT_REPLY_UNAVAILABLE: 'Training feedback temporarily unavailable',
  CLIENT_REPLY_INVALID: 'Training model response was invalid',
  RUBRIC_INVALID: 'Training model response was invalid',
}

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

type FeedbackClaimOutcome =
  | { readonly status: 'not-found' }
  | { readonly status: 'one-sided' }
  | { readonly status: 'scenario-not-found' }
  | { readonly status: 'replay'; readonly row: FeedbackRow }
  | {
      readonly status: 'generate'
      readonly scenario: ApprovedScenario
      readonly rubricVersion: string
      readonly turns: readonly TranscriptTurnLike[]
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

const overallScoreFromDimensions = (dimensions: unknown): number => {
  if (!Array.isArray(dimensions)) return 0
  let weightedSum = 0
  for (const dimension of dimensions) {
    if (typeof dimension !== 'object' || dimension === null) continue
    const record = dimension as Record<string, unknown>
    const weightedScore = record['weightedScore']
    if (typeof weightedScore === 'number' && Number.isFinite(weightedScore)) {
      weightedSum += weightedScore
      continue
    }
    const score = record['score']
    const maxScore = record['maxScore']
    const weight = record['weight']
    if (
      typeof score === 'number' &&
      typeof maxScore === 'number' &&
      typeof weight === 'number' &&
      maxScore > 0
    ) {
      weightedSum += (score / maxScore) * weight
    }
  }
  return Math.round(weightedSum * 1000) / 10
}

const toFeedbackJson = (row: FeedbackRow) => ({
  id: row.id,
  sessionId: row.session_id,
  authorRole: row.author_role,
  authorUserId: row.author_user_id ?? null,
  transcriptRevisionHash: row.transcript_revision_hash,
  rubricVersion: row.rubric_version,
  dimensions: row.dimensions,
  overallScore: overallScoreFromDimensions(row.dimensions),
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
    // Transaction A locks the session only long enough to claim the revision
    // and release the lock before any model call. A stored revision returns
    // here without touching the model.
    const claim = await transaction<FeedbackClaimOutcome>(async (client) => {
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

      const turns = messages.rows.map((row) => ({
        id: row.id,
        content: row.content,
        authorRole: row.author_role,
      }))
      const revisionHash = await transcriptRevisionHash(turns)
      const existing = await client.query<FeedbackRow>(
        SELECT_SYSTEM_FEEDBACK_BY_REVISION_SQL,
        [sessionId, revisionHash],
      )
      const existingRow = existing.rows[0]
      if (existingRow) {
        return { status: 'replay', row: existingRow }
      }

      const scenario = selectScenario(catalog, sessionRow.scenario_id)
      if (catalog.status !== 'approved' || !scenario) {
        return { status: 'scenario-not-found' }
      }

      return {
        status: 'generate',
        scenario,
        rubricVersion: catalog.approval.rubricVersion,
        turns,
      }
    })

    if (claim.status === 'not-found') {
      return jsonResponse({ error: 'Training session not found' }, 404)
    }
    if (claim.status === 'one-sided') {
      return jsonResponse(
        {
          error: 'Transcript needs both trainee and client turns',
          code: TRANSCRIPT_ONE_SIDED_CODE,
        },
        409,
      )
    }
    if (claim.status === 'scenario-not-found') {
      return jsonResponse(
        { error: 'Scenario not found', code: 'scenario-not-found' },
        404,
      )
    }
    if (claim.status === 'replay') {
      return jsonResponse(
        { ...toFeedbackJson(claim.row), idempotentReplay: true },
        200,
        { 'Cache-Control': 'no-store' },
      )
    }

    // The model call runs outside any transaction or row lock.
    const generation = await generateRubricEvaluation({
      sessionId,
      rubricVersion: claim.rubricVersion,
      turns: claim.turns,
      rubric: claim.scenario.rubric,
    })
    const evaluation = await buildRubricEvaluation({
      sessionId,
      rubric: claim.scenario.rubric,
      rubricVersion: claim.rubricVersion,
      turns: claim.turns,
      modelDimensions: generation.dimensions,
      modelComments: generation.comments,
    })

    // Transaction B persists the validated row, provenance, audit, and
    // journey event atomically. On a model or validation failure this never
    // runs, so no fabricated feedback row is written.
    const persisted = await transaction<{
      readonly row: FeedbackRow
      readonly created: boolean
    }>(async (client) => {
      const inserted = await client.query<FeedbackRow>(INSERT_FEEDBACK_SQL, [
        evaluation.feedbackId,
        sessionId,
        evaluation.transcriptRevisionHash,
        evaluation.rubricVersion,
        JSON.stringify(evaluation.dimensions),
        evaluation.citedTurnIds,
        evaluation.comments,
      ])
      let row = inserted.rows[0]
      const created = row !== undefined
      if (!row) {
        const replay = await client.query<FeedbackRow>(
          SELECT_SYSTEM_FEEDBACK_BY_REVISION_SQL,
          [sessionId, evaluation.transcriptRevisionHash],
        )
        row = replay.rows[0]
        if (!row) {
          throw new Error('Feedback replay could not be resolved')
        }
      }

      if (created) {
        await writeGenerationProvenance(client, {
          kind: 'rubric',
          sessionId,
          workspaceId: actor.workspaceId,
          feedbackId: row.id,
          model: generation.model,
          attempts: generation.attempts,
        })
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
              feedbackId: row.id,
              scenarioId: claim.scenario.id,
              rubricVersion: row.rubric_version,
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
              messageId: row.id,
              metadata: {
                feedbackId: row.id,
                rubricVersion: row.rubric_version,
              },
            },
            client,
          )
        }
      }

      return { row, created }
    })

    return jsonResponse(
      {
        ...toFeedbackJson(persisted.row),
        idempotentReplay: !persisted.created,
      },
      persisted.created ? 201 : 200,
      { 'Cache-Control': 'no-store' },
    )
  } catch (error: unknown) {
    if (error instanceof TrainingModelError) {
      // The code is safe to log; prompt text, model output, and credentials
      // never enter the log line.
      console.error(`Training feedback generation failed (${error.code})`)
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
    if (error instanceof RubricInvalidError) {
      console.error(`Training feedback validation failed (${error.code})`)
      return jsonResponse(
        {
          error: MODEL_ERROR_MESSAGES.RUBRIC_INVALID,
          code: error.code,
        },
        502,
      )
    }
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
