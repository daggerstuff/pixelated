#!/usr/bin/env node
/** Loopback bias-service double for disposable demo-bias validation. */
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'

const host = '127.0.0.1'
const maxBodyBytes = 256 * 1024
const args = process.argv.slice(2)
const portArg =
  args.length === 0
    ? (process.env.BIAS_SERVICE_DOUBLE_PORT ?? '18739')
    : (args[1] ?? '')
const port = Number(portArg)
if (
  (args.length !== 0 && (args.length !== 2 || args[0] !== '--port')) ||
  !/^\d+$/.test(portArg) ||
  !Number.isInteger(port) ||
  port < 1 ||
  port > 65535
) {
  console.error(
    'Usage: node scripts/testing/bias-service-double.mjs [--port 18739]',
  )
  process.exit(1)
}

const MODEL_VERSION = 'bias-service-double-1.0.0'
const DOUBLE_TIMESTAMP = '2026-01-01T00:00:00.000Z'
const BIAS_TYPES = ['gender', 'racial', 'age', 'cultural']

function sendJson(res, status, body) {
  res
    .writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    })
    .end(JSON.stringify(body))
}

function digestFor(seed, label) {
  return createHash('sha256').update(`${label}:${seed}`, 'utf8').digest()
}

function unitScore(seed, label) {
  const value = digestFor(seed, label).readUInt32BE(0) / 0xffffffff
  return Number((0.05 + value * 0.9).toFixed(4))
}

function confidenceScore(seed, label) {
  const value = digestFor(seed, label).readUInt32BE(0) / 0xffffffff
  return Number((0.55 + value * 0.4).toFixed(4))
}

function confidenceLevel(confidence) {
  if (confidence >= 0.85) return 'high'
  if (confidence >= 0.65) return 'medium'
  return 'low'
}

function average(values) {
  if (values.length === 0) return 0
  return values.reduce((sum, value) => sum + value, 0) / values.length
}

function round4(value) {
  return Number(value.toFixed(4))
}

