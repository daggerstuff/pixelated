#!/usr/bin/env node
/** Loopback speech-to-text double for disposable validation. */
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'

const host = '127.0.0.1'
const maxBodyBytes = 8 * 1024 * 1024
const args = process.argv.slice(2)
const portArg = args.length === 0 ? '18737' : (args[1] ?? '')
const port = Number(portArg)
if (
  (args.length !== 0 && (args.length !== 2 || args[0] !== '--port')) ||
  !/^\d+$/.test(portArg) ||
  !Number.isInteger(port) ||
  port < 1 ||
  port > 65535
) {
  console.error('Usage: node scripts/testing/stt-double.mjs [--port 18737]')
  process.exit(1)
}

function sendJson(res, status, body) {
  res
    .writeHead(status, {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    })
    .end(JSON.stringify(body))
}

async function transcribe(req, res) {
  const contentType = req.headers['content-type'] ?? ''
  if (!/^multipart\/form-data\s*;/i.test(contentType)) {
    sendJson(res, 415, { error: 'multipart_required' })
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

  const form = await new Response(Buffer.concat(chunks), {
    headers: { 'Content-Type': contentType },
  }).formData()
  const file = form.get('file')
  const model = form.get('model')
  if (
    !(file instanceof Blob) ||
    !file.size ||
    typeof model !== 'string' ||
    !model.trim()
  ) {
    sendJson(res, 400, { error: 'file_and_model_required' })
    return
  }

  const digest = createHash('sha256')
    .update(Buffer.from(await file.arrayBuffer()))
    .digest('hex')
  sendJson(res, 200, {
    text: `Synthetic validation transcript ${digest}`,
    language: 'en',
    confidence: 0.9,
  })
}

const server = createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/health') {
    sendJson(res, 200, { status: 'ok' })
    return
  }
  if (req.method === 'POST' && req.url === '/v1/transcribe') {
    void transcribe(req, res).catch(() => {
      if (!res.destroyed && !res.headersSent) {
        sendJson(res, 400, { error: 'invalid_multipart' })
      }
    })
    return
  }
  sendJson(res, 404, { error: 'not_found' })
})

server.on('error', (error) => {
  console.error(`STT validation double could not start: ${error.code}`)
  process.exitCode = 1
})
server.listen(port, host, () => {
  console.log(`STT validation double listening at http://${host}:${port}`)
})
