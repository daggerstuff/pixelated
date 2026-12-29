/**
 * Pure deterministic rubric evaluation for approved synthetic training
 * scenarios. No network, storage, clock, or randomness: the same transcript
 * and rubric always produce the same dimension scores, revision hash,
 * citations, and content-addressed feedback id.
 *
 * Citations are validated against persisted trainee turn ids only, so a
 * feedback row can never point at a client turn or an invented id.
 */

export const TRANSCRIPT_ONE_SIDED_CODE = 'coaching-transcript-one-sided'
const FEEDBACK_ID_NAMESPACE = 'training-feedback:v1'
const TRANSCRIPT_HASH_NAMESPACE = 'training-transcript:v1'

interface RubricDimensionLike {
  readonly id: string
  readonly label: string
  readonly description: string
  readonly maxScore: number
  readonly weight: number
  readonly indicators: readonly string[]
}

interface RubricLike {
  readonly dimensions: readonly RubricDimensionLike[]
}

export interface TranscriptTurnLike {
  readonly id: string
  readonly content: string
  readonly authorRole?: string | null
}

interface RubricDimensionScore {
  readonly id: string
  readonly label: string
  readonly description: string
  readonly score: number
  readonly maxScore: number
  readonly weight: number
  readonly weightedScore: number
  readonly matchedIndicators: readonly string[]
  readonly citedTurnIds: readonly string[]
}

export interface RubricEvaluation {
  readonly rubricVersion: string
  readonly transcriptRevisionHash: string
  readonly feedbackId: string
  readonly dimensions: readonly RubricDimensionScore[]
  readonly overallScore: number
  readonly citedTurnIds: readonly string[]
  readonly comments: string
}

export interface RubricEvaluationInput {
  readonly sessionId: string
  readonly rubric: RubricLike
  readonly rubricVersion: string
  readonly turns: readonly TranscriptTurnLike[]
}

export interface FeedbackIdInput {
  readonly sessionId: string
  readonly transcriptRevisionHash: string
  readonly rubricVersion: string
  readonly dimensions: readonly RubricDimensionScore[]
}

export class OneSidedTranscriptError extends Error {
  readonly code = TRANSCRIPT_ONE_SIDED_CODE

  constructor() {
    super('Transcript needs both trainee and client turns')
    this.name = 'OneSidedTranscriptError'
  }
}

const textEncoder = new TextEncoder()

const sha256Hex = async (value: string): Promise<string> => {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    textEncoder.encode(value),
  )
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('')
}

