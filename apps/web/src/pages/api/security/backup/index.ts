import type { APIRoute } from 'astro'

import { writeAuditEvent } from '@/lib/audit/postgres'
import {
  AUDIT_RETRY_AFTER_SECONDS,
  auditJsonResponse,
  hasAdminRole,
} from '@/lib/audit/route-support'
import { getSession } from '@/lib/auth/session'
import { isDatabaseUnavailableError } from '@/lib/db'
import {
  enqueueBackupRun,
  isBackupConfigured,
  listBackupRuns,
  resolveBackupActor,
} from '@/lib/security/backup/backup-runs'

export const prerender = false

export const GET: APIRoute = async ({ request }) => {
  const session = await getSession(request)
  if (!session?.user) {
    return auditJsonResponse({ error: 'Authentication required' }, 401)
  }
  if (!hasAdminRole(session)) {
    return auditJsonResponse({ error: 'Forbidden' }, 403)
  }
  if (!isBackupConfigured()) {
    return auditJsonResponse({ configured: false, runs: [] }, 200)
  }

  try {
    const actor = await resolveBackupActor(session)
    if (!actor.userId) {
      return auditJsonResponse({ error: 'User identity not resolved' }, 403)
    }
    if (!actor.workspaceId) {
      return auditJsonResponse({ error: 'Workspace not resolved' }, 403)
    }

    const runs = await listBackupRuns(actor.workspaceId)
    return auditJsonResponse({ configured: true, runs }, 200)
  } catch (error: unknown) {
    if (isDatabaseUnavailableError(error)) {
      console.error('Backup runs database unavailable:', error)
      return auditJsonResponse(
        {
          error: 'Backup runs are temporarily unavailable',
          code: 'BACKUP_STORAGE_UNAVAILABLE',
        },
        503,
        { 'Retry-After': AUDIT_RETRY_AFTER_SECONDS },
      )
    }
    console.error('Error loading backup runs:', error)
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

  try {
    const actor = await resolveBackupActor(session)
    if (!actor.userId) {
      return auditJsonResponse({ error: 'User identity not resolved' }, 403)
    }
    if (!actor.workspaceId) {
      return auditJsonResponse({ error: 'Workspace not resolved' }, 403)
    }

    const run = await enqueueBackupRun({
      userId: actor.userId,
      workspaceId: actor.workspaceId,
    })

    await writeAuditEvent({
      action: 'BACKUP_RUN_REQUESTED',
      userId: actor.userId,
      workspaceId: actor.workspaceId,
      severity: 'LOW',
      resourceType: 'backup_run',
      resourceId: run.id,
      status: 'success',
      metadata: { runId: run.id, kind: run.kind },
    })

    return auditJsonResponse({ runId: run.id, status: run.status, run }, 202)
  } catch (error: unknown) {
    if (isDatabaseUnavailableError(error)) {
      console.error('Backup enqueue database unavailable:', error)
      return auditJsonResponse(
        {
          error: 'Backup storage is temporarily unavailable',
          code: 'BACKUP_STORAGE_UNAVAILABLE',
        },
        503,
        { 'Retry-After': AUDIT_RETRY_AFTER_SECONDS },
      )
    }
    console.error('Error enqueuing backup run:', error)
    return auditJsonResponse({ error: 'Internal server error' }, 500)
  }
}
