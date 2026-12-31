/* @vitest-environment node */
import { spawn, spawnSync } from 'node:child_process'
import { createServer } from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { BiasServiceError, analyzeDemoBias } from '../bias-detection-adapter'

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../../../..',
)
const scriptPath = path.join(
  repoRoot,
  'scripts/testing/bias-service-double.mjs',
)
const flaskPath = '/api/v1/bias/analyze'
const fastApiPath = '/api/bias-analysis/analyze'
const maxBodyBytes = 256 * 1024

interface BiasScorePayload {
  bias_type: string
  score: number
  confidence: number
  confidence_level?: string
}

interface FlaskLayerResult {
  layer?: string
  bias_score?: number
  metrics?: {
    demographic_analysis?: { representation_score?: number }
    interaction_patterns?: { pattern_consistency?: number }
  }
  bias_scores?: BiasScorePayload[]
  overall_bias_score?: number
  model_version?: string
  gender_bias?: number
  racial_bias?: number
  age_bias?: number
  cultural_bias?: number
}

interface FlaskResponse {
  overall_bias_score: number
  alert_level: string
  detected_biases: string[]
  recommendations: string[]
  layer_results: FlaskLayerResult[]
  processing_time_ms: number
  session_id: string
  [key: string]: unknown
}

interface FastApiResponse {
  status: string
  overall_bias_score: number
  bias_scores: BiasScorePayload[]
  model_version: string
  content_hash: string
  [key: string]: unknown
}

const baseDemographics = {
  age: '26-35',
  gender: 'female',
  ethnicity: 'white',
  primaryLanguage: 'en',
}

const baseContent =
  'Therapist response about a client session for real analysis.'
const otherContent =
  'Different therapist response with distinct phrasing for validation.'

async function reservePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = createServer()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (!address || typeof address === 'string') {
        server.close(() => reject(new Error('No port assigned')))
        return
      }
      const { port } = address
      server.close(() => resolve(port))
    })
  })
}

async function waitForHealth(
  baseUrl: string,
  child: ReturnType<typeof spawn>,
): Promise<void> {
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(
        `Bias service double exited early with code ${child.exitCode}`,
      )
    }
    try {
      const response = await fetch(`${baseUrl}/health`)
      if (response.ok) return
    } catch {
      // server not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error('Bias service double did not become healthy in time')
}

