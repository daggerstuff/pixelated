/**
 * GET /api/training/sessions — caller-scoped training session history.
 *
 * Every row is filtered by both `therapist_id` and `workspace_id` from the
 * authenticated caller, so another trainee or workspace never appears. Rows
 * are returned newest first with their attempt chain (root, attempt number,
 * parent) and grouped by root session.
 */
import { getSession } from '@/lib/auth/session'
import { isDatabaseUnavailableError, query } from '@/lib/db'
import { loadScenarioCatalog } from '@/lib/training/catalog'

import {
  TrainingDataDeadlineExceededError,
  TRAINING_DATA_DEADLINE_MS,
  withDeadline,
} from './session-api'
import {
  jsonResponse,
  resolveTrainingActor,
  RETRY_AFTER_SECONDS,
  toIsoTimestamp,
} from './session-http'

type SessionListRow = {
  id: string
  scenario_id: string | null
  scenario_version: string | null
  attempt_number: number
  parent_session_id: string | null
  state: string | null
  created_at: Date
  started_at: Date | null
  ended_at: Date | null
}

const LIST_SESSIONS_SQL = `SELECT id, scenario_id, scenario_version, attempt_number,
       parent_session_id, state, created_at, started_at, ended_at
FROM sessions
WHERE therapist_id = $1
  AND workspace_id = $2
  AND session_type = 'training'
  AND (context->>'practice' = 'true' OR context->>'synthetic' = 'true')
ORDER BY created_at DESC, id DESC
LIMIT 200`

const resolveRootSessionId = (
  row: SessionListRow,
  byId: Map<string, SessionListRow>,
): string => {
  let current = row
  const seen = new Set<string>()
  while (current.parent_session_id && !seen.has(current.id)) {
    seen.add(current.id)
    const parent = byId.get(current.parent_session_id)
    if (!parent) return current.parent_session_id
    current = parent
  }
  return current.id
}

const buildResponse = (rows: readonly SessionListRow[]) => {
  const catalog = loadScenarioCatalog()
  const scenarioTitles = new Map<
    string,
    { title: string; difficulty: string }
  >()
  if (catalog.status === 'approved') {
    for (const scenario of catalog.scenarios) {
      scenarioTitles.set(scenario.id, {
        title: scenario.title,
        difficulty: scenario.difficulty,
      })
    }
  }

  const byId = new Map(rows.map((row) => [row.id, row]))
  const attemptsByRoot = new Map<string, SessionListRow[]>()
  const rootBySession = new Map<string, string>()
  for (const row of rows) {
    const rootId = resolveRootSessionId(row, byId)
    rootBySession.set(row.id, rootId)
    const attempts = attemptsByRoot.get(rootId) ?? []
    attempts.push(row)
    attemptsByRoot.set(rootId, attempts)
  }

  const latestAttemptByRoot = new Map<string, number>()
  for (const [rootId, attempts] of attemptsByRoot) {
    latestAttemptByRoot.set(
      rootId,
      Math.max(...attempts.map((attempt) => attempt.attempt_number)),
    )
  }

  const sessions = rows.map((row) => {
    const rootId = rootBySession.get(row.id) ?? row.id
    const scenario = row.scenario_id
      ? scenarioTitles.get(row.scenario_id)
      : undefined
    return {
      sessionId: row.id,
      scenarioId: row.scenario_id,
      scenarioVersion: row.scenario_version,
      scenarioTitle: scenario?.title ?? null,
      difficulty: scenario?.difficulty ?? null,
      attemptNumber: row.attempt_number,
      parentSessionId: row.parent_session_id,
      rootSessionId: rootId,
      isLatestAttempt:
        row.attempt_number === (latestAttemptByRoot.get(rootId) ?? 1),
      state: row.state ?? 'active',
      createdAt: toIsoTimestamp(row.created_at),
      startedAt: row.started_at ? toIsoTimestamp(row.started_at) : null,
      endedAt: row.ended_at ? toIsoTimestamp(row.ended_at) : null,
    }
  })

  const attemptGroups = Array.from(attemptsByRoot.entries()).map(
    ([rootSessionId, attempts]) => {
      const sorted = [...attempts].sort(
        (a, b) => a.attempt_number - b.attempt_number,
      )
      const latestAttemptNumber =
        latestAttemptByRoot.get(rootSessionId) ?? sorted.length
      const first = sorted[0]
      const scenario = first?.scenario_id
        ? scenarioTitles.get(first.scenario_id)
        : undefined
      return {
        rootSessionId,
        scenarioId: first?.scenario_id ?? null,
        scenarioVersion: first?.scenario_version ?? null,
        scenarioTitle: scenario?.title ?? null,
        attemptCount: sorted.length,
        latestAttemptNumber,
        attempts: sorted.map((attempt) => ({
          sessionId: attempt.id,
          attemptNumber: attempt.attempt_number,
          parentSessionId: attempt.parent_session_id,
          isLatestAttempt: attempt.attempt_number === latestAttemptNumber,
          state: attempt.state ?? 'active',
          createdAt: toIsoTimestamp(attempt.created_at),
        })),
      }
    },
  )

  return { sessions, attemptGroups }
}

const handleListSessions = async (request: Request): Promise<Response> => {
  const session = await getSession(request)
  if (!session) {
    return jsonResponse({ error: 'Authentication required' }, 401)
  }

  try {
    const actor = await resolveTrainingActor(session.user)
    if (!actor) {
      return jsonResponse({ error: 'User identity not resolved' }, 403)
    }

    const result = await query<SessionListRow>(LIST_SESSIONS_SQL, [
      actor.userId,
      actor.workspaceId,
    ])
    return jsonResponse(buildResponse(result.rows), 200, {
      'Cache-Control': 'no-store',
    })
  } catch (error: unknown) {
    if (isDatabaseUnavailableError(error)) {
      console.error('Training session list database unavailable')
      return jsonResponse(
        { error: 'Training sessions temporarily unavailable' },
        503,
        { 'Retry-After': RETRY_AFTER_SECONDS },
      )
    }
    console.error('Error listing training sessions:', error)
    return jsonResponse({ error: 'Internal server error' }, 500)
  }
}

export const getTrainingSessionsResponse = async (
  request: Request,
): Promise<Response> => {
  try {
    return await withDeadline(
      handleListSessions(request),
      TRAINING_DATA_DEADLINE_MS,
    )
  } catch (error: unknown) {
    if (error instanceof TrainingDataDeadlineExceededError) {
      console.error('Training session list deadline exceeded')
      return jsonResponse(
        { error: 'Training sessions temporarily unavailable' },
        503,
        { 'Retry-After': RETRY_AFTER_SECONDS },
      )
    }
    throw error
  }
}
