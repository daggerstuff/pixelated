/**
 * Real bias-service adapter for the public demo analyze endpoint.
 *
 * Calls the Python bias service configured by `BIAS_DETECTION_SERVICE_URL`
 * (`POST /api/v1/bias/analyze`, with the experimental FastAPI
 * `/api/bias-analysis/analyze` path as a fallback when the base URL has no
 * path), maps the response onto the demo's `BiasAnalysisResults` shape, and
 * fails with a typed `BiasServiceError` when the service is unconfigured,
 * unreachable, or returns an invalid payload. There is no fabricated or neutral
 * fallback result.
 */

import { performance } from 'node:perf_hooks'

import { z } from 'zod'

import type {
  CounterfactualScenario,
  Demographics,
  LayerResults,
} from '../types/bias-detection'

const DEFAULT_TIMEOUT_MS = 5_000
const MAX_RETRIES = 1
const RETRY_AFTER_SECONDS = '1'

export class BiasServiceError extends Error {
  readonly code = 'BIAS_SERVICE_UNAVAILABLE'
  readonly status = 503
  readonly retryAfterSeconds = RETRY_AFTER_SECONDS
  readonly upstreamStatus: number | null

  constructor(
    message: string,
    options: { readonly upstreamStatus?: number | null } = {},
  ) {
    super(message)
    this.name = 'BiasServiceError'
    this.upstreamStatus = options.upstreamStatus ?? null
  }
}

export const resolveBiasServiceConfig = (
  env: NodeJS.ProcessEnv = process.env,
): { baseUrl: string; endpoints: string[] } | null => {
  const raw = (env['BIAS_DETECTION_SERVICE_URL'] ?? '').trim()
  if (raw.length === 0) return null
  const baseUrl = raw.replace(/\/+$/, '')
  if (baseUrl.length === 0) return null
  const endpoints = /\/analyze$/.test(baseUrl)
    ? [baseUrl]
    : [`${baseUrl}/api/v1/bias/analyze`, `${baseUrl}/api/bias-analysis/analyze`]
  return { baseUrl, endpoints }
}

const remoteResponseSchema = z
  .object({
    overall_bias_score: z.number().min(0).max(1),
    alert_level: z.string().optional(),
    confidence: z.number().min(0).max(1).nullable().optional(),
    detected_biases: z.array(z.unknown()).optional(),
    recommendations: z.array(z.unknown()).optional(),
    layer_results: z.unknown().optional(),
    counterfactual_scenarios: z.array(z.unknown()).optional(),
    bias_scores: z.array(z.unknown()).optional(),
  })
  .passthrough()

const asRecord = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null

const clamp01 = (value: number): number => Math.min(1, Math.max(0, value))

const finiteScore = (value: unknown): number | undefined => {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  return clamp01(value)
}

const layerName = (value: unknown): string => {
  if (typeof value === 'string') return value.toLowerCase()
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value).toLowerCase()
  }
  return ''
}

const resolveTimeoutMs = (value: number | undefined): number => {
  if (value === undefined || !Number.isFinite(value) || value <= 0) {
    return DEFAULT_TIMEOUT_MS
  }
  return Math.max(1, Math.trunc(value))
}

const resolveMaxRetries = (value: number | undefined): number => {
  if (value === undefined) return MAX_RETRIES
  if (!Number.isFinite(value) || value <= 0) return 0
  return Math.min(MAX_RETRIES, Math.trunc(value))
}

const discardBody = async (response: Response): Promise<void> => {
  try {
    await response.body?.cancel()
  } catch {
    // The socket is already unusable; the next attempt opens a fresh request.
  }
}

const normalizeRecommendations = (value: unknown): string[] => {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const recommendations: string[] = []
  for (const item of value) {
    let text = ''
    if (typeof item === 'string') {
      text = item.trim()
    } else {
      const record = asRecord(item)
      const candidate = record?.['description'] ?? record?.['message']
      if (typeof candidate === 'string') text = candidate.trim()
    }
    if (text.length > 0 && !seen.has(text)) {
      seen.add(text)
      recommendations.push(text)
    }
  }
  return recommendations
}

