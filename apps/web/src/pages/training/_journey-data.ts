/**
 * Pure view-model helpers for the training journey pages.
 *
 * The journey API returns JSON; these helpers validate its shape and map
 * persisted rows to the presentation contract. Keeping them pure lets the
 * render surfaces rely on them without trusting unchecked JSON.
 */

export interface TrainingSessionHistoryItem {
  readonly sessionId: string
  readonly scenarioId: string | null
  readonly scenarioVersion: string | null
  readonly scenarioTitle: string | null
  readonly difficulty: string | null
  readonly attemptNumber: number
  readonly parentSessionId: string | null
  readonly rootSessionId: string | null
  readonly isLatestAttempt: boolean
  readonly state: string
  readonly createdAt: string
  readonly startedAt: string | null
  readonly endedAt: string | null
}

export interface TrainingAttemptEntry {
  readonly sessionId: string
  readonly attemptNumber: number
  readonly parentSessionId: string | null
  readonly isLatestAttempt: boolean
  readonly state: string
  readonly createdAt: string
}

export interface TrainingAttemptGroup {
  readonly rootSessionId: string
  readonly scenarioId: string | null
  readonly scenarioVersion: string | null
  readonly scenarioTitle: string | null
  readonly attemptCount: number
  readonly latestAttemptNumber: number
  readonly attempts: readonly TrainingAttemptEntry[]
}

export interface TrainingSessionHistory {
  readonly sessions: readonly TrainingSessionHistoryItem[]
  readonly attemptGroups: readonly TrainingAttemptGroup[]
}

export interface AttemptChainEntry {
  readonly sessionId: string
  readonly attemptNumber: number
  readonly parentSessionId: string | null
  readonly isCurrent: boolean
  readonly state: string
  readonly createdAt: string | null
}

export interface FeedbackLatest {
  readonly id: string
  readonly authorRole: string
  readonly rubricVersion: string
  readonly citedTurnIds: readonly string[]
  readonly comments: string
  readonly createdAt: string
}

export interface FeedbackSummary {
  readonly count: number
  readonly latest: FeedbackLatest | null
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isString = (value: unknown): value is string => typeof value === 'string'

const isNullableString = (value: unknown): value is string | null =>
  value === null || typeof value === 'string'

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value)

const parseHistorySession = (
  value: unknown,
): TrainingSessionHistoryItem | null => {
  if (!isRecord(value)) return null
  if (!isString(value['sessionId'])) return null
  if (!isNullableString(value['scenarioId'])) return null
  if (!isNullableString(value['scenarioVersion'])) return null
  if (!isNullableString(value['scenarioTitle'])) return null
  if (!isNullableString(value['difficulty'])) return null
  if (!isFiniteNumber(value['attemptNumber'])) return null
  if (!isNullableString(value['parentSessionId'])) return null
  if (!isNullableString(value['rootSessionId'])) return null
  if (typeof value['isLatestAttempt'] !== 'boolean') return null
  if (!isString(value['state'])) return null
  if (!isString(value['createdAt'])) return null
  if (!isNullableString(value['startedAt'])) return null
  if (!isNullableString(value['endedAt'])) return null

  return {
    sessionId: value['sessionId'],
    scenarioId: value['scenarioId'],
    scenarioVersion: value['scenarioVersion'],
    scenarioTitle: value['scenarioTitle'],
    difficulty: value['difficulty'],
    attemptNumber: value['attemptNumber'],
    parentSessionId: value['parentSessionId'],
    rootSessionId: value['rootSessionId'],
    isLatestAttempt: value['isLatestAttempt'],
    state: value['state'],
    createdAt: value['createdAt'],
    startedAt: value['startedAt'],
    endedAt: value['endedAt'],
  }
}

const parseAttemptEntry = (value: unknown): TrainingAttemptEntry | null => {
  if (!isRecord(value)) return null
  if (!isString(value['sessionId'])) return null
  if (!isFiniteNumber(value['attemptNumber'])) return null
  if (!isNullableString(value['parentSessionId'])) return null
  if (typeof value['isLatestAttempt'] !== 'boolean') return null
  if (!isString(value['state'])) return null
  if (!isString(value['createdAt'])) return null

  return {
    sessionId: value['sessionId'],
    attemptNumber: value['attemptNumber'],
    parentSessionId: value['parentSessionId'],
    isLatestAttempt: value['isLatestAttempt'],
    state: value['state'],
    createdAt: value['createdAt'],
  }
}

