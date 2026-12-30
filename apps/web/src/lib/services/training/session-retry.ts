/**
 * Retry attempts for training sessions.
 *
 * POST .../retry creates the next attempt in a session's chain: the same
 * trainee, workspace, and scenario, `parent_session_id` pointing at the
 * previous attempt, `attempt_number` incremented by one, and the scenario's
 * opening client turn copied into the new attempt. A chain is capped at five
 * attempts. Audit and journey-event rows are written in the creation
 * transaction.
 *
 * GET .../attempts lists the chain in attempt order for the session owner.
 */
import { writeAuditEventStrict } from '@/lib/audit/postgres'
import { getSession } from '@/lib/auth/session'
import { canUseTraineeJourney } from '@/lib/auth/training-roles'
import { isDatabaseUnavailableError, query, transaction } from '@/lib/db'
import {
  loadScenarioCatalog,
  selectScenario,
  type ApprovedScenario,
} from '@/lib/training/catalog'

import {
  journeyEventsTableExists,
  writeJourneyEventStrict,
  writeOpeningClientTurnJourneyEvent,
} from './journey-events'
import {
  TrainingDataDeadlineExceededError,
  TRAINING_DATA_DEADLINE_MS,
  withDeadline,
} from './session-api'
import { buildSessionContext } from './session-create'
import {
  deriveDeterministicUuidV8,
  isUuid,
  jsonResponse,
  resolveTrainingActor,
  RETRY_AFTER_SECONDS,
  toIsoTimestamp,
  type TrainingActor,
} from './session-http'

const MAX_TRAINING_ATTEMPTS = 5
const ATTEMPT_LIMIT_CODE = 'attempt-limit-reached'

type RetrySessionRow = {
  id: string
  therapist_id: string
  workspace_id: string
  scenario_id: string | null
  scenario_version: string | null
  attempt_number: number
  parent_session_id: string | null
  state: string | null
  created_at: Date
}

type ChainRow = {
  id: string
  parent_session_id: string | null
  attempt_number: number
  state: string | null
  created_at: Date
}

type OpeningMessageRow = {
  id: string
  content: string
  author_role: string
  scenario_turn_index: number | null
  reply_rule_id: string | null
  created_at: Date
}

type ResponseScenarioMetadata = {
  id: string
  version: string
  title: string
  difficulty: string
  description: string
  disclaimer: string
  contentClass: string
  clinicalClaim: boolean
  approval: unknown
}

type RetryOutcome =
  | { readonly status: 'not-found' }
  | { readonly status: 'catalog-not-approved' }
  | { readonly status: 'scenario-not-found' }
  | { readonly status: 'limit-reached' }
  | { readonly status: 'not-latest'; readonly latestAttemptNumber: number }
  | { readonly status: 'conflict' }
  | {
      readonly status: 'ok'
      readonly session: RetrySessionRow
      readonly openingMessage: OpeningMessageRow | null
      readonly rootSessionId: string
      readonly scenarioMetadata: ResponseScenarioMetadata
    }

const SELECT_OWNED_SESSION_SQL = `SELECT id, therapist_id, workspace_id, scenario_id, scenario_version,
       attempt_number, parent_session_id, state, created_at
FROM sessions
WHERE id = $1
  AND therapist_id = $2
  AND workspace_id = $3
  AND session_type = 'training'
  AND (context->>'practice' = 'true' OR context->>'synthetic' = 'true')
FOR UPDATE`

const SELECT_VISIBLE_SESSION_SQL = `SELECT id, therapist_id, workspace_id, scenario_id, scenario_version,
       attempt_number, parent_session_id, state, created_at
FROM sessions
WHERE id = $1
  AND therapist_id = $2
  AND workspace_id = $3
  AND session_type = 'training'
  AND (context->>'practice' = 'true' OR context->>'synthetic' = 'true')
LIMIT 1`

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
  SELECT s.id, s.parent_session_id, s.attempt_number, s.state, s.created_at
  FROM sessions s
  JOIN root r ON s.id = r.id
  UNION ALL
  SELECT c.id, c.parent_session_id, c.attempt_number, c.state, c.created_at
  FROM sessions c
  JOIN chain ch ON c.parent_session_id = ch.id
  WHERE c.therapist_id = $2
    AND c.workspace_id = $3
)
SELECT id, parent_session_id, attempt_number, state, created_at
FROM chain
ORDER BY attempt_number ASC, created_at ASC
LIMIT 50`

const SELECT_OPENING_MESSAGE_SQL = `SELECT id, content, author_role, scenario_turn_index, reply_rule_id, created_at
FROM training_session_messages
WHERE session_id = $1 AND author_role = 'client'
ORDER BY scenario_turn_index ASC NULLS LAST, created_at ASC, id ASC
LIMIT 1`

const INSERT_RETRY_SESSION_SQL = `INSERT INTO sessions
  (id, therapist_id, workspace_id, session_type, context, state,
   scenario_id, scenario_version, attempt_number, parent_session_id)