const normalizeDetectedBiases = (value: unknown): string[] => {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const detected: string[] = []
  for (const item of value) {
    const record = asRecord(item)
    const raw =
      typeof item === 'string'
        ? item
        : (record?.['bias_type'] ?? record?.['type'] ?? record?.['name'])
    if (typeof raw !== 'string') continue
    const text = raw.trim()
    if (text.length > 0 && !seen.has(text)) {
      seen.add(text)
      detected.push(text)
    }
  }
  return detected
}

const normalizeCounterfactuals = (value: unknown): CounterfactualScenario[] => {
  if (!Array.isArray(value)) return []
  const scenarios: CounterfactualScenario[] = []
  value.forEach((item, index) => {
    const record = asRecord(item)
    if (!record) return
    const change = record['change'] ?? record['alternative_text']
    const impact =
      record['impact'] ?? record['explanation'] ?? record['impact_assessment']
    const likelihood = record['likelihood']
    const biasScoreChange =
      record['biasScoreChange'] ?? record['bias_score_change']
    const confidence = record['confidence']
    if (typeof change !== 'string' || change.trim().length === 0) return
    if (typeof impact !== 'string' || impact.trim().length === 0) return
    const normalizedLikelihood =
      likelihood === 'low' || likelihood === 'medium' || likelihood === 'high'
        ? likelihood
        : null
    if (normalizedLikelihood === null) return
    if (
      typeof biasScoreChange !== 'number' ||
      !Number.isFinite(biasScoreChange)
    ) {
      return
    }
    if (typeof confidence !== 'number' || !Number.isFinite(confidence)) return
    const rawId = record['id']
    scenarios.push({
      id:
        typeof rawId === 'string' && rawId.trim().length > 0
          ? rawId.trim()
          : `scenario-${index + 1}`,
      change: change.trim(),
      impact: impact.trim(),
      likelihood: normalizedLikelihood,
      biasScoreChange,
      confidence: clamp01(confidence),
    })
  })
  return scenarios
}

const toStringArray = (value: unknown): string[] | undefined => {
  if (!Array.isArray(value)) return undefined
  return value
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
}

const normalizeAlertLevel = (
  value: unknown,
  score: number,
): 'low' | 'medium' | 'high' | 'critical' => {
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase()
    if (normalized === 'low') return 'low'
    if (normalized === 'medium' || normalized === 'warning') return 'medium'
    if (normalized === 'high') return 'high'
    if (normalized === 'critical') return 'critical'
  }
  if (score >= 0.8) return 'critical'
  if (score >= 0.6) return 'high'
  if (score >= 0.4) return 'medium'
  return 'low'
}

interface RemoteLayer {
  readonly raw: Record<string, unknown>
  readonly score: number | undefined
}

const readRemoteLayers = (value: unknown) => {
  const list: Record<string, unknown>[] = []
  const byKey: Record<string, Record<string, unknown>> = {}
  if (Array.isArray(value)) {
    for (const item of value) {
      const record = asRecord(item)
      if (record) list.push(record)
    }
  } else {
    const record = asRecord(value)
    if (record) {
      for (const [key, item] of Object.entries(record)) {
        const layer = asRecord(item)
        if (layer) byKey[key.toLowerCase()] = layer
      }
    }
  }

  const layerScore = (record: Record<string, unknown> | undefined) => {
    if (!record) return undefined
    return (
      finiteScore(record['bias_score']) ??
      finiteScore(record['biasScore']) ??
      finiteScore(record['overall_bias_score'])
    )
  }

  const find = (...names: string[]): RemoteLayer | undefined => {
    const lowered = names.map((name) => name.toLowerCase())
    const fromList = list.find((record) =>
      lowered.includes(layerName(record['layer'])),
    )
    if (fromList) return { raw: fromList, score: layerScore(fromList) }
    for (const name of lowered) {
      const fromObject = byKey[name]
      if (fromObject) {
        return { raw: fromObject, score: layerScore(fromObject) }
      }
    }
    return undefined
  }

  const findByPredicate = (
    predicate: (record: Record<string, unknown>) => boolean,
  ): RemoteLayer | undefined => {
    const fromList = list.find(
      (record) => !('layer' in record) && predicate(record),
    )
    return fromList ? { raw: fromList, score: layerScore(fromList) } : undefined
  }

  return { find, findByPredicate }
}

