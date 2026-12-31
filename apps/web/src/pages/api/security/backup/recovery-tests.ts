import type { APIRoute } from 'astro'
import { z } from 'zod'

import { writeAuditEvent } from '@/lib/audit/postgres'
import {
  AUDIT_RETRY_AFTER_SECONDS,
  auditJsonResponse,
  hasAdminRole,
} from '@/lib/audit/route-support'
import { getSession } from '@/lib/auth/session'
import { isDatabaseUnavailableError } from '@/lib/db'
import {
  isBackupConfigured,
  resolveBackupActor,
} from '@/lib/security/backup/backup-runs'
import {
  enqueueRecoveryTestRun,
  getBackupRunForRecovery,
  isAuth0RecoveryConfigured,
  isRecoveryTestEnvironmentAvailable,
  isRestorableBackupRun,
  listRecoveryTestRuns,
  type RecoveryTestKind,
} from '@/lib/security/backup/recovery-runs'

export const prerender = false

const recoveryTestRequestSchema = z
  .object({
    kind: z.enum(['database', 'auth0_config']).optional().default('database'),
    backupRunId: z.string().uuid().optional(),
  })
  .refine(
    (value) =>
      !(value.kind === 'auth0_config' && value.backupRunId !== undefined),
    { message: 'auth0_config recovery tests do not accept backupRunId' },
  )

type ParsedRecoveryTestRequest =
  | { ok: true; kind: RecoveryTestKind; backupRunId: string | null }
  | { ok: false }

async function parseRecoveryTestRequest(
  request: Request,
): Promise<ParsedRecoveryTestRequest> {
  let rawBody: string
  try {
    rawBody = await request.text()
  } catch {
    return { ok: false }
  }

  let payload: unknown = {}
  if (rawBody.trim().length > 0) {
    try {
      payload = JSON.parse(rawBody)
    } catch {
      return { ok: false }
    }
  }

  const parsed = recoveryTestRequestSchema.safeParse(payload)
  if (!parsed.success) return { ok: false }
  return {
    ok: true,
    kind: parsed.data.kind,
    backupRunId: parsed.data.backupRunId ?? null,
  }
}

function storageUnavailableResponse(): Response {
  return auditJsonResponse(
    {
      error: 'Recovery test data is temporarily unavailable',
      code: 'RECOVERY_TEST_STORAGE_UNAVAILABLE',
    },
    503,
    { 'Retry-After': AUDIT_RETRY_AFTER_SECONDS },
  )
}

export const GET: APIRoute = async ({ request }) => {
  const session = await getSession(request)
  if (!session?.user) {
    return auditJsonResponse({ error: 'Authentication required' }, 401)
  }
  if (!hasAdminRole(session)) {
    return auditJsonResponse({ error: 'Forbidden' }, 403)
  }

  try {
    const actor = await resolveBackupActor(session)
    if (!actor.userId) {
      return auditJsonResponse({ error: 'User identity not resolved' }, 403)
    }
    if (!actor.workspaceId) {
      return auditJsonResponse({ error: 'Workspace not resolved' }, 403)
    }

    const [environmentAvailable, runs] = await Promise.all([
      isRecoveryTestEnvironmentAvailable(),
      listRecoveryTestRuns(actor.workspaceId),
    ])
    const backupConfigured = isBackupConfigured()
    const auth0RecoveryConfigured = isAuth0RecoveryConfigured()

    return auditJsonResponse(
      {
        configured:
          (environmentAvailable && backupConfigured) || auth0RecoveryConfigured,
        environmentAvailable,
        backupConfigured,
        auth0RecoveryConfigured,
        runs,
      },
      200,
    )
  } catch (error: unknown) {
    if (isDatabaseUnavailableError(error)) {
      console.error('Recovery test runs database unavailable:', error)
      return storageUnavailableResponse()
    }
    console.error('Error loading recovery test runs:', error)
    return auditJsonResponse({ error: 'Internal server error' }, 500)
  }
}

export const POST: APIRoute = async ({ request }) => {
  const session = await getSession(request)
  if (!session?.user) {
    return auditJsonResponse({ error: 'Authentication required' }, 401)
  }
  if (!hasAdminRole(session)) {
    return auditJsonResponse({ error: 'Forbidden' }, 403)
  }

  const parsedRequest = await parseRecoveryTestRequest(request)
  if (!parsedRequest.ok) {
    return auditJsonResponse(
      {
        error: 'Invalid recovery test request',
        code: 'RECOVERY_TEST_INVALID_REQUEST',
      },
      400,
    )
  }
  const { kind, backupRunId } = parsedRequest

  if (kind === 'auth0_config' && !isAuth0RecoveryConfigured()) {
    return auditJsonResponse(
      {
        error: 'Auth0 recovery configuration is not set',
        code: 'AUTH0_RECOVERY_NOT_CONFIGURED',
      },
      503,
      { 'Retry-After': AUDIT_RETRY_AFTER_SECONDS },
    )
  }

  try {
    const actor = await resolveBackupActor(session)
    if (!actor.userId) {
      return auditJsonResponse({ error: 'User identity not resolved' }, 403)
    }
    if (!actor.workspaceId) {
      return auditJsonResponse({ error: 'Workspace not resolved' }, 403)
    }

    if (kind === 'database') {
      const environmentAvailable = await isRecoveryTestEnvironmentAvailable()
      if (!environmentAvailable) {
        return auditJsonResponse(
          {
            error: 'Recovery test restore environment is unavailable',
            code: 'RECOVERY_TEST_ENVIRONMENT_UNAVAILABLE',
          },
          503,
          { 'Retry-After': AUDIT_RETRY_AFTER_SECONDS },
        )
      }
      if (!isBackupConfigured()) {
        return auditJsonResponse(
          {
            error: 'Backup storage or encryption key is not configured',
            code: 'BACKUP_NOT_CONFIGURED',
          },
          503,
          { 'Retry-After': AUDIT_RETRY_AFTER_SECONDS },
        )
      }
      if (backupRunId) {
        const backupRun = await getBackupRunForRecovery(
          backupRunId,
          actor.workspaceId,
        )
        if (!backupRun) {
          return auditJsonResponse(
            { error: 'Backup run not found', code: 'BACKUP_RUN_NOT_FOUND' },
            404,
          )
        }
        if (!isRestorableBackupRun(backupRun)) {
          return auditJsonResponse(
            {
              error: 'Backup run is not restorable',
              code: 'BACKUP_RUN_NOT_RESTORABLE',
            },
            409,
          )
        }
      }
    }

    const run = await enqueueRecoveryTestRun({
      userId: actor.userId,
      workspaceId: actor.workspaceId,
      kind,
      backupRunId,
    })

    await writeAuditEvent({
      action: 'RECOVERY_TEST_REQUESTED',
      userId: actor.userId,
      workspaceId: actor.workspaceId,
      severity: 'LOW',
      resourceType: 'recovery_test_run',
      resourceId: run.id,
      status: 'success',
      metadata: { runId: run.id, kind: run.kind },
    })

    return auditJsonResponse({ runId: run.id, status: run.status, run }, 202)
  } catch (error: unknown) {
    if (isDatabaseUnavailableError(error)) {
      console.error('Recovery test enqueue database unavailable:', error)
      return storageUnavailableResponse()
    }
    console.error('Error enqueuing recovery test run:', error)
    return auditJsonResponse({ error: 'Internal server error' }, 500)
  }
}
