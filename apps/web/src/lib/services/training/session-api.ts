import { resolveAuditWorkspace, writeAuditEvent } from '@/lib/audit/postgres'
import { resolveInternalUserId } from '@/lib/auth/internal-identity'
import { getSession } from '@/lib/auth/session'
import { isDatabaseUnavailableError, query } from '@/lib/db'
import { loadScenarioCatalog, selectScenario } from '@/lib/training/catalog'

import { toIsoTimestamp } from './session-http'

type TrainingClientProfile = {
  name: string
  age: number
  gender: string
  personalityType: string
  presentingProblem: string
  triggers?: string[]
  strengths?: string[]
}

type TrainingSessionContext = {
  practice?: boolean
  synthetic?: boolean
  clientProfile?: Partial<TrainingClientProfile>
  difficultyLevel?: string | number
}

/**
 * Upper bound on the training data load.
 *
 * The identity-bridge repair put an identity-resolution await in front of the
 * Postgres pool. When that await (or the pool read after it) never settles, the
 * runtime cancels the request and the page fails with Cloudflare Error 1101.
 * The deadline makes the route fail fast with a retryable 503 instead.
 *
 * The deadline is the outer guard. Client acquisition is bounded separately in
 * `lib/db` (`DB_ACQUIRE_TIMEOUT_MS` × `DB_ACQUIRE_ATTEMPTS`), so a hung
 * `connect()` fails fast inside this deadline instead of consuming all of it.
 */
export const TRAINING_DATA_DEADLINE_MS = 8_000

const RETRY_AFTER_SECONDS = '1'

export class TrainingDataDeadlineExceededError extends Error {
  constructor(deadlineMs: number) {
    super(`Training data load exceeded its ${deadlineMs}ms deadline`)
    this.name = 'TrainingDataDeadlineExceededError'
  }
}

/**
 * Race `work` against a deadline.
 *
 * Exported so the message-POST route reuses this exact bound instead of
 * building a second deadline mechanism. The caller maps
 * `TrainingDataDeadlineExceededError` to its own retryable response.
 */
export const withDeadline = async <T>(
  work: Promise<T>,
  deadlineMs: number,
): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new TrainingDataDeadlineExceededError(deadlineMs)),
      deadlineMs,
    )
  })
  try {
    return await Promise.race([work, deadline])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

const jsonResponse = (
  body: unknown,
  status: number,
  headers: Record<string, string> = {},
): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  })

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isUuid = (value: string): boolean =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
    value,
  )

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === 'string')

export const toTrainingResponse = (
  value: unknown,
): {
  clientProfile: TrainingClientProfile
  difficultyLevel: string | number
} | null => {
  if (!isRecord(value)) return null
  const context = value as TrainingSessionContext
  const profile = context.clientProfile
  if (
    (context.practice !== true && context.synthetic !== true) ||
    !profile ||
    typeof profile.name !== 'string' ||
    typeof profile.age !== 'number' ||
    typeof profile.gender !== 'string' ||
    typeof profile.personalityType !== 'string' ||
    typeof profile.presentingProblem !== 'string' ||
    (profile.triggers !== undefined && !isStringArray(profile.triggers)) ||
    (profile.strengths !== undefined && !isStringArray(profile.strengths)) ||
    (typeof context.difficultyLevel !== 'string' &&
      typeof context.difficultyLevel !== 'number')
  ) {
    return null
  }

  return {
    clientProfile: {
      name: profile.name,
      age: profile.age,
      gender: profile.gender,
      personalityType: profile.personalityType,
      presentingProblem: profile.presentingProblem,
      ...(profile.triggers ? { triggers: profile.triggers } : {}),
      ...(profile.strengths ? { strengths: profile.strengths } : {}),
    },
    difficultyLevel: context.difficultyLevel,
  }
}

type TrainingSessionRow = {
  id: string
  context: unknown
  therapist_id?: string
  scenario_id?: string | null
  scenario_version?: string | null
  attempt_number?: number | null
  parent_session_id?: string | null
  state?: string | null
  created_at?: Date | null
}

type TrainingMessageRow = {
  id: string
  content: string
  author_role?: string | null
  scenario_turn_index?: number | null
  reply_rule_id?: string | null
  created_at: Date
}

type AttemptChainRow = {
  id: string
  parent_session_id: string | null
  attempt_number: number
  state: string | null
  created_at: Date
}

