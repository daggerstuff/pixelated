import type { APIRoute } from 'astro'

import { writeAuditEvent } from '@/lib/audit/postgres'
import {
  AUDIT_RETRY_AFTER_SECONDS,
  auditJsonResponse,
} from '@/lib/audit/route-support'
import { getSession } from '@/lib/auth/session'
import { isDatabaseUnavailableError } from '@/lib/db'
import { createAudioStorageAdapter } from '@/lib/services/multimodal/audio-storage'
import { isUuid } from '@/lib/services/multimodal/multimodal-http'
import {
  findAudioRecordingForWorkspace,
  insertTranscription,
  resolveMultimodalActor,
  updateAudioRecordingStatus,
} from '@/lib/services/multimodal/multimodal-service'
import {
  isSttConfigured,
  SttNotConfiguredError,
  SttResponseInvalidError,
  SttUpstreamError,
  transcribeAudio,
} from '@/lib/services/multimodal/stt-client'

export const prerender = false

function sttNotConfiguredResponse(): Response {
  return auditJsonResponse(
    {
      error: 'Speech-to-text endpoint is not configured',
      code: 'STT_NOT_CONFIGURED',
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

async function recordFailedTranscription(input: {
  recordingId: string
  workspaceId: string
  provider: string
  modelName: string
  errorCode: string
  errorMessage: string
  processingTimeMs: number | null
  requestId: string | null
}): Promise<void> {
  try {
    await insertTranscription({
      recordingId: input.recordingId,
      fullText: null,
      language: null,
      overallConfidence: null,
      processingTimeMs: input.processingTimeMs,
      provider: input.provider,
      modelName: input.modelName,
      status: 'failed',
      requestId: input.requestId,
      errorCode: input.errorCode,
      errorMessage: input.errorMessage.slice(0, 500),
    })
    await updateAudioRecordingStatus(
      input.recordingId,
      input.workspaceId,
      'failed',
      input.errorCode,
    )
  } catch (error: unknown) {
    console.error('Failed to persist transcription failure:', error)
  }
}

export const POST: APIRoute = async ({ params, request }) => {
  const session = await getSession(request)
  if (!session?.user) {
    return auditJsonResponse({ error: 'Authentication required' }, 401)
  }

  const recordingId = params['id']
  if (!recordingId || !isUuid(recordingId)) {
    return auditJsonResponse(
      { error: 'recordingId must be a UUID', code: 'INVALID_RECORDING_ID' },
      400,
    )
  }

  try {
    const actor = await resolveMultimodalActor(session)
    if (!actor.userId) {
      return auditJsonResponse({ error: 'User identity not resolved' }, 403)
    }
    if (!actor.workspaceId) {
      return auditJsonResponse({ error: 'Workspace not resolved' }, 403)
    }

    const recording = await findAudioRecordingForWorkspace(
      recordingId,
      actor.workspaceId,
    )
    if (!recording) {
      return auditJsonResponse(
        { error: 'Recording not found', code: 'RECORDING_NOT_FOUND' },
        404,
      )
    }

    if (!isSttConfigured()) return sttNotConfiguredResponse()

    if (!recording.storagePath) {
      return auditJsonResponse(
        {
          error: 'Recording has no stored audio object',
          code: 'AUDIO_OBJECT_MISSING',
        },
        409,
      )
    }

    const adapter = await createAudioStorageAdapter()
    if (!adapter) {
      return auditJsonResponse(
        {
          error: 'Audio storage is not configured',
          code: 'AUDIO_STORAGE_NOT_CONFIGURED',
        },
        503,
        { 'Retry-After': AUDIT_RETRY_AFTER_SECONDS },
      )
    }

    let bytes: Buffer
    try {
      bytes = await adapter.get(recording.storagePath)
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException | null)?.code
      if (code === 'ENOENT' || code === 'NoSuchKey') {
        return auditJsonResponse(
          {
            error: 'Stored audio object not found',
            code: 'AUDIO_OBJECT_NOT_FOUND',
          },
          404,
        )
      }
      console.error('Audio storage read failed:', error)
      return auditJsonResponse(
        {
          error: 'Audio storage is temporarily unavailable',
          code: 'AUDIO_STORAGE_UNAVAILABLE',
        },
        503,
        { 'Retry-After': AUDIT_RETRY_AFTER_SECONDS },
      )
    }

    await updateAudioRecordingStatus(
      recording.id,
      actor.workspaceId,
      'processing',
      null,
    )

    const filename =
      recording.storagePath.split('/').pop() ?? `${recording.id}.audio`
    const mimeType = recording.mimeType ?? 'application/octet-stream'

    try {
      const result = await transcribeAudio({
        bytes,
        filename,
        mimeType,
      })

      const transcription = await insertTranscription({
        recordingId: recording.id,
        fullText: result.text,
        language: result.language,
        overallConfidence: result.confidence,
        processingTimeMs: result.processingTimeMs,
        provider: result.provider,
        modelName: result.model,
        status: 'completed',
        requestId: result.requestId,
        errorCode: null,
        errorMessage: null,
      })

      await updateAudioRecordingStatus(
        recording.id,
        actor.workspaceId,
        'completed',
        null,
      )

      await writeAuditEvent({
        action: 'MULTIMODAL_TRANSCRIPTION_COMPLETED',
        userId: actor.userId,
        workspaceId: actor.workspaceId,
        severity: 'LOW',
        resourceType: 'transcription',
        resourceId: transcription.id,
        status: 'success',
        metadata: {
          recordingId: recording.id,
          transcriptionId: transcription.id,
          language: transcription.language,
          confidence: transcription.overallConfidence,
        },
      })

      return auditJsonResponse(
        {
          recordingId: recording.id,
          transcriptionId: transcription.id,
          status: transcription.status,
          transcription,
        },
        200,
      )
    } catch (error: unknown) {
      if (error instanceof SttNotConfiguredError) {
        return sttNotConfiguredResponse()
      }
      if (error instanceof SttUpstreamError) {
        await recordFailedTranscription({
          recordingId: recording.id,
          workspaceId: actor.workspaceId,
          provider: 'openai-compatible',
          modelName: 'unknown',
          errorCode: 'STT_UNAVAILABLE',
          errorMessage: error.message,
          processingTimeMs: null,
          requestId: null,
        })
        return auditJsonResponse(
          {
            error: 'Speech-to-text service is temporarily unavailable',
            code: 'STT_UNAVAILABLE',
          },
          503,
          { 'Retry-After': AUDIT_RETRY_AFTER_SECONDS },
        )
      }
      if (error instanceof SttResponseInvalidError) {
        await recordFailedTranscription({
          recordingId: recording.id,
          workspaceId: actor.workspaceId,
          provider: 'openai-compatible',
          modelName: 'unknown',
          errorCode: 'STT_RESPONSE_INVALID',
          errorMessage: error.message,
          processingTimeMs: null,
          requestId: null,
        })
        return auditJsonResponse(
          { error: error.message, code: 'STT_RESPONSE_INVALID' },
          502,
        )
      }
      throw error
    }
  } catch (error: unknown) {
    if (isDatabaseUnavailableError(error)) {
      console.error('Multimodal transcribe database unavailable:', error)
      return databaseUnavailableResponse()
    }
    console.error('Error transcribing audio recording:', error)
    return auditJsonResponse({ error: 'Internal server error' }, 500)
  }
}
