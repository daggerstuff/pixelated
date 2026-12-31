/**
 * In-memory stand-in for the training-session/message tables used by the
 * message POST route tests. It honours the SQL predicates the route relies on:
 * workspace and owner scoping, practice-or-synthetic training sessions, deterministic
 * primary-key conflicts, and author-role turn counting.
 */

export type FakeAuthorRole = 'trainee' | 'client'

export type FakeSession = {
  id: string
  therapist_id: string
  workspace_id: string
  scenario_id: string | null
  scenario_version: string | null
  session_type: string
  context: Record<string, unknown>
}

export type FakeMessage = {
  id: string
  session_id: string
  therapist_id: string
  content: string
  author_role: FakeAuthorRole
  scenario_turn_index: number | null
  reply_rule_id: string | null
  created_at: Date
}

export type FakeJourneyEvent = {
  id: string
  session_id: string
  workspace_id: string
  event_type: string
  actor_user_id: string
  metadata: Record<string, unknown>
}

export type FakeProvenance = {
  id: string
  session_id: string
  workspace_id: string
  kind: 'client_reply' | 'rubric'
  message_id: string | null
  feedback_id: string | null
  model: string
  attempts: number
  created_at: Date
}

type QueryResult<T> = { rows: T[]; rowCount: number }

export type FakeMessageDb = {
  sessions: Map<string, FakeSession>
  messages: FakeMessage[]
  events: FakeJourneyEvent[]
  provenance: FakeProvenance[]
  setEventsTableExists: (value: boolean) => void
  seedSession: (
    overrides: Partial<FakeSession> & {
      id: string
      therapist_id: string
      workspace_id: string
    },
  ) => FakeSession
  seedMessage: (
    overrides: Partial<FakeMessage> & {
      session_id: string
      therapist_id: string
      content: string
      author_role: FakeAuthorRole
    },
  ) => FakeMessage
  query: <T = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ) => Promise<QueryResult<T>>
}

