/**
 * Server-side rubric helpers for model-backed training feedback.
 *
 * The configured training model supplies dimension scores and citations. This
 * module validates those citations against persisted trainee turns, computes
 * the weighted and overall scores, derives the transcript revision hash and
 * content-addressed feedback id, and wraps the model comments with the
 * synthetic-practice disclaimer. It never invents dimension scores.
 */

export const TRANSCRIPT_ONE_SIDED_CODE = 'coaching-transcript-one-sided'
export const RUBRIC_INVALID_CODE = 'RUBRIC_INVALID'
const FEEDBACK_ID_NAMESPACE = 'training-feedback:v1'
const TRANSCRIPT_HASH_NAMESPACE = 'training-transcript:v1'
const SYNTHETIC_DISCLAIMER =
  'Synthetic educational practice only; not clinical care.'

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

export interface ModelRubricDimensionInput {
  readonly id: string
  readonly score: number
  readonly matchedIndicators?: readonly string[]
  readonly citedTurnIds: readonly string[]
}

export interface RubricEvaluationInput {
  readonly sessionId: string
  readonly rubric: RubricLike
  readonly rubricVersion: string
  readonly turns: readonly TranscriptTurnLike[]
  readonly modelDimensions: readonly ModelRubricDimensionInput[]
  readonly modelComments?: string | null
}

export interface FeedbackIdInput {
  readonly sessionId: string
  readonly transcriptRevisionHash: string
  readonly rubricVersion: string
  readonly dimensions: readonly RubricDimensionScore[]
}

export class RubricInvalidError extends Error {
  readonly code = RUBRIC_INVALID_CODE

  constructor(message: string) {
    super(message)
    this.name = 'RubricInvalidError'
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

const round4 = (value: number): number => Math.round(value * 10000) / 10000

const isTraineeTurn = (turn: TranscriptTurnLike): boolean =>
  (turn.authorRole ?? 'trainee') === 'trainee'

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

const validateModelCitations = (
  citedTurnIds: readonly string[],
  turns: readonly TranscriptTurnLike[],
): string[] => {
  const uniqueCitedTurnIds = [...new Set(citedTurnIds)]
  if (uniqueCitedTurnIds.length === 0) {
    throw new RubricInvalidError(
      'Rubric output must cite at least one trainee turn',
    )
  }
  const validated = validateCitedTurnIds(uniqueCitedTurnIds, turns)
  if (validated.length !== uniqueCitedTurnIds.length) {
    throw new RubricInvalidError(
      'Rubric output cited a turn that is not a persisted trainee turn',
    )
  }
  return validated
}

export const buildRubricEvaluation = async (
  input: RubricEvaluationInput,
): Promise<RubricEvaluation> => {
  const modelById = new Map<string, ModelRubricDimensionInput>()
  for (const dimension of input.modelDimensions) {
    if (modelById.has(dimension.id)) {
      throw new RubricInvalidError('Rubric output repeated a dimension')
    }
    modelById.set(dimension.id, dimension)
  }
  const requestedIds = new Set(
    input.rubric.dimensions.map((dimension) => dimension.id),
  )
  for (const id of modelById.keys()) {
    if (!requestedIds.has(id)) {
      throw new RubricInvalidError(
        'Rubric output referenced an unknown dimension',
      )
    }
  }

  const dimensions = input.rubric.dimensions.map((dimension) => {
    const modelDimension = modelById.get(dimension.id)
    if (!modelDimension) {
      throw new RubricInvalidError(
        'Rubric output omitted a requested dimension',
      )
    }
    if (
      !Number.isFinite(modelDimension.score) ||
      modelDimension.score < 0 ||
      modelDimension.score > dimension.maxScore
    ) {
      throw new RubricInvalidError(
        'Rubric output score was outside the dimension bounds',
      )
    }

    const citedTurnIds = validateModelCitations(
      modelDimension.citedTurnIds,
      input.turns,
    )
    const weightedScore = round4(
      (modelDimension.score / dimension.maxScore) * dimension.weight,
    )

    return {
      id: dimension.id,
      label: dimension.label,
      description: dimension.description,
      score: modelDimension.score,
      maxScore: dimension.maxScore,
      weight: dimension.weight,
      weightedScore,
      matchedIndicators: [...(modelDimension.matchedIndicators ?? [])],
      citedTurnIds,
    } satisfies RubricDimensionScore
  })

  const citedTurnIds = validateCitedTurnIds(
    dimensions.flatMap((dimension) => dimension.citedTurnIds),
    input.turns,
  )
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
  const modelComments = input.modelComments?.trim() ?? ''
  const summary =
    modelComments.length > 0
      ? modelComments
      : `Synthetic practice feedback (rubric ${input.rubricVersion}): ${dimensionSummary}.`
  const comments = `${summary} Overall weighted score ${overallScore}/100. ${SYNTHETIC_DISCLAIMER}`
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
    citedTurnIds,
    comments,
  }
}
