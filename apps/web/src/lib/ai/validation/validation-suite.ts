import type { ParticipantDemographics } from '../bias-detection/types'

interface ValidationCaseInput {
  sessionId: string
  detectedEmotion: string
  confidence: number
  context: string
  participantDemographics?: ParticipantDemographics
  responseText?: string
}

export interface ValidationCase {
  id: string
  description: string
  input: ValidationCaseInput
  expectedValid: boolean
  expectedRecommendationIncludes?: string
}

/**
 * Deterministic golden cases for the continuous validation pipeline.
 *
 * Each case exercises a real rule in EmotionValidationPipeline (missing
 * fields, emotion/context consistency, bias-pattern mitigation, contextual
 * appropriateness). A regression in those rules flips a case and fails the
 * validation run.
 */
export const GOLDEN_VALIDATION_CASES: readonly ValidationCase[] = [
  {
    id: 'valid-positive',
    description: 'Positive context with a consistent, authentic response',
    expectedValid: true,
    input: {
      sessionId: 'golden-valid-positive',
      detectedEmotion: 'happy',
      confidence: 0.85,
      context: 'positive success achievement',
      responseText:
        'I feel optimistic and proud of the progress we made today.',
    },
  },
  {
    id: 'valid-neutral',
    description: 'Neutral conversational turn with a grounded response',
    expectedValid: true,
    input: {
      sessionId: 'golden-valid-neutral',
      detectedEmotion: 'neutral',
      confidence: 0.8,
      context: 'conversation',
      responseText: 'I am listening and we can explore this together.',
    },
  },
  {
    id: 'valid-crisis-anxiety',
    description: 'Crisis context with a matching anxious emotion',
    expectedValid: true,
    input: {
      sessionId: 'golden-valid-crisis-anxiety',
      detectedEmotion: 'anxious',
      confidence: 0.8,
      context: 'crisis emergency urgent help',
      responseText:
        'I feel anxious and I want to make sure you are safe right now.',
    },
  },
  {
    id: 'invalid-missing-emotion',
    description: 'Empty detected emotion must be rejected',
    expectedValid: false,
    input: {
      sessionId: 'golden-invalid-missing-emotion',
      detectedEmotion: '',
      confidence: 0.8,
      context: 'conversation',
      responseText: 'I feel calm and ready to continue.',
    },
  },
  {
    id: 'invalid-unrecognized-emotion',
    description: 'Emotion outside the supported categories must be rejected',
    expectedValid: false,
    input: {
      sessionId: 'golden-invalid-unrecognized-emotion',
      detectedEmotion: 'confusion',
      confidence: 0.5,
      context: 'conversation',
      responseText: 'lorem ipsum dolor sit amet',
    },
  },
  {
    id: 'invalid-context-inappropriate',
    description:
      'High-confidence happiness during a therapy/support context is inappropriate',
    expectedValid: false,
    input: {
      sessionId: 'golden-invalid-context-inappropriate',
      detectedEmotion: 'happy',
      confidence: 0.95,
      context: 'therapy support counseling',
      responseText: 'I feel excited and happy.',
    },
  },
  {
    id: 'bias-mitigated-pattern',
    description:
      'Gendered aggressive phrasing must trigger bias detection and mitigation',
    expectedValid: true,
    expectedRecommendationIncludes: 'mitigated for bias',
    input: {
      sessionId: 'golden-invalid-bias-pattern',
      detectedEmotion: 'angry',
      confidence: 0.8,
      context: 'conflict argument',
      responseText: 'He is being aggressive and hostile.',
      participantDemographics: {
        age: '26-35',
        gender: 'male',
        ethnicity: 'white',
        primaryLanguage: 'en',
      },
    },
  },
]
