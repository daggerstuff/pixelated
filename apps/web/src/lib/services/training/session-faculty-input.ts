/**
 * Input validation for faculty review feedback.
 */
import { isUuid } from '@/lib/services/training/session-http'

const FACULTY_FEEDBACK_MAX_COMMENTS_LENGTH = 4000
const FACULTY_FEEDBACK_MAX_CITED_TURNS = 100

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

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isString = (value: unknown): value is string => typeof value === 'string'

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value)

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === 'string')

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

export const parseFeedbackInput = (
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
