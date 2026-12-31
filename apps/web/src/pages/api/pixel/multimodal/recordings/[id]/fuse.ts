import type { APIRoute } from 'astro'

import { writeAuditEvent } from '@/lib/audit/postgres'
import {
  AUDIT_RETRY_AFTER_SECONDS,
  auditJsonResponse,
} from '@/lib/audit/route-support'
import { getSession } from '@/lib/auth/session'
import { isDatabaseUnavailableError } from '@/lib/db'
import { isUuid } from '@/lib/services/multimodal/multimodal-http'
import {
  findAudioRecordingForWorkspace,
  findLatestAudioEmotion,
  findLatestCompletedTranscription,
  insertFusionResult,
  resolveMultimodalActor,
} from '@/lib/services/multimodal/multimodal-service'
import {
  analyzeTextEmotion,
  isTextEmotionConfigured,
  TextEmotionNotConfiguredError,
  TextEmotionResponseInvalidError,
  TextEmotionUpstreamError,
} from '@/lib/services/multimodal/text-emotion-client'

export const prerender = false

function textEmotionNotConfiguredResponse(): Response {
  return auditJsonResponse(
    {
      error: 'Text-emotion endpoint is not configured',
      code: 'TEXT_EMOTION_NOT_CONFIGURED',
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

    const transcription = await findLatestCompletedTranscription(recording.id)
    if (!transcription?.fullText) {
      return auditJsonResponse(
        {
          error: 'Recording must be transcribed before fusion',
          code: 'TRANSCRIPTION_REQUIRED',
        },
        409,
      )
    }

    if (!isTextEmotionConfigured()) return textEmotionNotConfiguredResponse()

    const audioEmotion = await findLatestAudioEmotion(recording.id)

    try {
      const result = await analyzeTextEmotion({ text: transcription.fullText })
      const fusedEmotion =
        result.fusedEmotion ?? (audioEmotion ? null : result.textEmotion)

      const fusion = await insertFusionResult({
        workspaceId: actor.workspaceId,
        sessionId: recording.sessionId,
        recordingId: recording.id,
        textEmotion: result.textEmotion,
        audioEmotion,
        fusedEmotion,
        conflictScore: result.conflictScore,
        textContribution: result.textContribution,
        audioContribution: result.audioContribution,
      })

      await writeAuditEvent({
        action: 'MULTIMODAL_FUSION_COMPLETED',
        userId: actor.userId,
        workspaceId: actor.workspaceId,
        severity: 'LOW',
        resourceType: 'multimodal_fusion_result',
        resourceId: fusion.id,
        status: 'success',
        metadata: {
          recordingId: recording.id,
          fusionId: fusion.id,
          sessionId: recording.sessionId,
        },
      })

      return auditJsonResponse(
        {
          fusionId: fusion.id,
          recordingId: recording.id,
          fusion,
        },
        200,
      )
    } catch (error: unknown) {
      if (error instanceof TextEmotionNotConfiguredError) {
        return textEmotionNotConfiguredResponse()
      }
      if (error instanceof TextEmotionUpstreamError) {
        return auditJsonResponse(
          {
            error: 'Text-emotion service is temporarily unavailable',
            code: 'TEXT_EMOTION_UNAVAILABLE',
          },
          503,
          { 'Retry-After': AUDIT_RETRY_AFTER_SECONDS },
        )
      }
      if (error instanceof TextEmotionResponseInvalidError) {
        return auditJsonResponse(
          { error: error.message, code: 'TEXT_EMOTION_INVALID' },
          502,
        )
      }
      throw error
    }
  } catch (error: unknown) {
    if (isDatabaseUnavailableError(error)) {
      console.error('Multimodal fuse database unavailable:', error)
      return databaseUnavailableResponse()
    }
    console.error('Error fusing multimodal emotions:', error)
    return auditJsonResponse({ error: 'Internal server error' }, 500)
  }
}
