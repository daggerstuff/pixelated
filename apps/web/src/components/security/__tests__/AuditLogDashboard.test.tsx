/* @vitest-environment jsdom */
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { AuditLogDashboard } from '../AuditLogDashboard'

import '@testing-library/jest-dom'

const originalFetch: typeof fetch = global.fetch

const adminUserId = '00000000-0000-4000-8000-0000000000a3'

interface AuditLogApiPayload {
  logs: Array<{
    id: string
    timestamp: string
    createdAt: string
    eventType: string
    action: string
    userId: string | null
    resourceType: string | null
    resourceId: string | null
    resource: { type: string | null; id: string | null }
    status: string | null
    severity: string | null
    metadata: Record<string, unknown>
  }>
  pagination: {
    limit: number
    offset: number
    total: number
    hasMore: boolean
  }
}

const realLogs: AuditLogApiPayload['logs'] = [
  {
    id: '11111111-1111-4111-8111-111111111111',
    timestamp: '2026-12-29T07:40:16.000Z',
    createdAt: '2026-12-29T07:40:16.000Z',
    eventType: 'TRAINING_SESSION_READ',
    action: 'TRAINING_SESSION_READ',
    userId: adminUserId,
    resourceType: 'sessions',
    resourceId: '00000000-0000-4000-8000-000000000001',
    resource: {
      type: 'sessions',
      id: '00000000-0000-4000-8000-000000000001',
    },
    status: 'success',
    severity: 'LOW',
    metadata: { synthetic: true },
  },
  {
    id: '22222222-2222-4222-8222-222222222222',
    timestamp: '2026-12-29T07:41:00.000Z',
    createdAt: '2026-12-29T07:41:00.000Z',
    eventType: 'AUTH_SUCCESS',
    action: 'AUTH_SUCCESS',
    userId: adminUserId,
    resourceType: 'auth',
    resourceId: null,
    resource: { type: 'auth', id: null },
    status: 'success',
    severity: 'MEDIUM',
    metadata: { provider: 'auth0' },
  },
]

function mockFetchJson(
  payload: AuditLogApiPayload | { error: string },
  status = 200,
): void {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation(
      async () =>
        new Response(JSON.stringify(payload), {
          status,
          headers: { 'Content-Type': 'application/json' },
        }),
    ),
  )
}

function readRequestUrl(callIndex: number): URL {
  const input = vi.mocked(global.fetch).mock.calls[callIndex]?.[0]
  const raw =
    input instanceof URL
      ? input.toString()
      : typeof input === 'string'
        ? input
        : input instanceof Request
          ? input.url
          : ''
  return new URL(raw, 'http://localhost')
}

