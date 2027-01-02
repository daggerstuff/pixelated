import { getCurrentUser } from '@/lib/auth'
import { createBuildSafeLogger } from '@/lib/logging/build-safe-logger'

// Note: APIRoute type not available in current Astro version
import { validationRunner } from '../../../../lib/ai/validation/ContinuousValidationRunner'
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
  const logger = createBuildSafeLogger('validation-api')

  try {
    // Authenticate the request
    const user = await getCurrentUser(request)
    if (!user) {
      return new Response(
        JSON.stringify({
          error: 'Unauthorized',
          message: 'You must be authenticated to access this endpoint',
        }),
        {
          status: 401,
          headers: {
            'Content-Type': 'application/json',
          },
        },
      )
    }

    // Check user permissions (must be admin)
    if (user.role !== 'admin') {
      // Create audit log for unauthorized access attempt
      await createAuditLog(
        AuditEventType.SECURITY,
        'validation-pipeline-run-unauthorized',
        user.id,
        'validation-api',
        {
          userId: user.id,
          role: user.role,
        },
        AuditEventStatus.FAILURE,
      )

      return new Response(
        JSON.stringify({
          error: 'Forbidden',
          message: 'You do not have permission to run the validation pipeline',
        }),
        {
          status: 403,
          headers: {
            'Content-Type': 'application/json',
          },
        },
      )
    }

    // Run validation through the real runner
    logger.info('Starting validation run')
    const run = await validationRunner.runValidation({ trigger: 'manual' })
    const userId = user.id

    // Create audit log for the run outcome
    await createAuditLog(
      AuditEventType.AI_OPERATION,
      'validation-pipeline-run',
      userId,
      'validation-api',
      {
        userId,
        runId: run.runId,
        status: run.status,
        resultsCount: run.resultsCount,
        passedCount: run.passedCount,
      },
      run.success ? AuditEventStatus.SUCCESS : AuditEventStatus.FAILURE,
    )

    return new Response(
      JSON.stringify({
        success: run.success,
        message: run.success
          ? 'Validation run completed successfully'
          : 'Validation run completed with failures',
        runId: run.runId,
        status: run.status,
        resultsCount: run.resultsCount,
        passedCount: run.passedCount,
        results: run.results,
      }),
      {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
        },
      },
    )
  } catch (error: unknown) {
    // Log the error
    const errorMessage =
      error instanceof Error ? String(error) : 'Unknown error'
    logger.error(`Error running validation: ${errorMessage}`)

    // Create audit log for failed run
    await createAuditLog(
      AuditEventType.AI_OPERATION,
      'validation-pipeline-run',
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
        message: `Failed to run validation: ${errorMessage}`,
      }),
      {
        status: 500,
        headers: {
          'Content-Type': 'application/json',
        },
      },
    )
  }
}
