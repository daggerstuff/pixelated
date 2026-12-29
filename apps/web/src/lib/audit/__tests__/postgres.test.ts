// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  resolveInternalUserId: vi.fn(),
  loggerError: vi.fn(),
}))

vi.mock('@/lib/db', () => ({
  query: mocks.query,
  isDatabaseUnavailableError: (error: unknown) =>
    (error as { code?: string } | null)?.code === 'DB_UNAVAILABLE',
}))
vi.mock('@/lib/auth/internal-identity', () => ({
  resolveInternalUserId: mocks.resolveInternalUserId,
}))
vi.mock('../../logging/build-safe-logger', () => ({
  createBuildSafeLogger: () => ({
    error: mocks.loggerError,
    info: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
  }),
}))

import {
  resolveAuditActor,
  resolveAuditWorkspace,
  writeAuditEvent,
  writeAuditEventStrict,
} from '../postgres'

const USER_UUID = '6cf52d73-8188-487f-a1c6-4ebc014328c0'
const WORKSPACE_UUID = '00000000-0000-0000-0000-000000000001'
const SESSION_UUID = '7a62430b-a01a-4eaf-8eb8-517e70ffb20d'

beforeEach(() => {
  vi.clearAllMocks()
})

describe('writeAuditEvent', () => {
  it('inserts a row with workspace, action, user, severity, resource, and redacted metadata', async () => {
    mocks.query.mockResolvedValue({ rows: [], rowCount: 1 })

    await writeAuditEvent({
      action: 'TRAINING_SESSION_READ',
      userId: USER_UUID,
      workspaceId: WORKSPACE_UUID,
      severity: 'MEDIUM',
      resourceType: 'training_session',
      resourceId: SESSION_UUID,
      metadata: {
        sessionId: SESSION_UUID,
        scenarioId: 'synthetic-missed-goal',
        email: 'alice@example.test',
        transcript: 'client said...',
      },
    })

    expect(mocks.query).toHaveBeenCalledTimes(1)
    const [sql, params] = mocks.query.mock.calls[0] as [string, unknown[]]
    for (const column of [
      'workspace_id',
      'action',
      'user_id',
      'severity',
      'resource_type',
      'resource_id',
      'changes',
      'status',
      'ip_address',
      'user_agent',
    ]) {
      expect(sql).toContain(column)
    }
    expect(sql).toContain('INSERT INTO audit_logs')
    expect(params).toEqual([
      WORKSPACE_UUID,
      'TRAINING_SESSION_READ',
      USER_UUID,
      'MEDIUM',
      'training_session',
      SESSION_UUID,
      JSON.stringify({
        sessionId: SESSION_UUID,
        scenarioId: 'synthetic-missed-goal',
      }),
      'success',
      null,
      null,
    ])
    expect(String(params[6])).not.toMatch(/alice@example|transcript/i)
  })

  it('defaults severity to LOW and accepts a resource object', async () => {
    mocks.query.mockResolvedValue({ rows: [], rowCount: 1 })

    await writeAuditEvent({
      action: 'FACULTY_FEEDBACK_CREATED',
      userId: USER_UUID,
      workspaceId: WORKSPACE_UUID,
      resource: { type: 'training_session', id: SESSION_UUID },
      metadata: { sessionId: SESSION_UUID },
    })

    const [, params] = mocks.query.mock.calls[0] as [string, unknown[]]
    expect(params[3]).toBe('LOW')
    expect(params[4]).toBe('training_session')
    expect(params[5]).toBe(SESSION_UUID)
  })

  it('never throws when the database write fails', async () => {
    mocks.query.mockRejectedValue(new Error('connection terminated'))

    await expect(
      writeAuditEvent({
        action: 'AUTH_SUCCESS',
        userId: USER_UUID,
        workspaceId: WORKSPACE_UUID,
        metadata: { provider: 'auth0' },
      }),
    ).resolves.toBeUndefined()
    expect(mocks.loggerError).toHaveBeenCalledTimes(1)
  })
})

describe('writeAuditEventStrict', () => {
  it('throws when the database write fails', async () => {
    mocks.query.mockRejectedValue(
      Object.assign(new Error('Database connection could not be acquired'), {
        code: 'DB_UNAVAILABLE',
      }),
    )

    await expect(
      writeAuditEventStrict({
        action: 'TRAINING_MESSAGE_SENT',
        userId: USER_UUID,
        workspaceId: WORKSPACE_UUID,
        metadata: { sessionId: SESSION_UUID },
      }),
    ).rejects.toMatchObject({ code: 'DB_UNAVAILABLE' })
  })

  it('uses the supplied transaction client instead of the pool', async () => {
    const client = { query: vi.fn().mockResolvedValue({ rowCount: 1 }) }

    await writeAuditEventStrict(
      {
        action: 'TRAINING_FEEDBACK_GENERATED',
        userId: USER_UUID,
        workspaceId: WORKSPACE_UUID,
        metadata: { sessionId: SESSION_UUID },
      },
      client,
    )

    expect(client.query).toHaveBeenCalledTimes(1)
    expect(mocks.query).not.toHaveBeenCalled()
  })
})