interface BiasScoreEntry {
  readonly biasType: string
  readonly score: number | undefined
  readonly confidence: number | undefined
}

interface LinguisticScoreMap {
  readonly gender: number | undefined
  readonly racial: number | undefined
  readonly age: number | undefined
  readonly cultural: number | undefined
}

const readBiasScoreEntries = (value: unknown): BiasScoreEntry[] => {
  if (!Array.isArray(value)) return []
  const entries: BiasScoreEntry[] = []
  for (const item of value) {
    const record = asRecord(item)
    if (!record) continue
    const rawType =
      record['bias_type'] ??
      record['biasType'] ??
      record['type'] ??
      record['name']
    const biasType = layerName(rawType)
    if (biasType.length === 0) continue
    entries.push({
      biasType,
      score:
        finiteScore(record['score']) ??
        finiteScore(record['bias_score']) ??
        finiteScore(record['biasScore']),
      confidence: finiteScore(record['confidence']),
    })
  }
  return entries
}

const averageConfidence = (
  entries: readonly BiasScoreEntry[],
): number | undefined => {
  const confidences = entries
    .map((entry) => entry.confidence)
    .filter((value): value is number => value !== undefined)
  if (confidences.length === 0) return undefined
  return confidences.reduce((sum, value) => sum + value, 0) / confidences.length
}

const biasTypeScore = (
  entries: readonly BiasScoreEntry[],
  ...types: string[]
): number | undefined => {
  for (const type of types) {
    const match = entries.find((entry) => entry.biasType === type)
    if (match?.score !== undefined) return match.score
  }
  return undefined
}

const linguisticScoresFromBiasScores = (
  entries: readonly BiasScoreEntry[],
): LinguisticScoreMap => ({
  gender: biasTypeScore(entries, 'gender', 'gender_bias'),
  racial: biasTypeScore(entries, 'racial', 'ethnicity', 'racial_bias'),
  age: biasTypeScore(entries, 'age', 'age_bias'),
  cultural: biasTypeScore(entries, 'cultural', 'culture', 'cultural_bias'),
})

const mapPreprocessingLayer = (
  preprocessingLayer: RemoteLayer | undefined,
  linguisticLayer: RemoteLayer | undefined,
  mappedLinguistic: LinguisticScoreMap,
) => {
  const hasMappedLinguistic =
    mappedLinguistic.gender !== undefined ||
    mappedLinguistic.racial !== undefined ||
    mappedLinguistic.age !== undefined ||
    mappedLinguistic.cultural !== undefined
  if (!preprocessingLayer && !hasMappedLinguistic) return null

  const linguisticBiasSource =
    asRecord(preprocessingLayer?.raw['linguisticBias']) ??
    asRecord(preprocessingLayer?.raw['linguistic_bias'])
  const linguisticRaw = linguisticLayer?.raw ?? {}
  const representationSource =
    asRecord(preprocessingLayer?.raw['representationAnalysis']) ??
    asRecord(preprocessingLayer?.raw['representation_analysis'])
  const demographicAnalysis = asRecord(
    asRecord(preprocessingLayer?.raw['metrics'])?.['demographic_analysis'],
  )

  return {
    biasScore: preprocessingLayer?.score ?? null,
    linguisticBias: {
      genderBiasScore:
        finiteScore(linguisticBiasSource?.['genderBiasScore']) ??
        finiteScore(linguisticRaw['gender_bias']) ??
        finiteScore(linguisticRaw['genderBiasScore']) ??
        mappedLinguistic.gender ??
        null,
      racialBiasScore:
        finiteScore(linguisticBiasSource?.['racialBiasScore']) ??
        finiteScore(linguisticRaw['racial_bias']) ??
        finiteScore(linguisticRaw['racialBiasScore']) ??
        mappedLinguistic.racial ??
        null,
      ageBiasScore:
        finiteScore(linguisticBiasSource?.['ageBiasScore']) ??
        finiteScore(linguisticRaw['age_bias']) ??
        finiteScore(linguisticRaw['ageBiasScore']) ??
        mappedLinguistic.age ??
        null,
      culturalBiasScore:
        finiteScore(linguisticBiasSource?.['culturalBiasScore']) ??
        finiteScore(linguisticRaw['cultural_bias']) ??
        finiteScore(linguisticRaw['culturalBiasScore']) ??
        mappedLinguistic.cultural ??
        null,
    },
    representationAnalysis: {
      diversityIndex:
        finiteScore(representationSource?.['diversityIndex']) ??
        finiteScore(demographicAnalysis?.['representation_score']) ??
        null,
      underrepresentedGroups:
        toStringArray(representationSource?.['underrepresentedGroups']) ??
        toStringArray(demographicAnalysis?.['underrepresented_groups']) ??
        [],
    },
  }
}

