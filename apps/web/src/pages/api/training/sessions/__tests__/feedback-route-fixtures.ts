/**
 * In-memory stand-in for the training feedback route tests. Honours the
 * workspace/owner scoping, practice-or-synthetic session predicate, deterministic primary
 * keys, and the partial unique index on system feedback per transcript
 * revision.
 */

export type FakeFeedbackAuthorRole = 'system' | 'faculty'

export type FakeFeedbackSession = {
  id: string
  therapist_id: string
  workspace_id: string
  scenario_id: string | null
  scenario_version: string | null
  session_type: string
  context: Record<string, unknown>
}

export type FakeFeedbackMessage = {
  id: string
  session_id: string
  therapist_id: string
  content: string
  author_role: 'trainee' | 'client'
  scenario_turn_index: number | null
  reply_rule_id: string | null
  created_at: Date
}

export type FakeFeedbackRow = {
  id: string
  session_id: string
  author_role: FakeFeedbackAuthorRole
  author_user_id: string | null
  transcript_revision_hash: string
  rubric_version: string
  dimensions: unknown
  cited_turn_ids: string[]
  comments: string | null
  created_at: Date
}

export type FakeFeedbackEvent = {
  id: string
  session_id: string
  workspace_id: string
  event_type: string
  actor_user_id: string
  metadata: Record<string, unknown>
}

export type FakeFeedbackProvenance = {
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

export type FakeFeedbackDb = {
  sessions: Map<string, FakeFeedbackSession>
  messages: FakeFeedbackMessage[]
  feedback: FakeFeedbackRow[]
  events: FakeFeedbackEvent[]
  provenance: FakeFeedbackProvenance[]
  setEventsTableExists: (value: boolean) => void
  seedSession: (
    overrides: Partial<FakeFeedbackSession> & {
      id: string
      therapist_id: string
      workspace_id: string
    },
  ) => FakeFeedbackSession
  seedMessage: (
    overrides: Partial<FakeFeedbackMessage> & {
      session_id: string
      therapist_id: string
      content: string
      author_role: 'trainee' | 'client'
    },
  ) => FakeFeedbackMessage
  seedFeedback: (
    overrides: Partial<FakeFeedbackRow> & {
      session_id: string
      transcript_revision_hash: string
    },
  ) => FakeFeedbackRow
  query: <T = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ) => Promise<QueryResult<T>>
}

export const createFakeFeedbackDb = (): FakeFeedbackDb => {
  const sessions = new Map<string, FakeFeedbackSession>()
  const messages: FakeFeedbackMessage[] = []
  const feedback: FakeFeedbackRow[] = []
  const events: FakeFeedbackEvent[] = []
  const provenance: FakeFeedbackProvenance[] = []
  let eventsTableExists = false
  let clock = Date.UTC(2026, 11, 29, 10, 0, 0)

  const nextTimestamp = (): Date => {
    clock += 1000
    return new Date(clock)
  }

  const seedSession: FakeFeedbackDb['seedSession'] = (overrides) => {
    const session: FakeFeedbackSession = {
      scenario_id: 'synthetic-meeting-discomfort',
      scenario_version: '2.0.0',
      session_type: 'training',
      context: { synthetic: true },
      ...overrides,
    }
    sessions.set(session.id, session)
    return session
  }

  const seedMessage: FakeFeedbackDb['seedMessage'] = (overrides) => {
    const message: FakeFeedbackMessage = {
      id: crypto.randomUUID(),
      scenario_turn_index: null,
      reply_rule_id: null,
      created_at: nextTimestamp(),
      ...overrides,
    }
    messages.push(message)
    return message
  }

  const seedFeedback: FakeFeedbackDb['seedFeedback'] = (overrides) => {
    const row: FakeFeedbackRow = {
      id: crypto.randomUUID(),
      author_role: 'system',
      author_user_id: null,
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

  const selectFeedbackColumns = `id, session_id, author_role, author_user_id,
       transcript_revision_hash, rubric_version, dimensions, cited_turn_ids,
       comments, created_at`

  const query: FakeFeedbackDb['query'] = async <T = Record<string, unknown>>(
    sql: string,
    params: unknown[] = [],
  ): Promise<QueryResult<T>> => {
    if (
      /SELECT id, therapist_id, workspace_id, scenario_id, scenario_version\s+FROM sessions/.test(
        sql,
      ) &&
      /FROM sessions/.test(sql) &&
      /id = \$1/.test(sql)
    ) {
      const [id, workspaceId] = params as [string, string]
      const session = sessions.get(id)
      if (!session) return { rows: [], rowCount: 0 }
      const visible =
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

    if (
      /SELECT id, therapist_id, workspace_id\s+FROM sessions/.test(sql) &&
      /FROM sessions/.test(sql) &&
      /id = \$1/.test(sql)
    ) {
      const [id, workspaceId] = params as [string, string]
      const session = sessions.get(id)
      if (!session) return { rows: [], rowCount: 0 }
      const visible =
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
              } as T,
            ],
            rowCount: 1,
          }
        : { rows: [], rowCount: 0 }
    }

    if (
      /SELECT id, content, author_role, scenario_turn_index, reply_rule_id, created_at\s+FROM training_session_messages/.test(
        sql,
      )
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
      new RegExp(
        `SELECT ${selectFeedbackColumns.replace(/\s+/g, '\\s+')}\\s+FROM training_session_feedback`,
      ).test(sql) &&
      /transcript_revision_hash = \$2/.test(sql)
    ) {
      const [sessionId, revisionHash] = params as [string, string]
      const row = feedback.find(
        (candidate) =>
          candidate.session_id === sessionId &&
          candidate.transcript_revision_hash === revisionHash &&
          candidate.author_role === 'system',
      )
      return row ? { rows: [row as T], rowCount: 1 } : { rows: [], rowCount: 0 }
    }

    if (
      new RegExp(
        `SELECT ${selectFeedbackColumns.replace(/\s+/g, '\\s+')}\\s+FROM training_session_feedback`,
      ).test(sql) &&
      /WHERE session_id = \$1/.test(sql)
    ) {
      const [sessionId] = params as [string]
      const rows = feedback
        .filter((candidate) => candidate.session_id === sessionId)
        .sort(
          (a, b) =>
            b.created_at.getTime() - a.created_at.getTime() ||
            a.id.localeCompare(b.id),
        )
      return { rows: rows as T[], rowCount: rows.length }
    }

    if (/INSERT INTO training_session_feedback/.test(sql)) {
      const [
        id,
        sessionId,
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
        string[],
        string | null,
      ]
      if (
        feedback.some(
          (candidate) =>
            candidate.id === id ||
            (candidate.session_id === sessionId &&
              candidate.transcript_revision_hash === revisionHash &&
              candidate.author_role === 'system'),
        )
      ) {
        return { rows: [], rowCount: 0 }
      }
      const row: FakeFeedbackRow = {
        id,
        session_id: sessionId,
        author_role: 'system',
        author_user_id: null,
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

  return {
    sessions,
    messages,
    feedback,
    events,
    provenance,
    setEventsTableExists: (value) => {
      eventsTableExists = value
    },
    seedSession,
    seedMessage,
    seedFeedback,
    query,
  }
}
