/**
 * View-model helpers for the faculty review surface.
 *
 * The faculty APIs return workspace-scoped JSON; these parsers validate its
 * shape and map persisted rows to the presentation contract. Keeping them pure
 * lets the faculty review page fail closed on malformed payloads instead of
 * rendering partial or invented rows.
 */
import { parseFeedbackResponse, type StoredFeedback } from './_journey-data'

export interface FacultyFeedbackCounts {
  readonly count: number
  readonly systemCount: number
  readonly facultyCount: number
  readonly latestAt: string | null
}

export interface FacultySessionSummary {
  readonly sessionId: string
  readonly traineeId: string
  readonly traineeName: string | null
  readonly scenarioId: string | null
  readonly scenarioVersion: string | null
  readonly scenarioTitle: string | null
  readonly difficulty: string | null
  readonly attemptNumber: number
  readonly parentSessionId: string | null
  readonly state: string
  readonly createdAt: string
  readonly feedbackStatus: string
  readonly feedback: FacultyFeedbackCounts
}

export interface FacultySessionList {
  readonly sessions: readonly FacultySessionSummary[]
}

export interface FacultyTranscriptMessage {
  readonly id: string
  readonly content: string
  readonly authorRole: 'trainee' | 'client'
  readonly scenarioTurnIndex: number | null
  readonly replyRuleId: string | null
  readonly createdAt: string
}

export interface FacultyTranscript {
  readonly sessionId: string
  readonly traineeId: string
  readonly traineeName: string | null
  readonly scenarioId: string | null
  readonly scenarioVersion: string | null
  readonly scenarioTitle: string | null
  readonly difficulty: string | null
  readonly disclaimer: string | null
  readonly attemptNumber: number
  readonly parentSessionId: string | null
  readonly rootSessionId: string | null
  readonly state: string
  readonly createdAt: string
  readonly messages: readonly FacultyTranscriptMessage[]
  readonly feedback: readonly StoredFeedback[]
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isString = (value: unknown): value is string => typeof value === 'string'

const isNullableString = (value: unknown): value is string | null =>
  value === null || typeof value === 'string'

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value)

const parseFeedbackCounts = (value: unknown): FacultyFeedbackCounts => {
  if (!isRecord(value)) {
    return { count: 0, systemCount: 0, facultyCount: 0, latestAt: null }
  }
  return {
    count: isFiniteNumber(value['count']) ? value['count'] : 0,
    systemCount: isFiniteNumber(value['systemCount'])
      ? value['systemCount']
      : 0,
    facultyCount: isFiniteNumber(value['facultyCount'])
      ? value['facultyCount']
      : 0,
    latestAt: isNullableString(value['latestAt']) ? value['latestAt'] : null,
  }
}

const parseFacultySessionSummary = (
  value: unknown,
): FacultySessionSummary | null => {
  if (!isRecord(value)) return null
  if (!isString(value['sessionId'])) return null
  if (!isString(value['traineeId'])) return null
  if (!isNullableString(value['traineeName'])) return null
  if (!isNullableString(value['scenarioId'])) return null
  if (!isNullableString(value['scenarioVersion'])) return null
  if (!isNullableString(value['scenarioTitle'])) return null
  if (!isNullableString(value['difficulty'])) return null
  if (!isFiniteNumber(value['attemptNumber'])) return null
  if (!isNullableString(value['parentSessionId'])) return null
  if (!isString(value['state'])) return null
  if (!isString(value['createdAt'])) return null
  if (!isString(value['feedbackStatus'])) return null

  return {
    sessionId: value['sessionId'],
    traineeId: value['traineeId'],
    traineeName: value['traineeName'],
    scenarioId: value['scenarioId'],
    scenarioVersion: value['scenarioVersion'],
    scenarioTitle: value['scenarioTitle'],
    difficulty: value['difficulty'],
    attemptNumber: value['attemptNumber'],
    parentSessionId: value['parentSessionId'],
    state: value['state'],
    createdAt: value['createdAt'],
    feedbackStatus: value['feedbackStatus'],
    feedback: parseFeedbackCounts(value['feedback']),
  }
}