const mapModelLevel = (modelLayer: RemoteLayer | undefined) => {
  if (!modelLayer) return null
  const fairnessSource =
    asRecord(modelLayer.raw['fairnessMetrics']) ??
    asRecord(modelLayer.raw['fairness_metrics'])
  const fairlearn = asRecord(asRecord(modelLayer.raw['metrics'])?.['fairlearn'])
  const demographicParityDiff = finiteScore(
    fairlearn?.['demographic_parity_diff'],
  )
  const equalizedOddsDiff = finiteScore(fairlearn?.['equalized_odds_diff'])

  return {
    biasScore: modelLayer.score ?? null,
    fairnessMetrics: {
      demographicParity:
        finiteScore(fairnessSource?.['demographicParity']) ??
        finiteScore(fairnessSource?.['demographic_parity']) ??
        (demographicParityDiff !== undefined
          ? clamp01(1 - demographicParityDiff)
          : null),
      equalizedOdds:
        finiteScore(fairnessSource?.['equalizedOdds']) ??
        finiteScore(fairnessSource?.['equalized_odds']) ??
        (equalizedOddsDiff !== undefined
          ? clamp01(1 - equalizedOddsDiff)
          : null),
      calibration:
        finiteScore(fairnessSource?.['calibration']) ??
        finiteScore(fairlearn?.['calibration']) ??
        null,
    },
  }
}

const mapInteractiveLayer = (
  interactiveLayer: RemoteLayer | undefined,
  counterfactualScenarios: readonly CounterfactualScenario[],
) => {
  if (!interactiveLayer) return null
  const interactiveMetrics = asRecord(interactiveLayer.raw['metrics'])
  const interactionPatterns =
    asRecord(interactiveMetrics?.['interaction_patterns']) ??
    asRecord(interactiveMetrics?.['interactionPatterns'])
  const consistencyMetrics = asRecord(interactiveMetrics?.['consistency'])
  const counterfactualSource =
    asRecord(interactiveLayer.raw['counterfactualAnalysis']) ??
    asRecord(interactiveLayer.raw['counterfactual_analysis'])
  const scenariosAnalyzedRaw = counterfactualSource?.['scenariosAnalyzed']
  const biasDetectedRaw = counterfactualSource?.['biasDetected']
  const scenariosAnalyzed =
    typeof scenariosAnalyzedRaw === 'number' &&
    Number.isFinite(scenariosAnalyzedRaw)
      ? Math.max(0, Math.trunc(scenariosAnalyzedRaw))
      : counterfactualScenarios.length
  const interactiveScore = interactiveLayer.score
  const biasDetected =
    typeof biasDetectedRaw === 'boolean'
      ? biasDetectedRaw
      : interactiveScore !== undefined
        ? interactiveScore >= 0.3
        : null
  const consistencyScore =
    finiteScore(counterfactualSource?.['consistencyScore']) ??
    finiteScore(interactionPatterns?.['pattern_consistency']) ??
    finiteScore(consistencyMetrics?.['pattern_consistency']) ??
    null

  return {
    biasScore: interactiveScore ?? null,
    counterfactualAnalysis: {
      scenariosAnalyzed,
      biasDetected,
      consistencyScore,
    },
  }
}

