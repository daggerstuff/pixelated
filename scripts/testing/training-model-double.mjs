#!/usr/bin/env node
// Loopback-only Chat Completions fixture for synthetic journey validation.
import { createServer } from 'node:http'

const host = '127.0.0.1'
const maxBodyBytes = 512 * 1024
const args = process.argv.slice(2)
const portArg =
  args.length === 0
    ? (process.env.TRAINING_MODEL_DOUBLE_PORT ?? '18736')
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
    'Usage: node scripts/testing/training-model-double.mjs [--port 18736]',
  )
  process.exit(1)
}

const sendJson = (response, status, body) => {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  response.end(JSON.stringify(body))
}

const sendError = (response, status, message) => {
  sendJson(response, status, {
    error: { message, type: 'invalid_request_error' },
  })
}

const fixtureOutput = (payload) => {
  // The same real provider request can be sent to the fixture by changing its
  // base URL. The final user message carries the structured training input.
  const user = Array.isArray(payload?.messages)
    ? payload.messages.findLast((message) => message?.role === 'user')
    : undefined
  if (typeof user?.content !== 'string') return null

  const input = JSON.parse(user.content)
  if (!Array.isArray(input?.turns)) return null
  const trainee = input.turns.findLast(
    (turn) =>
      (turn?.authorRole ?? turn?.role) === 'trainee' &&
      typeof turn?.id === 'string' &&
      turn.id.length > 0,
  )
  if (!trainee) return null

  if (input.rubric === undefined) {
    return {
      content: 'I could use a moment to think about what feels hardest.',
    }
  }

  const dimensions = input.rubric?.dimensions
  if (
    !Array.isArray(dimensions) ||
    dimensions.length === 0 ||
    !dimensions.every(
      (dimension) =>
        typeof dimension?.id === 'string' &&
        dimension.id.length > 0 &&
        Number.isFinite(dimension.maxScore) &&
        dimension.maxScore > 0,
    )
  ) {
    return null
  }

  return {
    dimensions: dimensions.map(({ id, maxScore }) => ({
      id,
      score: Math.min(1, maxScore),
      matchedIndicators: [],
      citedTurnIds: [trainee.id],
    })),
    comments: 'Fixture feedback cites a persisted trainee turn.',
  }
}

const server = createServer(
  { headersTimeout: 5000, requestTimeout: 5000 },
  async (request, response) => {
    if (request.method === 'GET' && request.url === '/health') {
      sendJson(response, 200, { ok: true })
      return
    }
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
      sendError(response, 404, 'Unknown fixture endpoint')
      return
    }

    try {
      const chunks = []
      let size = 0
      for await (const chunk of request.iterator({ destroyOnReturn: false })) {
        size += chunk.length
        if (size > maxBodyBytes) {
          response.setHeader('Connection', 'close')
          sendError(response, 413, 'Fixture request is too large')
          return
        }
        chunks.push(chunk)
      }

      const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      if (
        typeof payload?.model !== 'string' ||
        payload.model.trim().length === 0 ||
        payload.stream === true
      ) {
        sendError(response, 400, 'Expected a non-streaming model request')
        return
      }

      const output = fixtureOutput(payload)
      if (!output) {
        sendError(response, 400, 'Invalid training fixture input')
        return
      }

      sendJson(response, 200, {
        id: 'chatcmpl-training-fixture',
        object: 'chat.completion',
        model: payload.model,
        choices: [
          {
            index: 0,
            finish_reason: 'stop',
            message: { role: 'assistant', content: JSON.stringify(output) },
          },
        ],
      })
    } catch {
      if (!response.destroyed) sendError(response, 400, 'Invalid fixture JSON')
    }
  },
)

server.on('error', (error) => {
  console.error(`Training model double could not start: ${error.code}`)
  process.exitCode = 1
})
server.listen(port, host, () => {
  console.log(
    `Training model double listening at http://${host}:${port}`,
  )
})
