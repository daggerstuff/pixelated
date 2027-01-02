/* @vitest-environment node */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { mockGetSession, mockCreateAuditLog, mockGetCurrentUser } = vi.hoisted(
  () => ({
    mockGetSession: vi.fn(),
    mockCreateAuditLog: vi.fn(async () => undefined),
    mockGetCurrentUser: vi.fn(),
  }),
)

vi.mock('@/lib/auth/session', () => ({
  getSession: mockGetSession,
}))

vi.mock('@/lib/auth', () => ({
  getCurrentUser: mockGetCurrentUser,
}))

vi.mock('@/lib/audit', () => ({
  createAuditLog: mockCreateAuditLog,
  AuditEventType: { AI_OPERATION: 'ai_operation', SECURITY: 'security' },
  AuditEventStatus: { SUCCESS: 'success', FAILURE: 'failure' },
}))

vi.mock('@/lib/ai/bias-detection')

import { resetValidationRunner } from '@/lib/ai/validation/ContinuousValidationRunner'
import { createAiValidationToken } from '@/lib/ai/validation/token'
import { computeWebhookSignature } from '@/lib/ai/validation/webhook-signature'

import { GET as getHistory } from '../history'
import { POST as postRun } from '../run'
import { GET as getStatus } from '../status'
import { POST as postWebhook } from '../webhook'

const TEST_SECRET = 'route-test-ai-validation-secret'

function bearerToken(): string {
  return createAiValidationToken(TEST_SECRET)
}

function webhookRequest(
  body: string,
  options: { signature?: string | null; event?: string } = {},
): Request {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'x-github-event': options.event ?? 'workflow_dispatch',
  }
  if (options.signature !== null) {
    headers['x-hub-signature-256'] =
      options.signature ?? computeWebhookSignature(TEST_SECRET, body)
  }
  return new Request('http://localhost/api/ai/validation/webhook', {
    method: 'POST',
    headers,
    body,
  })
}

