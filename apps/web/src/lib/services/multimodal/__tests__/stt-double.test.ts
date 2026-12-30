/* @vitest-environment node */
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createServer } from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../../../../..',
)
const scriptPath = path.join(repoRoot, 'scripts/testing/stt-double.mjs')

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
      throw new Error(`STT double exited early with code ${child.exitCode}`)
    }
    try {
      const response = await fetch(`${baseUrl}/health`)
      if (response.ok) return
    } catch {
      // server not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error('STT double did not become healthy in time')
}

describe('scripts/testing/stt-double.mjs', () => {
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
    await expect(response.json()).resolves.toEqual({ status: 'ok' })
  })

  it('returns a deterministic transcript containing the audio sha256', async () => {
    const firstBytes = Buffer.from('first synthetic audio clip')
    const secondBytes = Buffer.from('second synthetic audio clip')
    const firstDigest = createHash('sha256').update(firstBytes).digest('hex')
    const secondDigest = createHash('sha256').update(secondBytes).digest('hex')

    const call = async (bytes: Buffer) => {
      const form = new FormData()
      form.append(
        'file',
        new Blob([new Uint8Array(bytes)], { type: 'audio/webm' }),
        'clip.webm',
      )
      form.append('model', 'whisper-1')
      return await fetch(`${baseUrl}/v1/transcribe`, {
        method: 'POST',
        body: form,
      })
    }

    const first = await call(firstBytes)
    expect(first.status).toBe(200)
    const firstBody = (await first.json()) as {
      text: string
      language: string
      confidence: number
    }
    expect(firstBody).toEqual({
      text: `Synthetic validation transcript ${firstDigest}`,
      language: 'en',
      confidence: 0.9,
    })

    const second = await call(secondBytes)
    expect(second.status).toBe(200)
    const secondBody = (await second.json()) as { text: string }
    expect(secondBody.text).toBe(
      `Synthetic validation transcript ${secondDigest}`,
    )
    expect(secondBody.text).not.toBe(firstBody.text)
  })

  it('rejects missing file or model with 400', async () => {
    const missingModel = new FormData()
    missingModel.append(
      'file',
      new Blob([new Uint8Array([1, 2, 3])]),
      'clip.webm',
    )
    const noModel = await fetch(`${baseUrl}/v1/transcribe`, {
      method: 'POST',
      body: missingModel,
    })
    expect(noModel.status).toBe(400)

    const missingFile = new FormData()
    missingFile.append('model', 'whisper-1')
    const noFile = await fetch(`${baseUrl}/v1/transcribe`, {
      method: 'POST',
      body: missingFile,
    })
    expect(noFile.status).toBe(400)
  })

  it('rejects non-multipart requests with 415 and unknown paths with 404', async () => {
    const nonMultipart = await fetch(`${baseUrl}/v1/transcribe`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ file: 'nope' }),
    })
    expect(nonMultipart.status).toBe(415)

    const unknown = await fetch(`${baseUrl}/unknown`)
    expect(unknown.status).toBe(404)
  })

  it('rejects bodies over the 8 MiB cap with 413', async () => {
    const response = await fetch(`${baseUrl}/v1/transcribe`, {
      method: 'POST',
      headers: { 'content-type': 'multipart/form-data; boundary=oversize' },
      body: Buffer.alloc(8 * 1024 * 1024 + 1, 0x61),
    })
    expect(response.status).toBe(413)
    await expect(response.json()).resolves.toEqual({ error: 'body_too_large' })
  })

  it('exits non-zero on invalid --port arguments', () => {
    for (const args of [
      ['--port', '0'],
      ['--port', 'abc'],
      ['--bad', '18737'],
    ]) {
      const result = spawnSync(process.execPath, [scriptPath, ...args], {
        cwd: repoRoot,
        encoding: 'utf8',
      })
      expect(result.status).toBe(1)
      expect(result.stderr).toContain(
        'Usage: node scripts/testing/stt-double.mjs',
      )
    }
  })
})
