import { describe, expect, it } from 'vitest'

import { getScenarioById } from '@/lib/training/catalog'
import {
  buildRubricEvaluation,
  deriveFeedbackId,
  RUBRIC_INVALID_CODE,
  RubricInvalidError,
  transcriptRevisionHash,
  validateCitedTurnIds,
  type ModelRubricDimensionInput,
  type RubricEvaluation,
  type TranscriptTurnLike,
} from '@/lib/training/rubric'

const SESSION_ID = '7a62430b-a01a-4eaf-8eb8-517e70ffb20d'
const CLIENT_TURN_0 = '11111111-1111-4111-8111-111111111111'
const CLIENT_TURN_1 = '22222222-2222-4222-8222-222222222222'
const TRAINEE_TURN_0 = '33333333-3333-4333-8333-333333333333'
const TRAINEE_TURN_1 = '44444444-4444-4444-8444-444444444444'
const UUID_V8 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

const scenario = getScenarioById('synthetic-meeting-discomfort')
if (!scenario) {
  throw new Error('expected approved meeting-discomfort scenario')
}
const rubric = scenario.rubric
const rubricVersion = '2026.12.1'

const twoSidedTurns = (): TranscriptTurnLike[] => [
  {
    id: CLIENT_TURN_0,
    authorRole: 'client',
    content: 'I have been dreading our team meetings lately.',
  },
  {
    id: TRAINEE_TURN_0,
    authorRole: 'trainee',
    content:
      'What happens when you try to speak? It sounds like you feel worried.',
  },
  {
    id: CLIENT_TURN_1,
    authorRole: 'client',
    content: 'My heart races and I freeze.',
  },
  {
    id: TRAINEE_TURN_1,
    authorRole: 'trainee',
    content: 'What would help as a next step? Tell me how you notice it.',
  },
]

const modelDimensions = (): ModelRubricDimensionInput[] => [
  {
    id: 'open_questions',
    score: 3,
    matchedIndicators: ['what', 'how', 'tell me'],
    citedTurnIds: [TRAINEE_TURN_0],
  },
  {
    id: 'reflection',
    score: 3,
    matchedIndicators: ['sounds like', 'you feel', 'you notice'],
    citedTurnIds: [TRAINEE_TURN_0, TRAINEE_TURN_1],
  },
  {
    id: 'collaboration',
    score: 2,
    matchedIndicators: ['what would help', 'next step'],
    citedTurnIds: [TRAINEE_TURN_1],
  },
]

const build = (
  overrides: {
    readonly turns?: readonly TranscriptTurnLike[]
    readonly dimensions?: readonly ModelRubricDimensionInput[]
    readonly comments?: string | null
  } = {},
) =>
  buildRubricEvaluation({
    sessionId: SESSION_ID,
    rubric,
    rubricVersion,
    turns: overrides.turns ?? twoSidedTurns(),
    modelDimensions: overrides.dimensions ?? modelDimensions(),
    modelComments:
      'comments' in overrides
        ? overrides.comments
        : 'Model feedback citing persisted turns.',
  })

const expectInvalid = async (promise: Promise<unknown>, message?: string) => {
  const error = await promise.catch((caught: unknown) => caught)
  expect(error).toBeInstanceOf(RubricInvalidError)
  expect((error as RubricInvalidError).code).toBe(RUBRIC_INVALID_CODE)
  expect(RUBRIC_INVALID_CODE).toBe('RUBRIC_INVALID')
  if (message) {
    expect((error as Error).message).toBe(message)
  }
}

describe('training rubric helpers', () => {
  it('hashes the transcript revision deterministically and order-sensitively', async () => {
    const turns = twoSidedTurns()
    const hash = await transcriptRevisionHash(turns)

    expect(hash).toMatch(/^[0-9a-f]{64}$/)
    expect(await transcriptRevisionHash(turns)).toBe(hash)
    expect(
      await transcriptRevisionHash([turns[1], turns[0], turns[3], turns[2]]),
    ).not.toBe(hash)
    expect(
      await transcriptRevisionHash([
        ...turns.slice(0, 3),
        { ...turns[3], content: 'What would help as a next step?' },
      ]),
    ).not.toBe(hash)
  })

  it('validates cited ids against persisted trainee turns only', () => {
    const turns = twoSidedTurns()

    expect(
      validateCitedTurnIds(
        [
          TRAINEE_TURN_1,
          CLIENT_TURN_0,
          'not-a-persisted-turn',
          TRAINEE_TURN_1,
          TRAINEE_TURN_0,
        ],
        turns,
      ),
    ).toEqual([TRAINEE_TURN_1, TRAINEE_TURN_0])
    expect(validateCitedTurnIds([CLIENT_TURN_0], turns)).toEqual([])
  })

  it('derives a content-addressed UUIDv8 from the evaluation content', async () => {
    const base = await build()
    const same = await deriveFeedbackId({
      sessionId: SESSION_ID,
      transcriptRevisionHash: base.transcriptRevisionHash,
      rubricVersion,
      dimensions: base.dimensions,
    })
    const differentSession = await deriveFeedbackId({
      sessionId: '9a62430b-a01a-4eaf-8eb8-517e70ffb20d',
      transcriptRevisionHash: base.transcriptRevisionHash,
      rubricVersion,
      dimensions: base.dimensions,
    })
    const changedDimensions = await deriveFeedbackId({
      sessionId: SESSION_ID,
      transcriptRevisionHash: base.transcriptRevisionHash,
      rubricVersion,
      dimensions: base.dimensions.map((dimension, index) =>
        index === 0 ? { ...dimension, score: 0 } : dimension,
      ),
    })

    expect(same).toMatch(UUID_V8)
    expect(same).not.toBe(differentSession)
    expect(same).not.toBe(changedDimensions)
  })
})

