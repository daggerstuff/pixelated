/**
 * In-memory stand-in for the training retry/attempts route tests. Honours the
 * owner/workspace scoping, practice-or-synthetic session predicate, attempt-chain trigger
 * rules (sequential attempt numbers, root parity, single child per attempt),
 * deterministic primary keys, and journey event writes.
 */

export type FakeRetrySession = {
  id: string
  therapist_id: string
  workspace_id: string
  scenario_id: string | null
  scenario_version: string | null
  attempt_number: number
  parent_session_id: string | null
  session_type: string
  context: Record<string, unknown>
  state: string | null
  created_at: Date
}

export type FakeRetryMessage = {
  id: string
  session_id: string
  therapist_id: string
  content: string
  author_role: 'trainee' | 'client'
  scenario_turn_index: number | null
  reply_rule_id: string | null
  created_at: Date
}

export type FakeRetryEvent = {
  id: string
  session_id: string
  workspace_id: string
  event_type: string
  actor_user_id: string
  metadata: Record<string, unknown>
}

type QueryResult<T> = { rows: T[]; rowCount: number }

export type FakeRetryDb = {
  sessions: Map<string, FakeRetrySession>
  messages: FakeRetryMessage[]
  events: FakeRetryEvent[]
  setEventsTableExists: (value: boolean) => void
  seedSession: (
    overrides: Partial<FakeRetrySession> & {
      id: string
      therapist_id: string
      workspace_id: string
    },
  ) => FakeRetrySession
  seedMessage: (
    overrides: Partial<FakeRetryMessage> & {
      session_id: string
      therapist_id: string
      content: string
      author_role: 'trainee' | 'client'
    },
  ) => FakeRetryMessage
  query: <T = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ) => Promise<QueryResult<T>>
}

const pgError = (message: string, code: string): Error =>
  Object.assign(new Error(message), { code })