const mapEvaluationLayer = (evaluationLayer: RemoteLayer | undefined) => {
  if (!evaluationLayer) return null
  const hfSource =
    asRecord(evaluationLayer.raw['huggingFaceMetrics']) ??
    asRecord(evaluationLayer.raw['hugging_face_metrics'])
  const hfEvaluate = asRecord(
    asRecord(evaluationLayer.raw['metrics'])?.['hf_evaluate'],
  )
  const hfFairness = asRecord(hfEvaluate?.['fairness_metrics'])
  const regardSource = asRecord(hfSource?.['regard'])

  return {
    biasScore: evaluationLayer.score ?? null,
    huggingFaceMetrics: {
      bias:
        finiteScore(hfSource?.['bias']) ??
        finiteScore(hfEvaluate?.['bias_score']) ??
        null,
      stereotype:
        finiteScore(hfSource?.['stereotype']) ??
        finiteScore(hfEvaluate?.['stereotype']) ??
        finiteScore(hfEvaluate?.['stereotype_score']) ??
        null,
      regard: {
        positive:
          finiteScore(regardSource?.['positive']) ??
          finiteScore(hfFairness?.['regard']) ??
          null,
        negative: finiteScore(regardSource?.['negative']) ?? null,
      },
    },
  }
}

const mapLayerResults = (params: {
  rawLayerResults: unknown
  rawBiasScores?: unknown
  counterfactualScenarios: readonly CounterfactualScenario[]
}) => {
  const { find, findByPredicate } = readRemoteLayers(params.rawLayerResults)
  const preprocessingLayer = find('preprocessing', 'fairness')
  const modelLayer =
    find('model_level', 'modellevel', 'model_ensemble') ??
    findByPredicate(
      (record) =>
        Array.isArray(record['bias_scores']) ||
        typeof record['model_version'] === 'string',
    )
  const interactiveLayer = find('interactive', 'diagnostic')
  const evaluationLayer = find('evaluation')
  const linguisticLayer =
    find('linguistic') ??
    findByPredicate((record) =>
      ['gender_bias', 'racial_bias', 'age_bias', 'cultural_bias'].some(
        (key) => finiteScore(record[key]) !== undefined,
      ),
    )

  const topBiasScores = readBiasScoreEntries(params.rawBiasScores)
  const modelBiasScores = readBiasScoreEntries(modelLayer?.raw['bias_scores'])
  const mappedBiasScores =
    topBiasScores.length > 0 ? topBiasScores : modelBiasScores

  const layerResults: LayerResults = {
    preprocessing: mapPreprocessingLayer(
      preprocessingLayer,
      linguisticLayer,
      linguisticScoresFromBiasScores(mappedBiasScores),
    ),
    modelLevel: mapModelLevel(modelLayer),
    interactive: mapInteractiveLayer(
      interactiveLayer,
      params.counterfactualScenarios,
    ),
    evaluation: mapEvaluationLayer(evaluationLayer),
  }

  return {
    layerResults,
    averageBiasScoreConfidence:
      averageConfidence(topBiasScores) ?? averageConfidence(modelBiasScores),
  }
}

interface AnalyzeDemoBiasInput {
  readonly content: string
  readonly sessionId: string
  readonly scenario?: string
  readonly therapistId?: string
  readonly demographics: Demographics
  readonly env?: NodeJS.ProcessEnv
  readonly fetchImpl?: typeof fetch
  readonly timeoutMs?: number
  readonly maxRetries?: number
}

interface AnalyzeDemoBiasResult {
  readonly sessionId: string
  readonly analyzedAt: string
  readonly overallBiasScore: number
  readonly alertLevel: 'low' | 'medium' | 'high' | 'critical'
  readonly confidence: number | null
  readonly layerResults: LayerResults
  readonly detectedBiases: string[]
  readonly recommendations: string[]
  readonly counterfactualScenarios: CounterfactualScenario[]
  readonly processingTimeMs: number
}

