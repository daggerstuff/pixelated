/* @vitest-environment node */
/**
 * POST /api/auth/signout route tests.
 *
 * Sign-out clears the auth cookies and records an AUTH_LOGOUT pilot audit row
 * keyed to the internal user UUID and workspace. Metadata never carries the
 * access/refresh tokens, cookies, or an email address.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const {
  extractTokenMock,
  createAuditLogMock,
  resolveAuditActorMock,
  writeAuditEventMock,
  verifyAuthTokenMock,
  signOutMock,
} = vi.hoisted(() => ({
  extractTokenMock: vi.fn(),
  createAuditLogMock: vi.fn(async (..._args: unknown[]) => undefined),
  resolveAuditActorMock: vi.fn(),
  writeAuditEventMock: vi.fn(async (..._args: unknown[]) => undefined),
  verifyAuthTokenMock: vi.fn(),
  signOutMock: vi.fn(async (..._args: unknown[]) => ({ success: true })),
}))

vi.mock('../../../../lib/audit', () => ({
  AuditEventType: { LOGOUT: 'LOGOUT' },
  createAuditLog: createAuditLogMock,
}))
vi.mock('../../../../lib/audit/postgres', () => ({
  resolveAuditActor: resolveAuditActorMock,
  writeAuditEvent: writeAuditEventMock,
}))
vi.mock('../../../../lib/auth/auth0-middleware', () => ({
  extractTokenFromRequest: extractTokenMock,
}))
vi.mock('../../../../lib/services/auth0.service', () => ({
  auth0UserService: {
    verifyAuthToken: verifyAuthTokenMock,
    signOut: signOutMock,
  },
}))

import { POST } from '../signout'

const INTERNAL_USER_ID = '6cf52d73-8188-487f-a1c6-4ebc014328c0'
const WORKSPACE_ID = '00000000-0000-0000-0000-000000000001'
const ACCESS_TOKEN = 'secret-access-token-value'
const REFRESH_TOKEN = 'secret-refresh-token-value'

const callSignout = () =>
  POST({
    request: new Request('https://pixelatedempathy.com/api/auth/signout', {
      method: 'POST',
      headers: {
        Cookie: `auth_token=${ACCESS_TOKEN}; refresh-token=${REFRESH_TOKEN}`,
      },
    }),
  })

beforeEach(() => {
  vi.clearAllMocks()
  extractTokenMock.mockReturnValue(ACCESS_TOKEN)
  verifyAuthTokenMock.mockResolvedValue({
    userId: 'auth0|fixture-user',
    email: 'fixture-user@example.invalid',
    role: 'therapist',
  })
  resolveAuditActorMock.mockResolvedValue({
    userId: INTERNAL_USER_ID,
    workspaceId: WORKSPACE_ID,
  })
  writeAuditEventMock.mockResolvedValue(undefined)
})

describe('POST /api/auth/signout', () => {
  it('writes AUTH_LOGOUT with internal user and workspace and no token/cookie/email metadata', async () => {
    const response = await callSignout()

    expect(response.status).toBe(200)
    expect(response.headers.get('Set-Cookie')).toContain('auth-token=;')
    expect(signOutMock).toHaveBeenCalledWith(REFRESH_TOKEN)

    expect(resolveAuditActorMock).toHaveBeenCalledWith({
      id: 'auth0|fixture-user',
    })
    expect(writeAuditEventMock).toHaveBeenCalledTimes(1)
    const event = writeAuditEventMock.mock.calls[0]?.[0] as {
      action: string
      userId: string
      workspaceId: string
      metadata: Record<string, unknown>
    }
    expect(event.action).toBe('AUTH_LOGOUT')
    expect(event.userId).toBe(INTERNAL_USER_ID)
    expect(event.workspaceId).toBe(WORKSPACE_ID)
    expect(event.metadata).toEqual({ provider: 'auth0' })
    const serialized = JSON.stringify(event.metadata)
    expect(serialized).not.toContain(ACCESS_TOKEN)
    expect(serialized).not.toContain(REFRESH_TOKEN)
    expect(serialized).not.toContain('fixture-user@example.invalid')
    expect(serialized).not.toMatch(/email|token|cookie|content|transcript/i)
  })

  it('clears cookies without auditing when the request carries no token', async () => {
    extractTokenMock.mockReturnValue(null)

    const response = await callSignout()

    expect(response.status).toBe(200)
    expect(writeAuditEventMock).not.toHaveBeenCalled()
  })

  it('still returns success when token verification fails', async () => {
    verifyAuthTokenMock.mockRejectedValue(new Error('Invalid token'))

    const response = await callSignout()

    expect(response.status).toBe(200)
    expect(writeAuditEventMock).not.toHaveBeenCalled()
  })
})