export const createFakeMessageDb = (): FakeMessageDb => {
  const sessions = new Map<string, FakeSession>()
  const messages: FakeMessage[] = []
  const events: FakeJourneyEvent[] = []
  const provenance: FakeProvenance[] = []
  let eventsTableExists = false
  let clock = Date.UTC(2026, 11, 29, 10, 0, 0)

  const nextTimestamp = (): Date => {
    clock += 1000
    return new Date(clock)
  }

  const seedSession: FakeMessageDb['seedSession'] = (overrides) => {
    const session: FakeSession = {
      scenario_id: null,
      scenario_version: null,
      session_type: 'training',
      context: { synthetic: true },
      ...overrides,
    }
    sessions.set(session.id, session)
    return session
  }

  const seedMessage: FakeMessageDb['seedMessage'] = (overrides) => {
    const message: FakeMessage = {
      id: crypto.randomUUID(),
      scenario_turn_index: 0,
      reply_rule_id: null,
      created_at: nextTimestamp(),
      ...overrides,
    }
    messages.push(message)
    return message
  }

  const query: FakeMessageDb['query'] = async <T = Record<string, unknown>>(
    sql: string,
    params: unknown[] = [],
  ): Promise<QueryResult<T>> => {
    if (
      /SELECT id, therapist_id, workspace_id, scenario_id, scenario_version\s+FROM sessions/.test(
        sql,
      )
    ) {
      const [id, therapistId, workspaceId] = params as [string, string, string]
      const session = sessions.get(id)
      if (!session) return { rows: [], rowCount: 0 }
      const visible =
        session.therapist_id === therapistId &&
        session.workspace_id === workspaceId &&
        session.session_type === 'training' &&
        (session.context['practice'] === true ||
          session.context['synthetic'] === true)
      return visible
        ? {
            rows: [
              {
                id: session.id,
                therapist_id: session.therapist_id,
                workspace_id: session.workspace_id,
                scenario_id: session.scenario_id,
                scenario_version: session.scenario_version,
              } as T,
            ],
            rowCount: 1,
          }
        : { rows: [], rowCount: 0 }
    }

    if (/INSERT INTO training_session_messages/.test(sql)) {
      const isClientInsert = /'client'/.test(sql)
      if (isClientInsert) {
        const [id, sessionId, therapistId, content, turnIndex] = params as [
          string,
          string,
          string,
          string,
          number,
        ]
        if (messages.some((row) => row.id === id)) {
          return { rows: [], rowCount: 0 }
        }
        const row: FakeMessage = {
          id,
          session_id: sessionId,
          therapist_id: therapistId,
          content,
          author_role: 'client',
          scenario_turn_index: turnIndex,
          reply_rule_id: null,
          created_at: nextTimestamp(),
        }
        messages.push(row)
        return { rows: [row as T], rowCount: 1 }
      }

      const [id, sessionId, therapistId, content] = params as [
        string,
        string,
        string,
        string,
      ]
      if (messages.some((row) => row.id === id)) {
        return { rows: [], rowCount: 0 }
      }
      const turnIndex = messages.filter(
        (row) => row.session_id === sessionId && row.author_role === 'trainee',
      ).length
      const row: FakeMessage = {
        id,
        session_id: sessionId,
        therapist_id: therapistId,
        content,
        author_role: 'trainee',
        scenario_turn_index: turnIndex,
        reply_rule_id: null,
        created_at: nextTimestamp(),
      }
      messages.push(row)
      return { rows: [row as T], rowCount: 1 }
    }

    if (
      /SELECT id, content, author_role\s+FROM training_session_messages\s+WHERE session_id = \$1 AND therapist_id = \$2\s+ORDER BY created_at ASC, id ASC/.test(
        sql,
      )
    ) {
      const [sessionId, therapistId] = params as [string, string]
      const rows = messages
        .filter(
          (row) =>
            row.session_id === sessionId && row.therapist_id === therapistId,
        )
        .sort((left, right) => {
          const byTime = left.created_at.getTime() - right.created_at.getTime()
          if (byTime !== 0) return byTime
          return left.id.localeCompare(right.id)
        })
        .map((row) => ({
          id: row.id,
          content: row.content,
          author_role: row.author_role,
        }))
      return { rows: rows as T[], rowCount: rows.length }
    }

    if (
      /SELECT id, content, author_role, scenario_turn_index, reply_rule_id, created_at\s+FROM training_session_messages/.test(
        sql,
      )
    ) {
      const [id, sessionId, therapistId] = params as [string, string, string]
      const row = messages.find(
        (candidate) =>
          candidate.id === id &&
          candidate.session_id === sessionId &&
          candidate.therapist_id === therapistId,
      )
      return row ? { rows: [row as T], rowCount: 1 } : { rows: [], rowCount: 0 }
    }

    if (/INSERT INTO training_generation_provenance/.test(sql)) {
      const [
        id,
        sessionId,
        workspaceId,
        kind,
        messageId,
        feedbackId,
        model,
        attempts,
      ] = params as [
        string,
        string,
        string,
        'client_reply' | 'rubric',
        string | null,
        string | null,
        string,
        number,
      ]
      if (
        provenance.some(
          (row) =>
            row.id === id ||
            (messageId !== null && row.message_id === messageId) ||
            (feedbackId !== null && row.feedback_id === feedbackId),
        )
      ) {
        return { rows: [], rowCount: 0 }
      }
      provenance.push({
        id,
        session_id: sessionId,
        workspace_id: workspaceId,
        kind,
        message_id: messageId,
        feedback_id: feedbackId,
        model,
        attempts,
        created_at: nextTimestamp(),
      })
      return { rows: [], rowCount: 1 }
    }

    if (/to_regclass\('public.training_journey_events'\)/.test(sql)) {
      return {
        rows: [{ present: eventsTableExists } as T],
        rowCount: 1,
      }
    }

    if (/INSERT INTO training_journey_events/.test(sql)) {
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

    throw new Error(`Unexpected statement: ${sql}`)
  }

  return {
    sessions,
    messages,
    events,
    provenance,
    setEventsTableExists: (value) => {
      eventsTableExists = value
    },
    seedSession,
    seedMessage,
    query,
  }
}