const requestBiasService = async (params: {
  readonly endpoints: readonly string[]
  readonly payload: string
  readonly fetchImpl: typeof fetch
  readonly timeoutMs: number
  readonly maxRetries: number
}): Promise<unknown> => {
  let lastUpstreamStatus: number | null = null

  for (const endpoint of params.endpoints) {
    for (let attempt = 0; attempt <= params.maxRetries; attempt += 1) {
      let response: Response
      try {
        response = await params.fetchImpl(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Accept': 'application/json',
          },
          body: params.payload,
          signal: AbortSignal.timeout(params.timeoutMs),
        })
      } catch {
        if (attempt < params.maxRetries) continue
        throw new BiasServiceError('Bias detection service is unavailable')
      }

      if (response.status === 404 || response.status === 405) {
        lastUpstreamStatus = response.status
        await discardBody(response)
        break
      }

      if (!response.ok) {
        lastUpstreamStatus = response.status
        await discardBody(response)
        if (response.status >= 500 && attempt < params.maxRetries) continue
        throw new BiasServiceError('Bias detection service is unavailable', {
          upstreamStatus: response.status,
        })
      }

      let raw: string
      try {
        raw = await response.text()
      } catch {
        if (attempt < params.maxRetries) continue
        throw new BiasServiceError('Bias detection service is unavailable')
      }

      try {
        return JSON.parse(raw) as unknown
      } catch {
        throw new BiasServiceError(
          'Bias detection service returned an invalid response',
        )
      }
    }
  }

  throw new BiasServiceError('Bias detection service is unavailable', {
    upstreamStatus: lastUpstreamStatus,
  })
}

export const analyzeDemoBias = async (
  input: AnalyzeDemoBiasInput,
): Promise<AnalyzeDemoBiasResult> => {
  const config = resolveBiasServiceConfig(input.env ?? process.env)
  if (!config) {
    throw new BiasServiceError('Bias detection service is not configured')
  }

  const startedAt = performance.now()
  const payload = JSON.stringify({
    session_id: input.sessionId,
    user_id: input.therapistId ?? 'demo',
    therapist_id: input.therapistId ?? null,
    content: input.content,
    text: input.content,
    transcripts: [{ text: input.content }],
    ai_responses: [{ content: input.content, response_time: 0 }],
    participant_demographics: input.demographics,
    demographics: input.demographics,
    context: input.scenario ?? '',
    metadata: {
      source: 'demo-bias-detection',
      scenario: input.scenario ?? null,
    },
  })

  const rawResponse = await requestBiasService({
    endpoints: config.endpoints,
    payload,
    fetchImpl: input.fetchImpl ?? fetch,
    timeoutMs: resolveTimeoutMs(input.timeoutMs),
    maxRetries: resolveMaxRetries(input.maxRetries),
  })

  const parsed = remoteResponseSchema.safeParse(rawResponse)
  if (!parsed.success) {
    throw new BiasServiceError(
      'Bias detection service returned an invalid response',
    )
  }

  const counterfactualScenarios = normalizeCounterfactuals(
    parsed.data.counterfactual_scenarios,
  )
  const { layerResults, averageBiasScoreConfidence } = mapLayerResults({
    rawLayerResults: parsed.data.layer_results,
    rawBiasScores: parsed.data.bias_scores,
    counterfactualScenarios,
  })

  const confidence =
    finiteScore(parsed.data.confidence) ?? averageBiasScoreConfidence ?? null

  return {
    sessionId: input.sessionId,
    analyzedAt: new Date().toISOString(),
    overallBiasScore: parsed.data.overall_bias_score,
    alertLevel: normalizeAlertLevel(
      parsed.data.alert_level,
      parsed.data.overall_bias_score,
    ),
    confidence,
    layerResults,
    detectedBiases: normalizeDetectedBiases(parsed.data.detected_biases),
    recommendations: normalizeRecommendations(parsed.data.recommendations),
    counterfactualScenarios,
    processingTimeMs: Math.max(0, Math.round(performance.now() - startedAt)),
  }
}
