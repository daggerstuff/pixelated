/**
 * In-memory stand-in for the faculty review route tests. Honours the
 * workspace scoping, practice-or-synthetic session predicate, deterministic feedback
 * primary key, and journey-event table guard.
 */

export type FakeFacultySession = {
  id: string
  therapist_id: string
  workspace_id: string
  scenario_id: string | null
  scenario_version: string | null
  attempt_number: number
  parent_session_id: string | null
  state: string
  created_at: Date
  session_type: string
  context: Record<string, unknown>
}

export type FakeFacultyUser = {
  id: string
  name: string | null
  workspace_id: string | null
  role: string
}

export type FakeFacultyMessage = {
  id: string
  session_id: string
  therapist_id: string
  content: string
  author_role: 'trainee' | 'client'
  scenario_turn_index: number | null
  reply_rule_id: string | null
  created_at: Date
}

export type FakeFacultyFeedback = {
  id: string
  session_id: string
  author_role: 'system' | 'faculty'
  author_user_id: string | null
  transcript_revision_hash: string
  rubric_version: string
  dimensions: unknown
  cited_turn_ids: string[]
  comments: string | null
  created_at: Date
}

export type FakeFacultyEvent = {
  id: string
  session_id: string
  workspace_id: string
  event_type: string
  actor_user_id: string
  metadata: Record<string, unknown>
}

type QueryResult<T> = { rows: T[]; rowCount: number }

export type FakeFacultyDb = {
  sessions: Map<string, FakeFacultySession>
  users: Map<string, FakeFacultyUser>
  messages: FakeFacultyMessage[]
  feedback: FakeFacultyFeedback[]
  events: FakeFacultyEvent[]
  setEventsTableExists: (value: boolean) => void
  seedSession: (
    overrides: Partial<FakeFacultySession> & {
      id: string
      therapist_id: string
      workspace_id: string
    },
  ) => FakeFacultySession
  seedUser: (user: FakeFacultyUser) => FakeFacultyUser
  seedMessage: (
    overrides: Partial<FakeFacultyMessage> & {
      session_id: string
      therapist_id: string
      content: string
      author_role: 'trainee' | 'client'
    },
  ) => FakeFacultyMessage
  seedFeedback: (
    overrides: Partial<FakeFacultyFeedback> & {
      session_id: string
    },
  ) => FakeFacultyFeedback
  query: <T = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ) => Promise<QueryResult<T>>
}

const normalizeSql = (sql: string): string => sql.replace(/\s+/g, ' ').trim()

