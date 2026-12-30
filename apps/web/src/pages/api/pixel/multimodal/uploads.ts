import type { APIRoute } from 'astro'

import { writeAuditEvent } from '@/lib/audit/postgres'
import {
  AUDIT_RETRY_AFTER_SECONDS,
  auditJsonResponse,
} from '@/lib/audit/route-support'
import { getSession } from '@/lib/auth/session'
import { isDatabaseUnavailableError } from '@/lib/db'
import {
  createAudioStorageAdapter,
  isAudioStorageConfigured,
} from '@/lib/services/multimodal/audio-storage'
import {
  buildAudioStorageKey,
  isUuid,
  MAX_AUDIO_BYTES,
  resolveAudioCodec,
  resolveAudioFileExtension,
  sha256Hex,
} from '@/lib/services/multimodal/multimodal-http'
import {
  type AudioRecordingPayload,
  insertAudioRecording,
  resolveMultimodalActor,
  sessionBelongsToWorkspace,
} from '@/lib/services/multimodal/multimodal-service'

export const prerender = false

function storageUnavailableResponse(): Response {
  return auditJsonResponse(
    {
      error: 'Audio storage is not configured',
      code: 'AUDIO_STORAGE_NOT_CONFIGURED',
    },
    503,
    { 'Retry-After': AUDIT_RETRY_AFTER_SECONDS },
  )
}

function databaseUnavailableResponse(): Response {
  return auditJsonResponse(
    {
      error: 'Multimodal storage is temporarily unavailable',
      code: 'MULTIMODAL_STORAGE_UNAVAILABLE',
    },
    503,
    { 'Retry-After': AUDIT_RETRY_AFTER_SECONDS },
  )
}

export const POST: APIRoute = async ({ request }) => {
  const session = await getSession(request)
  if (!session?.user) {
    return auditJsonResponse({ error: 'Authentication required' }, 401)
  }

  let form: FormData
  try {
    form = await request.formData()
  } catch {
    return auditJsonResponse(
      { error: 'Multipart form data is required', code: 'INVALID_UPLOAD' },
      400,
    )
  }

  const file = form.get('file')
  if (!(file instanceof File) || file.size === 0) {
    return auditJsonResponse(
      { error: 'An audio file is required', code: 'AUDIO_FILE_REQUIRED' },
      400,
    )
  }
  if (file.size > MAX_AUDIO_BYTES) {
    return auditJsonResponse(
      { error: 'Audio file too large (max 25MB)', code: 'AUDIO_TOO_LARGE' },
      413,
    )
  }
  const mimeType = (file.type || '').trim().toLowerCase()
  if (!mimeType.startsWith('audio/')) {
    return auditJsonResponse(
      {
        error: 'Audio must be an audio/* mime type',
        code: 'INVALID_AUDIO_TYPE',
      },
      400,
    )
  }

  const rawSessionEntry = form.get('sessionId') ?? form.get('session_id')
  const rawSessionId =
    typeof rawSessionEntry === 'string' ? rawSessionEntry.trim() : ''
  if (rawSessionId && !isUuid(rawSessionId)) {
    return auditJsonResponse(
      { error: 'sessionId must be a UUID', code: 'INVALID_SESSION_ID' },
      400,
    )
  }
  const sessionId = rawSessionId || null

  if (!isAudioStorageConfigured()) return storageUnavailableResponse()

  try {
    const actor = await resolveMultimodalActor(session)
    if (!actor.userId) {
      return auditJsonResponse({ error: 'User identity not resolved' }, 403)
    }
    if (!actor.workspaceId) {
      return auditJsonResponse({ error: 'Workspace not resolved' }, 403)
    }

    if (
      sessionId &&
      !(await sessionBelongsToWorkspace(sessionId, actor.workspaceId))
    ) {
      return auditJsonResponse(
        { error: 'Session not found', code: 'SESSION_NOT_FOUND' },
        404,
      )
    }

    const adapter = await createAudioStorageAdapter()
    if (!adapter) return storageUnavailableResponse()

    const bytes = Buffer.from(await file.arrayBuffer())
    const sha256 = sha256Hex(bytes)
    const extension = resolveAudioFileExtension(file.name || '', mimeType)
    const { recordingId, storageKey } = buildAudioStorageKey({
      workspaceId: actor.workspaceId,
      extension,
    })

    try {
      await adapter.put(storageKey, bytes, mimeType)
    } catch (error: unknown) {
      console.error('Audio storage write failed:', error)
      return auditJsonResponse(
        {
          error: 'Audio storage is temporarily unavailable',
          code: 'AUDIO_STORAGE_UNAVAILABLE',
        },
        503,
        { 'Retry-After': AUDIT_RETRY_AFTER_SECONDS },
      )
    }

    let recording: AudioRecordingPayload
    try {
      recording = await insertAudioRecording({
        id: recordingId,
        workspaceId: actor.workspaceId,
        uploadedBy: actor.userId,
        userId: actor.userId,
        sessionId,
        status: 'uploaded',
        sha256,
        mimeType,
        sizeBytes: bytes.length,
        storagePath: storageKey,
        codec: resolveAudioCodec(mimeType),
      })
    } catch (error: unknown) {
      await adapter.delete(storageKey).catch(() => undefined)
      throw error
    }

    await writeAuditEvent({
      action: 'MULTIMODAL_RECORDING_UPLOADED',
      userId: actor.userId,
      workspaceId: actor.workspaceId,
      severity: 'LOW',
      resourceType: 'audio_recording',
      resourceId: recording.id,
      status: 'success',
      metadata: {
        recordingId: recording.id,
        sessionId: recording.sessionId,
        sizeBytes: recording.sizeBytes,
      },
    })

    return auditJsonResponse(
      {
        recordingId: recording.id,
        status: recording.status,
        recording,
      },
      201,
    )
  } catch (error: unknown) {
    if (isDatabaseUnavailableError(error)) {
      console.error('Multimodal upload database unavailable:', error)
      return databaseUnavailableResponse()
    }
    console.error('Error uploading audio recording:', error)
    return auditJsonResponse({ error: 'Internal server error' }, 500)
  }
}
