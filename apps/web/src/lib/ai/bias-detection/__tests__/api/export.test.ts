import { describe, it, expect, vi, beforeEach } from 'vitest'

import { GET } from './export'
import { query } from '@/lib/db'
import { getSession } from '@/lib/auth/session'
import { resolveAuditActor } from '@/lib/audit/postgres'

vi.mock('@/lib/auth/session', () => ({
  getSession: vi.fn(),
}))

vi.mock('@/lib/audit/postgres', () => ({
  resolveAuditActor: vi.fn(),
}))

vi.mock('@/lib/db', () => ({
  query: vi.fn(),
  isDatabaseUnavailableError: (error: unknown) =>
    error instanceof Error && error.message === 'database unavailable',
}))

vi.mock('@/lib/logging/build-safe-logger', () => ({
  createBuildSafeLogger: () => ({
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
  }),
}))

function createMockRequest(params: Record<string, string> = {}) {
  const url = new URL('http://localhost:3000/api/bias-detection/export')
  Object.entries(params).forEach(([key, value]) => {
    url.searchParams.set(key, value)
  })
  return new Request(url.toString())
}

const mockRows = [
  {
    id: 'analysis-1',
    session_id: 'session-abc',
    overall_bias_score: 0.42,
    alert_level: 'high',
    created_at: '2026-12-28T10:00:00.000Z',
    scenario: 'therapy-session',
  },
  {
    id: 'analysis-2',
    session_id: 'session-def',
    overall_bias_score: 0.12,
    alert_level: 'low',
    created_at: '2026-12-27T10:00:00.000Z',
    scenario: 'intake',
  },
]

describe('Bias Detection Export API Endpoint', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(getSession).mockResolvedValue({
      user: { id: 'user-1', role: 'therapist' },
    } as never)
    vi.mocked(resolveAuditActor).mockResolvedValue({
      userId: 'user-1',
      workspaceId: 'workspace-1',
    })
    vi.mocked(query).mockResolvedValue({ rows: mockRows } as never)
  })

  it('returns 401 without a session and does not query the database', async () => {
    vi.mocked(getSession).mockResolvedValue(null)
    const response = await GET({ request: createMockRequest() } as never)

    expect(response.status).toBe(401)
    expect(query).not.toHaveBeenCalled()
  })

  it('exports real bias_analyses rows as JSON with no fabricated demographics', async () => {
    const response = await GET({ request: createMockRequest() } as never)

    expect(response.status).toBe(200)
    const responseData = await response.json()
    expect(responseData.success).toBe(true)
    expect(responseData.data.exportMetadata.format).toBe('json')
    expect(responseData.data.exportMetadata.recordCount).toBe(2)
    expect(responseData.processingTime).toBeGreaterThan(0)
    expect(responseData.data.sessions).toEqual([
      {
        sessionId: 'session-abc',
        timestamp: '2026-12-28T10:00:00.000Z',
        biasScore: 0.42,
        alertLevel: 'high',
        scenario: 'therapy-session',
      },
      {
        sessionId: 'session-def',
        timestamp: '2026-12-27T10:00:00.000Z',
        biasScore: 0.12,
        alertLevel: 'low',
        scenario: 'intake',
      },
    ])
    expect(responseData.data.alerts).toHaveLength(1)
    expect(responseData.data.alerts[0].sessionId).toBe('session-abc')
    expect(responseData.data.summary.totalSessions).toBe(2)
    expect(responseData.data.summary.totalAlerts).toBe(1)
    expect(JSON.stringify(responseData)).not.toMatch(
      /participantDemographics|ethnicity|gender|hispanic/i,
    )

    const [sql, params] = vi.mocked(query).mock.calls[0] as [
      string,
      unknown[],
    ]
    expect(sql).toContain('FROM bias_analyses ba')
    expect(sql).toContain('u.workspace_id = $1')
    expect(params[0]).toBe('workspace-1')
    expect(typeof params[1]).toBe('string')
  })

  it('exports CSV with no fabricated demographic columns', async () => {
    const response = await GET({
      request: createMockRequest({ format: 'csv' }),
    } as never)

    expect(response.status).toBe(200)
    expect(response.headers.get('Content-Type')).toBe('text/csv')
    expect(response.headers.get('Content-Disposition')).toContain('attachment')

    const csvData = await response.text()
    expect(csvData.split('\n')[0]).toBe(
      'sessionId,timestamp,biasScore,alertLevel,scenario',
    )
    expect(csvData).toContain('session-abc')
    expect(csvData).not.toMatch(/participantDemographics|ethnicity|gender/i)
  })

  it('handles custom time range and includeDetails parameters', async () => {
    const response = await GET({
      request: createMockRequest({
        format: 'json',
        timeRange: '7d',
        includeDetails: 'true',
      }),
    } as never)

    expect(response.status).toBe(200)
    const responseData = await response.json()
    expect(responseData.success).toBe(true)
    expect(responseData.data.exportMetadata.timeRange).toBe('7d')
    expect(responseData.data.exportMetadata.includeDetails).toBe(true)
  })

  it('returns an honest empty export when no rows exist', async () => {
    vi.mocked(query).mockResolvedValue({ rows: [] } as never)
    const response = await GET({ request: createMockRequest() } as never)

    expect(response.status).toBe(200)
    const responseData = await response.json()
    expect(responseData.data.exportMetadata.recordCount).toBe(0)
    expect(responseData.data.sessions).toEqual([])
    expect(responseData.data.alerts).toEqual([])
    expect(responseData.data.summary.totalSessions).toBe(0)
    expect(responseData.data.summary.totalAlerts).toBe(0)
  })

  it('returns 503 with Retry-After when the database is unavailable', async () => {
    vi.mocked(query).mockRejectedValue(new Error('database unavailable'))
    const response = await GET({ request: createMockRequest() } as never)

    expect(response.status).toBe(503)
    expect(response.headers.get('Retry-After')).toBe('1')
  })

  it('returns 500 for unexpected query errors', async () => {
    vi.mocked(query).mockRejectedValue(new Error('unexpected failure'))
    const response = await GET({ request: createMockRequest() } as never)

    expect(response.status).toBe(500)
    const responseData = await response.json()
    expect(responseData.success).toBe(false)
  })

  it('handles invalid format parameter gracefully', async () => {
    const response = await GET({
      request: createMockRequest({ format: 'invalid' }),
    } as never)

    expect(response.status).toBe(200)
    const responseData = await response.json()
    expect(responseData.success).toBe(true)
    expect(responseData.data.exportMetadata.format).toBe('invalid')
  })
})