const parseAttemptGroup = (value: unknown): TrainingAttemptGroup | null => {
  if (!isRecord(value)) return null
  if (!isString(value['rootSessionId'])) return null
  if (!isNullableString(value['scenarioId'])) return null
  if (!isNullableString(value['scenarioVersion'])) return null
  if (!isNullableString(value['scenarioTitle'])) return null
  if (!isFiniteNumber(value['attemptCount'])) return null
  if (!isFiniteNumber(value['latestAttemptNumber'])) return null
  if (!Array.isArray(value['attempts'])) return null

  const attempts: TrainingAttemptEntry[] = []
  for (const attempt of value['attempts']) {
    const parsed = parseAttemptEntry(attempt)
    if (!parsed) return null
    attempts.push(parsed)
  }

  return {
    rootSessionId: value['rootSessionId'],
    scenarioId: value['scenarioId'],
    scenarioVersion: value['scenarioVersion'],
    scenarioTitle: value['scenarioTitle'],
    attemptCount: value['attemptCount'],
    latestAttemptNumber: value['latestAttemptNumber'],
    attempts,
  }
}

export const parseSessionHistoryResponse = (
  value: unknown,
): TrainingSessionHistory | null => {
  if (!isRecord(value)) return null
  if (!Array.isArray(value['sessions'])) return null
  if (!Array.isArray(value['attemptGroups'])) return null

  const sessions: TrainingSessionHistoryItem[] = []
  for (const session of value['sessions']) {
    const parsed = parseHistorySession(session)
    if (!parsed) return null
    sessions.push(parsed)
  }

  const attemptGroups: TrainingAttemptGroup[] = []
  for (const group of value['attemptGroups']) {
    const parsed = parseAttemptGroup(group)
    if (!parsed) return null
    attemptGroups.push(parsed)
  }

  return { sessions, attemptGroups }
}

export const normalizeAttemptChain = (
  value: unknown,
  current: { readonly sessionId: string; readonly attemptNumber: number },
): AttemptChainEntry[] => {
  const entries: AttemptChainEntry[] = []
  const seen = new Set<string>()

  if (Array.isArray(value)) {
    for (const raw of value) {
      if (!isRecord(raw)) continue
      if (!isString(raw['sessionId'])) continue
      if (!isFiniteNumber(raw['attemptNumber'])) continue
      if (seen.has(raw['sessionId'])) continue

      seen.add(raw['sessionId'])
      const parentSessionId = raw['parentSessionId']
      const state = raw['state']
      const createdAt = raw['createdAt']
      entries.push({
        sessionId: raw['sessionId'],
        attemptNumber: raw['attemptNumber'],
        parentSessionId: isNullableString(parentSessionId)
          ? parentSessionId
          : null,
        isCurrent: raw['sessionId'] === current.sessionId,
        state: isString(state) ? state : 'active',
        createdAt: isNullableString(createdAt) ? createdAt : null,
      })
    }
  }

  if (!seen.has(current.sessionId)) {
    entries.push({
      sessionId: current.sessionId,
      attemptNumber: current.attemptNumber,
      parentSessionId: null,
      isCurrent: true,
      state: 'active',
      createdAt: null,
    })
  }

  return entries.sort((a, b) => a.attemptNumber - b.attemptNumber)
}

const parseLatestFeedback = (value: unknown): FeedbackLatest | null => {
  if (!isRecord(value)) return null
  if (!isString(value['id'])) return null
  if (!isString(value['authorRole'])) return null
  if (!isString(value['rubricVersion'])) return null
  if (!isString(value['createdAt'])) return null
  const comments = value['comments']
  if (comments !== null && !isString(comments)) return null

  const rawCitedTurnIds = value['citedTurnIds']
  const citedTurnIds = Array.isArray(rawCitedTurnIds)
    ? rawCitedTurnIds.filter(isString)
    : []

  return {
    id: value['id'],
    authorRole: value['authorRole'],
    rubricVersion: value['rubricVersion'],
    citedTurnIds,
    comments: comments ?? '',
    createdAt: value['createdAt'],
  }
}

export const normalizeFeedbackSummary = (value: unknown): FeedbackSummary => {
  if (!isRecord(value)) return { count: 0, latest: null }

  const rawCount = value['count']
  const count = isFiniteNumber(rawCount) && rawCount > 0 ? rawCount : 0
  const latest = count > 0 ? parseLatestFeedback(value['latest']) : null

  return { count, latest }
}

export const messageAuthorRole = (message: {
  readonly authorRole?: unknown
}): 'client' | 'trainee' =>
  message.authorRole === 'client' ? 'client' : 'trainee'

export const messageBubbleClass = (message: {
  readonly authorRole?: unknown
}): 'message-client' | 'message-therapist' =>
  messageAuthorRole(message) === 'client'
    ? 'message-client'
    : 'message-therapist'

export const messageAuthorLabel = (message: {
  readonly authorRole?: unknown
}): 'Client' | 'Trainee' =>
  messageAuthorRole(message) === 'client' ? 'Client' : 'Trainee'

const pad = (value: number): string => String(value).padStart(2, '0')

export const formatUtcTimestamp = (
  value: string | null | undefined,
): string => {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''

  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(
    date.getUTCDate(),
  )} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())} UTC`
}