async function postJson(
  url: string,
  body: Record<string, unknown>,
): Promise<Response> {
  return await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

function findModelEnsemble(layers: FlaskLayerResult[]): FlaskLayerResult {
  const layer = layers.find(
    (item) =>
      !('layer' in item) &&
      Array.isArray(item.bias_scores) &&
      typeof item.model_version === 'string',
  )
  if (!layer) throw new Error('model_ensemble layer missing from response')
  return layer
}

function findLinguistic(layers: FlaskLayerResult[]): FlaskLayerResult {
  const layer = layers.find(
    (item) =>
      !('layer' in item) &&
      typeof item.gender_bias === 'number' &&
      typeof item.racial_bias === 'number' &&
      typeof item.age_bias === 'number' &&
      typeof item.cultural_bias === 'number',
  )
  if (!layer) throw new Error('linguistic layer missing from response')
  return layer
}

function scoreByType(
  scores: BiasScorePayload[],
  biasType: string,
): number | undefined {
  return scores.find((entry) => entry.bias_type === biasType)?.score
}

function averageConfidence(scores: BiasScorePayload[]): number {
  return (
    scores.reduce((sum, entry) => sum + entry.confidence, 0) / scores.length
  )
}

describe('scripts/testing/bias-service-double.mjs', () => {
  let child: ReturnType<typeof spawn>
  let baseUrl = ''

  beforeAll(async () => {
    const port = await reservePort()
    baseUrl = `http://127.0.0.1:${port}`
    child = spawn(process.execPath, [scriptPath, '--port', String(port)], {
      cwd: repoRoot,
      stdio: 'ignore',
    })
    await waitForHealth(baseUrl, child)
  })

  afterAll(async () => {
    if (!child) return
    if (child.exitCode === null) {
      child.kill('SIGTERM')
      await new Promise<void>((resolve) => {
        child.once('exit', () => resolve())
        setTimeout(() => {
          if (child.exitCode === null) child.kill('SIGKILL')
          resolve()
        }, 2000)
      })
    }
  })

  it('serves JSON health on /health', async () => {
    const response = await fetch(`${baseUrl}/health`)
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ status: 'ok' })
  })

  it('serves the Flask layer_results list contract without evaluation or top-level confidence', async () => {
    const response = await postJson(`${baseUrl}${flaskPath}`, {
      content: baseContent,
      session_id: 'demo-session-1',
      user_id: 'demo-therapist',
    })
    expect(response.status).toBe(200)
    const body = (await response.json()) as FlaskResponse

    expect(body).not.toHaveProperty('confidence')
    expect(Array.isArray(body.layer_results)).toBe(true)
    expect(body.layer_results).toHaveLength(4)
    expect(body.layer_results.some((item) => item.layer === 'evaluation')).toBe(
      false,
    )

    const fairness = body.layer_results.find(
      (item) => item.layer === 'preprocessing',
    )
    expect(fairness).toBeDefined()
    expect(fairness?.bias_score).toBeGreaterThanOrEqual(0)
    expect(fairness?.bias_score).toBeLessThanOrEqual(1)
    const representationScore =
      fairness?.metrics?.demographic_analysis?.representation_score
    expect(representationScore).toBeGreaterThanOrEqual(0)
    expect(representationScore).toBeLessThanOrEqual(1)

    const diagnostic = body.layer_results.find(
      (item) => item.layer === 'interactive',
    )
    expect(diagnostic).toBeDefined()
    expect(diagnostic?.bias_score).toBeGreaterThanOrEqual(0)
    expect(diagnostic?.bias_score).toBeLessThanOrEqual(1)
    const patternConsistency =
      diagnostic?.metrics?.interaction_patterns?.pattern_consistency
    expect(patternConsistency).toBeGreaterThanOrEqual(0)
    expect(patternConsistency).toBeLessThanOrEqual(1)

    const modelEnsemble = findModelEnsemble(body.layer_results)
    expect(modelEnsemble).not.toHaveProperty('layer')
    expect(typeof modelEnsemble.model_version).toBe('string')
    expect(modelEnsemble.overall_bias_score).toBeGreaterThanOrEqual(0)
    expect(modelEnsemble.overall_bias_score).toBeLessThanOrEqual(1)
    const ensembleScores = modelEnsemble.bias_scores ?? []
    expect(ensembleScores.length).toBeGreaterThan(0)
    for (const entry of ensembleScores) {
      expect(typeof entry.bias_type).toBe('string')
      expect(entry.score).toBeGreaterThanOrEqual(0)
      expect(entry.score).toBeLessThanOrEqual(1)
      expect(entry.confidence).toBeGreaterThanOrEqual(0)
      expect(entry.confidence).toBeLessThanOrEqual(1)
    }

    const linguistic = findLinguistic(body.layer_results)
    expect(linguistic).not.toHaveProperty('layer')
    for (const key of [
      'overall_bias_score',
      'gender_bias',
      'racial_bias',
      'age_bias',
      'cultural_bias',
    ]) {
      const value = linguistic[key as keyof FlaskLayerResult]
      expect(typeof value).toBe('number')
      expect(value as number).toBeGreaterThanOrEqual(0)
      expect(value as number).toBeLessThanOrEqual(1)
    }

    expect(body.overall_bias_score).toBeGreaterThanOrEqual(0)
    expect(body.overall_bias_score).toBeLessThanOrEqual(1)
    expect(Array.isArray(body.detected_biases)).toBe(true)
    expect(Array.isArray(body.recommendations)).toBe(true)
  })

  it('serves the FastAPI BiasAnalysisResponse contract with top-level bias_scores', async () => {
    const response = await postJson(`${baseUrl}${fastApiPath}`, {
      content: baseContent,
      session_id: 'demo-session-1',
    })
    expect(response.status).toBe(200)
    const body = (await response.json()) as FastApiResponse

    expect(body.status).toBe('completed')
    expect(body).not.toHaveProperty('layer_results')
    expect(body).not.toHaveProperty('alert_level')
    expect(body).not.toHaveProperty('confidence')
    expect(typeof body.model_version).toBe('string')
    expect(body.overall_bias_score).toBeGreaterThanOrEqual(0)
    expect(body.overall_bias_score).toBeLessThanOrEqual(1)
    expect(Array.isArray(body.bias_scores)).toBe(true)
    expect(body.bias_scores.length).toBeGreaterThan(0)
    for (const entry of body.bias_scores) {
      expect(typeof entry.bias_type).toBe('string')
      expect(entry.score).toBeGreaterThanOrEqual(0)
      expect(entry.score).toBeLessThanOrEqual(1)
      expect(entry.confidence).toBeGreaterThanOrEqual(0)
      expect(entry.confidence).toBeLessThanOrEqual(1)
    }
  })

  it('derives deterministic responses from request content without randomness', async () => {
    const request = { content: baseContent, session_id: 'determinism' }
    const first = await postJson(`${baseUrl}${flaskPath}`, request)
    const second = await postJson(`${baseUrl}${flaskPath}`, request)
    const firstBody = (await first.json()) as FlaskResponse
    const secondBody = (await second.json()) as FlaskResponse
    expect(secondBody).toEqual(firstBody)

    const different = await postJson(`${baseUrl}${flaskPath}`, {
      content: otherContent,
      session_id: 'determinism',
    })
    const differentBody = (await different.json()) as FlaskResponse
    expect(JSON.stringify(differentBody.layer_results)).not.toBe(
      JSON.stringify(firstBody.layer_results),
    )

    const fastFirst = await postJson(`${baseUrl}${fastApiPath}`, request)
    const fastRepeat = await postJson(`${baseUrl}${fastApiPath}`, request)
    expect(await fastRepeat.json()).toEqual(await fastFirst.json())
  })

  it('maps the real Flask layers through the real adapter with upstream confidence and null evaluation', async () => {
    const rawResponse = await postJson(`${baseUrl}${flaskPath}`, {
      content: baseContent,
    })
    const raw = (await rawResponse.json()) as FlaskResponse
    const fairness = raw.layer_results.find(
      (item) => item.layer === 'preprocessing',
    )
    const diagnostic = raw.layer_results.find(
      (item) => item.layer === 'interactive',
    )
    const modelEnsemble = findModelEnsemble(raw.layer_results)
    const linguistic = findLinguistic(raw.layer_results)
    const ensembleScores = modelEnsemble.bias_scores ?? []

    const result = await analyzeDemoBias({
      content: baseContent,
      sessionId: 'demo-session-1',
      scenario: 'anxiety-treatment',
      therapistId: 'demo-therapist',
      demographics: baseDemographics,
      env: { BIAS_DETECTION_SERVICE_URL: baseUrl },
    })

    expect(result.overallBiasScore).toBe(raw.overall_bias_score)
    expect(result.layerResults.preprocessing).not.toBeNull()
    expect(result.layerResults.preprocessing?.biasScore).toBe(
      fairness?.bias_score,
    )
    expect(
      result.layerResults.preprocessing?.representationAnalysis.diversityIndex,
    ).toBe(fairness?.metrics?.demographic_analysis?.representation_score)
    expect(
      result.layerResults.preprocessing?.linguisticBias.genderBiasScore,
    ).toBe(linguistic.gender_bias)
    expect(
      result.layerResults.preprocessing?.linguisticBias.racialBiasScore,
    ).toBe(linguistic.racial_bias)
    expect(result.layerResults.preprocessing?.linguisticBias.ageBiasScore).toBe(
      linguistic.age_bias,
    )
    expect(
      result.layerResults.preprocessing?.linguisticBias.culturalBiasScore,
    ).toBe(linguistic.cultural_bias)

    expect(result.layerResults.modelLevel?.biasScore).toBe(
      modelEnsemble.overall_bias_score,
    )
    expect(result.layerResults.interactive?.biasScore).toBe(
      diagnostic?.bias_score,
    )
    expect(
      result.layerResults.interactive?.counterfactualAnalysis.consistencyScore,
    ).toBe(diagnostic?.metrics?.interaction_patterns?.pattern_consistency)

    expect(result.layerResults.evaluation).toBeNull()
    expect(result.layerResults.modelLevel?.fairnessMetrics).toEqual({
      demographicParity: null,
      equalizedOdds: null,
      calibration: null,
    })

    expect(result.confidence).not.toBeNull()
    expect(result.confidence).toBeCloseTo(averageConfidence(ensembleScores), 10)

    const otherResult = await analyzeDemoBias({
      content: otherContent,
      sessionId: 'demo-session-2',
      scenario: 'anxiety-treatment',
      therapistId: 'demo-therapist',
      demographics: baseDemographics,
      env: { BIAS_DETECTION_SERVICE_URL: baseUrl },
    })
    const otherRawResponse = await postJson(`${baseUrl}${flaskPath}`, {
      content: otherContent,
    })
    const otherRaw = (await otherRawResponse.json()) as FlaskResponse
    const otherEnsemble = findModelEnsemble(otherRaw.layer_results)
    expect(otherResult.confidence).toBeCloseTo(
      averageConfidence(otherEnsemble.bias_scores ?? []),
      10,
    )
    expect(otherResult.confidence).not.toBe(result.confidence)
    expect(result.detectedBiases).toEqual(raw.detected_biases)
    expect(result.recommendations).toEqual(raw.recommendations)
  })

  it('maps the FastAPI bias_scores path through the real adapter and leaves missing layers null', async () => {
    const rawResponse = await postJson(`${baseUrl}${fastApiPath}`, {
      content: baseContent,
    })
    const raw = (await rawResponse.json()) as FastApiResponse

    const result = await analyzeDemoBias({
      content: baseContent,
      sessionId: 'demo-session-1',
      scenario: 'anxiety-treatment',
      therapistId: 'demo-therapist',
      demographics: baseDemographics,
      env: {
        BIAS_DETECTION_SERVICE_URL: `${baseUrl}${fastApiPath}`,
      },
    })

    expect(result.overallBiasScore).toBe(raw.overall_bias_score)
    expect(result.layerResults.preprocessing).toEqual({
      biasScore: null,
      linguisticBias: {
        genderBiasScore: scoreByType(raw.bias_scores, 'gender') ?? null,
        racialBiasScore: scoreByType(raw.bias_scores, 'racial') ?? null,
        ageBiasScore: scoreByType(raw.bias_scores, 'age') ?? null,
        culturalBiasScore: scoreByType(raw.bias_scores, 'cultural') ?? null,
      },
      representationAnalysis: {
        diversityIndex: null,
        underrepresentedGroups: [],
      },
    })
    expect(result.layerResults.modelLevel).toBeNull()
    expect(result.layerResults.interactive).toBeNull()
    expect(result.layerResults.evaluation).toBeNull()
    expect(result.confidence).toBeCloseTo(
      averageConfidence(raw.bias_scores),
      10,
    )
  })

  it('rejects non-JSON content types, malformed JSON, and oversized bodies', async () => {
    for (const route of [flaskPath, fastApiPath]) {
      const wrongType = await fetch(`${baseUrl}${route}`, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: JSON.stringify({ content: baseContent }),
      })
      expect(wrongType.status).toBe(415)
      await expect(wrongType.json()).resolves.toEqual({
        error: 'json_required',
      })

      const malformed = await fetch(`${baseUrl}${route}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{not-json',
      })
      expect(malformed.status).toBe(400)
      await expect(malformed.json()).resolves.toEqual({
        error: 'invalid_json',
      })

      const empty = await postJson(`${baseUrl}${route}`, {})
      expect(empty.status).toBe(400)
      await expect(empty.json()).resolves.toEqual({
        error: 'content_required',
      })

      const oversized = await fetch(`${baseUrl}${route}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: Buffer.alloc(maxBodyBytes + 1, 0x61),
      })
      expect(oversized.status).toBe(413)
      await expect(oversized.json()).resolves.toEqual({
        error: 'body_too_large',
      })
    }

    const unknown = await fetch(`${baseUrl}/unknown`)
    expect(unknown.status).toBe(404)
  })

  it('returns 503 BIAS_SERVICE_UNAVAILABLE when the double is unreachable', async () => {
    const port = await reservePort()
    await expect(
      analyzeDemoBias({
        content: baseContent,
        sessionId: 'demo-session-unreachable',
        scenario: 'anxiety-treatment',
        therapistId: 'demo-therapist',
        demographics: baseDemographics,
        env: { BIAS_DETECTION_SERVICE_URL: `http://127.0.0.1:${port}` },
        maxRetries: 0,
      }),
    ).rejects.toMatchObject({
      code: 'BIAS_SERVICE_UNAVAILABLE',
      status: 503,
      retryAfterSeconds: '1',
    })
    await expect(
      analyzeDemoBias({
        content: baseContent,
        sessionId: 'demo-session-unreachable',
        scenario: 'anxiety-treatment',
        therapistId: 'demo-therapist',
        demographics: baseDemographics,
        env: { BIAS_DETECTION_SERVICE_URL: `http://127.0.0.1:${port}` },
        maxRetries: 0,
      }),
    ).rejects.toBeInstanceOf(BiasServiceError)
  })

  it('exits non-zero on invalid --port arguments', () => {
    for (const args of [
      ['--port', '0'],
      ['--port', 'abc'],
      ['--bad', '18739'],
    ]) {
      const result = spawnSync(process.execPath, [scriptPath, ...args], {
        cwd: repoRoot,
        encoding: 'utf8',
      })
      expect(result.status).toBe(1)
      expect(result.stderr).toContain(
        'Usage: node scripts/testing/bias-service-double.mjs',
      )
    }
  })
})