export const createFakeFacultyDb = (): FakeFacultyDb => {
  const sessions = new Map<string, FakeFacultySession>()
  const users = new Map<string, FakeFacultyUser>()
  const messages: FakeFacultyMessage[] = []
  const feedback: FakeFacultyFeedback[] = []
  const events: FakeFacultyEvent[] = []
  let eventsTableExists = false
  let clock = Date.UTC(2026, 11, 29, 10, 0, 0)

  const nextTimestamp = (): Date => {
    clock += 1000
    return new Date(clock)
  }

  const seedUser: FakeFacultyDb['seedUser'] = (user) => {
    users.set(user.id, user)
    return user
  }

  const seedSession: FakeFacultyDb['seedSession'] = (overrides) => {
    const session: FakeFacultySession = {
      scenario_id: 'synthetic-meeting-discomfort',
      scenario_version: '2.0.0',
      attempt_number: 1,
      parent_session_id: null,
      state: 'active',
      created_at: nextTimestamp(),
      session_type: 'training',
      context: { synthetic: true },
      ...overrides,
    }
    sessions.set(session.id, session)
    return session
  }

  const seedMessage: FakeFacultyDb['seedMessage'] = (overrides) => {
    const message: FakeFacultyMessage = {
      id: crypto.randomUUID(),
      scenario_turn_index: null,
      reply_rule_id: null,
      created_at: nextTimestamp(),
      ...overrides,
    }
    messages.push(message)
    return message
  }

  const seedFeedback: FakeFacultyDb['seedFeedback'] = (overrides) => {
    const row: FakeFacultyFeedback = {
      id: crypto.randomUUID(),
      author_role: 'system',
      author_user_id: null,
      transcript_revision_hash: 'a'.repeat(64),
      rubric_version: '2026.12.1',
      dimensions: [],
      cited_turn_ids: [],
      comments: null,
      created_at: nextTimestamp(),
      ...overrides,
    }
    feedback.push(row)
    return row
  }

  const isSynthetic = (session: FakeFacultySession): boolean =>
    session.session_type === 'training' &&
    (session.context['practice'] === true ||
      session.context['synthetic'] === true)

  const query: FakeFacultyDb['query'] = async <T = Record<string, unknown>>(
    rawSql: string,
    params: unknown[] = [],
  ): Promise<QueryResult<T>> => {
    const sql = normalizeSql(rawSql)

    if (
      sql.includes('FROM sessions s LEFT JOIN users u') &&
      sql.includes('ORDER BY s.created_at DESC, s.id DESC')
    ) {
      const [workspaceId] = params as [string]
      const rows = [...sessions.values()]
        .filter(
          (session) =>
            session.workspace_id === workspaceId && isSynthetic(session),
        )
        .sort(
          (a, b) =>
            b.created_at.getTime() - a.created_at.getTime() ||
            b.id.localeCompare(a.id),
        )
        .map((session) => {
          const sessionFeedback = feedback.filter(
            (row) => row.session_id === session.id,
          )
          const latest = sessionFeedback
            .map((row) => row.created_at)
            .sort((a, b) => b.getTime() - a.getTime())[0]
          return {
            id: session.id,
            therapist_id: session.therapist_id,
            trainee_name: users.get(session.therapist_id)?.name ?? null,
            scenario_id: session.scenario_id,
            scenario_version: session.scenario_version,
            attempt_number: session.attempt_number,
            parent_session_id: session.parent_session_id,
            state: session.state,
            created_at: session.created_at,
            feedback_count: sessionFeedback.length,
            system_feedback_count: sessionFeedback.filter(
              (row) => row.author_role === 'system',
            ).length,
            faculty_feedback_count: sessionFeedback.filter(
              (row) => row.author_role === 'faculty',
            ).length,
            latest_feedback_at: latest ?? null,
          }
        })
      return { rows: rows as T[], rowCount: rows.length }
    }

    if (
      sql.includes('FROM sessions s LEFT JOIN users u') &&
      sql.includes('WHERE s.id = $1')
    ) {
      const [id, workspaceId] = params as [string, string]
      const session = sessions.get(id)
      const visible =
        session === undefined
          ? null
          : session.workspace_id === workspaceId && isSynthetic(session)
            ? session
            : null
      if (!visible) return { rows: [], rowCount: 0 }
      const row = {
        id: visible.id,
        therapist_id: visible.therapist_id,
        workspace_id: visible.workspace_id,
        context: visible.context,
        scenario_id: visible.scenario_id,
        scenario_version: visible.scenario_version,
        attempt_number: visible.attempt_number,
        parent_session_id: visible.parent_session_id,
        state: visible.state,
        created_at: visible.created_at,
        trainee_name: users.get(visible.therapist_id)?.name ?? null,
      }
      return { rows: [row as T], rowCount: 1 }
    }

    if (
      sql.includes('FROM training_session_messages') &&
      sql.includes('WHERE session_id = $1 AND therapist_id = $2')
    ) {
      const [sessionId, therapistId] = params as [string, string]
      const rows = messages
        .filter(
          (row) =>
            row.session_id === sessionId && row.therapist_id === therapistId,
        )
        .sort(
          (a, b) =>
            a.created_at.getTime() - b.created_at.getTime() ||
            a.id.localeCompare(b.id),
        )
      return { rows: rows as T[], rowCount: rows.length }
    }

    if (
      sql.includes('WITH RECURSIVE ancestors AS') &&
      sql.includes('FROM chain')
    ) {
      const [sessionId, therapistId, workspaceId] = params as [
        string,
        string,
        string,
      ]
      const visible = [...sessions.values()].filter(
        (session) =>
          session.therapist_id === therapistId &&
          session.workspace_id === workspaceId,
      )
      const byId = new Map(visible.map((session) => [session.id, session]))
      const current = byId.get(sessionId)
      if (!current) return { rows: [], rowCount: 0 }
      let root = current
      const seen = new Set<string>()
      while (root.parent_session_id && !seen.has(root.id)) {
        seen.add(root.id)
        const parent = byId.get(root.parent_session_id)
        if (!parent) break
        root = parent
      }
      const chain: FakeFacultySession[] = []
      const collect = (session: FakeFacultySession) => {
        chain.push(session)
        for (const candidate of visible) {
          if (candidate.parent_session_id === session.id) collect(candidate)
        }
      }
      collect(root)
      const rows = chain
        .sort(
          (a, b) =>
            a.attempt_number - b.attempt_number ||
            a.created_at.getTime() - b.created_at.getTime(),
        )
        .map((session) => ({
          id: session.id,
          parent_session_id: session.parent_session_id,
          attempt_number: session.attempt_number,
          state: session.state,
          created_at: session.created_at,
        }))
      return { rows: rows as T[], rowCount: rows.length }
    }

    if (
      sql.includes('FROM training_session_feedback') &&
      sql.includes('WHERE session_id = $1')
    ) {
      const [sessionId] = params as [string]
      const rows = feedback
        .filter((row) => row.session_id === sessionId)
        .sort(
          (a, b) =>
            b.created_at.getTime() - a.created_at.getTime() ||
            a.id.localeCompare(b.id),
        )
      return { rows: rows as T[], rowCount: rows.length }
    }

    if (
      sql.includes('FROM training_session_feedback') &&
      sql.includes('WHERE id = $1')
    ) {
      const [id] = params as [string]
      const row = feedback.find((candidate) => candidate.id === id)
      return row ? { rows: [row as T], rowCount: 1 } : { rows: [], rowCount: 0 }
    }

    if (sql.includes('INSERT INTO training_session_feedback')) {
      const [
        id,
        sessionId,
        authorUserId,
        revisionHash,
        rubricVersion,
        dimensionsJson,
        citedTurnIds,
        comments,
      ] = params as [
        string,
        string,
        string,
        string,
        string,
        string,
        string[],
        string | null,
      ]
      if (feedback.some((candidate) => candidate.id === id)) {
        return { rows: [], rowCount: 0 }
      }
      const row: FakeFacultyFeedback = {
        id,
        session_id: sessionId,
        author_role: 'faculty',
        author_user_id: authorUserId,
        transcript_revision_hash: revisionHash,
        rubric_version: rubricVersion,
        dimensions: JSON.parse(dimensionsJson) as unknown,
        cited_turn_ids: citedTurnIds,
        comments,
        created_at: nextTimestamp(),
      }
      feedback.push(row)
      return { rows: [row as T], rowCount: 1 }
    }

    if (sql.includes("to_regclass('public.training_journey_events')")) {
      return { rows: [{ present: eventsTableExists } as T], rowCount: 1 }
    }

    if (sql.includes('INSERT INTO training_journey_events')) {
      const [id, sessionId, workspaceId, eventType, actorUserId, metadata] =
        params as [string, string, string, string, string, string]
      events.push({
        id,
        session_id: sessionId,
        workspace_id: workspaceId,
        event_type: eventType,
        actor_user_id: actorUserId,
        metadata: JSON.parse(metadata) as Record<string, unknown>,
      })
      return { rows: [], rowCount: 1 }
    }

    throw new Error(`Unexpected statement: ${rawSql}`)
  }

  return {
    sessions,
    users,
    messages,
    feedback,
    events,
    setEventsTableExists: (value) => {
      eventsTableExists = value
    },
    seedSession,
    seedUser,
    seedMessage,
    seedFeedback,
    query,
  }
}