describe('AI validation API routes', () => {
  beforeEach(() => {
    vi.stubEnv('AI_VALIDATION_SECRET', TEST_SECRET)
    mockGetSession.mockReset()
    mockGetSession.mockResolvedValue(null)
    mockGetCurrentUser.mockReset()
    mockGetCurrentUser.mockResolvedValue(null)
    mockCreateAuditLog.mockClear()
    resetValidationRunner()
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    resetValidationRunner()
  })

  describe('POST /api/ai/validation/webhook', () => {
    it('rejects a missing signature with 401', async () => {
      const body = JSON.stringify({ action: 'validate', environment: 'staging' })
      const response = await postWebhook({
        request: webhookRequest(body, { signature: null }),
      })
      expect(response.status).toBe(401)
    })

    it('rejects an invalid signature with 401', async () => {
      const body = JSON.stringify({ action: 'validate', environment: 'staging' })
      const response = await postWebhook({
        request: webhookRequest(body, { signature: 'sha256=deadbeef' }),
      })
      expect(response.status).toBe(401)
    })

    it('rejects invalid JSON with 400', async () => {
      const body = 'not-json'
      const response = await postWebhook({ request: webhookRequest(body) })
      expect(response.status).toBe(400)
    })

    it('runs validation and returns the run id for a signed payload', async () => {
      const body = JSON.stringify({ action: 'validate', environment: 'staging' })
      const response = await postWebhook({ request: webhookRequest(body) })
      expect(response.status).toBe(200)
      const data = (await response.json()) as {
        success: boolean
        runId: string
        runStatus: string
        run: { success: boolean; resultsCount: number }
      }
      expect(data.success).toBe(true)
      expect(data.runId).toMatch(/^val-/)
      expect(data.runStatus).toBe('passed')
      expect(data.run.success).toBe(true)
      expect(data.run.resultsCount).toBeGreaterThan(0)
    })

    it('returns 400 for a signed but invalid payload', async () => {
      const body = JSON.stringify({ action: 'unsupported' })
      const response = await postWebhook({ request: webhookRequest(body) })
      expect(response.status).toBe(400)
    })
  })

  describe('POST /api/ai/validation/run', () => {
    function runRequest(): Request {
      return new Request('http://localhost/api/ai/validation/run', {
        method: 'POST',
      })
    }

    it('rejects unauthenticated callers with 401', async () => {
      const response = await postRun({ request: runRequest() })

      expect(response.status).toBe(401)
      expect(mockCreateAuditLog).not.toHaveBeenCalled()
    })

    it('rejects authenticated non-admin callers with 403 and audits the attempt', async () => {
      mockGetCurrentUser.mockResolvedValue({
        id: 'user-1',
        role: 'user',
        workspaceId: 'workspace-1',
      })

      const response = await postRun({ request: runRequest() })
      const body = await response.json()

      expect(response.status).toBe(403)
      expect(body.error).toBe('Forbidden')
      expect(mockCreateAuditLog).toHaveBeenCalledWith(
        'security',
        'validation-pipeline-run-unauthorized',
        'user-1',
        'validation-api',
        { userId: 'user-1', role: 'user' },
        'failure',
      )
    })

    it('runs the real validation suite for an admin and returns the results', async () => {
      mockGetCurrentUser.mockResolvedValue({
        id: 'admin-1',
        role: 'admin',
      })

      const response = await postRun({ request: runRequest() })
      const body = await response.json()

      expect(response.status).toBe(200)
      expect(body.success).toBe(true)
      expect(body.status).toBe('passed')
      expect(body.runId).toEqual(expect.any(String))
      expect(body.resultsCount).toBe(7)
      expect(body.passedCount).toBe(7)
      expect(body.results).toHaveLength(7)
      expect(body.results.every((result: { passed: boolean }) => result.passed)).toBe(
        true,
      )
      expect(mockCreateAuditLog).toHaveBeenCalledWith(
        'ai_operation',
        'validation-pipeline-run',
        'admin-1',
        'validation-api',
        expect.objectContaining({
          userId: 'admin-1',
          runId: body.runId,
          status: 'passed',
          resultsCount: 7,
          passedCount: 7,
        }),
        'success',
      )
    })
  })

  describe('GET /api/ai/validation/status', () => {
    it('requires authentication', async () => {
      const response = await getStatus({
        request: new Request(
          'http://localhost/api/ai/validation/status',
        ),
      })
      expect(response.status).toBe(401)
    })

    it('reports the triggered run status', async () => {
      const body = JSON.stringify({ action: 'validate', environment: 'staging' })
      const webhookResponse = await postWebhook({
        request: webhookRequest(body),
      })
      const { runId } = (await webhookResponse.json()) as { runId: string }

      const response = await getStatus({
        request: new Request(
          `http://localhost/api/ai/validation/status?runId=${runId}`,
          { headers: { Authorization: `Bearer ${bearerToken()}` } },
        ),
      })
      expect(response.status).toBe(200)
      const data = (await response.json()) as {
        status: string
        runId: string
        isRunning: boolean
      }
      expect(data.status).toBe('passed')
      expect(data.runId).toBe(runId)
      expect(data.isRunning).toBe(false)
    })

    it('returns 404 for an unknown run id', async () => {
      const response = await getStatus({
        request: new Request(
          'http://localhost/api/ai/validation/status?runId=missing',
          { headers: { Authorization: `Bearer ${bearerToken()}` } },
        ),
      })
      expect(response.status).toBe(404)
    })

    it('accepts session authentication', async () => {
      mockGetSession.mockResolvedValue({
        user: { id: 'admin-1', role: 'admin' },
      })
      const response = await getStatus({
        request: new Request('http://localhost/api/ai/validation/status'),
      })
      expect(response.status).toBe(200)
      const data = (await response.json()) as { status: string }
      expect(data.status).toBe('idle')
    })
  })

  describe('GET /api/ai/validation/history', () => {
    it('requires authentication', async () => {
      const response = await getHistory({
        request: new Request(
          'http://localhost/api/ai/validation/history',
        ),
      })
      expect(response.status).toBe(401)
    })

    it('returns the recorded run history for a valid bearer token', async () => {
      const body = JSON.stringify({ action: 'validate', environment: 'staging' })
      const webhookResponse = await postWebhook({
        request: webhookRequest(body),
      })
      const { runId } = (await webhookResponse.json()) as { runId: string }

      const response = await getHistory({
        request: new Request(
          'http://localhost/api/ai/validation/history?limit=1',
          { headers: { Authorization: `Bearer ${bearerToken()}` } },
        ),
      })
      expect(response.status).toBe(200)
      const data = (await response.json()) as {
        success: boolean
        history: Array<{
          runId: string
          success: boolean
          passedCount: number
          resultsCount: number
        }>
      }
      expect(data.success).toBe(true)
      expect(data.history).toHaveLength(1)
      expect(data.history[0].runId).toBe(runId)
      expect(data.history[0].success).toBe(true)
      expect(data.history[0].passedCount).toBe(data.history[0].resultsCount)
    })

    it('rejects an invalid limit', async () => {
      const response = await getHistory({
        request: new Request(
          'http://localhost/api/ai/validation/history?limit=0',
          { headers: { Authorization: `Bearer ${bearerToken()}` } },
        ),
      })
      expect(response.status).toBe(400)
    })
  })
})