describe('AuditLogDashboard', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.unstubAllGlobals()
    mockFetchJson({
      logs: realLogs,
      pagination: {
        limit: 25,
        offset: 0,
        total: realLogs.length,
        hasMore: false,
      },
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    global.fetch = originalFetch
  })

  it('renders real audit rows from /api/audit/logs and not fabricated entries', async () => {
    const { container } = render(<AuditLogDashboard />)

    await waitFor(() => {
      expect(screen.getByText('TRAINING_SESSION_READ')).toBeInTheDocument()
    })

    expect(screen.getByText('AUTH_SUCCESS')).toBeInTheDocument()
    expect(screen.getAllByText(adminUserId).length).toBeGreaterThan(0)
    expect(screen.getByText('sessions')).toBeInTheDocument()
    expect(
      screen.getByText('00000000-0000-4000-8000-000000000001'),
    ).toBeInTheDocument()

    const firstUrl = readRequestUrl(0)
    expect(firstUrl.pathname).toBe('/api/audit/logs')
    const requestUrls = vi
      .mocked(global.fetch)
      .mock.calls.map((_, index) => readRequestUrl(index))
    expect(
      requestUrls.some((url) => url.pathname === '/api/admin/audit-logs'),
    ).toBe(false)

    expect(container.textContent).not.toContain('user1')
    expect(container.textContent).not.toContain('192.168.1.1')
  })

  it('sends filters and pagination parameters to /api/audit/logs', async () => {
    mockFetchJson({
      logs: realLogs,
      pagination: { limit: 25, offset: 0, total: 60, hasMore: true },
    })
    render(<AuditLogDashboard />)

    await waitFor(() => {
      expect(screen.getByText('TRAINING_SESSION_READ')).toBeInTheDocument()
    })

    fireEvent.change(screen.getByLabelText(/event type/i), {
      target: { value: 'TRAINING_SESSION_READ' },
    })
    fireEvent.change(screen.getByLabelText(/user id/i), {
      target: { value: adminUserId },
    })
    fireEvent.change(screen.getByLabelText(/session id/i), {
      target: { value: '00000000-0000-4000-8000-000000000001' },
    })
    fireEvent.change(screen.getByLabelText(/resource type/i), {
      target: { value: 'sessions' },
    })
    fireEvent.change(screen.getByLabelText(/^status$/i), {
      target: { value: 'success' },
    })
    fireEvent.change(screen.getByLabelText(/severity/i), {
      target: { value: 'HIGH' },
    })
    fireEvent.click(screen.getByRole('button', { name: /apply filters/i }))

    await waitFor(() => {
      const calls = vi.mocked(global.fetch).mock.calls
      expect(calls.length).toBeGreaterThan(1)
    })

    const filterCalls = vi.mocked(global.fetch).mock.calls
    const filteredUrl = readRequestUrl(filterCalls.length - 1)
    expect(filteredUrl.pathname).toBe('/api/audit/logs')
    expect(filteredUrl.searchParams.get('eventType')).toBe(
      'TRAINING_SESSION_READ',
    )
    expect(filteredUrl.searchParams.get('userId')).toBe(adminUserId)
    expect(filteredUrl.searchParams.get('sessionId')).toBe(
      '00000000-0000-4000-8000-000000000001',
    )
    expect(filteredUrl.searchParams.get('resourceType')).toBe('sessions')
    expect(filteredUrl.searchParams.get('status')).toBe('success')
    expect(filteredUrl.searchParams.get('severity')).toBe('HIGH')
    expect(filteredUrl.searchParams.get('offset')).toBe('0')

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /next page/i })).toBeEnabled()
    })
    fireEvent.click(screen.getByRole('button', { name: /next page/i }))

    await waitFor(() => {
      const calls = vi.mocked(global.fetch).mock.calls
      const nextUrl = readRequestUrl(calls.length - 1)
      expect(nextUrl.searchParams.get('offset')).toBe('25')
    })

    fireEvent.change(screen.getByLabelText(/rows per page/i), {
      target: { value: '10' },
    })

    await waitFor(() => {
      const calls = vi.mocked(global.fetch).mock.calls
      const resizedUrl = readRequestUrl(calls.length - 1)
      expect(resizedUrl.searchParams.get('limit')).toBe('10')
      expect(resizedUrl.searchParams.get('offset')).toBe('0')
    })
  })

  it('shows an honest empty state when no audit logs match', async () => {
    mockFetchJson({
      logs: [],
      pagination: { limit: 25, offset: 0, total: 0, hasMore: false },
    })
    render(<AuditLogDashboard />)

    await waitFor(() => {
      expect(screen.getByText(/no audit logs found/i)).toBeInTheDocument()
    })
    expect(screen.queryByText('user1')).not.toBeInTheDocument()
    expect(screen.queryByText('192.168.1.1')).not.toBeInTheDocument()
  })

  it('shows the API error instead of stale rows when the request fails', async () => {
    mockFetchJson({ error: 'Forbidden' }, 403)
    render(<AuditLogDashboard />)

    await waitFor(() => {
      expect(screen.getByText(/forbidden/i)).toBeInTheDocument()
    })
    expect(screen.queryByText('TRAINING_SESSION_READ')).not.toBeInTheDocument()

    mockFetchJson({
      logs: realLogs,
      pagination: {
        limit: 25,
        offset: 0,
        total: realLogs.length,
        hasMore: false,
      },
    })
    fireEvent.click(screen.getByRole('button', { name: /retry/i }))

    await waitFor(() => {
      expect(screen.getByText('TRAINING_SESSION_READ')).toBeInTheDocument()
    })
    expect(screen.queryByText(/forbidden/i)).not.toBeInTheDocument()
  })
})
