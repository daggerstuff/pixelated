import { validationRunner } from '@/lib/ai/validation/ContinuousValidationRunner'
import { getAiValidationSecret } from '@/lib/ai/validation/token'
import { verifyWebhookSignature } from '@/lib/ai/validation/webhook-signature'
import { createBuildSafeLogger } from '@/lib/logging/build-safe-logger'

import {
  createAuditLog,
  AuditEventType,
  AuditEventStatus,
} from '../../../../lib/audit'

export const POST = async ({
  request,
}: {
  request: Request
}): Promise<Response> => {
  const logger = createBuildSafeLogger('validation-webhook')

  try {
    const secret = getAiValidationSecret()
    if (!secret) {
      logger.error('AI_VALIDATION_SECRET is not configured')
      return new Response(
        JSON.stringify({
          error: 'Service Unavailable',
          message: 'Webhook verification is not configured',
        }),
        {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        },
      )
    }

    const rawBody = await request.text()
    const signature = request.headers.get('x-hub-signature-256')
    const event = request.headers.get('x-github-event') ?? 'unknown'

    if (!verifyWebhookSignature(secret, rawBody, signature)) {
      await createAuditLog(
        AuditEventType.AI_OPERATION,
        'validation-webhook',
        'system',
        'validation-api',
        {
          event,
          signature: signature ? 'invalid' : 'missing',
        },
        AuditEventStatus.FAILURE,
      )
      return new Response(
        JSON.stringify({
          error: 'Unauthorized',
          message: 'Missing or invalid webhook signature',
        }),
        {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        },
      )
    }

    let payload: unknown
    try {
      payload = JSON.parse(rawBody)
    } catch {
      return new Response(
        JSON.stringify({
          error: 'Bad Request',
          message: 'Webhook body must be valid JSON',
        }),
        {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        },
      )
    }

    await validationRunner.initialize()
    const result = await validationRunner.handleWebhook(payload)

    const runSucceeded = result.run?.success === true
    await createAuditLog(
      AuditEventType.AI_OPERATION,
      'validation-webhook',
      'system',
      'validation-api',
      {
        event,
        status: result.status,
        runId: result.run?.runId,
        runStatus: result.run?.status,
        signature: 'valid',
      },
      result.status === 'handled' && runSucceeded
        ? AuditEventStatus.SUCCESS
        : AuditEventStatus.FAILURE,
    )

    if (result.status === 'handled') {
      return new Response(
        JSON.stringify({
          success: true,
          message: 'Webhook processed successfully',
          status: result.status,
          runId: result.run?.runId ?? null,
          runStatus: result.run?.status ?? null,
          run: result.run ?? null,
        }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        },
      )
    }

    return new Response(
      JSON.stringify({
        success: false,
        message: result.reason ?? 'Webhook processing failed',
        status: result.status,
      }),
      {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      },
    )
  } catch (error: unknown) {
    const errorMessage =
      error instanceof Error ? String(error) : 'Unknown error'
    logger.error(`Webhook processing error: ${errorMessage}`)

    await createAuditLog(
      AuditEventType.AI_OPERATION,
      'validation-webhook',
      'system',
      'validation-api',
      {
        error: errorMessage,
      },
      AuditEventStatus.FAILURE,
    )

    return new Response(
      JSON.stringify({
        error: 'Internal Server Error',
        message: `Failed to process webhook: ${errorMessage}`,
      }),
      {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      },
    )
  }
}