type FeedbackRow = {
  id: string
  author_role: string
  author_user_id: string | null
  transcript_revision_hash: string
  rubric_version: string
  dimensions: unknown
  cited_turn_ids: string[] | null
  comments: string | null
  created_at: Date
  total_count: number | string
}

export const buildScenarioMetadata = (
  scenarioId: string | null | undefined,
  scenarioVersion: string | null | undefined,
) => {
  if (!scenarioId) return null
  const catalog = loadScenarioCatalog()
  const scenario =
    catalog.status === 'approved' ? selectScenario(catalog, scenarioId) : null
  if (catalog.status === 'approved' && scenario) {
    return {
      id: scenario.id,
      version: scenarioVersion ?? catalog.approval.version,
      title: scenario.title,
      difficulty: scenario.difficulty,
      description: scenario.description,
      disclaimer: scenario.disclaimer,
      contentClass: catalog.contentClass,
      clinicalClaim: catalog.clinicalClaim,
      approval: catalog.approval,
    }
  }
  return {
    id: scenarioId,
    version: scenarioVersion ?? null,
    title: null,
    difficulty: null,
    description: null,
    disclaimer: null,
    contentClass: null,
    clinicalClaim: null,
    approval: null,
  }
}

const isUndefinedTableError = (error: unknown): boolean =>
  (error as { code?: string } | null)?.code === '42P01'

const loadFeedbackSummary = async (sessionId: string) => {
  try {
    const result = await query<FeedbackRow>(
      `SELECT id, author_role, author_user_id, transcript_revision_hash,
              rubric_version, dimensions, cited_turn_ids, comments,
              created_at, count(*) OVER() AS total_count
       FROM training_session_feedback
       WHERE session_id = $1
       ORDER BY created_at DESC
       LIMIT 1`,
      [sessionId],
    )
    const latest = result.rows[0]
    if (!latest) return { count: 0, latest: null }
    return {
      count: Number(latest.total_count ?? result.rows.length),
      latest: {
        id: latest.id,
        authorRole: latest.author_role,
        authorUserId: latest.author_user_id ?? null,
        transcriptRevisionHash: latest.transcript_revision_hash,
        rubricVersion: latest.rubric_version,
        dimensions: latest.dimensions,
        citedTurnIds: latest.cited_turn_ids ?? [],
        comments: latest.comments ?? null,
        createdAt: toIsoTimestamp(latest.created_at),
      },
    }
  } catch (error: unknown) {
    // Migration 033 lands after the foundation routes; until the feedback
    // table exists there is no feedback to summarize.
    if (isUndefinedTableError(error)) return { count: 0, latest: null }
    throw error
  }
}