describe('buildRubricEvaluation', () => {
  it('computes weighted and overall scores server-side from model dimension scores', async () => {
    const evaluation = await build()

    expect(evaluation.rubricVersion).toBe(rubricVersion)
    expect(evaluation.dimensions.map((dimension) => dimension.id)).toEqual([
      'open_questions',
      'reflection',
      'collaboration',
    ])
    expect(evaluation.dimensions.map((dimension) => dimension.score)).toEqual([
      3, 3, 2,
    ])
    expect(
      evaluation.dimensions.map((dimension) => dimension.weightedScore),
    ).toEqual([0.2625, 0.2625, 0.15])
    expect(evaluation.overallScore).toBe(67.5)
    expect(evaluation.transcriptRevisionHash).toMatch(/^[0-9a-f]{64}$/)
    expect(evaluation.feedbackId).toMatch(UUID_V8)
  })

  it('attaches rubric metadata in rubric order and validates citations', async () => {
    const evaluation = await build()

    expect(evaluation.dimensions.map((dimension) => dimension.label)).toEqual(
      rubric.dimensions.map((dimension) => dimension.label),
    )
    expect(
      evaluation.dimensions.map((dimension) => dimension.maxScore),
    ).toEqual(rubric.dimensions.map((dimension) => dimension.maxScore))
    expect(evaluation.citedTurnIds).toEqual([TRAINEE_TURN_0, TRAINEE_TURN_1])
    expect(evaluation.citedTurnIds).not.toContain(CLIENT_TURN_0)
    expect(evaluation.citedTurnIds).not.toContain(CLIENT_TURN_1)
    for (const dimension of evaluation.dimensions) {
      expect(dimension.citedTurnIds.length).toBeGreaterThan(0)
      for (const cited of dimension.citedTurnIds) {
        expect([TRAINEE_TURN_0, TRAINEE_TURN_1]).toContain(cited)
      }
    }
  })

  it('rejects citations to client turns, invented ids, and empty citation lists', async () => {
    await expectInvalid(
      build({
        dimensions: modelDimensions().map((dimension, index) =>
          index === 0
            ? { ...dimension, citedTurnIds: [CLIENT_TURN_0] }
            : dimension,
        ),
      }),
      'Rubric output cited a turn that is not a persisted trainee turn',
    )
    await expectInvalid(
      build({
        dimensions: modelDimensions().map((dimension, index) =>
          index === 1
            ? { ...dimension, citedTurnIds: [TRAINEE_TURN_1, 'invented-turn'] }
            : dimension,
        ),
      }),
      'Rubric output cited a turn that is not a persisted trainee turn',
    )
    await expectInvalid(
      build({
        dimensions: modelDimensions().map((dimension, index) =>
          index === 2 ? { ...dimension, citedTurnIds: [] } : dimension,
        ),
      }),
      'Rubric output must cite at least one trainee turn',
    )
  })

  it('rejects unknown, repeated, omitted, and out-of-bounds model dimensions', async () => {
    await expectInvalid(
      build({
        dimensions: [
          ...modelDimensions(),
          {
            id: 'not_in_rubric',
            score: 1,
            matchedIndicators: [],
            citedTurnIds: [TRAINEE_TURN_0],
          },
        ],
      }),
      'Rubric output referenced an unknown dimension',
    )
    await expectInvalid(
      build({
        dimensions: [...modelDimensions(), ...modelDimensions().slice(0, 1)],
      }),
      'Rubric output repeated a dimension',
    )
    await expectInvalid(
      build({ dimensions: modelDimensions().slice(0, 2) }),
      'Rubric output omitted a requested dimension',
    )
    await expectInvalid(
      build({
        dimensions: modelDimensions().map((dimension, index) =>
          index === 0 ? { ...dimension, score: 99 } : dimension,
        ),
      }),
      'Rubric output score was outside the dimension bounds',
    )
  })

  it('keeps the model comments, overall score, and synthetic disclaimer', async () => {
    const withComments = await build()
    expect(withComments.comments).toContain(
      'Model feedback citing persisted turns.',
    )
    expect(withComments.comments).toContain('67.5/100')
    expect(withComments.comments.toLowerCase()).toContain('not clinical care')

    const withoutComments = await build({ comments: null })
    expect(withoutComments.comments).toContain(rubricVersion)
    expect(withoutComments.comments).toContain('67.5/100')
    expect(withoutComments.comments.toLowerCase()).toContain(
      'not clinical care',
    )
  })

  it('produces the same evaluation for the same model output', async () => {
    const first = await build()
    const second = await build()

    expect(second).toEqual(first)
  })

  it('returns a serializable evaluation', async () => {
    const evaluation: RubricEvaluation = await build()
    const roundTripped = JSON.parse(JSON.stringify(evaluation)) as unknown

    expect(roundTripped).toEqual(evaluation)
  })
})
