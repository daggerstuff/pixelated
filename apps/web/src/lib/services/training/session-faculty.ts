/**
 * Faculty review API for workspace-scoped training sessions.
 *
 * Faculty reviewers (and admins through the wildcard permission) list synthetic
 * training sessions in their own workspace, read a transcript with stored
 * feedback, and post faculty feedback. Role and workspace both come from the
 * database `users` row resolved for the caller, so a token claim alone cannot
 * grant review access.
 */
import { writeAuditEvent, writeAuditEventStrict } from '@/lib/audit/postgres'
import { getSession } from '@/lib/auth/session'
import { isFacultyReviewer } from '@/lib/auth/training-roles'
import { isDatabaseUnavailableError, query, transaction } from '@/lib/db'
import {
  journeyEventsTableExists,
  writeJourneyEventStrict,
} from '@/lib/services/training/journey-events'
import {
  buildScenarioMetadata,
  toTrainingResponse,
  TrainingDataDeadlineExceededError,
  TRAINING_DATA_DEADLINE_MS,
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
import { loadScenarioCatalog } from '@/lib/training/catalog'
import { transcriptRevisionHash } from '@/lib/training/rubric'

const FACULTY_FEEDBACK_RUBRIC_VERSION = 'faculty-review-v1'
const FACULTY_FEEDBACK_MAX_COMMENTS_LENGTH = 4000
const FACULTY_FEEDBACK_MAX_CITED_TURNS = 100

const FEEDBACK_COLUMNS = `id, session_id, author_role, author_user_id,
       transcript_revision_hash, rubric_version, dimensions, cited_turn_ids,
       comments, created_at`

const LIST_FACULTY_SESSIONS_SQL = `SELECT s.id, s.therapist_id, u.name AS trainee_name,
       s.scenario_id, s.scenario_version, s.attempt_number,
       s.parent_session_id, s.state, s.created_at,
       COALESCE(f.feedback_count, 0)::int AS feedback_count,
       COALESCE(f.system_feedback_count, 0)::int AS system_feedback_count,
       COALESCE(f.faculty_feedback_count, 0)::int AS faculty_feedback_count,
       f.latest_feedback_at
FROM sessions s
LEFT JOIN users u
  ON u.id = s.therapist_id AND u.workspace_id = s.workspace_id
LEFT JOIN LATERAL (
  SELECT COUNT(*) AS feedback_count,
         COUNT(*) FILTER (WHERE fb.author_role = 'system') AS system_feedback_count,
         COUNT(*) FILTER (WHERE fb.author_role = 'faculty') AS faculty_feedback_count,
         MAX(fb.created_at) AS latest_feedback_at
  FROM training_session_feedback fb
  WHERE fb.session_id = s.id
) f ON true
WHERE s.workspace_id = $1
  AND s.session_type = 'training'
  AND (s.context->>'practice' = 'true' OR s.context->>'synthetic' = 'true')
ORDER BY s.created_at DESC, s.id DESC
LIMIT 200`

const SELECT_FACULTY_SESSION_SQL = `SELECT s.id, s.therapist_id, s.workspace_id, s.context,
       s.scenario_id, s.scenario_version, s.attempt_number,
       s.parent_session_id, s.state, s.created_at,
       u.name AS trainee_name
FROM sessions s
LEFT JOIN users u
  ON u.id = s.therapist_id AND u.workspace_id = s.workspace_id
WHERE s.id = $1
  AND s.workspace_id = $2
  AND s.session_type = 'training'
  AND (s.context->>'practice' = 'true' OR s.context->>'synthetic' = 'true')
LIMIT 1`

const SELECT_SESSION_MESSAGES_SQL = `SELECT id, content, author_role, scenario_turn_index, reply_rule_id, created_at
FROM training_session_messages
WHERE session_id = $1 AND therapist_id = $2
ORDER BY created_at ASC, id ASC
LIMIT 500`

const SELECT_ATTEMPT_CHAIN_SQL = `WITH RECURSIVE ancestors AS (
         SELECT s.id, s.parent_session_id, 0 AS depth
         FROM sessions s
         WHERE s.id = $1
           AND s.therapist_id = $2
           AND s.workspace_id = $3
         UNION ALL
         SELECT p.id, p.parent_session_id, a.depth + 1
         FROM sessions p
         JOIN ancestors a ON p.id = a.parent_session_id
         WHERE p.therapist_id = $2
           AND p.workspace_id = $3
           AND a.depth < 100
       ),
       root AS (
         SELECT id FROM ancestors WHERE parent_session_id IS NULL LIMIT 1
       ),
       chain AS (
         SELECT s.id, s.parent_session_id, s.attempt_number, s.state,
                s.created_at
         FROM sessions s
         JOIN root r ON s.id = r.id
         UNION ALL
         SELECT c.id, c.parent_session_id, c.attempt_number, c.state,
                c.created_at
         FROM sessions c
         JOIN chain ch ON c.parent_session_id = ch.id
         WHERE c.therapist_id = $2
           AND c.workspace_id = $3
       )
       SELECT id, parent_session_id, attempt_number, state, created_at
       FROM chain
       ORDER BY attempt_number ASC, created_at ASC
       LIMIT 50`

const SELECT_FEEDBACK_ROWS_SQL = `SELECT ${FEEDBACK_COLUMNS}
FROM training_session_feedback
WHERE session_id = $1
ORDER BY created_at DESC, id ASC
LIMIT 100`

const SELECT_FEEDBACK_BY_ID_SQL = `SELECT ${FEEDBACK_COLUMNS}
FROM training_session_feedback
WHERE id = $1
LIMIT 1`

const INSERT_FACULTY_FEEDBACK_SQL = `INSERT INTO training_session_feedback
  (id, session_id, author_role, author_user_id, transcript_revision_hash,
   rubric_version, dimensions, cited_turn_ids, comments)
VALUES ($1, $2, 'faculty', $3, $4, $5, $6::jsonb, $7::uuid[], $8)
ON CONFLICT (id) DO NOTHING
RETURNING ${FEEDBACK_COLUMNS}`

type FacultySessionListRow = {
  id: string
  therapist_id: string
  trainee_name: string | null
  scenario_id: string | null
  scenario_version: string | null
  attempt_number: number
  parent_session_id: string | null
  state: string | null
  created_at: Date
  feedback_count: number | string
  system_feedback_count: number | string
  faculty_feedback_count: number | string
  latest_feedback_at: Date | null
}

type FacultySessionRow = {
  id: string
  therapist_id: string
  workspace_id: string
  context: unknown
  scenario_id: string | null
  scenario_version: string | null
  attempt_number: number
  parent_session_id: string | null
  state: string | null
  created_at: Date
  trainee_name: string | null
}

type FacultyMessageRow = {
  id: string
  content: string
  author_role: string | null
  scenario_turn_index: number | null
  reply_rule_id: string | null
  created_at: Date
}

type AttemptChainRow = {
  id: string
  parent_session_id: string | null
  attempt_number: number
  state: string | null
  created_at: Date
}

type FacultyFeedbackRow = {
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

type FacultyFeedbackDimension = {
  id: string
  label: string
  description: string
  score: number
  maxScore: number
  weight: number
  weightedScore: number
  matchedIndicators: string[]
  citedTurnIds: string[]
}

type ParsedFeedbackInput = {
  readonly comments: string | null
  readonly citedTurnIds: string[]
  readonly dimensions: FacultyFeedbackDimension[]
}

type FeedbackOutcome =
  | { readonly status: 'not-found' }
  | { readonly status: 'invalid-citation' }
  | {
      readonly status: 'ok'
      readonly row: FacultyFeedbackRow
      readonly created: boolean
    }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isString = (value: unknown): value is string => typeof value === 'string'

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value)

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === 'string')