VALUES ($1, $2, $3, 'training', $4::jsonb, 'active', $5, $6, $7, $8)
ON CONFLICT (id) DO NOTHING
RETURNING id, scenario_id, scenario_version, attempt_number,
          parent_session_id, state, created_at`

const INSERT_OPENING_MESSAGE_SQL = `INSERT INTO training_session_messages
  (id, session_id, therapist_id, content, author_role, scenario_turn_index, reply_rule_id)
VALUES ($1, $2, $3, $4, 'client', 0, NULL)
ON CONFLICT (id) DO NOTHING
RETURNING id, content, author_role, scenario_turn_index, reply_rule_id, created_at`

const sortChain = (rows: readonly ChainRow[]): ChainRow[] =>
  [...rows].sort(
    (a, b) =>
      a.attempt_number - b.attempt_number ||
      a.created_at.getTime() - b.created_at.getTime(),
  )

const forbiddenRoleResponse = () =>
  jsonResponse(
    { error: 'Trainee journey access required', code: 'forbidden-role' },
    403,
  )

const handleRetrySession = async (
  request: Request,
  sessionId: string | undefined,
): Promise<Response> => {
  const session = await getSession(request)
  if (!session) {
    return jsonResponse({ error: 'Authentication required' }, 401)
  }
  if (!sessionId || !isUuid(sessionId)) {
    return jsonResponse({ error: 'Invalid session ID' }, 400)
  }

  try {
    const actor: TrainingActor | null = await resolveTrainingActor(session.user)
    if (!actor) {
      return jsonResponse({ error: 'User identity not resolved' }, 403)
    }
    if (!canUseTraineeJourney(actor.role)) {
      return forbiddenRoleResponse()
    }

    const newSessionId = await deriveDeterministicUuidV8('training-retry:v1', [
      actor.workspaceId,
      actor.userId,
      sessionId,
    ])

    const outcome = await transaction<RetryOutcome>(async (client) => {
      const owned = await client.query<RetrySessionRow>(
        SELECT_OWNED_SESSION_SQL,
        [sessionId, actor.userId, actor.workspaceId],
      )
      const source = owned.rows[0]
      if (!source) return { status: 'not-found' }

      const chainResult = await client.query<ChainRow>(
        SELECT_ATTEMPT_CHAIN_SQL,
        [sessionId, actor.userId, actor.workspaceId],
      )
      const chain =
        chainResult.rows.length > 0
          ? sortChain(chainResult.rows)
          : [
              {
                id: source.id,
                parent_session_id: source.parent_session_id,
                attempt_number: source.attempt_number,
                state: source.state,
                created_at: source.created_at,
              },
            ]
      const rootSessionId = chain[0]?.id ?? source.id
      const latest = chain[chain.length - 1] ?? chain[0]
      const latestAttemptNumber =
        latest?.attempt_number ?? source.attempt_number

      if (
        latestAttemptNumber >= MAX_TRAINING_ATTEMPTS ||
        source.attempt_number >= MAX_TRAINING_ATTEMPTS
      ) {
        return { status: 'limit-reached' }
      }
      if (source.id !== latest?.id) {
        return { status: 'not-latest', latestAttemptNumber }
      }

      const catalog = loadScenarioCatalog()
      if (catalog.status !== 'approved') {
        return { status: 'catalog-not-approved' }
      }
      const scenario: ApprovedScenario | null = selectScenario(
        catalog,
        source.scenario_id,
      )
      if (!scenario) return { status: 'scenario-not-found' }

      const scenarioVersion =
        source.scenario_version ?? catalog.approval.version
      const attemptNumber = source.attempt_number + 1
      if (attemptNumber > MAX_TRAINING_ATTEMPTS) {
        return { status: 'limit-reached' }
      }

      const openingResult = await client.query<OpeningMessageRow>(
        SELECT_OPENING_MESSAGE_SQL,
        [source.id],
      )
      const openingContent =
        openingResult.rows[0]?.content ?? scenario.openingClientTurn.content
      const openingMessageId = await deriveDeterministicUuidV8(
        'training-session-opening:v1',
        [newSessionId, '0', openingContent],
      )
      const context = buildSessionContext(scenario, catalog, scenarioVersion)

      const inserted = await client.query<RetrySessionRow>(
        INSERT_RETRY_SESSION_SQL,
        [
          newSessionId,
          actor.userId,
          actor.workspaceId,
          JSON.stringify(context),
          scenario.id,
          scenarioVersion,
          attemptNumber,
          source.id,
        ],
      )
      const insertedSession = inserted.rows[0]
      if (!insertedSession) return { status: 'conflict' }

      const openingInserted = await client.query<OpeningMessageRow>(
        INSERT_OPENING_MESSAGE_SQL,
        [openingMessageId, newSessionId, actor.userId, openingContent],
      )
      const openingMessage = openingInserted.rows[0] ?? null

      await writeAuditEventStrict(
        {
          action: 'TRAINING_RETRY_CREATED',
          userId: actor.userId,
          workspaceId: actor.workspaceId,
          severity: 'LOW',
          resourceType: 'training_session',
          resourceId: newSessionId,
          status: 'success',
          metadata: {
            sessionId: newSessionId,
            parentSessionId: source.id,
            attemptNumber,
            scenarioId: scenario.id,
          },
        },
        client,
      )

      if (await journeyEventsTableExists(client)) {
        await writeJourneyEventStrict(
          {
            eventType: 'TRAINING_RETRY_CREATED',
            sessionId: newSessionId,
            workspaceId: actor.workspaceId,
            actorUserId: actor.userId,
            messageId: openingMessageId,
            metadata: {
              sessionId: newSessionId,
              parentSessionId: source.id,
              rootSessionId,
              scenarioId: scenario.id,
              scenarioVersion,
              attemptNumber,
            },
          },
          client,
        )
        await writeOpeningClientTurnJourneyEvent(client, {
          sessionId: newSessionId,
          workspaceId: actor.workspaceId,
          actorUserId: actor.userId,
          messageId: openingMessageId,
        })
      }

      return {
        status: 'ok',
        session: insertedSession,
        openingMessage,
        rootSessionId,
        scenarioMetadata: {
          id: scenario.id,
          version: scenarioVersion,
          title: scenario.title,
          difficulty: scenario.difficulty,
          description: scenario.description,
          disclaimer: scenario.disclaimer,
          contentClass: catalog.contentClass,
          clinicalClaim: catalog.clinicalClaim,
          approval: catalog.approval,
        },
      }
    })

    if (outcome.status === 'not-found') {
      return jsonResponse({ error: 'Training session not found' }, 404)
    }
    if (outcome.status === 'catalog-not-approved') {
      return jsonResponse(
        {
          error: 'Scenario catalog is not approved',
          code: 'scenario-catalog-not-approved',
        },
        404,
      )
    }
    if (outcome.status === 'scenario-not-found') {
      return jsonResponse(
        { error: 'Scenario not found', code: 'scenario-not-found' },
        404,
      )
    }
    if (outcome.status === 'limit-reached') {
      return jsonResponse(
        {
          error: 'Training session attempt limit reached',
          code: ATTEMPT_LIMIT_CODE,
          maxAttempts: MAX_TRAINING_ATTEMPTS,
        },
        409,
      )
    }
    if (outcome.status === 'not-latest') {
      return jsonResponse(
        {
          error: 'Only the latest attempt can be retried',
          code: 'attempt-not-latest',
          latestAttemptNumber: outcome.latestAttemptNumber,
        },
        409,
      )
    }
    if (outcome.status === 'conflict') {
      return jsonResponse(
        {
          error: 'Training attempt could not be created',
          code: 'attempt-chain-conflict',
        },
        409,
      )
    }

    const { session: created, openingMessage, rootSessionId } = outcome
    const body = {
      sessionId: created.id,
      parentSessionId: created.parent_session_id ?? sessionId,
      rootSessionId,
      attemptNumber: created.attempt_number,
      scenarioId: created.scenario_id ?? outcome.scenarioMetadata.id,
      scenarioVersion:
        created.scenario_version ?? outcome.scenarioMetadata.version,
      state: created.state ?? 'active',
      createdAt: toIsoTimestamp(created.created_at),
      idempotentReplay: false,
      scenario: outcome.scenarioMetadata,
      openingMessage: openingMessage
        ? {
            id: openingMessage.id,
            content: openingMessage.content,
            authorRole: openingMessage.author_role,
            scenarioTurnIndex: openingMessage.scenario_turn_index ?? 0,
            replyRuleId: openingMessage.reply_rule_id ?? null,
            createdAt: toIsoTimestamp(openingMessage.created_at),
          }
        : null,
    }

    return jsonResponse(body, 201, { 'Cache-Control': 'no-store' })
  } catch (error: unknown) {
    if (isDatabaseUnavailableError(error)) {
      console.error('Training retry database unavailable')
      return jsonResponse(
        { error: 'Training retry temporarily unavailable' },
        503,
        { 'Retry-After': RETRY_AFTER_SECONDS },
      )
    }
    const pgCode = (error as { code?: string } | null)?.code
    if (pgCode === '23505' || pgCode === '23514' || pgCode === '23503') {
      return jsonResponse(
        {
          error: 'Training attempt could not be created',
          code: 'attempt-chain-conflict',
        },
        409,
      )
    }
    console.error('Error creating training retry:', error)
    return jsonResponse({ error: 'Internal server error' }, 500)
  }
}

const handleGetAttempts = async (
  request: Request,
  sessionId: string | undefined,
): Promise<Response> => {
  const session = await getSession(request)
  if (!session) {
    return jsonResponse({ error: 'Authentication required' }, 401)
  }
  if (!sessionId || !isUuid(sessionId)) {
    return jsonResponse({ error: 'Invalid session ID' }, 400)
  }

  try {
    const actor: TrainingActor | null = await resolveTrainingActor(session.user)
    if (!actor) {
      return jsonResponse({ error: 'User identity not resolved' }, 403)
    }
    if (!canUseTraineeJourney(actor.role)) {
      return forbiddenRoleResponse()
    }

    const visible = await query<ChainRow>(SELECT_VISIBLE_SESSION_SQL, [
      sessionId,
      actor.userId,
      actor.workspaceId,
    ])
    const current = visible.rows[0]
    if (!current) {
      return jsonResponse({ error: 'Training session not found' }, 404)
    }

    const chainResult = await query<ChainRow>(SELECT_ATTEMPT_CHAIN_SQL, [
      sessionId,
      actor.userId,
      actor.workspaceId,
    ])
    const chain =
      chainResult.rows.length > 0 ? sortChain(chainResult.rows) : [current]
    const rootSessionId = chain[0]?.id ?? sessionId
    const latestAttemptNumber =
      chain[chain.length - 1]?.attempt_number ?? current.attempt_number

    return jsonResponse(
      {
        sessionId,
        rootSessionId,
        attemptCount: chain.length,
        latestAttemptNumber,
        maxAttempts: MAX_TRAINING_ATTEMPTS,
        attempts: chain.map((attempt) => ({
          sessionId: attempt.id,
          attemptNumber: attempt.attempt_number,
          parentSessionId: attempt.parent_session_id,
          isCurrent: attempt.id === sessionId,
          isLatestAttempt: attempt.attempt_number === latestAttemptNumber,
          state: attempt.state ?? 'active',
          createdAt: toIsoTimestamp(attempt.created_at),
        })),
      },
      200,
      { 'Cache-Control': 'no-store' },
    )
  } catch (error: unknown) {
    if (isDatabaseUnavailableError(error)) {
      console.error('Training attempts database unavailable')
      return jsonResponse(
        { error: 'Training attempts temporarily unavailable' },
        503,
        { 'Retry-After': RETRY_AFTER_SECONDS },
      )
    }
    console.error('Error loading training attempts:', error)
    return jsonResponse({ error: 'Internal server error' }, 500)
  }
}

const deadlineResponse = (error: TrainingDataDeadlineExceededError) => {
  console.error('Training retry request deadline exceeded', error.message)
  return jsonResponse(
    { error: 'Training retry temporarily unavailable' },
    503,
    { 'Retry-After': RETRY_AFTER_SECONDS },
  )
}

export const retryTrainingSessionResponse = async (
  request: Request,
  sessionId: string | undefined,
): Promise<Response> => {
  try {
    return await withDeadline(
      handleRetrySession(request, sessionId),
      TRAINING_DATA_DEADLINE_MS,
    )
  } catch (error: unknown) {
    if (error instanceof TrainingDataDeadlineExceededError) {
      return deadlineResponse(error)
    }
    throw error
  }
}

export const getTrainingSessionAttemptsResponse = async (
  request: Request,
  sessionId: string | undefined,
): Promise<Response> => {
  try {
    return await withDeadline(
      handleGetAttempts(request, sessionId),
      TRAINING_DATA_DEADLINE_MS,
    )
  } catch (error: unknown) {
    if (error instanceof TrainingDataDeadlineExceededError) {
      return deadlineResponse(error)
    }
    throw error
  }
}
