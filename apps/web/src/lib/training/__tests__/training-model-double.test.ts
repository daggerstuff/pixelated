/* @vitest-environment node */
import { spawn, spawnSync } from 'node:child_process'
import { createServer } from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../../../..',
)
const scriptPath = path.join(
  repoRoot,
  'scripts/testing/training-model-double.mjs',
)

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
        `Training model double exited early with code ${child.exitCode}`,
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
  throw new Error('Training model double did not become healthy in time')
}

const chatRequest = (payload: unknown): RequestInit => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(payload),
})

const completionContent = async (response: Response): Promise<unknown> => {
  const body = (await response.json()) as {
    choices: Array<{ message: { content: string } }>
  }
  const content = body.choices[0]?.message.content
  if (typeof content !== 'string') throw new Error('missing completion content')
  return JSON.parse(content)
}

const replyPayload = {
  model: 'training-double',
  messages: [
    {
      role: 'user',
      content: JSON.stringify({
        kind: 'client_reply',
        turns: [
          {
            id: '00000000-0000-4000-8000-000000000001',
            authorRole: 'trainee',
            content: 'I feel overwhelmed.',
          },
        ],
      }),
    },
  ],
}

const rubricPayload = {
  model: 'training-double',
  messages: [
    {
      role: 'user',
      content: JSON.stringify({
        kind: 'rubric',
        turns: [
          {
            id: 'trainee-1',
            authorRole: 'trainee',
            content: 'What feels hard?',
          },
          {
            id: 'client-1',
            authorRole: 'client',
            content: 'Talking about it.',
          },
          { id: 'trainee-2', role: 'trainee', content: 'That sounds heavy.' },
        ],
        rubric: {
          dimensions: [
            { id: 'd1', maxScore: 4 },
            { id: 'd2', maxScore: 0.5 },
          ],
        },
      }),
    },
  ],
}

describe('scripts/testing/training-model-double.mjs', () => {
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

  it('serves /health', async () => {
    const response = await fetch(`${baseUrl}/health`)
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ ok: true })
  })

  it('returns a deterministic client reply', async () => {
    const first = await fetch(
      `${baseUrl}/v1/chat/completions`,
      chatRequest(replyPayload),
    )
    expect(first.status).toBe(200)
    const firstBody = (await completionContent(first)) as { content: string }
    expect(typeof firstBody.content).toBe('string')
    expect(firstBody.content.trim().length).toBeGreaterThan(0)

    const second = await fetch(
      `${baseUrl}/v1/chat/completions`,
      chatRequest(replyPayload),
    )
    const secondBody = (await completionContent(second)) as { content: string }
    expect(secondBody).toEqual(firstBody)
  })

  it('returns rubric dimensions citing the last trainee turn, never a client turn', async () => {
    const response = await fetch(
      `${baseUrl}/v1/chat/completions`,
      chatRequest(rubricPayload),
    )
    expect(response.status).toBe(200)
    const body = (await completionContent(response)) as {
      dimensions: Array<{
        id: string
        score: number
        matchedIndicators: string[]
        citedTurnIds: string[]
      }>
      comments: string
    }

    expect(body.dimensions).toEqual([
      {
        id: 'd1',
        score: 1,
        matchedIndicators: [],
        citedTurnIds: ['trainee-2'],
      },
      {
        id: 'd2',
        score: 0.5,
        matchedIndicators: [],
        citedTurnIds: ['trainee-2'],
      },
    ])
    expect(typeof body.comments).toBe('string')
    expect(body.comments.length).toBeGreaterThan(0)
  })

  it('rejects malformed, streaming, and unknown requests', async () => {
    const noTurns = await fetch(
      `${baseUrl}/v1/chat/completions`,
      chatRequest({
        model: 'training-double',
        messages: [{ role: 'user', content: JSON.stringify({ turns: [] }) }],
      }),
    )
    expect(noTurns.status).toBe(400)

    const noTrainee = await fetch(
      `${baseUrl}/v1/chat/completions`,
      chatRequest({
        model: 'training-double',
        messages: [
          {
            role: 'user',
            content: JSON.stringify({
              turns: [{ id: 'client-1', authorRole: 'client', content: 'hi' }],
            }),
          },
        ],
      }),
    )
    expect(noTrainee.status).toBe(400)

    const invalidJson = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: 'not-json',
    })
    expect(invalidJson.status).toBe(400)

    const streaming = await fetch(
      `${baseUrl}/v1/chat/completions`,
      chatRequest({ ...replyPayload, stream: true }),
    )
    expect(streaming.status).toBe(400)

    const missingModel = await fetch(
      `${baseUrl}/v1/chat/completions`,
      chatRequest({ messages: replyPayload.messages }),
    )
    expect(missingModel.status).toBe(400)

    const unknown = await fetch(`${baseUrl}/v1/unknown`)
    expect(unknown.status).toBe(404)
  })

  it('rejects bodies over the 512 KiB cap with 413', async () => {
    const response = await fetch(
      `${baseUrl}/v1/chat/completions`,
      chatRequest({
        model: 'training-double',
        padding: 'x'.repeat(512 * 1024 + 1),
      }),
    )
    expect(response.status).toBe(413)
  })

  it('exits non-zero on invalid --port arguments or port env', () => {
    for (const args of [
      ['--port', '0'],
      ['--port', 'abc'],
      ['--bad', '18736'],
      ['--port', '18736', 'extra'],
    ]) {
      const result = spawnSync(process.execPath, [scriptPath, ...args], {
        cwd: repoRoot,
        encoding: 'utf8',
      })
      expect(result.status).toBe(1)
      expect(result.stderr).toContain(
        'Usage: node scripts/testing/training-model-double.mjs',
      )
    }

    const badEnv = spawnSync(process.execPath, [scriptPath], {
      cwd: repoRoot,
      encoding: 'utf8',
      env: { ...process.env, TRAINING_MODEL_DOUBLE_PORT: '0' },
    })
    expect(badEnv.status).toBe(1)
    expect(badEnv.stderr).toContain(
      'Usage: node scripts/testing/training-model-double.mjs',
    )
  })
})