export const parseFacultySessionListResponse = (
  value: unknown,
): FacultySessionList | null => {
  if (!isRecord(value) || !Array.isArray(value['sessions'])) return null
  const sessions: FacultySessionSummary[] = []
  for (const rawSession of value['sessions']) {
    const parsed = parseFacultySessionSummary(rawSession)
    if (!parsed) return null
    sessions.push(parsed)
  }
  return { sessions }
}

const parseFacultyTranscriptMessage = (
  value: unknown,
): FacultyTranscriptMessage | null => {
  if (!isRecord(value)) return null
  if (!isString(value['id'])) return null
  if (!isString(value['content'])) return null
  const rawRole = value['authorRole']
  const authorRole =
    rawRole === 'client'
      ? 'client'
      : rawRole === 'trainee' || rawRole === undefined || rawRole === null
        ? 'trainee'
        : null
  if (!authorRole) return null
  if (!isString(value['createdAt'])) return null

  return {
    id: value['id'],
    content: value['content'],
    authorRole,
    scenarioTurnIndex: isFiniteNumber(value['scenarioTurnIndex'])
      ? value['scenarioTurnIndex']
      : null,
    replyRuleId: isString(value['replyRuleId']) ? value['replyRuleId'] : null,
    createdAt: value['createdAt'],
  }
}

const parseScenarioMetadata = (
  value: unknown,
): {
  title: string | null
  difficulty: string | null
  disclaimer: string | null
} => {
  if (!isRecord(value)) {
    return { title: null, difficulty: null, disclaimer: null }
  }
  return {
    title: isNullableString(value['title']) ? value['title'] : null,
    difficulty: isNullableString(value['difficulty'])
      ? value['difficulty']
      : null,
    disclaimer: isNullableString(value['disclaimer'])
      ? value['disclaimer']
      : null,
  }
}

export const parseFacultyTranscriptResponse = (
  value: unknown,
): FacultyTranscript | null => {
  if (!isRecord(value)) return null
  if (!isString(value['sessionId'])) return null
  if (!isString(value['traineeId'])) return null
  if (!isNullableString(value['traineeName'])) return null
  if (!isNullableString(value['scenarioId'])) return null
  if (!isNullableString(value['scenarioVersion'])) return null
  if (!isFiniteNumber(value['attemptNumber'])) return null
  if (!isNullableString(value['parentSessionId'])) return null
  if (!isNullableString(value['rootSessionId'])) return null
  if (!isString(value['state'])) return null
  if (!isString(value['createdAt'])) return null
  if (!Array.isArray(value['messages'])) return null
  if (!Array.isArray(value['feedback'])) return null

  const messages: FacultyTranscriptMessage[] = []
  for (const rawMessage of value['messages']) {
    const parsed = parseFacultyTranscriptMessage(rawMessage)
    if (!parsed) return null
    messages.push(parsed)
  }

  const feedback = parseFeedbackResponse({ feedback: value['feedback'] })
  if (!feedback) return null

  const scenario = parseScenarioMetadata(value['scenario'])

  return {
    sessionId: value['sessionId'],
    traineeId: value['traineeId'],
    traineeName: value['traineeName'],
    scenarioId: value['scenarioId'],
    scenarioVersion: value['scenarioVersion'],
    scenarioTitle: scenario.title,
    difficulty: scenario.difficulty,
    disclaimer: scenario.disclaimer,
    attemptNumber: value['attemptNumber'],
    parentSessionId: value['parentSessionId'],
    rootSessionId: value['rootSessionId'],
    state: value['state'],
    createdAt: value['createdAt'],
    messages,
    feedback: feedback.items,
  }
}

export const facultyFeedbackStatusLabel = (status: string): string => {
  if (status === 'faculty') return 'Faculty feedback recorded'
  if (status === 'system') return 'System feedback recorded'
  return 'No feedback yet'
}