const uuidV8FromHex = (hex: string): string => {
  const variant = ((Number.parseInt(hex.charAt(16), 16) & 0x3) | 0x8).toString(
    16,
  )
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

const escapeRegExp = (value: string): string =>
  value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

const normalizeText = (value: string): string =>
  value.toLowerCase().replace(/\s+/g, ' ').trim()

const indicatorPattern = (indicator: string): RegExp =>
  new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(indicator)}(?:$|[^a-z0-9])`)

const round4 = (value: number): number => Math.round(value * 10000) / 10000

const isTraineeTurn = (turn: TranscriptTurnLike): boolean =>
  (turn.authorRole ?? 'trainee') === 'trainee'

const isClientTurn = (turn: TranscriptTurnLike): boolean =>
  turn.authorRole === 'client'

export const transcriptRevisionHash = async (
  turns: readonly TranscriptTurnLike[],
): Promise<string> => {
  const canonicalTurns = turns.map((turn) => [
    turn.id,
    turn.authorRole ?? 'trainee',
    turn.content,
  ])
  return sha256Hex(
    JSON.stringify({
      namespace: TRANSCRIPT_HASH_NAMESPACE,
      turns: canonicalTurns,
    }),
  )
}

/**
 * Keep only unique ids that match a persisted trainee turn in `turns`.
 */
export const validateCitedTurnIds = (
  citedTurnIds: readonly string[],
  turns: readonly TranscriptTurnLike[],
): string[] => {
  const traineeTurnIds = new Set(
    turns.filter(isTraineeTurn).map((turn) => turn.id),
  )
  const seen = new Set<string>()
  const validated: string[] = []
  for (const id of citedTurnIds) {
    if (!traineeTurnIds.has(id) || seen.has(id)) continue
    seen.add(id)
    validated.push(id)
  }
  return validated
}

export const deriveFeedbackId = async (
  input: FeedbackIdInput,
): Promise<string> => {
  const canonical = JSON.stringify({
    namespace: FEEDBACK_ID_NAMESPACE,
    sessionId: input.sessionId,
    transcriptRevisionHash: input.transcriptRevisionHash,
    rubricVersion: input.rubricVersion,
    dimensions: input.dimensions,
  })
  return uuidV8FromHex(await sha256Hex(canonical))
}

const scoreDimension = (
  dimension: RubricDimensionLike,
  traineeTurns: readonly TranscriptTurnLike[],
  allTurns: readonly TranscriptTurnLike[],
  fallbackTurnId: string,
): RubricDimensionScore => {
  const matchedIndicatorSet = new Set<string>()
  const contributingTurnIds: string[] = []

  for (const turn of traineeTurns) {
    const normalizedContent = normalizeText(turn.content)
    let turnMatched = false
    for (const indicator of dimension.indicators) {
      const normalizedIndicator = normalizeText(indicator)
      if (normalizedIndicator.length === 0) continue
      if (!indicatorPattern(normalizedIndicator).test(normalizedContent)) {
        continue
      }
      matchedIndicatorSet.add(indicator)
      turnMatched = true
    }
    if (turnMatched) contributingTurnIds.push(turn.id)
  }

  const matchedIndicators = dimension.indicators.filter((indicator) =>
    matchedIndicatorSet.has(indicator),
  )
  const score = Math.min(dimension.maxScore, matchedIndicators.length)
  const weightedScore = round4((score / dimension.maxScore) * dimension.weight)
  const validatedCitations = validateCitedTurnIds(contributingTurnIds, allTurns)

  return {
    id: dimension.id,
    label: dimension.label,
    description: dimension.description,
    score,
    maxScore: dimension.maxScore,
    weight: dimension.weight,
    weightedScore,
    matchedIndicators,
    citedTurnIds:
      validatedCitations.length > 0 ? validatedCitations : [fallbackTurnId],
  }
}

export const evaluateRubric = async (
  input: RubricEvaluationInput,
): Promise<RubricEvaluation> => {
  const traineeTurns = input.turns.filter(isTraineeTurn)
  const clientTurns = input.turns.filter(isClientTurn)
  if (traineeTurns.length === 0 || clientTurns.length === 0) {
    throw new OneSidedTranscriptError()
  }

  const latestTraineeTurnId = traineeTurns[traineeTurns.length - 1].id
  const dimensions = input.rubric.dimensions.map((dimension) =>
    scoreDimension(dimension, traineeTurns, input.turns, latestTraineeTurnId),
  )

  const citedTurnIds = validateCitedTurnIds(
    dimensions.flatMap((dimension) => dimension.citedTurnIds),
    input.turns,
  )
  const resolvedCitedTurnIds =
    citedTurnIds.length > 0 ? citedTurnIds : [latestTraineeTurnId]

  const overallScore =
    Math.round(
      dimensions.reduce((sum, dimension) => sum + dimension.weightedScore, 0) *
        1000,
    ) / 10
  const revisionHash = await transcriptRevisionHash(input.turns)
  const dimensionSummary = dimensions
    .map(
      (dimension) =>
        `${dimension.label} ${dimension.score}/${dimension.maxScore}`,
    )
    .join('; ')
  const comments =
    `Synthetic practice feedback (rubric ${input.rubricVersion}): ` +
    `${dimensionSummary}. Overall weighted score ${overallScore}/100. ` +
    `Cited ${resolvedCitedTurnIds.length} persisted trainee turn${
      resolvedCitedTurnIds.length === 1 ? '' : 's'
    }. Synthetic educational practice only; not clinical care.`
  const feedbackId = await deriveFeedbackId({
    sessionId: input.sessionId,
    transcriptRevisionHash: revisionHash,
    rubricVersion: input.rubricVersion,
    dimensions,
  })

  return {
    rubricVersion: input.rubricVersion,
    transcriptRevisionHash: revisionHash,
    feedbackId,
    dimensions,
    overallScore,
    citedTurnIds: resolvedCitedTurnIds,
    comments,
  }
}