export const createFakeRetryDb = (): FakeRetryDb => {
  const sessions = new Map<string, FakeRetrySession>()
  const messages: FakeRetryMessage[] = []
  const events: FakeRetryEvent[] = []
  let eventsTableExists = false
  let clock = Date.UTC(2026, 11, 29, 10, 0, 0)

  const nextTimestamp = (): Date => {
    clock += 1000
    return new Date(clock)
  }

  const isVisible = (
    session: FakeRetrySession,
    therapistId: string,
    workspaceId: string,
  ): boolean =>
    session.therapist_id === therapistId &&
    session.workspace_id === workspaceId &&
    session.session_type === 'training' &&
    (session.context['practice'] === true ||
      session.context['synthetic'] === true)

  const findRoot = (session: FakeRetrySession): FakeRetrySession => {
    let current = session
    const seen = new Set<string>()
    while (current.parent_session_id && !seen.has(current.id)) {
      seen.add(current.id)
      const parent = sessions.get(current.parent_session_id)
      if (!parent) break
      current = parent
    }
    return current
  }

  const buildChain = (
    sessionId: string,
    therapistId: string,
    workspaceId: string,
  ): FakeRetrySession[] => {
    const start = sessions.get(sessionId)
    if (!start || !isVisible(start, therapistId, workspaceId)) return []
    const root = findRoot(start)
    const chain: FakeRetrySession[] = []
    let current: FakeRetrySession | undefined = root
    const visited = new Set<string>()
    while (current && !visited.has(current.id)) {
      visited.add(current.id)
      chain.push(current)
      const next = Array.from(sessions.values()).find(
        (candidate) =>
          candidate.parent_session_id === current?.id &&
          isVisible(candidate, therapistId, workspaceId),
      )
      current = next
    }
    return chain.sort(
      (a, b) =>
        a.attempt_number - b.attempt_number ||
        a.created_at.getTime() - b.created_at.getTime(),
    )
  }

  const insertSession = (row: FakeRetrySession): FakeRetrySession | null => {
    if (sessions.has(row.id)) return null
    if (row.attempt_number < 1) {
      throw pgError('attempt_number must be at least 1', '23514')
    }
    if (!row.parent_session_id) {
      if (row.attempt_number !== 1) {
        throw pgError('root session must have attempt_number 1', '23514')
      }
    } else {
      if (row.parent_session_id === row.id) {
        throw pgError('session cannot be its own parent', '23514')
      }
      const parent = sessions.get(row.parent_session_id)
      if (!parent) {
        throw pgError('parent session does not exist', '23503')
      }
      if (row.attempt_number !== parent.attempt_number + 1) {
        throw pgError('attempt_number must equal parent + 1', '23514')
      }
      const hasChild = Array.from(sessions.values()).some(
        (candidate) => candidate.parent_session_id === row.parent_session_id,
      )
      if (hasChild) {
        throw pgError('each attempt has at most one next attempt', '23505')
      }
      const root = findRoot(parent)
      if (
        root.therapist_id !== row.therapist_id ||
        root.workspace_id !== row.workspace_id ||
        root.scenario_id !== row.scenario_id ||
        root.scenario_version !== row.scenario_version
      ) {
        throw pgError('attempt must keep root chain fields', '23514')
      }
    }
    sessions.set(row.id, row)
    return row
  }

  const query: FakeRetryDb['query'] = async <T = Record<string, unknown>>(
    sql: string,
    params: unknown[] = [],
  ): Promise<QueryResult<T>> => {
    if (/WITH RECURSIVE ancestors/.test(sql)) {
      const [sessionId, therapistId, workspaceId] = params as [
        string,
        string,
        string,
      ]
      const chain = buildChain(sessionId, therapistId, workspaceId)
      return {
        rows: chain.map((session) => ({
          id: session.id,
          parent_session_id: session.parent_session_id,
          attempt_number: session.attempt_number,
          state: session.state,
          created_at: session.created_at,
        })) as T[],
        rowCount: chain.length,
      }
    }

    if (/INSERT INTO sessions/.test(sql)) {
      const [
        id,
        therapistId,
        workspaceId,
        contextJson,
        scenarioId,
        scenarioVersion,
        attemptNumber,
        parentSessionId,
      ] = params as [
        string,
        string,
        string,
        string,
        string | null,
        string | null,
        number,
        string | null,
      ]
      const inserted = insertSession({
        id,
        therapist_id: therapistId,
        workspace_id: workspaceId,
        scenario_id: scenarioId,
        scenario_version: scenarioVersion,
        attempt_number: attemptNumber,
        parent_session_id: parentSessionId,
        session_type: 'training',
        context: JSON.parse(contextJson) as Record<string, unknown>,
        state: 'active',
        created_at: nextTimestamp(),
      })
      if (!inserted) return { rows: [], rowCount: 0 }
      return {
        rows: [
          {
            id: inserted.id,
            scenario_id: inserted.scenario_id,
            scenario_version: inserted.scenario_version,
            attempt_number: inserted.attempt_number,
            parent_session_id: inserted.parent_session_id,
            state: inserted.state,
            created_at: inserted.created_at,
          } as T,
        ],
        rowCount: 1,
      }
    }

    if (/FROM sessions/.test(sql) && /FOR UPDATE/.test(sql)) {
      const [sessionId, therapistId, workspaceId] = params as [
        string,
        string,
        string,
      ]
      const session = sessions.get(sessionId)
      if (!session || !isVisible(session, therapistId, workspaceId)) {
        return { rows: [], rowCount: 0 }
      }
      return {
        rows: [
          {
            id: session.id,
            therapist_id: session.therapist_id,
            workspace_id: session.workspace_id,
            scenario_id: session.scenario_id,
            scenario_version: session.scenario_version,
            attempt_number: session.attempt_number,
            parent_session_id: session.parent_session_id,
            state: session.state,
            created_at: session.created_at,
          } as T,
        ],
        rowCount: 1,
      }
    }

    if (
      /FROM sessions/.test(sql) &&
      /LIMIT 1/.test(sql) &&
      !/parent_session_id = \$1/.test(sql)
    ) {
      const [sessionId, therapistId, workspaceId] = params as [
        string,
        string,
        string,
      ]
      const session = sessions.get(sessionId)
      if (!session || !isVisible(session, therapistId, workspaceId)) {
        return { rows: [], rowCount: 0 }
      }
      return {
        rows: [
          {
            id: session.id,
            therapist_id: session.therapist_id,
            workspace_id: session.workspace_id,
            scenario_id: session.scenario_id,
            scenario_version: session.scenario_version,
            attempt_number: session.attempt_number,
            parent_session_id: session.parent_session_id,
            state: session.state,
            created_at: session.created_at,
          } as T,
        ],
        rowCount: 1,
      }
    }

    if (/INSERT INTO training_session_messages/.test(sql)) {
      const [id, sessionId, therapistId, content] = params as [
        string,
        string,
        string,
        string,
      ]
      if (messages.some((message) => message.id === id)) {
        return { rows: [], rowCount: 0 }
      }
      const row: FakeRetryMessage = {
        id,
        session_id: sessionId,
        therapist_id: therapistId,
        content,
        author_role: 'client',
        scenario_turn_index: 0,
        reply_rule_id: null,
        created_at: nextTimestamp(),
      }
      messages.push(row)
      return {
        rows: [
          {
            id: row.id,
            content: row.content,
            author_role: row.author_role,
            scenario_turn_index: row.scenario_turn_index,
            reply_rule_id: row.reply_rule_id,
            created_at: row.created_at,
          } as T,
        ],
        rowCount: 1,
      }
    }

    if (
      /FROM training_session_messages/.test(sql) &&
      /author_role = 'client'/.test(sql)
    ) {
      const [sessionId] = params as [string]
      const rows = messages
        .filter(
          (message) =>
            message.session_id === sessionId &&
            message.author_role === 'client',
        )
        .sort((a, b) => {
          const aIndex = a.scenario_turn_index ?? Number.MAX_SAFE_INTEGER
          const bIndex = b.scenario_turn_index ?? Number.MAX_SAFE_INTEGER
          return (
            aIndex - bIndex ||
            a.created_at.getTime() - b.created_at.getTime() ||
            a.id.localeCompare(b.id)
          )
        })
      const first = rows[0]
      if (!first) return { rows: [], rowCount: 0 }
      return {
        rows: [
          {
            id: first.id,
            content: first.content,
            author_role: first.author_role,
            scenario_turn_index: first.scenario_turn_index,
            reply_rule_id: first.reply_rule_id,
            created_at: first.created_at,
          } as T,
        ],
        rowCount: 1,
      }
    }

    if (/to_regclass\('public.training_journey_events'\)/.test(sql)) {
      return { rows: [{ present: eventsTableExists } as T], rowCount: 1 }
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

  const seedSession: FakeRetryDb['seedSession'] = (overrides) => {
    const session: FakeRetrySession = {
      scenario_id: 'synthetic-meeting-discomfort',
      scenario_version: '2.0.0',
      attempt_number: 1,
      parent_session_id: null,
      session_type: 'training',
      context: { synthetic: true },
      state: 'active',
      created_at: nextTimestamp(),
      ...overrides,
    }
    sessions.set(session.id, session)
    return session
  }

  const seedMessage: FakeRetryDb['seedMessage'] = (overrides) => {
    const message: FakeRetryMessage = {
      id: crypto.randomUUID(),
      scenario_turn_index: 0,
      reply_rule_id: null,
      created_at: nextTimestamp(),
      ...overrides,
    }
    messages.push(message)
    return message
  }

  return {
    sessions,
    messages,
    events,
    setEventsTableExists: (value) => {
      eventsTableExists = value
    },
    seedSession,
    seedMessage,
    query,
  }
}