const forbiddenRoleResponse = () =>
  jsonResponse(
    { error: 'Faculty review access required', code: 'forbidden-role' },
    403,
  )

const unavailableResponse = () =>
  jsonResponse({ error: 'Faculty review temporarily unavailable' }, 503, {
    'Retry-After': RETRY_AFTER_SECONDS,
  })

const toFeedbackJson = (row: FacultyFeedbackRow) => ({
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

const buildScenarioLookup = () => {
  const catalog = loadScenarioCatalog()
  const lookup = new Map<string, { title: string; difficulty: string }>()
  if (catalog.status === 'approved') {
    for (const scenario of catalog.scenarios) {
      lookup.set(scenario.id, {
        title: scenario.title,
        difficulty: scenario.difficulty,
      })
    }
  }
  return lookup
}

const loadAttemptChain = async (
  sessionRow: FacultySessionRow,
  ownerId: string,
  workspaceId: string,
): Promise<AttemptChainRow[]> => {
  const chainResult = await query<AttemptChainRow>(SELECT_ATTEMPT_CHAIN_SQL, [
    sessionRow.id,
    ownerId,
    workspaceId,
  ])
  if (chainResult.rows.length > 0) return chainResult.rows
  return [
    {
      id: sessionRow.id,
      parent_session_id: sessionRow.parent_session_id ?? null,
      attempt_number: sessionRow.attempt_number ?? 1,
      state: sessionRow.state ?? 'active',
      created_at: sessionRow.created_at ?? new Date(0),
    },
  ]
}

const handleListFacultySessions = async (
  request: Request,
): Promise<Response> => {
  const session = await getSession(request)
  if (!session) return jsonResponse({ error: 'Authentication required' }, 401)

  try {
    const actor = await resolveTrainingActor(session.user)
    if (!actor) {
      return jsonResponse({ error: 'User identity not resolved' }, 403)
    }
    if (!isFacultyReviewer(actor.role)) {
      return forbiddenRoleResponse()
    }

    const result = await query<FacultySessionListRow>(
      LIST_FACULTY_SESSIONS_SQL,
      [actor.workspaceId],
    )
    const scenarios = buildScenarioLookup()
    const sessions = result.rows.map((row) => {
      const scenario = row.scenario_id
        ? scenarios.get(row.scenario_id)
        : undefined
      const feedbackCount = Number(row.feedback_count ?? 0)
      const systemCount = Number(row.system_feedback_count ?? 0)
      const facultyCount = Number(row.faculty_feedback_count ?? 0)
      return {
        sessionId: row.id,
        traineeId: row.therapist_id,
        traineeName: row.trainee_name ?? null,
        scenarioId: row.scenario_id,
        scenarioVersion: row.scenario_version,
        scenarioTitle: scenario?.title ?? null,
        difficulty: scenario?.difficulty ?? null,
        attemptNumber: row.attempt_number,
        parentSessionId: row.parent_session_id,
        state: row.state ?? 'active',
        createdAt: toIsoTimestamp(row.created_at),
        feedbackStatus:
          facultyCount > 0 ? 'faculty' : feedbackCount > 0 ? 'system' : 'none',
        feedback: {
          count: feedbackCount,
          systemCount,
          facultyCount,
          latestAt: row.latest_feedback_at
            ? toIsoTimestamp(row.latest_feedback_at)
            : null,
        },
      }
    })

    await writeAuditEvent({
      action: 'FACULTY_REVIEW_READ',
      userId: actor.userId,
      workspaceId: actor.workspaceId,
      severity: 'LOW',
      resourceType: 'training_faculty_review',
      resourceId: null,
      status: 'success',
      metadata: { count: sessions.length },
    })

    return jsonResponse({ count: sessions.length, sessions }, 200, {
      'Cache-Control': 'no-store',
    })
  } catch (error: unknown) {
    if (isDatabaseUnavailableError(error)) {
      console.error('Faculty session list database unavailable')
      return unavailableResponse()
    }
    console.error('Error listing faculty sessions:', error)
    return jsonResponse({ error: 'Internal server error' }, 500)
  }
}

const handleGetFacultySession = async (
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
    if (!isFacultyReviewer(actor.role)) {
      return forbiddenRoleResponse()
    }

    const sessionResult = await query<FacultySessionRow>(
      SELECT_FACULTY_SESSION_SQL,
      [sessionId, actor.workspaceId],
    )
    const sessionRow = sessionResult.rows[0]
    if (!sessionRow) {
      return jsonResponse({ error: 'Training session not found' }, 404)
    }

    const messages = await query<FacultyMessageRow>(
      SELECT_SESSION_MESSAGES_SQL,
      [sessionId, sessionRow.therapist_id],
    )
    const feedbackResult = await query<FacultyFeedbackRow>(
      SELECT_FEEDBACK_ROWS_SQL,
      [sessionId],
    )
    const chain = await loadAttemptChain(
      sessionRow,
      sessionRow.therapist_id,
      actor.workspaceId,
    )
    const rootSessionId = chain[0]?.id ?? sessionRow.id
    const trainingData = toTrainingResponse(sessionRow.context)
    const feedback = feedbackResult.rows.map(toFeedbackJson)
    const systemFeedback = feedback.filter(
      (item) => item.authorRole === 'system',
    )

    await writeAuditEvent({
      action: 'FACULTY_REVIEW_READ',
      userId: actor.userId,
      workspaceId: actor.workspaceId,
      severity: 'LOW',
      resourceType: 'training_session',
      resourceId: sessionId,
      status: 'success',
      metadata: { sessionId, count: messages.rows.length },
    })

    return jsonResponse(
      {
        sessionId: sessionRow.id,
        traineeId: sessionRow.therapist_id,
        traineeName: sessionRow.trainee_name ?? null,
        trainee: {
          id: sessionRow.therapist_id,
          name: sessionRow.trainee_name ?? null,
        },
        scenarioId: sessionRow.scenario_id,
        scenarioVersion: sessionRow.scenario_version,
        scenario: buildScenarioMetadata(
          sessionRow.scenario_id,
          sessionRow.scenario_version,
        ),
        attemptNumber: sessionRow.attempt_number ?? 1,
        parentSessionId: sessionRow.parent_session_id ?? null,
        rootSessionId,
        state: sessionRow.state ?? 'active',
        createdAt: toIsoTimestamp(sessionRow.created_at),
        ...(trainingData ?? {}),
        messages: messages.rows.map((message) => ({
          id: message.id,
          content: message.content,
          authorRole: message.author_role ?? 'trainee',
          scenarioTurnIndex: message.scenario_turn_index ?? null,
          replyRuleId: message.reply_rule_id ?? null,
          createdAt: toIsoTimestamp(message.created_at),
        })),
        attemptChain: chain.map((attempt) => ({
          sessionId: attempt.id,
          attemptNumber: attempt.attempt_number,
          parentSessionId: attempt.parent_session_id,
          isCurrent: attempt.id === sessionId,
          state: attempt.state ?? 'active',
          createdAt: toIsoTimestamp(attempt.created_at),
        })),
        feedback,
        systemFeedback,
        feedbackSummary: {
          count: feedback.length,
          latest: feedback[0] ?? null,
        },
      },
      200,
      { 'Cache-Control': 'no-store' },
    )
  } catch (error: unknown) {
    if (isDatabaseUnavailableError(error)) {
      console.error('Faculty session read database unavailable')
      return unavailableResponse()
    }
    console.error('Error reading faculty session:', error)
    return jsonResponse({ error: 'Internal server error' }, 500)
  }
}

const parseDimensions = (value: unknown): FacultyFeedbackDimension[] | null => {
  if (value === undefined) return []
  if (!Array.isArray(value)) return null
  const dimensions: FacultyFeedbackDimension[] = []
  for (const item of value) {
    if (!isRecord(item)) return null
    if (
      !isString(item['id']) ||
      !isString(item['label']) ||
      !isString(item['description']) ||
      !isFiniteNumber(item['score']) ||
      !isFiniteNumber(item['maxScore']) ||
      !isFiniteNumber(item['weight']) ||
      !isFiniteNumber(item['weightedScore']) ||
      !isStringArray(item['matchedIndicators']) ||
      !isStringArray(item['citedTurnIds'])
    ) {
      return null
    }
    dimensions.push({
      id: item['id'],
      label: item['label'],
      description: item['description'],
      score: item['score'],
      maxScore: item['maxScore'],
      weight: item['weight'],
      weightedScore: item['weightedScore'],
      matchedIndicators: item['matchedIndicators'],
      citedTurnIds: item['citedTurnIds'],
    })
  }
  return dimensions
}

const parseFeedbackInput = (
  raw: unknown,
): { ok: true; value: ParsedFeedbackInput } | { ok: false; error: string } => {
  if (!isRecord(raw)) {
    return { ok: false, error: 'Invalid request body' }
  }

  const rawComments = raw['comments']
  let comments: string | null = null
  if (rawComments !== undefined && rawComments !== null) {
    if (!isString(rawComments)) {
      return { ok: false, error: 'Invalid feedback comments' }
    }
    const trimmed = rawComments.trim()
    if (trimmed.length > FACULTY_FEEDBACK_MAX_COMMENTS_LENGTH) {
      return { ok: false, error: 'Feedback comments are too long' }
    }
    comments = trimmed.length > 0 ? trimmed : null
  }

  const rawCited = raw['citedTurnIds']
  const citedTurnIds: string[] = []
  if (rawCited !== undefined && rawCited !== null) {
    if (!Array.isArray(rawCited)) {
      return { ok: false, error: 'Invalid cited turn ids' }
    }
    if (rawCited.length > FACULTY_FEEDBACK_MAX_CITED_TURNS) {
      return { ok: false, error: 'Too many cited turn ids' }
    }
    const seen = new Set<string>()
    for (const item of rawCited) {
      if (!isString(item) || !isUuid(item)) {
        return { ok: false, error: 'Invalid cited turn ids' }
      }
      if (seen.has(item)) continue
      seen.add(item)
      citedTurnIds.push(item)
    }
  }

  const dimensions = parseDimensions(raw['dimensions'])
  if (!dimensions) {
    return { ok: false, error: 'Invalid feedback dimensions' }
  }

  if (!comments && citedTurnIds.length === 0 && dimensions.length === 0) {
    return {
      ok: false,
      error: 'Faculty feedback requires comments or cited turn ids',
    }
  }

  return { ok: true, value: { comments, citedTurnIds, dimensions } }
}

const handlePostFacultyFeedback = async (
  request: Request,
  sessionId: string | undefined,
): Promise<Response> => {
  const session = await getSession(request)
  if (!session) return jsonResponse({ error: 'Authentication required' }, 401)
  if (!sessionId || !isUuid(sessionId)) {
    return jsonResponse({ error: 'Invalid session ID' }, 400)
  }

  let rawBody: unknown
  try {
    rawBody = await request.json()
  } catch {
    return jsonResponse({ error: 'Invalid request body' }, 400)
  }

  try {
    const actor = await resolveTrainingActor(session.user)
    if (!actor) {
      return jsonResponse({ error: 'User identity not resolved' }, 403)
    }
    if (!isFacultyReviewer(actor.role)) {
      return forbiddenRoleResponse()
    }

    const parsed = parseFeedbackInput(rawBody)
    if (!parsed.ok) {
      return jsonResponse({ error: parsed.error }, 400)
    }
    const { comments, citedTurnIds, dimensions } = parsed.value

    const outcome = await transaction<FeedbackOutcome>(async (client) => {
      const sessionResult = await client.query<FacultySessionRow>(
        SELECT_FACULTY_SESSION_SQL,
        [sessionId, actor.workspaceId],
      )
      const sessionRow = sessionResult.rows[0]
      if (!sessionRow) return { status: 'not-found' }

      const messages = await client.query<FacultyMessageRow>(
        SELECT_SESSION_MESSAGES_SQL,
        [sessionId, sessionRow.therapist_id],
      )
      const persistedTurnIds = new Set(
        messages.rows.map((message) => message.id),
      )
      if (citedTurnIds.some((id) => !persistedTurnIds.has(id))) {
        return { status: 'invalid-citation' }
      }

      const revisionHash = await transcriptRevisionHash(
        messages.rows.map((message) => ({
          id: message.id,
          content: message.content,
          authorRole: message.author_role ?? 'trainee',
        })),
      )
      const feedbackId = await deriveDeterministicUuidV8(
        'training-faculty-feedback:v1',
        [
          JSON.stringify({
            sessionId,
            authorUserId: actor.userId,
            revisionHash,
            rubricVersion: FACULTY_FEEDBACK_RUBRIC_VERSION,
            comments,
            citedTurnIds,
            dimensions,
          }),
        ],
      )

      const inserted = await client.query<FacultyFeedbackRow>(
        INSERT_FACULTY_FEEDBACK_SQL,
        [
          feedbackId,
          sessionId,
          actor.userId,
          revisionHash,
          FACULTY_FEEDBACK_RUBRIC_VERSION,
          JSON.stringify(dimensions),
          citedTurnIds,
          comments,
        ],
      )
      let row = inserted.rows[0]
      let created = Boolean(row)
      if (!row) {
        const existing = await client.query<FacultyFeedbackRow>(
          SELECT_FEEDBACK_BY_ID_SQL,
          [feedbackId],
        )
        row = existing.rows[0]
        if (!row) {
          throw new Error('Faculty feedback replay could not be resolved')
        }
        created = false
      }

      if (created) {
        await writeAuditEventStrict(
          {
            action: 'FACULTY_FEEDBACK_CREATED',
            userId: actor.userId,
            workspaceId: actor.workspaceId,
            severity: 'LOW',
            resourceType: 'training_session',
            resourceId: sessionId,
            status: 'success',
            metadata: {
              sessionId,
              feedbackId: row.id,
              rubricVersion: row.rubric_version,
              turnIds: citedTurnIds,
            },
          },
          client,
        )
        if (await journeyEventsTableExists(client)) {
          await writeJourneyEventStrict(
            {
              eventType: 'FACULTY_FEEDBACK_CREATED',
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

      return { status: 'ok', row, created }
    })

    if (outcome.status === 'not-found') {
      return jsonResponse({ error: 'Training session not found' }, 404)
    }
    if (outcome.status === 'invalid-citation') {
      return jsonResponse(
        {
          error: 'Cited turn not found in session',
          code: 'invalid-cited-turn',
        },
        400,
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
      console.error('Faculty feedback database unavailable')
      return unavailableResponse()
    }
    console.error('Error creating faculty feedback:', error)
    return jsonResponse({ error: 'Internal server error' }, 500)
  }
}

export const getFacultySessionsResponse = async (
  request: Request,
): Promise<Response> => {
  try {
    return await withDeadline(
      handleListFacultySessions(request),
      TRAINING_DATA_DEADLINE_MS,
    )
  } catch (error: unknown) {
    if (error instanceof TrainingDataDeadlineExceededError) {
      console.error('Faculty session list deadline exceeded')
      return unavailableResponse()
    }
    throw error
  }
}

export const getFacultySessionResponse = async (
  request: Request,
  sessionId: string | undefined,
): Promise<Response> => {
  try {
    return await withDeadline(
      handleGetFacultySession(request, sessionId),
      TRAINING_DATA_DEADLINE_MS,
    )
  } catch (error: unknown) {
    if (error instanceof TrainingDataDeadlineExceededError) {
      console.error('Faculty session read deadline exceeded')
      return unavailableResponse()
    }
    throw error
  }
}

export const postFacultyFeedbackResponse = async (
  request: Request,
  sessionId: string | undefined,
): Promise<Response> => {
  try {
    return await withDeadline(
      handlePostFacultyFeedback(request, sessionId),
      TRAINING_DATA_DEADLINE_MS,
    )
  } catch (error: unknown) {
    if (error instanceof TrainingDataDeadlineExceededError) {
      console.error('Faculty feedback deadline exceeded')
      return unavailableResponse()
    }
    throw error
  }
}