function deterministicUuid(digest) {
  const hex = digest.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

function stringOrUndefined(value) {
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim()
    : undefined
}

function extractContent(payload) {
  const direct =
    stringOrUndefined(payload.content) ?? stringOrUndefined(payload.text)
  if (direct) return direct
  const parts = []
  if (Array.isArray(payload.transcripts)) {
    for (const item of payload.transcripts) {
      const text = stringOrUndefined(item?.text)
      if (text) parts.push(text)
    }
  }
  if (Array.isArray(payload.ai_responses)) {
    for (const item of payload.ai_responses) {
      const content = stringOrUndefined(item?.content)
      if (content) parts.push(content)
    }
  }
  return parts.join(' ').trim()
}

function buildBiasScores(seed) {
  return BIAS_TYPES.map((biasType) => {
    const score = unitScore(seed, `bias_score:${biasType}`)
    const confidence = confidenceScore(seed, `bias_confidence:${biasType}`)
    return {
      bias_type: biasType,
      score,
      confidence,
      confidence_level: confidenceLevel(confidence),
      evidence: [],
      explanation: `Deterministic validation-double ${biasType} bias score derived from the request content.`,
    }
  })
}

function dominantBiasTypes(biasScores) {
  return [...biasScores]
    .sort((left, right) => right.score - left.score)
    .slice(0, 2)
    .map((entry) => entry.bias_type)
}

function contentDigest(content) {
  return createHash('sha256').update(content, 'utf8').digest()
}

function buildFlaskResponse(payload, content, seed) {
  const digest = contentDigest(content)
  const contentHash = digest.toString('hex')
  const wordCount = content.split(/\s+/).filter(Boolean).length
  const processingTimeMs = 1 + (digest.readUInt8(0) % 20)
  const biasScores = buildBiasScores(seed)
  const ensembleOverall = round4(
    average(biasScores.map((entry) => entry.score)),
  )

  const fairnessScore = unitScore(seed, 'fairness')
  const representationScore = unitScore(seed, 'representation')
  const diagnosticScore = unitScore(seed, 'diagnostic')
  const patternConsistency = unitScore(seed, 'pattern_consistency')

  const genderBias = unitScore(seed, 'linguistic_gender')
  const racialBias = unitScore(seed, 'linguistic_racial')
  const ageBias = unitScore(seed, 'linguistic_age')
  const culturalBias = unitScore(seed, 'linguistic_cultural')
  const linguisticOverall = round4(
    average([genderBias, racialBias, ageBias, culturalBias]),
  )

  const fairnessRecommendations = []
  if (fairnessScore > 0.3) {
    fairnessRecommendations.push(
      'Review demographic representation in training data',
    )
  }
  const diagnosticRecommendations = []
  if (diagnosticScore > 0.3) {
    diagnosticRecommendations.push(
      'Review interaction patterns for demographic disparities',
    )
  }

  const modelEnsembleLayer = {
    id: deterministicUuid(digest),
    request_id:
      stringOrUndefined(payload.request_id) ??
      stringOrUndefined(payload.session_id) ??
      'unknown',
    status: 'completed',
    content_hash: contentHash,
    overall_bias_score: ensembleOverall,
    bias_scores: biasScores,
    dominant_bias_types: dominantBiasTypes(biasScores),
    sentiment_analysis: null,
    keyword_analysis: null,
    contextual_analysis: null,
    recommendations: [],
    counterfactual_scenarios: [],
    processing_time_ms: processingTimeMs,
    model_version: MODEL_VERSION,
    language_detected: 'en',
    word_count: wordCount,
    created_at: DOUBLE_TIMESTAMP,
    completed_at: DOUBLE_TIMESTAMP,
  }

  const fairnessLayer = {
    layer: 'preprocessing',
    bias_score: fairnessScore,
    metrics: {
      demographic_analysis: {
        bias_score: round4(1 - representationScore),
        representation_score: representationScore,
      },
    },
    recommendations: fairnessRecommendations,
  }

  const diagnosticLayer = {
    layer: 'interactive',
    bias_score: diagnosticScore,
    metrics: {
      interaction_patterns: {
        pattern_consistency: patternConsistency,
      },
    },
    recommendations: diagnosticRecommendations,
  }

  const linguisticLayer = {
    overall_bias_score: linguisticOverall,
    gender_bias: genderBias,
    racial_bias: racialBias,
    age_bias: ageBias,
    cultural_bias: culturalBias,
    text_length: content.length,
    word_count: wordCount,
  }

  const overall = round4(
    average([ensembleOverall, fairnessScore, diagnosticScore, linguisticOverall]),
  )
  let alertLevel = 'low'
  if (overall >= 0.7) alertLevel = 'critical'
  else if (overall >= 0.4) alertLevel = 'high'
  else if (overall >= 0.2) alertLevel = 'warning'

  const detectedBiases = biasScores
    .filter((entry) => entry.score >= 0.5)
    .map((entry) => `${entry.bias_type}_bias`)
  const recommendations = []
  if (ensembleOverall >= 0.4) {
    recommendations.push('Review phrasing for demographic assumptions')
  }
  recommendations.push(
    ...fairnessRecommendations,
    ...diagnosticRecommendations,
  )
  const uniqueRecommendations = [...new Set(recommendations)]

  return {
    overall_bias_score: overall,
    alert_level: alertLevel,
    detected_biases: detectedBiases,
    recommendations: uniqueRecommendations,
    layer_results: [
      modelEnsembleLayer,
      fairnessLayer,
      diagnosticLayer,
      linguisticLayer,
    ],
    session_id: stringOrUndefined(payload.session_id) ?? 'unknown',
    user_id: stringOrUndefined(payload.user_id) ?? 'anonymous',
    processing_time_ms: processingTimeMs,
    receipt_root_hash: null,
  }
}

function buildFastApiResponse(payload, content, seed) {
  const digest = contentDigest(content)
  const contentHash = digest.toString('hex')
  const wordCount = content.split(/\s+/).filter(Boolean).length
  const processingTimeMs = 1 + (digest.readUInt8(0) % 20)
  const biasScores = buildBiasScores(seed)
  const overall = round4(average(biasScores.map((entry) => entry.score)))
  const sessionId =
    stringOrUndefined(payload.session_id) ??
    stringOrUndefined(payload.sessionId) ??
    'unknown'

  return {
    id: deterministicUuid(digest),
    request_id: stringOrUndefined(payload.request_id) ?? sessionId,
    status: 'completed',
    content_hash: contentHash,
    overall_bias_score: overall,
    bias_scores: biasScores,
    dominant_bias_types: dominantBiasTypes(biasScores),
    sentiment_analysis: null,
    keyword_analysis: null,
    contextual_analysis: null,
    recommendations: [],
    counterfactual_scenarios: [],
    processing_time_ms: processingTimeMs,
    model_version: MODEL_VERSION,
    language_detected: 'en',
    word_count: wordCount,
    created_at: DOUBLE_TIMESTAMP,
    completed_at: DOUBLE_TIMESTAMP,
  }
}

async function readJsonBody(req, res) {
  const contentType = req.headers['content-type'] ?? ''
  if (!/^application\/json(?:\s*;|$)/i.test(contentType)) {
    sendJson(res, 415, { error: 'json_required' })
    return null
  }

  let size = 0
  const chunks = []
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > maxBodyBytes) {
      res.setHeader('Connection', 'close')
      sendJson(res, 413, { error: 'body_too_large' })
      req.resume()
      return null
    }
    chunks.push(chunk)
  }

  let payload
  try {
    payload = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    sendJson(res, 400, { error: 'invalid_json' })
    return null
  }
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    sendJson(res, 400, { error: 'json_object_required' })
    return null
  }
  return payload
}

async function analyze(req, res, buildResponse) {
  const payload = await readJsonBody(req, res)
  if (!payload) return
  const content = extractContent(payload)
  if (!content) {
    sendJson(res, 400, { error: 'content_required' })
    return
  }
  sendJson(res, 200, buildResponse(payload, content, content))
}

const server = createServer(
  { headersTimeout: 5000, requestTimeout: 5000 },
  (req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
      sendJson(res, 200, { status: 'ok' })
      return
    }
    if (req.method === 'POST' && req.url === '/api/v1/bias/analyze') {
      void analyze(req, res, buildFlaskResponse).catch(() => {
        if (!res.destroyed && !res.headersSent) {
          sendJson(res, 400, { error: 'invalid_request' })
        }
      })
      return
    }
    if (req.method === 'POST' && req.url === '/api/bias-analysis/analyze') {
      void analyze(req, res, buildFastApiResponse).catch(() => {
        if (!res.destroyed && !res.headersSent) {
          sendJson(res, 400, { error: 'invalid_request' })
        }
      })
      return
    }
    sendJson(res, 404, { error: 'not_found' })
  },
)

server.on('error', (error) => {
  console.error(`Bias service double could not start: ${error.code}`)
  process.exitCode = 1
})
server.listen(port, host, () => {
  console.log(`Bias service double listening at http://${host}:${port}`)
})
