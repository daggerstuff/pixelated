import { describe, expect, it } from 'vitest'

import { getScenarioById } from '@/lib/training/catalog'
import {
  deriveFeedbackId,
  evaluateRubric,
  OneSidedTranscriptError,
  TRANSCRIPT_ONE_SIDED_CODE,
  transcriptRevisionHash,
  validateCitedTurnIds,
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

const evaluate = (turns: readonly TranscriptTurnLike[] = twoSidedTurns()) =>
  evaluateRubric({
    sessionId: SESSION_ID,
    rubric,
    rubricVersion,
    turns,
  })

const expectOneSided = async (turns: readonly TranscriptTurnLike[]) => {
  const error = await evaluate(turns).catch((caught: unknown) => caught)
  expect(error).toBeInstanceOf(OneSidedTranscriptError)
  expect((error as OneSidedTranscriptError).code).toBe(
    TRANSCRIPT_ONE_SIDED_CODE,
  )
  expect(TRANSCRIPT_ONE_SIDED_CODE).toBe('coaching-transcript-one-sided')
}

describe('training rubric engine', () => {
  it('scores each dimension deterministically from matched indicators', async () => {
    const evaluation = await evaluate()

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
      evaluation.dimensions.map((dimension) => dimension.matchedIndicators),
    ).toEqual([
      ['what', 'how', 'tell me'],
      ['sounds like', 'you feel', 'you notice'],
      ['what would help', 'next step'],
    ])
    expect(
      evaluation.dimensions.map((dimension) => dimension.weightedScore),
    ).toEqual([0.2625, 0.2625, 0.15])
    expect(evaluation.overallScore).toBe(67.5)
    expect(evaluation.transcriptRevisionHash).toMatch(/^[0-9a-f]{64}$/)
    expect(evaluation.feedbackId).toMatch(UUID_V8)
    expect(evaluation.comments).toContain(rubricVersion)
    expect(evaluation.comments).toContain('67.5/100')
    expect(evaluation.comments.toLowerCase()).toContain('not clinical care')
  })

  it('produces the same evaluation for the same transcript', async () => {
    const first = await evaluate()
    const second = await evaluate()

    expect(second).toEqual(first)
  })

  it('cites only persisted trainee turn ids and always cites at least one', async () => {
    const evaluation = await evaluate()
    const traineeIds = [TRAINEE_TURN_0, TRAINEE_TURN_1]

    expect(evaluation.citedTurnIds.length).toBeGreaterThan(0)
    expect(evaluation.citedTurnIds).toEqual(
      expect.arrayContaining([TRAINEE_TURN_0, TRAINEE_TURN_1]),
    )
    for (const cited of evaluation.citedTurnIds) {
      expect(traineeIds).toContain(cited)
    }
    expect(evaluation.citedTurnIds).not.toContain(CLIENT_TURN_0)
    expect(evaluation.citedTurnIds).not.toContain(CLIENT_TURN_1)
    for (const dimension of evaluation.dimensions) {
      expect(dimension.citedTurnIds.length).toBeGreaterThan(0)
      for (const cited of dimension.citedTurnIds) {
        expect(traineeIds).toContain(cited)
      }
    }
  })

  it('falls back to the latest trainee turn when no indicator matches', async () => {
    const evaluation = await evaluate([
      {
        id: CLIENT_TURN_0,
        authorRole: 'client',
        content: 'I am not sure what to say.',
      },
      {
        id: TRAINEE_TURN_0,
        authorRole: 'trainee',
        content: 'Hello there.',
      },
      {
        id: TRAINEE_TURN_1,
        authorRole: 'trainee',
        content: 'Somewhat whatever.',
      },
    ])

    expect(evaluation.dimensions.map((dimension) => dimension.score)).toEqual([
      0, 0, 0,
    ])
    expect(evaluation.overallScore).toBe(0)
    expect(evaluation.citedTurnIds).toEqual([TRAINEE_TURN_1])
  })

  it('matches indicators on word boundaries rather than substrings', async () => {
    const evaluation = await evaluate([
      {
        id: CLIENT_TURN_0,
        authorRole: 'client',
        content: 'I freeze.',
      },
      {
        id: TRAINEE_TURN_0,
        authorRole: 'trainee',
        content: 'Somewhat whatever, without the key words.',
      },
    ])

    expect(evaluation.dimensions[0]?.matchedIndicators).toEqual([])
    expect(evaluation.dimensions[0]?.score).toBe(0)
  })

  it('refuses one-sided and empty transcripts with the stable code', async () => {
    await expectOneSided([])
    await expectOneSided([
      {
        id: CLIENT_TURN_0,
        authorRole: 'client',
        content: 'Only the client spoke.',
      },
    ])
    await expectOneSided([
      {
        id: TRAINEE_TURN_0,
        authorRole: 'trainee',
        content: 'Only the trainee spoke.',
      },
    ])
  })

  it('changes the revision hash and content-addressed id when content changes', async () => {
    const base = await evaluate()
    const changed = await evaluate([
      ...twoSidedTurns().slice(0, 3),
      {
        id: TRAINEE_TURN_1,
        authorRole: 'trainee',
        content: 'What would help as a next step?',
      },
    ])

    expect(changed.transcriptRevisionHash).not.toBe(base.transcriptRevisionHash)
    expect(changed.feedbackId).not.toBe(base.feedbackId)
  })

  it('changes the revision hash when turn order changes', async () => {
    const turns = twoSidedTurns()
    const reordered = [turns[1], turns[0], turns[3], turns[2]]

    expect(await transcriptRevisionHash(reordered)).not.toBe(
      await transcriptRevisionHash(turns),
    )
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
    const base = await evaluate()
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

  it('returns a fully deterministic serializable evaluation', async () => {
    const evaluation: RubricEvaluation = await evaluate()
    const roundTripped = JSON.parse(JSON.stringify(evaluation)) as unknown

    expect(roundTripped).toEqual(evaluation)
  })
})