describe('resolveAuditWorkspace', () => {
  it('resolves the workspace for an internal user UUID', async () => {
    mocks.query.mockResolvedValue({
      rows: [{ workspace_id: WORKSPACE_UUID }],
      rowCount: 1,
    })

    await expect(resolveAuditWorkspace(USER_UUID)).resolves.toBe(WORKSPACE_UUID)
    expect(mocks.query).toHaveBeenCalledWith(
      'SELECT workspace_id FROM users WHERE id = $1',
      [USER_UUID],
    )
  })

  it('returns null without querying when the user id is missing', async () => {
    await expect(resolveAuditWorkspace(null)).resolves.toBeNull()
    expect(mocks.query).not.toHaveBeenCalled()
  })

  it('swallows lookup failures by default and propagates when requested', async () => {
    mocks.query.mockRejectedValue(new Error('boom'))

    await expect(resolveAuditWorkspace(USER_UUID)).resolves.toBeNull()
    expect(mocks.loggerError).toHaveBeenCalledTimes(1)

    await expect(
      resolveAuditWorkspace(USER_UUID, { propagateDatabaseErrors: true }),
    ).rejects.toThrow('boom')
  })
})

describe('resolveAuditActor', () => {
  it('maps the session user to the internal UUID and workspace_id', async () => {
    mocks.resolveInternalUserId.mockResolvedValue(USER_UUID)
    mocks.query.mockResolvedValue({
      rows: [{ workspace_id: WORKSPACE_UUID }],
      rowCount: 1,
    })

    const actor = await resolveAuditActor({
      id: 'auth0|fixture-trainee',
      email: 'trainee@example.invalid',
      role: 'therapist',
    })

    expect(actor).toEqual({
      userId: USER_UUID,
      workspaceId: WORKSPACE_UUID,
    })
    expect(mocks.resolveInternalUserId).toHaveBeenCalledWith(
      {
        id: 'auth0|fixture-trainee',
        email: 'trainee@example.invalid',
        role: 'therapist',
      },
      { propagateDatabaseErrors: false },
    )
    expect(mocks.query).toHaveBeenCalledWith(
      'SELECT workspace_id FROM users WHERE id = $1',
      [USER_UUID],
    )
  })

  it('accepts a session wrapper with a user principal', async () => {
    mocks.resolveInternalUserId.mockResolvedValue(USER_UUID)
    mocks.query.mockResolvedValue({
      rows: [{ workspace_id: WORKSPACE_UUID }],
      rowCount: 1,
    })

    const actor = await resolveAuditActor({
      user: { id: 'auth0|fixture-faculty', role: 'admin' },
    })

    expect(actor).toEqual({
      userId: USER_UUID,
      workspaceId: WORKSPACE_UUID,
    })
    expect(mocks.resolveInternalUserId).toHaveBeenCalledWith(
      { id: 'auth0|fixture-faculty', role: 'admin' },
      { propagateDatabaseErrors: false },
    )
  })

  it('returns nulls without querying users when identity resolution fails', async () => {
    mocks.resolveInternalUserId.mockResolvedValue(null)

    await expect(resolveAuditActor({ id: 'auth0|unmapped' })).resolves.toEqual({
      userId: null,
      workspaceId: null,
    })
    expect(mocks.query).not.toHaveBeenCalled()
  })

  it('propagates database errors when requested', async () => {
    mocks.resolveInternalUserId.mockResolvedValue(USER_UUID)
    mocks.query.mockRejectedValue(
      Object.assign(new Error('Database connection could not be acquired'), {
        code: 'DB_UNAVAILABLE',
      }),
    )

    await expect(
      resolveAuditActor(
        { id: 'auth0|fixture-trainee' },
        { propagateDatabaseErrors: true },
      ),
    ).rejects.toMatchObject({ code: 'DB_UNAVAILABLE' })
  })

  it('passes propagateDatabaseErrors through to resolveInternalUserId', async () => {
    mocks.resolveInternalUserId.mockRejectedValue(
      Object.assign(new Error('Database connection could not be acquired'), {
        code: 'DB_UNAVAILABLE',
      }),
    )

    await expect(
      resolveAuditActor(
        { id: 'auth0|fixture-trainee' },
        { propagateDatabaseErrors: true },
      ),
    ).rejects.toMatchObject({ code: 'DB_UNAVAILABLE' })
    expect(mocks.resolveInternalUserId).toHaveBeenCalledWith(
      { id: 'auth0|fixture-trainee' },
      { propagateDatabaseErrors: true },
    )
  })

  it('swallows workspace lookup failures when propagation is not requested', async () => {
    mocks.resolveInternalUserId.mockResolvedValue(USER_UUID)
    mocks.query.mockRejectedValue(new Error('boom'))

    await expect(
      resolveAuditActor({ id: 'auth0|fixture-trainee' }),
    ).resolves.toEqual({ userId: USER_UUID, workspaceId: null })
    expect(mocks.loggerError).toHaveBeenCalledTimes(1)
  })
})