const loadTrainingSession = async (
  request: Request,
  sessionId: string | undefined,
): Promise<Response> => {
  const session = await getSession(request)
  if (!session) return jsonResponse({ error: 'Authentication required' }, 401)
  if (!sessionId || !isUuid(sessionId)) {
    return jsonResponse({ error: 'Invalid session ID' }, 400)
  }

  // getSession() surfaces the Auth0 `sub` as user.id; sessions.therapist_id is
  // a uuid column, so resolve through the auth_accounts bridge first.
  try {
    // Identity resolution runs inside the try because it performs the first
    // Postgres round-trip (`resolveIdentity` → `transaction` → `acquireClient`),
    // which is the stage diagnosis D3 measured stalling for ~8 s. A bounded
    // acquisition failure here must surface as the retryable 503 below, so it
    // is propagated rather than reported as an unresolved principal (403).
    const therapistId = await resolveInternalUserId(session.user, {
      propagateDatabaseErrors: true,
    })
    if (!therapistId) {
      return jsonResponse({ error: 'User identity not resolved' }, 403)
    }
    const workspaceId = await resolveAuditWorkspace(therapistId)

    const result = await query<TrainingSessionRow>(
      `SELECT id, context, scenario_id, scenario_version, attempt_number,
              parent_session_id, state, created_at, therapist_id
       FROM sessions
       WHERE id = $1
         AND workspace_id = $3
         AND session_type = 'training'
         AND (
           therapist_id = $2
           OR EXISTS (
             SELECT 1 FROM coach_assignment ca
             WHERE ca.session_id = sessions.id AND ca.faculty = $2
           )
         )`,
      [sessionId, therapistId, workspaceId],
    )
    if (result.rowCount === 0) {
      return jsonResponse({ error: 'Session not found' }, 404)
    }

    const sessionRow = result.rows[0]
    const trainingData = toTrainingResponse(sessionRow?.context)
    if (!trainingData) {
      return jsonResponse({ error: 'Training session not found' }, 404)
    }
    const ownerId = sessionRow?.therapist_id ?? therapistId
    const messages = await query<TrainingMessageRow>(
      `SELECT id, content, author_role, scenario_turn_index, reply_rule_id,
              created_at
       FROM training_session_messages
       WHERE session_id = $1 AND therapist_id = $2
       ORDER BY created_at ASC, id ASC
       LIMIT 500`,
      [sessionId, ownerId],
    )

    const chainResult = await query<AttemptChainRow>(
      `WITH RECURSIVE ancestors AS (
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
       LIMIT 50`,
      [sessionId, ownerId, workspaceId],
    )
    const chainRows: AttemptChainRow[] =
      chainResult.rows.length > 0
        ? chainResult.rows
        : [
            {
              id: sessionRow.id,
              parent_session_id: sessionRow.parent_session_id ?? null,
              attempt_number: sessionRow.attempt_number ?? 1,
              state: sessionRow.state ?? 'active',
              created_at: sessionRow.created_at ?? new Date(0),
            },
          ]
    const rootSessionId = chainRows[0]?.id ?? sessionRow.id

    const feedbackSummary = await loadFeedbackSummary(sessionId)

    const auditMetadata: Record<string, unknown> = { sessionId }
    if (sessionRow.scenario_id) {
      auditMetadata['scenarioId'] = sessionRow.scenario_id
    }
    if (typeof sessionRow.attempt_number === 'number') {
      auditMetadata['attemptNumber'] = sessionRow.attempt_number
    }

    await writeAuditEvent({
      action: 'TRAINING_SESSION_READ',
      userId: therapistId,
      workspaceId,
      severity: 'LOW',
      resourceType: 'training_session',
      resourceId: sessionId,
      status: 'success',
      metadata: auditMetadata,
    })

    return jsonResponse(
      {
        sessionId: sessionRow?.id,
        scenarioId: sessionRow.scenario_id ?? null,
        scenarioVersion: sessionRow.scenario_version ?? null,
        attemptNumber: sessionRow.attempt_number ?? 1,
        parentSessionId: sessionRow.parent_session_id ?? null,
        rootSessionId,
        state: sessionRow.state ?? 'active',
        ...(sessionRow.created_at
          ? { createdAt: toIsoTimestamp(sessionRow.created_at) }
          : {}),
        scenario: buildScenarioMetadata(
          sessionRow.scenario_id,
          sessionRow.scenario_version,
        ),
        ...trainingData,
        messages: messages.rows.map((message) => ({
          id: message.id,
          content: message.content,
          authorRole: message.author_role ?? 'trainee',
          scenarioTurnIndex: message.scenario_turn_index ?? null,
          replyRuleId: message.reply_rule_id ?? null,
          createdAt: message.created_at,
        })),
        attemptChain: chainRows.map((attempt) => ({
          sessionId: attempt.id,
          attemptNumber: attempt.attempt_number,
          parentSessionId: attempt.parent_session_id,
          isCurrent: attempt.id === sessionId,
          state: attempt.state ?? 'active',
          createdAt: toIsoTimestamp(attempt.created_at),
        })),
        feedbackSummary,
      },
      200,
    )
  } catch (error: unknown) {
    // The acquisition bound in lib/db turns a hung pool connect into this
    // retryable failure well inside the deadline; surface it as the same 503
    // shape instead of a 500, because the next request may succeed.
    if (isDatabaseUnavailableError(error)) {
      console.error('Training session database unavailable:', error)
      return jsonResponse({ error: 'Session temporarily unavailable' }, 503, {
        'Retry-After': RETRY_AFTER_SECONDS,
      })
    }
    console.error('Error fetching training session:', error)
    return jsonResponse({ error: 'Internal server error' }, 500)
  }
}

export const getTrainingSessionResponse = async (
  request: Request,
  sessionId: string | undefined,
): Promise<Response> => {
  try {
    return await withDeadline(
      loadTrainingSession(request, sessionId),
      TRAINING_DATA_DEADLINE_MS,
    )
  } catch (error: unknown) {
    if (error instanceof TrainingDataDeadlineExceededError) {
      console.error('Training session load deadline exceeded:', error.message)
      return jsonResponse({ error: 'Session temporarily unavailable' }, 503, {
        'Retry-After': RETRY_AFTER_SECONDS,
      })
    }
    // Anything else keeps its previous behaviour (the handler rejects).
    throw error
  }
}
