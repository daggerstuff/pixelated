#!/usr/bin/env node
/** Loopback text-emotion double for disposable multimodal validation. */
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'

const host = '127.0.0.1'
const maxBodyBytes = 256 * 1024
const maxTranscriptChars = 200_000
const args = process.argv.slice(2)
const portArg =
  args.length === 0
    ? (process.env.TEXT_EMOTION_DOUBLE_PORT ?? '18738')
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
    'Usage: node scripts/testing/text-emotion-double.mjs [--port 18738]',
  )
  process.exit(1)
}

const EMOTION_LABELS = ['sadness', 'anxiety', 'neutral']

function sendJson(res, status, body) {
  res
    .writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    })
    .end(JSON.stringify(body))
}

function buildEmotions(text) {
  const digest = createHash('sha256').update(text, 'utf8').digest()
  return EMOTION_LABELS.map((label, index) => ({
    label,
    score: Number((digest[index] / 255).toFixed(2)),
  }))
}

async function analyze(req, res) {
  const contentType = req.headers['content-type'] ?? ''
  if (!/^application\/json(?:\s*;|$)/i.test(contentType)) {
    sendJson(res, 415, { error: 'json_required' })
    return
  }

  let size = 0
  const chunks = []
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > maxBodyBytes) {
      res.setHeader('Connection', 'close')
      sendJson(res, 413, { error: 'body_too_large' })
      req.resume()
      return
    }
    chunks.push(chunk)
  }

  let payload
  try {
    payload = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    sendJson(res, 400, { error: 'invalid_json' })
    return
  }

  const raw =
    typeof payload?.text === 'string'
      ? payload.text
      : typeof payload?.transcript === 'string'
        ? payload.transcript
        : ''
  const transcript = raw.trim()
  if (!transcript || transcript.length > maxTranscriptChars) {
    sendJson(res, 400, { error: 'transcript_required' })
    return
  }

  sendJson(res, 200, { emotions: buildEmotions(transcript) })
}

const server = createServer(
  { headersTimeout: 5000, requestTimeout: 5000 },
  (req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
      sendJson(res, 200, { status: 'ok' })
      return
    }
    if (req.method === 'POST' && req.url === '/emotions') {
      void analyze(req, res).catch(() => {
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
  console.error(`Text emotion double could not start: ${error.code}`)
  process.exitCode = 1
})
server.listen(port, host, () => {
  console.log(`Text emotion double listening at http://${host}:${port}`)
})
